# Temporary workspace attachment over MCP

Refs #1959. This is a standalone Hono sub-app for a single Cloud process.
The [Cloud entry point](cloud.md#enable-or-revert-mcp) defaults to preview.
Only `OMNI_CLOUD_MCP_ENABLED=true` mounts MCP at `/mcp` and publishes discovery.
Cloud validates `OMNI_PUBLIC_URL` and `OMNI_CLOUD_ISSUER` together and supplies
the same identity to discovery and `createMcpApp(identity)`.
The factory starts no listener. Client compatibility
remains unverified.

## Authorization

These examples use `https://cloud.example` and `https://id.example/api/auth`.
Use the approved pair from deployment settings. Append `/mcp` to the public
origin for both the scalar audience and the resource in every signed proof.
The example resource is `https://cloud.example/mcp`. The separate bare-origin
pilot keeps its own policy. ID owns authorization code flow, S256 PKCE, consent,
passkeys, client registration and CIMD. Cloud never dereferences client IDs.

Each request needs an EdDSA `at+jwt` bearer with a key ID. Verification uses
only the configured issuer plus `/jwks`, here `https://id.example/api/auth/jwks`
(Ed25519, no redirects, four-second timeout, 64 KiB limit, 60-second cache).
Require the exact configured issuer, the exact scalar resource audience,
a subject, a client ID, matching `azp` if supplied, current integer timestamps
with `exp - iat = 300` and `amr = ["webauthn"]`. The signed claim named by the
issuer **origin** plus `/sign_in_method` must equal `passkey`. Here the claim
name is `https://id.example/sign_in_method`.
The scope string must contain one or both attachment scopes exactly once.
Additional scopes including `openid` and `offline_access` invalidate the token.

Missing or invalid credentials return 401 with this challenge.

```http
WWW-Authenticate: Bearer resource_metadata="https://cloud.example/.well-known/oauth-protected-resource/mcp"
```

A missing operation scope returns 403 with `insufficient_scope`. A supplied
Origin must exactly equal the configured public origin (`https://cloud.example` here) or the server returns
403. Native clients may omit Origin. No identity comes from Host or forwarded headers.

## Transport

POST one UTF-8 JSON-RPC message (up to 16 KiB) as `application/json` with
`Accept: application/json, text/event-stream`. Replies are JSON with
`Cache-Control: no-store`. Accepted notifications return an empty 202. GET
does not open a stream.

- [2026-07-28 Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
  supports [server/discover](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)
  and inline calls without a session. Include `io.modelcontextprotocol/protocolVersion`
  and `io.modelcontextprotocol/clientCapabilities` in `params._meta`. Client info is
  optional. Mirror the version and method in `MCP-Protocol-Version` and `Mcp-Method`,
  plus the tool name in `Mcp-Name` for calls. Header disagreement returns
  `-32020`. Unsupported versions return `-32022` with the supported list.
- [2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
  and [2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)
  use `initialize`, then `notifications/initialized`. Send the negotiated version
  and returned `Mcp-Session-Id` on subsequent requests. Sessions are bound to
  subject and client, expire after 300 seconds and support DELETE. Reinitialize on
  404. March 2025 required receiving batches, so it is outside this profile.

## Connector contract

Use `tools/list` for exact input schemas. Each `tools/call` takes only
`control` and `proof` as arguments. Parse the first text content item as JSON
on success. Treat `isError` as unavailable and stop. Never send credentials,
message text, contact details, private keys or callback URLs as arguments.

| Tool | Scope | Operation |
| --- | --- | --- |
| `start` | `omni:attachments:write` | The owning connector opens an invitation or publishes its local approval. |
| `join` | `omni:attachments:write` | A different client and key under the same subject request attachment once. |
| `status` | `omni:attachments:read` | The owner inspects the request. The workspace collects an approval once. |
| `cancel` | `omni:attachments:write` | Either bound peer removes pending state, including an uncollected approval. |

All controls contain a lowercase UUIDv4 `invitation`, a fixed `expiresAt`
(Unix milliseconds, at most 300 seconds ahead), a fresh lowercase UUIDv4
`nonce` and the caller's `peer` key. Encode P-256 public keys as 32-byte
X followed by 32-byte Y in lowercase hexadecimal. Compute `binding` as
lowercase hex SHA-256 of the compact access token without the Bearer prefix.
Sign the UTF-8 JSON array `[resource, toolName, binding, control]` using
ECDSA P-256 with SHA-256. Sort the flat control object's keys in ascending
ASCII order and use compact JSON. Encode `proof` as lowercase hexadecimal
IEEE P1363 (32-byte R followed by 32-byte S). Each peer keeps its signing
key local. The digest binds a proof to one token without forwarding that token.

1. On the selected Omni, generate an invitation and call `start` with
   `action = open`. Pass the invitation, deadline and pinned owner public
   key directly to the workspace through a trusted local channel.
2. The workspace adds that key as `owner` to its `join` control. Save the
   returned `requestId`. The invitation alone grants no access.
3. Both sides can poll `status` with the common fields. The Omni displays
   the returned workspace key fingerprint and request ID for the owner to
   compare locally. Refusal calls `cancel`. Only after local confirmation
   may the connector sign a second `start` with `action = approve`, the
   exact `requestId`, `workspace` key, direct IPv4 address `ip` and `port`.
   Cloud can verify this signature. The connector enforces the human decision.
4. Workspace `status` consumes the signed receipt containing `control`,
   `proof` and `binding`. Verify the owner's signature using the pinned key,
   the request, invitation, both identities and deadline before dialing.
   Apply local network policy. Prove possession of both pinned keys on a fresh
   direct channel before issuing a local grant scoped to that workspace and
   instance. If unreachable, stop. Cloud offers no relay or queue.
5. Persist the grant and manage revocation at the peers. Cloud cancellation
   cannot revoke an established local connection. A lost receipt requires
   fresh pairing.

## Retention and verification

The process holds up to 512 legacy sessions and 256 live invitations, including
subject, client IDs, public keys, request IDs and approved coordinates. It
tracks up to 512 accepted nonces per pairing, with cancellation still available
at the limit. After cancellation or collection only the invitation ID and
deadline remain for replay protection (up to 4,096 IDs through their original
deadlines). Restart loses volatile state. The optional transition callback
receives only `opened`, `joined`, `approved`, `consumed`, `cancelled` or
`expired`. This module has no tracing, durable storage or message bus.
ID retains its own account and consent records.

Run `make test-file F=./packages/api/src/cloud/mcp/__tests__` through the
shared gate where required. Synthetic peers verify signed coordinates and
direct challenge responses, exchange a marker after removing Cloud and
exercise local revocation. The harness inspects Cloud HTTP traffic, JWKS
requests, console output and events. This is in-process evidence only.
Before rollout, verify real connectors, ID issuance, proxy and error logs,
trace capture and retention independently. Keep headers, bodies and peer
details out of operational logs. The test makes no claim about deployed
routing or conversation confidentiality. Rollback removes the mount and
discovery together and drops temporary state.
