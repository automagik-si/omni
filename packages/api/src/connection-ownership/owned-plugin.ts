/**
 * The view of a channel plugin the rest of the API gets: the same plugin, except that its connection
 * is opened, used and closed under the instance's lease.
 *
 * Every caller reaches plugins through the registry, so wrapping them there covers the routes, the
 * instance monitor, the dispatcher and the workers without each having to know about leases.
 *
 * Channels without `exclusiveConnection` (webhook channels) are handed out untouched.
 */

import type { ChannelPlugin, ConnectionStatus, InstanceConfig } from '@omni/channel-sdk';
import { LIVE_CALLS, type LiveCall, isLiveCall } from './live-calls';
import { type ConnectionOwnership, connectionElsewhere, connectionNotOwned, isConnectionNotOwned } from './ownership';
import { noteWrite } from './refusals';

type Call = (instanceId: string, ...args: unknown[]) => unknown;

/** How long a disconnect waits for a connect under way before it closes what there is. */
const CONNECT_WAIT_MS = 20_000;

class OwnedPlugin {
  /** The connect, disconnect or logout running per instance: they never overlap. */
  private readonly changing = new Map<string, Promise<unknown>>();

  constructor(
    readonly raw: ChannelPlugin,
    readonly ownership: ConnectionOwnership,
  ) {}

  async connect(instanceId: string, config: InstanceConfig): Promise<void> {
    const exclusive = this.raw.exclusiveConnection?.(instanceId, config);

    await this.oneAtATime(instanceId, async () => {
      if (!exclusive) {
        if (this.ownership.isOwned(instanceId)) await this.closeAndRelease(instanceId);
        this.ownership.setExempt(instanceId);
        return this.raw.connect(instanceId, config);
      }
      const refused = await this.ownership.acquire(instanceId, {
        connectionKey: exclusive.key,
        close: () => this.raw.disconnect(instanceId),
      });
      if (refused) throw connectionElsewhere(instanceId);
      try {
        await this.raw.connect(instanceId, config);
        // The lease can be lost, or a disconnect can give up waiting, while the socket was opening.
        this.ownership.assertMayOpen(instanceId);
      } catch (error) {
        // Alone, a failed connect keeps the lease: the monitor retries here, as it always did.
        if (this.ownership.shared || !this.ownership.isOwned(instanceId)) await this.closeAndRelease(instanceId);
        throw error;
      }
    });
  }

  async disconnect(instanceId: string): Promise<void> {
    await this.ownership.forget(instanceId);
    await this.refuseIfElsewhere(instanceId);
    this.ownership.beginClose(instanceId);
    await this.oneAtATime(instanceId, () => this.closeAndRelease(instanceId));
  }

  /** Logging out may open a short-lived connection to unlink the device, so it needs the lease too. */
  async logout(instanceId: string): Promise<void> {
    const raw = this.raw as ChannelPlugin & { logout(instanceId: string): Promise<void> };
    await this.oneAtATime(instanceId, async () => {
      const refused = await this.ownership.acquire(instanceId, { close: () => raw.disconnect(instanceId) });
      if (refused) throw connectionElsewhere(instanceId);
      try {
        await raw.logout(instanceId);
      } finally {
        await this.ownership.release(instanceId);
      }
    });
  }

  /** The local status, unless another process is the one that knows it. */
  async getStatus(instanceId: string): Promise<ConnectionStatus> {
    await this.refuseIfElsewhere(instanceId);
    return this.raw.getStatus(instanceId);
  }

  /** Use the live connection, if it is here. Alone, calls go straight through instead. */
  async live(method: LiveCall, instanceId: string, args: unknown[]): Promise<unknown> {
    if (this.ownership.isOwned(instanceId)) {
      if (!(await this.ownership.confirm(instanceId))) throw connectionNotOwned(instanceId);
    } else {
      await this.refuseIfElsewhere(instanceId);
      if ((await this.ownership.elsewhere(instanceId)) === 'free') {
        throw connectionNotOwned(instanceId, 'This connection is moving to another Omni process.');
      }
    }
    if (LIVE_CALLS[method] === 'write') noteWrite();
    return (this.raw as unknown as Record<string, Call>)[method]?.(instanceId, ...args);
  }

