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

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export function consume(name: RuleName, key: string, now = Date.now()): RateLimitResult {
  const { limit, windowMs } = rule(name);
  const mapKey = `${name}:${key}`;
  const window = windows.get(mapKey) ?? { hits: [] };
  window.hits = window.hits.filter((t) => now - t < windowMs);
  const allowed = window.hits.length < limit;
  if (allowed) window.hits.push(now);
  windows.set(mapKey, window);

  const oldest = window.hits[0] ?? now;
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - window.hits.length),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((windowMs - (now - oldest)) / 1000)),
  };
}

export function resetRateLimits(): void {
  windows.clear();
}

export function rateLimitStats(): { windows: number } {
  return { windows: windows.size };
}
