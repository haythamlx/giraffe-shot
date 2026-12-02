// Run: node test/pdf.test.js
import assert from 'node:assert/strict';
import { makePdf } from '../pdf.js';

const small = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
const big = new Uint8Array(1000).map((_, i) => i % 256);
const pages = [
  { jpeg: small, width: 1000, height: 1414 },
  { jpeg: big, width: 1000, height: 500 },
];

const bytes = makePdf(pages);
assert.ok(bytes instanceof Uint8Array);
const pdf = Buffer.from(bytes).toString('latin1');

assert.ok(pdf.startsWith('%PDF-1.'), 'header');
assert.match(pdf, /%%EOF\n?$/, 'EOF marker');

assert.match(pdf, /\/Type \/Pages[^>]*\/Count 2/, 'page count');
assert.equal(pdf.match(/\/Type \/Page[ \/]/g).length, 2, 'two page objects');

const boxes = [...pdf.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)].map(m => [m[1], m[2]]);
assert.deepEqual(boxes, [
  ['595.28', (1414 * 595.28 / 1000).toFixed(2)],
  ['595.28', (500 * 595.28 / 1000).toFixed(2)],
]);

for (const { jpeg } of pages) {
  const re = new RegExp(`/Length ${jpeg.length}\\b[^>]*>>\\s*stream\\n`);
  const m = re.exec(pdf);
  assert.ok(m, `image stream with /Length ${jpeg.length}`);
  const start = m.index + m[0].length;
  assert.deepEqual(bytes.slice(start, start + jpeg.length), jpeg, 'JPEG bytes embedded verbatim');
}

const xref = /xref\n0 (\d+)\n((?:\d{10} \d{5} [nf] \n)+)/.exec(pdf);
assert.ok(xref, 'xref table');
const entries = xref[2].trim().split('\n');
assert.equal(entries.length, Number(xref[1]));
entries.slice(1).forEach((line, i) => {
  const offset = Number(line.slice(0, 10));
  assert.ok(pdf.startsWith(`${i + 1} 0 obj`, offset), `object ${i + 1} offset`);
});

const startxref = Number(/startxref\n(\d+)/.exec(pdf)[1]);
assert.ok(pdf.startsWith('xref', startxref), 'startxref points at xref');

console.log('ok');
