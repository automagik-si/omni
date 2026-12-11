/**
 * No silent hand-off to another vendor (#1915).
 *
 * When the OpenAI-compatible server is the lane selected for a media job (static key or paired
 * credential) and its call fails, the job fails with that reason: no other vendor sees the media.
 * Installs that never configured the OpenAI-compatible lane keep their vendor order and fallback.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetAllCircuitBreakers } from '../src/circuit-breaker';
import { AudioProcessor, ImageProcessor } from '../src/processors';

const require = createRequire(import.meta.url);
const RealOpenAI = require('openai/index.js') as typeof import('openai').default;

const originalFetch = globalThis.fetch;
const previousOpenAiBaseUrl = process.env.OPENAI_BASE_URL;

let dir: string;
let imagePath: string;
let audioPath: string;

/** Local stand-in for every vendor the job could reach; records which ones were called. */
let vendorHits: string[] = [];
let compatServer: ReturnType<typeof Bun.serve>;
let openaiServer: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  // Other files in this package mock `openai` at module scope; use the real SDK here.
  mock.module('openai', () => ({ default: RealOpenAI, OpenAI: RealOpenAI }));

  compatServer = Bun.serve({
    port: 0,
    fetch(req) {
      vendorHits.push(`compat:${new URL(req.url).pathname}`);
      // 400 is not transient, so the resilience wrapper does not retry it.
      return Response.json({ error: { message: 'compatible server rejected the request' } }, { status: 400 });
    },
  });

  openaiServer = Bun.serve({
    port: 0,
    fetch(req) {
      vendorHits.push(`openai:${new URL(req.url).pathname}`);
      return Response.json({
        id: 'chatcmpl-openai',
        object: 'chat.completion',
        created: 1700000000,
        model: 'gpt-test',
        choices: [{ index: 0, message: { role: 'assistant', content: 'from openai' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      });
    },
  });
  process.env.OPENAI_BASE_URL = `${openaiServer.url.origin}/v1`;

  dir = await mkdtemp(join(tmpdir(), 'omni-compat-no-handoff-'));
  imagePath = join(dir, 'photo.jpg');
  audioPath = join(dir, 'voice.mp3');
  await writeFile(imagePath, Buffer.from('fake-jpeg-bytes'));
  await writeFile(audioPath, Buffer.from('fake-audio-bytes'));
});

afterAll(async () => {
  compatServer.stop(true);
  openaiServer.stop(true);
  if (previousOpenAiBaseUrl === undefined) Reflect.deleteProperty(process.env, 'OPENAI_BASE_URL');
  else process.env.OPENAI_BASE_URL = previousOpenAiBaseUrl;
  await rm(dir, { recursive: true, force: true });
});

/** Route vendor hosts that ignore OPENAI_BASE_URL (Gemini, OpenAI REST, Groq) to a recorder. */
function recordVendorFetches(): void {
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const host = new URL(url).host;
    if (host === 'generativelanguage.googleapis.com') {
      vendorHits.push('gemini');
      return Response.json({ error: { code: 400, message: 'gemini rejected the request' } }, { status: 400 });
    }
    if (host === 'api.openai.com') {
      vendorHits.push('openai-rest');
      return Response.json({ text: 'from openai rest' });
    }
    if (host === 'api.groq.com') {
      vendorHits.push('groq');
      return Response.json({ text: 'from groq' });
    }
    return originalFetch(input, init);
  }) as unknown as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vendorHits = [];
  resetAllCircuitBreakers();
});

const vendorKeys = {
  geminiApiKey: 'test-gemini-key',
  openaiApiKey: 'test-openai-key',
  groqApiKey: 'test-groq-key',
};

describe('image: OpenAI-compatible lane in use', () => {
  it('fails the job when the compatible call fails (static key) and calls no other vendor', async () => {
    recordVendorFetches();
    const processor = new ImageProcessor({
      ...vendorKeys,
      openaiCompatibleBaseUrl: `${compatServer.url.origin}/v1`,
      openaiCompatibleApiKey: 'test-compat-key',
      openaiCompatibleVisionModel: 'test-vision-model',
    });

    const result = await processor.process(imagePath, 'image/jpeg');

    expect(result.success).toBe(false);
    expect(result.provider).toBe('openai-compatible');
    expect(result.model).toBe('test-vision-model');
    expect(result.errorMessage).toContain('400');
    expect(vendorHits.filter((hit) => !hit.startsWith('compat:'))).toEqual([]);
    expect(vendorHits.length).toBeGreaterThan(0);
  });

  it('fails the job when the compatible call fails with a paired credential and calls no other vendor', async () => {
    recordVendorFetches();
    const processor = new ImageProcessor({
      ...vendorKeys,
      resolveOpenAICompatible: async () => ({
        baseUrl: `${compatServer.url.origin}/v1`,
        apiKey: 'paired-bearer',
        visionModel: 'test-vision-model',
      }),
    });

    const result = await processor.process(imagePath, 'image/jpeg');

    expect(result.success).toBe(false);
    expect(result.provider).toBe('openai-compatible');
    expect(vendorHits.filter((hit) => !hit.startsWith('compat:'))).toEqual([]);
  });

  it('fails the job when resolving the compatible credential fails and calls no other vendor', async () => {
    recordVendorFetches();
    const processor = new ImageProcessor({
      ...vendorKeys,
      resolveOpenAICompatible: async () => {
        throw new Error('pairing refresh failed');
      },
    });

    const result = await processor.process(imagePath, 'image/jpeg');

    expect(result.success).toBe(false);
    expect(result.provider).toBe('openai-compatible');
    expect(result.errorMessage).toContain('pairing refresh failed');
    expect(vendorHits).toEqual([]);
  });
});

