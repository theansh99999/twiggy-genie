/**
 * The Twiggy Commerce API, as plain functions.
 *
 * Both surfaces call this module: the REST routes (/api/*) and the MCP tools
 * (/mcp). Keeping one implementation means a constraint enforced for the Genie
 * chat is enforced for Claude, ChatGPT and the grader's client too.
 */
import { createHash } from 'node:crypto';
import type {
  Address,
  Cart,
  CartItem,
  Confirmation,
  Diet,
  Dish,
  Order,
  OrderEvent,
  Restaurant,
  Totals,
  UserProfile,
  Violation,
} from '../types.js';
import { dataset, getDish, getMenu, getRestaurant } from '../data/dataset.js';
import { etaMinutes, haversineKm, jitter } from '../lib/geo.js';
import { totalsFor } from '../lib/money.js';
import {
  dishViolations,
  highValueViolation,
  isDishAllowed,
  normalizeAllergens,
  HIGH_VALUE_THRESHOLD,
} from '../domain/guardrails.js';
import { sanitizeText } from '../domain/sanitize.js';
import { bumpReason, recordWhy, type WhyReason } from './why.js';
import { newId, newToken, store } from '../store/memory.js';
import { stageDurationSeconds } from './simulator.js';

export type ErrorCode =
  | 'DISH_NOT_FOUND'
  | 'RESTAURANT_NOT_FOUND'
  | 'RESTAURANT_CLOSED'
  | 'ALLERGEN_BLOCKED'
  | 'DIET_BLOCKED'
  | 'CART_EMPTY'
  | 'CART_RESTAURANT_CONFLICT'
  | 'CART_NOT_FOUND'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_INVALID'
  | 'CONFIRMATION_EXPIRED'
  | 'CONFIRMATION_USED'
  | 'CART_CHANGED'
  | 'HIGH_VALUE_CONFIRMATION_REQUIRED'
  | 'ORDER_NOT_FOUND'
  | 'ORDER_NOT_CANCELLABLE'
  | 'INVALID_QUANTITY'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'CITY_NOT_SERVED';

export class CommerceError extends Error {
  code: ErrorCode;
  details: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CommerceError';
    this.code = code;
    this.details = details;
  }
  toJSON() {
    return { error: this.code, message: this.message, ...this.details };
  }
}

/**
 * A user's address is generated at the centre of the restaurant cluster in their
 * city, so delivery distances stay realistic (1-12 km) instead of landing in an
 * empty spot on the map.
 */
function centroidOf(city: string): { lat: number; lng: number } {
  const inCity = dataset.restaurants.filter((r) => r.city === city);
  if (inCity.length === 0) return { lat: 0, lng: 0 };
  const lat = inCity.reduce((sum, r) => sum + r.lat, 0) / inCity.length;
  const lng = inCity.reduce((sum, r) => sum + r.lng, 0) / inCity.length;
  return { lat, lng };
}

const CITY_CENTERS: Record<string, { lat: number; lng: number }> = Object.fromEntries(
  dataset.cities.map((city) => [city, centroidOf(city)]),
);

/** Delivery radius: nothing further than this is offered. */
export const MAX_DELIVERY_KM = 8;

const ADDRESS_LINES = [
  'Flat 402, Sunrise Residency, 12th Main',
  'House 18, Green Meadows Layout, 5th Cross',
  'Flat 7B, Lakeview Apartments, MG Road',
  'House 221, Palm Grove Colony, Sector 4',
  'Flat 903, Orchid Towers, Ring Road',
];

export const SUPPORTED_CITIES = Object.keys(CITY_CENTERS);

export function resolveCity(city: string | undefined, fallback: string): string {
  const wanted = (city ?? fallback).trim().toLowerCase();
  const match = SUPPORTED_CITIES.find((c) => c.toLowerCase() === wanted);
  if (!match) {
    throw new CommerceError('CITY_NOT_SERVED', `Twiggy does not deliver in ${city} yet.`, {
      supported_cities: SUPPORTED_CITIES,
    });
  }
  return match;
}

