import { NextResponse } from 'next/server';
import { buildSessionCookieOptions } from '@/app/api/console/auth';

export const dynamic = 'force-dynamic';

export async function POST() {
  const response = NextResponse.json({ authenticated: false });
  response.cookies.set({
    ...buildSessionCookieOptions(0),
    value: '',
  });
  return response;
}
