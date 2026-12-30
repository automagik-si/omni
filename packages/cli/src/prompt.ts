import { createInterface } from 'node:readline';

type Stream<T> = T & { isTTY?: boolean };

/**
 * Where the person at the terminal can read a question: stderr, or stdout when stderr is redirected. Nothing when
 * nobody can answer or see it.
 */
export function personAt(
  stdin: Stream<NodeJS.ReadableStream> = process.stdin,
  stdout: Stream<NodeJS.WritableStream> = process.stdout,
  stderr: Stream<NodeJS.WritableStream> = process.stderr,
): NodeJS.WritableStream | undefined {
  if (!stdin.isTTY) return undefined;
  return [stderr, stdout].find((stream) => stream.isTTY);
}

/**
 * Ask one question. By default the readline interface writes to **stderr** so stdout
 * carries only command output (and stays a valid JSON document in `--json`).
 * Ctrl+C, Ctrl+D or the end of the input give an empty answer.
 */
export async function promptLine(
  question: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<string> {
  const rl = createInterface({ input, output });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.once('close', () => resolve(''));
      rl.question(`${question}: `, resolve);
    });
    return answer.trim();
  } finally {
    rl.close();
  }
}
