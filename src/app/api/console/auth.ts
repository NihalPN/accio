import crypto from 'node:crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

export const SESSION_COOKIE_NAME = 'ops_console_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const SESSION_PURPOSE = 'dellivery-ops-console-session-v1';

interface SessionPayload {
  sub: 'ops';
  exp: number;
  iat: number;
}

export function getConfiguredConsolePassword(): string | null {
  const password = process.env.OPS_CONSOLE_PASSWORD;
  if (!password || password.length === 0) {
    return null;
  }
  return password;
}

function getSigningKey(): Buffer | null {
  const password = getConfiguredConsolePassword();
  if (!password) {
    return null;
  }
  const explicitSecret = process.env.OPS_CONSOLE_SESSION_SECRET;
  if (explicitSecret && explicitSecret.length > 0) {
    return crypto.createHash('sha256').update(explicitSecret, 'utf8').digest();
  }
  return crypto
    .createHmac('sha256', password)
    .update(SESSION_PURPOSE, 'utf8')
    .digest();
}

export function verifyConsolePassword(candidate: string): boolean {
  const configured = getConfiguredConsolePassword();
  if (!configured || typeof candidate !== 'string' || candidate.length === 0) {
    return false;
  }
  const a = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  const b = crypto.createHash('sha256').update(configured, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

export function createSessionToken(nowMs = Date.now()): string {
  const key = getSigningKey();
  if (!key) {
    throw new Error('OPS_CONSOLE_PASSWORD is not configured');
  }
  const iat = Math.floor(nowMs / 1000);
  const payload: SessionPayload = {
    sub: 'ops',
    iat,
    exp: iat + SESSION_TTL_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', key).update(encoded, 'utf8').digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string | undefined | null, nowMs = Date.now()): boolean {
  if (!token) {
    return false;
  }
  const key = getSigningKey();
  if (!key) {
    return false;
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return false;
  }
  const [encoded, sig] = parts;
  if (!encoded || !sig) {
    return false;
  }
  const expectedSig = crypto
    .createHmac('sha256', key)
    .update(encoded, 'utf8')
    .digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length) {
    return false;
  }
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return false;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Partial<SessionPayload>;
    if (parsed.sub !== 'ops' || typeof parsed.exp !== 'number') {
      return false;
    }
    const nowSec = Math.floor(nowMs / 1000);
    return parsed.exp > nowSec;
  } catch {
    return false;
  }
}

export function buildSessionCookieOptions(maxAge = SESSION_TTL_SECONDS) {
  return {
    name: SESSION_COOKIE_NAME,
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge,
  };
}

export async function isConsoleAuthenticated(): Promise<boolean> {
  if (!getConfiguredConsolePassword()) {
    return false;
  }
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  return verifySessionToken(token);
}

export async function requireConsoleAuth(): Promise<NextResponse | null> {
  if (!getConfiguredConsolePassword()) {
    return NextResponse.json(
      { error: 'Ops console password is not configured (OPS_CONSOLE_PASSWORD is unset).' },
      { status: 503 },
    );
  }
  const authenticated = await isConsoleAuthenticated();
  if (!authenticated) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return null;
}
