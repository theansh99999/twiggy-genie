/**
 * Per-token rate limiting.
 *
 * A sliding window per (rule, token). Tokens are the unit because one token is one
 * user: a single client cannot exhaust the service for everyone else, and the
 * limits are visible in the response headers so a client can back off.
 *
 * In memory, like the rest of the store, so it resets on redeploy. That is fine for
 * a single free instance; a shared store would be the next step if this ran on more
 * than one.
 */

export type RuleName = 'api' | 'mcp' | 'chat';

interface Window {
  hits: number[];
}

const windows = new Map<string, Window>();

export interface RateLimitRule {
  name: RuleName;
  limit: number;
  windowMs: number;
}

/** Read from the environment each call so tests and operators can change them. */
export function rule(name: RuleName): RateLimitRule {
  const windowMs = 60_000;
  const limitFor = (envKey: string, fallback: number) => {
    const value = Number(process.env[envKey]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  switch (name) {
    case 'api':
      return { name, limit: limitFor('RATE_LIMIT_API_PER_MIN', 240), windowMs };
    case 'mcp':
      return { name, limit: limitFor('RATE_LIMIT_MCP_PER_MIN', 120), windowMs };
    case 'chat':
      return { name, limit: limitFor('RATE_LIMIT_CHAT_PER_MIN', 30), windowMs };
  }
}

/**
 * A shared window store, so the limit is one limit for the service rather than one per
 * process. Postgres implements it when DATABASE_URL is set; without it the windows stay
 * in memory, which is correct for a single instance.
 */
export interface RateStore {
  hit(key: string, now: number, windowMs: number, limit: number): Promise<{ allowed: boolean; hits: number[] }>;
}

let shared: RateStore | null = null;

export function setRateStore(next: RateStore | null): void {
  shared = next;
}

export function rateStoreKind(): 'postgres' | 'memory' {
  return shared ? 'postgres' : 'memory';
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

/** The in-process window, used when no shared store is configured. */
function memoryHit(mapKey: string, now: number, windowMs: number, limit: number): { allowed: boolean; hits: number[] } {
  const window = windows.get(mapKey) ?? { hits: [] };
  window.hits = window.hits.filter((t) => now - t < windowMs);
  const allowed = window.hits.length < limit;
  if (allowed) window.hits.push(now);
  windows.set(mapKey, window);
  return { allowed, hits: window.hits };
}

export async function consume(name: RuleName, key: string, now = Date.now()): Promise<RateLimitResult> {
  const { limit, windowMs } = rule(name);
  const mapKey = `${name}:${key}`;
  let outcome: { allowed: boolean; hits: number[] };
  if (shared) {
    try {
      outcome = await shared.hit(mapKey, now, windowMs, limit);
    } catch (error) {
      // A broken shared store must not open the door or take the service down: fall back
      // to this process's window and say so in the log.
      console.error('[ratelimit] shared store failed, using memory', error);
      outcome = memoryHit(mapKey, now, windowMs, limit);
    }
  } else {
    outcome = memoryHit(mapKey, now, windowMs, limit);
  }
  const hits = outcome.hits;
  const allowed = outcome.allowed;
  const oldest = hits[0] ?? now;
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - hits.length),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000)),
  };
}

export function resetRateLimits(): void {
  windows.clear();
}

export function rateLimitStats(): { windows: number } {
  return { windows: windows.size };
}
