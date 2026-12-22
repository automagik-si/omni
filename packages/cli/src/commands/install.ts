/**
 * Install Command: `omni install [--port] [--database-url] [--api-key] [--systemd] [--force-cleanup]`
 * Non-interactive, reinstall-safe bootstrapper (WISH: omni-install-resilience),
 * with fail-closed DB prerequisite and post-install health verification.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import ora from 'ora';
import {
  type Config,
  DEFAULT_SERVER_CONFIG,
  type ServerConfig,
  getConfigPath,
  loadLocalRuntimeConfig,
  loadServerConfig,
  saveLocalRuntimeConfig,
  saveServerConfig,
} from '../config.js';
import { DEFAULT_API_PORT, HEALTH_TIMEOUT_MS, waitForHealth } from '../health.js';
import {
  checkManagedNatsOnline,
  startManagedNats as defaultStartManagedNats,
  detectReinstall,
  installPm2Logrotate,
  resolveManagedNatsHost,
  writeSystemdUnit,
} from '../install-helpers.js';
import { resolveCanonicalPgservePreference } from '../lib/canonical-pgserve.js';
import { NATS_BINARY_PATH, ensureNats } from '../nats-install.js';
import * as output from '../output.js';
import { PM2_PROCESSES, buildPm2StartArgs, capturePm2, getPm2LogDir, isPm2Available, runPm2 } from '../pm2.js';
import { buildEmbeddedDatabaseUrl, buildRuntimeEnv } from '../runtime-env.js';
import { getServerBundlePath, getServerLauncherPath } from '../server-bundle.js';
import { generateApiKey, maskApiKey } from '../utils/keys.js';
import { VERSION } from '../version.js';
import { type SandboxInstaller, withSandboxInstall } from './sandbox.js';

const DEFAULT_DATA_DIR = join(homedir(), '.omni', 'data');

export function computeDefaultDatabaseUrl(): string {
  return buildEmbeddedDatabaseUrl();
}

export function resolveInstallDatabaseUrl(options: { databaseUrlFlag?: string }): string {
  const flag = options.databaseUrlFlag?.trim();
  return flag && flag.length > 0 ? flag : computeDefaultDatabaseUrl();
}

interface InstallOptions {
  /** @deprecated — silent no-op. Install is always non-interactive. */
  nonInteractive?: boolean;
  systemd?: boolean;
  port?: string;
  databaseUrl?: string;
  apiKey?: string;
  forceCleanup?: boolean;
}

export interface InstallDeps {
  detectReinstall?: typeof detectReinstall;
  runSystemChecks?: (port: number) => Promise<void>;
  setupCanonicalPgserve?: () => Promise<string | null>;
  ensureNats?: typeof ensureNats;
  writeSystemdUnit?: typeof writeSystemdUnit;
  isPm2Available?: typeof isPm2Available;
  installPm2Logrotate?: typeof installPm2Logrotate;
  runPm2?: typeof runPm2;
  capturePm2?: typeof capturePm2;
  startManagedNats?: typeof defaultStartManagedNats;
  checkManagedNats?: () => Promise<string | null>;
  hasEmbeddedData?: () => boolean;
  waitForHealth?: typeof waitForHealth;
  fileExists?: (path: string) => boolean;
  ensureLogDir?: () => void;
}

interface ResolvedConfig {
  port: number;
  dataDir: string;
  databaseUrl: string;
  apiKey: string;
}

type ServiceStartResult = { mode: 'systemd' } | { mode: 'pm2'; apiStarted: boolean; failedComponents: string[] };

async function isBunAvailable(): Promise<boolean> {
  try {
    return (await Bun.spawn({ cmd: ['bun', '--version'], stdout: 'pipe', stderr: 'pipe' }).exited) === 0;
  } catch {
    return false;
  }
}

async function isPortFree(port: number): Promise<boolean> {
  try {
    const server = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } });
    server.stop();
    return true;
  } catch {
    return false;
  }
}

async function runSystemChecks(port: number): Promise<void> {
  output.raw('  System checks:');
  const bunOk = await isBunAvailable();
  output.raw(`    ${bunOk ? '✓' : '✗'} bun available`);
  if (!bunOk) output.warn('bun is not available — some features may not work correctly');
  const portOk = await isPortFree(port);
  output.raw(`    ${portOk ? '✓' : '⚠'} port ${port} is free`);
  if (!portOk) output.warn(`Port ${port} appears to be in use — continuing (reinstall or foreign process)`);
  output.raw('');
}

