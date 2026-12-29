/**
 * Tests for TTS Service
 *
 * Unit tests with mocked ElevenLabs API.
 * @see send-tts wish
 */

import { describe, expect, mock, test } from 'bun:test';
import type { TTSSettingsReader } from '../services/tts';
import { TTSService } from '../services/tts';

/** Create a mock settings reader that falls back to env vars */
function createMockSettings(overrides: Record<string, string> = {}): TTSSettingsReader {
  return {
    async getSecret(key: string, envFallback?: string) {
      if (overrides[key]) return overrides[key];
      if (envFallback) return process.env[envFallback] || undefined;
      return undefined;
    },
    async getString(key: string, envFallback?: string, defaultValue?: string) {
      if (overrides[key]) return overrides[key];
      if (envFallback) {
        const envValue = process.env[envFallback];
        if (envValue) return envValue;
      }
      return defaultValue;
    },
  };
}

describe('TTSService', () => {
  describe('synthesize', () => {
    test('throws when ELEVENLABS_API_KEY is not set', async () => {
      const originalKey = process.env.ELEVENLABS_API_KEY;
      // An empty value stands for "unset": the code under test reads this env var itself and
      // treats a falsy value as absent (assigning undefined would leave the string "undefined").
      process.env.ELEVENLABS_API_KEY = '';

      const service = new TTSService(createMockSettings());

      try {
        await expect(service.synthesize('Hello world')).rejects.toThrow('ElevenLabs API key not configured');
      } finally {
        if (originalKey) {
          process.env.ELEVENLABS_API_KEY = originalKey;
        } else {
          process.env.ELEVENLABS_API_KEY = '';
        }
      }
    });

    test('throws on ElevenLabs API error', async () => {
      const originalKey = process.env.ELEVENLABS_API_KEY;
      process.env.ELEVENLABS_API_KEY = 'test-key';

      // Mock fetch to simulate API error
      const originalFetch = globalThis.fetch;
      globalThis.fetch = mock(() =>
        Promise.resolve(new Response('Unauthorized', { status: 401, statusText: 'Unauthorized' })),
      ) as unknown as typeof fetch;

      const service = new TTSService(createMockSettings());

      try {
        await expect(service.synthesize('Hello world')).rejects.toThrow('ElevenLabs API error (401)');
      } finally {
        globalThis.fetch = originalFetch;
        if (originalKey) {
          process.env.ELEVENLABS_API_KEY = originalKey;
        } else {
          Reflect.deleteProperty(process.env, 'ELEVENLABS_API_KEY');
        }
      }
    });

    test('calls ElevenLabs with correct parameters', async () => {
      const originalKey = process.env.ELEVENLABS_API_KEY;
      process.env.ELEVENLABS_API_KEY = 'test-key';

      let capturedUrl = '';
      let capturedBody: Record<string, unknown> = {};
      let capturedHeaders: Record<string, string> = {};

      const originalFetch = globalThis.fetch;
      globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = url.toString();
        capturedBody = JSON.parse(init?.body as string);
        capturedHeaders = Object.fromEntries(Object.entries(init?.headers as Record<string, string>));

        // Return a small valid MP3 header (not real audio, but enough for the test)
        // The ffmpeg conversion will fail, which is expected in unit tests
        return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }) as unknown as typeof fetch;

      const service = new TTSService(createMockSettings());

      try {
        // This will succeed the ElevenLabs call but fail at ffmpeg conversion
        // (expected in unit tests without ffmpeg)
        await service.synthesize('Hello world', {
          voiceId: 'test-voice',
          modelId: 'eleven_v3',
          stability: 0.6,
          similarityBoost: 0.8,
        });
      } catch {
        // ffmpeg failure is expected in unit tests
      }

      // Verify the ElevenLabs API was called correctly
      expect(capturedUrl).toContain('https://api.elevenlabs.io/v1/text-to-speech/test-voice');
      expect(capturedHeaders['xi-api-key']).toBe('test-key');
      expect(capturedHeaders['Content-Type']).toBe('application/json');
      expect(capturedBody.text).toBe('Hello world');
      expect(capturedBody.model_id).toBe('eleven_v3');
      expect((capturedBody.voice_settings as Record<string, number>).stability).toBe(0.6);
      expect((capturedBody.voice_settings as Record<string, number>).similarity_boost).toBe(0.8);

      globalThis.fetch = originalFetch;
      if (originalKey) {
        process.env.ELEVENLABS_API_KEY = originalKey;
      } else {
        Reflect.deleteProperty(process.env, 'ELEVENLABS_API_KEY');
      }
    });

    test('uses default voice and model when not specified', async () => {
      const originalKey = process.env.ELEVENLABS_API_KEY;
      const originalVoice = process.env.ELEVENLABS_DEFAULT_VOICE;
      process.env.ELEVENLABS_API_KEY = 'test-key';
      process.env.ELEVENLABS_DEFAULT_VOICE = '';

      let capturedUrl = '';
      let capturedBody: Record<string, unknown> = {};

      const originalFetch = globalThis.fetch;
      globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = _url.toString();
        capturedBody = JSON.parse(init?.body as string);
        return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }) as unknown as typeof fetch;

      const service = new TTSService(createMockSettings());

      try {
        await service.synthesize('Test');
      } catch {
        // ffmpeg failure expected
      }

      // Default voice ID
      expect(capturedUrl).toContain('6WwXjDDEMyNmFG95zycZ');
      // Default model
      expect(capturedBody.model_id).toBe('eleven_v3');
      // Default settings
      expect((capturedBody.voice_settings as Record<string, number>).stability).toBe(0.5);
      expect((capturedBody.voice_settings as Record<string, number>).similarity_boost).toBe(0.75);

      globalThis.fetch = originalFetch;
      if (originalKey) {
        process.env.ELEVENLABS_API_KEY = originalKey;
      } else {
        Reflect.deleteProperty(process.env, 'ELEVENLABS_API_KEY');
      }
      if (originalVoice) {
        process.env.ELEVENLABS_DEFAULT_VOICE = originalVoice;
      }
    });

    test('uses ELEVENLABS_DEFAULT_VOICE env var when set', async () => {
      const originalKey = process.env.ELEVENLABS_API_KEY;
      const originalVoice = process.env.ELEVENLABS_DEFAULT_VOICE;
      process.env.ELEVENLABS_API_KEY = 'test-key';
      process.env.ELEVENLABS_DEFAULT_VOICE = 'custom-voice-id';

      let capturedUrl = '';

      const originalFetch = globalThis.fetch;
      globalThis.fetch = mock(async (url: string | URL | Request) => {
        capturedUrl = url.toString();
        return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg' },
        });
      }) as unknown as typeof fetch;

      const service = new TTSService(createMockSettings());

      try {
        await service.synthesize('Test');
      } catch {
        // ffmpeg failure expected
      }

      expect(capturedUrl).toContain('custom-voice-id');

      globalThis.fetch = originalFetch;
      if (originalKey) {
        process.env.ELEVENLABS_API_KEY = originalKey;
      } else {
        Reflect.deleteProperty(process.env, 'ELEVENLABS_API_KEY');
      }
      if (originalVoice) {
        process.env.ELEVENLABS_DEFAULT_VOICE = originalVoice;
      } else {
        Reflect.deleteProperty(process.env, 'ELEVENLABS_DEFAULT_VOICE');
      }
    });

    /** Runs one synthesize against a fake ElevenLabs that answers `status`; returns the voice asked for and the error. */
    async function askedVoice(settings: Record<string, string>, voiceId?: string, status = 402) {
      const originalFetch = globalThis.fetch;
      let voice = '';
      globalThis.fetch = mock(async (url: string | URL | Request) => {
        voice = url.toString().split('/').pop() ?? '';
        return new Response('refused', { status });
      }) as unknown as typeof fetch;
      try {
        const service = new TTSService(createMockSettings({ 'elevenlabs.api_key': 'test-key', ...settings }));
        const error = await service.synthesize('Test', { voiceId }).then(
          () => undefined,
          (err: Error) => err,
        );
        return { voice, message: error?.message ?? '' };
      } finally {
        globalThis.fetch = originalFetch;
      }
    }

    test('an install that stored the expired default voice gets the new default', async () => {
      const { voice } = await askedVoice({ 'elevenlabs.default_voice': 'JBFqnCBsd6RMkjVDRZzb' });
      expect(voice).toBe('6WwXjDDEMyNmFG95zycZ');
    });

    test('a voice from the environment wins over a built-in one stored at first start', async () => {
      const original = process.env.ELEVENLABS_DEFAULT_VOICE;
      process.env.ELEVENLABS_DEFAULT_VOICE = 'env-voice';
      try {
        for (const stored of ['JBFqnCBsd6RMkjVDRZzb', '6WwXjDDEMyNmFG95zycZ']) {
          expect((await askedVoice({ 'elevenlabs.default_voice': stored })).voice).toBe('env-voice');
        }
        expect((await askedVoice({ 'elevenlabs.default_voice': 'my-voice' })).voice).toBe('my-voice');
      } finally {
        process.env.ELEVENLABS_DEFAULT_VOICE = original ?? '';
      }
    });

    test('a voice somebody chose is used as it is', async () => {
      expect((await askedVoice({ 'elevenlabs.default_voice': 'my-voice' })).voice).toBe('my-voice');
      expect((await askedVoice({}, 'JBFqnCBsd6RMkjVDRZzb')).voice).toBe('JBFqnCBsd6RMkjVDRZzb');
    });

    test('says how to choose a voice when ElevenLabs refuses the built-in one', async () => {
      const hint = 'elevenlabs.default_voice';
      expect((await askedVoice({})).message).toContain(hint);
      expect((await askedVoice({}, undefined, 404)).message).toContain(hint);
      expect((await askedVoice({}, undefined, 401)).message).not.toContain(hint);
      expect((await askedVoice({}, undefined, 500)).message).not.toContain(hint);
      expect((await askedVoice({}, 'my-voice')).message).not.toContain(hint);
    });

    test('marks 5xx errors as recoverable', async () => {
      const originalKey = process.env.ELEVENLABS_API_KEY;
      process.env.ELEVENLABS_API_KEY = 'test-key';

      const originalFetch = globalThis.fetch;
      globalThis.fetch = mock(() =>
        Promise.resolve(new Response('Internal Server Error', { status: 500 })),
      ) as unknown as typeof fetch;

      const service = new TTSService(createMockSettings());

      try {
        await service.synthesize('Hello');
        expect(true).toBe(false); // Should not reach here
      } catch (error: unknown) {
        const err = error as { recoverable: boolean; code: string };
        expect(err.recoverable).toBe(true);
        expect(err.code).toBe('CHANNEL_SEND_FAILED');
      }

      globalThis.fetch = originalFetch;
      if (originalKey) {
        process.env.ELEVENLABS_API_KEY = originalKey;
      } else {
        Reflect.deleteProperty(process.env, 'ELEVENLABS_API_KEY');
      }
    });
  });
});
