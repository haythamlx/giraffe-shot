import { saveShot } from './db.js';

const MAX_CANVAS = 32767;
const CAPTURE_GAP_MS = 510; // Chrome allows 2 captureVisibleTab calls per second; a rare quota error is retried
const IMAGE_WAIT_MS = 1000; // most a slice waits for on-screen images that are still loading
// Added to the page for the length of a capture: fade-ins land finished and loops stop, so every screen shows the
// page at rest. Inserted with chrome.scripting.insertCSS, which the page's security policy can't block.
const STILL_CSS = `*, *::before, *::after {
  transition: none !important;
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  animation-fill-mode: forwards !important; /* else a 0s entrance animation snaps back to its start: often invisible */
}`;
const STOPPED = 'Keep the tab visible until the capture finishes.';
let busy = false;
let cancelled = false;
let popup = null; // the open popup's port, if any; progress goes there
let held = null; // { tabId, blob }: the visible area of a page Chrome won't let us script, kept until the user picks "Capture visible area only"
const tell = msg => { try { popup?.postMessage(msg); } catch { popup = null; } };
class Cancelled extends Error {}
class CantScroll extends Error {}
class Grew extends Error {} // content above the captured part grew (still loading), so the next screen jumped past a gap

// --- functions injected into the page (each must be self-contained) ---

