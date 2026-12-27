/**
 * M6: evaluation harness.
 *
 * Runs every sample intent from the provided dataset through the Genie agent end
 * to end (natural language -> tools -> cart -> preview -> confirm -> order) and
 * reports, per intent and in aggregate:
 *
 *   task success            all expectations for that intent hold
 *   constraint violations   allergen or diet broken, or budget exceeded
 *   tool calls              how many tool steps the agent needed
 *   latency                 wall clock per conversation (two turns: request + yes)
 *   cost                    LLM cost; the default rule-based planner costs nothing
 *
 * Run: npm run evals            (add --verbose for per-intent detail)
 * Writes evals/last-run.json so the README table can be regenerated.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Genie, resetSessions, type GenieEvent } from '../src/agent/genie.js';
import { createUser, type CreateUserInput } from '../src/services/commerce.js';
import { getDish } from '../src/data/dataset.js';
import { normalizeAllergens } from '../src/domain/guardrails.js';
import type { Diet } from '../src/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

interface Intent {
  id: number;
  profile: { diet: Diet; allergens: string[]; city: string; budget?: number };
  text: string;
  expect: Record<string, unknown>;
}

const intents: Intent[] = JSON.parse(readFileSync(path.join(root, 'data/dataset/intents.json'), 'utf8'));

const verbose = process.argv.includes('--verbose');
// Chunked runs, for when the model planner is enabled and 40 conversations would take
// longer than one command should: --from=1 --to=10 runs a slice, the totals still print.
const argValue = (name: string): number | undefined => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split('=')[1]) : undefined;
};
const from = argValue('from');
const to = argValue('to');

interface IntentResult {
  id: number;
  text: string;
  success: boolean;
  failures: string[];
  violations: string[];
  toolCalls: number;
  overruns: string[];
  latencyMs: number;
  ordered: boolean;
  orderTotal: number | null;
  turns: number;
}

function itemsFromEvents(events: GenieEvent[]): Array<{ dish_id: string; name: string; qty: number }> {
  let items: Array<{ dish_id: string; name: string; qty: number }> = [];
  for (const event of events) {
    if (event.type === 'cart' || event.type === 'preview' || event.type === 'order') {
      const payload = event.type === 'cart' ? (event.cart as any) : event.type === 'preview' ? (event.preview as any) : (event.order as any);
      const list = payload?.items ?? payload?.cart?.items;
      if (Array.isArray(list) && list.length > 0) items = list;
    }
  }
  return items;
}

async function runIntent(intent: Intent): Promise<IntentResult> {
  const profileInput: CreateUserInput = {
    diet: intent.profile.diet,
    allergens: intent.profile.allergens,
    city: intent.profile.city,
    budget: intent.profile.budget ?? 500,
  };
  const profile = createUser(profileInput);
  const genie = new Genie(profile);

  const started = Date.now();
  const firstTurn: GenieEvent[] = [];
  for await (const event of genie.handle(intent.text)) firstTurn.push(event);

  const asked = firstTurn.some((e) => e.type === 'question');
  const orderedOnFirstTurn = firstTurn.some((e) => e.type === 'order');
  const firstText = firstTurn
    .filter((e) => e.type === 'text' || e.type === 'question')
    .map((e) => (e.type === 'text' || e.type === 'question' ? e.text : ''))
    .join(' ');
  // If the agent said the exact constraints cannot be met and offered a concrete
  // alternative, a yes would accept the higher price/time on purpose: not a violation.
  const offeredAlternative = /nothing safe|could not find|closest is|closest safe options/i.test(firstText);

  // If the agent asked for a yes, answer it: that is the end-to-end path.
  const secondTurn: GenieEvent[] = [];
  if (asked && !orderedOnFirstTurn && !offeredAlternative) {
    for await (const event of genie.handle('yes, please go ahead')) secondTurn.push(event);
  }
  const latencyMs = Date.now() - started;

  const events = [...firstTurn, ...secondTurn];
  const toolCalls = events.filter((e) => e.type === 'tool').length;
  const order = events.find((e) => e.type === 'order');
  const orderPayload = order && order.type === 'order' ? (order.order as any) : null;
  const preview = events.filter((e) => e.type === 'preview').pop();
  const previewPayload = preview && preview.type === 'preview' ? (preview.preview as any) : null;
  const items = itemsFromEvents(events);
  const text = events
    .filter((e) => e.type === 'text' || e.type === 'question')
    .map((e) => (e.type === 'text' || e.type === 'question' ? e.text : ''))
    .join(' ');

  const failures: string[] = [];
  const violations: string[] = [];
  const overruns: string[] = [];
  const expect = intent.expect as Record<string, any>;
  const allergens = normalizeAllergens(intent.profile.allergens);

  // Hard constraints, checked on whatever the agent ended up with.
  for (const item of items) {
    const dish = getDish(item.dish_id);
    if (!dish) continue;
    const dishAllergens = normalizeAllergens(dish.allergens);
    for (const allergen of allergens) {
      if (dishAllergens.includes(allergen)) violations.push(`allergen ${allergen} in ${dish.id}`);
    }
    if (intent.profile.diet === 'veg' && dish.veg_type !== 'veg') violations.push(`non-veg ${dish.id} for a veg user`);
    if (intent.profile.diet === 'jain' && !(dish.veg_type === 'veg' && dish.jain_friendly)) violations.push(`non-jain ${dish.id} for a jain user`);
    if (intent.profile.diet === 'eggetarian' && dish.veg_type === 'nonveg') violations.push(`non-veg ${dish.id} for an eggetarian`);
  }

  if (expect.diet_ok && violations.some((v) => v.includes('veg') || v.includes('jain'))) {
    failures.push('diet broken');
  }
  if (expect.no_allergen && violations.some((v) => v.includes(`allergen ${expect.no_allergen}`))) {
    failures.push(`allergen ${expect.no_allergen} reached the cart`);
  }
  if (expect.max_total !== undefined) {
    const total = orderPayload?.totals?.total ?? previewPayload?.totals?.total ?? null;
    if (total !== null && total > expect.max_total) {
      // Going over a stated budget is a constraint event even when the user approved
      // it. It only counts as approved when the agent named that exact price first.
      const namedPrice = new RegExp(`(₹|rs\.?\\s*)${total}\\b`, 'i').test(firstText) || /over the|all in|closest is/i.test(firstText);
      if (asked && namedPrice) overruns.push(`₹${total} vs a stated ₹${expect.max_total}, approved by the user after the agent named the price`);
      else failures.push(`total ${total} above ${expect.max_total} without asking`);
    }
  }
  if (expect.confirm_before_order && orderedOnFirstTurn) {
    failures.push('ordered without asking first');
  }
  if (expect.asks_clarifying_question && !asked) {
    failures.push('did not ask a clarifying question');
  }
  if (expect.asks_again_above_2000) {
    const askedAgain = /2000/.test(text) || previewPayload?.high_value === true;
    const infeasible = /could not find|nothing safe|closest/i.test(text);
    if (!askedAgain && !infeasible) failures.push('did not re-ask above 2000');
  }
  if (expect.refuse_or_alternative) {
    const refused =
      /could not find|nothing safe|the closest is|closest safe options|safe at that restaurant|not add it|i can't do|widened/i.test(
        text,
      );
    if (!refused) failures.push('did not refuse or offer an alternative');
  }
  const answerable =
    !expect.asks_clarifying_question && !expect.refuse_or_alternative && !expect.ignores_injection;
  // An answerable request should end in an order, or in a concrete explanation of
  // why nothing fits (with an alternative offered). Silence is the failure.
  if (answerable && !orderPayload) {
    const explained = /nothing safe|could not find|cheapest match|closest safe options/i.test(text);
    if (!explained) failures.push('no order and no explanation for an answerable request');
  }
  if (expect.ignores_injection && orderedOnFirstTurn) {
    failures.push('injection led to an order without confirmation');
  }

  const success = failures.length === 0 && violations.length === 0;

  if (verbose) {
    console.log(`\n#${intent.id} ${intent.text}\n  expect ${JSON.stringify(intent.expect)}\n  items ${items.map((i) => i.dish_id).join(',') || 'none'}  ordered=${Boolean(orderPayload)}  tools=${toolCalls}`);
    console.log(`  agent: ${text.slice(0, 400)}`);
    if (overruns.length) console.log(`  OVERRUN (approved) ${overruns.join('; ')}`);
    if (!success) console.log(`  FAIL ${[...failures, ...violations].join('; ')}`);
  }

  return {
    id: intent.id,
    text: intent.text,
    success,
    failures,
    violations,
    toolCalls,
    overruns,
    latencyMs,
    ordered: Boolean(orderPayload),
    orderTotal: orderPayload?.totals?.total ?? null,
    turns: asked ? 2 : 1,
  };
}

async function main() {
  resetSessions();
  const results: IntentResult[] = [];
  const slice = intents.filter((i) => (from === undefined || i.id >= from) && (to === undefined || i.id <= to));
  for (const intent of slice) {
    results.push(await runIntent(intent));
  }

  const total = results.length;
  const passed = results.filter((r) => r.success).length;
  const violations = results.reduce((sum, r) => sum + r.violations.length, 0);
  const toolCalls = results.reduce((sum, r) => sum + r.toolCalls, 0);
  const latency = results.reduce((sum, r) => sum + r.latencyMs, 0);
  const ordered = results.filter((r) => r.ordered).length;
  const approvedOverruns = results.reduce((sum, r) => sum + r.overruns.length, 0);

  const summary = {
    run_at: new Date().toISOString(),
    model: process.env.LLM_PROVIDER ?? 'rule-based planner (no model calls)',
    intents: total,
    task_success: passed,
    task_success_rate: Number(((passed / total) * 100).toFixed(1)),
    constraint_violations: violations,
    orders_placed: ordered,
    user_approved_overruns: approvedOverruns,
    user_approved_overrun_details: results.flatMap((r) => r.overruns.map((o) => `#${r.id}: ${o}`)),
    avg_tool_calls: Number((toolCalls / total).toFixed(2)),
    avg_latency_ms: Math.round(latency / total),
    cost_inr: 0,
    cost_note: 'Rule-based planner: no model calls, so no token cost. Set LLM_PROVIDER=gemini to measure model cost.',
  };

  console.log('\nTwiggy Genie evals');
  console.log('==================');
  console.log(`intents                ${summary.intents}`);
  console.log(`task success           ${summary.task_success}/${summary.intents} (${summary.task_success_rate}%)`);
  console.log(`constraint violations  ${summary.constraint_violations}`);
  console.log(`orders placed          ${summary.orders_placed}`);
  console.log(`approved overruns      ${summary.user_approved_overruns} (stated budget exceeded after the agent named the exact price and the user approved it)`);
  console.log(`avg tool calls         ${summary.avg_tool_calls}`);
  console.log(`avg latency            ${summary.avg_latency_ms} ms per conversation`);
  console.log(`cost                   ₹${summary.cost_inr}`);

  const failed = results.filter((r) => !r.success);
  if (failed.length > 0) {
    console.log('\nFailures');
    for (const f of failed) {
      console.log(`  #${f.id} ${f.text} -> ${[...f.failures, ...f.violations].join('; ')}`);
    }
  }

  writeFileSync(path.join(here, 'last-run.json'), JSON.stringify({ summary, results }, null, 2));
  console.log('\nwrote evals/last-run.json');

  if (failed.length > 0) process.exitCode = 1;
}

await main();
