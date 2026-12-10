import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCircuitBreaker, resetAllCircuitBreakers } from '../src/circuit-breaker';
import { getMediaHealthTracker, resetMediaHealthTracker } from '../src/health';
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
  resetMediaHealthTracker();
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

  it('B1: does not retry a transient-looking pairing refresh failure in the same audio job or count it against the openai-compatible breaker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-b1-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    let resolveCalls = 0;
    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        defaultLanguage: 'en',
        resolveAudioProvider: async () => 'openai-compatible',
        resolveOpenAICompatible: async () => {
          resolveCalls += 1;
          throw new Error('Pairing token refresh failed with HTTP 503 (timed out)');
        },
      });

      const result = await service.process(audioPath, 'audio/mpeg');
      expect(result.success).toBe(false);
      expect(result.provider).toBe('openai-compatible');
      expect(result.errorMessage).toContain('Pairing token refresh failed with HTTP 503');
      expect(resolveCalls).toBe(1);
      expect(getCircuitBreaker('openai-compatible').getStats().failures).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('B2: does not record a missing key or model configuration failure as a provider success', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-b2-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        defaultLanguage: 'en',
        resolveAudioProvider: async () => 'openai-compatible',
        resolveOpenAICompatible: async () => ({
          baseUrl: 'https://compat.example.invalid/v1',
          apiKey: undefined,
          sttModel: 'compat-stt-1',
        }),
      });

      const missingKeyResult = await service.process(audioPath, 'audio/mpeg');
      expect(missingKeyResult.success).toBe(false);
      expect(missingKeyResult.provider).toBe('openai-compatible');
      expect(missingKeyResult.errorMessage).toBe(
        'OpenAI-compatible client not configured (missing base URL or API key)',
      );
      expect(getCircuitBreaker('openai-compatible').getStats().successes).toBe(0);

      const report = getMediaHealthTracker().getReport();
      const compatMetrics = report.processors.find(
        (p) => p.processor === 'audio' && p.provider === 'openai-compatible',
      );
      expect(compatMetrics?.successCount ?? 0).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('B3: re-resolves OpenAI-compatible bearer, endpoint, and model before each image retry attempt', async () => {
    const attemptHits: Array<{ origin: string; authorization: string | null; model: string | null }> = [];
    let currentBearer = 'bearer-img-expiring-1';
    let currentModel = 'compat-vision-1';
    let resolveCalls = 0;

    const server1 = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { model?: string };
        attemptHits.push({
          origin: new URL(req.url).origin,
          authorization: req.headers.get('authorization'),
          model: body.model ?? null,
        });
        currentBearer = 'bearer-img-fresh-2';
        currentModel = 'compat-vision-2';
        return new Response('temporary outage', { status: 503 });
      },
    });

    const server2 = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { model?: string };
        const authHeader = req.headers.get('authorization');
        attemptHits.push({
          origin: new URL(req.url).origin,
          authorization: authHeader,
          model: body.model ?? null,
        });
        if (authHeader !== 'Bearer bearer-img-fresh-2') {
          return new Response('expired bearer', { status: 401 });
        }
        return Response.json({
          id: 'chatcmpl-retry-ok',
          object: 'chat.completion',
          created: 1700000000,
          model: body.model ?? 'compat-vision-2',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'described with refreshed image bearer' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
      },
    });

    const dir = await mkdtemp(join(tmpdir(), 'omni-media-b3-'));
    const imagePath = join(dir, 'photo.jpg');
    await writeFile(imagePath, Buffer.from('mock-jpeg-bytes'));

    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        openaiApiKey: '',
        resolveOpenAICompatible: async () => {
          resolveCalls += 1;
          return {
            baseUrl: `${resolveCalls === 1 ? server1.url.origin : server2.url.origin}/v1`,
            apiKey: currentBearer,
            visionModel: currentModel,
          };
        },
      });

      const result = await service.process(imagePath, 'image/jpeg');
      expect(result.success).toBe(true);
      expect(result.provider).toBe('openai-compatible');
      expect(result.model).toBe('compat-vision-2');
      expect(result.content).toBe('described with refreshed image bearer');
      expect(resolveCalls).toBe(2);
      expect(attemptHits).toEqual([
        { origin: server1.url.origin, authorization: 'Bearer bearer-img-expiring-1', model: 'compat-vision-1' },
        { origin: server2.url.origin, authorization: 'Bearer bearer-img-fresh-2', model: 'compat-vision-2' },
      ]);
    } finally {
      server1.stop(true);
      server2.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('C5: does not send an audio transcription request after an attempt times out during credential resolution', async () => {
    const receivedBearers: Array<string | null> = [];
    const compatServer = Bun.serve({
      port: 0,
      fetch(req) {
        const auth = req.headers.get('authorization');
        receivedBearers.push(auth);
        if (auth === 'Bearer attempt-0-bearer') {
          return new Response('temporary outage', { status: 503 });
        }
        return Response.json({ text: 'ok' });
      },
    });

    const dir = await mkdtemp(join(tmpdir(), 'omni-media-c5-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    const prevTimeout = process.env.MEDIA_AUDIO_TIMEOUT_MS;
    process.env.MEDIA_AUDIO_TIMEOUT_MS = '60';

    let releaseStalledAttempt!: () => void;
    let attempt1Started!: () => void;
    const attempt1StartedPromise = new Promise<void>((resolve) => {
      attempt1Started = resolve;
    });
    let resolveCount = 0;

    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        defaultLanguage: 'en',
        resolveAudioProvider: async () => 'openai-compatible',
        resolveOpenAICompatible: async () => {
          resolveCount += 1;
          if (resolveCount === 1) {
            return {
              baseUrl: `${compatServer.url.origin}/v1`,
              apiKey: 'attempt-0-bearer',
              sttModel: 'compat-stt-1',
            };
          }
          if (resolveCount === 2) {
            attempt1Started();
            await new Promise<void>((resolve) => {
              releaseStalledAttempt = resolve;
            });
            return {
              baseUrl: `${compatServer.url.origin}/v1`,
              apiKey: 'late-abandoned-bearer',
              sttModel: 'compat-stt-1',
            };
          }
          return {
            baseUrl: `${compatServer.url.origin}/v1`,
            apiKey: 'attempt-2-bearer',
            sttModel: 'compat-stt-1',
          };
        },
      });

      const procPromise = service.process(audioPath, 'audio/mpeg');
      await attempt1StartedPromise;
      // Wait past the 60ms attempt timeout so attempt 1 is abandoned before releasing it.
      await Bun.sleep(100);
      releaseStalledAttempt();

      const result = await procPromise;
      // Give any stray late fetch a tick to land before asserting.
      await Bun.sleep(50);

      expect(receivedBearers).not.toContain('Bearer late-abandoned-bearer');
      expect(result.success).toBe(true);
    } finally {
      if (prevTimeout === undefined) Reflect.deleteProperty(process.env, 'MEDIA_AUDIO_TIMEOUT_MS');
      else process.env.MEDIA_AUDIO_TIMEOUT_MS = prevTimeout;
      compatServer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  const visionJson = (content: string, model = 'compat-vision-1') =>
    Response.json({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 1700000000,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });

  it('F1: five audio jobs with missing configuration leave the breaker closed with 0 failures and 0 successes and do not reject a configured job right after', async () => {
    let serverHits = 0;
    const compatServer = Bun.serve({
      port: 0,
      fetch: () => {
        serverHits += 1;
        return Response.json({ text: 'transcribed after unconfigured jobs' });
      },
    });
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-f1-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    let mode: 'missing-key' | 'missing-model' | 'configured' = 'missing-key';
    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        defaultLanguage: 'en',
        resolveAudioProvider: async () => 'openai-compatible',
        resolveOpenAICompatible: async () => ({
          baseUrl: `${compatServer.url.origin}/v1`,
          apiKey: mode === 'missing-key' ? undefined : 'bearer-configured',
          sttModel: mode === 'missing-model' ? undefined : 'compat-stt-1',
        }),
      });

      for (let i = 0; i < 5; i++) {
        mode = i < 3 ? 'missing-key' : 'missing-model';
        const res = await service.process(audioPath, 'audio/mpeg');
        expect(res.success).toBe(false);
        expect(res.provider).toBe('openai-compatible');
        expect(res.errorMessage).toBe(
          i < 3
            ? 'OpenAI-compatible client not configured (missing base URL or API key)'
            : 'OpenAI-compatible STT not configured (missing model)',
        );
      }

      const breaker = getCircuitBreaker('openai-compatible');
      expect(breaker.getStats()).toEqual({ name: 'openai-compatible', state: 'closed', failures: 0, successes: 0 });
      expect(serverHits).toBe(0);

      mode = 'configured';
      const ok = await service.process(audioPath, 'audio/mpeg');
      expect(ok.success).toBe(true);
      expect(ok.content).toBe('transcribed after unconfigured jobs');
      expect(serverHits).toBe(1);
      expect(breaker.getStats()).toEqual({ name: 'openai-compatible', state: 'closed', failures: 0, successes: 1 });
    } finally {
      compatServer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('F2: retry-time pairing failure after a provider 503 stops retries without counting as a breaker failure or reopening a half-open breaker', async () => {
    let serverMode: '503' | '200' | '400' = '503';
    const compatServer = Bun.serve({
      port: 0,
      fetch: () =>
        serverMode === '503'
          ? new Response('temporary outage', { status: 503 })
          : serverMode === '400'
            ? new Response('bad audio request', { status: 400 })
            : Response.json({ text: 'probe ok' }),
    });
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-f2-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    let resolveCalls = 0;
    let failOnRetry = true;
    const service = createMediaProcessingService({
      geminiApiKey: '',
      defaultLanguage: 'en',
      resolveAudioProvider: async () => 'openai-compatible',
      resolveOpenAICompatible: async () => {
        resolveCalls += 1;
        if (failOnRetry && resolveCalls >= 2) {
          throw new Error('Pairing token refresh failed with HTTP 503 (timed out)');
        }
        return { baseUrl: `${compatServer.url.origin}/v1`, apiKey: `bearer-${resolveCalls}`, sttModel: 'compat-stt-1' };
      },
    });

    try {
      // Closed breaker: 503 on attempt 0, pairing failure on retry -> stops retries, 0 breaker failures
      const closedResult = await service.process(audioPath, 'audio/mpeg');
      expect(closedResult.success).toBe(false);
      expect(closedResult.errorMessage).toContain('Pairing token refresh failed with HTTP 503');
      expect(resolveCalls).toBe(2);
      expect(getCircuitBreaker('openai-compatible').getStats().failures).toBe(0);
      expect(getCircuitBreaker('openai-compatible').getState()).toBe('closed');

      // Genuine provider failure still counts
      serverMode = '400';
      failOnRetry = false;
      resolveCalls = 0;
      expect((await service.process(audioPath, 'audio/mpeg')).success).toBe(false);
      expect(getCircuitBreaker('openai-compatible').getStats().failures).toBe(1);

      // Half-open breaker: 503 on attempt 0, pairing failure on retry -> stays half-open, probe slot released
      resetAllCircuitBreakers();
      const halfOpenBreaker = getCircuitBreaker('openai-compatible', { failureThreshold: 1, resetTimeoutMs: 50 });
      await halfOpenBreaker.execute(() => Promise.reject(new Error('503 Service Unavailable'))).catch(() => {});
      await Bun.sleep(60);
      expect(halfOpenBreaker.getState()).toBe('half-open');

      serverMode = '503';
      failOnRetry = true;
      resolveCalls = 0;
      const halfOpenResult = await service.process(audioPath, 'audio/mpeg');
      expect(halfOpenResult.success).toBe(false);
      expect(resolveCalls).toBe(2);
      expect(halfOpenBreaker.getState()).toBe('half-open');
      expect(halfOpenBreaker.getStats().failures).toBe(1);

      serverMode = '200';
      failOnRetry = false;
      resolveCalls = 0;
      expect((await service.process(audioPath, 'audio/mpeg')).success).toBe(true);
      expect(halfOpenBreaker.getState()).toBe('closed');
    } finally {
      compatServer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('F3: retries OpenAI-compatible image description on SDK APIConnectionError with a fresh credential', async () => {
    const deadServer = Bun.serve({ port: 0, fetch: () => new Response('stopped') });
    const deadOrigin = deadServer.url.origin;
    deadServer.stop(true);

    const liveHits: Array<{ authorization: string | null; model: string | null }> = [];
    const liveServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { model?: string };
        liveHits.push({ authorization: req.headers.get('authorization'), model: body.model ?? null });
        return visionJson('described after connection error', body.model);
      },
    });
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-f3-'));
    const imagePath = join(dir, 'photo.jpg');
    await writeFile(imagePath, Buffer.from('mock-jpeg-bytes'));

    let resolveCalls = 0;
    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        openaiApiKey: '',
        resolveOpenAICompatible: async () => {
          resolveCalls += 1;
          return resolveCalls === 1
            ? { baseUrl: `${deadOrigin}/v1`, apiKey: 'bearer-img-conn-1', visionModel: 'compat-vision-1' }
            : { baseUrl: `${liveServer.url.origin}/v1`, apiKey: 'bearer-img-conn-2', visionModel: 'compat-vision-2' };
        },
      });

      const result = await service.process(imagePath, 'image/jpeg');
      expect(result.success).toBe(true);
      expect(result.model).toBe('compat-vision-2');
      expect(result.content).toBe('described after connection error');
      expect(resolveCalls).toBe(2);
      expect(liveHits).toEqual([{ authorization: 'Bearer bearer-img-conn-2', model: 'compat-vision-2' }]);
    } finally {
      liveServer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('M2: does not send an image description request after an attempt times out during credential resolution', async () => {
    const receivedBearers: Array<string | null> = [];
    const compatServer = Bun.serve({
      port: 0,
      fetch(req) {
        const auth = req.headers.get('authorization');
        receivedBearers.push(auth);
        return auth === 'Bearer attempt-0-bearer'
          ? new Response('temporary outage', { status: 503 })
          : visionJson('ok');
      },
    });
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-m2-'));
    const imagePath = join(dir, 'photo.jpg');
    await writeFile(imagePath, Buffer.from('mock-jpeg-bytes'));

    const prevTimeout = process.env.MEDIA_IMAGE_TIMEOUT_MS;
    process.env.MEDIA_IMAGE_TIMEOUT_MS = '60';
    let releaseStalledAttempt!: () => void;
    let attempt1Started!: () => void;
    const attempt1StartedPromise = new Promise<void>((resolve) => {
      attempt1Started = resolve;
    });
    let resolveCount = 0;

    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        openaiApiKey: '',
        resolveOpenAICompatible: async () => {
          resolveCount += 1;
          if (resolveCount === 1) {
            return {
              baseUrl: `${compatServer.url.origin}/v1`,
              apiKey: 'attempt-0-bearer',
              visionModel: 'compat-vision-1',
            };
          }
          if (resolveCount === 2) {
            attempt1Started();
            await new Promise<void>((resolve) => {
              releaseStalledAttempt = resolve;
            });
            return {
              baseUrl: `${compatServer.url.origin}/v1`,
              apiKey: 'late-abandoned-bearer',
              visionModel: 'compat-vision-1',
            };
          }
          return {
            baseUrl: `${compatServer.url.origin}/v1`,
            apiKey: 'attempt-2-bearer',
            visionModel: 'compat-vision-1',
          };
        },
      });

      const procPromise = service.process(imagePath, 'image/jpeg');
      await attempt1StartedPromise;
      await Bun.sleep(100);
      releaseStalledAttempt();

      const result = await procPromise;
      await Bun.sleep(50);

      expect(receivedBearers).not.toContain('Bearer late-abandoned-bearer');
      expect(result.success).toBe(true);
    } finally {
      if (prevTimeout === undefined) Reflect.deleteProperty(process.env, 'MEDIA_IMAGE_TIMEOUT_MS');
      else process.env.MEDIA_IMAGE_TIMEOUT_MS = prevTimeout;
      compatServer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Compresses retry backoff waits (1000..12500 ms in retry.ts) so a job that spends every
 * retry still finishes fast. Attempt timeouts (60 ms) and the SDK's own request timer
 * (600000 ms) fall outside that range and run unchanged.
 */
function compressRetryBackoff(): () => void {
  const realSetTimeout = globalThis.setTimeout;
  const shim = ((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
    realSetTimeout(
      handler as (...a: unknown[]) => void,
      typeof delay === 'number' && delay >= 1000 && delay <= 12500 ? 1 : delay,
      ...args,
    )) as typeof setTimeout;
  globalThis.setTimeout = shim;
  return () => {
    globalThis.setTimeout = realSetTimeout;
  };
}

function compatHealth(processor: 'audio' | 'image') {
  return getMediaHealthTracker()
    .getReport()
    .processors.find((p) => p.processor === processor && p.provider === 'openai-compatible');
}

describe('OpenAI-compatible breaker accounting for attempt timeouts (#1928)', () => {
  it('audio: a timeout during credential resolution is not counted; a timeout during the provider request is', async () => {
    let serverMode: '503' | 'hang' = '503';
    const compatServer = Bun.serve({
      port: 0,
      async fetch() {
        if (serverMode === '503') return new Response('temporary outage', { status: 503 });
        await Bun.sleep(300);
        return Response.json({ text: 'too late' });
      },
    });
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-1928a-'));
    const audioPath = join(dir, 'voice.mp3');
    await writeFile(audioPath, Buffer.from('mock-audio-bytes'));

    const prevTimeout = process.env.MEDIA_AUDIO_TIMEOUT_MS;
    process.env.MEDIA_AUDIO_TIMEOUT_MS = '60';
    const restoreTimers = compressRetryBackoff();
    const stalled: Array<() => void> = [];
    let stallOnRetry = true;
    let resolveCalls = 0;
    const config = () => ({ baseUrl: `${compatServer.url.origin}/v1`, apiKey: 'bearer-a', sttModel: 'compat-stt-1' });

    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        defaultLanguage: 'en',
        resolveAudioProvider: async () => 'openai-compatible',
        resolveOpenAICompatible: async () => {
          resolveCalls += 1;
          if (stallOnRetry && resolveCalls >= 2) {
            await new Promise<void>((resolve) => stalled.push(resolve));
          }
          return config();
        },
      });

      // Resolution phase: 503 on attempt 0, then every retry times out while resolving the credential.
      const resolutionResult = await service.process(audioPath, 'audio/mpeg');
      expect(resolutionResult.success).toBe(false);
      expect(resolutionResult.errorMessage).toContain('timed out');
      expect(resolveCalls).toBe(4);
      expect(getCircuitBreaker('openai-compatible').getStats().failures).toBe(0);
      expect(compatHealth('audio')?.failureCount ?? 0).toBe(0);

      // Request phase: credential resolves at once, every provider request outlasts the attempt timeout.
      resetAllCircuitBreakers();
      resetMediaHealthTracker();
      serverMode = 'hang';
      stallOnRetry = false;
      const requestResult = await service.process(audioPath, 'audio/mpeg');
      expect(requestResult.success).toBe(false);
      expect(requestResult.errorMessage).toContain('timed out');
      expect(getCircuitBreaker('openai-compatible').getStats().failures).toBe(1);
      expect(compatHealth('audio')?.failureCount).toBe(1);
    } finally {
      restoreTimers();
      for (const release of stalled) release();
      if (prevTimeout === undefined) Reflect.deleteProperty(process.env, 'MEDIA_AUDIO_TIMEOUT_MS');
      else process.env.MEDIA_AUDIO_TIMEOUT_MS = prevTimeout;
      compatServer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('image: a timeout during credential resolution is not counted; a timeout during the provider request is', async () => {
    let serverMode: '503' | 'hang' = '503';
    const compatServer = Bun.serve({
      port: 0,
      async fetch() {
        if (serverMode === '503') return new Response('temporary outage', { status: 503 });
        await Bun.sleep(300);
        return new Response('too late', { status: 500 });
      },
    });
    const dir = await mkdtemp(join(tmpdir(), 'omni-media-1928b-'));
    const imagePath = join(dir, 'photo.jpg');
    await writeFile(imagePath, Buffer.from('mock-jpeg-bytes'));

    const prevTimeout = process.env.MEDIA_IMAGE_TIMEOUT_MS;
    process.env.MEDIA_IMAGE_TIMEOUT_MS = '60';
    const restoreTimers = compressRetryBackoff();
    const stalled: Array<() => void> = [];
    let stallOnRetry = true;
    let resolveCalls = 0;
    const config = () => ({
      baseUrl: `${compatServer.url.origin}/v1`,
      apiKey: 'bearer-b',
      visionModel: 'compat-vision-1',
    });

    try {
      const service = createMediaProcessingService({
        geminiApiKey: '',
        openaiApiKey: '',
        resolveOpenAICompatible: async () => {
          resolveCalls += 1;
          // Call 1 feeds attempt 0; every retry re-resolves from call 2 on.
          if (stallOnRetry && resolveCalls >= 2) {
            await new Promise<void>((resolve) => stalled.push(resolve));
          }
          return config();
        },
      });

      // Resolution phase: 503 on attempt 0, then every retry times out while resolving the credential.
      const resolutionResult = await service.process(imagePath, 'image/jpeg');
      expect(resolutionResult.success).toBe(false);
      expect(resolutionResult.errorMessage).toContain('timed out');
      expect(resolveCalls).toBe(4);
      expect(getCircuitBreaker('openai-compatible').getStats().failures).toBe(0);
      expect(compatHealth('image')?.failureCount ?? 0).toBe(0);

      // Request phase: credential resolves at once, every provider request outlasts the attempt timeout.
      resetAllCircuitBreakers();
      resetMediaHealthTracker();
      serverMode = 'hang';
      stallOnRetry = false;
      const requestResult = await service.process(imagePath, 'image/jpeg');
      expect(requestResult.success).toBe(false);
      expect(requestResult.errorMessage).toContain('timed out');
      expect(getCircuitBreaker('openai-compatible').getStats().failures).toBe(1);
      expect(compatHealth('image')?.failureCount).toBe(1);
    } finally {
      restoreTimers();
      for (const release of stalled) release();
      if (prevTimeout === undefined) Reflect.deleteProperty(process.env, 'MEDIA_IMAGE_TIMEOUT_MS');
      else process.env.MEDIA_IMAGE_TIMEOUT_MS = prevTimeout;
      compatServer.stop(true);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
