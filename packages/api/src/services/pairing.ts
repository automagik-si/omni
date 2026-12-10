/**
 * Install pairing service (RFC-0008, issue #1916).
 *
 * Keeps at most one OAuth device-code pairing per Omni install in the dedicated
 * singleton `install_pairing` table and hands out short-lived RFC 8707 bearer
 * tokens for OpenAI-compatible media processing.
 *
 * Concurrency & rotation invariants:
 * - Single-use refresh tokens have zero reuse grace: sending an already-used
 *   refresh token revokes the entire grant.
 * - Every DB read/write of `install_pairing` runs inside a transaction holding
 *   `pg_advisory_xact_lock(hashtext('omni:install-pairing'))`, so concurrent
 *   processes serialize refreshes and device-code polls.
 * - Within one process, a still-valid access token (>30 s left) is served from
 *   memory without taking the DB lock, and concurrent callers share one
 *   in-flight refresh promise.
 * - Every call to the authorization server uses a 10 s timeout.
 * - Tokens and device codes never appear in logs, errors, or status responses.
 */

import { createLogger } from '@omni/core';
import type { Database, InstallPairing } from '@omni/db';
import { installPairing } from '@omni/db';
import type { OpenAICompatibleConfig, OpenAICompatibleMediaCapability } from '@omni/media-processing';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

const log = createLogger('services:pairing');

const SINGLETON_ID = 'default';
/**
 * Stored status of an install whose grant the authorization server refused (`invalid_grant`).
 * Reported as unpaired; kept apart from an admin's unpair so media does not quietly move to
 * other vendors (#1935). `start()` and `unpair()` replace it.
 */
const REVOKED_STATUS = 'revoked';

/** Fixed reason media and STT fail with while the install's pairing stays revoked. */
export const PAIRING_REVOKED_MESSAGE = 'Install pairing was revoked by the authorization server; pair again or unpair';
const PAIRING_LOCK_KEY = 'omni:install-pairing';
const DEFAULT_CLIENT_ID = 'omni-device';
const PAIRING_SCOPE = 'openid profile offline_access';
const DEVICE_CODE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const ACCESS_TOKEN_LEEWAY_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const SLOW_DOWN_INCREMENT_SECONDS = 5;
const REFRESH_SAVE_MAX_RETRIES = 3;
const REFRESH_SAVE_BASE_DELAY_MS = 25;
/** Upper bound for server-supplied `expires_in` values (30 days) so `Date` never overflows. */
const MAX_EXPIRES_IN_SECONDS = 30 * 24 * 60 * 60;

/**
 * Standard OAuth 2.0 / Device Flow error codes (RFC 6749, RFC 8628, RFC 8707)
 * permitted in PairingServiceError messages. Any other upstream `error` string
 * is omitted so authorization-server free text never enters error responses.
 */
const ALLOWED_OAUTH_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_client',
  'invalid_grant',
  'unauthorized_client',
  'unsupported_grant_type',
  'invalid_scope',
  'invalid_target',
  'authorization_pending',
  'slow_down',
  'access_denied',
  'expired_token',
]);

function formatOAuthErrorSuffix(code: string | undefined): string {
  return code && ALLOWED_OAUTH_ERROR_CODES.has(code) ? ` (${code})` : '';
}

function clampExpiresInSeconds(rawSeconds: number): number {
  return Math.min(rawSeconds, MAX_EXPIRES_IN_SECONDS);
}

const DiscoveryMetadataSchema = z.object({
  issuer: z.string().min(1),
  device_authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  revocation_endpoint: z.string().url(),
});

const DeviceAuthorizationResponseSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().url(),
  verification_uri_complete: z.string().url().optional(),
  expires_in: z.number().finite().positive(),
  interval: z.number().finite().positive().optional(),
});

const PositiveNumberSchema = z.preprocess((value) => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return Number.NaN;
    return Number(trimmed);
  }
  return value;
}, z.number().finite().positive());

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: PositiveNumberSchema,
  id_token: z.string().min(1).optional().catch(undefined),
  grant_id: z.string().trim().min(1).max(255).optional().catch(undefined),
});

export class PairingServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairingServiceError';
  }
}

function readErrorCode(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('code' in value)) return undefined;
  const code = (value as { code?: unknown }).code;
  if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,32}$/.test(code)) {
    return code;
  }
  return undefined;
}

function extractSafeErrorMeta(error: unknown): { errorName: string; errorCode?: string } {
  const errorName =
    error instanceof Error && typeof error.name === 'string' && error.name.length > 0 && error.name.length <= 64
      ? error.name
      : 'UnknownError';
  const rawCode = readErrorCode(error) ?? readErrorCode(error instanceof Error ? error.cause : undefined);
  return rawCode ? { errorName, errorCode: rawCode } : { errorName };
}

const OAuthErrorSchema = z.object({
  error: z.string().min(1),
  error_description: z.string().optional(),
});

