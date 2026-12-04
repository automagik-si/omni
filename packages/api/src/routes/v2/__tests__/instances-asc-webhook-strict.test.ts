/**
 * ASC webhook strict token is an opt-in per instance (`profileMetadata.ascWebhookStrictToken`).
 * Every connect path forwards `options.webhookStrictToken: true` ONLY when the flag is on, so an
 * instance that has not opted in connects with exactly the options of before (legacy mode: a
 * tokenless POST stays accepted).
 */

import { describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { buildInstanceConnectOptions } from '../../../plugins/instance-monitor';
import type { AppVariables } from '../../../types';
import { instancesRoutes } from '../instances';

const INSTANCE_ID = '55555555-5555-4555-8555-555555555555';

const ASC_ROW = {
  channel: 'asc',
  ascToken: 'asc-token',
  ascOriginador: '5511999990000',
  webhookVerifyToken: 'chave-1',
};

function mount(initial: Record<string, unknown> = {}) {
  const app = new Hono<{ Variables: AppVariables }>();
  const row: Record<string, unknown> = { id: INSTANCE_ID, name: 'asc-strict', agentId: null, ...ASC_ROW, ...initial };
  const connect = mock(async (_id: string, _config: { options: Record<string, unknown> }) => {});
  const plugin = { connect, disconnect: mock(async () => {}) };
  app.use('*', async (c, next) => {
    c.set('services', { instances: { getById: mock(async () => row), update: mock(async () => row) } } as never);
    c.set('channelRegistry', { get: mock(() => plugin) } as never);
    c.set('apiKey', { id: 'test', name: 'test', scopes: ['*'], instanceIds: null, expiresAt: null } as never);
    await next();
  });
  app.route('/instances', instancesRoutes);
  const restart = () => app.request(`/instances/${INSTANCE_ID}/restart`, { method: 'POST' });
  const connectOptions = () => connect.mock.calls[0]?.[1]?.options as Record<string, unknown>;
  return { restart, connectOptions };
}

describe('ASC webhookStrictToken opt-in', () => {
  test('boot reconnect: no flag = legacy (no webhookStrictToken key)', () => {
    for (const profileMetadata of [
      undefined,
      null,
      {},
      { ascWebhookStrictToken: false },
      { ascWebhookStrictToken: 'true' },
    ]) {
      const options = buildInstanceConnectOptions({ ...ASC_ROW, profileMetadata });
      expect(options).not.toHaveProperty('webhookStrictToken');
      expect(options.webhookVerifyToken).toBe('chave-1');
    }
  });

  test('boot reconnect: ascWebhookStrictToken: true forwards webhookStrictToken: true', () => {
    const options = buildInstanceConnectOptions({ ...ASC_ROW, profileMetadata: { ascWebhookStrictToken: true } });
    expect(options.webhookStrictToken).toBe(true);
  });

  test('restart without the flag connects in legacy mode', async () => {
    const { restart, connectOptions } = mount();
    expect((await restart()).status).toBe(200);
    expect(connectOptions()).not.toHaveProperty('webhookStrictToken');
    expect(connectOptions().webhookVerifyToken).toBe('chave-1');
  });

  test('restart with the flag on forwards webhookStrictToken: true', async () => {
    const { restart, connectOptions } = mount({ profileMetadata: { ascWebhookStrictToken: true } });
    expect((await restart()).status).toBe(200);
    expect(connectOptions().webhookStrictToken).toBe(true);
  });
});
