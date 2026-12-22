import { redirect } from 'next/navigation';
import { getConfiguredConsolePassword, isConsoleAuthenticated } from '@/app/api/console/auth';
import { ConsoleApp } from '@/app/console/ConsoleApp';

export const dynamic = 'force-dynamic';

export default async function ConsolePage() {
  const configured = getConfiguredConsolePassword() !== null;
  if (!configured) {
    return (
      <main className="login-shell">
        <div className="login-card">
          <div className="login-brand">
            <span className="login-brand-mark">DN</span>
            <h1 className="login-title">Ops Console Disabled</h1>
          </div>
          <div className="alert alert-error">
            <strong>OPS_CONSOLE_PASSWORD</strong> is not set. Configure it in your environment and restart the server to enable access.
          </div>
          <p className="login-subtitle" style={{ marginBottom: 0 }}>
            Fail-closed security policy: login and API routes remain locked until a password is configured.
          </p>
        </div>
      </main>
    );
  }

  const authenticated = await isConsoleAuthenticated();
  if (!authenticated) {
    redirect('/console/login');
  }

  return <ConsoleApp />;
}
