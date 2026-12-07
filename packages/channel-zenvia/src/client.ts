import { isIP } from 'node:net';

import type { ZodType } from 'zod';

import { isAllowedMediaHost } from './media-hosts';
import {
  ZenviaConversationListSchema,
  type ZenviaConversationTransfer,
  type ZenviaGroups,
  ZenviaGroupsSchema,
  type ZenviaListedConversation,
  ZenviaListedConversationSchema,
  type ZenviaOutboundMessage,
  type ZenviaSendResponse,
  ZenviaSendResponseSchema,
} from './types';
import { ZenviaApiError, ZenviaErrorCode } from './utils/errors';
import { parseJsonOrUndefined, readBodyText, zenviaErrorFromResponse, zenviaFetch } from './utils/http';
import { type HostResolver, pinTarget, resolveHostAddresses, resolvePublicAddresses } from './utils/public-host';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_DOWNLOAD_REDIRECTS = 5;

export const DEFAULT_ZENVIA_BASE_URL = 'https://api.zenvia.com/v2';

const ZENVIA_HOST = 'zenvia.com';

export interface ZenviaClientOptions {
  baseUrl?: string;
  apiToken: string;
  timeoutMs?: number;
  downloadTimeoutMs?: number;
  resolveHost?: HostResolver;
  mediaHosts?: readonly string[];
}

interface ZenviaRequestInit {
  method: 'GET' | 'POST';
  body?: string;
  operation: string;
}

function isZenviaHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return host === ZENVIA_HOST || host.endsWith(`.${ZENVIA_HOST}`);
}

function assertFetchableFileUrl(url: URL, mediaHosts: readonly string[] | undefined): void {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (url.protocol !== 'https:') {
    throw new ZenviaApiError(ZenviaErrorCode.INVALID_REQUEST, 'Refusing to download a non-https file URL', {
      operation: 'downloadFile',
    });
  }
  if (isIP(host) !== 0 || host === 'localhost' || host.endsWith('.localhost')) {
    throw new ZenviaApiError(ZenviaErrorCode.INVALID_REQUEST, 'Refusing to download a file from an address host', {
      operation: 'downloadFile',
    });
  }
  if (mediaHosts && mediaHosts.length > 0 && !isAllowedMediaHost(url, mediaHosts)) {
    throw new ZenviaApiError(
      ZenviaErrorCode.INVALID_REQUEST,
      'Refusing to download a file from a host outside zenviaMediaHosts',
      { operation: 'downloadFile' },
    );
  }
}

export class ZenviaClient {
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly timeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly resolveHost: HostResolver;
  private readonly mediaHosts: readonly string[] | undefined;