  private async refuseIfElsewhere(instanceId: string): Promise<void> {
    if (await isElsewhere(this.ownership, instanceId)) throw connectionElsewhere(instanceId);
  }

  private async closeAndRelease(instanceId: string): Promise<void> {
    this.ownership.beginClose(instanceId);
    try {
      await this.raw.disconnect(instanceId);
    } finally {
      await this.ownership.release(instanceId);
    }
  }

  private async oneAtATime<T>(instanceId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.changing.get(instanceId);
    const run = (async () => {
      if (previous) await Promise.race([previous.catch(() => {}), Bun.sleep(CONNECT_WAIT_MS)]);
      return work();
    })();
    this.changing.set(instanceId, run);
    try {
      return await run;
    } finally {
      if (this.changing.get(instanceId) === run) this.changing.delete(instanceId);
    }
  }
}

async function isElsewhere(ownership: ConnectionOwnership, instanceId: string): Promise<boolean> {
  const where = await ownership.elsewhere(instanceId);
  return where !== null && where !== 'free';
}

const owned = new WeakMap<ChannelPlugin, OwnedPlugin>();

export function ownPlugin(plugin: ChannelPlugin, ownership: ConnectionOwnership): ChannelPlugin {
  if (!plugin.exclusiveConnection) return plugin;
  const wrapper = new OwnedPlugin(plugin, ownership);
  const bound = new Map<PropertyKey, unknown>();

  const wrap = (name: PropertyKey, method: Call): Call => {
    if (name === 'connect') return wrapper.connect.bind(wrapper) as Call;
    if (name === 'disconnect') return wrapper.disconnect.bind(wrapper);
    if (name === 'logout') return wrapper.logout.bind(wrapper);
    const checked: Call | null =
      name === 'getStatus'
        ? (instanceId) => wrapper.getStatus(instanceId)
        : isLiveCall(name)
          ? (instanceId, ...args) => wrapper.live(name, instanceId, args)
          : null;
    if (!checked) return method.bind(plugin);
    if (ownership.shared) return checked;
    const writes = isLiveCall(name) && LIVE_CALLS[name] === 'write';
    return (instanceId, ...args) => {
      if (ownership.mayBeElsewhere(instanceId)) return checked(instanceId, ...args);
      if (writes) noteWrite();
      return method.call(plugin, instanceId, ...args);
    };
  };

  const view = new Proxy(plugin, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (typeof value !== 'function' || name === 'constructor') return value;
      if (!bound.has(name)) bound.set(name, wrap(name, value as Call));
      return bound.get(name);
    },
    set: (target, name, value) => {
      bound.delete(name);
      return Reflect.set(target, name, value, target);
    },
  });
  owned.set(view, wrapper);
  return view;
}

/**
 * Connect unless another process holds the connection, for callers that act by themselves (the instance
 * monitor): there "someone else has it" is the normal case, not a failure. Returns whether it connected.
 */
export async function connectUnlessHeld(
  plugin: ChannelPlugin,
  instanceId: string,
  config: InstanceConfig,
): Promise<boolean> {
  try {
    await plugin.connect(instanceId, config);
    return true;
  } catch (error) {
    if (owned.has(plugin) && isConnectionNotOwned(error)) return false;
    throw error;
  }
}

/** Whether another process holds this connection now. */
export async function heldElsewhere(plugin: ChannelPlugin, instanceId: string): Promise<boolean> {
  const ownership = owned.get(plugin)?.ownership;
  return ownership ? isElsewhere(ownership, instanceId) : false;
}

/** Throws the retryable refusal when another process holds this connection: for state kept beside the plugin. */
export async function assertNotElsewhere(plugin: ChannelPlugin, instanceId: string): Promise<void> {
  if (await heldElsewhere(plugin, instanceId)) throw connectionElsewhere(instanceId);
}

/** Whether a reply can be streamed from this process: a stream lives on the socket and cannot be passed on. */
export function connectionIsHere(plugin: ChannelPlugin, instanceId: string): boolean {
  const ownership = owned.get(plugin)?.ownership;
  return !ownership?.shared || ownership.isOwned(instanceId);
}
