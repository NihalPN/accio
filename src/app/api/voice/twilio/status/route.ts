import { handleTwilioWebhook } from '@/agent/voice';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const params: Record<string, string> = {};
  try {
    const form = await req.formData();
    for (const [key, value] of form.entries()) {
      if (typeof value === 'string') params[key] = value;
    }
  } catch {
    return new Response(null, { status: 400 });
  }

  const url = process.env.PUBLIC_BASE_URL
    ? `${process.env.PUBLIC_BASE_URL.replace(/\/+$/, '')}/api/voice/twilio/status`
    : req.url;
  const result = handleTwilioWebhook({
    url,
    signature: req.headers.get('x-twilio-signature'),
    params,
    authToken: process.env.TWILIO_AUTH_TOKEN,
  });
  return new Response(null, { status: result.status });
}