export interface PairingSettingsReader {
  getSecret(key: string, envFallback?: string): Promise<string | null | undefined>;
  getString(key: string, envFallback?: string, defaultValue?: string): Promise<string | null | undefined>;
}

export interface PairingDiscoveryMetadata {
  issuer: string;
  deviceAuthorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
}

export interface PairingStartResult {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  expiresAt: string;
  expiresIn: number;
  interval: number;
}

export interface PairingPollResult {
  status: 'unpaired' | 'pending' | 'slow_down' | 'paired' | 'denied' | 'expired';
  interval?: number;
  retryAfterMs?: number;
  accountName?: string | null;
  grantId?: string | null;
  pairedAt?: string | null;
}

export interface PairingStatus {
  status: 'unpaired' | 'pending' | 'paired';
  issuerUrl: string | null;
  clientId: string | null;
  resource: string | null;
  accountName: string | null;
  grantId: string | null;
  pairedAt: string | null;
  lastRefreshAt: string | null;
  accessTokenExpiresAt: string | null;
  pending: {
    userCode: string;
    verificationUri: string;
    verificationUriComplete: string | null;
    expiresAt: string;
    interval: number;
  } | null;
}

export interface PairingUnpairResult {
  unpaired: boolean;
  revoked: boolean;
}

export interface PairingServiceOptions {
  /** Clock override for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
  /** Outbound authorization server timeout in ms. Defaults to 10_000 (10 s). */
  requestTimeoutMs?: number;
}

interface CachedAccessToken {
  accessToken: string;
  expiresAtMs: number;
  resource: string | null;
}

interface PendingRotatedCredentials {
  consumedRefreshToken: string;
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  resource: string;
  grantId: string | null;
  accountName: string | null;
  lastRefreshAt: Date;
}

interface InFlightRefresh {
  resource: string | null;
  promise: Promise<string | null>;
}

type RefreshOutcome =
  | { kind: 'unpaired'; clearPendingRotation?: boolean }
  | { kind: 'revoked'; clearPendingRotation?: boolean }
  | {
      kind: 'token';
      accessToken: string;
      expiresAtMs: number;
      resource: string | null;
      clearPendingRotation?: boolean;
    }
  | { kind: 'flushed-needs-refresh' };

type PollTxOutcome = {
  result: PairingPollResult;
  cached?: CachedAccessToken;
  clearCache?: boolean;
};

