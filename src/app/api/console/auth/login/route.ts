import { NextResponse } from 'next/server';
import {
  buildSessionCookieOptions,
  createSessionToken,
  getConfiguredConsolePassword,
  verifyConsolePassword,
} from '@/app/api/console/auth';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  if (!getConfiguredConsolePassword()) {
    return NextResponse.json(
      { error: 'Ops console login is disabled because OPS_CONSOLE_PASSWORD is not set.' },
      { status: 503 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const password =
    typeof body === 'object' && body !== null && 'password' in body && typeof (body as { password: unknown }).password === 'string'
      ? (body as { password: string }).password
      : '';

  if (!verifyConsolePassword(password)) {
    return NextResponse.json({ error: 'Invalid password' }, { status: 401 });
  }

  const token = createSessionToken();
  const response = NextResponse.json({ authenticated: true });
  response.cookies.set({
    ...buildSessionCookieOptions(),
    value: token,
  });
  return response;
}
