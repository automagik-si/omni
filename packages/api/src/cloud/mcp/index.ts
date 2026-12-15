import { type Context, Hono } from 'hono';
import type { FetchImplementation } from 'jose';
import { z } from 'zod/v4';
import type { CloudIdentity } from '../app';
import { paths } from '../discovery';
import { type Principal, boundedJson, verifier } from './auth';
import { type Rpc, complete, discovery, failure, invalid, protocol, rpc } from './protocol';
import { type Transition, catalog, rendezvous, requiredScope, toolName } from './rendezvous';

const call = z.strictObject({ name: toolName, arguments: z.unknown(), _meta: z.object({}).optional() });
const list = z.strictObject({ _meta: z.object({}).optional() });
const cancelled = z.object({ requestId: z.union([z.int(), z.string()]) });

function unauthorized(challenge: string) {
  return new Response(null, { status: 401, headers: { 'WWW-Authenticate': challenge } });
}

function accepts(value: string | null) {
  const media = value
    ?.toLowerCase()
    .split(',')
    .filter((type) => !/;\s*q\s*=\s*0(?:\.0*)?\s*(;|$)/.test(type))
    .map((type) => type.split(';')[0]?.trim());
  return media?.includes('application/json') && media.includes('text/event-stream');
}

async function parse(req: Request) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type') ?? ''))
    return new Response(null, { status: 415 });
  if (!accepts(req.headers.get('accept'))) return new Response(null, { status: 406 });
  try {
    const parsed = rpc.safeParse(await boundedJson(req.body, 16384));
    return parsed.success ? parsed.data : failure(undefined, -32600, 'Invalid request');
  } catch (error) {
    return failure(undefined, -32700, 'Parse error', error instanceof RangeError ? 413 : 400);
  }
}

function dispatch(msg: Rpc, modern: boolean, caller: Principal, run: ReturnType<typeof rendezvous>, challenge: string) {
  const { id, method, params } = msg;
  if (id === undefined) {
    if (method === 'notifications/cancelled' && cancelled.safeParse(params).success)
      return new Response(null, { status: 202 });
    return new Response(null, { status: 400 });
  }
  if (method === 'server/discover' && modern) return complete(id, modern, discovery);
  if (method === 'ping') return complete(id, modern, {});
  if (method === 'tools/list') {
    if (!list.safeParse(params).success) return invalid(id);
    return complete(id, modern, { tools: catalog });
  }
  if (method !== 'tools/call') return failure(id, -32601, 'Method not found', modern ? 404 : 200);
  const parsed = call.safeParse(params);
  if (!parsed.success) return invalid(id);
  const scope = requiredScope(parsed.data.name);
  if (!caller.scopes.includes(scope)) {
    return new Response(null, {
      status: 403,
      headers: { 'WWW-Authenticate': `${challenge}, error="insufficient_scope", scope="${scope}"` },
    });
  }
  const result = run(parsed.data.name, parsed.data.arguments, caller);
  if (result === undefined) return invalid(id);
  const text = result ? JSON.stringify(result) : 'Attachment unavailable';
  return complete(id, modern, { content: [{ type: 'text', text }], isError: !result });
}

interface Options {
  now?: () => number;
  requestKeys?: FetchImplementation;
  onTransition?: (event: Transition) => void;
}

// Cloud validates this identity once for both discovery and the mounted handler.
export function createMcpApp(
  { publicUrl, issuer }: CloudIdentity,
  { now = Date.now, requestKeys, onTransition = () => {} }: Options = {},
) {
  const app = new Hono();
  const resource = `${publicUrl}/mcp`;
  const challenge = `Bearer resource_metadata="${publicUrl + paths.protectedResource}"`;
  const authorize = verifier(issuer, resource, now, requestKeys);
  const transport = protocol(now);
  const run = rendezvous(resource, now, onTransition);
  async function handle(req: Request) {
    const supplied = req.headers.get('origin');
    if (supplied !== null && supplied !== publicUrl) return new Response(null, { status: 403 });
    const caller = await authorize(req.headers.get('authorization'));
    if (!caller) return unauthorized(challenge);
    if (req.method !== 'POST') return transport.other(req.method, req.headers, caller);
    const msg = await parse(req);
    if (msg instanceof Response) return msg;
    if (caller.expires <= now()) return unauthorized(challenge);
    const modern = transport.validate(req.headers, msg, caller);
    if (modern instanceof Response) return modern;
    return dispatch(msg, modern, caller, run, challenge);
  }
  async function endpoint(c: Context) {
    const response = await handle(c.req.raw).catch(() => new Response(null, { status: 500 }));
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  return app.post('/', endpoint).all('/', endpoint);
}
