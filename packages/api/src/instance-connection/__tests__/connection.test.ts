import { expect, test } from 'bun:test';
import { createHmac, randomBytes } from 'node:crypto';
import {
  type EventBus,
  type OmniEvent,
  TenantEgressBroker,
  brokeredFetch,
  createAutomationEngine,
  setEgressPolicyResolver,
} from '@omni/core';
import { type Database, type NewApiKey, apiKeys } from '@omni/db';
import { Hono } from 'hono';
import { connectionRoutes } from '../../routes/v2/instance-connection';
import type { AppVariables } from '../../types';
import { connectionConfig, subscriptionSecret } from '../config';
import { connectionDelivery } from '../delivery';
import { connectionKeyAllowed, currentConnection } from '../store';

const origin = () => `https://${crypto.randomUUID()}.invalid`;
const issuer = `${origin()}/api/auth`;
const instanceId = crypto.randomUUID();
const channel = 'whatsapp-baileys';
const config = connectionConfig.parse({
  issuer,
  jwksUrl: `${issuer}/jwks`,
  clientId: crypto.randomUUID(),
  audience: origin(),
  ownerSubject: crypto.randomUUID(),
  callback: `${origin()}/inbound`,
  signingRoot: randomBytes(32).toString('base64url'),
  instanceIds: [instanceId],
});
const account = { id: instanceId, name: crypto.randomUUID(), channel, owner: '123456789:2', phoneId: null };
const auth = '/api/v2/auth';
const post = `${auth}/exchange-id-token`;
const get = `${auth}/connection-instances`;
const headers = { authorization: 'Bearer fixture', 'content-type': 'application/json' };

