import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createMcpApp } from '..';
import { type CloudIdentity, createCloudApp } from '../../app';
import { read, write } from '../auth';

export const origin = 'https://cloud.example';
export const resource = `${origin}/mcp`;
export const issuer = 'https://id.example/api/auth';
export const epoch = 1800000000;
const kid = crypto.randomUUID();
export const methodClaim = 'https://id.example/sign_in_method';
const { privateKey, publicKey } = await generateKeyPair('EdDSA');
export const jwk = { ...(await exportJWK(publicKey)), kid };
export async function bearer(changes = {}, headers = {}, key = privateKey) {
  const token = await new SignJWT({
    iss: issuer,
    sub: 'owner',
    aud: resource,
    client_id: 'local',
    scope: [read, write].join(' '),
    iat: epoch,
    exp: epoch + 300,
    jti: crypto.randomUUID(),
    amr: ['webauthn'],
    [methodClaim]: 'passkey',
    ...changes,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid, ...headers })
    .sign(key);
  return `Bearer ${token}`;
}

export const version = '2026-07-28';
const meta = {
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientCapabilities': {},
};
export function message(method: string, params = {}, id: number | undefined = 1) {
  return { jsonrpc: '2.0', method, id, params: { _meta: meta, ...params } };
}
export function headers(method: string, authorization: string) {
  return {
    authorization,
    accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    'Mcp-Method': method,
    'MCP-Protocol-Version': version,
  };
}

export function fixture(
  keys = () => Response.json({ keys: [jwk] }),
  identity: CloudIdentity = { publicUrl: origin, issuer },
) {
  const events: string[] = [];
  const traffic: string[] = [];
  const outbound: string[] = [];
  let time = epoch * 1000;
  const create = () =>
    createCloudApp({
      ...identity,
      mcp: (validated) =>
        createMcpApp(validated, {
          now: () => time,
          onTransition: (event) => events.push(event),
          requestKeys: async (url, init) => {
            outbound.push(JSON.stringify([url, init.method, init.redirect, Object.fromEntries(init.headers)]));
            return keys();
          },
        }),
    });
  let app: ReturnType<typeof create> | undefined = create();
  async function send(body: unknown, headers: Record<string, string>, method = 'POST', path = '/mcp') {
    if (!app) throw new Error('Cloud removed');
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    traffic.push(JSON.stringify([method, path, headers, data]));
    const response = await app.request(path, { headers, method, body: data });
    traffic.push(
      JSON.stringify([response.status, Object.fromEntries(response.headers), await response.clone().text()]),
    );
    return response;
  }
  function modern(authorization: string, method: string, params = {}, extra = {}) {
    return send(message(method, params), { ...headers(method, authorization), ...extra });
  }
  function tool(authorization: string, name: string, args: unknown) {
    return modern(authorization, 'tools/call', { name, arguments: args }, { 'Mcp-Name': name });
  }
  return {
    send,
    modern,
    tool,
    events,
    traffic,
    outbound,
    advance: (ms: number) => {
      time += ms;
    },
    restart: () => {
      app = create();
    },
    remove: () => {
      app = undefined;
    },
  };
}
