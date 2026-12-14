import { createHash } from 'node:crypto';
import { brokeredFetch } from '@omni/core';
import { decodeProtectedHeader, importJWK, jwtVerify } from 'jose';
import { z } from 'zod';
import type { ConnectionConfig } from './config';

const requiredScopes = ['omni:connect', 'omni:instances:read', 'omni:messages:send', 'omni:webhooks:write'];
const kid = z.string().min(1).max(128).regex(/^\S+$/);
const header = z.object({ alg: z.literal('EdDSA'), typ: z.literal('at+jwt'), kid }).strict();
const publicKey = z.object({
  kid,
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: z.string().regex(/^[\w-]{43}$/),
  alg: z.literal('EdDSA').optional(),
  use: z.literal('sig').optional(),
  key_ops: z.tuple([z.literal('verify')]).optional(),
  d: z.never().optional(),
});
const jwks = z.object({
  keys: z
    .array(z.object({ kid: z.string().optional() }).passthrough())
    .min(1)
    .max(64),
});
type KeySet = z.infer<typeof jwks>;
const maxBytes = 64 * 1024;
async function readKeys(response: Response) {
  if (response.status !== 200 || response.redirected || !response.body) throw new Error('Invalid JWKS response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => {});
      throw new Error('JWKS too large');
    }
    chunks.push(value);
  }
  return jwks.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

export type VerifiedGrant = { replayHash: string; expires: number };

const deviceGrant = z.enum(['urn:ietf:params:oauth:grant-type:device_code', 'device_code']).optional();
function claimSchema(config: ConnectionConfig) {
  return z
    .object({
      iss: z.literal(config.issuer),
      aud: z.literal(config.audience),
      sub: z.literal(config.ownerSubject),
      client_id: z.literal(config.clientId),
      azp: z.literal(config.clientId),
      amr: z
        .array(z.string())
        .refine(
          (values) =>
            values.includes('webauthn') && !values.some((value) => value === 'refresh' || value === 'refresh_token'),
        ),
      grant_type: deviceGrant,
      gty: deviceGrant,
      iat: z.number().int().safe().nonnegative(),
      exp: z.number().int().safe().positive(),
      jti: z
        .string()
        .length(32)
        .regex(/^[\x21-\x7e]+$/),
      scope: z.string().refine((value) => {
        const scopes = value.split(' ');
        return scopes.length === requiredScopes.length && requiredScopes.every((required) => scopes.includes(required));
      }),
    })
    .passthrough()
    .refine((data) => data[`${new URL(config.issuer).origin}/sign_in_method`] === 'passkey');
}

// A single bounded cache per configured issuer. Unknown kids never provoke
// extra requests. A failed fetch is also coalesced and briefly backed off.
export function tokenVerifier(config: ConnectionConfig, request = brokeredFetch) {
  const claims = claimSchema(config);
  let pending: Promise<KeySet> | undefined;
  let until = 0;
  function keys() {
    if (!pending || Date.now() >= until) {
      until = Number.POSITIVE_INFINITY;
      pending = request(config.jwksUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
        egress: { tenantId: '(unbound)', actorCredentialId: null, integration: 'instance-connection.jwks' },
      })
        .then(readKeys)
        .then(
          (result) => {
            until = Date.now() + 60000;
            return result;
          },
          () => {
            until = Date.now() + 5000;
            throw new Error('JWKS unavailable');
          },
        );
    }
    return pending;
  }
  return async (authorization?: string) => {
    if (!authorization || authorization.length > 16384 || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/i.test(authorization))
      return null;
    try {
      const token = authorization.slice(7);
      const protectedHeader = header.parse(decodeProtectedHeader(token));
      const matches = (await keys()).keys.filter((key) => key.kid === protectedHeader.kid);
      if (matches.length !== 1) return null;
      const key = await importJWK(publicKey.parse(matches[0]), 'EdDSA');
      const verified = await jwtVerify(token, key, {
        algorithms: ['EdDSA'],
        issuer: config.issuer,
        audience: config.audience,
      });
      const data = claims.parse(verified.payload);
      const now = Math.floor(Date.now() / 1000);
      if (data.iat > now || data.exp <= now || data.exp - data.iat !== 300) return null;
      return {
        replayHash: createHash('sha256')
          .update(JSON.stringify([data.iss, data.jti]))
          .digest('hex'),
        expires: data.exp * 1000,
      };
    } catch {
      return null;
    }
  };
}
