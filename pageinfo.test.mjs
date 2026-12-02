// node pageinfo.test.mjs — checks the page info address rules (HANDOFF 1.1, section 6 and screens/07).
import assert from 'node:assert/strict';
import { cleanAddress, addressLines, captureTime } from './pageinfo.js';

assert.equal(cleanAddress('https://www.example.com/pricing'), 'example.com/pricing');
assert.equal(cleanAddress('https://example.com/'), 'example.com');
assert.equal(cleanAddress('https://www.example.com/blog/2026/11/how-we-rebuilt-our-pricing-page-from-scratch?utm_source=newsletter&utm_medium=email#comments'),
  'example.com/blog/2026/11/how-we-rebuilt-our-pricing-page-from-scratch');
assert.equal(cleanAddress('https://docs.example.com/roles?tab=permissions&view=table&gclid=Cj0KCQiA8x'), 'docs.example.com/roles?tab=permissions&view=table');
assert.equal(cleanAddress('http://localhost:8765/a?q=giraffe&fbclid=1&ref=x&mc_eid=2'), 'localhost:8765/a?q=giraffe');
assert.equal(cleanAddress('not a url'), 'not a url');

// fits on one line
assert.deepEqual(addressLines('example.com/pricing', 40), ['example.com/pricing']);
// wraps to two lines after a slash, never longer than the limit
const two = addressLines('example.com/blog/2026/11/how-we-rebuilt-our-pricing-page-from-scratch', 46);
assert.equal(two.length, 2);
assert.deepEqual(two, ['example.com/blog/2026/11/how-we-rebuilt-our-', 'pricing-page-from-scratch']); // as in screens/07
assert.equal(two.join(''), 'example.com/blog/2026/11/how-we-rebuilt-our-pricing-page-from-scratch');
// past two lines: start and end kept, "…" in the middle
const long = 'docs.example.com/reference/api/v3/organizations/members/permissions/roles/custom/role-editor?tab=permissions&view=table';
const short = addressLines(long, 48);
assert.equal(short.length, 2);
assert.ok(short[0].startsWith('docs.example.com/') && short[1].startsWith('…/') && long.endsWith(short[1].slice(1)), short);
assert.ok(short.every(l => l.length <= 48), short);
// no boundary at all: hard breaks, still at most two lines
assert.ok(addressLines('x'.repeat(300), 20).every(l => l.length <= 20));
// a boundary early in the line doesn't leave the first line nearly empty
assert.ok(addressLines('localhost:8765/demo.html?section=' + 'a'.repeat(400) + '&tab=permissions&view=table', 60)[0].length === 60);

assert.equal(captureTime(Date.UTC(2026, 10, 22, 17, 43) + new Date(Date.UTC(2026, 10, 22)).getTimezoneOffset() * 60000, 'en-GB'), '22 Nov 2026 · 17:43');
console.log('pageinfo: all checks passed');
