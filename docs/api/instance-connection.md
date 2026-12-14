# Connect one messaging instance

This opt-in v2 flow implements a scoped exchange related to [RFC-0008](../rfcs/0008-automagik-id-pairing.md).
It supports one operator-authorized subject, one client and one callback per install.
Keep the API behind a TLS-only ingress. Disable request and response body logging on this path.
The operator must control both the issuer and the callback trust settings.

## Configure the host

Apply migration 0105. Set `OMNI_INSTANCE_CONNECTION_FILE` to the absolute path of a private JSON
file outside the repository and any served directories. Restrict read access to the service.
Keep identical settings on all API and automation replicas and restart them together after changes.
Only the path goes in the environment because automation templates can read environment variables.

| Field | Required value |
| --- | --- |
| `issuer` | Canonical HTTPS issuer origin followed by `/api/auth` |
| `jwksUrl` | Exact issuer followed by `/jwks` |
| `audience` | Canonical public HTTPS origin of this API, without a trailing slash, path, query or fragment |
| `clientId` | Exact approved client identifier |
| `ownerSubject` | Immutable subject explicitly authorized by the operator. A login name or email conveys no ownership. |
| `instanceIds` | Array of 1 to 256 locally authorized instance UUIDs |
| `callback` | Exact canonical HTTPS destination without user information or fragment |
| `signingRoot` | Dedicated 32 cryptographically random bytes encoded as unpadded base64url. Never share this root. |
| `ttlSeconds` | Optional key and subscription lifetime, 60 to 2592000 seconds. Defaults to 86400. |

Missing or invalid configuration disables the feature. Unknown properties are invalid.
Only active, tenantless `whatsapp-baileys` and `whatsapp-business` instances that do not require a
host signature qualify. Multitenancy, a tenant scope or enforced database roles disable the flow.

## Initial device grant

Use `Authorization: Bearer <access JWT>` for both requests below. Keep the proof private.
Only these two method and path combinations accept it. Require an initial RFC 8628 grant.
The issuer must reserve the passkey evidence for initial grants and omit it on refresh.
A refresh with identical signed claims would be indistinguishable from an initial grant.

- The protected header contains only `alg` equal to `EdDSA`, `typ` equal to `at+jwt` and a nonempty `kid`.
  The verifier selects one Ed25519 public key from the configured JWKS. Fetches reject redirects,
  use a four-second timeout in legacy mode, and accept at most 64 KiB and 64 entries. The cache
  lasts 60 seconds with a five-second failure backoff. Publish a new key before using it.
- `iss`, scalar `aud`, `sub`, `client_id` and `azp` match the configured values exactly.
  Both client fields are required. `amr` includes `webauthn`. The claim named by the issuer
  **origin** plus `/sign_in_method` equals `passkey`. If present, `grant_type` and `gty` must
  identify the device code grant.
- Integer `iat` and `exp` must bracket the current time and differ by exactly 300 seconds.
  `jti` contains 32 visible ASCII characters. The space-delimited `scope` contains exactly
  `omni:connect`, `omni:instances:read`, `omni:messages:send` and `omni:webhooks:write` in any order.

## Requests and rotation

1. `GET /api/v2/auth/connection-instances` returns 200 with `{items:[{id,name,channel,displayNumber?}]}`.
   The optional display number contains digits only.
2. `POST /api/v2/auth/exchange-id-token` takes an application/json object with exactly one field,
   `instanceId`, containing the selected UUID. Success returns 201 with
   `{data:{plainTextKey,instanceId,expiresAt,subscriptionId,webhookSigningSecret}}` and
   `Cache-Control: no-store`. Expiry is an ISO timestamp. Atomically save both credentials in the
   receiving host's vault against the pending pairing, configured API origin, selected instance and
   subscription. Never display, log or send them in chat.
3. Use the API key only for `POST /api/v2/messages/send` on that instance. It holds only
   `messages:send`. Media, other send subroutes, key administration and automation CRUD are unavailable.

Invalid selection syntax returns 400, failed authentication 401, ineligible selection 403,
disabled routes 404 and a repeated exchange 409. An unavailable delivery consumer or storage
failure returns 503. The issuer and token ID digest stays unique across replicas and survives deletion.
Key creation, subscription replacement and replay consumption commit together. A new exchange on the
same instance retires the previous key and signing material. Replace old vault entries immediately.
If the response is lost, obtain a fresh grant and reconnect. The post-commit
`access.instance_connected` notification contains identifiers and expiry only and is best effort.

## Receive messages

The durable automation consumer posts a JSON envelope with `id`, `type`, `payload`, `metadata`
and `timestamp`. Only real-time `message.received` events from the selected channel qualify.
History and self echoes are excluded. The payload contains `externalId`, `chatId`, `from`,
optional `senderName`, `chatName`, `threadId` and `replyToId`, and `content` with `type` and
optional `text`. Raw platform data, media URLs and local paths are omitted. Treat message text as private.

1. Treat `X-Omni-Subscription-Id` only as an untrusted vault lookup hint. Require a live pairing for
   the expected origin. Decode the stored signing secret from unpadded base64url to 32 raw bytes.
2. Compute HMAC-SHA256 over the exact request body bytes before parsing. Compare
   `X-Omni-Signature-256` with `sha256=` followed by the lowercase hex digest in constant time.
3. Check the signed type and `metadata.instanceId` against the pairing. Deduplicate by the vault
   subscription ID and signed event `id`. Never use unsigned event or delivery headers as proof.

The subscription secret derives from the host root, trust settings, destination, subscription and
instance. The automation stores no signing key. Revocation or expiry stops future sends and deliveries.
Removing the instance from host policy also blocks use while excluded. Revoke the key to retire it
permanently. In-flight requests cannot be recalled. Delivery is **at most once**. The engine claims an
event before sending, rejects redirects and does not retry a failed or uncertain HTTP attempt.
