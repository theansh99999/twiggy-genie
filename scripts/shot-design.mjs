import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { writeFileSync, rmSync } from 'node:fs';
const PORT = 9401; const PROFILE = '/tmp/chrome-design';
try { rmSync(PROFILE, { recursive: true, force: true }); } catch {}
const chrome = spawn('google-chrome', ['--headless=new','--disable-gpu','--no-sandbox','--hide-scrollbars',`--remote-debugging-port=${PORT}`,'--window-size=1500,1200',`--user-data-dir=${PROFILE}`,'about:blank'], { stdio:'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let id = 0;
async function connect(){ for(let i=0;i<60;i++){ try{ const list=await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); const page=list.find(t=>t.type==='page'); if(page){ const ws=new WebSocket(page.webSocketDebuggerUrl,{perMessageDeflate:false}); await new Promise((res,rej)=>{ws.on('open',res);ws.on('error',rej);}); return ws; } }catch{} await sleep(250);} throw new Error('no chrome'); }
const ws = await connect();
const pending = new Map();
ws.on('message',(raw)=>{const m=JSON.parse(raw.toString()); if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id);}});
const send=(method,params={})=>new Promise((res,rej)=>{const i=++id;pending.set(i,(m)=>m.error?rej(new Error(JSON.stringify(m.error))):res(m.result));ws.send(JSON.stringify({id:i,method,params}));});
await send('Page.enable');
const url='file:///workspace/twiggy-genie/design/mobile-design.html';
for (const [name,w,h] of [['design-mobile-sheet',1500,1250],['design-mobile-narrow',430,1400]]) {
  await send('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url});
  await sleep(1200);
  const m = await send('Page.getLayoutMetrics');
  const height = Math.ceil(m.cssContentSize?.height ?? h);
  const shot = await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true,clip:{x:0,y:0,width:w,height:Math.min(height,2400),scale:1}});
  writeFileSync(`/downloads/${name}.png`, Buffer.from(shot.data,'base64'));
  console.log('saved', name, w+'x'+Math.min(height,2400));
}
ws.close(); chrome.kill(); process.exit(0);
