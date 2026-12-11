/**
 * OpenAI-compatible STT provider: bounded request and prompt hints (#1936).
 *
 * - The outbound request carries an abort signal: it ends at the media audio timeout and when the
 *   caller's own signal aborts, so a server that never answers does not hold the request open.
 * - `context` and `glossary` reach the server in a bounded prompt; with neither, the prompt is
 *   exactly what it was.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { OpenAICompatibleSttProvider } from './stt';

const previousAudioTimeout = process.env.MEDIA_AUDIO_TIMEOUT_MS;

let server: ReturnType<typeof Bun.serve>;
let prompts: Array<string | null> = [];
let hang = false;
/** Resolvers for requests the mock is holding open; released on teardown. */
let held: Array<() => void> = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const form = await req.formData();
      const prompt = form.get('prompt');
      // Multipart encoding sends line breaks as CRLF; compare them as plain newlines.
      prompts.push(typeof prompt === 'string' ? prompt.replace(/\r\n/g, '\n') : null);
      if (hang) {
        await new Promise<void>((resolve) => held.push(resolve));
      }
      return Response.json({ text: 'ok' });
    },
  });
});

afterEach(() => {
  for (const release of held) release();
  held = [];
  prompts = [];
  hang = false;
  if (previousAudioTimeout === undefined) Reflect.deleteProperty(process.env, 'MEDIA_AUDIO_TIMEOUT_MS');
  else process.env.MEDIA_AUDIO_TIMEOUT_MS = previousAudioTimeout;
});

afterAll(() => {
  server.stop(true);
});

function provider() {
  return new OpenAICompatibleSttProvider(async () => ({
    baseUrl: `${server.url.origin}/v1`,
    apiKey: 'test-compat-key',
    sttModel: 'test-stt-model',
  }));
}

const audio = Buffer.from('fake-audio-bytes');

async function settleWithin(promise: Promise<unknown>, ms: number): Promise<'resolved' | 'rejected' | 'pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<'pending'>((resolve) => {
    timer = setTimeout(() => resolve('pending'), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => 'resolved' as const,
        () => 'rejected' as const,
      ),
      pending,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('OpenAICompatibleSttProvider request bound (H1)', () => {
  it('aborts a request the server never answers after the media audio timeout', async () => {
    process.env.MEDIA_AUDIO_TIMEOUT_MS = '100';
    hang = true;

    const outcome = await settleWithin(provider().transcribe(audio, 'audio/mpeg'), 2_000);

    expect(outcome).toBe('rejected');
  });

  it('aborts the request when the caller signal aborts', async () => {
    hang = true;
    const controller = new AbortController();
    const call = provider().transcribe(audio, 'audio/mpeg', { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);

    const outcome = await settleWithin(call, 2_000);

    expect(outcome).toBe('rejected');
  });
});

describe('OpenAICompatibleSttProvider prompt hints (H2)', () => {
  it('keeps the prompt unchanged when neither context nor glossary is given', async () => {
    await provider().transcribe(audio, 'audio/mpeg', { prompt: '  speaker notes  ' });
    await provider().transcribe(audio, 'audio/mpeg');

    expect(prompts).toEqual(['speaker notes', null]);
  });

  it('sends context and glossary with the prompt', async () => {
    await provider().transcribe(audio, 'audio/mpeg', {
      prompt: 'speaker notes',
      context: 'support call about a delivery',
      glossary: ['Acme', ' ', 'ZX-10'],
    });

    expect(prompts).toEqual(['speaker notes\n\nContext: support call about a delivery\n\nGlossary: Acme, ZX-10']);
  });

  it('sends the hints alone when no prompt is given', async () => {
    await provider().transcribe(audio, 'audio/mpeg', { glossary: ['Acme'] });

    expect(prompts).toEqual(['Glossary: Acme']);
  });

  it('bounds the prompt length', async () => {
    await provider().transcribe(audio, 'audio/mpeg', {
      context: 'x'.repeat(10_000),
      glossary: Array.from({ length: 2_000 }, (_, i) => `term${i}`),
    });

    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.length ?? 0).toBeLessThanOrEqual(4000);
    expect(prompts[0]).toContain('Glossary: term0');
  });
});
