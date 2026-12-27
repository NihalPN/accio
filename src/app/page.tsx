import Link from 'next/link';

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
      <div style={{ width: '100%', maxWidth: '520px' }}>
        <h1 style={{ margin: 0, fontSize: '1.8rem', lineHeight: 1.25 }}>
          Dellivery NDR Rescue
        </h1>
        <p style={{ margin: '0.75rem 0 1.5rem', color: '#475569', lineHeight: 1.5 }}>
          Open the ops console, or start a customer chat by AWB.
        </p>
        <nav style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem' }} aria-label="App entry">
          <Link
            href="/console"
            style={{
              display: 'inline-block',
              padding: '0.75rem 1.25rem',
              borderRadius: '8px',
              background: '#075e54',
              color: '#ffffff',
              textDecoration: 'none',
              fontWeight: 600,
            }}
          >
            Ops console
          </Link>
          <Link
            href="/chat"
            style={{
              display: 'inline-block',
              padding: '0.75rem 1.25rem',
              borderRadius: '8px',
              background: '#ffffff',
              color: '#0f172a',
              textDecoration: 'none',
              fontWeight: 600,
              border: '1px solid #cbd5e1',
            }}
          >
            Customer chat
          </Link>
        </nav>
      </div>
    </main>
  );
}
