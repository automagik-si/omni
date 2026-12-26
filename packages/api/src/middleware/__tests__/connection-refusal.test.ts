/** What an API caller is told when a connection was refused, whatever the route made of the refusal. */
import { describe, expect, test } from 'bun:test';
import { type Context, Hono } from 'hono';
import { connectionLostInUse, connectionNotOwned } from '../../connection-ownership/ownership';
import { noteWrite } from '../../connection-ownership/refusals';
import { connectionRefusalMiddleware } from '../connection-refusal';
import { errorHandler } from '../error';

const ID = '7b0c1c1e-0000-4000-8000-000000000001';
const refuse = async () => {
  throw connectionNotOwned(ID);
};
const loseInUse = async () => {
  noteWrite();
  throw connectionLostInUse(ID);
};
/** What most channel routes do with any error. */
const swallow = async (c: Context, work: () => Promise<unknown>) => {
  try {
    await work();
  } catch (error) {
    return c.json({ error: { code: 'GROUP_UPDATE_FAILED', message: `Failed: ${error}` } }, 500);
  }
  return c.text('unreachable');
};

function app() {
  const routes = new Hono();
  routes.use('*', connectionRefusalMiddleware);
  routes.get('/thrown', refuse as never);
  routes.get('/swallowed', (c) => swallow(c, refuse));
  routes.get('/wrapped', async () => {
    await refuse().catch((cause) => {
      throw new Error('something else', { cause });
    });
    return new Response();
  });
  routes.get('/lost-in-use', loseInUse as never);
  routes.get('/lost-in-use-swallowed', (c) => swallow(c, loseInUse));
  routes.get('/second-of-two', async (c) => {
    noteWrite(); // the first message went out
    return swallow(c, refuse);
  });
  routes.get('/side-by-side', (c) =>
    swallow(c, async () => {
      const refused = refuse();
      noteWrite(); // meanwhile another one went out
      await refused;
    }),
  );
  routes.get('/side-by-side-thrown', async () => {
    const refused = refuse();
    noteWrite();
    await refused;
    return new Response();
  });
  routes.get('/best-effort', async (c) => {
    await refuse().catch(() => {});
    return c.json({ closed: true });
  });
  routes.get('/best-effort-then-not-found', async (c) => {
    await refuse().catch(() => {});
    return c.json({ error: { code: 'NOT_FOUND', message: 'No such chat' } }, 404);
  });
  routes.get('/best-effort-then-broken', async () => {
    await refuse().catch(() => {});
    throw new Error('a bug');
  });
  routes.get('/own-error', (c) => c.json({ error: { code: 'NOPE' } }, 409));
  const outer = new Hono();
  outer.onError(errorHandler as never);
  outer.route('/', routes);
  return outer;
}

describe('connection refusals', () => {
  for (const path of ['/thrown', '/swallowed', '/wrapped']) {
    test(`${path}: nothing was sent, so 503, retryable, and when to retry`, async () => {
      const response = await app().request(path);
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(await response.json()).toEqual({
        error: {
          code: 'CONNECTION_NOT_OWNED',
          message: expect.stringContaining('Try again.'),
          details: { instanceId: ID, retryable: true },
        },
      });
    });
  }

  for (const path of [
    '/lost-in-use',
    '/lost-in-use-swallowed',
    '/second-of-two',
    '/side-by-side',
    '/side-by-side-thrown',
  ]) {
    test(`${path}: something may have been sent, so nothing invites a retry`, async () => {
      const response = await app().request(path);
      expect(response.status).toBe(500);
      expect(response.headers.get('retry-after')).toBeNull();
      expect(await response.json()).toEqual({
        error: {
          code: 'CONNECTION_NOT_OWNED',
          message: expect.stringContaining('check before you try again'),
          details: { instanceId: ID, retryable: false },
        },
      });
    });
  }

  test('a route that succeeded without the connection keeps its answer', async () => {
    const response = await app().request('/best-effort');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ closed: true });
  });

  test('an error the refusal did not cause keeps its answer', async () => {
    const notFound = await app().request('/best-effort-then-not-found');
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'No such chat' } });
    const broken = await app().request('/best-effort-then-broken');
    expect(broken.status).toBe(500);
    expect(await broken.json()).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  });

  test('other errors are left alone, also right after a refusal in another request', async () => {
    const server = app();
    const [, response] = await Promise.all([server.request('/swallowed'), server.request('/own-error')]);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: 'NOPE' } });
    expect(response.headers.get('retry-after')).toBeNull();
  });
});
