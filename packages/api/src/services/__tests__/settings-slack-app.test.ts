/**
 * Deployment Slack app settings (wish: slack-personal-oauth, Group 1).
 *
 * The five keys behind `SLACK_APP_SETTINGS` are registered in the settings
 * registry BEFORE any write path exists, because sealing at rest and masking
 * on `GET /settings` are decided by that registry (`isSecretSetting`), never
 * by the PUT body. This file is the contract for that registration:
 *
 *   * the three secrets (`client_secret`, `signing_secret`, `app_token`) seed
 *     as `valueType: 'secret', isSecret: true`, seal under a tenant scope +
 *     master key, open for their tenant, and read back as `********` on the
 *     settings route;
 *   * the two identifiers (`slack.app.client_id`, `server.public_url`) stay in
 *     the clear under the same conditions;
 *   * `getString` / `getSecret` fall back to the documented env variables.
 *
 * The fake `global_settings` below mirrors the one in
 * `sealed-credential-surfaces.test.ts`, extended to many rows keyed by
 * `key`, so `seedDefaults` + `setValue` + `list` behave as they do on Postgres.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { setTenantSecretMasterKey } from '@omni/core';
import type { Database } from '@omni/db';
import { settingChangeHistory } from '@omni/db';
import { Param, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { SLACK_APP_SETTINGS, SLACK_OAUTH_CALLBACK_PATH } from '../../constants/slack-app';
import { settingsRoutes } from '../../routes/v2/settings';
import { isSealedCredentialField } from '../../tenancy/sealed-credentials';
import { runInTenantScope } from '../../tenancy/tenant-scope';
import { buildWorkerTenantContext } from '../../tenancy/worker-tenant-context';
import type { AppVariables } from '../../types';
import { SettingsService } from '../settings';

const TENANT_A = '11111111-1111-4111-8111-11111111111a';
const MASTER_KEY = Buffer.alloc(32, 7);

const SECRET_KEYS = [
  SLACK_APP_SETTINGS.clientSecret.key,
  SLACK_APP_SETTINGS.signingSecret.key,
  SLACK_APP_SETTINGS.appToken.key,
] as const;
const CLEAR_KEYS = [SLACK_APP_SETTINGS.clientId.key, SLACK_APP_SETTINGS.publicUrl.key] as const;

afterEach(() => setTenantSecretMasterKey(null));

function inTenantScope<T>(db: Database, tenantId: string, fn: () => Promise<T>): Promise<T> {
  return runInTenantScope(db, buildWorkerTenantContext(tenantId), fn);
}

/** The bound strings in an equality or IN predicate. */
function boundStrings(condition: unknown): string[] {
  if (condition instanceof Param) return typeof condition.value === 'string' ? [condition.value] : [];
  if (Array.isArray(condition)) return condition.flatMap(boundStrings);
  const chunks = (condition as SQL | undefined)?.queryChunks;
  return Array.isArray(chunks) ? chunks.flatMap(boundStrings) : [];
}

type Row = Record<string, unknown> & { key: string };

/** Many-row stand-in for `global_settings`, keyed by `key`. */
function makeSettingsDb(failKey?: string) {
  const rows: Row[] = [];
  const history: Array<Record<string, unknown>> = [];
  const writes: Array<{ handle: string; table: unknown }> = [];
  let nextId = 1;
  const byKey = (condition: unknown): Row[] => rows.filter((row) => boundStrings(condition).includes(row.key));
  const builder = (handle: string) => ({
    execute: async () => undefined,
    insert: (table: unknown) => ({
      values: (v: Row) => {
        if (v.key === failKey && failKey !== undefined) throw new Error('injected write failure');
        writes.push({ handle, table });
        if (table === settingChangeHistory) {
          history.push(v);
          return {};
        }
        const row: Row = { id: `set-${nextId++}`, isSecret: false, category: null, updatedAt: new Date(0), ...v };
        rows.push(row);
        return { returning: async () => [row] };
      },
    }),
    update: (table: unknown) => ({
      set: (v: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          writes.push({ handle, table });
          const changed = byKey(condition);
          for (const row of changed) Object.assign(row, v);
          return { returning: async () => changed };
        },
      }),
    }),
    delete: () => ({
      where: (condition: unknown) => ({
        returning: async () => {
          const deleted = byKey(condition);
          for (const row of deleted) rows.splice(rows.indexOf(row), 1);
          return deleted;
        },
      }),
    }),
    select: () => ({
      from: () => ({
        where: (condition: unknown) => {
          const matching = byKey(condition);
          return Object.assign(Promise.resolve(matching), { limit: async () => matching.slice(0, 1) });
        },
        $dynamic: () => ({
          where: (condition: unknown) => ({
            orderBy: async () => rows.filter((row) => boundStrings(condition).some((value) => row.category === value)),
          }),
          orderBy: async () => rows,
        }),
      }),
    }),
  });
  const tx = builder('transaction');
  const db = { ...builder('database'), transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(tx) };
  return { db: db as unknown as Database, rows, history, writes };
}

