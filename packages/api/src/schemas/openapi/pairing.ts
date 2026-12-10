/**
 * OpenAPI schemas for install pairing (RFC-0008, issue #1916).
 *
 * Exposes RFC 8628 device-code pairing status, start, poll, and unpair to
 * unlocked global settings administrators. No response schema carries any
 * access token, refresh token, ID token, or device code.
 */

import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from '../../lib/zod-openapi';
import { ErrorSchema } from './common';

const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorSchema } },
});

const okResponse = (schema: z.ZodTypeAny, description: string) => ({
  description,
  content: { 'application/json': { schema: z.object({ data: schema }) } },
});

export const PairingStartResponseSchema = z
  .object({
    user_code: z.string().min(1).openapi({ description: 'Short user code to approve in the authorization server UI' }),
    verification_uri: z.string().url().openapi({ description: 'Base verification URL where the user code is entered' }),
    verification_uri_complete: z
      .string()
      .url()
      .nullable()
      .openapi({ description: 'Verification URL with user_code pre-filled, when supplied by the server' }),
    expires_in: z.number().int().positive().openapi({ description: 'Device code lifetime in seconds' }),
    interval: z.number().int().positive().openapi({ description: 'Minimum poll interval in seconds' }),
  })
  .openapi('PairingStartResponse');

export const PairingPollResponseSchema = z
  .object({
    status: z
      .enum(['unpaired', 'pending', 'slow_down', 'paired', 'denied', 'expired'])
      .openapi({ description: 'Current device authorization poll state' }),
    interval: z
      .number()
      .int()
      .positive()
      .optional()
      .openapi({ description: 'Current or updated poll interval in seconds' }),
    retryAfterMs: z
      .number()
      .nonnegative()
      .optional()
      .openapi({ description: 'Milliseconds remaining before the next upstream poll is allowed' }),
    accountName: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: 'Display name extracted from the ID token when paired' }),
    grantId: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: 'Authorization server grant identifier when supplied' }),
    pairedAt: z.string().datetime().nullable().optional().openapi({ description: 'ISO-8601 timestamp when paired' }),
  })
  .openapi('PairingPollResponse');

export const PairingPendingSchema = z
  .object({
    userCode: z.string().min(1).openapi({ description: 'Active user code awaiting approval' }),
    verificationUri: z.string().url().openapi({ description: 'Base verification URL' }),
    verificationUriComplete: z
      .string()
      .url()
      .nullable()
      .openapi({ description: 'Verification URL with user_code pre-filled, when supplied' }),
    expiresAt: z.string().datetime().openapi({ description: 'ISO-8601 timestamp when the pending code expires' }),
    interval: z.number().int().positive().openapi({ description: 'Current poll interval in seconds' }),
  })
  .openapi('PairingPending');

export const PairingStatusSchema = z
  .object({
    status: z.enum(['unpaired', 'pending', 'paired']).openapi({ description: 'Install pairing state' }),
    issuerUrl: z.string().nullable().openapi({ description: 'Configured OAuth issuer URL for the pairing' }),
    clientId: z.string().nullable().openapi({ description: 'OAuth public client ID used for the pairing' }),
    resource: z.string().nullable().openapi({ description: 'RFC 8707 resource identifier bound to the pairing' }),
    accountName: z.string().nullable().openapi({ description: 'Display name of the paired account, if known' }),
    grantId: z.string().nullable().openapi({ description: 'Authorization server grant ID, if known' }),
    pairedAt: z.string().datetime().nullable().openapi({ description: 'ISO-8601 timestamp when pairing completed' }),
    lastRefreshAt: z.string().datetime().nullable().openapi({ description: 'ISO-8601 timestamp of last refresh' }),
    accessTokenExpiresAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: 'ISO-8601 timestamp when the current short-lived access token expires' }),
    pending: PairingPendingSchema.nullable().openapi({
      description: 'Active device-code prompt metadata while status is pending',
    }),
  })
  .openapi('PairingStatus');

export const PairingUnpairResponseSchema = z
  .object({
    unpaired: z.boolean().openapi({ description: 'True once local pairing state has been cleared' }),
    revoked: z
      .boolean()
      .openapi({ description: 'True when the authorization server accepted the best-effort revocation request' }),
  })
  .openapi('PairingUnpairResponse');

