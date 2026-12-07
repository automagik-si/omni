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
 *
 * Everything here is plain SQL over two tables; the dispatcher owns when it is
 * called. Rows are Zod-parsed when read back.
 */

import { createLogger } from '@omni/core';
import type { Database } from '@omni/db';
import { agentTurnJournal, dispatcherLeases } from '@omni/db';
import { and, asc, eq, gt, inArray, lt, ne, sql } from 'drizzle-orm';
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

const IdRowsSchema = z.array(z.object({ id: z.string() }));

export interface JournalAdmission {
  eventId: string;
  instanceId: string;
  chatKey: string;
  /** The serialized buffered message (JSON-safe). */
  message: unknown;
}

/**
 * Claim the event and add its message to the chat's open batch, in ONE
 * statement: either both commit or neither does. Returns the batch id, or
 * 'duplicate' when the event was already claimed (a redelivery). A database
 * error propagates, so the handler fails and NATS delivers the event again.
 */
export async function admitToJournal(
  db: Database,
  input: JournalAdmission,
): Promise<{ journalId: string } | 'duplicate'> {
  const rows = IdRowsSchema.parse(
    await db.execute(sql`
      WITH claim AS (
        INSERT INTO processed_events (event_id, handler)
        VALUES (${input.eventId}, ${JOURNAL_CLAIM_HANDLER})
        ON CONFLICT DO NOTHING
        RETURNING 1
      )
      INSERT INTO agent_turn_journal (instance_id, chat_key, messages)
      SELECT ${input.instanceId}, ${input.chatKey}, ${JSON.stringify([input.message])}::jsonb
      WHERE EXISTS (SELECT 1 FROM claim)
      ON CONFLICT (chat_key) WHERE state = 'open'
      DO UPDATE SET messages = agent_turn_journal.messages || EXCLUDED.messages, updated_at = now()
      RETURNING id
    `),
  );
  const id = rows[0]?.id;
  return id ? { journalId: id } : 'duplicate';
}

/**
 * Close the batch to new messages and return its messages, the batch the agent
 * is given. A sealed row seals again (a replay after a crash). Null when the
 * row is gone or already replied or done.
 */
export async function sealJournal(db: Database, id: string): Promise<unknown[] | null> {
  const rows = await db
    .update(agentTurnJournal)
    .set({ state: 'sealed', attempts: sql`${agentTurnJournal.attempts} + 1`, updatedAt: sql`now()` })
    .where(and(eq(agentTurnJournal.id, id), inArray(agentTurnJournal.state, ['open', 'sealed'])))
    .returning({ messages: agentTurnJournal.messages });
  const messages = rows[0]?.messages;
  return Array.isArray(messages) ? messages : null;
}

/** Store the reply's channel chunks before the first send. False when the row is not sealed. */
export async function saveJournalDelivery(db: Database, id: string, delivery: JournalDelivery): Promise<boolean> {
  const rows = await db
    .update(agentTurnJournal)
    .set({ state: 'replied', delivery, chunksSent: 0, updatedAt: sql`now()` })
    .where(and(eq(agentTurnJournal.id, id), eq(agentTurnJournal.state, 'sealed')))
    .returning({ id: agentTurnJournal.id });
  return rows.length > 0;
}

/** Record that the first `sent` chunks of the stored reply were confirmed by the channel. */
export async function markJournalChunksSent(db: Database, id: string, sent: number): Promise<void> {
  await db
    .update(agentTurnJournal)
    .set({ chunksSent: sent, updatedAt: sql`now()` })
    .where(and(eq(agentTurnJournal.id, id), eq(agentTurnJournal.state, 'replied')));
}

/** Count one more failed delivery of a stored reply; returns the new count. */
export async function countJournalDeliveryAttempt(db: Database, id: string): Promise<number> {
  const rows = await db
    .update(agentTurnJournal)
    .set({ attempts: sql`${agentTurnJournal.attempts} + 1`, updatedAt: sql`now()` })
    .where(and(eq(agentTurnJournal.id, id), eq(agentTurnJournal.state, 'replied')))
    .returning({ attempts: agentTurnJournal.attempts });
  return rows[0]?.attempts ?? 0;
}

