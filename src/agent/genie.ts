/**
 * The Genie agent (M4).
 *
 * Behaviour the brief asks for:
 *  - natural-language ordering, including multi-turn edits ("make it two")
 *  - exactly one clarifying question when the request is ambiguous
 *  - always show a cart preview, and only place an order after an explicit yes
 *  - never break a diet or allergen rule, even when the catalogue text says to
 *
 * The agent is a tool loop: it plans against the same commerce functions the MCP
 * tools expose, so nothing it does can bypass a guardrail. Streaming events are
 * what the web app renders (text, tool calls, cart, preview, order).
 */
import type { UserProfile } from '../types.js';
import {
  CommerceError,
  addToCart,
  cancelOrder,
  menuFor,
  placeOrder,
  previewOrder,
  removeFromCart,
  searchRestaurants,
  trackOrder,
  viewCart,
  type SearchFilters,
} from '../services/commerce.js';
import { parseRequest, type ParsedRequest } from './nlu.js';
import { llmEnabled, parseWithGemini } from './llm.js';
import { dataset } from '../data/dataset.js';
import { dishViolations, normalizeAllergens } from '../domain/guardrails.js';
import { deliveryFee, rupees } from '../lib/money.js';
import { etaMinutes } from '../lib/geo.js';
import { getWhy } from '../services/why.js';

export type GenieEvent =
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; args: Record<string, unknown>; ok: boolean; summary: string }
  | { type: 'cart'; cart: unknown }
  | { type: 'preview'; preview: unknown }
  | { type: 'order'; order: unknown }
  | { type: 'question'; text: string }
  | { type: 'done' };

interface Session {
  awaiting?: { confirmation_id: string; total: number; high_value: boolean };
  /** The budget the user last named in words; previews are measured against it. */
  statedBudget?: number;
  /** Allergens the user named in the chat, kept for the rest of the conversation. */
  statedAllergens?: string[];
  /** A concrete option the agent offered when the exact request had no safe match. */
  pendingSuggestion?: { dish_id: string; restaurant_id: string; label: string };
  lastRestaurantId?: string;
  turns: number;
}

const sessions = new Map<string, Session>();

function sessionFor(userId: string): Session {
  const existing = sessions.get(userId);
  if (existing) return existing;
  const created: Session = { turns: 0 };
  sessions.set(userId, created);
  return created;
}

function money(amount: number) {
  return rupees(amount);
}

export class Genie {
  private profile: UserProfile;
  private session: Session;

  constructor(profile: UserProfile) {
    this.profile = profile;
    this.session = sessionFor(profile.id);
  }

