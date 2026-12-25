/**
 * Write-behind persistence.
 *
 * The store stays in memory for reads, so nothing in the app changes shape. Every
 * mutation is recorded here and written to the sink (Postgres when DATABASE_URL is
 * set) in order, in the background. On boot, the rows are loaded back into memory.
 *
 * The honest limit: a crash between a mutation and its write loses that moment, and
 * the queue is per process. For one instance serving a demo that is the right trade,
 * and it is stated in ARCHITECTURE.md rather than hidden. Moving to a database-first
 * store would make writes synchronous with the request.
 */

export type EntityKind = 'user' | 'cart' | 'order' | 'confirmation';

export interface Sink {
  upsert(kind: EntityKind, id: string, body: unknown): Promise<void>;
  remove(kind: EntityKind, id: string): Promise<void>;
}

interface Job {
  op: 'upsert' | 'remove';
  kind: EntityKind;
  id: string;
  body?: unknown;
  attempts: number;
}

let sink: Sink | null = null;
let queue: Job[] = [];
let draining = false;
let written = 0;
let failed = 0;

export function setSink(next: Sink | null): void {
  sink = next;
  queue = [];
}

export function persistenceEnabled(): boolean {
  return sink !== null;
}

export function record(kind: EntityKind, id: string, body: unknown): void {
  if (!sink) return;
  queue.push({ op: 'upsert', kind, id, body, attempts: 0 });
  void drain();
}

export function forget(kind: EntityKind, id: string): void {
  if (!sink) return;
  queue.push({ op: 'remove', kind, id, attempts: 0 });
  void drain();
}

/** Drains the queue in order. Safe to call concurrently; only one drain runs. */
export async function drain(): Promise<void> {
  if (draining || !sink) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const job = queue[0];
      try {
        if (job.op === 'upsert') await sink.upsert(job.kind, job.id, job.body);
        else await sink.remove(job.kind, job.id);
        queue.shift();
        written += 1;
      } catch (error) {
        job.attempts += 1;
        if (job.attempts >= 3) {
          // Give up on this write rather than blocking every later one behind it.
          console.error('[persistence] write failed after 3 attempts', { kind: job.kind, id: job.id, error });
          queue.shift();
          failed += 1;
        } else {
          await new Promise((resolve) => setTimeout(resolve, 200 * job.attempts));
        }
      }
    }
  } finally {
    draining = false;
  }
}

/** Waits for everything queued so far to be written. Used by tests and shutdown. */
export async function flush(): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (draining) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      continue;
    }
    if (queue.length === 0) return;
    await drain();
  }
  throw new Error(`persistence flush timed out with ${queue.length} writes pending`);
}

export function persistenceStats(): { enabled: boolean; pending: number; written: number; failed: number } {
  return { enabled: sink !== null, pending: queue.length, written, failed };
}

export function resetPersistenceForTests(): void {
  sink = null;
  queue = [];
  written = 0;
  failed = 0;
}
