/** Opt-in only through the disposable PostgreSQL gate. Two independent pools model two replicas. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { type Database, apiKeys, createDbHandle, instanceConnections, instances } from '@omni/db';
import { pgRoleUrl, provisionMigratedDatabase } from '@omni/db/pg-migrated-template';
import { dropDatabaseOrThrow } from '@omni/db/pg-testing';
import { and, eq, isNotNull } from 'drizzle-orm';
import { ApiKeyService } from '../../services/api-keys';
import { connectionConfig } from '../config';
import { connectionCreator, connectionKeyAllowed, currentConnection, exchange, listInstances } from '../store';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

postgresDescribe('instance connection replay and retirement (real PostgreSQL)', () => {
  const dbName = `omni_connect_${randomBytes(12).toString('hex')}`;
  const close: Array<() => Promise<void>> = [];
  let first: Database;
  let second: Database;
  const instanceId = crypto.randomUUID();
  const other = crypto.randomUUID();
  const issuer = `https://${crypto.randomUUID()}.invalid/api/auth`;
  const config = connectionConfig.parse({
    issuer,
    jwksUrl: `${issuer}/jwks`,
    clientId: crypto.randomUUID(),
    ownerSubject: crypto.randomUUID(),
    audience: `https://${crypto.randomUUID()}.invalid`,
    callback: `https://${crypto.randomUUID()}.invalid/events`,
    signingRoot: randomBytes(32).toString('base64url'),
    instanceIds: [instanceId, other],
  });
  const grant = () => ({ replayHash: randomBytes(32).toString('hex'), expires: Date.now() + 300000 });
  const keys = (tx: Database) => new ApiKeyService(tx);
  function open() {
    const handle = createDbHandle({ url: pgRoleUrl(superUrl, dbName), maxConnections: 2 });
    close.push(handle.close);
    return handle.db;
  }
  beforeAll(async () => {
    provisionMigratedDatabase({ superUrl, psqlBin }, dbName);
    first = open();
    second = open();
    await first.insert(instances).values([
      { id: instanceId, name: crypto.randomUUID(), channel: 'whatsapp-baileys', isActive: true },
      { id: other, name: crypto.randomUUID(), channel: 'discord', isActive: true },
      { name: crypto.randomUUID(), channel: 'whatsapp-business', isActive: true },
    ]);
  }, 180000);
  afterAll(async () => {
    try {
      await Promise.all(close.map((stop) => stop()));
    } finally {
      dropDatabaseOrThrow({ superUrl, psqlBin }, dbName);
    }
  });

  test('one winner, rollback preserves the incumbent, reconnect retires it and replay survives deletion', async () => {
    expect((await listInstances(first, config)).map((row) => row.id)).toEqual([instanceId]);
    const proof = grant();
    expect((await exchange(first, config, proof, other, keys)) === 'denied').toBe(true);
    const runs = await Promise.all([first, second].map((db) => exchange(db, config, proof, instanceId, keys)));
    expect(runs.filter((result) => result === 'replay').length).toBe(1);
    const winner = runs.find((result) => typeof result === 'object');
    if (!winner) throw new Error('Expected a single successful redemption');
    const issued = () =>
      first
        .select({ id: apiKeys.id, instanceIds: apiKeys.instanceIds })
        .from(apiKeys)
        .where(and(eq(apiKeys.createdBy, connectionCreator), eq(apiKeys.status, 'active')));
    const attached = () =>
      second
        .select({ id: instanceConnections.id })
        .from(instanceConnections)
        .where(isNotNull(instanceConnections.instanceId));
    expect(await issued()).toEqual([{ id: winner.event.keyId, instanceIds: [instanceId] }]);
    expect(await attached()).toEqual([{ id: winner.data.subscriptionId }]);
    const old = {
      id: winner.event.keyId,
      instanceIds: [instanceId],
      instanceAllowlist: [instanceId],
      scopes: ['messages:send'],
    };
    const send = 'POST /api/v2/messages/send';
    expect(await connectionKeyAllowed(second, old, send, config)).toBe(true);
    expect(await connectionKeyAllowed(second, old, `${send}/media`, config)).toBe(false);
    const replacement = grant();
    await expect(
      exchange(first, config, replacement, instanceId, (tx) => {
        const service = keys(tx);
        return {
          revoke: service.revoke.bind(service),
          create: async (options) => {
            await service.create(options);
            throw new Error('simulated interruption');
          },
        };
      }),
    ).rejects.toThrow('simulated interruption');
    expect(await connectionKeyAllowed(second, old, send, config)).toBe(true);
    const next = await exchange(second, config, replacement, instanceId, keys);
    if (typeof next === 'string') throw new Error('Expected reconnect');
    expect(next.data.webhookSigningSecret !== winner.data.webhookSigningSecret).toBe(true);
    expect(await connectionKeyAllowed(first, old, send, config)).toBe(false);
    expect(await issued()).toEqual([{ id: next.event.keyId, instanceIds: [instanceId] }]);
    expect(await attached()).toEqual([{ id: next.data.subscriptionId }]);
    await keys(first).revoke(next.event.keyId);
    expect((await currentConnection(second, config, instanceId)) === null).toBe(true);
    await first.delete(apiKeys).where(eq(apiKeys.id, next.event.keyId));
    expect((await exchange(second, config, replacement, instanceId, keys)) === 'replay').toBe(true);
  });
});
