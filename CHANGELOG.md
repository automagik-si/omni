# Changelog

## Unreleased

### ASC webhook token: legacy and strict modes (upgrade note)

ASC instances with `webhookVerifyToken` now compare a POST token in constant
time and refuse a wrong or empty one with 401. A POST with **no** token is still
accepted (legacy mode, the default), because ASC does not echo the setWebhook
`chave` on deliveries. Each one increments
`omni_webhook_legacy_unauthenticated_total{channel="asc"}` and logs a throttled
warning. No existing instance stops receiving messages.

To close an instance: re-register its URL with `?token=<webhookVerifyToken>`
(`AscPlugin.registerWebhook` does it), confirm the metric stops growing, then
set `profileMetadata.ascWebhookStrictToken: true` and restart it. Details in
the [ASC README](packages/channel-asc/README.md#webhook-token).

### Omni Claude Code plugin (RFC-0005)

The plugin now routes requests directly to peer skills. The 11 duplicated slash
commands have been removed; use these router phrases instead:

| Removed command | Router phrase |
| --- | --- |
| `/omni:automate` | “Build an automation for incoming messages.” |
| `/omni:batch` | “Estimate a batch transcription of historical media.” |
| `/omni:chats` | “List my chats and show the conversation history.” |
| `/omni:config` | “Inspect my Omni configuration.” |
| `/omni:events` | “Show recent events for this instance.” |
| `/omni:instances` | “List my channel instances.” |
| `/omni:monitor` | “Monitor the connection health of this instance.” |
| `/omni:search` | “Search messages in this conversation.” |
| `/omni:send` | “Send a message to this recipient.” |
| `/omni:trace` | “Trace this message's journey.” |
| `/omni:tts` | “Send a voice message to this recipient.” |

See the [plugin README](plugins/omni/README.md) for peer mappings and validation
commands. CI now enforces skill size, frontmatter and peer section order, and
smokes the source-built CLI and named command examples. Install the CLI
separately; the retired SessionStart auto-installer remains removed.
