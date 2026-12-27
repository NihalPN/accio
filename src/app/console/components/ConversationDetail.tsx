'use client';

import { useState } from 'react';
import type { ConsoleConversationDetail } from '@/app/console/types';

interface ConversationDetailProps {
  detail: ConsoleConversationDetail | null;
  loading: boolean;
  actionPending: boolean;
  actionError: string | null;
  onToggleTakeover: (conversationId: string, enabled: boolean) => Promise<void>;
  onSendReply: (conversationId: string, body: string) => Promise<boolean>;
}

const STATE_LABELS: Record<string, string> = {
  active: 'Active',
  awaiting_confirmation: 'Awaiting confirmation',
  human_takeover: 'Human takeover',
  resolved: 'Resolved',
  closed: 'Closed',
  handed_to_ops: 'Handed to ops',
};

function bookingDetail(metadata: Record<string, unknown>): string | null {
  if (typeof metadata.date === 'string' && typeof metadata.slot === 'string') {
    return `${metadata.date} · ${metadata.slot}`;
  }
  if (typeof metadata.line1 !== 'string') return null;
  const parts = [metadata.line1, metadata.landmark, metadata.city, metadata.pincode].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  return parts.length > 0 ? parts.join(', ') : null;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  return date.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function ConversationDetail({
  detail,
  loading,
  actionPending,
  actionError,
  onToggleTakeover,
  onSendReply,
}: ConversationDetailProps) {
  const [tab, setTab] = useState<'chat' | 'timeline'>('chat');
  const [replyText, setReplyText] = useState('');

  if (!detail) {
    return (
      <section className="panel" aria-label="Conversation details">
        <div className="detail-empty">
          <strong>{loading ? 'Loading conversation…' : 'Select a conversation'}</strong>
          <span>Choose an NDR from the left queue to inspect its chat, timeline, and takeover controls.</span>
        </div>
      </section>
    );
  }

  const { conversation, shipment, messages, timeline } = detail;

  async function handleSubmitReply(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed) return;
    const ok = await onSendReply(conversation.id, trimmed);
    if (ok) {
      setReplyText('');
    }
  }

  return (
    <section className="panel" aria-label="Conversation details">
      <div className="detail-header">
        <div>
          <div className="detail-title-row">
            <h2 className="detail-title">{shipment.awb}</h2>
            <span className={`badge badge-${conversation.state}`}>
              {STATE_LABELS[conversation.state] ?? conversation.state}
            </span>
            {conversation.optedOut && <span className="badge badge-stop">STOP · Opted out</span>}
          </div>
          <div className="detail-sub">
            {shipment.brand ?? 'Unknown brand'} · {shipment.customerNameMasked} · {shipment.city ?? '—'}{' '}
            {shipment.pincode ? `(${shipment.pincode})` : ''} · {shipment.paymentMode} ₹{shipment.codAmount} ·
            Attempt #{shipment.attemptNo}
          </div>
        </div>

        <div className="detail-actions">
          <button
            type="button"
            className={conversation.humanTakeover ? 'btn btn-secondary btn-sm' : 'btn btn-danger btn-sm'}
            disabled={actionPending || conversation.optedOut}
            onClick={() => onToggleTakeover(conversation.id, !conversation.humanTakeover)}
          >
            {conversation.humanTakeover ? 'Hand back to AI' : 'Take over chat'}
          </button>
        </div>
      </div>

      <div className="detail-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'chat'}
          className={`tab-btn ${tab === 'chat' ? 'tab-btn-active' : ''}`}
          onClick={() => setTab('chat')}
        >
          Conversation ({messages.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'timeline'}
          className={`tab-btn ${tab === 'timeline' ? 'tab-btn-active' : ''}`}
          onClick={() => setTab('timeline')}
        >
          Event Timeline ({timeline.length})
        </button>
      </div>

      <div className="detail-body">
        {actionError && <div className="alert alert-error">{actionError}</div>}

        {conversation.optedOut && (
          <div className="alert alert-error">
            Customer sent <strong>STOP</strong>. Opt-out is recorded; automated and ops replies are permanently disabled for this customer.
          </div>
        )}

        {timeline.some((ev, index) => {
          if (ev.eventType !== 'OPT_OUT_TMS_FAILED') return false;
          return !timeline.slice(index + 1).some((later) => later.eventType === 'OPT_OUT_TMS_SUCCEEDED');
        }) && (
          <div className="alert alert-warn">
            TMS opt-out write failed. This customer stays suppressed locally. The same idempotency key is queued for retry.
          </div>
        )}

        <div className="detail-meta-grid">
          <div className="detail-meta-card">
            <div className="detail-meta-k">NDR Reason</div>
            <div className="detail-meta-v">{shipment.reasonCode}</div>
          </div>
          <div className="detail-meta-card">
            <div className="detail-meta-k">TMS Status</div>
            <div className="detail-meta-v">{shipment.tmsStatus ?? '—'}</div>
          </div>
          <div className="detail-meta-card">
            <div className="detail-meta-k">Language</div>
            <div className="detail-meta-v">{conversation.language ?? 'auto'}</div>
          </div>
          <div className="detail-meta-card">
            <div className="detail-meta-k">LLM Cost</div>
            <div className="detail-meta-v">₹{conversation.llmCostInr.toFixed(2)}</div>
          </div>
        </div>

        {conversation.outcomeAction && (
          <div className="outcome-banner">
            <div>
              <strong>Outcome:</strong> <code>{conversation.outcomeAction}</code>
              {shipment.courierRemark ? ` · Courier: ${shipment.courierRemark}` : ''}
            </div>
            {conversation.resolvedAt && (
              <span className="timeline-time">Resolved {formatTime(conversation.resolvedAt)}</span>
            )}
          </div>
        )}

        {tab === 'chat' ? (
          <div className="chat-stream">
            {messages.length === 0 ? (
              <div className="queue-empty">No messages yet for this conversation.</div>
            ) : (
              messages.map((msg) => (
                <div key={msg.id} className={`msg-row msg-row-${msg.sender}`}>
                  <div className={`msg-bubble msg-bubble-${msg.sender}`}>{msg.body}</div>
                  <div className="msg-meta">
                    {msg.sender} · {formatTime(msg.createdAt)}
                  </div>
                </div>
              ))
            )}
          </div>
        ) : (
          <div className="timeline-list">
            {timeline.length === 0 ? (
              <div className="queue-empty">No timeline events recorded for this shipment.</div>
            ) : (
              timeline.map((ev) => {
                const booked = bookingDetail(ev.metadata);
                return (
                <div key={ev.id} className="timeline-item">
                  <span className="timeline-dot" aria-hidden="true" />
                  <div className="timeline-head">
                    <span className="timeline-type">{ev.eventType}</span>
                    <span className="timeline-time">{formatTime(ev.createdAt)}</span>
                  </div>
                  <div className={`timeline-summary${ev.eventType === 'OPT_OUT_TMS_FAILED' ? ' timeline-summary-failed' : ''}`}>
                    {ev.summary}
                  </div>
                  {booked && <div className="timeline-booking">{booked}</div>}
                </div>
                );
              })
            )}
          </div>
        )}
      </div>

      <form className="composer" onSubmit={handleSubmitReply}>
        <div className="composer-row">
          <textarea
            className="reply-textarea"
            rows={2}
            placeholder={
              conversation.optedOut
                ? 'Messaging disabled (customer opted out).'
                : conversation.humanTakeover
                  ? 'Write an ops reply to the customer…'
                  : 'Write an ops reply (auto-enables human takeover and pauses AI)…'
            }
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            disabled={actionPending || conversation.optedOut}
            aria-label="Ops reply message"
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={actionPending || conversation.optedOut || replyText.trim().length === 0}
          >
            {actionPending ? 'Sending…' : 'Send reply'}
          </button>
        </div>
        <div className="composer-hint">
          {conversation.humanTakeover
            ? 'Human takeover active — automated agent messages are paused.'
            : 'Sending an ops reply automatically enables human takeover so the AI stops replying.'}
        </div>
      </form>
    </section>
  );
}
