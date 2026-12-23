/**
 * One live owner per channel connection.
 *
 * A process opens an instance's socket or poller only while it holds the instance's lease
 * (`instance_connection_leases`), renews it while the connection is up, and closes the connection
 * the moment it can no longer be sure it still holds it.
 *
 * Two modes, set by OMNI_MULTI_COPY:
 *
 *   * alone (default)  one Omni process per database. The lease is recorded but never gets in the
 *     way: a restart takes over from the previous run at once, and a database outage leaves sockets
 *     open, as before. The connection is given up only when a newer process demonstrably took it.
 *   * shared           several processes. A lease is taken over only once it ran out or was handed
 *     back, and a process that cannot renew closes its sockets `marginMs` BEFORE the database would
 *     let anyone else have them.
 *
 * What stops a process that was paused past its lease (stopped, swapped out, suspended):
 *   1. `isOwned` is computed when asked, from the time the last good renewal was SENT, on whichever
 *      of the monotonic and the wall clock moved more. No timer has to fire first.
 *   2. Calls through the API ask the database before they use the connection (`confirm`), for the
 *      case where the whole machine was frozen and neither clock moved.
 *   3. Session-key writes carry the fence of the lease and the database refuses old ones. The first
 *      refused write also ends the connection here (`writeRefused`).
 */

import type { ConnectionGuard } from '@omni/channel-sdk';
import { ERROR_CODES, OmniError, createLogger } from '@omni/core';
import type { LeaseHolder, LeaseStore } from './lease-store';
import { noteRefusal, wroteBefore } from './refusals';

const log = createLogger('api:connection-ownership');

export interface OwnershipTimings {
  /** How long a lease lasts without renewal: the most a crash can delay a takeover, plus one `renewMs`. */
  ttlMs: number;
  /** How often leases are renewed and free ones looked for. */
  renewMs: number;
  /** How long before the lease ends a process that cannot renew closes its connections. */
  marginMs: number;
}

/** Five renewals can fail in a row before a connection is given up. */
export const DEFAULT_TIMINGS: OwnershipTimings = { ttlMs: 30_000, renewMs: 5_000, marginMs: 5_000 };

export interface OwnershipClock {
  monotonic(): number;
  wall(): number;
}

const SYSTEM_CLOCK: OwnershipClock = { monotonic: () => performance.now(), wall: () => Date.now() };

export interface OwnershipOptions {
  store: LeaseStore;
  timings?: OwnershipTimings;
  clock?: OwnershipClock;
}

interface Held {
  fence: number;
  connectionKey?: string;
  /** Both clocks when the last successful acquire or renewal was sent. */
  since: { monotonic: number; wall: number };
  /** An orderly close is under way: what is open may still be used, nothing new may open. */
  closing: boolean;
  close: () => Promise<void>;
}

/**
 * The refusal every caller gets. It never says which process holds the connection: that is for the log.
 *
 * `retryable` is a promise that nothing was sent, so that trying again cannot send it twice. It holds for
 * a refusal before the connection is used, unless the same API request used one before.
 */
export function connectionNotOwned(
  instanceId: string,
  reason = 'This Omni process does not hold this connection any more.',
  retryable = !wroteBefore(),
): OmniError {
  const advice = retryable
    ? 'Try again.'
    : 'Part of the request may have been carried out: check before you try again.';
  const refusal = new OmniError({
    code: ERROR_CODES.CONNECTION_NOT_OWNED,
    message: `${reason} ${advice}`,
    context: { instanceId, retryable },
    recoverable: retryable,
  });
  noteRefusal(refusal);
  return refusal;
}

/** The connection was lost while something was using it: what went out before that is unknown. */
export const connectionLostInUse = (instanceId: string, reason?: string) =>
  connectionNotOwned(instanceId, reason, false);

export const connectionElsewhere = (instanceId: string) =>
  connectionNotOwned(instanceId, 'Another Omni process holds this connection.');

