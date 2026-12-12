/**
 * Durable agent turns: the recovery log of the agent dispatcher and the lease
 * that makes one process its only owner.
 *
 * Why. The dispatcher acks a `message.received` event as soon as the message
 * sits in the in-memory debouncer. Until this module, a crash, an OOM kill or a
 * deploy that outlasted the shutdown grace lost every buffered, queued and
 * running turn, and the next process had nothing to replay.
 *
 * How.
 * - Admission writes the message into the open batch row of its chat in the
 *   same statement that claims the event in `processed_events`, before the ack.
 * - The batch is sealed when it is dispatched; the final channel chunks are
 *   stored before the first send and the row counts the chunks confirmed; the
 *   row is closed with an outcome.
 * - Only the lease holder consumes inbound events. A new leader replays every
 *   row that is not `done`: open and sealed rows go back through the normal
 *   flush (the agent sees the same first message id, so an agent that
 *   deduplicates returns the reply it already produced), replied rows resend
 *   their remaining chunks without calling the agent.
 * - Each acquisition of the lease is a term. Journal writes carry the term and
 *   apply only while it holds the lease; channel sends of a turn start only
 *   while the term may act (see DispatcherLeadership). So the old and the new
 *   leader never both answer a batch, even when the old one was paused or cut
 *   off from the database, and a graceful shutdown can hand its running turns
 *   to the next process within seconds instead of draining them.
 * - The one gap left is a crash after a channel accepted a chunk and before
 *   its record committed: the next leader sends that chunk again. No channel
 *   Omni sends to takes an idempotency key.
 *
 * Everything here is plain SQL over two tables; the dispatcher owns when it is
 * called. Rows are Zod-parsed when read back.
 */

import { randomUUID } from 'node:crypto';
import { createLogger } from '@omni/core';
import type { Database } from '@omni/db';
import { agentTurnJournal, dispatcherLeases } from '@omni/db';
import { type SQL, and, asc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AgentOptionsParse } from './agent-options';

const log = createLogger('agent-turn-journal');

/** The processed_events handler name of the dispatcher's inbound claim (unchanged from withIdempotency). */
const JOURNAL_CLAIM_HANDLER = 'agent-dispatcher-msg';

/** A batch older than this is not replayed: agent-side dedup does not remember it any longer. */
export const JOURNAL_REPLAY_HORIZON_MS = 24 * 60 * 60 * 1000;
/** Done rows are kept this long as the outcome record. */
const JOURNAL_DONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Most done rows one purge deletes. */
const JOURNAL_PURGE_BATCH = 500;
/** Delivery attempts of a stored reply before it is given up. */
export const JOURNAL_MAX_DELIVERY_ATTEMPTS = 10;

export type JournalState = 'open' | 'sealed' | 'replied' | 'done';

/**
 * One channel send of the reply, with the choices the dispatcher attached to it
 * (buttons and list ride on the last chunk), so a resend renders them exactly.
 */
const JournalChunkSchema: z.ZodType<AgentOptionsParse> = z.object({
  text: z.string(),
  buttons: z
    .array(
      z.object({
        text: z.string(),
        data: z.string().optional(),
        url: z.string().optional(),
        description: z.string().optional(),
      }),
    )
    .optional(),
  list: z
    .object({
      sectionTitle: z.string().optional(),
      buttonLabel: z.string().optional(),
      forceList: z.boolean().optional(),
    })
    .optional(),
});

/** What one channel send needs to be repeated by another process. */
export const JournalDeliverySchema = z.object({
  channel: z.string(),
  instanceId: z.string(),
  chatId: z.string(),
  chunks: z.array(JournalChunkSchema),
  messageFormatMode: z.enum(['convert', 'passthrough']),
  replyTo: z.string().optional(),
  correlationId: z.string().optional(),
  senderAgentId: z.string().optional(),
  outboundPacing: z.enum(['humanized', 'immediate']).nullable().optional(),
});
export type JournalDelivery = z.infer<typeof JournalDeliverySchema>;

