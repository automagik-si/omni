import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { Database } from '@omni/db';
import { agentTurnJournal, dispatcherLeases } from '@omni/db';
import { eq } from 'drizzle-orm';
import { createMigratedTestDatabase } from '../../__tests__/fixtures/pg-clone';
import { OutboundDeliveryError, __test__ as dispatcher } from '../agent-dispatcher';
import {
  DispatcherLeadership,
  admitToJournal,
  finishJournal,
  hasNewerSentReply,
  listUnfinishedJournal,
  markJournalChunksSent,
  purgeJournal,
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

  const admit = (chatKey: string, eventId = randomUUID(), text = 'hi') =>
    admitToJournal(db, { eventId, instanceId: 'inst-1', chatKey, message: { text } });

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
    await markJournalChunksSent(db, id, 1);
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
    await leader.stop({ release: true });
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
    await leader.stop({ release: true });
    await Bun.sleep(400);
    expect(follower.isLeader).toBe(true);
    expect(events.filter((e) => e.startsWith('acquired'))).toEqual([
      `acquired:${leader.owner}`,
      `acquired:${follower.owner}`,
    ]);
    await follower.stop({ release: true });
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
    await leader.stop({ release: true });
  });
});