export function isConnectionNotOwned(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === ERROR_CODES.CONNECTION_NOT_OWNED;
}

/** Refused before anything was sent. */
export function isUntriedRefusal(error: unknown): boolean {
  return isConnectionNotOwned(error) && (error as { context?: { retryable?: unknown } }).context?.retryable === true;
}

export class ConnectionOwnership implements ConnectionGuard {
  private readonly store: LeaseStore;
  private readonly timings: OwnershipTimings;
  private readonly clock: OwnershipClock;
  private readonly held = new Map<string, Held>();
  /** Connected here without a lease because the configuration opens nothing exclusive (Slack in HTTP mode). */
  private readonly exempt = new Set<string>();
  /** Closes started by a lost lease; the instance is not reopened here before its old socket is gone. */
  private readonly closing = new Map<string, Promise<void>>();
  private readonly acquiring = new Set<Promise<unknown>>();
  /** Alone, connections another process took from this one: the sign that Omni does not run alone after all. */
  private readonly takenOver = new Set<string>();
  private claimListener: ((instanceIds: string[]) => void) | null = null;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private deadlineTimer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private draining = false;

  constructor(options: OwnershipOptions) {
    this.store = options.store;
    this.timings = options.timings ?? DEFAULT_TIMINGS;
    this.clock = options.clock ?? SYSTEM_CLOCK;
  }

  /** How long the loop waits for one statement before it counts as failed. */
  private get answerMs(): number {
    return this.timings.renewMs * 2;
  }

  /** Whether several processes may share the connections. */
  get shared(): boolean {
    return this.store.holder.shared;
  }

  // ── What the channels ask ───────────────────────────────────

  isOwned(instanceId: string): boolean {
    if (this.exempt.has(instanceId)) return true;
    const held = this.held.get(instanceId);
    return held !== undefined && !this.ranOut(held);
  }

  /** Asked by the channel for every frame or request, in the middle of whatever sends it. */
  assertOwned(instanceId: string): void {
    if (!this.isOwned(instanceId)) throw connectionLostInUse(instanceId);
  }

  assertMayOpen(instanceId: string): void {
    if (!this.isOwned(instanceId)) throw connectionNotOwned(instanceId);
    if (this.held.get(instanceId)?.closing) {
      throw connectionNotOwned(instanceId, 'This connection is being closed.');
    }
  }

  /**
   * The fence session-key writes must carry: null when this process does not hold the connection (every
   * write is refused), undefined when the connection needs no owner.
   */
  fenceOf(instanceId: string): number | null | undefined {
    if (this.exempt.has(instanceId)) return undefined;
    return this.isOwned(instanceId) ? (this.held.get(instanceId)?.fence ?? null) : null;
  }

  /**
   * The database refused a session-key write under this fence. That is its word that the lease is gone, and
   * until the next renewal the connection would go on sending with keys that nobody saves.
   */
  writeRefused(instanceId: string, fence: number | null): void {
    if (this.held.get(instanceId)?.fence === fence) void this.lose(instanceId, 'gone');
  }

  // ── What the plugin wrapper drives ──────────────────────────

  /** This connection opens nothing exclusive: every process may have it. */
  setExempt(instanceId: string): void {
    this.exempt.add(instanceId);
  }

  /** Take the connection, or say who has it. `close` must resolve once the connection is really closed. */
  async acquire(
    instanceId: string,
    options: { connectionKey?: string; close: () => Promise<void> },
  ): Promise<{ heldBy: LeaseHolder } | null> {
    this.refuseWhileDraining(instanceId);
    this.exempt.delete(instanceId);
    const current = this.held.get(instanceId);
    if (current && !this.isOwned(instanceId)) void this.lose(instanceId, 'ran out');
    await this.closing.get(instanceId);

    if (current && this.isOwned(instanceId) && current.connectionKey === options.connectionKey) {
      current.closing = false;
      current.close = options.close;
      return null;
    }

    const since = this.readClocks();
    const asking = this.bounded(this.store.acquire(instanceId, options.connectionKey), this.answerMs).then((result) => {
      if ('fence' in result) {
        this.held.set(instanceId, { ...options, fence: result.fence, since, closing: false });
        this.takenOver.delete(instanceId);
      }
      return result;
    });
    // A shutdown waits for these, so that it hands back a lease that was granted at the last moment.
    this.acquiring.add(asking);
    try {
      const result = await asking;
      if ('heldBy' in result) return result;
    } finally {
      this.acquiring.delete(asking);
    }
    this.refuseWhileDraining(instanceId);
    return null;
  }