function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

function resolveFreshConfig(options: InstallOptions): ResolvedConfig {
  return {
    port: parsePort(options.port, DEFAULT_API_PORT),
    dataDir: DEFAULT_DATA_DIR,
    databaseUrl: resolveInstallDatabaseUrl({ databaseUrlFlag: options.databaseUrl }),
    apiKey: options.apiKey?.trim() || generateApiKey(),
  };
}

function resolveReinstallConfig(options: InstallOptions): ResolvedConfig {
  const cliConfig = loadLocalRuntimeConfig();
  const serverConfig = loadServerConfig();
  const flagDb = options.databaseUrl?.trim();
  const storedDb = serverConfig.databaseUrl;
  const databaseUrl =
    flagDb || (storedDb && storedDb !== DEFAULT_SERVER_CONFIG.databaseUrl ? storedDb : computeDefaultDatabaseUrl());
  return {
    port: parsePort(options.port, serverConfig.port),
    dataDir: serverConfig.dataDir || DEFAULT_DATA_DIR,
    databaseUrl,
    apiKey: options.apiKey?.trim() || cliConfig.apiKey || generateApiKey(),
  };
}

function buildInstallRuntimeEnv(
  cfg: ResolvedConfig,
  forceCleanup: boolean,
  useCanonicalPgserve: boolean,
): Record<string, string> {
  const serverConfig: ServerConfig = {
    ...DEFAULT_SERVER_CONFIG,
    port: cfg.port,
    databaseUrl: cfg.databaseUrl,
    dataDir: cfg.dataDir,
    useCanonicalPgserve,
  };
  const env = buildRuntimeEnv(serverConfig, { apiKey: cfg.apiKey } as Config) as Record<string, string>;
  if (forceCleanup) env.OMNI_PGSERVE_FORCE_CLEANUP = 'true';
  return env;
}

async function startServices(
  cfg: ResolvedConfig,
  forceCleanup: boolean,
  forceSystemd: boolean,
  useCanonicalPgserve: boolean,
  deps: InstallDeps,
): Promise<ServiceStartResult> {
  const natsHost = resolveManagedNatsHost(loadServerConfig());
  if (forceSystemd) {
    (deps.writeSystemdUnit ?? writeSystemdUnit)(cfg.dataDir, natsHost);
    return { mode: 'systemd' };
  }

  if (!(await (deps.isPm2Available ?? isPm2Available)())) {
    output.warn('PM2 not found in PATH.\n  Install it with: bun add -g pm2\n  Then run: omni start');
    return { mode: 'pm2', apiStarted: false, failedComponents: ['pm2'] };
  }

  const fileExists = deps.fileExists ?? existsSync;
  const bundlePath = getServerBundlePath();
  if (!fileExists(bundlePath)) {
    output.warn(
      `Server bundle not found at: ${bundlePath}\n  Install Omni's release package: curl -fsSL https://raw.githubusercontent.com/automagik-si/omni/dev/install.sh | bash -s -- --cli\n  Or build locally: make cli-build-full`,
    );
    return { mode: 'pm2', apiStarted: false, failedComponents: [`${PM2_PROCESSES.api} (server bundle missing)`] };
  }

  (deps.ensureLogDir ?? (() => mkdirSync(getPm2LogDir(), { recursive: true })))();
  await (deps.installPm2Logrotate ?? installPm2Logrotate)();

  const runtimeEnv = buildInstallRuntimeEnv(cfg, forceCleanup, useCanonicalPgserve);
  const execPm2 = deps.runPm2 ?? runPm2;
  await execPm2(['delete', PM2_PROCESSES.api]);

  const apiSpinner = ora(`Starting ${PM2_PROCESSES.api} on port ${cfg.port}...`).start();
  const apiArgs = buildPm2StartArgs({
    kind: 'api',
    script: getServerLauncherPath(),
    name: PM2_PROCESSES.api,
    interpreter: 'bash',
  });
  const apiCode = await execPm2(apiArgs, runtimeEnv);
  if (apiCode !== 0) {
    apiSpinner.fail(`Failed to start ${PM2_PROCESSES.api} (pm2 exit code ${apiCode})`);
    return { mode: 'pm2', apiStarted: false, failedComponents: [`${PM2_PROCESSES.api} (pm2 start failed)`] };
  }
  apiSpinner.succeed(`${PM2_PROCESSES.api} started`);

  const failedComponents: string[] = [];
  if (fileExists(NATS_BINARY_PATH)) {
    const natsSpinner = ora(`Starting ${PM2_PROCESSES.nats} (bind address ${natsHost})...`).start();
    const startManagedNats = deps.startManagedNats ?? defaultStartManagedNats;
    const natsCode = await startManagedNats({ dataDir: cfg.dataDir, host: natsHost });
    const natsFailure = natsCode !== 0 ? 'pm2 start failed' : await (deps.checkManagedNats ?? checkManagedNatsOnline)();
    if (natsFailure) {
      natsSpinner.fail(`${PM2_PROCESSES.nats}: ${natsFailure} — check: omni logs --process nats`);
      failedComponents.push(`${PM2_PROCESSES.nats} (${natsFailure})`);
    } else {
      natsSpinner.succeed(`${PM2_PROCESSES.nats} started`);
    }
  } else {
    await (deps.capturePm2 ?? capturePm2)('delete', PM2_PROCESSES.nats);
    output.warn(`NATS binary not found at ${NATS_BINARY_PATH} — skipping`);
    failedComponents.push(`${PM2_PROCESSES.nats} (binary missing)`);
  }
  return { mode: 'pm2', apiStarted: true, failedComponents };
}

