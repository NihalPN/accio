import { NextResponse } from 'next/server';
import { getConfiguredConsolePassword, isConsoleAuthenticated } from '@/app/api/console/auth';

export const dynamic = 'force-dynamic';

export async function GET() {
  const configured = getConfiguredConsolePassword() !== null;
  if (!configured) {
    return NextResponse.json({ authenticated: false, configured: false }, { status: 503 });
  }
  const authenticated = await isConsoleAuthenticated();
  return NextResponse.json({ authenticated, configured: true });
}
