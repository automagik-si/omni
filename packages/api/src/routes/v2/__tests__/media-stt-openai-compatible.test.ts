/**
 * POST /media/stt with the OpenAI-compatible STT provider (#1915, #1865 step 2).
 *
 * The provider resolves its endpoint, model and credential through the same
 * `resolveOpenAICompatibleMediaConfig` the media jobs use (static key first, then the paired
 * install credential) and transcribes against a local mock of the compatible server. A configured
 * provider that is not registered is refused instead of being swapped for the first one.
 *
 * The registry is a process-wide singleton: every test rebuilds its registrations and the file
 * leaves it empty with a neutral settings reader.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { type LogEntry, configureLogging, getLogBuffer, getLogConfig } from '@omni/core';
import { Hono } from 'hono';
import { OpenAICompatibleSttProvider } from '../../../providers/openai-compatible/stt';
import { providerRegistry } from '../../../providers/registry';
import type { ISttProvider } from '../../../providers/types';
import { type PairingSettingsReader, resolveOpenAICompatibleMediaConfig } from '../../../services/pairing';
import type { AppVariables } from '../../../types';
import { mediaRoutes } from '../media';

interface CapturedRequest {
  pathname: string;
  authorization: string | null;
  model: string | null;
  language: string | null;
  responseFormat: string | null;
  fileSize: number;
}

function textField(form: { get(name: string): unknown }, name: string): string | null {
  const value = form.get(name);
  return typeof value === 'string' ? value : null;
}

let compatServer: ReturnType<typeof Bun.serve>;
let captured: CapturedRequest[] = [];
let compatStatus = 200;
/** Body the mock answers with; `undefined` keeps the default per status. */
let compatBody: unknown;

/** A string that must never leave the upstream error body. */
const UPSTREAM_MARKER = 'upstream-body-marker-7f3c';

beforeAll(() => {
  compatServer = Bun.serve({
    port: 0,
    async fetch(req) {
      const form = await req.formData();
      const file = form.get('file');
      captured.push({
        pathname: new URL(req.url).pathname,
        authorization: req.headers.get('authorization'),
        model: textField(form, 'model'),
        language: textField(form, 'language'),
        responseFormat: textField(form, 'response_format'),
        fileSize: file instanceof Blob ? file.size : 0,
      });
      if (compatStatus !== 200) {
        const body = compatBody ?? { error: { message: 'compatible server unavailable' } };
        return Response.json(body, { status: compatStatus });
      }
      return Response.json(compatBody ?? { text: '  hello from the compatible server  ' });
    },
  });
});

afterEach(() => {
  captured = [];
  compatStatus = 200;
  compatBody = undefined;
});

afterAll(() => {
  compatServer.stop(true);
  providerRegistry.clear();
  providerRegistry.setSettings({ getString: async () => undefined });
});

function buildApp(): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>();
  app.route('/api/v2/media', mediaRoutes);
  return app;
}

function settingsReader(values: Record<string, string | undefined>): PairingSettingsReader {
  return {
    getString: async (key: string) => values[key],
    getSecret: async (key: string) => values[key],
  };
}

/** Wire the singleton registry the way createServices does, with a first provider that must stay unused. */
function wireRegistry(
  values: Record<string, string | undefined>,
  pairing?: {
    getAccessToken: (options?: { resource?: string }) => Promise<string | null>;
    isRevoked?: () => Promise<boolean>;
  },
) {
  const settings = settingsReader(values);
  const first: ISttProvider & { transcribe: ReturnType<typeof mock> } = {
    name: 'openai',
    transcribe: mock(async () => ({ text: 'from the first provider', processingMs: 1 })),
  };
  providerRegistry.clear();
  providerRegistry.setSettings({ getString: async (key: string) => values[key] });
  providerRegistry.register('stt', 'openai', first);
  providerRegistry.register(
    'stt',
    'openai-compatible',
    new OpenAICompatibleSttProvider(() => resolveOpenAICompatibleMediaConfig(settings, pairing, 'audio')),
  );
  return { first };
}

const COMPAT_SETTINGS = {
  'stt.provider': 'openai-compatible',
  'openai_compatible.api_key': 'static-compat-key',
  'stt.openai_compatible.model': 'test-stt-model',
};

