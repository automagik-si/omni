import {
  BaseChannelPlugin,
  createDownloadGuard,
  createInboundDedupeCache,
  createThreadStarterCache,
  sanitizeMessage,
} from '@omni/channel-sdk';
import type {
  ChannelCapabilities,
  DedupeCache,
  FetchHistoryOptions,
  FetchHistoryResult,
  HealthCheck,
  HealthStatus,
  InstanceConfig,
  OutgoingMessage,
  PluginContext,
  SendResult,
  ThreadStarterCache,
} from '@omni/channel-sdk';
import { markdownToWhatsApp } from '@omni/core';
import type { Logger } from '@omni/core';
import type { ChannelType, ContentType } from '@omni/core/types';

import { ZENVIA_CAPABILITIES } from './capabilities';
import { ZenviaClient } from './client';
import { type ConnectorHost, type ConnectorInbound, ZenviaConnectorRuntime } from './connector/runtime';
import {
  ZENVIA_CONNECTOR_ENVS,
  ZENVIA_CONNECTOR_REOPEN_MAX_MINUTES,
  type ZenviaConnectorConfig,
  type ZenviaConnectorEnv,
} from './connector/types';
import { handleZenviaConnectorWebhookRequest } from './handlers/connector-webhook';
import { handleZenviaWebhookRequest } from './handlers/webhook';
import { type HandoffRoutingMiss, parseHandoffRouting, resolveHandoffGroup } from './handoff-routing';
import { parseMediaHosts } from './media-hosts';
import { ZenviaSalesClient } from './sales-client';
import {
  ZENVIA_HANDOFF_SOLUTIONS,
  type ZenviaConfig,
  type ZenviaConversationStatusEvent,
  type ZenviaHandoffSolution,
  type ZenviaInboundContent,
  type ZenviaInboundMessage,
  type ZenviaListedConversation,
  type ZenviaMessageStatusEvent,
  type ZenviaOutboundContent,
  type ZenviaOutboundMessage,
  type ZenviaReferral,
  type ZenviaSendResponse,
} from './types';
import { normalizeConversationStatus, pickOpenConversation } from './utils/conversations';
import { ZenviaApiError, ZenviaErrorCode, isDefinitiveRefusal } from './utils/errors';
import {
  HANDOFF_NOT_CONFIGURED_ERROR,
  buildHandoffNote,
  buildHandoffRouting,
  resolveHandoffMode,
} from './utils/handoff';
import { toSenderId, toZenviaPhone } from './utils/identity';
import { omniTypeForMime } from './utils/media-type';
import { type HostResolver, resolveHostAddresses } from './utils/public-host';

const ZENVIA_MEDIA_TYPES: ReadonlySet<string> = new Set(['image', 'audio', 'video', 'document']);

const downloadGuard = createDownloadGuard();

const SENT_RECIPIENT_MAX_ENTRIES = 5000;
const SENT_RECIPIENT_TTL_MS = 24 * 60 * 60 * 1000;
const RECIPIENT_STATUS_CODES: ReadonlySet<string> = new Set(['DELIVERED', 'READ', 'REJECTED', 'NOT_DELIVERED']);

const CONVERSATION_LOOKUP_SIZE = 100;
const CONVERSATION_LOOKUP_MAX_PAGES = 5;
const CONVERSATION_LOOKUP_SORT = 'createdAt,desc';

interface ZenviaInstanceState {
  client: ZenviaClient;
  salesClient?: ZenviaSalesClient;
  config: ZenviaConfig;
  dedupeCache: DedupeCache;
  sentRecipients: ThreadStarterCache<string>;
  connector?: ZenviaConnectorRuntime;
}

type TransferOutcome =
  | { ok: true }
  | { ok: false; error: string; errorCode?: string; retryable: boolean; rejected?: true };

export class ZenviaPlugin extends BaseChannelPlugin {
  readonly id = 'zenvia' as ChannelType;
  readonly name = 'Zenvia WhatsApp';
  readonly version = '1.0.0';
  readonly capabilities: ChannelCapabilities = ZENVIA_CAPABILITIES;

  private zenviaInstances = new Map<string, ZenviaInstanceState>();

  hostResolver: HostResolver = resolveHostAddresses;

  protected override async onInitialize(_context: PluginContext): Promise<void> {
    this.logger.info('Zenvia plugin initialized');
  }

  protected override async onDestroy(): Promise<void> {
    for (const [, state] of this.zenviaInstances) {
      disposeState(state);
    }
    this.zenviaInstances.clear();
    this.logger.info('Zenvia plugin destroyed');
  }

