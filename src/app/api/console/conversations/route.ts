import { NextRequest, NextResponse } from 'next/server';
import { requireConsoleAuth } from '@/app/api/console/auth';
import { handleConsoleError } from '@/app/api/console/http';
import { getConsoleStore } from '@/app/api/console/store';
import type { ConversationState } from '@/core/types';

export const dynamic = 'force-dynamic';

const VALID_STATES = new Set<ConversationState>([
  'active',
  'awaiting_confirmation',
  'human_takeover',
  'resolved',
  'closed',
  'handed_to_ops',
]);

export async function GET(request: NextRequest) {
  const authError = await requireConsoleAuth();
  if (authError) return authError;

  try {
    const params = request.nextUrl.searchParams;
    const rawState = params.get('state');
    const state =
      rawState && VALID_STATES.has(rawState as ConversationState)
        ? (rawState as ConversationState)
        : undefined;
    const reasonCode = params.get('reasonCode') || undefined;
    const language = params.get('language') || undefined;
    const awb = params.get('awb') || undefined;
    const tenantId = params.get('tenantId') || undefined;
    const rawTakeover = params.get('humanTakeover');
    const humanTakeover =
      rawTakeover === 'true' ? true : rawTakeover === 'false' ? false : undefined;

    const store = getConsoleStore();
    const result = await store.listConversations({
      tenantId,
      state,
      reasonCode,
      language,
      humanTakeover,
      awb,
    });
    return NextResponse.json(result);
  } catch (err) {
    return handleConsoleError(err);
  }
}
