/**
 * Rate limiting middleware
 *
 * Simple in-memory rate limiter. For production, use Redis-based solution.
 */

import { createLogger } from '@omni/core';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import type { AppVariables } from '../types';

const log = createLogger('api:rate-limit');
let warnedUnparseableProxyHop = false;

interface RateLimitConfig {
  windowMs: number; // Time window in milliseconds
  maxRequests: number; // Max requests per window
}

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

// In-memory store (replace with Redis for production)
const rateLimitStore = new Map<string, RateLimitEntry>();

// Safe HTTP methods and read-only validation endpoints do not consume
// cumulative tenant key action budgets (prevents 402s on ordinary reads/polling).
const BUDGET_EXEMPT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isBudgetExemptRequest(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  if (BUDGET_EXEMPT_METHODS.has(upper)) return true;
  if (upper === 'POST' && (path === '/api/v2/auth/validate' || path === '/auth/validate')) return true;
  return false;
}

// Cleanup old entries periodically
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitStore.entries()) {
    if (entry.resetAt < now) {
      rateLimitStore.delete(key);
    }
  }
}, 60 * 1000); // Every minute
cleanupTimer.unref();

/**
 * Default rate limits by endpoint category
 */
const RATE_LIMITS = {
  messages: { windowMs: 60 * 1000, maxRequests: 60 }, // 60 per minute
  events: { windowMs: 60 * 1000, maxRequests: 100 }, // 100 per minute
  instances: { windowMs: 60 * 1000, maxRequests: 30 }, // 30 per minute
  general: { windowMs: 60 * 1000, maxRequests: 1000 }, // 1000 per minute
} as const;

/**
 * A bare IPv4/IPv6 literal — the only shape a trusted proxy hop or the socket
 * peer may take before it becomes part of a rate-limit key. A port suffix
 * (`1.2.3.4:5678`), brackets, or arbitrary text is not an address: keyed as-is
 * it would hand every connection its own bucket (ephemeral ports) or let the
 * header author shape the key.
 */
const clientIpSchema = z.string().ip();

/**
 * Pick the client IP for the per-IP bucket.
 *
 * `TRUSTED_PROXY_HEADER` names a header the deployment's OWN reverse proxy
 * sets (e.g. `X-Forwarded-For`, `CF-Connecting-IP`, `X-Real-IP`). For
 * overwrite-style headers the value is a single address. For append-style
 * headers (`X-Forwarded-For`) every hop appends its peer, so the LEFTMOST
 * entry is whatever the client chose to send and the RIGHTMOST is the one
 * written by the trusted proxy in front of this process. Taking the first hop
 * would let any client pick its own bucket (or evict a victim's) by sending
 * a forged `X-Forwarded-For`; the rightmost hop is the only one the trusted
 * proxy vouches for. This assumes exactly one trusted proxy — deployments
 * with a longer trusted chain must have the edge proxy collapse the header.
 *
 * Without the env var the header is ignored entirely and the socket peer
 * address is used, so a forged header can never influence the bucket.
 *
 * The selected hop must validate as an IP literal; otherwise no IP is
 * resolved and the request lands in the shared anonymous bucket rather than
 * under a key shaped by whoever wrote the value.
 */
export function resolveClientIp(
  trustedProxyHeaderValue: string | undefined,
  remoteAddr: string | undefined,
): string | undefined {
  const raw = trustedProxyHeaderValue ?? remoteAddr;
  if (!raw) return undefined;
  const hops = raw
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean);
  const parsed = clientIpSchema.safeParse(hops.at(-1));
  return parsed.success ? parsed.data : undefined;
}

/**
 * The client IP of a request for per-IP limits and records, chosen exactly as
 * the limiter keys it (see resolveClientIp): the trusted proxy's hop when
 * TRUSTED_PROXY_HEADER is set, otherwise the socket peer.
 */
export function requestClientIp(c: Context): string | undefined {
  const trustedProxyHeader = process.env.TRUSTED_PROXY_HEADER?.toLowerCase();
  const trustedProxyIp = trustedProxyHeader ? c.req.header(trustedProxyHeader) : undefined;
  // Under Bun.serve, Hono's env is the Bun Server, which exposes the peer
  // address via requestIP() — there is no `remoteAddr` field. Without this,
  // unauthenticated surfaces (the public webhook ingress) would all share
  // one 'anon' bucket instead of being limited per IP.
  const server = c.env as
    | { remoteAddr?: string; requestIP?: (req: Request) => { address?: string } | null }
    | undefined;
  const remoteAddr = server?.remoteAddr ?? server?.requestIP?.(c.req.raw)?.address;
  const normalizedIp = resolveClientIp(trustedProxyIp, remoteAddr);
  if (trustedProxyIp !== undefined && normalizedIp === undefined && !warnedUnparseableProxyHop) {
    // Fail closed (shared anonymous bucket) but say so once, otherwise a
    // proxy that writes `ip:port` silently throttles every client together.
    warnedUnparseableProxyHop = true;
    log.warn('TRUSTED_PROXY_HEADER hop is not a bare IP literal; requests share the anonymous rate-limit bucket', {
      header: trustedProxyHeader,
    });
  }
  return normalizedIp;
}

