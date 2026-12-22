/**
 * install command tests
 *
 * Focuses on the pure/exported helpers where we can assert without spawning
 * pm2 or mutating the real filesystem:
 *
 *   - `buildAgentHandoffBlock` — exact content contract for the agent-first
 *     stdout block that the wish pins to literal substrings
 *   - `detectReinstall` — signal-based reinstall detection (config, pm2,
 *     data dir) with stubbed deps
 *   - `installPm2Logrotate` — idempotent skip + sequential `pm2 set` calls
 *   - `createInstallCommand` — flag wiring (--force-cleanup, deprecated
 *     --non-interactive, etc.)
 *
 * `runInstall` end-to-end is covered by the qa script in scripts/ (real pm2
 * + real pgserve) — unit tests cannot meaningfully mock that whole stack.
 *
 * Written for the 2026-04-09 `omni-install-resilience` wish.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as installCmd from '../commands/install.js';
import { buildAgentHandoffBlock, createInstallCommand } from '../commands/install.js';
import {
  getConfigPath,
  loadServerConfig,
  saveLocalRuntimeConfig,
  saveServerConfig,
  setConfigValue,
} from '../config.js';
import * as installHelpers from '../install-helpers.js';
import {
  buildSystemdNatsUnit,
  natsBindDriftWarning,
  recreateManagedNatsForUpdate,
  resolveManagedNatsHost,
} from '../install-helpers.js';
import { canonicalPgserveInstallHint } from '../lib/canonical-pgserve-binary.js';
import * as embeddedMigration from '../lib/embedded-canonical-migration.js';
import { NATS_BINARY_PATH } from '../nats-install.js';
import { buildNatsServerArgs } from '../nats-server-args.js';
import * as output from '../output.js';
import * as pm2 from '../pm2.js';
import { PM2_PROCESSES, buildPm2StartArgs } from '../pm2.js';
import { getServerBundlePath } from '../server-bundle.js';

// ---------------------------------------------------------------------------
// Agent handoff banner — literal-substring contract
// ---------------------------------------------------------------------------

describe('buildAgentHandoffBlock', () => {
  const cfg = {
    port: 8882,
    dataDir: '/home/test/.omni/data',
    databaseUrl: 'postgresql://postgres:postgres@localhost:9432/omni',
    apiKey: 'omni_sk_test-key',
  };

  test('contains the literal pm2-describe verification command', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key');
    expect(block).toContain('pm2 describe omni-api');
    expect(block).toContain('pm2 describe omni-nats');
  });

  test('contains the literal "load the /omni skill" instruction', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key');
    expect(block).toContain('Load the /omni skill');
  });

  test('contains the literal "omni instances create" next-step command', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key');
    expect(block).toContain('omni instances create');
  });

  test('addresses the agent, not a human', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key');
    expect(block).toContain('For the agent running this install');
  });

  test('references the preserved data directory path', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key');
    expect(block).toContain(cfg.dataDir);
    expect(block).toContain('preserved across reinstalls');
  });

  test('contains zero ANSI escape sequences', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key');
    // Any ESC character would be an ANSI opener.
    const ansiOpener = `${String.fromCharCode(27)}[`;
    expect(block.includes(ansiOpener)).toBe(false);
  });

  test('contains no interactive "[Y/n]" prompts', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key');
    expect(block).not.toMatch(/\[Y\/n\]/i);
    expect(block).not.toMatch(/\[y\/N\]/i);
  });

  test('displays the api key value the caller passed in', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_freshly-generated');
    expect(block).toContain('omni_sk_freshly-generated');
  });

  test('displays a masked key when the caller passed a mask', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_****');
    expect(block).toContain('omni_sk_****');
  });

  test('the port appears in the localhost URL', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key');
    expect(block).toContain(`http://localhost:${cfg.port}`);
  });
});

// ---------------------------------------------------------------------------
// Reinstall detection — data-dir signal
// ---------------------------------------------------------------------------

describe('detectReinstall — data dir signal', () => {
  // Per-process path: concurrent runs from sibling worktrees must not rm each other's fixture.
  const FIXTURE_ROOT = join(tmpdir(), `omni-install-test-datadir-${process.pid}`);
  let restorePm2Probe = () => {};

  beforeEach(() => {
    // Data-dir assertions do not need a real PM2 daemon or its subprocess startup.
    const probe = spyOn(pm2, 'capturePm2').mockResolvedValue({ code: 0, stdout: '[]' });
    restorePm2Probe = () => probe.mockRestore();
    rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  });

  afterEach(() => {
    restorePm2Probe();
    rmSync(FIXTURE_ROOT, { recursive: true, force: true });
  });

  test('non-existent data dir returns isReinstall: false (assuming no other signals)', async () => {
    const { detectReinstall } = await import('../install-helpers.js');
    const res = await detectReinstall(FIXTURE_ROOT);
    // hasDataDir MUST be false
    expect(res.hasDataDir).toBe(false);
    // Host config may exist; the PM2 probe is stubbed. Only the absence of
    // the data-dir signal is asserted here.
  });

  test('empty data dir returns hasDataDir: false', async () => {
    mkdirSync(FIXTURE_ROOT, { recursive: true });
    const { detectReinstall } = await import('../install-helpers.js');
    const res = await detectReinstall(FIXTURE_ROOT);
    expect(res.hasDataDir).toBe(false);
  });

  test('data dir with only .DS_Store returns hasDataDir: false', async () => {
    mkdirSync(FIXTURE_ROOT, { recursive: true });
    writeFileSync(join(FIXTURE_ROOT, '.DS_Store'), 'mac cruft');
    const { detectReinstall } = await import('../install-helpers.js');
    const res = await detectReinstall(FIXTURE_ROOT);
    expect(res.hasDataDir).toBe(false);
  });

  test('data dir with a real file returns hasDataDir: true and isReinstall: true', async () => {
    mkdirSync(FIXTURE_ROOT, { recursive: true });
    writeFileSync(join(FIXTURE_ROOT, 'PG_VERSION'), '17\n');
    const { detectReinstall } = await import('../install-helpers.js');
    const res = await detectReinstall(FIXTURE_ROOT);
    expect(res.hasDataDir).toBe(true);
    // Single signal is sufficient
    expect(res.isReinstall).toBe(true);
  });

  test('data dir with a nested subdirectory returns hasDataDir: true', async () => {
    mkdirSync(join(FIXTURE_ROOT, 'pgserve'), { recursive: true });
    const { detectReinstall } = await import('../install-helpers.js');
    const res = await detectReinstall(FIXTURE_ROOT);
    expect(res.hasDataDir).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Managed NATS bind address (PM2 path)
// ---------------------------------------------------------------------------

describe('omni install — managed NATS bind address', () => {
  // startServices() spawns pm2, so assert the exact expression it evaluates —
  // resolveManagedNatsHost(loadServerConfig()) — against a sandboxed config,
  // then the args it hands pm2.
  const CONFIG_DIR_ENV = 'OMNI_CONFIG_DIR';
  let sandbox: string | undefined;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    savedConfigDir = process.env[CONFIG_DIR_ENV];
    sandbox = mkdtempSync(join(tmpdir(), 'omni-install-nats-host-'));
    process.env[CONFIG_DIR_ENV] = sandbox;
  });

  afterEach(() => {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
    sandbox = undefined;
    if (savedConfigDir === undefined) delete process.env[CONFIG_DIR_ENV];
    else process.env[CONFIG_DIR_ENV] = savedConfigDir;
  });

  function installNatsScriptArgs(): string[] {
    const natsArgs = buildPm2StartArgs({
      kind: 'nats',
      script: '/tmp/nats-server',
      name: PM2_PROCESSES.nats,
      scriptArgs: buildNatsServerArgs({
        natsDataDir: '/tmp/data/nats',
        host: resolveManagedNatsHost(loadServerConfig()),
      }),
    });
    return natsArgs.slice(natsArgs.indexOf('--') + 1);
  }

  test('fresh install (no config) binds omni-nats to 127.0.0.1', () => {
    expect(installNatsScriptArgs()).toEqual(['-js', '-sd', '/tmp/data/nats', '-a', '127.0.0.1']);
  });

  test('reinstall honours a configured server.natsHost', () => {
    setConfigValue('server.natsHost', '10.0.0.5');
    expect(installNatsScriptArgs()).toEqual(['-js', '-sd', '/tmp/data/nats', '-a', '10.0.0.5']);
  });

  test('install.ts recreates omni-nats through the shared launcher, not inline', () => {
    const src = readFileSync(new URL('../commands/install.ts', import.meta.url).pathname, 'utf-8');
    expect(src).toContain('resolveManagedNatsHost(loadServerConfig())');
    expect(src).toContain('startManagedNats({ dataDir: cfg.dataDir, host: natsHost })');
    expect(src).not.toContain("'-js'");
    // startManagedNats already deletes omni-nats quietly; a second, noisy delete is redundant.
    expect(src).not.toContain("runPm2(['delete', PM2_PROCESSES.nats])");
  });
});

describe('recreateManagedNatsForUpdate (omni update)', () => {
  function fakePm2(code = 0) {
    const calls: string[][] = [];
    return {
      calls,
      runPm2: async (args: string[]) => {
        calls.push(args);
        return code;
      },
    };
  }

  test('recreates omni-nats with the configured bind address instead of pm2 restart', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'omni-update-nats-'));
    const pm2 = fakePm2();
    try {
      const code = await recreateManagedNatsForUpdate(
        { dataDir, natsHost: '127.0.0.1' },
        { runPm2: pm2.runPm2, quietPm2: pm2.runPm2, binaryExists: () => true },
      );
      expect(code).toBe(0);
      expect(pm2.calls[0]).toEqual(['delete', PM2_PROCESSES.nats]);
      expect(pm2.calls[1]?.slice(pm2.calls[1].indexOf('--') + 1)).toEqual([
        '-js',
        '-sd',
        join(dataDir, 'nats'),
        '-a',
        '127.0.0.1',
      ]);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('returns null (caller restarts as before) when the managed binary is missing', async () => {
    const pm2 = fakePm2();
    const code = await recreateManagedNatsForUpdate(
      { dataDir: '/tmp/unused', natsHost: '127.0.0.1' },
      { runPm2: pm2.runPm2, quietPm2: pm2.runPm2, binaryExists: () => false },
    );
    expect(code).toBeNull();
    expect(pm2.calls).toHaveLength(0);
  });

  test('returns null without touching pm2 when the stored server.natsHost is invalid', async () => {
    const pm2 = fakePm2();
    const warnings: string[] = [];
    const code = await recreateManagedNatsForUpdate(
      { dataDir: '/tmp/unused', natsHost: 'bad host' },
      { runPm2: pm2.runPm2, quietPm2: pm2.runPm2, binaryExists: () => true, warn: (m) => warnings.push(m) },
    );
    expect(code).toBeNull();
    expect(pm2.calls).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('previous arguments');
  });

  test('omni update collects restart warnings and prints them after the spinner stops', () => {
    const src = readFileSync(new URL('../commands/update.ts', import.meta.url).pathname, 'utf-8');
    expect(src).toContain('warn: (message) => warnings.push(message)');
    const stop = src.indexOf('restartSpinner.stop();');
    expect(stop).toBeGreaterThan(-1);
    expect(src.indexOf('for (const warning of restartWarnings) output.warn(warning);')).toBeGreaterThan(stop);
  });
});

describe('natsBindDriftWarning (omni restart / doctor)', () => {
  const ARGS = ['-js', '-sd', '/tmp/data/nats'];

  test('null when omni-nats runs with the configured address', () => {
    expect(natsBindDriftWarning([...ARGS, '-a', '127.0.0.1'], {})).toBeNull();
    expect(natsBindDriftWarning([...ARGS, '--addr', '10.0.0.5'], { natsHost: '10.0.0.5' })).toBeNull();
  });

  test('a process without -a listens on all interfaces', () => {
    expect(natsBindDriftWarning(ARGS, { natsHost: '0.0.0.0' })).toBeNull();
    const warning = natsBindDriftWarning(ARGS, {});
    expect(warning).toContain('listens on 0.0.0.0, but server.natsHost is 127.0.0.1');
    expect(warning).toContain('omni stop && omni start');
  });

  test('warns when the configured address changed after the process was created', () => {
    expect(natsBindDriftWarning([...ARGS, '-a', '127.0.0.1'], { natsHost: '0.0.0.0' })).toContain(
      'listens on 127.0.0.1, but server.natsHost is 0.0.0.0',
    );
  });

  test('null when the running args are unknown or the stored host is invalid', () => {
    expect(natsBindDriftWarning(undefined, {})).toBeNull();
    expect(natsBindDriftWarning(ARGS, { natsHost: 'bad host' })).toBeNull();
  });

  test('omni restart warns instead of recreating omni-nats', () => {
    const src = readFileSync(new URL('../commands/restart.ts', import.meta.url).pathname, 'utf-8');
    expect(src).toContain("runPm2(['restart', PM2_PROCESSES.api, PM2_PROCESSES.nats], env)");
    expect(src).toContain('natsBindDriftWarning(await getRunningNatsArgs(), serverConfig)');
  });
});

// ---------------------------------------------------------------------------
// systemd unit (--systemd)
// ---------------------------------------------------------------------------

describe('buildSystemdNatsUnit', () => {
  function execStart(unit: string): string {
    const line = unit.split('\n').find((l) => l.startsWith('ExecStart='));
    if (!line) throw new Error('unit has no ExecStart= line');
    return line;
  }

  test('default bind address: quoted -js -sd <dataDir>/nats -a 127.0.0.1', () => {
    expect(execStart(buildSystemdNatsUnit('/var/lib/omni', '127.0.0.1'))).toBe(
      `ExecStart="${NATS_BINARY_PATH}" "-js" "-sd" "/var/lib/omni/nats" "-a" "127.0.0.1"`,
    );
  });

  test('custom bind address is passed after -a', () => {
    expect(execStart(buildSystemdNatsUnit('/var/lib/omni', '0.0.0.0'))).toEndWith('"-a" "0.0.0.0"');
    expect(execStart(buildSystemdNatsUnit('/var/lib/omni', '::'))).toEndWith('"-a" "::"');
  });

  test('keeps the rest of the unit unchanged', () => {
    const unit = buildSystemdNatsUnit('/var/lib/omni', '127.0.0.1');
    expect(unit).toContain('Description=Omni NATS Server');
    expect(unit).toContain('Type=simple');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('WantedBy=multi-user.target');
  });

  test('escapes systemd specifiers, env expansion, quotes and backslashes in the data dir', () => {
    expect(execStart(buildSystemdNatsUnit('/srv/100%$HOME"x\\y', '127.0.0.1'))).toContain(
      '"-sd" "/srv/100%%$$HOME\\"x\\\\y/nats"',
    );
  });

  test('rejects an invalid bind address instead of writing it into ExecStart', () => {
    expect(() => buildSystemdNatsUnit('/var/lib/omni', '127.0.0.1"\nExecStartPre=/bin/id')).toThrow();
    expect(() => buildSystemdNatsUnit('/var/lib/omni', '$HOST')).toThrow();
  });

  test('rejects a data dir containing a newline', () => {
    expect(() => buildSystemdNatsUnit('/var/lib/omni\nExecStartPre=/bin/id', '127.0.0.1')).toThrow(/newline/);
  });
});

// ---------------------------------------------------------------------------
// pm2-logrotate settings export
// ---------------------------------------------------------------------------

describe('PM2_LOGROTATE_SETTINGS', () => {
  test('exports the four settings the wish requires', async () => {
    const { PM2_LOGROTATE_SETTINGS } = await import('../install-helpers.js');
    expect(PM2_LOGROTATE_SETTINGS.max_size).toBe('10M');
    expect(PM2_LOGROTATE_SETTINGS.retain).toBe('5');
    expect(PM2_LOGROTATE_SETTINGS.compress).toBe('true');
    expect(PM2_LOGROTATE_SETTINGS.rotateInterval).toBe('0 0 * * *');
  });
});

// ---------------------------------------------------------------------------
// Install command wiring
// ---------------------------------------------------------------------------

describe('createInstallCommand — flag wiring', () => {
  test('exposes --force-cleanup', () => {
    const cmd = createInstallCommand();
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--force-cleanup');
  });

  test('keeps --non-interactive as a deprecated silent no-op', () => {
    const cmd = createInstallCommand();
    const opt = cmd.options.find((o) => o.long === '--non-interactive');
    expect(opt).toBeDefined();
    expect(opt?.description).toContain('deprecated');
  });

  test('exposes --systemd', () => {
    const cmd = createInstallCommand();
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--systemd');
  });

  test('exposes --port, --database-url, --api-key', () => {
    const cmd = createInstallCommand();
    const longs = cmd.options.map((o) => o.long);
    expect(longs).toContain('--port');
    expect(longs).toContain('--database-url');
    expect(longs).toContain('--api-key');
  });
});

// ---------------------------------------------------------------------------
// Wizard removal — install.ts must not import readline
// ---------------------------------------------------------------------------

describe('install.ts wizard removal', () => {
  test('install.ts source does not import readline', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../commands/install.ts', import.meta.url).pathname, 'utf-8');
    expect(src).not.toContain("from 'node:readline'");
    expect(src).not.toContain("require('readline')");
    expect(src).not.toContain('createInterface(');
  });

  test('install.ts source does not define promptLine / promptYesNo / promptApiKey', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../commands/install.ts', import.meta.url).pathname, 'utf-8');
    expect(src).not.toMatch(/function\s+promptLine\b/);
    expect(src).not.toMatch(/function\s+promptYesNo\b/);
    expect(src).not.toMatch(/function\s+promptApiKey\b/);
    expect(src).not.toMatch(/function\s+chooseProcessManager\b/);
  });

  test('install.ts line count is under the 400-line target', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../commands/install.ts', import.meta.url).pathname, 'utf-8');
    const lines = src.split('\n').length;
    expect(lines).toBeLessThan(400);
  });
});

// ---------------------------------------------------------------------------
// Agent handoff banner — incomplete install (#1845)
// ---------------------------------------------------------------------------

describe('buildAgentHandoffBlock — incomplete install (#1845)', () => {
  const cfg = {
    port: 8882,
    dataDir: '/home/test/.omni/data',
    databaseUrl: 'postgresql://postgres:postgres@localhost:5432/omni',
    apiKey: 'omni_sk_test-key',
  };

  test('marks install incomplete, omits "is installed", and lists failed components', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key', [
      'omni-api (health check failed)',
      'omni-nats (binary missing)',
    ]);
    expect(block.toLowerCase()).toContain('incomplete');
    expect(block).not.toContain('is installed');
    expect(block).toContain('omni-api (health check failed)');
    expect(block).toContain('omni-nats (binary missing)');
    expect(block).toContain('omni logs --process api');
    expect(block).toContain('omni doctor');
    const ansiOpener = `${String.fromCharCode(27)}[`;
    expect(block.includes(ansiOpener)).toBe(false);
    expect(block).not.toMatch(/\[Y\/n\]/i);
  });

  test('retains "is installed" when failedComponents is empty', () => {
    const block = buildAgentHandoffBlock(cfg, 'omni_sk_test-key', []);
    expect(block).toContain('is installed');
    expect(block.toLowerCase()).not.toContain('incomplete');
  });
});

// ---------------------------------------------------------------------------
// Managed NATS online check (#1896) — stubbed `pm2 jlist` and a fake clock
// ---------------------------------------------------------------------------

type NatsStatus = { status: string; restart_time?: number; pid?: number };

/**
 * Deps for `checkManagedNatsOnline` where `pm2 jlist` answers from `at(ms)`,
 * the milliseconds since the check began. `sleep` only moves the fake clock.
 */