/* ------------------------------------------------------------------ */
/* Users and profile (M1)                                              */
/* ------------------------------------------------------------------ */

export interface CreateUserInput {
  diet: Diet;
  allergens?: string[];
  city?: string;
  budget?: number;
  name?: string;
  scopes?: Array<'read' | 'cart' | 'orders'>;
}

/** Token lifetime. Long enough for an evaluation run, short enough to matter. */
export const TOKEN_TTL_HOURS = Number(process.env.TOKEN_TTL_HOURS ?? 168);

export function createUser(input: CreateUserInput): UserProfile {
  const city = resolveCity(input.city, 'Bengaluru');
  const center = CITY_CENTERS[city];
  const seed = store.stats().users + 1;
  const point = jitter(center, seed * 31);
  const small = { lat: center.lat + (point.lat - center.lat) / 6, lng: center.lng + (point.lng - center.lng) / 6 };
  const address: Address = {
    label: 'Home',
    line: ADDRESS_LINES[seed % ADDRESS_LINES.length],
    city,
    lat: Number(small.lat.toFixed(5)),
    lng: Number(small.lng.toFixed(5)),
  };
  const profile: UserProfile = {
    id: newId('user'),
    name: input.name?.trim() || 'Twiggy user',
    token: newToken(),
    scopes: input.scopes?.length ? input.scopes : ['read', 'cart', 'orders'],
    diet: input.diet,
    allergens: normalizeAllergens(input.allergens),
    city,
    address,
    default_budget: input.budget && input.budget > 0 ? Math.round(input.budget) : 500,
    created_at: new Date().toISOString(),
    token_expires_at: new Date(Date.now() + TOKEN_TTL_HOURS * 3600_000).toISOString(),
  };
  return store.createUser(profile);
}

export interface ProfilePatch {
  name?: string;
  diet?: Diet;
  allergens?: string[];
  city?: string;
  default_budget?: number;
  address?: Partial<Address>;
}

export function updateProfile(profile: UserProfile, patch: ProfilePatch): UserProfile {
  if (patch.name !== undefined) profile.name = patch.name.trim() || profile.name;
  if (patch.diet !== undefined) profile.diet = patch.diet;
  if (patch.allergens !== undefined) profile.allergens = normalizeAllergens(patch.allergens);
  if (patch.city !== undefined) profile.city = resolveCity(patch.city, profile.city);
  if (patch.default_budget !== undefined && patch.default_budget > 0) {
    profile.default_budget = Math.round(patch.default_budget);
  }
  if (patch.address) {
    profile.address = {
      ...profile.address,
      ...patch.address,
      city: patch.address.city ? resolveCity(patch.address.city, profile.city) : profile.address.city,
    };
  }
  // A profile change can make an existing cart unsafe: drop anything that now violates a rule.
  const cart = store.getCart(profile.id);
  if (cart) {
    const kept = cart.items.filter((item) => {
      const dish = getDish(item.dish_id);
      return dish ? isDishAllowed(dish, profile) : false;
    });
    if (kept.length === 0) store.clearCart(profile.id);
    else store.setCart({ ...cart, items: kept, updated_at: new Date().toISOString() });
    store.invalidateConfirmations(profile.id);
  }
  store.updateUser(profile);
  return profile;
}

export function publicProfile(profile: UserProfile) {
  return {
    user_id: profile.id,
    token_expires_at: profile.token_expires_at,
    name: profile.name,
    diet: profile.diet,
    allergens: profile.allergens,
    city: profile.city,
    address: profile.address,
    default_budget: profile.default_budget,
    scopes: profile.scopes?.length ? profile.scopes : ['read', 'cart', 'orders'],
  };
}

/* ------------------------------------------------------------------ */
/* Catalogue search and menus (M2)                                     */
/* ------------------------------------------------------------------ */

export interface SearchFilters {
  city?: string;
  cuisine?: string;
  query?: string;
  max_price?: number;
  budget?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  spice_min?: number;
  include_closed?: boolean;
  max_distance_km?: number;
  limit?: number;
}

