/**
 * Regression test for `omni-F10`: `InstanceMonitor.stop()` must clear both the
 * health-check interval and the 5-second reconnect-queue interval, and
 * repeated start/stop cycles must leave zero active intervals.
 */

import { describe, expect, test } from 'bun:test';
import type { ChannelRegistry } from '@omni/channel-sdk';
import type { Database } from '@omni/db';
import { InstanceMonitor } from '../instance-monitor';

interface RecordedInterval {
  id: number;
  delay: number | undefined;
  callback: () => void;
  cleared: boolean;
}

function withTrackedIntervals<T>(fn: (intervals: RecordedInterval[]) => Promise<T>): Promise<T> {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const intervals: RecordedInterval[] = [];
  let nextId = 1000;

  globalThis.setInterval = ((handler: Parameters<typeof setInterval>[0], timeout?: number) => {
    const id = nextId++;
    const record: RecordedInterval = {
      id,
      delay: timeout,
      callback: typeof handler === 'function' ? (handler as () => void) : () => {},
      cleared: false,
    };
    intervals.push(record);
    return {
      [Symbol.toPrimitive]: () => id,
      unref() {
        return this;
      },
      ref() {
        return this;
      },
    } as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;

  globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
    const numericId = handle !== undefined ? Number(handle) : Number.NaN;
    const target = intervals.find((item) => item.id === numericId);
    if (target) target.cleared = true;
  }) as typeof clearInterval;

  return fn(intervals).finally(() => {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  });
}

describe('omni-F10: InstanceMonitor.stop() interval lifecycle', () => {
  test('stop() clears both the health-check interval and the 5000ms reconnect-queue interval', async () => {
    await withTrackedIntervals(async (intervals) => {
      let registryGetCalls = 0;
      const registry = {
        get: () => {
          registryGetCalls += 1;
          return undefined;
        },
      } as unknown as ChannelRegistry;
      const db = {
        select: () => ({ from: () => ({ where: async () => [] }) }),
      } as unknown as Database;

      const monitor = new InstanceMonitor(db, registry, {
        healthCheckIntervalMs: 30_000,
        backoffBaseMs: 0,
      });

      monitor.start();
      expect(intervals).toHaveLength(2);
      expect(intervals.map((i) => i.delay)).toEqual([30_000, 5000]);

      monitor.scheduleReconnect('inst-1', 'whatsapp-baileys');
      monitor.stop();

      const activeAfterStop = intervals.filter((i) => !i.cleared);
      expect(activeAfterStop).toEqual([]);

      // Even if a host timer ticked late, cleared intervals must not exist and
      // any cleared callback check confirms nothing remains un-cleared.
      for (const active of activeAfterStop) {
        active.callback();
      }
      await Promise.resolve();
      expect(registryGetCalls).toBe(0);
    });
  });

  test('start() -> stop() -> start() -> stop() leaves zero active intervals', async () => {
    await withTrackedIntervals(async (intervals) => {
      const registry = { get: () => undefined } as unknown as ChannelRegistry;
      const db = {
        select: () => ({ from: () => ({ where: async () => [] }) }),
      } as unknown as Database;

      const monitor = new InstanceMonitor(db, registry, { healthCheckIntervalMs: 30_000 });

      monitor.start();
      monitor.stop();
      monitor.start();
      monitor.stop();

      expect(intervals).toHaveLength(4);
      expect(intervals.filter((i) => !i.cleared)).toEqual([]);
    });
  });
});
