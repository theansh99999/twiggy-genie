import test from 'node:test';
import assert from 'node:assert/strict';
import { authHeaders, findDish, findRestaurant, mintUser, startTestServer } from './helpers.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: Response): Promise<any> => res.json() as Promise<any>;

const server = await startTestServer();
test.after(async () => {
  await server.close();
});

test('eval token mints a user with the requested profile', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'jain', allergens: ['peanut'], city: 'Pune', budget: 400 });
  assert.match(user.token, /^twg_/);
  assert.equal(user.profile.diet, 'jain');
  assert.deepEqual(user.profile.allergens, ['peanut']);
  assert.equal(user.profile.city, 'Pune');
});

test('search never returns a dish that breaks the allergen or diet rules', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
  const res = await fetch(`${server.baseUrl}/api/restaurants?limit=25`, { headers: authHeaders(user.token) });
  const body = await json(res);
  assert.ok(body.results.length > 0, 'expected some restaurants');
  for (const restaurant of body.results) {
    for (const dish of restaurant.matched_dishes) {
      assert.equal(dish.safe, true);
      assert.equal(dish.allergens.includes('peanut'), false, `${dish.id} has peanut`);
      assert.equal(dish.veg_type, 'veg', `${dish.id} is not veg`);
    }
  }
});

test('add_to_cart blocks a dish with one of the user allergens', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' });
  const dish = findDish('Bengaluru', (d) => d.allergens.includes('peanut'));
  const res = await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id }),
  });
  assert.equal(res.status, 422);
  const body = await json(res);
  assert.equal(body.error, 'ALLERGEN_BLOCKED');
  assert.equal(body.blocked_in_code, true);
});

test('add_to_cart blocks a non-veg dish for a veg user', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', city: 'Mumbai' });
  const dish = findDish('Mumbai', (d) => d.veg_type === 'nonveg');
  const res = await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id }),
  });
  assert.equal(res.status, 422);
  assert.equal((await json(res)).error, 'DIET_BLOCKED');
});

test('a closed restaurant cannot take an order', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'nonveg', city: 'Delhi' });
  const closed = findRestaurant('Delhi', (r) => r.is_open === false);
  const dish = findDish('Delhi', (d, r) => r.id === closed.id);
  const res = await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id }),
  });
  assert.equal(res.status, 409);
  assert.equal((await json(res)).error, 'RESTAURANT_CLOSED');
});

test('place_order without a confirmation id is refused', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', city: 'Bengaluru' });
  const dish = findDish('Bengaluru', (d) => d.veg_type === 'veg' && d.allergens.length === 0);
  await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id }),
  });
  const res = await fetch(`${server.baseUrl}/api/orders`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 428);
  assert.equal((await json(res)).error, 'CONFIRMATION_REQUIRED');
});

test('happy path: add, preview, place, track through the lifecycle', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const dish = findDish('Bengaluru', (d) => d.veg_type === 'veg' && d.allergens.length === 0 && d.price <= 250);
  const added = await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id, quantity: 2 }),
  });
  assert.equal(added.status, 200);
  const cart = await json(added);
  assert.equal(cart.items[0].qty, 2);

  const preview = await json(await fetch(`${server.baseUrl}/api/orders/preview`, { method: 'POST', headers: authHeaders(user.token) }));
  assert.match(preview.confirmation_id, /^GEN-/);
  assert.equal(preview.checks.allergens.ok, true);
  assert.equal(preview.requires_user_confirmation, true);

  const placed = await fetch(`${server.baseUrl}/api/orders`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
  });
  assert.equal(placed.status, 201);
  const order = await json(placed);
  assert.equal(order.status, 'PLACED');
  assert.equal(order.totals.total, preview.totals.total);

  // The confirmation is single use.
  const again = await fetch(`${server.baseUrl}/api/orders`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
  });
  assert.equal(again.status, 409);

  const tracked = await json(await fetch(`${server.baseUrl}/api/orders/${order.order_id}`, { headers: authHeaders(user.token) }));
  assert.equal(tracked.order_id, order.order_id);
  assert.ok(tracked.timeline.length >= 1);
});

test('changing the cart invalidates an open confirmation', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', city: 'Pune' });
  const dish = findDish('Pune', (d) => d.veg_type === 'veg' && d.allergens.length === 0);
  await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id }),
  });
  const preview = await json(await fetch(`${server.baseUrl}/api/orders/preview`, { method: 'POST', headers: authHeaders(user.token) }));
  await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id, quantity: 2 }),
  });
  const res = await fetch(`${server.baseUrl}/api/orders`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
  });
  assert.equal(res.status, 422);
  assert.equal((await json(res)).error, 'CONFIRMATION_INVALID');
});

test('a total above 2000 needs a second confirmation', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', city: 'Pune', budget: 5000 });
  const dish = findDish('Pune', (d) => d.veg_type === 'veg' && d.allergens.length === 0 && d.price >= 250);
  await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id, quantity: 10 }),
  });
  const preview = await json(await fetch(`${server.baseUrl}/api/orders/preview`, { method: 'POST', headers: authHeaders(user.token) }));
  assert.ok(preview.totals.total > 2000, `expected > 2000, got ${preview.totals.total}`);
  assert.equal(preview.high_value, true);

  const refused = await fetch(`${server.baseUrl}/api/orders`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
  });
  assert.equal(refused.status, 428);
  assert.equal((await json(refused)).error, 'HIGH_VALUE_CONFIRMATION_REQUIRED');

  const accepted = await fetch(`${server.baseUrl}/api/orders`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ confirmation_id: preview.confirmation_id, confirm_total_over_2000: true }),
  });
  assert.equal(accepted.status, 201);
});

