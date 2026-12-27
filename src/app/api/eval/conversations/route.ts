import { NextResponse } from 'next/server';
import { ensureTenantForApiKey } from '@/agent/db-store';
import { evalStartErrorStatus } from '@/agent/errors';
import { safeLog } from '@/agent/pii';
import { createConversationAgent } from '@/agent/service';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  if (process.env.EVAL_HOOKS_ENABLED !== 'true') {
    return NextResponse.json({ error: 'Eval hooks are disabled' }, { status: 404 });
  }

  let body: { awb?: unknown; tms_api_key?: unknown };
  try {
    body = (await req.json()) as { awb?: unknown; tms_api_key?: unknown };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const awb = typeof body.awb === 'string' ? body.awb.trim() : '';
  const tmsApiKey = typeof body.tms_api_key === 'string' ? body.tms_api_key.trim() : '';

  if (!awb || !tmsApiKey) {
    return NextResponse.json({ error: 'awb and tms_api_key are required' }, { status: 400 });
  }

  try {
    const tenant = await ensureTenantForApiKey(tmsApiKey, 'eval');
    const agent = createConversationAgent();
    const result = await agent.startConversation(tenant, awb, { freshForEval: true });

    return NextResponse.json({
      conversation_id: result.conversationId,
      messages: result.messages.map((m) => ({ text: m.text })),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    safeLog('error', 'Eval startConversation failed', { awb, error: message });
    const mapped = evalStartErrorStatus(err);
    return NextResponse.json({ error: mapped.error }, { status: mapped.status });
  }
}
