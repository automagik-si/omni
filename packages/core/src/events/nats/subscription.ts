/**
 * NATS subscription management
 *
 * Handles event consumption with:
 * - Automatic ack/nak handling
 * - Retry with exponential backoff
 * - Error handling and dead letter routing
 */

import { ROOT_CONTEXT, type SpanContext, TraceFlags, context as otelContext, trace } from '@opentelemetry/api';
import type { ConsumerMessages, JsMsg } from 'nats';
import type { ZodSchema, z } from 'zod';
import { createLogger } from '../../logger';
import type { GenericEventHandler, SubscribeOptions, Subscription } from '../bus';
import { type EnvelopeClassification, classifyEnvelope } from '../envelope';
import type { EventType, GenericEventPayload, OmniEvent } from '../types';
import { DEFAULT_CONSUMER_CONFIG, calculateBackoffDelay } from './consumer';
import { eventRegistry } from './registry';

const log = createLogger('nats:subscription');

/**
 * Extract a span context from inbound NATS message headers.
 *
 * Honors W3C `traceparent` first, falls back to khal-os custom headers
 * (`x-trace-id`, `x-span-id`) when present. Returns `null` when neither is
 * available — the handler will then run in whatever context is current.
 *
 * Backend-neutral: only depends on `@opentelemetry/api`.
 */