const JournalRowSchema = z.object({
  id: z.string(),
  instanceId: z.string(),
  chatKey: z.string(),
  state: z.enum(['open', 'sealed', 'replied', 'done']),
  messages: z.array(z.unknown()),
  delivery: z.record(z.unknown()).nullable(),
  chunksSent: z.number().int(),
  attempts: z.number().int(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type JournalRow = z.infer<typeof JournalRowSchema>;

const AdmissionRowsSchema = z.array(z.object({ id: z.string().nullable(), leading: z.boolean() }));

/**
 * The lease term a journal write belongs to. A fenced write applies only while
 * that term still holds the dispatcher lease, so a process that lost or gave up
 * the lease can never change a row its successor is replaying.
 */
export interface JournalFence {
  lease: string;
  term: string;
}

/**
 * SQL condition: `fence`'s term still holds the lease (always true unfenced).
 * FOR SHARE locks the lease row, so a takeover or release waits for the write
 * to commit and the new leader reads it.
 */
function holdsLease(fence: JournalFence | undefined): SQL {
  if (!fence) return sql`true`;
  return sql`EXISTS (SELECT 1 FROM dispatcher_leases WHERE name = ${fence.lease} AND owner = ${fence.term} FOR SHARE)`;
}

export interface JournalAdmission {
  eventId: string;
  instanceId: string;
  chatKey: string;
  /** The serialized buffered message (JSON-safe). */
  message: unknown;
}

/**
 * Claim the event and add its message to the chat's open batch, in ONE
 * statement: either both commit or neither does. Returns the batch id,
 * 'duplicate' when the event was already claimed (a redelivery), or
 * 'not_leader' when `fence`'s term no longer holds the lease (nothing written:
 * the event must go back to NATS for the new leader). A database error
 * propagates, so the handler fails and NATS delivers the event again.
 */
export async function admitToJournal(
  db: Database,
  input: JournalAdmission,
  fence?: JournalFence,
): Promise<{ journalId: string } | 'duplicate' | 'not_leader'> {
  const rows = AdmissionRowsSchema.parse(
    await db.execute(sql`
      WITH claim AS (
        INSERT INTO processed_events (event_id, handler)
        SELECT ${input.eventId}, ${JOURNAL_CLAIM_HANDLER} WHERE ${holdsLease(fence)}
        ON CONFLICT DO NOTHING
        RETURNING 1
      ), batch AS (
        INSERT INTO agent_turn_journal (instance_id, chat_key, messages)
        SELECT ${input.instanceId}, ${input.chatKey}, ${JSON.stringify([input.message])}::jsonb
        WHERE EXISTS (SELECT 1 FROM claim)
        ON CONFLICT (chat_key) WHERE state = 'open'
        DO UPDATE SET messages = agent_turn_journal.messages || EXCLUDED.messages, updated_at = now()
        RETURNING id
      )
      SELECT (SELECT id FROM batch) AS id, ${holdsLease(fence)} AS leading
    `),
  );
  const row = rows[0];
  if (row?.id) return { journalId: row.id };
  return row?.leading === false ? 'not_leader' : 'duplicate';
}

/**
 * Close the batch to new messages and return its messages, the batch the agent
 * is given. A sealed row seals again (a replay after a crash). Null when the
 * row is gone or already replied or done.
 */
export async function sealJournal(db: Database, id: string, fence?: JournalFence): Promise<unknown[] | null> {
  const rows = await db
    .update(agentTurnJournal)
    .set({ state: 'sealed', attempts: sql`${agentTurnJournal.attempts} + 1`, updatedAt: sql`now()` })
    .where(and(eq(agentTurnJournal.id, id), inArray(agentTurnJournal.state, ['open', 'sealed']), holdsLease(fence)))
    .returning({ messages: agentTurnJournal.messages });
  const messages = rows[0]?.messages;
  return Array.isArray(messages) ? messages : null;
}

/** Store the reply's channel chunks before the first send. False when the row is not sealed (or fenced off). */
export async function saveJournalDelivery(
  db: Database,
  id: string,
  delivery: JournalDelivery,
  fence?: JournalFence,
): Promise<boolean> {
  const rows = await db
    .update(agentTurnJournal)
    .set({ state: 'replied', delivery, chunksSent: 0, updatedAt: sql`now()` })
    .where(and(eq(agentTurnJournal.id, id), eq(agentTurnJournal.state, 'sealed'), holdsLease(fence)))
    .returning({ id: agentTurnJournal.id });
  return rows.length > 0;
}

/** A value inlined into a record statement: journal ids and lease names and tokens only. */
const RECORD_LITERAL = /^[A-Za-z0-9_.:-]{1,100}$/;

function recordLiteral(value: string): SQL {
  if (!RECORD_LITERAL.test(value)) throw new Error(`not a journal record value: ${JSON.stringify(value)}`);
  return sql.raw(`'${value}'`);
}

/**
 * Record that the channel confirmed chunk `index` of `count` of the stored
 * reply: the running count, or the row closed as sent after the last chunk.
 *
 * This statement is the end of the one window the journal cannot close (a
 * crash after the channel accepted and before this commits resends the chunk),
 * so it is kept to one round trip: no bind parameters, every value inlined
 * after validation, so it goes out as a simple query. A parameterized drizzle
 * statement takes two round trips (parse and describe, then bind and execute)
 * and commits about one round trip later. Returns whether the row changed.
 */
export async function recordJournalChunkSent(
  db: Database,
  id: string,
  index: number,
  count: number,
  fence?: JournalFence,
): Promise<boolean> {
  const sent = Math.trunc(index) + 1;
  const set =
    sent < count
      ? sql.raw(`chunks_sent = ${sent}`)
      : sql.raw(`state = 'done', outcome = 'sent', messages = '[]'::jsonb, delivery = NULL`);
  const holds = fence
    ? sql`EXISTS (SELECT 1 FROM dispatcher_leases WHERE name = ${recordLiteral(fence.lease)} AND owner = ${recordLiteral(fence.term)} FOR SHARE)`
    : sql.raw('true');
  const state = sent < count ? sql.raw(`state = 'replied'`) : sql.raw(`state <> 'done'`);
  const rows = await db.execute(
    sql`UPDATE agent_turn_journal SET ${set}, updated_at = now() WHERE id = ${recordLiteral(id)} AND ${state} AND ${holds} RETURNING id`,
  );
  return rows.length > 0;
}

/** Count one more failed delivery of a stored reply; returns the new count. */
export async function countJournalDeliveryAttempt(db: Database, id: string, fence?: JournalFence): Promise<number> {
  const rows = await db
    .update(agentTurnJournal)
    .set({ attempts: sql`${agentTurnJournal.attempts} + 1`, updatedAt: sql`now()` })
    .where(and(eq(agentTurnJournal.id, id), eq(agentTurnJournal.state, 'replied'), holdsLease(fence)))
    .returning({ attempts: agentTurnJournal.attempts });
  return rows[0]?.attempts ?? 0;
}

/** Close the row with its outcome and drop its content. False (no-op) on a done or fenced-off row. */
export async function finishJournal(db: Database, id: string, outcome: string, fence?: JournalFence): Promise<boolean> {
  const rows = await db
    .update(agentTurnJournal)
    .set({ state: 'done', outcome: outcome.slice(0, 100), messages: [], delivery: null, updatedAt: sql`now()` })
    .where(and(eq(agentTurnJournal.id, id), ne(agentTurnJournal.state, 'done'), holdsLease(fence)))
    .returning({ id: agentTurnJournal.id });
  return rows.length > 0;
}

/** Every row that is not done, oldest first. */
export async function listUnfinishedJournal(db: Database, states?: JournalState[]): Promise<JournalRow[]> {
  const rows = await db
    .select({
      id: agentTurnJournal.id,
      instanceId: agentTurnJournal.instanceId,
      chatKey: agentTurnJournal.chatKey,
      state: agentTurnJournal.state,
      messages: agentTurnJournal.messages,
      delivery: agentTurnJournal.delivery,
      chunksSent: agentTurnJournal.chunksSent,
      attempts: agentTurnJournal.attempts,
      createdAt: agentTurnJournal.createdAt,
      updatedAt: agentTurnJournal.updatedAt,
    })
    .from(agentTurnJournal)
    .where(states ? inArray(agentTurnJournal.state, states) : ne(agentTurnJournal.state, 'done'))
    .orderBy(asc(agentTurnJournal.createdAt));
  return rows.map((row) => JournalRowSchema.parse(row));
}

/** Whether a later batch of the same chat already delivered its reply. */
export async function hasNewerSentReply(
  db: Database,
  row: Pick<JournalRow, 'chatKey' | 'createdAt'>,
): Promise<boolean> {
  const rows = await db
    .select({ id: agentTurnJournal.id })
    .from(agentTurnJournal)
    .where(
      and(
        eq(agentTurnJournal.chatKey, row.chatKey),
        eq(agentTurnJournal.outcome, 'sent'),
        gt(agentTurnJournal.createdAt, row.createdAt),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Most purge batches one run deletes, so a run stays short and still outpaces admissions. */
const JOURNAL_PURGE_MAX_BATCHES = 50;

/** Delete done rows past the retention, batch by batch until none is left. Returns how many went. */
export async function purgeJournal(db: Database, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - JOURNAL_DONE_RETENTION_MS);
  let total = 0;
  for (let batch = 0; batch < JOURNAL_PURGE_MAX_BATCHES; batch++) {
    const old = db
      .select({ id: agentTurnJournal.id })
      .from(agentTurnJournal)
      .where(and(eq(agentTurnJournal.state, 'done'), lt(agentTurnJournal.updatedAt, cutoff)))
      .limit(JOURNAL_PURGE_BATCH);
    const rows = await db
      .delete(agentTurnJournal)
      .where(inArray(agentTurnJournal.id, old))
      .returning({ id: agentTurnJournal.id });
    total += rows.length;
    if (rows.length < JOURNAL_PURGE_BATCH) break;
  }
  return total;
}

// ============================================================================
// Leader lease
// ============================================================================

const DISPATCHER_LEASE_NAME = 'agent-dispatcher';

export interface LeadershipTimings {
  /** How long one acquisition or renewal holds the lease. */
  leaseMs: number;
  /** Pause between renewals while leading. */
  renewMs: number;
  /** Pause between acquisition attempts while not leading. */
  acquirePollMs: number;
  /**
   * No outbound action (a channel send with its record) starts later than this
   * before the lease could expire: room for the action in flight to land
   * before another process can act. Default: half the slack between a renewal
   * and the lease end.
   */
  guardMs?: number;
}

/**
 * Production timings.
 * - A crash is taken over once the lease runs out and the next poll lands:
 *   at most leaseMs + acquirePollMs + one acquisition, about 4.1 s at a 150 ms
 *   round trip.
 * - A leader whose renewals stop succeeding stops acting leaseMs - guardMs
 *   after the last one was sent, and loses the lease at leaseMs.
 * - Renewals go out every renewMs on their own connection and take two round
 *   trips (about 240 ms at a 116 ms round trip, 310 ms at 150 ms). The leader
 *   stops acting only when two renewals in a row take more than 1.5 s
 *   together, and loses the lease only when none lands for about 2.5 s.
 */
const DEFAULT_LEADERSHIP_TIMINGS: Required<LeadershipTimings> = {
  leaseMs: 3_500,
  renewMs: 1_000,
  acquirePollMs: 250,
  guardMs: 1_000,
};

/**
 * A lease statement that does not answer within one lease is treated as
 * failed: a half-open connection (a network partition) can hang a query for
 * minutes, and the leader must still notice it lost the lease and stop
 * consuming. The statement may still land later; the term token makes that
 * harmless.
 */
function answerWithin<T>(query: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`lease statement did not answer within ${ms} ms`)), ms);
  });
  return Promise.race([query, expired]).finally(() => clearTimeout(timer));
}