  async connect(instanceId: string, config: InstanceConfig): Promise<void> {
    const zenviaConfig = readZenviaConfig(config);
    this.dropInstanceState(instanceId);
    if (zenviaConfig.connector) {
      await this.connectLiveChat(instanceId, config, zenviaConfig, zenviaConfig.connector);
      return;
    }

    this.logger.info('Connecting Zenvia instance', { instanceId, senderId: zenviaConfig.senderId });

    const client = new ZenviaClient({
      apiToken: zenviaConfig.apiToken,
      resolveHost: this.hostResolver,
      mediaHosts: zenviaConfig.mediaHosts,
    });

    const reachable = await client.ping();
    if (!reachable) {
      throw new ZenviaApiError(
        ZenviaErrorCode.AUTH_FAILED,
        'Zenvia API rejected the token or is unreachable — check zenviaApiToken',
        { operation: 'connect' },
      );
    }

    let salesClient: ZenviaSalesClient | undefined;
    const hasTransferTarget = Boolean(zenviaConfig.handoffGroupId || zenviaConfig.handoffRouting);
    if (zenviaConfig.salesApiKey && hasTransferTarget) {
      const sales = new ZenviaSalesClient({ apiKey: zenviaConfig.salesApiKey });
      salesClient = sales;
      await this.verifyHandoffGroups(instanceId, zenviaConfig, {
        api: 'Sales',
        listedBy: 'the Sales key',
        listGroups: () => sales.listGroups(),
      });
    } else if (hasTransferTarget) {
      await this.verifyHandoffGroups(instanceId, zenviaConfig, {
        api: 'Conversations',
        listedBy: 'the API token',
        listGroups: () => client.listGroups(),
      });
    } else if (zenviaConfig.salesApiKey || zenviaConfig.handoffUserId) {
      this.logger.warn(
        'Zenvia handoff transfer needs a group (zenviaHandoffGroupId or zenviaHandoffRouting); it stays off',
        { instanceId },
      );
    }

    const replaced = this.zenviaInstances.get(instanceId);
    if (replaced) disposeState(replaced);
    this.zenviaInstances.set(instanceId, {
      client,
      salesClient,
      config: zenviaConfig,
      dedupeCache: createInboundDedupeCache(),
      sentRecipients: createThreadStarterCache<string>({
        ttlMs: SENT_RECIPIENT_TTL_MS,
        maxSize: SENT_RECIPIENT_MAX_ENTRIES,
      }),
    });

    await this.updateInstanceStatus(instanceId, config, {
      state: 'connected',
      since: new Date(),
      message: 'Connected via Zenvia API',
    });

    await this.emitInstanceConnected(instanceId, {
      profileName: 'Zenvia WhatsApp',
      ownerIdentifier: zenviaConfig.senderId,
    });

    this.logger.info('Zenvia instance connected', { instanceId, senderId: zenviaConfig.senderId });
  }

  private async connectLiveChat(
    instanceId: string,
    config: InstanceConfig,
    zenviaConfig: ZenviaConfig,
    connector: ZenviaConnectorConfig,
  ): Promise<void> {
    this.logger.info('Connecting Zenvia instance as a live chat (Agent Connector)', {
      instanceId,
      slug: connector.slug,
      integrationId: connector.integrationId,
      env: connector.env,
    });
    if (!zenviaConfig.handoffGroupId && !zenviaConfig.handoffRouting) {
      this.logger.warn(
        'Zenvia live chat has no handoff queue (zenviaHandoffGroupId or zenviaHandoffRouting); handoffs will be refused',
        { instanceId },
      );
    }

    const state: ZenviaInstanceState = {
      client: new ZenviaClient({
        apiToken: zenviaConfig.apiToken,
        resolveHost: this.hostResolver,
        mediaHosts: zenviaConfig.mediaHosts,
      }),
      config: zenviaConfig,
      dedupeCache: createInboundDedupeCache(),
      sentRecipients: createThreadStarterCache<string>({
        ttlMs: SENT_RECIPIENT_TTL_MS,
        maxSize: SENT_RECIPIENT_MAX_ENTRIES,
      }),
    };
    state.connector = new ZenviaConnectorRuntime(
      instanceId,
      connector,
      this.storage,
      { handoffGroupId: zenviaConfig.handoffGroupId, handoffRouting: zenviaConfig.handoffRouting },
      this.connectorHost(instanceId, state),
    );
    this.zenviaInstances.set(instanceId, state);

    await this.updateInstanceStatus(instanceId, config, {
      state: 'connected',
      since: new Date(),
      message: 'Configured as a Zenvia live chat (Agent Connector)',
    });
    await this.emitInstanceConnected(instanceId, {
      profileName: 'Zenvia live chat',
      ownerIdentifier: zenviaConfig.senderId || `zenvia-connector:${connector.slug}/${connector.integrationId}`,
    });
  }

  private connectorHost(instanceId: string, state: ZenviaInstanceState): ConnectorHost {
    return {
      logger: this.logger,
      publish: (inbound) => this.publishConnectorInbound(instanceId, state, inbound),
      sent: async ({ externalId, chatId, message }) => {
        await this.emitMessageSent({
          instanceId,
          externalId,
          chatId,
          to: message.to,
          content: { type: message.content.type, text: message.content.text, mediaUrl: message.content.mediaUrl },
          replyToId: message.replyTo,
          senderAgentId: message.metadata?.senderAgentId as string | undefined,
        });
      },
      failed: async (failure) => {
        await this.emitMessageFailed({ instanceId, ...failure });
      },
      loadMedia: (message) => this.loadOutboundMedia(instanceId, state, message),
    };
  }

