/**
 * Answers CONNECTION_NOT_OWNED when a request failed because another Omni process holds the connection it
 * needed.
 *
 * Many routes turn any channel error into an error of their own ("GROUP_RENAME_FAILED", 500). A caller
 * cannot tell from that whether trying again helps, and here it does. They quote the message of the error
 * they caught, which is how an answer the refusal caused is told from one it has nothing to do with.
 */
import type { OmniError } from '@omni/core';
import type { MiddlewareHandler } from 'hono';
import { connectionLostInUse } from '../connection-ownership/ownership';
import { connectionUseDuring } from '../connection-ownership/refusals';
import type { AppVariables } from '../types';
import { handleOmniError } from './error';

export const connectionRefusalMiddleware: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
  const { refusals, wrote } = await connectionUseDuring(next);
  if (refusals.length === 0 || c.res.status < 400) return;
  const answer = c.error ? '' : await c.res.clone().text();
  const caused = (refusal: OmniError) => (c.error ? causedBy(c.error, refusal) : answer.includes(refusal.message));
  const cause = refusals.reverse().find(caused);
  if (!cause) return;
  // A send that ran beside the refused one may have gone out after the refusal was made.
  const { instanceId } = cause.context as { instanceId: string };
  c.res = handleOmniError(c, wrote ? connectionLostInUse(instanceId) : cause);
};

function causedBy(error: unknown, refusal: OmniError): boolean {
  if (!(error instanceof Error)) return false;
  return error === refusal || error.message.includes(refusal.message) || causedBy(error.cause, refusal);
}
