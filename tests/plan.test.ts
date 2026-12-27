/**
 * The planner merge: the model reads the sentence, the rules keep the veto.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergePlans } from '../src/agent/plan.js';
import { parseRequest } from '../src/agent/nlu.js';

const rules = (text: string) => parseRequest(text, 'Bengaluru');

test('with no model the rule parse stands unchanged', () => {
  const base = rules('paneer biryani under 300');
  const { parsed, planner } = mergePlans(base, null);
  assert.equal(planner, 'rules');
  assert.deepEqual(parsed, base);
});

test('an allergen the model spots is added, and one the rules spot is never dropped', () => {
  const base = rules('no peanuts please, something mild');
  const { parsed } = mergePlans(base, { allergens: ['dairy'] });
  assert.ok(parsed.allergens.includes('peanut'), `rules allergen kept: ${parsed.allergens.join(',')}`);
  assert.ok(parsed.allergens.includes('dairy'), `model allergen added: ${parsed.allergens.join(',')}`);
});

test('a model that omits allergens cannot erase the ones the rules found', () => {
  const base = rules('no peanuts, thanks');
  const { parsed } = mergePlans(base, { allergens: [] });
  assert.ok(parsed.allergens.includes('peanut'));
});

test('the stricter budget and ETA win, whichever planner named them', () => {
  const base = rules('dinner under 300 in 30 minutes');
  const looser = mergePlans(base, { budget: 500, maxEtaMinutes: 60 }).parsed;
  assert.equal(looser.budget, 300, 'the rule budget is stricter');
  assert.equal(looser.maxEtaMinutes, 30, 'the rule ETA is stricter');

  const tighter = mergePlans(base, { budget: 200, maxEtaMinutes: 20 }).parsed;
  assert.equal(tighter.budget, 200, 'the model budget is stricter');
  assert.equal(tighter.maxEtaMinutes, 20, 'the model ETA is stricter');

  const onlyModel = mergePlans(rules('something nice'), { budget: 450 }).parsed;
  assert.equal(onlyModel.budget, 450, 'a budget only the model saw is used');
});

test('the model names an intent only when the rules had none', () => {
  const unknown = mergePlans(rules('hmm'), { intent: 'track' }).parsed;
  assert.equal(unknown.intent, 'track');
  const known = mergePlans(rules('cancel my order'), { intent: 'order' }).parsed;
  assert.equal(known.intent, 'cancel', 'the rule intent is not overridden');
});

test('the model owns the language fields', () => {
  const { parsed, planner } = mergePlans(rules('something light'), { cuisine: 'South Indian', dishQuery: 'idli', quantity: 2 });
  assert.equal(planner, 'rules+gemini');
  assert.equal(parsed.cuisine, 'South Indian');
  assert.equal(parsed.dishQuery, 'idli');
  assert.equal(parsed.quantity, 2);
});
