import { NextRequest, NextResponse } from 'next/server';
import { requireConsoleAuth } from '@/app/api/console/auth';
import { handleConsoleError } from '@/app/api/console/http';
import { getConsoleStore } from '@/app/api/console/store';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const authError = await requireConsoleAuth();
  if (authError) return authError;

  try {
    const tenantId = request.nextUrl.searchParams.get('tenantId') ?? undefined;
    const store = getConsoleStore();
    const metrics = await store.getMetrics(tenantId);
    return NextResponse.json(metrics);
  } catch (err) {
    return handleConsoleError(err);
  }
}