function fakeNatsPm2(at: (ms: number) => NatsStatus | null, portOwner: number | null = null) {
  let clock = 0;
  return {
    elapsed: () => clock,
    deps: {
      capturePm2: async (...args: string[]) => {
        expect(args).toEqual(['jlist']);
        const nats = at(clock);
        const list = [{ name: 'omni-api', pid: 1, pm2_env: { status: 'online', restart_time: 7 } }] as unknown[];
        if (nats) list.push({ name: 'omni-nats', pid: nats.pid ?? 4100, pm2_env: nats });
        return { code: 0, stdout: JSON.stringify(list) };
      },
      findPortOwner: async (port: number) => {
        expect(port).toBe(4222);
        return portOwner;
      },
      sleep: async (ms: number) => {
        clock += ms;
      },
      now: () => clock,
    },
  };
}

describe('checkManagedNatsOnline (#1896)', () => {
  test('healthy: online for the whole window without a restart', async () => {
    const pm2 = fakeNatsPm2(() => ({ status: 'online', restart_time: 0 }));
    expect(await installHelpers.checkManagedNatsOnline(pm2.deps)).toBeNull();
    expect(pm2.elapsed()).toBe(5000);
  });

  test('launching counts from the first online reading', async () => {
    const pm2 = fakeNatsPm2((ms) => ({ status: ms < 2000 ? 'launching' : 'online', restart_time: 0 }));
    expect(await installHelpers.checkManagedNatsOnline(pm2.deps)).toBeNull();
    expect(pm2.elapsed()).toBe(7000);
  });

  test('crash loop: online for a moment, then waiting restart', async () => {
    const pm2 = fakeNatsPm2((ms) => ({ status: ms < 500 ? 'online' : 'waiting restart', restart_time: 0 }));
    expect(await installHelpers.checkManagedNatsOnline(pm2.deps)).toContain('waiting restart');
  });

  test('crash loop: every reading says online, but the restart counter grows', async () => {
    const pm2 = fakeNatsPm2((ms) => ({ status: 'online', restart_time: ms < 3000 ? 0 : 1 }));
    expect(await installHelpers.checkManagedNatsOnline(pm2.deps)).toContain('restarted');
  });

  test('an old restart count alone is not a crash loop', async () => {
    const pm2 = fakeNatsPm2(() => ({ status: 'online', restart_time: 3 }));
    expect(await installHelpers.checkManagedNatsOnline(pm2.deps)).toBeNull();
  });

  test('errored fails on the first reading', async () => {
    const pm2 = fakeNatsPm2(() => ({ status: 'errored', restart_time: 0 }));
    expect(await installHelpers.checkManagedNatsOnline(pm2.deps)).toContain('errored');
    expect(pm2.elapsed()).toBe(0);
  });

  test('a process that comes online late still gets the whole window', async () => {
    const pm2 = fakeNatsPm2((ms) => ({ status: ms < 14_000 ? 'launching' : 'online', restart_time: 0 }));
    expect(await installHelpers.checkManagedNatsOnline(pm2.deps)).toBeNull();
    expect(pm2.elapsed()).toBe(19_000);
  });

  test('gives up after the time limit when pm2 never lists the process', async () => {
    const pm2 = fakeNatsPm2(() => null);
    expect(await installHelpers.checkManagedNatsOnline(pm2.deps)).toContain('not listed');
    expect(pm2.elapsed()).toBe(15000);
  });

  test('gives up after the time limit when pm2 jlist cannot be read', async () => {
    const pm2 = fakeNatsPm2(() => null);
    const deps = { ...pm2.deps, capturePm2: async () => ({ code: 0, stdout: 'not json' }) };
    expect(await installHelpers.checkManagedNatsOnline(deps)).toContain('not listed');
    expect(pm2.elapsed()).toBe(15000);
  });

  test('names the process that holds port 4222 only when it is not the managed one', async () => {
    const crashed = () => ({ status: 'waiting restart', restart_time: 0, pid: 4100 });
    expect(await installHelpers.checkManagedNatsOnline(fakeNatsPm2(crashed, 999).deps)).toContain('pid 999');
    expect(await installHelpers.checkManagedNatsOnline(fakeNatsPm2(crashed, 4100).deps)).not.toContain('pid');
    expect(await installHelpers.checkManagedNatsOnline(fakeNatsPm2(crashed, null).deps)).not.toContain('pid');
  });
});

