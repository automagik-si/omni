/**
 * What WhatsApp does when another process owns the connection. The frames are those of the real Baileys,
 * against a local WebSocket server; the plugin's own steps run against a fake socket.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { InstanceConfig, PluginStorage } from '@omni/channel-sdk';
import { ERROR_CODES, OmniError } from '@omni/core';
import type { AuthenticationState } from 'baileys';
import type { ServerWebSocket } from 'bun';

/** `mock.module` is process-wide: the real Baileys stays in place unless a test here sets a fake. */
const realBaileys = await import('baileys');
const { default: makeRealSocket, fetchLatestBaileysVersion, initAuthCreds } = realBaileys;
let fakeSocket: ((config: { auth: AuthenticationState }) => unknown) | null = null;
mock.module('baileys', () => ({
  ...realBaileys,
  default: (...args: Parameters<typeof makeRealSocket>) => (fakeSocket ? fakeSocket(args[0]) : makeRealSocket(...args)),
  fetchLatestBaileysVersion: async () =>
    fakeSocket ? { version: [2, 3000, 0], isLatest: true } : fetchLatestBaileysVersion(),
}));
const { WhatsAppPlugin } = await import('../plugin');
const { closeSocket, guardFrames } = await import('../socket');

const refuse = () => {
  throw new OmniError({ code: ERROR_CODES.CONNECTION_NOT_OWNED, message: 'not ours', recoverable: true });
};
const until = async (what: string, check: () => boolean) => {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await Bun.sleep(5);
  }
};

describe('the frames of the real Baileys', () => {
  const frames: number[] = [];
  const open = new Set<ServerWebSocket<unknown>>();
  let opened = 0;
  let server: ReturnType<typeof Bun.serve>;
  const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request, self) =>
        self.upgrade(request, { data: undefined }) ? undefined : new Response(null, { status: 400 }),
      websocket: {
        open: (ws) => {
          open.add(ws);
          opened++;
        },
        message: (_ws, frame) => void frames.push(frame.length),
        close: (ws) => void open.delete(ws),
      },
    });
  });
  afterAll(() => server.stop(true));
  beforeEach(() => {
    frames.length = 0;
    opened = 0;
  });

  const connect = () => {
    const sock = makeRealSocket({
      waWebSocketUrl: `ws://127.0.0.1:${server.port}`,
      version: [2, 3000, 0],
      auth: {
        creds: initAuthCreds(),
        keys: { get: async () => ({}), set: async () => {} },
      },
      logger: silent as never,
    });
    sock.ev.on('connection.update', () => {});
    return sock;
  };

  test('every frame passes the check, the handshake Baileys sends by itself included', async () => {
    let asked = 0;
    const sock = connect();
    guardFrames(sock, () => {
      asked++;
    });
    await until('the handshake arrived', () => frames.length > 0);
    expect(asked).toBe(frames.length);
    await closeSocket(sock);
  });

  test('refused frames never reach the server, and the socket ends up closed', async () => {
    const sock = connect();
    guardFrames(sock, refuse);
    await until('the socket opened', () => opened === 1);
    await expect(sock.sendRawMessage(new Uint8Array([1, 2, 3]))).rejects.toThrow();
    await closeSocket(sock);
    await until('the server saw the close', () => open.size === 0);
    expect(frames).toEqual([]);
  });

  test('a Baileys that hides its transport is refused instead of running unguarded', () => {
    expect(() => guardFrames({ ws: {} } as never, refuse)).toThrow('cannot be guarded');
  });
});

/**
 * Storage the way the host binds it to a lease: a store made for a connection writes only while that
 * lease lasts. The store itself, not made for a connection, writes always.
 */
class LeasedStorage implements PluginStorage {
  bound = true;
  writes: Promise<void> = Promise.resolve();
  constructor(readonly data = new Map<string, unknown>()) {}
  get = async <T>(key: string) => (this.data.get(key) as T) ?? null;
  set = async <T>(key: string, value: T) => {
    await this.writes;
    if (!this.bound) refuse();
    this.data.set(key, value);
  };
  delete = async (key: string) => this.data.delete(key);
  has = async (key: string) => this.data.has(key);
  keys = async () => [...this.data.keys()];
  readonly made: LeasedStorage[] = [];
  forConnection = () => {
    const store = new LeasedStorage(this.data);
    store.writes = this.writes;
    this.made.push(store);
    return store;
  };
  /** Another process has the lease: every store made so far is refused. */
  endLease() {
    for (const store of this.made) store.bound = false;
  }
}

class FakeSocket {
  readonly ev = new EventEmitter();
  readonly ws = { socket: { send: mock(() => {}), terminate: mock(() => {}) } };
  readonly end = mock(async () => {});
  readonly logout = mock(async () => {});
}

