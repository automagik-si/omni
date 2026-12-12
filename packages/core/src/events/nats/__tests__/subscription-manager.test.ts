import { describe, expect, mock, test } from 'bun:test';
import { SubscriptionManager } from '../subscription';

describe('subscription manager cleanup', () => {
  test.each([false, true])('releases a handle after unsubscribe settles (rejects: %s)', async (rejects) => {
    const manager = new SubscriptionManager();
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    const unsubscribe = mock(() => promise);
    const subscription = { id: 'sub-1', pattern: 'custom.test.>', unsubscribe };
    manager.add(subscription);

    const stopping = subscription.unsubscribe();
    expect(subscription.unsubscribe()).toBe(stopping);
    expect(manager.get(subscription.id)).toBe(subscription);
    const settled = stopping.catch((error: unknown) => error);
    if (rejects) reject(new Error('close failed'));
    else resolve();
    const result = await settled;
    if (rejects) expect(result).toEqual(new Error('close failed'));
    expect(manager.get(subscription.id)).toBeUndefined();
    expect(manager.list()).toEqual([]);
    expect(manager.size).toBe(0);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
