import { takeShot } from './db.js';
import { makePdf } from './pdf.js';
import { createEditor, COLORS } from './editor.js';
import { cleanAddress, addressLines, captureTime } from './pageinfo.js';

const $ = id => document.getElementById(id);
const img = $('shot');
const params = new URLSearchParams(location.search);
const pageUrl = params.get('page') ?? '';
const token = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const MAX_CANVAS = 32767;

// Easter egg: each click on the logo shows the next fact.
// Checked against San Diego Zoo (animals.sandiegozoo.org/animals/giraffe) and the Giraffe Conservation Foundation
// (giraffeconservation.org/facts-about-giraffe), Nov 2026. The user picked which ones to show.
const FACTS = [
  'A giraffe has seven neck bones, the same number as you.',
  'No two giraffes have the same coat pattern.',
  'A giraffe’s tongue is about 45 to 50 cm long.',
  'A newborn giraffe is already about 1.8 m tall.',
  'Giraffes can rest standing up and may sleep only 5 to 30 minutes a day.',
  'A giraffe’s heart weighs about 11 kg.',
  'Giraffes have the highest blood pressure of any land animal.',
  'The tight skin on a giraffe’s lower legs works like compression socks. NASA studied it while designing suits for astronauts.',
  'A giraffe’s foot is about 30 cm across, the size of a dinner plate.',
  'A giraffe’s eyes are about the size of golf balls.',
  'Giraffes can run at about 56 km/h over short distances.',
  'A giraffe’s tongue is blue-black, possibly to protect it from sunburn.',
  'Giraffes spend 16 to 20 hours a day eating.',
  'Thick, sticky saliva coats any thorns a giraffe swallows.',
  'Giraffes are born feet first and drop about 2 m to the ground. The fall starts their first breath.',
  'A newborn giraffe can stand within about an hour.',
  'In its first week, a giraffe calf grows about 2.5 cm a day.',
  'Giraffe mums take turns babysitting the calves in a “nursery”.',
  'A giraffe’s spots work like radiators: blood vessels under each patch release heat.',
  'The giraffe’s closest relative is the okapi, a striped forest animal.',
  'There are four species of giraffe, not one.',
  'Giraffes can go days without drinking; they get most of their water from leaves.',
  'Giraffes aren’t silent. They moo, snort, hiss and grunt, though rarely.',
  'A giraffe pregnancy lasts about 14 months.',
];
let fact = -1;
$('logo').onclick = () => {
  fact = (fact + 1) % FACTS.length;
  $('fact').textContent = FACTS[fact];
  $('bubble').hidden = false;
};
$('fact-close').onclick = () => { $('bubble').hidden = true; $('logo').focus(); };

// Report a problem
function openReport(selected) {
  const dialog = $('report-dialog');
  gsReport.wire($('report-form'), { selected, pageUrl, close: () => dialog.close() });
  dialog.showModal();
}
$('report').onclick = () => openReport('wrong');
$('err-report').onclick = () => openReport(params.get('error') === 'blocked' ? 'blocked' : 'stopped');

// Discard: asks only if the shot hasn't left this tab yet (section 7). Esc on the dialog means Keep it.
let saved = false; // downloaded or copied at least once
const closeTab = async () => chrome.tabs.remove((await chrome.tabs.getCurrent()).id);
$('discard').onclick = () => saved ? closeTab() : $('discard-dialog').showModal();
$('discard-keep').onclick = () => $('discard-dialog').close();
$('discard-yes').onclick = closeTab;

// --- Menus (Shape, Color, Page info): open on click, close on Esc and outside click, focus goes back to the button.
const menus = [];
function menu(button, panel, focusInside) {
  const m = {
    button, panel,
    open(show) {
      if (show) menus.forEach(other => other !== m && other.open(false));
      panel.hidden = !show;
      button.setAttribute('aria-expanded', String(show));
      if (show) focusInside();
      else if (panel.contains(document.activeElement)) button.focus();
    },
  };
  menus.push(m);
  return m;
}
const openMenu = () => menus.find(m => !m.panel.hidden);
document.addEventListener('pointerdown', e => {
  for (const m of menus) if (!m.panel.hidden && !m.button.closest('.gs-menu-wrap').contains(e.target)) m.open(false);
});