// ---------------------------------------------------------------------------
// runInstall — fail-closed DB prerequisite (#1844) and health checks (#1845)
// ---------------------------------------------------------------------------

describe('runInstall — fail-closed database prerequisite (#1844) and health verification (#1845)', () => {
  const CONFIG_DIR_ENV = 'OMNI_CONFIG_DIR';
  let sandboxDir: string | undefined;
  let savedConfigDir: string | undefined;
  let savedExitCode: typeof process.exitCode;
  let rawLines: string[] = [];
  let warnLines: string[] = [];
  let successLines: string[] = [];
  let restores: Array<() => void> = [];

  beforeEach(() => {
    savedConfigDir = process.env[CONFIG_DIR_ENV];
    sandboxDir = mkdtempSync(join(tmpdir(), 'omni-run-install-test-'));
    process.env[CONFIG_DIR_ENV] = sandboxDir;
    savedExitCode = process.exitCode;
    process.exitCode = 0;

    rawLines = [];
    warnLines = [];
    successLines = [];
    const rawSpy = spyOn(output, 'raw').mockImplementation((text: string) => {
      rawLines.push(text);
    });
    const warnSpy = spyOn(output, 'warn').mockImplementation((text: string) => {
      warnLines.push(text);
    });
    const successSpy = spyOn(output, 'success').mockImplementation((text: string) => {
      successLines.push(text);
    });
    restores = [() => rawSpy.mockRestore(), () => warnSpy.mockRestore(), () => successSpy.mockRestore()];
  });

  afterEach(() => {
    for (const restore of restores) restore();
    restores = [];
    process.exitCode = savedExitCode ?? 0;
    if (sandboxDir) rmSync(sandboxDir, { recursive: true, force: true });
    sandboxDir = undefined;
    if (savedConfigDir === undefined) delete process.env[CONFIG_DIR_ENV];
    else process.env[CONFIG_DIR_ENV] = savedConfigDir;
  });

  function allOutput(): string {
    return [...warnLines, ...successLines, ...rawLines].join('\n');
  }

  function makeDeps(overrides: Partial<installCmd.InstallDeps> = {}): installCmd.InstallDeps {
    return {
      detectReinstall: async () => ({
        isReinstall: false,
        hasConfig: false,
        hasPm2Process: false,
        hasDataDir: false,
      }),
      runSystemChecks: async () => {},
      setupCanonicalPgserve: async () => 'postgresql://postgres:postgres@localhost:5432/omni',
      ensureNats: async () => {},
      writeSystemdUnit: () => {},
      isPm2Available: async () => true,
      installPm2Logrotate: async () => {},
      runPm2: async () => 0,
      capturePm2: async () => ({ code: 0, stdout: '' }),
      startManagedNats: async () => 0,
      checkManagedNats: async () => null,
      hasEmbeddedData: () => false,
      waitForHealth: async () => true,
      fileExists: () => true,
      ensureLogDir: () => {},
      ...overrides,
    };
  }

  async function invokeRunInstall(
    options: Parameters<typeof installCmd.runInstall>[0],
    deps: installCmd.InstallDeps,
  ): Promise<void> {
    expect(typeof installCmd.runInstall).toBe('function');
    await installCmd.runInstall(options, deps);
  }

  test('#1844: stops non-zero with autopg + --database-url instructions when autopg is missing and no --database-url is given', async () => {
    let ensureNatsCalled = false;
    let pm2Called = false;
    let healthCalled = false;

    await invokeRunInstall(
      {},
      makeDeps({
        setupCanonicalPgserve: async () => null,
        ensureNats: async () => {
          ensureNatsCalled = true;
        },
        runPm2: async () => {
          pm2Called = true;
          return 0;
        },
        waitForHealth: async () => {
          healthCalled = true;
          return true;
        },
      }),
    );

    expect(process.exitCode).toBe(1);
    expect(ensureNatsCalled).toBe(false);
    expect(pm2Called).toBe(false);
    expect(healthCalled).toBe(false);
    expect(existsSync(getConfigPath())).toBe(false);

    const out = allOutput();
    for (const hint of canonicalPgserveInstallHint()) {
      expect(out).toContain(hint.trim());
    }
    expect(out).toContain('--database-url');
    expect(out).not.toContain('is installed');
  });

  test('#1844: proceeds with explicit --database-url when autopg is unavailable', async () => {
    const externalUrl = 'postgresql://omni:secret@db.example.com:5432/omni';
    let setupCalled = false;

    await invokeRunInstall(
      { databaseUrl: externalUrl },
      makeDeps({
        setupCanonicalPgserve: async () => {
          setupCalled = true;
          return null;
        },
      }),
    );

    expect(setupCalled).toBe(false);
    expect(process.exitCode).toBe(0);
    const saved = loadServerConfig();
    expect(saved.databaseUrl).toBe(externalUrl);
    expect(saved.useCanonicalPgserve).toBe(false);
    expect(allOutput()).toContain('is installed');
  });

  test('#1844: --systemd enforces DB prerequisite before writing unit files', async () => {
    let systemdWritten = false;

    await invokeRunInstall(
      { systemd: true },
      makeDeps({
        setupCanonicalPgserve: async () => null,
        writeSystemdUnit: () => {
          systemdWritten = true;
        },
      }),
    );

    expect(process.exitCode).toBe(1);
    expect(systemdWritten).toBe(false);
    expect(existsSync(getConfigPath())).toBe(false);
  });

  test('#1844: --systemd writes unit files and exits 0 without pm2 or health checks when DB is configured', async () => {
    let systemdWritten = false;
    let pm2Checked = false;
    let healthChecked = false;
    const externalUrl = 'postgresql://omni:secret@db.example.com:5432/omni';

    await invokeRunInstall(
      { systemd: true, databaseUrl: externalUrl },
      makeDeps({
        setupCanonicalPgserve: async () => null,
        writeSystemdUnit: () => {
          systemdWritten = true;
        },
        isPm2Available: async () => {
          pm2Checked = true;
          return false;
        },
        waitForHealth: async () => {
          healthChecked = true;
          return false;
        },
      }),
    );

    expect(process.exitCode).toBe(0);
    expect(systemdWritten).toBe(true);
    expect(pm2Checked).toBe(false);
    expect(healthChecked).toBe(false);
    expect(loadServerConfig().databaseUrl).toBe(externalUrl);
  });

  test('#1844: reinstall activates autopg and completes after an earlier run left legacy embedded setting behind', async () => {
    saveLocalRuntimeConfig({ apiUrl: 'http://localhost:8882', apiKey: 'omni_sk_existing_key' });
    saveServerConfig({
      port: 8882,
      databaseUrl: 'postgresql://postgres:postgres@localhost:8432/omni',
      useCanonicalPgserve: false,
    });
    const canonicalUrl = 'postgresql://postgres:postgres@localhost:5432/omni';

    await invokeRunInstall(
      {},
      makeDeps({
        detectReinstall: async () => ({
          isReinstall: true,
          hasConfig: true,
          hasPm2Process: false,
          hasDataDir: false,
        }),
        setupCanonicalPgserve: async () => canonicalUrl,
      }),
    );

    expect(process.exitCode).toBe(0);
    const saved = loadServerConfig();
    expect(saved.useCanonicalPgserve).toBe(true);
    expect(saved.databaseUrl).toBe(canonicalUrl);
    expect(saved.databaseUrlExplicit).toBe(false);
    expect(allOutput()).toContain('is installed');
  });

  test('#1883: plain reinstall preserves an explicit --database-url even when it matches a legacy URL', async () => {
    const localUrl = 'postgresql://postgres:postgres@localhost:5432/omni';
    await invokeRunInstall({ databaseUrl: localUrl }, makeDeps({ setupCanonicalPgserve: async () => null }));
    expect(process.exitCode).toBe(0);

    let setupCalled = false;
    await invokeRunInstall(
      {},
      makeDeps({
        detectReinstall: async () => ({ isReinstall: true, hasConfig: true, hasPm2Process: false, hasDataDir: false }),
        setupCanonicalPgserve: async () => {
          setupCalled = true;
          return 'postgresql://postgres:postgres@localhost:8432/omni';
        },
      }),
    );

    expect(setupCalled).toBe(false);
    expect(process.exitCode).toBe(0);
    const saved = loadServerConfig();
    expect(saved.databaseUrl).toBe(localUrl);
    expect(saved.useCanonicalPgserve).toBe(false);
    expect(saved.databaseUrlExplicit).toBe(true);
  });

  test('#1845: failed API health check exits non-zero, lists omni-api, and prints incomplete handoff', async () => {
    await invokeRunInstall(
      {},
      makeDeps({
        waitForHealth: async () => false,
      }),
    );

    expect(process.exitCode).toBe(1);
    const out = allOutput();
    expect(out).toContain('omni-api');
    expect(out.toLowerCase()).toContain('incomplete');
    expect(out).not.toContain('is installed');
  });

  test('#1845: missing NATS binary exits non-zero, lists omni-nats, and prints incomplete handoff', async () => {
    await invokeRunInstall(
      {},
      makeDeps({
        fileExists: (p: string) => p !== NATS_BINARY_PATH,
        waitForHealth: async () => false,
      }),
    );

    expect(process.exitCode).toBe(1);
    const out = allOutput();
    expect(out).toContain('omni-nats');
    expect(out).toContain('omni-api');
    expect(out.toLowerCase()).toContain('incomplete');
    expect(out).not.toContain('is installed');
  });

  test('#1845: failed omni-nats startup exits non-zero, lists omni-nats, and prints incomplete handoff', async () => {
    await invokeRunInstall(
      {},
      makeDeps({
        startManagedNats: async () => 1,
        waitForHealth: async () => true,
      }),
    );

    expect(process.exitCode).toBe(1);
    const out = allOutput();
    expect(out).toContain('omni-nats');
    expect(out.toLowerCase()).toContain('incomplete');
    expect(out).not.toContain('is installed');
  });

  test('#1845: missing pm2 exits non-zero, skips health check, lists pm2, and prints incomplete handoff', async () => {
    let healthCalled = false;

    await invokeRunInstall(
      {},
      makeDeps({
        isPm2Available: async () => false,
        waitForHealth: async () => {
          healthCalled = true;
          return true;
        },
      }),
    );

    expect(process.exitCode).toBe(1);
    expect(healthCalled).toBe(false);
    const out = allOutput();
    expect(out).toContain('pm2');
    expect(out.toLowerCase()).toContain('incomplete');
    expect(out).not.toContain('is installed');
  });

  test('#1845: missing server bundle exits non-zero, skips health check, lists omni-api, and prints incomplete handoff', async () => {
    let healthCalled = false;
    const bundlePath = getServerBundlePath();

    await invokeRunInstall(
      {},
      makeDeps({
        fileExists: (p: string) => p !== bundlePath,
        waitForHealth: async () => {
          healthCalled = true;
          return true;
        },
      }),
    );

    expect(process.exitCode).toBe(1);
    expect(healthCalled).toBe(false);
    const out = allOutput();
    expect(out).toContain('omni-api');
    expect(out.toLowerCase()).toContain('incomplete');
    expect(out).not.toContain('is installed');
  });

  test('#1845: failed omni-api pm2 start exits non-zero, skips health check, lists omni-api, and prints incomplete handoff', async () => {
    let healthCalled = false;

    await invokeRunInstall(
      {},
      makeDeps({
        runPm2: async (args: string[]) => (args[0] === 'start' ? 1 : 0),
        waitForHealth: async () => {
          healthCalled = true;
          return true;
        },
      }),
    );

    expect(process.exitCode).toBe(1);
    expect(healthCalled).toBe(false);
    const out = allOutput();
    expect(out).toContain('omni-api');
    expect(out.toLowerCase()).toContain('incomplete');
    expect(out).not.toContain('is installed');
  });

  test('#1896: a crash-looping omni-nats fails the install even when the API is healthy', async () => {
    const pm2 = fakeNatsPm2((ms) => ({ status: ms < 500 ? 'online' : 'waiting restart', restart_time: 0 }), 999);
    await invokeRunInstall(
      {},
      makeDeps({
        checkManagedNats: () => installHelpers.checkManagedNatsOnline(pm2.deps),
        waitForHealth: async () => true,
      }),
    );

    expect(process.exitCode).toBe(1);
    const out = allOutput();
    expect(out).toContain('failed components: omni-nats (managed NATS did not start');
    expect(out).toContain('port 4222 is held by pid 999');
    expect(out.toLowerCase()).toContain('install is incomplete');
    expect(out).not.toContain('is installed');
  });

  test('#1896: the online check is skipped when pm2 start itself failed', async () => {
    let checked = false;
    await invokeRunInstall(
      {},
      makeDeps({
        startManagedNats: async () => 1,
        checkManagedNats: async () => {
          checked = true;
          return null;
        },
      }),
    );
    expect(checked).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(allOutput()).toContain('omni-nats (pm2 start failed)');
  });

  const reinstall = async () => ({ isReinstall: true, hasConfig: true, hasPm2Process: false, hasDataDir: false });

  test('#1886: switching an embedded install to canonical points to omni doctor --fix when embedded data exists', async () => {
    saveServerConfig({
      databaseUrl: 'postgresql://postgres:postgres@localhost:8432/omni',
      useCanonicalPgserve: false,
    });
    await invokeRunInstall({}, makeDeps({ detectReinstall: reinstall, hasEmbeddedData: () => true }));

    expect(process.exitCode).toBe(0);
    expect(warnLines.join('\n')).toContain('omni doctor --fix');
    expect(allOutput()).toContain('is installed');

    // The config is canonical now: a second run is not a switch, so no hint.
    warnLines = [];
    await invokeRunInstall({}, makeDeps({ detectReinstall: reinstall, hasEmbeddedData: () => true }));
    expect(warnLines.join('\n')).not.toContain('omni doctor --fix');
  });

  test('#1886: no hint without embedded data, on a fresh install, or with an external database', async () => {
    saveServerConfig({
      databaseUrl: 'postgresql://postgres:postgres@localhost:8432/omni',
      useCanonicalPgserve: false,
    });
    await invokeRunInstall({}, makeDeps({ detectReinstall: reinstall, hasEmbeddedData: () => false }));
    await invokeRunInstall({}, makeDeps({ hasEmbeddedData: () => true }));
    await invokeRunInstall(
      { databaseUrl: 'postgresql://omni:secret@db.example.com:5432/omni' },
      makeDeps({ detectReinstall: reinstall, hasEmbeddedData: () => true }),
    );
    expect(warnLines.join('\n')).not.toContain('omni doctor --fix');
  });

  test('#1886: embedded data means a data directory with PG_VERSION, as in the doctor check', () => {
    const dir = join(sandboxDir as string, 'pgserve');
    expect(embeddedMigration.hasEmbeddedPgserveData(dir)).toBe(false);
    mkdirSync(dir);
    expect(embeddedMigration.hasEmbeddedPgserveData(dir)).toBe(false);
    writeFileSync(join(dir, 'PG_VERSION'), '17\n');
    expect(embeddedMigration.hasEmbeddedPgserveData(dir)).toBe(true);
  });

  test('#1897: a plain reinstall keeps a legacy-looking URL set with omni config set', async () => {
    const url = 'postgresql://postgres:postgres@localhost:5432/omni';
    saveServerConfig({ port: 8882 });
    setConfigValue('server.databaseUrl', url);
    await invokeRunInstall({}, makeDeps({ detectReinstall: reinstall, setupCanonicalPgserve: async () => null }));

    expect(process.exitCode).toBe(0);
    const saved = loadServerConfig();
    expect(saved.databaseUrl).toBe(url);
    expect(saved.useCanonicalPgserve).toBe(false);
    expect(saved.databaseUrlExplicit).toBe(true);
  });

  test('#1845: healthy install retains "is installed" handoff and exits 0', async () => {
    await invokeRunInstall({}, makeDeps());

    expect(process.exitCode).toBe(0);
    const out = allOutput();
    expect(out).toContain('is installed');
    expect(out.toLowerCase()).not.toContain('incomplete');
  });
});
