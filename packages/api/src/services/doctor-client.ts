import { isIP } from 'node:net';
import { classifyResolvedAddress, doctorApprovalLink, doctorApprovalUnavailable } from '@omni/core';
import { z } from 'zod';

const httpsUrl = z.string().refine((value) => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: URL parsing can silently strip these characters.
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.href.includes('#')) return false;
  if (value !== url.href && value !== url.origin) return false;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return !isIP(host) || classifyResolvedAddress(host) === null;
});
export const doctorCredentialSchema = z
  .string()
  .min(32)
  .regex(/^[!-~]+$/);
const configSchema = z.object({
  instanceId: z
    .string()
    .uuid()
    .transform((id) => id.toLowerCase()),
  identityUrl: httpsUrl,
  bridgeToken: doctorCredentialSchema,
  routerOrigin: httpsUrl.pipe(z.string().refine((value) => new URL(value).origin === value)),
  routerToken: doctorCredentialSchema,
  replyKey: doctorCredentialSchema,
});

export type DoctorAnswerConfig = z.infer<typeof configSchema>;
export type DoctorRequest = (url: string, init: RequestInit) => Promise<Response>;

export function readDoctorAnswerConfig(): DoctorAnswerConfig | undefined {
  if (!process.env.OMNI_DOCTOR_INSTANCE_ID) return undefined;

  const config = configSchema.safeParse({
    instanceId: process.env.OMNI_DOCTOR_INSTANCE_ID,
    identityUrl: process.env.OMNI_DOCTOR_IDENTITY_URL,
    bridgeToken: process.env.OMNI_DOCTOR_BRIDGE_TOKEN,
    routerOrigin: process.env.OMNI_DOCTOR_ROUTER_ORIGIN,
    routerToken: process.env.OMNI_DOCTOR_ROUTER_TOKEN,
    replyKey: process.env.OMNI_DOCTOR_REPLY_KEY,
  });
  if (!config.success) throw new Error('Incomplete or invalid Doctor answer mode configuration');
  return config.data;
}

/** The identity bridge returns the verified identity already used by the web Doctor. */
const identitySchema = z.object({
  issuer: httpsUrl,
  subject: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[!-~]+$/),
  invite: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
  session: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[A-Za-z0-9_.~=-]+$/)
    .optional(),
});

const turnIdSchema = z.string().min(1);
const turnResultSchema = z.object({ turnId: turnIdSchema });
const textFrameSchema = z.object({ text: z.string().max(65_536) });
const cardElementSchema = z.object({ type: z.string(), props: z.unknown() });
const cardSpecSchema = z.object({ elements: z.record(z.unknown()) });
const candidateSchema = z.object({
  type: z.string().optional(),
  approvalId: z.unknown(),
  apUrl: z.unknown(),
  approveUrl: z.unknown(),
  props: z.unknown(),
});

const MAX_JSON_BYTES = 64 * 1024;
const MAX_STREAM_BYTES = 512 * 1024;
const FRAME_END = /\r?\n\r?\n/;

async function readDoctorJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Doctor JSON response missing body');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > MAX_JSON_BYTES) throw new Error('Doctor JSON response exceeded its size limit');
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function approvalCandidates(value: unknown): unknown[] {
  const card = cardSpecSchema.safeParse(value);
  if (card.success) {
    return Object.values(card.data.elements).flatMap((element) => {
      const parsed = cardElementSchema.safeParse(element);
      return parsed.success && parsed.data.type === 'ApprovalCard' ? [parsed.data.props] : [];
    });
  }
  const parsed = candidateSchema.safeParse(value);
  if (!parsed.success) return [];
  const { type, props, approvalId, apUrl, approveUrl } = parsed.data;
  if (type === 'ApprovalCard') return [props === undefined ? value : props];
  return approvalId !== undefined || apUrl !== undefined || approveUrl !== undefined ? [value] : [];
}

