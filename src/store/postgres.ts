/**
 * Postgres sink for the write-behind store.
 *
 * One table, one row per entity, the entity as JSONB. That keeps the schema honest
 * and small: the app's model lives in TypeScript, and a migration to typed columns
 * can happen later without changing callers.
 */
import type { EntityKind, Sink } from './persistence.js';

export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS twiggy_state (
  kind       text,
  id         text,
  body       jsonb,
  updated_at timestamptz DEFAULT now(),
  PRIMARY KEY (kind, id)
)`;

export interface PostgresSink extends Sink {
  hydrate(): Promise<Array<{ kind: EntityKind; id: string; body: unknown }>>;
  count(): Promise<number>;
}

export async function connectPostgres(pool: Queryable): Promise<PostgresSink> {
  await pool.query(SCHEMA);

  return {
    async upsert(kind, id, body) {
      await pool.query(
        `INSERT INTO twiggy_state (kind, id, body, updated_at)
         VALUES ($1, $2, $3::jsonb, now())
         ON CONFLICT (kind, id) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
        [kind, id, JSON.stringify(body)],
      );
    },
    async remove(kind, id) {
      await pool.query('DELETE FROM twiggy_state WHERE kind = $1 AND id = $2', [kind, id]);
    },
    async hydrate() {
      const { rows } = await pool.query('SELECT kind, id, body FROM twiggy_state');
      return rows.map((row) => ({
        kind: row.kind as EntityKind,
        id: row.id as string,
        body: typeof row.body === 'string' ? JSON.parse(row.body) : row.body,
      }));
    },
    async count() {
      const { rows } = await pool.query('SELECT count(*)::int AS n FROM twiggy_state');
      return Number(rows[0]?.n ?? 0);
    },
  };
}

/** Creates a pool from a connection string. Kept separate so tests can inject one. */
export async function poolFromUrl(url: string): Promise<Queryable & { end: () => Promise<void> }> {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 4, ssl: url.includes('sslmode=require') ? { rejectUnauthorized: false } : undefined });
  return pool as unknown as Queryable & { end: () => Promise<void> };
}
