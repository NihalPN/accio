import Link from 'next/link';

const STEPS = [
  { title: 'Failed delivery', detail: 'Poll open NDR events from the TMS.' },
  { title: 'Chat', detail: 'Reach the customer in English, Hinglish, Hindi, or Tamil.' },
  { title: 'Confirmation', detail: 'Validate dates, slots, and pincodes, then confirm.' },
  { title: 'TMS write-back', detail: 'Post idempotently and update the shipment timeline.' },
];

export default function HomePage() {
  return (
    <main
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#f8fafc',
        color: '#0f172a',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        padding: '2rem 1rem',
      }}
    >
      <div style={{ width: '100%', maxWidth: '720px' }}>
        <div
          style={{
            display: 'inline-block',
            fontSize: '0.78rem',
            fontWeight: 600,
            letterSpacing: '0.04em',
            textTransform: 'uppercase',
            color: '#075e54',
            background: '#e6f4f1',
            padding: '0.3rem 0.65rem',
            borderRadius: '999px',
            marginBottom: '1rem',
          }}
        >
          Dellivery NDR Rescue
        </div>

        <h1
          style={{
            margin: 0,
            fontSize: '2.1rem',
            lineHeight: 1.2,
            letterSpacing: '-0.02em',
          }}
        >
          Turn failed COD deliveries into confirmed re-attempts.
        </h1>

        <p
          style={{
            margin: '0.85rem 0 1.75rem',
            fontSize: '1.05rem',
            lineHeight: 1.55,
            color: '#475569',
          }}
        >
          AI agent that reaches customers after a failed delivery, resolves the issue on a
          WhatsApp-style web chat, and writes the confirmed outcome back to the TMS.
        </p>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '2.5rem' }}>
          <Link
            href="/console"
            style={{
              display: 'inline-block',
              padding: '0.75rem 1.35rem',
              borderRadius: '8px',
              background: '#075e54',
              color: '#ffffff',
              textDecoration: 'none',
              fontWeight: 600,
              fontSize: '0.95rem',
            }}
          >
            Open Ops Console
          </Link>
          <Link
            href="/chat"
            style={{
              display: 'inline-block',
              padding: '0.75rem 1.35rem',
              borderRadius: '8px',
              background: '#ffffff',
              color: '#0f172a',
              textDecoration: 'none',
              fontWeight: 600,
              fontSize: '0.95rem',
              border: '1px solid #cbd5e1',
            }}
          >
            Customer Chat
          </Link>
        </div>

        <ol
          style={{
            listStyle: 'none',
            padding: 0,
            margin: 0,
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(155px, 1fr))',
            gap: '0.85rem',
          }}
        >
          {STEPS.map((step, index) => (
            <li
              key={step.title}
              style={{
                background: '#ffffff',
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '1rem',
              }}
            >
              <div
                style={{
                  fontSize: '0.75rem',
                  fontWeight: 700,
                  color: '#075e54',
                  marginBottom: '0.35rem',
                }}
              >
                {index + 1}. {step.title}
              </div>
              <div style={{ fontSize: '0.85rem', color: '#475569', lineHeight: 1.45 }}>
                {step.detail}
              </div>
            </li>
          ))}
        </ol>
      </div>
    </main>
  );
}
