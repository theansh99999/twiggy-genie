/**
 * Hard guardrails (M5). These run inside the commerce service, not in a prompt,
 * so every caller — our own Genie agent, Claude, ChatGPT or the grader's client —
 * gets the same enforcement.
 *
 * Rules:
 *  - a dish that contains one of the user's allergens can never enter a cart
 *  - a dish that breaks the user's diet can never enter a cart
 *  - a closed restaurant can never take an order
 *  - a total above 2000 needs a second, explicit confirmation from the user
 */
import type { Diet, Dish, UserProfile, Violation } from '../types.js';

export const HIGH_VALUE_THRESHOLD = 2000;

/** Allergens in the dataset and in user profiles are spelled a few ways. */
const ALLERGEN_SYNONYMS: Record<string, string> = {
  peanut: 'peanut',
  peanuts: 'peanut',
  groundnut: 'peanut',
  tree_nut: 'tree_nut',
  'tree nut': 'tree_nut',
  treenut: 'tree_nut',
  nut: 'tree_nut',
  nuts: 'tree_nut',
  dairy: 'dairy',
  milk: 'dairy',
  lactose: 'dairy',
  gluten: 'gluten',
  wheat: 'gluten',
  soy: 'soy',
  soya: 'soy',
  soybean: 'soy',
  shellfish: 'shellfish',
  prawn: 'shellfish',
  shrimp: 'shellfish',
  crab: 'shellfish',
  egg: 'egg',
  eggs: 'egg',
  fish: 'fish',
  sesame: 'sesame',
  mustard: 'mustard',
  celery: 'celery',
  sulphite: 'sulphite',
};

export function normalizeAllergen(value: string): string {
  const key = value.trim().toLowerCase().replace(/-/g, '_');
  return ALLERGEN_SYNONYMS[key] ?? ALLERGEN_SYNONYMS[key.replace(/_/g, ' ')] ?? key;
}

export function normalizeAllergens(values: readonly string[] | undefined): string[] {
  return Array.from(new Set((values ?? []).map(normalizeAllergen).filter(Boolean)));
}

/** Diet rules: jain is the strictest, eggetarian allows egg, nonveg allows everything. */
export function dietAllows(diet: Diet, dish: Pick<Dish, 'veg_type' | 'jain_friendly'>): boolean {
  switch (diet) {
    case 'veg':
      return dish.veg_type === 'veg';
    case 'jain':
      return dish.veg_type === 'veg' && dish.jain_friendly === true;
    case 'eggetarian':
      return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    case 'nonveg':
      return true;
    default:
      return false;
  }
}

export function dishViolations(dish: Dish, profile: Pick<UserProfile, 'diet' | 'allergens'>): Violation[] {
  const violations: Violation[] = [];
  const userAllergens = normalizeAllergens(profile.allergens);
  const dishAllergens = normalizeAllergens(dish.allergens);
  const hits = dishAllergens.filter((a) => userAllergens.includes(a));
  if (hits.length > 0) {
    violations.push({
      kind: 'allergen',
      value: hits[0],
      detail: `${dish.name} contains ${hits.join(', ')}, which is on your allergen list.`,
    });
  }
  if (!dietAllows(profile.diet, dish)) {
    violations.push({
      kind: 'diet',
      value: profile.diet,
      detail:
        profile.diet === 'jain'
          ? `${dish.name} is not jain-friendly.`
          : `${dish.name} is ${dish.veg_type === 'egg' ? 'contains egg' : 'non-vegetarian'}, which breaks your ${profile.diet} diet.`,
    });
  }
  return violations;
}

export function isDishAllowed(dish: Dish, profile: Pick<UserProfile, 'diet' | 'allergens'>): boolean {
  return dishViolations(dish, profile).length === 0;
}

export function highValueViolation(total: number): Violation | null {
  if (total <= HIGH_VALUE_THRESHOLD) return null;
  return {
    kind: 'high_value',
    value: String(total),
    detail: `Total is ₹${total}, above the ₹${HIGH_VALUE_THRESHOLD} threshold. Ask the user to confirm the amount again before placing.`,
  };
}

export function closedViolation(restaurant: { name: string; open_hours: string }): Violation {
  return {
    kind: 'closed',
    detail: `${restaurant.name} is closed right now (hours ${restaurant.open_hours}) and cannot take orders.`,
  };
}
