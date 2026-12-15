/**
 * Message Persistence Handler
 *
 * Subscribes to message events and creates unified chats/messages.
 * This is the bridge between the event-based system and the unified message model.
 *
 * Flow:
 * - message.received (realtime)     → find/create chat → create message (source: 'realtime')
 * - message.received (history-sync) → find/create chat → create message (source: 'sync')
 * - message.received (delete) → update the original message
 * - message.sent → find/create chat → create message (source: 'realtime', isFromMe: true)
 * - message.delivered/read → update message delivery status
 * - message.pinned/unpinned → update per-message pin state (#889)
 *
 * @see unified-messages wish
 *
 * TENANT CONTEXT (G5, ADR-0008)
 * -----------------------------
 * This is the dominant inbound consumer: every message on every channel lands
 * here and writes `chats`, `messages`, `chat_participants`, `chat_id_mappings`,
 * `platform_identities` and `instances`. All of its handlers are consumer-only —
 * a NATS subscription, no request, no credential — so until this leg every one
 * of those writes reached the ambient pool, which is why nine db-access-guard
 * sites stayed `pending-G5-conversion` long after their route callers were
 * scoped: a site is only as scoped as its least-scoped caller.
 *
 * Each handler now runs its AWAITED db work through
 * `runConsumerInTenantContext(services.db, event, ...)`: the versioned envelope
 * is classified once, and a producer-stamped trusted tenant opens one worker
 * tenant transaction for the whole work item. The services read `scopedHandle`
 * internally, so the same service code is RLS-policed here and on the routes. A
 * legacy envelope (no version, no tenant) runs the identical body on the ambient
 * pool exactly as before — the dual-world contract — and a quarantined envelope
 * is refused at the top of the handler, before ANY write.
 *
 * THE G6 GATE ON `persons`
 * -----------------------
 * The sender-identity write is deliberately NOT part of the message transaction.
 * `persons` is a G2-`unowned` table with no derivation, so under RLS enforcement
 * its INSERT policy can never be satisfied until the G6 backfill assigns a
 * `tenant_id`. Keeping that write inside the message transaction would let the
 * G6 gate destroy the message; nesting a scope for it would hold two pooled
 * connections at once. It therefore runs first, as its own work item, and
 * degrades to unset identity FKs (all nullable) with a warning — in the TENANT
 * world only. See `resolveSenderIdentityForWorkItem`.
 *
 * THE FIRE-AND-FORGET TRAP (G4 leg-2)
 * -----------------------------------
 * This handler spawns several unawaited writes — the LID mapping upserts, the
 * instance recency bump, and the new-identity profile fetch. They outlive
 * the handler, so they must NOT inherit its transaction: by the time their
 * continuations run it is committed and its connection is back in the pool, and
 * a query on it is a use-after-commit. Each therefore takes the trusted tenant
 * threaded down from the handler and opens its OWN worker scope through
 * `runTenantWorkDb`, which detaches before it stamps. Threading `null` (the
 * legacy world) makes `runTenantWorkDb` a pass-through, so flag-off behaviour is
 * byte-identical down to the call order.
 */

import {
  type EventBus,
  type MessageReceivedPayload,
  type MessageSentPayload,
  type OmniEvent,
  RetryLaterError,
  type TypedOmniEvent,
} from '@omni/core';
import { classifyEnvelope, createLogger, isValidUuid } from '@omni/core';
import type { ChannelType, ChatType, Database, MessageType } from '@omni/db';
import { omniEvents } from '@omni/db';
import * as Sentry from '@sentry/bun';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { sentryEnabled } from '../lib/sentry-scrub';
import type { Services } from '../services';
import { isOwnerDmName, isRawJidName, isSelfChat, isValidDmChatName } from '../services/message-context';
import { scopedHandle } from '../tenancy/tenant-scope';
import {
  WorkerTenantContextError,
  runConsumerInTenantContext,
  runTenantWorkDb,
} from '../tenancy/worker-tenant-context';
import { canonicalizeHandle, isPersonlessChannel } from '../utils/canonical-handle';
import { deepSanitize, sanitizeText, truncate } from '../utils/utf8';
import { lookupRememberedContactName } from './event-listeners';
import { getPlugin } from './loader';

const log = createLogger('message-persistence');

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Content type to message type mapping
 */
const CONTENT_TYPE_MAP: Record<string, MessageType> = {
  audio: 'audio',
  image: 'image',
  video: 'video',
  document: 'document',
  sticker: 'sticker',
  contact: 'contact',
  location: 'location',
  poll: 'poll',
  poll_update: 'poll',
  reaction: 'reaction',
};

/**
 * WhatsApp internal JID suffixes that don't represent real chats.
 * These are used for broadcasts and channels - not user conversations.
 *
 * Note: @lid JIDs ARE real chats (Linked Device IDs) — they get resolved
 * to phone JIDs in the WhatsApp message handler before reaching here.
 * Any unresolved @lid JIDs that still arrive should be stored (not skipped).
 *
 * @broadcast - Status broadcasts and broadcast lists
 * @newsletter - WhatsApp Channels (one-way broadcasts)
 */
const INTERNAL_JID_SUFFIXES = ['@broadcast', '@newsletter'];

/**
 * Check if a chat ID is an internal WhatsApp JID that should be skipped.
 * These don't represent real conversations and shouldn't be stored as chats.
 */
function isInternalWhatsAppJid(chatId: string): boolean {
  return INTERNAL_JID_SUFFIXES.some((suffix) => chatId.endsWith(suffix));
}

/**
 * Resolve the effective chat name for a message based on chat type and direction.
 *
 * For DMs:
 * - Inbound: chatName > pushName (sender's display name)
 * - Outbound (isFromMe, or rawPayload.key.fromMe): chatName > recipientName > verifiedBizName
 *   (pushName is the bot's own name, not the contact's — so we skip it for outbound)
 *
 * For groups/channels: always chatName (group subject)
 *
 * Exported for unit testing. See also: packages/db/scripts/backfill-chat-names.ts
 * for fixing existing null-named DMs created before this fix.
 */
function nonRawJid(value: string | undefined): string | undefined {
  return value && !isRawJidName(value) ? value : undefined;
}

function isOutboundRawPayload(rawPayload: Record<string, unknown> | undefined): boolean {
  return rawPayload?.isFromMe === true || (rawPayload?.key as { fromMe?: unknown } | undefined)?.fromMe === true;
}

/**
 * True for WhatsApp history-sync outbound messages where Baileys sets `key.fromMe = true`
 * without a top-level `isFromMe`, while `from` carries the contact's JID and `pushName`
 * carries the account owner's name. Stamping that `pushName` onto `from`'s identity or
 * participant row would poison the contact with the owner's name.
 */
function isHistorySyncFromMePayload(rawPayload: Record<string, unknown> | undefined): boolean {
  return rawPayload?.isFromMe !== true && (rawPayload?.key as { fromMe?: unknown } | undefined)?.fromMe === true;
}

export function resolveEffectiveChatName(params: {
  chatType: string;
  isFromMe: boolean;
  chatName: string | undefined;
  pushName: string | undefined;
  rawPayload: Record<string, unknown> | undefined;
}): string | undefined {
  const { chatType, isFromMe, chatName, pushName, rawPayload } = params;

  if (chatType === 'dm') {
    // History-sync events carry no `isFromMe`: their only direction marker is the
    // WhatsApp key. Trusting the flag alone named the contact's chat after the
    // owner, whose pushName the history messages we sent carry.
    const fromMe = isFromMe || isOutboundRawPayload(rawPayload);
    if (!fromMe) {
      // Inbound: chatName > pushName (sender's display name), skipping raw JIDs
      return nonRawJid(chatName) || nonRawJid(pushName);
    }
    // Outbound: chatName > recipientName > verifiedBizName, skipping raw JIDs
    // pushName is our own name here — not the contact's — so skip it
    return (
      nonRawJid(chatName) ||
      nonRawJid(truncate(rawPayload?.recipientName as string | undefined, 255)) ||
      nonRawJid(truncate(rawPayload?.verifiedBizName as string | undefined, 255))
    );
  }

  // Groups and channels: always use chatName (group subject / channel name)
  return chatName;
}

/**
 * Map content type to message type
 */
function mapContentType(contentType: string | undefined): MessageType {
  return CONTENT_TYPE_MAP[contentType ?? ''] ?? 'text';
}

/**
 * Infer chat type from context
 */
function inferChatType(chatId: string, isGroup?: boolean): ChatType {
  if (chatId.includes('@g.us') || chatId.includes('@broadcast')) return 'group';
  if (chatId.includes('@newsletter')) return 'channel';
  if (isGroup) return 'group';
  return 'dm';
}

/**
 * Find long string fields in an object (for debugging varchar issues)
 */
function findLongStrings(obj: unknown, prefix = '', minLength = 200): Record<string, number> {
  const result: Record<string, number> = {};
  if (!obj || typeof obj !== 'object') return result;

  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    const fullKey = `${prefix}${key}`;
    if (typeof val === 'string' && val.length > minLength) {
      result[fullKey] = val.length;
    } else if (val && typeof val === 'object') {
      Object.assign(result, findLongStrings(val, `${fullKey}.`, minLength));
    }
  }
  return result;
}

/**
 * Extract platform timestamp from raw payload.
 * Returns null when no timestamp can be extracted (caller decides what to do).
 */
export function extractPlatformTimestamp(
  rawPayload: Record<string, unknown> | undefined,
  _fallback: number,
): Date | null {
  if (!rawPayload?.messageTimestamp) return null;

  const ts = rawPayload.messageTimestamp;
  let tsNum: number | null = null;

  if (typeof ts === 'number') {
    tsNum = ts;
  } else if (typeof ts === 'string') {
    tsNum = Number(ts);
  } else if (typeof ts === 'object' && ts !== null && 'low' in ts) {
    // Protobuf Long format: { low: number, high: number, unsigned: boolean }
    // Use unsigned right-shift (>>> 0) to treat both halves as uint32 before combining,
    // so timestamps after 2038 (where low bit 31 is set) reconstruct correctly.
    const lo = (ts as { low: number; high?: number }).low >>> 0;
    const hi = ((ts as { low: number; high?: number }).high ?? 0) >>> 0;
    tsNum = hi * 0x100000000 + lo;
  }

  if (!tsNum || Number.isNaN(tsNum)) return null;

  // WhatsApp timestamps are in seconds, convert to milliseconds
  return new Date(tsNum < 1e12 ? tsNum * 1000 : tsNum);
}

