import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { resolveEnforcementMode } from '@omni/db';
import { z } from 'zod';
import { isMultitenancyEnabled } from '../tenancy/feature-flag';
import { currentTenantScope } from '../tenancy/tenant-scope';

const https = z
  .string()
  .max(2048)
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        (value === url.origin || value === url.href) &&
        !url.username &&
        !url.password &&
        !/[#\\\s]/.test(value) &&
        !value.includes('@')
      );
    } catch {
      return false;
    }
  });
const origin = https.refine((value) => URL.canParse(value) && new URL(value).origin === value);
const identifier = z.string().min(1).max(255).regex(/^\S+$/);
const root = z
  .string()
  .regex(/^[\w-]{43}$/)
  .refine((value) => {
    const bytes = Buffer.from(value, 'base64url');
    return bytes.toString('base64url') === value && new Set(bytes).size >= 16;
  });

// One operator-approved owner/client/target per installation. The file path
// alone can enter the environment (automation templates can read env keys).
export const connectionConfig = z
  .object({
    issuer: https.refine((value) => URL.canParse(value) && value === `${new URL(value).origin}/api/auth`),
    jwksUrl: https,
    audience: origin,
    clientId: identifier,
    ownerSubject: identifier,
    instanceIds: z.array(z.string().uuid().toLowerCase()).min(1).max(256),
    callback: https,
    signingRoot: root,
    ttlSeconds: z
      .number()
      .int()
      .min(60)
      .max(30 * 86400)
      .default(86400),
  })
  .strict()
  .refine((config) => config.jwksUrl === `${config.issuer}/jwks`);
export type ConnectionConfig = z.infer<typeof connectionConfig>;

export function legacyOnly() {
  return !isMultitenancyEnabled() && resolveEnforcementMode() === 'legacy' && !currentTenantScope();
}

let loaded: ConnectionConfig | null | undefined;
export function hostConnection(): ConnectionConfig | null {
  if (!legacyOnly()) return null;
  if (loaded !== undefined) return loaded;
  const path = process.env.OMNI_INSTANCE_CONNECTION_FILE;
  try {
    loaded = path && isAbsolute(path) ? connectionConfig.parse(JSON.parse(readFileSync(path, 'utf8'))) : null;
  } catch {
    // Never surface parse errors, file contents or paths.
    loaded = null;
  }
  return loaded;
}

export function subscriptionSecret(config: ConnectionConfig, subscriptionId: string, instanceId: string) {
  const { issuer, jwksUrl, audience, clientId, ownerSubject, callback, signingRoot } = config;
  return createHmac('sha256', Buffer.from(signingRoot, 'base64url'))
    .update(
      JSON.stringify([
        'omni/instance-webhook/v1',
        issuer,
        jwksUrl,
        audience,
        clientId,
        ownerSubject,
        callback,
        subscriptionId,
        instanceId,
      ]),
    )
    .digest();
}