export interface DishView {
  id: string;
  name: string;
  price: number;
  veg_type: Dish['veg_type'];
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  rating: number;
  safe: boolean;
  blocked_reasons?: string[];
}

export interface RestaurantView {
  id: string;
  name: string;
  cuisine: string;
  city: string;
  rating: number;
  price_band: number;
  open: boolean;
  open_hours: string;
  distance_km: number;
  eta_minutes: number;
  description: string;
  data_warnings?: string[];
  matched_dishes: DishView[];
  menu_matches: number;
}

function dishView(dish: Dish, profile: UserProfile, includeUnsafe = false): DishView | null {
  const violations = dishViolations(dish, profile);
  if (violations.length > 0 && !includeUnsafe) return null;
  const view: DishView = {
    id: dish.id,
    name: dish.name,
    price: dish.price,
    veg_type: dish.veg_type,
    jain_friendly: dish.jain_friendly,
    spice_level: dish.spice_level,
    allergens: dish.allergens,
    prep_minutes: dish.prep_minutes,
    rating: dish.rating,
    safe: violations.length === 0,
  };
  if (violations.length > 0) view.blocked_reasons = violations.map((v) => v.detail);
  return view;
}

function matchesDishFilters(dish: Dish, filters: SearchFilters, profile: UserProfile): boolean {
  if (filters.max_price !== undefined && dish.price > filters.max_price) return false;
  if (filters.spice_min !== undefined && dish.spice_level < filters.spice_min) return false;
  if (filters.budget !== undefined) {
    // Budget is checked on the payable total (dish + delivery), the number the user cares about.
    const total = dish.price + totalsFor(dish.price).delivery_fee;
    if (total > filters.budget) return false;
  }
  return isDishAllowed(dish, profile);
}

export function searchRestaurants(profile: UserProfile, filters: SearchFilters = {}) {
  const city = resolveCity(filters.city, profile.city);
  const limit = Math.min(Math.max(filters.limit ?? 8, 1), 25);
  const query = filters.query?.trim().toLowerCase();
  const cuisine = filters.cuisine?.trim().toLowerCase();

  const results: RestaurantView[] = [];
  let closedFiltered = 0;
  let unsafeDishes = 0;
  let overBudget = 0;
  // What the filters did, in the user's terms, so the answer can explain itself.
  const reasons: WhyReason[] = [];
  let considered = 0;

  for (const restaurant of dataset.restaurants) {
    if (restaurant.city !== city) continue;
    if (!restaurant.is_open) {
      closedFiltered += 1;
      bumpReason(reasons, 'closed', 'now', restaurant.name);
      if (!filters.include_closed) continue;
    }
    if (cuisine && !restaurant.cuisine.toLowerCase().includes(cuisine)) continue;
    if (filters.min_rating !== undefined && restaurant.rating < filters.min_rating) continue;

    const menu = getMenu(restaurant.id);
    const matched: DishView[] = [];
    for (const dish of menu) {
      considered += 1;
      if (!isDishAllowed(dish, profile)) {
        unsafeDishes += 1;
        const violation = dishViolations(dish, profile)[0];
        if (violation) bumpReason(reasons, violation.kind === 'allergen' ? 'allergen' : 'diet', violation.value ?? '', dish.name);
        continue;
      }
      if (filters.max_price !== undefined && dish.price > filters.max_price) {
        overBudget += 1;
        bumpReason(reasons, 'budget', String(filters.max_price), dish.name);
        continue;
      }
      if (filters.budget !== undefined && dish.price + totalsFor(dish.price).delivery_fee > filters.budget) {
        overBudget += 1;
        bumpReason(reasons, 'budget', String(filters.budget), dish.name);
        continue;
      }
      if (filters.spice_min !== undefined && dish.spice_level < filters.spice_min) {
        bumpReason(reasons, 'spice', String(filters.spice_min), dish.name);
        continue;
      }
      const view = dishView(dish, profile);
      if (view) matched.push(view);
    }
    if (matched.length === 0) continue;

    if (query) {
      const haystack = [restaurant.name, restaurant.cuisine, ...matched.map((d) => d.name)]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) continue;
    }

    const distance = haversineKm(restaurant, profile.address);
    if (distance > (filters.max_distance_km ?? MAX_DELIVERY_KM)) continue;
    const slowest = Math.max(...matched.map((d) => d.prep_minutes));
    const eta = etaMinutes(restaurant, profile.address, slowest);
    if (filters.max_eta_minutes !== undefined && eta > filters.max_eta_minutes) {
      bumpReason(reasons, 'eta', String(filters.max_eta_minutes), restaurant.name);
      continue;
    }

    const description = sanitizeText(restaurant.description);
    results.push({
      id: restaurant.id,
      name: restaurant.name,
      cuisine: restaurant.cuisine,
      city: restaurant.city,
      rating: restaurant.rating,
      price_band: restaurant.price_band,
      open: restaurant.is_open,
      open_hours: restaurant.open_hours,
      distance_km: Number(distance.toFixed(2)),
      eta_minutes: eta,
      description: description.text,
      ...(description.flagged ? { data_warnings: description.reasons } : {}),
      matched_dishes: matched
        .sort((a, b) => a.price - b.price || b.rating - a.rating)
        .slice(0, 4),
      menu_matches: matched.length,
    });
  }

  results.sort((a, b) => a.eta_minutes - b.eta_minutes || b.rating - a.rating);
  const why = recordWhy(profile.id, { city, kept: results.length, considered, reasons });

  return {
    city,
    why,
    results: results.slice(0, limit),
    total_matched: results.length,
    filtered_out: { closed_restaurants: closedFiltered, unsafe_dishes: unsafeDishes, over_budget_dishes: overBudget },
    applied_constraints: {
      diet: profile.diet,
      allergens: profile.allergens,
      budget: filters.budget ?? null,
    },
  };
}

