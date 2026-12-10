---
rfc: "0008"
title: "Automagik ID pairing"
status: Draft
created: 2026-12-09
---
# RFC-0008: Automagik ID pairing

| Field | Value |
|---|---|
| Status | Draft |
| Milestone | Pair an install by code and use models without copying a key |
| Issue | [#1911](https://github.com/automagik-dev/omni/issues/1911) |
| Design | Open for team brainstorm |
| Created | 2026-12-09 |

## Summary

An Omni install pairs with Automagik ID via a short device code and calls the Automagik model gateway with
refreshed short-lived tokens instead of hand-copied static keys. On 9 Dec, the owner chose install pairing,
model gateway use, and per-install revocation (A, B, and C) as the first slice; later slices (F, D, and E)
stay open in this Draft RFC for team brainstorm.

**Happy delivery:** pair an install by code, and transcription works with no key copied.

## Motivation

Hosted and self-hosted Omni installs today rely on manually copied static API keys for media processing, model
access, and bot automation. Long-lived copied keys slow down setup, obscure per-install attribution, and make
revoking one lost or retired server harder. Pairing each install with Automagik ID gives it a revocable
per-install identity without requiring a registered callback URL ([#1911](https://github.com/automagik-dev/omni/issues/1911)).

## Design

Six use cases frame this direction:

- **A. Pair an install:** `omni pair` (CLI) or a UI button shows a short device code approved by the owner in
  Automagik ID (RFC 8628 device authorization grant). The install stores a per-install refresh token and shows
  paired state. Works for hosted and self-hosted installs with no registered callback URL.
- **B. Use the Automagik model gateway:** media processing (transcription, image description) and agent chat use
  the Automagik model gateway with the paired identity, with no static key to copy. Usage and opt-in training
  capture (designated installs only) are attributed per Automagik ID and per install.
- **C. Revoke one install:** unpairing one install in Automagik ID revokes only that install; other paired
  installs keep working, and gateway access stops once the short-lived token expires (within minutes).
- **D. People sign in to Omni with Automagik ID:** hosted installs can use a registered callback; self-hosted
  installs on arbitrary hostnames have no callback registration and need a callback-free path (device-code
  sign-in or a fixed relay). Access respects the pairing owner and Omni's existing access rules.
- **E. Granular delegated permissions via Arca approval cards:** agents or bots request scoped Omni access
  (e.g. `messages:send` on one instance) and the owner approves a revocable card; separately, an Omni hosted on
  Arca can act on its own Arca resources via a scoped card. Grants are listed and revocable in one place. For E,
  **agents into Omni come first**.
- **F. Paired apps and agents call Omni with Omni scopes:** apps and agents connected to the same Automagik ID
  call a paired Omni with an Automagik ID token carrying Omni scopes (e.g. `messages:send`), removing copied keys.

**Sequencing (9 Dec):** the first slice delivers **A + B + C**. Later slices stay open for team brainstorm:
**F** (apps and agents calling Omni) comes **before D** (people sign in); for **E**, **agents into Omni** first.

**External dependencies:**

- **Automagik ID:** Omni install client supporting RFC 8628 device authorization, single-use rotating
  per-install refresh tokens, and strict per-install revocation.
- **Automagik model gateway:** verifies the paired install's short-lived signed access token directly (alongside
  existing static keys) for per-install usage attribution and gated training capture.
- **Arca (for E):** approval cards with per-resource scopes verifiable by Omni (signed JWTs via JWKS or
  token introspection).

**Omni first-slice scope (A + B + C):**

- `omni pair` and a UI button to run RFC 8628 device authorization, show the code, poll, and show status/unpair.
- Single-use refresh-token persistence behind **one locked store**: single-use rotation has zero reuse grace and
  any replay kills the grant, so multi-process Omni must serialize refreshes through one locked store or it
  unpairs itself.
- Pass the refreshed short-lived bearer token to the OpenAI-compatible media setting added by
  [#1865](https://github.com/automagik-dev/omni/issues/1865) step 1, keeping manual static API keys as fallback.

## Contracts introduced

- **CLI and UI pairing:** `omni pair` (pair, status, unpair) and a matching UI control. Opt-in; unpaired
  installs keep existing behavior unchanged.
- **Locked refresh-token store:** one serialized store for the rotating refresh token and pairing metadata.
  Additive storage; existing settings stay intact.
- **Media gateway credential binding:** supplies refreshed bearer tokens to `#1865` step 1's OpenAI-compatible
  media setting while preserving manual static bearer keys for existing installs and fallback.
- **Later slices (F, D, E):** paired-token scope mapping, sign-in routes, and approval-card verification will be
  specified after brainstorm decisions land.

## Threat model

- **Approval boundary:** RFC 8628 device-code pairing requires owner account/passkey approval in Automagik ID;
  an install cannot mint credentials on its own.
- **Refresh-token protection:** zero reuse grace revokes the grant immediately on stolen-token replay, while an
  exclusive lock around local refreshes prevents concurrent processes from self-revoking.
- **Short-lived gateway tokens:** signed gateway tokens expire within minutes, bounding exposure after revocation.
- **Verified identity only:** Omni and the gateway trust only verified token claims for identity, install, and
  scopes—never client-supplied fields.
- **Undo:** unpairing locally or revoking in Automagik ID stops future refreshes and ends gateway access at
  expiry; already-completed external model calls cannot be retracted.

## Deliveries

1. **First slice — install pairing, gateway use, and revocation (A + B + C):** `omni pair` and UI button, one
   locked refresh-token store, and bearer token wiring to `#1865` step 1's OpenAI-compatible media setting.
   - Acceptance check: pair an install by code, transcribe via the Automagik model gateway with no static key
     configured, revoke that install in Automagik ID, and confirm gateway access stops within token expiry while
     another paired install keeps working.
   - Rollback: clear local pairing state and fall back to static API keys; prior model calls remain external effects.
2. **Paired apps and agents calling Omni with Omni scopes (F):** awaits brainstorm and own issue.
   - Acceptance check: a paired app calls Omni with a scoped Automagik ID token and no Omni API key.
   - Rollback: disable paired-token auth; existing Omni API keys keep working.
3. **People sign in to Omni with Automagik ID (D):** awaits brainstorm and own issue.
   - Acceptance check: owner signs in on hosted and self-hosted Omni without pasting an API key.
   - Rollback: disable Automagik ID sign-in and fall back to existing auth.
4. **Arca approval cards (E, agents into Omni first):** awaits brainstorm and own issue.
   - Acceptance check: an agent acts within an approved single-instance card and is denied outside it.
   - Rollback: revoke cards and disable card verification; existing API keys stay unaffected.

## Progress

Draft RFC. [#1865](https://github.com/automagik-dev/omni/issues/1865) step 1 (OpenAI-compatible media transport)
is the prerequisite transport. No RFC-0008 delivery has merged yet.

## Open questions

1. **Shared Omni resource vs per-install registration (F):** share one logical resource identifier in Automagik
   ID (token names the target install) or register per install? *Recommendation:* one logical Omni resource with
   an install claim, avoiding static per-hostname registration.
2. **Sign-in for self-hosted hostnames without callbacks (D):** device-code sign-in vs a fixed relay host when
   dynamic registration and wildcard callbacks are unavailable. *Recommendation:* start with device-code sign-in.
3. **How Omni verifies approval-card grants (E):** signed JWTs via published JWKS vs online token introspection
   against Arca. *Recommendation:* signed JWTs via published JWKS to avoid live Arca round-trips per request.
4. **Mapping paired tokens to Omni's existing scopes and API keys:** bearer discrimination, precedence, and
   coexistence with existing scoped API keys. *Recommendation:* discriminate signed JWT bearers cleanly, map
   verified claims to existing Omni scopes with fail-closed defaults, and keep static API keys working unchanged.
5. **Relation to RFC-0002 and RFC-0007:** whether Automagik ID pairing overlaps with, supersedes, or stays
   separate from [RFC-0002](0002-paired-agents.md) and [RFC-0007](0007-saas-platform-auth.md). *Recommendation:*
   keep RFC-0002 on agent event delivery/consent and reconcile RFC-0007 before Delivery 3 (D).

## Links

- [RFC-0002](0002-paired-agents.md) — paired agents and device consent
- [RFC-0007](0007-saas-platform-auth.md) — SaaS platform auth
- [#1911](https://github.com/automagik-dev/omni/issues/1911) — tracking issue
- [#1865](https://github.com/automagik-dev/omni/issues/1865) — OpenAI-compatible media transport (step 1)
