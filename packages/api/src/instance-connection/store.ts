import { createHash } from 'node:crypto';
import { type ApiKey, type Database, apiKeys, instanceConnections, instances } from '@omni/db';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { phoneDigits } from '../lib/phone';
import { type ConnectionConfig, hostConnection, legacyOnly, subscriptionSecret } from './config';
import type { VerifiedGrant } from './token';

export const connectionCreator = 'system:instance-connection';
type Authority = Pick<ApiKey, 'scopes' | 'instanceIds' | 'instanceAllowlist'>;
function isBound(key: Authority, instanceId: string) {
  return (
    key.scopes.length === 1 &&
    key.scopes[0] === 'messages:send' &&
    key.instanceIds?.length === 1 &&
    key.instanceIds[0] === instanceId &&
    key.instanceAllowlist.length === 1 &&
    key.instanceAllowlist[0] === instanceId
  );
}

export async function connectionKeyAllowed(
  db: Database,
  key: Authority & Pick<ApiKey, 'id'>,
  route?: string,
  config = hostConnection(),
) {
  const instanceId = key.instanceIds?.[0];
  if (!config || !instanceId || !isBound(key, instanceId) || route !== 'POST /api/v2/messages/send') return false;
  return !!(await currentConnection(db, config, instanceId, key.id));
}

export const channels = ['whatsapp-baileys', 'whatsapp-business'] as const;
const fields = {
  id: instances.id,
  name: instances.name,
  channel: instances.channel,
  owner: instances.ownerIdentifier,
  display: instances.metaDisplayPhoneNumber,
  phoneId: instances.metaPhoneNumberId,
};

function eligible(config: ConnectionConfig) {
  return and(
    inArray(instances.id, config.instanceIds),
    inArray(instances.channel, [...channels]),
    isNull(instances.tenantId),
    eq(instances.isActive, true),
    eq(instances.requireGenieSignature, false),
  );
}

export async function listInstances(db: Database, config: ConnectionConfig) {
  if (!legacyOnly()) return [];
  const rows = await db.select(fields).from(instances).where(eligible(config));
  return rows.map(({ id, name, channel, owner, display }) => ({
    id,
    name,
    channel,
    displayNumber: phoneDigits(channel === 'whatsapp-business' ? display : owner) ?? undefined,
  }));
}

type Account = { id: string; channel: string; owner: string | null; phoneId: string | null };
function binding(config: ConnectionConfig, id: string, account: Account) {
  const secret = subscriptionSecret(config, id, account.id);
  const hash = createHash('sha256')
    .update(secret)
    .update(JSON.stringify([account.channel, account.owner, account.phoneId]))
    .digest('hex');
  return { secret, hash };
}

// Re-read the same authority for each send and delivery. No positive cache:
// deletion, revocation, re-pairing and changes of account take effect on all replicas.
export async function currentConnection(db: Database, config: ConnectionConfig, instanceId: string, keyId?: string) {
  if (!legacyOnly() || !config.instanceIds.includes(instanceId)) return null;
  const now = new Date();
  const [row] = await db
    .select({
      ...fields,
      subscriptionId: instanceConnections.id,
      bindingHash: instanceConnections.bindingHash,
      createdAt: instanceConnections.createdAt,
      expiresAt: instanceConnections.expiresAt,
      scopes: apiKeys.scopes,
      instanceIds: apiKeys.instanceIds,
      instanceAllowlist: apiKeys.instanceAllowlist,
    })
    .from(instanceConnections)
    .innerJoin(instances, eq(instances.id, instanceConnections.instanceId))
    .innerJoin(apiKeys, eq(apiKeys.id, instanceConnections.keyId))
    .where(
      and(
        eligible(config),
        eq(instances.id, instanceId),
        keyId ? eq(apiKeys.id, keyId) : undefined,
        eq(apiKeys.status, 'active'),
        eq(apiKeys.createdBy, connectionCreator),
        isNull(apiKeys.revokedAt),
        gt(apiKeys.expiresAt, now),
        gt(instanceConnections.expiresAt, now),
      ),
    )
    .limit(1);
  if (!row || !isBound(row, instanceId)) return null;
  const { hash, secret } = binding(config, row.subscriptionId, row);
  if (row.bindingHash !== hash) return null;
  return {
    subscriptionId: row.subscriptionId,
    secret,
    channel: row.channel,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

type KeyFactory = (db: Database) => Pick<import('../services/api-keys').ApiKeyService, 'create' | 'revoke'>;

export function exchange(
  db: Database,
  config: ConnectionConfig,
  grant: VerifiedGrant,
  instanceId: string,
  keys: KeyFactory,
) {
  return db.transaction(async (tx) => {
    if (!legacyOnly() || !config.instanceIds.includes(instanceId)) return 'denied' as const;
    // Serialize reconnects independently of the cross-instance replay fence.
    const [account] = await tx
      .select(fields)
      .from(instances)
      .where(and(eligible(config), eq(instances.id, instanceId)))
      .for('update');
    if (!account) return 'denied' as const;
    if (grant.expires <= Date.now()) return 'expired' as const;
    const subscriptionId = crypto.randomUUID();
    const { hash, secret } = binding(config, subscriptionId, account);
    const expiresAt = new Date(Date.now() + config.ttlSeconds * 1000);
    const [reserved] = await tx
      .insert(instanceConnections)
      .values({
        id: subscriptionId,
        replayHash: grant.replayHash,
        bindingHash: hash,
        expiresAt,
      })
      .onConflictDoNothing({ target: instanceConnections.replayHash })
      .returning({ id: instanceConnections.id });
    if (!reserved) return 'replay' as const;

    const service = keys(tx as unknown as Database);
    const [previous] = await tx
      .update(instanceConnections)
      .set({ instanceId: null })
      .where(eq(instanceConnections.instanceId, instanceId))
      .returning();
    if (previous?.keyId) await service.revoke(previous.keyId, 'Reconnected', connectionCreator);
    const { key, plainTextKey } = await service.create({
      name: `Connection ${subscriptionId}`,
      createdBy: connectionCreator,
      scopes: ['messages:send'],
      instanceIds: [instanceId],
      instanceAllowlist: [instanceId],
      expiresAt,
    });
    const [attached] = await tx
      .update(instanceConnections)
      .set({ instanceId, keyId: key.id, createdAt: new Date() })
      .where(eq(instanceConnections.id, subscriptionId))
      .returning({ id: instanceConnections.id });
    if (!attached || grant.expires <= Date.now()) throw new Error('Connection not completed');
    return {
      data: {
        plainTextKey,
        instanceId,
        expiresAt: expiresAt.toISOString(),
        subscriptionId,
        webhookSigningSecret: secret.toString('base64url'),
      },
      event: {
        instanceId,
        subscriptionId,
        keyId: key.id,
        expiresAt: expiresAt.toISOString(),
        replacedSubscriptionId: previous?.id ?? null,
      },
    };
  });
}
