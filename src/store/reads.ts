/**
 * Read-through helpers.
 *
 * The store's interface stays synchronous, so the app code did not change shape. What
 * changed is where a request's data comes from: when Postgres is configured, every
 * request re-reads the rows it is about to serve from the database and refreshes the
 * in-process copy before answering. The in-memory maps become a cache for the work in
 * flight, not the source of truth.
 *
 * Two things this buys:
 *  - a crash cannot lose an acknowledged write, because mutating routes flush before
 *    they respond (see routes/api.ts and mcp/http.ts);
 *  - a second instance can serve any request, because it resolves the token, cart and
 *    order from the database instead of trusting its own memory.
 *
 * Reads are best-effort: a database that errors is logged and the in-memory copy is
 * used, so a database wobble degrades to the old behaviour instead of failing the
 * request. That is deliberate on a free-tier demo link.
 */
import { store } from './memory.js';
import type { Cart, Confirmation, Order, UserProfile } from '../types.js';
import type { EntityKind } from './persistence.js';
import type { PostgresSink } from './postgres.js';

let reader: PostgresSink | null = null;

export function setReader(next: PostgresSink | null): void {
  reader = next;
}

export function readsEnabled(): boolean {
  return reader !== null;
}

/** Reads are best-effort; a broken database must not fail a request. */
async function attempt<T>(work: () => Promise<T>): Promise<T | null> {
  if (!reader) return null;
  try {
    return await work();
  } catch (error) {
    console.error('[reads] Postgres read failed, using memory', error);
    return null;
  }
}

export async function refreshUserByToken(token: string): Promise<UserProfile | undefined> {
  const body = await attempt(() => reader!.readUserByToken(token));
  if (body) {
    const profile = body as UserProfile;
    store.hydrate([{ kind: 'user', id: profile.id, body: profile }]);
    return profile;
  }
  return store.userByToken(token);
}

export async function refreshCart(userId: string): Promise<Cart | undefined> {
  if (!reader) return store.getCart(userId);
  const body = await attempt(() => reader!.read('cart', userId));
  if (body) store.hydrate([{ kind: 'cart', id: userId, body: body as Cart }]);
  else store.dropCachedCart(userId);
  return store.getCart(userId);
}

export async function refreshOrder(orderId: string): Promise<Order | undefined> {
  const body = await attempt(() => reader!.read('order', orderId));
  if (body) store.hydrate([{ kind: 'order', id: orderId, body: body as Order }]);
  return store.getOrder(orderId);
}

export async function refreshConfirmation(confirmationId: string): Promise<Confirmation | undefined> {
  const body = await attempt(() => reader!.read('confirmation', confirmationId));
  if (body) store.hydrate([{ kind: 'confirmation', id: confirmationId, body: body as Confirmation }]);
  return store.getConfirmation(confirmationId);
}

/** A user's orders, read from the database so a second instance sees the same list. */
export async function refreshOrdersForUser(userId: string): Promise<Order[]> {
  const rows = await attempt(() => reader!.readKind('order'));
  if (rows) {
    const mine = (rows as Order[]).filter((order) => order.user_id === userId);
    store.hydrate(mine.map((order) => ({ kind: 'order' as EntityKind, id: order.id, body: order })));
  }
  return store.ordersForUser(userId);
}

/** Test-only: drop the reader so the next test starts without one. */
export function resetReadsForTests(): void {
  reader = null;
}
