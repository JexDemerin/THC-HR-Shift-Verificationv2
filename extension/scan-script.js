// Real shift scanner.
//
// Runs only when injected on demand from popup.js after the user clicks
// "Scan Schedule" — never automatically. Calendar-level parsing reuses the
// markup confirmed for the original WellSky Shift Scanner: each caregiver is
// a <tr class="sched_row">, and each shift is a <div class="_event
// STATUS_TOKEN ajSet" data-event-id data-event-type data-start data-end>
// living inside a <td class="day-data">.
//
// For each COMPLETED (green) shift, this also clicks it open, clicks Edit,
// and reads the four Actual/Scheduled clock times -- a real capture (Phase 0
// discovery via inspect-care-log-script.js) confirmed the mechanism: hovering
// a.actual_start / a.scheduled_start / a.actual_end / a.scheduled_end makes
// a brand-new `<div class="_ptip ...">` appear elsewhere on the page with the
// plain timestamp as its text, and it's a fresh element each time rather than
// one that gets reused/updated in place. Everything else (red/incomplete
// shifts, all other statuses) is never clicked -- only completed shifts have
// anything worth reading here, and touching the page for records that don't
// need it is needless risk against a real payroll system.
//
// Only ever closes via Escape or a "Cancel"-labeled control -- never Save.
// This is a read-only inspection pass; it must never alter WellSky's data.

