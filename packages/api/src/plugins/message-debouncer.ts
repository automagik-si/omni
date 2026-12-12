/**
 * MessageDebouncer — extracted from agent-dispatcher for testability.
 *
 * Buffers incoming messages per chat key and flushes them after a configurable
 * delay window, grouping rapid sequential messages into a single batch.
 */

import { createLogger } from '@omni/core';
import type { MessageReceivedPayload } from '@omni/core';

const log = createLogger('message-debouncer');

// ============================================================================
// Types
// ============================================================================

export interface BufferedMessage {
  payload: MessageReceivedPayload;
  metadata: DispatchMetadata;
  timestamp: number;
}

export interface DispatchMetadata {
  instanceId: string;
  channelType?: string;
  personId?: string;
  platformIdentityId?: string;
  traceId: string;
  /**
   * Trusted tenant for this message, derived by the subscription handler from
   * the versioned envelope (`classifyEnvelope` over producer-stamped metadata —
   * wish: omni-full-multitenancy G5, ADR-0008), NEVER from the caller-facing
   * payload. Undefined for legacy-world envelopes, whose downstream handling
   * stays byte-identical to pre-G5. Consumed by tenant-bound presigning and,
   * as conversion proceeds, by the dispatcher's worker tenant scope.
   */
  trustedTenantId?: string;
  /** Original NATS event correlationId for journey tracking */
  correlationId?: string;
  /**
   * Id of the message.received event this buffered message came from (#957).
   * The flush wraps the agent dispatch in a causality scope keyed on the LAST
   * buffered message, so everything the agent run publishes (message.sent,
   * message.failed) is stamped as caused by the message that woke it.
   */
  eventId?: string;
  /** Whether this message is being journey-tracked (has timings) */
  journeyTracked?: boolean;
  /** Pre-resolved instance with route overrides applied (avoids double resolution in debounce callback) */
  resolvedInstance?: unknown;
  /** Route ID that matched during early resolution (null = no route matched) */
  routeId?: string | null;
  /**
   * The agent turn journal row (batch) this message was admitted into. A batch
   * in memory never mixes rows: a message of another row waits as the next batch.
   */
  journalId?: string;
  /** Set on messages replayed from the journal by a new leader: dispatch at once, no debounce wait. */
  recovered?: boolean;
}

export interface DebounceConfig {
  mode: 'disabled' | 'fixed' | 'randomized' | 'presence';
  minMs: number;
  maxMs: number;
  restartOnTyping: boolean;
  groupMs: number | null;
  /**
   * Hard cap on how long a batch may accumulate, measured from the FIRST
   * buffered message. Null = no cap (legacy behavior). When set, the timer is
   * clamped so a continuously-typing user still flushes at
   * `firstBufferedAt + maxWaitMs` instead of restarting forever.
   */
  maxWaitMs: number | null;
}

/**
 * Emitted when a message is buffered behind an in-flight flush (#920): the
 * whole agent run happens inside onFlush, so with a long-running provider the
 * message can wait many minutes here — invisible to the dispatch limiter,
 * whose queueDepth stays 0.
 */
export interface QueuedBehindActiveRunInfo {
  instanceId: string;
  chatId: string;
  message: BufferedMessage;
  /** 1-based position among messages waiting for the active run to finish. */
  queuePosition: number;
  /** traceId of the first message of the batch whose run is blocking this one. */
  blockingTraceId?: string;
}

export interface MessageDebouncerOptions {
  /**
   * Fired (fire-and-forget) when a message queues behind an active run, so the
   * dispatcher can give the sender an immediate signal (e.g. reaction ack)
   * instead of 15 minutes of silence (#920).
   */
  onQueuedBehindActiveRun?: (info: QueuedBehindActiveRunInfo) => void;
}

// ============================================================================
// MessageDebouncer
// ============================================================================

export function getMessageDebounceKey(
  instanceId: string,
  chatId: string,
  rawPayload?: Record<string, unknown>,
): string {
  const threadId = rawPayload?.threadId ?? rawPayload?.cancelThreadId ?? rawPayload?.threadTs;
  const chatKey = `${instanceId}:${chatId}`;
  return typeof threadId === 'string' && threadId ? `${chatKey}:${JSON.stringify(threadId)}` : chatKey;
}

/** Two messages belong to one batch unless both carry different journal rows. */
function sameBatch(batch: BufferedMessage[], message: BufferedMessage): boolean {
  const a = batch[0]?.metadata.journalId;
  const b = message.metadata.journalId;
  return a === undefined || b === undefined || a === b;
}