  private async loadOutboundMedia(
    instanceId: string,
    state: ZenviaInstanceState,
    message: OutgoingMessage,
  ): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const { content } = message;
    const fallbackMime = content.mimeType || 'application/octet-stream';
    if (content.localPath) {
      const file = Bun.file(content.localPath);
      return {
        bytes: new Uint8Array(await file.arrayBuffer()),
        mimeType: content.mimeType || file.type || fallbackMime,
      };
    }
    if (!content.mediaUrl) {
      throw new ZenviaApiError(
        ZenviaErrorCode.INVALID_REQUEST,
        `Media send requires content.mediaUrl or content.localPath (type=${content.type})`,
      );
    }
    // Outbound mediaUrl is operator/app-supplied, not an inbound Zenvia webhook URL;
    // keep HTTPS + public-IP SSRF checks without applying the inbound zenviaMediaHosts list.
    const res = await state.client.downloadFile(content.mediaUrl, { enforceMediaHosts: false });
    downloadGuard.checkResponse(res, this.logger, { instanceId, channel: 'zenvia' });
    const bytes = await res.arrayBuffer();
    downloadGuard.checkSize(bytes.byteLength, this.logger, { instanceId, channel: 'zenvia' });
    const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || fallbackMime;
    return { bytes: new Uint8Array(bytes), mimeType };
  }

  private async publishConnectorInbound(
    instanceId: string,
    state: ZenviaInstanceState,
    inbound: ConnectorInbound,
  ): Promise<boolean> {
    if (state.dedupeCache.isDuplicate(instanceId, inbound.externalId, 'zenvia', this.logger)) {
      this.logger.debug('[zenvia] duplicate connector inbound dropped', { instanceId, externalId: inbound.externalId });
      return false;
    }
    try {
      const content: ExtractedInboundContent = { ...inbound.content };
      if (!this.sanitizeInboundContent(instanceId, inbound.externalId, content)) return false;

      const timings = this.captureInboundTimings(inbound.timestampMs);
      const correlationId = await this.emitMessageReceived({
        instanceId,
        externalId: inbound.externalId,
        chatId: inbound.chatId,
        from: inbound.chatId,
        senderName: inbound.senderName,
        content: {
          type: content.type,
          text: content.text,
          mediaId: content.mediaId,
          mimeType: content.mimeType,
        },
        ...(inbound.sessionStart ? { sessionStart: true } : {}),
        rawPayload: {
          ...inbound.rawPayload,
          ...(inbound.senderName ? { pushName: inbound.senderName } : {}),
          platformTimestampMs: inbound.timestampMs,
        },
        timings,
      });
      if (timings) this.captureT2(correlationId, timings);
      return true;
    } catch (err) {
      state.dedupeCache.release(instanceId, inbound.externalId);
      throw err;
    }
  }

  async disconnect(instanceId: string): Promise<void> {
    this.logger.info('Disconnecting Zenvia instance', { instanceId });

    this.dropInstanceState(instanceId);

    this.instances.setInstance(instanceId, {} as InstanceConfig, {
      state: 'disconnected',
      since: new Date(),
      message: 'Disconnected',
    });

    await this.emitInstanceDisconnected(instanceId, 'Manual disconnect');
  }

  async sendMessage(instanceId: string, message: OutgoingMessage): Promise<SendResult> {
    const state = this.zenviaInstances.get(instanceId);
    if (!state) {
      return { success: false, error: 'Zenvia instance not connected', retryable: false, timestamp: Date.now() };
    }
    if (state.connector) {
      const correlationId = message.metadata?.correlationId as string | undefined;
      if (correlationId) this.captureT10(correlationId);
      const result = await state.connector.send(message);
      if (correlationId && result.success) this.captureT11(correlationId);
      return result;
    }

    const { to, metadata } = message;

    const built = buildOutbound(state.config, message);
    if (!built.ok) return failedResult({ error: built.error, retryable: false, rejected: built.rejected });

    const correlationId = metadata?.correlationId as string | undefined;

    let transferred = false;
    if (metadata?.isHandoff === true && resolveHandoffMode(state.config) === 'transfer') {
      const outcome = await this.transferToHuman(instanceId, state, to, metadata);
      if (!outcome.ok) return failedResult(outcome);
      transferred = true;
    }

    if (correlationId) this.captureT10(correlationId);

    return this.deliver(instanceId, state, message, built.payload, transferred);
  }

  private async deliver(
    instanceId: string,
    state: ZenviaInstanceState,
    message: OutgoingMessage,
    payload: ZenviaOutboundMessage,
    transferred: boolean,
  ): Promise<SendResult> {
    const { content, to, replyTo, metadata } = message;
    const correlationId = metadata?.correlationId as string | undefined;

    try {
      const response: ZenviaSendResponse = await state.client.sendMessage(payload);

      if (correlationId) this.captureT11(correlationId);

      const messageId = response.id;
      if (!messageId) {
        const err = 'Zenvia did not return a message id on successful send (malformed response)';
        await this.emitMessageFailed({ instanceId, chatId: payload.to, error: err, retryable: false });
        if (transferred) {
          this.logFarewellFailure(instanceId, ZenviaErrorCode.UPSTREAM_ERROR, err);
          return { success: true, timestamp: Date.now() };
        }
        return { success: false, error: err, retryable: false, timestamp: Date.now() };
      }

      state.sentRecipients.set(messageId, payload.to);

      await this.emitMessageSent({
        instanceId,
        externalId: messageId,
        chatId: payload.to,
        to,
        content: { type: content.type, text: content.text, mediaUrl: content.mediaUrl },
        replyToId: replyTo,
        senderAgentId: metadata?.senderAgentId as string | undefined,
      });

      return { success: true, messageId, timestamp: Date.now() };
    } catch (err) {
      const isZenvia = err instanceof ZenviaApiError;
      const errorMessage = err instanceof Error ? err.message : String(err);
      const retryable = isZenvia ? err.retryable : false;

      await this.emitMessageFailed({ instanceId, chatId: payload.to, error: errorMessage, retryable });

      if (transferred) {
        this.logFarewellFailure(instanceId, isZenvia ? err.channelCode : undefined, errorMessage);
        return { success: true, timestamp: Date.now() };
      }

      return failedResult({
        error: errorMessage,
        errorCode: isZenvia ? err.channelCode : undefined,
        retryable,
      });
    }
  }

  private async transferToHuman(
    instanceId: string,
    state: ZenviaInstanceState,
    to: string,
    metadata: Record<string, unknown>,
  ): Promise<TransferOutcome> {
    const resolution = resolveHandoffGroup(state.config.handoffRouting, state.config.handoffGroupId, metadata);
    if (resolution.miss) this.logRoutingMiss(instanceId, resolution.miss, resolution.ok);
    if (!resolution.ok) return { ok: false, error: resolution.error, retryable: false, rejected: true };

    try {
      return state.salesClient
        ? await this.transferThroughSales(instanceId, state.salesClient, state.config, to, metadata, resolution.groupId)
        : await this.transferThroughConversations(instanceId, state, to, metadata, resolution.groupId);
    } catch (err) {
      const isZenvia = err instanceof ZenviaApiError;
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        errorCode: isZenvia ? err.channelCode : undefined,
        retryable: isZenvia ? err.retryable : false,
        ...(isDefinitiveRefusal(err) ? { rejected: true as const } : {}),
      };
    }
  }

  private async transferThroughSales(
    instanceId: string,
    sales: ZenviaSalesClient,
    config: ZenviaConfig,
    to: string,
    metadata: Record<string, unknown>,
    groupId: string,
  ): Promise<TransferOutcome> {
    const prospect = await sales.findProspectByPhone(to);
    if (!prospect) {
      return {
        ok: false,
        error:
          'Zenvia handoff failed: no Sales prospect exists for this contact, so there is no conversation to transfer',
        retryable: false,
        rejected: true,
      };
    }

    const userId = config.handoffUserId;
    await sales.transferProspect(prospect.id, userId ? { group: groupId, user: userId } : { group: groupId });

    const note = buildHandoffNote(metadata);
    if (note) {
      try {
        await sales.createNote(prospect.id, note);
      } catch (err) {
        this.logger.warn('Zenvia handoff note failed after the transfer', {
          instanceId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { ok: true };
  }

  private async transferThroughConversations(
    instanceId: string,
    state: ZenviaInstanceState,
    to: string,
    metadata: Record<string, unknown>,
    groupId: string,
  ): Promise<TransferOutcome> {
    const contact = toZenviaPhone(to);
    const lookup = contact ? await findOpenConversation(state, contact) : { found: undefined, exhausted: false };
    if (lookup.exhausted) {
      return {
        ok: false,
        error: `Zenvia handoff failed: no open conversation of the contact in the first ${CONVERSATION_LOOKUP_MAX_PAGES} pages of the search, so it could not be confirmed`,
        retryable: true,
      };
    }
    const conversation = lookup.found;
    if (!conversation) {
      return {
        ok: false,
        error:
          'Zenvia handoff failed: the contact has no open conversation on this sender, so there is no conversation to transfer',
        retryable: false,
        rejected: true,
      };
    }

    const note = buildHandoffNote(metadata);
    if (note) {
      try {
        await state.client.addConversationNote(conversation.id, note);
      } catch (err) {
        this.logger.warn('Zenvia handoff note failed; transferring without it', {
          instanceId,
          conversationId: conversation.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const userId = state.config.handoffUserId;
    await state.client.transferConversation(
      conversation.id,
      userId ? { type: 'USER', groupId, userId } : { type: 'GROUP', groupId },
    );
    return { ok: true };
  }

  private logFarewellFailure(instanceId: string, errorCode: string | undefined, error: string): void {
    this.logger.error('Zenvia handoff transferred but the farewell failed: no phrase reached the contact', {
      instanceId,
      errorCode,
      error,
    });
  }

  private logRoutingMiss(instanceId: string, miss: HandoffRoutingMiss, usingDefaultGroup: boolean): void {
    this.logger.warn(
      usingDefaultGroup
        ? 'Zenvia handoff queue has no mapped group; transferring to the default group'
        : 'Zenvia handoff queue has no mapped group and there is no default group; refusing',
      {
        instanceId,
        field: miss.field,
        reason: miss.reason,
        ...(miss.reason === 'unmatched' ? { value: miss.value } : {}),
        ...(miss.reason === 'not-a-string' ? { valueType: miss.valueType } : {}),
      },
    );
  }

  private async verifyHandoffGroups(
    instanceId: string,
    config: ZenviaConfig,
    source: { api: string; listedBy: string; listGroups: () => Promise<ReadonlyArray<{ id: string }>> },
  ): Promise<void> {
    try {
      const listed = new Set((await source.listGroups()).map((group) => group.id));
      if (config.handoffGroupId && !listed.has(config.handoffGroupId)) {
        this.logger.warn(
          `Zenvia handoff group not among the groups listed for ${source.listedBy}; transfers may fail`,
          { instanceId },
        );
      }
      const unlisted = [...new Set(Object.values(config.handoffRouting?.groups ?? {}))].filter(
        (groupId) => !listed.has(groupId),
      );
      if (unlisted.length > 0) {
        this.logger.warn(
          `Zenvia handoff routing groups not among the groups listed for ${source.listedBy}; transfers to them may fail`,
          { instanceId, groups: unlisted },
        );
      }
    } catch (err) {
      this.logger.warn(`Zenvia ${source.api} API check failed on connect; handoff transfer is unverified`, {
        instanceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private dropInstanceState(instanceId: string): void {
    const previous = this.zenviaInstances.get(instanceId);
    if (!previous) return;
    disposeState(previous);
    this.zenviaInstances.delete(instanceId);
  }

  async handleWebhook(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathParts = url.pathname.split('/');
    const instanceId = pathParts[pathParts.indexOf('zenvia') + 1] ?? '';

    const state = this.zenviaInstances.get(instanceId);
    if (!state) {
      return new Response('Instance not connected', { status: 503 });
    }
    if (state.connector && state.config.connector) {
      return handleZenviaConnectorWebhookRequest(request, this, instanceId, state.connector, {
        connector: state.config.connector,
        webhookVerifyToken: state.config.webhookVerifyToken,
      });
    }

    return handleZenviaWebhookRequest(request, this, instanceId, state.config.webhookVerifyToken);
  }

  async downloadInboundMedia(instanceId: string, fileUrl: string): Promise<{ buffer: Buffer; mimeType: string }> {
    const state = this.requireInstanceState(instanceId, 'downloadInboundMedia');
    const stored = await state.connector?.download(fileUrl);
    if (stored) return stored;

    const res = await state.client.downloadFile(fileUrl);
    downloadGuard.checkResponse(res, this.logger, { instanceId, channel: 'zenvia' });
    let bytes: ArrayBuffer;
    try {
      bytes = await res.arrayBuffer();
    } catch {
      throw new ZenviaApiError(ZenviaErrorCode.UPSTREAM_ERROR, 'Zenvia downloadFile body read failed or timed out', {
        operation: 'downloadFile',
      });
    }
    downloadGuard.checkSize(bytes.byteLength, this.logger, { instanceId, channel: 'zenvia' });

    const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
    return { buffer: Buffer.from(bytes), mimeType };
  }

  private requireInstanceState(instanceId: string, operation: string): ZenviaInstanceState {
    const state = this.zenviaInstances.get(instanceId);
    if (!state) {
      throw new ZenviaApiError(ZenviaErrorCode.NOT_CONNECTED, 'Zenvia instance not connected', { operation });
    }
    return state;
  }

  override async getHealth(instanceId?: string): Promise<HealthStatus> {
    const checks: HealthCheck[] = [];
    const single = instanceId ? this.zenviaInstances.get(instanceId) : undefined;
    const states: Array<readonly [string, ZenviaInstanceState]> = instanceId
      ? single
        ? [[instanceId, single] as const]
        : []
      : Array.from(this.zenviaInstances.entries());

    for (const [id, state] of states) {
      if (state.config.connector) {
        checks.push({
          name: `zenvia:${id}`,
          status: 'pass',
          message: `Live chat ${state.config.connector.slug}/${state.config.connector.integrationId} configured`,
        });
        continue;
      }
      const ok = await state.client.ping();
      checks.push({
        name: `zenvia:${id}`,
        status: ok ? 'pass' : 'fail',
        message: ok
          ? `Sender ${state.config.senderId} reachable`
          : `Sender ${state.config.senderId} unreachable — token rejected or network error`,
      });
    }

    return {
      status: checks.length === 0 || checks.every((c) => c.status === 'pass') ? 'healthy' : 'unhealthy',
      checks,
      checkedAt: new Date(),
    };
  }

  async fetchHistory(_instanceId: string, _options: FetchHistoryOptions): Promise<FetchHistoryResult> {
    return { totalFetched: 0, messages: [] };
  }

  getInstanceState(instanceId: string): ZenviaInstanceState | undefined {
    return this.zenviaInstances.get(instanceId);
  }

  getLogger(): Logger {
    return this.logger;
  }

  async handleInboundMessage(instanceId: string, msg: ZenviaInboundMessage): Promise<boolean> {
    const state = this.zenviaInstances.get(instanceId);
    if (!state) {
      this.logger.warn('[zenvia] webhook for unknown/disconnected instance — dropping', { instanceId });
      return false;
    }

    const addressedTo = msg.to ? toSenderId(msg.to) : undefined;
    if (addressedTo && addressedTo !== state.config.senderId) {
      this.logger.debug('[zenvia] inbound message addressed to another sender dropped', {
        instanceId,
        messageId: msg.id,
      });
      return false;
    }

    if (state.dedupeCache.isDuplicate(instanceId, msg.id, 'zenvia', this.logger)) {
      this.logger.debug('[zenvia] duplicate inbound dropped', { instanceId, messageId: msg.id });
      return false;
    }

    try {
      return await this.publishInboundMessage(instanceId, msg);
    } catch (err) {
      state.dedupeCache.release(instanceId, msg.id);
      throw err;
    }
  }

  private async publishInboundMessage(instanceId: string, msg: ZenviaInboundMessage): Promise<boolean> {
    if (msg.contents.length > 1) {
      this.logger.warn('[zenvia] inbound message has several contents — only the first is used', {
        instanceId,
        messageId: msg.id,
        contents: msg.contents.length,
      });
    }

    const first = msg.contents[0];
    const content = first ? extractInboundContent(first) : null;
    if (!content) {
      this.logger.warn('[zenvia] inbound message has no extractable content', {
        instanceId,
        messageId: msg.id,
        type: first?.type,
      });
      return false;
    }

    if (!this.sanitizeInboundContent(instanceId, msg.id, content)) return false;

    const from = toZenviaPhone(msg.from);
    const senderName = msg.visitor?.name ?? msg.visitor?.firstName;
    const parsedTs = msg.timestamp ? Date.parse(msg.timestamp) : Number.NaN;
    const platformTimestampMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();

    const timings = this.captureInboundTimings(platformTimestampMs);

    const correlationId = await this.emitMessageReceived({
      instanceId,
      externalId: msg.id,
      chatId: from,
      from,
      senderName,
      content: {
        type: content.type,
        text: content.text ?? content.caption,
        mediaId: content.mediaId,
        mimeType: content.mimeType,
      },
      replyToId: msg.idRef,
      rawPayload: buildRawPayload(msg, content, senderName, platformTimestampMs),
      timings,
    });
    if (timings) this.captureT2(correlationId, timings);
    return true;
  }

  private sanitizeInboundContent(instanceId: string, messageId: string, content: ExtractedInboundContent): boolean {
    for (const field of ['text', 'caption'] as const) {
      const value = content[field];
      if (!value) continue;
      const sanitized = sanitizeMessage(value, this.logger, { instanceId, messageId });
      if (!sanitized.ok) {
        this.logger.warn('[zenvia] inbound text rejected by sanitizer', {
          instanceId,
          messageId,
          field,
          rejected: sanitized.rejected,
        });
        return false;
      }
      content[field] = sanitized.text;
    }
    return true;
  }

  private async resolveStatusChatId(
    instanceId: string,
    externalId: string,
    event: ZenviaMessageStatusEvent,
  ): Promise<string> {
    const fromEvent = toZenviaPhone(event.message?.to ?? '');
    if (fromEvent) return fromEvent;

    const recorded = await this.zenviaInstances.get(instanceId)?.sentRecipients.get(externalId);
    if (recorded) return recorded;

    this.logger.warn('[zenvia] status event has no recipient and no recorded send; its chat is lost', {
      instanceId,
      externalId,
      status: event.messageStatus.code,
    });
    return '';
  }

  async handleStatusUpdate(instanceId: string, event: ZenviaMessageStatusEvent): Promise<void> {
    const externalId = event.message?.id ?? event.messageId;
    if (!externalId) return;

    const status = event.messageStatus;
    const parsedTs = status.timestamp ? Date.parse(status.timestamp) : Number.NaN;
    const timestampMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
    const chatId = RECIPIENT_STATUS_CODES.has(status.code)
      ? await this.resolveStatusChatId(instanceId, externalId, event)
      : '';

    switch (status.code) {
      case 'DELIVERED':
        await this.emitMessageDelivered({ instanceId, externalId, chatId, deliveredAt: timestampMs });
        return;

      case 'READ':
        await this.emitMessageRead({ instanceId, externalId, chatId, readAt: timestampMs });
        return;

      case 'REJECTED':
      case 'NOT_DELIVERED': {
        const cause = status.causes?.[0];
        await this.emitMessageFailed({
          instanceId,
          externalId,
          chatId,
          error: cause?.details ?? cause?.reason ?? status.description ?? `Zenvia status ${status.code}`,
          errorCode: cause?.channelErrorCode,
          retryable: false,
        });
        return;
      }

      default:
        return;
    }
  }

  async handleConversationStatus(instanceId: string, event: ZenviaConversationStatusEvent): Promise<void> {
    const state = this.zenviaInstances.get(instanceId);
    if (!state || state.connector) return;

    const { conversation } = event;
    const status = normalizeConversationStatus(conversation.status);
    const logContext = { instanceId, conversationId: conversation.id, status };

    const chatExternalId = conversationContact(conversation, state.config.senderId);
    if (!chatExternalId) {
      this.logger.debug('[zenvia] conversation status of another sender or channel dropped', logContext);
      return;
    }

    const base = {
      instanceId,
      chatExternalId,
      ...(conversation.id ? { providerConversationId: conversation.id } : {}),
      providerStatus: status,
      occurredAt: conversationStatusTime(event),
    };

    if (status === 'CLOSED') {
      await this.emitChatHumanReleased({ ...base, ...releaseDetails(conversation) });
      return;
    }

    const takeover = humanAttendant(status, conversation);
    if (!takeover) {
      this.logger.debug('[zenvia] conversation status without a human attendant ignored', logContext);
      return;
    }
    await this.emitChatHumanTakeover({
      ...base,
      ...(takeover.attendantId ? { attendantId: takeover.attendantId } : {}),
    });
  }
}

type ZenviaConversation = ZenviaConversationStatusEvent['conversation'];

async function findOpenConversation(
  state: ZenviaInstanceState,
  contact: string,
): Promise<{ found: ZenviaListedConversation | undefined; exhausted: boolean }> {
  for (let page = 1; page <= CONVERSATION_LOOKUP_MAX_PAGES; page++) {
    const { conversations, listed } = await state.client.listConversations({
      search: contact,
      sort: CONVERSATION_LOOKUP_SORT,
      size: CONVERSATION_LOOKUP_SIZE,
      page,
    });
    const found = pickOpenConversation(conversations, contact, state.config.senderId);
    if (found) return { found, exhausted: false };
    if (listed < CONVERSATION_LOOKUP_SIZE) return { found: undefined, exhausted: false };
  }
  return { found: undefined, exhausted: true };
}

function conversationContact(conversation: ZenviaConversation, senderId: string): string | undefined {
  if (conversation.channel?.toLowerCase() !== 'whatsapp') return undefined;
  const { from, to } = conversation;
  if (!from || !to) return undefined;
  const fromSender = toSenderId(from) === senderId;
  const toSender = toSenderId(to) === senderId;
  if (fromSender === toSender) return undefined;
  return toZenviaPhone(fromSender ? to : from) || undefined;
}

function conversationStatusTime(event: ZenviaConversationStatusEvent): number {
  const parsed = Date.parse(event.conversation.statusTimestamp ?? event.timestamp ?? '');
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function humanAttendant(status: string, conversation: ZenviaConversation): { attendantId?: string } | undefined {
  switch (status) {
    case 'DISTRIBUTED_TO_USER':
      return { attendantId: conversation.userId };
    case 'CLAIMED':
      return conversation.userId ? { attendantId: conversation.userId } : undefined;
    case 'TRANSFERRED':
      return conversation.newUserId || conversation.transferType === 'TRANSFER_TO_USER'
        ? { attendantId: conversation.newUserId }
        : undefined;
    default:
      return undefined;
  }
}

function releaseDetails(conversation: ZenviaConversation): {
  releasedBy?: 'attendant' | 'system';
  releasedById?: string;
  reason?: string;
  reasonLabel?: string;
} {
  const actor = conversation.closedBy?.type?.toUpperCase();
  const releasedBy = actor === 'USER' ? 'attendant' : actor === 'SYSTEM' ? 'system' : undefined;
  const { closedBy, closeReason } = conversation;
  return {
    ...(releasedBy ? { releasedBy } : {}),
    ...(closedBy?.id ? { releasedById: closedBy.id } : {}),
    ...(closeReason?.key ? { reason: closeReason.key } : {}),
    ...(closeReason?.name ? { reasonLabel: closeReason.name } : {}),
  };
}

function disposeState(state: ZenviaInstanceState): void {
  state.dedupeCache.dispose();
  state.sentRecipients.dispose();
}

type OutboundBuildResult = { ok: true; payload: ZenviaOutboundMessage } | { ok: false; error: string; rejected?: true };

function failedResult(failure: {
  error: string;
  errorCode?: string;
  retryable: boolean;
  rejected?: boolean;
}): SendResult {
  return {
    success: false,
    error: failure.error,
    errorCode: failure.errorCode,
    retryable: failure.retryable,
    ...(failure.rejected ? { rejected: true } : {}),
    timestamp: Date.now(),
  };
}

function buildOutbound(config: ZenviaConfig, message: OutgoingMessage): OutboundBuildResult {
  const contentResult = buildOutboundContent(message);
  if (!contentResult.ok) return contentResult;

  const payload: ZenviaOutboundMessage = {
    from: config.senderId,
    to: toZenviaPhone(message.to),
    contents: [contentResult.content],
  };
  if (message.replyTo) payload.idRef = message.replyTo;

  const meta = message.metadata ?? {};
  if (meta.isHandoff === true) {
    const mode = resolveHandoffMode(config);
    if (!mode) return { ok: false, error: HANDOFF_NOT_CONFIGURED_ERROR, rejected: true };
    if (mode === 'routing' && config.handoffSolution) {
      payload.conversation = buildHandoffRouting(config.handoffSolution, meta);
    }
  }

  return { ok: true, payload };
}

type ContentBuildResult = { ok: true; content: ZenviaOutboundContent } | { ok: false; error: string };

function buildOutboundContent(message: OutgoingMessage): ContentBuildResult {
  const { content } = message;

  if (content.type === 'text') {
    const text = resolveOutboundText(message);
    if (!text) return { ok: false, error: 'Refusing to send an empty text message' };
    return { ok: true, content: { type: 'text', text } };
  }
  if (ZENVIA_MEDIA_TYPES.has(content.type)) {
    return buildMediaContent(message);
  }
  if (content.type === 'location' && content.location) {
    const { latitude, longitude, name, address } = content.location;
    return {
      ok: true,
      content: { type: 'location', latitude, longitude, ...(name ? { name } : {}), ...(address ? { address } : {}) },
    };
  }
  if (content.type === 'template') {
    return buildTemplateContent(message);
  }
  return { ok: false, error: `Unsupported content.type=${content.type} for zenvia` };
}

function resolveOutboundText(message: OutgoingMessage): string {
  const formatMode = (message.metadata?.messageFormatMode as 'convert' | 'passthrough') ?? 'convert';
  const text = message.content.text ?? '';
  return formatMode === 'passthrough' ? text : markdownToWhatsApp(text);
}

function buildMediaContent(message: OutgoingMessage): ContentBuildResult {
  const { content } = message;
  if (!content.mediaUrl) {
    return { ok: false, error: `Media send requires content.mediaUrl (type=${content.type})` };
  }

  const file: Extract<ZenviaOutboundContent, { type: 'file' }> = { type: 'file', fileUrl: content.mediaUrl };
  if (content.mimeType) file.fileMimeType = content.mimeType;

  const caption = content.caption ?? content.text;
  if (caption && (content.type === 'image' || content.type === 'video')) file.fileCaption = caption;
  if (content.filename && content.type === 'document') file.fileName = content.filename;

  return { ok: true, content: file };
}

function buildTemplateContent(message: OutgoingMessage): ContentBuildResult {
  const tpl = (message.metadata?.template ?? {}) as {
    id?: string;
    name?: string;
    fields?: Record<string, string | number | boolean>;
    bodyParameters?: string[];
  };
  const templateId = tpl.id ?? tpl.name;
  if (!templateId) {
    return { ok: false, error: 'template send requires metadata.template.id (the Zenvia template id)' };
  }
  if (!tpl.fields && tpl.bodyParameters?.length) {
    return {
      ok: false,
      error: 'Zenvia templates take named fields — pass metadata.template.fields instead of bodyParameters',
    };
  }
  return { ok: true, content: { type: 'template', templateId, ...(tpl.fields ? { fields: tpl.fields } : {}) } };
}

function readZenviaConfig(config: InstanceConfig): ZenviaConfig {
  const creds = (config.credentials ?? {}) as Record<string, unknown>;
  const opts = (config.options ?? {}) as Record<string, unknown>;
  const pick = (key: string): string | undefined => {
    const value = creds[key] ?? opts[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };

  const apiToken = pick('zenviaApiToken');
  const senderId = pick('zenviaSenderId');
  const handoffSolution = pick('zenviaHandoffSolution');
  const webhookVerifyToken = pick('webhookVerifyToken');
  const salesApiKey = pick('zenviaSalesApiKey');
  const handoffGroupId = pick('zenviaHandoffGroupId');
  const handoffUserId = pick('zenviaHandoffUserId');
  const handoffRouting = parseHandoffRouting(creds.zenviaHandoffRouting ?? opts.zenviaHandoffRouting);
  const mediaHosts = parseMediaHosts(creds.zenviaMediaHosts ?? opts.zenviaMediaHosts);

  const connectorSlug = pick('zenviaConnectorSlug');
  if (connectorSlug) {
    return {
      apiToken: apiToken ?? '',
      senderId: senderId ? toSenderId(senderId) : '',
      connector: readConnectorConfig(
        connectorSlug,
        pick,
        creds.zenviaConnectorReopenExpirationMinutes ?? opts.zenviaConnectorReopenExpirationMinutes,
      ),
      webhookVerifyToken,
      handoffGroupId,
      handoffRouting,
      mediaHosts,
    };
  }

  if (!apiToken) {
    throw new ZenviaApiError(ZenviaErrorCode.AUTH_FAILED, 'zenviaApiToken is required to connect a zenvia instance');
  }
  if (!senderId) {
    throw new ZenviaApiError(
      ZenviaErrorCode.INVALID_REQUEST,
      'zenviaSenderId (the sender registered at Zenvia) is required to connect a zenvia instance',
    );
  }
  if (handoffSolution && !isHandoffSolution(handoffSolution)) {
    throw new ZenviaApiError(
      ZenviaErrorCode.INVALID_REQUEST,
      `zenviaHandoffSolution must be one of ${ZENVIA_HANDOFF_SOLUTIONS.join(', ')}`,
    );
  }

  if (!webhookVerifyToken) {
    throw new ZenviaApiError(
      ZenviaErrorCode.INVALID_REQUEST,
      'webhookVerifyToken is required for a zenvia instance: Zenvia signs nothing, so the subscription must send it as the x-webhook-token header or the token query parameter of the webhook URL',
    );
  }

  return {
    apiToken,
    senderId: toSenderId(senderId),
    handoffSolution: handoffSolution as ZenviaHandoffSolution | undefined,
    webhookVerifyToken,
    salesApiKey,
    handoffGroupId,
    handoffUserId,
    handoffRouting,
    mediaHosts,
  };
}

function readReopenExpirationMinutes(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const minutes = typeof raw === 'string' ? Number(raw.trim()) : raw;
  if (
    typeof minutes !== 'number' ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > ZENVIA_CONNECTOR_REOPEN_MAX_MINUTES
  ) {
    throw new ZenviaApiError(
      ZenviaErrorCode.INVALID_REQUEST,
      `zenviaConnectorReopenExpirationMinutes must be a whole number of minutes from 1 to ${ZENVIA_CONNECTOR_REOPEN_MAX_MINUTES}`,
    );
  }
  return minutes;
}

function readConnectorConfig(
  slug: string,
  pick: (key: string) => string | undefined,
  rawReopenExpiration: unknown,
): ZenviaConnectorConfig {
  const integrationId = pick('zenviaConnectorIntegrationId');
  const accessToken = pick('zenviaConnectorAccessToken');
  const accessKey = pick('zenviaConnectorAccessKey');
  const env = pick('zenviaConnectorEnv');
  const agentName = pick('zenviaConnectorAgentName');
  const reopenExpirationMinutes = readReopenExpirationMinutes(rawReopenExpiration);
  const missing = [
    integrationId ? undefined : 'zenviaConnectorIntegrationId',
    accessToken ? undefined : 'zenviaConnectorAccessToken',
    accessKey ? undefined : 'zenviaConnectorAccessKey',
  ].filter(Boolean);
  if (!integrationId || !accessToken || !accessKey) {
    throw new ZenviaApiError(
      ZenviaErrorCode.INVALID_REQUEST,
      `zenviaConnectorSlug selects the Zenvia live chat (Agent Connector) mode, which also needs ${missing.join(', ')}`,
    );
  }
  if (env && !(ZENVIA_CONNECTOR_ENVS as readonly string[]).includes(env)) {
    throw new ZenviaApiError(
      ZenviaErrorCode.INVALID_REQUEST,
      `zenviaConnectorEnv must be one of ${ZENVIA_CONNECTOR_ENVS.join(', ')}`,
    );
  }
  return {
    slug,
    integrationId,
    accessToken,
    accessKey,
    ...(env ? { env: env as ZenviaConnectorEnv } : {}),
    ...(agentName ? { agentName } : {}),
    ...(reopenExpirationMinutes ? { reopenExpirationMinutes } : {}),
  };
}

function isHandoffSolution(value: string): value is ZenviaHandoffSolution {
  return (ZENVIA_HANDOFF_SOLUTIONS as readonly string[]).includes(value);
}

interface ExtractedInboundContent {
  type: ContentType;
  text?: string;
  mediaId?: string;
  mimeType?: string;
  caption?: string;
  filename?: string;
}

function extractInboundContent(content: ZenviaInboundContent): ExtractedInboundContent | null {
  switch (content.type) {
    case 'text':
      return typeof content.text === 'string' ? { type: 'text', text: content.text } : null;
    case 'file':
      return extractFileContent(content);
    case 'location':
      return extractLocationContent(content);
    case 'contacts':
      return extractContactsContent(content);
    default:
      return null;
  }
}

function extractFileContent(content: ZenviaInboundContent): ExtractedInboundContent | null {
  const file = content as {
    fileUrl?: string;
    fileMimeType?: string;
    fileName?: string;
    fileCaption?: string;
    status?: string;
  };
  if (file.status === 'REJECTED' || !file.fileUrl) return null;
  return {
    type: omniTypeForMime(file.fileMimeType),
    mediaId: file.fileUrl,
    mimeType: file.fileMimeType,
    caption: file.fileCaption,
    filename: file.fileName,
  };
}

function extractLocationContent(content: ZenviaInboundContent): ExtractedInboundContent | null {
  const loc = content as { latitude?: number; longitude?: number; name?: string; address?: string };
  if (typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number') return null;
  const label = [loc.name, loc.address].filter(Boolean).join(', ');
  return { type: 'location', text: label || `${loc.latitude},${loc.longitude}` };
}

function extractContactsContent(content: ZenviaInboundContent): ExtractedInboundContent | null {
  const contacts = (content as { contacts?: Array<Record<string, unknown>> }).contacts;
  const first = contacts?.[0];
  if (!first) return null;
  const name = first.name as { formattedName?: string; firstName?: string } | undefined;
  const phones = first.phones as Array<{ phone?: string }> | undefined;
  const displayName = name?.formattedName ?? name?.firstName ?? 'Contact';
  const phone = phones?.[0]?.phone ?? '';
  return { type: 'text', text: `Contact: ${displayName}${phone ? `: ${phone}` : ''}` };
}

function toMetaReferral(referral: ZenviaReferral | undefined): Record<string, unknown> | undefined {
  if (!referral) return undefined;
  const meta: Record<string, unknown> = {};
  if (referral.source?.type) meta.source_type = referral.source.type;
  if (referral.source?.id) meta.source_id = referral.source.id;
  if (referral.source?.url) meta.source_url = referral.source.url;
  if (referral.headline) meta.headline = referral.headline;
  if (referral.body) meta.body = referral.body;
  if (referral.ctwaId) meta.ctwa_clid = referral.ctwaId;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function buildRawPayload(
  msg: ZenviaInboundMessage,
  content: ExtractedInboundContent,
  senderName: string | undefined,
  platformTimestampMs: number,
): Record<string, unknown> {
  const referral = toMetaReferral(msg.referral);
  return {
    zenvia: msg as unknown as Record<string, unknown>,
    ...(senderName ? { pushName: senderName } : {}),
    ...(referral ? { referral } : {}),
    ...(content.filename ? { filename: content.filename } : {}),
    platformTimestampMs,
  };
}
