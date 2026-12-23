/** Remembers, per API request, that the connection it needed is not in this process. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { OmniError } from '@omni/core';

const request = new AsyncLocalStorage<{ first?: OmniError }>();

export function noteRefusal(refusal: OmniError): void {
  const store = request.getStore();
  if (store) store.first ??= refusal;
}

/** Runs `work` and returns the first refusal it met, also one it caught and turned into something else. */
export async function refusalDuring(work: () => Promise<unknown>): Promise<OmniError | undefined> {
  const store: { first?: OmniError } = {};
  await request.run(store, work);
  return store.first;
}
