import { createHash } from 'node:crypto';
import type { ChannelPlugin } from '@omni/channel-sdk';
import type { EventBus, OmniEvent } from '@omni/core';
import {
  DOCTOR_APPROVAL_COMPLETED,
  DOCTOR_WHATSAPP_CHANNEL,
  buildSubject,
  createLogger,
  doctorWhatsAppMessageSchema,
} from '@omni/core';
import type { Database, Instance } from '@omni/db';
import { z } from 'zod';
import { withIdempotency } from '../lib/idempotency';
import type { Services } from '../services';
import {
  doctorCallbackSource,
  doctorCompletionEventSchema,
  doctorReplyToken,
} from '../services/doctor-approval-callback';
import { type DoctorAnswerConfig, DoctorClient } from '../services/doctor-client';
import { runTenantWorkDb, trustedEnvelopeTenant } from '../tenancy/worker-tenant-context';
import { awaitDoctorAudioTranscription, isInboundTooStale } from './agent-dispatcher';
import { getPlugin } from './loader';

const log = createLogger('doctor-answer-mode');
const channel = DOCTOR_WHATSAPP_CHANNEL;
const unableToTranscribe = 'Não consegui transcrever o áudio. Pode reenviá-lo ou mandar uma mensagem de texto?';
const identityRequired = 'Abra a conversa na web com seu Automagik ID e confirme seu número de WhatsApp.';
const outcomeText = {
  approved: 'Aprovação confirmada.',
  declined: 'Solicitação recusada.',
  expired: 'A solicitação expirou.',
};

const phoneSchema = z.string().regex(/^\+?[1-9]\d{6,14}(?![\s\S])/);
type Inbound = z.infer<typeof doctorWhatsAppMessageSchema>;
type DoctorInstance = Pick<Instance, 'id' | 'accessMode' | 'inboundMaxAgeMinutes'>;

function phoneFromChat(chatId: string): string | undefined {
  const digits = chatId.match(/^([1-9]\d{6,14})(?::\d+)?@s\.whatsapp\.net$/)?.[1];
  return digits ? `+${digits}` : undefined;
}