  constructor(opts: ZenviaClientOptions) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_ZENVIA_BASE_URL).replace(/\/+$/, '');
    this.apiToken = opts.apiToken;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.downloadTimeoutMs = opts.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    this.resolveHost = opts.resolveHost ?? resolveHostAddresses;
    this.mediaHosts = opts.mediaHosts;
  }

  async sendMessage(message: ZenviaOutboundMessage): Promise<ZenviaSendResponse> {
    const res = await this.request('/channels/whatsapp/messages', {
      method: 'POST',
      body: JSON.stringify(message),
      operation: 'sendMessage',
    });
    const parsed = ZenviaSendResponseSchema.safeParse(
      parseJsonOrUndefined(await readBodyText(res, 'sendMessage')) ?? {},
    );
    return parsed.success ? parsed.data : {};
  }

  async listConversations(query: {
    search: string;
    sort: string;
    size: number;
    page: number;
  }): Promise<{ conversations: ZenviaListedConversation[]; listed: number }> {
    const params = new URLSearchParams({
      search: query.search,
      sort: query.sort,
      size: String(query.size),
      page: String(query.page),
    });
    const res = await this.request(`/conversations?${params.toString()}`, {
      method: 'GET',
      operation: 'listConversations',
    });
    const items = this.parse(
      await readBodyText(res, 'listConversations'),
      ZenviaConversationListSchema,
      'listConversations',
    );
    const conversations = items.flatMap((item) => {
      const conversation = ZenviaListedConversationSchema.safeParse(item);
      return conversation.success ? [conversation.data] : [];
    });
    return { conversations, listed: items.length };
  }

  async addConversationNote(conversationId: string, text: string): Promise<void> {
    const res = await this.request(`/conversations/${encodeURIComponent(conversationId)}/notes`, {
      method: 'POST',
      body: JSON.stringify({ text }),
      operation: 'addConversationNote',
    });
    await readBodyText(res, 'addConversationNote');
  }

  async transferConversation(conversationId: string, target: ZenviaConversationTransfer): Promise<void> {
    const res = await this.request(`/conversations/${encodeURIComponent(conversationId)}/actions/transfer`, {
      method: 'POST',
      body: JSON.stringify(target),
      operation: 'transferConversation',
    });
    await readBodyText(res, 'transferConversation').catch(() => '');
  }

  async listGroups(): Promise<ZenviaGroups> {
    const res = await this.request('/groups', { method: 'GET', operation: 'listGroups' });
    return this.parse(await readBodyText(res, 'listGroups'), ZenviaGroupsSchema, 'listGroups');
  }

  private parse<T>(text: string, schema: ZodType<T>, operation: string): T {
    const parsed = schema.safeParse(parseJsonOrUndefined(text));
    if (!parsed.success) {
      throw new ZenviaApiError(ZenviaErrorCode.UPSTREAM_ERROR, `Zenvia ${operation} returned an unexpected payload`, {
        operation,
      });
    }
    return parsed.data;
  }

  async downloadFile(fileUrl: string, options?: { enforceMediaHosts?: boolean }): Promise<Response> {
    const allowedHosts = options?.enforceMediaHosts === false ? undefined : this.mediaHosts;
    let currentUrl = new URL(fileUrl);
    assertFetchableFileUrl(currentUrl, allowedHosts);
    let sendToken = isZenviaHost(currentUrl);

    for (let redirects = 0; redirects <= MAX_DOWNLOAD_REDIRECTS; redirects++) {
      const addresses = await resolvePublicAddresses(currentUrl.hostname, this.resolveHost);
      const headers: Record<string, string> = sendToken ? { 'X-API-TOKEN': this.apiToken } : {};
      const res = await this.fetchPinned(currentUrl, addresses, headers);

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await readBodyText(res, 'downloadFile');
        if (!location) {
          throw new ZenviaApiError(ZenviaErrorCode.UPSTREAM_ERROR, 'Zenvia file redirect without a location', {
            httpStatus: res.status,
            operation: 'downloadFile',
          });
        }
        const nextUrl = new URL(location, currentUrl);
        assertFetchableFileUrl(nextUrl, allowedHosts);
        sendToken = sendToken && isZenviaHost(nextUrl);
        currentUrl = nextUrl;
        continue;
      }

      if (!res.ok) {
        throw await zenviaErrorFromResponse(res, 'downloadFile');
      }
      return res;
    }

    throw new ZenviaApiError(ZenviaErrorCode.UPSTREAM_ERROR, 'Zenvia file download followed too many redirects', {
      operation: 'downloadFile',
    });
  }

  private async fetchPinned(
    url: URL,
    addresses: readonly string[],
    headers: Record<string, string>,
  ): Promise<Response> {
    const deadline = Date.now() + this.downloadTimeoutMs;
    let failure: unknown;
    for (const address of addresses) {
      const target = pinTarget(url, address);
      try {
        return await zenviaFetch(
          target.url,
          {
            method: 'GET',
            headers: { ...headers, Host: target.host },
            redirect: 'manual',
            tls: { serverName: target.serverName },
          },
          { timeoutMs: Math.max(1, deadline - Date.now()), operation: 'downloadFile' },
        );
      } catch (err) {
        failure = err;
      }
    }
    throw failure;
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.request('/subscriptions', { method: 'GET', operation: 'ping' });
      await readBodyText(res, 'ping');
      return true;
    } catch {
      return false;
    }
  }

  private async request(path: string, init: ZenviaRequestInit): Promise<Response> {
    const headers: Record<string, string> = { 'X-API-TOKEN': this.apiToken };
    if (init.body) headers['Content-Type'] = 'application/json';

    const res = await zenviaFetch(
      `${this.baseUrl}${path}`,
      { method: init.method, headers, body: init.body },
      { timeoutMs: this.timeoutMs, operation: init.operation },
    );

    if (!res.ok) {
      throw await zenviaErrorFromResponse(res, init.operation);
    }
    return res;
  }
}
