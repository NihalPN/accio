import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { ensureTenantForApiKey, getAgentRuntime } from '@/agent/db-store';
import { processSingleRemindersAndHandoffs, startChatsForOpenNdrs } from '@/agent/jobs';
import { safeLog } from '@/agent/pii';
import { createConversationAgent } from '@/agent/service';

export const dynamic = 'force-dynamic';

function isAuthorizedTick(req: Request): boolean {
  const secret = process.env.INTERNAL_TICK_SECRET;
  if (!secret || secret.length < 16) return false;
  const candidate = req.headers.get('x-internal-tick-secret') ?? '';
  const a = Buffer.from(secret, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Internal loopback endpoint triggered by server.mjs.
 * Runs in the same Node process so the per-tenant rate limiter stays unified.
 */
export async function POST(req: Request) {
  if (!isAuthorizedTick(req)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  let body: { recover?: boolean; poll?: boolean } = {};
  try {
    body = (await req.json()) as { recover?: boolean; poll?: boolean };
  } catch {
    body = {};
  }

  const runtime = getAgentRuntime();
  let recovered = 0;
  let drained = 0;
  let polled = 0;
  let startedConversations = 0;
  let remindersSent = 0;
  let handedToOps = 0;

  try {
    if (body.recover) {
      recovered = await runtime.writeWorker.recoverInFlightJobs();
    }

    // Drain up to 5 queued TMS writes per tick (prioritised over polling).
    for (let i = 0; i < 5; i++) {
      const res = await runtime.writeWorker.processNext();
      if (!res) break;
      drained++;
      if (res.job.action === 'opt-out' && res.status === 'succeeded') {
        await runtime.timeline.appendEvent({
          tenantId: res.job.tenantId,
          awb: res.job.awb,
          ndrId: res.job.ndrId,
          eventType: 'OPT_OUT_TMS_SUCCEEDED',
          summary: 'TMS opt-out write succeeded on retry.',
          metadata: { writeStatus: 'succeeded' },
        });
      }
    }

    const defaultApiKey = process.env.TMS_API_KEY?.trim();
    if (defaultApiKey) {
      const tenant = await ensureTenantForApiKey(defaultApiKey, 'default');
      const isEvalTenant = await runtime.db.isEvalTenant(tenant.tenantId);

      // Never poll or auto-message keys added through eval hooks.
      if (!isEvalTenant) {
        const agent = createConversationAgent();

        if (body.poll) {
          const summary = await runtime.poller.pollTenant(tenant);
          polled = summary.insertedCount;
        }

        const autoStartEnabled = process.env.AUTO_START_CHATS === 'true';
        if (autoStartEnabled) {
          const rawLimit = Number(process.env.AUTO_START_MAX_PER_TICK ?? '5');
          const cap = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(20, Math.floor(rawLimit)) : 5;
          startedConversations = await startChatsForOpenNdrs(
            tenant,
            {
              store: runtime.db,
              startConversation: (t, awb) => agent.startConversation(t, awb),
            },
            cap,
          );
        }

        const reminderSummary = await processSingleRemindersAndHandoffs(tenant, {
          store: runtime.db,
          conversations: runtime.conversations,
          timeline: runtime.timeline,
        });
        remindersSent = reminderSummary.remindersSent;
        handedToOps = reminderSummary.handedToOps;
      }
    }

    return NextResponse.json({
      ok: true,
      recovered,
      drained,
      polled,
      startedConversations,
      remindersSent,
      handedToOps,
    });
  } catch (err) {
    safeLog('error', 'Agent background tick failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return NextResponse.json({ ok: false, error: 'Tick failed' }, { status: 500 });
  }
}
