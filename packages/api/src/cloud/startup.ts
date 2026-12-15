import { z } from 'zod/v4';
import { createCloudApp } from './app';

const mcpEnabled = z.enum(['true', 'false']).default('false');

export async function createCloudAppFromEnv(env: Record<string, string | undefined>) {
  const enabled = mcpEnabled.safeParse(env.OMNI_CLOUD_MCP_ENABLED);
  if (!enabled.success) throw new Error('OMNI_CLOUD_MCP_ENABLED must be true or false when set');

  const publicUrl = env.OMNI_PUBLIC_URL;
  if (!publicUrl) throw new Error('OMNI_PUBLIC_URL is required');
  if (enabled.data === 'false') return createCloudApp({ publicUrl });

  const { createMcpApp } = await import('./mcp');
  return createCloudApp({ publicUrl, issuer: env.OMNI_CLOUD_ISSUER, mcp: createMcpApp });
}
