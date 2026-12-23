/** A refused connection reaches the API caller as the retryable error it is, whatever the route made of it. */
import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { connectionNotOwned } from '../../connection-ownership/ownership';
import { connectionRefusalMiddleware } from '../connection-refusal';
import { errorHandler } from '../error';

const ID = '7b0c1c1e-0000-4000-8000-000000000001';
const refuse = async () => {
  throw connectionNotOwned(ID);
};

function app() {
  const routes = new Hono();
  routes.use('*', connectionRefusalMiddleware);
  routes.get('/thrown', refuse as never);
  routes.get('/swallowed', async (c) => {
    try {
      await refuse();
    } catch (error) {
      return c.json({ error: { code: 'GROUP_UPDATE_FAILED', message: String(error) } }, 500);
    }
    return c.text('unreachable');
  });
  routes.get('/rewrapped', async () => {
    await refuse().catch(() => {
      throw new Error('something else');
    });
    return new Response();
  });
  routes.get('/best-effort', async (c) => {
    await refuse().catch(() => {});
    return c.json({ closed: true });
  });
  routes.get('/own-error', (c) => c.json({ error: { code: 'NOPE' } }, 409));
  const outer = new Hono();
  outer.onError(errorHandler as never);
  outer.route('/', routes);
  return outer;
}

describe('connection refusals', () => {
  for (const path of ['/thrown', '/swallowed', '/rewrapped']) {
    test(`${path}: 503, retryable, when to retry`, async () => {
      const response = await app().request(path);
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(await response.json()).toEqual({
        error: {
          code: 'CONNECTION_NOT_OWNED',
          message: expect.stringContaining('Try again'),
          details: { instanceId: ID, retryable: true },
        },
      });
    });
  }

  test('a route that succeeded without the connection keeps its answer', async () => {
    const response = await app().request('/best-effort');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ closed: true });
  });

  test('other errors are left alone, also right after a refusal in another request', async () => {
    const server = app();
    const [, response] = await Promise.all([server.request('/swallowed'), server.request('/own-error')]);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: 'NOPE' } });
    expect(response.headers.get('retry-after')).toBeNull();
  });
});
