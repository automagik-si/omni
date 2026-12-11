import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Database } from '@omni/db';
import { agentTurnJournal, dispatcherLeases } from '@omni/db';
import { eq, sql } from 'drizzle-orm';
import { createMigratedTestDatabase } from '../../__tests__/fixtures/pg-clone';
import { OutboundDeliveryError, __test__ as dispatcher } from '../agent-dispatcher';
import {
  DispatcherLeadership,
  type JournalFence,
  admitToJournal,
  countJournalDeliveryAttempt,
  finishJournal,
  hasNewerSentReply,
  listUnfinishedJournal,
  purgeJournal,
  recordJournalChunkSent,
  saveJournalDelivery,
  sealJournal,
  tryAcquireLease,
} from '../agent-turn-journal';
import * as loader from '../loader';

const superUrl = process.env.OMNI_G4_POSTGRES_URL ?? '';
const postgresDescribe = superUrl ? describe : describe.skip;
const psqlBin = process.env.OMNI_G4_PSQL_BIN ?? 'psql';

const delivery = {
  channel: 'whatsapp-baileys',
  instanceId: 'inst-1',
  chatId: 'chat-1',
  chunks: [{ text: 'first' }, { text: 'second', buttons: [{ text: 'Yes' }, { text: 'No' }] }],
  messageFormatMode: 'convert' as const,
};

