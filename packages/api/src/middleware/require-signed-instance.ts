/**
 * Per-instance signature requirement enforcement.
 *
 * Wish: omni-host-fingerprint-trust, Group 6.
 *
 * When an instance has `instances.require_genie_signature = true` set
 * (via `omni instances update <id> --require-genie-signature`), every
 * request that targets that instance MUST carry a verified
 * `X-Genie-Signature`. Bearer-only requests get 401 with code
 * `GENIE_SIGNATURE_REQUIRED`.
 *
 * Pipeline placement:
 *
 *   authMiddleware            ← bearer auth, sets `apiKey`
 *   genieSignatureMiddleware  ← verifies signature, sets `signedBy`/`signedByScopes`
 *   requireSignedInstanceMiddleware  ← THIS — 401s when signature is required and missing
 *   scopeEnforcerMiddleware   ← bearer + per-host scope intersection
 *
 * Default behavior is additive: `require_genie_signature` defaults to
 * false on every instance, so this middleware is a no-op until an
 * operator opts in.
 *
 * Target extraction re-uses the same `extractLockTargets` helper as the
 * scope-enforcer to avoid drift between AUTHN (this middleware: 401) and
 * AUTHZ (scope-enforcer: 403). The instance id is read from path params
 * (/instances/:id...) and JSON body (`instanceId`) — same source set.
 *
 * Routes that don't carry an instance target (auth-system routes, trust
 * handshake, etc.) bypass this check entirely.
 */

import { NotFoundError, createLogger } from '@omni/core';
import { unwrapDbError } from '@omni/db';
import { createMiddleware } from 'hono/factory';
import { safeReadJsonBody } from '../lib/json-body';
import type { AppVariables } from '../types';
import { extractLockTargets, readHeaderTargets } from './scope-enforcer';
import { runWithRequestTenantScope } from './tenancy';

const log = createLogger('api:require-signed-instance');

/**
 * Hono decodes `c.req.param()`, but `extractLockTargets` returns the instance
 * path segment raw. Decode it the same way so the lookup here resolves the
 * id the route handler will act on; a malformed escape stays as-is.
 */
function decodeTarget(raw: string): string {
  if (!raw.includes('%')) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Whether PostgreSQL's `uuid` input could accept this string. Deliberately
 * wider than `uuid_in` (hyphens and braces are dropped wherever they appear):
 * a false positive only means a lookup that fails closed, while a false
 * negative would skip the gate for an id the handler can still resolve.
 */
export function couldBeInstanceId(value: string): boolean {
  return /^[0-9a-f]{32}$/i.test(value.replace(/[{}-]/g, ''));
}

/**
 * Typed absence: the lookup reported that no instance row has this id. Any
 * other failure (database down, tenant transaction aborted, RLS context
 * error) is operational and must not be read as "nothing to enforce".
 */
function isInstanceAbsent(error: unknown): boolean {
  return error instanceof NotFoundError && error.resourceType === 'Instance';
}

export const requireSignedInstanceMiddleware = createMiddleware<{ Variables: AppVariables }>(async (c, next) => {
  const services = c.get('services');
  if (!services?.instances) {
    // Service registry not initialized — fall through. Bearer auth or
    // downstream middleware will handle it. Failing closed here would
    // mask real causes during boot/healthcheck.
    return next();
  }

  const method = c.req.method.toUpperCase();
  const path = c.req.path;
  const body = await safeReadJsonBody(c);

  const targets = extractLockTargets(method, path, body, readHeaderTargets(c));
  if (!targets.instance) {
    // No instance target → nothing to enforce.
    return next();
  }

  const targetInstance = decodeTarget(targets.instance);
  if (!couldBeInstanceId(targetInstance)) {
    // Not a UUID in any form PostgreSQL accepts, so no instance row can carry
    // it (e.g. GET /instances/supported-channels, automation templates like
    // `{{event.instanceId}}`). Nothing to enforce; the route owns the reply.
    return next();
  }

  let instance: { id: string; requireGenieSignature: boolean };
  try {
    const row = await runWithRequestTenantScope(c, () => services.instances.getById(targetInstance));
    instance = { id: row.id, requireGenieSignature: row.requireGenieSignature };
  } catch (error) {
    if (isInstanceAbsent(error)) {
      // Unknown instance → defer to the route handler (it will 404). Don't
      // 401 on an unknown id — that would leak whether an instance exists.
      return next();
    }
    // Operational failure: we could not learn whether this instance requires
    // a signature, so fail closed instead of letting the request through
    // unverified.
    // Log the driver error, not a drizzle wrapper (its message embeds params).
    const cause = unwrapDbError(error);
    log.error('instance lookup failed; rejecting request before signature check', {
      method,
      path,
      apiKeyId: c.get('apiKey')?.id,
      errorName: cause instanceof Error ? cause.name : typeof cause,
      errorCode: (cause as { code?: unknown } | null)?.code,
    });
    return c.json(
      {
        error: {
          code: 'SIGNATURE_CHECK_UNAVAILABLE',
          message: 'Could not verify whether the target instance requires a signed request; try again.',
        },
      },
      503,
    );
  }

  if (!instance.requireGenieSignature) {
    // Instance hasn't opted into signature requirement → fall through.
    return next();
  }

  const signedBy = c.get('signedBy');
  if (signedBy) {
    // Already verified by genie-signature middleware → allow.
    return next();
  }

  const apiKey = c.get('apiKey');
  log.warn('rejecting unsigned request to require_genie_signature instance', {
    instanceId: instance.id,
    apiKeyId: apiKey?.id,
    method,
    path,
  });
  return c.json(
    {
      error: {
        code: 'GENIE_SIGNATURE_REQUIRED',
        message: `Instance ${instance.id} requires a verified X-Genie-Signature; bearer-only requests are rejected. Sign with \`omni trust handshake\` + per-request signing, or reset \`require_genie_signature\` directly in the database if no signing host key remains.`,
        instance: instance.id,
      },
    },
    401,
  );
});