function digest(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

interface DoctorAnswerDependencies {
  answer: DoctorClient['answer'];
  transcribe: (message: Inbound, tenantId: string | undefined) => Promise<string | null>;
  resolvePhone: (message: Inbound, tenantId: string | undefined) => Promise<string | undefined>;
  activeInstance: (tenantId: string | undefined) => Promise<DoctorInstance | null>;
  canReply: (instance: DoctorInstance, phone: string, tenantId: string | undefined) => Promise<boolean>;
  send: (chatId: string, text: string, deliveryId: string) => Promise<void>;
}

async function readMessage(deps: DoctorAnswerDependencies, inbound: Inbound, tenantId: string | undefined) {
  if (inbound.content.type === 'text') return inbound.content.text;
  try {
    return (await deps.transcribe(inbound, tenantId))?.trim() || null;
  } catch {
    log.warn('Doctor audio transcription unavailable');
    return null;
  }
}

async function answerInbound(config: DoctorAnswerConfig, deps: DoctorAnswerDependencies, event: OmniEvent) {
  if (event.metadata.ingestMode !== 'realtime' || event.metadata.source !== `channel:${channel}`) return;
  const parsed = doctorWhatsAppMessageSchema.safeParse(event.payload);
  if (!parsed.success) return;
  const inbound = parsed.data;
  const tenantId = trustedEnvelopeTenant(event);
  const instance = await deps.activeInstance(tenantId);
  if (!instance || isInboundTooStale(inbound.rawPayload, instance.inboundMaxAgeMinutes).stale) return;

  const { chatId, externalId } = inbound;
  const turnId = digest(tenantId ?? '', config.instanceId, externalId);
  const phone = await deps.resolvePhone(inbound, tenantId);
  if (phone && !(await deps.canReply(instance, phone, tenantId))) return;
  const message = phone ? await readMessage(deps, inbound, tenantId) : null;
  let reply = identityRequired;
  if (!phone && instance.accessMode === 'allowlist') return;
  if (phone && !message) reply = unableToTranscribe;
  if (phone && message) {
    const replyToken = doctorReplyToken(config.replyKey, { instanceId: config.instanceId, chatId, turnId, tenantId });
    reply = (await deps.answer({ phone, turnId, message: message.slice(0, 4000), replyToken })) ?? identityRequired;
  }
  if (reply) await deps.send(chatId, reply, turnId);
}

async function notifyCompletion(config: DoctorAnswerConfig, deps: DoctorAnswerDependencies, event: OmniEvent) {
  if (event.metadata.source !== doctorCallbackSource) return;
  const parsed = doctorCompletionEventSchema.safeParse(event.payload);
  if (!parsed.success) return;
  const { address, approvalId, outcome } = parsed.data;
  const tenantId = trustedEnvelopeTenant(event);
  if (address.instanceId !== config.instanceId || address.tenantId !== tenantId) return;
  if (!(await deps.activeInstance(tenantId))) return;

  // The approval authority sets the decision. The original turn can be finished already.
  const deliveryId = digest(tenantId ?? '', config.instanceId, address.turnId, approvalId);
  await deps.send(address.chatId, outcomeText[outcome], deliveryId);
}

/** Register the opt-in answer_mode profile against the dedicated instance's event subjects. */
export async function startDoctorAnswerMode(bus: EventBus, config: DoctorAnswerConfig, deps: DoctorAnswerDependencies) {
  const accept = (event: OmniEvent) =>
    event.metadata.instanceId === config.instanceId && event.metadata.channelType === channel;

  const inbound = await bus.subscribePattern(
    buildSubject('message.received', channel, config.instanceId),
    async (event) => {
      if (!accept(event) || event.type !== 'message.received') return;
      try {
        await answerInbound(config, deps, event);
      } catch {
        // The event bus retains failure details on retries and dead letters.
        throw new Error('Doctor answer mode could not process the message');
      }
    },
    { durable: `doctor-answer-${config.instanceId}`, startFrom: 'new', ackWaitMs: 160_000, maxRetries: 5 },
  );

  try {
    const completion = await bus.subscribePattern(
      buildSubject(DOCTOR_APPROVAL_COMPLETED, channel, config.instanceId),
      async (event) => {
        if (!accept(event) || event.type !== DOCTOR_APPROVAL_COMPLETED) return;
        try {
          await notifyCompletion(config, deps, event);
        } catch {
          throw new Error('Doctor approval confirmation could not be delivered');
        }
      },
      { durable: `doctor-approval-${config.instanceId}`, startFrom: 'new', maxRetries: 12, retryDelayMs: 5_000 },
    );

    return async () => {
      await Promise.all([inbound.unsubscribe(), completion.unsubscribe()]);
    };
  } catch (error) {
    await inbound.unsubscribe();
    throw error;
  }
}

async function resolveWhatsAppPhone(
  services: Pick<Services, 'chats'>,
  db: Database,
  instanceId: string,
  inbound: Inbound,
  tenantId: string | undefined,
): Promise<string | undefined> {
  const fromChat = phoneFromChat(inbound.chatId);
  if (fromChat) return fromChat;
  const annotated = phoneSchema.safeParse(inbound.rawPayload.resolvedSenderPhone);
  if (annotated.success) return `+${annotated.data.replace(/^\+/, '')}`;
  const mapped = await runTenantWorkDb(db, tenantId, () => services.chats.findLidMapping(instanceId, inbound.chatId));
  return mapped ? phoneFromChat(mapped) : undefined;
}

export function buildDoctorAnswerDependencies(
  services: Services,
  db: Database,
  config: DoctorAnswerConfig,
  options: {
    request?: typeof fetch;
    resolvePlugin?: (channelId: string) => Promise<Pick<ChannelPlugin, 'getStatus' | 'sendMessage'> | undefined>;
  } = {},
): DoctorAnswerDependencies {
  const { instanceId } = config;
  const doctor = new DoctorClient(config, options.request);
  const resolvePlugin = options.resolvePlugin ?? getPlugin;
  return {
    answer: (input) => doctor.answer(input),
    transcribe: (message, tenantId) =>
      awaitDoctorAudioTranscription(services, instanceId, message.chatId, message.externalId, tenantId),
    resolvePhone: (message, tenantId) => resolveWhatsAppPhone(services, db, instanceId, message, tenantId),
    activeInstance: async (tenantId) => {
      const instance = await runTenantWorkDb(db, tenantId, () =>
        services.agentRunner.getInstanceWithProvider(instanceId),
      );
      return instance?.channel === channel && instance.isActive ? instance : null;
    },
    canReply: async (instance, phone, tenantId) =>
      (await services.access.checkAccess(instance, phone.slice(1), channel, tenantId)).allowed,
    send: async (chatId, text, deliveryId) => {
      const plugin = await resolvePlugin(channel);
      if (!plugin || (await plugin.getStatus(instanceId)).state !== 'connected') {
        throw new Error('Doctor WhatsApp instance is disconnected');
      }
      // Check connection before claiming. Once sending has started, the common at-most-once
      // guard avoids a repeated confirmation if the platform accepted it before a crash.
      await withIdempotency(db, deliveryId, 'doctor-whatsapp-reply', async () => {
        const sent = await plugin.sendMessage(instanceId, { to: chatId, content: { type: 'text', text } });
        if (!sent.success) throw new Error('Doctor WhatsApp send failed');
      });
    },
  };
}
