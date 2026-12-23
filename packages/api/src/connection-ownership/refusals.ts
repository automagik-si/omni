/** Remembers what one API request met and did on channel connections. */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { OmniError } from '@omni/core';

export interface ConnectionUse {
  /** Refusals in the order they came, also those the request caught and turned into something else. */
  refusals: OmniError[];
  /** A call that sends or changes something was let through to the channel. */
  wrote: boolean;
}

const request = new AsyncLocalStorage<ConnectionUse>();

export const noteRefusal = (refusal: OmniError): void => void request.getStore()?.refusals.push(refusal);

export function noteWrite(): void {
  const use = request.getStore();
  if (use) use.wrote = true;
}

/** Whether this request may have sent something already. */
export const wroteBefore = (): boolean => request.getStore()?.wrote ?? false;

export async function connectionUseDuring(work: () => Promise<unknown>): Promise<ConnectionUse> {
  const use: ConnectionUse = { refusals: [], wrote: false };
  await request.run(use, work);
  return use;
}
