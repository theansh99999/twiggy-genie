// Fresh browser profile, no cookies and no stored token: exactly what a grader sees.
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { writeFileSync, rmSync } from 'node:fs';

const PORT = 9333;
const PROFILE = '/tmp/chrome-incognito';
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
ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const msgId = ++id;
  pending.set(msgId, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)));
  ws.send(JSON.stringify({ id: msgId, method, params }));
});
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result.value;
};
const url = process.argv[2];
const out = process.argv[3] ?? '/tmp/incognito.png';
await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url });
for (let i = 0; i < 60; i++) { const href = await evaluate('location.href').catch(() => ''); if (href.startsWith('http')) break; await sleep(500); }
await sleep(3000);
// Onboarding, exactly as a first-time visitor would do it.
await evaluate(`(() => { const b = document.getElementById('start-btn'); if (!b) return 'no start button'; b.click(); return 'started'; })()`);
await sleep(2500);
await evaluate(`(() => { const i = document.getElementById('message'); i.value = 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian'; document.getElementById('composer').dispatchEvent(new Event('submit', {cancelable:true})); return 'sent'; })()`);
await sleep(6000);
await evaluate(`(() => { const i = document.getElementById('message'); i.value = 'yes'; document.getElementById('composer').dispatchEvent(new Event('submit', {cancelable:true})); return 'sent'; })()`);
await sleep(5000);
const shot = await send('Page.captureScreenshot', { format: 'png' });
writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log('saved', out);
ws.close(); chrome.kill(); process.exit(0);