/** How long a graceful handover waits for the actions in flight before letting the lease expire instead. */
const HANDOVER_ACTION_WAIT_MS = 5_000;

/** Take the lease when it is free, expired or already ours. True when we hold it. */
export async function tryAcquireLease(db: Database, name: string, owner: string, leaseMs: number): Promise<boolean> {
  const rows = await db
    .insert(dispatcherLeases)
    .values({ name, owner, leaseUntil: sql`now() + ${`${leaseMs} milliseconds`}::interval` })
    .onConflictDoUpdate({
      target: dispatcherLeases.name,
      set: { owner, leaseUntil: sql`now() + ${`${leaseMs} milliseconds`}::interval`, updatedAt: sql`now()` },
      where: sql`${dispatcherLeases.leaseUntil} < now() OR ${dispatcherLeases.owner} = ${owner}`,
    })
    .returning({ owner: dispatcherLeases.owner });
  return rows[0]?.owner === owner;
}

/** Extend our lease. False when it is no longer ours. */
async function renewLease(db: Database, name: string, owner: string, leaseMs: number): Promise<boolean> {
  const rows = await db
    .update(dispatcherLeases)
    .set({ leaseUntil: sql`now() + ${`${leaseMs} milliseconds`}::interval`, updatedAt: sql`now()` })
    .where(and(eq(dispatcherLeases.name, name), eq(dispatcherLeases.owner, owner)))
    .returning({ owner: dispatcherLeases.owner });
  return rows.length > 0;
}

