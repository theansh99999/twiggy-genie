/** Money helpers. All amounts are whole rupees. */

export const CURRENCY = 'INR' as const;

/**
 * Delivery fee ladder. Kept deliberately simple and fee-only (no GST line) so the
 * budget constraints in the brief ("under 300", "max_total 350") stay exact and
 * auditable end to end.
 */
export function deliveryFee(itemTotal: number): number {
  if (itemTotal <= 0) return 0;
  if (itemTotal >= 399) return 0;
  if (itemTotal >= 199) return 29;
  return 39;
}

export function totalsFor(itemTotal: number) {
  const fee = deliveryFee(itemTotal);
  return { item_total: itemTotal, delivery_fee: fee, total: itemTotal + fee, currency: CURRENCY };
}

export function rupees(amount: number): string {
  return `₹${amount}`;
}
