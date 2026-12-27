/**
 * Planner merge.
 *
 * Two planners read every message: the rule parser in nlu.ts, which is deterministic and
 * needs no key, and Gemini, which is better at wording. They are not equals. The rules are
 * the guardrail and they win wherever being wrong would be unsafe:
 *
 *   diet, allergens   union - a model that misses an allergen can add one but never
 *                     remove what the rules found
 *   budget, ETA       the stricter of the two, so "under 300" cannot become 350
 *   intent            the model may name an intent only when the rules had no idea
 *   cuisine, dish,    the model wins: this is language, and it is what the model is for
 *   spice, quantity
 *
 * The result is a ParsedRequest, so everything downstream - guardrails, preview, the
 * confirmation id - runs exactly as it did with the rules alone. A model outage, a
 * timeout or junk output leaves the rule result standing.
 */
import type { ParsedRequest } from './nlu.js';
import type { LlmParse } from './llm.js';
import { normalizeAllergens } from '../domain/guardrails.js';

export interface MergeResult {
  parsed: ParsedRequest;
  /** What the plan actually used, for the health line and the walkthrough. */
  planner: 'rules' | 'rules+gemini';
}

/** Normalised, so "peanuts" from a model and "peanut" from the rules are one allergen. */
const uniq = (values: string[]): string[] => normalizeAllergens(values);

export function mergePlans(rules: ParsedRequest, model: LlmParse | null): MergeResult {
  if (!model) return { parsed: rules, planner: 'rules' };

  const parsed: ParsedRequest = { ...rules };

  // Safety: never lose what either planner noticed.
  const allergens = uniq([...(rules.allergens ?? []), ...(model.allergens ?? [])]);
  parsed.allergens = allergens;

  // Stricter wins on limits.
  if (model.budget !== undefined) {
    parsed.budget = rules.budget === undefined ? model.budget : Math.min(rules.budget, model.budget);
  }
  if (model.maxEtaMinutes !== undefined) {
    parsed.maxEtaMinutes = rules.maxEtaMinutes === undefined ? model.maxEtaMinutes : Math.min(rules.maxEtaMinutes, model.maxEtaMinutes);
  }
  if (model.spiceMin !== undefined) parsed.spiceMin = rules.spiceMin === undefined ? model.spiceMin : Math.max(rules.spiceMin, model.spiceMin);

  // Language: the model is better here, and these cannot break a rule on their own.
  if (model.cuisine) parsed.cuisine = model.cuisine;
  if (model.dishQuery) parsed.dishQuery = model.dishQuery;
  if (model.quantity !== undefined) parsed.quantity = model.quantity;

  // Intent: only when the rules had nothing.
  if (parsed.intent === 'unknown' && model.intent) parsed.intent = model.intent;

  return { parsed, planner: 'rules+gemini' };
}