/**
 * Parallel handlers for each of the received and sent persistence lanes. They
 * share the process pool (10 connections by default) with the API and the other
 * consumers, event persistence among them at concurrency 10. Without a tenant a
 * handler holds a connection only inside its queries and messages.create; with a
 * tenant it holds one for the whole work item. Raise it only after measuring API
 * latency and postgres.js queueing under load.
 */
const PERSISTENCE_CONCURRENCY = 4;

/** Ordering key for persistence: one chat of one instance. */
function byChat(event: OmniEvent): string {
  const chatId = (event.payload as { chatId?: unknown }).chatId;
  return typeof chatId === 'string' && chatId ? `${event.metadata.instanceId}:${chatId}` : `event:${event.id}`;
}

const OUTBOUND_MEDIA_TYPES = new Set(['audio', 'image', 'video', 'document', 'sticker']);

function compactRecord(record: Record<string, unknown>): Record<string, unknown> | undefined {
  const compacted = Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
  return Object.keys(compacted).length > 0 ? compacted : undefined;
}

function isSentMediaContent(content: MessageSentPayload['content']): boolean {
  return OUTBOUND_MEDIA_TYPES.has(content.type) || !!content.mediaUrl || !!content.localPath || !!content.mimeType;
}

function buildSentMediaMetadata(
  content: MessageSentPayload['content'],
  rawPayload: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!isSentMediaContent(content)) return undefined;
  const rawSource = typeof rawPayload?.mediaSource === 'string' ? rawPayload.mediaSource : undefined;
  return compactRecord({
    caption: content.caption,
    filename: content.filename,
    voiceNote: content.isVoiceNote === true ? true : undefined,
    source: rawSource ?? (content.mediaUrl ? 'url' : content.localPath ? 'localPath' : 'inline'),
  });
}

export function buildSentMessageContentFields(payload: MessageSentPayload): {
  textContent?: string;
  hasMedia: boolean;
  mediaMimeType?: string;
  mediaUrl?: string;
  mediaLocalPath?: string;
  mediaMetadata?: Record<string, unknown>;
  rawPayload?: Record<string, unknown>;
} {
  const sanitizedRawPayload = payload.rawPayload ? deepSanitize(payload.rawPayload) : undefined;
  return {
    textContent: sanitizeText(payload.content.text ?? payload.content.caption),
    hasMedia: isSentMediaContent(payload.content),
    mediaMimeType: truncate(payload.content.mimeType, 100),
    mediaUrl: payload.content.mediaUrl,
    mediaLocalPath: payload.content.localPath,
    mediaMetadata: buildSentMediaMetadata(payload.content, payload.rawPayload),
    // omniSystemNotice: queried by AgentReplayService's answered-turn guard —
    // a procedural courtesy send (auto-ack, error feedback) must not look
    // like an answer to the turn (#912 review)
    rawPayload: payload.systemNotice ? { ...(sanitizedRawPayload ?? {}), omniSystemNotice: true } : sanitizedRawPayload,
  };
}

// ============================================================================
// Identity Processing
// ============================================================================

interface IdentityResult {
  personId: string | undefined;
  platformIdentityId: string | undefined;
}

/**
 * Process sender identity - find or create person + platform identity
 */
async function processSenderIdentity(
  services: Services,
  payload: MessageReceivedPayload,
  metadata: { instanceId: string; personId?: string; platformIdentityId?: string; channelType?: string },
  channel: ChannelType,
  trustedTenantId: string | null,
): Promise<IdentityResult> {
  // Return existing if already resolved
  if (metadata.platformIdentityId) {
    return { personId: metadata.personId, platformIdentityId: metadata.platformIdentityId };
  }

  if (!payload.from) {
    return { personId: metadata.personId, platformIdentityId: undefined };
  }

  // System/agent channels are excluded from the human person graph. `internal`
  // emits `from = sourceInstanceId` (an instance UUID); `a2a` keys on an agent
  // subject and its customer context is resolved from the execution context by
  // the dispatcher — neither is a human. The message still persists (sender
  // identity FKs are nullable); we simply mint no person here.
  if (isPersonlessChannel(channel)) {
    return { personId: metadata.personId, platformIdentityId: metadata.platformIdentityId };
  }

  const displayName = isHistorySyncFromMePayload(payload.rawPayload)
    ? undefined
    : truncate(payload.senderName ?? (payload.rawPayload?.pushName as string | undefined), 255);
  // Canonicalize the sender handle ONCE before keying: bare `5511...`,
  // `5511...@s.whatsapp.net` and device-suffixed `5511...:3@s.whatsapp.net` all
  // collapse to one identity; Twilio's `whatsapp:+E164` and Gupshup/Hermes bare
  // digits now yield a phone. (`findOrCreateIdentity` re-canonicalizes
  // idempotently; doing it here also fixes `matchByPhone` for those channels.)
  const canonical = canonicalizeHandle(channel, payload.from);
  const platformUserId = truncate(canonical.platformUserId, 255) ?? canonical.platformUserId;
  // LID-addressed senders have numeric IDs that look like phones but are NOT E.164 numbers.
  // Skip phone extraction to prevent misidentifying LID IDs as phone numbers and linking to wrong people.
  // Check both: addressingMode (DM where the chat itself is @lid) and senderIsLid (group chats where
  // the chat is @g.us but individual participants can be @lid — addressingMode stays unset in that case).
  const isLidAddressed = payload.rawPayload?.addressingMode === 'lid' || payload.rawPayload?.senderIsLid === true;
  const resolvedPhone = isLidAddressed ? (payload.rawPayload?.resolvedSenderPhone as string | undefined) : undefined;
  const phoneNumber = isLidAddressed ? (resolvedPhone ? `+${resolvedPhone}` : undefined) : canonical.phone;

  const { identity, person, isNew } = await services.persons.findOrCreateIdentity(
    { channel, instanceId: metadata.instanceId, platformUserId, platformUsername: displayName },
    {
      createPerson: true,
      displayName,
      matchByPhone: phoneNumber,
      matchByPlatformUserId: platformUserId,
      matchByChannel: channel,
    },
  );

  // Fetch profile for new identities (non-blocking)
  if (isNew) {
    log.debug('Auto-created identity for sender', {
      platformUserId: payload.from,
      identityId: identity.id,
      personId: person?.id,
    });
    // Fire-and-forget: outlives the handler transaction, so it carries the
    // trusted tenant and opens its own scope for the write (see module header).
    fetchAndUpdateProfile(services, channel, metadata.instanceId, payload.from, identity.id, trustedTenantId).catch(
      () => {},
    );
  }

  return { personId: person?.id, platformIdentityId: identity.id };
}

/**
 * Resolve the sender's identity as its OWN work item, BEFORE the message's
 * persistence transaction opens (G5, ADR-0008; G6-gated).
 *
 * This is hoisted out of `handleMessageReceived` for one specific reason. The
 * identity write touches `persons`, and `persons` is a G2-`unowned` table: it
 * has no derivation, so its `tenant_id` stays NULL until the G6 backfill assigns
 * one. Under RLS enforcement the `persons` INSERT policy is
 * `tenant_id = omni_current_tenant_id()`, which a NULL can never satisfy — so a
 * person cannot be created inside a tenant scope at all yet. (It cannot be
 * created OUTSIDE one either: unscoped, `omni_current_tenant_id()` raises.)
 * That is the same G6 gate that keeps `agent-runner.ts::persons` pending.
 *
 * Two consequences, both deliberate:
 *
 *   1. **Its own scope, never a nested one.** Running it inside the message
 *      transaction would make its failure abort that transaction and LOSE the
 *      message; running it as a nested `runInWorkerTenantScope` would hold two
 *      pooled connections at once and can deadlock under pool pressure. Hoisting
 *      it gives failure isolation with exactly one connection held at a time.
 *   2. **Degrade, do not drop — but only in the tenant world.** When a tenant is
 *      in play and the identity write is refused, the chat/message/participant
 *      rows still land with the identity FKs left unset (all three are nullable)
 *      and a warning is logged, rather than the whole message being lost to the
 *      G6 gate. The LEGACY path is untouched: no tenant means the original call
 *      with its original error propagation, byte-identical to pre-G5.
 *
 * Remove the degradation once G6 lands `persons.tenant_id`; the site is tracked
 * as `persons.ts`-adjacent debt in the db-access registry.
 */
export async function resolveSenderIdentityForWorkItem(
  services: Services,
  payload: MessageReceivedPayload,
  metadata: { instanceId: string; personId?: string; platformIdentityId?: string; channelType?: string },
  channel: ChannelType,
  trustedTenantId: string | null,
): Promise<IdentityResult> {
  // Legacy world: exactly the pre-G5 call, exactly the pre-G5 error behaviour.
  if (!trustedTenantId) return processSenderIdentity(services, payload, metadata, channel, null);

  try {
    return await runTenantWorkDb(services.db, trustedTenantId, () =>
      processSenderIdentity(services, payload, metadata, channel, trustedTenantId),
    );
  } catch (error) {
    log.warn('Sender identity unresolved for this message; persisting without identity links', {
      instanceId: metadata.instanceId,
      externalId: payload.externalId,
      reason: 'persons has no tenant derivation until the G6 backfill (ADR-0008 / G6)',
      error: String(error),
    });
    return { personId: metadata.personId, platformIdentityId: metadata.platformIdentityId };
  }
}

/**
 * Fetch user profile from channel plugin and update identity (non-blocking)
 */
async function fetchAndUpdateProfile(
  services: Services,
  channel: ChannelType,
  instanceId: string,
  userId: string,
  identityId: string,
  trustedTenantId: string | null,
): Promise<void> {
  try {
    const plugin = await getPlugin(channel);
    if (!plugin || !('fetchUserProfile' in plugin)) return;

    const fetchProfile = plugin.fetchUserProfile as (
      instanceId: string,
      userId: string,
    ) => Promise<{ displayName?: string; avatarUrl?: string; bio?: string; platformData?: Record<string, unknown> }>;

    const profile = await fetchProfile.call(plugin, instanceId, userId);
    if (profile.avatarUrl || profile.bio || profile.platformData) {
      await runTenantWorkDb(services.db, trustedTenantId, () =>
        services.persons.updateIdentityProfile(identityId, profile),
      );
      log.debug('Updated identity with profile data', {
        identityId,
        hasAvatar: !!profile.avatarUrl,
        hasBio: !!profile.bio,
      });
    }
  } catch (error) {
    log.warn('Failed to fetch profile for new identity', { identityId, error: String(error) });
  }
}

// ============================================================================
// Message Received Handler
// ============================================================================

