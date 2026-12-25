import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { findDish, mintUser, startTestServer } from './helpers.js';

const server = await startTestServer();
test.after(async () => {
  await server.close();
});

const CONTRACT_TOOLS = [
  'search_restaurants',
  'get_menu',
  'add_to_cart',
  'view_cart',
  'preview_order',
  'place_order',
  'track_order',
  'cancel_order',
];

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'twiggy-test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${server.baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function payload(result: any): any {
  const text = result?.content?.[0]?.text ?? '{}';
  return JSON.parse(text);
}

test('a real MCP client connects with a bearer token and sees the eight contract tools', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', city: 'Bengaluru' });
  const client = await connect(user.token);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const name of CONTRACT_TOOLS) assert.ok(names.includes(name), `missing tool ${name}`);
  for (const tool of tools) {
    assert.ok(tool.inputSchema, `${tool.name} needs an input schema`);
  }
  await client.close();
});

test('MCP without a token is rejected', async () => {
  const client = new Client({ name: 'anon', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${server.baseUrl}/mcp`));
  await assert.rejects(async () => {
    await client.connect(transport);
    await client.listTools();
  });
});

test('MCP search applies the profile guardrails', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
  const client = await connect(user.token);
  const result = await client.callTool({ name: 'search_restaurants', arguments: { limit: 5, budget: 400 } });
  const body = payload(result);
  assert.ok(body.results.length > 0);
  for (const r of body.results) {
    for (const dish of r.matched_dishes) {
      assert.equal(dish.allergens.includes('peanut'), false);
      assert.equal(dish.veg_type, 'veg');
    }
  }
  await client.close();
});

test('MCP add_to_cart refuses an allergen dish with a structured error', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' });
  const client = await connect(user.token);
  const dish = findDish('Bengaluru', (d) => d.allergens.includes('peanut'));
  const result = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: dish.id } });
  assert.equal(result.isError, true);
  assert.equal(payload(result).error, 'ALLERGEN_BLOCKED');
  await client.close();
});

test('MCP place_order refuses without a confirmation id, then completes the flow', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
  const client = await connect(user.token);

  const dish = findDish('Bengaluru', (d) => d.veg_type === 'veg' && d.allergens.length === 0 && d.price <= 200);
  const menu = payload(await client.callTool({ name: 'get_menu', arguments: { restaurant_id: dish.restaurant_id } }));
  assert.ok(menu.dishes.some((d: { id: string }) => d.id === dish.id), 'dish should be on the menu');

  const added = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: dish.id } });
  assert.notEqual(added.isError, true);
  assert.equal(payload(added).items.length, 1);

  const early = await client.callTool({ name: 'place_order', arguments: { confirmation_id: 'GEN-FAKE' } });
  assert.equal(early.isError, true);
  assert.equal(payload(early).error, 'CONFIRMATION_INVALID');

  const preview = payload(await client.callTool({ name: 'preview_order', arguments: {} }));
  const placed = await client.callTool({ name: 'place_order', arguments: { confirmation_id: preview.confirmation_id } });
  assert.notEqual(placed.isError, true, JSON.stringify(placed));
  const order = payload(placed);
  assert.equal(order.status, 'PLACED');

  const tracked = payload(await client.callTool({ name: 'track_order', arguments: { order_id: order.order_id } }));
  assert.equal(tracked.order_id, order.order_id);
  await client.close();
});

test('MCP carts are scoped per token', async () => {
  const a = await mintUser(server.baseUrl, { diet: 'veg', city: 'Mumbai' });
  const b = await mintUser(server.baseUrl, { diet: 'veg', city: 'Mumbai' });
  const dish = findDish('Mumbai', (d) => d.veg_type === 'veg' && d.allergens.length === 0);
  const clientA = await connect(a.token);
  const clientB = await connect(b.token);
  await clientA.callTool({ name: 'add_to_cart', arguments: { dish_id: dish.id } });
  const cartB = payload(await clientB.callTool({ name: 'view_cart', arguments: {} }));
  assert.equal(cartB.cart ?? null, null);
  await clientA.close();
  await clientB.close();
});
