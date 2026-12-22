import { NextRequest, NextResponse } from 'next/server';
import { requireConsoleAuth } from '@/app/api/console/auth';
import { handleConsoleError } from '@/app/api/console/http';
import { getConsoleStore } from '@/app/api/console/store';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const authError = await requireConsoleAuth();
  if (authError) return authError;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const text =
    typeof body === 'object' && body !== null && 'body' in body && typeof (body as { body: unknown }).body === 'string'
      ? (body as { body: string }).body
      : '';

  if (!text.trim()) {
    return NextResponse.json({ error: 'Non-empty "body" string is required' }, { status: 400 });
  }

  try {
    const { id } = await context.params;
    const tenantId = request.nextUrl.searchParams.get('tenantId') ?? undefined;
    const store = getConsoleStore();
    const detail = await store.sendOpsReply(id, text, tenantId);
    return NextResponse.json(detail);
  } catch (err) {
    return handleConsoleError(err);
  }
}
