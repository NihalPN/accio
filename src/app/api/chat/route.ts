import { NextResponse } from 'next/server';
import { buildChatUrl, isOpsAuthorized } from '@/agent/chat-auth';
import { ensureTenantForApiKey } from '@/agent/db-store';
import { safeLog } from '@/agent/pii';
import { createConversationAgent } from '@/agent/service';

export const dynamic = 'force-dynamic';

/**
 * Starts a customer chat by AWB.
 * Security rule: disabled in production unless the caller is authenticated as ops.
 */
export async function POST(req: Request) {
  const isProd = process.env.NODE_ENV === 'production';
  if (isProd && !isOpsAuthorized(req.headers)) {
    return NextResponse.json(
      { error: 'Disabled in production without ops authentication' },
      { status: 403 },
    );
  }

  let body: { awb?: unknown; tms_api_key?: unknown };
  try {
    body = (await req.json()) as { awb?: unknown; tms_api_key?: unknown };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const awb = typeof body.awb === 'string' ? body.awb.trim() : '';
  const apiKey =
    (typeof body.tms_api_key === 'string' && body.tms_api_key.trim()) ||
    process.env.TMS_API_KEY?.trim() ||
    '';

  if (!awb) {
    return NextResponse.json({ error: 'awb is required' }, { status: 400 });
  }
  if (!apiKey) {
    return NextResponse.json({ error: 'TMS_API_KEY is not configured' }, { status: 400 });
  }

  try {
    const tenant = await ensureTenantForApiKey(apiKey, 'default');
    const agent = createConversationAgent();
    const result = await agent.startConversation(tenant, awb);
    const chatUrl = buildChatUrl(result.conversationId);

    return NextResponse.json({
      conversation_id: result.conversationId,
      chat_url: chatUrl,
      messages: result.messages,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    safeLog('error', 'Failed to start chat by AWB', { awb, error: message });
    return NextResponse.json({ error: 'Failed to start chat' }, { status: 500 });
  }
}