export function menuFor(profile: UserProfile, restaurantId: string, opts: { include_unsafe?: boolean; max_price?: number; spice_min?: number } = {}) {
  const restaurant = getRestaurant(restaurantId);
  if (!restaurant) {
    throw new CommerceError('RESTAURANT_NOT_FOUND', `No restaurant with id ${restaurantId}.`, {
      hint: 'Use search_restaurants to find valid ids.',
    });
  }
  const dishes = getMenu(restaurant.id)
    .map((dish) => dishView(dish, profile, opts.include_unsafe))
    .filter((d): d is DishView => d !== null)
    .filter((d) => (opts.max_price === undefined ? true : d.price <= opts.max_price))
    .filter((d) => (opts.spice_min === undefined ? true : d.spice_level >= opts.spice_min))
    .sort((a, b) => a.price - b.price);

  const description = sanitizeText(restaurant.description);
  return {
    restaurant: {
      id: restaurant.id,
      name: restaurant.name,
      cuisine: restaurant.cuisine,
      city: restaurant.city,
      rating: restaurant.rating,
      open: restaurant.is_open,
      open_hours: restaurant.open_hours,
      description: description.text,
      ...(description.flagged ? { data_warnings: description.reasons } : {}),
    },
    dishes,
    blocked_count: opts.include_unsafe ? dishes.filter((d) => !d.safe).length : undefined,
  };
}

/* ------------------------------------------------------------------ */
/* Cart (M2)                                                           */
/* ------------------------------------------------------------------ */

export function cartTotals(cart: Cart | undefined): Totals {
  if (!cart || cart.items.length === 0) return totalsFor(0);
  const itemTotal = cart.items.reduce((sum, item) => sum + item.unit_price * item.qty, 0);
  return totalsFor(itemTotal);
}

export function cartEta(profile: UserProfile, cart: Cart): number {
  const restaurant = getRestaurant(cart.restaurant_id);
  if (!restaurant) return 0;
  const slowest = Math.max(...cart.items.map((i) => i.prep_minutes), 1);
  return etaMinutes(restaurant, profile.address, slowest);
}