// full: a whole-page capture (prepares the page); false for "Capture visible area only", which must not move anything.
async function measure(full) {
  const el = document.documentElement;
  const settle = () => Promise.race([ // rAF never fires in a hidden page; the timeout keeps the capture from hanging
    new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
    new Promise(r => setTimeout(r, 100)),
  ]);
  // One jump to the end and back: content that loads or animates in near the bottom of the page starts now.
  const jump = async (scroller, from) => {
    if (!full) return;
    scroller.scrollTo({ top: 1e9, behavior: 'instant' });
    await settle();
    await new Promise(r => setTimeout(r, 60));
    scroller.scrollTo({ top: from, behavior: 'instant' });
    await settle();
  };
  const x = scrollX, y = scrollY; // where to put the page back afterwards
  // hide scrollbars for the whole capture: overlay scrollbars (macOS) can't be cropped off
  const bars = (window.__fpsBars ??= []);
  const hideBar = node => {
    if (bars.some(([n]) => n === node)) return;
    bars.push([node, node.style.getPropertyValue('scrollbar-width'), node.style.getPropertyPriority('scrollbar-width')]);
    node.style.setProperty('scrollbar-width', 'none', 'important');
  };
  hideBar(el);
  // Start every lazy image loading now, in parallel, instead of one screen at a time as the capture scrolls.
  const lazy = (window.__gsLazy ??= []);
  for (const img of document.querySelectorAll('img[loading="lazy"]')) {
    lazy.push(img);
    img.loading = 'eager';
  }
  await jump(window, y);
  const m = {
    scrollHeight: Math.max(el.scrollHeight, document.body?.scrollHeight ?? 0),
    viewHeight: Math.min(innerHeight, el.clientHeight), // excludes a horizontal scrollbar
    innerWidth,
    clientWidth: el.clientWidth, // excludes the vertical scrollbar
    scrollX: x,
    scrollY: y,
  };
  if (m.scrollHeight < m.viewHeight * 1.1) { // a few px of window overflow (e.g. under a 100vh frame) don't count
    // App-style pages (Gmail, Notion…) scroll inside a panel instead of the window: take the biggest one.
    let best, area = 0;
    for (const node of document.querySelectorAll('body *')) {
      if (node.scrollHeight <= node.clientHeight + 1 || node.clientHeight < m.viewHeight / 2 || node.clientWidth < innerWidth * 0.3) continue;
      if (!/auto|scroll|overlay/.test(getComputedStyle(node).overflowY)) continue;
      if (node.clientWidth * node.clientHeight > area) { best = node; area = node.clientWidth * node.clientHeight; }
    }
    if (best) {
      hideBar(best);
      window.__gsPanel = best;
      const scrollTop = best.scrollTop;
      await jump(best, scrollTop);
      // Bars the app keeps in place while the panel scrolls (by JS, or floating over it from outside): a chat box, a
      // "Home" header, a side card. Found by nudging the panel and seeing what doesn't move with the content.
      // Top ones then show on the first screen only, bottom ones on the last. CSS-sticky ones are left to the usual
      // sticky handling (they go back into the page flow).
      if (full) {
        const sample = () => {
          const r = best.getBoundingClientRect(), bottom = Math.min(r.bottom, innerHeight), tops = new Map();
          for (let gx = 1; gx <= 7; gx++) for (let py = r.top + 2; py < bottom - 1; py += 20) { // every 20 px: a slim bar can't slip between
            let n = document.elementFromPoint(r.left + r.width * gx / 8, py);
            for (; n && n !== best && !n.contains(best); n = n.parentElement) if (!tops.has(n)) tops.set(n, n.getBoundingClientRect().top);
          }
          return tops;
        };
        const room = best.scrollHeight - best.clientHeight;
        const d = room - scrollTop >= 100 ? Math.min(best.clientHeight / 2, room - scrollTop) : -Math.min(best.clientHeight / 2, scrollTop);
        if (Math.abs(d) >= 50) {
          const before = sample();
          best.scrollTo({ top: scrollTop + d, behavior: 'instant' });
          await settle();
          await new Promise(r => setTimeout(r, 60)); // scroll handlers that reposition bars
          const after = sample();
          best.scrollTo({ top: scrollTop, behavior: 'instant' });
          await settle();
          const still = new Set([...before].filter(([n, top]) => {
            const b = n.getBoundingClientRect(); // a box with no size (display: contents) never moves, but its content does
            return b.width > 0 && b.height > 0 && after.has(n) && Math.abs(after.get(n) - top) < Math.abs(d) / 2;
          }).map(([n]) => n));
          const r = best.getBoundingClientRect(), mid = (r.top + Math.min(r.bottom, innerHeight)) / 2;
          window.__gsBars = [...still].filter(n => {
            if (still.has(n.parentElement)) return false; // only the outermost still block
            for (let k = n; k && k !== best && !k.contains(best); k = k.parentElement) if (getComputedStyle(k).position === 'sticky') return false;
            const b = n.getBoundingClientRect();
            return b.width * b.height < 0.6 * r.width * r.height; // never the whole panel
          }).map(n => { // a full-height side column counts as a top bar, like the card at its top
            const b = n.getBoundingClientRect();
            return [n, b.height > r.height / 2 || (b.top + b.bottom) / 2 < mid ? 'top' : 'bottom'];
          });
        }
      }
      const r = best.getBoundingClientRect();
      const top = r.top + best.clientTop;
      m.panel = {
        top,
        left: r.left + best.clientLeft,
        width: best.clientWidth,
        height: Math.min(best.clientHeight, m.viewHeight - top),
        scrollHeight: best.scrollHeight,
        scrollTop,
        // fills the space beside the stretched panel: the colour that shows behind it, so the nearest background
        // around the panel (LinkedIn puts its columns on a white container over a beige page), else the page's
        bg: (() => { for (let n = best.parentElement; n; n = n.parentElement) { const c = getComputedStyle(n).backgroundColor; if (!/rgba\(\d+, \d+, \d+, 0\)|transparent/.test(c)) return c; } return 'white'; })(),
      };
    } else {
      // a big frame from another site can't be scrolled from here
      m.framed = [...document.querySelectorAll('iframe')].some(f => {
        const r = f.getBoundingClientRect();
        return r.width * r.height > innerWidth * m.viewHeight / 2;
      });
    }
  }
  return m;
}

