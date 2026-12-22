import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveServerConfig } from '../config.js';
import * as canonicalPgserveBinary from '../lib/canonical-pgserve-binary.js';
import { resolveCanonicalPgservePreference, setupCanonicalPgserve } from '../lib/canonical-pgserve.js';
import * as output from '../output.js';

describe('canonical-pgserve fail-closed behavior (#1844)', () => {
  const CONFIG_DIR_ENV = 'OMNI_CONFIG_DIR';
  let sandboxDir: string | undefined;
  let savedConfigDir: string | undefined;
  let rawLines: string[] = [];
  let warnLines: string[] = [];
  let restores: Array<() => void> = [];

  beforeEach(() => {
    savedConfigDir = process.env[CONFIG_DIR_ENV];
    sandboxDir = mkdtempSync(join(tmpdir(), 'omni-canonical-pgserve-test-'));
    process.env[CONFIG_DIR_ENV] = sandboxDir;

    rawLines = [];
    warnLines = [];
    const rawSpy = spyOn(output, 'raw').mockImplementation((text: string) => {
      rawLines.push(text);
    });
    const warnSpy = spyOn(output, 'warn').mockImplementation((text: string) => {
      warnLines.push(text);
    });
    // Prevent probing real host autopg/pgserve during unit tests.
    const binSpy = spyOn(canonicalPgserveBinary, 'resolvePgserveBinary').mockReturnValue(null);
    restores = [() => rawSpy.mockRestore(), () => warnSpy.mockRestore(), () => binSpy.mockRestore()];
  });

  afterEach(() => {
    for (const restore of restores) restore();
    restores = [];
    if (sandboxDir) rmSync(sandboxDir, { recursive: true, force: true });
    sandboxDir = undefined;
    if (savedConfigDir === undefined) delete process.env[CONFIG_DIR_ENV];
    else process.env[CONFIG_DIR_ENV] = savedConfigDir;
  });

  function combinedOutput(): string {
    return [...warnLines, ...rawLines].join('\n');
  }

  test('setupCanonicalPgserve returns null when autopg is absent and does not warn about staying on embedded mode', async () => {
    const result = await setupCanonicalPgserve({ resolvePgserveBinary: () => null });
    expect(result).toBeNull();
    expect(combinedOutput().toLowerCase()).not.toContain('staying on embedded');
    expect(combinedOutput().toLowerCase()).not.toContain('embedded mode');
  });

  test('fresh install without autopg and without --database-url fails closed with autopg hint and --database-url instruction', async () => {
    const cfg = { databaseUrl: 'postgresql://postgres:postgres@localhost:5432/omni' };
    const res = await resolveCanonicalPgservePreference(
      false,
      cfg,
      { explicitDatabaseUrl: false },
      { setupCanonicalPgserve: async () => null },
    );

    expect(res.ok).toBe(false);
    const out = combinedOutput();
    for (const hint of canonicalPgserveBinary.canonicalPgserveInstallHint()) {
      expect(out).toContain(hint.trim());
    }
    expect(out).toContain('--database-url');
    expect(out.toLowerCase()).not.toContain('falling back to embedded');
  });

  test('reports setup failure accurately when autopg is installed but setup fails', async () => {
    const cfg = { databaseUrl: 'postgresql://postgres:postgres@localhost:5432/omni' };
    const res = await resolveCanonicalPgservePreference(
      false,
      cfg,
      { explicitDatabaseUrl: false },
      { setupCanonicalPgserve: async () => null },
    );

    expect(res.ok).toBe(false);
    const reason = res.ok ? '' : res.reason.toLowerCase();
    expect(reason).toContain('setup failed');
    expect(reason).not.toContain('unavailable');
    const out = combinedOutput();
    expect(out.toLowerCase()).toContain('setup failed');
    expect(out).toContain('--database-url');
  });

  test('fresh install with explicit --database-url proceeds without calling setupCanonicalPgserve', async () => {
    const externalUrl = 'postgresql://omni:secret@db.example.com:5432/omni';
    const cfg = { databaseUrl: externalUrl };
    let setupCalled = false;
    const res = await resolveCanonicalPgservePreference(
      false,
      cfg,
      { explicitDatabaseUrl: true },
      {
        setupCanonicalPgserve: async () => {
          setupCalled = true;
          return null;
        },
      },
    );

    expect(setupCalled).toBe(false);
    expect(res).toEqual({ ok: true, useCanonicalPgserve: false });
    expect(cfg.databaseUrl).toBe(externalUrl);
  });

  test('reinstall activates autopg when earlier config recorded useCanonicalPgserve: false with legacy default URL', async () => {
    saveServerConfig({
      databaseUrl: 'postgresql://postgres:postgres@localhost:5432/omni',
      useCanonicalPgserve: false,
    });
    const canonicalUrl = 'postgresql://postgres:postgres@localhost:5432/omni';
    const cfg = { databaseUrl: 'postgresql://postgres:postgres@localhost:5432/omni' };
    let setupCalls = 0;

    const res = await resolveCanonicalPgservePreference(
      true,
      cfg,
      { explicitDatabaseUrl: false },
      {
        setupCanonicalPgserve: async () => {
          setupCalls++;
          return canonicalUrl;
        },
        hasEmbeddedData: () => false,
      },
    );

    expect(setupCalls).toBe(1);
    expect(res).toEqual({ ok: true, useCanonicalPgserve: true });
    expect(cfg.databaseUrl).toBe(canonicalUrl);
  });

  test('reinstall activates autopg when earlier config recorded undefined useCanonicalPgserve with phase-2 URL', async () => {
    saveServerConfig({
      databaseUrl: 'postgresql://postgres:postgres@localhost:8432/omni',
      useCanonicalPgserve: undefined,
    });
    const canonicalUrl = 'postgresql://postgres:postgres@localhost:5432/omni';
    const cfg = { databaseUrl: 'postgresql://postgres:postgres@localhost:8432/omni' };

    const res = await resolveCanonicalPgservePreference(
      true,
      cfg,
      { explicitDatabaseUrl: false },
      { setupCanonicalPgserve: async () => canonicalUrl, hasEmbeddedData: () => false },
    );

    expect(res).toEqual({ ok: true, useCanonicalPgserve: true });
    expect(cfg.databaseUrl).toBe(canonicalUrl);
  });

  test('reinstall on legacy embedded config fails closed when autopg is still absent', async () => {
    saveServerConfig({
      databaseUrl: 'postgresql://postgres:postgres@localhost:8432/omni',
      useCanonicalPgserve: false,
    });
    const cfg = { databaseUrl: 'postgresql://postgres:postgres@localhost:8432/omni' };

    const res = await resolveCanonicalPgservePreference(
      true,
      cfg,
      { explicitDatabaseUrl: false },
      { setupCanonicalPgserve: async () => null },
    );

    expect(res.ok).toBe(false);
    const out = combinedOutput();
    for (const hint of canonicalPgserveBinary.canonicalPgserveInstallHint()) {
      expect(out).toContain(hint.trim());
    }
    expect(out).toContain('--database-url');
  });

  test('reinstall preserves an explicit external databaseUrl without requiring autopg', async () => {
    const externalUrl = 'postgresql://omni:secret@db.example.com:5432/omni_prod';
    saveServerConfig({
      databaseUrl: externalUrl,
      useCanonicalPgserve: false,
    });
    const cfg = { databaseUrl: externalUrl };
    let setupCalled = false;

    const res = await resolveCanonicalPgservePreference(
      true,
      cfg,
      { explicitDatabaseUrl: false },
      {
        setupCanonicalPgserve: async () => {
          setupCalled = true;
          return null;
        },
      },
    );

    expect(setupCalled).toBe(false);
    expect(res).toEqual({ ok: true, useCanonicalPgserve: false });
    expect(cfg.databaseUrl).toBe(externalUrl);
  });

  test('reinstall with existing useCanonicalPgserve: true refreshes canonical URL or fails closed if autopg is gone', async () => {
    saveServerConfig({
      databaseUrl: 'postgresql://postgres:postgres@localhost:8432/omni',
      useCanonicalPgserve: true,
    });
    const refreshedUrl = 'postgresql://postgres:postgres@localhost:5432/omni';
    const cfgOk = { databaseUrl: 'postgresql://postgres:postgres@localhost:8432/omni' };

    const okRes = await resolveCanonicalPgservePreference(
      true,
      cfgOk,
      { explicitDatabaseUrl: false },
      { setupCanonicalPgserve: async () => refreshedUrl },
    );
    expect(okRes).toEqual({ ok: true, useCanonicalPgserve: true });
    expect(cfgOk.databaseUrl).toBe(refreshedUrl);

    const cfgFail = { databaseUrl: 'postgresql://postgres:postgres@localhost:5432/omni' };
    const failRes = await resolveCanonicalPgservePreference(
      true,
      cfgFail,
      { explicitDatabaseUrl: false },
      { setupCanonicalPgserve: async () => null },
    );
    expect(failRes.ok).toBe(false);
  });
});
