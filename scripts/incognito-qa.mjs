// Fresh incognito profile, laptop viewport: what a grader sees on first visit. Records console errors.
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { writeFileSync, rmSync } from 'node:fs';

const PORT = 9334;
const PROFILE = '/tmp/chrome-qa-incognito';
try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}
const chrome = spawn('google-chrome', ['--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  `--remote-debugging-port=${PORT}`, '--window-size=1440,900', `--user-data-dir=${PROFILE}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let id = 0;
async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
        await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
        return ws;
      }
    } catch {}
    await sleep(250);
  }
  throw new Error('chrome did not start');
}
const ws = await connect();
const pending = new Map();
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];
ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) {
    consoleErrors.push(m.params.type + ': ' + m.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ').slice(0, 200));
  }
  if (m.method === 'Runtime.exceptionThrown') pageErrors.push((m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 200));
  if (m.method === 'Network.loadingFailed') failedRequests.push(m.params.errorText + ' ' + (m.params.type ?? ''));
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const msgId = ++id;
  pending.set(msgId, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)));
  ws.send(JSON.stringify({ id: msgId, method, params }));
});
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300));
  return r.result.value;
};
const shot = async (path) => {
  const s = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path, Buffer.from(s.data, 'base64'));
};

const url = process.argv[2] ?? 'https://twiggy-genie-wjnk.onrender.com';
await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable'); await send('Log.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
const t0 = Date.now();
await send('Page.navigate', { url });
for (let i = 0; i < 120; i++) { const r = await evaluate('document.readyState').catch(() => ''); if (r === 'complete') break; await sleep(500); }
const loadMs = Date.now() - t0;
await sleep(1500);
await shot('/downloads/qa-incognito-1-onboarding.png');
const onboarding = await evaluate(`JSON.stringify({ modalShown: !document.getElementById('onboard').hidden, city: document.getElementById('f-city')?.value, diet: document.getElementById('f-diet')?.value, budget: document.getElementById('f-budget')?.value, storage: Object.keys(localStorage) })`);

// Fill the onboarding form the way a first-time user would, then start.
await evaluate(`(() => {
  const city = document.getElementById('f-city'); city.value = 'Bengaluru';
  const diet = document.getElementById('f-diet'); diet.value = 'veg';
  const alg = document.getElementById('f-allergens'); alg.value = 'peanut';
  const bud = document.getElementById('f-budget'); bud.value = '300';
  return 'filled';
})()`);
await evaluate(`document.getElementById('start-btn').click()`);
for (let i = 0; i < 40; i++) { const t = await evaluate(`localStorage.getItem('twiggy_token')`); if (t) break; await sleep(500); }
const token = await evaluate(`localStorage.getItem('twiggy_token')`);
const pill = await evaluate(`document.getElementById('profile-pill').textContent`);

// One headline request, typed in the composer.
await evaluate(`(() => { const i = document.getElementById('message'); i.value = 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian'; document.getElementById('composer').dispatchEvent(new Event('submit', { cancelable: true })); return 'sent'; })()`);
await sleep(9000);
await shot('/downloads/qa-incognito-2-chat.png');
const chatText = await evaluate(`document.getElementById('chat').innerText.replace(/\\s+/g, ' ').slice(0, 900)`);
const cartCount = await evaluate(`document.getElementById('cart-count').textContent`);
const hasToken = await evaluate(`!!localStorage.getItem('twiggy_token')`);

console.log(JSON.stringify({
  loadMs, onboarding: JSON.parse(onboarding), tokenMinted: !!token, profilePill: pill, hasToken,
  chatText, cartCount, consoleErrors, pageErrors, failedRequests: failedRequests.filter((f) => !/favicon/.test(f)),
  screenshots: ['/downloads/qa-incognito-1-onboarding.png', '/downloads/qa-incognito-2-chat.png'],
}, null, 2));
ws.close(); chrome.kill(); process.exit(0);