function writeConfigFile(cfg: ResolvedConfig, useCanonicalPgserve: boolean, explicitDatabaseUrl: boolean): void {
  const existing = loadLocalRuntimeConfig();
  const isExplicit = !useCanonicalPgserve && (explicitDatabaseUrl || existing.server?.databaseUrlExplicit === true);
  saveLocalRuntimeConfig({
    ...existing,
    apiUrl: `http://localhost:${cfg.port}`,
    apiKey: cfg.apiKey,
    format: existing.format ?? 'human',
  });
  saveServerConfig({
    port: cfg.port,
    databaseUrl: cfg.databaseUrl,
    dataDir: cfg.dataDir,
    useCanonicalPgserve,
    databaseUrlExplicit: isExplicit,
  });
}

async function checkHealth(port: number, wait: typeof waitForHealth = waitForHealth): Promise<boolean> {
  const spinner = ora(`Checking health at http://localhost:${port}/api/v2/health...`).start();
  const healthy = await wait(port);
  if (healthy) spinner.succeed('Server is healthy');
  else spinner.fail(`Health check failed after ${HEALTH_TIMEOUT_MS / 1000}s — check: omni logs --process api`);
  return healthy;
}

/** Agent handoff banner (plain text, no ANSI). Reports incomplete status when components fail. */
export function buildAgentHandoffBlock(
  cfg: ResolvedConfig,
  apiKeyDisplay: string,
  failedComponents: readonly string[] = [],
): string {
  const sep = '═══════════════════════════════════════════════════════════';
  const body =
    failedComponents.length > 0
      ? `Omni v${VERSION} install is incomplete. API expected at: http://localhost:${cfg.port}

Failed components:
${failedComponents.map((c) => `  - ${c}`).join('\n')}

Your next actions, in order:

  1. Diagnose the failed components before continuing:
       pm2 describe omni-api
       pm2 describe omni-nats
       omni logs --process api --lines 50
       omni doctor

  2. Fix the underlying failure, then re-run:
       omni install`
      : `Omni v${VERSION} is installed. API: http://localhost:${cfg.port}

Your next actions, in order:

  1. Verify pm2 health:
       pm2 describe omni-api
       pm2 describe omni-nats
     Both must show status: online. If either shows stopped or errored, run:
       omni logs --process api --lines 50
     and diagnose before continuing.

  2. Load the /omni skill (if not already loaded). This gives you the
     full omni playbook: instances, channels, bot setup, troubleshooting.

  3. Assist the user with setting omni up. Ask them which channel they
     want first (WhatsApp, Telegram, Discord, Slack, ...) and walk them
     through:
       omni instances create --help
       omni instances create <name> --channel <channel>`;
  return `
${sep}
For the agent running this install
${sep}

${body}

Config:
  ~/.omni/config.json   CLI auth
  ${cfg.dataDir}   all data — preserved across reinstalls
  ~/.omni/logs/         pm2 logs, rotated

API key: ${apiKeyDisplay}
${sep}
`;
}

