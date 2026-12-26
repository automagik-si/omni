/**
 * The lease rows behind {@link ConnectionOwnership}: who may have an instance's socket open.
 *
 * Every statement commits on its own, on a pool of its own. Never run these on a request's
 * transaction (`scopedHandle`): a lease that a rollback can undo protects nothing.
 *
 * Why a row and not a session advisory lock: an advisory lock belongs to a server session, so it is
 * lost or shared behind a transaction pooler, survives for as long as TCP takes to notice a dead
 * host, and gives no number that a late write can be checked against.
 *
 * All expiry arithmetic uses this database's clock. No process clock is compared with another. That clock
 * can be set back, which leaves rows from its future. Those are told apart with `clock_timestamp()`: a
 * statement that waited for a row lock still has the `now()` from before it waited, and to that a row
 * written meanwhile looks like the future too.
 */

import type { Database } from '@omni/db';
import { sql } from 'drizzle-orm';

export interface LeaseHolder {
  /** Random per process start. */
  id: string;
  /** For people: host and pid. */
  name: string;
  /** Runs with OMNI_MULTI_COPY. */
  shared: boolean;
}

export type AcquireResult = { fence: number } | { heldBy: LeaseHolder };

/**
 * How long a connection without an owner counts as being on its way to the next one. After that only the
 * instance monitor's health check brings it back, which also knows whether it should be up at all.
 */
const ORPHAN_MINUTES = 10;

interface HolderRow extends Record<string, unknown> {
  id: string;
  name: string | null;
  shared: boolean;
}

const toHolder = (row: HolderRow): LeaseHolder => ({ id: row.id, name: row.name ?? row.id, shared: row.shared });

export class LeaseStore {
  private startedAt: Promise<string> | null = null;

  constructor(
    private readonly db: Database,
    readonly holder: LeaseHolder,
    private readonly ttlMs: number,
  ) {}

  /**
   * Take the lease when it is free, expired or already ours.
   *
   * A copy that runs alone (`shared` false) also takes it from an OLDER process that ran alone: that
   * is a restart, and waiting for the lease of a dead process would slow down every start after a
   * crash. It never takes a live lease from a shared copy, and an older process never takes it back.
   * A process that started in the clock's future is from before the clock was set back: older too. Such a
   * process cannot tell older from newer itself, so it takes nothing by this rule: two of them would swap
   * the connection back and forth.
   *
   * With `connectionKey`, all instances under the key have one holder.
   */
  async acquire(instanceId: string, connectionKey?: string): Promise<AcquireResult> {
    const startedAt = await this.processStart();
    const { id, name, shared } = this.holder;
    const mayTake = sql`(
      l.holder_id IS NULL OR l.expires_at <= now() OR l.holder_id = ${id}::uuid
      OR (NOT ${shared}::boolean AND NOT l.holder_shared AND ${startedAt}::timestamptz <= clock_timestamp()
        AND (l.holder_started_at < ${startedAt}::timestamptz OR l.holder_started_at > clock_timestamp()))
    )`;

    const take = async (db: Pick<Database, 'execute'>): Promise<AcquireResult | null> => {
      const [row] = await db.execute<{ fence: string }>(sql`
        INSERT INTO instance_connection_leases AS l
          (instance_id, connection_key, holder_id, holder_name, holder_started_at, holder_shared, expires_at)
        VALUES (${instanceId}::uuid, ${connectionKey ?? null}, ${id}::uuid, ${name}, ${startedAt}::timestamptz,
          ${shared}::boolean, ${this.expiry()})
        ON CONFLICT (instance_id) DO UPDATE SET
          fence = excluded.fence, connection_key = excluded.connection_key, holder_id = excluded.holder_id,
          holder_name = excluded.holder_name, holder_started_at = excluded.holder_started_at,
          holder_shared = excluded.holder_shared, acquired_at = now(), renewed_at = now(),
          expires_at = excluded.expires_at
        WHERE ${mayTake}
        RETURNING l.fence`);
      return row ? { fence: Number(row.fence) } : null;
    };
    const takeWithKey = (key: string) =>
      this.db.transaction(async (tx) => {
        // Two copies taking two instances of one key touch different rows: only this makes them queue.
        // Transaction-scoped, so it is safe behind a pooler.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`connection-lease:${key}`}, 0))`);
        const [other] = await tx.execute<HolderRow>(sql`
          SELECT l.holder_id AS id, l.holder_name AS name, l.holder_shared AS shared
          FROM instance_connection_leases l
          WHERE l.connection_key = ${key} AND l.instance_id <> ${instanceId}::uuid AND NOT ${mayTake}
          LIMIT 1`);
        return other ? { heldBy: toHolder(other) } : take(tx);
      });

    // One statement where one is enough: when the database drops a connection inside a transaction,
    // postgres.js 3.4.9 raises errors no caller can catch.
    const taken = await (connectionKey ? takeWithKey(connectionKey) : take(this.db));
    if (taken) return taken;

    await this.shortenFutureLeases();
    const heldBy = await this.elsewhere(instanceId);
    if (heldBy && heldBy !== 'free') return { heldBy };
    // It was freed between the two statements. The caller retries; one refusal is cheaper than a loop here.
    return { heldBy: { id: 'unknown', name: 'another process', shared: true } };
  }