// Segmented control (radiogroup): click, or arrow keys to move and pick.
function segmented(group, onPick) {
  const items = [...group.querySelectorAll('[role=radio]')];
  const pick = item => {
    items.forEach(i => { i.setAttribute('aria-checked', String(i === item)); i.tabIndex = i === item ? 0 : -1; });
    onPick(item);
  };
  items.forEach((item, i) => {
    item.tabIndex = item.getAttribute('aria-checked') === 'true' ? 0 : -1;
    item.onclick = () => pick(item);
    item.onkeydown = e => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const next = items[(i + step + items.length) % items.length];
      next.focus();
      pick(next);
    };
  });
  return pick;
}

// --- Edit tools
let shot, editor, bakedUrl, mode = null, switching = false;
let before = []; // the shapes when this edit session started, for Cancel
const original = new Image();
const tools = [...document.querySelectorAll('.gs-tools > .gs-tool, #shape')];
function selectTool(tool) {
  tools.forEach(t => t.setAttribute('aria-pressed', String(t === tool)));
  editor?.setTool(tool?.dataset.tool ?? null);
}
tools.forEach(tool => { if (tool.id !== 'shape') tool.onclick = () => selectTool(tool); });

// Shape menu: picking a shape makes it the Shape button's tool.
const shapeBtn = $('shape');
const shapeItems = [...$('shape-menu').querySelectorAll('[data-shape]')];
const shapeMenu = menu(shapeBtn, $('shape-menu'), () => shapeItems.find(i => i.getAttribute('aria-checked') === 'true').focus());
shapeBtn.onclick = () => shapeMenu.open($('shape-menu').hidden);
shapeItems.forEach((item, i) => {
  item.onclick = () => {
    shapeItems.forEach(other => other.setAttribute('aria-checked', String(other === item)));
    shapeBtn.dataset.tool = item.dataset.shape;
    $('shape-icon').innerHTML = item.querySelector('svg').outerHTML; // the button keeps saying "Shape"; its icon shows which one
    shapeBtn.setAttribute('aria-label', `Shape: ${item.textContent.trim()}`);
    shapeMenu.open(false);
    selectTool(shapeBtn);
    shapeBtn.focus();
  };
  item.onkeydown = e => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) { e.preventDefault(); shapeItems[(i + step + shapeItems.length) % shapeItems.length].focus(); }
  };
});

// --- Color for new marks (section 5). Remembered in this extension's own storage; no permission needed.
const COLOR_KEY = 'gs-mark-color';
let markColor = COLORS[0].hex;
try { markColor = localStorage.getItem(COLOR_KEY) || markColor; } catch {}
const check = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 10.5l3.2 3L15 7"/></svg>';
const swatches = COLORS.map(({ name, hex }) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'gs-swatch';
  b.setAttribute('role', 'radio');
  b.setAttribute('aria-label', name);
  b.dataset.hex = hex;
  if (name === 'White') b.dataset.light = '';
  b.style.setProperty('--gs-mark', hex);
  b.innerHTML = `<span style="color: ${name === 'White' || name === 'Sunflower' ? 'var(--gs-ink-900)' : 'var(--gs-white)'}">${check}</span>`;
  $('swatches').append(b);
  return b;
});
function setColor(hex) {
  markColor = hex.toUpperCase();
  editor?.setColor(markColor);
  const named = COLORS.find(c => c.hex === markColor);
  $('color-dot').style.setProperty('--gs-mark', markColor);
  $('custom-dot').style.setProperty('--gs-mark', markColor);
  $('color').setAttribute('aria-label', `Color: ${named ? named.name : `custom ${markColor}`}`);
  swatches.forEach(s => { const on = s.dataset.hex === markColor; s.setAttribute('aria-checked', String(on)); s.tabIndex = on || (!named && s === swatches[0]) ? 0 : -1; });
  try { localStorage.setItem(COLOR_KEY, markColor); } catch {}
}
setColor(markColor);
const colorMenu = menu($('color'), $('color-menu'), () => {
  $('picker').hidden = true;
  $('custom-open').hidden = false;
  (swatches.find(s => s.tabIndex === 0) ?? swatches[0]).focus();
});
$('color').onclick = () => colorMenu.open($('color-menu').hidden);
swatches.forEach((s, i) => {
  s.onclick = () => { setColor(s.dataset.hex); colorMenu.open(false); };
  s.onkeydown = e => {
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 4, ArrowUp: -4 }[e.key];
    if (step) { e.preventDefault(); swatches[(i + step + swatches.length) % swatches.length].focus(); }
  };
});

