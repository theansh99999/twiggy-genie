/**
 * REST surface for the Twiggy Commerce API.
 *
 * Everything under /api except /api/eval/token and /api/health needs a bearer
 * token. The eval token endpoint is the one the grader uses to mint a fresh user
 * (M1/M3): it returns the token that also works as the MCP bearer token.
 */
import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import {
  CommerceError,
  SUPPORTED_CITIES,
  addToCart,
  cancelOrder,
  createUser,
  listOrders,
  TOKEN_TTL_HOURS,
  menuFor,
  placeOrder,
  previewOrder,
  publicProfile,
  revokeToken,
  removeFromCart,
  searchRestaurants,
  trackOrder,
  updateProfile,
  viewCart,
} from '../services/commerce.js';
import { store, newToken } from '../store/memory.js';
import { consume, rateStoreKind, rule } from '../services/ratelimit.js';
import { persistenceStats } from '../store/persistence.js';
import { getWhy } from '../services/why.js';
import { refreshCart, refreshConfirmation, refreshOrder, refreshOrdersForUser, refreshUserByToken } from '../store/reads.js';
import { flush } from '../store/persistence.js';
import { bootState } from '../store/boot.js';
import { grantedScopes, hasScope, type TokenScope } from '../services/scopes.js';
import { Genie } from '../agent/genie.js';
import { resolvedModel } from '../agent/llm.js';
import { stageDurationSeconds } from '../services/simulator.js';
import type { UserProfile } from '../types.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: UserProfile;
    }
  }
}

export async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.header('authorization') ?? '';
  const token = header.toLowerCase().startsWith('bearer ')
    ? header.slice(7).trim()
    : (req.header('x-twiggy-token') ?? '').trim();
  if (!token) {
    res.status(401).json({ error: 'UNAUTHORIZED', message: 'Send an Authorization: Bearer <token> header.' });
    return;
  }
  // Resolved from Postgres when it is configured, so a second instance and a fresh
  // process both see the same user; memory is the fallback.
  const user = await refreshUserByToken(token);
  if (!user) {
    res.status(401).json({ error: 'UNAUTHORIZED', message: 'Unknown token. Create one with POST /api/eval/token.' });
    return;
  }
  if (store.isTokenExpired(user)) {
    res.status(401).json({
      error: 'TOKEN_EXPIRED',
      message: `That token expired at ${user.token_expires_at}. Mint a new one with POST /api/eval/token.`,
      expires_at: user.token_expires_at,
    });
    return;
  }
  const limit = await consume('api', token);
  res.setHeader('X-RateLimit-Limit', String(limit.limit));
  res.setHeader('X-RateLimit-Remaining', String(limit.remaining));
  if (!limit.allowed) {
    res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    res.status(429).json({
      error: 'RATE_LIMITED',
      message: `Too many requests. Try again in ${limit.retryAfterSeconds}s.`,
      limit: limit.limit,
      window_seconds: 60,
    });
    return;
  }
  // Token management is always allowed, so a token that lost a scope can still be rotated
  // or revoked.
  const scope = requiredScope(req.method, req.path);
  if (scope && !hasScope(user, scope)) {
    res.status(403).json({
      error: 'SCOPE_REQUIRED',
      message: `This token can ${grantedScopes(user).join(', ')} but not ${scope}. Mint a token with that scope, or use one with all three.`,
      required: scope,
      granted: grantedScopes(user),
    });
    return;
  }
  req.user = user;
  // The cart is the one piece of state almost every route touches: refresh it here so
  // a request never serves a cart that another instance has already changed.
  await refreshCart(user.id);
  next();
}

/** Which scope a route needs. Reads need `read`, cart changes `cart`, orders `orders`. */
function requiredScope(method: string, path: string): TokenScope | null {
  if (path.startsWith('/token/')) return null;
  if (path === '/me' && method !== 'GET') return null;
  if (method === 'GET') return 'read';
  if (path.startsWith('/cart')) return 'cart';
  if (path.startsWith('/orders')) return 'orders';
  return null;
}