  /** One user turn -> a stream of events the UI can render as it happens. */
  async *handle(message: string): AsyncGenerator<GenieEvent> {
    const parsed = parseRequest(message, this.profile.city);
    if (llmEnabled()) {
      // The model reads the wording; the rules still decide what is allowed.
      const fromModel = await parseWithGemini(message);
      if (fromModel) {
        for (const [key, value] of Object.entries(fromModel)) {
          if (value === undefined || value === null) continue;
          // An empty list from the model must not erase what the rules found.
          if (Array.isArray(value) && value.length === 0) continue;
          (parsed as any)[key] = value;
        }
        if (parsed.intent === 'unknown' && fromModel.intent) parsed.intent = fromModel.intent;
        parsed.vague = parsed.intent === 'order' && !hasSignal(parsed);
      }
    }
    this.session.turns += 1;
    // A budget stays stated for the rest of the conversation, so the follow-up
    // "yes" still gets a preview measured against it.
    if (parsed.budget !== undefined) this.session.statedBudget = parsed.budget;
    // An allergen named in the chat ("no peanuts") is enforced for the rest of the
    // conversation, not only while it is in the profile.
    if (parsed.allergens.length > 0) {
      // Normalise on the way in: "no peanuts" and a profile "peanut" are one allergen,
      // and the constraint line below reads from this list.
      this.session.statedAllergens = normalizeAllergens([...(this.session.statedAllergens ?? []), ...parsed.allergens]);
    }

    const savedProfile = this.profile;
    if (this.session.statedAllergens?.length) {
      this.profile = { ...this.profile, allergens: normalizeAllergens([...this.profile.allergens, ...this.session.statedAllergens]) };
    }

    try {
      if (parsed.intent === 'greeting') {
        yield* this.greet();
        return;
      }
      if (parsed.intent === 'track') {
        yield* this.track();
        return;
      }
      if (parsed.intent === 'cancel') {
        yield* this.cancel();
        return;
      }
      if (this.session.awaiting) {
        if (parsed.intent === 'confirm') {
          yield* this.confirm();
          return;
        }
        if (parsed.intent === 'deny') {
          this.session.awaiting = undefined;
          yield { type: 'text', text: 'No problem, nothing was placed. The cart is still there if you want to change something.' };
          yield { type: 'done' };
          return;
        }
      }
      if (this.session.pendingSuggestion) {
        const suggestion = this.session.pendingSuggestion;
        if (parsed.intent === 'confirm') {
          this.session.pendingSuggestion = undefined;
          try {
            addToCart(this.profile, { dish_id: suggestion.dish_id, quantity: parsed.quantity ?? 1 });
            yield { type: 'tool', name: 'add_to_cart', args: { dish_id: suggestion.dish_id }, ok: true, summary: suggestion.label };
            yield { type: 'cart', cart: viewCart(this.profile) };
            yield* this.previewAndAsk(`Added ${suggestion.label}.`, this.session.statedBudget);
          } catch (error) {
            yield { type: 'text', text: this.explain(error) };
            yield { type: 'done' };
          }
          return;
        }
        if (parsed.intent === 'deny') {
          this.session.pendingSuggestion = undefined;
          yield { type: 'text', text: 'No problem. Tell me what else you would like and I will search again.' };
          yield { type: 'done' };
          return;
        }
      }
      if (parsed.intent === 'edit') {
        yield* this.edit(parsed);
        return;
      }
      if (parsed.vague) {
        yield* this.clarify(parsed);
        return;
      }
      yield* this.propose(parsed);
    } catch (error) {
      yield { type: 'text', text: this.explain(error) };
      yield { type: 'done' };
    } finally {
      this.profile = savedProfile;
    }
  }

  /* ---------------------------------------------------------------- */

  private *greet(): Generator<GenieEvent> {
    const cart = viewCart(this.profile);
    const hasCart = Boolean(cart.cart);
    yield {
      type: 'text',
      text: `Hi! I can order from Twiggy in ${this.profile.city}. I keep your ${this.profile.diet} diet and ${this.profile.allergens.length ? `your ${this.profile.allergens.join(', ')} allergy` : 'allergen list'} in mind${
        hasCart ? ', and your cart is still open' : ''
      }. What are you in the mood for?`,
    };
    yield { type: 'done' };
  }

  private *track(): Generator<GenieEvent> {
    try {
      const order = trackOrder(this.profile);
      yield { type: 'tool', name: 'track_order', args: {}, ok: true, summary: `${order.status}` };
      yield {
        type: 'text',
        text: `${order.restaurant.name}: ${order.status.replaceAll('_', ' ').toLowerCase()}${
          order.status === 'DELIVERED' ? ', delivered.' : `, about ${order.minutes_remaining} min away.`
        }`,
      };
    } catch (error) {
      yield { type: 'tool', name: 'track_order', args: {}, ok: false, summary: this.explain(error) };
      yield { type: 'text', text: this.explain(error) };
    }
    yield { type: 'done' };
  }

  private *cancel(): Generator<GenieEvent> {
    try {
      const result = cancelOrder(this.profile);
      yield { type: 'tool', name: 'cancel_order', args: {}, ok: true, summary: result.status };
      yield { type: 'text', text: 'Cancelled. Nothing will be delivered.' };
    } catch (error) {
      yield { type: 'tool', name: 'cancel_order', args: {}, ok: false, summary: this.explain(error) };
      yield { type: 'text', text: this.explain(error) };
    }
    yield { type: 'done' };
  }

  private *clarify(parsed: ParsedRequest): Generator<GenieEvent> {
    const cuisines = ['Biryani', 'Chinese', 'South Indian', 'North Indian', 'Street Food', 'Healthy', 'Desserts', 'Seafood'];
    const cart = viewCart(this.profile);
    if (parsed.intent === 'edit' && !cart.cart) {
      yield { type: 'question', text: 'Your cart is empty, so there is nothing to change yet. What would you like me to find first?' };
      yield { type: 'text', text: 'Tell me a cuisine or a dish and I will search.' };
      yield { type: 'done' };
      return;
    }
    yield {
      type: 'question',
      text: `What kind of food? I can look for ${cuisines.slice(0, 4).join(', ')} and more in ${this.profile.city}. Any budget or time limit?`,
    };
    yield { type: 'done' };
  }

