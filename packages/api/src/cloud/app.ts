import { Hono } from 'hono';
import { parseAccept } from 'hono/utils/accept';
import { z } from 'zod';
import { renderCard } from './card';
import { type CloudIdentity, type Discovery, discovery, llms, paths } from './discovery';

export type { CloudIdentity };

type CloudOptions = {
  publicUrl: string;
  issuer?: string;
  mcp?: (identity: CloudIdentity) => Hono;
};

function canonicalHttps(path: string) {
  return z.string().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    // Compare the original input so credentials and normalized spellings are rejected.
    return url.protocol === 'https:' && value === url.origin + path;
  });
}

const origin = canonicalHttps('');
const authIssuer = canonicalHttps('/api/auth');
const assets = [
  'card.css',
  'tabs.js',
  'automagik-lockup-three-colours-ink-header.svg',
  'automagik-lockup-three-colours-cream-header.svg',
  'dm-sans-latin.woff2',
  'manrope-latin.woff2',
  'OFL-DM-Sans.txt',
  'OFL-Manrope.txt',
  'NOTICE',
];

export function createCloudApp({ publicUrl, issuer, mcp }: CloudOptions) {
  const parsed = origin.safeParse(publicUrl);
  if (!parsed.success) throw new Error('OMNI_PUBLIC_URL must be an exact canonical HTTPS origin');
  const base = parsed.data;
  const app = new Hono();
  // Do not let a cached card or discovery document outlive an opt-out.
  for (const path of ['/', ...Object.values(paths)]) {
    app.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store');
      await next();
    });
  }
  let metadata: Discovery | undefined;
  if (mcp) {
    const auth = authIssuer.safeParse(issuer);
    if (!auth.success) throw new Error('OMNI_CLOUD_ISSUER must be a canonical HTTPS origin followed by /api/auth');
    const identity = Object.freeze({ publicUrl: base, issuer: auth.data });
    const handler = mcp(identity);
    if (!handler.routes.some(({ method, path }) => method === 'POST' && path === '/')) {
      throw new Error('Cloud MCP requires a POST / handler');
    }
    metadata = discovery(identity);
    const { resource, card } = metadata;
    app.route('/mcp', handler);
    app.get(paths.protectedResource, (c) => c.json(resource));
    app.get(paths.card, (c) => c.json(card));
  }

  for (const name of assets) {
    const file = Bun.file(new URL(`./assets/${name}`, import.meta.url));
    app.get(`/assets/${name}`, () => new Response(file));
  }

  const page = renderCard(base, metadata);
  app.get('/', (c) => {
    c.header('Vary', 'Accept');
    const accepted = parseAccept(c.req.header('Accept')?.toLowerCase() ?? '');
    if (!accepted.some(({ type, q }) => type === 'text/html' && q > 0)) return c.notFound();
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
    );
    return c.html(page);
  });
  app.get(paths.llms, (c) => c.text(llms(base, metadata)));
  app.notFound((c) =>
    c.json({ error: { code: 'NOT_FOUND', message: `Endpoint not found: ${c.req.method} ${c.req.path}` } }, 404),
  );
  return app;
}
