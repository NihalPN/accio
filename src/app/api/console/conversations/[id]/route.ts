import { NextRequest, NextResponse } from 'next/server';
import { requireConsoleAuth } from '@/app/api/console/auth';
import { handleConsoleError } from '@/app/api/console/http';
import { getConsoleStore } from '@/app/api/console/store';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const authError = await requireConsoleAuth();
  if (authError) return authError;

  try {
    const { id } = await context.params;
    const tenantId = request.nextUrl.searchParams.get('tenantId') ?? undefined;
    const store = getConsoleStore();
    const detail = await store.getConversationDetail(id, tenantId);
    return NextResponse.json(detail);
  } catch (err) {
    return handleConsoleError(err);
  }
}
