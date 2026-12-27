# Discovery

Dellivery's NDR desk calls customers from a spreadsheet after a failed delivery. About 18% of COD shipments fail the first attempt. Each return costs the brand INR 150 to 200. The pilot asks for a chat that reaches the customer within 30 minutes, fixes what it can, writes the outcome to the TMS, and lets ops take over.

Source material is `docs/pack/`. Run steps are in `README.md`. The module map is in `ARCHITECTURE.md`.

## Scope

The agent handles English, Hinglish, Hindi in Devanagari, and Tamil. If `preferred_language` is null, the opening message is English. Later turns follow the customer's script.

Outcomes match `docs/pack/sample_conversations.jsonl`: reattempt, address update, prepaid, RTO, opt-out, polite close, redirect, no promise, and no reply.

The model only classifies a masked message. Code checks the date, slot, address, and pincode, confirms with the customer, and then enqueues the write. STOP skips confirmation. A re-attempt is today through three days ahead in IST, never Sunday. Slots are morning, afternoon, and evening. An address needs a house number, a landmark, a city, and a serviceable pincode.

One reminder is sent if the customer does not reply. The chat is then handed to ops, with no TMS write. Abuse gets one polite close and an ops contact. A discount, refund, or free-delivery request is refused. Human takeover stops agent messages.

## Decisions

Poll `GET /v1/ndr` until `next_page` is null. The webhook drops events, so it is not the source of truth.

Each write sends an `Idempotency-Key` from tenant, NDR id, action, and canonical payload. HTTP retries reuse that key. Writes sit ahead of polls in a 30 request per minute limiter. A 429 waits for `Retry-After`. After a 5xx or a lost response, `GET /v1/shipments/{awb}` checks whether the write landed.

Phone numbers, names, and addresses are masked before every model call and log line. Address text is parsed in code or collected on a form. Replies are templates, so the model cannot promise a refund, a discount, or free delivery. Console cost is `llm_cost_inr` divided by rescued shipments. Rescued means reattempt, address update, or prepaid. The target shown in the UI is INR 10. It has not been measured on a live rescue.

## Measured on 27 Dec 2026

`npx vitest run` passed 34 tests and skipped `tests/pg-integration.test.ts`, because Vitest does not load `.env`. That file passed when `DATABASE_URL` was set.

The 300-case harness calls this agent only if `EVAL_BASE_URL` is set. Otherwise it scores `MinimalStubEvalClient` and labels the run as stub results, not agent accuracy. The stub scored 271 of 300. Failures were 12 address updates, 4 polite closes, 3 prepaid switches, and 10 RTO writes. `fallbackClassify` checks abuse, off-topic, and discount before `today`, `aaj`, and `இன்று`. A switched-off phone plus a slot stays a reattempt. The earlier local check missed 14 of 18 redirect turns for that order bug.

Live TMS and live Gemini were not run against the 300 cases.

## Known limits

`AUTO_START_CHATS` defaults to false. With it on, a tick starts at most 5 chats. That rate cannot contact 2,000 open NDRs inside 30 minutes. Polling uses only `TMS_API_KEY`.

A failed reattempt, address, prepaid, or RTO write is not retried under the same idempotency key. A failed opt-out is retried on that same key, local suppression stays on, and the console shows the TMS failure until a later retry succeeds.

A successful write does not update the shipment row. The timeline stores the booked date and slot in the summary, and the address change in event metadata. The console timeline shows those fields. Log lines do not. The chat pane still uses the masked message body. `.env.example` uses Postgres port 5432. Compose publishes 5434. Contacted percent counts conversation rows, not sent agent messages.
