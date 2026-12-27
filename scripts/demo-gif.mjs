// Records the demo GIF from the live link: onboarding, one request, one order.
// Writes numbered frames to /tmp/demo-frames; ffmpeg assembles them (see README note).
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';

const PORT = 9410;
const PROFILE = '/tmp/chrome-demo';
const FRAMES = '/tmp/demo-frames';
try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}
try { rmSync(FRAMES, { recursive: true, force: true }); } catch {}
mkdirSync(FRAMES, { recursive: true });

const URL = process.argv[2] ?? 'https://twiggy-genie-wjnk.onrender.com';
const chrome = spawn('google-chrome', ['--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  `--remote-debugging-port=${PORT}`, '--window-size=1280,800', `--user-data-dir=${PROFILE}`, 'about:blank'], { stdio: 'ignore' });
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
const send = (method, params = {}) => new Promise((res, rej) => {
  const i = ++id;
  pending.set(i, (m) => (m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)));
  ws.send(JSON.stringify({ id: i, method, params }));
});
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 200));
  return r.result.value;
};

let frame = 0;
const shot = async () => {
  const s = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(`${FRAMES}/f${String(frame++).padStart(3, '0')}.png`, Buffer.from(s.data, 'base64'));
};
const beat = async (ms, step = 700) => { for (let t = 0; t < ms; t += step) { await sleep(step); await shot(); } };

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: URL });
for (let i = 0; i < 120; i++) { const s = await evaluate('document.readyState').catch(() => ''); if (s === 'complete') break; await sleep(400); }
await sleep(1200);
await shot();                       // onboarding
await beat(1400);

await evaluate(`(() => {
  document.getElementById('f-city').value = 'Bengaluru';
  document.getElementById('f-diet').value = 'veg';
  document.getElementById('f-allergens').value = 'peanut';
  document.getElementById('f-budget').value = '300';
  document.getElementById('start-btn').click();
})()`);
await beat(2100);

await evaluate(`(() => {
  const i = document.getElementById('message');
  i.value = 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian';
  document.getElementById('composer').dispatchEvent(new Event('submit', { cancelable: true }));
})()`);
await beat(9000, 900);              // tools + streamed answer

await evaluate(`(() => {
  const i = document.getElementById('message');
  i.value = 'yes';
  document.getElementById('composer').dispatchEvent(new Event('submit', { cancelable: true }));
})()`);
await beat(7000, 900);              // add to cart, preview, "place the order?" question

await evaluate(`(() => {
  const i = document.getElementById('message');
  i.value = 'yes, place it';
  document.getElementById('composer').dispatchEvent(new Event('submit', { cancelable: true }));
})()`);
await beat(7000, 900);              // the order itself, with its timeline

console.log('frames', frame);
ws.close(); chrome.kill(); process.exit(0);
