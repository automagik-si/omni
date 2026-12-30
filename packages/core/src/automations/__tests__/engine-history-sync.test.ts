/** Old messages that a history sync hands over are records: an automation must not answer them as if they were new. */

import { describe, expect, mock, spyOn, test } from 'bun:test';
import type { EventBus, Subscription } from '../../events/bus';
import type { OmniEvent } from '../../events/types';
import { DebounceManager } from '../debounce';
import { createAutomationEngine } from '../engine';
import type { Automation } from '../types';

const automation = {
  id: 'auto-1',
  name: 'Answer every message',
  enabled: true,
  priority: 0,
  triggerEventType: 'message.received',
  triggerConditions: null,
  conditionLogic: 'and',
  actions: [{ type: 'send_message', config: { instanceId: 'wa', to: '{{chatId}}', contentTemplate: 'Hello' } }],
  debounce: { mode: 'none' },
} as unknown as Automation;

const minutesAgo = (minutes: number) => Math.floor(Date.now() / 1000) - minutes * 60;

async function answersTo(
  ingestMode: 'realtime' | 'history-sync' | undefined,
  { sentAt = minutesAgo(60), handedOver = Date.now(), debounce = automation.debounce } = {},
) {
  let handler: ((e: OmniEvent) => Promise<void>) | undefined;
  const subscription: Subscription = { id: 'sub', pattern: '*', unsubscribe: async () => {} };
  const bus = {
    subscribePattern: async (_pattern: string, handle: (e: OmniEvent) => Promise<void>) => {
      handler = handle;
      return subscription;
    },
    subscribe: async () => subscription,
  } as unknown as EventBus;
  const onReceived = mock(async () => {});
  const sendMessage = mock(async (_config: unknown) => {});
  const engine = createAutomationEngine({ defaultConcurrency: 5, reconcileIntervalMs: 0, onReceived });
  await engine.start(bus, [{ ...automation, debounce }], { sendMessage: sendMessage as never });
  await handler?.({
    id: 'evt-1',
    type: 'message.received',
    payload: {
      externalId: 'wa-1',
      chatId: 'c@x',
      from: 'c',
      content: { type: 'text', text: 'hi' },
      rawPayload: { messageTimestamp: sentAt },
    },
    metadata: { correlationId: 'c-1', instanceId: 'wa', personId: 'p-1', ingestMode },
    timestamp: handedOver,
  } as unknown as OmniEvent);
  await Bun.sleep(30);
  await engine.stop();
  return { sent: sendMessage.mock.calls.length, received: onReceived.mock.calls.length };
}

describe('AutomationEngine and synced history', () => {
  test('answers a new message', async () => {
    expect((await answersTo('realtime')).sent).toBe(1);
    expect((await answersTo(undefined)).sent).toBe(1);
  });

  test('does not answer an old message from a history sync', async () => {
    expect(await answersTo('history-sync')).toEqual({ sent: 0, received: 1 });
  });

  test('a synced message without a time counts as old', async () => {
    expect((await answersTo('history-sync', { sentAt: Number.NaN })).sent).toBe(0);
  });

  // The live copy of a message is dropped when the sync brought it first, so a fresh one must still be answered.
  test('answers a message that was sent just now and came with the history', async () => {
    expect((await answersTo('history-sync', { sentAt: minutesAgo(1) })).sent).toBe(1);
  });

  test('does not answer it when the engine gets to it an hour later', async () => {
    const hourAgo = { sentAt: minutesAgo(60), handedOver: Date.now() - 59 * 60_000 };
    expect((await answersTo('history-sync', hourAgo)).sent).toBe(0);
  });

  test('an old message does not enter a debounce window either', async () => {
    const addMessage = spyOn(DebounceManager.prototype, 'addMessage');
    const debounce = { mode: 'fixed', delayMs: 1, key: '{{payload.chatId}}' } as unknown as Automation['debounce'];
    expect((await answersTo('realtime', { debounce })).sent).toBe(1);
    expect(addMessage).toHaveBeenCalledTimes(1);
    expect((await answersTo('history-sync', { debounce })).sent).toBe(0);
    expect(addMessage).toHaveBeenCalledTimes(1);
    addMessage.mockRestore();
  });
});
