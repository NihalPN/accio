import { NextResponse } from 'next/server';
import { buildChatUrl } from '@/agent/chat-auth';
import { ensureTenantForApiKey, getAgentRuntime } from '@/agent/db-store';
import { safeLog } from '@/agent/pii';
import { createConversationAgent } from '@/agent/service';
import type { TmsNdrEvent } from '@/core/types';
import { isConsoleAuthenticated } from '@/app/api/console/auth';

export const dynamic = 'force-dynamic';

/**
 * Authenticated ops-only endpoint that creates a fresh sandbox NDR and opens its customer chat.
 * Allows reviewers logged into /console to test the live chat flow without exposing a public endpoint.
 */
export async function POST() {
  if (!(await isConsoleAuthenticated())) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const apiKey = process.env.TMS_API_KEY?.trim();
  const baseUrl = (
    process.env.TMS_BASE_URL ?? 'https://d2fx6o52qv8n2b.cloudfront.net'
  ).replace(/\/+$/, '');

  if (!apiKey) {
    return NextResponse.json({ error: 'TMS_API_KEY is not configured' }, { status: 400 });
  }

  try {
    const createRes = await fetch(`${baseUrl}/v1/sandbox/ndr`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        reason_code: 'CUSTOMER_NOT_REACHABLE',
        language: 'en',
        customer_name: 'Demo Customer',
      }),
    });

    if (!createRes.ok) {
      safeLog('error', 'Failed to create sandbox demo NDR', { status: createRes.status });
      return NextResponse.json({ error: 'Failed to create sandbox NDR' }, { status: 502 });
    }

    const ndr = (await createRes.json()) as TmsNdrEvent;
    const tenant = await ensureTenantForApiKey(apiKey, 'default');
    const runtime = getAgentRuntime();
    await runtime.ndrStore.ingestNdrEvent(tenant.tenantId, ndr);

    const agent = createConversationAgent();
    const result = await agent.startConversation(tenant, ndr.awb);
    const chatUrl = buildChatUrl(result.conversationId);

    return NextResponse.json({
      conversation_id: result.conversationId,
      awb: ndr.awb,
      chat_url: chatUrl,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    safeLog('error', 'Demo chat creation failed', { error: message });
    return NextResponse.json({ error: 'Failed to start demo chat' }, { status: 500 });
  }
}
