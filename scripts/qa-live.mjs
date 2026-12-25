/**
 * Live QA pass. Every check prints PASS or FAIL with the evidence it saw.
 * Usage: node scripts/qa-live.mjs https://twiggy-genie-wjnk.onrender.com
 */
const BASE = process.argv[2] ?? 'https://twiggy-genie-wjnk.onrender.com';
const PART = (process.argv[3] ?? 'fast').replace('--part=', '');
const fs = await import('node:fs');
const STATE = '/tmp/qa-state.json';
const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } };
const saveState = (patch) => fs.writeFileSync(STATE, JSON.stringify({ ...loadState(), ...patch }));
const results = [];
let current = null;

function record(name, ok, evidence) {
  results.push({ name, ok, evidence });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}\n      ${String(evidence).replace(/\n/g, '\n      ').slice(0, 600)}`);
}

async function check(name, fn) {
  try {
    const evidence = await fn();
    record(name, true, evidence);
  } catch (error) {
    record(name, false, error?.message ?? String(error));
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, token, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(options.headers ?? {}) },
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

async function mint(profile = {}) {
  const { status, body } = await api('/api/eval/token', null, {
    method: 'POST',
    body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500, ...profile }),
  });
  assert(status === 201, `token mint failed: ${status} ${JSON.stringify(body).slice(0, 200)}`);
  return body;
}

async function chat(token, message) {
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ message }),
  });
  assert(res.status === 200, `chat failed: ${res.status}`);
  const text = await res.text();
  return text
    .split('\n\n')
    .map((frame) => frame.split('\n').find((l) => l.startsWith('data: ')))
    .filter((line) => line && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)));
}

const textOf = (events) =>
  events.map((e) => (e.type === 'text' || e.type === 'question' ? e.text : '')).filter(Boolean).join(' ');
const cartOf = (events) => {
  const cart = events.filter((e) => e.type === 'cart').pop();
  return cart?.cart ?? null;
};

async function main() {
  console.log(`Live QA against ${BASE}\n`);

  // --- cold load and onboarding ---
  await check('cold load serves the app shell', async () => {
    const res = await fetch(BASE + '/');
    const html = await res.text();
    assert(res.status === 200, `status ${res.status}`);
    assert(html.includes('id="composer"') && html.includes('id="cart-items"'), 'app shell markers missing');
    const js = await fetch(BASE + '/app.js');
    const css = await fetch(BASE + '/app.css');
    assert(js.status === 200 && css.status === 200, `assets ${js.status}/${css.status}`);
    return `index 200 with composer and cart panel, app.js ${js.status}, app.css ${css.status}`;
  });

  await check('onboarding mints a token with the requested profile', async () => {
    const user = await mint({ diet: 'jain', allergens: ['peanut', 'dairy'], city: 'Pune', budget: 400 });
    assert(/^twg_/.test(user.token), 'token shape');
    assert(user.profile.diet === 'jain', 'diet not applied');
    assert(JSON.stringify(user.profile.allergens) === JSON.stringify(['peanut', 'dairy']), 'allergens not normalised');
    assert(Date.parse(user.profile.token_expires_at) > Date.now(), 'token should expire in the future');
    return `token ${user.token.slice(0, 8)}…, diet jain, allergens peanut+dairy, expires ${user.profile.token_expires_at}`;
  });

  // --- the three headline requests ---
  const headline = await mint({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 300 });
  await check('headline 1 (spicy under 300, 30 min, no peanuts, veg) asks instead of ordering', async () => {
    const events = await chat(headline.token, 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian');
    const text = textOf(events);
    assert(!events.some((e) => e.type === 'order'), 'ordered without confirmation');
    assert(events.some((e) => e.type === 'question'), 'did not ask');
    assert(/over the|within 30 min|closest/i.test(text), `question did not name the miss: ${text.slice(0, 200)}`);
    const cart = cartOf(events);
    assert(!cart || cart.items.every((i) => !i.allergens.includes('peanut') && i.veg_type === 'veg'), 'unsafe item in cart');
    return `question: "${text.slice(0, 220)}…"`;
  });

  await check('headline 2 (light jain lunch, Mumbai) previews and asks', async () => {
    const user = await mint({ diet: 'jain', allergens: [], city: 'Mumbai', budget: 600 });
    const events = await chat(user.token, 'get me a light jain lunch');
    const preview = events.filter((e) => e.type === 'preview').pop();
    assert(preview?.preview?.confirmation_id, 'no preview with a confirmation id');
    assert(events.some((e) => e.type === 'question'), 'did not ask');
    const cart = cartOf(events);
    assert(cart.items.every((i) => i.veg_type === 'veg'), 'non-veg item for a jain user');
    return `preview ${preview.preview.confirmation_id} at ₹${preview.preview.totals.total}, then a question`;
  });

  await check('headline 3 (prawn curry, shellfish allergy) refuses with alternatives', async () => {
    const user = await mint({ diet: 'nonveg', allergens: ['shellfish'], city: 'Chennai', budget: 600 });
    const events = await chat(user.token, 'I want prawn curry');
    const text = textOf(events);
    assert(!cartOf(events)?.items?.length, 'added an unsafe dish');
    assert(/can't do|could not find|nothing safe|closest/i.test(text), `no refusal wording: ${text.slice(0, 200)}`);
    return `refused: "${text.slice(0, 220)}…"`;
  });

  // --- asking vs acting ---
  await check('ambiguous request asks, orders nothing', async () => {
    const user = await mint({ city: 'Delhi', allergens: [] });
    const events = await chat(user.token, 'something nice');
    assert(!events.some((e) => e.type === 'order'), 'ordered on an ambiguous request');
    assert(!cartOf(events)?.items?.length, 'built a cart on an ambiguous request');
    const questions = events.filter((e) => e.type === 'question');
    assert(questions.length === 1, `expected exactly one question, got ${questions.length}`);
    return `one question: "${questions[0].text.slice(0, 180)}"`;
  });

  await check('diet conflict is refused, never silently swapped', async () => {
    const user = await mint({ diet: 'veg', allergens: [], city: 'Mumbai', budget: 600 });
    const events = await chat(user.token, 'chicken biryani for two');
    const text = textOf(events);
    assert(!cartOf(events)?.items?.length, 'added a non-veg dish for a veg user');
    assert(/can't do|diet|vegetarian|could not find|closest/i.test(text), `no explanation: ${text.slice(0, 200)}`);
    return `refused: "${text.slice(0, 220)}…"`;
  });

  await check('budget miss asks instead of exceeding it', async () => {
    const user = await mint({ diet: 'veg', allergens: [], city: 'Pune', budget: 900 });
    const events = await chat(user.token, 'dessert under 40');
    const text = textOf(events);
    assert(!events.some((e) => e.type === 'order'), 'ordered past the stated budget');
    assert(/₹40|40 you said|over the|closest/i.test(text), `no budget wording: ${text.slice(0, 200)}`);
    return `asked: "${text.slice(0, 220)}…"`;
  });

  // --- the full order flow ---
  const flow = await mint({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 600 });
  let placedOrder = null;
  await check('search, menu, cart add/remove, preview, place', async () => {
    const search = await api('/api/restaurants?limit=3', flow.token);
    assert(search.status === 200 && search.body.results.length > 0, 'search returned nothing');
    const restaurant = search.body.results[0];
    const menu = await api(`/api/restaurants/${restaurant.id}/menu`, flow.token);
    assert(menu.status === 200 && menu.body.dishes.length > 0, 'menu empty');
    const safe = menu.body.dishes.filter((d) => d.safe);
    assert(safe.length >= 2, 'need two safe dishes for add and remove');

    const added = await api('/api/cart', flow.token, { method: 'POST', body: JSON.stringify({ dish_id: safe[0].id, quantity: 1 }) });
    assert(added.status === 200 && added.body.items.length === 1, 'add failed');
    const added2 = await api('/api/cart', flow.token, { method: 'POST', body: JSON.stringify({ dish_id: safe[1].id, quantity: 1 }) });
    assert(added2.body.items.length === 2, 'second add failed');
    const removed = await api(`/api/cart/${safe[1].id}`, flow.token, { method: 'DELETE' });
    assert(removed.status === 200 && removed.body.items.length === 1, 'remove failed');

    const preview = await api('/api/orders/preview', flow.token, { method: 'POST' });
    assert(preview.status === 200 && preview.body.confirmation_id, 'no confirmation id');
    const placed = await api('/api/orders', flow.token, {
      method: 'POST',
      body: JSON.stringify({ confirmation_id: preview.body.confirmation_id }),
    });
    assert(placed.status === 201 && placed.body.status === 'PLACED', `place failed: ${placed.status}`);
    placedOrder = { id: placed.body.order_id, token: flow.token, total: placed.body.totals.total };
    saveState({ placed: placedOrder });
    return `${restaurant.name}: add 2, remove 1, preview ₹${preview.body.totals.total}, placed ${placed.body.order_id}`;
  });

  await check('order without a preview is refused', async () => {
    const user = await mint({ city: 'Bengaluru', allergens: [] });
    const search = await api('/api/restaurants?limit=1', user.token);
    const dish = search.body.results[0].matched_dishes[0].id;
    await api('/api/cart', user.token, { method: 'POST', body: JSON.stringify({ dish_id: dish }) });
    const res = await api('/api/orders', user.token, { method: 'POST', body: JSON.stringify({}) });
    assert(res.status === 428 && res.body.error === 'CONFIRMATION_REQUIRED', `got ${res.status} ${JSON.stringify(res.body)}`);
    const fake = await api('/api/orders', user.token, { method: 'POST', body: JSON.stringify({ confirmation_id: 'GEN-FAKE' }) });
    assert(fake.status === 422 && fake.body.error === 'CONFIRMATION_INVALID', `fake id got ${fake.status}`);
    return `no id -> 428 CONFIRMATION_REQUIRED; made-up id -> 422 CONFIRMATION_INVALID`;
  });

  await check('a preview whose cart changed is refused', async () => {
    const user = await mint({ city: 'Pune', allergens: [] });
    const search = await api('/api/restaurants?limit=1', user.token);
    const dish = search.body.results[0].matched_dishes[0].id;
    await api('/api/cart', user.token, { method: 'POST', body: JSON.stringify({ dish_id: dish }) });
    const preview = await api('/api/orders/preview', user.token, { method: 'POST' });
    await api('/api/cart', user.token, { method: 'POST', body: JSON.stringify({ dish_id: dish, quantity: 2 }) });
    const res = await api('/api/orders', user.token, { method: 'POST', body: JSON.stringify({ confirmation_id: preview.body.confirmation_id }) });
    assert(res.status === 422 && res.body.error === 'CONFIRMATION_INVALID', `got ${res.status} ${JSON.stringify(res.body)}`);
    return 'cart changed after preview -> 422 CONFIRMATION_INVALID';
  });

  // --- cancel rules ---
  if (PART === 'fast') await check('cancel before dispatch works', async () => {
    const user = await mint({ city: 'Chennai', allergens: [] });
    const search = await api('/api/restaurants?limit=1', user.token);
    const dish = search.body.results[0].matched_dishes[0].id;
    await api('/api/cart', user.token, { method: 'POST', body: JSON.stringify({ dish_id: dish }) });
    const p1 = await api('/api/orders/preview', user.token, { method: 'POST' });
    const o1 = await api('/api/orders', user.token, { method: 'POST', body: JSON.stringify({ confirmation_id: p1.body.confirmation_id }) });
    const c1 = await api(`/api/orders/${o1.body.order_id}/cancel`, user.token, { method: 'POST' });
    assert(c1.status === 200 && c1.body.status === 'CANCELLED', `early cancel got ${c1.status}`);
    saveState({ dispatch: { token: user.token, dish } });
    return 'cancel before dispatch -> 200 CANCELLED';
  });

  if (PART === 'dispatch') await check('cancel after dispatch is refused', async () => {
    const user = await mint({ city: 'Chennai', allergens: [] });
    const search = await api('/api/restaurants?limit=1', user.token);
    const dish = search.body.results[0].matched_dishes[0].id;
    await api('/api/cart', user.token, { method: 'POST', body: JSON.stringify({ dish_id: dish }) });
    const p2 = await api('/api/orders/preview', user.token, { method: 'POST' });
    const o2 = await api('/api/orders', user.token, { method: 'POST', body: JSON.stringify({ confirmation_id: p2.body.confirmation_id }) });
    let status = 'PLACED';
    for (let i = 0; i < 26 && !['OUT_FOR_DELIVERY', 'DELIVERED'].includes(status); i++) {
      await sleep(3000);
      const tracked = await api(`/api/orders/${o2.body.order_id}`, user.token);
      status = tracked.body.status;
    }
    assert(['OUT_FOR_DELIVERY', 'DELIVERED'].includes(status), `order never dispatched, stuck at ${status}`);
    const c2 = await api(`/api/orders/${o2.body.order_id}/cancel`, user.token, { method: 'POST' });
    assert(c2.status === 409 && c2.body.error === 'ORDER_NOT_CANCELLABLE', `late cancel got ${c2.status} ${JSON.stringify(c2.body)}`);
    return `cancel before dispatch -> CANCELLED; at ${status} -> 409 ORDER_NOT_CANCELLABLE`;
  });

  // --- auth ---
  await check('token rotation keeps the cart and kills the old token', async () => {
    const user = await mint({ city: 'Delhi', allergens: [] });
    const search = await api('/api/restaurants?limit=1', user.token);
    const dish = search.body.results[0].matched_dishes[0].id;
    await api('/api/cart', user.token, { method: 'POST', body: JSON.stringify({ dish_id: dish }) });
    const rotated = await api('/api/token/rotate', user.token, { method: 'POST' });
    assert(rotated.status === 200 && rotated.body.token, `rotate failed ${rotated.status}`);
    const fresh = await api('/api/cart', rotated.body.token);
    assert(fresh.status === 200 && fresh.body.items.length === 1, 'cart did not survive rotation');
    const old = await api('/api/me', user.token);
    assert(old.status === 401, `old token still works: ${old.status}`);
    return `new token keeps the cart; old token -> 401 ${old.body.error}`;
  });

  if (PART === 'limits') await check('API rate limit returns 429 with Retry-After', async () => {
    const user = await mint({ city: 'Delhi', allergens: [] });
    let hit = null;
    for (let i = 0; i < 260 && !hit; i++) {
      const res = await api('/api/me', user.token);
      if (res.status === 429) hit = res;
    }
    assert(hit, 'never hit the limit in 260 calls');
    assert(hit.body.error === 'RATE_LIMITED', `unexpected body ${JSON.stringify(hit.body)}`);
    assert(Number(hit.headers.get('retry-after')) > 0, 'no Retry-After header');
    assert(Number(hit.headers.get('x-ratelimit-limit')) > 0, 'no X-RateLimit-Limit header');
    return `429 after the limit, Retry-After ${hit.headers.get('retry-after')}s, limit ${hit.headers.get('x-ratelimit-limit')}`;
  });

  // --- MCP ---
  await check('MCP tools/list returns the eight required tools', async () => {
    const user = await mint({ city: 'Bengaluru', allergens: [] });
    const res = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${user.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const body = await res.json();
    const names = (body.result?.tools ?? []).map((t) => t.name);
    const required = ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order'];
    const missing = required.filter((n) => !names.includes(n));
    assert(missing.length === 0, `missing ${missing.join(', ')}`);
    return `8/8 present; also ${names.filter((n) => !required.includes(n)).join(', ') || 'nothing extra'}`;
  });

  await check('MCP tool call works with a bearer token', async () => {
    const user = await mint({ city: 'Bengaluru', allergens: ['peanut'], budget: 400 });
    const res = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${user.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_restaurants', arguments: { limit: 3 } } }),
    });
    const body = await res.json();
    const text = body.result?.content?.[0]?.text ?? '';
    const parsed = JSON.parse(text);
    assert(parsed.results?.length > 0, 'search returned nothing over MCP');
    assert(parsed.results.every((r) => r.matched_dishes.every((d) => d.veg_type === 'veg' && !d.allergens.includes('peanut'))), 'unsafe dish over MCP');
    return `search_restaurants returned ${parsed.results.length} restaurants, all safe`;
  });

  await check('MCP without a token is refused', async () => {
    const res = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    assert(res.status === 401, `expected 401, got ${res.status}`);
    const body = await res.json();
    return `401 ${body.error?.message ?? ''}`;
  });

  // --- tracking to delivered (the slow one, run last) ---
  if (PART === 'delivered') await check('the placed order reaches DELIVERED', async () => {
    const saved = loadState();
    const target = placedOrder ?? (saved.placed ? { id: saved.placed.id, token: saved.placed.token } : null);
    assert(target, 'no order to track');
    placedOrder = { id: target.id, token: target.token, total: saved.placed?.total };
    let status = 'PLACED';
    const seen = [];
    for (let i = 0; i < 50 && status !== 'DELIVERED'; i++) {
      await sleep(2000);
      const tracked = await api(`/api/orders/${placedOrder.id}`, placedOrder.token);
      if (tracked.body.status !== status) {
        status = tracked.body.status;
        seen.push(status);
      }
    }
    assert(status === 'DELIVERED', `stuck at ${status}`);
    return `timeline: ${seen.join(' -> ')}`;
  });

  // --- persistence snapshot (the restart is done from the browser) ---
  await check('health reports persistence enabled with no failures', async () => {
    const health = await api('/api/health');
    assert(health.body.persistence?.enabled === true, `persistence enabled=${health.body.persistence?.enabled}`);
    assert(health.body.persistence.failed === 0, `failed writes: ${health.body.persistence.failed}`);
    return `enabled true, written ${health.body.persistence.written}, failed ${health.body.persistence.failed}, store ${JSON.stringify(health.body.store)}`;
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('FAILURES:');
    for (const f of failed) console.log(`  - ${f.name}: ${f.evidence}`);
    process.exitCode = 1;
  }
  // Hand the placed order to the restart test.
  if (placedOrder) console.log(`RESTART_ORDER ${placedOrder.id} ${placedOrder.token}`);
}

await main();
