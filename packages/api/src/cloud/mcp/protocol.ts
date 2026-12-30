import { z } from 'zod/v4';
import type { Principal } from './auth';
import { ttl } from './rendezvous';

const modern = '2026-07-28';
// March 2025 required JSON-RPC batches. This endpoint only accepts single messages.
const legacy = ['2025-11-25', '2025-06-18'];
const supported = [modern, ...legacy];
const info = { name: 'omni-attachments', version: '1.0.0' };
const capabilities = { tools: {} };
const versionKey = 'io.modelcontextprotocol/protocolVersion';
const clientInfo = z.object({ name: z.string().min(1), version: z.string().min(1) });
const metadata = z.object({
  [versionKey]: z.string().min(1).max(32),
  'io.modelcontextprotocol/clientCapabilities': z.object({}),
  'io.modelcontextprotocol/clientInfo': clientInfo.optional(),
});
const initialize = z.object({ clientInfo, capabilities: z.object({}), protocolVersion: z.string().min(1).max(32) });
const id = z.union([z.int(), z.string().max(256)]);
export const rpc = z.strictObject({
  jsonrpc: z.literal('2.0'),
  method: z.string().min(1).max(128),
  id: id.optional(),
  params: z.record(z.string(), z.unknown()).default({}),
});
export type Rpc = z.infer<typeof rpc>;

export function failure(id: Rpc['id'], code: number, message: string, status = 400, data?: unknown) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message, data } }, { status });
}
export function invalid(id: Rpc['id']) {
  return failure(id, -32602, 'Invalid params');
}
export function complete(id: Rpc['id'], modern: boolean, result: object, headers?: ResponseInit['headers']) {
  return Response.json(
    { jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result } : result },
    { headers },
  );
}
export const discovery = {
  supportedVersions: supported,
  capabilities,
  _meta: { 'io.modelcontextprotocol/serverInfo': info },
};

function mismatch(id: Rpc['id']) {
  return failure(id, -32020, 'Header mismatch');
}
function unsupported(id: Rpc['id'], requested: string) {
  return failure(id, -32022, 'Unsupported protocol version', 400, { supported, requested });
}

function nameMatches(header: string | null, value: unknown) {
  if (!header || typeof value !== 'string') return false;
  if (!header.startsWith('=?base64?') || !header.endsWith('?=')) return header === value;
  return header === `=?base64?${Buffer.from(value).toString('base64')}?=`;
}
function checkHeaders(h: Headers, msg: Rpc, required: boolean) {
  const method = h.get('mcp-method');
  if ((required || method !== null) && method !== msg.method) return false;
  const name = h.get('mcp-name');
  if (!['tools/call', 'resources/read', 'prompts/get'].includes(msg.method)) return name === null;
  return (
    (!required && name === null) ||
    nameMatches(name, msg.method === 'resources/read' ? msg.params.uri : msg.params.name)
  );
}

type Session = {
  subject: string;
  client: string;
  expires: number;
  version: string;
  ready: boolean;
  timer: ReturnType<typeof setTimeout>;
};

export function protocol(now: () => number) {
  const sessions = new Map<string, Session>();
  function lookup(h: Headers, caller: Principal) {
    const sid = h.get('mcp-session-id');
    if (!sid) return new Response(null, { status: 400 });
    const session = sessions.get(sid);
    if (!session || session.expires <= now() || session.subject !== caller.subject || session.client !== caller.client)
      return new Response(null, { status: 404 });
    const version = h.get('mcp-protocol-version');
    if (version !== session.version) return new Response(null, { status: 400 });
    return session;
  }

  function begin(h: Headers, msg: Rpc, caller: Principal) {
    const init = initialize.safeParse(msg.params);
    if (!init.success || msg.id === undefined || h.has('mcp-session-id')) return invalid(msg.id);
    const requested = init.data.protocolVersion;
    if (h.has('mcp-protocol-version') && h.get('mcp-protocol-version') !== requested) return mismatch(msg.id);
    const version = legacy.includes(requested) ? requested : '2025-11-25';
    if (sessions.size >= 512) return new Response(null, { status: 503 });
    const sid = crypto.randomUUID();
    const timer = setTimeout(() => sessions.delete(sid), ttl).unref();
    sessions.set(sid, {
      subject: caller.subject,
      client: caller.client,
      version,
      expires: now() + ttl,
      ready: false,
      timer,
    });
    return complete(
      msg.id,
      false,
      { protocolVersion: version, capabilities, serverInfo: info },
      { 'Mcp-Session-Id': sid },
    );
  }

  function validateLegacy(h: Headers, msg: Rpc, caller: Principal) {
    if (msg.method === 'initialize') return begin(h, msg, caller);
    const session = lookup(h, caller);
    if (session instanceof Response) return session;
    if (msg.method === 'notifications/initialized' && msg.id === undefined) {
      session.ready = true;
      return new Response(null, { status: 202 });
    }
    if (!session.ready && msg.method !== 'ping') return failure(msg.id, -32600, 'Session not initialized');
    return false;
  }

  function validate(h: Headers, msg: Rpc, caller: Principal): boolean | Response {
    const version = h.get('mcp-protocol-version');
    const meta = msg.params._meta;
    const modernMeta = typeof meta === 'object' && meta !== null && versionKey in meta;
    const old =
      !modernMeta &&
      (version === null || legacy.includes(version)) &&
      (msg.method === 'initialize' || h.has('mcp-session-id') || version !== null);
    if (!checkHeaders(h, msg, !old)) return mismatch(msg.id);
    if (old) return validateLegacy(h, msg, caller);
    if (!version) return mismatch(msg.id);
    const parsed = metadata.safeParse(meta);
    if (!parsed.success) return invalid(msg.id);
    if (parsed.data[versionKey] !== version) return mismatch(msg.id);
    if (version !== modern) return unsupported(msg.id, version);
    if (h.has('mcp-session-id')) return invalid(msg.id);
    return true;
  }

  function other(method: string, h: Headers, caller: Principal) {
    if (method === 'DELETE' || h.has('mcp-session-id')) {
      const session = lookup(h, caller);
      if (session instanceof Response) return session;
      if (method === 'DELETE') {
        clearTimeout(session.timer);
        sessions.delete(h.get('mcp-session-id') ?? '');
        return new Response(null, { status: 204 });
      }
    }
    return new Response(null, { status: 405, headers: { Allow: 'POST, DELETE' } });
  }
  return { validate, other };
}
