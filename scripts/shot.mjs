import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { writeFileSync } from 'node:fs';

const PORT = 9222;
const chrome = spawn('google-chrome', [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars',
  `--remote-debugging-port=${PORT}`, '--window-size=1440,900',
  '--user-data-dir=/tmp/chrome-shot', 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let id = 0;
async function connect() {
  for (let i = 0; i < 40; i++) {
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
ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
});
function send(method, params = {}) {
  const msgId = ++id;
  return new Promise((resolve, reject) => {
    pending.set(msgId, (msg) => (msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)));
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });
}
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result.value;
};

const token = process.argv[2];
const messages = JSON.parse(process.argv[3] ?? '[]');
const out = process.argv[4] ?? '/tmp/app.png';

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
async function waitForApp() {
  for (let i = 0; i < 40; i++) {
    try {
      const href = await evaluate('location.href');
      if (typeof href === 'string' && href.startsWith('https://twiggy-genie-wjnk.onrender.com')) return;
    } catch {}
    await sleep(250);
  }
  throw new Error('page never reached the app');
}

await send('Page.navigate', { url: 'https://twiggy-genie-wjnk.onrender.com/' });
await waitForApp();
await evaluate(`localStorage.setItem('twiggy_token', ${JSON.stringify(token)}); 'ok'`);
await send('Page.navigate', { url: 'https://twiggy-genie-wjnk.onrender.com/' });
await waitForApp();
await sleep(1500);

for (const text of messages) {
  await evaluate(`(() => { const i = document.getElementById('message'); i.value = ${JSON.stringify(text)}; document.getElementById('composer').dispatchEvent(new Event('submit', {cancelable:true})); return 'sent'; })()`);
  await sleep(2500);
}
await sleep(1200);
const shot = await send('Page.captureScreenshot', { format: 'png' });
writeFileSync(out, Buffer.from(shot.data, 'base64'));
console.log('saved', out);
ws.close();
chrome.kill();
process.exit(0);