function printBanner(): void {
  output.raw(`
   ___  __  __ _  _ ___
  / _ \\|  \\/  | \\| |_ _|
 | (_) | |\\/| | .\` || |
  \\___/|_|  |_|_|\\_|___|

  Universal Event-Driven Omnichannel Platform
  v${VERSION}
`);
}

export async function runInstall(options: InstallOptions, deps: InstallDeps = {}): Promise<void> {
  printBanner();

  const forceSystemd = options.systemd === true;
  const forceCleanup = options.forceCleanup === true;
  const signals = await (deps.detectReinstall ?? detectReinstall)();

  let cfg: ResolvedConfig;
  let apiKeyFreshlyGenerated = false;
  if (signals.isReinstall) {
    cfg = resolveReinstallConfig(options);
    output.raw(`Reinstalling Omni v${VERSION}`);
    output.raw(`Your data is at ${cfg.dataDir} and will be preserved — don't worry.`);
    const reasons = [
      signals.hasConfig && '~/.omni/config.json',
      signals.hasPm2Process && 'pm2 process',
      signals.hasDataDir && 'data directory',
    ].filter(Boolean);
    output.raw(`  Detected: ${reasons.join(', ')}\n`);
  } else {
    cfg = resolveFreshConfig(options);
    apiKeyFreshlyGenerated = options.apiKey === undefined || options.apiKey.trim().length === 0;
    output.raw(`Installing Omni v${VERSION}\n`);
  }

  await (deps.runSystemChecks ?? runSystemChecks)(cfg.port);

  const explicitDatabaseUrl = Boolean(options.databaseUrl?.trim());
  const pgRes = await resolveCanonicalPgservePreference(signals.isReinstall, cfg, { explicitDatabaseUrl }, deps);
  if (!pgRes.ok) {
    process.exitCode = 1;
    return;
  }

  await (deps.ensureNats ?? ensureNats)();
  const startResult = await startServices(cfg, forceCleanup, forceSystemd, pgRes.useCanonicalPgserve, deps);

  writeConfigFile(cfg, pgRes.useCanonicalPgserve, explicitDatabaseUrl);
  output.success(`Config written to ${getConfigPath()}`);

  const failedComponents = startResult.mode === 'pm2' ? [...startResult.failedComponents] : [];
  if (startResult.mode === 'pm2' && startResult.apiStarted) {
    const healthy = await checkHealth(cfg.port, deps.waitForHealth);
    if (!healthy) failedComponents.push(`${PM2_PROCESSES.api} (health check failed)`);
  }

  if (failedComponents.length > 0) {
    output.warn(`Install incomplete — failed components: ${failedComponents.join(', ')}`);
    process.exitCode = 1;
  }

  if (pgRes.embeddedDataHint) output.warn(pgRes.embeddedDataHint);
  const apiKeyDisplay = apiKeyFreshlyGenerated ? cfg.apiKey : maskApiKey(cfg.apiKey);
  output.raw(buildAgentHandoffBlock(cfg, apiKeyDisplay, failedComponents));
}

export function createInstallCommand(sandboxInstall?: SandboxInstaller): Command {
  const command = new Command('install')
    .description('Bootstrap Omni server (non-interactive, reinstall-safe, agent-first)')
    .option('--port <port>', `API port to use (default: ${DEFAULT_API_PORT})`)
    .option('--database-url <url>', 'External PostgreSQL URL (opt-in; defaults to canonical autopg)')
    .option('--api-key <key>', 'Explicit API key (default: generate a new one)')
    .option('--systemd', 'Write systemd units instead of using pm2 (requires sudo)')
    .option('--force-cleanup', 'Allow pgserve startup to kill orphan postgres processes on the internal port')
    .option('--non-interactive', '[deprecated] silent no-op — install is always non-interactive');
  return withSandboxInstall(command, (options) => runInstall(options), sandboxInstall);
}
