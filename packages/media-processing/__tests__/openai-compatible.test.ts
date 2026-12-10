import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetAllCircuitBreakers } from '../src/circuit-breaker';
import { AudioProcessor, ImageProcessor } from '../src/processors';
import { createMediaProcessingService } from '../src/service';

const require = createRequire(import.meta.url);
const RealOpenAI = require('openai/index.js') as typeof import('openai').default;

const originalFetch = globalThis.fetch;

beforeAll(() => {
  // Other test files in this package mock `openai` (index.mjs) at module scope;
  // restore the real SDK from the unmocked CJS entry so this suite exercises the
  // real OpenAI SDK against our local mock HTTP server regardless of file order.
  mock.module('openai', () => ({ default: RealOpenAI, OpenAI: RealOpenAI }));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetAllCircuitBreakers();
});

describe('OpenAI-compatible media processing', () => {
  describe('AudioProcessor (openai-compatible)', () => {
    it('transcribes audio via POST <base>/audio/transcriptions with multipart fields and parses text', async () => {
      const captured: Array<{
        method: string;
        pathname: string;
        authorization: string | null;
        model: FormDataEntryValue | null;
        language: FormDataEntryValue | null;
        responseFormat: FormDataEntryValue | null;
        fileName: string | null;
        fileSize: number;
      }> = [];

      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          const form = await req.formData();
          const file = form.get('file');
          const fileSize = file instanceof Blob ? file.size : 0;
          const fileName = file instanceof File ? file.name : null;
          captured.push({
            method: req.method,
            pathname: url.pathname,
            authorization: req.headers.get('authorization'),
            model: form.get('model'),
            language: form.get('language'),
            responseFormat: form.get('response_format'),
            fileName,
            fileSize,
          });
          return Response.json({ text: '  hello from compatible server  ' });
        },
      });

      const dir = await mkdtemp(join(tmpdir(), 'omni-compat-audio-'));
      const audioPath = join(dir, 'sample.mp3');
      await writeFile(audioPath, Buffer.from('mock-audio-payload'));

      try {
        const processor = new AudioProcessor({
          audioProvider: 'openai-compatible',
          defaultLanguage: 'pt-BR',
          openaiCompatibleBaseUrl: `${server.url.origin}/v1/`,
          openaiCompatibleApiKey: 'test-compat-key',
          openaiCompatibleSttModel: 'test-stt-model',
        });

        const result = await processor.process(audioPath, 'audio/mpeg', { durationSeconds: 12 });

        expect(result.success).toBe(true);
        expect(result.content).toBe('hello from compatible server');
        expect(result.provider).toBe('openai-compatible');
        expect(result.model).toBe('test-stt-model');
        expect(result.costCents).toBe(0);
        expect(captured).toHaveLength(1);
        expect(captured[0]).toEqual({
          method: 'POST',
          pathname: '/v1/audio/transcriptions',
          authorization: 'Bearer test-compat-key',
          model: 'test-stt-model',
          language: 'pt',
          responseFormat: 'json',
          fileName: 'audio.mp3',
          fileSize: Buffer.byteLength('mock-audio-payload'),
        });
      } finally {
        server.stop(true);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('refuses audio over 25 MiB before sending any request', async () => {
      let requestCount = 0;
      const server = Bun.serve({
        port: 0,
        fetch() {
          requestCount += 1;
          return Response.json({ text: 'should never be called' });
        },
      });

      const dir = await mkdtemp(join(tmpdir(), 'omni-compat-oversize-'));
      const audioPath = join(dir, 'oversize.mp3');
      await writeFile(audioPath, Buffer.alloc(25 * 1024 * 1024 + 1));

      try {
        const processor = new AudioProcessor({
          audioProvider: 'openai-compatible',
          defaultLanguage: 'en',
          openaiCompatibleBaseUrl: `${server.url.origin}/v1`,
          openaiCompatibleApiKey: 'test-compat-key',
          openaiCompatibleSttModel: 'test-stt-model',
        });

        const result = await processor.process(audioPath, 'audio/mpeg');

        expect(result.success).toBe(false);
        expect(result.provider).toBe('openai-compatible');
        expect(result.errorMessage).toContain('exceeds provider upload limit');
        expect(requestCount).toBe(0);
      } finally {
        server.stop(true);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('fails clearly without network calls when base URL or API key is missing', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'omni-compat-missing-'));
      const audioPath = join(dir, 'sample.mp3');
      await writeFile(audioPath, Buffer.from('mock-audio'));
      const fetchCalls: string[] = [];
      globalThis.fetch = mock(async (url: string | URL | Request) => {
        fetchCalls.push(String(url));
        return Response.json({ text: 'unexpected' });
      }) as unknown as typeof fetch;

      try {
        const processor = new AudioProcessor({
          audioProvider: 'openai-compatible',
          openaiApiKey: 'test-openai-key',
          openaiCompatibleBaseUrl: undefined,
          openaiCompatibleApiKey: 'test-compat-key',
          openaiCompatibleSttModel: 'test-stt-model',
        });

        const result = await processor.process(audioPath, 'audio/mpeg');

        expect(result.success).toBe(false);
        expect(result.provider).toBe('openai-compatible');
        expect(result.errorMessage).toContain('not configured');
        expect(fetchCalls).toEqual([]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('keeps default OpenAI provider selection unchanged when OpenAI-compatible settings are unset', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'omni-compat-default-audio-'));
      const audioPath = join(dir, 'sample.mp3');
      await writeFile(audioPath, Buffer.from('mock-audio'));
      const urls: string[] = [];
      globalThis.fetch = mock(async (url: string | URL | Request) => {
        urls.push(String(url));
        return Response.json({ text: 'default openai transcript' });
      }) as unknown as typeof fetch;

      try {
        const processor = new AudioProcessor({
          openaiApiKey: 'test-openai-key',
          defaultLanguage: 'en',
        });

        const result = await processor.process(audioPath, 'audio/mpeg');

        expect(result.success).toBe(true);
        expect(result.provider).toBe('openai');
        expect(result.content).toBe('default openai transcript');
        expect(urls).toEqual(['https://api.openai.com/v1/audio/transcriptions']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('ImageProcessor (openai-compatible)', () => {
    it('describes images via the OpenAI SDK with the configured baseURL, key, and vision model', async () => {
      const captured: Array<{
        method: string;
        pathname: string;
        authorization: string | null;
        body: Record<string, unknown>;
      }> = [];

      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          const body = (await req.json()) as Record<string, unknown>;
          captured.push({
            method: req.method,
            pathname: url.pathname,
            authorization: req.headers.get('authorization'),
            body,
          });
          return Response.json({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: 1700000000,
            model: 'test-vision-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'A bicycle next to a brick wall.' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 9, total_tokens: 51 },
          });
        },
      });

      const dir = await mkdtemp(join(tmpdir(), 'omni-compat-image-'));
      const imagePath = join(dir, 'photo.jpg');
      const payload = Buffer.from('fake-jpeg-bytes');
      await writeFile(imagePath, payload);

      try {
        const processor = new ImageProcessor({
          openaiCompatibleBaseUrl: `${server.url.origin}/v1`,
          openaiCompatibleApiKey: 'test-vision-key',
          openaiCompatibleVisionModel: 'test-vision-model',
        });

        const result = await processor.process(imagePath, 'image/jpeg', { caption: 'street view' });

        expect(result.success).toBe(true);
        expect(result.provider).toBe('openai-compatible');
        expect(result.model).toBe('test-vision-model');
        expect(result.content).toBe('A bicycle next to a brick wall.');
        expect(result.costCents).toBe(0);
        expect(captured).toHaveLength(1);
        expect(captured[0]?.method).toBe('POST');
        expect(captured[0]?.pathname).toBe('/v1/chat/completions');
        expect(captured[0]?.authorization).toBe('Bearer test-vision-key');
        expect(captured[0]?.body.model).toBe('test-vision-model');
        expect(captured[0]?.body.max_completion_tokens).toBe(1024);

        const messages = captured[0]?.body.messages as Array<{
          role: string;
          content: Array<{ type: string; text?: string; image_url?: { url: string; detail: string } }>;
        }>;
        expect(messages[0]?.role).toBe('user');
        expect(messages[0]?.content[0]?.type).toBe('text');
        expect(messages[0]?.content[0]?.text).toContain('street view');
        expect(messages[0]?.content[1]).toEqual({
          type: 'image_url',
          image_url: {
            url: `data:image/jpeg;base64,${payload.toString('base64')}`,
            detail: 'high',
          },
        });
      } finally {
        server.stop(true);
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('keeps existing provider choice unchanged when OpenAI-compatible vision settings are unset or incomplete', async () => {
      let compatHits = 0;
      const compatServer = Bun.serve({
        port: 0,
        fetch() {
          compatHits += 1;
          return Response.json({ choices: [{ message: { content: 'wrong provider' } }] });
        },
      });

      const defaultHits: string[] = [];
      const defaultOpenAiServer = Bun.serve({
        port: 0,
        fetch(req) {
          defaultHits.push(new URL(req.url).pathname);
          return Response.json({
            id: 'chatcmpl-openai',
            object: 'chat.completion',
            created: 1700000000,
            model: 'gpt-5.6-luna',
            choices: [{ index: 0, message: { role: 'assistant', content: 'from openai' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          });
        },
      });

      const previousOpenAiBaseUrl = process.env.OPENAI_BASE_URL;
      process.env.OPENAI_BASE_URL = `${defaultOpenAiServer.url.origin}/v1`;

      const dir = await mkdtemp(join(tmpdir(), 'omni-compat-default-image-'));
      const imagePath = join(dir, 'photo.jpg');
      await writeFile(imagePath, Buffer.from('fake-jpeg'));

      try {
        // Base URL + key set, but vision model unset: must NOT invoke OpenAI-compatible lane.
        const processor = new ImageProcessor({
          openaiApiKey: 'test-openai-key',
          openaiCompatibleBaseUrl: `${compatServer.url.origin}/v1`,
          openaiCompatibleApiKey: 'test-compat-key',
        });

        const result = await processor.process(imagePath, 'image/jpeg');

        expect(result.success).toBe(true);
        expect(result.provider).toBe('openai');
        expect(result.content).toBe('from openai');
        expect(compatHits).toBe(0);
        expect(defaultHits).toEqual(['/v1/chat/completions']);
      } finally {
        if (previousOpenAiBaseUrl === undefined) Reflect.deleteProperty(process.env, 'OPENAI_BASE_URL');
        else process.env.OPENAI_BASE_URL = previousOpenAiBaseUrl;
        compatServer.stop(true);
        defaultOpenAiServer.stop(true);
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('createMediaProcessingService env fallbacks', () => {
    const envKeys = [
      'OPENAI_COMPATIBLE_BASE_URL',
      'OPENAI_COMPATIBLE_API_KEY',
      'OPENAI_COMPATIBLE_STT_MODEL',
      'OPENAI_COMPATIBLE_VISION_MODEL',
    ] as const;

    const savedEnv: Record<string, string | undefined> = {};

    afterAll(() => {
      for (const key of envKeys) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    it('reads OpenAI-compatible settings from environment variables when omitted from config', () => {
      for (const key of envKeys) savedEnv[key] = process.env[key];

      process.env.OPENAI_COMPATIBLE_BASE_URL = 'https://media.example.invalid/v1';
      process.env.OPENAI_COMPATIBLE_API_KEY = 'env-compat-key';
      process.env.OPENAI_COMPATIBLE_STT_MODEL = 'env-stt-model';
      process.env.OPENAI_COMPATIBLE_VISION_MODEL = 'env-vision-model';

      const service = createMediaProcessingService({});
      const config = (service as unknown as { config: Record<string, unknown> }).config;

      expect(config.openaiCompatibleBaseUrl).toBe('https://media.example.invalid/v1');
      expect(config.openaiCompatibleApiKey).toBe('env-compat-key');
      expect(config.openaiCompatibleSttModel).toBe('env-stt-model');
      expect(config.openaiCompatibleVisionModel).toBe('env-vision-model');
    });
  });
});
