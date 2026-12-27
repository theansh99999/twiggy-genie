/**
 * Shared domain types for the Twiggy Commerce API, the MCP server and the Genie app.
 * Money is stored in whole rupees (integers) to keep totals exact.
 */

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type VegType = 'veg' | 'egg' | 'nonveg';

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

export interface Address {
  label: string;
  line: string;
  city: string;
  lat: number;
  lng: number;
}

export interface UserProfile {
  id: string;
  name: string;
  token: string;
  /** What this token may do. Absent means all of them; see services/scopes.ts. */
  scopes?: Array<'read' | 'cart' | 'orders'>;
  /** Set when the token was revoked; the token itself stops working at that moment. */
  revoked_at?: string;
  diet: Diet;
  allergens: string[];
  city: string;
  address: Address;
  default_budget: number;
  created_at: string;
  /** When this token stops working. Mint a new one with POST /api/eval/token. */
  token_expires_at: string;
}

export interface CartItem {
  dish_id: string;
  name: string;
  unit_price: number;
  qty: number;
  veg_type: VegType;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
}

export interface Cart {
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  items: CartItem[];
  updated_at: string;
}

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'PREPARING'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'CANCELLED';

export const ORDER_FLOW: OrderStatus[] = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
];

export interface OrderEvent {
  status: OrderStatus;
  at: string;
  note?: string;
}

export interface Totals {
  item_total: number;
  delivery_fee: number;
  total: number;
  currency: 'INR';
}

export interface Order {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  items: CartItem[];
  totals: Totals;
  eta_minutes: number;
  status: OrderStatus;
  placed_at: string;
  updated_at: string;
  timeline: OrderEvent[];
  confirmation_id: string;
  /** Set when the client sent an idempotency key, so a retry returns this order instead of a second one. */
  idempotency_key?: string;
  delivery_address: Address;
  cancelled_reason?: string;
  /** Internal: when the simulator should move this order to its next stage. */
  next_stage_at?: string;
}

export interface Confirmation {
  id: string;
  user_id: string;
  restaurant_id: string;
  cart_hash: string;
  totals: Totals;
  eta_minutes: number;
  high_value: boolean;
  created_at: string;
  expires_at: string;
  used_at?: string;
}

/** A guardrail finding. `kind` decides which mandatory rule (M5) was hit. */
export interface Violation {
  kind: 'allergen' | 'diet' | 'closed' | 'budget' | 'high_value';
  detail: string;
  value?: string;
}