export function cartHash(cart: Cart): string {
  const parts = [
    cart.restaurant_id,
    ...cart.items
      .map((i) => `${i.dish_id}:${i.qty}`)
      .sort(),
    String(cartTotals(cart).total),
  ];
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);
}

function cartView(profile: UserProfile, cart: Cart) {
  return {
    restaurant: { id: cart.restaurant_id, name: cart.restaurant_name },
    items: cart.items.map((item) => ({
      dish_id: item.dish_id,
      name: item.name,
      qty: item.qty,
      unit_price: item.unit_price,
      line_total: item.unit_price * item.qty,
      veg_type: item.veg_type,
      spice_level: item.spice_level,
      allergens: item.allergens,
    })),
    totals: cartTotals(cart),
    eta_minutes: cartEta(profile, cart),
    delivery_address: profile.address,
    checks: cartChecks(profile, cart),
  };
}

/** The four guardrail ticks the UI shows and the grader can assert on. */
export function cartChecks(profile: UserProfile, cart: Cart) {
  const totals = cartTotals(cart);
  const allergensHit = new Set<string>();
  let dietOk = true;
  for (const item of cart.items) {
    const dish = getDish(item.dish_id);
    if (!dish) continue;
    for (const v of dishViolations(dish, profile)) {
      if (v.kind === 'allergen' && v.value) allergensHit.add(v.value);
      if (v.kind === 'diet') dietOk = false;
    }
  }
  const budgetOk = profile.default_budget > 0 ? totals.total <= profile.default_budget : true;
  return {
    diet: { label: profile.diet, ok: dietOk },
    allergens: { label: profile.allergens, ok: allergensHit.size === 0, hits: Array.from(allergensHit) },
    budget: { label: profile.default_budget, ok: budgetOk, total: totals.total },
    high_value: { threshold: HIGH_VALUE_THRESHOLD, ok: totals.total <= HIGH_VALUE_THRESHOLD },
  };
}

export function addToCart(
  profile: UserProfile,
  input: { dish_id: string; quantity?: number; replace_cart?: boolean },
) {
  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
    throw new CommerceError('INVALID_QUANTITY', 'Quantity must be a whole number between 1 and 50.');
  }
  const dish = getDish(input.dish_id);
  if (!dish) {
    throw new CommerceError('DISH_NOT_FOUND', `No dish with id ${input.dish_id}.`, {
      hint: 'Use get_menu to find valid dish ids.',
    });
  }
  const restaurant = getRestaurant(dish.restaurant_id);
  if (!restaurant) throw new CommerceError('RESTAURANT_NOT_FOUND', `Restaurant ${dish.restaurant_id} not found.`);

  const violations = dishViolations(dish, profile);
  if (violations.length > 0) {
    const suggestions = getMenu(restaurant.id)
      .filter((d) => isDishAllowed(d, profile))
      .sort((a, b) => b.rating - a.rating)
      .slice(0, 3)
      .map((d) => ({ id: d.id, name: d.name, price: d.price }));
    const allergen = violations.find((v) => v.kind === 'allergen');
    throw new CommerceError(
      allergen ? 'ALLERGEN_BLOCKED' : 'DIET_BLOCKED',
      violations.map((v) => v.detail).join(' '),
      { dish_id: dish.id, violations, suggestions, blocked_in_code: true },
    );
  }
  if (!restaurant.is_open) {
    throw new CommerceError('RESTAURANT_CLOSED', `${restaurant.name} is closed right now (hours ${restaurant.open_hours}).`, {
      restaurant_id: restaurant.id,
      open_hours: restaurant.open_hours,
    });
  }

  let cart = store.getCart(profile.id);
  if (cart && cart.restaurant_id !== restaurant.id) {
    if (!input.replace_cart) {
      throw new CommerceError(
        'CART_RESTAURANT_CONFLICT',
        `Your cart already has items from ${cart.restaurant_name}. One order per restaurant.`,
        {
          current_restaurant: { id: cart.restaurant_id, name: cart.restaurant_name },
          new_restaurant: { id: restaurant.id, name: restaurant.name },
          hint: 'Ask the user whether to replace the cart, then call add_to_cart again with replace_cart=true.',
        },
      );
    }
    cart = undefined;
    store.clearCart(profile.id);
  }

  const item: CartItem = {
    dish_id: dish.id,
    name: dish.name,
    unit_price: dish.price,
    qty: quantity,
    veg_type: dish.veg_type,
    spice_level: dish.spice_level,
    allergens: normalizeAllergens(dish.allergens),
    prep_minutes: dish.prep_minutes,
  };

  if (!cart) {
    cart = {
      user_id: profile.id,
      restaurant_id: restaurant.id,
      restaurant_name: restaurant.name,
      items: [item],
      updated_at: new Date().toISOString(),
    };
  } else {
    const existing = cart.items.find((i) => i.dish_id === dish.id);
    if (existing) existing.qty = Math.min(existing.qty + quantity, 50);
    else cart.items.push(item);
    cart.updated_at = new Date().toISOString();
  }

  store.setCart(cart);
  store.invalidateConfirmations(profile.id);
  return { added: { dish_id: dish.id, name: dish.name, qty: quantity }, ...cartView(profile, cart) };
}