postgresDescribe('agent turn journal (real PostgreSQL)', () => {
  let db: Database;
  const clone = createMigratedTestDatabase({ superUrl, psqlBin });

  beforeAll(() => {
    db = clone.setup();
  });

  afterAll(() => clone.teardown());

  const admit = async (chatKey: string, eventId = randomUUID(), text = 'hi') => {
    const admitted = await admitToJournal(db, { eventId, instanceId: 'inst-1', chatKey, message: { text } });
    if (admitted === 'not_leader') throw new Error('an unfenced admission never reports not_leader');
    return admitted;
  };

  test('messages of one chat append to its open batch; a redelivered event is a duplicate', async () => {
    const chatKey = `chat:${randomUUID()}`;
    const eventId = randomUUID();
    const first = await admit(chatKey, eventId, 'one');
    const second = await admit(chatKey, randomUUID(), 'two');
    expect(first).not.toBe('duplicate');
    expect(second).toEqual(first);
    expect(await admit(chatKey, eventId, 'one again')).toBe('duplicate');
    if (first === 'duplicate') throw new Error('unreachable');
    expect(await sealJournal(db, first.journalId)).toEqual([{ text: 'one' }, { text: 'two' }]);
  });

  test('a message after the seal opens a new batch, and the sealed one seals again on replay', async () => {
    const chatKey = `chat:${randomUUID()}`;
    const first = await admit(chatKey);
    if (first === 'duplicate') throw new Error('unreachable');
    await sealJournal(db, first.journalId);
    const next = await admit(chatKey);
    if (next === 'duplicate') throw new Error('unreachable');
    expect(next.journalId).not.toBe(first.journalId);
    expect(await sealJournal(db, first.journalId)).toHaveLength(1);
    const [row] = await db.select().from(agentTurnJournal).where(eq(agentTurnJournal.id, first.journalId));
    expect(row?.attempts).toBe(2);
  });

  test('concurrent admissions of one chat never create two open batches', async () => {
    const chatKey = `chat:${randomUUID()}`;
    const results = await Promise.all(Array.from({ length: 20 }, () => admit(chatKey)));
    const ids = new Set(results.map((r) => (r === 'duplicate' ? 'dup' : r.journalId)));
    expect(ids.size).toBe(1);
    const [only] = [...ids];
    expect(await sealJournal(db, only ?? '')).toHaveLength(20);
  });

  test('a stored reply survives until finish; finish clears the content and is final', async () => {
    const chatKey = `chat:${randomUUID()}`;
    const admitted = await admit(chatKey);
    if (admitted === 'duplicate') throw new Error('unreachable');
    const id = admitted.journalId;
    expect(await saveJournalDelivery(db, id, delivery)).toBe(false); // still open
    await sealJournal(db, id);
    expect(await saveJournalDelivery(db, id, delivery)).toBe(true);
    expect(await recordJournalChunkSent(db, id, 0, 2)).toBe(true);
    const replied = (await listUnfinishedJournal(db, ['replied'])).find((row) => row.id === id);
    expect(replied?.chunksSent).toBe(1);
    expect(replied?.delivery).toMatchObject({ chunks: delivery.chunks });
    expect(await sealJournal(db, id)).toBeNull(); // a replied row is never dispatched again
    await finishJournal(db, id, 'sent');
    await finishJournal(db, id, 'failed:late');
    const [row] = await db.select().from(agentTurnJournal).where(eq(agentTurnJournal.id, id));
    expect(row).toMatchObject({ state: 'done', outcome: 'sent', messages: [], delivery: null });
    expect((await listUnfinishedJournal(db)).some((r) => r.id === id)).toBe(false);
  });

  describe('a journaled reply through the dispatcher send path', () => {
    const NO_DELAY = { mode: 'disabled', fixedMs: 0, minMs: 0, maxMs: 0 } as const;
    // Four options: buttons plus a forced list, both on the reply's last chunk.
    const parts = ['first part', 'second part\n\n[[options: Alpha | Beta | Gamma | Delta]]'];
    const choices = {
      buttons: [{ text: 'Alpha' }, { text: 'Beta' }, { text: 'Gamma' }, { text: 'Delta' }],
      list: { forceList: true },
    };
    let pluginSpy: ReturnType<typeof spyOn> | undefined;
    afterEach(() => pluginSpy?.mockRestore());

    /** A channel that renders buttons; sends from the `refuseFrom`-th on (0-based) are refused. */
    const stubChannel = (refuseFrom = Number.POSITIVE_INFINITY) => {
      const sent: Array<Record<string, unknown>> = [];
      let calls = 0;
      pluginSpy?.mockRestore();
      pluginSpy = spyOn(loader, 'getPlugin').mockResolvedValue({
        capabilities: { canSendButtons: true, textSendRendersButtons: true },
        sendMessage: async (_instanceId: string, message: { content: Record<string, unknown> }) => {
          if (calls++ >= refuseFrom) return { success: false, error: 'refused', timestamp: 0 };
          sent.push(message.content);
          return { success: true, messageId: `m-${calls}`, timestamp: 0 };
        },
      } as never);
      return sent;
    };

    const sealedRow = async (): Promise<string> => {
      const admitted = await admit(`chat:${randomUUID()}`);
      if (admitted === 'duplicate') throw new Error('unreachable');
      await sealJournal(db, admitted.journalId);
      return admitted.journalId;
    };

    test('a refused last chunk keeps its buttons in the row, and the resend delivers them intact', async () => {
      const id = await sealedRow();
      const firstAttempt = stubChannel(1);
      const send = dispatcher.withJournalScope(db, id, () =>
        dispatcher.sendResponseParts('whatsapp-business' as never, 'inst-1', 'chat-1', parts, NO_DELAY),
      );
      await expect(send).rejects.toMatchObject({ name: 'ChannelDeliveryError' });
      expect(firstAttempt).toEqual([{ type: 'text', text: 'first part' }]);

      const row = (await listUnfinishedJournal(db, ['replied'])).find((r) => r.id === id);
      if (!row) throw new Error('the refused reply must stay replied');
      expect(row.chunksSent).toBe(1);
      expect(row.delivery).toMatchObject({ chunks: [{ text: 'first part' }, { text: 'second part', ...choices }] });

      const resent = stubChannel();
      expect(await dispatcher.resendJournalDelivery(db, row)).toBe(true);
      // Only the undelivered chunk goes out again, with its choices exactly as stored.
      expect(resent).toEqual([{ type: 'text', text: 'second part', ...choices }]);
      const [done] = await db.select().from(agentTurnJournal).where(eq(agentTurnJournal.id, id));
      expect(done).toMatchObject({ state: 'done', outcome: 'sent' });
    });

    test('a send outside the journal keeps the upstream OutboundDeliveryError', async () => {
      stubChannel(0);
      await expect(
        dispatcher.sendResponseParts('whatsapp-business' as never, 'inst-1', 'chat-1', parts, NO_DELAY),
      ).rejects.toBeInstanceOf(OutboundDeliveryError);
      // A second reply of a turn whose row is no longer sealed is sent untracked.
      const id = await sealedRow();
      await saveJournalDelivery(db, id, delivery);
      await expect(
        dispatcher.withJournalScope(db, id, () =>
          dispatcher.sendResponseParts('whatsapp-business' as never, 'inst-1', 'chat-1', parts, NO_DELAY),
        ),
      ).rejects.toBeInstanceOf(OutboundDeliveryError);
    });
  });

  test('purge deletes only done rows past the retention', async () => {
    const chatKey = `chat:${randomUUID()}`;
    const admitted = await admit(chatKey);
    if (admitted === 'duplicate') throw new Error('unreachable');
    await finishJournal(db, admitted.journalId, 'sent');
    const open = await admit(`chat:${randomUUID()}`);
    expect(await purgeJournal(db, new Date())).toBe(0);
    const later = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect(await purgeJournal(db, later)).toBeGreaterThanOrEqual(1);
    const left = await db.select().from(agentTurnJournal).where(eq(agentTurnJournal.id, admitted.journalId));
    expect(left).toHaveLength(0);
    if (open === 'duplicate') throw new Error('unreachable');
    expect((await listUnfinishedJournal(db)).some((r) => r.id === open.journalId)).toBe(true);
  });

  test('purge keeps deleting batches until no expired row is left', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 1100; i++) ids.push(randomUUID());
    await db
      .insert(agentTurnJournal)
      .values(ids.map((id) => ({ id, instanceId: 'inst-1', chatKey: `chat:${id}`, state: 'done', outcome: 'sent' })));
    const later = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect(await purgeJournal(db, later)).toBeGreaterThanOrEqual(1100);
  });

  test('a stored reply knows when a later batch of its chat already answered', async () => {
    const chatKey = `chat:${randomUUID()}`;
    const older = await admit(chatKey);
    if (older === 'duplicate') throw new Error('unreachable');
    await sealJournal(db, older.journalId);
    await saveJournalDelivery(db, older.journalId, delivery);
    const [row] = await listUnfinishedJournal(db, ['replied']).then((rows) =>
      rows.filter((r) => r.id === older.journalId),
    );
    if (!row) throw new Error('unreachable');
    expect(await hasNewerSentReply(db, row)).toBe(false);
    const newer = await admit(chatKey);
    if (newer === 'duplicate') throw new Error('unreachable');
    await finishJournal(db, newer.journalId, 'sent');
    expect(await hasNewerSentReply(db, row)).toBe(true);
    expect(await hasNewerSentReply(db, { ...row, chatKey: `chat:${randomUUID()}` })).toBe(false);
  });

  test('the lease is renewed while a long recovery runs', async () => {
    const name = `lease-${randomUUID()}`;
    const release = { done: () => {} };
    const recovery = new Promise<void>((resolve) => {
      release.done = resolve;
    });
    const leader = new DispatcherLeadership(
      db,
      'a',
      { onAcquired: () => recovery, onLost: async () => {} },
      { leaseMs: 600, renewMs: 100, acquirePollMs: 50 },
      name,
    );
    leader.start();
    await Bun.sleep(1_500); // the recovery outlives the lease more than twice
    expect(leader.isLeader).toBe(true);
    expect(await tryAcquireLease(db, name, 'b', 600)).toBe(false);
    release.done();
    await leader.stop();
  });

  test('the lease has one holder; it moves only when expired or released', async () => {
    const name = `lease-${randomUUID()}`;
    expect(await tryAcquireLease(db, name, 'a', 60_000)).toBe(true);
    expect(await tryAcquireLease(db, name, 'b', 60_000)).toBe(false);
    expect(await tryAcquireLease(db, name, 'a', 60_000)).toBe(true);
    await db
      .update(dispatcherLeases)
      .set({ leaseUntil: new Date(Date.now() - 1000) })
      .where(eq(dispatcherLeases.name, name));
    expect(await tryAcquireLease(db, name, 'b', 60_000)).toBe(true);
    expect(await tryAcquireLease(db, name, 'a', 60_000)).toBe(false);
  });

  test('two leaderships race: exactly one leads, and the other takes over after a graceful stop', async () => {
    const name = `lease-${randomUUID()}`;
    const timings = { leaseMs: 2_000, renewMs: 200, acquirePollMs: 50 };
    const events: string[] = [];
    const make = (owner: string) =>
      new DispatcherLeadership(
        db,
        owner,
        {
          onAcquired: async () => {
            events.push(`acquired:${owner}`);
          },
          onLost: async () => {
            events.push(`lost:${owner}`);
          },
        },
        timings,
        name,
      );
    const a = make('a');
    const b = make('b');
    a.start();
    b.start();
    await Bun.sleep(400);
    expect([a.isLeader, b.isLeader].filter(Boolean)).toHaveLength(1);
    const [leader, follower] = a.isLeader ? [a, b] : [b, a];
    await leader.stop();
    await Bun.sleep(400);
    expect(follower.isLeader).toBe(true);
    expect(events.filter((e) => e.startsWith('acquired'))).toEqual([
      `acquired:${leader.owner}`,
      `acquired:${follower.owner}`,
    ]);
    await follower.stop();
  });

  test('a leader whose lease was taken stops consuming at its next renew', async () => {
    const name = `lease-${randomUUID()}`;
    const lost: string[] = [];
    const leader = new DispatcherLeadership(
      db,
      'a',
      {
        onAcquired: async () => {},
        onLost: async () => {
          lost.push('a');
        },
      },
      { leaseMs: 2_000, renewMs: 100, acquirePollMs: 50 },
      name,
    );
    leader.start();
    await Bun.sleep(150);
    expect(leader.isLeader).toBe(true);
    await db.update(dispatcherLeases).set({ owner: 'intruder' }).where(eq(dispatcherLeases.name, name));
    await Bun.sleep(300);
    expect(leader.isLeader).toBe(false);
    expect(lost).toEqual(['a']);
    await leader.stop();
  });

  describe('lease terms fence the journal and the outbound actions', () => {
    /** A lease row held by `term`, as an acquisition writes it. */
    const holdLease = async (name: string, term: string, leaseMs = 60_000) => {
      expect(await tryAcquireLease(db, name, term, leaseMs)).toBe(true);
      return { lease: name, term } satisfies JournalFence;
    };
    const moveLease = (name: string, term: string) =>
      db.update(dispatcherLeases).set({ owner: term }).where(eq(dispatcherLeases.name, name));
    const rowOf = async (id: string) =>
      (await db.select().from(agentTurnJournal).where(eq(agentTurnJournal.id, id)))[0];
    /** A new batch row; its id. */
    const newRow = async () => {
      const admitted = await admit(`chat:${randomUUID()}`);
      if (admitted === 'duplicate') throw new Error('unreachable');
      return admitted.journalId;
    };

    test('a write of a term that lost the lease changes nothing, and an admission reports not_leader', async () => {
      const name = `lease-${randomUUID()}`;
      const old = await holdLease(name, 'a:1');
      const chatKey = `chat:${randomUUID()}`;
      const admitted = await admitToJournal(db, { eventId: randomUUID(), instanceId: 'i', chatKey, message: 1 }, old);
      if (typeof admitted === 'string') throw new Error('the holder must admit');
      const id = admitted.journalId;
      expect(await sealJournal(db, id, old)).toEqual([1]);

      await moveLease(name, 'b:1');
      const eventId = randomUUID();
      expect(await admitToJournal(db, { eventId, instanceId: 'i', chatKey, message: 2 }, old)).toBe('not_leader');
      // Nothing was claimed either: the event stays deliverable to the new leader.
      const now = { lease: name, term: 'b:1' };
      expect(await admitToJournal(db, { eventId, instanceId: 'i', chatKey, message: 2 }, now)).not.toBe('not_leader');
      expect(await sealJournal(db, id, old)).toBeNull();
      expect(await saveJournalDelivery(db, id, delivery, old)).toBe(false);
      expect(await finishJournal(db, id, 'sent', old)).toBe(false);
      expect(await rowOf(id)).toMatchObject({ state: 'sealed', attempts: 1 });

      expect(await saveJournalDelivery(db, id, delivery, now)).toBe(true);
      expect(await recordJournalChunkSent(db, id, 0, 2, old)).toBe(false);
      expect(await recordJournalChunkSent(db, id, 1, 2, old)).toBe(false);
      expect(await countJournalDeliveryAttempt(db, id, old)).toBe(0);
      expect(await rowOf(id)).toMatchObject({ state: 'replied', chunksSent: 0, attempts: 1 });
      expect(await recordJournalChunkSent(db, id, 0, 2, now)).toBe(true);
      expect(await rowOf(id)).toMatchObject({ state: 'replied', chunksSent: 1 });
      expect(await recordJournalChunkSent(db, id, 1, 2, now)).toBe(true);
      expect(await rowOf(id)).toMatchObject({ state: 'done', outcome: 'sent', delivery: null, messages: [] });
      // Only journal ids and lease tokens are inlined into the record statement.
      await expect(recordJournalChunkSent(db, "x' OR true --", 0, 1)).rejects.toThrow('not a journal record value');
    });

    test('a takeover waits for a fenced write in flight, then sees it', async () => {
      const name = `lease-${randomUUID()}`;
      const old = await holdLease(name, 'a:1');
      const id = await newRow();
      await sealJournal(db, id);
      // The lease is already expired: only the write's row lock keeps it.
      await db
        .update(dispatcherLeases)
        .set({ leaseUntil: new Date(Date.now() - 1_000) })
        .where(eq(dispatcherLeases.name, name));
      const commit = { now: () => {} };
      const held = new Promise<void>((resolve) => {
        commit.now = resolve;
      });
      const write = db.transaction(async (tx) => {
        expect(await finishJournal(tx as unknown as Database, id, 'sent', old)).toBe(true);
        await held;
      });
      await Bun.sleep(100);
      let acquired: boolean | undefined;
      const takeover = tryAcquireLease(db, name, 'b:1', 60_000).then((ok) => {
        acquired = ok;
      });
      await Bun.sleep(300);
      expect(acquired).toBeUndefined();
      commit.now();
      await write;
      await takeover;
      expect(acquired).toBe(true);
      expect(await rowOf(id)).toMatchObject({ state: 'done', outcome: 'sent' });
    });

    test('a term stops acting before its lease can move to another process', async () => {
      const name = `lease-${randomUUID()}`;
      // No renewal in this test: the term lives on its acquisition alone.
      const leader = new DispatcherLeadership(
        db,
        'a',
        { onAcquired: async () => {}, onLost: async () => {} },
        { leaseMs: 1_200, renewMs: 60_000, acquirePollMs: 20, guardMs: 400 },
        name,
      );
      leader.start();
      await Bun.sleep(150);
      const fence = leader.fence;
      if (!fence) throw new Error('must lead');
      expect(leader.mayAct(fence)).toBe(true);
      await Bun.sleep(750); // past lease - guard (800 ms after the acquisition was sent)
      expect(leader.mayAct(fence)).toBe(false);
      // Stalled, not lost: an action waits for a renewal that does not come here.
      let entered: boolean | undefined;
      const entering = leader.enter(fence).then((ok) => {
        entered = ok;
      });
      expect(await tryAcquireLease(db, name, 'b:1', 1_000)).toBe(false); // the database still holds it
      await Bun.sleep(400);
      expect(await tryAcquireLease(db, name, 'b:1', 1_000)).toBe(true);
      expect(entered).toBeUndefined();
      await leader.stop();
      await entering;
      expect(entered).toBe(false);
    });

    test('a stalled term resumes its waiting action once a renewal lands', async () => {
      const name = `lease-${randomUUID()}`;
      let skew = 0; // jumps the leader's clock past its act deadline, like a long pause
      const leader = new DispatcherLeadership(
        db,
        'a',
        { onAcquired: async () => {}, onLost: async () => {} },
        { leaseMs: 60_000, renewMs: 200, acquirePollMs: 20, guardMs: 1_000 },
        name,
        () => performance.now() + skew,
      );
      leader.start();
      await Bun.sleep(150);
      const fence = leader.fence;
      if (!fence) throw new Error('must lead');
      skew = 59_500;
      expect(leader.mayAct(fence)).toBe(false);
      expect(await leader.enter(fence)).toBe(true); // resolved by the next renewal, not refused
      leader.leave();
      await leader.stop();
    });

    test('a graceful stop lets the action in flight finish, then releases at once', async () => {
      const name = `lease-${randomUUID()}`;
      const leader = new DispatcherLeadership(
        db,
        'a',
        { onAcquired: async () => {}, onLost: async () => {} },
        { leaseMs: 2_000, renewMs: 100, acquirePollMs: 20 },
        name,
      );
      leader.start();
      await Bun.sleep(150);
      const fence = leader.fence;
      if (!fence) throw new Error('must lead');
      expect(await leader.enter(fence)).toBe(true);
      let released: boolean | undefined;
      const stopping = leader.stop().then((r) => {
        released = r;
      });
      await Bun.sleep(400); // more than lease - renew: the lease keeps renewing while the action runs
      expect(released).toBeUndefined();
      expect(await leader.enter(fence)).toBe(false);
      expect(await tryAcquireLease(db, name, 'b:1', 2_000)).toBe(false);
      leader.leave();
      await stopping;
      expect(released).toBe(true);
      expect(await tryAcquireLease(db, name, 'b:1', 2_000)).toBe(true);
    });

    test('a renewal that never answers loses the lease and stops consuming', async () => {
      const name = `lease-${randomUUID()}`;
      const lost: string[] = [];
      const leader = new DispatcherLeadership(
        db,
        'a',
        {
          onAcquired: async () => {},
          onLost: async () => {
            lost.push('a');
          },
        },
        { leaseMs: 1_000, renewMs: 100, acquirePollMs: 20, guardMs: 300 },
        name,
      );
      leader.start();
      await Bun.sleep(150);
      expect(leader.isLeader).toBe(true);
      // A row lock held elsewhere hangs the renewal, as a half-open connection would.
      const unlock = { now: () => {} };
      const held = new Promise<void>((resolve) => {
        unlock.now = resolve;
      });
      const locker = db.transaction(async (tx) => {
        await tx.execute(sql`SELECT 1 FROM dispatcher_leases WHERE name = ${name} FOR UPDATE`);
        await held;
      });
      await Bun.sleep(1_600);
      expect(lost).toEqual(['a']);
      expect(leader.isLeader).toBe(false);
      unlock.now();
      await locker;
      await leader.stop();
    });

    test('an action stuck past the wait leaves the lease to expire instead of releasing it', async () => {
      const name = `lease-${randomUUID()}`;
      const leader = new DispatcherLeadership(
        db,
        'a',
        { onAcquired: async () => {}, onLost: async () => {} },
        { leaseMs: 2_000, renewMs: 100, acquirePollMs: 20 },
        name,
      );
      leader.start();
      await Bun.sleep(150);
      const fence = leader.fence;
      if (!fence) throw new Error('must lead');
      expect(await leader.enter(fence)).toBe(true);
      expect(await leader.stop(100)).toBe(false);
      expect(await tryAcquireLease(db, name, 'b:1', 2_000)).toBe(false);
      leader.leave();
    });

    describe('through the dispatcher send path', () => {
      const NO_DELAY = { mode: 'disabled', fixedMs: 0, minMs: 0, maxMs: 0 } as const;
      let pluginSpy: ReturnType<typeof spyOn> | undefined;
      afterEach(() => pluginSpy?.mockRestore());

      /** A channel whose sends wait for `gate` (when given) before accepting. */
      const channel = (gate?: Promise<void>) => {
        const sent: string[] = [];
        const calls: string[] = [];
        pluginSpy?.mockRestore();
        pluginSpy = spyOn(loader, 'getPlugin').mockResolvedValue({
          capabilities: {},
          sendMessage: async (_instanceId: string, message: { content: { text: string } }) => {
            calls.push(message.content.text);
            if (gate) await gate;
            sent.push(message.content.text);
            return { success: true, messageId: `m-${sent.length}`, timestamp: 0 };
          },
        } as never);
        return { sent, calls };
      };

      const leading = async () => {
        const name = `lease-${randomUUID()}`;
        const leadership = new DispatcherLeadership(
          db,
          'a',
          { onAcquired: async () => {}, onLost: async () => {} },
          { leaseMs: 2_000, renewMs: 100, acquirePollMs: 20 },
          name,
        );
        leadership.start();
        await Bun.sleep(150);
        const fence = leadership.fence;
        if (!fence) throw new Error('must lead');
        const id = await newRow();
        await sealJournal(db, id, fence);
        return { name, leadership, lease: { leadership, fence }, id };
      };

      test('a turn handed over neither sends nor writes: the row stays for the next leader', async () => {
        const { leadership, lease, id } = await leading();
        const { calls } = channel();
        await leadership.stop();
        const send = dispatcher.withJournalScope(
          db,
          id,
          () => dispatcher.sendResponseParts('whatsapp-baileys' as never, 'inst-1', 'chat-1', ['the reply'], NO_DELAY),
          lease,
        );
        await expect(send).rejects.toMatchObject({ name: 'ChannelDeliveryError', errorCode: 'not_leader' });
        expect(calls).toEqual([]);
        expect(await rowOf(id)).toMatchObject({ state: 'sealed' });
        // A provider callback that inherited the turn's async context (a NATS reply of a provider
        // created during the turn) is not that turn: its plain send is not fenced.
        await dispatcher.withJournalScope(
          db,
          id,
          () => dispatcher.sendTextMessage('whatsapp-baileys' as never, 'inst-1', 'chat-1', 'callback reply'),
          lease,
        );
        expect(calls).toEqual(['callback reply']);
      });

      test('a send in flight at the handover finishes with its record before the lease is released', async () => {
        const { name, leadership, lease, id } = await leading();
        const accept = { now: () => {} };
        const { calls, sent } = channel(
          new Promise<void>((resolve) => {
            accept.now = resolve;
          }),
        );
        const send = dispatcher.withJournalScope(
          db,
          id,
          () => dispatcher.sendResponseParts('whatsapp-baileys' as never, 'inst-1', 'chat-1', ['the reply'], NO_DELAY),
          lease,
        );
        while (calls.length === 0) await Bun.sleep(5);
        let released: boolean | undefined;
        const stopping = leadership.stop().then((r) => {
          released = r;
        });
        await Bun.sleep(200);
        expect(released).toBeUndefined();
        expect(await tryAcquireLease(db, name, 'b:1', 2_000)).toBe(false);
        accept.now();
        await send;
        await stopping;
        expect(released).toBe(true);
        expect(sent).toEqual(['the reply']);
        // Recorded before the release: the next leader has nothing to resend.
        expect(await rowOf(id)).toMatchObject({ state: 'done', outcome: 'sent' });
      });

      test('a chunk the channel accepted but the journal never recorded is sent again by the replay', async () => {
        // The one window no fence closes: the process dies after the channel accepted a
        // chunk and before its record. Here the record never happens because the send is
        // reported as failed after the channel took it; a crash leaves the same row.
        const { lease, id } = await leading();
        const sent: string[] = [];
        pluginSpy?.mockRestore();
        pluginSpy = spyOn(loader, 'getPlugin').mockResolvedValue({
          capabilities: {},
          sendMessage: async (_instanceId: string, message: { content: { text: string } }) => {
            sent.push(message.content.text);
            if (sent.length === 2) throw new Error('process died after the channel accepted');
            return { success: true, messageId: `m-${sent.length}`, timestamp: 0 };
          },
        } as never);
        const parts = ['one', 'two'];
        const send = dispatcher.withJournalScope(
          db,
          id,
          () => dispatcher.sendResponseParts('whatsapp-baileys' as never, 'inst-1', 'chat-1', parts, NO_DELAY),
          lease,
        );
        await expect(send).rejects.toMatchObject({ name: 'ChannelDeliveryError' });
        const row = (await listUnfinishedJournal(db, ['replied'])).find((r) => r.id === id);
        if (!row) throw new Error('the row must wait for the replay');
        expect(row.chunksSent).toBe(1);
        expect(await dispatcher.resendJournalDelivery(db, row, lease)).toBe(true);
        // At least once: 'two' reached the user twice, 'one' once, nothing lost.
        expect(sent).toEqual(['one', 'two', 'two']);
        expect(await rowOf(id)).toMatchObject({ state: 'done', outcome: 'sent' });
      });
    });
  });
});