  /**
   * Extend these leases. Returns the instances still ours; one that is missing was taken or removed.
   * A shared lease that ran out is not extended: it has to be acquired again, under the rules above.
   */
  async renew(held: Array<{ instanceId: string; fence: number }>): Promise<Set<string>> {
    if (held.length === 0) return new Set();
    const fences = sql.join(
      held.map(({ fence }) => sql`${fence}::bigint`),
      sql`, `,
    );
    const rows = await this.db.execute<{ instance_id: string }>(sql`
      UPDATE instance_connection_leases SET renewed_at = now(), expires_at = ${this.expiry()}
      WHERE fence IN (${fences}) AND holder_id = ${this.holder.id}::uuid AND (NOT holder_shared OR expires_at > now())
      RETURNING instance_id`);
    return new Set(rows.map((row) => row.instance_id));
  }

  /** Whether this exact acquisition still holds the lease, by the database's own clock. */
  async confirm(instanceId: string, fence: number): Promise<boolean> {
    const rows = await this.db.execute(sql`
      SELECT 1 FROM instance_connection_leases
      WHERE instance_id = ${instanceId}::uuid AND fence = ${fence}::bigint
        AND holder_id = ${this.holder.id}::uuid AND (NOT holder_shared OR expires_at > now())`);
    return rows.length > 0;
  }

  /** Give one lease up for good: the connection was closed on request, so nobody should reopen it. */
  async release(instanceId: string, fence: number): Promise<void> {
    await this.db.execute(sql`
      DELETE FROM instance_connection_leases
      WHERE instance_id = ${instanceId}::uuid AND fence = ${fence}::bigint AND holder_id = ${this.holder.id}::uuid`);
  }

  /**
   * Hand every lease of this process to whoever comes next, at once. The fence moves too: that waits
   * for our key writes in flight and refuses later ones, before the next owner reads the keys.
   */
  async handBack(): Promise<void> {
    await this.db.execute(sql`
      UPDATE instance_connection_leases SET holder_id = NULL, fence = DEFAULT, expires_at = now()
      WHERE holder_id = ${this.holder.id}::uuid`);
  }

  /**
   * The other process that holds this instance's connection now, or 'free' while the connection is between
   * two owners. Null when it is ours, or when it should not be up anywhere.
   */
  async elsewhere(instanceId: string): Promise<LeaseHolder | 'free' | null> {
    const [row] = await this.db.execute<HolderRow & { free: boolean }>(sql`
      SELECT holder_id AS id, holder_name AS name, holder_shared AS shared, ${this.free()} AS free
      FROM instance_connection_leases
      WHERE instance_id = ${instanceId}::uuid AND (${this.free()} OR holder_id <> ${this.holder.id}::uuid)
        AND ${this.recent()}`);
    if (!row) return null;
    return row.free ? 'free' : toHolder(row);
  }

  /** Nobody holds the connection and nobody should take it any more. */
  async forget(instanceId: string): Promise<void> {
    await this.db.execute(sql`
      DELETE FROM instance_connection_leases WHERE instance_id = ${instanceId}::uuid AND ${this.free()}`);
  }

  /** Connections that should be up and have no live owner: handed back, or their owner stopped renewing. */
  async claimable(): Promise<string[]> {
    await this.shortenFutureLeases();
    const rows = await this.db.execute<{ instance_id: string }>(sql`
      SELECT instance_id FROM instance_connection_leases WHERE ${this.free()} AND ${this.recent()}
      ORDER BY expires_at`);
    return rows.map((row) => row.instance_id);
  }

  /**
   * After the clock was set back a lease would last as long as the jump. It gets one normal lease time from
   * now instead of being free at once: its owner may be alive, and is only sure to have noticed by then.
   */
  private async shortenFutureLeases(): Promise<void> {
    const longest = sql`clock_timestamp() + ${this.ttlMs}::double precision * interval '1 millisecond'`;
    await this.db.execute(sql`
      UPDATE instance_connection_leases SET expires_at = ${longest} WHERE expires_at > ${longest}`);
  }

  private free() {
    return sql`(holder_id IS NULL OR expires_at <= now())`;
  }

  private recent() {
    return sql`expires_at > now() - ${ORPHAN_MINUTES}::integer * interval '1 minute'`;
  }

  private expiry() {
    return sql`now() + ${this.ttlMs}::double precision * interval '1 millisecond'`;
  }

  /** When this process first asked, by the database's clock: comparable between processes. */
  private processStart(): Promise<string> {
    this.startedAt ??= this.db
      .execute<{ at: string }>(sql`SELECT now()::text AS at`)
      .then(([row]) => row?.at ?? '')
      .catch((error) => {
        this.startedAt = null;
        throw error;
      });
    return this.startedAt;
  }
}
