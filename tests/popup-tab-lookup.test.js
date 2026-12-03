const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const EXTENSION_DIR = path.join(__dirname, '..', 'extension');
const POPUP_HTML = fs.readFileSync(path.join(EXTENSION_DIR, 'popup.html'), 'utf8');
const POPUP_SOURCE = fs.readFileSync(path.join(EXTENSION_DIR, 'popup.js'), 'utf8');

// popup.js wires up its buttons and reads chrome.storage the moment it loads,
// so it can only be exercised against the real popup.html and a stubbed
// `chrome`. Worth the setup: which tab the panel injects into is the difference
// between a scan working and a scan reporting a failure about the wrong page.
function loadPopup({ tabs = [], scanResult = null, pageGlobals = {} } = {}) {
  // 'outside-only' gives window.eval the window's own globals (document, etc.)
  // without letting popup.html's own <script src> tag fetch and run a second
  // copy of popup.js.
  const dom = new JSDOM(POPUP_HTML, {
    url: 'chrome-extension://abc/popup.html?panel=1',
    runScripts: 'outside-only',
  });
  const queries = [];
  const injections = [];

  const chrome = {
    tabs: {
      query: async (info) => {
        queries.push(info);
        let found = tabs;
        // Chrome's {active: true} returns only the FRONT tab of each window --
        // modelling that is the entire point of this double. A stub that
        // ignored it would let the old lookup pass the very test written to
        // reproduce the bug.
        if (info.active === true) found = found.filter((t) => t.active);
        if (info.url) {
          // Close enough to Chrome's match-pattern filtering for the single
          // pattern this extension uses.
          const pattern = new RegExp(
            '^' + info.url.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$'
          );
          found = found.filter((t) => pattern.test(t.url || ''));
        }
        return found;
      },
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    scripting: {
      // Faithful enough to matter: a `func` injection really runs against this
      // window, so the progress beacon the panel reads is the one the page
      // holds. A `files` injection returns whatever the test says the scan
      // produced -- including nothing, which is the failure being pinned.
      executeScript: async (info) => {
        injections.push(info);
        if (info.files) return scanResult;
        return [{ result: info.func.apply(null, info.args || []) }];
      },
    },
    runtime: { sendMessage: async () => ({ ok: true }) },
  };

  dom.window.chrome = chrome;
  Object.assign(dom.window, pageGlobals);
  const sandboxSource = `${POPUP_SOURCE}\n;window.__findScheduleTab = findScheduleTab;` +
    `\nwindow.__isSchedulePath = isSchedulePath;` +
    `\nwindow.__findAnyWellSkyTab = findAnyWellSkyTab;` +
    `\nwindow.__noScheduleTabMessage = noScheduleTabMessage;` +
    `\nwindow.__describeProgress = describeProgress;` +
    `\nwindow.__NO_WELLSKY_TAB = NO_WELLSKY_TAB;` +
    `\nwindow.__versionMismatchReport = versionMismatchReport;`;
  dom.window.eval(sandboxSource);
  return { dom, window: dom.window, queries, injections };
}

test('finds the WellSky tab even when it is not the tab in front', async () => {
  // The exact situation from a real run: the Care Log export opened in front,
  // pushing the WellSky tab into the background of the same window. The old
  // {active: true} lookup could not see it, injected the scanner into the
  // export viewer instead, and reported "Could not read the schedule from this
  // page" about a page that never had one.
  const { window } = loadPopup({
    tabs: [
      { id: 1, active: true, url: 'blob:chrome-untrusted://export.json', lastAccessed: 200 },
      {
        id: 2,
        active: false,
        url: 'https://togetherhomecare.clearcareonline.com/dashboard/live/weekly/caregivers/',
        lastAccessed: 100,
      },
    ],
  });

  const { tab } = await window.__findScheduleTab();

  assert.equal(tab.id, 2, 'the backgrounded WellSky tab is the one to inject into');
});

test('never falls back to an unrelated tab when no WellSky tab is open', async () => {
  // Injecting into whatever happened to be in front can only produce a
  // confusing failure about the wrong page -- so this reports nothing found and
  // lets the caller name the tab that is actually missing.
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: 'https://mail.google.com/', lastAccessed: 200 }],
  });

  assert.equal((await window.__findScheduleTab()).tab, null);
  assert.match(window.__NO_WELLSKY_TAB, /No WellSky tab found/);
});

