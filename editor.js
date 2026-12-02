// Screenshot editor. Edits are kept as a list of shapes in image pixels and drawn in an SVG layer over
// the image (cheap to redraw, even on 30,000 px captures); they are only rasterised once, by bake().
// Shapes: box, rbox (rounded), ellipse, highlight, blur, text and crop are rectangles { x, y, w, h, rot }; an arrow is { x1, y1, x2, y2 }.
const NS = 'http://www.w3.org/2000/svg';
// Mark colors (HANDOFF 1.1, section 5). These colour the user's marks, not the UI, so they live here and not in the tokens.
export const COLORS = [
  { name: 'Coral', hex: '#FB5134' }, { name: 'Sunflower', hex: '#FFC52E' }, { name: 'Leaf', hex: '#1FA463' }, { name: 'Sky', hex: '#2F80ED' },
  { name: 'Violet', hex: '#8B5CF6' }, { name: 'Red', hex: '#D21F3C' }, { name: 'Ink', hex: '#1F1A18' }, { name: 'White', hex: '#FFFFFF' },
];
const hue = o => o.color ?? COLORS[0].hex; // marks made before 1.1 have no colour of their own
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const turn = (x, y, a) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
const centre = o => ({ x: o.x + o.w / 2, y: o.y + o.h / 2 });
const deg = o => (o.rot ?? 0) * 180 / Math.PI;

// Sharp arrow, shared by the SVG preview and the baked canvas: a pointed head, and a shaft that stops inside it
// so no line cap blunts the tip.
function arrowParts({ x1, y1, x2, y2, sw }) {
  const a = Math.atan2(y2 - y1, x2 - x1), len = sw * 5.5, spread = Math.PI / 8;
  const head = [[x2, y2], [x2 - len * Math.cos(a - spread), y2 - len * Math.sin(a - spread)],
    [x2 - len * Math.cos(a + spread), y2 - len * Math.sin(a + spread)]];
  const back = Math.min(len * 0.8, Math.hypot(x2 - x1, y2 - y1));
  return { head, end: [x2 - back * Math.cos(a), y2 - back * Math.sin(a)] };
}
const radius = o => Math.min(o.w, o.h) * 0.2; // rounded box corners grow with the box

// World position of a point given relative to a rectangle's centre, in its own rotated axes.
function fromLocal(o, lx, ly) {
  const c = centre(o), [dx, dy] = turn(lx, ly, o.rot ?? 0);
  return [c.x + dx, c.y + dy];
}

