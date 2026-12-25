// Persistence check against a live deployment: seed an order and a cart, then verify after a restart.
const BASE = process.argv[2] ?? 'https://twiggy-genie-wjnk.onrender.com';
const MODE = process.argv[3] ?? 'seed';
const fs = await import('node:fs');
const STATE = '/tmp/persist-check.json';
const api = async (path, token, init = {}) => {
  const res = await fetch(BASE + path, { headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...init });
  return { status: res.status, body: await res.json().catch(() => null) };
};

if (MODE === 'seed') {
  const mint = await api('/api/eval/token', null, { method: 'POST', body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 600 }) });
  const token = mint.body.token;
  const search = await api('/api/restaurants?limit=1', token);
  const orderDish = search.body.results[0].matched_dishes[0].id;
  await api('/api/cart', token, { method: 'POST', body: JSON.stringify({ dish_id: orderDish }) });
  const preview = await api('/api/orders/preview', token, { method: 'POST' });
  const placed = await api('/api/orders', token, { method: 'POST', body: JSON.stringify({ confirmation_id: preview.body.confirmation_id }) });
  const cartSearch = await api('/api/restaurants?limit=2', token);
  const cartDish = cartSearch.body.results[1].matched_dishes[0].id;
  const cart = await api('/api/cart', token, { method: 'POST', body: JSON.stringify({ dish_id: cartDish, quantity: 2 }) });
  const state = { token, orderId: placed.body.order_id, orderTotal: placed.body.totals.total, cartDish, cartLines: cart.body.items.length, seededAt: new Date().toISOString() };
  fs.writeFileSync(STATE, JSON.stringify(state));
  console.log('seeded', JSON.stringify(state));
} else {
  const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const health = await api('/api/health');
  const order = await api(`/api/orders/${s.orderId}`, s.token);
  const cart = await api('/api/cart', s.token);
  console.log(JSON.stringify({
    seededAt: s.seededAt,
    health: { status: health.body.status, persistence: health.body.persistence, store: health.body.store },
    order: { id: s.orderId, status: order.body?.status, total: order.body?.totals?.total, expectedTotal: s.orderTotal, survives: order.body?.status !== undefined },
    cart: { lines: cart.body?.items?.length, items: cart.body?.items?.map((i) => `${i.name} x${i.quantity}`), survives: (cart.body?.items?.length ?? 0) > 0 },
  }, null, 2));
}