test('prefers the focused WellSky tab when several are open', async () => {
  const { window } = loadPopup({
    tabs: [
      { id: 1, active: false, url: 'https://x.clearcareonline.com/dashboard/live/weekly/caregivers/?a', lastAccessed: 300 },
      { id: 2, active: true, url: 'https://x.clearcareonline.com/dashboard/live/weekly/caregivers/?b', lastAccessed: 100 },
    ],
  });

  assert.equal((await window.__findScheduleTab()).tab.id, 2);
});

test('falls back to the most recently used WellSky tab when none is focused', async () => {
  const { window } = loadPopup({
    tabs: [
      { id: 1, active: false, url: 'https://x.clearcareonline.com/dashboard/live/weekly/caregivers/?a', lastAccessed: 100 },
      { id: 2, active: false, url: 'https://x.clearcareonline.com/dashboard/live/weekly/caregivers/?b', lastAccessed: 300 },
    ],
  });

  assert.equal((await window.__findScheduleTab()).tab.id, 2);
});

test('the tab query is filtered by URL, not by which tab is active', async () => {
  // The distinction that caused the bug, pinned directly: a query for the
  // active tab cannot see a backgrounded one, however the results are filtered
  // afterwards.
  const { window, queries } = loadPopup({
    tabs: [{ id: 1, active: true, url: 'https://x.clearcareonline.com/dashboard/live/weekly/caregivers/?a', lastAccessed: 1 }],
  });
  await window.__findScheduleTab();

  assert.equal(queries.length, 1);
  assert.equal(queries[0].url, 'https://*.clearcareonline.com/*');
  assert.equal(queries[0].active, undefined, 'must not narrow to the active tab');
});

test('only matches clearcareonline over https, not a lookalike host', async () => {
  const { window } = loadPopup({
    tabs: [
      { id: 1, active: true, url: 'https://clearcareonline.com.evil.test/dashboard/live/weekly/caregivers/', lastAccessed: 300 },
      { id: 2, active: false, url: 'http://x.clearcareonline.com/dashboard/live/weekly/caregivers/', lastAccessed: 200 },
    ],
  });

  assert.equal((await window.__findScheduleTab()).tab, null);
});

test('a stale Sheet is told to re-deploy Code.gs', async () => {
  const { window } = loadPopup();
  const report = window.__versionMismatchReport(11, 12);

  assert.match(report.status, /OLD Code\.gs/);
  assert.match(report.lines.join(' '), /New version/);
  assert.match(report.lines.join(' '), /script_version 12/, 'names the version to deploy to');
});

test('a Sheet with no version at all is treated as stale', async () => {
  const { window } = loadPopup();
  const report = window.__versionMismatchReport(undefined, 12);

  assert.match(report.status, /OLD Code\.gs/);
  assert.match(report.lines.join(' '), /New version/);
});

test('a NEWER Sheet is told to reload the extension, never to downgrade', async () => {
  // The direction that used to give destructive advice: Code.gs re-deployed but
  // the extension not yet reloaded. The old message said to re-deploy until the
  // Sheet reported the OLDER number, which means pasting an old Code.gs over a
  // newer one and silently removing whatever it added.
  const { window } = loadPopup();
  const report = window.__versionMismatchReport(12, 11);
  const text = report.lines.join(' ');

  assert.match(text, /reload the EXTENSION/);
  assert.match(text, /Do NOT re-deploy/);
  assert.doesNotMatch(text, /New version/, 'must not walk them into a downgrade');
  assert.doesNotMatch(text, /script_version 11/, 'must not name the older version as the target');
});

test('a newer Sheet does not claim the rows were lost', async () => {
  // The records are posted before the version check runs, and a newer Code.gs
  // understands everything an older extension sends -- so "nothing was written"
  // would send someone hunting for data that is already in the Sheet.
  const { window } = loadPopup();
  const report = window.__versionMismatchReport(12, 11);

  assert.doesNotMatch(report.status, /nothing was written/);
  assert.match(report.lines.join(' '), /rows were still written/);
});

// ---- The panel's markup matches what popup.js reaches for ----

