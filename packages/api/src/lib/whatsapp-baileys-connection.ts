/**
 * WhatsApp (Baileys) connection settings saved on the instance, shared by every `plugin.connect()` call site
 * that builds options from a persisted row: the create, connect and restart routes (routes/v2/instances.ts)
 * and Omni's own reconnects (plugins/instance-monitor.ts). See GH #310, #1211, #1280, #1683.
 */

import type { Instance } from '@omni/db';
import { applyInboundReplyContextOption } from './inbound-reply-context';

const SOCKET_SETTINGS = ['historyIdentity', 'syncFullHistory', 'markOnlineOnConnect'] as const;

/** Subset of the instances row carrying the persisted Baileys settings. */
export type WhatsAppBaileysConnectionSource = { channel: string } & {
  [K in (typeof SOCKET_SETTINGS)[number] | 'downloadMediaOnSync' | 'inboundReplyContext']?: Instance[K] | null;
};

/** Adds the saved settings to connect options; a connect body's `whatsapp` still overrides them. */
export function applyWhatsAppBaileysOptions(
  options: Record<string, unknown>,
  instance: WhatsAppBaileysConnectionSource,
): void {
  if (instance.channel !== 'whatsapp-baileys') return;
  // Decides media download for the history WhatsApp pushes after pairing (#1280).
  options.downloadMediaOnSync = instance.downloadMediaOnSync === true;
  applyInboundReplyContextOption(options, instance);
  // An unset key would replace the plugin's own default with nothing.
  const saved = SOCKET_SETTINGS.filter((key) => instance[key] != null).map((key) => [key, instance[key]]);
  if (saved.length === 0) return;
  options.whatsapp = {
    ...Object.fromEntries(saved),
    ...(options.whatsapp as Record<string, unknown> | undefined),
  };
}
