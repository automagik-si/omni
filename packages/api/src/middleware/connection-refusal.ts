/**
 * Answers 503 CONNECTION_NOT_OWNED when a request failed because another Omni process holds the
 * connection it needed.
 *
 * Many routes turn any channel error into an error of their own ("GROUP_RENAME_FAILED", 500). A caller
 * cannot tell from that whether trying again helps, and here it does. Requests that succeeded without
 * the connection keep their answer.
 */
import type { MiddlewareHandler } from 'hono';
import { refusalDuring } from '../connection-ownership/refusals';
import type { AppVariables } from '../types';
import { handleOmniError } from './error';

export const connectionRefusalMiddleware: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
  const refusal = await refusalDuring(next);
  if (refusal && c.res.status >= 400) c.res = handleOmniError(c, refusal);
};
