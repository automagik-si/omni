/**
 * Plugin context - dependencies provided to channels during initialization
 */

import type { EventBus } from '@omni/core/events';

/**
 * Logger interface for channel plugins
 */
export interface Logger {
  debug(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;

  /** Create a child logger with additional context */
  child(context: Record<string, unknown>): Logger;
}

/**
 * Plugin storage interface for persisting channel-specific data
 */
export interface PluginStorage {
  /**
   * Get a value from storage
   */
  get<T>(key: string): Promise<T | null>;

  /**
   * Set a value in storage
   */
  set<T>(key: string, value: T, ttlMs?: number): Promise<void>;

  /**
   * Delete a value from storage
   */
  delete(key: string): Promise<boolean>;

  /**
   * Check if a key exists
   */
  has(key: string): Promise<boolean>;

  /**
   * List keys matching a pattern
   */
  keys(pattern?: string): Promise<string[]>;

  /**
   * The same storage, bound to the connection this process holds for the
   * instance right now. Once that hold ends, writes through it are refused for
   * good, even if this process takes the connection again later. Use it for
   * state that belongs to one connection (WhatsApp session keys). Absent when
   * the host does not manage connection ownership.
   */
  forConnection?(instanceId: string): PluginStorage;
}

/**
 * Global configuration available to plugins
 */
export interface GlobalConfig {
  /** Environment: development, staging, production */
  env: 'development' | 'staging' | 'production';

  /** Base URL for the API */
  apiBaseUrl: string;

  /** Base URL for webhooks */
  webhookBaseUrl: string;

  /** Media storage configuration */
  mediaStorage: {
    type: 'local' | 's3';
    basePath: string;
  };
}

/**
 * Database interface for plugins
 * Provides scoped access to plugin-specific tables
 */
export interface PluginDatabase {
  /**
   * Execute a raw SQL query (use with caution)
   */
  execute<T>(sql: string, params?: unknown[]): Promise<T[]>;

  /**
   * Get the Drizzle database instance for type-safe queries
   * Note: Channels should primarily use storage, not direct DB access
   */
  getDrizzle(): unknown;
}

/**
 * Ingress idempotency claim for inbound messages (#1032, parity with the
 * webhook path from #958). The host claims the key by inserting the journal
 * row BEFORE the plugin publishes; the `omni_events.idempotency_key` unique
 * index is the dedup authority. A duplicate claim returns null and the
 * publish is skipped, so a double-fired channel handler or a platform
 * redelivery cannot fan the same message out twice.
 */
export type ClaimedEventType = 'message.received' | 'message.sent' | 'reaction.received' | 'reaction.removed';

export interface IngressClaim {
  /** Returns the claimed event id, or null when the key is already journaled. */
  claim(params: {
    idempotencyKey: string;
    instanceId: string;
    channelType: string;
    externalId: string;
    /** Journal row type for the skeleton row; defaults to `message.received`. */
    eventType?: ClaimedEventType;
  }): Promise<string | null>;
  /** Release a claim whose publish failed, so the retry is not a "duplicate". */
  release(eventId: string): Promise<void>;
}

/**
 * Whether this process may use an instance's live connection. Synchronous and
 * local, so it can run right before a socket opens or a frame leaves.
 */
export interface ConnectionGuard {
  /** Throws CONNECTION_NOT_OWNED once another process may own the connection. Call before anything is sent. */
  assertOwned(instanceId: string): void;
  /**
   * Like {@link assertOwned}, and also throws once this process started closing
   * the connection. Call right before a socket or poller opens and again right
   * after: a disconnect that arrives in between finds nothing to close.
   */
  assertMayOpen(instanceId: string): void;
}

/**
 * Context provided to channel plugins during initialization
 */
export interface PluginContext {
  /** Event bus for publishing/subscribing to events */
  eventBus: EventBus;

  /** Scoped storage for plugin data */
  storage: PluginStorage;

  /** Logger with plugin context */
  logger: Logger;

  /** Global configuration */
  config: GlobalConfig;

  /** Database access (use sparingly - prefer storage) */
  db: PluginDatabase;

  /** Optional inbound-message idempotency claim (#1032); absent = no dedup. */
  ingressClaim?: IngressClaim;

  /** One live owner per connection; absent = this process owns every connection it opens. */
  connectionGuard?: ConnectionGuard;
}
