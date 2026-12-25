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

// Only listen when this file is the entry point, so tests can import createApp().
const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  const port = Number(process.env.PORT ?? 3000);
  startSimulator();
  app.listen(port, () => {
    console.log(`[twiggy-genie] listening on :${port}`);
  });
}

export { app };
