import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { personAt, promptLine } from '../prompt.js';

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

describe('where the person can read a question', () => {
  const stream = (isTTY: boolean) => Object.assign(new PassThrough(), { isTTY });
  const terminal = stream(true);
  const file = stream(false);

  test('on stderr', () => expect(personAt(stream(true), stream(true), terminal)).toBe(terminal));
  test('on stderr, when stdout goes to a file', () => expect(personAt(stream(true), file, terminal)).toBe(terminal));
  test('on stdout, when stderr goes to a file', () => expect(personAt(stream(true), terminal, file)).toBe(terminal));
  test('nowhere, when both go to files', () => expect(personAt(stream(true), file, file)).toBeUndefined());
  test('nowhere, when nobody can type', () => expect(personAt(file, terminal, terminal)).toBeUndefined());
});

test('writes the question to the stream it was given', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const answer = promptLine('Create?', input, output);
  input.write('yes\n');
  await answer;
  expect(String(output.read())).toContain('Create?');
});
