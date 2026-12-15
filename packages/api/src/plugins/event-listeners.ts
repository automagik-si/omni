/**
 * Event Bus Listeners
 *
 * Handles instance connection/disconnection and message events.
 * Updates database state and provides debug logging.
 */

import { type EventBus, classifyEnvelope, createLogger } from '@omni/core';
import type { Database } from '@omni/db';
import { chatIdMappings, chats, instances } from '@omni/db';
import { and, eq, isNull } from 'drizzle-orm';
import { sentryEnabled } from '../lib/sentry-scrub';
import { AgentReplayService, loadReplayMaxAgeMs, loadReplaySettleMs } from '../services/agent-replay';
import { ChatService } from '../services/chats';
import { isOwnerDmName, isRawJidName, isSelfChat, isValidDmChatName } from '../services/message-context';
import { PersonService } from '../services/persons';
import { runDetachedFromTenantScope, scopedHandle } from '../tenancy/tenant-scope';
import { runConsumerInTenantContext, trustedEnvelopeTenant } from '../tenancy/worker-tenant-context';
import { truncate } from '../utils/utf8';
import { emitConnectionGauge } from './connection-gauge';
import { clearQrCode } from './qr-store';

const instanceLog = createLogger('instance');
const messageLog = createLogger('message');
const lidLog = createLogger('lid-mapping');

const MAX_REMEMBERED_CONTACTS_PER_INSTANCE = 5000;
/**
 * Bounded per-instance cache of contact names announced via `custom.contacts.names`.
 * Preserves address-book names that arrive before a LID↔phone mapping or chat row exists
 * so late `canonicalId` resolution can replace a raw-JID chat name immediately.
 */
const rememberedContactNames = new Map<string, Map<string, string>>();

function rememberContactName(instanceId: string, jid: string, name: string): void {
  const safeName = truncate(name.trim(), 255)?.trim();
  if (!safeName || isRawJidName(safeName)) return;
  let perInstance = rememberedContactNames.get(instanceId);
  if (!perInstance) {
    perInstance = new Map();
    rememberedContactNames.set(instanceId, perInstance);
  }
  if (!perInstance.has(jid) && perInstance.size >= MAX_REMEMBERED_CONTACTS_PER_INSTANCE) {
    const oldestKey = perInstance.keys().next().value;
    if (oldestKey !== undefined) perInstance.delete(oldestKey);
  }
  perInstance.set(jid, safeName);
}

/**
 * Look up a remembered contact name (from `custom.contacts.names`) for any candidate JID,
 * in caller priority order (e.g. `[phoneJid, lidJid]`), skipping raw JIDs and excluded names.
 */
export function lookupRememberedContactName(
  instanceId: string,
  candidateJids: string[],
  excludeName?: string | null,
): string | null {
  const perInstance = rememberedContactNames.get(instanceId);
  if (!perInstance) return null;
  for (const jid of candidateJids) {
    if (!jid) continue;
    const name = perInstance.get(jid);
    if (!name || isRawJidName(name)) continue;
    if (excludeName && name === excludeName) continue;
    return name;
  }
  return null;
}

type InstanceOwnerRow = { profileName: string | null; ownerIdentifier: string | null };

async function loadInstanceOwner(db: Database, instanceId: string): Promise<InstanceOwnerRow | null> {
  const [row] = await db
    .select({ profileName: instances.profileName, ownerIdentifier: instances.ownerIdentifier })
    .from(instances)
    .where(eq(instances.id, instanceId))
    .limit(1);
  return row ?? null;
}

function isDmChatType(chatType: string | null | undefined): boolean {
  return chatType === 'dm' || chatType === 'direct';
}

function shouldReplaceDmName(
  currentName: string | null | undefined,
  owner: InstanceOwnerRow | null,
  externalId: string,
  canonicalId: string | null | undefined,
): boolean {
  if (!currentName) return true;
  if (isRawJidName(currentName)) return true;
  return isOwnerDmName(currentName, owner, externalId, canonicalId);
}

