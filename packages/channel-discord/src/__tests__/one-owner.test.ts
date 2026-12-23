/**
 * What Discord does when another process owns the connection. The real discord.js against a local server
 * that speaks enough of the REST API and the gateway to log a bot in.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { InstanceConfig, OutgoingMessage } from '@omni/channel-sdk';
import { ERROR_CODES, OmniError } from '@omni/core';
import type { ServerWebSocket } from 'bun';
import { DefaultRestOptions } from 'discord.js';
import { registerGlobalCommands } from '../commands/slash';
import { DiscordPlugin } from '../plugin';

const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4.fake.token';
const CHANNEL = '223456789012345678';
const bot = { id: '123456789012345678', username: 'omni', discriminator: '0', bot: true, avatar: null };

/** Discord, as seen from outside: which requests arrived, which gateway sessions are open. */
class FakeDiscord {
  readonly requests: string[] = [];
  readonly sessions = new Set<ServerWebSocket<unknown>>();
  mostSessions = 0;
  /** Runs before the bot is told it is logged in. */
  beforeReady: () => void = () => {};
  private readonly server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request, server) => {
      const { pathname } = new URL(request.url);
      if (pathname.startsWith('/gateway'))
        return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
      this.requests.push(`${request.method} ${pathname.replace(/^\/v10/, '')}`);
      if (pathname.endsWith('/gateway/bot')) {
        const limit = { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 };
        return Response.json({ url: `ws://127.0.0.1:${server.port}/gateway`, shards: 1, session_start_limit: limit });
      }
      if (pathname.endsWith(`/channels/${CHANNEL}`)) return Response.json({ id: CHANNEL, type: 1, recipients: [bot] });
      return Response.json({ id: '1', channel_id: CHANNEL, author: bot, content: '', attachments: [], embeds: [] });
    },
    websocket: {
      open: (ws) => {
        this.sessions.add(ws);
        this.mostSessions = Math.max(this.mostSessions, this.sessions.size);
        ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
      },
      message: (ws, text) => {
        const { op } = JSON.parse(String(text));
        if (op === 1) ws.send(JSON.stringify({ op: 11 }));
        if (op !== 2) return;
        this.beforeReady();
        const d = { v: 10, user: bot, guilds: [], session_id: 's', application: { id: bot.id, flags: 0 } };
        const resume_gateway_url = `ws://127.0.0.1:${this.server.port}/gateway`;
        ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { ...d, resume_gateway_url } }));
      },
      close: (ws) => void this.sessions.delete(ws),
    },
  });
  readonly api = `http://127.0.0.1:${this.server.port}`;
  stop = () => this.server.stop(true);
}

describe('Discord with one owner per connection', () => {
  const restOptions = DefaultRestOptions as { api: string };
  const realApi = restOptions.api;
  let discord: FakeDiscord;
  let plugin: DiscordPlugin;
  let id: string;
  let lease: { owned: boolean; mayOpen: boolean };

  const refuse = () => {
    throw new OmniError({ code: ERROR_CODES.CONNECTION_NOT_OWNED, message: 'not ours', recoverable: true });
  };
  const config = (): InstanceConfig => ({ instanceId: id, credentials: {}, options: { token: TOKEN } });
  const text: OutgoingMessage = { to: CHANNEL, content: { type: 'text', text: 'hi' } };
  const codeOf = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error) => error.code ?? String(error),
    );
  const clientOf = () => (plugin as unknown as { clients: Map<string, never> }).clients.get(id) as never;

  beforeAll(() => {
    discord = new FakeDiscord();
    restOptions.api = discord.api;
  });
  afterAll(() => {
    restOptions.api = realApi;
    discord.stop();
  });
  beforeEach(() => {
    id = crypto.randomUUID();
    lease = { owned: true, mayOpen: true };
    discord.requests.length = 0;
    discord.mostSessions = 0;
    discord.beforeReady = () => {};
    plugin = new DiscordPlugin();
    const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
    Object.assign(plugin, {
      logger,
      storage: { get: async () => null, set: async () => {}, delete: async () => true },
      eventBus: { publish: async () => {} },
      connectionGuard: {
        assertOwned: () => lease.owned || refuse(),
        assertMayOpen: () => (lease.owned && lease.mayOpen) || refuse(),
      },
    });
  });
  afterEach(async () => {
    lease.owned = true;
    await plugin.disconnect(id);
  });

  test('it asks for the lease: a bot token has one gateway session', () => {
    expect(plugin.exclusiveConnection()).toEqual({});
  });

  test('refused before the login: nothing leaves, no session opens', async () => {
    lease.owned = false;
    expect(await codeOf(plugin.connect(id, config()))).toBe('CONNECTION_NOT_OWNED');
    expect(discord.requests).toEqual([]);
    expect(discord.mostSessions).toBe(0);
  });

  test('a disconnect that lands during the login leaves no session open', async () => {
    discord.beforeReady = () => {
      lease.mayOpen = false;
    };
    expect(await codeOf(plugin.connect(id, config()))).toBe('CONNECTION_NOT_OWNED');
    expect(discord.mostSessions).toBe(1);
    expect(discord.sessions.size).toBe(0);
  });

  test('once the lease is lost no request leaves, and none is retried', async () => {
    await plugin.connect(id, config());
    expect((await plugin.sendMessage(id, text)).success).toBe(true);
    const before = discord.requests.length;
    lease.owned = false;
    const result = await plugin.sendMessage(id, text).catch((error) => ({ success: false, error: String(error) }));
    expect(result.success).toBe(false);
    const command = { name: 'ping', description: 'p' };
    await expect(registerGlobalCommands(clientOf(), [command])).rejects.toThrow('not ours');
    expect(discord.requests).toHaveLength(before);
  });

  test('disconnect resolves after the session is closed', async () => {
    await plugin.connect(id, config());
    expect(discord.sessions.size).toBe(1);
    await plugin.disconnect(id);
    expect(discord.sessions.size).toBe(0);
  });

  test('the plugin’s own reconnect replaces the session, and asks first', async () => {
    await plugin.connect(id, config());
    const reconnect = () =>
      (
        plugin as unknown as { createConnection(id: string, config: InstanceConfig, token: string): Promise<void> }
      ).createConnection(id, config(), TOKEN);
    await reconnect();
    expect(discord.mostSessions).toBe(1);
    expect(discord.sessions.size).toBe(1);
    lease.owned = false;
    expect(await codeOf(reconnect())).toBe('CONNECTION_NOT_OWNED');
    expect(discord.sessions.size).toBe(0);
  });
});
