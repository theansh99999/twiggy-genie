/**
 * Whole-flow tests.
 *
 * These are the ones to run after any change: they walk the paths a real user and a
 * grader take, over HTTP, against the real server, with the real MCP transport.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { authHeaders, findDish, mintUser, startTestServer } from './helpers.js';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

process.env.ORDER_SIM_SECONDS_PER_STAGE = '0.3';
const server = await startTestServer();
test.after(async () => {
  await server.close();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: Response): Promise<any> => res.json() as Promise<any>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('the full REST flow: search, menu, cart, preview, place, then track to DELIVERED', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });

  const search = await json(await fetch(`${server.baseUrl}/api/restaurants?limit=5`, { headers: authHeaders(user.token) }));
  assert.ok(search.results.length > 0);
  const restaurantId = search.results[0].id;

  const menu = await json(await fetch(`${server.baseUrl}/api/restaurants/${restaurantId}/menu`, { headers: authHeaders(user.token) }));
  assert.ok(menu.dishes.length > 0);
  const dish = menu.dishes.find((d: { safe: boolean }) => d.safe);
  assert.ok(dish, 'expected at least one safe dish');

  const added = await json(
    await fetch(`${server.baseUrl}/api/cart`, {
      method: 'POST',
      headers: authHeaders(user.token),
      body: JSON.stringify({ dish_id: dish.id, quantity: 1 }),
    }),
  );
  assert.equal(added.items.length, 1);

  const preview = await json(await fetch(`${server.baseUrl}/api/orders/preview`, { method: 'POST', headers: authHeaders(user.token) }));
  const placed = await json(
    await fetch(`${server.baseUrl}/api/orders`, {
      method: 'POST',
      headers: authHeaders(user.token),
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    }),
  );
  assert.equal(placed.status, 'PLACED');

  // The simulator moves the order on its own; watch it reach DELIVERED.
  const seen: string[] = [];
  for (let i = 0; i < 40; i++) {
    const tracked = await json(await fetch(`${server.baseUrl}/api/orders/${placed.order_id}`, { headers: authHeaders(user.token) }));
    if (seen[seen.length - 1] !== tracked.status) seen.push(tracked.status);
    if (tracked.status === 'DELIVERED') break;
    await sleep(200);
  }
  assert.deepEqual(seen, ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
});

test('the chat flow streams tool calls, a preview, a question and then the order', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', allergens: ['peanut'], city: 'Mumbai', budget: 600 });

  const readStream = async (message: string) => {
    const res = await fetch(`${server.baseUrl}/api/chat`, {
      method: 'POST',
      headers: authHeaders(user.token),
      body: JSON.stringify({ message }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    return text
      .split('\n\n')
      .map((frame) => frame.split('\n').find((l) => l.startsWith('data: ')))
      .filter((line): line is string => Boolean(line) && line !== 'data: [DONE]')
      .map((line) => JSON.parse(line.slice(6)));
  };

  const first = await readStream('get me a light veg lunch');
  const tools = first.filter((e) => e.type === 'tool').map((e) => e.name);
  assert.ok(tools.includes('search_restaurants'), 'expected a search tool call');
  assert.ok(tools.includes('preview_order'), 'expected a preview');
  const preview = first.find((e) => e.type === 'preview');
  assert.ok(preview?.preview?.confirmation_id, 'expected a confirmation id');
  assert.ok(first.some((e) => e.type === 'question'), 'expected the agent to ask before ordering');
  assert.equal(first.some((e) => e.type === 'order'), false, 'nothing may be ordered before the yes');

  const second = await readStream('yes, place it');
  const order = second.find((e) => e.type === 'order');
  assert.ok(order?.order?.id, 'expected an order after the yes');
  assert.equal(order.order.status, 'PLACED');
});

test('cancelling works before dispatch and is refused afterwards', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', city: 'Pune', budget: 500 });
  const dish = findDish('Pune', (d) => d.veg_type === 'veg' && d.allergens.length === 0);
  await fetch(`${server.baseUrl}/api/cart`, { method: 'POST', headers: authHeaders(user.token), body: JSON.stringify({ dish_id: dish.id }) });
  const preview = await json(await fetch(`${server.baseUrl}/api/orders/preview`, { method: 'POST', headers: authHeaders(user.token) }));
  const placed = await json(
    await fetch(`${server.baseUrl}/api/orders`, {
      method: 'POST',
      headers: authHeaders(user.token),
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    }),
  );

  const cancelled = await json(
    await fetch(`${server.baseUrl}/api/orders/${placed.order_id}/cancel`, { method: 'POST', headers: authHeaders(user.token) }),
  );
  assert.equal(cancelled.status, 'CANCELLED');

  // A second order that reaches the road cannot be cancelled any more.
  await fetch(`${server.baseUrl}/api/cart`, { method: 'POST', headers: authHeaders(user.token), body: JSON.stringify({ dish_id: dish.id }) });
  const again = await json(await fetch(`${server.baseUrl}/api/orders/preview`, { method: 'POST', headers: authHeaders(user.token) }));
  const second = await json(
    await fetch(`${server.baseUrl}/api/orders`, {
      method: 'POST',
      headers: authHeaders(user.token),
      body: JSON.stringify({ confirmation_id: again.confirmation_id }),
    }),
  );
  let status = 'PLACED';
  for (let i = 0; i < 30 && status !== 'OUT_FOR_DELIVERY' && status !== 'DELIVERED'; i++) {
    await sleep(200);
    status = (await json(await fetch(`${server.baseUrl}/api/orders/${second.order_id}`, { headers: authHeaders(user.token) }))).status;
  }
  assert.ok(['OUT_FOR_DELIVERY', 'DELIVERED'].includes(status), `expected dispatch, got ${status}`);
  const refused = await fetch(`${server.baseUrl}/api/orders/${second.order_id}/cancel`, { method: 'POST', headers: authHeaders(user.token) });
  assert.equal(refused.status, 409);
  assert.equal((await json(refused)).error, 'ORDER_NOT_CANCELLABLE');
});

test('one user cannot read another user order', async () => {
  const a = await mintUser(server.baseUrl, { diet: 'veg', city: 'Chennai' });
  const b = await mintUser(server.baseUrl, { diet: 'veg', city: 'Chennai' });
  const dish = findDish('Chennai', (d) => d.veg_type === 'veg' && d.allergens.length === 0);
  await fetch(`${server.baseUrl}/api/cart`, { method: 'POST', headers: authHeaders(a.token), body: JSON.stringify({ dish_id: dish.id }) });
  const preview = await json(await fetch(`${server.baseUrl}/api/orders/preview`, { method: 'POST', headers: authHeaders(a.token) }));
  const placed = await json(
    await fetch(`${server.baseUrl}/api/orders`, {
      method: 'POST',
      headers: authHeaders(a.token),
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    }),
  );

  const peek = await fetch(`${server.baseUrl}/api/orders/${placed.order_id}`, { headers: authHeaders(b.token) });
  assert.equal(peek.status, 404);
});

test('the web app is served from the same service', async () => {
  const page = await fetch(`${server.baseUrl}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /id="composer"/);
  assert.match(html, /id="cart-items"/);
  for (const asset of ['/app.js', '/app.css']) {
    const res = await fetch(`${server.baseUrl}${asset}`);
    assert.equal(res.status, 200, `${asset} should be served`);
  }
});

test('the eval harness still passes on every sample intent', async () => {
  const { stdout } = await run('npx', ['tsx', path.join(here, '../evals/run-evals.ts')], {
    cwd: path.join(here, '..'),
    timeout: 120_000,
  });
  assert.match(stdout, /task success\s+40\/40/);
  assert.match(stdout, /constraint violations\s+0/);
});
