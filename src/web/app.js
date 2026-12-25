/* Twiggy Genie web app. Vanilla JS, no build step: the whole product is one page. */
const $ = (id) => document.getElementById(id);
const state = { token: localStorage.getItem('twiggy_token'), profile: null, busy: false };

function money(n) { return '₹' + Number(n || 0).toLocaleString('en-IN'); }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}`, ...(options.headers || {}) },
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || `HTTP ${res.status}`);
  return res.json();
}

/* ---------- onboarding ---------- */

function showOnboard() { $('onboard').hidden = false; }

async function createProfile() {
  const body = {
    city: $('f-city').value,
    diet: $('f-diet').value,
    allergens: $('f-allergens').value.split(',').map((s) => s.trim()).filter(Boolean),
    budget: Number($('f-budget').value) || 300,
  };
  const res = await fetch('/api/eval/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) { alert('Could not start a session. Try again.'); return; }
  const data = await res.json();
  state.token = data.token;
  state.profile = data.profile;
  localStorage.setItem('twiggy_token', data.token);
  $('onboard').hidden = true;
  renderProfile();
  refreshCart();
}

function renderProfile() {
  const p = state.profile;
  if (!p) return;
  $('city-pill').textContent = p.city;
  const bits = [p.diet === 'nonveg' ? 'Non-veg' : p.diet === 'veg' ? 'Veg' : p.diet === 'jain' ? 'Jain' : 'Eggetarian'];
  if (p.allergens.length) bits.push('no ' + p.allergens.join(', '));
  bits.push(money(p.default_budget));
  $('profile-pill').textContent = bits.join(' · ');
  $('f-city').value = p.city;
  $('f-diet').value = p.diet;
  $('f-allergens').value = p.allergens.join(', ');
  $('f-budget').value = p.default_budget;
}

/* ---------- chat ---------- */

function addMessage(role, text) {
  const wrap = document.createElement('div');
  wrap.className = 'msg';
  wrap.innerHTML = `<div class="who ${role === 'me' ? 'me' : 'ai'}">${role === 'me' ? 'You' : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M4 12a8 8 0 1 0 16 0 8 8 0 0 0-16 0Z" stroke="#fff" stroke-width="2.2"/><path d="M12 4v16M12 12h8" stroke="#fff" stroke-width="2.2"/></svg>'}</div><div class="body"><div class="bubble ${role === 'me' ? 'plain' : ''}">${esc(text)}</div></div>`;
  $('chat').appendChild(wrap);
  $('chat').scrollTop = $('chat').scrollHeight;
  return wrap.querySelector('.body');
}

function toolChip(name, summary, ok) {
  const el = document.createElement('div');
  el.className = 'tool' + (ok ? '' : ' err');
  el.innerHTML = `<span class="name">${esc(name)}</span><span class="res">${esc(summary || '')}</span><span class="tick">${ok ? '✓' : '✕'}</span>`;
  return el;
}

function previewCard(preview) {
  const checks = preview.checks || {};
  const chk = (label, ok) => `<span class="chk ${ok ? '' : 'bad'}">${esc(label)} ${ok ? '✓' : '✕'}</span>`;
  const el = document.createElement('div');
  el.className = 'preview';
  el.innerHTML = `
    <div class="pv-head">Order preview · ${esc(preview.confirmation_id)}</div>
    <div class="pv-body">
      ${preview.items.map((i) => `<div class="row"><span>${esc(i.name)} ×${i.qty}</span><span>${money(i.line_total)}</span></div>`).join('')}
      <div class="row"><span>Delivery fee</span><span>${money(preview.totals.delivery_fee)}</span></div>
      <div class="row tot"><span>Total</span><span>${money(preview.totals.total)}</span></div>
      <div class="checks">
        ${chk(checks.diet?.label || 'diet', checks.diet?.ok !== false)}
        ${chk(
          checks.allergens?.ok === false
            ? 'allergen hit'
            : (checks.allergens?.label || []).length
              ? (checks.allergens.label || []).join(', ') + '-free'
              : 'no allergens',
          checks.allergens?.ok !== false,
        )}
        ${
          preview.budget_context && !preview.budget_context.within
            ? `<span class="chk warn">${money(preview.budget_context.over_by)} over the ${money(
                preview.budget_context.stated_budget,
              )} you said</span>`
            : chk('under ' + money(checks.budget?.label || 0), checks.budget?.ok !== false)
        }
        ${chk(preview.eta_minutes + ' min', true)}
      </div>
    </div>
    <div class="pv-actions">
      <button class="btn p" type="button">Place order</button>
      <button class="btn s" type="button">Change something</button>
    </div>`;
  el.querySelector('.btn.p').addEventListener('click', (e) => {
    e.target.disabled = true;
    send('yes, place it');
  });
  el.querySelector('.btn.s').addEventListener('click', () => $('message').focus());
  return el;
}

