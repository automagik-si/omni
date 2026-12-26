/**
 * LIVE_CALLS decides which plugin calls are checked against the lease. A new method that uses the
 * connection and is not listed would answer "not connected" from a copy that merely does not own it.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { ChannelPlugin } from '@omni/channel-sdk';
import { LIVE_CALLS } from '../live-calls';

const SOCKET_CHANNELS = ['whatsapp', 'discord', 'telegram', 'slack'];

/** Handled by the wrapper itself: they open, close or report the connection. */
const LIFECYCLE = ['connect', 'disconnect', 'getStatus', 'logout'];

/** Called only by the plugin itself, on an instance it is connected to. */
const INTERNAL = new Set([
  'backfillMissedMessages',
  'buildAttachment',
  'buildEnrichedPayload',
  'cleanupInstanceResources',
  'clearActiveTyping',
  'closeInstance',
  'createConnection',
  'detachInstance',
  'dispatchMessageFromDebounce',
  'dispatchReaction',
  'enrichHistoryMedia',
  'flushAuth',
  'getCachedGroupMetadata',
  'humanDelay',
  'prefetchGroupMetadata',
  'preprocessOutgoing',
  'prewarmAllGroupCaches',
  'prewarmGroupCaches',
  'processHistoryMessage',
  'releasePresenceHoldForSend',
  'resolveChannelName',
  'resolveUserDisplayName',
  'simulateTyping',
  'unlinkStoredSession',
  'updateInstanceStatus',
  'waitForPassiveSync',
  'waitForRateLimitBackoff',
]);
/** What the platform's events run, and what announces them. */
const isEventHandler = (name: string) => /^(handle|emit)[A-Z]/.test(name);

/** Methods whose first parameter is the instance id. */
function perInstanceMethods(plugin: object): Map<string, { async: boolean }> {
  const found = new Map<string, { async: boolean }>();
  for (let proto = Object.getPrototypeOf(plugin); proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(proto))) {
      if (typeof value !== 'function' || name === 'constructor' || found.has(name)) continue;
      const head = /^(async\s+)?\*?[\w$#]+\s*\(\s*([\w$]*)/.exec(value.toString());
      if (/^_?instanceId$/.test(head?.[2] ?? '')) found.set(name, { async: Boolean(head?.[1]) });
    }
  }
  return found;
}

describe('LIVE_CALLS', async () => {
  const plugins = await Promise.all(
    SOCKET_CHANNELS.map(async (channel) => {
      const module = await import(join(import.meta.dir, `../../../../channel-${channel}/src/index.ts`));
      return { channel, plugin: module.default as ChannelPlugin };
    }),
  );

  for (const { channel, plugin } of plugins) {
    test(`${channel}: every call that can use the connection is listed`, () => {
      expect(plugin.exclusiveConnection).toBeFunction();
      const methods = perInstanceMethods(plugin);
      expect(methods.has('sendMessage')).toBe(true);
      const unlisted = [...methods]
        .filter(([name, { async }]) => async && !isEventHandler(name))
        .map(([name]) => name)
        .filter((name) => !(name in LIVE_CALLS) && !LIFECYCLE.includes(name) && !INTERNAL.has(name));
      expect(unlisted).toEqual([]);
    });
  }

  test('every listed call exists and takes the instance first', () => {
    const existing = new Set(plugins.flatMap(({ plugin }) => [...perInstanceMethods(plugin).keys()]));
    expect(Object.keys(LIVE_CALLS).filter((name) => !existing.has(name))).toEqual([]);
  });
});
