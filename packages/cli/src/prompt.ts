import { createInterface } from 'node:readline';

/**
 * Ask one question. The readline interface writes to **stderr** so stdout
 * carries only command output (and stays a valid JSON document in `--json`).
 * Ctrl+C, Ctrl+D or the end of the input give an empty answer.
 */
export async function promptLine(question: string, input: NodeJS.ReadableStream = process.stdin): Promise<string> {
  const rl = createInterface({ input, output: process.stderr });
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