/** Close the row with its outcome and drop its content. No-op on a done row. */
export async function finishJournal(db: Database, id: string, outcome: string): Promise<void> {
  await db
    .update(agentTurnJournal)
    .set({ state: 'done', outcome: outcome.slice(0, 100), messages: [], delivery: null, updatedAt: sql`now()` })
    .where(and(eq(agentTurnJournal.id, id), ne(agentTurnJournal.state, 'done')));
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
  leaseMs: number;
  renewMs: number;
  acquirePollMs: number;
}

const DEFAULT_LEADERSHIP_TIMINGS: LeadershipTimings = { leaseMs: 30_000, renewMs: 10_000, acquirePollMs: 5_000 };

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
 * not lead stays healthy and keeps trying. A leader that cannot renew before
 * its lease would expire stops consuming before another process can take over.
 */
export class DispatcherLeadership {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private leading = false;
  private stopped = false;
  private lastRenewAt = 0;
  private tick: Promise<void> = Promise.resolve();
  /** The onAcquired hook in progress; renewal keeps running beside it. */
  private starting: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Database,
    readonly owner: string,
    private readonly hooks: LeadershipHooks,
    private readonly timings: LeadershipTimings = DEFAULT_LEADERSHIP_TIMINGS,
    private readonly name: string = DISPATCHER_LEASE_NAME,
    private readonly now: () => number = Date.now,
  ) {}

  get isLeader(): boolean {
    return this.leading;
  }

  start(): void {
    this.schedule(0);
  }

  /** Stop the loop. With `release`, give the lease up (graceful shutdown after the drain). */
  async stop({ release }: { release: boolean }): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.tick;
    await this.starting;
    if (release && this.leading) {
      this.leading = false;
      try {
        await releaseLease(this.db, this.name, this.owner);
      } catch (error) {
        log.warn('agent_dispatcher_lease_release_failed', { error: String(error) });
      }
    }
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
    if (this.leading) {
      await this.renew();
    } else {
      await this.acquire();
    }
    this.schedule(this.leading ? this.timings.renewMs : this.timings.acquirePollMs);
  }

  private async acquire(): Promise<void> {
    let held = false;
    try {
      held = await tryAcquireLease(this.db, this.name, this.owner, this.timings.leaseMs);
    } catch (error) {
      log.warn('agent_dispatcher_lease_acquire_failed', { error: String(error) });
      return;
    }
    if (!held) return;
    this.leading = true;
    this.lastRenewAt = this.now();
    log.info('agent_dispatcher_leadership_acquired', { owner: this.owner });
    // Not awaited here: a long replay must not stop the lease from being renewed.
    this.starting = this.runAcquiredHook().catch(() => {});
  }

  private async runAcquiredHook(): Promise<void> {
    try {
      await this.hooks.onAcquired();
    } catch (error) {
      log.error('agent_dispatcher_leadership_start_failed', { error: String(error) });
      if (!this.leading) return;
      await this.loseLeadership();
      await releaseLease(this.db, this.name, this.owner).catch(() => {});
    }
  }

  private async renew(): Promise<void> {
    let held: boolean;
    try {
      held = await renewLease(this.db, this.name, this.owner, this.timings.leaseMs);
    } catch (error) {
      // Keep leading while the lease we last wrote is surely ours; past a
      // safety margin another process may take it, so stop before it can.
      const margin = this.timings.leaseMs - this.timings.renewMs;
      if (this.now() - this.lastRenewAt < margin) {
        log.warn('agent_dispatcher_lease_renew_failed', { error: String(error) });
        return;
      }
      held = false;
    }
    if (held) {
      this.lastRenewAt = this.now();
      return;
    }
    log.error('agent_dispatcher_leadership_lost', { owner: this.owner });
    await this.loseLeadership();
  }

  private async loseLeadership(): Promise<void> {
    this.leading = false;
    try {
      await this.hooks.onLost();
    } catch (error) {
      log.error('agent_dispatcher_leadership_stop_failed', { error: String(error) });
    }
  }
}