function resolveEffectiveMaxRequests(configMax: number, keyLimit: number | null | undefined): number {
  if (typeof keyLimit !== 'number') return configMax;
  if (!Number.isFinite(keyLimit)) return 0;
  return Math.max(0, Math.min(configMax, Math.floor(keyLimit)));
}

function shouldPreserveExistingRateLimitHeaders(
  res: Response,
  effectiveMaxRequests: number,
  remaining: number,
): boolean {
  if (res.status === 429) return true;
  const existingLimitRaw = res.headers.get('X-RateLimit-Limit');
  if (existingLimitRaw === null) return false;
  const existingLimit = Number(existingLimitRaw);
  if (!Number.isFinite(existingLimit)) return false;
  if (existingLimit < effectiveMaxRequests) return true;
  if (existingLimit > effectiveMaxRequests) return false;
  const existingRemaining = Number(res.headers.get('X-RateLimit-Remaining'));
  return Number.isFinite(existingRemaining) && existingRemaining < remaining;
}

/**
 * Create rate limiting middleware.
 *
 * `keyPrefix` isolates a limiter's counters from the default bucket so a
 * surface with its own budget (e.g. the public webhook ingress) doesn't share
 * windows with the general limiter for the same identifier.
 */
function createRateLimiter(config: RateLimitConfig = RATE_LIMITS.general, keyPrefix = 'ratelimit') {
  return createMiddleware<{ Variables: AppVariables }>(async (c, next) => {
    // Use API key ID as identifier, then only trusted infra-provided address data.
    // Do not trust client-supplied IP headers unless explicitly configured
    // (TRUSTED_PROXY_HEADER) — and even then only the hop the trusted proxy
    // wrote, see resolveClientIp.
    const apiKey = c.get('apiKey');
    const normalizedIp = requestClientIp(c);
    const identifier = apiKey?.id ? `api:${apiKey.id}` : normalizedIp ? `ip:${normalizedIp}` : 'anon';

    const effectiveMaxRequests = resolveEffectiveMaxRequests(config.maxRequests, apiKey?.rateLimit);

    const key = `${keyPrefix}:${identifier}`;
    const now = Date.now();

    let entry = rateLimitStore.get(key);

    if (!entry || entry.resetAt < now) {
      // Start new window
      entry = {
        count: 1,
        resetAt: now + config.windowMs,
      };
      rateLimitStore.set(key, entry);
    } else {
      entry.count++;
    }

    // Helper: set rate-limit headers on any response path without clobbering
    // a tighter downstream category limiter or a downstream 429 response.
    const setRateLimitHeaders = (res: Response, targetEntry: RateLimitEntry, force = false) => {
      const remaining = Math.max(0, effectiveMaxRequests - targetEntry.count);
      if (!force && shouldPreserveExistingRateLimitHeaders(res, effectiveMaxRequests, remaining)) {
        return;
      }
      res.headers.set('X-RateLimit-Limit', effectiveMaxRequests.toString());
      res.headers.set('X-RateLimit-Remaining', remaining.toString());
      res.headers.set('X-RateLimit-Reset', Math.ceil(targetEntry.resetAt / 1000).toString());
    };

    if (entry.count > effectiveMaxRequests) {
      const res = c.json(
        {
          error: {
            code: 'RATE_LIMITED',
            message: 'Too many requests. Please slow down.',
            details: {
              retryAfterMs: entry.resetAt - now,
              limit: effectiveMaxRequests,
              windowMs: config.windowMs,
            },
          },
        },
        429,
      );
      // Set headers on the 429 response so clients can determine retry timing
      setRateLimitHeaders(res, entry, true);
      return res;
    }

    await next();

    // Resolve the currently active window without incrementing its counter so
    // a slow handler that completes past resetAt does not publish an expired
    // window's reset time or stale remaining count.
    const postNow = Date.now();
    const liveEntry = rateLimitStore.get(key);
    let headerEntry: RateLimitEntry;
    if (liveEntry && liveEntry.resetAt >= postNow) {
      headerEntry = liveEntry;
    } else if (entry.resetAt >= postNow) {
      headerEntry = entry;
    } else {
      headerEntry = { count: 0, resetAt: postNow + config.windowMs };
    }

    // Set after next() so headers survive response replacement
    setRateLimitHeaders(c.res, headerEntry, false);
  });
}

/**
 * Default rate limiter for general endpoints
 */
export const rateLimitMiddleware = createRateLimiter(RATE_LIMITS.general);

/**
 * Category rate limiter for `/api/v2/messages/*`
 */
export const messagesRateLimitMiddleware = createRateLimiter(RATE_LIMITS.messages, 'ratelimit:messages');

/**
 * Category rate limiter for `/api/v2/instances/*`
 */
export const instancesRateLimitMiddleware = createRateLimiter(RATE_LIMITS.instances, 'ratelimit:instances');

function budgetExceededResponse(c: Context<{ Variables: AppVariables }>, limit: number, used: number): Response {
  const res = c.json(
    {
      error: {
        code: 'BUDGET_EXCEEDED',
        message: 'API key budget exhausted.',
        details: { budget: limit, used },
      },
    },
    402,
  );
  res.headers.set('X-Budget-Limit', String(limit));
  res.headers.set('X-Budget-Remaining', '0');
  return res;
}

