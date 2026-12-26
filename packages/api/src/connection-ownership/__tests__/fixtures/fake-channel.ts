/**
 * A channel with one exclusive socket per instance, and the platform it talks to.
 *
 * The platform is a local WebSocket server, so "how many sockets are open for this
 * instance" and "who sent this frame" are facts seen from outside the copies.
 */
import {
  BaseChannelPlugin,
  DEFAULT_CAPABILITIES,
  type ExclusiveConnection,
  type InstanceConfig,
  type OutgoingMessage,
  type PluginContext,
  type SendResult,
} from '@omni/channel-sdk';
import type { ServerWebSocket } from 'bun';

interface Session {
  instanceId: string;
  copy: string;
}
export interface Frame extends Session {
  at: number;
  text: string;
}

export class FakePlatform {
  readonly frames: Frame[] = [];
  /** open/close in the order the platform saw them. */
  readonly log: Array<Session & { event: 'open' | 'close'; at: number; live: number }> = [];
  private readonly live = new Map<string, Set<ServerWebSocket<Session>>>();
  private readonly server = Bun.serve<Session>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request, server) {
      const query = new URL(request.url).searchParams;
      const data = { instanceId: query.get('instance') ?? '', copy: query.get('copy') ?? '' };
      return server.upgrade(request, { data }) ? undefined : new Response('websocket only', { status: 400 });
    },
    websocket: {
      open: (ws) => {
        const sockets = this.live.get(ws.data.instanceId) ?? new Set();
        this.live.set(ws.data.instanceId, sockets.add(ws));
        this.log.push({ ...ws.data, event: 'open', at: Date.now(), live: sockets.size });
      },
      message: (ws, text) => void this.frames.push({ ...ws.data, at: Date.now(), text: String(text) }),
      close: (ws) => {
        const sockets = this.live.get(ws.data.instanceId);
        sockets?.delete(ws);
        this.log.push({ ...ws.data, event: 'close', at: Date.now(), live: sockets?.size ?? 0 });
      },
    },
  });

  get url(): string {
    return `ws://127.0.0.1:${this.server.port}`;
  }
  sockets(instanceId: string): string[] {
    return [...(this.live.get(instanceId) ?? [])].map((ws) => ws.data.copy);
  }
  /** The most sockets this instance ever had open at the same moment. */
  mostAtOnce(instanceId: string): number {
    return Math.max(0, ...this.log.filter((entry) => entry.instanceId === instanceId).map((entry) => entry.live));
  }
  framesOf(instanceId: string, copy: string): Frame[] {
    return this.frames.filter((frame) => frame.instanceId === instanceId && frame.copy === copy);
  }
  async stop(): Promise<void> {
    await this.server.stop(true);
  }
}

export class FakeSocketPlugin extends BaseChannelPlugin {
  readonly id = 'discord' as const;
  readonly name = 'Fake socket channel';
  readonly version = '0.0.0';
  readonly capabilities = { ...DEFAULT_CAPABILITIES, canSendText: true };

  readonly sockets = new Map<string, WebSocket>();
  /** Connection storage of the current socket, kept past its end like a late background key write would. */
  readonly sessions = new Map<string, ReturnType<FakeSocketPlugin['connectionStorage']>>();
  /** Delay before the socket opens: the window where a disconnect finds nothing to close. */
  openDelayMs = 0;
  /** How long the socket stays open after the plugin was told to close it. */
  closeDelayMs = 0;
  /** A channel that forgets to ask again after a slow start. */
  forgetsToAsk = false;
  failConnect: string | null = null;

  constructor(
    private readonly platformUrl: string,
    private readonly copy: string,
  ) {
    super();
  }

  exclusiveConnection(_instanceId: string, config: InstanceConfig): ExclusiveConnection | null {
    if (config.options?.webhook === true) return null;
    const key = config.options?.connectionKey;
    return typeof key === 'string' ? { key } : {};
  }

  async connect(instanceId: string, config: InstanceConfig): Promise<void> {
    if (this.sockets.has(instanceId)) return;
    if (this.failConnect) throw new Error(this.failConnect);
    this.assertMayOpenConnection(instanceId);
    this.sessions.set(instanceId, this.connectionStorage(instanceId));
    if (this.openDelayMs) await Bun.sleep(this.openDelayMs);
    if (!this.forgetsToAsk) this.assertMayOpenConnection(instanceId);
    const socket = new WebSocket(`${this.platformUrl}/?instance=${instanceId}&copy=${this.copy}`);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('platform refused the socket'));
    });
    this.sockets.set(instanceId, socket);
    this.instances.setInstance(instanceId, config, { state: 'connected', since: new Date() });
  }

  async disconnect(instanceId: string): Promise<void> {
    const socket = this.sockets.get(instanceId);
    const config = this.instances.get(instanceId)?.config;
    if (config) this.instances.setInstance(instanceId, config, { state: 'disconnected', since: new Date() });
    if (!socket) return;
    this.sockets.delete(instanceId);
    if (this.closeDelayMs) await Bun.sleep(this.closeDelayMs);
    await new Promise<void>((resolve) => {
      socket.onclose = () => resolve();
      socket.close();
    });
  }

  async logout(instanceId: string): Promise<void> {
    await this.disconnect(instanceId);
    await this.connectionStorage(instanceId).delete(`auth:${instanceId}:creds`);
  }

  /** A frame the plugin sends by itself (receipt, presence), not through the API. */
  sendFrame(instanceId: string, text: string): void {
    const socket = this.sockets.get(instanceId);
    if (!socket) throw new Error('not connected');
    this.assertConnectionOwned(instanceId);
    socket.send(text);
  }

  async sendMessage(instanceId: string, message: OutgoingMessage): Promise<SendResult> {
    this.sendFrame(instanceId, message.content.text ?? '');
    return { success: true, messageId: `${this.copy}-1`, timestamp: Date.now() };
  }

  async fetchBlocklist(instanceId: string): Promise<{ copy: string; at: Date; raw: Buffer }> {
    this.assertConnectionOwned(instanceId);
    return { copy: this.copy, at: new Date(0), raw: Buffer.from([1, 2, 3]) };
  }

  async starMessage(instanceId: string, _chatId: string, messageId: string): Promise<void> {
    if (messageId === 'slow') await Bun.sleep(5_000);
    this.sendFrame(instanceId, `star ${messageId}`);
  }
}

const silent = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

export function fakeContext(over: Partial<PluginContext>): PluginContext {
  return {
    eventBus: { publish: async () => ({ id: 'none', sequence: 0, stream: 'none' }) },
    logger: silent,
    config: { env: 'development', apiBaseUrl: '', webhookBaseUrl: '', mediaStorage: { type: 'local' } },
    db: { execute: async () => [], getDrizzle: () => null },
    ...over,
  } as unknown as PluginContext;
}

export async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await Bun.sleep(20);
  }
}