export const EmptyPairingBodySchema = z.object({}).strict().openapi('EmptyPairingBody');

export function registerPairingSchemas(registry: OpenAPIRegistry): void {
  registry.register('PairingStartResponse', PairingStartResponseSchema);
  registry.register('PairingPollResponse', PairingPollResponseSchema);
  registry.register('PairingPending', PairingPendingSchema);
  registry.register('PairingStatus', PairingStatusSchema);
  registry.register('PairingUnpairResponse', PairingUnpairResponseSchema);

  const authErrors = {
    401: errorResponse('Authentication required'),
    403: errorResponse('Unlocked global settings administrator required; tenant and locked credentials are refused'),
  };

  registry.registerPath({
    method: 'get',
    path: '/pairing',
    operationId: 'getInstallPairingStatus',
    tags: ['Settings'],
    summary: 'Read install pairing status',
    description:
      'Returns the install-wide OAuth pairing state (unpaired, pending, or paired) without exposing any tokens or ' +
      'device codes. Requires settings:write and an unlocked, non-tenant credential. Cache-Control: no-store.',
    responses: {
      200: okResponse(PairingStatusSchema, 'Current install pairing status'),
      400: errorResponse('Pairing configuration missing or invalid (PAIRING_ERROR)'),
      ...authErrors,
      500: errorResponse('Unexpected install pairing failure (INTERNAL_ERROR)'),
      502: errorResponse('Install pairing service error'),
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/pairing/start',
    operationId: 'startInstallPairing',
    tags: ['Settings'],
    summary: 'Start install device-code pairing',
    description:
      'Starts an RFC 8628 device authorization flow against the configured OAuth issuer and returns the user code ' +
      'and verification links (never the device code). Requires settings:write and an unlocked, non-tenant credential. ' +
      'Cache-Control: no-store.',
    request: {
      body: {
        required: false,
        content: { 'application/json': { schema: EmptyPairingBodySchema } },
      },
    },
    responses: {
      200: okResponse(PairingStartResponseSchema, 'Device authorization prompt details'),
      400: errorResponse('Malformed request body or pairing configuration missing/invalid'),
      ...authErrors,
      500: errorResponse('Unexpected install pairing failure (INTERNAL_ERROR)'),
      502: errorResponse('Authorization server error'),
      504: errorResponse('Authorization server timed out'),
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/pairing/poll',
    operationId: 'pollInstallPairing',
    tags: ['Settings'],
    summary: 'Poll an in-progress install pairing',
    description:
      'Polls the authorization server once for the active pending device authorization, serialized under the install ' +
      'pairing lock. Never returns tokens or device codes. Requires settings:write and an unlocked, non-tenant ' +
      'credential. Cache-Control: no-store.',
    request: {
      body: {
        required: false,
        content: { 'application/json': { schema: EmptyPairingBodySchema } },
      },
    },
    responses: {
      200: okResponse(PairingPollResponseSchema, 'Current poll state'),
      400: errorResponse('Malformed request body'),
      ...authErrors,
      500: errorResponse('Unexpected install pairing failure (INTERNAL_ERROR)'),
      502: errorResponse('Authorization server error'),
      504: errorResponse('Authorization server timed out'),
    },
  });

  registry.registerPath({
    method: 'delete',
    path: '/pairing',
    operationId: 'unpairInstall',
    tags: ['Settings'],
    summary: 'Unpair this install',
    description:
      'Clears the local install pairing state and sends a best-effort RFC 7009 token revocation request to the ' +
      'authorization server. Requires settings:write and an unlocked, non-tenant credential. Cache-Control: no-store.',
    responses: {
      200: okResponse(PairingUnpairResponseSchema, 'Unpair result'),
      400: errorResponse('Pairing configuration missing or invalid (PAIRING_ERROR)'),
      ...authErrors,
      500: errorResponse('Unexpected install pairing failure (INTERNAL_ERROR)'),
      502: errorResponse('Install pairing service error'),
    },
  });
}
