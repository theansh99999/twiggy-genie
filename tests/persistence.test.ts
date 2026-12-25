/**
 * Persistence tests against an in-process Postgres (pg-mem), so the SQL the deployed
 * app will run is exercised without needing a live database.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { newDb } from 'pg-mem';
import { connectPostgres } from '../src/store/postgres.js';
import { flush, record, setSink, persistenceStats, forget, resetPersistenceForTests } from '../src/store/persistence.js';
import { store } from '../src/store/memory.js';
import { createUser, addToCart, previewOrder, placeOrder } from '../src/services/commerce.js';
import { dataset } from '../src/data/dataset.js';

test.afterEach(() => {
  resetPersistenceForTests();
  store.resetForTests();
});

async function freshSink() {
  // A fresh in-memory Postgres per test keeps the SQL paths independent.
  const adapter = newDb().adapters.createPg();
  const pool = new adapter.Pool();
  return { pool, sink: await connectPostgres(pool as never) };
}

test('rows written through the store come back after a simulated restart', async () => {
  const { sink } = await freshSink();
  setSink(sink);

  const profile = createUser({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const dish = dataset.dishes.find((d) => {
    const r = dataset.restaurantById.get(d.restaurant_id);
    return r?.city === 'Bengaluru' && d.veg_type === 'veg' && d.allergens.length === 0;
  })!;
  addToCart(profile, { dish_id: dish.id, quantity: 2 });
  const preview = previewOrder(profile);
  const order = placeOrder(profile, { confirmation_id: preview.confirmation_id });
  await flush();

  // Restart: drop everything in memory, then load from Postgres.
  store.resetForTests();
  const rows = await sink.hydrate();
  assert.ok(rows.length >= 3, `expected user, order and confirmation rows, got ${rows.length}`);
  store.hydrate(rows);

  const restoredUser = store.userByToken(profile.token);
  assert.ok(restoredUser, 'the user and its token survive a restart');
  assert.equal(restoredUser!.id, profile.id);
  const restoredOrder = store.getOrder(order.id);
  assert.ok(restoredOrder, 'the order survives a restart');
  assert.equal(restoredOrder!.status, 'PLACED');
  assert.equal(restoredOrder!.totals.total, order.totals.total);
});

test('a cart that is cleared does not come back', async () => {
  const { sink } = await freshSink();
  setSink(sink);
  const profile = createUser({ diet: 'veg', city: 'Pune' });
  const dish = dataset.dishes.find((d) => {
    const r = dataset.restaurantById.get(d.restaurant_id);
    return r?.city === 'Pune' && d.veg_type === 'veg' && d.allergens.length === 0;
  })!;
  addToCart(profile, { dish_id: dish.id });
  await flush();
  store.clearCart(profile.id);
  await flush();

  const rows = await sink.hydrate();
  assert.equal(rows.filter((r) => r.kind === 'cart').length, 0);
});

test('nothing is written when no sink is configured', async () => {
  resetPersistenceForTests();
  const profile = createUser({ diet: 'veg', city: 'Delhi' });
  record('user', profile.id, profile);
  forget('user', profile.id);
  assert.equal(persistenceStats().enabled, false);
  assert.equal(persistenceStats().written, 0);
});

test('a failing sink does not throw into the request path', async () => {
  setSink({
    async upsert() {
      throw new Error('database is down');
    },
    async remove() {
      throw new Error('database is down');
    },
  });
  const profile = createUser({ diet: 'veg', city: 'Chennai' });
  record('user', profile.id, profile);
  await flush();
  assert.ok(persistenceStats().failed >= 1, 'the failure is counted, not thrown');
  assert.equal(persistenceStats().pending, 0, 'the queue drains instead of growing forever');
});