// Custom colour: saturation/brightness square, hue slider and hex field. Dragging previews; letting go applies,
// so a selected mark isn't recoloured once per pixel of the drag.
let hsv = { h: 0, s: 1, v: 1 };
const hexOf = ({ h, s, v }) => {
  const f = n => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return '#' + [f(5), f(3), f(1)].map(x => Math.round(x * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
};
const hsvOf = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  const h = d === 0 ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s: max ? d / max : 0, v: max };
};
function drawPicker(apply) {
  const hex = hexOf(hsv);
  $('picker').style.setProperty('--gs-hue', hsv.h);
  $('sv-thumb').style.left = `${hsv.s * 100}%`;
  $('sv-thumb').style.top = `${(1 - hsv.v) * 100}%`;
  $('sv').setAttribute('aria-valuetext', `Saturation ${Math.round(hsv.s * 100)}%, brightness ${Math.round(hsv.v * 100)}%`);
  $('hue').value = Math.round(hsv.h);
  if (document.activeElement !== $('hex')) $('hex').value = hex;
  $('custom-dot').style.setProperty('--gs-mark', hex);
  if (apply) setColor(hex);
}
$('custom-open').onclick = () => { // the picker's own heading takes the button's place, as in the design
  $('picker').hidden = false;
  $('custom-open').hidden = true;
  hsv = hsvOf(markColor);
  drawPicker(false);
  $('sv').focus();
};
const svAt = e => {
  const r = $('sv').getBoundingClientRect();
  hsv.s = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  hsv.v = 1 - Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
};
$('sv').onpointerdown = e => { $('sv').setPointerCapture(e.pointerId); svAt(e); drawPicker(false); };
$('sv').onpointermove = e => { if ($('sv').hasPointerCapture(e.pointerId)) { svAt(e); drawPicker(false); } };
$('sv').onpointerup = () => drawPicker(true);
$('sv').onkeydown = e => {
  const d = { ArrowRight: [0.02, 0], ArrowLeft: [-0.02, 0], ArrowUp: [0, 0.02], ArrowDown: [0, -0.02] }[e.key];
  if (!d) return;
  e.preventDefault();
  hsv.s = Math.min(1, Math.max(0, hsv.s + d[0]));
  hsv.v = Math.min(1, Math.max(0, hsv.v + d[1]));
  drawPicker(true);
};
$('hue').oninput = () => { hsv.h = Number($('hue').value); drawPicker(false); };
$('hue').onchange = () => drawPicker(true);
$('hex').oninput = () => {
  const v = $('hex').value.trim().replace(/^#?/, '#');
  if (/^#[0-9a-f]{6}$/i.test(v)) { hsv = hsvOf(v); drawPicker(true); }
};
$('hex').onblur = () => { $('hex').value = hexOf(hsv); };

// --- Page info (section 6): off on every capture, never remembered.
const info = { url: false, time: false, place: 'top' };
const infoMenu = menu($('info'), $('info-menu'), () => $('info-url').disabled ? $('info-time').focus() : $('info-url').focus());
$('info').onclick = () => infoMenu.open($('info-menu').hidden);
for (const [id, key] of [['info-url', 'url'], ['info-time', 'time']]) {
  $(id).onchange = () => {
    info[key] = $(id).checked;
    $('info').setAttribute('aria-pressed', String(info.url || info.time));
    refreshStrip();
  };
}
segmented($('info-place'), item => { info.place = item.dataset.place; refreshStrip(); });

const ICONS = {
  link: new Path2D('M8.5 11.5l3-3M9 6.2l1.3-1.3a3 3 0 0 1 4.3 4.3L13.3 10.5M11 13.8l-1.3 1.3a3 3 0 0 1-4.3-4.3L6.7 9.5'),
  clock: new Path2D('M10 3a7 7 0 1 1 0 14a7 7 0 1 1 0-14M10 6.5V10l2.5 2'),
};
// The strip for an image `width` px wide, or null when page info is off. Text is about 1% of the width (at least 12 px).
async function stripCanvas(width) {
  if (!info.url && !info.time) return null;
  const size = Math.max(12, Math.round(width * 0.01));
  const font = `500 ${size}px "JetBrains Mono", monospace`;
  await document.fonts.load(font);
  const ctx = document.createElement('canvas').getContext('2d');
  ctx.font = font;
  const padX = Math.round(size * 1.3), padY = Math.round(size * 0.8), lineH = Math.round(size * 1.5);
  const icon = Math.round(size * 1.15), gap = Math.round(size * 0.55);
  const time = info.time ? captureTime(shot.takenAt) : '';
  const timeW = info.time ? icon + gap + ctx.measureText(time).width : 0;
  const room = width - 2 * padX - icon - gap - (info.time ? timeW + size * 2 : 0);
  const lines = info.url ? addressLines(cleanAddress(pageUrl), room / ctx.measureText('0').width) : [];
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = 2 * padY + Math.max(1, lines.length) * lineH;
  const c = canvas.getContext('2d');
  c.fillStyle = token('--gs-color-bg');
  c.fillRect(0, 0, width, canvas.height);
  const hair = Math.max(1, Math.round(size / 14)); // the divider faces the image
  c.fillStyle = token('--gs-color-border');
  c.fillRect(0, info.place === 'top' ? canvas.height - hair : 0, width, hair);
  c.fillStyle = c.strokeStyle = token('--gs-color-text');
  c.font = font;
  c.textBaseline = 'middle';
  const mid = padY + lineH / 2;
  const glyph = (path, x) => {
    c.save();
    c.translate(x, mid - icon / 2);
    c.scale(icon / 20, icon / 20);
    c.lineWidth = 1.7; c.lineCap = c.lineJoin = 'round';
    c.stroke(path);
    c.restore();
  };
  if (info.url) {
    glyph(ICONS.link, padX);
    lines.forEach((line, i) => c.fillText(line, padX + icon + gap, mid + i * lineH));
  }
  if (info.time) {
    const x = width - padX - ctx.measureText(time).width;
    glyph(ICONS.clock, x - gap - icon);
    c.fillText(time, x, mid);
  }
  return canvas;
}
// The on-screen preview, drawn by the same code as the export.
let stripJob = 0;
async function refreshStrip() {
  const job = ++stripJob;
  const width = mode ? editor.outputSize.w : drawn?.width ?? img.naturalWidth;
  const strip = width ? await stripCanvas(width) : null;
  if (job !== stripJob) return;
  for (const place of ['top', 'bottom']) {
    const view = $(`strip-${place}`), show = strip && info.place === place;
    view.hidden = !show;
    if (show) { view.width = strip.width; view.height = strip.height; view.getContext('2d').drawImage(strip, 0, 0); }
  }
}

// --- Modes: Crop and Edit share the bar under the header (sections 2 to 4).
async function showImage(url) {
  img.src = url;
  await img.decode();
}
function syncHistory() {
  $('undo').disabled = !editor?.canUndo;
  $('redo').disabled = !editor?.canRedo;
  fitView();
}
// While editing, the image shows only the cropped area, matching the editor's view (undo can bring a crop back).
function fitView() {
  const v = mode === 'edit' && editor?.view, W = original.naturalWidth, H = original.naturalHeight;
  img.style.objectViewBox = v && (v.w < W || v.h < H) ? `inset(${v.y}px ${W - v.x - v.w}px ${H - v.y - v.h}px ${v.x}px)` : '';
}
// A first crop starts on the part of the page in view, with a margin all round, so every handle is in reach.
function cropStart() {
  const r = $('layer').getBoundingClientRect(), W = original.naturalWidth, k = W / r.width;
  const grow = Math.max(0, 64 - $('crop-bar').offsetHeight); // the bar is still sliding open and will push the image down this much
  const imgTop = r.top + grow, barBottom = $('view-bar').getBoundingClientRect().bottom + 64;
  const top = Math.max(imgTop, barBottom), bottom = Math.min(r.bottom + grow, innerHeight);
  const y0 = (top - imgTop) * k, h = Math.max(0, bottom - top) * k;
  const m = Math.round(Math.min(W, h) * 0.08);
  return { x: m, y: y0 + m, w: W - 2 * m, h: Math.max(32 * k, h - 2 * m) };
}
// Done/Apply: the marks and the crop become the image every download and copy uses; the shapes stay editable.
// The drawing goes on screen at once and the PNG is made in the background, so the bar closes without waiting
// for the encode. Downloads and Copy wait for `pending`.
let drawn = null, pending = null, bakeJob = 0;
function dropDrawn() {
  if (!drawn) return;
  drawn.remove();
  drawn.width = drawn.height = 0; // frees its memory now; tall shots are hundreds of MB
  drawn = null;
  img.hidden = false;
}
function rebake() {
  const job = ++bakeJob;
  dropDrawn();
  if (!editor.hasEdits) {
    if (bakedUrl) URL.revokeObjectURL(bakedUrl);
    bakedUrl = null;
    shot.blob = shot.original;
    pending = null;
    return;
  }
  const canvas = editor.draw();
  canvas.className = 'gs-drawn';
  img.before(canvas);
  img.hidden = true;
  drawn = canvas;
  pending = new Promise(r => canvas.toBlob(r, 'image/png')).then(async blob => {
    if (job !== bakeJob) return;
    if (!blob) throw new Error('This screenshot is too big to save after editing.');
    if (bakedUrl) URL.revokeObjectURL(bakedUrl);
    bakedUrl = URL.createObjectURL(blob);
    shot.blob = blob;
    if (!mode && drawn === canvas) { await showImage(bakedUrl); dropDrawn(); } // swap the drawing for the saved image
    if (job === bakeJob) pending = null;
  });
}
function showBar(name) {
  for (const m of ['crop', 'edit']) {
    $(`${m}-bar`).hidden = m !== name;
    $(m).setAttribute('aria-pressed', String(m === name));
  }
  $('layer').toggleAttribute('hidden', !name); // an <svg> has no .hidden property
}
// Opening one closes the other: a crop is applied and marks are kept. Pressing the open one again is Cancel.
async function openMode(next) {
  if (switching) return;
  if (mode === next) return closeMode(false);
  switching = true;
  try {
    if (mode) await leave(true);
    editor ??= createEditor(original, $('layer'), syncHistory);
    editor.setColor(markColor);
    dropDrawn();
    await showImage(original.src);
    mode = next;
    showBar(next);
    fitView(); // Crop shows the whole image, Edit only the cropped part: switching between them must reset it
    if (next === 'crop') {
      editor.startCrop(({ w, h }) => { $('crop-size').textContent = `${w} × ${h} px`; }, cropStart());
      pickRatio($('crop-shapes').querySelector('[data-ratio=""]'));
      $('crop-apply').focus();
    } else {
      before = editor.shapes;
      selectTool(null);
      editor.deselect();
      syncHistory();
      tools[0].focus();
    }
    refreshStrip();
  } finally {
    switching = false;
  }
}
async function leave(apply) {
  menus.forEach(m => m.open(false));
  if (mode === 'crop') apply ? editor.applyCrop() : editor.cancelCrop();
  if (mode === 'edit') { if (!apply) editor.restore(before); selectTool(null); editor.deselect(); }
  if (apply) rebake();
}
async function closeMode(apply) {
  if (!mode || switching) return;
  switching = true;
  const was = mode;
  try {
    const keyboard = usingKeys && $(`${was}-bar`).contains(document.activeElement);
    await leave(apply);
    mode = null;
    showBar(null);
    fitView();
    if (!drawn) {
      await pending; // Done, then Edit and Cancel straight away: wait for the image that Done is still saving
      await showImage(bakedUrl ?? original.src);
    }
    refreshStrip();
    if (keyboard) $(was).focus(); // keyboard users land back on Crop/Edit; a mouse click leaves no tooltip behind
  } catch (err) {
    alert(`That didn't work: ${err.message}`);
  } finally {
    switching = false;
  }
}
// Working on the image takes focus off the bar, so Enter then applies the crop (or edits a text mark) instead of
// pressing the last-clicked button.
$('layer').addEventListener('pointerdown', () => { if (!document.activeElement?.matches('.gs-text-input')) document.activeElement?.blur(); }); // the editor finishes an open text box itself
// Keyboard or mouse? Decides whether closing a bar puts focus (and so the tooltip) back on Crop or Edit.
let usingKeys = false;
document.addEventListener('keydown', () => { usingKeys = true; }, true);
document.addEventListener('pointerdown', () => { usingKeys = false; }, true);
$('crop').onclick = () => openMode('crop');
$('edit').onclick = () => openMode('edit');
const pickRatio = segmented($('crop-shapes'), item => editor?.setRatio(Number(item.dataset.ratio) || null));
$('crop-reset').onclick = () => editor.resetCrop();
$('crop-cancel').onclick = () => closeMode(false);
$('crop-apply').onclick = () => closeMode(true);
$('cancel').onclick = () => closeMode(false);
$('done').onclick = () => closeMode(true);
$('undo').onclick = () => editor.undo();
$('redo').onclick = () => editor.redo();
if (!/Mac|iPhone|iPad/.test(navigator.platform)) { $('undo-key').textContent = 'Ctrl+Z'; $('redo-key').textContent = 'Ctrl+Shift+Z'; }

// Keyboard (section 9). Single letters are ignored while typing, including in a Text mark.
document.addEventListener('keydown', e => {
  if (document.querySelector('dialog[open]')) return;
  const typing = e.target.closest?.('input, textarea, [contenteditable]');
  const key = e.key.toLowerCase(), plain = !e.metaKey && !e.ctrlKey && !e.altKey;
  if (e.key === 'Escape') {
    const open = openMenu();
    if (open) { e.preventDefault(); open.open(false); open.button.focus(); return; }
    if (typing) return;
    if (mode === 'edit' && editor.hasSelection) return editor.deselect(); // a first Esc lets go of the mark, so it can't cost the edits
    if (mode) { e.preventDefault(); closeMode(false); }
    return;
  }
  if (typing || $('crop').disabled) return;
  if (plain && key === 'c' && !e.shiftKey) { e.preventDefault(); openMode('crop'); }
  else if (plain && key === 'e' && !e.shiftKey) { e.preventDefault(); openMode('edit'); }
  else if (e.key === 'Enter' && mode === 'crop' && !e.target.closest('#crop-cancel, #crop-reset, #view-bar')) { e.preventDefault(); closeMode(true); }
  else if (e.key === 'Enter' && mode === 'edit' && !e.target.closest('button, a') && editor.editText()) e.preventDefault();
  else if (mode === 'edit' && (e.metaKey || e.ctrlKey) && key === 'z') { e.preventDefault(); e.shiftKey ? editor.redo() : editor.undo(); }
  else if (mode === 'edit' && (e.key === 'Delete' || e.key === 'Backspace') && editor.hasSelection) { e.preventDefault(); editor.removeSelected(); }
});

// --- Export (section 8): always what's on screen. Open-edit marks are baked in, a pending crop applied, and the
// page info strip added. The bar stays open.
async function output() {
  if (!mode) await pending; // the last Done or Apply may still be saving
  const blob = mode ? (editor.hasEdits ? await editor.bake() : shot.original) : shot.blob;
  if (!info.url && !info.time) return blob;
  const bmp = await createImageBitmap(blob);
  const strip = await stripCanvas(bmp.width);
  const total = bmp.height + strip.height;
  const k = Math.min(1, MAX_CANVAS / total); // a capture already at Chrome's height limit shrinks a little to make room
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * k);
  canvas.height = Math.round(total * k);
  const ctx = canvas.getContext('2d');
  ctx.scale(k, k);
  const top = info.place === 'top';
  ctx.drawImage(strip, 0, top ? 0 : bmp.height);
  ctx.drawImage(bmp, 0, top ? strip.height : 0);
  bmp.close();
  return new Promise(r => canvas.toBlob(r, 'image/png'));
}

function fail(title, text) {
  $('err-title').textContent = title;
  $('err-text').textContent = text;
  $('error-card').hidden = false;
  $('shot-actions').hidden = true;
  $('saved-label').hidden = true;
}

function filename({ hostname, takenAt }, ext) {
  const d = new Date(takenAt);
  const p = n => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const time = `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `screenshot-${hostname}-${date}-${time}.${ext}`;
}

let savedTimer;
function flash(text) {
  const label = $('saved-label');
  label.textContent = text;
  label.className = 'gs-saved';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { label.textContent = 'Download as'; label.className = 'gs-bar__label'; }, 3000);
}
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  saved = true;
  flash('Saved to Downloads');
}

// Draws the image (or a band of it) onto a white canvas; JPEG has no alpha.
function canvasOf(bmp, y, h) {
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = token('--gs-white');
  ctx.fillRect(0, 0, canvas.width, h);
  ctx.drawImage(bmp, 0, y, canvas.width, h, 0, 0, canvas.width, h);
  return canvas;
}
const jpeg = canvas => new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));

// Where a page that starts at y should end: the lowest blank pixel row in its last 15%, so a line of text isn't cut
// in half. A blank row has almost no edges between neighbouring pixels (a 1 px border or two is allowed); if there
// is none in reach (a photo across the break), the page ends at the full A4 height.
function pageEnd(bmp, y, pageHeight) {
  const end = y + pageHeight;
  if (bmp.height - y <= pageHeight * 1.05) return bmp.height; // a short tail joins the last page instead of making its own
  const w = bmp.width, look = Math.round(pageHeight * 0.15);
  const ctx = Object.assign(document.createElement('canvas'), { width: w, height: look }).getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, end - look, w, look, 0, 0, w, look);
  const d = ctx.getImageData(0, 0, w, look).data;
  for (let row = look - 1; row >= 0; row--) {
    let edges = 0;
    for (let i = row * w * 4 + 4, stop = (row + 1) * w * 4; i < stop && edges <= 6; i += 4) {
      if (Math.abs(d[i] - d[i - 4]) + Math.abs(d[i + 1] - d[i - 3]) + Math.abs(d[i + 2] - d[i - 2]) > 30) edges++;
    }
    if (edges <= 6) return end - look + row + 1;
  }
  return end;
}

// Cuts the image into A4-width JPEG pages, each ending on a blank row where it can (so pages vary a little in height).
async function toPdf(bmp) {
  const { width: w, height: h } = bmp;
  const pageHeight = Math.round(w * 841.89 / 595.28);
  const pages = [];
  for (let y = 0; y < h;) {
    const end = Math.max(y + 1, pageEnd(bmp, y, pageHeight));
    pages.push({ jpeg: new Uint8Array(await (await jpeg(canvasOf(bmp, y, end - y))).arrayBuffer()), width: w, height: end - y });
    y = end;
  }
  return new Blob([makePdf(pages)], { type: 'application/pdf' });
}

// A guard, not `disabled`, so keyboard focus stays on the button while it works.
function slowButton(btn, work) {
  let running = false;
  btn.onclick = async () => {
    if (running) return;
    running = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      await work();
    } catch (err) {
      alert(`That didn't work: ${err.message}`);
    } finally {
      running = false;
      btn.removeAttribute('aria-busy');
    }
  };
}

