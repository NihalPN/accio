import crypto from 'node:crypto';

function getChatLinkSecret(): string {
  const secret = process.env.CHAT_LINK_SECRET ?? process.env.TENANT_KEY_SECRET;
  if (!secret || secret.length < 16) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CHAT_LINK_SECRET or TENANT_KEY_SECRET must be set in production');
    }
    // Non-production dev/test fallback only.
    return 'dev-only-chat-link-secret-do-not-use-in-prod';
  }
  return secret;
}

export function signChatToken(conversationId: string): string {
  return crypto
    .createHmac('sha256', getChatLinkSecret())
    .update(`chat:${conversationId}`, 'utf8')
    .digest('base64url');
}

export function verifyChatToken(conversationId: string, token: string | null | undefined): boolean {
  if (!token) return false;
  const expected = signChatToken(conversationId);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(token, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function buildChatUrl(conversationId: string, baseUrl?: string): string {
  const token = signChatToken(conversationId);
  const path = `/chat/${encodeURIComponent(conversationId)}?t=${encodeURIComponent(token)}`;
  if (!baseUrl) return path;
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

/**
 * Checks whether the request is authenticated as an ops/admin user.
 * Used to gate POST /api/chat (starting chats by AWB) in production.
 */
export function isOpsAuthorized(headers: Headers): boolean {
  const expected = process.env.OPS_API_KEY;
  if (!expected || expected.length < 8) return false;

  const auth = headers.get('authorization') ?? '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const cookieHeader = headers.get('cookie') ?? '';
  const cookieToken = parseCookie(cookieHeader, 'ops_session');
  const candidate = bearer || cookieToken || headers.get('x-ops-key')?.trim() || '';

  if (!candidate) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookie(cookieHeader: string, name: string): string | null {
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) {
      return decodeURIComponent(rest.join('='));
    }
  }
  return null;
}
