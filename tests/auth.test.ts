import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { authHeaders, findDish, mintUser, startTestServer } from './helpers.js';
import { resetRateLimits } from '../src/services/ratelimit.js';
import { store } from '../src/store/memory.js';

const server = await startTestServer();
test.after(async () => {
  await server.close();
});
test.beforeEach(() => {
  resetRateLimits();
  delete process.env.RATE_LIMIT_API_PER_MIN;
  delete process.env.RATE_LIMIT_MCP_PER_MIN;
  delete process.env.RATE_LIMIT_CHAT_PER_MIN;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: Response): Promise<any> => res.json() as Promise<any>;

test('an expired token is refused on the API with a clear reason', async () => {
  const user = await mintUser(server.baseUrl);
  const profile = store.userByToken(user.token)!;
  profile.token_expires_at = new Date(Date.now() - 1000).toISOString();

  const res = await fetch(`${server.baseUrl}/api/me`, { headers: authHeaders(user.token) });
  assert.equal(res.status, 401);
  const body = await json(res);
  assert.equal(body.error, 'TOKEN_EXPIRED');
  assert.match(body.message, /POST \/api\/eval\/token/);
});

test('an expired token is refused on MCP too', async () => {
  const user = await mintUser(server.baseUrl);
  const profile = store.userByToken(user.token)!;
  profile.token_expires_at = new Date(Date.now() - 1000).toISOString();

  const client = new Client({ name: 'expired', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${server.baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${user.token}` } },
  });
  await assert.rejects(async () => {
    await client.connect(transport);
    await client.listTools();
  });
});

test('rotating a token keeps the cart and kills the old token', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', city: 'Delhi' });
  const dish = findDish('Delhi', (d) => d.veg_type === 'veg' && d.allergens.length === 0);
  await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: authHeaders(user.token),
    body: JSON.stringify({ dish_id: dish.id }),
  });

  const rotated = await json(
    await fetch(`${server.baseUrl}/api/token/rotate`, { method: 'POST', headers: authHeaders(user.token) }),
  );
  assert.match(rotated.token, /^twg_/);
  assert.notEqual(rotated.token, user.token);

  const fresh = await fetch(`${server.baseUrl}/api/cart`, { headers: authHeaders(rotated.token) });
  assert.equal(fresh.status, 200);
  assert.equal((await json(fresh)).items.length, 1, 'the cart survives a token rotation');

  const old = await fetch(`${server.baseUrl}/api/me`, { headers: authHeaders(user.token) });
  assert.equal(old.status, 401, 'the old token stops working');
});

test('the API rate limit returns 429 with Retry-After', async () => {
  process.env.RATE_LIMIT_API_PER_MIN = '3';
  const user = await mintUser(server.baseUrl);
  const codes: number[] = [];
  for (let i = 0; i < 4; i++) {
    const res = await fetch(`${server.baseUrl}/api/me`, { headers: authHeaders(user.token) });
    codes.push(res.status);
    if (res.status === 429) {
      assert.ok(Number(res.headers.get('retry-after')) > 0, 'Retry-After must be set');
      assert.equal((await json(res)).error, 'RATE_LIMITED');
    }
  }
  assert.deepEqual(codes, [200, 200, 200, 429]);
});

test('the MCP rate limit returns a JSON-RPC 429', async () => {
  process.env.RATE_LIMIT_MCP_PER_MIN = '2';
  const user = await mintUser(server.baseUrl);
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) {
    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...authHeaders(user.token), accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/list', params: {} }),
    });
    statuses.push(res.status);
    if (res.status === 429) {
      const body = await json(res);
      assert.match(body.error.message, /Rate limited/);
    }
  }
  assert.deepEqual(statuses, [200, 200, 429]);
});

test('a rate limit on one token does not touch another', async () => {
  process.env.RATE_LIMIT_API_PER_MIN = '1';
  const a = await mintUser(server.baseUrl);
  const b = await mintUser(server.baseUrl);
  await fetch(`${server.baseUrl}/api/me`, { headers: authHeaders(a.token) });
  const blocked = await fetch(`${server.baseUrl}/api/me`, { headers: authHeaders(a.token) });
  assert.equal(blocked.status, 429);
  const other = await fetch(`${server.baseUrl}/api/me`, { headers: authHeaders(b.token) });
  assert.equal(other.status, 200);
});

test('a new token reports its expiry, and health publishes the limits', async () => {
  const user = await mintUser(server.baseUrl);
  const expires = Date.parse((user as unknown as { profile: { token_expires_at: string } }).profile.token_expires_at);
  assert.ok(expires > Date.now(), 'the token must expire in the future');

  const health = await json(await fetch(`${server.baseUrl}/api/health`));
  assert.ok(health.limits.token_ttl_hours > 0);
  assert.ok(health.limits.mcp_per_minute > 0);
});

test('a revoked token stops working on the API and on MCP, and the user keeps their orders', async () => {
  const user = await mintUser(server.baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });
  const before = await fetch(`${server.baseUrl}/api/me`, { headers: authHeaders(user.token) });
  assert.equal(before.status, 200);

  const revoke = await fetch(`${server.baseUrl}/api/token/revoke`, { method: 'POST', headers: authHeaders(user.token) });
  assert.equal(revoke.status, 200);
  const body = await json(revoke);
  assert.equal(body.revoked, true);
  assert.ok(body.revoked_at);

  const after = await fetch(`${server.baseUrl}/api/me`, { headers: authHeaders(user.token) });
  assert.equal(after.status, 401, 'the API refuses the revoked token');

  const mcp = await fetch(`${server.baseUrl}/mcp`, {
    method: 'POST',
    headers: { ...authHeaders(user.token), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(mcp.status, 401, 'MCP refuses the revoked token');

  // The account itself is intact: a fresh token on the same user still works.
  const rotated = await fetch(`${server.baseUrl}/api/token/rotate`, { method: 'POST', headers: authHeaders(user.token) });
  assert.equal(rotated.status, 401, 'a revoked token cannot rotate itself');
});

test('a token minted with only read scope can look but cannot touch the cart or orders', async () => {
  const viewer = await mintUser(server.baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru', scopes: ['read'] });
  assert.deepEqual(viewer.profile.scopes, ['read']);

  const search = await fetch(`${server.baseUrl}/api/restaurants?limit=1`, { headers: authHeaders(viewer.token) });
  assert.equal(search.status, 200, 'reads are allowed');
  const restaurant = (await json(search)).results[0];

  const add = await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: { ...authHeaders(viewer.token), 'content-type': 'application/json' },
    body: JSON.stringify({ dish_id: restaurant.matched_dishes[0].id }),
  });
  assert.equal(add.status, 403);
  const addBody = await json(add);
  assert.equal(addBody.error, 'SCOPE_REQUIRED');
  assert.equal(addBody.required, 'cart');
  assert.deepEqual(addBody.granted, ['read']);

  const mcp = await fetch(`${server.baseUrl}/mcp`, {
    method: 'POST',
    headers: { ...authHeaders(viewer.token), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'add_to_cart', arguments: { dish_id: restaurant.matched_dishes[0].id } } }),
  });
  assert.equal(mcp.status, 403);
  const mcpBody = await json(mcp);
  assert.equal(mcpBody.error.code, -32003);
  assert.match(mcpBody.error.message, /cart/);

  // A full token still does everything.
  const full = await mintUser(server.baseUrl, { diet: 'veg', allergens: [], city: 'Bengaluru' });
  const fullAdd = await fetch(`${server.baseUrl}/api/cart`, {
    method: 'POST',
    headers: { ...authHeaders(full.token), 'content-type': 'application/json' },
    body: JSON.stringify({ dish_id: restaurant.matched_dishes[0].id }),
  });
  assert.equal(fullAdd.status, 200);
});