  private refuseWhileDraining(instanceId: string): void {
    if (this.draining) throw connectionNotOwned(instanceId, 'This Omni process is shutting down.');
  }

  /** From here nothing new may open for this instance; what is open may still be used and closed. */
  beginClose(instanceId: string): void {
    const held = this.held.get(instanceId);
    if (held) held.closing = true;
  }

  /** The connection is closed and should stay closed. Call only after it is really closed. */
  async release(instanceId: string): Promise<void> {
    this.exempt.delete(instanceId);
    const held = this.held.get(instanceId);
    if (!held) return;
    this.held.delete(instanceId);
    try {
      await this.store.release(instanceId, held.fence);
    } catch (error) {
      log.warn('Could not release a connection lease; it runs out by itself', { instanceId, error: String(error) });
    }
  }

  /**
   * Ask the database whether the connection is still ours, right before using it. A clear no closes
   * it. No answer falls back to the local deadline, which is already strict enough on its own unless
   * the machine's clocks stood still.
   */
  async confirm(instanceId: string): Promise<boolean> {
    if (this.exempt.has(instanceId)) return true;
    const held = this.held.get(instanceId);
    if (!held || !this.isOwned(instanceId)) return false;
    let answer: boolean;
    try {
      answer = await this.bounded(this.store.confirm(instanceId, held.fence), this.timings.renewMs);
    } catch {
      return this.isOwned(instanceId);
    }
    if (!answer && this.held.get(instanceId) === held) void this.lose(instanceId, 'gone');
    return answer && this.isOwned(instanceId);
  }

  /**
   * Whether another process can have this connection. Alone that is only so for one that was taken from
   * this process, so a lone process never asks the database about it.
   */
  mayBeElsewhere(instanceId: string): boolean {
    return !this.isOwned(instanceId) && (this.shared || this.takenOver.has(instanceId));
  }

  /** See {@link LeaseStore.elsewhere}. */
  async elsewhere(instanceId: string): Promise<LeaseHolder | 'free' | null> {
    return this.mayBeElsewhere(instanceId) ? this.store.elsewhere(instanceId) : null;
  }

  /** The connection was disconnected on request while no process held it: nobody is to take it now. */
  async forget(instanceId: string): Promise<void> {
    if (this.mayBeElsewhere(instanceId)) await this.store.forget(instanceId);
  }

  // ── The loop ────────────────────────────────────────────────

  /** Called with instances whose connection should be up and has no live owner. Shared mode only. */
  onClaimable(listener: (instanceIds: string[]) => void): void {
    this.claimListener = listener;
  }

  start(): void {
    if (this.renewTimer) return;
    this.renewTimer = setInterval(() => void this.tick(), this.timings.renewMs);
    if (this.shared) {
      // Renewals can hang on a dead link, so the deadline has a timer of its own.
      this.deadlineTimer = setInterval(() => this.closeRunOut(), Math.min(1_000, this.timings.marginMs / 5));
    }
  }

