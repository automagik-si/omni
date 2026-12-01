/**
 * Server Bundle Path Resolution
 *
 * Locates the bundled server index.js shipped inside the release package (automagik-omni-<v>.tgz).
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as output from './output.js';

/** Get path to the bundled server index.js relative to this binary */
export function getServerBundlePath(): string {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const distDir = dirname(thisFile);
    return join(distDir, 'server', 'index.js');
  } catch {
    // Fallback: relative to cwd (source installs / dev mode)
    return join(process.cwd(), 'dist', 'server', 'index.js');
  }
}

/** Get path to the shell launcher for PM2 */
export function getServerLauncherPath(): string {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const distDir = dirname(thisFile);
    return join(distDir, '..', 'bin', 'omni-server');
  } catch {
    return join(process.cwd(), 'bin', 'omni-server');
  }
}

/** Abort with a human-readable bundle-not-found message */
export function bundleNotFoundError(bundlePath: string): never {
  output.error(
    `Server bundle not found at: ${bundlePath}\n  This command needs Omni's release package, not the compiled binary.\n  Install: curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/main/install.sh | bash -s -- --cli\n  Or build locally: make cli-build-full`,
    undefined,
    1,
  );
}
