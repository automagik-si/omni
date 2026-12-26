/** What Slack does when another process owns the connection. The scenarios are in fixtures/one-owner-real.ts. */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { InstanceConfig } from '@omni/channel-sdk';
import { interceptRequests } from '../connection/request-guard';
import { SlackPlugin } from '../plugin';

describe('Slack with one owner per connection', () => {
  const plugin = new SlackPlugin();
  const lease = (options: Record<string, unknown>, credentials: Record<string, unknown> = {}) =>
    plugin.exclusiveConnection('i', { instanceId: 'i', credentials, options } as InstanceConfig);

  test('instances of one app are leased together, under a key that does not give the token away', () => {
    const key = lease({ appToken: 'xapp-secret' })?.key;
    expect(key).toBeString();
    expect(key).not.toContain('secret');
    expect(key?.length).toBeLessThanOrEqual(100);
    expect(lease({}, { appToken: 'xapp-secret' })).toEqual({ key });
    expect(lease({ appToken: 'xapp-other' })?.key).not.toBe(key);
  });

  test('HTTP mode opens nothing exclusive; without a token connect() explains what is missing', () => {
    expect(lease({ mode: 'http', signingSecret: 's' })).toBeNull();
    expect(lease({})).toEqual({});
  });

  test('a refusal keeps its meaning and is an error the Web API client does not retry', () => {
    const refusal = Object.assign(new Error('not ours'), { code: 'CONNECTION_NOT_OWNED', recoverable: true });
    const intercept = interceptRequests(() => {
      throw refusal;
    });
    expect(() => intercept({} as never)).toThrow(TypeError);
    expect(() => intercept({} as never)).toThrow(
      expect.objectContaining({ code: 'CONNECTION_NOT_OWNED', recoverable: true }),
    );
    const request = {} as never;
    expect(interceptRequests(() => {})(request)).toBe(request);
  });

  test('the real Bolt and Socket Mode client', async () => {
    const fixture = join(import.meta.dir, 'fixtures/one-owner-real.ts');
    const child = Bun.spawn(['bun', 'test', fixture], { stdout: 'pipe', stderr: 'pipe' });
    const [output, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(output);
    expect(output).toContain('0 fail');
  }, 60_000);
});
