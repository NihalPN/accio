'use client';

import type { ConsoleConversationSummary } from '@/app/console/types';

export interface ConsoleFilters {
  state: string;
  reasonCode: string;
  language: string;
  humanTakeover: string;
  awb: string;
}

interface ConversationListProps {
  conversations: ConsoleConversationSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  filters: ConsoleFilters;
  onChangeFilters: (next: ConsoleFilters) => void;
  loading: boolean;
}

const STATE_LABELS: Record<string, string> = {
  active: 'Active',
  awaiting_confirmation: 'Awaiting confirm',
  human_takeover: 'Takeover',
  resolved: 'Resolved',
  closed: 'Closed',
  handed_to_ops: 'Handed to ops',
};

const REASON_LABELS: Record<string, string> = {
  CUSTOMER_NOT_REACHABLE: 'Unreachable',
  ADDRESS_ISSUE: 'Address issue',
  CUSTOMER_REFUSED: 'Refused',
  FUTURE_DELIVERY_REQUESTED: 'Future date',
  COD_NOT_READY: 'COD not ready',
};

function formatRelative(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.max(0, Math.round(diffMs / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

export function ConversationList({
  conversations,
  selectedId,
  onSelect,
  filters,
  onChangeFilters,
  loading,
}: ConversationListProps) {
  function update(patch: Partial<ConsoleFilters>) {
    onChangeFilters({ ...filters, ...patch });
  }

  return (
    <aside className="panel" aria-label="NDR conversation queue">
      <div className="filters-bar">
        <input
          type="search"
          className="text-input"
          placeholder="Search AWB (e.g. DLVSAMPLE100000)…"
          value={filters.awb}
          onChange={(e) => update({ awb: e.target.value })}
          aria-label="Filter by AWB"
        />

        <div className="filters-row">
          <select
            className="select-input"
            value={filters.state}
            onChange={(e) => update({ state: e.target.value })}
            aria-label="Filter by state"
          >
            <option value="">All states</option>
            <option value="active">Active</option>
            <option value="awaiting_confirmation">Awaiting confirmation</option>
            <option value="human_takeover">Human takeover</option>
            <option value="handed_to_ops">Handed to ops</option>
            <option value="resolved">Resolved</option>
            <option value="closed">Closed</option>
          </select>

          <select
            className="select-input"
            value={filters.reasonCode}
            onChange={(e) => update({ reasonCode: e.target.value })}
            aria-label="Filter by reason code"
          >
            <option value="">All reasons</option>
            <option value="CUSTOMER_NOT_REACHABLE">Unreachable</option>
            <option value="ADDRESS_ISSUE">Address issue</option>
            <option value="CUSTOMER_REFUSED">Refused</option>
            <option value="FUTURE_DELIVERY_REQUESTED">Future delivery</option>
            <option value="COD_NOT_READY">COD not ready</option>
          </select>
        </div>

        <div className="filters-row">
          <select
            className="select-input"
            value={filters.language}
            onChange={(e) => update({ language: e.target.value })}
            aria-label="Filter by language"
          >
            <option value="">All languages</option>
            <option value="en">English (en)</option>
            <option value="hinglish">Hinglish</option>
            <option value="hi">Hindi (hi)</option>
            <option value="ta">Tamil (ta)</option>
          </select>

          <select
            className="select-input"
            value={filters.humanTakeover}
            onChange={(e) => update({ humanTakeover: e.target.value })}
            aria-label="Filter by takeover status"
          >
            <option value="">AI &amp; Human</option>
            <option value="true">Human takeover only</option>
            <option value="false">Automated only</option>
          </select>
        </div>
      </div>

      <div className="queue-count">
        <span>
          {loading ? 'Refreshing…' : `${conversations.length} conversation${conversations.length === 1 ? '' : 's'}`}
        </span>
        {(filters.state || filters.reasonCode || filters.language || filters.humanTakeover || filters.awb) && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() =>
              onChangeFilters({ state: '', reasonCode: '', language: '', humanTakeover: '', awb: '' })
            }
          >
            Clear filters
          </button>
        )}
      </div>

      <div className="queue-list" role="list">
        {conversations.length === 0 ? (
          <div className="queue-empty">
            {loading ? 'Loading conversations…' : 'No conversations match the current filters.'}
          </div>
        ) : (
          conversations.map((conv) => {
            const active = conv.id === selectedId;
            return (
              <button
                key={conv.id}
                type="button"
                role="listitem"
                className={`queue-item ${active ? 'queue-item-active' : ''}`}
                onClick={() => onSelect(conv.id)}
              >
                <div className="queue-item-top">
                  <span className="awb-code">{conv.awb}</span>
                  <span className="queue-time">{formatRelative(conv.updatedAt)}</span>
                </div>

                <div className="queue-meta">
                  <span className={`badge badge-${conv.state}`}>
                    {STATE_LABELS[conv.state] ?? conv.state}
                  </span>
                  {conv.optedOut && <span className="badge badge-stop">STOP</span>}
                  <span className="badge badge-neutral">
                    {REASON_LABELS[conv.reasonCode] ?? conv.reasonCode}
                  </span>
                  {conv.language && <span className="badge badge-neutral">{conv.language}</span>}
                  {conv.outcomeAction && (
                    <span className="badge badge-neutral">{conv.outcomeAction}</span>
                  )}
                </div>

                <div className="queue-meta">
                  <span>{conv.brand ?? 'Brand'}</span>
                  <span>·</span>
                  <span>{conv.city ?? '—'}</span>
                  <span>·</span>
                  <span>₹{conv.llmCostInr.toFixed(2)}</span>
                </div>

                {conv.lastMessagePreview && (
                  <div className="queue-preview">
                    {conv.lastMessageSender ? `${conv.lastMessageSender}: ` : ''}
                    {conv.lastMessagePreview}
                  </div>
                )}
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