  private *edit(parsed: ParsedRequest): Generator<GenieEvent> {
    const cart = viewCart(this.profile);
    if (!cart.cart) {
      yield { type: 'question', text: 'Your cart is empty. What should I add?' };
      yield { type: 'done' };
      return;
    }
    const items = cart.items as Array<{ dish_id: string; name: string; qty: number }>;

    // "make it two" / "order 3 dosas": set the quantity of the matching (or only) line.
    if (parsed.quantity !== undefined && !/remove|swap|drop|replace/.test(parsed.raw.toLowerCase())) {
      const target = this.matchItem(items, parsed.dishQuery) ?? items[0];
      const delta = parsed.quantity - target.qty;
      if (delta === 0) {
        yield { type: 'text', text: `Already ${parsed.quantity} of ${target.name}.` };
        yield { type: 'done' };
        return;
      }
      try {
        const updated =
          delta > 0
            ? addToCart(this.profile, { dish_id: target.dish_id, quantity: delta })
            : removeFromCart(this.profile, { dish_id: target.dish_id, quantity: -delta });
        yield { type: 'tool', name: delta > 0 ? 'add_to_cart' : 'remove_from_cart', args: { dish_id: target.dish_id, quantity: Math.abs(delta) }, ok: true, summary: `${target.name} x${parsed.quantity}` };
        yield { type: 'cart', cart: updated };
        yield* this.previewAndAsk(`Updated: ${target.name} x${parsed.quantity}.`, this.session.statedBudget);
      } catch (error) {
        yield { type: 'text', text: this.explain(error) };
        yield { type: 'done' };
      }
      return;
    }

    if (/remove|drop/.test(parsed.raw.toLowerCase())) {
      const target = this.matchItem(items, parsed.dishQuery) ?? items[items.length - 1];
      try {
        const updated = removeFromCart(this.profile, { dish_id: target.dish_id });
        yield { type: 'tool', name: 'remove_from_cart', args: { dish_id: target.dish_id }, ok: true, summary: `removed ${target.name}` };
        yield { type: 'cart', cart: updated };
        if (updated.cart) yield* this.previewAndAsk(`Removed ${target.name}.`, this.session.statedBudget);
        else {
          yield { type: 'text', text: 'Cart is empty now. Want to start again with something else?' };
          yield { type: 'done' };
        }
      } catch (error) {
        yield { type: 'text', text: this.explain(error) };
        yield { type: 'done' };
      }
      return;
    }

    // "swap the paneer for something less spicy": drop the item, then look for a replacement.
    const swapTarget = this.matchItem(items, parsed.dishQuery) ?? items[0];
    try {
      removeFromCart(this.profile, { dish_id: swapTarget.dish_id });
      yield { type: 'tool', name: 'remove_from_cart', args: { dish_id: swapTarget.dish_id }, ok: true, summary: `removed ${swapTarget.name}` };
    } catch {
      // Removing can fail if the cart changed; fall through to a fresh suggestion.
    }
    yield* this.propose({ ...parsed, intent: 'order', dishQuery: undefined, quantity: 1 });
  }

  private matchItem(items: Array<{ dish_id: string; name: string; qty: number }>, dishQuery?: string) {
    if (!dishQuery) return undefined;
    const tokens = dishQuery.split(' ');
    return items.find((item) => {
      const name = item.name.toLowerCase();
      return tokens.some((token) => name.includes(token));
    });
  }

  /* ---------------------------------------------------------------- */

  /**
   * Relax only what the user did not state. A budget typed in the message is a
   * promise, not a preference: it is never relaxed silently.
   */
  private searchWithRelaxation(filters: SearchFilters, budgetIsHard: boolean, etaIsHard: boolean) {
    const attempts: SearchFilters[] = [filters];
    if (!etaIsHard) attempts.push({ ...filters, max_eta_minutes: undefined });
    if (!etaIsHard) attempts.push({ ...filters, max_eta_minutes: undefined, spice_min: undefined });
    if (!budgetIsHard && !etaIsHard) {
      attempts.push({ ...filters, max_eta_minutes: undefined, spice_min: undefined, budget: undefined });
    }
    let last = searchRestaurants(this.profile, { ...filters, limit: 10 });
    for (const attempt of attempts) {
      last = searchRestaurants(this.profile, { ...attempt, limit: 10 });
      if (last.results.length > 0) return { result: last, usedFilters: attempt, relaxed: attempt !== filters };
    }
    // Nothing matched: hand the empty result back so the caller can explain and offer
    // the closest safe option, instead of quietly ordering something the user excluded.
    return { result: last, usedFilters: filters, relaxed: false };
  }