function mountSettingsRoutes(svc: SettingsService): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c, next) => {
    c.set('services', { settings: svc } as never);
    await next();
  });
  app.route('/settings', settingsRoutes);
  return app;
}

describe('SLACK_APP_SETTINGS registry', () => {
  test('every key is seeded, the three secrets as secret and the two identifiers in the clear', async () => {
    const { db, rows } = makeSettingsDb();
    await new SettingsService(db).seedDefaults();

    const seeded = new Map(rows.map((row) => [row.key, row]));
    for (const key of SECRET_KEYS) {
      const row = seeded.get(key);
      expect(row).toBeDefined();
      expect(row?.isSecret).toBe(true);
      expect(row?.valueType).toBe('secret');
      expect(row?.category).toBe('slack');
    }
    for (const key of CLEAR_KEYS) {
      const row = seeded.get(key);
      expect(row).toBeDefined();
      expect(row?.isSecret).toBe(false);
      expect(row?.valueType).toBe('string');
    }
    expect(seeded.get(SLACK_APP_SETTINGS.clientId.key)?.category).toBe('slack');
    // A general server setting, not a Slack one.
    expect(seeded.get(SLACK_APP_SETTINGS.publicUrl.key)?.category).toBe('server');
  });

  test('the callback path is fixed under the v2 API', () => {
    expect(SLACK_OAUTH_CALLBACK_PATH).toBe('/api/v2/slack/oauth/callback');
  });
});

describe('sealing: tenant scope + master key', () => {
  test('each secret is sealed at rest and opens for its tenant, even before seedDefaults ran', async () => {
    setTenantSecretMasterKey(MASTER_KEY);
    const { db, rows } = makeSettingsDb();
    const svc = new SettingsService(db);

    for (const key of SECRET_KEYS) {
      const plaintext = `value-of-${key}`;
      await inTenantScope(db, TENANT_A, () => svc.setValue(key, plaintext));
      const row = rows.find((r) => r.key === key);
      expect(isSealedCredentialField(row?.value)).toBe(true);
      expect(String(row?.value)).not.toContain(plaintext);
      expect(await inTenantScope(db, TENANT_A, () => svc.getSecret(key))).toBe(plaintext);
    }
  });

  test('client_id and server.public_url are stored and read back in the clear', async () => {
    setTenantSecretMasterKey(MASTER_KEY);
    const { db, rows } = makeSettingsDb();
    const svc = new SettingsService(db);

    await inTenantScope(db, TENANT_A, () => svc.setValue(SLACK_APP_SETTINGS.clientId.key, '1234.5678'));
    await inTenantScope(db, TENANT_A, () => svc.setValue(SLACK_APP_SETTINGS.publicUrl.key, 'https://omni.example.com'));

    expect(rows.find((r) => r.key === SLACK_APP_SETTINGS.clientId.key)?.value).toBe('1234.5678');
    expect(rows.find((r) => r.key === SLACK_APP_SETTINGS.publicUrl.key)?.value).toBe('https://omni.example.com');
    expect(await inTenantScope(db, TENANT_A, () => svc.getString(SLACK_APP_SETTINGS.clientId.key))).toBe('1234.5678');
    expect(await inTenantScope(db, TENANT_A, () => svc.getString(SLACK_APP_SETTINGS.publicUrl.key))).toBe(
      'https://omni.example.com',
    );
  });

  test('GET /settings masks the three secrets as ******** and returns the identifiers in the clear', async () => {
    setTenantSecretMasterKey(MASTER_KEY);
    const { db } = makeSettingsDb();
    const svc = new SettingsService(db);
    await svc.seedDefaults();
    await inTenantScope(db, TENANT_A, async () => {
      for (const key of SECRET_KEYS) await svc.setValue(key, `value-of-${key}`);
      await svc.setValue(SLACK_APP_SETTINGS.clientId.key, '1234.5678');
      await svc.setValue(SLACK_APP_SETTINGS.publicUrl.key, 'https://omni.example.com');
    });

    const app = mountSettingsRoutes(svc);
    const res = await inTenantScope(db, TENANT_A, () => Promise.resolve(app.request('/settings')));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ key: string; value: unknown }> };
    const byKey = new Map(body.items.map((item) => [item.key, item.value]));

    for (const key of SECRET_KEYS) expect(byKey.get(key)).toBe('********');
    expect(byKey.get(SLACK_APP_SETTINGS.clientId.key)).toBe('1234.5678');
    expect(byKey.get(SLACK_APP_SETTINGS.publicUrl.key)).toBe('https://omni.example.com');
    expect(JSON.stringify(body)).not.toContain('value-of-');
  });
});

