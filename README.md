# Giraffe Shot

Giraffe Shot: Full Page Screenshot & Editor. A Chrome extension that captures an entire web page in one click, lets you crop and mark it up, and saves it as PNG, JPG or PDF.

Everything runs locally in your browser. It asks only for the `activeTab` and `scripting` permissions and sends nothing anywhere.

## Run it from source

1. Clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and pick the repo folder.
4. Pin Giraffe Shot and click it on any page.

## Tests

Needs Node 18 or later; no install step.

```bash
node pageinfo.test.mjs && node test/pdf.test.js
```

Capture checks: `node test/capture.mjs` loads the extension into Chrome (it opens a window), captures every page in `test/pages` and saves the images to `test/out`. Each page's first line says what the capture should look like. Pass page names, or `https://` addresses, to capture just those. To check chat sites, set `ASK` to a question: `ASK="Write a long guide about giraffes" node test/capture.mjs https://chatgpt.com/` asks it (logged out), waits for the answer, then captures.

## Layout

- `background.js`: the capture (scroll, grab, stitch), run in the service worker.
- `popup.html` / `popup.js`: progress, errors and "Capture visible area only".
- `result.html` / `result.js`: the result tab (download, copy, crop).
- `editor.js`: edit tools; marks live in an SVG layer until you click Done.
- `pdf.js`, `pageinfo.js`, `db.js`, `report.js`: PDF export, page info, handing the shot to the result tab, bug reports.

## License

Code: [MIT](LICENSE). Fonts in `fonts/`: SIL Open Font License. The Giraffe Shot name and logo are not covered by the MIT license; forks should use their own.
