import { NextResponse } from 'next/server';
import { verifyChatToken } from '@/agent/chat-auth';
import { getAgentRuntime } from '@/agent/db-store';

export const dynamic = 'force-dynamic';

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const url = new URL(req.url);
  const token = url.searchParams.get('t') ?? req.headers.get('x-chat-token');

  if (!verifyChatToken(id, token)) {
    return NextResponse.json({ error: 'Invalid or missing chat token' }, { status: 403 });
  }

  const runtime = getAgentRuntime();
  const conv = await runtime.db.findConversationById(id);
  if (!conv) {
    return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
  }

  const [messages, shipment, ndr] = await Promise.all([
    runtime.db.listMessages(conv.id),
    runtime.db.getShipment(conv.tenantId, conv.awb),
    runtime.db.getNdrEvent(conv.tenantId, conv.ndrId),
  ]);

  const draft =
    conv.outcomeAction === null && conv.outcomePayload && typeof conv.outcomePayload.kind === 'string'
      ? (conv.outcomePayload.kind as string)
      : null;

  return NextResponse.json({
    conversation: {
      id: conv.id,
      awb: conv.awb,
      brand: shipment?.brand ?? null,
      reasonCode: ndr?.reasonCode ?? null,
      language: conv.language,
      state: conv.state,
      humanTakeover: conv.humanTakeover,
      outcomeAction: conv.outcomeAction,
      expectingAddress: draft === 'awaiting_address' || ndr?.reasonCode === 'ADDRESS_ISSUE',
      city: shipment?.addressCity ?? null,
    },
    messages: messages.map((m) => ({
      id: m.id,
      sender: m.sender,
      text: m.body,
      createdAt: m.createdAt.toISOString(),
    })),
  });
}