async function resolveNameForCanonicalizedDm(
  db: Database,
  instanceId: string,
  chat: { id: string; externalId: string; canonicalId: string | null },
  phoneJid: string,
  owner: InstanceOwnerRow | null,
): Promise<string | null> {
  const selfChat = isSelfChat(chat.externalId, owner?.ownerIdentifier) || isSelfChat(phoneJid, owner?.ownerIdentifier);
  const excludeOwnerName = selfChat ? null : (owner?.profileName ?? null);
  const candidates = [phoneJid, chat.externalId];

  // 1. Address-book name remembered from custom.contacts.names
  const remembered = lookupRememberedContactName(instanceId, candidates, excludeOwnerName);
  if (isValidDmChatName(remembered, owner, chat.externalId, phoneJid)) return remembered;

  // 2. Synced identity name from platform_identities (address-book / contact sync, else push name)
  const fromIdentity = await new PersonService(db, null).findContactNameByIdentities(instanceId, candidates, {
    excludeName: excludeOwnerName,
  });
  if (isValidDmChatName(fromIdentity, owner, chat.externalId, phoneJid)) return fromIdentity;

  // 3. Sibling chat name or non-owner participant displayName (contact push name)
  const fromChat = await new ChatService(db, null).resolveDmContactName(instanceId, chat.id, candidates, owner);
  if (isValidDmChatName(fromChat, owner, chat.externalId, phoneJid)) return fromChat;

  return null;
}

/**
 * Set up event listener for connection events
 * - Clears QR codes on connect
 * - Updates database with connection info (isActive, ownerIdentifier, profile)
 * - Triggers agent replay for missed messages on reconnect
 * - Handles disconnection (only marks inactive on explicit logout, updates lastSeenAt)
 */
export async function setupConnectionListener(eventBus: EventBus, db?: Database): Promise<void> {
  // Create replay service if db is available
  const replayService = db ? new AgentReplayService(db, eventBus, loadReplayMaxAgeMs(), loadReplaySettleMs()) : null;

  try {
    await eventBus.subscribe('instance.connected', async (event) => {
      const { instanceId, channelType, profileName, profilePicUrl, ownerIdentifier, teamId, actingUserId } =
        event.payload;

      // Clear QR code
      clearQrCode(instanceId);

      // Update database with connection info. The write runs in the envelope's
      // world (G5, ADR-0008): a tenant envelope opens a worker tenant scope and
      // the update goes through `scopedHandle` inside it; a legacy envelope runs
      // it on the ambient pool byte-identically; a malformed one is refused here
      // (quarantine — never processed globally) and lands in the catch.
      if (db) {
        try {
          await runConsumerInTenantContext(db, event, async () => {
            const handle = scopedHandle(db);
            const patch: Partial<typeof instances.$inferInsert> = {
              isActive: true,
              ownerIdentifier: ownerIdentifier || null,
              profileName: profileName || null,
              profilePicUrl: profilePicUrl || null,
              updatedAt: new Date(),
            };

            // Slack workspace identity (slack-personal-oauth): a manually
            // created instance has no team id until it connects, and an OAuth
            // re-authorization upserts by (team, user) — so the workspace is
            // persisted on every connect that reports one.
            if (teamId) patch.slackTeamId = teamId;

            await handle.update(instances).set(patch).where(eq(instances.id, instanceId));

            // The acting user, in contrast, is written ONCE: the row's own
            // identity must not be repointed at whoever connected last. The
            // write-once rule lives in the predicate, not in a preceding read:
            // every API process runs its own unqueued `instance.connected`
            // consumer, so two handlers can read NULL concurrently and the
            // later write would win. `WHERE slack_user_id IS NULL` makes the
            // second write a no-op instead.
            if (actingUserId) {
              await handle
                .update(instances)
                .set({ slackUserId: actingUserId })
                .where(and(eq(instances.id, instanceId), isNull(instances.slackUserId)));
            }
          });
        } catch (dbError) {
          instanceLog.error('Failed to update database', { instanceId, error: String(dbError) });
        }
      }

      instanceLog.info('Connected', { instanceId, channel: channelType, profileName: profileName || 'unknown' });

      // Sentry metric: emit instance connection gauge
      if (db && sentryEnabled()) {
        emitConnectionGauge(db).catch(() => {});
      }

      // Trigger agent replay for missed messages (fire-and-forget).
      //
      // G5 (ADR-0008): replay interleaves DB pages with `message.received`
      // PUBLISHES, so it cannot be wrapped in one `runConsumerInTenantContext`
      // scope — the tenant is derived as a VALUE and threaded, and the service
      // scopes each discrete block itself. A legacy envelope threads `undefined`
      // and every block stays ambient, byte-identical to pre-G5; a quarantined
      // envelope throws before the replay starts and is dropped, never replayed
      // globally.
      //
      // The whole fire-and-forget runs DETACHED (G4 leg-2 rule): a background
      // continuation must never be able to borrow the handler's ALS scope, in
      // either world.
      if (replayService) {
        void runDetachedFromTenantScope(async () =>
          replayService.onInstanceConnect(instanceId, trustedEnvelopeTenant(event)),
        ).catch((err) => {
          instanceLog.warn('Agent replay failed', { instanceId, error: String(err) });
        });
      }
    });

    // Handle disconnection events
    await eventBus.subscribe('instance.disconnected', async (event) => {
      const { instanceId, channelType, willReconnect, reason } = event.payload;

      // Only mark inactive if EXPLICITLY logged out by WhatsApp
      // Normal disconnects (graceful shutdown, network issues) should NOT mark inactive
      // so the instance can auto-reconnect on next startup
      const isLoggedOut = reason?.toLowerCase().includes('logged out');

      if (db && isLoggedOut) {
        try {
          // Same worker-tenant boundary as the connect handler above.
          await runConsumerInTenantContext(db, event, async () => {
            await scopedHandle(db)
              .update(instances)
              .set({
                isActive: false,
                updatedAt: new Date(),
              })
              .where(eq(instances.id, instanceId));
          });
          instanceLog.info('Marked inactive (logged out)', { instanceId });
        } catch (dbError) {
          instanceLog.error('Failed to update database', { instanceId, error: String(dbError) });
        }
      }

      // Update lastSeenAt on any disconnect so the next replay window is accurate.
      // Same threaded-tenant conversion as the connect handler above — one DB
      // block, in the envelope's world.
      if (replayService) {
        void runDetachedFromTenantScope(async () =>
          replayService.updateLastSeenAt(instanceId, undefined, trustedEnvelopeTenant(event)),
        ).catch((err) => {
          instanceLog.warn('Failed to update lastSeenAt on disconnect', { instanceId, error: String(err) });
        });
      }

      instanceLog.info('Disconnected', {
        instanceId,
        channel: channelType,
        willReconnect,
        reason: reason || 'unknown',
      });

      // Sentry metric: emit instance connection gauge
      if (db && sentryEnabled()) {
        emitConnectionGauge(db).catch(() => {});
      }
    });
  } catch (error) {
    instanceLog.warn('Failed to set up connection listener', { error: String(error) });
  }
}