function parseHttpUrl(raw: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PairingServiceError(`Invalid ${label}: must be an http(s) URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new PairingServiceError(`Invalid ${label}: protocol must be http or https`);
  }
  return parsed;
}

function assertSameOrigin(endpoint: string, endpointName: string, issuerOrigin: string): void {
  const parsed = parseHttpUrl(endpoint, endpointName);
  if (parsed.origin !== issuerOrigin) {
    throw new PairingServiceError(`OIDC discovery ${endpointName} must be on issuer origin "${issuerOrigin}"`);
  }
}

/**
 * Display-only extraction of `name` from an unverified JWT `id_token` payload.
 * Never throws; returns `null` when absent or malformed.
 */
function safeExtractAccountName(idToken: string | undefined): string | null {
  if (!idToken) return null;
  try {
    const parts = idToken.split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(decoded) as Record<string, unknown>;
    if (typeof payload.name !== 'string') return null;
    const trimmed = payload.name.trim();
    return trimmed.length > 0 ? trimmed.slice(0, 255) : null;
  } catch {
    return null;
  }
}

async function safeParseOAuthError(response: Response): Promise<{ error: string; errorDescription?: string } | null> {
  try {
    const body = (await response.json()) as unknown;
    const parsed = OAuthErrorSchema.safeParse(body);
    if (!parsed.success) return null;
    return {
      error: parsed.data.error,
      errorDescription: parsed.data.error_description?.slice(0, 200),
    };
  } catch {
    return null;
  }
}

function formatTimeoutOrNetworkError(error: unknown, operation: string): Error {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new PairingServiceError(`Pairing ${operation} timed out`);
  }
  if (error instanceof Error && error.message.toLowerCase().includes('timed out')) {
    return new PairingServiceError(`Pairing ${operation} timed out`);
  }
  return new PairingServiceError(`Pairing ${operation} failed due to a network error`);
}

function isTokenStillFresh(expiresAtMs: number, nowMs: number): boolean {
  return expiresAtMs - nowMs > ACCESS_TOKEN_LEEWAY_MS;
}

function resourceMatches(stored: string | null, requested: string | null): boolean {
  return !requested || !stored || stored === requested;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class PairingService {
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private cachedToken: CachedAccessToken | null = null;
  private inFlightRefresh: InFlightRefresh | null = null;
  private pendingRotatedCredentials: PendingRotatedCredentials | null = null;
  private cacheGeneration = 0;

  constructor(
    private readonly db: Database,
    private readonly settings: PairingSettingsReader,
    options: PairingServiceOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /**
   * Single outbound transport for all authorization-server calls (discovery,
   * device authorization, token poll/refresh, revocation) with a 10 s timeout.
   */
  private async fetchAuthServer(url: string, init: RequestInit, operation: string): Promise<Response> {
    try {
      return await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      throw formatTimeoutOrNetworkError(error, operation);
    }
  }

  private async withPairingLock<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${PAIRING_LOCK_KEY}))`);
        return fn(tx as unknown as Database);
      });
    } catch (error) {
      if (error instanceof PairingServiceError) {
        throw error;
      }
      log.error('Pairing state update failed', extractSafeErrorMeta(error));
      throw new PairingServiceError('Pairing state update failed');
    }
  }

  private async readSingletonRow(tx: Database): Promise<InstallPairing | null> {
    const [row] = await tx.select().from(installPairing).where(eq(installPairing.id, SINGLETON_ID)).limit(1);
    return row ?? null;
  }

  private async resolveIssuerUrl(override?: string): Promise<string> {
    const raw = (override ?? (await this.settings.getString('pairing.issuer_url', 'OMNI_PAIRING_ISSUER_URL')))?.trim();
    if (!raw) {
      throw new PairingServiceError(
        'Pairing issuer URL is not configured (set pairing.issuer_url or OMNI_PAIRING_ISSUER_URL)',
      );
    }
    parseHttpUrl(raw, 'pairing.issuer_url');
    return raw;
  }

  private async resolveClientId(): Promise<string> {
    const raw = (
      await this.settings.getString('pairing.client_id', 'OMNI_PAIRING_CLIENT_ID', DEFAULT_CLIENT_ID)
    )?.trim();
    return raw || DEFAULT_CLIENT_ID;
  }

  private async resolveResourceOptional(): Promise<string | null> {
    const explicit = (await this.settings.getString('pairing.resource', 'OMNI_PAIRING_RESOURCE'))?.trim();
    if (explicit) {
      return explicit;
    }
    const mediaBaseUrl = (
      await this.settings.getString('openai_compatible.base_url', 'OPENAI_COMPATIBLE_BASE_URL')
    )?.trim();
    if (!mediaBaseUrl) {
      return null;
    }
    return parseHttpUrl(mediaBaseUrl, 'openai_compatible.base_url').origin;
  }

  private async resolveRequiredResource(): Promise<string> {
    const resource = await this.resolveResourceOptional();
    if (!resource) {
      throw new PairingServiceError(
        'Pairing resource is not configured (set pairing.resource or openai_compatible.base_url)',
      );
    }
    return resource;
  }

  /**
   * Fetch and validate `<issuer>/.well-known/openid-configuration`.
   * Refuses if `issuer` does not equal the setting exactly or if any required
   * endpoint is not on the issuer's origin.
   */
  async discover(issuerUrlOverride?: string): Promise<PairingDiscoveryMetadata> {
    const issuerUrl = await this.resolveIssuerUrl(issuerUrlOverride);
    const parsedIssuer = parseHttpUrl(issuerUrl, 'pairing.issuer_url');
    const discoveryUrl = `${issuerUrl.replace(/\/+$/, '')}/.well-known/openid-configuration`;

    const response = await this.fetchAuthServer(
      discoveryUrl,
      { method: 'GET', headers: { Accept: 'application/json' } },
      'discovery',
    );
    if (!response.ok) {
      throw new PairingServiceError(`OIDC discovery failed with HTTP ${response.status}`);
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      throw new PairingServiceError('OIDC discovery returned invalid JSON');
    }

    const parsed = DiscoveryMetadataSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new PairingServiceError('OIDC discovery document is missing required device-flow endpoints');
    }

    if (parsed.data.issuer !== issuerUrl) {
      throw new PairingServiceError('OIDC discovery issuer does not match configured issuer URL');
    }

    assertSameOrigin(parsed.data.device_authorization_endpoint, 'device_authorization_endpoint', parsedIssuer.origin);
    assertSameOrigin(parsed.data.token_endpoint, 'token_endpoint', parsedIssuer.origin);
    assertSameOrigin(parsed.data.revocation_endpoint, 'revocation_endpoint', parsedIssuer.origin);

    return {
      issuer: parsed.data.issuer,
      deviceAuthorizationEndpoint: parsed.data.device_authorization_endpoint,
      tokenEndpoint: parsed.data.token_endpoint,
      revocationEndpoint: parsed.data.revocation_endpoint,
    };
  }

  /**
   * Start an RFC 8628 device authorization flow and persist pending state under
   * the install-pairing advisory lock.
   */
  async start(): Promise<PairingStartResult> {
    const issuerUrl = await this.resolveIssuerUrl();
    const clientId = await this.resolveClientId();
    const resource = await this.resolveRequiredResource();
    const metadata = await this.discover(issuerUrl);

    const body = new URLSearchParams();
    body.set('client_id', clientId);
    body.set('scope', PAIRING_SCOPE);
    body.set('resource', resource);

    const started = await this.withPairingLock(async (tx) => {
      const response = await this.fetchAuthServer(
        metadata.deviceAuthorizationEndpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: body.toString(),
        },
        'device authorization',
      );

      if (!response.ok) {
        const oauthError = await safeParseOAuthError(response);
        const suffix = formatOAuthErrorSuffix(oauthError?.error);
        throw new PairingServiceError(`Device authorization start failed with HTTP ${response.status}${suffix}`);
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        throw new PairingServiceError('Device authorization start returned invalid JSON');
      }

      const parsed = DeviceAuthorizationResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        throw new PairingServiceError('Device authorization response is missing required fields');
      }

      const nowMs = this.now();
      const nowDate = new Date(nowMs);
      const expiresIn = Math.max(1, Math.floor(clampExpiresInSeconds(parsed.data.expires_in)));
      const deviceExpiresAt = new Date(nowMs + expiresIn * 1000);
      const interval = Math.max(1, Math.ceil(parsed.data.interval ?? DEFAULT_POLL_INTERVAL_SECONDS));

      const values = {
        id: SINGLETON_ID,
        status: 'pending',
        issuerUrl: metadata.issuer,
        clientId,
        resource,
        deviceAuthorizationEndpoint: metadata.deviceAuthorizationEndpoint,
        tokenEndpoint: metadata.tokenEndpoint,
        revocationEndpoint: metadata.revocationEndpoint,
        deviceCode: parsed.data.device_code,
        userCode: parsed.data.user_code,
        verificationUri: parsed.data.verification_uri,
        verificationUriComplete: parsed.data.verification_uri_complete ?? null,
        deviceExpiresAt,
        pollIntervalSeconds: interval,
        lastPollAt: null,
        grantId: null,
        accountName: null,
        accessToken: null,
        accessTokenExpiresAt: null,
        refreshToken: null,
        pairedAt: null,
        lastRefreshAt: null,
        updatedAt: nowDate,
      };

      await tx
        .insert(installPairing)
        .values({ ...values, createdAt: nowDate })
        .onConflictDoUpdate({
          target: installPairing.id,
          set: values,
        });

      return {
        userCode: parsed.data.user_code,
        verificationUri: parsed.data.verification_uri,
        verificationUriComplete: parsed.data.verification_uri_complete ?? null,
        expiresAt: deviceExpiresAt.toISOString(),
        expiresIn,
        interval,
      };
    });

    this.cacheGeneration += 1;
    this.cachedToken = null;
    this.pendingRotatedCredentials = null;
    log.info('Started install device pairing', { issuerUrl: metadata.issuer, interval: started.interval });
    return started;
  }

  /**
   * Poll the authorization server for an in-progress device authorization under
   * the advisory lock, at most once per configured `interval`.
   */
  async poll(): Promise<PairingPollResult> {
    const generation = this.cacheGeneration;
    const outcome = await this.withPairingLock(async (tx): Promise<PollTxOutcome> => {
      const row = await this.readSingletonRow(tx);
      if (!row || row.status === 'unpaired' || row.status === REVOKED_STATUS) {
        return { result: { status: 'unpaired' }, clearCache: true };
      }
      if (row.status === 'paired') {
        return {
          result: {
            status: 'paired',
            accountName: row.accountName,
            grantId: row.grantId,
            pairedAt: row.pairedAt?.toISOString() ?? null,
          },
        };
      }
      return this.pollPendingRow(tx, row);
    });

    if (outcome.clearCache) {
      this.cachedToken = null;
      this.pendingRotatedCredentials = null;
    } else if (outcome.cached && this.cacheGeneration === generation) {
      this.cachedToken = outcome.cached;
      this.pendingRotatedCredentials = null;
    }
    return outcome.result;
  }

  private async pollPendingRow(tx: Database, row: InstallPairing): Promise<PollTxOutcome> {
    const nowMs = this.now();
    if (!row.deviceCode || !row.tokenEndpoint || !row.clientId) {
      await tx.delete(installPairing).where(eq(installPairing.id, SINGLETON_ID));
      return { result: { status: 'expired' }, clearCache: true };
    }

    if (row.deviceExpiresAt && nowMs >= row.deviceExpiresAt.getTime()) {
      await tx.delete(installPairing).where(eq(installPairing.id, SINGLETON_ID));
      return { result: { status: 'expired' }, clearCache: true };
    }

    const intervalSeconds = Math.max(1, row.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS);
    if (row.lastPollAt) {
      const elapsedMs = nowMs - row.lastPollAt.getTime();
      const intervalMs = intervalSeconds * 1000;
      if (elapsedMs < intervalMs) {
        return {
          result: {
            status: 'pending',
            interval: intervalSeconds,
            retryAfterMs: intervalMs - elapsedMs,
          },
        };
      }
    }

    const body = new URLSearchParams();
    body.set('client_id', row.clientId);
    body.set('grant_type', DEVICE_CODE_GRANT_TYPE);
    body.set('device_code', row.deviceCode);

    const response = await this.fetchAuthServer(
      row.tokenEndpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      },
      'device poll',
    );

    if (!response.ok) {
      return this.handlePollErrorResponse(tx, response, intervalSeconds);
    }

    return this.persistApprovedDeviceTokens(tx, row, response);
  }

  private async handlePollErrorResponse(
    tx: Database,
    response: Response,
    intervalSeconds: number,
  ): Promise<PollTxOutcome> {
    const oauthError = await safeParseOAuthError(response);
    const code = oauthError?.error;
    const pollAt = new Date(this.now());

    if (code === 'authorization_pending') {
      await tx
        .update(installPairing)
        .set({ lastPollAt: pollAt, updatedAt: pollAt })
        .where(eq(installPairing.id, SINGLETON_ID));
      return { result: { status: 'pending', interval: intervalSeconds } };
    }

    if (code === 'slow_down') {
      const nextInterval = intervalSeconds + SLOW_DOWN_INCREMENT_SECONDS;
      await tx
        .update(installPairing)
        .set({ pollIntervalSeconds: nextInterval, lastPollAt: pollAt, updatedAt: pollAt })
        .where(eq(installPairing.id, SINGLETON_ID));
      return { result: { status: 'slow_down', interval: nextInterval } };
    }

    if (code === 'access_denied') {
      await tx.delete(installPairing).where(eq(installPairing.id, SINGLETON_ID));
      return { result: { status: 'denied' }, clearCache: true };
    }

    if (code === 'expired_token') {
      await tx.delete(installPairing).where(eq(installPairing.id, SINGLETON_ID));
      return { result: { status: 'expired' }, clearCache: true };
    }

    const suffix = formatOAuthErrorSuffix(code);
    throw new PairingServiceError(`Device authorization poll failed with HTTP ${response.status}${suffix}`);
  }

  private async persistApprovedDeviceTokens(
    tx: Database,
    row: InstallPairing,
    response: Response,
  ): Promise<PollTxOutcome> {
    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      throw new PairingServiceError('Device authorization poll returned invalid JSON');
    }

    const parsed = TokenResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new PairingServiceError('Device authorization token response is missing required token fields');
    }

    const tokenData = parsed.data;
    const accountName = safeExtractAccountName(tokenData.id_token);
    const approvedMs = this.now();
    const approvedAt = new Date(approvedMs);
    const expiresInSeconds = clampExpiresInSeconds(tokenData.expires_in);
    const accessTokenExpiresAt = new Date(approvedMs + expiresInSeconds * 1000);

    await tx
      .update(installPairing)
      .set({
        status: 'paired',
        deviceCode: null,
        userCode: null,
        verificationUri: null,
        verificationUriComplete: null,
        deviceExpiresAt: null,
        pollIntervalSeconds: null,
        lastPollAt: null,
        grantId: tokenData.grant_id ?? null,
        accountName,
        accessToken: tokenData.access_token,
        accessTokenExpiresAt,
        refreshToken: tokenData.refresh_token,
        pairedAt: approvedAt,
        lastRefreshAt: approvedAt,
        updatedAt: approvedAt,
      })
      .where(eq(installPairing.id, SINGLETON_ID));

    log.info('Install pairing approved', { grantId: tokenData.grant_id ?? null });
    return {
      result: {
        status: 'paired',
        accountName,
        grantId: tokenData.grant_id ?? null,
        pairedAt: approvedAt.toISOString(),
      },
      cached: {
        accessToken: tokenData.access_token,
        expiresAtMs: accessTokenExpiresAt.getTime(),
        resource: row.resource ?? null,
      },
    };
  }

  /**
   * Return a valid short-lived bearer access token for the paired install, or
   * `null` when the install is not paired (or was just revoked via `invalid_grant`).
   *
   * Serves fresh tokens (>30 s left) from memory without locking; otherwise
   * deduplicates in-process callers and acquires `pg_advisory_xact_lock` so
   * single-use refresh tokens are rotated strictly once across processes.
   */
  async getAccessToken(options?: { resource?: string }): Promise<string | null> {
    const requestedResource = options?.resource?.trim() || (await this.resolveResourceOptional());

    while (true) {
      if (
        !this.pendingRotatedCredentials &&
        this.cachedToken &&
        isTokenStillFresh(this.cachedToken.expiresAtMs, this.now()) &&
        resourceMatches(this.cachedToken.resource, requestedResource)
      ) {
        return this.cachedToken.accessToken;
      }

      const current = this.inFlightRefresh;
      if (current) {
        if (current.resource === requestedResource) {
          return current.promise;
        }
        // Different resource: wait for the current refresh to finish, then repeat
        // the locked lookup for our own resource so refreshes stay serialized.
        await current.promise.catch(() => undefined);
        continue;
      }

      const generation = this.cacheGeneration;
      const promise = this.refreshUnderLock(requestedResource, generation).finally(() => {
        if (this.inFlightRefresh?.promise === promise) {
          this.inFlightRefresh = null;
        }
      });
      this.inFlightRefresh = { resource: requestedResource, promise };
      return promise;
    }
  }

  private async persistRotatedCredentials(tx: Database, credentials: PendingRotatedCredentials): Promise<void> {
    const writeUpdate = async (handle: Database): Promise<void> => {
      await handle
        .update(installPairing)
        .set({
          accessToken: credentials.accessToken,
          accessTokenExpiresAt: credentials.accessTokenExpiresAt,
          refreshToken: credentials.refreshToken,
          resource: credentials.resource,
          grantId: credentials.grantId,
          accountName: credentials.accountName,
          lastRefreshAt: credentials.lastRefreshAt,
          updatedAt: credentials.lastRefreshAt,
        })
        .where(eq(installPairing.id, SINGLETON_ID));
    };

    let lastError: unknown;
    for (let attempt = 0; attempt <= REFRESH_SAVE_MAX_RETRIES; attempt += 1) {
      try {
        if (typeof tx.transaction === 'function') {
          await tx.transaction(async (sp) => writeUpdate(sp as unknown as Database));
        } else {
          await writeUpdate(tx);
        }
        return;
      } catch (error) {
        lastError = error;
        if (attempt < REFRESH_SAVE_MAX_RETRIES) {
          log.warn('Retrying pairing token persistence after database write failure', {
            attempt: attempt + 1,
            maxRetries: REFRESH_SAVE_MAX_RETRIES,
            ...extractSafeErrorMeta(error),
          });
          await sleepMs(REFRESH_SAVE_BASE_DELAY_MS * 2 ** attempt);
        }
      }
    }
    throw lastError;
  }

  private async refreshLockedTx(tx: Database, requestedResource: string | null): Promise<RefreshOutcome> {
    const row = await this.readSingletonRow(tx);
    if (!row || row.status !== 'paired' || !row.refreshToken || !row.tokenEndpoint || !row.clientId) {
      return { kind: 'unpaired', clearPendingRotation: true };
    }

    const effectiveResource = requestedResource ?? row.resource ?? null;
    const pending = this.pendingRotatedCredentials;
    if (pending && row.refreshToken === pending.consumedRefreshToken) {
      return this.flushPendingRotation(tx, pending, effectiveResource);
    }

    if (
      row.accessToken &&
      row.accessTokenExpiresAt &&
      isTokenStillFresh(row.accessTokenExpiresAt.getTime(), this.now()) &&
      resourceMatches(row.resource, effectiveResource)
    ) {
      return {
        kind: 'token',
        accessToken: row.accessToken,
        expiresAtMs: row.accessTokenExpiresAt.getTime(),
        resource: row.resource ?? effectiveResource,
        clearPendingRotation: Boolean(pending),
      };
    }

    if (!effectiveResource) {
      throw new PairingServiceError(
        'Pairing resource is not configured (set pairing.resource or openai_compatible.base_url)',
      );
    }

    return this.exchangeRefreshToken(tx, row, effectiveResource);
  }

  private async flushPendingRotation(
    tx: Database,
    pending: PendingRotatedCredentials,
    effectiveResource: string | null,
  ): Promise<RefreshOutcome> {
    await this.persistRotatedCredentials(tx, pending);
    if (
      isTokenStillFresh(pending.accessTokenExpiresAt.getTime(), this.now()) &&
      resourceMatches(pending.resource, effectiveResource)
    ) {
      return {
        kind: 'token',
        accessToken: pending.accessToken,
        expiresAtMs: pending.accessTokenExpiresAt.getTime(),
        resource: pending.resource,
        clearPendingRotation: true,
      };
    }
    return { kind: 'flushed-needs-refresh' };
  }

  private async refreshUnderLock(requestedResource: string | null, generation: number): Promise<string | null> {
    while (true) {
      const pendingBeforeTx = this.pendingRotatedCredentials;
      const outcome = await this.withPairingLock((tx) => this.refreshLockedTx(tx, requestedResource));

      if (outcome.kind === 'flushed-needs-refresh') {
        if (this.pendingRotatedCredentials === pendingBeforeTx) {
          this.pendingRotatedCredentials = null;
        }
        continue;
      }

      if (outcome.clearPendingRotation) {
        this.pendingRotatedCredentials = null;
      }

      if (outcome.kind === 'unpaired' || outcome.kind === 'revoked') {
        this.cachedToken = null;
        return null;
      }

      if (outcome.expiresAtMs <= this.now()) {
        this.cachedToken = null;
        throw new PairingServiceError('Pairing access token expired before commit completed; retry token refresh');
      }

      if (this.cacheGeneration === generation) {
        this.cachedToken = {
          accessToken: outcome.accessToken,
          expiresAtMs: outcome.expiresAtMs,
          resource: outcome.resource,
        };
      }
      return outcome.accessToken;
    }
  }

  private async exchangeRefreshToken(
    tx: Database,
    row: InstallPairing,
    effectiveResource: string,
  ): Promise<RefreshOutcome> {
    const body = new URLSearchParams();
    body.set('client_id', row.clientId ?? DEFAULT_CLIENT_ID);
    body.set('grant_type', 'refresh_token');
    body.set('refresh_token', row.refreshToken ?? '');
    body.set('resource', effectiveResource);

    const response = await this.fetchAuthServer(
      row.tokenEndpoint ?? '',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      },
      'token refresh',
    );

    if (!response.ok) {
      const oauthError = await safeParseOAuthError(response);
      if (oauthError?.error === 'invalid_grant') {
        await this.markRevoked(tx);
        log.warn('Install pairing revoked by authorization server (invalid_grant); marked revoked');
        return { kind: 'revoked', clearPendingRotation: true };
      }
      const suffix = formatOAuthErrorSuffix(oauthError?.error);
      throw new PairingServiceError(`Pairing token refresh failed with HTTP ${response.status}${suffix}`);
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch {
      throw new PairingServiceError('Pairing token refresh returned invalid JSON');
    }

    const parsed = TokenResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new PairingServiceError('Pairing token refresh response is missing required token fields');
    }

    // Nothing between reading the validated token answer and retaining/writing
    // the rotated refresh token may throw (zero reuse grace).
    const tokenData = parsed.data;
    const refreshMs = this.now();
    const refreshedAt = new Date(refreshMs);
    const expiresInSeconds = clampExpiresInSeconds(tokenData.expires_in);
    const expiresAt = new Date(refreshMs + expiresInSeconds * 1000);
    const nextAccountName = tokenData.id_token ? safeExtractAccountName(tokenData.id_token) : row.accountName;

    const rotated: PendingRotatedCredentials = {
      consumedRefreshToken: row.refreshToken ?? '',
      accessToken: tokenData.access_token,
      accessTokenExpiresAt: expiresAt,
      refreshToken: tokenData.refresh_token,
      resource: effectiveResource,
      grantId: tokenData.grant_id ?? row.grantId,
      accountName: nextAccountName ?? row.accountName,
      lastRefreshAt: refreshedAt,
    };

    this.cachedToken = null;
    this.pendingRotatedCredentials = rotated;

    await this.persistRotatedCredentials(tx, rotated);

    return {
      kind: 'token',
      accessToken: rotated.accessToken,
      expiresAtMs: rotated.accessTokenExpiresAt.getTime(),
      resource: rotated.resource,
      clearPendingRotation: true,
    };
  }

  /**
   * Keep the row as a revoked marker with every token and device code cleared, so readers can
   * tell a grant the authorization server refused from an admin's unpair (which deletes it).
   */
  private async markRevoked(tx: Database): Promise<void> {
    await tx
      .update(installPairing)
      .set({
        status: REVOKED_STATUS,
        accessToken: null,
        accessTokenExpiresAt: null,
        refreshToken: null,
        deviceCode: null,
        userCode: null,
        verificationUri: null,
        verificationUriComplete: null,
        deviceExpiresAt: null,
        updatedAt: new Date(this.now()),
      })
      .where(eq(installPairing.id, SINGLETON_ID));
  }

  /**
   * True while the authorization server's revocation of this install's grant stands: not after
   * an admin unpair, a new `start()`, or for an install that was never paired. Reads no token.
   */
  async isRevoked(): Promise<boolean> {
    const row = await this.readSingletonRow(this.db);
    return row?.status === REVOKED_STATUS;
  }

  /**
   * Read the current install pairing status without returning any tokens or
   * device codes.
   */
  async status(): Promise<PairingStatus> {
    return this.withPairingLock(async (tx) => {
      const row = await this.readSingletonRow(tx);
      if (!row || row.status === 'unpaired' || row.status === REVOKED_STATUS) {
        return emptyPairingStatus();
      }

      if (row.status === 'pending') {
        if (!row.deviceExpiresAt || this.now() >= row.deviceExpiresAt.getTime()) {
          await tx.delete(installPairing).where(eq(installPairing.id, SINGLETON_ID));
          return emptyPairingStatus();
        }
        return {
          status: 'pending',
          issuerUrl: row.issuerUrl,
          clientId: row.clientId,
          resource: row.resource,
          accountName: null,
          grantId: null,
          pairedAt: null,
          lastRefreshAt: null,
          accessTokenExpiresAt: null,
          pending:
            row.userCode && row.verificationUri
              ? {
                  userCode: row.userCode,
                  verificationUri: row.verificationUri,
                  verificationUriComplete: row.verificationUriComplete,
                  expiresAt: row.deviceExpiresAt.toISOString(),
                  interval: row.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS,
                }
              : null,
        };
      }

      return {
        status: 'paired',
        issuerUrl: row.issuerUrl,
        clientId: row.clientId,
        resource: row.resource,
        accountName: row.accountName,
        grantId: row.grantId,
        pairedAt: row.pairedAt?.toISOString() ?? null,
        lastRefreshAt: row.lastRefreshAt?.toISOString() ?? null,
        accessTokenExpiresAt: row.accessTokenExpiresAt?.toISOString() ?? null,
        pending: null,
      };
    });
  }

  /**
   * Clear local pairing state under the lock and call the revocation endpoint
   * once on a best-effort basis (revocation errors still leave the install unpaired).
   */
  async unpair(): Promise<PairingUnpairResult> {
    this.cacheGeneration += 1;
    this.cachedToken = null;

    const removed = await this.withPairingLock(async (tx) => {
      const row = await this.readSingletonRow(tx);
      if (!row) {
        return null;
      }
      await tx.delete(installPairing).where(eq(installPairing.id, SINGLETON_ID));
      const pending = this.pendingRotatedCredentials;
      const refreshTokenToRevoke =
        pending && row.refreshToken === pending.consumedRefreshToken ? pending.refreshToken : row.refreshToken;
      return {
        revocationEndpoint: row.revocationEndpoint,
        refreshToken: refreshTokenToRevoke,
        clientId: row.clientId,
      };
    });

    this.cacheGeneration += 1;
    this.cachedToken = null;
    this.pendingRotatedCredentials = null;

    if (!removed?.revocationEndpoint || !removed.refreshToken || !removed.clientId) {
      return { unpaired: true, revoked: false };
    }

    const body = new URLSearchParams();
    body.set('token', removed.refreshToken);
    body.set('client_id', removed.clientId);

    try {
      const response = await this.fetchAuthServer(
        removed.revocationEndpoint,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: body.toString(),
        },
        'token revocation',
      );
      if (!response.ok) {
        log.warn('Best-effort pairing revocation returned non-OK status', { status: response.status });
        return { unpaired: true, revoked: false };
      }
      return { unpaired: true, revoked: true };
    } catch (error) {
      log.warn('Best-effort pairing revocation failed', {
        error: error instanceof Error ? error.message : 'network error',
      });
      return { unpaired: true, revoked: false };
    }
  }
}