  /** One round: renew what we hold, then look for connections nobody holds. */
  tick(): Promise<void> {
    this.running ??= this.round().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async round(): Promise<void> {
    this.closeRunOut();
    try {
      await this.renewHeld();
      if (this.shared && !this.draining && this.claimListener) {
        const free = (await this.bounded(this.store.claimable(), this.answerMs)).filter(
          (instanceId) => !this.isOwned(instanceId),
        );
        if (free.length > 0) this.claimListener(free);
      }
    } catch (error) {
      log.warn('Could not renew the connection leases', { held: this.held.size, error: String(error) });
    }
  }

  private async renewHeld(): Promise<void> {
    const asked = [...this.held].map(([instanceId, held]) => ({ instanceId, fence: held.fence, held }));
    if (asked.length === 0) return;
    const since = this.readClocks();
    const kept = await this.bounded(this.store.renew(asked), this.answerMs);
    for (const { instanceId, held } of asked) {
      // Released or taken again while the statement ran: this answer is about the past.
      if (this.held.get(instanceId) !== held) continue;
      if (kept.has(instanceId)) held.since = since;
      else void this.lose(instanceId, 'gone');
    }
    this.closeRunOut();
  }

  private closeRunOut(): void {
    for (const [instanceId, held] of this.held) {
      if (this.ranOut(held)) void this.lose(instanceId, 'ran out');
    }
  }

  /** Stop using the connection now, then close it. `gone`: the database says the lease is not ours any more. */
  private lose(instanceId: string, reason: 'gone' | 'ran out'): Promise<void> {
    const held = this.held.get(instanceId);
    if (!held) return Promise.resolve();
    this.held.delete(instanceId);
    if (!this.shared) this.takenOver.add(instanceId);
    if (reason === 'gone') void this.logWhoTookIt(instanceId);
    else log.warn('Could not renew a connection lease in time, closing the connection', { instanceId });
    const closed = held
      .close()
      .catch((error) => log.error('Could not close a lost connection', { instanceId, error: String(error) }))
      .finally(() => {
        if (this.closing.get(instanceId) === closed) this.closing.delete(instanceId);
      });
    this.closing.set(instanceId, closed);
    return closed;
  }

  private async logWhoTookIt(instanceId: string): Promise<void> {
    const holder = await this.bounded(this.store.elsewhere(instanceId), this.answerMs).catch(() => undefined);
    if (holder === null) {
      log.error('The lease of this connection was removed from the database; closing the connection', { instanceId });
    } else if (this.shared || holder === undefined) {
      log.warn('This process does not hold this connection any more; closing it', { instanceId });
    } else {
      const by = typeof holder === 'object' ? { takenBy: holder.name } : {};
      log.error(
        'Another Omni process uses this database and took this connection; closing it here. Run one process per database. Normal only for a moment during a restart.',
        { instanceId, ...by },
      );
    }
  }

  // ── Shutdown ────────────────────────────────────────────────

  /** Take nothing new. What is held stays usable and renewed until {@link handBack}. */
  drain(): void {
    this.draining = true;
  }

  /** Every connection is closed: let the next process have them at once. */
  async handBack(): Promise<void> {
    await this.stop();
    try {
      await this.bounded(this.store.handBack(), this.answerMs);
    } catch (error) {
      log.warn('Could not hand the connection leases back; they run out by themselves', { error: String(error) });
    }
  }

  /** Stop the timers and forget every lease, without telling the database. */
  async stop(): Promise<void> {
    this.draining = true;
    if (this.renewTimer) clearInterval(this.renewTimer);
    if (this.deadlineTimer) clearInterval(this.deadlineTimer);
    this.renewTimer = null;
    this.deadlineTimer = null;
    await Promise.allSettled(this.acquiring);
    this.held.clear();
    await Promise.all(this.closing.values());
  }

  // ── Clocks ──────────────────────────────────────────────────

  private readClocks() {
    return { monotonic: this.clock.monotonic(), wall: this.clock.wall() };
  }

  /** Alone, only the database's word ends a lease. */
  private ranOut(held: Held): boolean {
    if (!this.shared) return false;
    const now = this.readClocks();
    const elapsed = Math.max(now.monotonic - held.since.monotonic, now.wall - held.since.wall);
    return elapsed >= this.timings.ttlMs - this.timings.marginMs;
  }

  private async bounded<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer from the database within ${ms} ms`)), ms);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
      work.catch(() => {});
    }
  }
}