/**
 * Set up event listener for message.received events
 * Logs full message payload for debugging
 *
 * Set DEBUG_PAYLOADS=true to see full raw Baileys payloads
 */
export async function setupMessageListener(eventBus: EventBus): Promise<void> {
  try {
    await eventBus.subscribe('message.received', async (event) => {
      const { externalId, chatId, from, content, rawPayload } = event.payload;
      const { instanceId, channelType } = event.metadata;
      messageLog.info('Received', { instanceId, channel: channelType, from, chatId, externalId });
      messageLog.debug('Payload', { instanceId, content: JSON.stringify(content) });

      // DEBUG: Show full raw Baileys payload
      if (process.env.DEBUG_PAYLOADS === 'true' && rawPayload) {
        messageLog.debug('Raw payload', { instanceId, rawPayload });
      }
    });
    messageLog.info('Listening for message.received events');
  } catch (error) {
    messageLog.warn('Failed to set up message listener', { error: String(error) });
  }
}

async function backfillCanonicalChatAndName(
  db: Database,
  instanceId: string,
  lidJid: string,
  phoneJid: string,
): Promise<void> {
  const handle = scopedHandle(db);
  const updatedChats = await handle
    .update(chats)
    .set({ canonicalId: phoneJid, updatedAt: new Date() })
    .where(and(eq(chats.instanceId, instanceId), eq(chats.externalId, lidJid), isNull(chats.canonicalId)))
    .returning({
      id: chats.id,
      externalId: chats.externalId,
      canonicalId: chats.canonicalId,
      chatType: chats.chatType,
      name: chats.name,
    });

  if (updatedChats.length === 0) return;

  const owner = await loadInstanceOwner(handle, instanceId);
  for (const chat of updatedChats) {
    if (!isDmChatType(chat.chatType)) continue;
    if (!shouldReplaceDmName(chat.name, owner, chat.externalId, phoneJid)) continue;

    const resolved = await resolveNameForCanonicalizedDm(db, instanceId, chat, phoneJid, owner);
    const safeName = truncate(resolved?.trim(), 255)?.trim();
    if (!safeName || !isValidDmChatName(safeName, owner, chat.externalId, phoneJid)) continue;
    await handle.update(chats).set({ name: safeName, updatedAt: new Date() }).where(eq(chats.id, chat.id));
  }
}

