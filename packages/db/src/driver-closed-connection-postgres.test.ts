/**
 * A transaction whose connection dies while it waits must fail cleanly.
 *
 * postgres.js 3.4.9 keeps sending the transaction's later queries, and its ROLLBACK,
 * to the connection that closed:
 * - while the socket is closed, the write is scheduled with setImmediate and runs
 *   with `socket === null`, a TypeError outside any promise that exits the process;
 * - once the pool has reconnected that connection, the queries run on the new
 *   session outside any transaction, so a write of the failed transaction commits.
 * patches/postgres@3.4.9.patch rejects both with CONNECTION_CLOSED and leaves the
 * connection in the pool's closed queue.
 *
 * Set OMNI_G1_POSTGRES_URL to a disposable PostgreSQL database (the PG gate does).
 * The test terminates only its own backends and uses its own temporary table.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { assertPgTestTarget } from './pg-migrated-template';

const postgresUrl = process.env.OMNI_G1_POSTGRES_URL ?? '';
if (postgresUrl) assertPgTestTarget(postgresUrl);
const postgresDescribe = postgresUrl.length > 0 ? describe : describe.skip;

const table = `driver_closed_${process.pid}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

postgresDescribe('postgres.js with a connection closed under a transaction', () => {
  // max: 1, so a connection stranded in the wrong pool queue would hang the next query.
  const client = postgres(postgresUrl, { max: 1, onnotice: () => {} });
  const admin = postgres(postgresUrl, { max: 1, onnotice: () => {} });
  const db = drizzle(client);
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);

  beforeAll(async () => {
    process.on('uncaughtException', onUncaught);
    await admin.unsafe(`create table ${table} (n int)`);
  });

  afterAll(async () => {
    process.off('uncaughtException', onUncaught);
    await admin.unsafe(`drop table if exists ${table}`);
    await client.end({ timeout: 1 });
    await admin.end({ timeout: 1 });
  });

  /**
   * Starts a transaction that writes `first`, loses its connection, waits `gapMs`
   * (other work during an outage) and then writes `late`.
   */
  function transactionLosingItsConnection(first: number, late: number, gapMs: number) {
    return db.transaction(async (tx) => {
      await tx.execute(sql.raw(`insert into ${table} values (${first})`));
      const rows = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await admin`select pg_terminate_backend(${rows[0]?.pid ?? 0})`;
      await sleep(gapMs);
      await tx.execute(sql.raw(`insert into ${table} values (${late})`));
    });
  }

  test('a later query while the socket is closed rejects instead of crashing, and the pool recovers', async () => {
    await expect(transactionLosingItsConnection(1, 2, 300)).rejects.toThrow(/CONNECTION_CLOSED/);
    // Past the late query: the unpatched driver throws from setImmediate here,
    // and with the guard returning a falsy value the pool would hang below.
    await sleep(400);
    expect(uncaught).toEqual([]);

    const again = await db.transaction(async (tx) => tx.execute<{ v: number }>(sql`select 42 as v`));
    expect(again[0]?.v).toBe(42);
  });

  test('a later query after the pool reconnected does not commit outside the transaction', async () => {
    await expect(transactionLosingItsConnection(3, 4, 300)).rejects.toThrow(/CONNECTION_CLOSED/);
    // Reconnect the same (only) connection before the failed transaction's late insert.
    await sleep(100);
    await client`select 1`;
    await sleep(400);

    const rows = await admin.unsafe<{ n: number }[]>(`select n from ${table} where n in (3, 4)`);
    expect(rows.map((row) => row.n)).toEqual([]);
    expect(uncaught).toEqual([]);
  });

  // Last: what the pool does with a released dead reservation is not covered here.
  test('a query on a reserved connection that closed rejects instead of crashing', async () => {
    const reserved = await client.reserve();
    const [row] = await reserved<{ pid: number }[]>`select pg_backend_pid() as pid`;
    await admin`select pg_terminate_backend(${row?.pid ?? 0})`;
    await sleep(300);

    const late = Promise.race([reserved`select 1`.then(() => 'resolved'), sleep(3000).then(() => 'hung')]).catch(
      (error: Error) => error.message,
    );
    expect(await late).toMatch(/CONNECTION_CLOSED/);
    await sleep(100);
    expect(uncaught).toEqual([]);
  });
});
