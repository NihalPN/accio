import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { ensureTenantForApiKey, getAgentRuntime } from '@/agent/db-store';
import { processSingleRemindersAndHandoffs, resolveAutoStartCap, startChatsForOpenNdrs } from '@/agent/jobs';
import { safeLog } from '@/agent/pii';
import { createConversationAgent } from '@/agent/service';
import { withTickLock } from '@/agent/tick-lock';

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

  const locked = await withTickLock(() => runAgentTick(body));
  if (locked.skipped) {
    return NextResponse.json({ ok: true, skipped: true });
  }
  return locked.value;
}

async function runAgentTick(body: { recover?: boolean; poll?: boolean }) {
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
      if (res.status === 'succeeded' && res.job.attempts > 1) {
        await runtime.timeline.appendEvent({
          tenantId: res.job.tenantId,
          awb: res.job.awb,
          ndrId: res.job.ndrId,
          eventType: res.job.action === 'opt-out' ? 'OPT_OUT_TMS_SUCCEEDED' : 'TMS_WRITE_RETRY_SUCCEEDED',
          summary: 'TMS write succeeded on background retry.',
          metadata: { writeStatus: 'succeeded', action: res.job.action },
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
          const cap = resolveAutoStartCap(process.env.AUTO_START_MAX_PER_TICK);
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
