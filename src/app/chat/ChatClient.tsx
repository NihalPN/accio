'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';

interface ChatMessage {
  id: string;
  sender: 'customer' | 'agent' | 'ops' | 'system';
  text: string;
  createdAt: string;
}

interface ConversationMeta {
  id: string;
  awb: string;
  brand: string | null;
  reasonCode: string | null;
  language: string | null;
  state: string;
  humanTakeover: boolean;
  outcomeAction: string | null;
  expectingAddress: boolean;
  city: string | null;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function ChatClient({
  conversationId,
  token,
}: {
  conversationId: string;
  token: string;
}) {
  const [conversation, setConversation] = useState<ConversationMeta | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [showAddressForm, setShowAddressForm] = useState(false);
  const [addrLine1, setAddrLine1] = useState('');
  const [addrLandmark, setAddrLandmark] = useState('');
  const [addrCity, setAddrCity] = useState('');
  const [addrPincode, setAddrPincode] = useState('');
  const endRef = useRef<HTMLDivElement | null>(null);

  const loadChat = useCallback(async () => {
    if (!token) {
      setError('This chat link is missing its security token.');
      return;
    }
    try {
      const res = await fetch(
        `/api/chat/${encodeURIComponent(conversationId)}?t=${encodeURIComponent(token)}`,
        { cache: 'no-store' },
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? 'Unable to load conversation.');
        return;
      }
      const data = (await res.json()) as {
        conversation: ConversationMeta;
        messages: ChatMessage[];
      };
      setConversation(data.conversation);
      setMessages(data.messages);
      if (data.conversation.city && !addrCity) {
        setAddrCity(data.conversation.city);
      }
      if (data.conversation.expectingAddress) {
        setShowAddressForm(true);
      }
      setError(null);
    } catch {
      setError('Connection error while loading chat.');
    }
  }, [conversationId, token, addrCity]);

