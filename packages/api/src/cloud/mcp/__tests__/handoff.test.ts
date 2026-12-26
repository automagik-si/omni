import { expect, spyOn, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { z } from 'zod/v4';
import { bearer, epoch, fixture, issuer, methodClaim, origin, resource } from './fixtures';

function peer() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const point = publicKey.export({ format: 'jwk' });
  const key = [point.x, point.y].map((n) => Buffer.from(n ?? '', 'base64url').toString('hex')).join('');
  return {
    key,
    prove: (bytes: Buffer) => sign('sha256', bytes, { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('hex'),
    check: (bytes: Buffer, proof: string) =>
      verify('sha256', bytes, { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(proof, 'hex')),
  };
}
type Peer = ReturnType<typeof peer>;
const local = await bearer();
const remote = await bearer({ client_id: 'workspace' });
const owner = peer();
const workspace = peer();

function transcript(name: string, binding: string, control: object, audience = resource) {
  const ordered = Object.fromEntries(Object.entries(control).sort(([a], [b]) => (a < b ? -1 : 1)));
  return Buffer.from(JSON.stringify([audience, name, binding, ordered]));
}

const result = z.object({
  result: z.object({ isError: z.boolean(), content: z.tuple([z.object({ text: z.string() })]) }),
});
const receipt = z.object({
  binding: z.string(),
  proof: z.string(),
  control: z.strictObject({
    action: z.literal('approve'),
    invitation: z.string(),
    expiresAt: z.number(),
    requestId: z.string(),
    peer: z.string(),
    workspace: z.string(),
    ip: z.ipv4(),
    port: z.number(),
    nonce: z.string(),
  }),
});
type Receipt = z.infer<typeof receipt>;

function setup(cloud = fixture(), audience = resource) {
  const invite = { invitation: crypto.randomUUID(), expiresAt: epoch * 1000 + 120000 };
  function signed(name: string, who: Peer, token: string, fields = {}, target = audience) {
    const control = { ...invite, nonce: crypto.randomUUID(), peer: who.key, ...fields };
    const binding = createHash('sha256').update(token.slice(7)).digest('hex');
    return { control, proof: who.prove(transcript(name, binding, control, target)) };
  }
  async function send(name: string, token: string, args: unknown) {
    const response = await cloud.tool(token, name, args);
    expect(response.status).toBe(200);
    const { result: r } = result.parse(await response.json());
    if (r.isError) {
      expect(r.content[0].text).toBe('Attachment unavailable');
      return null;
    }
    return JSON.parse(r.content[0].text) as Record<string, unknown>;
  }
  function call(name: string, who: Peer, token: string, fields = {}) {
    return send(name, token, signed(name, who, token, fields));
  }
  async function begin(ownerToken = local, workspaceToken = remote) {
    expect(await call('start', owner, ownerToken, { action: 'open' })).toMatchObject({ state: 'pending' });
    const joined = await call('join', workspace, workspaceToken, { owner: owner.key });
    const { requestId } = z.strictObject({ requestId: z.uuid() }).parse(joined);
    const pending = await call('status', owner, ownerToken);
    expect(pending).toEqual({ state: 'requested', workspace: workspace.key, requestId });
    return { action: 'approve', requestId, workspace: workspace.key, ip: '192.0.2.1', port: 443 };
  }
  return { cloud, invite, call, send, signed, begin };
}

test('a second Cloud identity binds discovery, Origin, verification and signed handoff to the same resource', async () => {
  const publicUrl = 'https://second.cloud.example:8443';
  const iss = 'https://second.id.example:9443/api/auth';
  const aud = `${publicUrl}/mcp`;
  const claim = 'https://second.id.example:9443/sign_in_method';
  const claims = { iss, aud, [methodClaim]: undefined, [claim]: 'passkey' };
  const ownerToken = await bearer(claims);
  const workspaceToken = await bearer({ ...claims, client_id: 'workspace' });
  const cloud = fixture(undefined, { publicUrl, issuer: iss });
  const path = '/.well-known/oauth-protected-resource/mcp';
  const challenge = `Bearer resource_metadata="${publicUrl + path}"`;
  const response = await cloud.send(undefined, { host: 'cloud.example', 'x-forwarded-host': 'cloud.example' });
  expect(response.status).toBe(401);
  expect(response.headers.get('WWW-Authenticate')).toBe(challenge);
  expect(await (await cloud.send(undefined, {}, 'GET', path)).json()).toMatchObject({
    resource: aud,
    authorization_servers: [iss],
  });
  expect(await (await cloud.send(undefined, {}, 'GET', '/.well-known/mcp.json')).json()).toMatchObject({
    url: aud,
    authentication: { resource_metadata: publicUrl + path },
  });
  expect((await cloud.modern(ownerToken, 'ping', {}, { origin })).status).toBe(403);
  expect((await cloud.modern(ownerToken, 'ping', {}, { origin: publicUrl })).status).toBe(200);
  expect(JSON.parse(cloud.outbound[0] ?? '')).toEqual([`${iss}/jwks`, 'GET', 'manual', expect.any(Object)]);
  const denied = await cloud.tool(await bearer({ ...claims, scope: 'omni:attachments:read' }), 'start', {});
  expect(denied.status).toBe(403);
  expect(denied.headers.get('WWW-Authenticate')).toBe(
    `${challenge}, error="insufficient_scope", scope="omni:attachments:write"`,
  );
  for (const change of [{ iss: issuer }, { aud: resource }, { [claim]: undefined, [methodClaim]: 'passkey' }]) {
    expect((await cloud.modern(await bearer({ ...claims, ...change }), 'ping')).status).toBe(401);
  }
  const { begin, call, send, signed } = setup(cloud, aud);
  const approval = await begin(ownerToken, workspaceToken);
  expect(await send('start', ownerToken, signed('start', owner, ownerToken, approval, resource))).toBeNull();
  expect(await call('start', owner, ownerToken, approval)).toEqual({ state: 'approved' });
  const packet = receipt.parse((await call('status', workspace, workspaceToken))?.receipt);
  expect(packet.binding).toBe(createHash('sha256').update(ownerToken.slice(7)).digest('hex'));
  expect(owner.check(transcript('start', packet.binding, packet.control, aud), packet.proof)).toBeTrue();
  expect(owner.check(transcript('start', packet.binding, packet.control, resource), packet.proof)).toBeFalse();
});

test('only a local approval can publish signed coordinates, one collection, then direct traffic without Cloud', async () => {
  const { cloud, invite, call, begin } = setup();
  const marker = crypto.randomUUID();
  const logs: string[] = [];
  const spies = (['error', 'warn', 'log', 'info', 'debug'] as const).map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(JSON.stringify(args));
    }),
  );
  try {
    const rejected = await cloud.tool(local, 'start', { message: 'rejected-field' });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toContain('rejected-field');
    const approval = await begin();
    expect(await call('status', workspace, remote)).toEqual({ state: 'pending' });
    expect(await call('start', workspace, remote, approval)).toBeNull();
    expect(await call('start', owner, local, { ...approval, requestId: crypto.randomUUID() })).toBeNull();
    expect(await call('start', owner, local, { ...approval, workspace: peer().key })).toBeNull();
    expect(cloud.events).toEqual(['opened', 'joined']);
    expect(await call('start', owner, local, approval)).toEqual({ state: 'approved' });
    expect(await call('start', owner, local, approval)).toBeNull();
    expect(await call('status', workspace, await bearer({ client_id: 'workspace', sub: 'other' }))).toBeNull();
    expect(await call('status', workspace, local)).toBeNull();
    expect(await call('status', peer(), remote)).toBeNull();
    const polls = await Promise.all([call('status', workspace, remote), call('status', workspace, remote)]);
    expect(polls.filter(Boolean)).toHaveLength(1);
    expect(await call('start', owner, local, { action: 'open' })).toBeNull();
    const packet = receipt.parse(polls.find(Boolean)?.receipt);
    expect(packet.control).toMatchObject({ ...approval, ...invite, peer: owner.key });
    expect(JSON.stringify(packet)).not.toContain(local.slice(7));
    expect(cloud.events).toEqual(['opened', 'joined', 'approved', 'consumed']);
    expect(cloud.outbound).toHaveLength(1);
    expect(cloud.traffic.length).toBeGreaterThan(10);
    const before = cloud.traffic.length;
    const direct = connector(packet, approval.requestId, invite);
    expect(direct.connect({ ...packet, control: { ...packet.control, port: 80 } }, owner, workspace)).toBeFalse();
    expect(direct.connect(packet, undefined, workspace)).toBeFalse();
    expect(direct.connect(packet, peer(), workspace)).toBeFalse();
    expect(direct.connect(packet, owner, peer())).toBeFalse();
    expect(direct.connect(packet, owner, workspace, invite.expiresAt)).toBeFalse();
    expect(direct.connect(packet, owner, workspace)).toBeTrue();
    expect(direct.exchange(workspace, 'first')).toBeTrue();
    cloud.remove();
    expect(direct.exchange(workspace, marker)).toBeTrue();
    expect(direct.exchange(peer(), marker)).toBeFalse();
    direct.revoke();
    expect(direct.exchange(workspace, 'after')).toBeFalse();
    expect(direct.received).toEqual(['first', marker]);
    expect(cloud.traffic).toHaveLength(before);
    expect(JSON.stringify([cloud.traffic, cloud.events, cloud.outbound, logs])).not.toContain(marker);
    expect(logs).toEqual([]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

// A synthetic direct channel. The local grant stays here and is scoped to this pinned pair.
function connector(expected: Receipt, requestId: string, invite: { invitation: string; expiresAt: number }) {
  const received: string[] = [];
  const endpoint = new Map([['192.0.2.1:443', owner.key]]);
  let grant: string | undefined;
  function connect(packet: Receipt, host: Peer | undefined, client: Peer, now = epoch * 1000) {
    const { control: c, binding, proof } = packet;
    if (
      !host ||
      now >= invite.expiresAt ||
      c.expiresAt !== invite.expiresAt ||
      c.invitation !== invite.invitation ||
      c.requestId !== requestId ||
      c.workspace !== workspace.key ||
      c.peer !== owner.key
    )
      return false;
    if (!owner.check(transcript('start', binding, c), proof) || endpoint.get([c.ip, c.port].join(':')) !== c.peer)
      return false;
    const challenge = Buffer.from(JSON.stringify([expected.proof, crypto.randomUUID()]));
    if (!owner.check(challenge, host.prove(challenge)) || !workspace.check(challenge, client.prove(challenge)))
      return false;
    grant = crypto.randomUUID();
    return true;
  }
  function exchange(client: Peer, text: string) {
    if (!grant) return false;
    const frame = Buffer.from(JSON.stringify([grant, crypto.randomUUID(), text]));
    if (!workspace.check(frame, client.prove(frame))) return false;
    received.push(text);
    return true;
  }
  return {
    connect,
    exchange,
    received,
    revoke: () => {
      grant = undefined;
    },
  };
}

test('isolation by verified subject, client, peer possession, token binding and role', async () => {
  const { call, signed, send } = setup();
  const open = signed('start', owner, local, { action: 'open' });
  expect(await send('start', local, open)).toBeTruthy();
  expect(await send('start', local, open)).toBeNull();
  for (const [who, token] of [
    [workspace, local],
    [owner, remote],
    [workspace, await bearer({ sub: 'other', client_id: 'workspace' })],
  ] as const) {
    expect(await call('join', who, token, { owner: owner.key })).toBeNull();
  }
  expect(await call('join', workspace, remote, { owner: peer().key })).toBeNull();
  expect(await call('join', workspace, remote, { owner: owner.key })).toBeTruthy();
  expect(await call('join', workspace, remote, { owner: owner.key })).toBeNull();
  const poll = signed('status', owner, local);
  expect(await send('status', await bearer(), poll)).toBeNull();
  expect(await send('cancel', local, poll)).toBeNull();
  expect(await send('status', local, poll)).toBeTruthy();
  expect(await send('status', local, poll)).toBeNull();
  for (const [who, token] of [
    [peer(), local],
    [owner, remote],
    [workspace, local],
    [owner, await bearer({ sub: 'other' })],
  ] as const) {
    expect(await call('status', who, token)).toBeNull();
    expect(await call('cancel', who, token)).toBeNull();
  }
  expect(await call('cancel', workspace, remote)).toEqual({ state: 'cancelled' });
  expect(await call('status', owner, local)).toBeNull();
});

test('refusal, owner cancellation after approval, restart and independent deadlines', async () => {
  for (const mode of ['refuse', 'cancel', 'restart', 'expire']) {
    const { cloud, call, begin, invite } = setup();
    expect(await call('start', owner, local, { action: 'open', expiresAt: epoch * 1000 + 300001 })).toBeNull();
    const approval = await begin();
    if (mode !== 'refuse') expect(await call('start', owner, local, approval)).toBeTruthy();
    if (mode === 'restart') cloud.restart();
    else if (mode === 'expire') cloud.advance(invite.expiresAt - epoch * 1000);
    else expect(await call('cancel', owner, local)).toEqual({ state: 'cancelled' });
    expect(await call('status', workspace, remote)).toBeNull();
    expect(await call('start', owner, local, approval)).toBeNull();
    if (mode === 'expire') expect(cloud.events.at(-1)).toBe('expired');
  }
});

test('no private material, callback URLs, free text, malformed points or unbounded invitations', async () => {
  const { cloud, signed, call } = setup();
  for (const extra of [
    { message: 'text' },
    { callback: resource },
    { privateKey: 'key' },
    { token: 'token' },
    { invitation: 'custom' },
  ]) {
    const args = signed('start', owner, local, { action: 'open', ...extra });
    expect((await cloud.tool(local, 'start', args)).status).toBe(400);
  }
  expect(await call('start', owner, local, { action: 'open', peer: '0'.repeat(128) })).toBeNull();
  expect(cloud.events).toEqual([]);
  for (let i = 0; i < 256; i++) {
    expect(await call('start', owner, local, { action: 'open', invitation: crypto.randomUUID() })).toBeTruthy();
  }
  expect(await call('start', owner, local, { action: 'open' })).toBeNull();
  cloud.advance(120000);
  expect(await call('start', owner, local, { action: 'open', expiresAt: epoch * 1000 + 180000 })).toBeTruthy();
});
