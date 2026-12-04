/**
 * Importing `@omni/api` must not boot the server.
 *
 * `index.ts` used to call `main()` at module load, so any library import
 * (`createApp`, `createServices`, …) ran migrations, connected to NATS and bound
 * the HTTP port. Startup is now an explicit `startApiServer()` call: the direct
 * entrypoint (`bun packages/api/src/index.ts`) makes it through `import.meta.main`,
 * and the packaged CLI wrapper (`packages/cli/src/bundled-server-entry.ts`) makes it
 * after registering the bundled channel plugins.
 *
 * The runtime checks run in a child `bun` process so a regression (a boot on
 * import) cannot bind ports or open connections inside the test runner.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const INDEX_PATH = resolve(import.meta.dir, '../index.ts');
const WRAPPER_PATH = resolve(import.meta.dir, '../../../cli/src/bundled-server-entry.ts');
const BOOT_LOG = 'Starting Omni API v2';

function freePort(): number {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('probe') });
  const port = probe.port;
  probe.stop(true);
  if (typeof port !== 'number') throw new Error('no port');
  return port;
}

/** Env for a child that must never reach a real database, NATS or an external port. */
function isolatedEnv(port: number): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  // Port 1 on loopback refuses immediately: any boot attempt fails fast and loudly.
  env.DATABASE_URL = 'postgres://omni:omni@127.0.0.1:1/omni_entrypoint_import_test';
  env.NATS_URL = 'nats://127.0.0.1:1';
  env.API_HOST = '127.0.0.1';
  env.API_PORT = String(port);
  env.LOG_LEVEL = 'info';
  env.SENTRY_DSN = '';
  env.OTEL_EXPORTER_OTLP_ENDPOINT = '';
  return env;
}

function portIsFree(port: number): boolean {
  try {
    const probe = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('probe') });
    probe.stop(true);
    return true;
  } catch {
    return false;
  }
}

describe('@omni/api entrypoint', () => {
  test('importing the module exposes startApiServer and starts nothing', async () => {
    const port = freePort();
    const script = [
      `const api = await import(${JSON.stringify(INDEX_PATH)});`,
      `console.log('IMPORT_OK', typeof api.startApiServer, typeof api.createApp, typeof api.createServices);`,
    ].join('\n');

    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd: resolve(import.meta.dir, '../..'),
      env: isolatedEnv(port),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    clearTimeout(timer);
    const output = `${stdout}\n${stderr}`;

    // The child exits on its own: nothing keeps the event loop alive (no listener,
    // no DB retry loop, no NATS reconnect timer), and nothing tried to boot.
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(stdout).toContain('IMPORT_OK function function function');
    expect(output).not.toContain(BOOT_LOG);
    expect(output).not.toContain('Failed to start API server');
    expect(portIsFree(port)).toBe(true);
  }, 90_000);

  test('running index.ts directly still boots through startApiServer()', async () => {
    const port = freePort();
    const child = Bun.spawn([process.execPath, INDEX_PATH], {
      cwd: resolve(import.meta.dir, '../..'),
      env: isolatedEnv(port),
      stdout: 'pipe',
      stderr: 'pipe',
    });

    // Read until the boot log appears (the unreachable DB keeps it retrying after
    // that), then stop the child. A missing boot log fails the test at the timeout.
    let output = '';
    const decoder = new TextDecoder();
    const drain = async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) {
        output += decoder.decode(chunk);
        if (output.includes(BOOT_LOG)) return;
      }
    };
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    await Promise.race([drain(child.stdout), drain(child.stderr), child.exited]);
    clearTimeout(timer);
    child.kill('SIGKILL');
    await child.exited;

    expect(output).toContain(BOOT_LOG);
  }, 90_000);

  test('the packaged CLI wrapper boots explicitly after registering plugins', () => {
    const wrapper = readFileSync(WRAPPER_PATH, 'utf8');
    const registerAt = wrapper.indexOf('channelRegistry.register(plugin)');
    const importAt = wrapper.indexOf("const { startApiServer } = await import('@omni/api');");
    const startAt = wrapper.indexOf('await startApiServer();');

    expect(registerAt).toBeGreaterThan(-1);
    expect(importAt).toBeGreaterThan(registerAt);
    expect(startAt).toBeGreaterThan(importAt);
    // No bare side-effect import left behind.
    expect(wrapper).not.toMatch(/^await import\('@omni\/api'\);$/m);
  });
});