function readDoctorFrame(frame: string): { event: string | undefined; data: unknown } {
  const lines = frame.split(/\r?\n/);
  const event = lines
    .find((line) => line.startsWith('event:'))
    ?.slice(6)
    .trim();
  const data = lines
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
  if (!['text', 'card', 'approval', 'elicitation'].includes(event ?? '')) return { event, data: undefined };
  try {
    return { event, data: JSON.parse(data) };
  } catch {
    throw new Error('Invalid Doctor stream frame');
  }
}

async function* readDoctorFrames(body: NonNullable<Response['body']>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let size = 0;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      size += value.byteLength;
      if (size > MAX_STREAM_BYTES) throw new Error('Doctor stream exceeded its size limit');
      buffer += decoder.decode(value, { stream: true });
      for (let match = FRAME_END.exec(buffer); match; match = FRAME_END.exec(buffer)) {
        yield readDoctorFrame(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function readDoctorReply(body: NonNullable<Response['body']>): Promise<string> {
  const parts: string[] = [];
  const links: string[] = [];
  let invalidApproval = false;

  for await (const { event, data } of readDoctorFrames(body)) {
    if (event === 'done') return formatDoctorReply(parts, links, invalidApproval);
    if (event === 'error') throw new Error('Doctor could not complete the turn');
    if (event === 'text') parts.push(textFrameSchema.parse(data).text);
    const candidates = event === 'approval' || event === 'elicitation' ? [data] : approvalCandidates(data);
    for (const candidate of candidates) {
      const link = doctorApprovalLink(candidate);
      if (link) links.push(link);
      else invalidApproval = true;
    }
  }
  throw new Error('Doctor stream ended without completing the turn');
}

function formatDoctorReply(parts: string[], links: string[], invalidApproval: boolean): string {
  if (invalidApproval) return doctorApprovalUnavailable;
  if (links.length) return `Revise e confirme a solicitação:\n${[...new Set(links)].join('\n')}`;
  return parts.join('\n\n').trim();
}

export class DoctorClient {
  constructor(
    private readonly config: DoctorAnswerConfig,
    private readonly request?: DoctorRequest,
  ) {}

  private makeRequest(url: string, init: RequestInit): Promise<Response> {
    return this.request ? this.request(url, init) : fetch(url, init);
  }

  async answer(input: { phone: string; turnId: string; message: string; replyToken: string }): Promise<string | null> {
    turnIdSchema.parse(input.turnId);
    const identityResponse = await this.makeRequest(this.config.identityUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.config.bridgeToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ phone: input.phone }),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if ([403, 404, 409].includes(identityResponse.status)) return null;
    if (!identityResponse.ok) throw new Error('Doctor identity lookup failed');
    const identity = identitySchema.parse(await readDoctorJson(identityResponse));

    const headers = new Headers({
      authorization: `Bearer ${this.config.routerToken}`,
      'x-doctor-issuer': identity.issuer,
      'x-doctor-subject': identity.subject,
      'x-doctor-invite': identity.invite,
      'x-doctor-session': identity.session ?? '',
    });
    const turnHeaders = new Headers(headers);
    turnHeaders.set('content-type', 'application/json');
    const created = await this.makeRequest(`${this.config.routerOrigin}/v1/doctor/message`, {
      method: 'POST',
      headers: turnHeaders,
      body: JSON.stringify({
        turnId: input.turnId,
        action: 'chat',
        message: input.message,
        originChannel: 'whatsapp',
        replyToken: input.replyToken,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!created.ok || turnResultSchema.parse(await readDoctorJson(created)).turnId !== input.turnId) {
      throw new Error('Doctor did not accept the turn');
    }
    headers.set('accept', 'text/event-stream');
    const response = await this.makeRequest(
      `${this.config.routerOrigin}/v1/doctor/stream?turn=${encodeURIComponent(input.turnId)}`,
      {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(90_000),
      },
    );
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      throw new Error('Doctor stream unavailable');
    }
    return readDoctorReply(response.body);
  }
}