/** Give the lease up so the next process leads at once. */
async function releaseLease(db: Database, name: string, owner: string): Promise<void> {
  await db.delete(dispatcherLeases).where(and(eq(dispatcherLeases.name, name), eq(dispatcherLeases.owner, owner)));
}

export interface LeadershipHooks {
  /** Runs once the lease is held: replay, then subscribe. Its failure gives the lease up and retries later. */
  onAcquired: () => Promise<void>;
  /** Runs when the lease is lost while leading: stop consuming. */
  onLost: () => Promise<void>;
}

/**
 * Background loop around the lease. It never blocks boot: a process that does
 * not lead stays healthy and keeps trying.
 *
 * Each acquisition is a new term with its own token in the lease row, and the
 * fences hang on the term:
 * - journal writes carry it (see {@link holdsLease}): once the lease moved, a
 *   late write of the old term is a no-op;
 * - outbound actions (a channel send and its record) run through
 *   {@link enter}/{@link leave}: none starts past `actUntil`, which is the send
 *   time of the last successful renewal plus leaseMs minus guardMs, so always
 *   earlier than the lease end the database holds. A paused or partitioned
 *   leader therefore stops acting before another process can take over.
 */
export class DispatcherLeadership {
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The token of the current term in the lease row; null while not leading. */
  private term: string | null = null;
  /** Monotonic time from which no new action starts in this term. */
  private actUntil = 0;
  private handingOver = false;
  private stopped = false;
  private inFlight = 0;
  private idleWaiters: Array<() => void> = [];
  /** Actions waiting for a stalled term to renew (or to end). */
  private stallWaiters: Array<() => void> = [];
  private tick: Promise<void> = Promise.resolve();
  /** The onAcquired hook in progress; renewal keeps running beside it. */
  private starting: Promise<void> = Promise.resolve();
  private readonly timings: Required<LeadershipTimings>;