/**
 * Set up event listener for custom.lid-mapping.batch events
 * Persists LID→phone JID mappings discovered during contacts sync to chatIdMappings table
 */
export async function setupLidMappingListener(eventBus: EventBus, db?: Database): Promise<void> {
  if (!db) return;

  try {
    await eventBus.subscribePattern('custom.lid-mapping.batch.>', async (event) => {
      const instanceId = event.metadata.instanceId;
      const mappings = (event.payload as { mappings: { lidJid: string; phoneJid: string }[] }).mappings;
      if (!instanceId || !mappings?.length) return;

      let persisted = 0;
      for (const { lidJid, phoneJid } of mappings) {
        try {
          // Per-ITEM worker scope (G5, ADR-0008), mirroring the per-statement
          // implicit transactions this loop had before the conversion: one bad
          // mapping aborts only its own short transaction, and the later items
          // still persist — wrapping the whole loop in one scope would let a
          // single failure poison the batch. A legacy envelope runs each insert
          // on the ambient pool byte-identically.
          await runConsumerInTenantContext(db, event, async () => {
            await scopedHandle(db)
              .insert(chatIdMappings)
              .values({ instanceId, lidId: lidJid, phoneId: phoneJid, discoveredFrom: 'contacts_sync' })
              .onConflictDoUpdate({
                target: [chatIdMappings.instanceId, chatIdMappings.lidId],
                set: { phoneId: phoneJid, discoveredAt: new Date() },
              });
          });
          persisted++;

          // Keep this backfill in its own transaction: a pre-existing phone
          // chat may already own this canonical id, and that uniqueness race
          // must not roll back the durable LID mapping above.
          try {
            await runConsumerInTenantContext(db, event, () =>
              backfillCanonicalChatAndName(db, instanceId, lidJid, phoneJid),
            );
          } catch (error) {
            lidLog.debug('Canonical chat backfill skipped', {
              instanceId,
              lidJid,
              phoneJid,
              error: String(error),
            });
          }
        } catch {
          // Skip individual failures
        }
      }

      lidLog.info('LID mappings persisted', { instanceId, total: mappings.length, persisted });
    });
    lidLog.info('Listening for custom.lid-mapping.batch events');
  } catch (error) {
    lidLog.warn('Failed to set up LID mapping listener', { error: String(error) });
  }
}

const contactsLog = createLogger('contacts-sync');

/** Find the DM chat row for a JID via externalId, canonicalId, or chatIdMappings. */
async function findChatForContactName(
  db: Database,
  instanceId: string,
  jid: string,
): Promise<{ id: string; externalId: string; canonicalId: string | null; name: string | null } | undefined> {
  // Primary: exact externalId match
  const [byExternal] = await db
    .select({ id: chats.id, externalId: chats.externalId, canonicalId: chats.canonicalId, name: chats.name })
    .from(chats)
    .where(and(eq(chats.instanceId, instanceId), eq(chats.externalId, jid)))
    .limit(1);
  if (byExternal) return byExternal;

  // Secondary: direct canonicalId match (e.g. an @lid chat whose canonicalId is this phone JID)
  const [byCanonical] = await db
    .select({ id: chats.id, externalId: chats.externalId, canonicalId: chats.canonicalId, name: chats.name })
    .from(chats)
    .where(and(eq(chats.instanceId, instanceId), eq(chats.canonicalId, jid)))
    .limit(1);
  if (byCanonical) return byCanonical;

  // Tertiary: LID↔phone mapping lookup
  if (jid.endsWith('@s.whatsapp.net')) {
    const [mapping] = await db
      .select({ lidId: chatIdMappings.lidId })
      .from(chatIdMappings)
      .where(and(eq(chatIdMappings.instanceId, instanceId), eq(chatIdMappings.phoneId, jid)))
      .limit(1);
    if (mapping) {
      const [byLid] = await db
        .select({ id: chats.id, externalId: chats.externalId, canonicalId: chats.canonicalId, name: chats.name })
        .from(chats)
        .where(and(eq(chats.instanceId, instanceId), eq(chats.externalId, mapping.lidId)))
        .limit(1);
      if (byLid) return byLid;
    }
  } else if (jid.endsWith('@lid')) {
    const [mapping] = await db
      .select({ phoneId: chatIdMappings.phoneId })
      .from(chatIdMappings)
      .where(and(eq(chatIdMappings.instanceId, instanceId), eq(chatIdMappings.lidId, jid)))
      .limit(1);
    if (mapping) {
      const [byPhone] = await db
        .select({ id: chats.id, externalId: chats.externalId, canonicalId: chats.canonicalId, name: chats.name })
        .from(chats)
        .where(and(eq(chats.instanceId, instanceId), eq(chats.externalId, mapping.phoneId)))
        .limit(1);
      if (byPhone) return byPhone;
    }
  }

  return undefined;
}

