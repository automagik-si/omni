/**
 * Native Windows guard (#1846): `omni install` and `omni start` must stop
 * before their action runs on win32, and run normally elsewhere.
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Command } from 'commander';
import * as output from '../output.js';
import { NATIVE_WINDOWS_MESSAGE, WSL_DOCS_URL, refuseOnNativeWindows } from '../platform-guard.js';

class Exit extends Error {}

function guarded(platform: NodeJS.Platform): { command: Command; ran: () => boolean } {
  let ran = false;
  const command = new Command('install').exitOverride().action(() => {
    ran = true;
  });
  return { command: refuseOnNativeWindows(command, platform), ran: () => ran };
}

describe('refuseOnNativeWindows', () => {
  let restore: (() => void) | undefined;
  afterEach(() => restore?.());

  test('on win32 it exits with the WSL message before the action runs', async () => {
    const errors: string[] = [];
    const spy = spyOn(output, 'error').mockImplementation((message: string) => {
      errors.push(message);
      throw new Exit();
    });
    restore = () => spy.mockRestore();

    const { command, ran } = guarded('win32');
    await expect(command.parseAsync([], { from: 'user' })).rejects.toBeInstanceOf(Exit);
    expect(ran()).toBe(false);
    expect(errors).toEqual([NATIVE_WINDOWS_MESSAGE]);
    expect(NATIVE_WINDOWS_MESSAGE).toContain('WSL');
    expect(NATIVE_WINDOWS_MESSAGE).toContain(WSL_DOCS_URL);
  });

  test.each(['linux', 'darwin'] as const)('on %s the action runs', async (platform) => {
    const spy = spyOn(output, 'error');
    restore = () => spy.mockRestore();

    const { command, ran } = guarded(platform);
    await command.parseAsync([], { from: 'user' });
    expect(ran()).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
});
