import { expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { promptLine } from '../prompt.js';

test('gives the trimmed answer', async () => {
  const input = new PassThrough();
  const answer = promptLine('Create?', input);
  input.write(' yes \n');
  expect(await answer).toBe('yes');
});

test('a cancelled question ends with an empty answer', async () => {
  const input = new PassThrough();
  const answer = promptLine('Create?', input);
  input.end();
  expect(await Promise.race([answer, Bun.sleep(1000).then(() => 'still waiting')])).toBe('');
});
