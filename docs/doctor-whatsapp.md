# Doctor on WhatsApp

The `answer_mode` profile is enabled when `OMNI_DOCTOR_INSTANCE_ID` is set to the UUID of the dedicated, active WhatsApp Baileys instance. It consumes live direct messages on the instance. Keep the instance's normal access rules and give this profile sole responsibility for automatic replies on that instance. For audio, the profile reads the transcription attached to the inbound message by Omni's media processor. Configure `stt.provider` (or `STT_PROVIDER`) to select the provider.

## Server configuration

| Variable | Value |
| --- | --- |
| `OMNI_DOCTOR_INSTANCE_ID` | The dedicated Baileys instance UUID |
| `OMNI_DOCTOR_IDENTITY_URL` | HTTPS endpoint for the verified phone-to-Doctor identity bridge |
| `OMNI_DOCTOR_BRIDGE_TOKEN` | Shared bearer credential for identity lookups and approval completion callbacks, at least 32 characters |
| `OMNI_DOCTOR_ROUTER_ORIGIN` | HTTPS origin of the web Doctor router |
| `OMNI_DOCTOR_ROUTER_TOKEN` | Service bearer credential accepted by that router, at least 32 characters |
| `OMNI_DOCTOR_REPLY_KEY` | Private signing key for the originating WhatsApp address, at least 32 characters. Keep this key in Omni. |

Omni posts `{ "phone": "+15551234567" }` to the identity endpoint. The bridge returns `{ issuer, subject, invite, session? }` using the verified Automagik ID and the same invite context as the existing web conversation. An unbound or ambiguous number returns 404 or 409. If the web Doctor needs a scoped session for the requested operation, the bridge supplies it in `session`.

Omni passes that identity to `POST /v1/doctor/message` and `GET /v1/doctor/stream?turn=…` using the router's `X-Doctor-*` headers. The submission adds `originChannel: "whatsapp"` for message-level rendering and an opaque `replyToken` for the approval authority. The Doctor host stores the channel on the history entry. The approval authority keeps the reply token privately with any pending approval from that turn.

The Doctor stream can send an `approval` frame with `approvalId` or `apUrl`, or a `card` frame with a JSON Render `ApprovalCard` containing those properties. Omni builds the plain-text approval message from validated data. Links use the public `https://arca.automagik.si/ap/` origin and path.

After a decision is recorded, the bridge sends `POST /api/v2/doctor/approval-completed` with its bearer credential and `{ approvalId, outcome, replyToken }`. The outcome is `approved`, `declined`, or `expired`. Use the original turn's token and the settled approval ID. A 202 means Omni queued the completion event. The event can arrive after the Doctor stream ends and the approval confirmation goes back to the originating WhatsApp chat.
