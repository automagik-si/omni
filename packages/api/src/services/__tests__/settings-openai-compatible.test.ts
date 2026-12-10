import { afterEach, describe, expect, test } from 'bun:test';
import { setTenantSecretMasterKey } from '@omni/core';
import type { Database } from '@omni/db';
import { settingChangeHistory } from '@omni/db';
import { Param, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { settingsRoutes } from '../../routes/v2/settings';
import { isSealedCredentialField } from '../../tenancy/sealed-credentials';
import { runInTenantScope } from '../../tenancy/tenant-scope';
import { buildWorkerTenantContext } from '../../tenancy/worker-tenant-context';
import type { AppVariables } from '../../types';
import { SettingsService } from '../settings';

const TENANT_ID = '22222222-2222-4222-8222-22222222222a';
const MASTER_KEY = Buffer.alloc(32, 9);

const NEW_SETTINGS = {
  baseUrl: { key: 'openai_compatible.base_url', env: 'OPENAI_COMPATIBLE_BASE_URL', secret: false },
  apiKey: { key: 'openai_compatible.api_key', env: 'OPENAI_COMPATIBLE_API_KEY', secret: true },
  sttModel: { key: 'stt.openai_compatible.model', env: 'OPENAI_COMPATIBLE_STT_MODEL', secret: false },
  visionModel: { key: 'media.openai_compatible.vision_model', env: 'OPENAI_COMPATIBLE_VISION_MODEL', secret: false },
} as const;

afterEach(() => {
  setTenantSecretMasterKey(null);
  for (const spec of Object.values(NEW_SETTINGS)) {
    delete process.env[spec.env];
  }
});

function boundStrings(condition: unknown): string[] {
  if (condition instanceof Param) return typeof condition.value === 'string' ? [condition.value] : [];
  if (Array.isArray(condition)) return condition.flatMap(boundStrings);
  const chunks = (condition as SQL | undefined)?.queryChunks;
  return Array.isArray(chunks) ? chunks.flatMap(boundStrings) : [];
}

type Row = Record<string, unknown> & { key: string };

function makeSettingsDb() {
  const rows: Row[] = [];
  let nextId = 1;
  const byKey = (condition: unknown): Row[] => rows.filter((row) => boundStrings(condition).includes(row.key));
  const builder = () => ({
    execute: async () => undefined,
    insert: (table: unknown) => ({
      values: (v: Row) => {
        if (table === settingChangeHistory) return {};
        const row: Row = { id: `set-${nextId++}`, isSecret: false, category: null, updatedAt: new Date(0), ...v };
        rows.push(row);
        return { returning: async () => [row] };
      },
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          const changed = byKey(condition);
          const defined = Object.fromEntries(Object.entries(v).filter(([, val]) => val !== undefined));
          for (const row of changed) Object.assign(row, defined);
          return { returning: async () => changed };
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

  const db = { ...builder(), transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(builder()) };
  return { db: db as unknown as Database, rows };
}

function makeSettingsApp(db: Database, service: SettingsService) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('services', { settings: service } as unknown as AppVariables['services']);
    c.set('apiKey', { id: 'key-1', name: 'admin', scopes: ['*'], instanceIds: null, expiresAt: null });
    await next();
  });
  app.route('/settings', settingsRoutes);
  return app;
}

describe('OpenAI-compatible media settings registration', () => {
  test('seeds the four provider settings with no defaults and preserves stt.provider default', async () => {
    const { db, rows } = makeSettingsDb();
    const service = new SettingsService(db);

    await service.seedDefaults();

    for (const spec of Object.values(NEW_SETTINGS)) {
      const row = rows.find((r) => r.key === spec.key);
      expect(row).toBeDefined();
      expect(row?.category).toBe('providers');
      expect(row?.isSecret).toBe(spec.secret);
      expect(row?.valueType).toBe(spec.secret ? 'secret' : 'string');
      expect(row?.defaultValue).toBeNull();
      expect(row?.value).toBeNull();
    }

    const sttProvider = rows.find((r) => r.key === 'stt.provider');
    expect(sttProvider?.defaultValue).toBe('openai');
    expect(String(sttProvider?.description)).toContain('openai-compatible');
  });

  test('seals openai_compatible.api_key at rest and masks it on GET /settings', async () => {
    setTenantSecretMasterKey(MASTER_KEY);
    const { db, rows } = makeSettingsDb();
    const service = new SettingsService(db);
    await service.seedDefaults();

    await runInTenantScope(db, buildWorkerTenantContext(TENANT_ID), async () => {
      await service.setValue(NEW_SETTINGS.baseUrl.key, 'https://media.example.invalid/v1');
      await service.setValue(NEW_SETTINGS.apiKey.key, 'secret-compat-token');
      await service.setValue(NEW_SETTINGS.sttModel.key, 'custom-stt');
      await service.setValue(NEW_SETTINGS.visionModel.key, 'custom-vision');

      const storedKey = rows.find((r) => r.key === NEW_SETTINGS.apiKey.key);
      expect(typeof storedKey?.value).toBe('string');
      expect(storedKey?.value).not.toBe('secret-compat-token');
      expect(isSealedCredentialField(String(storedKey?.value))).toBe(true);

      expect(await service.getSecret(NEW_SETTINGS.apiKey.key, NEW_SETTINGS.apiKey.env)).toBe('secret-compat-token');

      const app = makeSettingsApp(db, service);
      const res = await app.request('/settings?category=providers');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: Array<{ key: string; value: unknown; isSecret: boolean }> };
      const keyItem = body.items.find((item) => item.key === NEW_SETTINGS.apiKey.key);
      expect(keyItem?.isSecret).toBe(true);
      expect(keyItem?.value).toBe('********');

      const urlItem = body.items.find((item) => item.key === NEW_SETTINGS.baseUrl.key);
      expect(urlItem?.isSecret).toBe(false);
      expect(urlItem?.value).toBe('https://media.example.invalid/v1');
    });
  });

  test('falls back to environment variables when seeded rows have null values', async () => {
    const { db } = makeSettingsDb();
    const service = new SettingsService(db);
    await service.seedDefaults();

    process.env[NEW_SETTINGS.baseUrl.env] = 'https://media.example.invalid/v1';
    process.env[NEW_SETTINGS.apiKey.env] = 'env-secret-key';
    process.env[NEW_SETTINGS.sttModel.env] = 'env-stt-model';
    process.env[NEW_SETTINGS.visionModel.env] = 'env-vision-model';

    expect(await service.getString(NEW_SETTINGS.baseUrl.key, NEW_SETTINGS.baseUrl.env)).toBe(
      'https://media.example.invalid/v1',
    );
    expect(await service.getSecret(NEW_SETTINGS.apiKey.key, NEW_SETTINGS.apiKey.env)).toBe('env-secret-key');
    expect(await service.getString(NEW_SETTINGS.sttModel.key, NEW_SETTINGS.sttModel.env)).toBe('env-stt-model');
    expect(await service.getString(NEW_SETTINGS.visionModel.key, NEW_SETTINGS.visionModel.env)).toBe(
      'env-vision-model',
    );
  });
});
