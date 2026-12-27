import crypto from 'node:crypto';
import { Pool } from 'pg';
import { processSingleRemindersAndHandoffs } from '@/agent/jobs';
import { AgentDbStore } from '@/agent/db-store';
import { PostgresConversationRepository, PostgresConsoleQueries, PostgresTimelineRepository } from '@/core/db/repositories';
import { runMigrations } from '@/core/db/migrate';

const tenantId = `e2e_${Date.now().toString(36)}`;
const awb = `AWBE2E${tenantId.slice(-6)}`;
const ndrId = `NDRE2E${tenantId.slice(-6)}`;

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await runMigrations(pool);
  const db = new AgentDbStore(pool);
  const conversations = new PostgresConversationRepository(pool);
  const timeline = new PostgresTimelineRepository(pool);
  const metrics = new PostgresConsoleQueries(pool);

  await pool.query(
    `INSERT INTO tenants (id, name, api_key_hash, api_key_encrypted)
     VALUES ($1, 'e2e', $2, $2)`,
    [tenantId, `hash_${tenantId}`],
  );
  await pool.query(
    `INSERT INTO shipments (
       tenant_id, awb, brand, payment_mode, cod_amount, customer_name, customer_phone, preferred_language,
       address_line1, address_city, address_pincode
     ) VALUES ($1,$2,'Wakefit','COD',100,'E2E Customer','9000000011','en','1 Road','Pune','411001')`,
    [tenantId, awb],
  );
  await pool.query(
    `INSERT INTO ndr_events (tenant_id, ndr_id, awb, reason_code, attempt_no, attempted_at, raw_payload)
     VALUES ($1,$2,$3,'CUSTOMER_NOT_REACHABLE',1,NOW(),'{}')`,
    [tenantId, ndrId, awb],
  );
  const silentAwb = `${awb}B`;
  const silentNdr = `${ndrId}B`;
  const convId = crypto.randomUUID();
  const silentId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO shipments (
       tenant_id, awb, brand, payment_mode, cod_amount, customer_phone, address_line1, address_city, address_pincode
     ) VALUES ($1,$2,'Wakefit','COD',100,'9000000012','2 Road','Pune','411001')`,
    [tenantId, silentAwb],
  );
  await pool.query(
    `INSERT INTO ndr_events (tenant_id, ndr_id, awb, reason_code, attempt_no, attempted_at, raw_payload)
     VALUES ($1,$2,$3,'ADDRESS_ISSUE',1,NOW(),'{}')`,
    [tenantId, silentNdr, silentAwb],
  );
  await pool.query(
    `INSERT INTO conversations (id, tenant_id, ndr_id, awb, language, state, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'en','active', NOW() - INTERVAL '70 seconds', NOW() - INTERVAL '70 seconds')`,
    [convId, tenantId, ndrId, awb],
  );
  await pool.query(
    `INSERT INTO messages (id, tenant_id, conversation_id, sender, body, masked_body)
     VALUES ($1,$2,$3,'agent','Hi! We missed the delivery.','Hi! We missed the delivery.')`,
    [crypto.randomUUID(), tenantId, convId],
  );
  await pool.query(
    `INSERT INTO conversations (id, tenant_id, ndr_id, awb, language, state)
     VALUES ($1,$2,$3,$4,'hi','active')`,
    [silentId, tenantId, silentNdr, silentAwb],
  );

  const before = await metrics.getMetrics(tenantId);
  if (before.contactedCount !== 1) {
    throw new Error(`contacted before reminder expected 1, got ${before.contactedCount}`);
  }

  const reminded = await processSingleRemindersAndHandoffs(
    { tenantId, apiKey: 'unused' },
    { store: db, conversations, timeline },
    { reminderAfterMinutes: 1, handoffAfterMinutes: 1, placeVoiceCall: async () => 'skipped' },
  );
  if (reminded.remindersSent !== 1 || reminded.handedToOps !== 0) {
    throw new Error(`reminder pass sent=${reminded.remindersSent} handoff=${reminded.handedToOps}`);
  }

  console.log('reminder sent with 1-minute timer; waiting 65s for handoff');
  await new Promise((resolve) => setTimeout(resolve, 65_000));
  // The silent chat is only here to prove contacted-count. Keep it out of the reminder window.
  await pool.query(
    `UPDATE conversations SET created_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [silentId],
  );

  const handed = await processSingleRemindersAndHandoffs(
    { tenantId, apiKey: 'unused' },
    { store: db, conversations, timeline },
    { reminderAfterMinutes: 1, handoffAfterMinutes: 1, placeVoiceCall: async () => 'skipped' },
  );
  if (handed.remindersSent !== 0 || handed.handedToOps !== 1) {
    throw new Error(`handoff pass sent=${handed.remindersSent} handoff=${handed.handedToOps}`);
  }
  const row = await pool.query(`SELECT state, outcome_action, reminder_sent FROM conversations WHERE id = $1`, [convId]);
  const state = row.rows[0];
  if (state.outcome_action !== 'no_reply' || state.state !== 'handed_to_ops' || state.reminder_sent !== true) {
    throw new Error(`unexpected final state ${JSON.stringify(state)}`);
  }
  console.log('reminder then handoff passed with 1-minute timers');
  console.log(`TENANT ${tenantId}`);
  console.log(`CONV ${convId}`);
  await pool.end();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'e2e failed');
  process.exit(1);
});
