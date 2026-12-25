// Live order lifecycle QA: place an order, watch it dispatch and deliver, try to cancel after dispatch.
const BASE = process.argv[2] ?? 'https://twiggy-genie-wjnk.onrender.com';
const MODE = process.argv[3] ?? 'start';
const fs = await import('node:fs');
const STATE = '/tmp/qa-lifecycle.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const api = async (path, token, init = {}) => {
  const res = await fetch(BASE + path, {
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...init,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

let state;
if (MODE === 'start') {
  const mint = await api('/api/eval/token', null, { method: 'POST', body: JSON.stringify({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 600 }) });
  const token = mint.body.token;
  const search = await api('/api/restaurants?limit=1', token);
  const dish = search.body.results[0].matched_dishes[0].id;
  await api('/api/cart', token, { method: 'POST', body: JSON.stringify({ dish_id: dish }) });
  const preview = await api('/api/orders/preview', token, { method: 'POST' });
  const placed = await api('/api/orders', token, { method: 'POST', body: JSON.stringify({ confirmation_id: preview.body.confirmation_id }) });
  console.log('placed', placed.status, placed.body.order_id, placed.body.totals?.total, 'dish', dish);
  state = { orderId: placed.body.order_id, token, dish, cancelResult: null };
  fs.writeFileSync(STATE, JSON.stringify(state));
} else {
  state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  console.log('resuming', state.orderId, 'cancelResult:', JSON.stringify(state.cancelResult));
}

const deadline = Date.now() + 100_000;
let status = null;
const seen = [];
while (Date.now() < deadline) {
  const order = await api(`/api/orders/${state.orderId}`, state.token);
  const s = order.body?.status;
  if (s && s !== status) {
    status = s;
    seen.push(s);
    console.log('status', s);
  }
  if (s === 'OUT_FOR_DELIVERY' && !state.cancelResult) {
    const cancel = await api(`/api/orders/${state.orderId}/cancel`, state.token, { method: 'POST' });
    state.cancelResult = { status: cancel.status, body: cancel.body };
    fs.writeFileSync(STATE, JSON.stringify(state));
    console.log('cancel after dispatch ->', cancel.status, JSON.stringify(cancel.body).slice(0, 220));
  }
  if (s === 'DELIVERED') break;
  await sleep(4000);
}
fs.writeFileSync(STATE, JSON.stringify(state));
console.log('SUMMARY', JSON.stringify({ orderId: state.orderId, timeline: seen, cancelResult: state.cancelResult }));
