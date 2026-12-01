/**
 * NATS bootstrap wiring for the API server.
 *
 * Extracted from `index.ts` so boot-time NATS connection + failure tracking can
 * be imported and exercised directly in unit tests without pulling in the whole
 * server entrypoint module. `index.ts` only boots when `startApiServer()` is
 * called (direct `bun src/index.ts` execution via `import.meta.main`, or the
 * bundled CLI wrapper after `await import('@omni/api')`).
 */

import {
  type ConnectorEventPublisher,
  type EventBus,
  connectEventBus,
  createLogger,
  setEnvelopeProducerResolver,
  setEnvelopeTenantResolver,
} from '@omni/core';
import type { Database } from '@omni/db';
import { currentProducingKeyId } from './lib/producer-scope';
import { connectNatsAtBoot } from './nats-state';
import {
  setupChatUnreadListener,
  setupConnectionListener,
  setupContactNamesListener,
  setupEventPersistence,
  setupLidMappingListener,
  setupMessageListener,
  setupQrCodeListener,
} from './plugins';
import { pairedAgentFlagState } from './tenancy/feature-flag';
import { installInstanceOwnerResolver } from './tenancy/instance-owner-registry';
import { currentTenantScope } from './tenancy/tenant-scope';

const natsLog = createLogger('api:nats');

export interface ConnectToNatsDeps {
  natsUrl?: string;
  connectBus?: typeof connectEventBus;
  setupListeners?: (eventBus: EventBus & ConnectorEventPublisher, db: Database) => Promise<void>;
  onConnected?: (eventBus: EventBus & ConnectorEventPublisher) => void;
}

/**
 * Connect to NATS event bus, wire envelope resolvers, and set up listeners.
 */
export async function connectToNats(
  db: Database,
  deps?: ConnectToNatsDeps,
): Promise<(EventBus & ConnectorEventPublisher) | null> {
  const natsUrl = deps?.natsUrl ?? process.env.NATS_URL ?? 'nats://localhost:4222';
  const connectBus = deps?.connectBus ?? connectEventBus;
  const setupListeners =
    deps?.setupListeners ??
    (async (eventBus: EventBus & ConnectorEventPublisher, database: Database) => {
      await setupQrCodeListener(eventBus);
      await setupConnectionListener(eventBus, database);
      await setupLidMappingListener(eventBus, database);
      await setupContactNamesListener(eventBus, database);
      await setupChatUnreadListener(eventBus, database);
      await setupMessageListener(eventBus);
      await setupEventPersistence(eventBus, database);
    });

  return connectNatsAtBoot(
    async () => {
      natsLog.info('Connecting to NATS', { url: natsUrl });
      const eventBus = await connectBus({
        url: natsUrl,
        serviceName: 'omni-api',
      });
      deps?.onConnected?.(eventBus);
      natsLog.info('Connected to NATS');

      // Versioned tenant-aware envelope (G5, ADR-0008): stamp the request's tenant
      // onto every request-originated publish, so consumers can validate it. Reads
      // the per-request tenant scope; returns null off-scope (workers, flag-off),
      // where nothing is stamped and publishes stay legacy/byte-identical. A worker
      // republish must pass an explicit `metadata.tenantId` — this resolver never
      // lends an ambient tenant across the request→worker boundary.
      setEnvelopeTenantResolver(() => currentTenantScope()?.tenantId ?? null);
      setEnvelopeProducerResolver(() => (pairedAgentFlagState('consumers').enabled ? currentProducingKeyId() : null));

      // ...and the PRODUCER-side derivation for publishes that have no request at
      // all — every channel-plugin emit (`message.received`, `instance.connected`,
      // `reaction.*`). Those name an instanceId, and `instances` is the ownership
      // root, so the tenant comes from the instance's PERSISTED row via the
      // ownership registry the instance-loading paths populate. Without this the
      // dominant traffic path stamps nothing and every consumer G5 converted stays
      // on its legacy branch. Flag-off the registry is empty (NULL tenants teach
      // it nothing), so publishes remain byte-identical.
      installInstanceOwnerResolver();

      // Set up event listeners
      await setupListeners(eventBus, db);

      return eventBus;
    },
    (error) => {
      natsLog.warn('Failed to connect to NATS, running without event bus', { error: String(error) });
      natsLog.warn('Channel plugins will not be able to publish events');
    },
  );
}