  constructor(
    private readonly db: Database,
    readonly owner: string,
    private readonly hooks: LeadershipHooks,
    timings: LeadershipTimings = DEFAULT_LEADERSHIP_TIMINGS,
    private readonly name: string = DISPATCHER_LEASE_NAME,
    private readonly now: () => number = () => performance.now(),
  ) {
    const guardMs = timings.guardMs ?? Math.floor((timings.leaseMs - timings.renewMs) / 2);
    this.timings = { ...timings, guardMs };
  }

  get isLeader(): boolean {
    return this.term !== null;
  }

  /** The fence of the current term (for journal writes and actions), or null while not leading. */
  get fence(): JournalFence | null {
    return this.term ? { lease: this.name, term: this.term } : null;
  }

  /** Whether `fence`'s term still holds the lease here and is not being handed over. */
  holds(fence: JournalFence): boolean {
    return fence.term === this.term && !this.handingOver;
  }

  /** Whether an action of `fence`'s term may start now. */
  mayAct(fence: JournalFence): boolean {
    return this.holds(fence) && this.now() < this.actUntil;
  }

  /**
   * Start one action of `fence`'s term; pair a true result with {@link leave}.
   * A term past its act deadline whose renewal is still pending is stalled, not
   * lost: the action waits for the renewal. False once the term ended or is
   * being handed over (the next leader takes the action over).
   */
  async enter(fence: JournalFence): Promise<boolean> {
    while (this.holds(fence)) {
      if (this.now() < this.actUntil) {
        this.inFlight += 1;
        return true;
      }
      await new Promise<void>((resolve) => this.stallWaiters.push(resolve));
    }
    return false;
  }

  /** Wake the actions waiting on a stalled term: it renewed, ended, or is being handed over. */
  private wakeStalled(): void {
    for (const wake of this.stallWaiters.splice(0)) wake();
  }

  leave(): void {
    this.inFlight -= 1;
    if (this.inFlight === 0) for (const wake of this.idleWaiters.splice(0)) wake();
  }

  start(): void {
    this.schedule(0);
  }

