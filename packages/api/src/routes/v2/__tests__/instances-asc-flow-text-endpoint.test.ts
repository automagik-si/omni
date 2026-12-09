/**
 * ASC Flow text-bubble endpoint opt-in (`profileMetadata.ascFlowTextEndpoint`).
 *
 * Validates that the API boundary enforces `'callbackFlowMsg' | 'mensagem'` via
 * Zod while preserving sibling `profileMetadata` keys, and that create, connect,
 * restart, and boot reconnect forward the setting into plugin options.
 */

import { describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { buildInstanceConnectOptions } from '../../../plugins/instance-monitor';
import type { AppVariables } from '../../../types';
import { instancesRoutes } from '../instances';

const INSTANCE_ID = '66666666-6666-4666-8666-666666666666';

const ASC_FLOW_ROW = {
  channel: 'asc-flow',
  ascFlowBaseUrl: 'https://asc.test',
  ascFlowLogin: 'test-login',
  ascFlowChave: 'test-chave',
  ascFlowHandoffMode: 'flow' as const,
  ascFlowHandoffServico: 0,
  webhookVerifyToken: 'verify-token',
};

interface Captured {
  created?: Record<string, unknown>;
  updated?: Record<string, unknown>;
  connectOptions?: Record<string, unknown>;
}

function mount(initial: Record<string, unknown> = {}) {
  const captured: Captured = {};
  const app = new Hono<{ Variables: AppVariables }>();
  const row: Record<string, unknown> = {
    id: INSTANCE_ID,
    name: 'asc-flow-text-endpoint',
    agentId: null,
    profileMetadata: null,
    ...ASC_FLOW_ROW,
    ...initial,
  };

  const create = mock(async (data: Record<string, unknown>) => {
    captured.created = data;
    return { ...row, ...data };
  });
  const update = mock(async (_id: string, data: Record<string, unknown>) => {
    captured.updated = data;
    return { ...row, ...data };
  });
  const connect = mock(async (_id: string, config: { options: Record<string, unknown> }) => {
    captured.connectOptions = config.options;
  });
  const plugin = { connect, disconnect: mock(async () => {}) };

  app.use('*', async (c, next) => {
    c.set('services', {
      instances: {
        create,
        getById: mock(async () => row),
        update,
        listActive: mock(async () => []),
      },
    } as never);
    c.set('channelRegistry', { get: mock(() => plugin) } as never);
    c.set('apiKey', { id: 'test', name: 'test', scopes: ['*'], instanceIds: null, expiresAt: null } as never);
    await next();
  });

  app.route('/instances', instancesRoutes);

  const patch = (body: unknown) =>
    app.request(`/instances/${INSTANCE_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const postCreate = (body: unknown) =>
    app.request('/instances', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const postConnect = (body: unknown = {}) =>
    app.request(`/instances/${INSTANCE_ID}/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const postRestart = () => app.request(`/instances/${INSTANCE_ID}/restart`, { method: 'POST' });

  return { captured, create, update, patch, postCreate, postConnect, postRestart };
}

describe('PATCH /instances/:id — profileMetadata.ascFlowTextEndpoint validation', () => {
  test('accepts callbackFlowMsg and mensagem and preserves sibling profileMetadata keys', async () => {
    for (const ascFlowTextEndpoint of ['callbackFlowMsg', 'mensagem'] as const) {
      const { captured, patch } = mount();
      const res = await patch({
        profileMetadata: { ascFlowTextEndpoint, customTag: 'keep-me' },
      });

      expect(res.status).toBe(200);
      expect(captured.updated?.profileMetadata).toEqual({
        ascFlowTextEndpoint,
        customTag: 'keep-me',
      });
    }
  });

  test('accepts omitted, null profileMetadata, or null ascFlowTextEndpoint', async () => {
    for (const payload of [
      {},
      { profileMetadata: null },
      { profileMetadata: {} },
      { profileMetadata: { customTag: 'keep-me' } },
      { profileMetadata: { ascFlowTextEndpoint: null, customTag: 'keep-me' } },
    ]) {
      const { patch } = mount();
      const res = await patch(payload);
      expect(res.status).toBe(200);
    }
  });

  test('rejects invalid ascFlowTextEndpoint values with 400 without calling update', async () => {
    for (const bad of ['invalid', '', 'MENSAGEM', 123, true, {}]) {
      const { update, patch } = mount();
      const res = await patch({ profileMetadata: { ascFlowTextEndpoint: bad } });

      expect(res.status).toBe(400);
      expect(update).not.toHaveBeenCalled();
    }
  });
});

describe('asc-flow plugin option forwarding across create, connect, restart, and boot reconnect', () => {
  test('POST /instances validates and forwards ascFlowTextEndpoint to plugin.connect', async () => {
    const valid = mount();
    const res = await valid.postCreate({
      name: 'asc-flow-created',
      ...ASC_FLOW_ROW,
      profileMetadata: { ascFlowTextEndpoint: 'mensagem' },
    });

    expect(res.status).toBe(201);
    expect(valid.captured.connectOptions?.ascFlowTextEndpoint).toBe('mensagem');

    const omitted = mount();
    const resOmitted = await omitted.postCreate({
      name: 'asc-flow-default',
      ...ASC_FLOW_ROW,
    });
    expect(resOmitted.status).toBe(201);
    expect(omitted.captured.connectOptions).not.toHaveProperty('ascFlowTextEndpoint');

    const invalid = mount();
    const resInvalid = await invalid.postCreate({
      name: 'asc-flow-invalid',
      ...ASC_FLOW_ROW,
      profileMetadata: { ascFlowTextEndpoint: 'bad-value' },
    });
    expect(resInvalid.status).toBe(400);
    expect(invalid.create).not.toHaveBeenCalled();
  });

  test('POST /instances/:id/connect forwards valid ascFlowTextEndpoint and omits when absent', async () => {
    for (const endpoint of ['callbackFlowMsg', 'mensagem'] as const) {
      const { captured, postConnect } = mount({ profileMetadata: { ascFlowTextEndpoint: endpoint } });
      expect((await postConnect()).status).toBe(200);
      expect(captured.connectOptions?.ascFlowTextEndpoint).toBe(endpoint);
    }

    for (const profileMetadata of [null, {}, { ascFlowTextEndpoint: null }, { ascFlowTextEndpoint: 'bogus' }]) {
      const { captured, postConnect } = mount({ profileMetadata });
      expect((await postConnect()).status).toBe(200);
      expect(captured.connectOptions).not.toHaveProperty('ascFlowTextEndpoint');
    }
  });

  test('POST /instances/:id/restart forwards valid ascFlowTextEndpoint and omits when absent', async () => {
    for (const endpoint of ['callbackFlowMsg', 'mensagem'] as const) {
      const { captured, postRestart } = mount({ profileMetadata: { ascFlowTextEndpoint: endpoint } });
      expect((await postRestart()).status).toBe(200);
      expect(captured.connectOptions?.ascFlowTextEndpoint).toBe(endpoint);
    }

    const { captured, postRestart } = mount({ profileMetadata: null });
    expect((await postRestart()).status).toBe(200);
    expect(captured.connectOptions).not.toHaveProperty('ascFlowTextEndpoint');
  });

  test('boot reconnect (buildInstanceConnectOptions) forwards valid ascFlowTextEndpoint only for asc-flow', () => {
    for (const endpoint of ['callbackFlowMsg', 'mensagem'] as const) {
      const options = buildInstanceConnectOptions({
        ...ASC_FLOW_ROW,
        profileMetadata: { ascFlowTextEndpoint: endpoint },
      });
      expect(options.ascFlowTextEndpoint).toBe(endpoint);
    }

    for (const profileMetadata of [
      undefined,
      null,
      {},
      { ascFlowTextEndpoint: null },
      { ascFlowTextEndpoint: 'bad' },
    ]) {
      const options = buildInstanceConnectOptions({ ...ASC_FLOW_ROW, profileMetadata });
      expect(options).not.toHaveProperty('ascFlowTextEndpoint');
    }

    const otherChannel = buildInstanceConnectOptions({
      channel: 'asc',
      profileMetadata: { ascFlowTextEndpoint: 'mensagem' },
    });
    expect(otherChannel).not.toHaveProperty('ascFlowTextEndpoint');
  });
});