function extractSpanContextFromMessage(msg: JsMsg): SpanContext | null {
  try {
    const h = msg.headers;
    if (!h) return null;

    // W3C `traceparent` — format: "00-<32hex traceId>-<16hex spanId>-<2hex flags>"
    const tp = h.get('traceparent');
    if (tp) {
      const [version, traceId, spanId, flags] = tp.split('-');
      if (version === '00' && traceId?.length === 32 && spanId?.length === 16) {
        return {
          traceId,
          spanId,
          traceFlags: Number.parseInt(flags ?? '01', 16) as TraceFlags,
          isRemote: true,
        };
      }
    }

    // khal-os custom shape (forward-compat with khal-os o11y)
    const xTrace = h.get('x-trace-id');
    const xSpan = h.get('x-span-id');
    if (xTrace && xSpan && xTrace.length === 32 && xSpan.length === 16) {
      return {
        traceId: xTrace,
        spanId: xSpan,
        traceFlags: TraceFlags.SAMPLED,
        isRemote: true,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * How long unsubscribe waits for the pull loop to stop and running handlers to
 * finish. Well below the 40 s force-exit of the API process, leaving room for the
 * NATS drain and the DB pool close.
 */
const SHUTDOWN_GRACE_MS = 8_000;

/**
 * Options for creating a subscription wrapper
 */
export interface SubscriptionWrapperOptions extends SubscribeOptions {
  /** The subject pattern being subscribed to */
  pattern: string;
  /** The consumer messages iterator */
  consumer: ConsumerMessages;
  /** How long unsubscribe waits; defaults to SHUTDOWN_GRACE_MS. Tests shorten it. */
  shutdownGraceMs?: number;
  /** Handler function for events */
  handler: GenericEventHandler;
  /** Optional callback when event processing fails permanently */
  onDeadLetter?: (event: OmniEvent, error: Error, retryCount: number) => Promise<void>;
  /**
   * Optional callback when an envelope is QUARANTINED by consumer validation
   * (G5, ADR-0008) — an unknown envelope version or a missing/ambiguous/forged
   * tenant. Distinct from `onDeadLetter`: a quarantine is a rejection BEFORE
   * processing (the handler never ran and never will for this envelope), so it
   * is termed immediately with no retry and no poison-loop. The classification's
   * `reason` and the envelope's trusted `tenantId` (when present) travel to this
   * hook so the alert can name both without logging payload secrets.
   */
  onQuarantine?: (
    event: OmniEvent,
    classification: Extract<EnvelopeClassification, { world: 'quarantine' }>,
  ) => Promise<void>;
}

/**
 * Create a subscription wrapper that handles message processing
 */
export function createSubscription(options: SubscriptionWrapperOptions): Subscription {
  const {
    pattern,
    consumer,
    handler,
    maxRetries = DEFAULT_CONSUMER_CONFIG.maxRetries,
    retryDelayMs = DEFAULT_CONSUMER_CONFIG.retryDelayMs,
    concurrency = 1,
    orderingKey,
    onDeadLetter,
    onQuarantine,
    shutdownGraceMs = SHUTDOWN_GRACE_MS,
  } = options;

  const subscriptionId = crypto.randomUUID();
  const abortController = new AbortController();
  let isActive = true;
  let activeCount = 0;
  const pendingMessages: Array<() => void> = [];
  let onIdle: (() => void) | null = null;
  let stopping: Promise<void> | undefined;
  // Last queued run per ordering key; a message starts after the previous one
  // with its key settles. Waiting messages hold a slot, so memory stays bounded.
  const keyed = keyedQueue();

  // Start message processing loop
  processMessages();

  async function processMessages(): Promise<void> {
    try {
      for await (const msg of consumer) {
        // Wait if at concurrency limit
        if (isActive && activeCount >= concurrency) {
          await new Promise<void>((resolve) => pendingMessages.push(resolve));
        }

        // Pulled but not started when shutdown began: hand it back now, or it
        // stays ack-pending on the server until ack_wait expires.
        if (!isActive) {
          msg.nak();
          continue;
        }

        activeCount++;

        // Process message without awaiting (fire and forget with semaphore)
        runInOrder(msg)
          .catch((error) => {
            log.error('Error processing message', { subscriptionId, error: String(error) });
          })
          .finally(() => {
            activeCount--;
            // Wake up next waiting message
            const next = pendingMessages.shift();
            if (next) next();
            if (activeCount === 0) onIdle?.();
          });
      }

      // Wait for all active messages to complete before exiting
      while (activeCount > 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      // If the iterator exited while we still considered the subscription
      // active, the server-side consumer was deleted (inactive_threshold GC,
      // stream deleted, client disconnect). Previously this returned silently
      // and the caller had no idea their subscription was dead — see #445.
      if (isActive) {
        log.error('Consumer iterator exited unexpectedly — subscription is dead', {
          subscriptionId,
          pattern,
          reason: 'consumer_gone',
        });
        isActive = false;
      }
    } catch (error) {
      if (isActive) {
        log.error('Consumer error', { subscriptionId, error: String(error) });
      }
    }
  }

  function runInOrder(msg: JsMsg): Promise<void> {
    const key = orderingKey ? keyOf(msg, orderingKey) : null;
    if (key === null) return processMessage(msg);
    // A message whose turn comes after shutdown began goes back to the server.
    return keyed.run(key, () => (isActive ? processMessage(msg) : msg.nak()));
  }

  async function processMessage(msg: JsMsg): Promise<void> {
    let event: OmniEvent<EventType, GenericEventPayload>;

    try {
      // Parse the message
      event = parseMessage(msg);
    } catch (parseError) {
      // Can't parse message, terminate it (don't retry)
      log.error('Failed to parse message', { subscriptionId, error: String(parseError) });
      msg.term();
      return;
    }

    // Consumer envelope validation (G5, ADR-0008) — BEFORE any handler runs.
    //
    // A quarantined envelope (unknown version, or a missing/ambiguous/forged
    // tenant) is rejected here: termed with no retry, routed to the quarantine
    // hook, never handled. There is no global-processing fallback. A `legacy`
    // envelope (no version marker, no tenant) or a `tenant` envelope proceeds
    // exactly as before — so a flag-off deployment, which stamps nothing, sees
    // byte-identical behaviour.
    const classification = classifyEnvelope(event.metadata);
    if (classification.world === 'quarantine') {
      log.error('Envelope quarantined by consumer validation', {
        subscriptionId,
        eventType: event.type,
        eventId: event.id,
        reason: classification.reason,
        // Trusted tenant only — never the payload.
        tenantId: event.metadata.tenantId ?? null,
      });
      if (onQuarantine) {
        try {
          await onQuarantine(event, classification);
        } catch (qError) {
          log.error('Quarantine handler failed', { subscriptionId, error: String(qError) });
        }
      }
      // A bad envelope will not become good on redelivery — term, do not nak.
      msg.term();
      return;
    }

    try {
      // Validate event using registry
      const validation = eventRegistry.validate(event.type, event.payload);
      if (!validation.success) {
        throw new Error(`Validation failed: ${validation.error}`);
      }

      // Inject NATS stream sequence into event metadata for offset tracking
      event.metadata.streamSequence = msg.info.streamSequence;
      // Which delivery this is, counted from 1, so a handler can retry a condition
      // that may clear (a target row not yet written) and give up before dead letter.
      event.metadata.deliveryAttempt = msg.info.deliveryCount;

      // Hydrate trace context from inbound message headers (group 2.2 of
      // observability-hub) so any spans created by the handler attach as
      // children of the producer-side trace. No-op when no header / no
      // OTel SDK initialized — handler runs in current context.
      const remoteCtx = extractSpanContextFromMessage(msg);
      if (remoteCtx) {
        const ctxWithRemote = trace.setSpanContext(ROOT_CONTEXT, remoteCtx);
        await otelContext.with(ctxWithRemote, () => handler(event));
      } else {
        await handler(event);
      }

      // Acknowledge successful processing
      msg.ack();
    } catch (error) {
      await handleProcessingError(msg, event, error as Error);
    }
  }

  async function handleProcessingError(msg: JsMsg, event: OmniEvent, error: Error): Promise<void> {
    // nats.js counts deliveries from 1 (its redeliveryCount is the same number),
    // so the retries already used are one less.
    const attempt = msg.info.deliveryCount;
    const retriesUsed = attempt - 1;

    // An expected wait (RetryLaterError) is not a failure: keep it out of the error log.
    const failure = {
      subscriptionId,
      eventType: event.type,
      attempt,
      maxAttempts: maxRetries + 1,
      error: error.message,
    };
    if (error instanceof RetryLaterError) log.debug('Handler asked to retry later', failure);
    else log.error('Handler error', failure);

    if (retriesUsed < maxRetries) {
      // Schedule retry with backoff
      const delay = calculateBackoffDelay(retriesUsed, retryDelayMs);
      msg.nak(delay);
    } else {
      // Max retries exceeded, send to dead letter
      if (onDeadLetter) {
        try {
          await onDeadLetter(event, error, retriesUsed);
        } catch (dlError) {
          log.error('Dead letter handler failed', { subscriptionId, error: String(dlError) });
        }
      }

      // Terminate the message (don't redeliver)
      msg.term();
    }
  }

  return {
    id: subscriptionId,
    pattern,
    isAlive(): boolean {
      return isActive;
    },
    unsubscribe(): Promise<void> {
      // A caller may stop a subscription early and the bus stops it again on
      // close: both wait for the same shutdown.
      stopping ??= stop();
      return stopping;
    },
  };

  async function stop(): Promise<void> {
    isActive = false;
    abortController.abort();

    // Release the message waiting for a slot first: the loop hands it back,
    // and close() only settles once the loop has moved on.
    for (const wake of pendingMessages.splice(0)) wake();

    // Stop pulling and let running handlers ack before the caller drains NATS
    // and closes the DB pool. One deadline covers both, because a stuck
    // handler also keeps the loop, and so close(), from finishing.
    const closed = consumer.close().catch(() => {});
    const idle =
      activeCount === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            onIdle = resolve;
          });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), shutdownGraceMs);
    });
    const timedOut = await Promise.race([Promise.all([closed, idle]).then(() => false), expired]);
    clearTimeout(timer);
    if (timedOut) {
      log.warn('Shutdown grace expired before the subscription stopped', { subscriptionId, pattern, activeCount });
    }
  }
}

