/**
 * Order status simulator (M2).
 *
 * Real deliveries move PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED.
 * A demo needs to watch that happen in a couple of minutes, so each stage is
 * compressed to ORDER_SIM_SECONDS_PER_STAGE (default 30s). The timeline keeps the
 * real timestamps, so the UI can show what happened and when.
 */
import type { Order } from '../types.js';
import { ORDER_FLOW } from '../types.js';
import { store } from '../store/memory.js';

/** Read at call time so tests and operators can change it without a restart. */
function stageSeconds(): number {
  const value = Number(process.env.ORDER_SIM_SECONDS_PER_STAGE ?? 30);
  return Number.isFinite(value) && value >= 0 ? value : 30;
}

function nextStage(status: Order['status']) {
  const index = ORDER_FLOW.indexOf(status);
  if (index === -1 || index === ORDER_FLOW.length - 1) return null;
  return ORDER_FLOW[index + 1];
}

/** Advances every order whose next stage is due. Called on a short interval. */
export function advanceOrders(now = new Date()): Order[] {
  const changed: Order[] = [];
  for (const order of store.allOrders()) {
    if (order.status === 'DELIVERED' || order.status === 'CANCELLED') continue;
    const due = order.next_stage_at ? new Date(order.next_stage_at).getTime() : 0;
    if (due > now.getTime()) continue;
    const next = nextStage(order.status);
    if (!next) continue;
    order.status = next;
    order.updated_at = now.toISOString();
    order.timeline.push({ status: next, at: order.updated_at });
    order.next_stage_at =
      next === 'DELIVERED' ? undefined : new Date(now.getTime() + stageSeconds() * 1000).toISOString();
    store.saveOrder(order);
    changed.push(order);
  }
  return changed;
}

let timer: NodeJS.Timeout | undefined;

export function startSimulator(intervalMs = 2000): void {
  if (timer) return;
  timer = setInterval(() => {
    try {
      advanceOrders();
    } catch (error) {
      console.error('[simulator] tick failed', error);
    }
  }, intervalMs);
  timer.unref?.();
}

export function stopSimulator(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}

export function stageDurationSeconds(): number {
  return stageSeconds();
}
