/**
 * Lightweight intent and constraint parser for the Genie chat.
 *
 * It is deliberately boring: regexes over a known vocabulary (cuisines, allergens,
 * dish words from the dataset). No model is required, so the chat works with zero
 * API keys and the same code path can be evaluated deterministically. When an LLM
 * key is configured, src/agent/llm.ts can take over the free-form phrasing and
 * still calls the same tools.
 */
import type { Diet } from '../types.js';
import { dataset } from '../data/dataset.js';

export type Intent = 'order' | 'confirm' | 'deny' | 'track' | 'cancel' | 'edit' | 'greeting' | 'unknown';

export interface ParsedRequest {
  intent: Intent;
  diet?: Diet;
  allergens: string[];
  budget?: number;
  maxEtaMinutes?: number;
  spiceMin?: number;
  spiceMax?: number;
  cuisine?: string;
  restaurantName?: string;
  restaurantQuery?: string;
  dishQuery?: string;
  quantity?: number;
  vague: boolean;
  raw: string;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const ALLERGEN_VOCAB = Array.from(
  new Set(
    dataset.dishes
      .flatMap((d) => d.allergens.map((a) => a.toLowerCase()))
      .concat(['peanut', 'peanuts', 'tree_nut', 'tree nut', 'dairy', 'milk', 'gluten', 'soy', 'soya', 'shellfish', 'egg', 'fish', 'sesame', 'mustard']),
  ),
);

const CUISINE_WORDS: Array<{ word: string; cuisine: string }> = [
  { word: 'biryani', cuisine: 'Biryani' },
  { word: 'chinese', cuisine: 'Chinese' },
  { word: 'dessert', cuisine: 'Desserts' },
  { word: 'sweet', cuisine: 'Desserts' },
  { word: 'healthy', cuisine: 'Healthy' },
  { word: 'salad', cuisine: 'Healthy' },
  { word: 'north indian', cuisine: 'North Indian' },
  { word: 'south indian', cuisine: 'South Indian' },
  { word: 'dosa', cuisine: 'South Indian' },
  { word: 'seafood', cuisine: 'Seafood' },
  { word: 'street food', cuisine: 'Street Food' },
  { word: 'chaat', cuisine: 'Street Food' },
];

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'for', 'from', 'with', 'without', 'some', 'something', 'please', 'want', 'need',
  'order', 'get', 'give', 'me', 'my', 'i', 'am', 'is', 'are', 'to', 'of', 'in', 'on', 'at', 'it', 'that', 'this',
  'under', 'below', 'less', 'than', 'budget', 'rupees', 'rs', 'inr', 'minutes', 'min', 'mins', 'arrives', 'arrive',
  'spicy', 'mild', 'veg', 'vegetarian', 'non', 'jain', 'light', 'nice', 'good', 'best', 'any', 'what', 'can', 'you',
  'would', 'like', 'have', 'there', 'today', 'now', 'office', 'lunch', 'dinner', 'breakfast', 'snack', 'hungry',
]);

function singular(word: string): string {
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.endsWith('es') && /(ch|sh|s|x)$/.test(word.slice(0, -2))) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

function words(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
}

/** Every word that appears in at least one dish name; used to spot dish requests. */
const DISH_WORDS = new Set<string>(
  dataset.dishes.flatMap((d) => words(d.name).map(singular)).filter((w) => w.length > 2 && !STOPWORDS.has(w)),
);

function matchAllergens(text: string): string[] {
  const found = new Set<string>();
  const lower = text.toLowerCase();
  const patterns = [
    /(?:no|without|avoid|free of|allergic to|allergy to|allergic)\s+([a-z0-9 ,]+)/g,
    /([a-z_]+)[- ]free/g,
  ];
  for (const pattern of patterns) {
    for (const match of lower.matchAll(pattern)) {
      const chunk = match[1] ?? '';
      for (const word of chunk.split(/[ ,]+/)) {
        const cleaned = word.trim();
        if (!cleaned) continue;
        const candidate = cleaned.replace(/-/g, '_');
        const hit = ALLERGEN_VOCAB.find((a) => a === cleaned || a.replace(/ /g, '_') === candidate);
        if (hit) found.add(hit.replace(/ /g, '_'));
      }
    }
  }
  return Array.from(found);
}

function matchRestaurant(text: string, city: string): string | undefined {
  const lower = text.toLowerCase();
  const inCity = dataset.restaurants.filter((r) => r.city === city);
  // Longest name first so "Spice House 7" wins over "Spice House".
  return inCity
    .slice()
    .sort((a, b) => b.name.length - a.name.length)
    .find((r) => lower.includes(r.name.toLowerCase()))?.name;
}

