/**
 * Rate-limit windows in Postgres.
 *
 * One row per call, keyed by the (rule, token) window and the time of the call. The
 * decision is a count inside the current minute, taken after this call's own row is
 * inserted: a call is allowed only if the window still holds at most `limit` rows
 * including itself. That is exact under concurrency in the safe direction - two
 * instances racing can both be refused, but neither can be let through past the limit.
 *
 * A row-per-call table also keeps the SQL plain, which is what lets the same statements
 * run against an in-process Postgres in the tests.
 */
import type { RateStore } from '../services/ratelimit.js';
import type { Queryable } from './postgres.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS twiggy_ratelimit_hit (
  id  bigserial PRIMARY KEY,
  key text NOT NULL,
  at  bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS twiggy_ratelimit_hit_key_at ON twiggy_ratelimit_hit (key, at)`;

export async function postgresRateStore(pool: Queryable): Promise<RateStore> {
  await pool.query(SCHEMA);
  return {
    async hit(key, now, windowMs, limit) {
      const since = now - windowMs;
      await pool.query('DELETE FROM twiggy_ratelimit_hit WHERE key = $1 AND at <= $2', [key, since]);
      await pool.query('INSERT INTO twiggy_ratelimit_hit (key, at) VALUES ($1, $2)', [key, now]);
      const { rows } = await pool.query(
        'SELECT count(*)::int AS n, min(at) AS oldest FROM twiggy_ratelimit_hit WHERE key = $1 AND at > $2',
        [key, since],
      );
      const count = Number(rows[0]?.n ?? 0);
      const oldest = Number(rows[0]?.oldest ?? now);
      // The caller only needs the shape of the window: how many hits and how old the
      // oldest one is. One number repeated is enough for `remaining` and `Retry-After`.
      return { allowed: count <= limit, hits: new Array(Math.min(count, limit + 1)).fill(oldest) };
    },
  };
}
