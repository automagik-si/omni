import { expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { connectionConfig } from '../config';
import { tokenVerifier } from '../token';

const origin = () => `https://${crypto.randomUUID()}.invalid`;
const authority = origin();
const issuer = `${authority}/api/auth`;
const config = connectionConfig.parse({
  issuer,
  jwksUrl: `${issuer}/jwks`,
  audience: origin(),
  clientId: crypto.randomUUID(),
  ownerSubject: crypto.randomUUID(),
  instanceIds: [crypto.randomUUID()],
  callback: `${origin()}/events`,
  signingRoot: randomBytes(32).toString('base64url'),
});
const method = `${authority}/sign_in_method`;
const kid = crypto.randomUUID();
const { privateKey, publicKey } = await generateKeyPair('EdDSA');
const jwk = { ...(await exportJWK(publicKey)), kid };
const scope = 'omni:connect omni:webhooks:write omni:messages:send omni:instances:read';
const now = Math.floor(Date.now() / 1000);
async function bearer(changes = {}, headers = {}, signingKey = privateKey) {
  const token = await new SignJWT({
    iss: issuer,
    sub: config.ownerSubject,
    client_id: config.clientId,
    azp: config.clientId,
    aud: config.audience,
    scope,
    iat: now,
    exp: now + 300,
    jti: randomBytes(16).toString('hex'),
    amr: ['webauthn'],
    [method]: 'passkey',
    ...changes,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid, ...headers })
    .sign(signingKey);
  return `Bearer ${token}`;
}

test('host trust is explicit and origins are canonical', () => {
  for (const override of [
    { audience: `${config.audience}/` },
    { audience: `${config.audience}/api` },
    { issuer: authority },
    { jwksUrl: origin() },
    { callback: config.callback.replace('https:', 'http:') },
    { callback: `${config.callback}#fragment` },
    { ownerSubject: '' },
    { instanceIds: [] },
    { instanceIds: ['*'] },
    { signingRoot: '' },
    { signingRoot: 'A'.repeat(43) },
    { ttlSeconds: 0 },
  ])
    expect(connectionConfig.safeParse({ ...config, ...override }).success).toBe(false);
});

test('device grant uses issuer path, origin claim, scalar audience and one coalesced pinned JWKS read', async () => {
  let calls = 0;
  const verify = tokenVerifier(config, async (url, init) => {
    calls++;
    if (url !== config.jwksUrl || init.redirect !== 'error' || !init.signal) throw new Error();
    return Response.json({ keys: [jwk] });
  });
  const first = await bearer({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
  const [a, b] = await Promise.all([verify(first), verify(first)]);
  expect(!!a && a.replayHash === b?.replayHash).toBe(true);
  expect(!!(await verify(await bearer()))).toBe(true);
  expect(await verify(await bearer({}, { kid: crypto.randomUUID() }))).toBeNull();
  expect(calls).toBe(1);
});

test('rejects invalid identities, login or refreshed grants, invalid windows, scopes, headers and signatures', async () => {
  const verify = tokenVerifier(config, async () => Response.json({ keys: [jwk] }));
  const other = crypto.randomUUID();
  for (const change of [
    { iss: authority },
    { aud: [config.audience] },
    { aud: `${config.audience}/` },
    { sub: other },
    { sub: undefined, login: config.ownerSubject },
    { client_id: other },
    { azp: other },
    { client_id: undefined },
    { amr: ['pwd'] },
    { amr: undefined },
    { [method]: 'password' },
    { [method]: undefined, [`${issuer}/sign_in_method`]: 'passkey' },
    { grant_type: 'refresh_token' },
    { gty: 'refresh_token' },
    { iat: now + 60, exp: now + 360 },
    { iat: now - 301, exp: now - 1 },
    { iat: now - 0.5 },
    { exp: now + 301 },
    { exp: now + 299 },
    { jti: other },
    { exp: undefined },
    { iat: undefined },
    { scope: `${scope} extra` },
    { scope: scope.replace(' ', '  ') },
    { scope: scope.replace(' ', '\t') },
    { scope: scope.split(' ').slice(1).join(' ') },
  ])
    expect(await verify(await bearer(change))).toBeNull();
  for (const header of [{ typ: 'JWT' }, { kid: undefined }, { jwk }, { jku: config.jwksUrl }, { x5u: origin() }]) {
    expect(await verify(await bearer({}, header))).toBeNull();
  }
  expect(await verify(await bearer({}, {}, (await generateKeyPair('EdDSA')).privateKey))).toBeNull();
  expect(await verify(undefined)).toBeNull();
  expect(await verify(`Bearer ${'x'.repeat(17000)}`)).toBeNull();
});

test('JWKS must be bounded, unambiguous, Ed25519 and usable only for signature verification', async () => {
  const token = await bearer();
  for (const keys of [
    [jwk, jwk],
    [{ ...jwk, crv: 'Ed448' }],
    [{ ...jwk, use: 'enc' }],
    [{ ...jwk, alg: 'ES256' }],
    [{ ...jwk, d: 'invalid' }],
    [],
  ]) {
    expect(await tokenVerifier(config, async () => Response.json({ keys }))(token)).toBeNull();
  }
  for (const response of [
    Response.json({ keys: [jwk] }, { status: 302 }),
    new Response(' '.repeat(65536) + JSON.stringify({ keys: [jwk] })),
  ]) {
    expect(await tokenVerifier(config, async () => response)(token)).toBeNull();
  }
});