test('every element popup.js grabs exists in popup.html', () => {
  // popup.js takes each of these at load time and attaches listeners without
  // null-checking, so a single renamed or dropped id throws before any listener
  // is bound and the whole panel goes dead -- with nothing on screen to say why.
  // Restyling the page is exactly when that happens.
  const { window } = loadPopup();
  const required = [
    'status', 'log', 'exportBtn', 'scanBtn', 'inspectClickBtn',
    'closeBtn', 'webhookUrl', 'saveWebhookBtn', 'closeHint',
    'settings', 'settingsBtn', 'brandLogo', 'scanDayInput', 'scanDayBtn',
  ];

  for (const id of required) {
    assert.ok(window.document.getElementById(id), `#${id} is missing from popup.html`);
  }
});

test('the header names the tool and the org', () => {
  const { window } = loadPopup();

  assert.equal(window.document.querySelector('.brandbar h1').textContent, 'WellSky Shift Scanner');
  assert.match(window.document.querySelector('.brandbar .org').textContent, /Together Homecare/);
});

test('the gear opens and closes the settings section', () => {
  const { window } = loadPopup();
  const gear = window.document.getElementById('settingsBtn');
  const settings = window.document.getElementById('settings');

  assert.equal(settings.open, false);
  assert.equal(gear.getAttribute('aria-expanded'), 'false');

  gear.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(settings.open, true);
  assert.equal(gear.getAttribute('aria-expanded'), 'true', 'the control reports its own state');

  gear.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(settings.open, false);
  assert.equal(gear.getAttribute('aria-expanded'), 'false');
});

test('the settings section survives the gear never binding', () => {
  // The gear hides the <summary> via CSS, so if the section were a plain div the
  // settings would be unreachable whenever that listener failed. Keeping it a
  // real <details> means the fallback is structural, not hopeful.
  const { window } = loadPopup();
  assert.equal(window.document.getElementById('settings').tagName, 'DETAILS');
  assert.ok(window.document.querySelector('#settings > summary'), 'summary still in the markup');
});