async function load() {
  const error = params.get('error');
  if (error === 'blocked') return fail("This page can't be captured", "Chrome doesn't let extensions capture this page.");
  if (error) return fail('The capture stopped', error);
  shot = await takeShot(params.get('id') ?? '');
  if (!shot) return fail('This screenshot is no longer available', 'Screenshots are kept only until their tab opens. Take a new shot from the page.');

  shot.original = shot.blob;
  original.src = URL.createObjectURL(shot.blob);
  await original.decode();
  await showImage(original.src);
  $('frame').hidden = false;
  document.title = `Giraffe Shot · ${shot.hostname}`;
  const address = cleanAddress(pageUrl);
  $('info-url-text').textContent = address ? addressLines(address, 38).join('\n') : 'No address for this page';
  $('info-url').disabled = !address;
  $('info-time-text').textContent = captureTime(shot.takenAt);
  const withImage = async work => { const bmp = await createImageBitmap(await output()); try { return await work(bmp); } finally { bmp.close(); } };
  slowButton($('png'), async () => download(await output(), filename(shot, 'png')));
  slowButton($('jpg'), async () => download(await withImage(bmp => jpeg(canvasOf(bmp, 0, bmp.height))), filename(shot, 'jpg')));
  slowButton($('pdf'), async () => download(await withImage(toPdf), filename(shot, 'pdf')));
  // PNG is the one image type every browser clipboard accepts. The item takes a promise, so the click still counts
  // as the user's gesture after the image is built.
  slowButton($('copy'), async () => {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': output() })]);
    saved = true;
    flash('Copied to clipboard');
  });
  for (const id of ['png', 'jpg', 'pdf', 'copy', 'crop', 'edit']) $(id).disabled = false;
}

load().catch(err => fail('Could not open the screenshot', err.message));