// Scrolls, waits for lazy images, puts the page at rest (see below), and waits for paint.
// i, last: which screen this is. Fixed elements (headers, chat buttons) show on the first screen only; bars pinned to
// the bottom edge, and anything floating over an app's scrolling panel (a chat app's message box), on the last only.
async function scrollAndSettle(y, i, last, imageWait) {
  const hide = i > 0;
  // rAF never fires in a hidden page; the timeout keeps the capture from hanging
  const settle = () => Promise.race([
    new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))),
    new Promise(r => setTimeout(r, 100)),
  ]);
  const panel = window.__gsPanel;
  (panel ?? window).scrollTo({ left: 0, top: y, behavior: 'instant' }); // ignore CSS smooth scrolling
  await settle();
  // images still loading on screen get up to imageWait ms
  const loading = [...document.images].filter(img => {
    const r = img.getBoundingClientRect();
    // on screen in both directions: images parked beside the screen (carousels, logo strips) never load
    return !img.complete && r.width > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  });
  await Promise.race([
    Promise.all(loading.map(img => new Promise(r => { img.addEventListener('load', r, { once: true }); img.addEventListener('error', r, { once: true }); }))),
    new Promise(r => setTimeout(r, imageWait)),
  ]);

  // Every style change is saved first, so restore() can put the page back exactly.
  const saved = (window.__gsSaved ??= new Map());
  const set = (node, prop, value) => {
    let props = saved.get(node);
    if (!props) saved.set(node, props = new Map());
    if (!props.has(prop)) props.set(prop, [node.style.getPropertyValue(prop), node.style.getPropertyPriority(prop)]);
    node.style.setProperty(prop, value, 'important');
  };
  // Invisible text blocks are usually waiting for a scroll-triggered fade-in (some pages wait seconds); stacked
  // carousel slides and tab panels sit under a visible neighbour, so those stay hidden.
  const covered = (node, r) => [...node.parentElement.children].some(other => {
    if (other === node) return false;
    const s = getComputedStyle(other);
    if (parseFloat(s.opacity) < 0.9 || s.visibility === 'hidden' || s.display === 'none') return false;
    const o = other.getBoundingClientRect();
    return Math.max(0, Math.min(r.right, o.right) - Math.max(r.left, o.left)) * Math.max(0, Math.min(r.bottom, o.bottom) - Math.max(r.top, o.top)) > 0.6 * r.width * r.height;
  });
  const waitingText = (node, s) => parseFloat(s.opacity) <= 0.05 && s.visibility !== 'hidden' && s.display !== 'none'
    && s.position !== 'absolute' && node.offsetWidth * node.offsetHeight >= 2500 && node.textContent.trim() !== ''
    && !covered(node, node.getBoundingClientRect());
  const unhide = node => { // back to how the page had it, for the last screen
    const props = saved.get(node);
    for (const prop of ['visibility', 'opacity']) {
      if (!props?.has(prop)) continue;
      const [value, priority] = props.get(prop);
      node.style.setProperty(prop, value, priority);
      props.delete(prop);
    }
  };
  const conceal = node => {
    set(node, 'visibility', 'hidden');
    set(node, 'opacity', '0'); // children can override visibility (a finished animation can), never a parent's opacity
  };
  // Bottom items are sorted once, while still visible, and go to the last screen: bars touching the bottom edge, and
  // small floating buttons near it (chat, help). Anything starting in the top third (a full-height sidebar) doesn't count.
  const bottomish = r => r.height > 0 && r.top > innerHeight / 3
    && (r.bottom >= innerHeight - 24 || (r.bottom >= innerHeight - 120 && r.width <= 120 && r.height <= 120));
  const pinned = (window.__gsPinned ??= new Map());
  const atBottom = node => {
    if (!pinned.has(node)) pinned.set(node, !panel && bottomish(node.getBoundingClientRect()));
    return pinned.get(node);
  };
  // What a pinned element actually shows: itself, or, for a wrapper with no size of its own (a cookie banner built as
  // a web component, a widget holding a top banner and a bottom button), each visible piece inside it, so every
  // piece is sorted on its own.
  const pieces = (node, depth = 0) => {
    const r = node.getBoundingClientRect();
    if (r.width * r.height > 0 || depth > 4) return [node];
    return [...node.children, ...(node.shadowRoot?.children ?? [])].flatMap(child => pieces(child, depth + 1));
  };
  window.__gsRevealed ??= 0;
  const present = (window.__gsPresent ??= new WeakSet()); // everything on the page at the first screen
  // re-checked on every slice: many headers only turn fixed after the page scrolls, and content appears late
  for (const node of document.querySelectorAll('body *')) {
    if (i === 0) present.add(node);
    const s = getComputedStyle(node);
    if (s.position === 'sticky') {
      // stops following the scroll (same space in the layout, so nothing moves). On the first screen, where the page
      // is at the top, it stays exactly where it shows there: a product box pinned to the bottom of the window would
      // otherwise drop to its place in the flow, far down the page. Bottom bars still go back into the flow.
      const seen = node.getBoundingClientRect();
      for (const [prop, value] of [['position', 'relative'], ['top', 'auto'], ['bottom', 'auto'], ['left', 'auto'], ['right', 'auto']]) set(node, prop, value);
      if (i === 0 && !bottomish(seen)) {
        const dy = seen.top - node.getBoundingClientRect().top;
        if (Math.abs(dy) > 1) set(node, 'top', `${dy}px`);
      }
      // A pinned bar the site adds only once the page scrolls (LinkedIn's compact job header), placed above what's on
      // screen, just pushes the page down and leaves a gap between screens: leave it out. A header that only turns
      // pinned after scrolling was already on the page at the first screen, so it stays.
      if (i > 0 && !present.has(node) && node.getBoundingClientRect().bottom <= (panel ? panel.getBoundingClientRect().top : 0) + 1) set(node, 'display', 'none');
    } else if (s.position === 'fixed') {
      for (const piece of pieces(node)) {
        if (atBottom(piece)) { if (last) unhide(piece); else conceal(piece); }
        else if (hide) conceal(piece);
      }
    } else if (window.__gsRevealed < 300 && waitingText(node, s)) {
      set(node, 'opacity', '1');
      window.__gsRevealed++;
    }
  }
  // App pages: bars that stay put while the panel scrolls (found in measure()) would repeat on every screen.
  if (panel) for (const [node, end] of window.__gsBars ?? []) if (end === 'top' ? i === 0 : last) unhide(node); else conceal(node);
  // Also whatever floats over the scrolling panel without being part of it (a chat app's message box, its fade and
  // footnote, a "jump to bottom" button), including ones that only turn up later: shown on the last screen only.
  if (panel) {
    const overlays = (window.__gsOverlays ??= new Set());
    const r = panel.getBoundingClientRect(), bottom = Math.min(r.bottom, innerHeight);
    for (let gx = 1; gx <= 7; gx++) for (let py = r.top + 2; py < bottom - 1; py += 20) {
      for (let e of document.elementsFromPoint(r.left + r.width * gx / 8, py)) { // topmost first
        if (panel.contains(e) || e.contains(panel)) break; // reached the conversation, or the page behind it
        while (e.parentElement && !e.parentElement.contains(panel)) e = e.parentElement; // the whole floating block
        if (!window.__gsBars?.some(([n]) => n === e)) overlays.add(e); // bars already sorted into top and bottom keep their place
        break;
      }
    }
    for (const node of overlays) if (last) unhide(node); else conceal(node);
  }
  // videos hold still, so a playing video doesn't show a different frame on each side of a join
  const videos = (window.__gsVideos ??= []);
  for (const video of document.querySelectorAll('video')) {
    if (!video.paused) { video.pause(); videos.push(video); }
  }
  await settle(); // gives scroll-triggered effects (IntersectionObserver callbacks) time to start
  // CSS animations and transitions are already stopped by STILL_CSS; this catches ones started from JavaScript:
  // fade-ins jump to their end state and loops pause. Scroll-linked effects are left alone.
  const paused = (window.__gsAnims ??= []);
  for (const a of document.getAnimations()) {
    if (a.playState !== 'running' || a.timeline !== document.timeline) continue;
    try {
      if (a.effect?.getComputedTiming().endTime === Infinity) { a.pause(); paused.push(a); } else a.finish();
    } catch {} // e.g. a playback rate of 0
  }
  await settle();
  return { top: panel ? panel.scrollTop : scrollY, hidden: document.hidden };
}