test('every colour in the panel comes from the brand palette', () => {
  // The palette is only useful if nothing bypasses it. Any literal hex outside
  // the :root block means a colour that a brand change would silently miss.
  const html = fs.readFileSync(path.join(EXTENSION_DIR, 'popup.html'), 'utf8');
  const rootBlock = html.slice(html.indexOf(':root'), html.indexOf('}', html.indexOf(':root')));
  const palette = new Set(
    (rootBlock.match(/#[0-9a-f]{3,8}/gi) || []).map((h) => h.toLowerCase())
  );

  const outside = html.replace(rootBlock, '');
  const strays = (outside.match(/#[0-9a-f]{6}\b/gi) || [])
    .map((h) => h.toLowerCase())
    .filter((h) => !palette.has(h));

  assert.deepEqual([...new Set(strays)], [], 'hex colours found outside the palette');
});

test('the palette holds the official brand values', () => {
  const html = fs.readFileSync(path.join(EXTENSION_DIR, 'popup.html'), 'utf8');
  for (const hex of ['#ac6b75', '#d99fb7', '#efb1d6', '#a76d83']) {
    assert.match(html.toLowerCase(), new RegExp(hex), `${hex} should be in the palette`);
  }
});

// ---- Manifest icons ----

test('every icon the manifest declares actually exists', () => {
  // Chrome refuses to load an extension whose manifest points at a missing icon
  // -- not a degraded icon, a dead extension. That is why icons were left
  // undeclared until real files existed, and why this is worth asserting.
  const manifest = JSON.parse(
    fs.readFileSync(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8')
  );
  const declared = [
    ...Object.values(manifest.icons || {}),
    ...Object.values((manifest.action || {}).default_icon || {}),
  ];

  assert.ok(declared.length > 0, 'the extension should declare icons');
  for (const rel of declared) {
    assert.ok(
      fs.existsSync(path.join(EXTENSION_DIR, rel)),
      `${rel} is declared in manifest.json but not present`
    );
  }
});

test('the manifest name matches the panel header', () => {
  // The toolbar entry and the panel are the same tool; two names for it is just
  // a thing to trip over.
  const manifest = JSON.parse(
    fs.readFileSync(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8')
  );
  const { window } = loadPopup();
  const heading = window.document.querySelector('.brandbar h1').textContent;

  assert.ok(manifest.name.includes(heading), `"${manifest.name}" should contain "${heading}"`);
  assert.equal(manifest.action.default_title, heading);
});

test('the panel declares itself light so Chrome will not auto-darken it', () => {
  // Chrome auto-darkens extension pages when the browser is in dark mode. That
  // inverted the white body and turned the grey supporting text green -- a
  // colour in no part of the brand -- undoing the white-dominant look entirely.
  const html = fs.readFileSync(path.join(EXTENSION_DIR, 'popup.html'), 'utf8');

  assert.match(html, /<meta\s+name="color-scheme"\s+content="light"/, 'meta tag missing');
  assert.match(html, /color-scheme:\s*light/, ':root property missing');
});

test('a missing logo file hides its plate instead of leaving a white box', () => {
  // What was actually on screen: an empty white square, which reads as broken
  // rather than as a file not yet dropped in.
  const { window } = loadPopup();
  const img = window.document.getElementById('brandLogo');
  const plate = img.closest('.logo-plate');

  assert.equal(plate.classList.contains('is-missing'), false);
  img.dispatchEvent(new window.Event('error'));
  assert.equal(plate.classList.contains('is-missing'), true);
});

test('the logo is sized by its own proportions, not forced into a square', () => {
  // The real file is a wide lockup -- mark above wordmark. A fixed square either
  // squashes it or shrinks it past reading.
  const html = fs.readFileSync(path.join(EXTENSION_DIR, 'popup.html'), 'utf8');
  const plate = html.slice(html.indexOf('.brandbar .logo-plate img'));

  assert.match(plate.slice(0, 200), /width:\s*auto/);
});

// ---- Scan Day ----


test('Scan Day with no date picked says so instead of scanning everything', async () => {
  // An empty value must not fall through to a full scan -- that would be a very
  // long operation nobody asked for.
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: 'https://x.clearcareonline.com/dashboard/live/weekly/caregivers/?a', lastAccessed: 1 }],
  });
  window.document.getElementById('scanDayInput').value = '';
  window.document.getElementById('scanDayBtn')
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  assert.match(window.document.getElementById('status').textContent, /Pick a date/i);
});

test('Scan Day accepts today, rather than refusing it up front', async () => {
  // The panel used to block today and later before injecting anything. Scanning
  // the schedule ahead is now the point, so the only thing it still rejects
  // before touching WellSky is an empty date box.
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: 'https://x.clearcareonline.com/dashboard/live/weekly/caregivers/?a', lastAccessed: 1 }],
  });
  const today = new Date();
  const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  window.document.getElementById('scanDayInput').value = iso;
  window.document.getElementById('scanDayBtn')
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  assert.doesNotMatch(
    window.document.getElementById('status').textContent,
    /today or later/i,
    'today is a scannable day now'
  );
});
test('the date field is a real date input', () => {
  // A free-text field would let "7/28" or "July 28" through, and shift_date is
  // matched exactly -- a near-miss format would silently find nothing.
  const { window } = loadPopup();
  assert.equal(window.document.getElementById('scanDayInput').type, 'date');
});


// ---------------------------------------------------------------------------
// Fix 1: only the weekly CAREGIVER schedule is scannable.
//
// Every WellSky page matches the host pattern, and the scanner read whatever it
// was handed as if it were the schedule. Three separate failures came out of
// that, and all three are refusals now.
// ---------------------------------------------------------------------------

const CLIENT_VIEW = 'https://x.clearcareonline.com/dashboard/live/weekly/clients/';
const CARE_LOG = 'https://x.clearcareonline.com/care_log/edit/12345';
const SCHEDULE = 'https://x.clearcareonline.com/dashboard/live/weekly/caregivers/';

test('the client-grouped view is refused instead of scanned', async () => {
  // This one silently corrupted a whole week: the client view puts clients in
  // the left column, so every row was written with caregiver and client the
  // wrong way round, and nothing in the result looked wrong.
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: CLIENT_VIEW, lastAccessed: 300 }],
  });

  const { tab, wellSkyTabs } = await window.__findScheduleTab();

  assert.equal(tab, null, 'the client view must never be injected into');
  assert.equal(wellSkyTabs.length, 1, 'but it is still reported as open');
});

test('the refusal explains the swap rather than just saying no', async () => {
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: CLIENT_VIEW, lastAccessed: 300 }],
  });
  const { wellSkyTabs } = await window.__findScheduleTab();

  const message = window.__noScheduleTabMessage(wellSkyTabs);

  assert.match(message, /weekly caregiver schedule/i);
  assert.match(message, /wrong way round/i, 'name the damage, not just the rule');
});

