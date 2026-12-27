# Dellivery NDR Rescue

Chat agent for failed deliveries. It contacts the customer, confirms a fix, and writes the outcome to the TMS. Ops can read the chat and take over.

This file is how to run the app. Scope and measured limits are in `docs/discovery.md`. Module boundaries are in `ARCHITECTURE.md`.

## Run locally

1. Start Postgres.

```bash
docker compose up -d
```

Compose publishes port 5434. `.env.example` still says 5432. If you use Compose, set `DATABASE_URL` to port 5434.

2. Copy `.env.example` to `.env` and set `DATABASE_URL`, `TENANT_KEY_SECRET`, and `TMS_API_KEY`. Do not commit `.env`.

3. Apply the schema and start the server.

```bash
npm install
npm run db:migrate
npm run dev
```

The app listens on `PORT`, default 3000. Open [http://localhost:3000/console](http://localhost:3000/console) for ops and [http://localhost:3000/chat](http://localhost:3000/chat) for a dev chat start by AWB.

Set `OPS_CONSOLE_PASSWORD` before using the console. Set `EVAL_HOOKS_ENABLED=true` only when you want `POST /api/eval/conversations` and `POST /api/eval/conversations/{id}/messages`. Those routes return after TMS writes finish.

`AUTO_START_CHATS` defaults to false. Leave it false unless you intend to message real open NDRs. The default cap is 80 chats per tick, which covers 2,000 NDRs inside 30 minutes when ticks do not overlap.

`VOICE_ENABLED` defaults to false. A voice call runs only after an unanswered reminder, only for numbers in `VOICE_ALLOWLIST`, and never for an opted-out customer. A Twilio failure does not stop the chat handoff.

## Checks

```bash
npm run typecheck
npm test
npm run build
```

`npm test` skips `tests/pg-integration.test.ts` unless `DATABASE_URL` is set in the environment. Vitest does not load `.env`.

## Eval result you can trust

On 27 Dec 2026, `npx vitest run` passed 34 tests and skipped the Postgres integration test. That integration test passed in a separate run with `DATABASE_URL` set.

The 300-case harness scored 271 of 300 against `MinimalStubEvalClient`, not against `ConversationAgent`. The harness labels that run as stub results. Do not report it as model accuracy. Live TMS and live Gemini scores were not measured. Details and the other limits are in `docs/discovery.md`.
