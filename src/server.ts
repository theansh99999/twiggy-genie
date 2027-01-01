/**
 * Twiggy Genie server: one process serving
 *   /api/*   the Twiggy Commerce API
 *   /mcp     the remote MCP server (Streamable HTTP)
 *   /        the Genie web app
 */
import express from 'express';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { apiRouter } from './routes/api.js';
import { mcpRouter } from './mcp/http.js';
import { startSimulator } from './services/simulator.js';
import { store } from './store/memory.js';
import { flush, setSink } from './store/persistence.js';
import { setReader } from './store/reads.js';
import { setRateStore } from './services/ratelimit.js';
import { markBoot, markSelfPing } from './store/boot.js';

export function createApp() {
const app = express();
app.use(express.json({ limit: '1mb' }));

// The MCP and API are called from other origins (Claude, ChatGPT, the grader), so keep CORS open.
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Twiggy-Token, Mcp-Session-Id, MCP-Protocol-Version, Accept');
  res.header('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

app.use('/api', apiRouter());
app.use('/mcp', mcpRouter());

// The Genie web app: plain HTML/CSS/JS, served by the same service.
const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'web');
app.use(express.static(webDir, { index: 'index.html', extensions: ['html'] }));

return app;
}

const app = createApp();

/**
 * Restores carts, orders and users from Postgres when DATABASE_URL is set, then
 * starts listening. A database that is unreachable is logged and the app carries on
 * in memory: a broken database must not take the live link down.
 */
export async function restoreState(): Promise<{ driver: 'postgres' | 'memory'; rows?: number; error?: string }> {
  const url = process.env.DATABASE_URL;
  if (!url) return { driver: 'memory' };
  try {
    const { connectPostgres, poolFromUrl } = await import('./store/postgres.js');
    const pool = await poolFromUrl(url);
    const sink = await connectPostgres(pool);
    const rows = await sink.hydrate();
    store.hydrate(rows);
    setSink(sink);
    // Reads come from the same connection: memory is a cache in front of Postgres.
    setReader(sink);
    // One limit for the service: the windows live in Postgres, not in this process.
    const { postgresRateStore } = await import('./store/ratelimit-store.js');
    setRateStore(await postgresRateStore(pool));
    console.log(`[twiggy-genie] restored ${rows.length} rows from Postgres`);
    return { driver: 'postgres', rows: rows.length };
  } catch (error) {
    console.error('[twiggy-genie] Postgres unavailable, continuing in memory', error);
    return { driver: 'memory', error: (error as Error).message };
  }
}

// Only listen when this file is the entry point, so tests can import createApp().
const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  const port = Number(process.env.PORT ?? 3000);
  // Bind the port BEFORE touching the database. A free instance is spun down when idle,
  // and the request that wakes it lands while the process is starting: if we wait for
  // Postgres first, the port is closed for those seconds and Render's proxy answers 502.
  // Listening first means a waking request gets a real response, and the restore finishes
  // behind it. Reads go to Postgres per request anyway (store/reads.ts), so serving while
  // the restore is still running is correct, just colder.
  const server = app.listen(port, () => {
    console.log(`[twiggy-genie] listening on :${port} (restore in background)`);
  });
  startSimulator();
  void restoreState().then((restored) => {
    markBoot(restored.driver, restored.rows ?? 0);
    console.log(`[twiggy-genie] state: ${restored.driver}${restored.rows ? `, ${restored.rows} rows` : ''}`);
  });

  // Render spins a free instance down after ~15 minutes with no traffic. Once something
  // has woken us, this keeps us awake: a request to our own public URL counts as traffic,
  // so the next visitor does not pay a cold start. It cannot help while we are asleep -
  // that first request still wakes the container - but it means one wake lasts. Five
  // minutes, not ten: Render's idle window is fifteen, and a keep-alive that lands at the
  // edge of it is no keep-alive at all.
  const publicUrl = process.env.RENDER_EXTERNAL_URL ?? process.env.PUBLIC_URL;
  if (publicUrl) {
    markSelfPing(true);
    const timer = setInterval(() => {
      fetch(`${publicUrl.replace(/\/$/, '')}/api/health`).catch(() => {
        /* a failed self-ping is not worth a log line every ten minutes */
      });
    }, 5 * 60 * 1000);
    timer.unref();
  }

  // Render sends SIGTERM on a redeploy: finish the queued writes before exiting.
  const shutdown = async (signal: string) => {
    console.log(`[twiggy-genie] ${signal} received, flushing state`);
    try {
      await flush();
    } catch (error) {
      console.error('[twiggy-genie] flush on shutdown failed', error);
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

export { app };