function budgetCheckFailedResponse(c: Context<{ Variables: AppVariables }>): Response {
  return c.json(
    {
      error: {
        code: 'BUDGET_CHECK_FAILED',
        message: 'Unable to verify API key budget.',
      },
    },
    503,
  );
}

async function applyPostHandlerBudgetHeaders(
  c: Context<{ Variables: AppVariables }>,
  getBudgetUsed: ((actor: NonNullable<AppVariables['authContext']>) => Promise<number | null>) | undefined,
  authContext: NonNullable<AppVariables['authContext']>,
  reservation: { used: number; limit: number },
): Promise<void> {
  if (c.res.status === 402) return;
  let latestUsed = reservation.used;
  if (typeof getBudgetUsed === 'function') {
    try {
      const refreshed = await getBudgetUsed(authContext);
      if (typeof refreshed === 'number' && Number.isFinite(refreshed)) {
        latestUsed = Math.max(latestUsed, refreshed);
      }
    } catch {
      // Best-effort refresh; fall back to our committed reservation count.
    }
  }
  c.res.headers.set('X-Budget-Limit', String(reservation.limit));
  c.res.headers.set('X-Budget-Remaining', String(Math.max(0, reservation.limit - latestUsed)));
}

/**
 * Durable cumulative per-key budget enforcement middleware.
 *
 * Enforces `tenant_key_lineage.budget` on mutating/action requests (`POST`,
 * `PUT`, `PATCH`, `DELETE`, excluding read-only `/auth/validate`) using a
 * single atomic PostgreSQL reservation (`budget_used < budget`) via
 * `services.tenantKeys.reserveBudgetUnit`. Safe read-only methods (`GET`,
 * `HEAD`, `OPTIONS`) do not consume budget so tenant dashboards and polling
 * clients never hit 402 on ordinary reads.
 *
 * Fails closed: exhausted/non-positive budgets return `402 BUDGET_EXCEEDED`,
 * and reservation backend failures return `503 BUDGET_CHECK_FAILED` without
 * admitting the request.
 */
export const budgetMiddleware = createMiddleware<{ Variables: AppVariables }>(async (c, next) => {
  const authContext = c.get('authContext');
  const apiKey = c.get('apiKey');
  const budget = authContext?.budget ?? apiKey?.budget ?? null;

  if (budget === null || budget === undefined || isBudgetExemptRequest(c.req.method, c.req.path)) {
    return next();
  }

  if (!Number.isFinite(budget) || budget <= 0) {
    const clampedLimit = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : 0;
    return budgetExceededResponse(c, clampedLimit, 0);
  }

  const effectiveBudget = Math.floor(budget);
  if (!authContext || authContext.credentialClass !== 'tenant' || !authContext.tenantKeyLineageId) {
    return budgetExceededResponse(c, effectiveBudget, effectiveBudget);
  }

  const tenantKeys = c.get('services')?.tenantKeys;
  if (!tenantKeys || typeof tenantKeys.reserveBudgetUnit !== 'function') {
    log.error('Budget enforcement service unavailable; failing closed', {
      lineageId: authContext.tenantKeyLineageId,
      tenantId: authContext.tenantId,
    });
    return budgetCheckFailedResponse(c);
  }

  let reservation: { allowed: boolean; used: number; limit: number };
  try {
    reservation = await tenantKeys.reserveBudgetUnit(authContext, effectiveBudget);
  } catch (error) {
    log.error('Atomic budget reservation failed; refusing budgeted request', {
      lineageId: authContext.tenantKeyLineageId,
      tenantId: authContext.tenantId,
      error: String(error),
    });
    return budgetCheckFailedResponse(c);
  }

  if (!reservation.allowed) {
    return budgetExceededResponse(c, reservation.limit, reservation.used);
  }

  await next();
  await applyPostHandlerBudgetHeaders(c, tenantKeys.getBudgetUsed?.bind(tenantKeys), authContext, reservation);
});

/**
 * Rate limiter for the auth-exempt generic webhook ingress (issue #928).
 * Keyed by IP (no API key on that surface), same budget as channel events.
 */
export const webhookIngressRateLimitMiddleware = createRateLimiter(RATE_LIMITS.events, 'ratelimit:webhook-ingress');

/**
 * Rate limiter for the rest of the human login surface (Better Auth's endpoints, the
 * WhatsApp hop): enough for a device polling every two seconds and a person on the pages.
 */
export const authRateLimitMiddleware = createRateLimiter({ windowMs: 60 * 1000, maxRequests: 120 }, 'ratelimit:auth');

/**
 * Rate limiter for the auth-exempt human login routes that send or check codes
 * and mint device keys: ten requests per IP per ten minutes covers a person
 * retrying, not a script. Better Auth limits its own endpoints on top.
 */
export const loginRateLimitMiddleware = createRateLimiter(
  { windowMs: 10 * 60 * 1000, maxRequests: 10 },
  'ratelimit:login',
);
