import { createInterface } from 'node:readline';

/**
 * Ask one question. The readline interface writes to **stderr** so stdout
 * carries only command output (and stays a valid JSON document in `--json`).
 */
export async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(`${question}: `, resolve);
    });
    return answer.trim();
  } finally {
    rl.close();
  }
}
