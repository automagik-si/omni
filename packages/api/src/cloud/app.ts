import { Hono } from 'hono';
import { parseAccept } from 'hono/utils/accept';
import { z } from 'zod';
import { renderCard } from './card';
import { discovery, llms, paths } from './discovery';

// The registered resource is exact. Never normalize a different origin into this identity.
const origin = z.literal('https://omni.automagik.si');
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

export function createCloudApp({ publicUrl, mcp }: { publicUrl: string; mcp?: Hono }) {
  const parsed = origin.safeParse(publicUrl);
  if (!parsed.success) throw new Error('OMNI_PUBLIC_URL must match the registered HTTPS origin exactly');
  const base = parsed.data;
  const app = new Hono();
  // Do not let a cached card or discovery document outlive an opt-out.
  for (const path of ['/', ...Object.values(paths)]) {
    app.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store');
      await next();
    });
  }
  const metadata = mcp ? discovery(base) : undefined;

  if (mcp && metadata) {
    if (!mcp.routes.some(({ method, path }) => method === 'POST' && path === '/')) {
      throw new Error('Cloud MCP requires a POST / handler');
    }
    app.route('/mcp', mcp);
    app.get(paths.protectedResource, (c) => c.json(metadata.resource));
    app.get(paths.card, (c) => c.json(metadata.card));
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
