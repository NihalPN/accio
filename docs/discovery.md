# Discovery

## Users

The Gurugram NDR desk calls customers after a failed delivery. Ops leads need contacted, resolved, rescued, time, and cost. Customers reply in English, Hinglish, Hindi, or Tamil. Couriers see the TMS write on the next run.

## Today's process

About 18% of COD shipments fail the first attempt. A 40-person desk works from a spreadsheet. It reaches about 35% of customers, usually after the courier has marked a return. Each return costs the brand INR 150 to 200.

## Targets

In four weeks, RTO on pilot brands should fall from 31% to below 24%. Re-attempt success should be above 70%. Median time to resolve should be under 2 hours. Cost per rescued shipment should be INR 10 or less. Rescued means a reattempt, an address update, or a prepaid switch.

## Scope

Reach the customer within 30 minutes of the failed attempt, in their language. Fix a slot, a corrected address, or a COD shipment by switching to prepaid. Confirm before the write. STOP is immediate. One reminder, then ops. Poll the TMS until `next_page` is null. Writes are idempotent. The console shows the conversation, takeover, and the metrics above.

## Non-scope

No refunds, discounts, or free delivery. The webhook is not the source of truth. The agent does not argue when the customer says they never ordered. Outbound voice is off unless `VOICE_ENABLED=true`, and then only for allowlisted numbers. Brand config cannot turn STOP off. Chats do not start unless `AUTO_START_CHATS=true`.

## Risks

The TMS returns 500s and can drop the response to a successful write. The limit is 30 requests a minute. A retryable failure is queued again on the same idempotency key. Success is recorded only after the POST succeeds or `GET /v1/shipments/{awb}` already shows the change. Sunday is not a delivery day. Phone numbers and addresses must stay out of model prompts and logs. The default auto-start cap is 80 per 10-second tick so 2,000 NDRs fit in 30 minutes if ticks do not overlap.

## What was measured

On 27 Dec 2026 the real agent scored 300 of 300 sample conversations with the LLM on, throttled, against a fake TMS and a fresh database. The model was called 209 times, with 0 fallbacks. Cost was INR 1.62 total and INR 0.01 per rescued shipment. Prompts and logs from that run had no names, phones, or addresses. That run did not write to the live TMS. `npm test` passed 51 tests and skipped the Postgres integration test.