test('a care-log endpoint is not mistaken for the schedule', async () => {
  // The care-log page has no sched_row at all, so the scanner threw and the
  // panel could only report "got no result back at all".
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: CARE_LOG, lastAccessed: 300 }],
  });

  assert.equal((await window.__findScheduleTab()).tab, null);
});

test('the caregiver schedule is still accepted', async () => {
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: SCHEDULE + '?week=2026-10-12', lastAccessed: 300 }],
  });

  assert.equal((await window.__findScheduleTab()).tab.id, 1);
});

test('the schedule tab is found even when the client view is in front', async () => {
  // Both are WellSky, both match the host pattern. Only the path separates
  // them, and the one in front is the wrong one.
  const { window } = loadPopup({
    tabs: [
      { id: 1, active: true, url: CLIENT_VIEW, lastAccessed: 300 },
      { id: 2, active: false, url: SCHEDULE, lastAccessed: 100 },
    ],
  });

  assert.equal((await window.__findScheduleTab()).tab.id, 2);
});

test('with no WellSky tab at all the message says exactly that', async () => {
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: 'https://mail.google.com/', lastAccessed: 1 }],
  });
  const { wellSkyTabs } = await window.__findScheduleTab();

  assert.match(window.__noScheduleTabMessage(wellSkyTabs), /No WellSky tab found/);
});

test('a URL that will not parse is not treated as the schedule', () => {
  const { window } = loadPopup();
  assert.equal(window.__isSchedulePath(undefined), false);
  assert.equal(window.__isSchedulePath('not a url'), false);
});

// ---------------------------------------------------------------------------
// Fix 2: a scan that returns nothing still reports how far it got.
// ---------------------------------------------------------------------------

test('a lost scan reports where it stopped instead of only that it was lost', async () => {
  // The whole point. A scan that dies hands executeScript nothing, and the old
  // message -- "got no result back at all" -- was the same whether it failed on
  // the first shift or the three hundredth.
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: SCHEDULE, lastAccessed: 1 }],
    scanResult: [{ result: null }],
    pageGlobals: {
      __thcScanProgress: {
        phase: 'reading clock times',
        done: 37,
        total: 164,
        label: 'Portillo, Amy/Kaliya M (10/13/2026)',
        at: 1,
      },
    },
  });

  window.document.getElementById('scanBtn')
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 20));

  const status = window.document.getElementById('status').textContent;
  assert.match(status, /no result back/, 'still says the scan was lost');
  assert.match(status, /37 of 164/, 'and now says how far it got');
  assert.match(status, /Kaliya/, 'naming the shift it stopped on');
  assert.match(status, /Nothing was written/, 'and that the Sheet is untouched');
});

test('a scan lost before it started says so, rather than inventing progress', async () => {
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: SCHEDULE, lastAccessed: 1 }],
    scanResult: [{ result: null }],
  });

  window.document.getElementById('scanBtn')
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 20));

  const status = window.document.getElementById('status').textContent;
  assert.match(status, /never started/i);
  assert.doesNotMatch(status, /\bof \d/, 'no counts invented out of nothing');
});

test('progress reads as a sentence, not a dump of fields', () => {
  const { window } = loadPopup();

  assert.equal(window.__describeProgress(null), '');
  assert.equal(window.__describeProgress({ phase: 'starting' }), 'reading the page');
  assert.equal(
    window.__describeProgress({ phase: 'activity notes', done: 3, total: 9, label: 'A/B' }),
    'activity notes: 3 of 9 — A/B'
  );
});


test('the read-only inspection tools accept any WellSky page', async () => {
  // Gating these behind the schedule check was backwards. The scan is gated
  // because it writes; the export only reads, and its whole job is to show us
  // how a page we do NOT yet support is laid out. Requiring a supported page
  // first makes it useless for exactly the case it exists for.
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: CLIENT_VIEW, lastAccessed: 300 }],
  });

  assert.equal((await window.__findAnyWellSkyTab()).tab.id, 1);
  assert.equal((await window.__findScheduleTab()).tab, null, 'but the scan still refuses it');
});

test('inspection still refuses a tab that is not WellSky at all', async () => {
  const { window } = loadPopup({
    tabs: [{ id: 1, active: true, url: 'https://mail.google.com/', lastAccessed: 300 }],
  });

  assert.equal((await window.__findAnyWellSkyTab()).tab, null);
});