function fixture() {
  const calls = {
    ready: true,
    events: [] as unknown[],
    keys: [] as NewApiKey[],
    replays: new Set<string>(),
    revoked: 0,
  };
  let active: Record<string, unknown> | undefined;
  let reservation: Record<string, unknown> = {};
  function updatedRows(table: unknown, update: Record<string, unknown>) {
    if (table === apiKeys) {
      if (update.status === 'revoked' && 'revokeReason' in update && update.revokeReason === 'Reconnected') {
        calls.revoked++;
        return [{ ...calls.keys.at(-1), id: active?.keyId, parentKeyId: null }];
      }
      return [];
    }
    if (update.instanceId === null) return active ? [active] : [];
    active = { ...reservation, ...update };
    return [active];
  }
  // Drizzle double. The unique insert is modeled synchronously, not a
  // substitute for a concurrent PostgreSQL test.
  const db = {
    transaction: (run: (tx: unknown) => unknown) => run(db),
    select: () => ({
      from: () => ({
        where: () =>
          Object.assign([account], { for: () => [account], limit: () => ({ for: () => [{ status: 'active' }] }) }),
        innerJoin: () => ({
          innerJoin: () => ({
            where: () => ({
              limit: () =>
                active
                  ? [
                      {
                        ...account,
                        ...active,
                        subscriptionId: active.id,
                        id: account.id,
                        instanceIds: [instanceId],
                        instanceAllowlist: [instanceId],
                        scopes: ['messages:send'],
                      },
                    ]
                  : [],
            }),
          }),
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: (row: NewApiKey & { replayHash: string }) => {
        if (table === apiKeys) {
          calls.keys.push(row);
          return { returning: () => [{ ...row, id: crypto.randomUUID() }] };
        }
        return {
          onConflictDoNothing: () => ({
            returning: () => {
              if (calls.replays.has(row.replayHash)) return [];
              calls.replays.add(row.replayHash);
              reservation = { ...row };
              return [row];
            },
          }),
        };
      },
    }),
    update: (table: unknown) => ({
      set: (update: Record<string, unknown>) => ({
        where: () => ({
          returning: () => {
            return updatedRows(table, update);
          },
        }),
      }),
    }),
  } as unknown as Database;
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    c.set('services', { automations: { connectionReady: () => calls.ready } } as never);
    c.set('eventBus', {
      publish: async (type: string, payload: unknown) => {
        calls.events.push({ type, payload });
      },
    } as never);
    return next();
  });
  app.route(
    auth,
    connectionRoutes(config, async (authorization) =>
      authorization?.startsWith('Bearer ') ? { replayHash: authorization, expires: Date.now() + 30000 } : null,
    ),
  );
  const choose = (body: unknown, authorization = headers.authorization) =>
    app.request(post, { method: 'POST', headers: { ...headers, authorization }, body: JSON.stringify(body) });
  return { app, choose, calls, db };
}

test('exact wire methods, strict selection, disabled and unavailable modes fail closed', async () => {
  const { app, choose, calls } = fixture();
  expect((await app.request(get)).status).toBe(401);
  for (const [path, method] of [
    [get, 'HEAD'],
    [`${get}/`, 'GET'],
    [get, 'POST'],
    [post, 'GET'],
    [`${post}/`, 'POST'],
    [`${auth}/validate`, 'POST'],
  ] as const) {
    expect((await app.request(path, { method, headers })).status).toBe(404);
  }
  const disabled = new Hono().route(auth, connectionRoutes(null));
  expect((await disabled.request(get, { headers })).status).toBe(404);
  expect((await choose({ instanceId, callback: origin() })).status).toBe(400);
  expect((await choose({ instanceId: crypto.randomUUID() })).status).toBe(403);
  calls.ready = false;
  expect((await choose({ instanceId })).status).toBe(503);
  expect(calls.keys).toHaveLength(0);
  expect(calls.events).toHaveLength(0);
});

test('tenant and database enforcement modes refuse both endpoints before exchange', async () => {
  const { app, choose, calls } = fixture();
  for (const [flag, value] of [
    ['OMNI_MULTITENANCY_ENABLED', 'true'],
    ['OMNI_DB_ENFORCEMENT', 'on'],
  ] as const) {
    const saved = process.env[flag];
    try {
      process.env[flag] = value;
      expect((await app.request(get, { headers })).status).toBe(404);
      expect((await choose({ instanceId })).status).toBe(404);
    } finally {
      if (saved === undefined) Reflect.deleteProperty(process.env, flag);
      else process.env[flag] = saved;
    }
  }
  expect(calls.keys).toHaveLength(0);
});

test('one-time exchange, live binding, minimal wire and reconnect rotation', async () => {
  const { app, choose, calls, db } = fixture();
  const list = await app.request(get, { headers });
  expect(await list.json()).toEqual({
    items: [{ id: instanceId, name: account.name, channel, displayNumber: '123456789' }],
  });
  const responses = await Promise.all([choose({ instanceId }), choose({ instanceId })]);
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  for (const response of responses) expect(response.headers.get('cache-control')).toBe('no-store');
  const first = responses.find((r) => r.status === 201);
  const { data } = (await first?.json()) as { data: Record<string, string> };
  expect(Object.keys(data).sort()).toEqual([
    'expiresAt',
    'instanceId',
    'plainTextKey',
    'subscriptionId',
    'webhookSigningSecret',
  ]);
  const live = await currentConnection(db, config, instanceId);
  expect(!!live && live.secret.length === 32 && live.secret.toString('base64url') === data.webhookSigningSecret).toBe(
    true,
  );
  expect(calls.keys[0]?.instanceIds).toEqual([instanceId]);
  expect(calls.keys[0]?.instanceAllowlist).toEqual([instanceId]);
  expect(calls.keys[0]?.scopes).toEqual(['messages:send']);
  expect(calls.keys[0]?.expiresAt?.toISOString()).toBe(data.expiresAt);
  expect((await currentConnection(db, { ...config, callback: origin() }, instanceId)) === null).toBe(true);
  expect((await currentConnection(db, { ...config, instanceIds: [] }, instanceId)) === null).toBe(true);
  for (const value of [data.webhookSigningSecret, data.plainTextKey, config.signingRoot]) {
    expect(!!value && !JSON.stringify([calls.events, calls.keys]).includes(value)).toBe(true);
  }
  expect(calls.events).toHaveLength(1);
  const second = await choose({ instanceId }, 'Bearer next');
  expect(second.status).toBe(201);
  const rotated = await currentConnection(db, config, instanceId);
  expect(
    !!rotated &&
      rotated.subscriptionId !== live?.subscriptionId &&
      !rotated.secret.equals(live?.secret ?? Buffer.alloc(0)),
  ).toBe(true);
  expect(calls.revoked).toBe(1);
  expect((await choose({ instanceId })).status).toBe(409);
  expect(calls.keys).toHaveLength(2);
  expect(calls.events).toHaveLength(2);
});

test('connection credentials only serve the single text send verb and path', async () => {
  const { db, choose } = fixture();
  expect((await choose({ instanceId })).status).toBe(201);
  const key = {
    id: crypto.randomUUID(),
    instanceIds: [instanceId],
    instanceAllowlist: [instanceId],
    scopes: ['messages:send'],
  };
  const path = '/api/v2/messages/send';
  expect(await connectionKeyAllowed(db, key, `POST ${path}`, config)).toBe(true);
  for (const override of [
    { scopes: ['*'] },
    { instanceIds: null },
    { instanceAllowlist: [] },
    { instanceIds: [instanceId, crypto.randomUUID()] },
  ]) {
    expect(await connectionKeyAllowed(db, { ...key, ...override }, `POST ${path}`, config)).toBe(false);
  }
  for (const route of [
    undefined,
    `GET ${path}`,
    `POST ${path}/`,
    `POST ${path}/media`,
    `POST ${path}/forward`,
    'POST /api/v2/keys',
    'POST /api/v2/automations',
    'POST /api/v2/auth/validate',
  ]) {
    expect(await connectionKeyAllowed(db, key, route, config)).toBe(false);
  }
});

function received() {
  return {
    id: crypto.randomUUID(),
    type: 'message.received' as const,
    timestamp: Date.now(),
    metadata: {
      instanceId,
      channelType: channel,
      source: `channel:${channel}`,
      ingestMode: 'realtime',
      correlationId: crypto.randomUUID(),
    } as const,
    payload: {
      externalId: 'a',
      chatId: 'b',
      from: 'c',
      content: { type: 'text', text: '\u2603', localPath: 'private', mediaUrl: 'private' },
      rawPayload: { key: { fromMe: false }, token: 'private' },
      other: 'private',
    },
  };
}

test('only live channel messages reach signing, once, with an allowlisted payload and exact raw bytes', async () => {
  const subscriptionId = crypto.randomUUID();
  const secret = subscriptionSecret(config, subscriptionId, instanceId);
  const live = {
    subscriptionId,
    secret,
    channel,
    createdAt: new Date(0),
    expiresAt: new Date(Date.now() + 60000),
  } as const;
  let active: typeof live | null = live;
  const claimed = new Set<string>();
  const sent: Array<{ url: string; init: RequestInit }> = [];
  const deliver = connectionDelivery(
    config,
    async () => active,
    async (id, sub) => {
      if (sub !== subscriptionId || claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
    async (url, init) => {
      sent.push({ url, init });
      return new Response();
    },
  );
  const event = received();
  for (const metadata of [
    { instanceId: crypto.randomUUID() },
    { source: 'automation' },
    { ingestMode: 'history-sync' },
    { tenantId: crypto.randomUUID() },
    { channelType: 'whatsapp-business', source: 'channel:whatsapp-business' },
    { test: true },
    { producingKeyId: crypto.randomUUID() },
  ]) {
    await deliver({ ...event, metadata: { ...event.metadata, ...metadata } } as OmniEvent);
  }
  for (const extra of [
    { senderInstanceId: instanceId },
    { rawPayload: { key: { fromMe: true } } },
    { rawPayload: { isFromMe: true } },
  ]) {
    await deliver({ ...event, payload: { ...event.payload, ...extra } });
  }
  await deliver({ ...event, type: 'message.sent' });
  active = null;
  await deliver(event);
  active = { ...live, expiresAt: new Date(0) };
  await deliver(received());
  active = { ...live, createdAt: new Date(Date.now() + 10000) };
  await deliver(received());
  expect(sent).toHaveLength(0);
  active = live;
  await Promise.all([deliver(event), deliver(event)]);
  expect(sent).toHaveLength(1);
  const request = sent[0];
  expect(request?.url).toBe(config.callback);
  expect(request?.init.redirect).toBe('error');
  const body = String(request?.init.body);
  const headers = new Headers(request?.init.headers);
  expect(headers.get('X-Omni-Subscription-Id')).toBe(subscriptionId);
  expect(
    headers.get('X-Omni-Signature-256') === `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
  ).toBe(true);
  expect(body.includes('private')).toBe(false);
  expect(JSON.parse(body)).toEqual({
    ...event,
    payload: { externalId: 'a', chatId: 'b', from: 'c', content: { type: 'text', text: '\u2603' } },
  });
});

test('managed trigger survives reload without any editable automation', async () => {
  const engine = createAutomationEngine({ onReceived: async () => {} });
  let subscriptions = 0;
  const bus = {
    subscribePattern: async (pattern: string) => {
      expect(pattern).toBe('message.received.>');
      subscriptions++;
      return { unsubscribe: async () => {} };
    },
  } as unknown as EventBus;
  await engine.start(bus, []);
  await engine.reload([]);
  expect(subscriptions).toBe(1);
  expect(engine.hasMessageSubscription()).toBe(true);
  await engine.stop();
  expect(engine.hasMessageSubscription()).toBe(false);
});

test('broker rejects even an approved same-origin redirect before a second hop', async () => {
  let sent = 0;
  const broker = new TenantEgressBroker({
    resolveAddresses: async () => [{ address: `93.${[...randomBytes(3)].join('.')}` }],
    transport: async () => {
      sent++;
      return new Response(null, { status: 307, headers: { location: '/other' } });
    },
  });
  setEgressPolicyResolver(() => ({ policyVersion: 1, approvedHostSuffixes: [new URL(config.callback).hostname] }));
  try {
    await expect(
      brokeredFetch(
        config.callback,
        {
          redirect: 'error',
          egress: { tenantId: '(unbound)', actorCredentialId: null, integration: 'automations.webhook' },
        },
        broker,
      ),
    ).rejects.toThrow('redirect forbidden');
    expect(sent).toBe(1);
  } finally {
    setEgressPolicyResolver(null);
  }
});
