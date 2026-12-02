// Page info strip text: the cleaned page address and the capture time (HANDOFF 1.1, section 6). Pure functions, tested in pageinfo.test.mjs.

const TRACKING = /^(utm_.*|gclid|gbraid|wbraid|dclid|fbclid|msclkid|yclid|twclid|ttclid|li_fat_id|igshid|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi|ref|ref_src|referrer|si)$/i;

// "https://www.example.com/a?utm_source=x&q=1#top" -> "example.com/a?q=1"
export function cleanAddress(raw) {
  let u;
  try { u = new URL(raw); } catch { return raw; }
  if (!/^https?:$/.test(u.protocol)) return raw.replace(/#.*$/, '');
  const query = u.search.slice(1).split('&').filter(part => {
    if (!part) return false;
    const key = part.split('=')[0];
    try { return !TRACKING.test(decodeURIComponent(key)); } catch { return true; }
  }).join('&');
  const host = u.host.replace(/^www\./, '');
  const path = u.pathname === '/' ? '' : u.pathname;
  return host + path + (query ? `?${query}` : '');
}

// Up to two lines of at most `max` characters, breaking after / ? & or -. Longer than that, the middle is replaced by "…":
// the first line keeps the start (the domain), the second the end of the address.
export function addressLines(text, max) {
  max = Math.max(8, Math.floor(max));
  const lines = [];
  let rest = text;
  while (rest.length > max) {
    const cut = breakAt(rest, max);
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  lines.push(rest);
  if (lines.length <= 2) return lines;
  let tail = text.slice(-(max - 1));
  const turn = tail.search(/[/?&]/);
  if (turn > 0 && turn < tail.length - 1) tail = tail.slice(turn); // start the tail on a boundary, as in ".../custom/..."
  return [lines[0], `…${tail}`];
}

// After / ? & or a hyphen (as in the design: "how-we-rebuilt-our-"), unless that leaves the line less than half full.
function breakAt(s, max) {
  for (let i = max; i > max / 2; i--) if ('/?&-'.includes(s[i - 1])) return i;
  return max; // no boundary in reach: a hard break
}

// "22 Nov 2026 · 17:43", in the user's locale and clock.
export function captureTime(ms, locale) {
  const d = new Date(ms);
  const date = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
  const time = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(d);
  return `${date} · ${time}`;
}
