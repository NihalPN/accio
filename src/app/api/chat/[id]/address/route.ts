import { NextResponse } from 'next/server';
import { verifyChatToken } from '@/agent/chat-auth';
import { getAgentRuntime } from '@/agent/db-store';
import { safeLog } from '@/agent/pii';
import { createConversationAgent } from '@/agent/service';

export const dynamic = 'force-dynamic';

/**
 * Structured address submission endpoint for the customer chat UI form.
 * Always parsed and validated in code; never sent to the LLM.
 */
export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const url = new URL(req.url);
  const token = url.searchParams.get('t') ?? req.headers.get('x-chat-token');

  if (!verifyChatToken(id, token)) {
    return NextResponse.json({ error: 'Invalid or missing chat token' }, { status: 403 });
  }

  let body: { line1?: unknown; landmark?: unknown; city?: unknown; pincode?: unknown };
  try {
    body = (await req.json()) as {
      line1?: unknown;
      landmark?: unknown;
      city?: unknown;
      pincode?: unknown;
    };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const line1 = typeof body.line1 === 'string' ? body.line1.trim() : '';
  const landmark = typeof body.landmark === 'string' ? body.landmark.trim() : '';
  const city = typeof body.city === 'string' ? body.city.trim() : '';
  const pincode = typeof body.pincode === 'string' ? body.pincode.trim() : '';

  try {
    const runtime = getAgentRuntime();
    const conv = await runtime.db.findConversationById(id);
    if (!conv) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    const apiKey = await runtime.db.getTenantApiKey(conv.tenantId);
    if (!apiKey) {
      return NextResponse.json({ error: 'Tenant credentials unavailable' }, { status: 500 });
    }

    const agent = createConversationAgent();
    const result = await agent.handleStructuredAddress(
      { tenantId: conv.tenantId, apiKey },
      conv.id,
      { line1, landmark, city, pincode },
    );

    return NextResponse.json({
      messages: result.messages.map((m) => ({ text: m.text })),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    safeLog('error', 'Structured address submission failed', { conversationId: id, error: message });
    return NextResponse.json({ error: 'Failed to submit address' }, { status: 500 });
  }
}
