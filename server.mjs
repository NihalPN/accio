// Single long-running Node server for Next.js.
// Keeps the per-tenant rate limiter and background write-queue worker in one consistent process.
import http from 'node:http';
import next from 'next';

const port = Number(process.env.PORT ?? 3000);
const dev = process.env.NODE_ENV !== 'production';

const app = next({ dev });
const handle = app.getRequestHandler();

async function start() {
  await app.prepare();

  // When DATABASE_URL is configured, background recovery & worker startup
  // can hook in here via WriteQueueWorker.recoverInFlightJobs().
  const server = http.createServer((req, res) => {
    handle(req, res);
  });

  server.listen(port, () => {
    console.log(`Dellivery NDR Rescue server listening on http://localhost:${port}`);
  });
}

start().catch((err) => {
  console.error('Failed to start server:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