// img: the displayed screenshot; layer: an <svg> laid over it; onChange(): history changed.
export function createEditor(img, layer, onChange) {
  const W = img.naturalWidth, H = img.naturalHeight;
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue('--gs-color-primary').trim(); // the crop frame
  const shade = css.getPropertyValue('--gs-color-text').trim();
  const surface = css.getPropertyValue('--gs-color-surface').trim();
  const font = css.getPropertyValue('--gs-font-body').trim();
  const measure = document.createElement('canvas').getContext('2d');
  // History holds whole shape lists, so a move, resize or rotation undoes like any other edit.
  let ops = [], past = [], future = [];
  let tool = null, selected = -1, drag = null, draft = null;
  let color = COLORS[0].hex; // for new marks
  let crop = null, ratio = null, onCropSize = null; // the crop box while Crop mode is open
  let editing = -1; // the text mark whose words are being changed
  let lastTap = {}; // the last click (no drag) on a mark, for double-clicks: pointer capture sends the browser's dblclick to the layer
  let typing = null; // finishes the open text box

  // What the layer shows: the whole image while cropping, otherwise just the cropped area (the rest is gone anyway).
  const view = () => (!crop && ops.findLast(o => o.type === 'crop')) || { x: 0, y: 0, w: W, h: H };
  const scale = () => view().w / layer.getBoundingClientRect().width; // image px per screen px
  const point = e => {
    const r = layer.getBoundingClientRect(), v = view();
    return { x: clamp(v.x + (e.clientX - r.left) * v.w / r.width, v.x, v.x + v.w), y: clamp(v.y + (e.clientY - r.top) * v.h / r.height, v.y, v.y + v.h) };
  };
  const light = hex => { const n = parseInt(hex.slice(1), 16); return ((n >> 16) * 299 + (n >> 8 & 255) * 587 + (n & 255) * 114) / 1000 > 200; };
  const el = (name, attrs, parent = layer) => {
    const node = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return parent.appendChild(node);
  };

  function render() {
    layer.replaceChildren();
    const v = view();
    layer.setAttribute('viewBox', `${v.x} ${v.y} ${v.w} ${v.h}`);
    const s = scale(), list = draft ?? ops;
    const defs = el('defs', {});
    const grab = { stroke: 'transparent', 'stroke-width': 14 * s, fill: 'none', 'pointer-events': 'stroke' }; // easy-to-hit outline
    list.forEach((o, i) => {
      if (o.type === 'crop' || i === editing) return;
      const g = el('g', crop ? { 'pointer-events': 'none' } : { 'data-i': i, style: 'cursor: move' }), color = hue(o);
      if (o.type === 'arrow') {
        const { head, end } = arrowParts(o);
        el('line', { x1: o.x1, y1: o.y1, x2: end[0], y2: end[1], stroke: color, 'stroke-width': o.sw }, g);
        el('polygon', { points: head.join(' '), fill: color }, g);
        el('line', { x1: o.x1, y1: o.y1, x2: o.x2, y2: o.y2, ...grab }, g);
        return;
      }
      const c = centre(o), spin = `rotate(${deg(o)} ${c.x} ${c.y})`, box = { x: o.x, y: o.y, width: o.w, height: o.h };
      if (o.type === 'blur') {
        // the image stays upright; only the clip (and the hit area) turn with the shape
        const reach = Math.hypot(o.w, o.h) / 2 + o.r * 3;
        el('feGaussianBlur', { stdDeviation: o.r }, el('filter', { id: `b${i}`, filterUnits: 'userSpaceOnUse', x: c.x - reach, y: c.y - reach, width: 2 * reach, height: 2 * reach }, defs));
        el('rect', { ...box, transform: spin }, el('clipPath', { id: `c${i}` }, defs));
        el('image', { href: img.src, width: W, height: H, filter: `url(#b${i})`, 'pointer-events': 'none' }, el('g', { 'clip-path': `url(#c${i})` }, g));
        el('rect', { ...box, transform: spin, fill: 'transparent' }, g);
        return;
      }
      g.setAttribute('transform', spin);
      if (o.type === 'box' || o.type === 'rbox') {
        const rx = o.type === 'rbox' ? radius(o) : 0;
        el('rect', { ...box, rx, fill: 'none', stroke: color, 'stroke-width': o.sw, 'stroke-linejoin': 'round' }, g);
        el('rect', { ...box, rx, ...grab }, g);
      }
      if (o.type === 'ellipse') {
        const ring = { cx: c.x, cy: c.y, rx: o.w / 2, ry: o.h / 2 };
        el('ellipse', { ...ring, fill: 'none', stroke: color, 'stroke-width': o.sw }, g);
        el('ellipse', { ...ring, ...grab }, g);
      }
      if (o.type === 'highlight') el('rect', { ...box, fill: color, 'fill-opacity': 0.35, style: 'mix-blend-mode: multiply' }, g);
      if (o.type === 'text') {
        el('text', { x: o.x, y: o.y, fill: color, 'font-family': font, 'font-weight': 600, 'font-size': o.size, 'dominant-baseline': 'hanging' }, g).textContent = o.text;
        el('rect', { ...box, fill: 'transparent' }, g);
      }
    });
    if (crop) return cropFrame(s);
    if (list[selected] && selected !== editing) handles(list[selected], s);
  }

  // Crop mode: the outside dimmed, a coral frame with rule-of-thirds lines, corner squares and side bars.
  function cropFrame(s) {
    const { x, y, w, h } = crop;
    el('path', { d: `M0 0H${W}V${H}H0Z M${x} ${y}h${w}v${h}h${-w}Z`, fill: shade, 'fill-opacity': 0.45, 'fill-rule': 'evenodd', 'pointer-events': 'none' });
    for (const k of [1, 2]) {
      const line = { stroke: surface, 'stroke-opacity': 0.7, 'stroke-width': s, 'pointer-events': 'none' };
      el('line', { x1: x + w * k / 3, y1: y, x2: x + w * k / 3, y2: y + h, ...line });
      el('line', { x1: x, y1: y + h * k / 3, x2: x + w, y2: y + h * k / 3, ...line });
    }
    el('rect', { x, y, width: w, height: h, fill: 'transparent', stroke: accent, 'stroke-width': 2 * s, 'data-h': 'move', style: 'cursor: move' });
    const spots = { nw: [x, y], n: [x + w / 2, y], ne: [x + w, y], e: [x + w, y + h / 2], se: [x + w, y + h], s: [x + w / 2, y + h], sw: [x, y + h], w: [x, y + h / 2] };
    const cursors = { nw: 'nwse', se: 'nwse', ne: 'nesw', sw: 'nesw', n: 'ns', s: 'ns', e: 'ew', w: 'ew' };
    for (const [name, [cx, cy]] of Object.entries(spots)) {
      const side = name.length === 1, long = 22 * s, thin = 7 * s, corner = 11 * s;
      const [bw, bh] = side ? (name === 'n' || name === 's' ? [long, thin] : [thin, long]) : [corner, corner];
      const g = el('g', { 'data-h': name, style: `cursor: ${cursors[name]}-resize` });
      el('rect', { x: cx - 14 * s, y: cy - 14 * s, width: 28 * s, height: 28 * s, fill: 'transparent', 'data-h': name }, g); // easy to grab
      el('rect', { x: cx - bw / 2, y: cy - bh / 2, width: bw, height: bh, rx: side ? thin / 2 : 2 * s, fill: surface, stroke: accent, 'stroke-width': 2 * s, 'data-h': name }, g);
    }
    onCropSize?.({ w: Math.round(w), h: Math.round(h) });
  }

  // The crop box while dragging a handle (or the box itself), kept inside the image and to the chosen shape.
  function cropDragged(p) {
    const o = drag.from, min = 16 * scale(), k = drag.kind;
    if (k === 'move') return { ...o, x: clamp(o.x + p.x - drag.start.x, 0, W - o.w), y: clamp(o.y + p.y - drag.start.y, 0, H - o.h) };
    let L = o.x, T = o.y, R = o.x + o.w, B = o.y + o.h;
    if (k.includes('w')) L = clamp(p.x, 0, R - min);
    if (k.includes('e')) R = clamp(p.x, L + min, W);
    if (k.includes('n')) T = clamp(p.y, 0, B - min);
    if (k.includes('s')) B = clamp(p.y, T + min, H);
    if (ratio) {
      let w = R - L, h = B - T;
      if (k.length === 2) { // corner: shrink to the shape, the opposite corner stays put
        if (w / h > ratio) w = h * ratio; else h = w / ratio;
        if (k.includes('w')) L = R - w; else R = L + w;
        if (k.includes('n')) T = B - h; else B = T + h;
      } else if (k === 'e' || k === 'w') { // side: the other side follows, around the middle
        const cy = o.y + o.h / 2, room = 2 * Math.min(cy, H - cy);
        h = w / ratio;
        if (h > room) { h = room; w = h * ratio; if (k === 'w') L = R - w; else R = L + w; }
        T = cy - h / 2; B = cy + h / 2;
      } else {
        const cx = o.x + o.w / 2, room = 2 * Math.min(cx, W - cx);
        w = h * ratio;
        if (w > room) { w = room; h = w / ratio; if (k === 'n') T = B - h; else B = T + h; }
        L = cx - w / 2; R = cx + w / 2;
      }
    }
    return { x: L, y: T, w: R - L, h: B - T };
  }

  // Selection outline plus drag handles: corners resize, the knob above rotates, arrow ends move.
  function handles(o, s) {
    const knob = (x, y, name, cursor) => el('circle', { cx: x, cy: y, r: 6.5 * s, fill: surface, stroke: shade, 'stroke-width': 1.5 * s, 'data-h': name, style: `cursor: ${cursor}` });
    if (o.type === 'arrow') {
      knob(o.x1, o.y1, 'p1', 'crosshair');
      knob(o.x2, o.y2, 'p2', 'crosshair');
      return;
    }
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => [sx, sy, ...fromLocal(o, sx * o.w / 2, sy * o.h / 2)]);
    el('polygon', { points: corners.map(c => c.slice(2)).join(' '), fill: 'none', stroke: shade, 'stroke-width': 1.5 * s, 'stroke-dasharray': `${5 * s} ${4 * s}`, 'pointer-events': 'none' });
    if (o.type !== 'crop') {
      const top = fromLocal(o, 0, -o.h / 2), out = fromLocal(o, 0, -o.h / 2 - 30 * s);
      el('line', { x1: top[0], y1: top[1], x2: out[0], y2: out[1], stroke: shade, 'stroke-width': 1.5 * s, 'pointer-events': 'none' });
      knob(out[0], out[1], 'rot', 'grab');
    }
    for (const [sx, sy, x, y] of corners) knob(x, y, `${sx},${sy}`, sx === sy ? 'nwse-resize' : 'nesw-resize');
    if (o.type === 'text') return; // text only scales as a whole
    for (const [sx, sy] of [[0, -1], [1, 0], [0, 1], [-1, 0]]) { // sides stretch one way
      const [x, y] = fromLocal(o, sx * o.w / 2, sy * o.h / 2);
      knob(x, y, `${sx},${sy}`, sx ? 'ew-resize' : 'ns-resize');
    }
  }

  function commit(next, select = selected) {
    past.push(ops);
    ops = next;
    future = [];
    selected = select;
    draft = null;
    render();
    onChange();
  }

  // The shape being dragged, recomputed from its state at pointer-down (drag.from) and the pointer now.
  function dragged(p) {
    const o = drag.from, s = scale(), min = 8 * s;
    const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    if (drag.kind === 'move') return o.type === 'arrow' ? { ...o, x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy } : { ...o, x: o.x + dx, y: o.y + dy };
    if (drag.kind === 'p1') return { ...o, x1: p.x, y1: p.y };
    if (drag.kind === 'p2') return { ...o, x2: p.x, y2: p.y };
    const c = centre(o);
    if (drag.kind === 'rot') {
      let rot = Math.atan2(p.y - c.y, p.x - c.x) + Math.PI / 2;
      const quarter = Math.round(rot / (Math.PI / 2)) * Math.PI / 2;
      if (Math.abs(rot - quarter) < 0.05) rot = quarter; // snap when nearly straight
      return { ...o, rot };
    }
    // corner or side: the opposite corner (or side) stays where it is
    const [sx, sy] = drag.kind.split(',').map(Number), rot = o.rot ?? 0;
    const [fx, fy] = fromLocal(o, -sx * o.w / 2, -sy * o.h / 2);
    const [lx, ly] = turn(p.x - fx, p.y - fy, -rot);
    let w = sx ? Math.max(min, sx * lx) : o.w, h = sy ? Math.max(min, sy * ly) : o.h, size = o.size;
    if (o.type === 'text' || (drag.shift && sx && sy)) { // text, or Shift on a corner, keeps the proportions; text's font size follows
      const k = Math.max(w / o.w, h / o.h);
      w = o.w * k; h = o.h * k; size = o.size * k;
    }
    const [cx, cy] = turn(sx * w / 2, sy * h / 2, rot);
    return { ...o, x: fx + cx - w / 2, y: fy + cy - h / 2, w, h, ...(o.type === 'text' ? { size } : {}) };
  }

  // A text box at `at` (image px): a new mark, or the words of mark `index`. Typed in the mark's own colour and size.
  function textInput(at, index = -1) {
    const old = ops[index], s = scale(), v = view();
    const size = old ? old.size : 20 * s, ink = old ? hue(old) : color;
    const input = document.createElement('input');
    input.className = 'gs-text-input';
    input.setAttribute('aria-label', old ? 'Edit text' : 'Text to add');
    input.value = old?.text ?? '';
    input.style.color = input.style.borderColor = ink;
    if (light(ink)) input.style.background = shade; // white text on a white box would vanish
    const px = size / s; // on-screen font size
    input.style.font = `600 ${px}px ${font}`;
    input.style.height = `${Math.max(36, px * 1.6)}px`;
    input.style.left = `${(at.x - v.x) / s - 10}px`; // 10 = border + padding, so the words land where the mark is
    input.style.top = `${(at.y - v.y) / s - Math.max(36, px * 1.6) / 2 + px * 0.55}px`;
    layer.parentElement.append(input);
    editing = index;
    render();
    input.focus();
    if (old) input.select();
    let done = false;
    const finish = keep => {
      if (done) return;
      done = true;
      typing = null;
      editing = -1;
      const text = input.value.trim();
      input.remove();
      measure.font = `600 ${size}px ${font}`;
      if (!keep) return render();
      if (!old) return text ? commit([...ops, { type: 'text', x: at.x, y: at.y, w: measure.measureText(text).width, h: size * 1.15, text, size, color }], ops.length) : render();
      if (!text) return commit(ops.filter((_, i) => i !== index), -1); // emptied: the mark goes
      if (text === old.text) return render();
      commit(ops.map((o, i) => i === index ? { ...o, text, w: measure.measureText(text).width } : o), index);
    };
    input.onkeydown = ev => { if (ev.key === 'Enter') finish(true); if (ev.key === 'Escape') finish(false); };
    input.onblur = () => finish(true);
    typing = finish;
  }

  layer.onpointerdown = e => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (typing) return typing(true); // a click away from an open text box just finishes it, like Enter
    const p = point(e), handle = e.target.dataset?.h, hit = e.target.closest('[data-i]');
    if (crop) {
      if (!handle) return;
      drag = { kind: handle, start: p, from: crop, crop: true };
    } else if (handle) drag = { kind: handle, start: p, from: ops[selected], at: selected };
    else if (hit && ops[hit.dataset.i]?.type === 'text' && lastTap.i === hit.dataset.i && e.timeStamp - lastTap.t < 450) {
      selected = Number(hit.dataset.i); // a double-click on a text mark edits its words; a press-and-drag moves it
      lastTap = {};
      return textInput(ops[selected], selected);
    } else if (hit) {
      selected = Number(hit.dataset.i);
      drag = { kind: 'move', start: p, from: ops[selected], at: selected, tap: { i: hit.dataset.i, t: e.timeStamp } };
      render();
    } else if (tool === 'text') {
      selected = -1;
      render();
      return textInput(p);
    } else if (tool) {
      selected = -1;
      drag = { kind: 'draw', start: p };
    } else {
      selected = -1;
      render();
      return;
    }
    layer.setPointerCapture(e.pointerId);
  };
  layer.onpointermove = e => {
    if (!drag) return;
    const p = point(e), s = scale();
    drag.shift = e.shiftKey;
    if (drag.crop) {
      crop = cropDragged(p);
    } else if (drag.kind === 'draw') {
      const a = drag.start, dx = p.x - a.x, dy = p.y - a.y;
      let q = p;
      if (e.shiftKey && tool === 'arrow') { // Shift: arrows snap to 45 degrees, shapes keep 1:1, as in Photoshop
        const turnTo = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI / 4, len = Math.hypot(dx, dy);
        q = { x: a.x + len * Math.cos(turnTo), y: a.y + len * Math.sin(turnTo) };
      } else if (e.shiftKey) {
        const m = Math.max(Math.abs(dx), Math.abs(dy));
        q = { x: a.x + (dx < 0 ? -m : m), y: a.y + (dy < 0 ? -m : m) };
      }
      const shape = tool === 'arrow'
        ? { type: 'arrow', x1: a.x, y1: a.y, x2: q.x, y2: q.y, sw: 3 * s, color }
        : { type: tool, x: Math.min(a.x, q.x), y: Math.min(a.y, q.y), w: Math.abs(a.x - q.x), h: Math.abs(a.y - q.y), sw: 3 * s, r: 8 * s, ...(tool === 'blur' ? {} : { color }) };
      draft = [...ops, shape];
    } else {
      draft = ops.map((o, i) => i === drag.at ? dragged(p) : o);
    }
    render();
  };
  layer.onpointerup = () => {
    if (drag?.crop) { drag = null; return; }
    if (!drag) return;
    const { kind, tap } = drag, next = draft;
    drag = draft = null;
    lastTap = !next && tap ? tap : {}; // only a click, not a drag, can be the first half of a double-click
    if (!next) return render(); // a click without movement: just a selection
    if (kind !== 'draw') return commit(next);
    const o = next.at(-1);
    const big = (o.type === 'arrow' ? Math.hypot(o.x2 - o.x1, o.y2 - o.y1) : Math.min(o.w, o.h)) > 4 * scale();
    big ? commit(next, next.length - 1) : render(); // ignore stray clicks; a new shape starts selected
  };

  return {
    setTool(name) {
      tool = name;
      layer.style.pointerEvents = 'auto';
      layer.style.cursor = name ? 'crosshair' : 'default';
    },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },
    get hasEdits() { return ops.length > 0 || !!crop; },
    get hasSelection() { return selected >= 0; },
    undo() { if (past.length) { future.push(ops); ops = past.pop(); selected = -1; render(); onChange(); } },
    redo() { if (future.length) { past.push(ops); ops = future.pop(); selected = -1; render(); onChange(); } },
    get shapes() { return ops; },
    // Back to an earlier shape list (Cancel); the history starts again from there.
    restore(list) { ops = list; past = []; future = []; selected = -1; drag = draft = null; render(); onChange(); },
    deselect() { selected = -1; render(); },
    editText() { // Enter on a selected text mark
      if (ops[selected]?.type !== 'text') return false;
      textInput(ops[selected], selected);
      return true;
    },
    get view() { return view(); },
    removeSelected() { if (ops[selected]) commit(ops.filter((_, i) => i !== selected), -1); },

    // Colour for new marks; a selected mark takes it too (blur has none).
    get color() { return color; },
    setColor(hex) {
      color = hex;
      const o = ops[selected];
      if (o && o.type !== 'blur' && hue(o) !== hex) commit(ops.map((m, i) => i === selected ? { ...m, color: hex } : m));
    },

    // Crop mode. A crop is one op ({ type: 'crop' }); a new one replaces the old. onSize gets the output size in image px.
    // start: where a first crop begins (image px); an applied crop reopens as it was.
    startCrop(onSize, start) {
      const o = ops.findLast(o => o.type === 'crop');
      crop = o ? { x: o.x, y: o.y, w: o.w, h: o.h } : start ? { x: clamp(start.x, 0, W), y: clamp(start.y, 0, H), w: Math.min(start.w, W - clamp(start.x, 0, W)), h: Math.min(start.h, H - clamp(start.y, 0, H)) } : { x: 0, y: 0, w: W, h: H };
      ratio = null; onCropSize = onSize; tool = null; selected = -1;
      layer.style.pointerEvents = 'auto';
      layer.style.cursor = 'default';
      render();
    },
    // null is Free. The box keeps its top edge and width where it can, so it stays where the user is looking.
    setRatio(r) {
      ratio = r;
      if (!crop || !r) return;
      let w = crop.w, h = w / r;
      if (h > crop.h) { h = crop.h; w = h * r; }
      crop = { x: crop.x + (crop.w - w) / 2, y: crop.y, w, h };
      render();
    },
    resetCrop() { // back to the whole image (in the chosen shape)
      if (!crop) return;
      crop = { x: 0, y: 0, w: W, h: H };
      if (ratio) this.setRatio(ratio); else render();
    },
    applyCrop() {
      if (!crop) return;
      const box = { x: Math.round(crop.x), y: Math.round(crop.y), w: Math.round(crop.w), h: Math.round(crop.h) };
      crop = null;
      const whole = box.x <= 0 && box.y <= 0 && box.w >= W && box.h >= H;
      const old = ops.findLast(o => o.type === 'crop');
      const same = old ? ['x', 'y', 'w', 'h'].every(k => old[k] === box[k]) : whole;
      if (same) return render();
      commit([...ops.filter(o => o.type !== 'crop'), ...(whole ? [] : [{ type: 'crop', ...box }])], -1);
    },
    cancelCrop() { crop = null; render(); },
    get outputSize() { // what bake() will produce
      const c = crop ?? ops.findLast(o => o.type === 'crop') ?? { w: W, h: H };
      return { w: Math.max(1, Math.round(c.w)), h: Math.max(1, Math.round(c.h)) };
    },

    // Draws the image and every edit at full resolution on a new canvas; the crop sets the output size.
    draw() {
      const box = crop ?? ops.findLast(o => o.type === 'crop') ?? { x: 0, y: 0, w: W, h: H }; // an open crop counts (download while cropping)
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(box.w));
      canvas.height = Math.max(1, Math.round(box.h));
      const ctx = canvas.getContext('2d');
      ctx.translate(-Math.round(box.x), -Math.round(box.y));
      ctx.drawImage(img, 0, 0);
      for (const o of ops) {
        if (o.type === 'crop') continue;
        ctx.save();
        ctx.fillStyle = ctx.strokeStyle = hue(o);
        if (o.type === 'arrow') {
          const { head: [a, b, c], end } = arrowParts(o);
          ctx.lineWidth = o.sw;
          ctx.beginPath(); ctx.moveTo(o.x1, o.y1); ctx.lineTo(...end); ctx.stroke();
          ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.lineTo(...c); ctx.fill();
          ctx.restore();
          continue;
        }
        const c = centre(o), x = -o.w / 2, y = -o.h / 2;
        ctx.translate(c.x, c.y);
        ctx.rotate(o.rot ?? 0);
        ctx.lineWidth = o.sw;
        ctx.lineJoin = 'round';
        if (o.type === 'box') ctx.strokeRect(x, y, o.w, o.h);
        if (o.type === 'rbox') { ctx.beginPath(); ctx.roundRect(x, y, o.w, o.h, radius(o)); ctx.stroke(); }
        if (o.type === 'ellipse') { ctx.beginPath(); ctx.ellipse(0, 0, o.w / 2, o.h / 2, 0, 0, 2 * Math.PI); ctx.stroke(); }
        if (o.type === 'highlight') { ctx.globalCompositeOperation = 'multiply'; ctx.globalAlpha = 0.35; ctx.fillRect(x, y, o.w, o.h); }
        if (o.type === 'text') { ctx.font = `600 ${o.size}px ${font}`; ctx.textBaseline = 'hanging'; ctx.fillText(o.text, x, y); }
        if (o.type === 'blur') {
          // clip to the turned rectangle, then draw the upright image through it
          ctx.beginPath(); ctx.rect(x, y, o.w, o.h); ctx.clip();
          ctx.rotate(-(o.rot ?? 0));
          ctx.translate(-c.x, -c.y);
          const reach = Math.hypot(o.w, o.h) / 2 + o.r * 3;
          ctx.filter = `blur(${o.r}px)`;
          ctx.drawImage(img, c.x - reach, c.y - reach, 2 * reach, 2 * reach, c.x - reach, c.y - reach, 2 * reach, 2 * reach);
        }
        ctx.restore();
      }
      return canvas;
    },
    // draw() as a PNG. Encoding is the slow part (about a second for a 2400 x 5000 shot).
    bake() {
      const canvas = this.draw();
      return new Promise(r => canvas.toBlob(r, 'image/png'));
    },
  };
}