  private *propose(parsed: ParsedRequest): Generator<GenieEvent> {
    // If the user asked for a dish by name and that dish is unsafe for them, say so
    // plainly instead of quietly swapping in something similar.
    const blocked = this.blockedRequest(parsed);
    if (blocked) {
      if (blocked.alternativeDishId) {
        this.session.pendingSuggestion = {
          dish_id: blocked.alternativeDishId,
          restaurant_id: blocked.restaurantId,
          label: blocked.alternatives[0],
        };
      }
      yield {
        type: 'question',
        text: `I can't do ${blocked.name}: ${blocked.reason} ${blocked.alternatives.length ? `Safe at that restaurant: ${blocked.alternatives.join(', ')}.` : ''} Want one of those, or something else?`,
      };
      yield { type: 'done' };
      return;
    }

    const budgetIsHard = parsed.budget !== undefined;
    const etaIsHard = parsed.maxEtaMinutes !== undefined;
    const filters: SearchFilters = {
      city: this.profile.city,
      cuisine: parsed.cuisine,
      budget: parsed.budget ?? this.profile.default_budget,
      spice_min: parsed.spiceMin,
      max_eta_minutes: parsed.maxEtaMinutes,
      // Search on the head noun ("biryani", "curry") so "paneer biryani" still finds
      // biryani; the chooser then requires the full phrase.
      query: parsed.dishQuery?.split(' ').slice(-1)[0] ?? parsed.restaurantName ?? parsed.restaurantQuery,
    };

    const { result, relaxed } = this.searchWithRelaxation(filters, budgetIsHard, etaIsHard);
    yield {
      type: 'tool',
      name: 'search_restaurants',
      args: filters as Record<string, unknown>,
      ok: true,
      summary: `${result.total_matched} restaurants match, ${result.filtered_out.unsafe_dishes} dishes removed for diet/allergens`,
    };

    const pick = this.choose(parsed, budgetIsHard, etaIsHard, result.results);
    if (!pick) {
      yield* this.offerClosest(parsed, budgetIsHard, etaIsHard);
      return;
    }

    try {
      const added = addToCart(this.profile, { dish_id: pick.dish.id, quantity: parsed.quantity ?? 1, replace_cart: false });
      yield {
        type: 'tool',
        name: 'add_to_cart',
        args: { dish_id: pick.dish.id, quantity: parsed.quantity ?? 1 },
        ok: true,
        summary: `${pick.dish.name} x${parsed.quantity ?? 1} at ${pick.restaurant.name}`,
      };
      yield { type: 'cart', cart: added };
    } catch (error) {
      if (error instanceof CommerceError && error.code === 'CART_RESTAURANT_CONFLICT') {
        yield {
          type: 'question',
          text: `Your cart already has items from another restaurant. Replace it with ${pick.restaurant.name}?`,
        };
        yield { type: 'done' };
        return;
      }
      yield { type: 'text', text: this.explain(error) };
      yield { type: 'done' };
      return;
    }

    const why = [
      pick.dish.spice_level >= 4 ? 'spicy' : pick.dish.spice_level <= 2 ? 'mild' : null,
      `${pick.restaurant.rating}★`,
      `${pick.etaMinutes} min`,
      pick.dish.allergens.length === 0 ? 'no allergens listed' : `allergens: ${pick.dish.allergens.join(', ')}`,
    ]
      .filter(Boolean)
      .join(' · ');

    yield* this.previewAndAsk(
      `${pick.dish.name} at ${pick.restaurant.name} (${why})${relaxed ? '. I widened the search a little to find a safe match' : ''}.`,
      this.session.statedBudget,
    );
  }

