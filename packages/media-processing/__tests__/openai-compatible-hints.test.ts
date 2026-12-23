/**
 * The media job sends the context and glossary hints to the OpenAI-compatible server (#1917).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetAllCircuitBreakers } from '../src/circuit-breaker';
import { AudioProcessor } from '../src/processors';
import type { ProcessOptions, ProcessorConfig } from '../src/types';

let server: ReturnType<typeof Bun.serve>;
let dir: string;
let audioPath: string;
let prompts: Array<string | null> = [];

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const prompt = (await req.formData()).get('prompt');
      // Multipart encoding turns the line breaks of a field into CRLF.
      prompts.push(typeof prompt === 'string' ? prompt.replace(/\r\n/g, '\n') : null);
      return Response.json({ text: 'transcript' });
    },
  });
  dir = await mkdtemp(join(tmpdir(), 'omni-compat-hints-'));
  audioPath = join(dir, 'sample.mp3');
  await writeFile(audioPath, Buffer.from('mock-audio-payload'));
});

afterEach(() => {
  prompts = [];
  resetAllCircuitBreakers();
});

afterAll(async () => {
  server.stop(true);
  await rm(dir, { recursive: true, force: true });
});

/** Runs one media job and returns the `prompt` field the server received (null when absent). */
async function sentPrompt(options?: ProcessOptions, config?: ProcessorConfig): Promise<string | null | undefined> {
  const processor = new AudioProcessor({
    audioProvider: 'openai-compatible',
    defaultLanguage: 'pt-BR',
    openaiCompatibleBaseUrl: `${server.url.origin}/v1`,
    openaiCompatibleApiKey: 'test-compat-key',
    openaiCompatibleSttModel: 'test-stt-model',
    ...config,
  });
  const result = await processor.process(audioPath, 'audio/mpeg', options);
  expect(result.success).toBe(true);
  expect(prompts).toHaveLength(1);
  return prompts[0];
}

describe('OpenAI-compatible media job prompt hints', () => {
  it('sends no prompt field without a prompt or hints', async () => {
    expect(await sentPrompt()).toBeNull();
  });

  it('sends no prompt field when the prompt and hints are blank', async () => {
    expect(await sentPrompt({ prompt: ' ', context: ' ', glossary: [' '] })).toBeNull();
  });

  it('sends the context alone', async () => {
    expect(await sentPrompt({ context: 'support call about a delivery' })).toBe(
      'Context: support call about a delivery',
    );
  });

  it('sends the glossary alone', async () => {
    expect(await sentPrompt({ glossary: ['Acme', 'ZX-10'] })).toBe('Glossary: Acme, ZX-10');
  });

  it('uses the configured glossary by default', async () => {
    expect(await sentPrompt(undefined, { audioGlossary: ['Acme'] })).toBe('Glossary: Acme');
    prompts = [];
    expect(await sentPrompt({ glossary: [] }, { audioGlossary: ['Acme'] })).toBe('Glossary: Acme');
  });

  it('prefers the per-call glossary over the configured one', async () => {
    expect(await sentPrompt({ glossary: ['ZX-10'] }, { audioGlossary: ['Acme'] })).toBe('Glossary: ZX-10');
  });

  it('prefers the per-call prompt over the configured one and keeps the hints', async () => {
    const config = { audioPrompt: 'configured prompt', audioGlossary: ['Acme'] };

    expect(await sentPrompt({ context: 'support call' }, config)).toBe(
      'configured prompt\n\nContext: support call\n\nGlossary: Acme',
    );
    prompts = [];
    expect(await sentPrompt({ prompt: 'call prompt', context: 'support call' }, config)).toBe(
      'call prompt\n\nContext: support call\n\nGlossary: Acme',
    );
  });

  it('keeps the prompt within 4,000 characters and a long context does not push the glossary out', async () => {
    const long = await sentPrompt({ context: 'x'.repeat(10_000), glossary: ['Acme'] });
    expect(long?.length ?? 0).toBeLessThanOrEqual(4000);
    expect(long).toContain('Glossary: Acme');
    prompts = [];
    expect(await sentPrompt({ prompt: 'p'.repeat(10_000), context: 'support call' })).toBe('p'.repeat(4000));
  });
});
