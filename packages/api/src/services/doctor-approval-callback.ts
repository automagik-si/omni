import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  DOCTOR_APPROVAL_COMPLETED,
  DOCTOR_WHATSAPP_CHANNEL,
  doctorApprovalCompletionSchema,
  doctorDirectChatSchema,
} from '@omni/core';
import type { EventBus } from '@omni/core';
import { Hono } from 'hono';
import { z } from 'zod';
import type { DoctorAnswerConfig } from './doctor-client';

export const doctorCallbackSource = 'doctor-approval-callback';

const replyAddressSchema = z.object({
  instanceId: z.string().uuid(),
  chatId: doctorDirectChatSchema,
  turnId: z.string().regex(/^[a-f0-9]{64}$/),
  tenantId: z.string().uuid().optional(),
});

type ReplyAddress = z.infer<typeof replyAddressSchema>;

export const doctorCompletionEventSchema = doctorApprovalCompletionSchema.extend({
  address: replyAddressSchema,
});

const callbackBodySchema = doctorApprovalCompletionSchema
  .extend({
    replyToken: z
      .string()
      .max(1024)
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/),
  })
  .strict();

function equal(left: string, right: string): boolean {
  const first = Buffer.from(left);
  const second = Buffer.from(right);
  return first.length === second.length && timingSafeEqual(first, second);
}

function sign(key: string, body: string): string {
  return createHmac('sha256', key).update(body).digest('base64url');
}

export function doctorReplyToken(key: string, address: ReplyAddress): string {
  const body = Buffer.from(JSON.stringify(address)).toString('base64url');
  return `${body}.${sign(key, body)}`;
}

function verifyReplyAddress(config: DoctorAnswerConfig, token: string): ReplyAddress | undefined {
  const [body, signature] = token.split('.');
  if (!body || !signature || !equal(signature, sign(config.replyKey, body))) return;
  try {
    const address = replyAddressSchema.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
    if (address.instanceId === config.instanceId) return address;
  } catch {
    return undefined;
  }
}

/** The bridge calls this after the approval authority settles the original turn. */
export function createDoctorApprovalCallback(config: DoctorAnswerConfig, bus: EventBus) {
  const routes = new Hono();

  return routes.post('/doctor/approval-completed', async (c) => {
    if (!equal(c.req.header('authorization') ?? '', `Bearer ${config.bridgeToken}`)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    const parsed = callbackBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid approval completion' }, 400);

    const { approvalId, outcome, replyToken } = parsed.data;
    const address = verifyReplyAddress(config, replyToken);
    if (!address) return c.json({ error: 'Invalid reply token' }, 403);
    try {
      await bus.publishGeneric(
        DOCTOR_APPROVAL_COMPLETED,
        { approvalId, outcome, address },
        {
          correlationId: address.turnId,
          instanceId: address.instanceId,
          tenantId: address.tenantId,
          channelType: DOCTOR_WHATSAPP_CHANNEL,
          source: doctorCallbackSource,
        },
      );
      return c.body(null, 202);
    } catch {
      return c.json({ error: 'Approval notification unavailable' }, 503);
    }
  });
}
