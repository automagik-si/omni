/**
 * Registered-route enumeration for the ownership coverage gate
 * (wish: omni-full-multitenancy, Group G4).
 *
 * Split out of `route-ownership.ts` deliberately. The declarations in that
 * module are now read at REQUEST TIME by the tenancy edge (see
 * `resolveRouteOwnership`), and enumeration is the one part of the gate that
 * has to construct the whole application — `createApp` pulls in every route
 * module, which pulls in the middleware chain, which pulls in the tenancy edge.
 * Keeping the enumerator here means the declaration table stays a leaf module
 * with no import cycle back into the app it describes.
 *
 * Routes are read from the Hono app itself rather than from a hand-kept list,
 * under the UNION of the feature-flag combinations that change which routes
 * exist (`A2A_ENABLED`, `OMNI_MULTITENANCY_ENABLED`, Doctor configuration). A route that only exists
 * when a flag is on is still a route.
 *
 * `app.routes` contains middleware registrations alongside handlers. They are
 * told apart by arity: Hono middleware is `(c, next)` and a terminal handler is
 * `(c)`. Only `ALL`-method entries need the test — every other method is a real
 * route — so a two-argument `ALL` entry is skipped and a one-argument one (the
 * A2A-disabled 503 stub, the SPA fallback) is kept and must be declared.
 */

import type { EventBus } from '@omni/core';
import { createApp } from '../app';
import type { RouteKey } from './route-ownership';

/**
 * Flag combinations that change the registered route set.
 *
 * OMNI_FORCE_UI_ROUTES is pinned on in every combination: the UI static routes
 * normally register only when apps/ui/dist exists on disk, and the enumerated
 * surface must be the union -- independent of whether the UI bundle happens to
 * be built in this checkout (CI's typecheck builds it; a bare checkout has not).
 */
const DEFAULT_FLAGS = {
  A2A_ENABLED: '',
  OMNI_MULTITENANCY_ENABLED: '',
  OMNI_FORCE_UI_ROUTES: 'true',
  OMNI_DOCTOR_INSTANCE_ID: '',
};

const DOCTOR_FIXTURE = {
  OMNI_DOCTOR_INSTANCE_ID: '11111111-1111-4111-8111-111111111111',
  OMNI_DOCTOR_IDENTITY_URL: 'https://identity.example.test/lookup',
  OMNI_DOCTOR_ROUTER_ORIGIN: 'https://router.example.test',
  OMNI_DOCTOR_BRIDGE_TOKEN: 'b'.repeat(32),
  OMNI_DOCTOR_ROUTER_TOKEN: 'r'.repeat(32),
  OMNI_DOCTOR_REPLY_KEY: 'k'.repeat(32),
};

const FLAG_COMBINATIONS = [
  { A2A_ENABLED: 'true', OMNI_MULTITENANCY_ENABLED: 'true' },
  { A2A_ENABLED: 'true' },
  { OMNI_MULTITENANCY_ENABLED: 'true' },
  {},
  DOCTOR_FIXTURE,
];

/**
 * Every route the app can register, across flag combinations.
 *
 * Takes a factory so a test can enumerate a DELIBERATELY seeded extra route and
 * prove the gate goes red on it, rather than trusting that it would.
 */
export function enumerateRegisteredRoutes(
  appFactory: () => { routes: { method: string; path: string; handler: { length: number } }[] } = () =>
    createApp(undefined as never, process.env.OMNI_DOCTOR_INSTANCE_ID ? ({} as EventBus) : null, null).app,
): RouteKey[] {
  const seen = new Set<RouteKey>();
  const restore = Object.keys({ ...DEFAULT_FLAGS, ...DOCTOR_FIXTURE }).map((key) => [key, process.env[key]] as const);
  try {
    for (const combo of FLAG_COMBINATIONS) {
      Object.assign(process.env, DEFAULT_FLAGS, combo);
      for (const route of appFactory().routes) {
        // Middleware, not a route: `(c, next)`.
        if (route.method === 'ALL' && route.handler.length >= 2) continue;
        seen.add(`${route.method} ${route.path}`);
      }
    }
  } finally {
    for (const [key, value] of restore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return [...seen].sort();
}
