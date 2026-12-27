import crypto from 'node:crypto';
import { Pool } from 'pg';
import { runMigrations } from '@/core/db/migrate';

const baseUrl = process.env.CONSOLE_BASE_URL ?? 'http://127.0.0.1:3011';
const password = process.env.OPS_CONSOLE_PASSWORD;
const tenantId = `console_${Date.now().toString(36)}`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer(): Promise<void> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/console/auth/session`);
      if (res.status > 0) return;
    } catch {
      // server still compiling
    }
    await sleep(1_000);
  }
  throw new Error('console server did not start');
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  if (!password) throw new Error('OPS_CONSOLE_PASSWORD is not set');

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await runMigrations(pool);
  const awbA = `AWBCA${tenantId.slice(-6)}`;
  const awbB = `AWBCB${tenantId.slice(-6)}`;
  const awbC = `AWBCC${tenantId.slice(-6)}`;
  const convA = crypto.randomUUID();
  const convB = crypto.randomUUID();
  const convC = crypto.randomUUID();

  await pool.query(
    `INSERT INTO tenants (id, name, api_key_hash, api_key_encrypted) VALUES ($1, 'console-e2e', $2, $2)`,
    [tenantId, `hash_${tenantId}`],
  );
  for (const [awb, phone, reason, lang, convId, withAgent] of [
    [awbA, '9000000101', 'CUSTOMER_NOT_REACHABLE', 'en', convA, true],
    [awbB, '9000000102', 'ADDRESS_ISSUE', 'hi', convB, true],
    [awbC, '9000000103', 'COD_NOT_READY', 'en', convC, false],
  ] as const) {
    await pool.query(
      `INSERT INTO shipments (
         tenant_id, awb, brand, payment_mode, cod_amount, customer_phone,
         address_line1, address_city, address_pincode
       ) VALUES ($1,$2,'Wakefit','COD',100,$3,'1 Road','Pune','411001')`,
      [tenantId, awb, phone],
    );
    await pool.query(
      `INSERT INTO ndr_events (tenant_id, ndr_id, awb, reason_code, attempt_no, attempted_at, raw_payload)
       VALUES ($1,$2,$3,$4,1,NOW(),'{}')`,
      [tenantId, `NDR${awb}`, awb, reason],
    );
    await pool.query(
      `INSERT INTO conversations (id, tenant_id, ndr_id, awb, language, state)
       VALUES ($1,$2,$3,$4,$5,'active')`,
      [convId, tenantId, `NDR${awb}`, awb, lang],
    );
    if (withAgent) {
      await pool.query(
        `INSERT INTO messages (id, tenant_id, conversation_id, sender, body, masked_body)
         VALUES ($1,$2,$3,'agent','We missed the delivery. Call 9000000199.','We missed the delivery. Call [phone].')`,
        [crypto.randomUUID(), tenantId, convId],
      );
    }
  }

  await waitForServer();
  const unauth = await fetch(`${baseUrl}/api/console/metrics?tenantId=${tenantId}`);
  if (unauth.status !== 401) throw new Error(`expected 401 without a session, got ${unauth.status}`);

  const login = await fetch(`${baseUrl}/api/console/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  if (!login.ok) throw new Error(`login failed with status ${login.status}`);
  const cookie = login.headers.getSetCookie?.().map((c) => c.split(';')[0]).join('; ')
    ?? login.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('login did not set a session cookie');

  async function api(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        cookie,
      },
    });
    const body = await res.json();
    return { status: res.status, body };
  }

  const q = (params: Record<string, string>) =>
    `/api/console/conversations?${new URLSearchParams({ tenantId, ...params }).toString()}`;

  const all = await api(q({}));
  if (all.status !== 200 || all.body.dataSource !== 'postgres' || all.body.conversations.length !== 3) {
    throw new Error(`list all failed status=${all.status} source=${all.body.dataSource} count=${all.body.conversations?.length}`);
  }
  const hindi = await api(q({ language: 'hi' }));
  if (hindi.body.conversations.length !== 1 || hindi.body.conversations[0].awb !== awbB) {
    throw new Error('language filter failed');
  }
  const address = await api(q({ reasonCode: 'ADDRESS_ISSUE' }));
  if (address.body.conversations.length !== 1 || address.body.conversations[0].id !== convB) {
    throw new Error('reason filter failed');
  }
  const byAwb = await api(q({ awb: awbA }));
  if (byAwb.body.conversations.length !== 1 || byAwb.body.conversations[0].id !== convA) {
    throw new Error('awb filter failed');
  }
  const active = await api(q({ state: 'active' }));
  if (active.body.conversations.length !== 3) throw new Error('state filter failed');

  const detail = await api(`/api/console/conversations/${convA}?tenantId=${tenantId}`);
  const detailText = JSON.stringify(detail.body);
  if (detail.status !== 200 || !detailText.includes('We missed the delivery')) {
    throw new Error('conversation detail missing the agent message');
  }
  if (detailText.includes('9000000199') || detailText.includes('9000000101')) {
    throw new Error('conversation detail leaked a phone number');
  }

  const taken = await api(`/api/console/conversations/${convA}/takeover?tenantId=${tenantId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  if (!taken.body.conversation?.humanTakeover || taken.body.conversation.state !== 'human_takeover') {
    throw new Error('takeover did not stick');
  }
  const takeoverList = await api(q({ humanTakeover: 'true' }));
  if (takeoverList.body.conversations.length !== 1 || takeoverList.body.conversations[0].id !== convA) {
    throw new Error('takeover filter failed');
  }

  const handedBack = await api(`/api/console/conversations/${convA}/takeover?tenantId=${tenantId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  if (handedBack.body.conversation?.humanTakeover !== false || handedBack.body.conversation?.state !== 'active') {
    throw new Error('hand back did not return the chat to the agent');
  }

  const metrics = await api(`/api/console/metrics?tenantId=${tenantId}`);
  if (metrics.body.dataSource !== 'postgres') throw new Error('metrics did not use postgres');
  if (metrics.body.contactedCount !== 2 || metrics.body.totalNdrs !== 3) {
    throw new Error(`metrics contacted=${metrics.body.contactedCount} ndrs=${metrics.body.totalNdrs}`);
  }
  if (metrics.body.contactedPct !== 66.67) {
    throw new Error(`contacted percent ${metrics.body.contactedPct}`);
  }

  await pool.query(`DELETE FROM messages WHERE tenant_id = $1`, [tenantId]);
  await pool.query(`DELETE FROM timeline_events WHERE tenant_id = $1`, [tenantId]);
  await pool.query(`DELETE FROM conversations WHERE tenant_id = $1`, [tenantId]);
  await pool.query(`DELETE FROM ndr_events WHERE tenant_id = $1`, [tenantId]);
  await pool.query(`DELETE FROM shipments WHERE tenant_id = $1`, [tenantId]);
  await pool.query(`DELETE FROM tenants WHERE id = $1`, [tenantId]);
  await pool.end();
  console.log('console filters, takeover, hand back, and metrics passed against postgres');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'console api failed');
  process.exit(1);
});
