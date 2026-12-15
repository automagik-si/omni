import { expect, test } from 'bun:test';
import { createCloudAppFromEnv } from '../startup';

const origin = 'https://cloud.example';
const issuer = 'https://id.example/api/auth';
const metadata = '/.well-known/oauth-protected-resource/mcp';
const card = '/.well-known/mcp.json';

test('unset and false keep Cloud in preview without MCP or discovery', async () => {
  for (const flag of [undefined, 'false']) {
    const app = await createCloudAppFromEnv({ OMNI_PUBLIC_URL: origin, OMNI_CLOUD_MCP_ENABLED: flag });
    expect(await (await app.request('/llms.txt')).text()).toContain('Preview only');
    for (const path of [metadata, card]) expect((await app.request(path)).status).toBe(404);
    expect((await app.request('/mcp', { method: 'POST' })).status).toBe(404);
  }
});

test('Cloud rejects invalid flags and requires canonical settings when enabled', async () => {
  for (const flag of ['', '1', 'TRUE', 'true ', 'yes']) {
    await expect(createCloudAppFromEnv({ OMNI_PUBLIC_URL: origin, OMNI_CLOUD_MCP_ENABLED: flag })).rejects.toThrow(
      'OMNI_CLOUD_MCP_ENABLED',
    );
  }
  const enabled = { OMNI_PUBLIC_URL: origin, OMNI_CLOUD_ISSUER: issuer, OMNI_CLOUD_MCP_ENABLED: 'true' };
  for (const url of [undefined, `${origin}/`, 'https://CLOUD.example', 'https://cloud.example:443']) {
    await expect(createCloudAppFromEnv({ ...enabled, OMNI_PUBLIC_URL: url })).rejects.toThrow('OMNI_PUBLIC_URL');
  }
  for (const url of [undefined, '', `${issuer}/`, 'https://id.example', 'https://ID.example/api/auth']) {
    await expect(createCloudAppFromEnv({ ...enabled, OMNI_CLOUD_ISSUER: url })).rejects.toThrow('OMNI_CLOUD_ISSUER');
  }
});

test('true mounts the real MCP challenge and matching discovery without ordinary API routes', async () => {
  const app = await createCloudAppFromEnv({
    OMNI_PUBLIC_URL: origin,
    OMNI_CLOUD_ISSUER: issuer,
    OMNI_CLOUD_MCP_ENABLED: 'true',
  });
  const response = await app.request('/mcp', { method: 'POST', headers: { origin } });
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${origin + metadata}"`);
  expect(await (await app.request(metadata)).json()).toMatchObject({
    resource: `${origin}/mcp`,
    authorization_servers: [issuer],
  });
  expect(await (await app.request(card)).json()).toMatchObject({
    url: `${origin}/mcp`,
    authentication: { resource_metadata: origin + metadata },
  });
  const rejected = await app.request('/mcp', { method: 'POST', headers: { origin: `${origin}/` } });
  expect(rejected.status).toBe(403);
  for (const path of ['/.well-known/oauth-protected-resource', '/api/login', '/api/v2/instances', '/chat']) {
    expect((await app.request(path)).status).toBe(404);
  }
});
