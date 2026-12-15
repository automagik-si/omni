import { createHash } from 'node:crypto';
import { type FetchImplementation, createRemoteJWKSet, customFetch, decodeProtectedHeader, jwtVerify } from 'jose';
import { z } from 'zod/v4';

export const origin = 'https://omni.automagik.si';
export const resource = `${origin}/mcp`;
export const issuer = 'https://id.automagik.si/api/auth';
export const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
export const read = 'omni:attachments:read';
export const write = 'omni:attachments:write';

const identifier = z.string().regex(/^[!-~]{1,2048}$/);
const header = z.strictObject({ alg: z.literal('EdDSA'), typ: z.literal('at+jwt'), kid: identifier.max(128) });
const claims = z
  .object({
    iss: z.literal(issuer),
    aud: z.literal(resource),
    sub: identifier,
    client_id: identifier,
    azp: identifier.optional(),
    amr: z.tuple([z.literal('webauthn')]),
    'https://id.automagik.si/sign_in_method': z.literal('passkey'),
    iat: z.int().nonnegative(),
    exp: z.int().positive(),
    scope: z.enum([read, write, `${read} ${write}`, `${write} ${read}`]),
  })
  .refine((p) => p.exp - p.iat === 300 && (p.azp === undefined || p.azp === p.client_id));

export type Principal = { subject: string; client: string; binding: string; expires: number; scopes: string[] };

export async function boundedJson(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) throw new Error('Missing body');
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => {});
      throw new RangeError('Size limit');
    }
    chunks.push(value);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}

// Other algorithms may coexist at ID. Only return unambiguous public signing keys to jose.
const keys = z
  .object({
    keys: z
      .array(z.looseObject({ kid: identifier }))
      .min(1)
      .max(64),
  })
  .refine((set) => new Set(set.keys.map((k) => k.kid)).size === set.keys.length);
const signingKey = z.object({
  kid: identifier,
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: z.string().regex(/^[\w-]{43}$/),
  use: z.literal('sig').optional(),
  alg: z.literal('EdDSA').optional(),
  key_ops: z.tuple([z.literal('verify')]).optional(),
  d: z.never().optional(),
});

export function verifier(now: () => number, request: FetchImplementation = fetch) {
  const jwks = createRemoteJWKSet(new URL(`${issuer}/jwks`), {
    cacheMaxAge: 60000,
    timeoutDuration: 4000,
    [customFetch]: async (url, init) => {
      const response = await request(url, init);
      if (response.status !== 200 || response.redirected) throw new Error('JWKS unavailable');
      const set = keys.parse(await boundedJson(response.body, 65536));
      const parsed = set.keys.map((key) => signingKey.safeParse(key));
      return Response.json({ keys: parsed.flatMap((key) => (key.success ? [key.data] : [])) });
    },
  });
  return async (authorization: string | null): Promise<Principal | null> => {
    if (!authorization || authorization.length > 16384 || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/i.test(authorization))
      return null;
    try {
      const token = authorization.slice(7);
      header.parse(decodeProtectedHeader(token));
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ['EdDSA'],
        issuer,
        audience: resource,
        currentDate: new Date(now()),
      });
      const p = claims.parse(payload);
      if (p.iat * 1000 > now() || p.exp * 1000 <= now()) return null;
      return {
        subject: p.sub,
        client: p.client_id,
        expires: p.exp * 1000,
        scopes: p.scope.split(' '),
        binding: createHash('sha256').update(token).digest('hex'),
      };
    } catch {
      return null;
    }
  };
}
