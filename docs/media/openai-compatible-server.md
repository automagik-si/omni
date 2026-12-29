---
title: "OpenAI-Compatible Media Server"
created: 2026-12-09
updated: 2026-12-29
tags: [media, transcription, vision, pairing]
status: current
---

# OpenAI-Compatible Media Server

> Related: [[endpoints|API Endpoints]], [RFC index](../rfcs/README.md)

Set `stt.provider` to `openai-compatible` (alongside `openai`, `groq`, or `gemini`) to route inbound audio transcription to any OpenAI-compatible server — for example, a local transcription server or an internal gateway. Image description uses the same server when its vision model setting is also configured. When these settings are left unset, Omni's default provider selection and fallback order remain unchanged.

| Setting key | Environment fallback | Type | Purpose |
|-------------|----------------------|------|---------|
| `stt.provider` | `STT_PROVIDER` | string | STT provider (`openai`, `groq`, `gemini`, or `openai-compatible`; default `openai`) |
| `openai_compatible.base_url` | `OPENAI_COMPATIBLE_BASE_URL` | string | Base URL of the OpenAI-compatible server (no default) |
| `openai_compatible.api_key` | `OPENAI_COMPATIBLE_API_KEY` | secret | Bearer API key for the server |
| `stt.openai_compatible.model` | `OPENAI_COMPATIBLE_STT_MODEL` | string | Audio transcription model name sent to `POST <base>/audio/transcriptions` |
| `media.openai_compatible.vision_model` | `OPENAI_COMPATIBLE_VISION_MODEL` | string | Vision model name for image description via the OpenAI-compatible chat completions API |

Audio uploads larger than 25 MiB are refused before sending.

## Install Pairing (OAuth Device Flow)

Instead of copying a long-lived static API key into `openai_compatible.api_key`, an install administrator can pair the Omni install once with an OAuth authorization server via RFC 8628 device authorization (RFC-0008). When paired, Omni refreshes short-lived RFC 8707 bearer tokens automatically and sends them on OpenAI-compatible media requests.

| Setting key | Environment fallback | Type | Purpose |
|-------------|----------------------|------|---------|
| `pairing.issuer_url` | `OMNI_PAIRING_ISSUER_URL` | string | OAuth issuer URL, for example `https://id.example.com` or `https://id.example.com/api/auth` (no default; discovery reads `<issuer>/.well-known/openid-configuration`) |
| `pairing.client_id` | `OMNI_PAIRING_CLIENT_ID` | string | Public OAuth client ID (default `omni-device`) |
| `pairing.resource` | `OMNI_PAIRING_RESOURCE` | string | RFC 8707 resource identifier requested for gateway tokens (optional; when unset, defaults to the origin of `openai_compatible.base_url`) |

Configure the issuer and media server URL, then run `omni pair` as an unlocked global settings administrator:

```bash
omni settings set pairing.issuer_url https://id.example.com
omni settings set openai_compatible.base_url https://gateway.example.com/v1
omni pair
```

`omni pair` displays a short user code and verification link, then polls until the code is approved, denied, or expired. Use `omni pair status` to check the current state (`unpaired`, `pending`, or `paired`) and `omni pair unpair` to remove the pairing.

**Credential precedence and revocation behavior:**

- **Static key wins:** if `openai_compatible.api_key` (or `OPENAI_COMPATIBLE_API_KEY`) is set, Omni always sends that static key and ignores the install pairing. Removing the static key switches to the paired bearer on the next media message without restarting.
- **Unpair revokes:** `omni pair unpair` clears the local pairing record and sends a best-effort RFC 7009 token revocation request to the authorization server. Local unpair still completes if the authorization server cannot be reached.
- **Multi-process token cache:** each API process caches a valid short-lived access token in memory to avoid redundant database locks. After `omni pair unpair` (or revocation in the authorization server), the process that handled the unpair clears its cache immediately, while any other running API process keeps using its cached access token until that short-lived token expires (typically within minutes).