/** Run `fn` while collecting the media route's log entries at every level. */
async function captureRouteLogs<T>(fn: () => Promise<T>): Promise<{ result: T; entries: LogEntry[] }> {
  const prevLevel = getLogConfig().level;
  const entries: LogEntry[] = [];
  const unsubscribe = getLogBuffer().subscribe((entry) => entries.push(entry), { modules: ['routes:media'] });
  configureLogging({ level: 'debug' });
  try {
    return { result: await fn(), entries };
  } finally {
    unsubscribe();
    configureLogging({ level: prevLevel });
  }
}

async function postStt(body: Record<string, unknown> = {}) {
  return buildApp().request('/api/v2/media/stt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      audioBase64: Buffer.from('fake-audio-bytes').toString('base64'),
      mimeType: 'audio/mpeg',
      language: 'pt-BR',
      ...body,
    }),
  });
}

describe('POST /media/stt — openai-compatible provider', () => {
  it('transcribes through the compatible server with the static key when stt.provider=openai-compatible', async () => {
    const getAccessToken = mock(async () => 'paired-bearer');
    const { first } = wireRegistry(
      {
        'stt.provider': 'openai-compatible',
        'openai_compatible.base_url': `${compatServer.url.origin}/v1/`,
        'openai_compatible.api_key': 'static-compat-key',
        'stt.openai_compatible.model': 'test-stt-model',
      },
      { getAccessToken },
    );

    const res = await postStt();

    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { provider: string; text: string } };
    expect(json.data.provider).toBe('openai-compatible');
    expect(json.data.text).toBe('hello from the compatible server');
    expect(captured).toEqual([
      {
        pathname: '/v1/audio/transcriptions',
        authorization: 'Bearer static-compat-key',
        model: 'test-stt-model',
        language: 'pt',
        responseFormat: 'json',
        fileSize: Buffer.from('fake-audio-bytes').length,
      },
    ]);
    // Static key precedence: the paired credential is never fetched.
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('uses the paired install credential through the shared resolver when no static key is set', async () => {
    const getAccessToken = mock(async (_options?: { resource?: string }) => 'paired-bearer');
    const { first } = wireRegistry(
      {
        'stt.provider': 'openai-compatible',
        'openai_compatible.base_url': `${compatServer.url.origin}/v1`,
        'stt.openai_compatible.model': 'test-stt-model',
      },
      { getAccessToken },
    );

    const res = await postStt();

    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.authorization).toBe('Bearer paired-bearer');
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(getAccessToken.mock.calls[0]?.[0]).toEqual({ resource: compatServer.url.origin });
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('fails the request when the compatible server fails, without trying another provider', async () => {
    compatStatus = 503;
    const { first } = wireRegistry({
      'stt.provider': 'openai-compatible',
      'openai_compatible.base_url': `${compatServer.url.origin}/v1`,
      'openai_compatible.api_key': 'static-compat-key',
      'stt.openai_compatible.model': 'test-stt-model',
    });

    const res = await postStt();

    expect(res.status).toBe(500);
    const json = (await res.json()) as { error: { code: string; message: string; provider: string } };
    expect(json.error.code).toBe('STT_TRANSCRIPTION_FAILED');
    expect(json.error.provider).toBe('openai-compatible');
    expect(json.error.message).toContain('503');
    expect(captured).toHaveLength(1);
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('keeps the upstream error body out of the answer and the log', async () => {
    compatStatus = 503;
    compatBody = { error: { message: `bad credential ${UPSTREAM_MARKER}` } };
    const { first } = wireRegistry({
      ...COMPAT_SETTINGS,
      'openai_compatible.base_url': `${compatServer.url.origin}/v1`,
    });

    const { result: res, entries } = await captureRouteLogs(() => postStt());

    // The failure is logged with its status, without the body.
    const logged = JSON.stringify(entries);
    expect(logged).not.toContain(UPSTREAM_MARKER);
    expect(logged).toContain('HTTP 503');
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain(UPSTREAM_MARKER);
    const json = JSON.parse(text) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('STT_TRANSCRIPTION_FAILED');
    expect(json.error.message).toBe('OpenAI-compatible transcription failed (HTTP 503)');
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('fails the request when the compatible server answers text that is not a string', async () => {
    compatBody = { text: 42, note: UPSTREAM_MARKER };
    const { first } = wireRegistry({
      ...COMPAT_SETTINGS,
      'openai_compatible.base_url': `${compatServer.url.origin}/v1`,
    });

    const res = await postStt();

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain(UPSTREAM_MARKER);
    const json = JSON.parse(text) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('STT_TRANSCRIPTION_FAILED');
    expect(json.error.message).toBe('OpenAI-compatible transcription returned an unexpected response');
    expect(captured).toHaveLength(1);
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('fails the request when a returned segment has text that is not a string', async () => {
    compatBody = { text: 'hello', language: 'en', segments: [{ text: 7, start: 0, end: 1 }] };
    const { first } = wireRegistry({
      ...COMPAT_SETTINGS,
      'openai_compatible.base_url': `${compatServer.url.origin}/v1`,
    });

    const res = await postStt({ timestamps: true });

    expect(res.status).toBe(500);
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('STT_TRANSCRIPTION_FAILED');
    expect(json.error.message).toBe('OpenAI-compatible transcription returned an unexpected response');
    expect(captured).toHaveLength(1);
    expect(captured[0]?.responseFormat).toBe('verbose_json');
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('fails with a clear reason when neither a static key nor a pairing credential is available', async () => {
    const { first } = wireRegistry(
      {
        'stt.provider': 'openai-compatible',
        'openai_compatible.base_url': `${compatServer.url.origin}/v1`,
        'stt.openai_compatible.model': 'test-stt-model',
      },
      { getAccessToken: async () => null },
    );

    const res = await postStt();

    expect(res.status).toBe(500);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toContain('no credential');
    expect(captured).toEqual([]);
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('fails with the fixed revoked reason when the pairing was revoked, without another provider', async () => {
    const { first } = wireRegistry(
      {
        'stt.provider': 'openai-compatible',
        'openai_compatible.base_url': `${compatServer.url.origin}/v1`,
        'stt.openai_compatible.model': 'test-stt-model',
      },
      { getAccessToken: async () => null, isRevoked: async () => true },
    );

    const res = await postStt();

    expect(res.status).toBe(500);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toContain('pairing was revoked by the authorization server; pair again or unpair');
    expect(captured).toEqual([]);
    expect(first.transcribe).not.toHaveBeenCalled();
  });
});

describe('POST /media/stt — provider resolution', () => {
  it('answers 400 naming the configured value when stt.provider is not registered', async () => {
    const { first } = wireRegistry({ 'stt.provider': 'nonexistent' });

    const res = await postStt();

    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string; message: string; available: string[] } };
    expect(json.error.code).toBe('PROVIDER_NOT_AVAILABLE');
    expect(json.error.message).toContain('"nonexistent"');
    expect(json.error.message).toContain('stt.provider');
    expect(json.error.available).toEqual(['openai', 'openai-compatible']);
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('answers 400 for an explicit provider that is not registered', async () => {
    const { first } = wireRegistry({});

    const res = await postStt({ provider: 'nonexistent' });

    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('PROVIDER_NOT_AVAILABLE');
    expect(json.error.message).toContain('"nonexistent"');
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('still uses the first registered provider when nothing is configured', async () => {
    const { first } = wireRegistry({});

    const res = await postStt();

    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { provider: string; text: string } };
    expect(json.data.provider).toBe('openai');
    expect(first.transcribe).toHaveBeenCalledTimes(1);
    expect(captured).toEqual([]);
  });
});

describe('POST /media/stt — env-only provider choice and request signal (#1935, #1936)', () => {
  it('routes to the compatible provider when only STT_PROVIDER names it', async () => {
    const values = {
      'openai_compatible.base_url': `${compatServer.url.origin}/v1`,
      'openai_compatible.api_key': 'static-compat-key',
      'stt.openai_compatible.model': 'test-stt-model',
    };
    const env: Record<string, string> = { STT_PROVIDER: 'openai-compatible' };
    const { first } = wireRegistry(values);
    // Same contract as SettingsService.getString: the stored value, then the env fallback name.
    providerRegistry.setSettings({
      getString: async (key: string, envFallback?: string) =>
        (values as Record<string, string | undefined>)[key] ?? (envFallback ? env[envFallback] : undefined),
    });

    const res = await postStt();

    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { provider: string } };
    expect(json.data.provider).toBe('openai-compatible');
    expect(captured).toHaveLength(1);
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it("passes the request's abort signal to the provider", async () => {
    const { first } = wireRegistry({});

    const res = await postStt();

    expect(res.status).toBe(200);
    const options = first.transcribe.mock.calls[0]?.[2] as { signal?: unknown } | undefined;
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });
});