export class MessageDebouncer {
  private buffers: Map<string, BufferedMessage[]> = new Map();
  /**
   * Further batches of a chat, oldest first, waiting for the current one. Only
   * filled when messages of different journal rows meet in one chat (a replay
   * of two unfinished rows, or a new row while an older one is still buffered).
   */
  private queued: Map<string, BufferedMessage[][]> = new Map();
  private timers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  /** Chats with a flush in flight, mapped to the traceId of the batch being run. */
  private inFlight: Map<string, string | undefined> = new Map();
  /** Flushes in progress, settled once their finally block has run; flushAll waits on them. */
  private running: Map<string, Promise<void>> = new Map();
  /**
   * Set while flushAll runs, and for good after flushAll({ final: true }). While
   * set nothing waits on a timer, which would die with the process: a message is
   * dispatched when its chat has no turn running, and a turn that ends with
   * messages pending dispatches them right away.
   */
  private draining = false;
  /** Set by {@link handOver}: nothing is buffered or dispatched any more. */
  private handedOver = false;
  /** Timestamp of the first buffered message per chat — anchors the maxWaitMs cap. */
  private firstBufferedAt: Map<string, number> = new Map();
  /**
   * Last debounce config seen for a chat. The flush-completion path needs it to
   * re-arm the timer for messages that arrived mid-flight; without it the only
   * option was to flush them immediately, ignoring the collection window.
   */
  private lastConfig: Map<string, DebounceConfig> = new Map();
  private onFlush: (chatKey: string, messages: BufferedMessage[]) => Promise<void>;
  /** Injectable clock — defaults to Date.now; overridable for deterministic tests. */
  private now: () => number;
  private options: MessageDebouncerOptions;

  constructor(
    onFlush: (chatKey: string, messages: BufferedMessage[]) => Promise<void>,
    now: () => number = Date.now,
    options: MessageDebouncerOptions = {},
  ) {
    this.onFlush = onFlush;
    this.now = now;
    this.options = options;
  }

  buffer(instanceId: string, chatId: string, message: BufferedMessage, config: DebounceConfig): void {
    // Handed over: the message is in the journal, and the next leader replays it.
    if (this.handedOver) return;
    const chatKey = getMessageDebounceKey(instanceId, chatId, message.payload.rawPayload);
    const current = this.buffers.get(chatKey);
    if (current?.length && !sameBatch(current, message)) {
      this.enqueueBatch(chatKey, message);
      this.lastConfig.set(chatKey, config);
      log.info('agent_dispatch_batch_queued', { instanceId, chatId, traceId: message.metadata.traceId });
      return;
    }
    const buffer = current ?? [];
    buffer.push(message);
    this.buffers.set(chatKey, buffer);

    // Anchor the max-wait window on the first message of a fresh batch so the
    // cap survives any number of timer restarts (typing or new messages).
    if (!this.firstBufferedAt.has(chatKey)) this.firstBufferedAt.set(chatKey, this.now());
    this.lastConfig.set(chatKey, config);

    // If this chat is currently being processed, just accumulate — don't start
    // a new timer. The flush completion handler will pick up these messages.
    // With a long-running provider this wait can be many minutes, so it MUST
    // be observable (#920): the dispatch limiter never sees these messages
    // (its queueDepth stays 0) and the reply-filter/dispatch logs only fire at
    // flush — without this line the wait is indistinguishable from a drop.
    if (this.inFlight.has(chatKey)) {
      const blockingTraceId = this.inFlight.get(chatKey);
      const queuePosition = buffer.length;
      log.info('agent_dispatch_queued', {
        instanceId,
        chatId,
        traceId: message.metadata.traceId,
        queuePosition,
        blockingTraceId,
      });
      this.options.onQueuedBehindActiveRun?.({ instanceId, chatId, message, queuePosition, blockingTraceId });
      return;
    }

    if (this.draining || message.metadata.recovered) {
      void this.flush(chatKey);
      return;
    }
    this.restartTimer(chatKey, config);
  }

  /** Put a message of another journal row behind the chat's current batch. */
  private enqueueBatch(chatKey: string, message: BufferedMessage): void {
    const batches = this.queued.get(chatKey) ?? [];
    const last = batches[batches.length - 1];
    if (last?.length && sameBatch(last, message)) last.push(message);
    else batches.push([message]);
    this.queued.set(chatKey, batches);
  }

  /** Make the next queued batch of a chat its current buffer. */
  private promoteQueued(chatKey: string): void {
    if (this.buffers.get(chatKey)?.length) return;
    const batches = this.queued.get(chatKey);
    const next = batches?.shift();
    if (!batches?.length) this.queued.delete(chatKey);
    if (next?.length) {
      this.buffers.set(chatKey, next);
      this.firstBufferedAt.set(chatKey, this.now());
    }
  }

