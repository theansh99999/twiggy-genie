/**
 * The "why" surface.
 *
 * Every search already decides which dishes to drop: the diet, the allergen list, the
 * budget and the delivery time. This module keeps that decision per user so the answer
 * can say it out loud and GET /api/why can return it as data.
 *
 * In memory like the rest of the store. It is a read-only explanation of the last search,
 * not state the app depends on, so losing it on a restart costs nothing.
 */

export type WhyKind = 'diet' | 'allergen' | 'budget' | 'eta' | 'closed' | 'spice' | 'query';

export interface WhyReason {
  kind: WhyKind;
  /** The value that did the excluding: "veg", "peanut", "300", "30". */
  value: string;
  count: number;
  /** One dish that was dropped for this reason, so the answer can point at a real item. */
  example: string;
}

export interface WhyRecord {
  at: string;
  city: string;
  /** Restaurants that survived the filters and were returned. */
  kept: number;
  /** Dishes looked at, so a count can be read as "8 of 640". */
  considered: number;
  reasons: WhyReason[];
  /** One line, the same words the chat answer shows. */
  summary: string;
}

const byUser = new Map<string, WhyRecord>();

export function bumpReason(reasons: WhyReason[], kind: WhyKind, value: string, example: string): void {
  const found = reasons.find((r) => r.kind === kind && r.value === value);
  if (found) found.count += 1;
  else reasons.push({ kind, value, count: 1, example });
}

function describe(reason: WhyReason): string {
  switch (reason.kind) {
    case 'diet':
      return `${reason.count} not ${reason.value}`;
    case 'allergen':
      return `${reason.count} with ${reason.value}`;
    case 'budget':
      return `${reason.count} over ₹${reason.value}`;
    case 'eta':
      return `${reason.count} slower than ${reason.value} min`;
    case 'closed':
      return `${reason.count} closed right now`;
    case 'spice':
      return `${reason.count} milder than you asked`;
    case 'query':
      return `${reason.count} not matching what you asked for`;
  }
}

/** Safety first, then money and time: "80 not veg, 79 with peanut, 24 over ₹300". */
const PRIORITY: WhyKind[] = ['diet', 'allergen', 'budget', 'eta', 'spice', 'closed', 'query'];

export function summarizeReasons(reasons: WhyReason[]): string {
  const ordered = [...reasons]
    .sort((a, b) => PRIORITY.indexOf(a.kind) - PRIORITY.indexOf(b.kind) || b.count - a.count)
    .slice(0, 3);
  return ordered.map(describe).join(', ');
}

export function recordWhy(
  userId: string,
  input: { city: string; kept: number; considered: number; reasons: WhyReason[] },
): WhyRecord {
  const reasons = [...input.reasons].sort(
    (a, b) => PRIORITY.indexOf(a.kind) - PRIORITY.indexOf(b.kind) || b.count - a.count,
  );
  const record: WhyRecord = {
    at: new Date().toISOString(),
    city: input.city,
    kept: input.kept,
    considered: input.considered,
    reasons,
    summary: summarizeReasons(reasons),
  };
  byUser.set(userId, record);
  return record;
}

export function getWhy(userId: string): WhyRecord | null {
  return byUser.get(userId) ?? null;
}

export function resetWhy(): void {
  byUser.clear();
}