interface MessageMetadata {
  instanceId: string;
  personId?: string;
  platformIdentityId?: string;
  channelType?: string;
  ingestMode?: 'realtime' | 'history-sync';
}

/** Check if a chat name should be updated given a new incoming name */
function shouldUpdateChatName(current: string | null | undefined, incoming: string): boolean {
  if (isRawJidName(incoming)) return false;
  if (!current) return true;
  if (isRawJidName(current)) return true;
  return incoming !== current; // Name changed (e.g. Discord channel/thread rename)
}

/**
 * Persist LID↔phone mapping for a chat and set canonicalId if not already present.
 * Handles both legacy (phone-canonical with LID in rawPayload) and LID-first modes.
 */
async function persistLidMappings(
  services: Services,
  chat: { id: string; canonicalId?: string | null },
  chatExternalId: string,
  instanceId: string,
  rawPayload: Record<string, unknown> | undefined,
  trustedTenantId: string | null,
): Promise<void> {
  // Legacy path: phone-form chat, LID came from rawPayload.originalLidJid (pre-LID-first messages)
  const originalLidJid = rawPayload?.originalLidJid as string | undefined;
  if (originalLidJid && chatExternalId.endsWith('@s.whatsapp.net')) {
    // Unawaited: own worker scope, never the handler's transaction.
    runTenantWorkDb(services.db, trustedTenantId, () =>
      services.chats.upsertLidMapping(instanceId, originalLidJid, chatExternalId),
    ).catch((err) => {
      log.debug('Failed to persist LID mapping (non-critical)', { error: String(err) });
    });
    if (!chat.canonicalId) {
      await services.chats.update(chat.id, { canonicalId: chatExternalId });
      chat.canonicalId = chatExternalId;
    }
  }

  // LID-first path: chatExternalId is @lid canonical — persist mapping from resolvedPhoneJid.
  // Without this, phone-based lookups after restart miss the chat and create duplicate threads.
  const resolvedPhoneJid = rawPayload?.resolvedPhoneJid as string | undefined;
  if (chatExternalId.endsWith('@lid') && resolvedPhoneJid) {
    // Unawaited: own worker scope, never the handler's transaction.
    runTenantWorkDb(services.db, trustedTenantId, () =>
      services.chats.upsertLidMapping(instanceId, chatExternalId, resolvedPhoneJid),
    ).catch((err) => {
      log.debug('Failed to persist LID↔phone mapping for LID-canonical chat (non-critical)', { error: String(err) });
    });
    if (!chat.canonicalId) {
      try {
        await services.chats.update(chat.id, { canonicalId: resolvedPhoneJid });
        chat.canonicalId = resolvedPhoneJid;
      } catch (err) {
        // Non-critical: unique constraint means a pre-migration phone chat already owns this canonicalId.
        // The upsertLidMapping call above handles cross-chat reconciliation independently.
        log.debug('canonicalId backfill skipped — already claimed by another chat', {
          chatId: chat.id,
          resolvedPhoneJid,
          error: String(err),
        });
      }
    }
  }
}

type InstanceOwner = { profileName: string | null; ownerIdentifier: string | null };

function createOwnerLoader(services: Services, instanceId: string) {
  let cached: InstanceOwner | null | undefined;
  return {
    loaded: () => cached !== undefined,
    value: () => cached ?? null,
    get: async () => {
      if (cached === undefined) cached = await loadInstanceOwnerFromServices(services, instanceId);
      return cached;
    },
  };
}

async function applyWaDmNameFallbacks(
  services: Services,
  chatRef: { id: string; externalId: string; canonicalId?: string | null; name?: string | null },
  instanceId: string,
  candidates: string[],
  ctx: {
    fromMe: boolean;
    pushName?: string;
    effectiveName?: string;
    remembered: string | null;
    knownFirst: boolean;
    triedKnown: boolean;
  },
  owner: ReturnType<typeof createOwnerLoader>,
): Promise<void> {
  const needs = () =>
    !chatRef.name ||
    isRawJidName(chatRef.name) ||
    (owner.loaded() && isOwnerDmName(chatRef.name, owner.value(), chatRef.externalId, chatRef.canonicalId));
  const apply = (n: string) => applyChatName(services, chatRef, false, instanceId, 'dm', n, owner.get);
  let triedKnown = ctx.triedKnown;
  const applyKnown = async () => {
    if (triedKnown) return;
    triedKnown = true;
    const known = await resolveKnownDmContactName(services, instanceId, chatRef, owner.get);
    if (known) await apply(known);
  };
  if (needs() && !ctx.fromMe) {
    const rem = ctx.remembered ? null : lookupRememberedContactName(instanceId, candidates);
    if (rem && rem !== ctx.effectiveName) await apply(rem);
    if (needs() && ctx.knownFirst) await applyKnown();
    const push = nonRawJid(ctx.pushName);
    if (needs() && push && push !== ctx.effectiveName) await apply(push);
  }
  if (needs()) await applyKnown();
}

/**
 * Post-process a chat after findOrCreate: populate canonicalId, persist LID mappings,
 * and fix stale names (raw JIDs or owner profileName).
 */
async function postProcessChat(
  services: Services,
  chat: { id: string; canonicalId?: string | null; name?: string | null; externalId?: string },
  chatCreated: boolean,
  chatExternalId: string,
  chatType: ChatType,
  channel: ChannelType,
  pushName: string | undefined,
  instanceId: string,
  rawPayload: Record<string, unknown> | undefined,
  isFromMe: boolean,
  chatName: string | undefined,
  trustedTenantId: string | null,
): Promise<void> {
  // Populate canonicalId ONLY if not already set
  // (Usually set during creation, but handle legacy chats or edge cases)
  if (chatExternalId.endsWith('@s.whatsapp.net') && !chat.canonicalId) {
    await services.chats.update(chat.id, { canonicalId: chatExternalId });
    chat.canonicalId = chatExternalId;
  }

  await persistLidMappings(services, chat, chatExternalId, instanceId, rawPayload, trustedTenantId);

  const chatRef = { ...chat, externalId: chat.externalId ?? chatExternalId };
  const fromMe = isFromMe || isOutboundRawPayload(rawPayload);
  const chatNameLocal = chatName ?? (rawPayload?.chatName as string | undefined);
  const isWaDm = chatType === 'dm' && (channel === 'whatsapp-baileys' || channel === 'whatsapp-business');
  const candidates = isWaDm
    ? [...new Set([chatRef.canonicalId, chatRef.externalId].filter((id): id is string => !!id))]
    : [];
  const owner = createOwnerLoader(services, instanceId);

  const hasResolvedPhoneJid = Boolean(rawPayload?.resolvedPhoneJid);
  const usesPushFallback = isWaDm && !fromMe && !nonRawJid(chatNameLocal);
  const remembered = usesPushFallback ? lookupRememberedContactName(instanceId, candidates) : null;
  let effectiveName =
    remembered ??
    resolveEffectiveChatName({ chatType, isFromMe: fromMe, chatName: chatNameLocal, pushName, rawPayload });
  let triedKnown = false;
  if (usesPushFallback && !remembered && hasResolvedPhoneJid && effectiveName) {
    const stale =
      chatCreated ||
      !chatRef.name ||
      isRawJidName(chatRef.name) ||
      (chatRef.name !== effectiveName &&
        isOwnerDmName(chatRef.name, await owner.get(), chatRef.externalId, chatRef.canonicalId));
    if (stale) {
      triedKnown = true;
      effectiveName = (await resolveKnownDmContactName(services, instanceId, chatRef, owner.get)) ?? effectiveName;
    }
  }
  if (effectiveName) {
    await applyChatName(services, chatRef, chatCreated, instanceId, chatType, effectiveName, owner.get);
    chat.name = chatRef.name;
  }
  if (!isWaDm) return;
  await applyWaDmNameFallbacks(
    services,
    chatRef,
    instanceId,
    candidates,
    { fromMe, pushName, effectiveName, remembered, knownFirst: hasResolvedPhoneJid, triedKnown },
    owner,
  );
  chat.name = chatRef.name;
}

/**
 * Resolve a known valid contact name for a DM across either identity (`canonicalId` / `externalId`),
 * preferring address-book / contact-sync names over push names.
 */
async function resolveKnownDmContactName(
  services: Services,
  instanceId: string,
  chat: { id: string; externalId: string; canonicalId?: string | null },
  getOwner: () => Promise<InstanceOwner | null>,
): Promise<string | null> {
  const candidates = [...new Set([chat.canonicalId, chat.externalId].filter((id): id is string => !!id))];
  if (candidates.length === 0) return null;

  const owner = await getOwner();
  const selfChat =
    isSelfChat(chat.externalId, owner?.ownerIdentifier) ||
    (!!chat.canonicalId && isSelfChat(chat.canonicalId, owner?.ownerIdentifier));
  const excludeOwnerName = selfChat ? null : (owner?.profileName ?? null);

  // 1. Address-book name remembered from custom.contacts.names
  const remembered = lookupRememberedContactName(instanceId, candidates, excludeOwnerName);
  if (isValidDmChatName(remembered, owner, chat.externalId, chat.canonicalId)) return remembered;

  // 2. Synced identity name from platform_identities
  const findByIdentities = services.persons?.findContactNameByIdentities;
  if (typeof findByIdentities === 'function') {
    const fromIdentity = await findByIdentities
      .call(services.persons, instanceId, candidates, { excludeName: excludeOwnerName })
      .catch(() => null);
    if (isValidDmChatName(fromIdentity, owner, chat.externalId, chat.canonicalId)) return fromIdentity;
  }

  // 3. Sibling chat name or non-owner participant displayName
  const resolveFromChat = services.chats?.resolveDmContactName;
  if (typeof resolveFromChat === 'function') {
    const fromChat = await resolveFromChat
      .call(services.chats, instanceId, chat.id, candidates, owner)
      .catch(() => null);
    if (isValidDmChatName(fromChat, owner, chat.externalId, chat.canonicalId)) return fromChat;
  }

  return null;
}

/**
 * Write a resolved chat name when it is missing, stale, or changed. A DM is never
 * named after the account itself (the instance's profileName) and never named with
 * a raw WhatsApp JID: the write is skipped, and a chat just created with that name
 * is cleared. Exported for unit testing.
 */
