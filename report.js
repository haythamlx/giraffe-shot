// Report dialog shared by the in-page error card (content script) and the result tab.
// shortcut: reports go out as a pre-filled email; replace with a web form endpoint when it exists.
globalThis.gsReport = {
  to: 'giraffe@noahark.dev',

  kinds: {
    stopped: 'The capture stopped early',
    wrong: 'The screenshot looks wrong',
    blocked: "This page can't be captured",
    other: 'Something else',
  },

  // A <form class="gs-dialog gs-form"> body matching brand/components/cards.html.
  html(selected) {
    const choices = Object.entries(this.kinds).map(([value, label]) =>
      `<label class="gs-choice"><input type="radio" name="kind" value="${value}"${value === selected ? ' checked' : ''}> ${label}</label>`).join('');
    return `<h2 id="gs-rep-title">Report a problem</h2>
      <fieldset><legend>What went wrong?</legend>${choices}</fieldset>
      <div><label class="gs-label" for="gs-rep-desc">What happened? (optional)</label><textarea id="gs-rep-desc" name="desc" rows="3"></textarea></div>
      <label class="gs-choice"><input type="checkbox" name="url" checked> Include the address of the page</label>
      <div class="gs-dialog__actions"><button type="button" class="gs-btn gs-btn--secondary" data-cancel>Cancel</button><button type="submit" class="gs-btn gs-btn--primary">Send report</button></div>`;
  },

  mailto(form, pageUrl) {
    const data = new FormData(form);
    const kind = this.kinds[data.get('kind')] ?? this.kinds.other;
    const lines = [
      `What went wrong: ${kind}`,
      `What happened: ${data.get('desc') || '(not given)'}`,
      `Page: ${data.get('url') && pageUrl ? pageUrl : '(not included)'}`,
      `Giraffe Shot ${chrome.runtime.getManifest().version}, ${navigator.userAgent}`,
    ];
    return `mailto:${this.to}?subject=${encodeURIComponent(`Giraffe Shot report: ${kind}`)}&body=${encodeURIComponent(lines.join('\n'))}`;
  },

  // Fills `form`, wires Cancel/Send, and calls `close` afterwards.
  wire(form, { selected, pageUrl, close }) {
    form.innerHTML = this.html(selected);
    form.querySelector('[data-cancel]').onclick = close;
    form.onsubmit = (e) => {
      e.preventDefault();
      const a = document.createElement('a');
      a.href = this.mailto(form, pageUrl);
      a.click();
      close();
    };
  },
};