(async function () {
  const STATUS_MAP = {
    SCHEDULED: 'upcoming',
    IN_PROGRESS: 'ongoing',
    COMPLETED: 'completed',
    MISSED_CLOCK_IN: 'incomplete',
    MISSED_CLOCK_OUT: 'incomplete',
    CANCELLED_BY_CAREGIVER: 'cancelled_by_caregiver',
    CANCELLED_BY_CLIENT: 'cancelled_by_client',
    CANCELLED_BY_OFFICE: 'cancelled_by_office',
  };

  const CLICK_SETTLE_MS = 4000; // max time to poll for a popup/dialog/link to appear after a click
  const HOVER_SETTLE_MS = 400; // confirmed to be enough in Phase 0 discovery
  const CLOSE_SETTLE_MS = 500;

  // Progress is parked on the page for the panel to poll, because the scan's
  // RESULT can be lost entirely -- a run that dies, or is interrupted after
  // twenty minutes of click-throughs, hands chrome.scripting.executeScript
  // nothing and the panel could only say "got no result back at all". A beacon
  // updated as work completes survives that, so a failure says how far it got
  // instead of leaving everyone guessing.
  function reportProgress(phase, done, total, label) {
    try {
      window.__thcScanProgress = {
        phase: phase,
        done: done,
        total: total,
        label: label || '',
        at: Date.now(),
      };
    } catch (err) {
      // Best effort only -- never let bookkeeping break the scan itself.
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // The shift's summary popup and Edit Care Log dialog can load some of
  // their content via a follow-up AJAX call (a real capture showed a
  // `data-ptip-url` fetch on the shift element itself) -- a fixed delay is
  // fragile against that, so this polls until the condition is true instead
  // of assuming a fixed wait was long enough.
  async function waitFor(conditionFn, { timeoutMs = 3000, intervalMs = 150 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let result = conditionFn();
    while (!result && Date.now() < deadline) {
      await sleep(intervalMs);
      result = conditionFn();
    }
    return result || null;
  }

  function parseTimestamp(raw) {
    if (!raw) return null;
    const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d+)?/);
    if (!m) return null;
    return {
      date: `${m[1]}-${m[2]}-${m[3]}`,
      hour: parseInt(m[4], 10),
      minute: parseInt(m[5], 10),
    };
  }

  // Lowercase am/pm to match the format asked for in the payroll cell notes
  // (e.g. "1:00pm - 5:05pm = 4h5m (Client Name)").
  function formatTime12h(t) {
    if (!t) return null;
    const h12 = ((t.hour + 11) % 12) + 1;
    const ampm = t.hour < 12 ? 'am' : 'pm';
    return `${h12}:${String(t.minute).padStart(2, '0')}${ampm}`;
  }

  function minutesBetween(start, end) {
    if (!start || !end) return null;
    const startMinutes = start.hour * 60 + start.minute;
    let endMinutes = end.hour * 60 + end.minute;
    // An end date after the start date means the shift crossed midnight.
    if (end.date > start.date) endMinutes += 24 * 60;
    const diff = endMinutes - startMinutes;
    return diff >= 0 ? diff : null;
  }

  // The name printed on the shift tile. WHOSE name that is depends on the
  // view: on the weekly caregiver schedule the rows are caregivers and the
  // tile names the client; on the weekly client schedule it is exactly the
  // other way round. Confirmed against both pages -- a client row for
  // "Cao, Alexander" carries tiles reading "Cao, Jaime", and that shift's Edit
  // Care Log dialog lists Client: Cao, Alexander / Caregiver: Cao, Jaime.
  //
  // So this function deliberately does NOT say "client". Reading the tile as
  // the client on every page is the bug that wrote a whole week backwards.
  function extractTileName(eventEl) {
    const nameAnchor = eventEl.querySelector('.title .name');
    if (!nameAnchor) return null;
    const clone = nameAnchor.cloneNode(true);
    const timeSpan = clone.querySelector('.time');
    if (timeSpan) timeSpan.remove();
    const text = clone.textContent.replace(/\s+/g, ' ').trim();
    return text || null;
  }

  // The Activity Note behind the small marker in a shift label's corner.
  // Confirmed markup:
  //   <div class="_pop_note note_exists"
  //        data-ptip-url="/scheduling/note/get/?carelog=846292420&..."
  //        style="display:none">
  //
  // Read by fetching that `data-ptip-url` -- the same same-origin GET the page
  // itself makes when the marker is hovered -- rather than by simulating a
  // hover like the Actual/Scheduled times are.
  //
  // Hovering genuinely cannot work for this one: the marker sits at
  // display:none until the shift is hovered, and that visibility is driven by
  // a CSS :hover rule. CSS :hover follows the real pointer and is NOT
  // triggered by dispatched events, so no synthetic hover can ever reveal the
  // marker -- which is why an earlier hover-based attempt reported "couldn't
  // be read" for every single shift on the schedule. The note text also
  // arrives over the network here, unlike the clock times which are already
  // local by the time the tooltip appears.
  function noteUrlFor(eventEl) {
    const noteEl = eventEl.querySelector('._pop_note[data-ptip-url]');
    return noteEl ? noteEl.getAttribute('data-ptip-url') : null;
  }

  function htmlToPlainText(html) {
    return html
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  async function readActivityNote(eventEl) {
    const url = noteUrlFor(eventEl);
    if (!url) return { present: false, value: null };

    try {
      const response = await window.fetch(url, { credentials: 'same-origin' });
      if (!response.ok) {
        return { present: true, value: null, error: `HTTP ${response.status}` };
      }
      const text = htmlToPlainText(await response.text());
      // Plenty of shifts carry the marker element with nothing behind it, so
      // an empty response means "no note", not a failure.
      return { present: true, value: text || null, empty: !text };
    } catch (err) {
      return { present: true, value: null, error: err.message };
    }
  }

  function normalizeName(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().toLowerCase();
  }

  // `rowName` is whatever the left-hand column of this page holds; `orientation`
  // says which of the two people that is.
  function extractRecord(rowName, eventEl, orientation) {
    const statusToken =
      Array.from(eventEl.classList).find((c) => c !== '_event' && c !== 'ajSet') || null;
    const mappedStatus = statusToken ? STATUS_MAP[statusToken] : undefined;

    const start = parseTimestamp(eventEl.getAttribute('data-start'));
    const end = parseTimestamp(eventEl.getAttribute('data-end'));
    const tileName = extractTileName(eventEl);
    const shiftDate = (start && start.date) || (end && end.date) || null;

    const onClientView = orientation === 'client';
    const caregiverName = onClientView ? tileName : rowName;
    const clientName = onClientView ? rowName : tileName;

    const isConfident = Boolean(caregiverName && clientName && mappedStatus && shiftDate);
    const finalStatus = isConfident ? mappedStatus : 'unparsed';

    // The span the label shows, whatever the status -- kept even for a missed
    // clock-in/out, where it's the *scheduled* span rather than hours worked,
    // so the payroll cell's hover note can still show what was supposed to
    // happen while the cell total itself stays zero.
    const labelDurationMinutes = minutesBetween(start, end);

    // A missed clock-in/out earns no hours regardless of what WellSky's
    // placeholder start/end times say -- it's zero until someone verifies the
    // real hours with the client, which is the whole point of flagging it.
    const durationMinutes = finalStatus === 'incomplete' ? 0 : labelDurationMinutes;

    return {
      caregiver_name: caregiverName || null,
      client_name: clientName,
      shift_date: shiftDate,
      // WellSky's dialog calls this pair "Official" -- the agreed/rounded
      // time, as distinct from the raw clock punch (actual_*) and the original
      // plan (scheduled_*). Named to match, since "time_in" next to
      // "actual_time_in" reads as though one of them were redundant.
      official_time_in: formatTime12h(start),
      official_time_out: formatTime12h(end),
      duration_minutes: durationMinutes,
      label_duration_minutes: labelDurationMinutes,
      actual_time_in: null,
      scheduled_time_in: null,
      actual_time_out: null,
      scheduled_time_out: null,
      status: finalStatus,
      status_raw: statusToken || eventEl.className,
      note: null,
      event_id: eventEl.getAttribute('data-event-id') || null,
      row_key: eventEl.getAttribute('data-event-id') || null,
      scanned_at: new Date().toISOString(),
      // Fields this scan could not determine -- as opposed to ones it read and
      // found genuinely empty. The Sheet mirrors WellSky, so an observed blank
      // SHOULD blank the cell; but a field we simply failed to look at tells us
      // nothing about WellSky, and blanking on that basis would assert
      // something untrue. Those get left as they were instead.
      unread_fields: [],
    };
  }

  // A caregiver with no shift at all on a given date still gets a row, so the
  // log shows "-" rather than silently omitting them.
  function buildNoShiftRecord(caregiverName, date) {
    return {
      caregiver_name: caregiverName,
      client_name: '-',
      shift_date: date,
      official_time_in: '-',
      official_time_out: '-',
      duration_minutes: null,
      label_duration_minutes: null,
      unread_fields: [],
      actual_time_in: '-',
      scheduled_time_in: '-',
      actual_time_out: '-',
      scheduled_time_out: '-',
      status: 'no_shift',
      status_raw: '-',
      note: '-',
      event_id: null,
      // Placeholder rows have no event id to dedup on, so they get a
      // deterministic synthetic key instead.
      row_key: `no-shift:${caregiverName}:${date}`,
      scanned_at: new Date().toISOString(),
    };
  }

  function addDays(isoDate, days) {
    const [y, m, d] = isoDate.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }

  // Which date does each day column represent? The visible columns are
  // consecutive days in order, so it's enough to learn ONE column's date from
  // any shift sitting in it and derive the rest by offset. Deriving dates from
  // shift data alone (rather than parsing column headers, whose markup isn't
  // confirmed) means a day where nobody worked still gets its date -- which is
  // exactly the case that needs "-" rows the most.
  function mapColumnsToDates(rows) {
    let columnCount = 0;
    const knownDateByColumn = new Map();

    for (const row of rows) {
      const dayCells = Array.from(row.querySelectorAll('td.day-data'));
      columnCount = Math.max(columnCount, dayCells.length);

      dayCells.forEach((cell, index) => {
        if (knownDateByColumn.has(index)) return;
        const eventEl = cell.querySelector('._event');
        if (!eventEl) return;
        const start = parseTimestamp(eventEl.getAttribute('data-start'));
        const end = parseTimestamp(eventEl.getAttribute('data-end'));
        const date = (start && start.date) || (end && end.date);
        if (date) knownDateByColumn.set(index, date);
      });
    }

    if (knownDateByColumn.size === 0) return [];

    const anchorIndex = Math.min(...knownDateByColumn.keys());
    const anchorDate = knownDateByColumn.get(anchorIndex);
    const dates = [];
    for (let i = 0; i < columnCount; i++) {
      dates.push(knownDateByColumn.get(i) || addDays(anchorDate, i - anchorIndex));
    }
    return dates;
  }

  // WellSky ends an idle session on its own, and the tab then sits on a login
  // page at the same clearcareonline.com address. That page has no schedule rows
  // on it, which is indistinguishable from "the schedule is empty" unless the
  // login page is recognised for what it is -- and the fix (log back in) is
  // nothing like the fix for a genuinely empty schedule, so it gets named.
  function looksLoggedOut() {
    if (document.querySelector('tr.sched_row')) return false;
    if (/\/(login|signin|accounts\/login)/i.test(window.location.pathname)) return true;
    return Boolean(
      document.querySelector('input[type="password"]') ||
        document.querySelector('form[action*="login" i]')
    );
  }

  // What the schedule's LEFT-HAND column holds, read off that column's own
  // header: "Client" on the weekly client schedule, "Caregiver" on the weekly
  // caregiver schedule. Returns null when neither word is found, which means
  // the page is not laid out the way we expect and nothing should be assumed.
  //
  // This is the check that decides which scan may run where. Position alone
  // cannot tell a client from a caregiver -- they are both just names in the
  // same cell -- and reading the wrong one writes every row backwards.
  function detectRowColumnKind() {
    const firstRow = document.querySelector('tr.sched_row');
    const table = firstRow && firstRow.closest ? firstRow.closest('table') : null;
    if (!table) return null;

    // Everything above the first caregiver/client row is header.
    const cells = [];
    for (const row of Array.from(table.rows || [])) {
      if (row.classList && row.classList.contains('sched_row')) break;
      for (const cell of Array.from(row.cells || [])) cells.push(cell);
    }

    for (const cell of cells) {
      // Day columns read "Mon 11/30"; the one we want is a bare word, possibly
      // followed by the S/C/P count headers.
      const text = normalizeName(cell.textContent);
      if (/^clients?\b/.test(text)) return 'client';
      if (/^(caregivers?|staff|employees?)\b/.test(text)) return 'caregiver';
    }
    return null;
  }

  function scan(targetClient) {
    const rows = Array.from(document.querySelectorAll('tr.sched_row'));
    const records = [];
    const eventElsByEventId = new Map();
    const columnDates = mapColumnsToDates(rows);
    const wantedClient = targetClient ? normalizeName(targetClient) : null;
    const orientation = wantedClient ? 'client' : 'caregiver';
    const matchedRowNames = [];
    const allRowNames = [];

    for (const row of rows) {
      const rowAnchor = row.querySelector('.person-name a');
      const rowName = rowAnchor
        ? rowAnchor.textContent.replace(/\s+/g, ' ').trim()
        : null;
      if (rowName) allRowNames.push(rowName);

      // A client scan reads ONE row. Matching the typed name against the left
      // column is also what proves the page really is the client view: on the
      // caregiver schedule that column holds caregivers, so a client's name
      // matches nothing and the scan refuses rather than reading every tile
      // backwards.
      if (wantedClient) {
        if (normalizeName(rowName) !== wantedClient) continue;
        matchedRowNames.push(rowName);
      }

      const events = Array.from(row.querySelectorAll('.day-data ._event'));
      const datesWithShifts = new Set();
      for (const eventEl of events) {
        const record = extractRecord(rowName, eventEl, orientation);
        records.push(record);
        if (record.shift_date) datesWithShifts.add(record.shift_date);
        if (record.event_id) eventElsByEventId.set(record.event_id, eventEl);
      }

      // Every caregiver on screen gets a row for every visible date, so a
      // caregiver with no shift that day shows "-" instead of being missing.
      //
      // Not done for a client scan: the placeholder carries a caregiver name,
      // and on a client row there is no caregiver to name. The empty days are
      // declared as coverage dates instead, which is what actually clears a
      // stale cell.
      if (rowName && !wantedClient) {
        for (const date of columnDates) {
          if (!datesWithShifts.has(date)) {
            records.push(buildNoShiftRecord(rowName, date));
          }
        }
      }
    }

    return {
      records,
      rowCount: rows.length,
      eventElsByEventId,
      columnDates,
      orientation,
      matchedRowNames,
      allRowNames,
    };
  }

  // Date first (chronological), then caregiver name (alphabetical) within each
  // date -- so the log reads as all of 7/27 A-Z, then all of 7/28 A-Z, etc.
  function sortRecords(records) {
    return records.slice().sort((a, b) => {
      const dateA = a.shift_date || '';
      const dateB = b.shift_date || '';
      if (dateA !== dateB) return dateA < dateB ? -1 : 1;
      const nameA = (a.caregiver_name || '').toLowerCase();
      const nameB = (b.caregiver_name || '').toLowerCase();
      if (nameA !== nameB) return nameA < nameB ? -1 : 1;
      // Same caregiver, same day, two clients -- keep a stable, predictable
      // order rather than leaving it to scan order.
      return (a.client_name || '').toLowerCase() < (b.client_name || '').toLowerCase() ? -1 : 1;
    });
  }

  // ---- Reading a completed shift's Edit Care Log times ----

  const CONTAINER_TAGS = new Set(['DIV', 'SECTION', 'FORM', 'ARTICLE']);
  const SIGNALS = {
    summaryPopup: ['Care Log', 'Summary', 'Notes', 'Edit', 'Copy'],
    // Deliberately does NOT require "Bill Hours"/"Pay Hours". The real dialog
    // capture showed that whole bill-pay-automation block sitting inside a
    // conditional section, so a shift without billing wouldn't have the text at
    // all -- and requiring it made such a dialog look like it never opened.
    // Status/Client/Caregiver are what distinguish the dialog from the
    // Bill/Pay Hours sub-widget nested inside it (which repeats "Official" but
    // has none of these three), so they're sufficient on their own.
    editCareLog: ['Official', 'Status', 'Client', 'Caregiver'],
  };

  function containsAll(text, phrases) {
    return phrases.every((p) => text.includes(p));
  }

  // jQuery UI dialogs (which this site uses) stay in the DOM when closed and
  // are merely hidden -- so a text-only match would still "find" a dialog
  // that's already been dismissed, which is exactly what made a successful
  // close look like a failure to close.
  //
  // Walks the ancestor chain checking computed display/visibility rather than
  // using offsetParent or getBoundingClientRect: those depend on real layout,
  // which means they'd also be the only thing standing between this working
  // and silently treating everything as hidden in any non-layout environment.
  // display:none doesn't cascade into a child's own computed style, hence the
  // walk instead of a single check.
  function isVisible(el) {
    let node = el;
    while (node && node.nodeType === 1) {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      node = node.parentElement;
    }
    return true;
  }

  function findSmallestMatch(mustContain, { requireVisible = true } = {}) {
    if (!document.body) return null;
    const candidates = Array.from(document.body.querySelectorAll('*')).filter((el) =>
      CONTAINER_TAGS.has(el.tagName)
    );
    let best = null;
    let bestSize = Infinity;
    for (const el of candidates) {
      const text = el.textContent || '';
      if (containsAll(text, mustContain)) {
        if (requireVisible && !isVisible(el)) continue;
        const size = el.outerHTML.length;
        if (size < bestSize) {
          bestSize = size;
          best = el;
        }
      }
    }
    return best;
  }

  function simulateHover(el) {
    const rect = el.getBoundingClientRect();
    const clientX = Math.round(rect.left + rect.width / 2);
    const clientY = Math.round(rect.top + rect.height / 2);
    const opts = { bubbles: true, cancelable: true, view: window, clientX, clientY };
    el.dispatchEvent(new MouseEvent('mousemove', opts));
    el.dispatchEvent(new MouseEvent('pointerover', opts));
    el.dispatchEvent(new MouseEvent('mouseover', opts));
    el.dispatchEvent(new MouseEvent('mouseenter', opts));
  }

  // The plain `.click()` DOM method dispatches a click with clientX/clientY
  // stuck at 0,0 -- if WellSky's calendar uses the click's screen position
  // for anything (not just which element was clicked), that alone could make
  // a synthetic click behave differently from a real one. Matches the
  // coordinate-aware approach already confirmed to matter for hover.
  function simulateClick(el) {
    const rect = el.getBoundingClientRect();
    const clientX = Math.round(rect.left + rect.width / 2);
    const clientY = Math.round(rect.top + rect.height / 2);
    const opts = { bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0 };
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.dispatchEvent(new MouseEvent('click', opts));
  }

  function findLinkByText(container, text) {
    const candidates = Array.from(container.querySelectorAll('a, span, button, [role="button"]'));
    return candidates.find((el) => (el.textContent || '').trim() === text) || null;
  }

  function snapshotAllElements() {
    return new Set(document.querySelectorAll('*'));
  }

  // Only the outermost new nodes -- skips a new element's children, which
  // are also "new" but just noise for a short diagnostic text snippet.
  function findNewTopLevelElements(before, after) {
    const isNew = (el) => !before.has(el);
    return Array.from(after)
      .filter(isNew)
      .filter((el) => !el.parentElement || !isNew(el.parentElement));
  }

  // Recorded in place of a scheduled time when the shift genuinely has no
  // scheduled time to read -- confirmed against a real shift whose dialog
  // showed "Set to: Actual" with no "| Scheduled" link beside it at all.
  // That's a real property of the shift, not a read failure, so it gets its
  // own explicit value rather than being left blank (which would be
  // indistinguishable from something having gone wrong).
  const NO_SCHEDULED_VALUE = 'only had actual hours';

  // The four fields that only the Edit Care Log click-through can supply.
  // If that click-through never got far enough to look, all four are unread.
  const TIME_FIELDS = [
    'actual_time_in',
    'scheduled_time_in',
    'actual_time_out',
    'scheduled_time_out',
  ];

  // Hovers one quick-time link and reads the resulting `._ptip` tooltip node
  // that appears elsewhere on the page -- confirmed via a real Phase 0
  // capture. Removes the tooltip node afterward so repeated runs don't leave
  // a growing pile of stray floating timestamp divs on the page.
  //
  // Returns { present: false } when the link isn't in the dialog at all
  // (nothing to read -- expected for a shift with no scheduled time), versus
  // { present: true, value: null } when the link IS there but hovering it
  // didn't produce a tooltip (a real problem worth reporting).
  async function readQuickTime(dialogEl, linkClass) {
    const link = dialogEl.querySelector(`a.${linkClass}`);
    if (!link) return { present: false, value: null };

    const before = new Set(document.querySelectorAll('._ptip'));
    simulateHover(link);
    await sleep(HOVER_SETTLE_MS);
    const after = Array.from(document.querySelectorAll('._ptip'));
    const tooltip = after.find((el) => !before.has(el));
    if (!tooltip) return { present: true, value: null };

    const text = (tooltip.textContent || '').trim();
    tooltip.remove();
    return { present: true, value: text || null };
  }

  // The dialog's tooltips print a full "07/27/2026 07:11:25 PM". The row
  // already carries that date in its own shift_date column, so the leading date
  // is dropped as redundant -- but ONLY when it actually matches shift_date. An
  // overnight shift clocks out on the FOLLOWING day, and stripping that date
  // would leave a 10pm-6am shift reading as two times that run backwards inside
  // a single day, hiding the midnight crossing entirely.
  function stripRedundantDate(value, isoDate) {
    if (!value || !isoDate) return value;
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(.+)$/.exec(String(value).trim());
    if (!match) return value;
    const [, month, day, year, timeOfDay] = match;
    const pad = (n) => (n.length === 1 ? `0${n}` : n);
    return `${year}-${pad(month)}-${pad(day)}` === isoDate ? timeOfDay : value;
  }

  // Returns the four time values plus the list of fields that failed to read
  // for a reason worth flagging -- a genuinely-absent scheduled time isn't
  // one of those, it's recorded as NO_SCHEDULED_VALUE instead.
  async function readCareLogTimes(dialogEl) {
    const reads = {
      actual_time_in: await readQuickTime(dialogEl, 'actual_start'),
      scheduled_time_in: await readQuickTime(dialogEl, 'scheduled_start'),
      actual_time_out: await readQuickTime(dialogEl, 'actual_end'),
      scheduled_time_out: await readQuickTime(dialogEl, 'scheduled_end'),
    };

    const times = {};
    const unreadable = [];
    for (const [field, read] of Object.entries(reads)) {
      const isScheduledField = field.startsWith('scheduled_');
      if (read.value) {
        times[field] = read.value;
      } else if (!read.present && isScheduledField) {
        times[field] = NO_SCHEDULED_VALUE;
      } else {
        times[field] = null;
        unreadable.push(field);
      }
    }

    return { times, unreadable };
  }

  // Never clicks Save. Tries, in order: Escape (dispatched both broadly and
  // directly on the dialog itself, since a real run showed this site uses
  // jQuery UI Dialog widgets -- seen on the "Add Unavailability" popup,
  // class="ui-dialog ui-widget..." -- and jQuery UI's own keydown handling
  // for Escape may be bound to the dialog widget rather than the document,
  // which a document-only dispatch would never reach); the dialog's
  // standard jQuery UI titlebar close (X) button, `.ui-dialog-titlebar-close`
  // -- confirmed present on this site's dialogs; then a control whose text
  // is exactly "Cancel" -- never anything containing "Save".
  async function closeDialog(dialogEl) {
    const escOpts = { bubbles: true, cancelable: true, key: 'Escape', code: 'Escape', keyCode: 27 };
    document.dispatchEvent(new KeyboardEvent('keydown', escOpts));
    document.dispatchEvent(new KeyboardEvent('keyup', escOpts));
    if (dialogEl) {
      dialogEl.dispatchEvent(new KeyboardEvent('keydown', escOpts));
      dialogEl.dispatchEvent(new KeyboardEvent('keyup', escOpts));
    }
    await sleep(CLOSE_SETTLE_MS);

    if (!findSmallestMatch(SIGNALS.editCareLog)) return true;

    // Scope to THIS dialog's own .ui-dialog wrapper where possible -- the page
    // can hold several jQuery UI dialogs at once (closed ones stay in the DOM,
    // merely hidden), so an unscoped lookup could grab a different dialog's
    // close button. Falling back to a document-wide search, only visible
    // controls are considered, for the same reason.
    const dialogWrapper = dialogEl && dialogEl.closest('.ui-dialog');
    const titlebarClose = dialogWrapper
      ? dialogWrapper.querySelector('.ui-dialog-titlebar-close')
      : Array.from(document.querySelectorAll('.ui-dialog-titlebar-close')).find(isVisible);
    if (titlebarClose) {
      simulateClick(titlebarClose);
      await sleep(CLOSE_SETTLE_MS);
    }

    if (!findSmallestMatch(SIGNALS.editCareLog)) return true;

    const cancelScope = dialogWrapper || document;
    const cancelLink = Array.from(cancelScope.querySelectorAll('a, button')).find(
      (el) => (el.textContent || '').trim() === 'Cancel' && isVisible(el)
    );
    if (cancelLink) {
      simulateClick(cancelLink);
      await sleep(CLOSE_SETTLE_MS);
    }

    return !findSmallestMatch(SIGNALS.editCareLog);
  }

  // Confirmed via inspect-shift-click-script.js's debug tool against a real
  // shift: `.title` contains TWO links -- a "send email" link first, then
  // `a.name` (the client name + time) -- and only clicking `a.name`
  // (with real click coordinates) opens the shift's own summary bubble.
  // Clicking the wrapper, or `.title` itself, or the first link, all open
  // something else entirely ("Add Unavailability" or a send-email form).
  function shiftClickTarget(eventEl) {
    return eventEl.querySelector('.title .name') || eventEl.querySelector('.title') || eventEl;
  }

  function textSnippet(el, maxLength = 120) {
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
  }

  // Returns the four time fields for one completed shift, or null if any
  // step of the click-through didn't find what it expected -- never guesses
  // a value it isn't sure about. Always reports a diagnostic string
  // explaining what actually happened, so a failure is visible and
  // debuggable instead of just silently leaving the four fields blank.
  async function enrichCompletedShift(eventEl) {
    const before = snapshotAllElements();

    // Clicked up to twice: on a real run a handful of shifts out of ~60 saw
    // nothing at all appear, with no wrong popup either -- the signature of a
    // click that simply didn't land (the row still settling, or the previous
    // shift's popup only just finished tearing down) rather than a wrong
    // target, which would have opened something. One retry costs a second and
    // fixes a transient miss; anything still failing after it gets reported.
    let popup = null;
    for (let attempt = 0; attempt < 2 && !popup; attempt++) {
      if (attempt > 0) await sleep(CLOSE_SETTLE_MS);
      simulateClick(shiftClickTarget(eventEl));
      popup = await waitFor(() => findSmallestMatch(SIGNALS.summaryPopup), { timeoutMs: CLICK_SETTLE_MS });
    }

    if (!popup) {
      const newEls = findNewTopLevelElements(before, snapshotAllElements());
      const closedOk = await closeDialog();
      const seen = newEls.length ? textSnippet(newEls[0]) : '(nothing new appeared)';
      return { times: null, closedOk, unreadable: TIME_FIELDS, diagnostic: `Expected summary popup didn't open. Instead: ${seen}` };
    }

    // Re-query rather than trust the first `popup` reference -- some of its
    // content (like the Edit link) may load in via a follow-up AJAX call
    // after the popup shell itself already matched.
    const editLink = await waitFor(() => {
      const current = findSmallestMatch(SIGNALS.summaryPopup) || popup;
      return findLinkByText(current, 'Edit');
    }, { timeoutMs: CLICK_SETTLE_MS });
    if (!editLink) {
      const closedOk = await closeDialog();
      return { times: null, closedOk, unreadable: TIME_FIELDS, diagnostic: `Summary popup opened but no "Edit" link found in it.` };
    }

    // Clicked up to twice, for the same reason the shift itself is: a real run
    // showed the Edit Care Log dialog never appearing at all -- not a wrong
    // dialog, and no trace of its text anywhere on the page -- which is a click
    // that didn't land rather than a dialog that failed to load. The Edit link
    // is re-found on the retry rather than reused, since the popup can re-render
    // underneath us and leave the first reference pointing at a detached node.
    let dialog = null;
    for (let attempt = 0; attempt < 2 && !dialog; attempt++) {
      if (attempt > 0) await sleep(CLOSE_SETTLE_MS);
      const link =
        attempt === 0
          ? editLink
          : findLinkByText(findSmallestMatch(SIGNALS.summaryPopup) || popup, 'Edit');
      if (!link) break;
      simulateClick(link);
      dialog = await waitFor(() => findSmallestMatch(SIGNALS.editCareLog), { timeoutMs: CLICK_SETTLE_MS });
    }

    if (!dialog) {
      // Say WHY it didn't match rather than just that it didn't -- which of the
      // expected phrases were absent, and whether a match exists but was judged
      // hidden. Those are different problems with different fixes, and guessing
      // between them costs a whole extra round trip to find out.
      const pageText = document.body ? document.body.textContent || '' : '';
      const missing = SIGNALS.editCareLog.filter((phrase) => !pageText.includes(phrase));
      const hiddenMatch = findSmallestMatch(SIGNALS.editCareLog, { requireVisible: false });
      const why = missing.length
        ? `nothing on the page contains: ${missing.join(', ')}`
        : hiddenMatch
          ? 'all expected text is present but only in a hidden element'
          : 'all expected text is present, but never together in one element';
      const closedOk = await closeDialog();
      return {
        times: null,
        closedOk,
        unreadable: TIME_FIELDS,
        diagnostic: `Clicked Edit but the Edit Care Log dialog never matched -- ${why}.`,
      };
    }

    const { times, unreadable } = await readCareLogTimes(dialog);
    const closedOk = await closeDialog(dialog);
    const diagnostic = unreadable.length
      ? `Dialog opened but couldn't read: ${unreadable.join(', ')}`
      : null;
    return { times, closedOk, unreadable, diagnostic };
  }

  // ---- Run it ----

  // Everything that actually touches the page runs inside this try. An async
  // injected script that rejects gives chrome.scripting.executeScript nothing
  // to hand back, so a thrown error used to reach the panel as literally no
  // result at all -- "the scanner returned nothing", with no way to tell a
  // wrong page from a crash. Returning the error instead makes it readable.
  // Only the run section needs this: everything above is declarations.
  try {
    reportProgress('starting', 0, 0, '');

    if (looksLoggedOut()) {
      return {
        loggedOut: true,
        pageUrl: window.location.href,
      };
    }

    // Which client a one-client scan is for, handed over the same way the
    // one-day scan's date is. Read once and cleared, so a leftover value can't
    // silently narrow the next full scan to a single client.
    const targetClient = window.__thcScanClientName || null;
    try {
      delete window.__thcScanClientName;
    } catch (err) {
      window.__thcScanClientName = null;
    }

    // A client scan is only safe on a page whose left column is clients. The
    // caregiver schedule is the one page we KNOW it is not, and there the row
    // match below could succeed against a caregiver of the same name, so rule
    // it out by URL before anything is read.
    const columnKind = detectRowColumnKind();

    // A client scan is only safe where the left column really is clients.
    // Two independent reasons to refuse, because one of them failing open
    // would put us straight back to writing rows backwards:
    //   - the URL is the caregiver schedule, which it is definitively not
    //   - the left column's own header does not say "Client"
    if (targetClient) {
      const onCaregiverUrl = window.location.pathname.indexOf('/weekly/caregivers') !== -1;
      if (onCaregiverUrl || columnKind !== 'client') {
        return {
          wrongViewForClientScan: true,
          targetClient,
          columnKind,
          pageUrl: window.location.href,
        };
      }
    }

    // And the reverse: a whole-schedule or single-day scan reads the left
    // column as caregivers, so it must refuse a page whose left column is
    // clients even if the URL somehow passed.
    if (!targetClient && columnKind === 'client') {
      return {
        wrongViewForScheduleScan: true,
        columnKind,
        pageUrl: window.location.href,
      };
    }

    const {
      records: allRecords,
      rowCount,
      eventElsByEventId,
      columnDates,
      orientation,
      matchedRowNames,
      allRowNames,
    } = scan(targetClient);

    if (targetClient && matchedRowNames.length === 0) {
      // Nothing was read, so nothing is written. A client scan that quietly
      // wrote an empty result would clear that client's whole week.
      return {
        targetClient,
        clientNotFound: true,
        availableRowNames: allRowNames,
        rowCount,
        pageUrl: window.location.href,
      };
    }

    // A one-day scan is requested by setting this on the window just before the
    // file is injected -- chrome.scripting.executeScript can't pass arguments to
    // a file, and both injections land in the same isolated world, so a global
    // is the handoff. Read once and cleared immediately: a leftover value would
    // silently turn the next FULL scan into a one-day one, and the only symptom
    // would be a sheet quietly missing six days.
    const targetDate = window.__thcScanTargetDate || null;
    try {
      delete window.__thcScanTargetDate;
    } catch (err) {
      window.__thcScanTargetDate = null;
    }

    if (targetDate) {
      // The requested day has to actually be on screen. Writing nothing and
      // calling it success would look identical to "that day had no shifts",
      // which is the one reading that must never be guessed at.
      if (columnDates.indexOf(targetDate) === -1) {
        return {
          targetDate,
          targetDateMissing: true,
          columnDates,
          rowCount,
          pageUrl: window.location.href,
        };
      }
    }

    // Keep anything without a parseable date too (rather than silently dropping
    // it) -- it's already flagged as "unparsed" and needs a human look either
    // way. A targeted scan can't place an undated row on the day asked for, so
    // there it is excluded instead.
    // Every visible day, today and the future included. This used to stop at
    // yesterday, on the grounds that an unfinished shift has no final clock
    // times -- which is still true, and is handled where it belongs instead:
    // only COMPLETED shifts are clicked through for real times, and neither an
    // upcoming nor an in-progress shift contributes hours to a grid cell. What
    // the sheet gains is the schedule ahead, which it simply could not show
    // before.
    const records = sortRecords(
      targetDate ? allRecords.filter((r) => r.shift_date === targetDate) : allRecords
    );

    let stoppedEarlyReason = null;
    const enrichmentDiagnostics = [];

    // Activity notes first: reading one only needs hovers, no dialogs, so doing
    // this pass separately keeps it clear of the click-through's popup state.
    const notePassTotal = records.filter(function (r) { return r.event_id; }).length;
    let notePassDone = 0;
    for (const record of records) {
      if (!record.event_id) continue;
      const eventEl = eventElsByEventId.get(record.event_id);
      if (!eventEl) continue;

      reportProgress('activity notes', notePassDone++, notePassTotal,
        `${record.caregiver_name}/${record.client_name}`);
      const note = await readActivityNote(eventEl);
      if (note.value) {
        record.note = note.value;
      } else if (note.error) {
        // Only a genuine failure is worth reporting -- and the note field is
        // marked unread so the Sheet keeps whatever it already had rather than
        // blanking it on the strength of a failed request. A marker with nothing
        // behind it is a real empty note and is left to blank the cell.
        record.unread_fields.push('note');
        enrichmentDiagnostics.push(
          `${record.caregiver_name}/${record.client_name} (${record.shift_date}): couldn't read its activity note (${note.error}).`
        );
      }
    }

    // The slow pass, and the one that has died mid-run: several seconds per
    // shift, so a full week can take twenty minutes.
    const clickTotal = records.filter(function (r) {
      return r.status === 'completed' && r.event_id;
    }).length;
    let clickDone = 0;
    for (const record of records) {
      if (record.status !== 'completed' || !record.event_id) continue;
      const eventEl = eventElsByEventId.get(record.event_id);
      if (!eventEl) continue;

      reportProgress('reading clock times', clickDone++, clickTotal,
        `${record.caregiver_name}/${record.client_name} (${record.shift_date})`);
      const { times, closedOk, diagnostic, unreadable } = await enrichCompletedShift(eventEl);
      if (times) {
        for (const field of TIME_FIELDS) {
          times[field] = stripRedundantDate(times[field], record.shift_date);
        }
        Object.assign(record, times);
      }
      // Whatever the click-through couldn't determine is marked unread, so the
      // Sheet keeps its existing value for those fields instead of being told
      // WellSky has nothing there. Everything it DID read -- including a
      // genuinely absent scheduled time -- overwrites as normal.
      for (const field of unreadable || TIME_FIELDS) {
        if (record.unread_fields.indexOf(field) === -1) record.unread_fields.push(field);
      }
      if (diagnostic) {
        enrichmentDiagnostics.push(`${record.caregiver_name}/${record.client_name} (${record.shift_date}): ${diagnostic}`);
      }

      if (!closedOk) {
        // The dialog didn't close the way we expect -- stop rather than risk
        // clicking blindly into whatever state the page is actually in now.
        // Include what's actually still matching, so a repeat of this is
        // diagnosable from the log alone instead of needing another debug run.
        const stillOpen = findSmallestMatch(SIGNALS.editCareLog);
        const stillOpenDesc = stillOpen
          ? `still matching: <${stillOpen.tagName.toLowerCase()} class="${stillOpen.className}">`
          : 'nothing visible still matches (so this may be a false alarm)';
        stoppedEarlyReason =
          `Could not confirm the Edit Care Log dialog closed after reading ${record.caregiver_name}/` +
          `${record.client_name} (${record.shift_date}) -- ${stillOpenDesc}. ` +
          `Stopped early -- reload the WellSky page and re-scan.`;
        break;
      }
    }

    const summary = {
      total: records.length,
      completed: records.filter((r) => r.status === 'completed').length,
      incomplete: records.filter((r) => r.status === 'incomplete').length,
      upcoming: records.filter((r) => r.status === 'upcoming').length,
      ongoing: records.filter((r) => r.status === 'ongoing').length,
      cancelled: records.filter((r) => r.status.startsWith('cancelled_')).length,
      unparsed: records.filter((r) => r.status === 'unparsed').length,
      no_shift: records.filter((r) => r.status === 'no_shift').length,
    };

    reportProgress('done', clickTotal, clickTotal, '');

    return {
      records,
      summary,
      rowCount,
      columnDates,
      stoppedEarlyReason,
      enrichmentDiagnostics,
      pageUrl: window.location.href,
      scannedAt: new Date().toISOString(),
      targetDate: targetDate,
      targetClient: targetClient,
      // The slice of WellSky this scan actually read, which is what the Sheet
      // is allowed to delete within. Dates come from the COLUMNS on screen,
      // not from the rows found: a day the client had no shift was still read,
      // and is exactly the day whose stale row has to go.
      coverage: {
        mode: targetClient ? 'client' : 'schedule',
        client_name: targetClient || null,
        dates: targetDate ? [targetDate] : columnDates,
      },
    };
  } catch (err) {
    return {
      error: (err && err.message) || String(err),
      stack: (err && err.stack) || null,
      pageUrl: window.location.href,
      pageTitle: document.title,
    };
  }
})();