/**
 * Runs tasks with the same key one after another, in call order; tasks with
 * different keys do not wait for each other. A failed task does not block the
 * next one. A key is forgotten once its last task settles, so the map holds
 * only keys with work in flight.
 */
export function keyedQueue() {
  const tails = new Map<string, Promise<void>>();
  return {
    run(key: string, task: () => Promise<void> | void): Promise<void> {
      const previous = tails.get(key) ?? Promise.resolve();
      const run = previous.then(task);
      const tail = run.catch(() => undefined);
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return run;
    },
    /** Keys with work in flight. */
    size: () => tails.size,
  };
}

/**
 * Ordering key of a message. A message that does not parse gets its own key:
 * processMessage terms it, and it must not hold up anything else.
 */
function keyOf(msg: JsMsg, orderingKey: (event: OmniEvent) => string): string {
  try {
    return orderingKey(parseMessage(msg));
  } catch {
    return `unparsed:${msg.info.streamSequence}`;
  }
}

/**
 * Parse a NATS message into an OmniEvent
 */
function parseMessage(msg: JsMsg): OmniEvent<EventType, GenericEventPayload> {
  const data = new TextDecoder().decode(msg.data);
  const event = JSON.parse(data) as OmniEvent;

  // Ensure required fields exist
  if (!event.id || !event.type || event.payload === undefined) {
    throw new Error('Invalid event structure: missing required fields');
  }

  return event as OmniEvent<EventType, GenericEventPayload>;
}