describe('the plugin', () => {
  let plugin: InstanceType<typeof WhatsAppPlugin>;
  let storage: LeasedStorage;
  let id: string;
  let lease: { owned: boolean; mayOpen: boolean };
  let made: FakeSocket[];
  let auth: AuthenticationState;
  let whileMaking: () => void;
  const config = (): InstanceConfig => ({ instanceId: id, credentials: {} });

  beforeEach(() => {
    id = crypto.randomUUID();
    lease = { owned: true, mayOpen: true };
    storage = new LeasedStorage();
    made = [];
    whileMaking = () => {};
    fakeSocket = (options) => {
      auth = options.auth;
      const sock = new FakeSocket();
      made.push(sock);
      whileMaking();
      return sock;
    };
    plugin = new WhatsAppPlugin();
    const logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => logger };
    Object.assign(plugin, {
      logger,
      storage,
      eventBus: { publish: async () => ({ id: 'e', sequence: 1, stream: 's' }) },
      connectionGuard: {
        assertOwned: () => lease.owned || refuse(),
        assertMayOpen: () => (lease.owned && lease.mayOpen) || refuse(),
      },
    });
  });
  afterEach(async () => {
    await plugin.disconnect(id);
    fakeSocket = null;
  });

  test('it asks for the lease', () => {
    expect(plugin.exclusiveConnection()).toEqual({});
  });

  test('refused: no socket is made', async () => {
    lease.owned = false;
    await expect(plugin.connect(id, config())).rejects.toMatchObject({ code: 'CONNECTION_NOT_OWNED' });
    expect(made).toHaveLength(0);
  });

  test('a disconnect that lands while the socket is made: it is closed again', async () => {
    whileMaking = () => {
      lease.mayOpen = false;
    };
    await expect(plugin.connect(id, config())).rejects.toMatchObject({ code: 'CONNECTION_NOT_OWNED' });
    expect(made).toHaveLength(1);
    expect(made[0]?.end).toHaveBeenCalledTimes(1);
  });

  test('its socket sends nothing once the lease is lost', async () => {
    await plugin.connect(id, config());
    const { socket } = made[0]?.ws ?? {};
    if (!socket) throw new Error('No socket');
    (socket.send as (frame: string) => void)('ours');
    lease.owned = false;
    expect(() => (socket.send as (frame: string) => void)('late')).toThrow('not ours');
  });

  test('disconnect waits for the socket to close', async () => {
    await plugin.connect(id, config());
    const closing = Promise.withResolvers<void>();
    made[0]?.end.mockImplementation(() => closing.promise);
    let done = false;
    const disconnecting = plugin.disconnect(id).then(() => {
      done = true;
    });
    await Bun.sleep(50);
    expect(done).toBe(false);
    closing.resolve();
    await disconnecting;
    expect(done).toBe(true);
  });

  test('a socket that does not close is cut', async () => {
    await plugin.connect(id, config());
    made[0]?.end.mockImplementation(() => new Promise(() => {}));
    await plugin.disconnect(id);
    expect(made[0]?.ws.socket.terminate).toHaveBeenCalledTimes(1);
  }, 10_000);

  test('disconnect waits for session keys that are still being written', async () => {
    const { createStorageAuthState } = await import('../auth');
    const writing = Promise.withResolvers<void>();
    const { state, flush } = await createStorageAuthState(storage, id);
    (plugin as unknown as { authFlushes: Map<string, () => Promise<void>> }).authFlushes.set(id, flush);
    storage.writes = writing.promise;
    const written = state.keys.set({ session: { '551199.0': new Uint8Array([1]) } });
    let done = false;
    const disconnecting = plugin.disconnect(id).then(() => {
      done = true;
    });
    await Bun.sleep(50);
    expect(done).toBe(false);
    writing.resolve();
    await disconnecting;
    await written;
    expect([...storage.data.keys()].some((key) => key.includes('session'))).toBe(true);
  });

  test('credentials that arrive after the lease is lost are dropped, without an unhandled error', async () => {
    await plugin.connect(id, config());
    storage.endLease();
    const [save] = made[0]?.ev.listeners('creds.update') ?? [];
    await (save as (update: object) => Promise<void>)({ registered: true });
    expect(storage.data.size).toBe(0);
  });

  test('a session key that Baileys writes after the lease is lost does not replace the new owner’s', async () => {
    const key = `auth:${id}:keys:session:551199.0`;
    await plugin.connect(id, config());
    await auth.keys.set({ session: { '551199.0': new Uint8Array([1]) } });
    await until('the key was stored', () => storage.data.has(key));
    storage.endLease();
    storage.data.set(key, 'written by the new owner');
    await auth.keys.set({ session: { '551199.0': new Uint8Array([2]) } });
    await Bun.sleep(50);
    expect(storage.data.get(key)).toBe('written by the new owner');

    // A connection made under a new lease writes again.
    await plugin.disconnect(id);
    await plugin.connect(id, config());
    await auth.keys.set({ session: { '551199.0': new Uint8Array([3]) } });
    await until('the key was stored', () => storage.data.get(key) !== 'written by the new owner');
  });
});
