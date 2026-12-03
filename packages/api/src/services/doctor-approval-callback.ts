import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  DOCTOR_APPROVAL_COMPLETED,
  DOCTOR_WHATSAPP_CHANNEL,
  doctorApprovalCompletionSchema,
  doctorDirectChatSchema,
} from '@omni/core';
import type { EventBus } from '@omni/core';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { doctorApprovalRateLimitMiddleware } from '../middleware/rate-limit';
import type { AppVariables } from '../types';
import { type DoctorAnswerConfig, doctorCredentialSchema } from './doctor-client';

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

const callbackCredentialsSchema = z.object({ bridgeToken: doctorCredentialSchema, replyKey: doctorCredentialSchema });

function hash(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function sign(key: string, body: string): string {
  return createHmac('sha256', key).update(body).digest('base64url');
}

export function doctorReplyToken(key: string, address: ReplyAddress): string {
  const body = Buffer.from(JSON.stringify(address)).toString('base64url');
  return `${body}.${sign(key, body)}`;
}

function verifyReplyAddress(instanceId: string, replyKey: string, token: string): ReplyAddress | undefined {
  const [body, signature] = token.split('.');
  if (!body || !signature || !timingSafeEqual(hash(signature), hash(sign(replyKey, body)))) return;
  try {
    const address = replyAddressSchema.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
    if (address.instanceId === instanceId) return address;
  } catch {
    return undefined;
  }
}

/** The bridge calls this after the approval authority settles the original turn. */
export function createDoctorApprovalCallback(config: DoctorAnswerConfig, bus: EventBus) {
  const credentials = callbackCredentialsSchema.safeParse(config);
  if (!credentials.success) throw new Error('Invalid Doctor approval callback credentials');
  const { instanceId } = config;
  const { bridgeToken, replyKey } = credentials.data;
  const authorizationHash = hash(`Bearer ${bridgeToken}`);
  const routes = new Hono<{ Variables: AppVariables }>();

  return routes.post(
    '/doctor/approval-completed',
    bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: 'Payload too large' }, 413) }),
    async (c, next) => {
      if (!timingSafeEqual(hash(c.req.header('authorization') ?? ''), authorizationHash)) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      await next();
    },
    doctorApprovalRateLimitMiddleware,
    async (c) => {
      const parsed = callbackBodySchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: 'Invalid approval completion' }, 400);

      const { approvalId, outcome, replyToken } = parsed.data;
      const address = verifyReplyAddress(instanceId, replyKey, replyToken);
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
    },
  );
}