type SettingsResponseItem = { key: string; value: unknown; isSecret: boolean; category: string | null };

function expectMasked(item: SettingsResponseItem | undefined) {
  expect(item?.value === '********').toBe(true);
  expect(item?.isSecret).toBe(true);
}

async function requestSettings(
  app: ReturnType<typeof mountSettingsRoutes>,
  path: string,
  method = 'GET',
  body?: unknown,
) {
  const response = await app.request(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { data?: SettingsResponseItem; items?: SettingsResponseItem[] };
}

describe('Slack settings after reset', () => {
  for (const withMasterKey of [false, true]) {
    test(`recreated Slack secrets are masked by GET /settings/:key (master key: ${withMasterKey})`, async () => {
      setTenantSecretMasterKey(withMasterKey ? MASTER_KEY : null);
      const { db, rows } = makeSettingsDb();
      const service = new SettingsService(db);
      const app = mountSettingsRoutes(service);
      await service.seedDefaults();

      await inTenantScope(db, TENANT_A, async () => {
        for (const key of SECRET_KEYS) {
          await service.delete(key);
          const value = crypto.randomUUID();
          await service.setValue(key, value);
          expectMasked((await requestSettings(app, `/settings/${key}`)).data);
          const row = rows.find((candidate) => candidate.key === key);
          expect(row?.isSecret).toBe(true);
          expect(row?.category).toBe('slack');
          expect(isSealedCredentialField(row?.value)).toBe(withMasterKey);
          expect((await service.getSecret(key)) === value).toBe(true);

          await service.delete(key);
          expectMasked((await requestSettings(app, `/settings/${key}`, 'PUT', { value })).data);
          await service.delete(key);
          const result = await requestSettings(app, '/settings', 'PATCH', { settings: { [key]: value } });
          expectMasked(result.items?.find((item) => item.key === key));
        }
        for (const path of ['/settings', '/settings?category=slack']) {
          const { items } = await requestSettings(app, path);
          for (const key of SECRET_KEYS) expectMasked(items?.find((item) => item.key === key));
        }
      });
    });
  }

  test('legacy secret rows are masked before a write and seedDefaults repairs their metadata', async () => {
    const { db, rows, history } = makeSettingsDb();
    const service = new SettingsService(db);
    const app = mountSettingsRoutes(service);
    const value = crypto.randomUUID();
    await service.seedDefaults();
    for (const key of SECRET_KEYS) {
      const row = rows.find((candidate) => candidate.key === key);
      Object.assign(row ?? {}, { isSecret: false, category: null, valueType: 'string', defaultValue: '', value });
      expectMasked((await requestSettings(app, `/settings/${key}`)).data);
    }
    const { items } = await requestSettings(app, '/settings');
    for (const key of SECRET_KEYS) expectMasked(items?.find((item) => item.key === key));

    await service.seedDefaults();
    for (const key of SECRET_KEYS) {
      const row = rows.find((candidate) => candidate.key === key);
      expect(row?.isSecret).toBe(true);
      expect(row?.category).toBe('slack');
      expect(row?.value === value).toBe(true);
      expect(row?.valueType).toBe('string');
      expect(row?.defaultValue).toBe('');
    }
    expect(history).toHaveLength(0);

    const key = SECRET_KEYS[0];
    const row = rows.find((candidate) => candidate.key === key);
    Object.assign(row ?? {}, { isSecret: false, category: null });
    expectMasked((await requestSettings(app, `/settings/${key}`, 'PUT', { value })).data);
    expect(row?.isSecret).toBe(true);
    expect(row?.category).toBe('slack');
    Object.assign(row ?? {}, { isSecret: false, category: null });
    const result = await requestSettings(app, '/settings', 'PATCH', { settings: { [key]: value } });
    expectMasked(result.items?.find((item) => item.key === key));
    expect(row?.isSecret).toBe(true);
    expect(row?.category).toBe('slack');
  });

  test('bulk writes and history use the transaction handle and propagate a write failure', async () => {
    const [key, newKey] = SECRET_KEYS;
    const failKey = 'settings-test.rejected';
    const { db, writes } = makeSettingsDb(failKey);
    const service = new SettingsService(db);
    await service.setValue(key, crypto.randomUUID());
    writes.length = 0;

    await expect(
      service.setMany({ [key]: crypto.randomUUID(), [newKey]: crypto.randomUUID(), [failKey]: 'rejected' }),
    ).rejects.toThrow('injected write failure');
    expect(writes.map(({ handle }) => handle)).toEqual(['transaction', 'transaction', 'transaction']);
    expect(writes.map(({ table }) => table === settingChangeHistory)).toEqual([false, true, false]);
  });

  test('revision tracks row identity and time without using the setting values', async () => {
    const { db, rows } = makeSettingsDb();
    const service = new SettingsService(db);
    const keys = Object.values(SLACK_APP_SETTINGS).map(({ key }) => key);
    const [key] = SECRET_KEYS;
    await service.setValue(key, 'marker-a');
    const before = await service.revisionOf(keys);
    expect(before).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = rows.find((candidate) => candidate.key === key);
    Object.assign(row ?? {}, { value: 'marker-b' });
    expect(await service.revisionOf([...keys].reverse())).toBe(before);

    await service.setValue(key, 'marker-c');
    const updated = await service.revisionOf(keys);
    await service.delete(key);
    const deleted = await service.revisionOf(keys);
    await service.setValue(key, 'marker-c');
    const recreated = await service.revisionOf(keys);
    expect(new Set([before, updated, deleted, recreated]).size).toBe(4);
    expect([updated, deleted, recreated].some((revision) => revision.includes('marker-'))).toBe(false);
  });
});

describe('env fallbacks', () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const { env } of Object.values(SLACK_APP_SETTINGS)) {
      saved.set(env, process.env[env]);
      delete process.env[env];
    }
  });

  afterEach(() => {
    for (const [env, value] of saved) {
      if (value === undefined) delete process.env[env];
      else process.env[env] = value;
    }
    saved.clear();
  });

  test('an unset key reads from its documented env variable', async () => {
    const { db } = makeSettingsDb();
    const svc = new SettingsService(db);

    process.env[SLACK_APP_SETTINGS.clientId.env] = 'env-client-id';
    process.env[SLACK_APP_SETTINGS.clientSecret.env] = 'env-client-secret';
    process.env[SLACK_APP_SETTINGS.publicUrl.env] = 'https://env.example.com';

    expect(await svc.getString(SLACK_APP_SETTINGS.clientId.key, SLACK_APP_SETTINGS.clientId.env)).toBe('env-client-id');
    expect(await svc.getSecret(SLACK_APP_SETTINGS.clientSecret.key, SLACK_APP_SETTINGS.clientSecret.env)).toBe(
      'env-client-secret',
    );
    expect(await svc.getString(SLACK_APP_SETTINGS.publicUrl.key, SLACK_APP_SETTINGS.publicUrl.env)).toBe(
      'https://env.example.com',
    );
    expect(await svc.getSecret(SLACK_APP_SETTINGS.appToken.key, SLACK_APP_SETTINGS.appToken.env)).toBeUndefined();
  });

  test('a stored value wins over the env variable', async () => {
    const { db } = makeSettingsDb();
    const svc = new SettingsService(db);
    process.env[SLACK_APP_SETTINGS.clientId.env] = 'env-client-id';
    await svc.setValue(SLACK_APP_SETTINGS.clientId.key, 'db-client-id');

    expect(await svc.getString(SLACK_APP_SETTINGS.clientId.key, SLACK_APP_SETTINGS.clientId.env)).toBe('db-client-id');
  });
});
