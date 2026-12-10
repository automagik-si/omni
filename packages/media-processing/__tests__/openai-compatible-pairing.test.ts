import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetAllCircuitBreakers } from '../src/circuit-breaker';
import { createMediaProcessingService } from '../src/service';

const require = createRequire(import.meta.url);
const RealOpenAI = require('openai/index.js') as typeof import('openai').default;

const originalFetch = globalThis.fetch;

beforeAll(() => {
  mock.module('openai', () => ({ default: RealOpenAI, OpenAI: RealOpenAI }));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetAllCircuitBreakers();
});

describe('OpenAI-compatible dynamic pairing bearer in media processing', () => {
  it('uses pairing bearer when static key is unset, prefers static key when set, and reflects pair/unpair on the next message without restart', async () => {
    const compatHits: Array<{ pathname: string; authorization: string | null; model: string | null }> = [];
    const compatServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/v1/audio/transcriptions') {
          const form = await req.formData();
          compatHits.push({
            pathname: url.pathname,
            authorization: req.headers.get('authorization'),
            model: String(form.get('model') ?? ''),
          });
          return Response.json({ text: 'transcribed via compat' });
        }
        if (url.pathname === '/v1/chat/completions') {
          const body = (await req.json()) as { model?: string };
          compatHits.push({
            pathname: url.pathname,
            authorization: req.headers.get('authorization'),
            model: body.model ?? null,
          });
          return Response.json({
            id: 'chatcmpl-1',
            object: 'chat.completion',
            created: 1700000000,
            model: body.model ?? 'vision-v1',
            choices: [
              { index: 0, message: { role: 'assistant', content: 'compat vision description' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const fallbackOpenAiHits: string[] = [];
    const fallbackOpenAiServer = Bun.serve({
      port: 0,
      fetch(req) {
        fallbackOpenAiHits.push(new URL(req.url).pathname);
        return Response.json({
          id: 'chatcmpl-fallback',
          object: 'chat.completion',
          created: 1700000000,
          model: 'gpt-5.6-luna',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'fallback openai vision' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      },
    });

    const prevOpenAiBaseUrl = process.env.OPENAI_BASE_URL;
    const prevGeminiApiKey = process.env.GEMINI_API_KEY;
    process.env.OPENAI_BASE_URL = `${fallbackOpenAiServer.url.origin}/v1`;
    process.env.GEMINI_API_KEY = 'ambient-gemini-key-should-be-ignored';

    const externalHosts: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const targetUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(targetUrl);
      if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
        externalHosts.push(parsed.hostname);
        return new Response('blocked external request in test', { status: 500 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const dir = await mkdtemp(join(tmpdir(), 'omni-media-pair-'));
    const audioPath = join(dir, 'voice.mp3');
    const imagePath = join(dir, 'photo.jpg');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));
    await writeFile(imagePath, Buffer.from('mock-jpeg-bytes'));

    // Dynamic state mutated AFTER MediaProcessingService is constructed (no restart!)
    const dynamicState: {
      baseUrl?: string;
      staticKey?: string;
      pairedBearer?: string;
      sttModel?: string;
      visionModel?: string;
      audioProvider: string;
    } = {
      baseUrl: `${compatServer.url.origin}/v1`,
      staticKey: undefined,
      pairedBearer: undefined,
      sttModel: 'compat-stt-1',
      visionModel: 'compat-vision-1',
      audioProvider: 'openai-compatible',
    };

    try {
      const service = createMediaProcessingService({
        openaiApiKey: 'fallback-openai-key',
        geminiApiKey: '',
        defaultLanguage: 'en',
        resolveAudioProvider: async () => dynamicState.audioProvider,
        resolveOpenAICompatible: async () => ({
          baseUrl: dynamicState.baseUrl,
          apiKey: dynamicState.staticKey ?? dynamicState.pairedBearer,
          sttModel: dynamicState.sttModel,
          visionModel: dynamicState.visionModel,
        }),
      });

      // 1. Unpaired + no static key: image falls back to OpenAI (unchanged behavior), audio fails clearly
      const imgUnpaired = await service.process(imagePath, 'image/jpeg');
      expect(imgUnpaired.success).toBe(true);
      expect(imgUnpaired.provider).toBe('openai');
      expect(imgUnpaired.content).toBe('fallback openai vision');
      expect(compatHits).toHaveLength(0);
      expect(fallbackOpenAiHits).toHaveLength(1);

      const audioUnpaired = await service.process(audioPath, 'audio/mpeg');
      expect(audioUnpaired.success).toBe(false);
      expect(audioUnpaired.provider).toBe('openai-compatible');
      expect(compatHits).toHaveLength(0);

      // 2. Pair the install (no restart!) -> next audio & image use the pairing bearer
      dynamicState.pairedBearer = 'bearer-token-1';

      const audioPaired = await service.process(audioPath, 'audio/mpeg');
      expect(audioPaired.success).toBe(true);
      expect(audioPaired.provider).toBe('openai-compatible');
      expect(audioPaired.content).toBe('transcribed via compat');

      const imgPaired = await service.process(imagePath, 'image/jpeg');
      expect(imgPaired.success).toBe(true);
      expect(imgPaired.provider).toBe('openai-compatible');
      expect(imgPaired.content).toBe('compat vision description');

      expect(compatHits).toEqual([
        { pathname: '/v1/audio/transcriptions', authorization: 'Bearer bearer-token-1', model: 'compat-stt-1' },
        { pathname: '/v1/chat/completions', authorization: 'Bearer bearer-token-1', model: 'compat-vision-1' },
      ]);

      // 3. Token rotates + model changes on running install -> next image uses new bearer and new model (no stale client cache!)
      dynamicState.pairedBearer = 'bearer-token-2';
      dynamicState.visionModel = 'compat-vision-2';
      const imgRotated = await service.process(imagePath, 'image/jpeg');
      expect(imgRotated.success).toBe(true);
      expect(imgRotated.model).toBe('compat-vision-2');
      expect(compatHits[2]).toEqual({
        pathname: '/v1/chat/completions',
        authorization: 'Bearer bearer-token-2',
        model: 'compat-vision-2',
      });

      // 4. Static key set -> static key wins over pairing bearer
      dynamicState.staticKey = 'static-api-key';
      const audioStatic = await service.process(audioPath, 'audio/mpeg');
      expect(audioStatic.success).toBe(true);
      expect(compatHits[3]).toEqual({
        pathname: '/v1/audio/transcriptions',
        authorization: 'Bearer static-api-key',
        model: 'compat-stt-1',
      });

      // 5. Clear static key and unpair -> takes effect on next message without restart
      dynamicState.staticKey = undefined;
      dynamicState.pairedBearer = undefined;
      const imgAfterUnpair = await service.process(imagePath, 'image/jpeg');
      expect(imgAfterUnpair.success).toBe(true);
      expect(imgAfterUnpair.provider).toBe('openai');
      expect(compatHits).toHaveLength(4);
      expect(fallbackOpenAiHits).toHaveLength(2);
      expect(externalHosts).toEqual([]);
    } finally {
      if (prevOpenAiBaseUrl === undefined) Reflect.deleteProperty(process.env, 'OPENAI_BASE_URL');
      else process.env.OPENAI_BASE_URL = prevOpenAiBaseUrl;
      if (prevGeminiApiKey === undefined) Reflect.deleteProperty(process.env, 'GEMINI_API_KEY');
      else process.env.GEMINI_API_KEY = prevGeminiApiKey;
      compatServer.stop(true);
      fallbackOpenAiServer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps unpaired installs completely unchanged with default providers and no pairing calls', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-unpaired-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    let resolverCalls = 0;
    const requestedUrls: string[] = [];
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      requestedUrls.push(String(url));
      return Response.json({ text: 'standard openai transcription' });
    }) as unknown as typeof fetch;

    try {
      const service = createMediaProcessingService({
        openaiApiKey: 'openai-key',
        geminiApiKey: '',
        audioProvider: 'openai',
        defaultLanguage: 'en',
        resolveAudioProvider: async () => 'openai',
        resolveOpenAICompatible: async () => {
          resolverCalls += 1;
          return {};
        },
      });

      const result = await service.process(audioPath, 'audio/mpeg');
      expect(result.success).toBe(true);
      expect(result.provider).toBe('openai');
      expect(result.content).toBe('standard openai transcription');
      expect(requestedUrls).toEqual(['https://api.openai.com/v1/audio/transcriptions']);
      expect(resolverCalls).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('re-resolves OpenAI-compatible bearer, endpoint, and model before each audio retry attempt', async () => {
    const attemptHits: Array<{ pathname: string; authorization: string | null; model: string }> = [];
    let currentBearer = 'bearer-expiring-1';
    let currentModel = 'compat-stt-1';
    let resolveCalls = 0;

    const compatServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const form = await req.formData();
        const authHeader = req.headers.get('authorization');
        attemptHits.push({
          pathname: url.pathname,
          authorization: authHeader,
          model: String(form.get('model') ?? ''),
        });
        if (attemptHits.length === 1) {
          // Simulate bearer expiring and model updating before the retry attempt runs
          currentBearer = 'bearer-fresh-2';
          currentModel = 'compat-stt-2';
          return new Response('temporary outage', { status: 503 });
        }
        if (authHeader !== 'Bearer bearer-fresh-2') {
          return new Response('expired bearer', { status: 401 });
        }
        return Response.json({ text: 'transcribed with refreshed bearer on retry' });
      },
    });

    const dir = await mkdtemp(join(tmpdir(), 'omni-media-retry-bearer-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        defaultLanguage: 'en',
        resolveAudioProvider: async () => 'openai-compatible',
        resolveOpenAICompatible: async () => {
          resolveCalls += 1;
          return {
            baseUrl: `${compatServer.url.origin}/v1`,
            apiKey: currentBearer,
            sttModel: currentModel,
          };
        },
      });

      const result = await service.process(audioPath, 'audio/mpeg');
      expect(result.success).toBe(true);
      expect(result.provider).toBe('openai-compatible');
      expect(result.model).toBe('compat-stt-2');
      expect(result.content).toBe('transcribed with refreshed bearer on retry');
      expect(resolveCalls).toBe(2);
      expect(attemptHits).toEqual([
        { pathname: '/v1/audio/transcriptions', authorization: 'Bearer bearer-expiring-1', model: 'compat-stt-1' },
        { pathname: '/v1/audio/transcriptions', authorization: 'Bearer bearer-fresh-2', model: 'compat-stt-2' },
      ]);
    } finally {
      compatServer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns a transcription failure result when resolveAudioProvider rejects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-provider-err-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        defaultLanguage: 'en',
        resolveAudioProvider: async () => {
          throw new Error('settings store unavailable');
        },
      });

      const result = await service.process(audioPath, 'audio/mpeg');
      expect(result.success).toBe(false);
      expect(result.processingType).toBe('transcription');
      expect(result.errorMessage).toContain('settings store unavailable');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