  /**
   * Stop leading. Graceful: no new action starts, the actions in flight finish
   * (the lease keeps renewing meanwhile), then the lease is released and the
   * next process leads at its next poll. An action still running after
   * `maxWaitMs` might still land, so the lease is then left to expire instead.
   * Returns whether the lease was released.
   */
  async stop(maxWaitMs = HANDOVER_ACTION_WAIT_MS): Promise<boolean> {
    this.handingOver = true;
    this.wakeStalled();
    const idle = await this.waitIdle(maxWaitMs);
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.tick;
    await this.starting;
    const term = this.term;
    this.term = null;
    if (!term) return false;
    if (!idle) {
      log.warn('agent_dispatcher_lease_left_to_expire', { owner: this.owner, inFlight: this.inFlight });
      return false;
    }
    try {
      await releaseLease(this.db, this.name, term);
      log.info('agent_dispatcher_leadership_released', { owner: this.owner });
      return true;
    } catch (error) {
      log.warn('agent_dispatcher_lease_release_failed', { error: String(error) });
      return false;
    }
  }

  private waitIdle(maxMs: number): Promise<boolean> {
    if (this.inFlight === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), maxMs);
      this.idleWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.tick = this.step().catch((error) =>
        log.error('agent_dispatcher_lease_loop_failed', { error: String(error) }),
      );
    }, ms);
  }

  private async step(): Promise<void> {
    if (this.stopped) return;
    if (this.term) {
      await this.renew(this.term);
    } else if (!this.handingOver) {
      await this.acquire();
    }
    this.schedule(this.term ? this.timings.renewMs : this.timings.acquirePollMs);
  }

  private async acquire(): Promise<void> {
    // A safe token: the record statement inlines it (see recordJournalChunkSent).
    const term = `${this.owner.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80)}:${randomUUID().slice(0, 8)}`;
    const sentAt = this.now();
    let held = false;
    try {
      held = await answerWithin(tryAcquireLease(this.db, this.name, term, this.timings.leaseMs), this.timings.leaseMs);
    } catch (error) {
      log.warn('agent_dispatcher_lease_acquire_failed', { error: String(error) });
      return;
    }
    if (!held) return;
    if (this.stopped || this.handingOver) {
      // Acquired while shutting down: give it back now rather than at expiry.
      await releaseLease(this.db, this.name, term).catch(() => {});
      return;
    }
    this.term = term;
    this.actUntil = sentAt + this.timings.leaseMs - this.timings.guardMs;
    log.info('agent_dispatcher_leadership_acquired', { owner: this.owner, term });
    // Not awaited here: a long replay must not stop the lease from being renewed.
    this.starting = this.runAcquiredHook(term).catch(() => {});
  }

  private async runAcquiredHook(term: string): Promise<void> {
    try {
      await this.hooks.onAcquired();
    } catch (error) {
      log.error('agent_dispatcher_leadership_start_failed', { error: String(error) });
      if (this.term !== term) return;
      await this.loseLeadership();
      await releaseLease(this.db, this.name, term).catch(() => {});
    }
  }

  private async renew(term: string): Promise<void> {
    const sentAt = this.now();
    let held: boolean;
    try {
      held = await answerWithin(renewLease(this.db, this.name, term, this.timings.leaseMs), this.timings.leaseMs);
    } catch (error) {
      // Keep the term while it may still act: the lease row outlives actUntil.
      if (this.now() < this.actUntil) {
        log.warn('agent_dispatcher_lease_renew_failed', { error: String(error) });
        return;
      }
      held = false;
    }
    if (this.term !== term) return;
    if (held) {
      const tookMs = Math.round(this.now() - sentAt);
      this.actUntil = Math.max(this.actUntil, sentAt + this.timings.leaseMs - this.timings.guardMs);
      if (tookMs > this.timings.renewMs) log.warn('agent_dispatcher_lease_renew_slow', { tookMs });
      this.wakeStalled();
      return;
    }
    log.error('agent_dispatcher_leadership_lost', { owner: this.owner });
    await this.loseLeadership();
  }

  private async loseLeadership(): Promise<void> {
    this.term = null;
    this.wakeStalled();
    try {
      await this.hooks.onLost();
    } catch (error) {
      log.error('agent_dispatcher_leadership_stop_failed', { error: String(error) });
    }
  }
}
