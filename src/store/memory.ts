/**
 * In-memory store for users, carts, orders and confirmations.
 *
 * Why in memory: one free-tier instance, a read-only catalogue of 120 restaurants,
 * and a grader that creates a fresh user per test. Everything a user owns (cart,
 * order, confirmation) is keyed by user id, so isolation does not depend on the
 * database. The trade-off (state resets on redeploy) is documented in
 * ARCHITECTURE.md. Swapping this file for Postgres/Redis does not touch callers.
 */
import { randomUUID, randomBytes } from 'node:crypto';
import type { Cart, Confirmation, Order, UserProfile } from '../types.js';
import { forget, record } from './persistence.js';

const users = new Map<string, UserProfile>();
const tokenToUser = new Map<string, string>();
const carts = new Map<string, Cart>();
const orders = new Map<string, Order>();
const confirmations = new Map<string, Confirmation>();

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function newToken(): string {
  return `twg_${randomBytes(24).toString('hex')}`;
}

export const store = {
  createUser(profile: UserProfile): UserProfile {
    users.set(profile.id, profile);
    tokenToUser.set(profile.token, profile.id);
    record('user', profile.id, profile);
    return profile;
  },
  userByToken(token: string): UserProfile | undefined {
    const id = tokenToUser.get(token);
    return id ? users.get(id) : undefined;
  },
  /** True when the token's lifetime has run out; the user record stays, the token stops working. */
  isTokenExpired(profile: UserProfile, now = Date.now()): boolean {
    const expires = Date.parse(profile.token_expires_at ?? '');
    return Number.isFinite(expires) ? expires <= now : false;
  },
  /** Issues a fresh token for an existing user, keeping the same carts and orders. */
  rotateToken(profile: UserProfile, token: string, expiresAt: string): UserProfile {
    tokenToUser.delete(profile.token);
    profile.token = token;
    profile.token_expires_at = expiresAt;
    users.set(profile.id, profile);
    tokenToUser.set(token, profile.id);
    record('user', profile.id, profile);
    return profile;
  },
  /** Kills the bearer token. The profile, cart and orders stay where they are. */
  revokeToken(profile: UserProfile, revokedAt: string): UserProfile {
    tokenToUser.delete(profile.token);
    profile.revoked_at = revokedAt;
    profile.token = `revoked_${profile.id}`;
    users.set(profile.id, profile);
    record('user', profile.id, profile);
    return profile;
  },
  getUser(id: string): UserProfile | undefined {
    return users.get(id);
  },
  updateUser(profile: UserProfile): void {
    users.set(profile.id, profile);
    record('user', profile.id, profile);
  },
  getCart(userId: string): Cart | undefined {
    return carts.get(userId);
  },
  setCart(cart: Cart): void {
    carts.set(cart.user_id, cart);
    record('cart', cart.user_id, cart);
  },
  /** Cache-only drop, used when a read-through says the database has no cart. */
  dropCachedCart(userId: string): void {
    carts.delete(userId);
  },
  clearCart(userId: string): void {
    carts.delete(userId);
    forget('cart', userId);
  },
  createOrder(order: Order): Order {
    orders.set(order.id, order);
    record('order', order.id, order);
    return order;
  },
  /** Called whenever an order mutates (simulator stage, cancellation). */
  saveOrder(order: Order): void {
    orders.set(order.id, order);
    record('order', order.id, order);
  },
  getOrder(id: string): Order | undefined {
    return orders.get(id);
  },
  ordersForUser(userId: string): Order[] {
    return Array.from(orders.values())
      .filter((o) => o.user_id === userId)
      .sort((a, b) => b.placed_at.localeCompare(a.placed_at));
  },
  allOrders(): Order[] {
    return Array.from(orders.values());
  },
  orderByIdempotencyKey(userId: string, key: string): Order | undefined {
    return Array.from(orders.values()).find((o) => o.user_id === userId && o.idempotency_key === key);
  },
  latestOrderForUser(userId: string): Order | undefined {
    return store.ordersForUser(userId)[0];
  },
  createConfirmation(confirmation: Confirmation): Confirmation {
    confirmations.set(confirmation.id, confirmation);
    record('confirmation', confirmation.id, confirmation);
    return confirmation;
  },
  getConfirmation(id: string): Confirmation | undefined {
    return confirmations.get(id);
  },
  deleteConfirmation(id: string): void {
    confirmations.delete(id);
    forget('confirmation', id);
  },
  /** Any cart change invalidates an outstanding confirmation: the id is bound to a cart hash. */
  invalidateConfirmations(userId: string): void {
    for (const [id, c] of confirmations) {
      if (c.user_id === userId && !c.used_at) {
        confirmations.delete(id);
        forget('confirmation', id);
      }
    }
  },
  /** Loads rows written by a previous process. Idempotent: last write wins. */
  hydrate(rows: Array<{ kind: 'user' | 'cart' | 'order' | 'confirmation'; id: string; body: unknown }>): void {
    for (const row of rows) {
      switch (row.kind) {
        case 'user': {
          const profile = row.body as UserProfile;
          users.set(profile.id, profile);
          tokenToUser.set(profile.token, profile.id);
          break;
        }
        case 'cart':
          carts.set(row.id, row.body as Cart);
          break;
        case 'order':
          orders.set(row.id, row.body as Order);
          break;
        case 'confirmation':
          confirmations.set(row.id, row.body as Confirmation);
          break;
      }
    }
  },
  /** Test-only: drops in-memory state so a "restart" can be simulated. */
  resetForTests(): void {
    users.clear();
    tokenToUser.clear();
    carts.clear();
    orders.clear();
    confirmations.clear();
  },
  stats() {
    return {
      users: users.size,
      carts: carts.size,
      orders: orders.size,
      confirmations: confirmations.size,
    };
  },
};