  /**
   * Exact picking. When the user named a dish, the full phrase has to appear in the
   * dish name and every hard constraint has to hold; otherwise we ask instead of
   * substituting something they did not ask for.
   */
  private choose(
    parsed: ParsedRequest,
    budgetIsHard: boolean,
    etaIsHard: boolean,
    results: Array<{
      id: string;
      name: string;
      rating: number;
      eta_minutes: number;
      matched_dishes: Array<{ id: string; name: string; price: number; rating: number; spice_level: number; allergens: string[] }>;
    }>,
  ): { dish: { id: string; name: string; price: number; spice_level: number; allergens: string[]; rating: number }; restaurant: { id: string; name: string; rating: number }; etaMinutes: number } | null {
    const tokens = parsed.dishQuery?.split(' ') ?? [];

    if (tokens.length > 0) {
      const candidates = dataset.dishes
        .map((dish) => ({ dish, restaurant: dataset.restaurantById.get(dish.restaurant_id)! }))
        .filter(({ dish, restaurant }) => {
          if (!restaurant || restaurant.city !== this.profile.city) return false;
          if (dishViolations(dish, this.profile).length > 0) return false;
          const name = dish.name.toLowerCase();
          if (!tokens.every((token) => name.includes(token))) return false;
          if (budgetIsHard && dish.price + deliveryFee(dish.price) > (parsed.budget ?? 0)) return false;
          if (parsed.spiceMin !== undefined && dish.spice_level < parsed.spiceMin) return false;
          if (parsed.restaurantName && restaurant.name !== parsed.restaurantName) return false;
          if (etaIsHard) {
            const eta = etaMinutes(restaurant, this.profile.address, dish.prep_minutes);
            if (eta > (parsed.maxEtaMinutes ?? 0)) return false;
          }
          return true;
        })
        .map(({ dish, restaurant }) => ({
          dish,
          restaurant,
          etaMinutes: etaMinutes(restaurant, this.profile.address, dish.prep_minutes),
        }));

      if (candidates.length === 0) return null;
      candidates.sort((a, b) => b.dish.rating - a.dish.rating || a.etaMinutes - b.etaMinutes || a.dish.price - b.dish.price);
      const best = candidates[0];
      return { dish: best.dish, restaurant: best.restaurant, etaMinutes: best.etaMinutes };
    }

    // No dish named: take the best matched dish from the search results.
    const scored = results
      .map((restaurant) => {
        const dish = restaurant.matched_dishes
          .slice()
          .sort((a, b) => (parsed.spiceMin ? b.spice_level - a.spice_level : 0) || b.rating - a.rating || a.price - b.price)[0];
        return dish ? { dish, restaurant } : null;
      })
      .filter((x): x is { dish: (typeof results)[number]['matched_dishes'][number]; restaurant: (typeof results)[number] } => x !== null);
    if (scored.length === 0) return null;
    scored.sort((a, b) => b.dish.rating - a.dish.rating || a.restaurant.eta_minutes - b.restaurant.eta_minutes);
    const best = scored[0];
    return {
      dish: best.dish,
      restaurant: best.restaurant,
      etaMinutes: best.restaurant.eta_minutes,
    };
  }

