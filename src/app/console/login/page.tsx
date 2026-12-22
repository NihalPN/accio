'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

export default function ConsoleLoginPage() {
  const router = useRouter();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch('/api/console/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(data.error ?? 'Sign-in failed');
        setLoading(false);
        return;
      }
      router.replace('/console');
      router.refresh();
    } catch {
      setError('Network error while signing in.');
      setLoading(false);
    }
  }

  return (
    <main className="login-shell">
      <div className="login-card">
        <div className="login-brand">
          <span className="login-brand-mark">DN</span>
          <div>
            <h1 className="login-title">Dellivery Ops Console</h1>
          </div>
        </div>
        <p className="login-subtitle">
          Enter the ops console password to monitor NDR conversations, review timelines, and take over chats.
        </p>

        {error && <div className="alert alert-error">{error}</div>}

        <form onSubmit={handleSubmit}>
          <label className="field-label" htmlFor="ops-password">
            Password
          </label>
          <input
            id="ops-password"
            type="password"
            className="text-input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
            autoFocus
            placeholder="Enter OPS_CONSOLE_PASSWORD"
          />
          <button
            type="submit"
            className="btn btn-primary btn-full"
            disabled={loading || password.length === 0}
          >
            {loading ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </div>
    </main>
  );
}