export function parseRequest(text: string, city: string): ParsedRequest {
  const raw = text.trim();
  const lower = raw.toLowerCase();
  const parsed: ParsedRequest = { intent: 'unknown', allergens: [], vague: false, raw };

  if (/^(hi|hello|hey|namaste|yo)\b/.test(lower) && raw.length < 30) parsed.intent = 'greeting';
  if (/^(yes|yeah|yep|yup|ok|okay|sure|haan|ha|go ahead|do it|place it|confirm|order it|proceed|go for it)\b/.test(lower)) {
    parsed.intent = 'confirm';
  } else if (/^(no|nope|nah|not now|don'?t|stop)\b/.test(lower)) {
    parsed.intent = 'deny';
  } else if (/\bcancel (my |the )?order\b/.test(lower)) {
    parsed.intent = 'cancel';
  } else if (/\b(track|where.{0,12}order|order status|how long|status of)\b/.test(lower)) {
    parsed.intent = 'track';
  } else if (/^(make it|remove|swap|change|replace|drop|add another)\b/.test(lower)) {
    parsed.intent = 'edit';
  } else if (/\b(order|get me|i want|i need|i'd like|suggest|recommend|find|show me|something|hungry|lunch|dinner|breakfast|snack)\b/.test(lower)) {
    parsed.intent = 'order';
  }

  if (/\bjain\b/.test(lower)) parsed.diet = 'jain';
  else if (/\begg(etarian)?\b/.test(lower)) parsed.diet = 'eggetarian';
  else if (/\bnon[- ]?veg(etarian)?\b/.test(lower)) parsed.diet = 'nonveg';
  else if (/\bveg(etarian)?\b/.test(lower)) parsed.diet = 'veg';

  parsed.allergens = matchAllergens(raw);

  const budgetMatch = lower.match(/(?:under|below|less than|max|upto|up to|budget(?: of)?|within)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})/);
  if (budgetMatch) parsed.budget = Number(budgetMatch[1]);
  if (parsed.budget === undefined) {
    const rupeeMatch = lower.match(/(?:₹|rs\.?)\s*(\d{2,5})/);
    if (rupeeMatch) parsed.budget = Number(rupeeMatch[1]);
  }
  if (parsed.budget === undefined) {
    // Hinglish: "400 me", "500 tak", "300 ke andar"
    const looseMatch = lower.match(/(\d{3,5})\s*(?:me|mein|tak|ke\s+andar|kee?\s+andar)\b/);
    if (looseMatch) parsed.budget = Number(looseMatch[1]);
  }

  const etaMatch = lower.match(/(\d{1,3})\s*(?:min|mins|minutes)/);
  if (etaMatch) parsed.maxEtaMinutes = Number(etaMatch[1]);

  // Negation first: "teekha nahi" / "not spicy" means mild, not spicy.
  const notSpicy = /\b(teekha\s+nahi|nahi\s+teekha|not\s+spicy|no\s+spice|mild|less\s+spicy|kam\s+teekha|light)\b/.test(lower);
  if (notSpicy) parsed.spiceMax = 2;
  else if (/\b(spicy|hot|fiery|teekha)\b/.test(lower)) parsed.spiceMin = 4;

  for (const { word, cuisine } of CUISINE_WORDS) {
    if (lower.includes(word)) {
      parsed.cuisine = cuisine;
      break;
    }
  }

  parsed.restaurantName = matchRestaurant(raw, city);
  if (!parsed.restaurantName) {
    const fromMatch = raw.match(/\bfrom\s+([a-z0-9 &'.-]{3,40})/i);
    if (fromMatch) parsed.restaurantQuery = fromMatch[1].replace(/[.,]$/, '').trim();
  }

  // Dish words: keep only tokens that exist in some dish name.
  // Allergen words are removed first: "no peanuts" must never become a dish search.
  const allergenWords = new Set(parsed.allergens.flatMap((a) => [a, singular(a), a.replace(/_/g, '')]));
  const dishTokens = words(raw)
    .map(singular)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w) && !allergenWords.has(w) && DISH_WORDS.has(w));
  if (dishTokens.length > 0) parsed.dishQuery = dishTokens.join(' ');

  const qtyMatch = lower.match(/(?:make it|make them|quantity|order)\s+(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten)\b/);
  const forMatch = lower.match(/\bfor\s+(\d{1,2}|two|three|four|five|six)\b/);
  const countMatch = lower.match(/\b(\d{1,2})\s+(?:[a-z]+\s+){0,3}(?:biryani|biryani?s|dosa|curry|pizza|burger|coffee|dessert|thali|roll|noodles)\b/);
  const qtyToken = qtyMatch?.[1] ?? forMatch?.[1] ?? countMatch?.[1];
  if (qtyToken) parsed.quantity = NUMBER_WORDS[qtyToken] ?? Number(qtyToken);

  const hasSignal =
    parsed.diet !== undefined ||
    parsed.allergens.length > 0 ||
    parsed.budget !== undefined ||
    parsed.spiceMin !== undefined ||
    parsed.spiceMax !== undefined ||
    parsed.cuisine !== undefined ||
    parsed.restaurantName !== undefined ||
    parsed.restaurantQuery !== undefined ||
    parsed.dishQuery !== undefined ||
    parsed.maxEtaMinutes !== undefined;

  // "something nice" / "make it two" (with no cart) carry no signal: ask one question.
  parsed.vague = parsed.intent === 'order' && !hasSignal;
  if (parsed.intent === 'edit' && !hasSignal) parsed.vague = true;

  return parsed;
}