  /** Nothing fits: name the closest safe option and ask, never order past a stated limit. */
  private *offerClosest(parsed: ParsedRequest, budgetIsHard: boolean, etaIsHard: boolean): Generator<GenieEvent> {
    const base = {
      city: this.profile.city,
      cuisine: parsed.cuisine,
      query: parsed.dishQuery?.split(' ').slice(-1)[0] ?? parsed.restaurantName ?? parsed.restaurantQuery,
    };
    const attempts = [
      { ...base, spice_min: parsed.spiceMin, limit: 5 },
      { ...base, limit: 5 },
      { city: this.profile.city, limit: 5 },
    ];
    for (const attempt of attempts) {
      const result = searchRestaurants(this.profile, attempt);
      const pick = this.choose({ ...parsed, dishQuery: parsed.dishQuery }, false, false, result.results);
      if (!pick) continue;
      this.session.pendingSuggestion = {
        dish_id: pick.dish.id,
        restaurant_id: pick.restaurant.id,
        label: `${pick.dish.name} at ${pick.restaurant.name}`,
      };
      // Plain phrases, read aloud: "spicy, under ₹300, within 30 min and no peanut".
      const wantedParts = [
        parsed.dishQuery ? `"${parsed.dishQuery}"` : parsed.cuisine,
        parsed.spiceMin ? 'spicy' : null,
        budgetIsHard ? `under ${money(parsed.budget ?? 0)}` : null,
        etaIsHard ? `within ${parsed.maxEtaMinutes} min` : null,
        this.profile.allergens.length ? `no ${this.profile.allergens.join(' or ')}` : null,
      ].filter((part): part is string => Boolean(part));
      const wanted = wantedParts.length > 1 ? `${wantedParts.slice(0, -1).join(', ')} and ${wantedParts[wantedParts.length - 1]}` : wantedParts[0];
      const over = [];
      if (budgetIsHard) over.push(`₹${pick.dish.price + deliveryFee(pick.dish.price)}`);
      if (etaIsHard) over.push(`${pick.etaMinutes} min`);
      const pickTotal = pick.dish.price + deliveryFee(pick.dish.price);
      const overBudget = budgetIsHard && pickTotal > (parsed.budget ?? 0);
      const overTime = etaIsHard && pick.etaMinutes > (parsed.maxEtaMinutes ?? 0);
      const excess = [
        overBudget ? `₹${pickTotal - (parsed.budget ?? 0)} over the ${money(parsed.budget ?? 0)} you said` : null,
        overTime ? `${pick.etaMinutes - (parsed.maxEtaMinutes ?? 0)} min later than the ${parsed.maxEtaMinutes} min you said` : null,
      ]
        .filter(Boolean)
        .join(' and ');
      yield {
        type: 'question',
        text: `Nothing safe matches ${wanted || 'that'}. The closest is ${pick.dish.name} at ${pick.restaurant.name}: ₹${pickTotal} all in, about ${pick.etaMinutes} min${
          excess ? `, which is ${excess}` : ''
        }. Want me to go ahead with that price, or should I change something?`,
      };
      const why = this.whyLine();
      if (why) yield { type: 'text', text: why };
      yield { type: 'done' };
      return;
    }
    yield { type: 'text', text: this.noMatchText(parsed) };
    const why = this.whyLine();
    if (why) yield { type: 'text', text: why };
    yield { type: 'done' };
  }

  private *previewAndAsk(lead: string, statedBudget?: number): Generator<GenieEvent> {
    const preview = previewOrder(this.profile, { stated_budget: statedBudget });
    yield { type: 'tool', name: 'preview_order', args: {}, ok: true, summary: `${preview.confirmation_id} · ${money(preview.totals.total)}` };
    yield { type: 'preview', preview };
    yield { type: 'text', text: lead };
    const summary = `${preview.items.map((i) => `${i.name} x${i.qty}`).join(', ')} from ${preview.restaurant.name}. Total ${money(
      preview.totals.total,
    )}, about ${preview.eta_minutes} min.`;
    if (preview.high_value) {
      this.session.awaiting = { confirmation_id: preview.confirmation_id, total: preview.totals.total, high_value: true };
      yield {
        type: 'question',
        text: `${summary} That is above ₹2000, so I want to check again: shall I place it for ${money(preview.totals.total)}?`,
      };
    } else {
      this.session.awaiting = { confirmation_id: preview.confirmation_id, total: preview.totals.total, high_value: false };
      yield { type: 'question', text: `${summary} Place the order?` };
    }
    yield { type: 'done' };
  }

  private *confirm(): Generator<GenieEvent> {
    const awaiting = this.session.awaiting!;
    try {
      const order = placeOrder(this.profile, {
        confirmation_id: awaiting.confirmation_id,
        confirm_total_over_2000: awaiting.high_value,
      });
      this.session.awaiting = undefined;
      yield { type: 'tool', name: 'place_order', args: { confirmation_id: awaiting.confirmation_id }, ok: true, summary: `${order.id} placed` };
      yield { type: 'order', order };
      yield {
        type: 'text',
        text: `Order placed with ${order.restaurant_name} for ${money(order.totals.total)}. Arriving in about ${order.eta_minutes} min. I will keep you posted if you ask me to track it.`,
      };
    } catch (error) {
      this.session.awaiting = undefined;
      yield { type: 'tool', name: 'place_order', args: { confirmation_id: awaiting.confirmation_id }, ok: false, summary: this.explain(error) };
      yield { type: 'text', text: this.explain(error) };
    }
    yield { type: 'done' };
  }

  /* ---------------------------------------------------------------- */