function restore(x, y, panelTop) {
  for (const [node, props] of window.__gsSaved ?? []) for (const [prop, [value, priority]] of props) node.style.setProperty(prop, value, priority);
  for (const [node, value, priority] of window.__fpsBars ?? []) node.style.setProperty('scrollbar-width', value, priority);
  for (const img of window.__gsLazy ?? []) img.loading = 'lazy'; // already loaded images stay loaded
  for (const video of window.__gsVideos ?? []) video.play().catch(() => {});
  for (const a of window.__gsAnims ?? []) a.play();
  window.__gsPanel?.scrollTo({ top: panelTop, behavior: 'instant' });
  for (const key of ['__gsSaved', '__fpsBars', '__gsLazy', '__gsVideos', '__gsAnims', '__gsRevealed', '__gsPanel', '__gsPinned', '__gsOverlays', '__gsBars', '__gsPresent']) delete window[key];
  scrollTo({ left: x, top: y, behavior: 'instant' });
}

// --- service worker side ---

const run = (tabId, func, ...args) =>
  chrome.scripting.executeScript({ target: { tabId }, func, args }).then(([r]) => r.result);

const sleep = ms => new Promise(r => setTimeout(r, Math.max(0, ms)));

// Opening the popup starts a capture of the active tab; reopening it during a capture just shows the progress.
chrome.runtime.onConnect.addListener(async port => {
  if (port.name !== 'capture') return;
  popup = port;
  port.onDisconnect.addListener(() => { if (popup === port) popup = null; });
  let tab;
  port.onMessage.addListener(msg => {
    if (msg.cancel) cancelled = true;
    if (msg.visible && tab) captureVisible(tab);
  });
  if (busy) return;
  [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab) capture(tab);
});

