/**
 * Remote MCP server over Streamable HTTP, mounted at /mcp.
 *
 * Auth: every request carries the per-user bearer token minted by
 * POST /api/eval/token (or the Genie sign-up). The token decides which user's
 * carts and orders the tools can see, so two clients can never share a cart.
 *
 * The transport runs stateless (no session id): each POST gets a fresh server
 * bound to that user's profile. That keeps the free-tier deployment simple and
 * means a client that reconnects does not lose anything, because all state lives
 * in the commerce store, not in the MCP session.
 */
import { Router, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildMcpServer } from './tools.js';
import { store } from '../store/memory.js';
import { consume } from '../services/ratelimit.js';
import { refreshUserByToken } from '../store/reads.js';
import { grantedScopes, hasScope, type TokenScope } from '../services/scopes.js';
import { flush } from '../store/persistence.js';

function bearer(req: Request): string {
  const header = req.header('authorization') ?? '';
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim();
  return (req.header('x-twiggy-token') ?? '').trim();
}

function jsonRpcError(res: Response, status: number, code: number, message: string) {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/** Which scope each tool needs. Read-only tools are safe with `read`. */
const SCOPE_BY_TOOL: Record<string, TokenScope> = {
  search_restaurants: 'read',
  get_menu: 'read',
  view_cart: 'read',
  get_profile: 'read',
  track_order: 'read',
  add_to_cart: 'cart',
  remove_from_cart: 'cart',
  preview_order: 'orders',
  place_order: 'orders',
  cancel_order: 'orders',
};

export function mcpRouter(): Router {
  const router = Router();

  router.post('/', async (req: Request, res: Response) => {
    const token = bearer(req);
    if (!token) {
      jsonRpcError(res, 401, -32001, 'Missing bearer token. Create one with POST /api/eval/token and send it as Authorization: Bearer <token>.');
      return;
    }
    const user = await refreshUserByToken(token);
    if (!user) {
      jsonRpcError(res, 401, -32001, 'Invalid bearer token.');
      return;
    }
    if (store.isTokenExpired(user)) {
      jsonRpcError(res, 401, -32001, `Bearer token expired at ${user.token_expires_at}. Mint a new one with POST /api/eval/token.`);
      return;
    }
    // What this token may do, per tool. A token minted with only `read` cannot move a cart.
    const toolName = (req.body as { params?: { name?: string } } | undefined)?.params?.name;
    const needed = toolName ? SCOPE_BY_TOOL[toolName] : undefined;
    if (needed && !hasScope(user, needed)) {
      jsonRpcError(
        res,
        403,
        -32003,
        `This token can ${grantedScopes(user).join(', ')} but not ${needed}, which ${toolName} needs. Mint a token with that scope.`,
      );
      return;
    }

    const limit = await consume('mcp', token);
    res.setHeader('X-RateLimit-Limit', String(limit.limit));
    res.setHeader('X-RateLimit-Remaining', String(limit.remaining));
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      jsonRpcError(res, 429, -32000, `Rate limited: ${limit.limit} calls per minute per token. Retry in ${limit.retryAfterSeconds}s.`);
      return;
    }

    const server = buildMcpServer(user);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      // A tool call that changed the cart or placed an order answers only once the
      // write is in Postgres, same rule as the REST surface.
      await flush();
    } catch (error) {
      console.error('[mcp] request failed', error);
      if (!res.headersSent) jsonRpcError(res, 500, -32603, 'Internal MCP error.');
    }
  });

  // Stateless mode has no server-initiated stream and no session to delete.
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed. This MCP endpoint is stateless: POST JSON-RPC requests to /mcp.' },
      id: null,
    });
  };
  router.get('/', methodNotAllowed);
  router.delete('/', methodNotAllowed);

  return router;
}