  useEffect(() => {
    void loadChat();
    const timer = setInterval(() => {
      void loadChat();
    }, 4000);
    return () => clearInterval(timer);
  }, [loadChat]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  async function sendText(text: string) {
    const trimmed = text.trim();
    if (!trimmed || sending || !token) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/chat/${encodeURIComponent(conversationId)}/messages?t=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: trimmed }),
        },
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? 'Failed to send message.');
        return;
      }
      setInput('');
      await loadChat();
    } catch {
      setError('Network error while sending message.');
    } finally {
      setSending(false);
    }
  }

  async function handleAddressSubmit(e: FormEvent) {
    e.preventDefault();
    if (sending || !token) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/chat/${encodeURIComponent(conversationId)}/address?t=${encodeURIComponent(token)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            line1: addrLine1,
            landmark: addrLandmark,
            city: addrCity,
            pincode: addrPincode,
          }),
        },
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? 'Failed to submit address.');
        return;
      }
      setShowAddressForm(false);
      await loadChat();
    } catch {
      setError('Network error while submitting address.');
    } finally {
      setSending(false);
    }
  }

  const isClosed =
    conversation?.state === 'resolved' ||
    conversation?.state === 'closed' ||
    conversation?.state === 'handed_to_ops';

  return (
    <main
      style={{
        minHeight: '100vh',
        background: '#efeae2',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        fontFamily: 'system-ui, -apple-system, sans-serif',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: '520px',
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          background: '#efeae2',
          boxShadow: '0 0 24px rgba(0,0,0,0.08)',
        }}
      >
        <header
          style={{
            background: '#075e54',
            color: '#fff',
            padding: '0.85rem 1rem',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: '1rem' }}>
              {conversation?.brand ? `${conversation.brand} Delivery` : 'Dellivery Support'}
            </div>
            <div style={{ fontSize: '0.78rem', opacity: 0.9 }}>
              {conversation ? `AWB ${conversation.awb}` : 'Loading…'}
              {conversation?.language ? ` · ${conversation.language.toUpperCase()}` : ''}
            </div>
          </div>
          <span
            style={{
              fontSize: '0.72rem',
              padding: '0.2rem 0.55rem',
              borderRadius: '999px',
              background: 'rgba(255,255,255,0.2)',
              textTransform: 'capitalize',
            }}
          >
            {conversation?.humanTakeover
              ? 'Ops agent'
              : (conversation?.state ?? 'active').replace(/_/g, ' ')}
          </span>
        </header>

        {conversation?.humanTakeover ? (
          <div
            style={{
              background: '#dbeafe',
              color: '#1e3a8a',
              padding: '0.55rem 1rem',
              fontSize: '0.82rem',
              borderBottom: '1px solid #bfdbfe',
            }}
          >
            An operations specialist has joined this chat. Automated replies are paused.
          </div>
        ) : null}

        {error ? (
          <div
            style={{
              background: '#fee2e2',
              color: '#991b1b',
              padding: '0.55rem 1rem',
              fontSize: '0.82rem',
            }}
          >
            {error}
          </div>
        ) : null}

        <div
          style={{
            flex: 1,
            padding: '1rem',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.55rem',
          }}
        >
          {messages.map((m) => {
            const isCustomer = m.sender === 'customer';
            const isOps = m.sender === 'ops';
            return (
              <div
                key={m.id}
                style={{
                  alignSelf: isCustomer ? 'flex-end' : 'flex-start',
                  maxWidth: '82%',
                  background: isCustomer ? '#d9fdd3' : isOps ? '#e0f2fe' : '#ffffff',
                  color: '#111827',
                  padding: '0.55rem 0.75rem',
                  borderRadius: isCustomer ? '12px 12px 2px 12px' : '12px 12px 12px 2px',
                  boxShadow: '0 1px 1px rgba(0,0,0,0.08)',
                  fontSize: '0.92rem',
                  lineHeight: 1.4,
                }}
              >
                {isOps ? (
                  <div style={{ fontSize: '0.7rem', fontWeight: 600, color: '#0369a1', marginBottom: '0.15rem' }}>
                    Ops Team
                  </div>
                ) : null}
                <div style={{ whiteSpace: 'pre-wrap' }}>{m.text}</div>
                <div
                  style={{
                    fontSize: '0.68rem',
                    color: '#6b7280',
                    textAlign: 'right',
                    marginTop: '0.2rem',
                  }}
                >
                  {formatTime(m.createdAt)}
                </div>
              </div>
            );
          })}
          <div ref={endRef} />
        </div>

        {showAddressForm && !isClosed ? (
          <form
            onSubmit={handleAddressSubmit}
            style={{
              background: '#ffffff',
              borderTop: '1px solid #d1d5db',
              padding: '0.75rem 1rem',
              display: 'grid',
              gap: '0.45rem',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: '0.84rem' }}>
                Update Address (secure form — not sent to AI)
              </strong>
              <button
                type="button"
                onClick={() => setShowAddressForm(false)}
                style={{
                  border: 'none',
                  background: 'transparent',
                  color: '#6b7280',
                  cursor: 'pointer',
                  fontSize: '0.8rem',
                }}
              >
                Hide
              </button>
            </div>
            <input
              type="text"
              placeholder="House / Flat no, Street, Area"
              value={addrLine1}
              onChange={(e) => setAddrLine1(e.target.value)}
              required
              style={inputStyle}
            />
            <input
              type="text"
              placeholder="Landmark (e.g. near Metro station)"
              value={addrLandmark}
              onChange={(e) => setAddrLandmark(e.target.value)}
              required
              style={inputStyle}
            />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.45rem' }}>
              <input
                type="text"
                placeholder="City"
                value={addrCity}
                onChange={(e) => setAddrCity(e.target.value)}
                required
                style={inputStyle}
              />
              <input
                type="text"
                placeholder="6-digit Pincode"
                value={addrPincode}
                onChange={(e) => setAddrPincode(e.target.value)}
                required
                pattern="[1-9][0-9]{5}"
                style={inputStyle}
              />
            </div>
            <button
              type="submit"
              disabled={sending}
              style={{
                padding: '0.55rem',
                borderRadius: '8px',
                border: 'none',
                background: '#075e54',
                color: '#fff',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Submit Address
            </button>
          </form>
        ) : null}

        {!isClosed ? (
          <div
            style={{
              background: '#f0f2f5',
              padding: '0.5rem 0.75rem 0.75rem',
              borderTop: '1px solid #d1d5db',
            }}
          >
            {conversation?.state === 'awaiting_confirmation' ? (
              <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.5rem' }}>
                <button type="button" onClick={() => void sendText('Yes, correct')} style={chipStyle}>
                  Yes, confirm
                </button>
                <button type="button" onClick={() => void sendText('No, change')} style={chipStyle}>
                  Change
                </button>
              </div>
            ) : (
              <div style={{ display: 'flex', gap: '0.4rem', marginBottom: '0.5rem', flexWrap: 'wrap' }}>
                <button type="button" onClick={() => setShowAddressForm((v) => !v)} style={chipStyle}>
                  Address form
                </button>
                <button type="button" onClick={() => void sendText('STOP')} style={chipStyle}>
                  STOP
                </button>
              </div>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void sendText(input);
              }}
              style={{ display: 'flex', gap: '0.5rem' }}
            >
              <input
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Type a message…"
                disabled={sending}
                style={{
                  flex: 1,
                  padding: '0.6rem 0.85rem',
                  borderRadius: '999px',
                  border: '1px solid #cbd5e1',
                  fontSize: '0.92rem',
                  background: '#fff',
                }}
              />
              <button
                type="submit"
                disabled={sending || !input.trim()}
                style={{
                  padding: '0.6rem 1.05rem',
                  borderRadius: '999px',
                  border: 'none',
                  background: '#075e54',
                  color: '#fff',
                  fontWeight: 600,
                  cursor: sending || !input.trim() ? 'not-allowed' : 'pointer',
                  opacity: sending || !input.trim() ? 0.6 : 1,
                }}
              >
                Send
              </button>
            </form>
          </div>
        ) : null}
      </div>
    </main>
  );
}

const inputStyle = {
  padding: '0.5rem 0.65rem',
  borderRadius: '6px',
  border: '1px solid #cbd5e1',
  fontSize: '0.88rem',
  boxSizing: 'border-box' as const,
};

const chipStyle = {
  padding: '0.3rem 0.65rem',
  borderRadius: '999px',
  border: '1px solid #94a3b8',
  background: '#ffffff',
  color: '#0f172a',
  fontSize: '0.78rem',
  cursor: 'pointer',
};