const dietSchema = z.enum(['veg', 'jain', 'eggetarian', 'nonveg']);

const tokenRequestSchema = z.object({
  diet: dietSchema.default('veg'),
  allergens: z.array(z.string()).default([]),
  city: z.string().default('Bengaluru'),
  budget: z.number().positive().max(100000).default(500),
  name: z.string().optional(),
  // Narrow a token on purpose: ["read"] for a viewer, ["read","cart"] to build carts but
  // never place an order. Omitted means all three.
  scopes: z.array(z.enum(['read', 'cart', 'orders'])).optional(),
});

const profilePatchSchema = z.object({
  name: z.string().optional(),
  diet: dietSchema.optional(),
  allergens: z.array(z.string()).optional(),
  city: z.string().optional(),
  default_budget: z.number().positive().max(100000).optional(),
  address: z
    .object({
      label: z.string().optional(),
      line: z.string().optional(),
      city: z.string().optional(),
      lat: z.number().optional(),
      lng: z.number().optional(),
    })
    .optional(),
});

function numberParam(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export function apiRouter(): Router {
  const router = Router();

  /**
   * Durability in the request path: a mutating request answers only after its writes
   * have reached Postgres. Without this the write-behind queue could lose an
   * acknowledged cart change to a crash. A failed flush still answers, because the
   * memory state is correct and the alternative is failing a request that worked.
   */
  router.use((req, res, next) => {
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
      next();
      return;
    }
    const sendJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      void (async () => {
        try {
          await flush();
        } catch (error) {
          console.error('[api] flush before response failed', error);
        }
        sendJson(body);
      })();
      return res;
    }) as typeof res.json;
    next();
  });

  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'twiggy-genie',
      dataset: { restaurants: 120, dishes: 3000, cities: SUPPORTED_CITIES },
      store: store.stats(),
      persistence: persistenceStats(),
      simulator_seconds_per_stage: stageDurationSeconds(),
      // "pending" means the port is up and the Postgres restore is still running, which
      // is what a waking request sees for a second or two after a cold start.
      boot: bootState(),
      limits: {
        token_ttl_hours: TOKEN_TTL_HOURS,
        api_per_minute: rule('api').limit,
        mcp_per_minute: rule('mcp').limit,
        shared_store: rateStoreKind(),
        chat_per_minute: rule('chat').limit,
      },
      llm: {
        provider: process.env.LLM_PROVIDER ?? 'none',
        model: process.env.LLM_PROVIDER === 'gemini' ? resolvedModel() : null,
        key_configured: Boolean(process.env.GEMINI_API_KEY),
        // Gemini plans the parse; the rule engine stays the guardrail either way.
        planner: process.env.LLM_PROVIDER === 'gemini' && process.env.GEMINI_API_KEY ? 'rules+gemini' : 'rules',
      },
      time: new Date().toISOString(),
    });
  });

  /** M3 contract: mint a fresh user + bearer token for evaluation runs. */
  router.post('/eval/token', (req, res) => {
    const parsed = tokenRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'INVALID_BODY', issues: parsed.error.issues });
      return;
    }
    try {
      const user = createUser(parsed.data);
      res.status(201).json({
        token: user.token,
        user_id: user.id,
        expires_at: user.token_expires_at,
        profile: publicProfile(user),
        mcp_url: '/mcp',
        hint: 'Use this token as the MCP bearer token and on every /api call.',
      });
    } catch (error) {
      handleError(error, res);
    }
  });

  /** Swap an expiring token for a fresh one without losing carts or orders. */
  router.post('/token/rotate', requireUser, (req, res) => {
    const fresh = newToken();
    const expiresAt = new Date(Date.now() + TOKEN_TTL_HOURS * 3600_000).toISOString();
    store.rotateToken(req.user!, fresh, expiresAt);
    res.json({ token: fresh, expires_at: expiresAt, user_id: req.user!.id });
  });

  /**
   * Kills the token that calls it. The user, cart and orders stay; the bearer token stops
   * working on both /api and /mcp immediately. Rotate first if a replacement is wanted.
   */
  router.post('/token/revoke', requireUser, (req, res) => {
    const revoked = revokeToken(req.user!);
    res.json({
      revoked: true,
      user_id: revoked.id,
      revoked_at: revoked.revoked_at,
      note: 'This token no longer works on /api or /mcp. POST /api/eval/token mints a new one.',
    });
  });

  router.get('/cities', (_req, res) => {
    res.json({ cities: SUPPORTED_CITIES });
  });

  router.get('/me', requireUser, (req, res) => {
    res.json({ profile: publicProfile(req.user!) });
  });

  // Why the last search kept what it kept and dropped what it dropped.
  router.get('/why', requireUser, (req, res) => {
    const why = getWhy(req.user!.id);
    if (!why) {
      res.status(404).json({
        error: 'NO_SEARCH_YET',
        message: 'Nothing to explain yet. Search or ask for something first, then call /api/why.',
      });
      return;
    }
    res.json({ why });
  });

  router.patch('/me', requireUser, (req, res) => {
    const parsed = profilePatchSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'INVALID_BODY', issues: parsed.error.issues });
      return;
    }
    try {
      const updated = updateProfile(req.user!, parsed.data);
      res.json({ profile: publicProfile(updated) });
    } catch (error) {
      handleError(error, res);
    }
  });

  router.get('/restaurants', requireUser, (req, res) => {
    try {
      res.json(
        searchRestaurants(req.user!, {
          city: req.query.city as string | undefined,
          cuisine: req.query.cuisine as string | undefined,
          query: (req.query.q ?? req.query.query) as string | undefined,
          max_price: numberParam(req.query.max_price),
          budget: numberParam(req.query.budget),
          min_rating: numberParam(req.query.min_rating),
          max_eta_minutes: numberParam(req.query.max_eta_minutes),
          spice_min: numberParam(req.query.spice_min),
          include_closed: req.query.include_closed === 'true',
          limit: numberParam(req.query.limit),
        }),
      );
    } catch (error) {
      handleError(error, res);
    }
  });

  router.get('/restaurants/:id/menu', requireUser, (req, res) => {
    try {
      res.json(
        menuFor(req.user!, req.params.id, {
          include_unsafe: req.query.include_unsafe === 'true',
          max_price: numberParam(req.query.max_price),
          spice_min: numberParam(req.query.spice_min),
        }),
      );
    } catch (error) {
      handleError(error, res);
    }
  });

  router.get('/cart', requireUser, (req, res) => {
    res.json(viewCart(req.user!));
  });

  router.post('/cart', requireUser, (req, res) => {
    const parsed = z
      .object({ dish_id: z.string(), quantity: z.number().int().min(1).max(50).optional(), replace_cart: z.boolean().optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'INVALID_BODY', issues: parsed.error.issues });
      return;
    }
    try {
      res.json(addToCart(req.user!, parsed.data));
    } catch (error) {
      handleError(error, res);
    }
  });

  router.delete('/cart/:dishId', requireUser, (req, res) => {
    try {
      res.json(removeFromCart(req.user!, { dish_id: req.params.dishId, quantity: numberParam(req.query.quantity) }));
    } catch (error) {
      handleError(error, res);
    }
  });

  router.post('/orders/preview', requireUser, (req, res) => {
    try {
      res.json(previewOrder(req.user!));
    } catch (error) {
      handleError(error, res);
    }
  });

  router.post('/orders', requireUser, async (req, res) => {
    const parsed = z
      .object({
        confirmation_id: z.string().optional(),
        confirm_total_over_2000: z.boolean().optional(),
        idempotency_key: z.string().optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'INVALID_BODY', issues: parsed.error.issues });
      return;
    }
    try {
      // The confirmation must be the one the database holds, not a cached copy.
      if (parsed.data.confirmation_id) await refreshConfirmation(parsed.data.confirmation_id);
      const headerKey = req.header('idempotency-key')?.trim();
      const order = placeOrder(req.user!, {
        ...parsed.data,
        idempotency_key: parsed.data.idempotency_key ?? (headerKey || undefined),
      });
      res.status(201).json({
        order_id: order.id,
        status: order.status,
        idempotent_replay: order.replayed === true,
        restaurant: { id: order.restaurant_id, name: order.restaurant_name },
        items: order.items,
        totals: order.totals,
        eta_minutes: order.eta_minutes,
        timeline: order.timeline,
        delivery_address: order.delivery_address,
      });
    } catch (error) {
      handleError(error, res);
    }
  });

  router.get('/orders', requireUser, async (req, res) => {
    await refreshOrdersForUser(req.user!.id);
    res.json({ orders: listOrders(req.user!) });
  });

  router.get('/orders/:id', requireUser, async (req, res) => {
    try {
      await refreshOrder(req.params.id);
      res.json(trackOrder(req.user!, req.params.id));
    } catch (error) {
      handleError(error, res);
    }
  });

  router.post('/orders/:id/cancel', requireUser, async (req, res) => {
    try {
      await refreshOrder(req.params.id);
      res.json(cancelOrder(req.user!, req.params.id));
    } catch (error) {
      handleError(error, res);
    }
  });

  /**
   * Chat endpoint for the web app: Server-Sent Events, one JSON event per frame.
   * The agent streams its text, its tool calls, cart updates, the preview and the
   * placed order, so the UI can show the work instead of a spinner.
   */
  router.post('/chat', requireUser, async (req, res) => {
    const chatLimit = await consume('chat', req.user!.token);
    if (!chatLimit.allowed) {
      res.setHeader('Retry-After', String(chatLimit.retryAfterSeconds));
      res.status(429).json({
        error: 'RATE_LIMITED',
        message: `Too many chat messages. Try again in ${chatLimit.retryAfterSeconds}s.`,
        limit: chatLimit.limit,
      });
      return;
    }
    const message = String(req.body?.message ?? '').slice(0, 600);
    if (!message.trim()) {
      res.status(400).json({ error: 'EMPTY_MESSAGE', message: 'Say something first.' });
      return;
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const genie = new Genie(req.user!);
    try {
      for await (const event of genie.handle(message)) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    } catch (error) {
      console.error('[chat] failed', error);
      res.write(`data: ${JSON.stringify({ type: 'text', text: 'Something went wrong on my side. Nothing was ordered.' })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  return router;
}

const STATUS_BY_CODE: Record<string, number> = {
  DISH_NOT_FOUND: 404,
  RESTAURANT_NOT_FOUND: 404,
  ORDER_NOT_FOUND: 404,
  CART_NOT_FOUND: 404,
  RESTAURANT_CLOSED: 409,
  ALLERGEN_BLOCKED: 422,
  DIET_BLOCKED: 422,
  CART_EMPTY: 409,
  CART_RESTAURANT_CONFLICT: 409,
  CART_CHANGED: 409,
  CONFIRMATION_REQUIRED: 428,
  CONFIRMATION_INVALID: 422,
  CONFIRMATION_EXPIRED: 410,
  CONFIRMATION_USED: 409,
  HIGH_VALUE_CONFIRMATION_REQUIRED: 428,
  ORDER_NOT_CANCELLABLE: 409,
  INVALID_QUANTITY: 400,
  INVALID_IDEMPOTENCY_KEY: 400,
  CITY_NOT_SERVED: 400,
};

export function handleError(error: unknown, res: Response): void {
  if (error instanceof CommerceError) {
    res.status(STATUS_BY_CODE[error.code] ?? 400).json(error.toJSON());
    return;
  }
  console.error('[api] unhandled error', error);
  res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong on our side.' });
}