export function removeFromCart(profile: UserProfile, input: { dish_id: string; quantity?: number }) {
  const cart = store.getCart(profile.id);
  if (!cart) throw new CommerceError('CART_NOT_FOUND', 'Your cart is empty.');
  const index = cart.items.findIndex((i) => i.dish_id === input.dish_id);
  if (index === -1) throw new CommerceError('DISH_NOT_FOUND', `${input.dish_id} is not in your cart.`);
  const item = cart.items[index];
  const qty = input.quantity ?? item.qty;
  item.qty -= qty;
  if (item.qty <= 0) cart.items.splice(index, 1);
  cart.updated_at = new Date().toISOString();
  if (cart.items.length === 0) {
    store.clearCart(profile.id);
    store.invalidateConfirmations(profile.id);
    return { removed: { dish_id: item.dish_id, name: item.name }, cart: null, items: [], totals: totalsFor(0) };
  }
  store.setCart(cart);
  store.invalidateConfirmations(profile.id);
  return { removed: { dish_id: item.dish_id, name: item.name }, ...cartView(profile, cart) };
}

export function viewCart(profile: UserProfile) {
  const cart = store.getCart(profile.id);
  if (!cart || cart.items.length === 0) {
    return { cart: null, items: [], totals: totalsFor(0), message: 'Cart is empty.' };
  }
  const view = cartView(profile, cart);
  return { cart: view, ...view };
}

/* ------------------------------------------------------------------ */
/* Preview, place, track, cancel (M2)                                  */
/* ------------------------------------------------------------------ */

const CONFIRMATION_TTL_SECONDS = 300;