  /**
   * Remove the messages of one journal row from the buffers. Called when the
   * row is sealed: its batch already holds every message appended to it, so a
   * copy still buffered (an admission that answered after the seal read the
   * row) must neither flush again nor count as newer input.
   */
  dropJournal(journalId: string): number {
    let dropped = 0;
    const keep = (messages: BufferedMessage[]): BufferedMessage[] => {
      const kept = messages.filter((message) => message.metadata.journalId !== journalId);
      dropped += messages.length - kept.length;
      return kept;
    };
    for (const [chatKey, messages] of this.buffers) {
      const kept = keep(messages);
      if (kept.length > 0) this.buffers.set(chatKey, kept);
      else {
        this.buffers.delete(chatKey);
        this.firstBufferedAt.delete(chatKey);
        const timer = this.timers.get(chatKey);
        if (timer) clearTimeout(timer);
        this.timers.delete(chatKey);
        this.promoteQueued(chatKey);
        // A chat with no turn running gets its promoted batch on a timer; a
        // running one picks it up when its flush ends.
        const config = this.lastConfig.get(chatKey);
        if (!this.inFlight.has(chatKey) && this.buffers.get(chatKey)?.length && config) {
          this.restartTimer(chatKey, config);
        }
      }
    }
    for (const [chatKey, batches] of this.queued) {
      const kept = batches.map(keep).filter((batch) => batch.length > 0);
      if (kept.length > 0) this.queued.set(chatKey, kept);
      else this.queued.delete(chatKey);
    }
    return dropped;
  }

  /** Whether any message of this journal row is still waiting in a buffer. */
  holdsJournal(journalId: string): boolean {
    const has = (messages: BufferedMessage[]) => messages.some((message) => message.metadata.journalId === journalId);
    for (const messages of this.buffers.values()) if (has(messages)) return true;
    for (const batches of this.queued.values()) if (batches.some(has)) return true;
    return false;
  }

  /**
   * Whether messages are currently buffered for this chat — typically ones
   * that arrived while a flush was in flight. The dispatcher uses this to
   * detect that a reply it is about to deliver was generated from a stale
   * snapshot (newer inbound exists) and may discard it; the finally-block
   * re-flush then answers everything with full context.
   */
  hasPending(instanceId: string, chatId: string, rawPayload?: Record<string, unknown>): boolean {
    const chatKey = getMessageDebounceKey(instanceId, chatId, rawPayload);
    return (this.buffers.get(chatKey)?.length ?? 0) > 0 || (this.queued.get(chatKey)?.length ?? 0) > 0;
  }

  onUserTyping(instanceId: string, chatId: string, config: DebounceConfig): void {
    const restarts = config.restartOnTyping || config.mode === 'presence';
    if (!restarts) return;
    // Typing events are chat-scoped, so extend every buffered thread in that chat.
    for (const [chatKey, messages] of this.buffers) {
      const first = messages[0];
      if (first?.metadata.instanceId !== instanceId || first.payload.chatId !== chatId) continue;
      if (this.inFlight.has(chatKey)) continue;
      log.debug('Restarting debounce timer on user typing', { chatKey });
      this.restartTimer(chatKey, config, true);
    }
  }

  private restartTimer(chatKey: string, config: DebounceConfig, force = false): void {
    const existing = this.timers.get(chatKey);

    // In 'fixed' / 'presence' mode the timer is a fixed collection window from
    // the first message — do NOT restart it when subsequent messages arrive.
    // However, typing events force-restart so the user has time to finish
    // composing before the agent is dispatched.
    const fixedWindow = config.mode === 'fixed' || config.mode === 'presence';
    if (fixedWindow && existing && !force) return;

    if (existing) clearTimeout(existing);

    let delay: number;
    switch (config.mode) {
      case 'disabled':
        delay = 0;
        break;
      case 'fixed':
      case 'presence':
        delay = config.minMs;
        break;
      case 'randomized':
        delay = config.minMs + Math.random() * (config.maxMs - config.minMs);
        break;
      default:
        delay = 0;
    }

    delay = this.applyMaxWaitCap(chatKey, config, delay);

    const timer = setTimeout(() => this.flush(chatKey), delay);
    this.timers.set(chatKey, timer);
  }