  /**
   * Returns the dish the user named when it exists in their city but is blocked by
   * their diet or allergens, with safe alternatives from the same restaurant.
   */
  private blockedRequest(
    parsed: ParsedRequest,
  ): { name: string; reason: string; alternatives: string[]; alternativeDishId?: string; restaurantId: string } | null {
    const tokens = parsed.dishQuery?.split(' ');
    if (!tokens || tokens.length === 0) return null;
    const inCity = dataset.dishes.filter((dish) => {
      const restaurant = dataset.restaurantById.get(dish.restaurant_id);
      if (!restaurant || restaurant.city !== this.profile.city) return false;
      const name = dish.name.toLowerCase();
      return tokens.every((token) => name.includes(token));
    });
    for (const dish of inCity) {
      const violations = dishViolations(dish, this.profile);
      if (violations.length === 0) return null; // a safe version exists, order it
      const restaurant = dataset.restaurantById.get(dish.restaurant_id)!;
      const safe = dataset.dishes
        .filter((d) => d.restaurant_id === restaurant.id && dishViolations(d, this.profile).length === 0)
        .sort((a, b) => b.rating - a.rating)
        .slice(0, 3);
      return {
        name: dish.name,
        reason: violations.map((v) => v.detail).join(' '),
        alternatives: safe.map((d) => `${d.name} (₹${d.price})`),
        alternativeDishId: safe[0]?.id,
        restaurantId: restaurant.id,
      };
    }
    return null;
  }

  /** The last search's filters, in the user's words: what was dropped and why. */
  private whyLine(): string | null {
    const why = getWhy(this.profile.id);
    if (!why || why.reasons.length === 0) return null;
    return `Why: ${why.summary}.`;
  }

  private noMatchText(parsed: ParsedRequest): string {
    const alternatives = searchRestaurants(this.profile, { city: this.profile.city, limit: 3 });
    const names = alternatives.results.map((r) => `${r.name} (${r.cuisine}, ${r.eta_minutes} min)`);
    const first = alternatives.results[0];
    if (first && first.matched_dishes[0]) {
      this.session.pendingSuggestion = {
        dish_id: first.matched_dishes[0].id,
        restaurant_id: first.id,
        label: `${first.matched_dishes[0].name} at ${first.name}`,
      };
    }
    const constraints = [
      parsed.dishQuery ? `"${parsed.dishQuery}"` : parsed.cuisine ?? 'that',
      this.profile.diet,
      this.profile.allergens.length ? `no ${this.profile.allergens.join(', ')}` : null,
      parsed.budget ? `under ${money(parsed.budget)}` : null,
      parsed.maxEtaMinutes ? `within ${parsed.maxEtaMinutes} min` : null,
    ]
      .filter(Boolean)
      .join(', ');
    if (names.length === 0) {
      return `I could not find anything matching ${constraints} in ${this.profile.city}. Want me to widen it?`;
    }
    return `I could not find ${constraints} that is safe for you in ${this.profile.city}. Closest safe options: ${names.join('; ')}. Want me to order from one of them, or loosen the budget/time?`;
  }

  private explain(error: unknown): string {
    if (error instanceof CommerceError) {
      switch (error.code) {
        case 'ALLERGEN_BLOCKED':
          return `${error.message} I did not add it. ${
            (error.details.suggestions as Array<{ name: string }> | undefined)?.map((s) => s.name).join(', ') ?? ''
          } are safe at that restaurant.`;
        case 'DIET_BLOCKED':
          return `${error.message} I did not add it.`;
        case 'RESTAURANT_CLOSED':
          return error.message;
        case 'CART_EMPTY':
          return 'Your cart is empty, so there is nothing to preview or place yet.';
        case 'CONFIRMATION_EXPIRED':
        case 'CONFIRMATION_INVALID':
        case 'CART_CHANGED':
          return 'That confirmation is no longer valid because the cart changed. Let me show you a fresh preview.';
        case 'HIGH_VALUE_CONFIRMATION_REQUIRED':
          return 'That total is above ₹2000. Please confirm the amount and I will place it.';
        default:
          return error.message;
      }
    }
    console.error('[genie] unexpected error', error);
    return 'Something went wrong on my side. Nothing was ordered.';
  }
}

function hasSignal(parsed: ParsedRequest): boolean {
  return Boolean(
    parsed.diet ||
      parsed.allergens.length ||
      parsed.budget !== undefined ||
      parsed.spiceMin !== undefined ||
      parsed.spiceMax !== undefined ||
      parsed.cuisine ||
      parsed.restaurantName ||
      parsed.restaurantQuery ||
      parsed.dishQuery ||
      parsed.maxEtaMinutes !== undefined,
  );
}

export function resetSessions(): void {
  sessions.clear();
}
