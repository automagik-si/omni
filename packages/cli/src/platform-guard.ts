/**
 * Native Windows guard for the commands that launch the local server (#1846).
 *
 * `omni install` and `omni start` run the server through bash under PM2,
 * download a NATS build pinned for Linux and macOS only, and need a database
 * runtime that has no Windows target. On native Windows each of those fails
 * one by one, so refuse before doing anything and point at WSL instead.
 */

import type { Command } from 'commander';
import * as output from './output.js';

export const WSL_DOCS_URL = 'https://github.com/automagik-si/omni/blob/dev/docs/guides/install.md#running-on-wsl';

export const NATIVE_WINDOWS_MESSAGE = [
  'Native Windows is not supported: Omni runs on Linux or macOS.',
  'Run it inside WSL instead: open a WSL shell (for example Ubuntu, from `wsl --install`),',
  'install Omni there with the Linux steps, then run this command again inside WSL.',
  `See ${WSL_DOCS_URL}`,
].join('\n');

/** Adds a preAction hook that exits non-zero on native Windows before the command runs. */
export function refuseOnNativeWindows(command: Command, platform: NodeJS.Platform = process.platform): Command {
  return command.hook('preAction', () => {
    if (platform === 'win32') output.error(NATIVE_WINDOWS_MESSAGE);
  });
}
