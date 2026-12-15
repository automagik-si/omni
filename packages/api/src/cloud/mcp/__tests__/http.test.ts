import { expect, test } from 'bun:test';
import { generateKeyPair, importJWK, jwtVerify } from 'jose';
import { origin, read, resource, write } from '../auth';
import { bearer, epoch, fixture, headers, jwk, message, methodClaim, version } from './fixtures';

const auth = await bearer();
const discover = 'server/discover';
const versions = ['2025-11-25', '2025-06-18'];

test('path-only challenge, strict supplied Origin on every verb and no standalone feed or API', async () => {
  const { send, modern } = fixture();
  for (const method of ['GET', 'POST', 'DELETE', 'OPTIONS']) {
    const response = await send(undefined, {}, method);
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      'Bearer resource_metadata="https://omni.automagik.si/.well-known/oauth-protected-resource/mcp"',
    );
    for (const value of ['', 'null', `${origin}/`, `${origin}:443`, `${origin}.invalid`, `${origin}, ${origin}`]) {
      expect((await send(undefined, { origin: value, authorization: auth }, method)).status).toBe(403);
    }
  }
  expect((await modern(auth, discover, {}, { origin })).status).toBe(200);
  expect((await send(undefined, { authorization: auth }, 'GET')).status).toBe(405);
  for (const path of ['/', '/api', '/login', '/messages', '/mcp/', '/mcp/send', '/mcp/webhook']) {
    expect((await send({}, headers(discover, auth), 'POST', path)).status).toBe(404);
  }
});

test('synthetic ID boundary rejects the bare pilot in both directions and rejects invalid grants', async () => {
  const cloud = fixture();
  const other = await generateKeyPair('EdDSA');
  const invalid = [
    '',
    'Basic x',
    await bearer({}, {}, other.privateKey),
    await bearer({}, { kid: 'other' }),
    await bearer({}, { typ: 'JWT' }),
    await bearer({}, { jku: origin }),
    await bearer({}, { jwk }),
  ];
  for (const claims of [
    { iss: origin },
    { aud: origin },
    { aud: [resource] },
    { aud: `${resource}/` },
    { aud: [origin, resource] },
    { sub: '' },
    { client_id: undefined },
    { azp: 'other' },
    { iat: epoch + 1, exp: epoch + 301 },
    { iat: epoch - 300, exp: epoch },
    { exp: epoch + 299 },
    { exp: epoch + 301 },
    { nbf: epoch + 1 },
    { iat: undefined },
    { exp: undefined },
    { amr: ['webauthn', 'pwd'] },
    { amr: undefined },
    { [methodClaim]: 'password' },
    { [methodClaim]: undefined, sign_in_method: 'passkey' },
    { scope: undefined },
    { scope: 'openid' },
    { scope: `${read} offline_access` },
    { scope: `${read} ${read}` },
    { scope: `${write}  ${read}` },
  ])
    invalid.push(await bearer(claims));
  for (const token of invalid) expect((await cloud.modern(token, discover)).status).toBe(401);
  const key = await importJWK(jwk, 'EdDSA');
  await expect(
    jwtVerify(auth.slice(7), key, { audience: origin, currentDate: new Date(epoch * 1000) }),
  ).rejects.toThrow('aud');
  expect(cloud.outbound).toHaveLength(1);
  expect(JSON.parse(cloud.outbound[0] ?? '')).toEqual([
    'https://id.automagik.si/api/auth/jwks',
    'GET',
    'manual',
    expect.any(Object),
  ]);
  expect(cloud.outbound.join('')).not.toContain(auth);
  expect((await cloud.modern(auth, discover)).status).toBe(200);
  cloud.advance(300000);
  expect((await cloud.modern(auth, discover)).status).toBe(401);
});

test('JWKS failures fail closed', async () => {
  for (const keys of [
    [],
    [jwk, jwk],
    [{ ...jwk, d: 'private' }],
    [{ ...jwk, use: 'enc' }],
    [{ ...jwk, crv: 'Ed448' }],
  ]) {
    expect((await fixture(() => Response.json({ keys })).modern(auth, discover)).status).toBe(401);
  }
  for (const response of [new Response(null, { status: 302 }), new Response(' '.repeat(65537)), new Response('{')]) {
    expect((await fixture(() => response).modern(auth, discover)).status).toBe(401);
  }
});

test('operation-specific scopes and strict control boundaries', async () => {
  const { tool, events } = fixture();
  for (const name of ['start', 'join', 'status', 'cancel']) {
    const required = name === 'status' ? read : write;
    const denied = await tool(await bearer({ scope: required === read ? write : read }), name, {});
    expect(denied.status).toBe(403);
    expect(denied.headers.get('WWW-Authenticate')).toContain(`scope="${required}"`);
    const invalid = await tool(await bearer({ scope: required }), name, { message: 'rejected-field' });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).not.toContain('rejected-field');
  }
  expect((await tool(auth, 'send', {})).status).toBe(400);
  expect(events).toEqual([]);
});