async function capture(tab) {
  busy = true;
  held = null;
  cancelled = false;
  const tabId = tab.id;
  let m;
  let query;
  let cantScroll = false;
  try {
    const injected = await chrome.scripting.executeScript({ target: { tabId }, func: () => true }).then(() => true, () => false);
    if (!injected) { // the Web Store and similar: no scrolling, so offer the visible area (taken now, while it's on screen)
      held = { tabId, blob: await grabVisible(tab).catch(() => null) };
      if (held.blob) cantScroll = true; else query = 'error=blocked';
      return;
    }
    await chrome.scripting.insertCSS({ target: { tabId }, css: STILL_CSS });
    m = await run(tabId, measure, true);
    if (m.framed) throw new CantScroll();
    let image = stitcher(m);
    try {
      await captureSlices(tab, m, image, false);
    } catch (err) {
      if (!(err instanceof Grew)) throw err;
      // A card still loading above grew mid-capture (LinkedIn job pages). Start again once, from the top, on the
      // settled page, so the image has no blank strip.
      await run(tabId, restore, m.scrollX, m.scrollY, m.panel?.scrollTop ?? 0);
      await sleep(500);
      m = await run(tabId, measure, true);
      image = stitcher(m);
      await captureSlices(tab, m, image, true);
    }
    query = `id=${await saveShot({ blob: await image.finish(), hostname: hostname(tab), takenAt: Date.now() })}`;
  } catch (err) {
    if (err instanceof CantScroll) cantScroll = true;
    else if (!(err instanceof Cancelled)) query = `error=${encodeURIComponent(await describe(err, tabId))}`;
  } finally {
    if (m) await run(tabId, restore, m.scrollX, m.scrollY, m.panel?.scrollTop ?? 0).catch(() => {}); // tab may be gone
    await chrome.scripting.removeCSS({ target: { tabId }, css: STILL_CSS }).catch(() => {});
    busy = false;
    if (cantScroll) {
      if (popup) tell({ cantScroll: true });
      else query = `error=${encodeURIComponent("This page can't be scrolled, so only what's on screen can be captured. Open Giraffe Shot again to capture the visible area.")}`;
    }
    if (query) openResult(tab, query);
  }
}

