import { createHmac } from 'node:crypto';
import { type OmniEvent, brokeredFetch, classifyEnvelope, createLogger, serializeWebhookEnvelope } from '@omni/core';
import { z } from 'zod';
import { type ConnectionConfig, legacyOnly } from './config';
import { channels, type currentConnection } from './store';

const log = createLogger('instance-connection');
const id = z.string().min(1);
const message = z.object({
  externalId: id,
  chatId: id,
  from: id,
  senderName: z.string().optional(),
  chatName: z.string().optional(),
  threadId: id.optional(),
  replyToId: id.optional(),
  content: z.object({ type: id, text: z.string().optional() }),
});
const inbound = z.object({
  id: z.string().uuid(),
  type: z.literal('message.received'),
  timestamp: z.number().int().positive(),
  metadata: z.object({
    instanceId: z.string().uuid(),
    channelType: z.enum(channels),
    source: id,
    ingestMode: z.literal('realtime'),
    correlationId: id,
    test: z.never().optional(),
    producingKeyId: z.never().optional(),
  }),
  payload: message.extend({
    senderInstanceId: z.string().optional(),
    isFromMe: z.literal(false).optional(),
    rawPayload: z
      .object({
        isFromMe: z.literal(false).optional(),
        key: z.object({ fromMe: z.literal(false).optional() }).optional(),
      })
      .optional(),
  }),
});

function trustedMessage(event: OmniEvent, config: ConnectionConfig) {
  if (!legacyOnly() || classifyEnvelope(event.metadata).world !== 'legacy') return null;
  const parsed = inbound.safeParse(event);
  if (!parsed.success) return null;
  const { metadata, payload } = parsed.data;
  const { instanceId, channelType, source } = metadata;
  if (
    !config.instanceIds.includes(instanceId) ||
    source !== `channel:${channelType}` ||
    payload.senderInstanceId === instanceId
  )
    return null;
  return parsed.data;
}

// Only the engine's durable consumer receives this closure. Action config,
// manual executions and template substitution never get a signing capability.
export function connectionDelivery(
  config: ConnectionConfig,
  load: (instanceId: string) => ReturnType<typeof currentConnection>,
  claim: (eventId: string, subscriptionId: string) => Promise<boolean>,
  request = brokeredFetch,
) {
  return async (event: OmniEvent) => {
    const incoming = trustedMessage(event, config);
    if (!incoming) return;
    const {
      id,
      timestamp,
      payload,
      metadata: { instanceId, channelType },
    } = incoming;
    const connection = await load(instanceId);
    if (
      !connection ||
      connection.channel !== channelType ||
      timestamp < connection.createdAt.getTime() ||
      timestamp > Date.now()
    )
      return;
    const { subscriptionId } = connection;
    if (!(await claim(id, subscriptionId))) return;
    const live = await load(instanceId);
    if (!live || live.subscriptionId !== subscriptionId || live.expiresAt.getTime() <= Date.now()) return;
    const body = serializeWebhookEnvelope(incoming, message.parse(payload));
    const signature = createHmac('sha256', live.secret).update(body).digest('hex');
    try {
      const response = await request(config.callback, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        body,
        headers: {
          'Content-Type': 'application/json',
          'X-Omni-Event-Id': id,
          'X-Omni-Delivery-Id': `${id}:${subscriptionId}:0`,
          'X-Omni-Subscription-Id': subscriptionId,
          'X-Omni-Signature-256': `sha256=${signature}`,
        },
        egress: { tenantId: '(unbound)', actorCredentialId: null, integration: 'automations.webhook' },
      });
      void response.body?.cancel().catch(() => {});
      if (!response.ok || response.redirected) throw new Error();
    } catch {
      // Same at-most-once policy as ordinary automation executions.
      log.warn('Connection delivery failed', { subscriptionId, eventId: id });
    }
  };
}