function emptyPairingStatus(): PairingStatus {
  return {
    status: 'unpaired',
    issuerUrl: null,
    clientId: null,
    resource: null,
    accountName: null,
    grantId: null,
    pairedAt: null,
    lastRefreshAt: null,
    accessTokenExpiresAt: null,
    pending: null,
  };
}

/**
 * Resolve OpenAI-compatible media settings and credential per message.
 *
 * Precedence:
 * 1. Static `openai_compatible.api_key` (DB or `OPENAI_COMPATIBLE_API_KEY`) always wins.
 * 2. When static key is unset and the install is paired, fetch a short-lived
 *    bearer from `PairingService`.
 * 3. Otherwise return `apiKey: undefined` so unpaired installs keep existing behavior.
 *
 * An install whose grant the authorization server revoked gets no bearer and throws
 * `PAIRING_REVOKED_MESSAGE` instead, so media fails rather than going to other vendors (#1935).
 * An admin unpair, or no pairing at all, keeps 3.
 */
export async function resolveOpenAICompatibleMediaConfig(
  settings: PairingSettingsReader,
  pairing: (Pick<PairingService, 'getAccessToken'> & Partial<Pick<PairingService, 'isRevoked'>>) | undefined,
  capability?: OpenAICompatibleMediaCapability,
): Promise<OpenAICompatibleConfig> {
  const [baseUrl, staticApiKey, sttModel, visionModel, explicitPairingResource] = await Promise.all([
    settings.getString('openai_compatible.base_url', 'OPENAI_COMPATIBLE_BASE_URL'),
    settings.getSecret('openai_compatible.api_key', 'OPENAI_COMPATIBLE_API_KEY'),
    settings.getString('stt.openai_compatible.model', 'OPENAI_COMPATIBLE_STT_MODEL'),
    settings.getString('media.openai_compatible.vision_model', 'OPENAI_COMPATIBLE_VISION_MODEL'),
    settings.getString('pairing.resource', 'OMNI_PAIRING_RESOURCE'),
  ]);

  const trimmedBaseUrl = baseUrl?.trim() || undefined;
  const trimmedStaticKey = staticApiKey?.trim() || undefined;
  const trimmedSttModel = sttModel?.trim() || undefined;
  const trimmedVisionModel = visionModel?.trim() || undefined;
  const trimmedExplicitResource = explicitPairingResource?.trim() || undefined;

  if (trimmedStaticKey) {
    return {
      baseUrl: trimmedBaseUrl,
      apiKey: trimmedStaticKey,
      sttModel: trimmedSttModel,
      visionModel: trimmedVisionModel,
    };
  }

  const needsBearer = Boolean(trimmedBaseUrl) && (capability === 'image' ? Boolean(trimmedVisionModel) : true);

  let bearerToken: string | undefined;
  if (needsBearer && pairing && trimmedBaseUrl) {
    const resource = trimmedExplicitResource ?? parseHttpUrl(trimmedBaseUrl, 'openai_compatible.base_url').origin;
    bearerToken = (await pairing.getAccessToken({ resource })) ?? undefined;
    if (!bearerToken && (await pairing.isRevoked?.())) {
      throw new PairingServiceError(PAIRING_REVOKED_MESSAGE);
    }
  }

  return {
    baseUrl: trimmedBaseUrl,
    apiKey: bearerToken,
    sttModel: trimmedSttModel,
    visionModel: trimmedVisionModel,
  };
}