// retried: a second pass after Grew; it finishes even if the page grows again.
async function captureSlices(tab, m, image, retried) {
  const step = m.panel?.height ?? m.viewHeight;
  const total = Math.max(1, Math.ceil((m.panel?.scrollHeight ?? m.scrollHeight) / step));
  tell({ progress: [0, total] });
  let lastCapture = 0;
  let lastTop = -1;
  for (let i = 0; i < total; i++) {
    if (cancelled) throw new Cancelled();
    const { top, hidden } = await run(tab.id, scrollAndSettle, i * step, i, i === total - 1, IMAGE_WAIT_MS);
    await sleep(lastCapture + CAPTURE_GAP_MS - Date.now()); // after settling, so the two waits overlap
    if (hidden) throw new Error(STOPPED);
    if (i === 1 && top === 0) throw new CantScroll(); // taller than the screen, but the page won't move
    if (top <= lastTop) break; // page got shorter while capturing
    // the browser kept the view steady while content above grew, so this screen landed more than a screen below the
    // last one: the strip between would stay blank
    if (!retried && lastTop >= 0 && top > lastTop + step + 2) throw new Grew();
    lastCapture = Date.now();
    const dataUrl = await captureScreen(tab.windowId).catch(err => err);
    // checked after capturing: a switch makes the capture fail or grab the other tab
    if (!(await chrome.tabs.get(tab.id)).active) throw new Error(STOPPED);
    if (dataUrl instanceof Error) throw dataUrl;
    image.add(await (await fetch(dataUrl)).blob(), top); // drawn while the next screen is being prepared
    lastTop = top;
    tell({ progress: [i + 1, total] });
  }
  if (cancelled) throw new Cancelled();
}

// Retries the occasional quota error that a 510 ms gap can hit when the browser's clock runs ahead of ours.
async function captureScreen(windowId) {
  for (let tries = 0; ; tries++) {
    try {
      return await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
    } catch (err) {
      if (tries >= 3 || !/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(err.message)) throw err;
      await sleep(150);
    }
  }
}

// "Capture visible area only" from the popup's error card.
async function captureVisible(tab) {
  if (busy) return;
  busy = true;
  let query;
  try {
    if (held?.tabId === tab.id) {
      const { blob } = held;
      held = null;
      query = `id=${await saveShot({ blob, hostname: hostname(tab), takenAt: Date.now() })}`;
      return;
    }
    const m = await run(tab.id, measure, false);
    const blob = await (await fetch(await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }))).blob();
    await run(tab.id, restore, m.scrollX, m.scrollY, m.panel?.scrollTop ?? 0);
    query = `id=${await saveShot({ blob: await stitchOne(blob, m), hostname: hostname(tab), takenAt: Date.now() })}`;
  } catch (err) {
    query = `error=${encodeURIComponent(await describe(err, tab.id))}`;
  } finally {
    busy = false;
    openResult(tab, query);
  }
}

// Pages Chrome won't let extensions script (Web Store): the visible area, or a rejection where even that is blocked (chrome://).
async function grabVisible(tab) {
  const blob = await (await fetch(await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }))).blob();
  const bmp = await createImageBitmap(blob);
  const m = { innerWidth: bmp.width, clientWidth: bmp.width, viewHeight: bmp.height };
  bmp.close();
  return stitchOne(blob, m);
}

const hostname = tab => { try { return new URL(tab.url).hostname || 'page'; } catch { return 'page'; } };

async function describe(err, tabId) {
  const closed = await chrome.tabs.get(tabId).then(() => false, () => true);
  return closed ? 'The tab was closed before the capture finished.' : err.message || String(err);
}

function openResult(tab, query) {
  tell({ done: true });
  // the page address is only used to pre-fill a report, and only if the user keeps it ticked
  const url = `result.html?${query}&page=${encodeURIComponent(tab.url ?? '')}`;
  chrome.tabs.create({ url, windowId: tab.windowId, index: tab.index + 1, openerTabId: tab.id })
    .catch(() => chrome.tabs.create({ url })); // source tab or window is gone
}

