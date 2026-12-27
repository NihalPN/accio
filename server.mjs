// Single long-running Node server for Next.js.
// Keeps the per-tenant rate limiter and background write-queue worker in one consistent process.
import crypto from 'node:crypto';
import http from 'node:http';
import next from 'next';

const port = Number(process.env.PORT ?? 3000);
const dev = process.env.NODE_ENV !== 'production';

if (!process.env.INTERNAL_TICK_SECRET) {
  process.env.INTERNAL_TICK_SECRET = crypto.randomBytes(32).toString('hex');
}

const app = next({ dev });
const handle = app.getRequestHandler();

let tickInFlight = false;

async function runTick({ recover = false, poll = false } = {}) {
  if (tickInFlight) return;
  tickInFlight = true;
  try {
    await fetch(`http://127.0.0.1:${port}/api/agent/tick`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-tick-secret': process.env.INTERNAL_TICK_SECRET,
      },
      body: JSON.stringify({ recover, poll }),
    });
  } catch (err) {
    console.warn('Background tick warning:', err instanceof Error ? err.message : String(err));
  } finally {
    tickInFlight = false;
  }
}

async function start() {
  await app.prepare();

  const server = http.createServer((req, res) => {
    handle(req, res);
  });

  server.listen(port, () => {
    console.log(`Dellivery NDR Rescue server listening on http://localhost:${port}`);

    if (process.env.DATABASE_URL) {
      // Recover any in-flight write-queue jobs shortly after boot, then poll/process periodically.
      let tickCount = 0;
      const pollEveryTicks = Math.max(1, Number(process.env.POLL_EVERY_TICKS ?? '6'));

      const startupTimer = setTimeout(() => {
        void runTick({ recover: true, poll: true });
      }, 2000);
      startupTimer.unref?.();

      const interval = setInterval(() => {
        tickCount += 1;
        void runTick({ recover: false, poll: tickCount % pollEveryTicks === 0 });
      }, Number(process.env.AGENT_TICK_INTERVAL_MS ?? '10000'));
      interval.unref?.();
    }
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
