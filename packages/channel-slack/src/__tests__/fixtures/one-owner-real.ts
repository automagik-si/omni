/**
 * Run by one-owner.test.ts in a process of its own, because other suites replace `@slack/bolt` for the
 * whole process. The real Bolt, Socket Mode client and Web API client against a local server: only the
 * HTTP transport under the Web API client is replaced, so nothing can reach Slack.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import type { InstanceConfig, OutgoingMessage } from '@omni/channel-sdk';
import { ERROR_CODES, OmniError } from '@omni/core';
import type { ServerWebSocket } from 'bun';
import { SlackPlugin } from '../../plugin';

const calls: string[] = [];
const sockets = new Set<ServerWebSocket<unknown>>();
let mostSockets = 0;
let beforeHello: () => void = () => {};
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: (request, self) => (self.upgrade(request) ? undefined : new Response(null, { status: 400 })),
  websocket: {
    open: (ws) => {
      sockets.add(ws);
      mostSockets = Math.max(mostSockets, sockets.size);
      beforeHello();
      ws.send(JSON.stringify({ type: 'hello', num_connections: 1 }));
    },
    message() {},
    close: (ws) => void sockets.delete(ws),
  },
});

type Request = { url?: string };
const axios = createRequire(createRequire(import.meta.url).resolve('@slack/web-api'))('axios');
axios.defaults.adapter = async (config: Request) => {
  const method = `${config.url}`.replace(/^.*\/api\//, '');
  calls.push(method);
  const answers: Record<string, object> = {
    'apps.connections.open': { url: `ws://127.0.0.1:${server.port}/link` },
    'auth.test': { team_id: 'T1', user_id: 'U1', bot_id: 'B1', user: 'omni', team: 'Test' },
    'chat.postMessage': { ts: '1.1', channel: 'C1' },
  };
  const data = { ok: true, ...answers[method] };
  return { status: 200, statusText: 'OK', headers: {}, config, request: { path: `/api/${method}` }, data };
};

/** The parts of a receiver these tests reach into: every client that can send for its instances. */
interface Receiver {
  app: { client: { chat: { postMessage(message: object): Promise<unknown> } } };
  connection: { socketClient: { webClient: { apps: { connections: { open(): Promise<unknown> } } } } };
  clientForBotToken(token: string): { auth: { test(): Promise<unknown> } };
}

interface UserClient {
  search: { messages(query: object): Promise<unknown> };
}

describe('Slack Socket Mode with one owner per connection', () => {
  let plugin: SlackPlugin;
  let id: string;
  let lost: Set<string>;
  let mayOpen: boolean;

  const refuse = () => {
    throw new OmniError({ code: ERROR_CODES.CONNECTION_NOT_OWNED, message: 'not ours', recoverable: true });
  };
  const config = (instanceId = id): InstanceConfig => ({
    instanceId,
    credentials: {},
    options: { botToken: `xoxb-${instanceId}`, appToken: 'xapp-1', mode: 'socket', force: true },
  });
  const text: OutgoingMessage = { to: 'C1', content: { type: 'text', text: 'hi' } };
  const send = (instanceId = id) =>
    plugin.sendMessage(instanceId, text).catch((error) => ({ success: false, error: String(error) }));
  const receiverOf = () => {
    const [receiver] = (plugin as unknown as { receivers: Map<string, Receiver> }).receivers.values();
    if (!receiver) throw new Error('No receiver');
    return receiver;
  };

  beforeEach(() => {
    id = crypto.randomUUID();
    lost = new Set();
    mayOpen = true;
    calls.length = 0;
    mostSockets = 0;
    beforeHello = () => {};
    plugin = new SlackPlugin();
    const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
    Object.assign(plugin, {
      logger,
      storage: { get: async () => null, set: async () => {}, delete: async () => true, keys: async () => [] },
      eventBus: { publish: async () => {} },
      connectionGuard: {
        assertOwned: (instanceId: string) => !lost.has(instanceId) || refuse(),
        assertMayOpen: (instanceId: string) => (!lost.has(instanceId) && mayOpen) || refuse(),
      },
    });
  });
  afterEach(async () => {
    lost.clear();
    await plugin.disconnect(id);
    for (const socket of sockets) socket.terminate();
  });
  afterAll(() => server.stop(true));

  test('refused before the start: no socket is asked for', async () => {
    mayOpen = false;
    await expect(plugin.connect(id, config())).rejects.toMatchObject({ code: 'CONNECTION_NOT_OWNED' });
    expect(calls).not.toContain('apps.connections.open');
    expect(mostSockets).toBe(0);
  });

  test('a disconnect that lands during the start leaves no socket open', async () => {
    beforeHello = () => {
      mayOpen = false;
    };
    await expect(plugin.connect(id, config())).rejects.toMatchObject({ code: 'CONNECTION_NOT_OWNED' });
    expect(mostSockets).toBe(1);
    expect(sockets.size).toBe(0);
  });

  test('disconnect resolves after the socket is closed', async () => {
    await plugin.connect(id, config());
    expect(sockets.size).toBe(1);
    await plugin.disconnect(id);
    expect(sockets.size).toBe(0);
  });

  test('once the lease is lost no message leaves and no new socket is asked for, without retries', async () => {
    await plugin.connect(id, config());
    expect((await send()).success).toBe(true);
    const { app, connection } = receiverOf();
    const before = calls.length;
    lost.add(id);
    expect((await send()).success).toBe(false);
    // What Socket Mode itself calls when it wants its socket back.
    await expect(connection.socketClient.webClient.apps.connections.open()).rejects.toThrow('not ours');
    await expect(app.client.chat.postMessage({ channel: 'C1', text: 'late' })).rejects.toThrow('not ours');
    expect(calls).toHaveLength(before);
  });

  test('a request left behind by a disconnected instance is still refused', async () => {
    await plugin.connect(id, config());
    const client = receiverOf().clientForBotToken(`xoxb-${id}`);
    await plugin.disconnect(id);
    const before = calls.length;
    lost.add(id);
    await expect(client.auth.test()).rejects.toThrow('not ours');
    expect(calls).toHaveLength(before);
  });

  test('user mode: the client that acts as the person is refused like the others', async () => {
    const asUser = { authMode: 'user', userToken: `xoxp-${id}`, botToken: undefined };
    await plugin.connect(id, { ...config(), options: { ...config().options, ...asUser } });
    expect((await send()).success).toBe(true);
    const { attachments } = plugin as unknown as { attachments: Map<string, { userClient: UserClient }> };
    const { userClient } = attachments.get(id) ?? {};
    const before = calls.length;
    lost.add(id);
    expect((await send()).success).toBe(false);
    await expect(userClient?.search.messages({ query: 'x' }) as Promise<unknown>).rejects.toThrow('not ours');
    expect(calls).toHaveLength(before);
  });

  test('two instances behind one app token share one socket; losing one leaves the other working', async () => {
    const other = crypto.randomUUID();
    await plugin.connect(id, config());
    await plugin.connect(other, config(other));
    expect(sockets.size).toBe(1);
    lost.add(id);
    await plugin.disconnect(id);
    expect(sockets.size).toBe(1);
    expect((await send(other)).success).toBe(true);
    await plugin.disconnect(other);
    expect(sockets.size).toBe(0);
  });
});
