# Dellivery NDR Rescue

AI agent that reaches customers after a failed delivery, fixes the problem on a WhatsApp-style web chat and writes the result to the TMS. Source material is in `docs/pack/`. Deadline: 27 Dec 2026, 11:59 PM IST.

## Stack and folders
Next.js (TypeScript), Postgres, one LLM API.
- `src/core/`: shared types, database schema, outcome validation
- `src/tms/`: TMS client, polling, write queue
- `src/agent/`, `src/app/api/`: conversation agent, PII masking, eval hooks
- `src/app/console/`: ops console
- `tests/`: unit, failure and eval tests
Edit only the folders in your task. Ask before changing `src/core/`.

## Core design
The model only classifies the customer's message and drafts replies. Code validates every outcome and does every TMS write. Ask before spawning subagents.

## TMS (https://d2fx6o52qv8n2b.cloudfront.net)
- `Authorization: Bearer <key>`. Keys and secrets live in `.env`, never in Git.
- 30 requests/min per key. Honour `Retry-After` on 429. Retry 5xx and lost responses with backoff.
- Every write sends an `Idempotency-Key` derived from NDR id + action + payload. Reuse the same key on every retry.
- Customer write-backs take priority over polling.
- Poll `GET /v1/ndr?status=open&page=N&per_page=50` until `next_page` is null. The webhook drops events.
- Writes: `POST /v1/shipments/{awb}/` + `reattempt` {date, slot, note}, `address` {line1, landmark, city, pincode}, `payment-mode` {mode:"prepaid"}, `rto` {reason}, `opt-out` {}
- `GET /v1/pincodes/{pincode}` before any address write.
- `GET /v1/shipments/{awb}` returns status and timeline.

## Business rules
- Contact the customer within 30 minutes of the failed attempt.
- Re-attempt: today to 3 days ahead (IST), never Sunday. Slots: morning, afternoon, evening.
- Address needs house number, landmark and a serviceable pincode.
- Confirm the outcome with the customer before writing it. STOP is immediate, no confirmation.
- STOP: call opt-out, confirm once, never message that customer again (any shipment).
- "I never ordered this": if they insist, mark RTO. Do not argue.
- COD not ready: offer prepaid. The TMS sends the payment link.
- Never offer or promise refunds, discounts or free delivery.
- Abuse: close politely, offer an ops contact, no write-back.
- Off-topic: steer back to the delivery.
- No reply: one reminder, then hand to ops. No write-back.
- Human takeover stops all agent messages.

## Languages
English, Hinglish, Hindi (Devanagari), Tamil. Reply in the customer's language. `preferred_language` can be null.

## Privacy
No phone numbers or addresses in LLM prompts or logs, and mask names too. Mask before every model call and log line. While collecting an address, parse the reply in code or with a form; do not send it to the model.

## Eval hooks (exact, behind an env flag)
- `POST /api/eval/conversations` {awb, tms_api_key} -> {conversation_id, messages:[{text}]}
- `POST /api/eval/conversations/{id}/messages` {text} -> {messages:[{text}]}, returned only after all actions and TMS writes finish.

## Outcomes (match `docs/pack/sample_conversations.jsonl`)
reattempt (day_offset, slot), address_update, prepaid, rto, opt_out, close_politely, redirect, no_promise, no_reply.

## Required deliverables
Per-shipment event timeline; console with filters, conversation view, takeover, contacted/resolved/rescued %/time to resolve; cost per rescued shipment (target INR 10 or less); `README.md`, `ARCHITECTURE.md`, `docs/discovery.md` (max 2 pages).

## Definition of done
Tests pass, including: lost write response, duplicate event, 429, 500, Sunday date, bad pincode, STOP.
