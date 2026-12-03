import { z } from 'zod';

export const DOCTOR_WHATSAPP_CHANNEL = 'whatsapp-baileys';
export const DOCTOR_APPROVAL_COMPLETED = 'system.doctor.approval_completed';
const APPROVAL_BASE = 'https://arca.automagik.si/ap/';

export const doctorApprovalIdSchema = z
  .string()
  .min(1)
  .refine((id) => !/[^A-Za-z0-9_-]/.test(id));
export const doctorDirectChatSchema = z.string().regex(/^\d+(?::\d+)?@(?:lid|s\.whatsapp\.net)(?![\s\S])/);

export const doctorApprovalCompletionSchema = z.object({
  approvalId: doctorApprovalIdSchema.pipe(z.string().max(256)),
  outcome: z.enum(['approved', 'declined', 'expired']),
});

export const doctorWhatsAppMessageSchema = z.object({
  externalId: z.string().min(1).max(256),
  chatId: doctorDirectChatSchema,
  content: z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string().trim().min(1) }),
    z.object({ type: z.literal('audio') }),
  ]),
  rawPayload: z
    .object({
      isFromMe: z.literal(false),
      isHistorySync: z.literal(false).optional(),
      resolvedSenderPhone: z.string().optional(),
    })
    .passthrough(),
});

const approvalFieldsSchema = z.object({
  approvalId: doctorApprovalIdSchema.optional(),
  apUrl: z.string().optional(),
  approveUrl: z.string().optional(),
  url: z.string().optional(),
});

export const doctorApprovalUnavailable = 'Não consegui abrir a aprovação. Tente novamente pelo chat na web.';

/** The supplied URL, when present, must be the exact canonical representation of the same ID. */
export function doctorApprovalLink(value: unknown): string | undefined {
  const approval = approvalFieldsSchema.safeParse(value);
  if (!approval.success) return undefined;
  const { approvalId, apUrl, approveUrl, url } = approval.data;
  const supplied = [apUrl, approveUrl, url].filter((item) => item !== undefined);
  const first = supplied[0];
  const id = approvalId ?? (first?.startsWith(APPROVAL_BASE) ? first.slice(APPROVAL_BASE.length) : undefined);
  if (!doctorApprovalIdSchema.safeParse(id).success) return undefined;
  const canonical = APPROVAL_BASE + id;
  return supplied.every((item) => item === canonical) ? canonical : undefined;
}