/** Update a single chat name if it's missing, a raw JID, or the owner's own name */
async function updateChatName(
  db: Database,
  instanceId: string,
  jid: string,
  name: string,
  isTenantWorld: boolean,
): Promise<boolean> {
  const safeName = truncate(name.trim(), 255)?.trim();
  if (!safeName || isRawJidName(safeName)) return false;

  const owner = await loadInstanceOwner(db, instanceId);
  // In tenant world, a missing instance row means RLS hid another tenant's instance —
  // never cache or write a forged cross-tenant contact name.
  if (isTenantWorld && !owner) return false;

  const chat = await findChatForContactName(db, instanceId, jid);
  if (isOwnerDmName(safeName, owner, chat?.externalId ?? jid, chat?.canonicalId)) return false;

  // Remember valid address-book names even if the chat or LID mapping hasn't landed yet
  rememberContactName(instanceId, jid, safeName);

  if (!chat) return false;

  if (!isValidDmChatName(safeName, owner, chat.externalId, chat.canonicalId)) return false;
  if (shouldReplaceDmName(chat.name, owner, chat.externalId, chat.canonicalId)) {
    await db.update(chats).set({ name: safeName, updatedAt: new Date() }).where(eq(chats.id, chat.id));
    return true;
  }
  return false;
}

/**
 * Set up event listener for custom.contacts.names events
 * Persists contact names to DM chats that are missing names
 */
export async function setupContactNamesListener(eventBus: EventBus, db?: Database): Promise<void> {
  if (!db) return;

  try {
    await eventBus.subscribePattern('custom.contacts.names.>', async (event) => {
      const instanceId = event.metadata.instanceId;
      const names = (event.payload as { names: { jid: string; name: string }[] }).names;
      if (!instanceId || !names?.length) return;
      const isTenantWorld = classifyEnvelope(event.metadata).world === 'tenant';

      let updated = 0;
      for (const { jid, name } of names) {
        try {
          // Per-item worker scope (G5) — same shape as the LID batch above.
          // `updateChatName` receives the scope's handle, so its reads and its
          // write all run inside the same short tenant transaction.
          if (
            await runConsumerInTenantContext(db, event, () =>
              updateChatName(scopedHandle(db), instanceId, jid, name, isTenantWorld),
            )
          )
            updated++;
        } catch {
          // Skip individual failures
        }
      }

      contactsLog.info('Contact names persisted to chats', { instanceId, total: names.length, updated });
    });
    contactsLog.info('Listening for custom.contacts.names events');
  } catch (error) {
    contactsLog.warn('Failed to set up contact names listener', { error: String(error) });
  }
}

const unreadLog = createLogger('chat-unread');

/**
 * Listen for chat.unread-updated events from channel plugins.
 * WhatsApp provides native unread counts — use them as source of truth
 * instead of manually incrementing/decrementing.
 */
export async function setupChatUnreadListener(eventBus: EventBus, db?: Database): Promise<void> {
  if (!db) return;

  try {
    await eventBus.subscribePattern('custom.chat.unread-updated.>', async (event) => {
      const instanceId = event.metadata.instanceId;
      const { chatId, unreadCount } = event.payload as { chatId: string; unreadCount: number };
      if (!instanceId || !chatId) return;

      try {
        // Worker tenant boundary (G5, ADR-0008) — see the connect handler.
        const result = await runConsumerInTenantContext(db, event, () =>
          scopedHandle(db)
            .update(chats)
            .set({ unreadCount, updatedAt: new Date() })
            .where(and(eq(chats.instanceId, instanceId), eq(chats.externalId, chatId)))
            .returning({ id: chats.id }),
        );

        if (result.length > 0) {
          unreadLog.debug('Synced unread count from platform', { instanceId, chatId, unreadCount });
        }
      } catch (error) {
        unreadLog.warn('Failed to sync unread count', { instanceId, chatId, error: String(error) });
      }
    });
    unreadLog.info('Listening for custom.chat.unread-updated events');
  } catch (error) {
    unreadLog.warn('Failed to set up chat unread listener', { error: String(error) });
  }
}
