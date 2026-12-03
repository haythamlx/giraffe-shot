// Captures each page in test/pages with the extension in a real Chrome window and saves the images to test/out.
// Each page says what to expect in its first line; look at the images against that.
// Run: node test/capture.mjs [page or https://address ...]   (needs Google Chrome; opens a window while it runs)
//      PAGES_DIR=~/saved-pages node test/capture.mjs   captures saved pages (SingleFile .html) instead
//      ASK="question" node test/capture.mjs https://chatgpt.com/   types the question into a chat site (logged out),
//      waits for the answer to finish, then captures
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pagesDir = process.env.PAGES_DIR ?? join(here, 'pages'), out = join(here, 'out'); // PAGES_DIR: e.g. a folder of your saved pages, kept outside the repo
mkdirSync(out, { recursive: true });
const names = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(pagesDir).filter(f => f.endsWith('.html')).map(f => f.slice(0, -5));

const server = createServer((req, res) => {
  try { res.end(readFileSync(join(pagesDir, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '')))); }
  catch { res.statusCode = 404; res.end(); }
}).listen(0);
const base = `http://localhost:${server.address().port}/`;

const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'gs-test-'))}`,
  '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
let buf = '', nextId = 1;
const pending = new Map();
chrome.stdio[4].on('data', d => {
  buf += d;
  for (let i; (i = buf.indexOf('\0')) >= 0;) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result); }
  }
});
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  pending.set(nextId, { res, rej });
  chrome.stdio[3].write(JSON.stringify({ id: nextId++, method, params, sessionId }) + '\0');
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const targets = async filter => (await send('Target.getTargets', filter && { filter })).targetInfos;
const evaluate = async (targetId, expression) => {
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  return r.result.value;
};

// Chat sites: type the question, send it, and wait until the page's text stops growing (the answer is finished).
async function ask(page, question) {
  await sleep(8000);
  const { sessionId } = await send('Target.attachToTarget', { targetId: page, flatten: true });
  const found = await evaluate(page, `(() => { const e = document.querySelector('rich-textarea [contenteditable=true], #prompt-textarea, #ask-input, [contenteditable=true], textarea'); e?.focus(); return !!e; })()`);
  if (!found) return console.log('  no input box found');
  await send('Input.insertText', { text: question }, sessionId);
  await sleep(500);
  for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' && { text: '\r' }) }, sessionId);
  let last = -1, still = 0;
  for (let t = 0; t < 50 && still < 3; t++) {
    await sleep(3000);
    const length = await evaluate(page, 'document.body.innerText.length');
    still = t > 4 && length === last ? still + 1 : 0;
    last = length;
  }
}

try {
  await sleep(1500);
  const { id } = await send('Extensions.loadUnpacked', { path: join(here, '..') });
  const seen = new Set();
  for (const name of names) {
    const before = new Set((await targets([{ type: 'tab' }])).map(t => t.targetId));
    const { targetId: page } = await send('Target.createTarget', { url: name.startsWith('http') ? name : `${base}${name}.html` }); // or a live address
    await sleep(1500);
    if (process.env.ASK && name.startsWith('http')) await ask(page, process.env.ASK);
    const tab = (await targets([{ type: 'tab' }])).find(t => !before.has(t.targetId));
    await send('Extensions.triggerAction', { id, targetId: tab.targetId });
    let result;
    for (let i = 0; i < 240 && !result; i++) {
      await sleep(250);
      result = (await targets()).find(t => t.url.includes('/result.html') && !seen.has(t.targetId));
    }
    if (!result) { console.log(`${name}: no result tab`); continue; }
    seen.add(result.targetId);
    let png;
    for (let i = 0; i < 40 && !png; i++) {
      await sleep(250);
      png = await evaluate(result.targetId, `(async () => { const img = document.getElementById('shot'); if (!img?.naturalWidth) return null;
        const b = await (await fetch(img.src)).blob(); return await new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result.split(',')[1]); f.readAsDataURL(b); }); })()`).catch(() => null);
    }
    if (!png) { console.log(`${name}: no image`); continue; }
    const file = name.startsWith('http') ? new URL(name).hostname : name;
    writeFileSync(join(out, `${file}.png`), Buffer.from(png, 'base64'));
    const expect = name.startsWith('http') ? '' : readFileSync(join(pagesDir, `${name}.html`), 'utf8').match(/Expect: (.*?) -->/)?.[1] ?? '';
    console.log(`${name}: test/out/${file}.png  ${expect && `—  ${expect}`}`);
  }
} finally {
  chrome.kill();
  server.close();
}
