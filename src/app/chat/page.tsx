'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';

export default function ChatEntryPage() {
  const router = useRouter();
  const [awb, setAwb] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!awb.trim()) return;
    setError(null);
    setLoading(true);
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ awb: awb.trim() }),
      });
      const data = (await res.json()) as { chat_url?: string; error?: string };
      if (!res.ok || !data.chat_url) {
        setError(data.error ?? 'Could not open chat for this AWB.');
        return;
      }
      router.push(data.chat_url);
    } catch {
      setError('Network error while starting chat.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#efeae2',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        padding: '1rem',
      }}
    >
      <section
        style={{
          width: '100%',
          maxWidth: '420px',
          background: '#ffffff',
          borderRadius: '14px',
          boxShadow: '0 4px 20px rgba(0,0,0,0.08)',
          overflow: 'hidden',
        }}
      >
        <header
          style={{
            background: '#075e54',
            color: '#fff',
            padding: '1rem 1.25rem',
          }}
        >
          <h1 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 600 }}>
            Dellivery Support Chat
          </h1>
          <p style={{ margin: '0.25rem 0 0', fontSize: '0.82rem', opacity: 0.9 }}>
            Resolve a failed delivery quickly in your language.
          </p>
        </header>

        <form onSubmit={onSubmit} style={{ padding: '1.25rem' }}>
          <label
            htmlFor="awb-input"
            style={{ display: 'block', fontSize: '0.85rem', fontWeight: 500, marginBottom: '0.4rem' }}
          >
            Shipment AWB (dev/ops preview)
          </label>
          <input
            id="awb-input"
            type="text"
            value={awb}
            onChange={(e) => setAwb(e.target.value)}
            placeholder="e.g. AWB123456"
            style={{
              width: '100%',
              boxSizing: 'border-box',
              padding: '0.65rem 0.75rem',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '0.95rem',
            }}
          />
          {error ? (
            <p style={{ color: '#b91c1c', fontSize: '0.82rem', margin: '0.5rem 0 0' }}>{error}</p>
          ) : null}
          <button
            type="submit"
            disabled={loading || !awb.trim()}
            style={{
              marginTop: '0.85rem',
              width: '100%',
              padding: '0.7rem',
              border: 'none',
              borderRadius: '8px',
              background: '#075e54',
              color: '#fff',
              fontSize: '0.95rem',
              fontWeight: 600,
              cursor: loading ? 'not-allowed' : 'pointer',
              opacity: loading || !awb.trim() ? 0.65 : 1,
            }}
          >
            {loading ? 'Opening chat…' : 'Open Delivery Chat'}
          </button>
          <p style={{ marginTop: '0.85rem', fontSize: '0.78rem', color: '#64748b' }}>
            Customers receive a private, signed chat link directly. Starting a chat by AWB is
            disabled in production without ops login.
          </p>
        </form>
      </section>
    </main>
  );
}
