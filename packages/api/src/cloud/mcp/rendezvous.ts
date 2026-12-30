import { createPublicKey, verify } from 'node:crypto';
import { z } from 'zod/v4';
import { type Principal, read, write } from './auth';

const key = z.string().regex(/^[0-9a-f]{128}$/);
const ref = z.uuidv4().lowercase();
const common = { invitation: ref, peer: key, expiresAt: z.int().positive(), nonce: ref };
const proof = z.string().regex(/^[0-9a-f]{128}$/);
const open = z.strictObject({ ...common, action: z.literal('open') });
const approve = z.strictObject({
  ...common,
  action: z.literal('approve'),
  requestId: ref,
  workspace: key,
  ip: z.ipv4(),
  port: z.int().min(1).max(65535),
});
const start = z.strictObject({ control: z.discriminatedUnion('action', [open, approve]), proof });
const join = z.strictObject({ control: z.strictObject({ ...common, owner: key }), proof });
const poll = z.strictObject({ control: z.strictObject(common), proof });

const tools = {
  start: {
    scope: write,
    schema: start,
    description: 'Open an invitation on the owning Omni or publish its locally signed approval.',
  },
  join: { scope: write, schema: join, description: 'Present a workspace public key for local confirmation.' },
  status: {
    scope: read,
    schema: poll,
    description: 'Inspect your side of an invitation or collect an approved handoff once.',
  },
  cancel: { scope: write, schema: poll, description: 'Withdraw your pending invitation or request.' },
};
export const toolName = z.enum(['start', 'join', 'status', 'cancel']);
type Tool = z.infer<typeof toolName>;
export const catalog = Object.entries(tools).map(([name, tool]) => ({
  name,
  description: tool.description,
  inputSchema: z.toJSONSchema(tool.schema, { target: 'draft-7' }),
}));
export function requiredScope(name: Tool) {
  return tools[name].scope;
}

type Peer = { client: string; key: string };
type Approval = { control: z.infer<typeof approve>; proof: string; binding: string };
type Pair = {
  subject: string;
  owner: Peer;
  expiresAt: number;
  nonces: Set<string>;
  joined?: { workspace: Peer; requestId: string; approval?: Approval };
};
export type Transition = 'opened' | 'joined' | 'approved' | 'consumed' | 'cancelled' | 'expired';
type Control = z.infer<typeof poll>['control'];

// Flat, ASCII-only controls. No caller-defined objects or serialization order.
function authentic(resource: string, name: Tool, control: Control, proof: string, binding: string) {
  try {
    const point = Buffer.from(control.peer, 'hex');
    const publicKey = createPublicKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(0, 32).toString('base64url'),
        y: point.subarray(32).toString('base64url'),
      },
    });
    const fields = Object.keys(control).sort();
    const bytes = Buffer.from(JSON.stringify([resource, name, binding, control], fields));
    return verify('sha256', bytes, { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(proof, 'hex'));
  } catch {
    return false;
  }
}

function matches(peer: Peer | undefined, caller: Principal, key: string) {
  return peer?.client === caller.client && peer.key === key;
}

export const ttl = 300_000;

// All ownership checks and transitions are synchronous, including one-shot collection.
export function rendezvous(resource: string, now: () => number, emit: (event: Transition) => void) {
  const active = new Map<string, Pair>();
  // After removal retain only the invitation ID and deadline to reject re-opening.
  const used = new Map<string, number>();

  function expire() {
    const time = now();
    for (const [id, pair] of active) {
      if (pair.expiresAt > time) continue;
      active.delete(id);
      emit('expired');
    }
    for (const [id, until] of used) if (until <= time) used.delete(id);
  }

  function begin(caller: Principal, c: Control) {
    if (active.size >= 256 || used.size >= 4096 || used.has(c.invitation)) return null;
    used.set(c.invitation, c.expiresAt);
    setTimeout(expire, c.expiresAt - now()).unref();
    active.set(c.invitation, {
      subject: caller.subject,
      owner: { client: caller.client, key: c.peer },
      expiresAt: c.expiresAt,
      nonces: new Set([c.nonce]),
    });
    emit('opened');
    return { state: 'pending', invitation: c.invitation, expiresAt: c.expiresAt };
  }

  function attach(pair: Pair, caller: Principal, c: z.infer<typeof join>['control']) {
    if (pair.joined || pair.owner.key !== c.owner || pair.owner.key === c.peer || pair.owner.client === caller.client)
      return null;
    const requestId = crypto.randomUUID();
    pair.joined = { workspace: { client: caller.client, key: c.peer }, requestId };
    emit('joined');
    return { requestId };
  }

  function confirm(pair: Pair, caller: Principal, approval: Approval) {
    const { control: c } = approval;
    const pending = pair.joined;
    if (
      !matches(pair.owner, caller, c.peer) ||
      !pending ||
      pending.approval ||
      pending.requestId !== c.requestId ||
      pending.workspace.key !== c.workspace
    )
      return null;
    pending.approval = approval;
    emit('approved');
    return { state: 'approved' };
  }

  function inspect(pair: Pair, caller: Principal, c: Control, cancel: boolean) {
    const owner = matches(pair.owner, caller, c.peer);
    const pending = pair.joined;
    if (!owner && !matches(pending?.workspace, caller, c.peer)) return null;
    if (cancel) {
      active.delete(c.invitation);
      emit('cancelled');
      return { state: 'cancelled' };
    }
    if (!pending) return { state: 'pending' };
    if (owner)
      return {
        state: pending.approval ? 'approved' : 'requested',
        requestId: pending.requestId,
        workspace: pending.workspace.key,
      };
    if (!pending.approval) return { state: 'pending' };
    active.delete(c.invitation);
    emit('consumed');
    return { state: 'approved', receipt: pending.approval };
  }

  type Command = z.infer<(typeof tools)[Tool]['schema']>;
  function transition(name: Tool, { control: c, proof }: Command, caller: Principal) {
    expire();
    const remaining = c.expiresAt - now();
    if (remaining <= 0 || remaining > ttl || !authentic(resource, name, c, proof, caller.binding)) return null;
    if (caller.expires <= now() || c.expiresAt <= now()) return null;
    if ('action' in c && c.action === 'open') return begin(caller, c);
    const pair = active.get(c.invitation);
    if (!pair || pair.subject !== caller.subject || pair.expiresAt !== c.expiresAt) return null;
    if (pair.nonces.has(c.nonce) || (pair.nonces.size >= 512 && name !== 'cancel')) return null;
    const result = apply(pair, caller, name, { control: c, proof });
    if (result) pair.nonces.add(c.nonce);
    return result;
  }

  function apply(pair: Pair, caller: Principal, name: Tool, { control: c, proof }: Command) {
    if ('owner' in c) return attach(pair, caller, c);
    if ('action' in c)
      return c.action === 'approve' ? confirm(pair, caller, { control: c, proof, binding: caller.binding }) : null;
    return inspect(pair, caller, c, name === 'cancel');
  }

  return (name: Tool, args: unknown, caller: Principal) => {
    const input = tools[name].schema.safeParse(args);
    return input.success ? transition(name, input.data, caller) : undefined;
  };
}
