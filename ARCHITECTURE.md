# Architecture

Dellivery NDR Rescue is one Next.js process, one Postgres database, and one LLM used only as a classifier. `server.mjs` starts Next.js and a loopback tick so the rate limiter and the write worker stay in the same process.

## Modules

`src/core/` holds shared types, outcome validation, the idempotency key, and the Postgres schema. `src/tms/` polls the TMS, limits requests, and runs the write queue. `src/agent/` classifies a turn, masks PII, and decides the reply. `src/app/api/` exposes chat, console, eval, and the internal tick. `src/app/console/` is the ops UI. `src/app/chat/` is the customer chat.

The model does not call the TMS. `ConversationAgent` validates the outcome and `WriteQueueWorker` performs the write. `resolveBrandPolicy` supplies tone, allowed actions, and languages. An unknown brand gets every repair action and all four languages. STOP is not brand-gated. A disallowed action is refused in code and is not written.

After the one reminder, if the customer is still silent, the tick may place one Twilio call. That path runs only when `VOICE_ENABLED=true`, only for `VOICE_ALLOWLIST`, and never for an opted-out phone. The status webhook checks `X-Twilio-Signature`. A call failure does not stop handoff. Logs do not include the phone number.

## Inbound NDR

The tick calls `POST /api/agent/tick` with `x-internal-tick-secret`. If `TMS_API_KEY` is set, and the key was not created by an eval hook, the poller reads `GET /v1/ndr?status=open&page=N&per_page=50` until `next_page` is null. Insert uses `ON CONFLICT (tenant_id, ndr_id) DO NOTHING`.

Chats start only when `AUTO_START_CHATS=true`. The default cap is 80 new chats per tick so 2,000 NDRs can be contacted inside 30 minutes. A tick lock skips a second tick while one is still running.

## A customer turn

`POST /api/chat/{id}/messages` checks a signed chat token. `POST /api/eval/conversations/{id}/messages` is registered only when `EVAL_HOOKS_ENABLED=true`. Both wait until `enqueueWriteAndWait` finishes.

STOP is matched in code and does not call the model. A likely address is parsed in code and does not call the model. Other text is masked, then classified. If `LLM_API_KEY` is missing, `fallbackClassify` is used. On a timeout or a 429, only narrow rules apply: a named date and slot, a Sunday rejection, discount, off-topic, and abuse. Anything else asks again. A reattempt from those rules is still confirmed before the write. STOP is the only write that does not wait for confirmation.

A reattempt, address change, prepaid switch, or RTO is stored as a pending draft and confirmed before the write. Abuse closes the chat. A discount request is refused. An off-topic message is steered back to the delivery. One reminder is sent from the tick. A second silence hands the chat to ops with outcome `no_reply` and no TMS write.

## TMS writes

`computeIdempotencyKey` hashes tenant id, NDR id, action, and a canonical JSON payload. The HTTP client sends that header on every retry of the same call. The queue stores the key in `write_queue` with a unique constraint on `(tenant_id, idempotency_key)`.

The client retries 429, 5xx, and timeouts. A 429 pauses the tenant limiter for `Retry-After`. After those retries, a lost write is checked with `GET /v1/shipments/{awb}`. Success is recorded only when the POST succeeds or that GET already shows the change. A retryable failure is queued again on the same row and the same `Idempotency-Key`. The background tick checks the shipment before it POSTs again. A caller is not told the write succeeded until one of those two checks passes.

Address writes call `GET /v1/pincodes/{pincode}` before the POST. A second active reattempt for the same NDR is rejected. The unique index is in `src/core/db/schema.sql`.

Write requests use the `write` lane. Poll requests use the `poll` lane. The limiter always dequeues a write first. The limit is 30 requests per minute per tenant.

## Data

Tenant API keys are encrypted at rest with `TENANT_KEY_SECRET`. Tables are scoped by `tenant_id`: shipments, NDR events, conversations, messages, timeline events, opt-outs, and the write queue. Opt-out is keyed by tenant and phone, so a later shipment for that phone gets no agent message.

Timeline rows are per AWB. A successful reattempt stores date and slot. An address write stores line1, landmark, city, and pincode in event metadata, not in the log line. The console timeline renders those fields. It does not copy the TMS shipment timeline.

## Console and cost

`/console` lists conversations and filters by state, reason, language, takeover, and AWB. Takeover sets `human_takeover` and stops agent replies. Metrics are contacted, resolved, rescued percent, median minutes from `created_at` to `resolved_at`, and cost per rescued shipment.

Contacted count is the number of conversation rows. Rescued outcomes are `reattempt`, `address_update`, and `prepaid`.

## Eval

`POST /api/eval/conversations` takes `{awb, tms_api_key}` and returns `{conversation_id, messages:[{text}]}`. The message route returns `{messages:[{text}]}` only after the turn's TMS writes finish. The 300-case test uses a stub client unless `EVAL_BASE_URL` is set. Stub numbers are not this agent's accuracy. See `docs/discovery.md`.