describe('image: OpenAI-compatible lane not configured', () => {
  it('keeps the Gemini -> OpenAI fallback unchanged', async () => {
    recordVendorFetches();
    const processor = new ImageProcessor({ ...vendorKeys });

    const result = await processor.process(imagePath, 'image/jpeg');

    expect(result.success).toBe(true);
    expect(result.provider).toBe('openai');
    expect(result.content).toBe('from openai');
    expect(vendorHits[0]).toBe('gemini');
    expect(vendorHits).toContain('openai:/v1/chat/completions');
    expect(vendorHits.some((hit) => hit.startsWith('compat:'))).toBe(false);
  });

  it('keeps the fallback when the resolver returns an unpaired (keyless) config', async () => {
    recordVendorFetches();
    const processor = new ImageProcessor({
      ...vendorKeys,
      resolveOpenAICompatible: async () => ({}),
    });

    const result = await processor.process(imagePath, 'image/jpeg');

    expect(result.success).toBe(true);
    expect(result.provider).toBe('openai');
    expect(vendorHits[0]).toBe('gemini');
  });
});

describe('audio: OpenAI-compatible lane in use', () => {
  it('fails the job when the compatible call fails and calls no other vendor', async () => {
    recordVendorFetches();
    const processor = new AudioProcessor({
      ...vendorKeys,
      audioProvider: 'openai-compatible',
      defaultLanguage: 'en',
      openaiCompatibleBaseUrl: `${compatServer.url.origin}/v1`,
      openaiCompatibleApiKey: 'test-compat-key',
      openaiCompatibleSttModel: 'test-stt-model',
    });

    const result = await processor.process(audioPath, 'audio/mpeg', { durationSeconds: 3 });

    expect(result.success).toBe(false);
    expect(result.provider).toBe('openai-compatible');
    expect(result.errorMessage).toContain('400');
    // The server's error body never reaches the job's error message.
    expect(result.errorMessage).not.toContain('compatible server rejected the request');
    expect(vendorHits.filter((hit) => !hit.startsWith('compat:'))).toEqual([]);
    expect(vendorHits.length).toBeGreaterThan(0);
  });

  it('keeps the OpenAI fallback chain when the compatible lane is not selected', async () => {
    recordVendorFetches();
    const processor = new AudioProcessor({
      ...vendorKeys,
      audioProvider: 'openai',
      defaultLanguage: 'en',
    });

    const result = await processor.process(audioPath, 'audio/mpeg', { durationSeconds: 3 });

    expect(result.success).toBe(true);
    expect(result.provider).toBe('openai');
    expect(vendorHits).toEqual(['openai-rest']);
  });
});

/**
 * Replace every transcription lane with a recorder so the order is visible and nothing leaves the
 * host (the Groq SDK does not go through the patched fetch). Every lane fails, so all run.
 */
function recordAttemptOrder(processor: AudioProcessor): string[] {
  const order: string[] = [];
  const lanes = {
    transcribeWithOpenAiCompatible: 'openai-compatible',
    transcribeWithOpenAiTranscriptions: 'openai-transcriptions',
    transcribeWithOpenAiAudioChat: 'openai-chat',
    transcribeWithGemini: 'gemini',
    transcribeWithGroq: 'groq',
  } as const;
  const target = processor as unknown as Record<string, unknown>;
  for (const [method, lane] of Object.entries(lanes)) {
    target[method] = async () => {
      order.push(lane);
      return {
        success: false,
        provider: lane,
        model: 'stub',
        errorMessage: `${lane} stub failed`,
        processingTimeMs: 0,
      };
    };
  }
  return order;
}

describe('audio: configured provider name', () => {
  it('fails the job naming an unrecognised provider value and tries no lane', async () => {
    recordVendorFetches();
    const processor = new AudioProcessor({ ...vendorKeys, audioProvider: 'groqq', defaultLanguage: 'en' });
    const order = recordAttemptOrder(processor);

    const result = await processor.process(audioPath, 'audio/mpeg', { durationSeconds: 3 });

    expect(result.success).toBe(false);
    expect(result.errorMessage).toContain('"groqq"');
    expect(order).toEqual([]);
    expect(vendorHits).toEqual([]);
  });

  it('keeps Groq then OpenAI when groq is configured', async () => {
    const processor = new AudioProcessor({ ...vendorKeys, audioProvider: 'groq', defaultLanguage: 'en' });
    const order = recordAttemptOrder(processor);

    await processor.process(audioPath, 'audio/mpeg', { durationSeconds: 3 });

    expect(order).toEqual(['groq', 'openai-transcriptions']);
  });

  it('keeps the default OpenAI order when nothing is configured', async () => {
    const processor = new AudioProcessor({ ...vendorKeys, defaultLanguage: 'en' });
    const order = recordAttemptOrder(processor);

    await processor.process(audioPath, 'audio/mpeg', { durationSeconds: 3 });

    expect(order).toEqual(['openai-transcriptions', 'openai-chat', 'gemini', 'groq']);
  });

  it('treats a blank provider value as nothing configured', async () => {
    const processor = new AudioProcessor({ ...vendorKeys, audioProvider: '  ', defaultLanguage: 'en' });
    const order = recordAttemptOrder(processor);

    await processor.process(audioPath, 'audio/mpeg', { durationSeconds: 3 });

    expect(order).toEqual(['openai-transcriptions', 'openai-chat', 'gemini', 'groq']);
  });
});