async function send(text) {
  if (state.busy || !text.trim()) return;
  if (!state.token) { showOnboard(); return; }
  state.busy = true;
  $('welcome')?.remove();
  $('message').value = '';
  addMessage('me', text);

  const body = addMessage('assistant', '');
  body.innerHTML = '';
  const tools = document.createElement('div');
  tools.className = 'tools';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = '…';
  body.append(tools, bubble);

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${state.token}` },
      body: JSON.stringify({ message: text }),
    });
    if (!res.ok || !res.body) throw new Error('chat failed');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let textSoFar = '';
    bubble.textContent = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() || '';
      for (const frame of frames) {
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const payload = line.slice(6);
        if (payload === '[DONE]') continue;
        const event = JSON.parse(payload);
        if (event.type === 'text') {
          textSoFar += (textSoFar ? ' ' : '') + event.text;
          bubble.textContent = textSoFar;
        } else if (event.type === 'question') {
          textSoFar += (textSoFar ? ' ' : '') + event.text;
          bubble.textContent = textSoFar;
        } else if (event.type === 'tool') {
          tools.appendChild(toolChip(event.name, event.summary, event.ok));
        } else if (event.type === 'cart') {
          renderCart(event.cart);
        } else if (event.type === 'preview') {
          body.appendChild(previewCard(event.preview));
        } else if (event.type === 'order') {
          const order = event.order;
          const card = document.createElement('div');
          card.className = 'preview';
          card.innerHTML = `<div class="pv-head">Order ${esc(order.status)} · ${esc(order.id)}</div>
            <div class="pv-body"><div class="row"><span>${esc(order.restaurant_name)}</span><span>${money(order.totals.total)}</span></div>
            <div class="row"><span>Arriving in</span><span>${order.eta_minutes} min</span></div>
            <div class="row"><span>Confirmation</span><span>${esc(order.confirmation_id || 'preview approved by you')}</span></div></div>`;
          body.appendChild(card);
          refreshCart();
        }
      }
      $('chat').scrollTop = $('chat').scrollHeight;
    }
  } catch (err) {
    bubble.textContent = 'Something went wrong reaching Genie. Try again.';
  } finally {
    state.busy = false;
    $('chat').scrollTop = $('chat').scrollHeight;
  }
}

/* ---------- cart panel ---------- */

function renderCart(cart) {
  const items = cart?.items || [];
  $('cart-count').textContent = `${items.reduce((n, i) => n + i.qty, 0)} item${items.reduce((n, i) => n + i.qty, 0) === 1 ? '' : 's'}`;
  $('cart-sub').textContent = items.length ? `${cart.restaurant.name} · ${cart.eta_minutes} min` : 'Nothing yet. Ask Genie to find something.';
  const list = $('cart-items');
  list.innerHTML = items
    .map(
      (i) => `<div class="item">
        <div class="thumb"><svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M4 11h16a8 8 0 0 1-16 0Z" stroke="#b45309" stroke-width="1.8"/><path d="M8 8c0-1.5 1-2 1-3.5M12 8c0-1.5 1-2 1-3.5M16 8c0-1.5 1-2 1-3.5" stroke="#b45309" stroke-width="1.6" stroke-linecap="round"/></svg></div>
        <div><div class="nm">${esc(i.name)}</div><div class="sub">spice ${i.spice_level} · ${esc(i.veg_type)} · ${i.allergens.length ? 'has ' + esc(i.allergens.join(', ')) : 'no allergens'}</div></div>
        <div class="qty">${money(i.line_total)}<div class="stepper"><button data-dec="${i.dish_id}">−</button>${i.qty}<button data-inc="${i.dish_id}">+</button></div></div>
      </div>`,
    )
    .join('');
  list.querySelectorAll('[data-inc]').forEach((b) => b.addEventListener('click', () => changeQty(b.dataset.inc, 1)));
  list.querySelectorAll('[data-dec]').forEach((b) => b.addEventListener('click', () => changeQty(b.dataset.dec, -1)));

  const totals = cart?.totals;
  $('cart-sum').hidden = items.length === 0;
  $('place-btn').hidden = items.length === 0;
  if (totals) {
    $('sum-items').textContent = money(totals.item_total);
    $('sum-delivery').textContent = money(totals.delivery_fee);
    $('sum-total').textContent = money(totals.total);
  }
}

async function changeQty(dishId, delta) {
  try {
    if (delta > 0) await api('/api/cart', { method: 'POST', body: JSON.stringify({ dish_id: dishId, quantity: 1 }) });
    else await api(`/api/cart/${dishId}`, { method: 'DELETE', body: JSON.stringify({ quantity: 1 }) });
    refreshCart();
  } catch (err) {
    alert(err.message);
  }
}

async function refreshCart() {
  if (!state.token) return;
  try {
    const cart = await api('/api/cart');
    renderCart(cart.cart || null);
  } catch {}
}

/* ---------- boot ---------- */

$('composer').addEventListener('submit', (e) => { e.preventDefault(); send($('message').value); });
$('start-btn').addEventListener('click', createProfile);
$('city-pill').addEventListener('click', showOnboard);
$('profile-pill').addEventListener('click', showOnboard);
document.querySelectorAll('.example').forEach((b) => b.addEventListener('click', () => send(b.textContent)));
$('place-btn').addEventListener('click', () => send('yes, place it'));

$('connect-btn').addEventListener('click', () => {
  const origin = location.origin;
  $('mcp-snippet').textContent = `MCP URL: ${origin}/mcp\nAuthorization: Bearer ${state.token || '<your token>'}\n\nClaude: Settings > Connectors > Add custom connector > ${origin}/mcp\nJSON: {"mcpServers":{"twiggy":{"type":"http","url":"${origin}/mcp","headers":{"Authorization":"Bearer ${state.token || '<your token>'}"}}}}`;
  $('connect').hidden = false;
});
$('close-connect').addEventListener('click', () => { $('connect').hidden = true; });
$('copy-mcp').addEventListener('click', async () => {
  await navigator.clipboard.writeText(state.token || '');
  $('copy-mcp').textContent = 'Copied';
  setTimeout(() => ($('copy-mcp').textContent = 'Copy token'), 1500);
});

(async function boot() {
  if (!state.token) { showOnboard(); return; }
  try {
    const me = await api('/api/me');
    state.profile = me.profile;
    renderProfile();
    refreshCart();
  } catch {
    localStorage.removeItem('twiggy_token');
    state.token = null;
    showOnboard();
  }
})();
