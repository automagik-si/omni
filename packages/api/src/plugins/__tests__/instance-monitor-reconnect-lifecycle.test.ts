import { describe, expect, it, spyOn } from 'bun:test';
import type { ChannelRegistry } from '@omni/channel-sdk';
import type { Database } from '@omni/db';
import { InstanceMonitor } from '../instance-monitor';

describe('instance monitor reconnect lifecycle', () => {
  it('does not start another reconnect while an attempt is in flight', async () => {
    let calls = 0;
    let release!: (rows: never[]) => void;
    const pending = new Promise<never[]>((resolve) => {
      release = resolve;
    });
    const db = {
      select: () => {
        calls++;
        return { from: () => ({ where: () => ({ limit: () => pending }) }) };
      },
    } as unknown as Database;
    const monitor = new InstanceMonitor(db, {} as ChannelRegistry, { backoffBaseMs: 0 });
    const internal = monitor as unknown as { processReconnectQueue(): Promise<void> };
    monitor.scheduleReconnect('instance', 'test');
    await internal.processReconnectQueue();
    await internal.processReconnectQueue();
    expect(calls).toBe(1);
    release([]);
    await pending;
  });

  it('clears both periodic timers when stopped', () => {
    const clear = spyOn(globalThis, 'clearInterval');
    const intervals = spyOn(globalThis, 'setInterval');
    const monitor = new InstanceMonitor({} as Database, {} as ChannelRegistry);
    try {
      monitor.start();
      monitor.stop();
      expect(clear).toHaveBeenCalledTimes(2);
    } finally {
      for (const result of intervals.mock.results) {
        if (result.type === 'return') clearInterval(result.value);
      }
      intervals.mockRestore();
      clear.mockRestore();
    }
  });
});
