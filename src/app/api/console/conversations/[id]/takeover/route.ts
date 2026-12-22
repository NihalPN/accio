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

  const enabled =
    typeof body === 'object' && body !== null && 'enabled' in body && typeof (body as { enabled: unknown }).enabled === 'boolean'
      ? (body as { enabled: boolean }).enabled
      : null;

  if (enabled === null) {
    return NextResponse.json({ error: 'Boolean field "enabled" is required' }, { status: 400 });
  }

  try {
    const { id } = await context.params;
    const tenantId = request.nextUrl.searchParams.get('tenantId') ?? undefined;
    const store = getConsoleStore();
    const detail = await store.setTakeover(id, enabled, tenantId);
    return NextResponse.json(detail);
  } catch (err) {
    return handleConsoleError(err);
  }
}
