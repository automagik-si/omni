/**
 * A timeout while reading the compatible server's answer stays a timeout (#1936).
 *
 * When the attempt timer fires after the headers arrived, the body read aborts. That abort must
 * keep its timeout error, so the retry wrapper still sees a transient failure; only a body that
 * is not JSON, or JSON that fails the schema, becomes the fixed "unexpected response" message.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetAllCircuitBreakers } from '../src/circuit-breaker';
import { AudioProcessor, requestOpenAICompatibleTranscription } from '../src/processors';

const UNEXPECTED = 'OpenAI-compatible transcription returned an unexpected response';
const previousAudioTimeout = process.env.MEDIA_AUDIO_TIMEOUT_MS;

/** What the mock answers per request, in order; the last entry repeats. */
type Answer = 'stall-body' | 'ok' | 'not-json' | 'wrong-shape';
let answers: Answer[] = [];
let requestCount = 0;
let server: ReturnType<typeof Bun.serve>;
let dir: string;
let audioPath: string;

function stalledBody(): Response {
  // Headers and the first bytes arrive; the rest never does.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"text": "partial'));
    },
  });
  return new Response(stream, { headers: { 'content-type': 'application/json' } });
}

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      await req.formData();
      const answer = answers[Math.min(requestCount, answers.length - 1)] ?? 'ok';
      requestCount += 1;
      if (answer === 'stall-body') return stalledBody();
      if (answer === 'not-json') return new Response('not json at all', { status: 200 });
      if (answer === 'wrong-shape') return Response.json({ transcript: 'no text field' });
      return Response.json({ text: 'hello after retry' });
    },
  });
  dir = await mkdtemp(join(tmpdir(), 'omni-compat-body-timeout-'));
  audioPath = join(dir, 'voice.mp3');
  await writeFile(audioPath, Buffer.from('fake-audio-bytes'));
});

afterEach(() => {
  answers = [];
  requestCount = 0;
  resetAllCircuitBreakers();
  if (previousAudioTimeout === undefined) Reflect.deleteProperty(process.env, 'MEDIA_AUDIO_TIMEOUT_MS');
  else process.env.MEDIA_AUDIO_TIMEOUT_MS = previousAudioTimeout;
});

afterAll(async () => {
  server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

function request(signal?: AbortSignal) {
  return requestOpenAICompatibleTranscription({
    baseUrl: `${server.url.origin}/v1`,
    apiKey: 'test-compat-key',
    model: 'test-stt-model',
    file: new Blob([Buffer.from('fake-audio-bytes')], { type: 'audio/mpeg' }),
    fileName: 'audio.mp3',
    signal,
  });
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the promise to reject');
}

describe('requestOpenAICompatibleTranscription body read', () => {
  it('keeps the timeout error when the signal aborts while the body is read', async () => {
    answers = ['stall-body'];
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('Operation timed out after 50ms')), 50);

    const error = await rejection(request(controller.signal));

    expect(error.message).toBe('Operation timed out after 50ms');
  });

  it('maps a body that is not JSON to the fixed message', async () => {
    answers = ['not-json'];
    const error = await rejection(request());
    expect(error.message).toBe(UNEXPECTED);
  });

  it('maps JSON that fails the schema to the fixed message', async () => {
    answers = ['wrong-shape'];
    const error = await rejection(request());
    expect(error.message).toBe(UNEXPECTED);
  });
});

describe('audio job: timeout during the body read', () => {
  it('retries the attempt and succeeds on the next answer', async () => {
    process.env.MEDIA_AUDIO_TIMEOUT_MS = '200';
    answers = ['stall-body', 'ok'];
    const processor = new AudioProcessor({
      audioProvider: 'openai-compatible',
      defaultLanguage: 'en',
      openaiCompatibleBaseUrl: `${server.url.origin}/v1`,
      openaiCompatibleApiKey: 'test-compat-key',
      openaiCompatibleSttModel: 'test-stt-model',
    });

    const result = await processor.process(audioPath, 'audio/mpeg', { durationSeconds: 3 });

    expect(result.errorMessage).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.content).toBe('hello after retry');
    expect(requestCount).toBe(2);
  }, 15_000);
});
