# Connect an Omni to a workspace or agent

**Preview.** The standalone page explains the proposed connection. It cannot pair an Omni, sign you in or install a connector. The preview lists what you would need before pairing.

## How a connection would work

1. Choose an Omni you control. A compatible local connector would start a short-lived invitation.
2. Your workspace or agent would request access. Check the requesting workspace and approve it on that Omni. Signing in with Automagik ID alone would not grant access.
3. The workspace would connect directly to the chosen Omni. If the peers cannot reach each other, setup stops. Disconnect at the Omni to revoke access.

A generic MCP client alone cannot complete this handoff. The mounted card shows examples for Claude Code, Codex, Cursor and Alex. The [Alex command](https://github.com/automagik-si/alex/blob/1f1279f81b013bf5d367052ecacc1e6e216b1bea/plugins/mcp/src/main.rs#L70) illustrates transport only. Its OAuth support is unverified. Client configuration, sign-in, local approval and a direct connection each need separate verification. Never paste tokens into a prompt.

## Standalone HTTP contract

Run `bun packages/api/src/cloud/index.ts` with only `OMNI_PUBLIC_URL` set, for example `https://cloud.example`. This separate preview entry point imports no ordinary API, login, database, messaging or channel startup code. Request headers never set its public identity.

| Request | Standalone preview | With a compatible MCP app injected |
| --- | --- | --- |
| `GET /` with an explicit acceptable `text/html` | Indexable card with prerequisites | Card with unverified client examples and discovery links |
| Other `GET /` requests | JSON 404, with `Vary: Accept` on both representations | Same |
| `GET /assets/…` | Local styles, script, lockups, fonts and notices | Same |
| `GET /llms.txt` | Preview notes | Resource, scope and discovery links |
| `GET /.well-known/mcp.json` | JSON 404 | Server card for Streamable HTTP |
| `GET /.well-known/oauth-protected-resource/mcp` | JSON 404 | Protected resource metadata |
| `POST /mcp` | JSON 404 | Passed to the supplied Hono handler |

The bare-origin pilot is separate. This app never serves `/.well-known/oauth-protected-resource` or accepts a bare-origin identity for MCP. Existing self-hosted routes remain in the ordinary API.

## Integration boundary

Keep the approved host pair in deployment settings. Pass `OMNI_PUBLIC_URL` as `publicUrl` and, when enabling MCP, `OMNI_CLOUD_ISSUER` as `issuer`. The public URL must be an exact canonical HTTPS origin. The issuer must be an exact canonical HTTPS origin followed by `/api/auth`, for example `https://id.example/api/auth`. Both settings reject credentials, extra paths, trailing slashes, queries, fragments and spellings that require normalization, including an explicit `:443`.

Once the handler and ID registration are ready, call `createCloudApp({ publicUrl, issuer, mcp: createMcpApp })`. The factory receives the same validated `CloudIdentity` (`publicUrl` and `issuer`) as discovery. It must return a Hono app with a root `POST /` handler, which Cloud mounts at `/mcp`. Cloud checks route presence without contacting ID. Omit the factory for preview.

- Use `publicUrl + '/mcp'` as the exact OAuth resource and sole scalar audience, for example `https://cloud.example/mcp`.
- Use `issuer + '/jwks'` for the key set and `new URL(issuer).origin + '/sign_in_method'` for the sign-in method.
- Request only the necessary subset of `omni:attachments:read` for status and `omni:attachments:write` for starting, joining or cancelling a request.
- ID handles S256 PKCE, consent and Client ID Metadata Documents. The injected handler owns token validation and the Bearer challenge pointing to the path-specific metadata.
- The handler owns MCP 2026-07-28 and legacy 2025 protocol negotiation. The preview implements neither and advertises no tested client.

Run `make test-file F=packages/api/src/cloud/__tests__/cloud.test.ts` for in-process HTTP contracts with an injected stub.

## Attribution

The page adapts [Workit's home and layout templates and stylesheet](https://github.com/automagik-si/workit/tree/1808c6a8db7f7139d0aa706a07c291e3d04a904e/internal/mcp/ui) under [Apache 2.0](../../LICENSE). The [assets directory](../../packages/api/src/cloud/assets/) retains the original lockups, [Workit notice and MIT attribution](../../packages/api/src/cloud/assets/NOTICE), and the SIL Open Font Licenses for [Manrope](../../packages/api/src/cloud/assets/OFL-Manrope.txt) and [DM Sans](../../packages/api/src/cloud/assets/OFL-DM-Sans.txt).