export async function applyChatName(
  services: Services,
  chat: { id: string; name?: string | null; externalId?: string; canonicalId?: string | null },
  chatCreated: boolean,
  instanceId: string,
  chatType: ChatType,
  rawName: string,
  getOwner?: () => Promise<InstanceOwner | null>,
): Promise<void> {
  const name = truncate(rawName, 255);
  if (!name) return;
  if (chatType === 'dm' && isRawJidName(name)) {
    if (chatCreated && (chat.name === rawName || chat.name === name)) {
      await services.chats.update(chat.id, { name: null });
      chat.name = null;
    }
    return;
  }
  const writesName = chatCreated || shouldUpdateChatName(chat.name, name);
  if (writesName && chatType === 'dm' && (await isOwnProfileName(services, instanceId, name, chat, getOwner))) {
    if (chatCreated && (chat.name === rawName || chat.name === name)) {
      await services.chats.update(chat.id, { name: null });
      chat.name = null;
    }
    return;
  }
  if (shouldUpdateChatName(chat.name, name)) {
    await services.chats.update(chat.id, { name });
    chat.name = name;
  }
}

async function loadInstanceOwnerFromServices(services: Services, instanceId: string): Promise<InstanceOwner | null> {
  try {
    if (!services.instances?.getById) return null;
    const instance = await services.instances.getById(instanceId);
    return {
      profileName: instance.profileName ?? null,
      ownerIdentifier: instance.ownerIdentifier ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * True when `name` is the instance's own profile name — the owner's pushName, or a
 * verifiedBizName that is the owner's (outside the self-chat). Read only when a DM
 * name is about to be written.
 */
async function isOwnProfileName(
  services: Services,
  instanceId: string,
  name: string,
  chat?: { externalId?: string; canonicalId?: string | null },
  getOwner?: () => Promise<InstanceOwner | null>,
): Promise<boolean> {
  const owner = getOwner ? await getOwner() : await loadInstanceOwnerFromServices(services, instanceId);
  return isOwnerDmName(name, owner, chat?.externalId, chat?.canonicalId);
}

/**
 * Resolve sender display name with fallback chain
 * Priority: senderName > rawPayload.pushName > participant displayName > undefined
 */
function resolveSenderDisplayName(
  senderName: string | undefined,
  rawPayload: Record<string, unknown> | undefined,
  participantResult: { participant: { displayName: string | null } } | undefined,
): string | undefined {
  return (
    truncate(senderName ?? (rawPayload?.pushName as string | undefined), 255) ||
    participantResult?.participant.displayName ||
    undefined
  );
}

/**
 * Quoted sender name (#1090): the channel's contact lookup first, then the
 * chat participant row the quoted sender already has from their own messages.
 */
async function resolveQuotedSenderName(
  services: Services,
  chatId: string,
  quotedMessage: Record<string, unknown> | undefined,
): Promise<string | undefined> {
  const pushName = truncate(quotedMessage?.pushName as string | undefined, 255);
  if (pushName) return pushName;
  const participant = quotedMessage?.participant as string | undefined;
  if (!participant) return undefined;
  // ponytail: phone-jid only; an @lid quoted participant won't match a phone-keyed row.
  const platformUserId = participant.split('@')[0]?.split(':')[0];
  if (!platformUserId) return undefined;
  const existing = await services.chats.findParticipant(chatId, platformUserId);
  return truncate(existing?.displayName ?? undefined, 255);
}

async function maybeFindOrCreateParticipant(
  services: Services,
  chatId: string,
  from: string | undefined,
  rawPayload: Record<string, unknown> | undefined,
  personId: string | undefined,
  platformIdentityId: string | undefined,
  senderName: string | undefined,
): Promise<Awaited<ReturnType<typeof services.chats.findOrCreateParticipant>> | undefined> {
  if (!from) return undefined;

  const participantUserId = truncate(from, 255) ?? from;
  const displayName = isHistorySyncFromMePayload(rawPayload)
    ? undefined
    : truncate(senderName ?? (rawPayload?.pushName as string | undefined), 255);
  return services.chats.findOrCreateParticipant(chatId, participantUserId, {
    displayName,
    personId,
    platformIdentityId,
  });
}

export async function maybeRecordMessageEdit(
  services: Services,
  created: boolean,
  rawPayload: Record<string, unknown> | undefined,
  chatId: string,
  messageId: string,
  contentType: string,
  newText: string | undefined,
  platformTimestamp: Date,
  from: string | undefined,
  eventId?: string,
): Promise<void> {
  const editedBy = truncate(from, 255) ?? undefined;

  // WhatsApp/Discord: a `content.type === 'edit'` event under a fresh externalId that
  // names the original in rawPayload.editedMessageId (#1061).
  if (contentType === 'edit') {
    const targetExternalId = rawPayload?.editedMessageId;
    if (typeof targetExternalId !== 'string') return;
    const target = await services.messages.getByExternalId(chatId, targetExternalId);
    if (!target) return;
    const editedAtMs = rawPayload?.editedAt;
    const editedAt = new Date(typeof editedAtMs === 'number' ? editedAtMs : platformTimestamp.getTime());
    await services.messages.recordEdit(target.id, newText ?? '', editedAt, editedBy, eventId);
    return;
  }

  // Telegram: the edit re-uses the original externalId and flags rawPayload.isEdited.
  if (created) return;
  if (rawPayload?.isEdited !== true) return;

  const editedAtMs = rawPayload.editDate;
  const editedAt = new Date(typeof editedAtMs === 'number' ? editedAtMs : platformTimestamp.getTime());
  await services.messages.recordEdit(messageId, newText ?? '', editedAt, editedBy, eventId);
}

function maybeUpdateInstanceRecency(
  services: Services,
  instanceId: string,
  rawPayload: Record<string, unknown> | undefined,
  payload: MessageReceivedPayload,
  platformTimestamp: Date,
  trustedTenantId: string | null,
): void {
  // Edits should not bump recency. The chat summary is written by messages.create.
  if (rawPayload?.isEdited === true || payload.content.type === 'edit') return;

  // Unawaited and outlives the handler transaction, so it opens its own worker scope.
  runTenantWorkDb(services.db, trustedTenantId, () =>
    services.instances.updateLastMessageAt(instanceId, platformTimestamp),
  ).catch((error) => {
    log.debug('Failed to update instance lastMessageAt (non-critical)', { error: String(error) });
  });
}

async function findStoredCopy(
  services: Services,
  instanceId: string,
  chatExternalId: string,
  messageExternalId: string,
  media: { mediaUrl?: string; mediaMimeType?: string; mediaLocalPath?: string },
  trustedTenantId: string | null,
): Promise<JournalLink | null> {
  const stored = await runTenantWorkDb(services.db, trustedTenantId, () =>
    services.messages.findStoredInInstanceChat(instanceId, chatExternalId, messageExternalId),
  );
  if (!stored) return null;
  if (media.mediaUrl && !stored.mediaUrl) return null;
  if (media.mediaMimeType && !stored.mediaMimeType) return null;
  if (media.mediaLocalPath && !stored.mediaLocalPath) return null;
  return stored;
}

/**
 * An edit arrives as content type edit (WhatsApp, Discord) or, on Telegram, as the
 * original externalId with rawPayload.isEdited. Either form may take the create
 * path when the original row is missing.
 */
function isReceivedEdit(payload: MessageReceivedPayload): boolean {
  return payload.content.type === 'edit' || payload.rawPayload?.isEdited === true;
}

function isReceivedCopyCandidate(
  payload: MessageReceivedPayload,
  metadata: { ingestMode?: 'realtime' | 'history-sync' },
  existingOnly: boolean,
): boolean {
  if (existingOnly) return false;
  if (metadata.ingestMode === 'history-sync') return false;
  if (payload.content.type === 'edit') return false;
  return payload.rawPayload?.isEdited !== true;
}

/** Chat/person linkage message-persistence resolved for an inbound event. */
type JournalLink = { chatUuid: string; canonicalChatId: string | null; personId: string | null };

const mutationTargetSchema = z.object({
  externalId: z.string().min(1),
  at: z.number().int().nonnegative().max(8_640_000_000_000_000).optional().catch(undefined),
});

/**
 * Deliveries an edit, deletion or reaction may wait for its target.
 * Sent messages and reactions run on separate subscriptions, so the target row
 * may arrive late. On the sixth delivery the target is taken as never stored (a message older than the
 * instance) and the event is acked, never dead-lettered. Must stay at or below the
 * lane's maxRetries + 1, or the broker stops delivering before the last attempt.
 *
 * A message mutation marked inbound (`rawPayload.isFromMe === false`) does not wait and is
 * acked as before: its target is published on this lane before it, so a missing one
 * was almost always never stored, and retrying a burst of those (history revoked by
 * a contact) held the lane for minutes in a load test. The trade-off: an inbound
 * original written late (redelivered, or stored by another process) still misses
 * its delete, as it did before. A mutation that does not say (Slack) waits.
 */
export const MUTATION_TARGET_ATTEMPTS = 6;

/**
 * Mutations one process lets wait at once. A burst of deletes of our own messages
 * that were never stored (sent before the instance existed) took six deliveries
 * each and held the received lane for minutes in a load test, at about 0.13 s of
 * lane time per delivery. Past the cap a mutation is acked at once, as before the
 * wait existed; twenty waiting mutations add at most about 13 s of lane work.
 */
export const MUTATION_WAIT_CAP = 20;
const MUTATION_WAIT_TTL_MS = 60_000;

/** Event ids of the mutations waiting for their target in this process. */
export class MutationWaits {
  private readonly until = new Map<string, number>();

  constructor(
    private readonly cap = MUTATION_WAIT_CAP,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether this mutation may wait: it already waits here, or there is room. */
  admit(eventId: string): boolean {
    const now = this.now();
    for (const [id, expiry] of this.until) if (expiry <= now) this.until.delete(id);
    if (!this.until.has(eventId) && this.until.size >= this.cap) return false;
    this.until.set(eventId, now + MUTATION_WAIT_TTL_MS);
    return true;
  }

  /** Give back the place of a mutation that found its target or stopped waiting. */
  release(eventId: string): void {
    this.until.delete(eventId);
  }
}

function waitForMutationTarget(
  event: TypedOmniEvent<'message.received' | 'reaction.received' | 'reaction.removed'>,
  missing: 'chat' | 'target',
  waits: MutationWaits,
): void {
  const attempt = event.metadata.deliveryAttempt;
  if (
    event.type === 'message.received' &&
    'rawPayload' in event.payload &&
    event.payload.rawPayload?.isFromMe === false
  ) {
    return;
  }
  if (attempt === undefined || attempt >= MUTATION_TARGET_ATTEMPTS) {
    waits.release(event.id);
    log.info('Mutation target not found, not applied', { eventId: event.id, missing, attempt });
    return;
  }
  if (waits.admit(event.id)) throw new RetryLaterError(`mutation ${missing} not stored yet`);
  log.debug('Mutation target not found, too many waiting, not applied', {
    eventId: event.id,
    missing,
    attempt,
    contentType: 'content' in event.payload ? event.payload.content.type : event.type,
  });
}

/** Apply a mutation in its existing chat without inserting a message for the event. */
async function handleStoredMessageMutation(
  services: Services,
  event: TypedOmniEvent<'message.received'>,
  instanceId: string,
  waits: MutationWaits,
): Promise<JournalLink | undefined> {
  const { payload } = event;
  const edit = payload.content.type === 'edit';
  const raw = payload.rawPayload;
  const parsed = mutationTargetSchema.safeParse({
    externalId: edit ? raw?.editedMessageId : raw?.deletedMessageId,
    at: edit ? raw?.editedAt : raw?.deletedAt,
  });
  if (!parsed.success) return;

  const targetExternalId = truncate(parsed.data.externalId, 255);
  if (!targetExternalId) return;

  const chatExternalId = truncate(payload.chatId, 255) ?? payload.chatId;
  const chat = await services.chats.findByExternalIdSmart(instanceId, chatExternalId);
  if (!chat) {
    waitForMutationTarget(event, 'chat', waits);
    return;
  }

  const at = new Date(parsed.data.at ?? event.timestamp);
  const eventId = isValidUuid(event.id) ? event.id : undefined;
  const targets =
    event.metadata.channelType === 'slack'
      ? await services.messages.getSlackMessageParts(chat.id, targetExternalId)
      : [await services.messages.getByExternalId(chat.id, targetExternalId)].filter((target) => target !== null);
  if (!targets.length) {
    waitForMutationTarget(event, 'target', waits);
    return;
  }
  waits.release(event.id);
  for (const target of targets) {
    if (edit) {
      await services.messages.recordEdit(
        target.id,
        sanitizeText(payload.content.text) ?? '',
        at,
        truncate(payload.from, 255) ?? undefined,
        eventId,
        true,
      );
    } else if (!target.deletedAt) {
      await services.messages.markDeleted(target.id, eventId, at);
    }
  }

  return { chatUuid: chat.id, canonicalChatId: chat.canonicalId ?? null, personId: null };
}

/**
 * Backfill chatUuid/canonicalChatId/personId onto the omni_events row for
 * `eventId`. Idempotent; a no-op when the journal row does not exist yet
 * (then event-persistence resolves the link itself at insert time).
 */
async function linkJournalRow(
  db: Database,
  tenantId: string | null,
  eventId: string,
  link: JournalLink,
  onlyUnlinked = false,
): Promise<void> {
  if (!isValidUuid(eventId)) return;
  await runTenantWorkDb(db, tenantId, async () => {
    await scopedHandle(db)
      .update(omniEvents)
      .set({
        chatUuid: link.chatUuid,
        canonicalChatId: link.canonicalChatId,
        personId: sql`coalesce(${omniEvents.personId}, ${link.personId})`,
      })
      .where(and(eq(omniEvents.id, eventId), onlyUnlinked ? isNull(omniEvents.chatUuid) : undefined));
  }).catch((err) => {
    log.debug('Failed to link journal row (non-critical)', { eventId, error: String(err) });
  });
}

const WHATSAPP_PHONE_JID_SUFFIX = '@s.whatsapp.net';

/**
 * Extract a phone JID from `message.sent`'s `to` field when `chatExternalId` is
 * a WhatsApp LID, so outbound sends can probe for an existing phone-keyed chat
 * via `resolveOrCreateChat` instead of creating a duplicate `@lid` chat.
 */
function extractSentResolvedPhoneJid(chatExternalId: string, to: string | undefined): string | undefined {
  if (!chatExternalId.endsWith('@lid')) return undefined;
  const normalizedTo = truncate(to, 255);
  if (!normalizedTo || !normalizedTo.endsWith(WHATSAPP_PHONE_JID_SUFFIX)) return undefined;
  if (normalizedTo.slice(0, -WHATSAPP_PHONE_JID_SUFFIX.length).trim().length === 0) return undefined;
  return normalizedTo;
}

/**
 * Find or create the chat for an inbound or outbound message.
 *
 * For LID-canonical messages (@lid chatExternalId with resolvedPhoneJid in rawPayload):
 * probes for a pre-existing phone chat BEFORE calling findOrCreate. Without this,
 * findOrCreate creates a new @lid chat (LID mapping not yet written at that point),
 * and even after upsertLidMapping the split is permanent — direct externalId matches
 * win over mapping fallback in findByExternalIdSmart, so phone lookups keep routing
 * to the old phone chat forever.
 */
async function resolveOrCreateChat(
  services: Services,
  instanceId: string,
  chatExternalId: string,
  chatType: ChatType,
  channel: ChannelType,
  effectiveName: string | undefined,
  canonicalId: string | undefined,
  rawPayload: Record<string, unknown> | undefined,
  trustedTenantId: string | null,
): ReturnType<typeof services.chats.findOrCreate> {
  const resolvedPhoneJid = rawPayload?.resolvedPhoneJid as string | undefined;
  if (chatExternalId.endsWith('@lid') && resolvedPhoneJid) {
    return services.chats.findByExternalIdSmart(instanceId, resolvedPhoneJid).then((phoneChat) => {
      if (phoneChat) {
        // Persist mapping so subsequent LID lookups also route to this phone chat.
        // Unawaited: own worker scope, never the handler's transaction.
        runTenantWorkDb(services.db, trustedTenantId, () =>
          services.chats.upsertLidMapping(instanceId, chatExternalId, resolvedPhoneJid),
        ).catch((err) => {
          log.debug('Failed to persist LID mapping during chat pre-check (non-critical)', { error: String(err) });
        });
        return { chat: phoneChat, created: false };
      }
      return services.chats.findOrCreate(instanceId, chatExternalId, {
        chatType,
        channel,
        name: effectiveName,
        canonicalId,
      });
    });
  }
  return services.chats.findOrCreate(instanceId, chatExternalId, {
    chatType,
    channel,
    name: effectiveName,
    canonicalId,
  });
}

/**
 * Resolve a reply's target to our own row id (#889).
 *
 * `replyToMessageId` has existed on the schema since 0000 and was never once
 * written: only the platform's `replyToExternalId` was stored, so nothing
 * could join a reply to the message it answers without a second lookup by
 * external id. Both helpers (resolveReplyToMessage, updateReplyToReference)
 * already existed and had no callers.
 *
 * Best-effort: a reply can arrive before the message it answers (history sync
 * out of order, or a quote of something older than our retention), and that
 * must not fail the persist.
 */
async function linkReplyTarget(
  services: Services,
  chatId: string,
  messageId: string,
  replyToExternalId: string | undefined,
): Promise<void> {
  if (!replyToExternalId) return;
  try {
    const replyToMessageId = await services.messages.resolveReplyToMessage(chatId, replyToExternalId);
    if (replyToMessageId) {
      await services.messages.updateReplyToReference(messageId, replyToMessageId);
    }
  } catch (error) {
    log.debug('Could not resolve reply target', {
      chatId,
      replyToExternalId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Link a thread reply to its root and bump the root's denormalized reply
 * bookkeeping (#889).
 *
 * 0048 added `thread_root_message_id` / `reply_count` / `latest_reply_at`
 * alongside `thread_external_id`, but only the external id ever got a writer.
 * This resolves the root by external id (Slack's `thread_ts` is the root's own
 * ts) and fills in the other three.
 *
 * Best-effort, like linkReplyTarget: 0048 deliberately shipped without a
 * backfill, so a reply can reference a root that predates the column — and a
 * history sync can deliver the reply before the root. Neither may fail the
 * persist. Called only when the row was just created, so a redelivered event
 * cannot double-count.
 */
export async function linkThreadRoot(
  services: Services,
  chatId: string,
  messageId: string,
  messageExternalId: string,
  threadExternalId: string | undefined,
  repliedAt: Date,
): Promise<void> {
  // The root carries its own ts as thread_ts once it has replies — not a reply.
  if (!threadExternalId || threadExternalId === messageExternalId) return;
  try {
    const rootMessageId = await services.messages.resolveReplyToMessage(chatId, threadExternalId);
    if (!rootMessageId) return;
    await services.messages.setThreadRoot(messageId, rootMessageId);
    await services.messages.recordThreadReply(rootMessageId, repliedAt);
  } catch (error) {
    log.debug('Could not link thread root', {
      chatId,
      threadExternalId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Handle message.received event - main processing logic
 */
async function handleMessageReceived(
  services: Services,
  payload: MessageReceivedPayload,
  metadata: MessageMetadata,
  eventTimestamp: number,
  trustedTenantId: string | null,
  identity: IdentityResult,
  eventId?: string,
): Promise<JournalLink | undefined> {
  const channel = (metadata.channelType ?? 'whatsapp') as ChannelType;
  const isHistorySync = metadata.ingestMode === 'history-sync';

  const chatExternalId = truncate(payload.chatId, 255) ?? payload.chatId;
  const messageExternalId = truncate(payload.externalId, 255) ?? payload.externalId;
  // Deep-sanitize rawPayload: WhatsApp protobuf can contain invalid UTF-8 bytes
  // (e.g. truncated multi-byte chars) that PostgreSQL rejects on insert
  const rawPayload = payload.rawPayload ? deepSanitize(payload.rawPayload) : undefined;

  // Step 1: Find or create chat
  const chatType = inferChatType(payload.chatId, rawPayload?.isGroup as boolean | undefined);
  const isFromMe = rawPayload?.isFromMe === true;

  // Resolve the chat name based on direction and chat type.
  // For outbound DMs, we look at rawPayload fields (recipientName, verifiedBizName)
  // since pushName is our own name, not the contact's.
  const pushName = truncate(payload.senderName ?? (rawPayload?.pushName as string | undefined), 255);
  const chatName = truncate(payload.chatName ?? (rawPayload?.chatName as string | undefined), 255);
  const effectiveName = resolveEffectiveChatName({ chatType, isFromMe, chatName, pushName, rawPayload });

  // Determine canonicalId upfront for phone-based chats
  const canonicalId = chatExternalId.endsWith('@s.whatsapp.net') ? chatExternalId : undefined;

  const { chat, created: chatCreated } = await resolveOrCreateChat(
    services,
    metadata.instanceId,
    chatExternalId,
    chatType,
    channel,
    effectiveName,
    canonicalId,
    rawPayload,
    trustedTenantId,
  );

  // Post-process chat: canonicalId, LID mapping, name updates
  await postProcessChat(
    services,
    chat,
    chatCreated,
    chatExternalId,
    chatType,
    channel,
    pushName,
    metadata.instanceId,
    rawPayload,
    isFromMe,
    chatName,
    trustedTenantId,
  );

  // Step 2: sender identity, resolved by the caller in its OWN work item before
  // this transaction opened (see `resolveSenderIdentityForWorkItem`).
  const { personId, platformIdentityId } = identity;

  // Step 3: Find or create participant (with identity links)
  const participantResult = await maybeFindOrCreateParticipant(
    services,
    chat.id,
    payload.from,
    rawPayload,
    personId,
    platformIdentityId,
    payload.senderName,
  );

  // Step 4: Resolve sender display name (fallback chain: senderName > pushName > participant > undefined)
  const senderDisplayName = resolveSenderDisplayName(payload.senderName, rawPayload, participantResult);

  // Step 5: Build and create message
  const quotedMessage = rawPayload?.quotedMessage as Record<string, unknown> | undefined;
  const platformTimestamp = extractPlatformTimestamp(rawPayload, eventTimestamp);

  // For history-sync messages, messageTimestamp is the source of truth.
  // If it's missing (null), we have no reliable timestamp to preserve — skip rather than
  // storing with event.timestamp (= Date.now()), which would be misleading.
  if (isHistorySync && platformTimestamp === null) {
    log.debug('Skipping history-sync message without messageTimestamp', {
      externalId: payload.externalId,
      chatId: payload.chatId,
    });
    return;
  }

  const { message, created } = await services.messages.findOrCreate(
    chat.id,
    messageExternalId,
    {
      source: isHistorySync ? 'sync' : 'realtime',
      messageType: mapContentType(payload.content.type),
      textContent: sanitizeText(payload.content.text),
      // platformTimestamp is null only for realtime messages without messageTimestamp;
      // fall back to event.timestamp (≈ now) — acceptable for realtime, not for history-sync
      // (history-sync null case is already handled above with early return).
      platformTimestamp: platformTimestamp ?? new Date(eventTimestamp),
      senderPlatformUserId: truncate(payload.from, 255),
      senderDisplayName,
      senderPersonId: personId,
      senderPlatformIdentityId: platformIdentityId,
      isFromMe: rawPayload?.isFromMe === true,
      hasMedia: !!(payload.content.mediaUrl || payload.content.mimeType),
      mediaMimeType: truncate(payload.content.mimeType, 100),
      mediaUrl: payload.content.mediaUrl,
      mediaLocalPath: rawPayload?.mediaLocalPath as string | undefined,
      replyToExternalId: truncate(payload.replyToId, 255),
      quotedText: quotedMessage?.conversation as string | undefined,
      quotedSenderName: await resolveQuotedSenderName(services, chat.id, quotedMessage),
      // Thread (#889) — previously dropped: threadId rode along in the payload
      // for per_thread session routing and was never persisted.
      threadExternalId: truncate(payload.threadId, 255),
      isThreadBroadcast: rawPayload?.isThreadBroadcast === true,
      isForwarded: !!(rawPayload?.isForwarded || rawPayload?.forwardingScore),
      isEdit: isReceivedEdit(payload),
      rawPayload,
    },
    async (tx) => {
      if (payload.from) {
        await services.chats.recordParticipantActivity(chat.id, truncate(payload.from, 255) ?? payload.from, tx);
      }
    },
  );

  // Telegram and WhatsApp edits can arrive as "message.received" with a stable externalId.
  // When we detect an edit, update the existing unified message instead of treating it as a duplicate.
  await maybeRecordMessageEdit(
    services,
    created,
    rawPayload,
    chat.id,
    message.id,
    payload.content.type,
    sanitizeText(payload.content.text) ?? undefined,
    platformTimestamp ?? new Date(eventTimestamp),
    payload.from,
    eventId,
  );

  if (created) {
    log.debug('Created message', { externalId: payload.externalId, chatId: chat.id });

    await linkReplyTarget(services, chat.id, message.id, payload.replyToId);
    await linkThreadRoot(
      services,
      chat.id,
      message.id,
      messageExternalId,
      truncate(payload.threadId, 255),
      platformTimestamp ?? new Date(eventTimestamp),
    );
  }

  // Update instance recency (edits should not bump recency)
  maybeUpdateInstanceRecency(
    services,
    metadata.instanceId,
    rawPayload,
    payload,
    platformTimestamp ?? new Date(eventTimestamp),
    trustedTenantId,
  );
  return { chatUuid: chat.id, canonicalChatId: chat.canonicalId ?? null, personId: personId ?? null };
}

/**
 * Log detailed error info for message.received failures
 */
function logMessageReceivedError(payload: MessageReceivedPayload, error: unknown): void {
  // A mutation waiting for its target is retried, not failed.
  if (error instanceof RetryLaterError) return;
  const rawPayload = payload.rawPayload;
  const quotedMsg = rawPayload?.quotedMessage as Record<string, unknown> | undefined;
  const longFields = findLongStrings(rawPayload, 'raw.');

  log.error('Failed to persist message.received to unified model', {
    externalId: payload.externalId,
    error: String(error),
    fieldLengths: {
      chatId: payload.chatId?.length,
      from: payload.from?.length,
      pushName: (rawPayload?.pushName as string)?.length,
      chatName: (rawPayload?.chatName as string)?.length,
      mimeType: payload.content?.mimeType?.length,
      replyToId: payload.replyToId?.length,
      quotedPushName: (quotedMsg?.pushName as string)?.length,
      quotedParticipant: (quotedMsg?.participant as string)?.length,
    },
    longFields: Object.keys(longFields).length > 0 ? longFields : undefined,
  });
}

/**
 * Handle message.pinned / message.unpinned — record per-message pin state (#889).
 *
 * Non-critical like delivery status: a failed update leaves the pin column
 * stale, never a message missing, so errors are logged and not re-thrown.
 */
async function handleMessagePinState(
  services: Services,
  event: TypedOmniEvent<'message.pinned' | 'message.unpinned'>,
  pinned: boolean,
): Promise<void> {
  const payload = event.payload;
  const metadata = event.metadata;
  if (!metadata.instanceId) return;
  const instanceId = metadata.instanceId;

  try {
    // Lookup + pin update are one work item: one worker transaction.
    await runConsumerInTenantContext(services.db, event, async () => {
      const chat = await services.chats.findByExternalIdSmart(instanceId, payload.chatId);
      if (!chat) {
        log.debug('Chat not found for pin update', { chatId: payload.chatId });
        return;
      }

      await services.messages.setPinned(chat.id, payload.messageId, pinned, payload.from);
      log.debug('Updated message pin state', { chatId: chat.id, messageId: payload.messageId, pinned });
    });
  } catch (error) {
    log.error('Failed to update pin state', {
      messageId: payload.messageId,
      error: String(error),
    });
  }
}

/**
 * Handle message.failed — the channel reported that an outbound message did
 * not reach the recipient (#1277). Marks it `failed` unless the platform has
 * already reported it delivered/read, and points `latestEventId` at this
 * event, whose payload keeps the error and error code.
 *
 * A failure without `externalId` (the send never got a platform id) has no
 * stored message to update. Non-critical like delivered/read: errors are
 * logged, not re-thrown.
 */
export async function handleMessageFailed(services: Services, event: TypedOmniEvent<'message.failed'>): Promise<void> {
  const payload = event.payload;
  const metadata = event.metadata;
  if (!metadata.instanceId || !payload.externalId) return;
  if (isInternalWhatsAppJid(payload.chatId)) return;
  const instanceId = metadata.instanceId;
  const externalId = payload.externalId;

  try {
    // Lookup + status update are one work item: one worker transaction.
    await runConsumerInTenantContext(services.db, event, async () => {
      const chat = await services.chats.findByExternalIdSmart(instanceId, payload.chatId);
      if (!chat) {
        log.debug('Chat not found for message.failed', { chatId: payload.chatId });
        return;
      }

      const message = await services.messages.getByExternalId(chat.id, externalId);
      if (!message) {
        log.debug('Message not found for message.failed', { externalId });
        return;
      }

      const updated = await services.messages.markDeliveryFailed(
        message.id,
        isValidUuid(event.id) ? event.id : undefined,
      );
      log.debug('Updated message delivery status', {
        messageId: message.id,
        status: updated ? 'failed' : `kept ${message.deliveryStatus}`,
        errorCode: payload.errorCode,
      });
    });
  } catch (error) {
    log.error('Failed to mark message as failed', { externalId, error: String(error) });
  }
}

/**
 * Handle reaction.received / reaction.removed — attach the reaction to the
 * target message's `reactions` column (#1033). Reactions are NOT messages and
 * never arrive as message.received; this is the only persistence path for them.
 */
export async function handleReactionState(
  services: Services,
  event: TypedOmniEvent<'reaction.received' | 'reaction.removed'>,
  added: boolean,
  waits = new MutationWaits(),
): Promise<void> {
  const payload = event.payload;
  const metadata = event.metadata;
  if (!metadata.instanceId) return;
  const instanceId = metadata.instanceId;

  try {
    await runConsumerInTenantContext(services.db, event, async () => {
      const chat = await services.chats.findByExternalIdSmart(instanceId, payload.chatId);
      const message = chat ? await services.messages.getByExternalId(chat.id, payload.messageId) : null;
      if (!chat || !message) {
        waitForMutationTarget(event, chat ? 'target' : 'chat', waits);
        return;
      }
      waits.release(event.id);

      if (added) {
        // The chat's channel decides the semantics: on WhatsApp a new emoji
        // replaces the user's previous reaction on the message.
        await services.messages.addReaction(
          message.id,
          {
            emoji: payload.emoji,
            platformUserId: payload.from,
            isCustomEmoji: payload.isCustomEmoji,
            customEmojiId: payload.isCustomEmoji ? payload.emoji : undefined,
          },
          event.id,
          chat.channel,
        );
      } else {
        await services.messages.removeReaction(message.id, payload.from, payload.emoji, event.id);
      }
      log.debug('Updated message reactions', { messageId: message.id, emoji: payload.emoji, added });
    });
  } catch (error) {
    if (error instanceof RetryLaterError) throw error;
    log.error('Failed to update message reactions', {
      messageId: payload.messageId,
      error: String(error),
    });
    throw error;
  }
}

// ============================================================================
// Main Setup
// ============================================================================

/**
 * Redeliveries before a received or sent message goes to the dead letter. NATS
 * counts every delivery, including a message pulled and handed back unrun at
 * shutdown, so each deploy while a message is pending uses one. 9 leaves room
 * for hand-backs on top of the real attempts. Retry backoff is capped at 30 s,
 * so a message that always fails reaches the dead letter a few minutes later
 * than before.
 */
export const PERSISTENCE_MAX_RETRIES = 9;

/** A delete, or a passive Slack edit, only mutates a row that already exists. */
function isExistingOnlyMutation(payload: MessageReceivedPayload, metadata: OmniEvent['metadata']): boolean {
  return (
    payload.content.type === 'delete' ||
    (metadata.channelType === 'slack' &&
      payload.content.type === 'edit' &&
      payload.rawPayload?.noAgentDispatch === true)
  );
}

/** A stored message.received only needs its journal link checked on redelivery. */
async function findReceivedStoredCopy(
  services: Services,
  payload: MessageReceivedPayload,
  metadata: OmniEvent['metadata'],
  instanceId: string,
  existingOnly: boolean,
  trustedTenantId: string | null,
): Promise<JournalLink | null> {
  if (!isReceivedCopyCandidate(payload, metadata, existingOnly)) return null;
  return findStoredCopy(
    services,
    instanceId,
    truncate(payload.chatId, 255) ?? payload.chatId,
    truncate(payload.externalId, 255) ?? payload.externalId,
    {
      mediaUrl: payload.content.mediaUrl,
      mediaMimeType: truncate(payload.content.mimeType, 100),
      mediaLocalPath: payload.rawPayload?.mediaLocalPath as string | undefined,
    },
    trustedTenantId,
  );
}

/**
 * Set up message persistence - subscribes to message events and writes to chats/messages tables
 */
export async function setupMessagePersistence(eventBus: EventBus, services: Services): Promise<void> {
  const mutationWaits = new MutationWaits();
  // Reactions wait in their own budget, so a burst of them cannot make a delete ack unapplied.
  const reactionWaits = new MutationWaits();
  try {
    // Subscribe to message.received with durable consumer for reliability
    // - durable: survives API restarts, resumes from last acked message
    // - queue: load balances across multiple API instances
    // - maxRetries: retries failed messages before dead letter
    await eventBus.subscribe(
      'message.received',
      async (event) => {
        const payload = event.payload as MessageReceivedPayload;
        const metadata = event.metadata;

        // Skip if no instance ID
        if (!metadata.instanceId) {
          log.debug('Skipping message without instanceId', { externalId: payload.externalId });
          return;
        }

        // The trusted tenant for this work item, read from the producer-stamped
        // envelope and NEVER from the payload (G5, ADR-0008). It is threaded into
        // the handler so the fire-and-forget writes it spawns can open their own
        // scopes; the awaited work is wrapped below.
        const classification = classifyEnvelope(metadata);
        // Refused HERE, not merely inside `runConsumerInTenantContext` below:
        // the identity resolution is hoisted ahead of that call, so the
        // quarantine check has to come ahead of BOTH or a malformed envelope
        // would get one write in before being rejected.
        if (classification.world === 'quarantine') {
          throw new WorkerTenantContextError(`refusing to process a quarantined envelope (${classification.reason})`);
        }
        const trustedTenantId = classification.world === 'tenant' ? classification.tenantId : null;
        // Captured before the closure below: TypeScript drops the narrowing from
        // the `!metadata.instanceId` guard across a callback boundary.
        const instanceId = metadata.instanceId;

        try {
          const workMetadata = { ...metadata, instanceId };
          // Resolved BEFORE the persistence transaction opens — its own work
          // item, its own scope, G6-gated (see the function's header).
          const existingOnly = isExistingOnlyMutation(payload, metadata);
          const stored = await findReceivedStoredCopy(
            services,
            payload,
            metadata,
            instanceId,
            existingOnly,
            trustedTenantId,
          );
          if (stored) {
            // A prior delivery may have committed the message but not its journal link.
            await linkJournalRow(services.db, trustedTenantId, event.id, stored, true);
            log.debug('Skipping message.received already stored', { externalId: payload.externalId });
            return;
          }
          const identity = existingOnly
            ? null
            : await resolveSenderIdentityForWorkItem(
                services,
                payload,
                workMetadata,
                (metadata.channelType ?? 'whatsapp') as ChannelType,
                trustedTenantId,
              );
          const journalLink = await runConsumerInTenantContext(services.db, event, () =>
            identity === null
              ? handleStoredMessageMutation(services, event, instanceId, mutationWaits)
              : handleMessageReceived(
                  services,
                  payload,
                  workMetadata,
                  event.timestamp,
                  trustedTenantId,
                  identity,
                  isValidUuid(event.id) ? event.id : undefined,
                ),
          );
          // After commit: the event-persistence consumer races this one, so its
          // journal row may have been written before the chat/person existed
          // (#1035). Own work scope, never the handler's transaction.
          if (journalLink) {
            await linkJournalRow(services.db, trustedTenantId, event.id, journalLink);
          }
          // Sentry metric: message received count by channel
          if (sentryEnabled()) {
            Sentry.metrics.count('messages.received', 1, {
              attributes: { channel_type: metadata.channelType ?? 'whatsapp' },
            });
          }
          // Track consumer offset after successful processing
          if (metadata.streamSequence) {
            await services.consumerOffsets.updateOffset(
              'message-persistence-received',
              'MESSAGE',
              metadata.streamSequence,
              event.id,
            );
          }
        } catch (error) {
          logMessageReceivedError(payload, error);
          throw error;
        }
      },
      {
        durable: 'message-persistence-received',
        queue: 'message-persistence',
        maxRetries: PERSISTENCE_MAX_RETRIES,
        retryDelayMs: 1000,
        startFrom: 'first',
        ackWaitMs: 15 * 60_000,
        batchSize: 10,
        // One chat at a time, in order: a message row must exist before edits and
        // deletes for it apply (#1200). Different chats run in parallel, because one
        // serial lane cannot keep up with peak traffic when the DB is remote.
        concurrency: PERSISTENCE_CONCURRENCY,
        orderingKey: byChat,
      },
    );

    // Subscribe to message.sent with durable consumer
    await eventBus.subscribe(
      'message.sent',
      async (event) => {
        const payload = event.payload as MessageSentPayload;
        const metadata = event.metadata;

        try {
          // Skip if no instance ID
          if (!metadata.instanceId) {
            log.debug('Skipping sent message without instanceId', { externalId: payload.externalId });
            return;
          }

          // Truncate IDs for varchar(255) safety
          const chatExternalId = truncate(payload.chatId, 255) ?? payload.chatId;
          const messageExternalId = truncate(payload.externalId, 255) ?? payload.externalId;

          const sentInstanceId = metadata.instanceId;
          const sentClassification = classifyEnvelope(metadata);
          const sentTenantId = sentClassification.world === 'tenant' ? sentClassification.tenantId : null;

          if (
            sentClassification.world !== 'quarantine' &&
            (await findStoredCopy(
              services,
              sentInstanceId,
              chatExternalId,
              messageExternalId,
              {
                mediaUrl: payload.content.mediaUrl,
                mediaMimeType: truncate(payload.content.mimeType, 100),
                mediaLocalPath: payload.content.localPath,
              },
              sentTenantId,
            ))
          ) {
            log.debug('Skipping message.sent already stored', { externalId: payload.externalId });
            return;
          }

          // The chat + message writes are one work item: one worker transaction.
          const { chat, message, created } = await runConsumerInTenantContext(services.db, event, async () => {
            const chatType = inferChatType(payload.chatId);
            const channel = (metadata.channelType ?? 'whatsapp') as ChannelType;
            const sentResolvedPhoneJid = extractSentResolvedPhoneJid(chatExternalId, payload.to);
            const existingLidChat = sentResolvedPhoneJid
              ? await services.chats.getByExternalId(sentInstanceId, chatExternalId)
              : null;

            // Keep an existing @lid chat; otherwise reuse a phone-keyed chat when sending to a @lid with a phone `to`
            const { chat } = existingLidChat
              ? { chat: existingLidChat }
              : sentResolvedPhoneJid
                ? await resolveOrCreateChat(
                    services,
                    sentInstanceId,
                    chatExternalId,
                    chatType,
                    channel,
                    undefined,
                    undefined,
                    { resolvedPhoneJid: sentResolvedPhoneJid },
                    sentTenantId,
                  )
                : await services.chats.findOrCreate(sentInstanceId, chatExternalId, {
                    chatType,
                    channel,
                  });

            const sentContent = buildSentMessageContentFields(payload);

            // Create message (sent by us)
            const { message, created } = await services.messages.findOrCreate(chat.id, messageExternalId, {
              source: 'realtime',
              messageType: mapContentType(payload.content.type),
              textContent: sentContent.textContent,
              platformTimestamp: new Date(event.timestamp),
              // Sender info (from us)
              senderPersonId: metadata.personId,
              senderPlatformIdentityId: metadata.platformIdentityId,
              isFromMe: true,
              senderAgentId: (payload as MessageSentPayload & { senderAgentId?: string }).senderAgentId ?? null,
              // Media
              hasMedia: sentContent.hasMedia,
              mediaMimeType: sentContent.mediaMimeType,
              mediaUrl: sentContent.mediaUrl,
              mediaLocalPath: sentContent.mediaLocalPath,
              mediaMetadata: sentContent.mediaMetadata,
              isEdit: payload.content.type === 'edit',
              rawPayload: sentContent.rawPayload,
              // Reply info - truncate varchar(255) fields
              replyToExternalId: truncate(payload.replyToId, 255),
              // Thread (#889) — keep outbound symmetric with inbound, otherwise
              // our own thread replies read back as top-level channel messages.
              threadExternalId: truncate(payload.threadId, 255),
            });

            if (created) {
              await linkThreadRoot(
                services,
                chat.id,
                message.id,
                messageExternalId,
                truncate(payload.threadId, 255),
                new Date(event.timestamp),
              );
            }

            return { chat, message, created };
          });

          if (created) {
            log.debug('Created sent message', {
              messageId: message.id,
              externalId: payload.externalId,
              chatId: chat.id,
            });
          }

          // Track consumer offset after successful processing
          if (metadata.streamSequence) {
            await services.consumerOffsets.updateOffset(
              'message-persistence-sent',
              'MESSAGE',
              metadata.streamSequence,
              event.id,
            );
          }
        } catch (error) {
          log.error('Failed to persist message.sent to unified model', {
            externalId: payload.externalId,
            error: String(error),
          });
          throw error;
        }
      },
      {
        durable: 'message-persistence-sent',
        queue: 'message-persistence',
        maxRetries: PERSISTENCE_MAX_RETRIES,
        retryDelayMs: 1000,
        startFrom: 'first',
        ackWaitMs: 15 * 60_000,
        batchSize: 10,
        // One chat at a time, in order: a sent-message row must exist before its
        // edits apply (#1200). Different chats run in parallel.
        concurrency: PERSISTENCE_CONCURRENCY,
        orderingKey: byChat,
      },
    );

    // Subscribe to message.delivered - update delivery status
    await eventBus.subscribe(
      'message.delivered',
      async (event) => {
        const payload = event.payload as { externalId: string; chatId: string; deliveredAt: number };
        const metadata = event.metadata;

        try {
          if (!metadata.instanceId) return;

          // Skip internal WhatsApp JIDs (device sync, broadcasts, newsletters)
          if (isInternalWhatsAppJid(payload.chatId)) return;
          const deliveredInstanceId = metadata.instanceId;

          // Lookup + status update are one work item: one worker transaction.
          await runConsumerInTenantContext(services.db, event, async () => {
            // Find the chat (use smart lookup to handle LID/phone JID resolution)
            const chat = await services.chats.findByExternalIdSmart(deliveredInstanceId, payload.chatId);
            if (!chat) {
              log.debug('Chat not found for message.delivered', { chatId: payload.chatId });
              return;
            }

            // Find the message
            const message = await services.messages.getByExternalId(chat.id, payload.externalId);
            if (!message) {
              log.debug('Message not found for message.delivered', { externalId: payload.externalId });
              return;
            }

            // Forward-only: a late or redelivered `delivered` never overwrites `read`.
            const advanced = await services.messages.advanceDeliveryStatus(message.id, 'delivered');
            log.debug(advanced ? 'Updated message delivery status' : 'Delivery status already at or past target', {
              messageId: message.id,
              status: 'delivered',
            });
          });
        } catch (error) {
          log.error('Failed to update delivery status', {
            externalId: payload.externalId,
            error: String(error),
          });
          // Note: Not re-throwing - delivery status updates are non-critical
          // If they fail, the message is still stored, just status may be stale
        }
      },
      {
        durable: 'message-persistence-delivered',
        queue: 'message-persistence',
        maxRetries: 2,
        retryDelayMs: 500,
        startFrom: 'first',
        concurrency: 1, // serial (#1200): delivered must not overwrite a later read status
      },
    );

    // Subscribe to message.read - update delivery status
    await eventBus.subscribe(
      'message.read',
      async (event) => {
        const payload = event.payload as { externalId: string; chatId: string; readAt: number };
        const metadata = event.metadata;

        try {
          if (!metadata.instanceId) return;

          // Skip internal WhatsApp JIDs (device sync, broadcasts, newsletters)
          if (isInternalWhatsAppJid(payload.chatId)) return;
          const readInstanceId = metadata.instanceId;

          // Lookup + status update are one work item: one worker transaction.
          await runConsumerInTenantContext(services.db, event, async () => {
            // Find the chat (use smart lookup to handle LID/phone JID resolution)
            const chat = await services.chats.findByExternalIdSmart(readInstanceId, payload.chatId);
            if (!chat) {
              log.debug('Chat not found for message.read', { chatId: payload.chatId });
              return;
            }

            // Find the message
            const message = await services.messages.getByExternalId(chat.id, payload.externalId);
            if (!message) {
              log.debug('Message not found for message.read', { externalId: payload.externalId });
              return;
            }

            // Forward-only: a redelivered `read` is a no-op.
            const advanced = await services.messages.advanceDeliveryStatus(message.id, 'read');
            log.debug(advanced ? 'Updated message delivery status' : 'Delivery status already at or past target', {
              messageId: message.id,
              status: 'read',
            });
          });
        } catch (error) {
          log.error('Failed to update read status', {
            externalId: payload.externalId,
            error: String(error),
          });
          // Note: Not re-throwing - read status updates are non-critical
        }
      },
      {
        durable: 'message-persistence-read',
        queue: 'message-persistence',
        maxRetries: 2,
        retryDelayMs: 500,
        startFrom: 'first',
        concurrency: 1, // serial (#1200): read must land after sent/delivered for the same message
      },
    );

    // Subscribe to message.failed - mark the outbound message as failed (#1277)
    await eventBus.subscribe('message.failed', (event) => handleMessageFailed(services, event), {
      durable: 'message-persistence-failed',
      queue: 'message-persistence',
      maxRetries: 2,
      retryDelayMs: 500,
      startFrom: 'first',
      concurrency: 1, // serial (#1200), like delivered/read
    });

    // Subscribe to message.pinned / message.unpinned — per-message pin state (#889)
    await eventBus.subscribe('message.pinned', (event) => handleMessagePinState(services, event, true), {
      durable: 'message-persistence-pinned',
      queue: 'message-persistence',
      maxRetries: 2,
      retryDelayMs: 500,
      startFrom: 'first',
      concurrency: 1, // serial (#1200): pin/unpin of one message must apply in order
    });

    await eventBus.subscribe('message.unpinned', (event) => handleMessagePinState(services, event, false), {
      durable: 'message-persistence-unpinned',
      queue: 'message-persistence',
      maxRetries: 2,
      retryDelayMs: 500,
      startFrom: 'first',
      concurrency: 1, // serial (#1200): pin/unpin of one message must apply in order
    });

    // Subscribe to reaction.received / reaction.removed — per-message reactions (#1033)
    await eventBus.subscribe(
      'reaction.received',
      (event) => handleReactionState(services, event, true, reactionWaits),
      {
        durable: 'message-persistence-reaction-received',
        queue: 'message-persistence',
        maxRetries: PERSISTENCE_MAX_RETRIES,
        retryDelayMs: 500,
        startFrom: 'first',
        concurrency: 1, // serial (#1200): reaction add/remove of one emoji must apply in order
      },
    );

    await eventBus.subscribe(
      'reaction.removed',
      (event) => handleReactionState(services, event, false, reactionWaits),
      {
        durable: 'message-persistence-reaction-removed',
        queue: 'message-persistence',
        maxRetries: PERSISTENCE_MAX_RETRIES,
        retryDelayMs: 500,
        startFrom: 'first',
        concurrency: 1, // serial (#1200): reaction add/remove of one emoji must apply in order
      },
    );

    // Subscribe to instance.connected for post-reconnect backfill detection
    await eventBus.subscribe(
      'instance.connected',
      async (event) => {
        const payload = event.payload as { instanceId: string };
        const instanceId = payload.instanceId;
        if (!instanceId) return;

        // Classified once for the whole handler: the `instances` read below runs
        // in a worker scope, while `syncJobs.create` (which PUBLISHES) stays
        // outside it — holding a transaction across a publish would make the
        // event a pre-commit side effect (a phantom on rollback).
        const reconnectClassification = classifyEnvelope(event.metadata);
        const reconnectTenantId = reconnectClassification.world === 'tenant' ? reconnectClassification.tenantId : null;
        if (reconnectClassification.world === 'quarantine') {
          throw new Error(
            `message-persistence: refusing a quarantined instance.connected envelope (${reconnectClassification.reason})`,
          );
        }

        try {
          const lastMessageAt = await runTenantWorkDb(services.db, reconnectTenantId, () =>
            services.instances.getLastMessageAt(instanceId),
          );
          if (!lastMessageAt) return;

          const gapMs = Date.now() - lastMessageAt.getTime();
          const gapMinutes = Math.round(gapMs / 60_000);

          // In dev mode, use higher threshold (60 min) to avoid spam on frequent restarts
          const isDev = process.env.NODE_ENV === 'development';
          const gapThresholdMs = isDev ? 60 * 60 * 1000 : 5 * 60 * 1000; // 60 min in dev, 5 min in prod

          // Only trigger backfill if gap exceeds threshold
          if (gapMs > gapThresholdMs) {
            const channelType = event.metadata.channelType ?? ('whatsapp-baileys' as ChannelType);

            // Discord sync requires a specific channelId — skip auto-backfill
            // (users can trigger per-channel sync manually via POST /instances/:id/sync)
            if (channelType === 'discord') {
              log.info('Instance reconnected with message gap (Discord — skipping auto-backfill, use manual sync)', {
                instanceId,
                gapMinutes,
              });
            } else {
              log.warn('Instance reconnected with message gap', {
                instanceId,
                lastMessageAt: lastMessageAt.toISOString(),
                gapMinutes,
              });

              // Create a sync job (inserts DB row + publishes sync.started event).
              // The job is created for the RECONNECTED INSTANCE's tenant, taken
              // from the `instance.connected` envelope the producer stamped
              // (G5, ADR-0008) — never from the payload. A legacy envelope
              // threads null and the create runs ambient, byte-identically.
              const job = await services.syncJobs.create({
                instanceId,
                channelType,
                type: 'messages',
                config: {
                  since: lastMessageAt.toISOString(),
                  until: new Date().toISOString(),
                },
                tenantId: reconnectTenantId,
              });

              log.info('Post-reconnect backfill triggered', {
                instanceId,
                jobId: job.id,
                since: lastMessageAt.toISOString(),
                gapMinutes,
              });
            }
          } else {
            log.debug('Instance reconnected, gap within threshold', { instanceId, gapMinutes });
          }
        } catch (error) {
          log.warn('Post-reconnect gap check failed (non-critical)', {
            instanceId,
            error: String(error),
          });
        }
      },
      {
        durable: 'message-persistence-reconnect',
        queue: 'message-persistence',
        maxRetries: 2,
        retryDelayMs: 1000,
        startFrom: 'first',
        concurrency: 1, // serial (#1200): concurrent reconnects of one instance could start duplicate backfill jobs
      },
    );

    log.info('Message persistence initialized - populating unified chats/messages');

    // Startup gap detection (non-blocking)
    detectStartupGaps(services).catch((error) => {
      log.warn('Startup gap detection failed (non-critical)', { error: String(error) });
    });
  } catch (error) {
    log.error('Failed to set up message persistence', { error: String(error) });
    throw error;
  }
}

/**
 * Detect unprocessed message gaps on startup by comparing
 * stored consumer offsets with current stream state.
 */
async function detectStartupGaps(services: Services): Promise<void> {
  const consumers = [
    'message-persistence-received',
    'message-persistence-sent',
    'message-persistence-delivered',
    'message-persistence-read',
  ];

  for (const consumerName of consumers) {
    const offset = await services.consumerOffsets.getOffset(consumerName);
    if (offset > 0) {
      log.info('Consumer startup offset', { consumer: consumerName, lastSequence: offset });
    }
  }
}