/**
 * Create a validated subscription that uses Zod schema validation
 */
export interface ValidatedSubscriptionOptions<T> extends Omit<SubscriptionWrapperOptions, 'handler'> {
  /** Zod schema for payload validation */
  schema: ZodSchema<T>;
  /** Handler receives validated and typed payload */
  handler: (event: OmniEvent<EventType, T>) => Promise<void>;
  /** Called when validation fails (before retry) */
  onValidationError?: (event: OmniEvent, error: z.ZodError) => void;
}

/**
 * Create a subscription with Zod schema validation
 *
 * Events that fail validation are rejected without retry (they won't magically pass).
 */
export function createValidatedSubscription<T>(options: ValidatedSubscriptionOptions<T>): Subscription {
  const { schema, handler, onValidationError, ...rest } = options;

  const wrappedHandler: GenericEventHandler = async (event) => {
    const result = schema.safeParse(event.payload);

    if (!result.success) {
      if (onValidationError) {
        onValidationError(event, result.error);
      }
      throw new ValidationError(`Payload validation failed: ${result.error.message}`, result.error);
    }

    // Create typed event with validated payload
    const typedEvent = {
      ...event,
      payload: result.data,
    } as OmniEvent<EventType, T>;

    await handler(typedEvent);
  };

  return createSubscription({
    ...rest,
    handler: wrappedHandler,
  });
}

/**
 * Thrown by a handler when the event cannot apply yet but may on a later delivery,
 * for example a delete whose target row another subscription has not written yet.
 * It is retried with the normal backoff and logged at debug, not error. The handler
 * decides when to stop throwing it (see `OmniEvent.metadata.deliveryAttempt`).
 */
export class RetryLaterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryLaterError';
  }
}

/**
 * Validation error class for identifying validation failures
 */
export class ValidationError extends Error {
  constructor(
    message: string,
    public readonly zodError: z.ZodError,
  ) {
    super(message);
    this.name = 'ValidationError';
  }
}

/**
 * Batch message processing options
 */
export interface BatchProcessOptions {
  /** Maximum number of messages to process in a batch */
  batchSize: number;
  /** Maximum time to wait for batch to fill (ms) */
  batchTimeoutMs: number;
}

/**
 * Subscription manager for tracking active subscriptions
 */
export class SubscriptionManager {
  private subscriptions = new Map<string, Subscription>();

  /**
   * Add a subscription to track
   */
  add(subscription: Subscription): void {
    const unsubscribe = subscription.unsubscribe.bind(subscription);
    let stopping: Promise<void> | undefined;
    subscription.unsubscribe = () => {
      stopping ??= unsubscribe().finally(() => this.remove(subscription.id));
      return stopping;
    };
    this.subscriptions.set(subscription.id, subscription);
  }

  /**
   * Remove a subscription from tracking
   */
  remove(id: string): void {
    this.subscriptions.delete(id);
  }

  /**
   * Get a subscription by ID
   */
  get(id: string): Subscription | undefined {
    return this.subscriptions.get(id);
  }

  /**
   * List all active subscriptions
   */
  list(): Subscription[] {
    return Array.from(this.subscriptions.values());
  }

  /**
   * Unsubscribe all subscriptions
   */
  async unsubscribeAll(): Promise<void> {
    const promises = Array.from(this.subscriptions.values()).map((sub) =>
      sub.unsubscribe().catch((err) => {
        log.error('Failed to unsubscribe', { subscriptionId: sub.id, error: String(err) });
      }),
    );

    await Promise.all(promises);
    this.subscriptions.clear();
  }

  /**
   * Get subscription count
   */
  get size(): number {
    return this.subscriptions.size;
  }
}
