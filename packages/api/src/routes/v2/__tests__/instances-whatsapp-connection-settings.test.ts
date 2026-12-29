/**
 * #1683: the WhatsApp (Baileys) connection settings saved on an instance must reach the plugin on every
 * connect Omni makes from the saved row: right after creating it, and when it reconnects by itself.
 */

import { describe, expect, mock, test } from 'bun:test';
import type { ChannelRegistry } from '@omni/channel-sdk';
import type { Database } from '@omni/db';
import { Hono } from 'hono';
import { applyWhatsAppBaileysOptions } from '../../../lib/whatsapp-baileys-connection';
import { InstanceMonitor, buildInstanceConnectOptions, reconnectWithPool } from '../../../plugins/instance-monitor';
import type { AppVariables } from '../../../types';
import { instancesRoutes } from '../instances';

const INSTANCE_ID = '44444444-4444-4444-8444-444444444444';
const SAVED = { markOnlineOnConnect: false, historyIdentity: 'web' as const, syncFullHistory: true };

const row = {
  id: INSTANCE_ID,
  name: 'i1683',
  channel: 'whatsapp-baileys',
  tenantId: null,
  agentId: null,
  isActive: true,
  downloadMediaOnSync: true,
  inboundReplyContext: false,
  ...SAVED,
};

type Connect = (id: string, config: { options: Record<string, unknown> }) => Promise<void>;

function mountPlugin() {
  const connect = mock<Connect>(async () => undefined);
  const plugin = { id: 'whatsapp-baileys', connect, getStatus: async () => ({ state: 'disconnected' }) };
  return { connect, registry: { get: () => plugin } as unknown as ChannelRegistry };
}

/** A database whose every select answers with the one saved row. */
function dbWithRow(): Database {
  const query: unknown = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === 'then' ? (done: (rows: unknown[]) => unknown) => Promise.resolve([row]).then(done) : () => query,
    },
  );
  return { select: () => query } as unknown as Database;
}

describe('saved WhatsApp connection settings (#1683)', () => {
  test('the reconnect after a restart of Omni keeps them', async () => {
    const { connect, registry } = mountPlugin();
    await reconnectWithPool(dbWithRow(), registry, { delayBetweenMs: 0 });
    expect(connect.mock.calls.map(([, config]) => config.options)).toEqual([
      { downloadMediaOnSync: true, whatsapp: SAVED },
    ]);
  });

  test('the reconnect after a failed health check keeps them', async () => {
    const { connect, registry } = mountPlugin();
    const monitor = new InstanceMonitor(dbWithRow(), registry);
    const reconnect = monitor as unknown as { attemptReconnect(state: Record<string, unknown>): Promise<void> };
    await reconnect.attemptReconnect({ instanceId: INSTANCE_ID, attempts: 1 });
    expect(connect.mock.calls[0]?.[1].options.whatsapp).toEqual(SAVED);
  });

  test('the first connect after creating an instance uses them', async () => {
    const { connect, registry } = mountPlugin();
    const app = new Hono<{ Variables: AppVariables }>();
    app.use('*', async (c, next) => {
      c.set('services', { instances: { create: mock(async () => row) } } as never);
      c.set('channelRegistry', registry as never);
      c.set('apiKey', { id: 'test', name: 'test', scopes: ['*'], instanceIds: null, expiresAt: null } as never);
      await next();
    });
    app.route('/instances', instancesRoutes);
    const res = await app.request('/instances', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: row.name, channel: row.channel, ...SAVED }),
    });
    expect(res.status).toBe(201);
    expect(connect.mock.calls[0]?.[1].options).toMatchObject({ downloadMediaOnSync: true, whatsapp: SAVED });
  });

  test('what a connect request names itself wins over the saved value', () => {
    const options: Record<string, unknown> = { whatsapp: { syncFullHistory: false } };
    applyWhatsAppBaileysOptions(options, row);
    expect(options.whatsapp).toEqual({ ...SAVED, syncFullHistory: false });
  });

  test('other channels do not get them', () => {
    expect(buildInstanceConnectOptions({ ...row, channel: 'telegram' })).not.toHaveProperty('whatsapp');
  });
});
