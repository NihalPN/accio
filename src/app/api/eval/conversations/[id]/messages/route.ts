import { NextResponse } from 'next/server';
import { getAgentRuntime } from '@/agent/db-store';
import { safeLog } from '@/agent/pii';
import { createConversationAgent } from '@/agent/service';

export const dynamic = 'force-dynamic';

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  if (process.env.EVAL_HOOKS_ENABLED !== 'true') {
    return NextResponse.json({ error: 'Eval hooks are disabled' }, { status: 404 });
  }

  const { id } = await context.params;
  if (!id) {
    return NextResponse.json({ error: 'conversation id is required' }, { status: 400 });
  }

  let body: { text?: unknown };
  try {
    body = (await req.json()) as { text?: unknown };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const text = typeof body.text === 'string' ? body.text : '';
  if (!text.trim()) {
    return NextResponse.json({ error: 'text is required' }, { status: 400 });
  }

  try {
    const runtime = getAgentRuntime();
    const conv = await runtime.db.findConversationById(id);
    if (!conv) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    const apiKey = await runtime.db.getTenantApiKey(conv.tenantId);
    if (!apiKey) {
      return NextResponse.json({ error: 'Tenant credentials not available' }, { status: 500 });
    }

    const agent = createConversationAgent();
    // Awaits full turn including all validation and TMS write completion.
    const result = await agent.handleInboundMessage(
      { tenantId: conv.tenantId, apiKey },
      conv.id,
      text,
    );

    return NextResponse.json({
      messages: result.messages.map((m) => ({ text: m.text })),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    safeLog('error', 'Eval handleInboundMessage failed', { conversationId: id, error: message });
    return NextResponse.json({ error: 'Failed to process message' }, { status: 500 });
  }
}
