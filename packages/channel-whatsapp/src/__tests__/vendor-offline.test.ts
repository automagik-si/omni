import { expect, it } from 'bun:test';

it('exercises the installed vendor in a fresh process without module mocks or live accounts', () => {
  const result = Bun.spawnSync(
    [process.execPath, '--no-env-file', `${import.meta.dir}/../../test/compat/offline-smoke.ts`],
    {
      env: { ...process.env, LOG_LEVEL: 'silent' },
      timeout: 30_000,
    },
  );
  const output = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, output).toBe(0);
  expect(output).toContain('PASS legacy credentials');
  expect(output).toContain('PASS linked-device identities');
  expect(output).toContain('PASS passkey relying party');
  expect(output).toContain('PASS passkey ceremony keeps its secret');
  expect(output).toContain('PASS compressed protobuf history');
  expect(output).toContain('PASS real media encryption');
}, 35_000);

it('loads the bundled dependency with the CLI production WASM package in both CPU modes', () => {
  const { cpSync, mkdtempSync, readFileSync, rmSync } = require('node:fs') as typeof import('node:fs');
  const { dirname, join } = require('node:path') as typeof import('node:path');
  const { tmpdir } = require('node:os') as typeof import('node:os');
  const cli = join(import.meta.dir, '../../../cli');
  const manifest = JSON.parse(readFileSync(join(cli, 'package.json'), 'utf8'));
  expect(manifest.dependencies['baileys-core']).toBeTruthy();
  const external = [...(manifest.scripts['build:server'] as string).matchAll(/--external ([\w@/.-]+)/g)].flatMap(
    (match) => ['--external', match[1] as string],
  );
  expect(external).toContain('baileys-core');
  const scratch = mkdtempSync(join(tmpdir(), 'omni-baileys-bundle-'));
  try {
    const core = dirname(dirname(Bun.resolveSync('baileys-core', cli)));
    cpSync(core, join(scratch, 'node_modules/baileys-core'), { recursive: true });
    const built = Bun.spawnSync([
      process.execPath,
      'build',
      `${import.meta.dir}/../../test/compat/bundle-smoke.ts`,
      '--target',
      'bun',
      '--outdir',
      scratch,
      ...external,
    ]);
    expect(built.exitCode, built.stderr.toString()).toBe(0);
    for (const mode of ['0', '1']) {
      const result = Bun.spawnSync([process.execPath, '--no-env-file', join(scratch, 'bundle-smoke.js')], {
        env: { ...process.env, BAILEYS_CORE_FORCE_NOSIMD: mode },
        timeout: 10_000,
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(result.stdout.toString()).toContain('PASS bundled Baileys and installed WASM');
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 35_000);