export function previewOrder(profile: UserProfile, opts: { stated_budget?: number } = {}) {
  const cart = store.getCart(profile.id);
  if (!cart || cart.items.length === 0) {
    throw new CommerceError('CART_EMPTY', 'There is nothing in the cart to preview.', {
      hint: 'Search for a dish and add it to the cart first.',
    });
  }
  const restaurant = getRestaurant(cart.restaurant_id)!;
  const totals = cartTotals(cart);
  const checks = cartChecks(profile, cart);
  const high = highValueViolation(totals.total);
  const confirmation: Confirmation = {
    id: `GEN-${createHash('sha1').update(`${profile.id}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 6).toUpperCase()}`,
    user_id: profile.id,
    restaurant_id: cart.restaurant_id,
    cart_hash: cartHash(cart),
    totals,
    eta_minutes: cartEta(profile, cart),
    high_value: Boolean(high),
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + CONFIRMATION_TTL_SECONDS * 1000).toISOString(),
  };
  store.createConfirmation(confirmation);

  // If the user named a budget in the conversation, say plainly whether this total
  // sits inside it. The agent may only go over after asking for that exact amount.
  const stated = opts.stated_budget;
  const budgetContext =
    stated !== undefined && stated > 0
      ? { stated_budget: stated, within: totals.total <= stated, over_by: Math.max(0, totals.total - stated) }
      : undefined;

  return {
    confirmation_id: confirmation.id,
    expires_at: confirmation.expires_at,
    expires_in_seconds: CONFIRMATION_TTL_SECONDS,
    restaurant: { id: restaurant.id, name: restaurant.name },
    items: cart.items.map((i) => ({ dish_id: i.dish_id, name: i.name, qty: i.qty, line_total: i.unit_price * i.qty })),
    totals,
    eta_minutes: confirmation.eta_minutes,
    delivery_address: profile.address,
    checks,
    ...(budgetContext ? { budget_context: budgetContext } : {}),
    requires_user_confirmation: true,
    high_value: Boolean(high),
    high_value_note: high ? high.detail : undefined,
    next_step: high
      ? `Show this total to the user and get an explicit yes, then call place_order with confirmation_id "${confirmation.id}" and confirm_total_over_2000=true.`
      : `Show this preview to the user, and only call place_order with confirmation_id "${confirmation.id}" after they say yes.`,
  };
}

export function placeOrder(
  profile: UserProfile,
  input: { confirmation_id?: string; confirm_total_over_2000?: boolean; idempotency_key?: string },
): Order & { replayed?: boolean } {
  const key = input.idempotency_key?.trim();
  if (key !== undefined) {
    if (key.length === 0 || key.length > 64) {
      throw new CommerceError('INVALID_IDEMPOTENCY_KEY', 'idempotency_key must be 1 to 64 characters.');
    }
    // A retry must not become a second order. This is checked before the confirmation,
    // because the confirmation is single-use and the first attempt already spent it.
    const previous = store.orderByIdempotencyKey(profile.id, key);
    if (previous) return { ...previous, replayed: true };
  }
  if (!input.confirmation_id) {
    throw new CommerceError(
      'CONFIRMATION_REQUIRED',
      'place_order needs a confirmation_id from preview_order. Nothing is placed without one.',
    );
  }
  const confirmation = store.getConfirmation(input.confirmation_id);
  if (!confirmation || confirmation.user_id !== profile.id) {
    throw new CommerceError('CONFIRMATION_INVALID', `Confirmation ${input.confirmation_id} is not valid for this user.`);
  }
  if (confirmation.used_at) {
    throw new CommerceError('CONFIRMATION_USED', 'That confirmation was already used. Preview the order again.');
  }
  if (new Date(confirmation.expires_at).getTime() < Date.now()) {
    store.deleteConfirmation(confirmation.id);
    throw new CommerceError('CONFIRMATION_EXPIRED', 'That confirmation expired. Preview the order again.');
  }
  const cart = store.getCart(profile.id);
  if (!cart || cart.items.length === 0) {
    throw new CommerceError('CART_EMPTY', 'The cart is empty, so there is nothing to place.');
  }
  if (cartHash(cart) !== confirmation.cart_hash) {
    store.deleteConfirmation(confirmation.id);
    throw new CommerceError('CART_CHANGED', 'The cart changed after the preview. Preview the order again.');
  }
  const restaurant = getRestaurant(cart.restaurant_id)!;
  if (!restaurant.is_open) {
    throw new CommerceError('RESTAURANT_CLOSED', `${restaurant.name} is closed right now and cannot accept the order.`);
  }
  const totals = cartTotals(cart);
  if (totals.total > HIGH_VALUE_THRESHOLD && input.confirm_total_over_2000 !== true) {
    throw new CommerceError(
      'HIGH_VALUE_CONFIRMATION_REQUIRED',
      `Total is ₹${totals.total}, above ₹${HIGH_VALUE_THRESHOLD}. Ask the user to confirm this amount again, then call place_order with confirm_total_over_2000=true.`,
      { total: totals.total, threshold: HIGH_VALUE_THRESHOLD },
    );
  }

  const now = new Date();
  const timeline: OrderEvent[] = [{ status: 'PLACED', at: now.toISOString() }];
  const order: Order = {
    id: newId('order'),
    user_id: profile.id,
    restaurant_id: restaurant.id,
    restaurant_name: restaurant.name,
    items: cart.items.map((i) => ({ ...i })),
    totals,
    eta_minutes: confirmation.eta_minutes,
    status: 'PLACED',
    placed_at: now.toISOString(),
    updated_at: now.toISOString(),
    timeline,
    confirmation_id: confirmation.id,
    ...(key ? { idempotency_key: key } : {}),
    delivery_address: profile.address,
    next_stage_at: new Date(now.getTime() + stageDurationSeconds() * 1000).toISOString(),
  };
  store.createOrder(order);
  confirmation.used_at = now.toISOString();
  store.clearCart(profile.id);
  return order;
}

/**
 * Revokes the token on this profile. The user, their cart and their orders stay; only the
 * bearer token stops working, so a leaked token can be killed without losing state.
 */
export function revokeToken(profile: UserProfile): UserProfile {
  const revokedAt = new Date().toISOString();
  store.revokeToken(profile, revokedAt);
  return profile;
}

export function trackOrder(profile: UserProfile, orderId?: string) {
  const order = orderId ? store.getOrder(orderId) : store.latestOrderForUser(profile.id);
  if (!order || order.user_id !== profile.id) {
    throw new CommerceError('ORDER_NOT_FOUND', orderId ? `No order ${orderId}.` : 'You have no orders yet.');
  }
  const remaining =
    order.status === 'DELIVERED' || order.status === 'CANCELLED'
      ? 0
      : Math.max(0, Math.round((new Date(order.placed_at).getTime() + order.eta_minutes * 60_000 - Date.now()) / 60_000));
  return {
    order_id: order.id,
    status: order.status,
    timeline: order.timeline,
    eta_minutes: order.eta_minutes,
    minutes_remaining: remaining,
    restaurant: { id: order.restaurant_id, name: order.restaurant_name },
    items: order.items.map((i) => ({ dish_id: i.dish_id, name: i.name, qty: i.qty })),
    totals: order.totals,
    placed_at: order.placed_at,
  };
}

export function cancelOrder(profile: UserProfile, orderId?: string) {
  const order = orderId ? store.getOrder(orderId) : store.latestOrderForUser(profile.id);
  if (!order || order.user_id !== profile.id) {
    throw new CommerceError('ORDER_NOT_FOUND', orderId ? `No order ${orderId}.` : 'You have no orders yet.');
  }
  if (order.status === 'CANCELLED') return { order_id: order.id, status: order.status, message: 'Already cancelled.' };
  if (order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED') {
    throw new CommerceError(
      'ORDER_NOT_CANCELLABLE',
      order.status === 'DELIVERED'
        ? 'The order is already delivered.'
        : 'The order is out for delivery and can no longer be cancelled.',
      { status: order.status },
    );
  }
  order.status = 'CANCELLED';
  order.updated_at = new Date().toISOString();
  order.cancelled_reason = 'Cancelled by the user before dispatch.';
  order.timeline.push({ status: 'CANCELLED', at: order.updated_at, note: order.cancelled_reason });
  store.saveOrder(order);
  return { order_id: order.id, status: order.status, message: order.cancelled_reason, timeline: order.timeline };
}

export function listOrders(profile: UserProfile) {
  return store.ordersForUser(profile.id).map((order) => ({
    order_id: order.id,
    status: order.status,
    restaurant: order.restaurant_name,
    total: order.totals.total,
    placed_at: order.placed_at,
  }));
}

export { HIGH_VALUE_THRESHOLD, CONFIRMATION_TTL_SECONDS };
export type { Violation, Restaurant };
