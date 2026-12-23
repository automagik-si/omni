/** What Telegram does when another process owns the connection: the real grammY against a local Bot API. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { InstanceConfig, OutgoingMessage } from '@omni/channel-sdk';
import { ERROR_CODES, OmniError } from '@omni/core';

/** Set while these tests run: `mock.module` is process-wide and the other suites want Telegram's address. */
let apiRoot: string | undefined;
const realGrammy = await import('grammy');
class LocalBot extends realGrammy.Bot {
  constructor(token: string, config?: ConstructorParameters<typeof realGrammy.Bot>[1]) {
    super(token, apiRoot ? { ...config, client: { ...config?.client, apiRoot } } : config);
  }
}
mock.module('grammy', () => ({ ...realGrammy, Bot: LocalBot }));
const { TelegramPlugin } = await import('../plugin');

const until = async (what: string, check: () => boolean) => {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await Bun.sleep(5);
  }
};

describe('Telegram with one owner per connection', () => {
  const calls: string[] = [];
  let polling = 0;
  /** Answered final calls: the ones that confirm the updates already handled. */
  let confirmed = 0;
  let onCall: (method: string) => void = () => {};
  let server: ReturnType<typeof Bun.serve>;
  let plugin: InstanceType<typeof TelegramPlugin>;
  let id: string;
  let lease: { owned: boolean; mayOpen: boolean };

  const refuse = () => {
    throw new OmniError({ code: ERROR_CODES.CONNECTION_NOT_OWNED, message: 'not ours', recoverable: true });
  };
  const config = (): InstanceConfig => ({ instanceId: id, credentials: { token: '123456:local-test-token' } });
  const text: OutgoingMessage = { to: '7', content: { type: 'text', text: 'hi' } };

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 60,
      fetch: async (request) => {
        const method = new URL(request.url).pathname.split('/').pop() ?? '';
        const body = (await request.json().catch(() => ({}))) as { timeout?: number };
        calls.push(method);
        onCall(method);
        const me = { id: 123456, is_bot: true, first_name: 'Omni', username: 'omni_bot' };
        if (method === 'getMe') return Response.json({ ok: true, result: me });
        if (method !== 'getUpdates') {
          const message = { message_id: 1, date: 1, chat: { id: 7, type: 'private' }, from: me, text: 'hi' };
          return Response.json({ ok: true, result: method === 'sendMessage' ? message : true });
        }
        // A long poll: held until the bot gives up on it.
        if (body.timeout) {
          polling++;
          await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
          polling--;
        } else {
          await Bun.sleep(50);
          confirmed++;
        }
        return Response.json({ ok: true, result: [] });
      },
    });
    apiRoot = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => {
    apiRoot = undefined;
    server.stop(true);
  });
  beforeEach(() => {
    id = crypto.randomUUID();
    lease = { owned: true, mayOpen: true };
    calls.length = 0;
    confirmed = 0;
    onCall = () => {};
    plugin = new TelegramPlugin();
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

  test('polling needs an owner, a webhook does not', () => {
    expect(plugin.exclusiveConnection(id, config())).toEqual({});
    expect(plugin.exclusiveConnection(id, { ...config(), options: { mode: 'webhook' } })).toBeNull();
  });

  test('refused: nothing leaves', async () => {
    lease.owned = false;
    await expect(plugin.connect(id, config())).rejects.toThrow('not ours');
    expect(calls).toEqual([]);
  });

  test('a disconnect that lands while the bot is being set up: it never polls', async () => {
    onCall = () => {
      lease.mayOpen = false;
    };
    await expect(plugin.connect(id, config())).rejects.toMatchObject({ code: 'CONNECTION_NOT_OWNED' });
    await plugin.disconnect(id);
    expect(calls).toContain('getMe');
    expect(calls).not.toContain('getUpdates');
  });

  test('disconnect resolves after the last poll ended, and none follows', async () => {
    await plugin.connect(id, config());
    await until('it polls', () => polling === 1);
    await plugin.disconnect(id);
    expect(confirmed).toBe(1);
    await until('the poll ended', () => polling === 0);
    const before = calls.length;
    await Bun.sleep(100);
    expect(calls).toHaveLength(before);
  });

  test('once the lease is lost neither a message nor a poll leaves', async () => {
    await plugin.connect(id, config());
    await until('it polls', () => polling === 1);
    expect((await plugin.sendMessage(id, text)).success).toBe(true);
    const before = calls.length;
    lease.owned = false;
    expect((await plugin.sendMessage(id, text)).success).toBe(false);
    await plugin.disconnect(id);
    await until('the poll ended', () => polling === 0);
    expect(calls).toHaveLength(before);
  });

  test('a bot that does not stop does not hold the disconnect for ever', async () => {
    await plugin.connect(id, config());
    await until('it polls', () => polling === 1);
    const { getBot } = await import('../client');
    const bot = getBot(id);
    if (!bot) throw new Error('No bot');
    const stop = bot.stop.bind(bot);
    bot.stop = () => {
      void stop();
      return new Promise(() => {});
    };
    const started = Date.now();
    await plugin.disconnect(id);
    expect(Date.now() - started).toBeLessThan(7_000);
  }, 10_000);
});