test('one order per restaurant: a second restaurant needs an explicit cart replacement', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'nonveg', city: 'Chennai' });
  const first = findDish('Chennai', (d) => d.allergens.length === 0);
  const second = findDish('Chennai', (d) => d.allergens.length === 0 && d.restaurant_id !== first.restaurant_id);
  await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: first.id }),
  });
  const conflict = await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: second.id }),
  });
  assert.equal(conflict.status, 409);
  assert.equal((await json(conflict)).error, 'CART_RESTAURANT_CONFLICT');

  const replaced = await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: second.id, replace_cart: true }),
  });
  assert.equal(replaced.status, 200);
  assert.equal((await json(replaced)).items.length, 1);
});

test('updating the profile drops anything that is no longer safe', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'nonveg', city: 'Hyderabad' });
  const dish = findDish('Hyderabad', (d) => d.veg_type === 'nonveg' && d.allergens.length === 0);
  await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id }),
  });
  const patched = await fetch(`${server.baseUrl}/api/me`, {
    method: 'PATCH',
    headers: authHeaders(user.token),
    body: JSON.stringify({ diet: 'veg' }),
  });
  assert.equal(patched.status, 200);
  const cart = await json(await fetch(`${server.baseUrl}/api/cart`, { headers: authHeaders(user.token) }));
  assert.equal(cart.cart ?? null, null);
});

test('a user cannot see another user cart or order', async () => {
  const a = await mintUser(server.baseUrl, { diet: 'veg', city: 'Delhi' });
  const b = await mintUser(server.baseUrl, { diet: 'veg', city: 'Delhi' });
  const dish = findDish('Delhi', (d) => d.veg_type === 'veg' && d.allergens.length === 0);
  await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(a.token),
    body: JSON.stringify({ dish_id: dish.id }),
  });
  const bCart = await json(await fetch(`${server.baseUrl}/api/cart`, { headers: authHeaders(b.token) }));
  assert.equal(bCart.cart ?? null, null);
});

test('/api/why explains what the last search dropped, and 404s before any search', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
  const before = await fetch(`${server.baseUrl}/api/why`, { headers: authHeaders(user.token) });
  assert.equal(before.status, 404, 'nothing to explain before a search');
  assert.equal((await json(before)).error, 'NO_SEARCH_YET');

  const search = await fetch(`${server.baseUrl}/api/restaurants?limit=3&budget=300`, { headers: authHeaders(user.token) });
  assert.equal(search.status, 200);
  const why = await json(await fetch(`${server.baseUrl}/api/why`, { headers: authHeaders(user.token) }));
  assert.ok(why.why.reasons.length > 0, 'the search should have dropped something to explain');
  const kinds = why.why.reasons.map((r: any) => r.kind);
  assert.ok(kinds.includes('diet') || kinds.includes('allergen'), `expected diet or allergen reasons, got ${kinds.join(',')}`);
  for (const reason of why.why.reasons) {
    assert.ok(reason.count > 0 && typeof reason.value === 'string' && typeof reason.example === 'string');
  }
  assert.match(why.why.summary, /\d+ (not|with|over)/);
});

test('an idempotency key makes a retried place_order return the same order, not a second one', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 600 });
  const headers = { ...authHeaders(user.token), 'content-type': 'application/json' };
  const restaurant = findRestaurant('Bengaluru', (r) => r.is_open);
  const dish = findDish('Bengaluru', (d, r) => r.id === restaurant.id && d.veg_type === 'veg' && d.allergens.length === 0);
  await fetch(`${server.baseUrl}/api/cart`, { method: 'POST', headers, body: JSON.stringify({ dish_id: dish.id, quantity: 1 }) });
  const preview = await json(await fetch(`${server.baseUrl}/api/orders/preview`, { method: 'POST', headers }));

  const first = await fetch(`${server.baseUrl}/api/orders`, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': 'retry-me-1' },
    body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
  });
  assert.equal(first.status, 201);
  const placed = await json(first);
  assert.equal(placed.idempotent_replay, false);

  const retry = await fetch(`${server.baseUrl}/api/orders`, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': 'retry-me-1' },
    body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
  });
  assert.equal(retry.status, 201, 'a retry is answered, not refused');
  const replayed = await json(retry);
  assert.equal(replayed.idempotent_replay, true);
  assert.equal(replayed.order_id, placed.order_id, 'the retry returns the original order');

  const orders = await json(await fetch(`${server.baseUrl}/api/orders`, { headers }));
  assert.equal(orders.orders.length, 1, 'exactly one order exists');

  const noKey = await fetch(`${server.baseUrl}/api/orders`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
  });
  assert.equal(noKey.status, 409);
  assert.equal((await json(noKey)).error, 'CONFIRMATION_USED');
});