  /**
   * Clamp the next fire so a batch never accumulates past
   * `firstBufferedAt + maxWaitMs`. No-op when maxWaitMs is unset, keeping
   * disabled/fixed/randomized behavior byte-identical.
   */
  private applyMaxWaitCap(chatKey: string, config: DebounceConfig, delay: number): number {
    if (config.maxWaitMs == null || config.maxWaitMs <= 0) return delay;
    const firstAt = this.firstBufferedAt.get(chatKey);
    if (firstAt == null) return delay;
    const remaining = firstAt + config.maxWaitMs - this.now();
    return Math.max(0, Math.min(delay, remaining));
  }

  private async flush(chatKey: string): Promise<void> {
    const messages = this.buffers.get(chatKey);
    const timer = this.timers.get(chatKey);
    this.buffers.delete(chatKey);
    this.timers.delete(chatKey);
    this.firstBufferedAt.delete(chatKey);
    if (timer) clearTimeout(timer);

    if (!messages?.length) return;

    this.inFlight.set(chatKey, messages[0]?.metadata.traceId);
    let settle = () => {};
    this.running.set(
      chatKey,
      new Promise<void>((resolve) => {
        settle = resolve;
      }),
    );
    try {
      await this.onFlush(chatKey, messages);
    } catch (error) {
      log.error('Error flushing debounced messages', { chatKey, error: String(error) });
    } finally {
      this.inFlight.delete(chatKey);
      // Before any re-dispatch below, which registers its own running entry.
      this.running.delete(chatKey);
      this.promoteQueued(chatKey);

      // Messages that arrived while we were processing. Re-arm the debounce
      // window instead of flushing right away: an immediate flush answers a
      // half-typed thought, and — because the previous reply is landing at the
      // same moment — the user gets two messages back to back, the first one
      // answering something they had already moved on from.
      //
      // Re-arming keeps the same guarantee the first batch had: wait for the
      // person to finish. `force` is required because 'fixed'/'presence' modes
      // refuse to restart a live timer, and here there is no live timer at all
      // — the window must start fresh for this new batch.
      const pending = this.buffers.get(chatKey);
      if (pending?.length && (this.draining || pending.some((m) => m.metadata.recovered))) {
        // Shutdown: no timer will fire, and waiting for other chats' turns could
        // run past the force-exit. This chat drains on its own.
        void this.flush(chatKey);
      } else if (pending?.length) {
        const config = this.lastConfig.get(chatKey);
        if (config) {
          this.restartTimer(chatKey, config, true);
        } else {
          // No config recorded (should not happen — buffer() always records it).
          // Falling back to the old immediate flush is better than stranding
          // the messages with no timer at all.
          setTimeout(() => this.flush(chatKey), 0);
        }
      } else {
        this.lastConfig.delete(chatKey);
      }
      settle();
    }
  }

  /**
   * Flush every non-empty buffer, awaiting each dispatch, then drop residual
   * timers. Unlike {@link clear}, buffered messages are DELIVERED rather than
   * discarded — use this on graceful shutdown / connection close so a burst
   * that arrived just before teardown is not lost.
   *
   * Reuses {@link flush} so the in-flight guard + finally-block re-flush
   * semantics are preserved (messages arriving mid-flush are re-flushed).
   *
   * With `final`, the debouncer stays draining afterwards: shutdown passes it so
   * a message buffered after the flush is dispatched at once, not on a timer.
   */
  async flushAll({ final = false }: { final?: boolean } = {}): Promise<void> {
    // Wait for turns already running and flush the chats with no turn running.
    // While draining, a turn that ends with messages pending dispatches them at
    // once, so loop until nothing is buffered or running.
    this.draining = true;
    for (;;) {
      const running = [...this.running.values()];
      const idle = [...this.buffers.keys()].filter((chatKey) => !this.running.has(chatKey));
      if (running.length === 0 && idle.length === 0) break;
      await Promise.all([...running, ...idle.map((chatKey) => this.flush(chatKey))]);
    }
    // flush() already clears per-key state; drop any residual timers/anchors
    // (e.g. empty windows) so the debouncer is left clean.
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.firstBufferedAt.clear();
    this.draining = final;
  }

  /**
   * Durable turns at shutdown: drop what is buffered without dispatching it
   * (each batch is an open journal row the next leader replays) and buffer
   * nothing more. Returns the turns still running.
   */
  handOver(): Promise<void>[] {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.buffers.clear();
    this.queued.clear();
    this.firstBufferedAt.clear();
    this.handedOver = true;
    return [...this.running.values()];
  }

  clear(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.buffers.clear();
    this.queued.clear();
    this.timers.clear();
    this.firstBufferedAt.clear();
    this.inFlight.clear();
    this.running.clear();
    this.draining = false;
  }
}