test('modern discovery and inline list, complete results, one message and empty accepted notification', async () => {
  const { modern, send } = fixture();
  const response = await modern(auth, 'tools/list');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.has('mcp-session-id')).toBeFalse();
  const list = (await response.json()) as { result: { tools: { name: string; inputSchema: object }[] } };
  expect(list.result.tools.map((t) => t.name)).toEqual(['start', 'join', 'status', 'cancel']);
  for (const tool of list.result.tools)
    expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
  expect(await (await modern(auth, discover)).json()).toMatchObject({
    id: 1,
    result: {
      resultType: 'complete',
      supportedVersions: [version, ...versions],
      capabilities: { tools: {} },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'omni-attachments' } },
    },
  });
  const note = 'notifications/cancelled';
  const accepted = await send({ ...message(note, { requestId: 2 }), id: undefined }, headers(note, auth));
  expect(accepted.status).toBe(202);
  expect(await accepted.text()).toBe('');
  const unknown = await modern(auth, 'messages/send');
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({ error: { code: -32601 } });
  for (const body of [
    '{',
    [message(discover)],
    { ...message(discover), id: null },
    { jsonrpc: '2.0', id: 1, result: {} },
  ]) {
    expect((await send(body, headers(discover, auth))).status).toBe(400);
  }
  expect((await send(' '.repeat(16385), headers(discover, auth))).status).toBe(413);
  expect((await modern(auth, discover, {}, { accept: 'application/json, text/event-stream;q=0' })).status).toBe(406);
  expect((await modern(auth, discover, {}, { 'Content-Type': 'text/plain' })).status).toBe(415);
});

test('matching modern headers, required metadata and supported versions', async () => {
  const { send, modern } = fixture();
  const payload = message('tools/call', { name: 'start', arguments: {} });
  const h = { ...headers('tools/call', auth), 'Mcp-Name': 'start' };
  for (const patch of [
    { 'Mcp-Method': 'tools/list' },
    { 'Mcp-Name': 'join' },
    { 'MCP-Protocol-Version': versions[0] ?? '' },
    { 'Mcp-Name': '=?base64?am9pbg==?=' },
    { 'Mcp-Name': '' },
  ]) {
    const response = await send(payload, { ...h, ...patch });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32020 } });
  }
  for (const missing of ['Mcp-Name', 'Mcp-Method', 'MCP-Protocol-Version']) {
    const copy: Record<string, string> = { ...h };
    delete copy[missing];
    expect(await (await send(payload, copy)).json()).toMatchObject({ error: { code: -32020 } });
  }
  expect(await (await send(payload, { ...h, 'Mcp-Name': '=?base64?c3RhcnQ=?=' })).json()).toMatchObject({
    error: { code: -32602 },
  });
  expect(await (await modern(auth, discover, { _meta: {} })).json()).toMatchObject({ error: { code: -32602 } });
  const requested = '2099-01-01';
  const response = await modern(
    auth,
    discover,
    {
      _meta: { 'io.modelcontextprotocol/protocolVersion': requested, 'io.modelcontextprotocol/clientCapabilities': {} },
    },
    { 'MCP-Protocol-Version': requested },
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: { code: -32022, data: { requested, supported: [version, ...versions] } },
  });
});

for (const protocolVersion of versions)
  test(`legacy handshake, isolation and teardown ${protocolVersion}`, async () => {
    const { send, advance } = fixture();
    const base = {
      authorization: auth,
      accept: 'application/json,text/event-stream',
      'content-type': 'application/json',
    };
    const init = {
      jsonrpc: '2.0',
      method: 'initialize',
      id: 1,
      params: { protocolVersion, clientInfo: { name: 'fixture', version: '1' }, capabilities: {} },
    };
    const response = await send(init, base);
    expect(await response.json()).toMatchObject({ result: { protocolVersion, capabilities: { tools: {} } } });
    const sid = response.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();
    const h: Record<string, string> = { ...base, 'mcp-session-id': sid ?? '' };
    h['mcp-protocol-version'] = protocolVersion;
    const list = { jsonrpc: '2.0', method: 'tools/list', id: 2 };
    expect((await send(list, h)).status).toBe(400);
    expect((await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, h)).status).toBe(202);
    expect((await send(list, h)).status).toBe(200);
    const call = { jsonrpc: '2.0', method: 'tools/call', id: 3, params: { name: 'start', arguments: {} } };
    expect((await send(call, { ...h, authorization: await bearer({ scope: read }) })).status).toBe(403);
    expect((await send(list, { ...base, 'mcp-protocol-version': protocolVersion })).status).toBe(400);
    expect((await send(list, { ...base, 'mcp-session-id': sid ?? '' })).status).toBe(400);
    expect((await send(list, { ...h, authorization: '' })).status).toBe(401);
    expect((await send(list, { ...h, 'mcp-protocol-version': '2025-01-01' })).status).toBe(400);
    for (const change of [{ sub: 'different' }, { client_id: 'different' }]) {
      expect((await send(list, { ...h, authorization: await bearer(change) })).status).toBe(404);
    }
    expect((await send(undefined, h, 'DELETE')).status).toBe(204);
    expect((await send(list, h)).status).toBe(404);
    const second = await send(init, base);
    const newSid = second.headers.get('mcp-session-id');
    expect(newSid).not.toBe(sid);
    advance(300000);
    expect(
      (
        await send(list, {
          ...h,
          'mcp-session-id': newSid ?? '',
          authorization: await bearer({ iat: epoch + 300, exp: epoch + 600 }),
        })
      ).status,
    ).toBe(404);
  });

test('unsupported initialize proposes a supported legacy revision', async () => {
  const { send } = fixture();
  const init = {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'fixture', version: '1' },
      capabilities: {},
    },
  };
  const response = await send(init, {
    authorization: auth,
    accept: 'application/json,text/event-stream',
    'content-type': 'application/json',
  });
  expect(await response.json()).toMatchObject({ id: 0, result: { protocolVersion: '2025-11-25' } });
});