// Builds the full image one slice at a time, as each is captured: decoding overlaps the wait between captures, and only
// one decoded slice is in memory at once. Slices are { blob, top } with top in CSS px; finish() returns the PNG.
// With m.panel it draws "app around it": the first screen in full, with the scrolling panel stretched to its whole
// content, whatever sat below the panel moved to the end, and the page background beside the stretched panel.
function stitcher(m) {
  const { panel } = m;
  let canvas, ctx, px, k, firstTop, lastTop, failure;
  let tail; // panel pages: the latest screen, for the band below the panel (on it, floating bars are back in place)
  let queue = Promise.resolve();

  const bottom = panel ? panel.top + panel.height : 0;
  const size = css => [Math.round(m.clientWidth * k), Math.min(MAX_CANVAS, Math.round(css * k))];
  // a new canvas of `css` height with what is drawn so far: to trim at the end, or if the page grew while capturing
  function resize(css) {
    const next = new OffscreenCanvas(...size(css));
    const nextCtx = next.getContext('2d');
    if (panel) { nextCtx.fillStyle = panel.bg; nextCtx.fillRect(0, 0, next.width, next.height); }
    nextCtx.drawImage(canvas, 0, 0);
    canvas = next;
    ctx = nextCtx;
  }

  function start(bmp, top) {
    firstTop = top;
    px = bmp.width / m.innerWidth; // real device-pixel ratio, including browser zoom
    // the tallest the image can get (finish() trims it); k is output pixels per CSS pixel
    const css = panel ? m.viewHeight + panel.scrollHeight - panel.height : Math.max(m.scrollHeight ?? 0, m.viewHeight);
    // shortcut: scales down pages over Chrome's canvas limit; tile into multiple images if users need full resolution
    k = px * Math.min(1, MAX_CANVAS / (css * px));
    canvas = new OffscreenCanvas(...size(css));
    ctx = canvas.getContext('2d');
    if (panel) {
      ctx.fillStyle = panel.bg; // fills the space beside the stretched panel
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bmp, 0, 0, m.clientWidth * px, bottom * px, 0, 0, m.clientWidth * k, bottom * k); // app header and sidebars, as on screen
    }
  }

  function draw(bmp, top) {
    const y = top - firstTop;
    if (Math.round((y + m.viewHeight) * k) > canvas.height) resize(y + m.viewHeight);
    if (panel) {
      // +1px overdraw hides rounding seams; the next slice (or the footer band) paints over it
      ctx.drawImage(bmp, panel.left * px, panel.top * px, panel.width * px, panel.height * px,
        panel.left * k, (panel.top + y) * k, panel.width * k, (panel.height + 1) * k);
      return;
    }
    const s = k / px;
    const srcW = Math.min(bmp.width, Math.round(m.clientWidth * px));
    const srcH = Math.min(bmp.height, Math.round(m.viewHeight * px));
    // +1px overdraw hides rounding seams; the next slice paints over it
    ctx.drawImage(bmp, 0, 0, srcW, srcH, 0, Math.floor(y * k), Math.round(srcW * s), Math.ceil(srcH * s) + 1);
  }

  return {
    add(blob, top) {
      lastTop = top;
      queue = queue.then(async () => {
        if (failure) return;
        const bmp = await createImageBitmap(blob);
        if (!canvas) start(bmp, top);
        draw(bmp, top);
        if (!panel) return bmp.close();
        if (tail !== bmp) tail?.close();
        tail = bmp; // a panel capture keeps the latest screen for the footer band
      }).catch(err => { failure ??= err; });
    },
    async finish() {
      await queue;
      if (failure) throw failure;
      const css = lastTop - firstTop + m.viewHeight;
      if (Math.round(css * k) !== canvas.height) resize(css);
      if (panel) {
        // whatever sat below the panel moves to the end
        const h = m.viewHeight - bottom;
        ctx.drawImage(tail, 0, bottom * px, m.clientWidth * px, h * px, 0, (bottom + lastTop - firstTop) * k, m.clientWidth * k, h * k);
        tail.close();
      }
      return canvas.convertToBlob({ type: 'image/png' });
    },
  };
}

function stitchOne(blob, m) {
  const image = stitcher(m);
  image.add(blob, 0);
  return image.finish();
}
