// Toolbar popup: opening it starts the capture (the service worker does the work and keeps going if the popup closes).
const $ = id => document.getElementById(id);
const port = chrome.runtime.connect({ name: 'capture' });

// The head uses currentColor, which only works for inline SVG.
fetch('brand/logo/meter-head.svg').then(r => r.text()).then(svg => {
  $('meter').querySelector('img').outerHTML = svg.replace('<svg ', '<svg class="gs-meter__head" ');
});

function progress([done, total]) {
  const p = total ? done / total : 0;
  $('meter').style.setProperty('--gs-meter-progress', p);
  $('meter').setAttribute('aria-valuenow', Math.round(p * 100));
  $('pct').textContent = `${Math.round(p * 100)}%`;
  $('status').textContent = p >= 1 ? 'Got it, top to bottom.' : p < 0.3 ? 'Stretching…' : 'Reaching for the footer…';
  $('sub').textContent = `${Math.max(1, done)} of ${total} screens`;
}

function show(id) {
  for (const section of ['progress', 'error', 'report-form']) $(section).hidden = section !== id;
}

port.onMessage.addListener(msg => {
  if (msg.progress) progress(msg.progress);
  if (msg.cantScroll) { show('error'); $('visible').focus(); }
  if (msg.done) window.close(); // the result tab is opening
});

$('cancel').onclick = () => { port.postMessage({ cancel: true }); window.close(); };
$('visible').onclick = () => { port.postMessage({ visible: true }); show('progress'); progress([0, 1]); };
$('close').onclick = () => window.close();
$('report').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  show('report-form');
  gsReport.wire($('report-form'), { selected: 'blocked', pageUrl: tab?.url ?? '', close: () => setTimeout(() => window.close(), 300) }); // time for the mail app to take the mailto link
  $('report-form').querySelector('input').focus();
};
