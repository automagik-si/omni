/**
 * The webhook URL to register with ASC (`POST /api/v1/setWebhook`).
 *
 * ASC keeps the `chave` of setWebhook as the Meta-style `verify_token`: it is
 * checked on the GET challenge only and is not echoed on POST deliveries. The
 * only way for a delivery to carry the shared secret is the URL itself, so the
 * token goes in the `?token=` query param that the webhook handler compares.
 */
export function buildAscWebhookUrl(omniBaseUrl: string, instanceId: string, webhookVerifyToken?: string): string {
  const base = omniBaseUrl.trim().replace(/\/+$/, '');
  const url = new URL(`${base}/api/v2/channels/asc/${encodeURIComponent(instanceId)}/webhook`);
  if (webhookVerifyToken) url.searchParams.set('token', webhookVerifyToken);
  return url.toString();
}
