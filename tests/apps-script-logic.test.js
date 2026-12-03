const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Code.gs is plain ES5 meant for Apps Script, so its pure logic can be loaded
// and exercised directly in Node -- the Sheets-specific globals it never calls
// from these functions are stubbed just enough for the file to evaluate.
function loadCodeGs() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'apps_script', 'Code.gs'), 'utf8');
  const sandbox = {
    SpreadsheetApp: { BorderStyle: { SOLID_THICK: 'SOLID_THICK' } },
    ContentService: { MimeType: { JSON: 'JSON' } },
    Utilities: {},
    Session: { getScriptTimeZone: () => 'UTC' },
  };
  vm.createContext(sandbox);
  new vm.Script(source).runInContext(sandbox);
  return sandbox;
}

const code = loadCodeGs();

// Arrays built inside the vm sandbox have that realm's Array prototype, so
// assert.deepEqual sees them as "same structure but not reference-equal".
// Copying into this realm's Array makes the comparison meaningful.
const local = (arr) => Array.prototype.slice.call(arr);

// ---- Quarter-hour rounding table ----

test('applies payroll quarter-hour rounding to the day total', () => {
  assert.equal(code.roundedDecimalHours_(0), 0);
  assert.equal(code.roundedDecimalHours_(60), 1); // exactly an hour
  assert.equal(code.roundedDecimalHours_(67), 1); // 1h7m -> rounds down
  assert.equal(code.roundedDecimalHours_(68), 1.25); // 1h8m -> :15
  assert.equal(code.roundedDecimalHours_(82), 1.25); // 1h22m -> :15
  assert.equal(code.roundedDecimalHours_(83), 1.5); // 1h23m -> :30
  assert.equal(code.roundedDecimalHours_(97), 1.5); // 1h37m -> :30
  assert.equal(code.roundedDecimalHours_(98), 1.75); // 1h38m -> :45
  assert.equal(code.roundedDecimalHours_(112), 1.75); // 1h52m -> :45
  assert.equal(code.roundedDecimalHours_(113), 2); // 1h53m -> next full hour
  assert.equal(code.roundedDecimalHours_(137), 2.25); // 2h17m -> 2.25 (README example)
  // 4h5m has only 5 leftover minutes, so it rounds DOWN to 4.00 -- matching
  // the real dialog capture that showed Bill/Pay Hours of exactly 4.
  assert.equal(code.roundedDecimalHours_(245), 4);
  assert.equal(code.roundedDecimalHours_(250), 4.25); // 4h10m -> :15
});

test('formats hours and minutes the way the cell notes need', () => {
  assert.equal(code.formatHoursMinutes_(245), '4h5m');
  assert.equal(code.formatHoursMinutes_(240), '4h');
  assert.equal(code.formatHoursMinutes_(45), '45m');
  assert.equal(code.formatHoursMinutes_(0), '0m');
});

// ---- Month/date helpers ----

test('knows how many days each month has, including leap February', () => {
  assert.equal(code.daysInMonth_('2026-07'), 31);
  assert.equal(code.daysInMonth_('2026-06'), 30);
  assert.equal(code.daysInMonth_('2026-02'), 28);
  assert.equal(code.daysInMonth_('2028-02'), 29); // leap year
});

test('files a record under the month of its own shift date', () => {
  assert.equal(code.monthKeyOf_('2026-07-31'), '2026-07');
  assert.equal(code.monthKeyOf_('2026-08-01'), '2026-08');
  assert.equal(code.monthKeyOf_(null), null);
});

test('labels dates in short m/d form', () => {
  assert.equal(code.shortDateLabel_('2026-07-05'), '7/5');
  assert.equal(code.shortDateLabel_('2026-07-27'), '7/27');
  assert.equal(code.shortDateLabel_('2026-12-31'), '12/31');
});

// ---- Payroll column layout ----

test('lays out every date in the month, not just scanned ones', () => {
  const columns = code.buildPayrollColumns_('2026-07');
  const dateColumns = columns.filter((c) => !c.spacer);

  assert.equal(dateColumns.length, 31);
  assert.equal(dateColumns[0].date, '2026-07-01');
  assert.equal(dateColumns[30].date, '2026-07-31');
});

test('puts a spacer column between every Saturday and Sunday', () => {
  const columns = code.buildPayrollColumns_('2026-07');

  // Each spacer must sit immediately after a Saturday and before a Sunday.
  const spacerIndexes = columns.map((c, i) => (c.spacer ? i : -1)).filter((i) => i !== -1);
  assert.ok(spacerIndexes.length > 0, 'expected at least one week divider');

  for (const index of spacerIndexes) {
    assert.equal(columns[index - 1].weekday, 'Sat', 'spacer should follow a Saturday');
    assert.equal(columns[index + 1].weekday, 'Sun', 'spacer should precede a Sunday');
  }
});

test('does not open the month with a leading spacer when the 1st is a Sunday', () => {
  // 2026-11-01 is a Sunday.
  const columns = code.buildPayrollColumns_('2026-11');

  assert.equal(columns[0].spacer, false);
  assert.equal(columns[0].weekday, 'Sun');
});

test('marks each date with its real weekday', () => {
  const columns = code.buildPayrollColumns_('2026-07').filter((c) => !c.spacer);
  const byDate = Object.fromEntries(columns.map((c) => [c.date, c.weekday]));

  // 2026-07-27 is a Monday (matches the real WellSky screenshot: "Mon 07/27").
  assert.equal(byDate['2026-07-27'], 'Mon');
  assert.equal(byDate['2026-07-28'], 'Tue');
  assert.equal(byDate['2026-08-01'], undefined, 'August must not appear in the July tab');
});

// ---- Most-urgent-status-wins ----

test('an incomplete shift wins the cell over a completed one', () => {
  assert.equal(code.mostUrgentStatus_(['completed', 'incomplete']), 'incomplete');
  assert.equal(code.mostUrgentStatus_(['completed', 'ongoing']), 'ongoing');
  // A cancellation is settled -- nothing to chase -- so it must not outrank real
  // work done the same day, or a day with hours in it reads as a cancelled one.
  assert.equal(code.mostUrgentStatus_(['completed', 'cancelled_by_client']), 'completed');
  assert.equal(code.mostUrgentStatus_(['cancelled_by_office', 'completed']), 'completed');
  // Incomplete still outranks completed: unresolved beats settled.
  assert.equal(code.mostUrgentStatus_(['completed', 'incomplete']), 'incomplete');
  assert.equal(code.mostUrgentStatus_(['completed']), 'completed');
  assert.equal(code.mostUrgentStatus_(['no_shift']), 'no_shift');
});

// ---- Cell values ----

test('cell shows "-" when the caregiver had no shift that day', () => {
  assert.equal(code.cellValueFor_('no_shift', 0, false), '-');
});

test('cell shows rounded decimal hours for a completed day', () => {
  assert.equal(code.cellValueFor_('completed', 250, true), 4.25); // 4h10m
  assert.equal(code.cellValueFor_('completed', 245, true), 4); // 4h5m rounds down
});

test('cell shows 0 when the day earned no hours', () => {
  // contributesHours_ keeps these out of the total upstream, so what reaches the
  // cell is 0 -- and 0 is what shows. (Passing a nonzero total with one of these
  // statuses is not a state the aggregation can produce.)
  assert.equal(code.cellValueFor_('incomplete', 0, true), 0);
  assert.equal(code.cellValueFor_('cancelled_by_client', 0, true), 0);
  assert.equal(code.cellValueFor_('cancelled_by_office', 0, true), 0);
  assert.equal(code.cellValueFor_('cancelled_by_caregiver', 0, true), 0);
});

test('real hours show even when a more urgent status won the color', () => {
  // The reported bug: two cancelled 6-8am sibling visits plus a completed
  // 1-4pm one. The day earned three hours and the cell must say so, whatever
  // color the status ranking picked.
  assert.equal(code.cellValueFor_('cancelled_by_client', 180, true), 3);
  assert.equal(code.cellValueFor_('incomplete', 180, true), 3);
});

test('an in-progress shift shows its projected hours, not a word', () => {
  // The cell is a number whatever the status now -- the colour says whether
  // those hours are earned or projected.
  assert.equal(code.cellValueFor_('ongoing', 180, true), 3);
  assert.equal(code.cellValueFor_('upcoming', 420, true), 7);
});

// ---- Aggregation across clients ----

test('sums a day across two clients and notes each visit separately', () => {
  const records = [
    {
      caregiver_name: 'Barberi, Miku', client_name: 'A. Palapati', shift_date: '2026-07-27',
      official_time_in: '3:00pm', official_time_out: '6:00pm', duration_minutes: 180, status: 'completed',
    },
    {
      caregiver_name: 'Barberi, Miku', client_name: 'S. Palapati', shift_date: '2026-07-27',
      official_time_in: '6:15pm', official_time_out: '9:00pm', duration_minutes: 165, status: 'completed',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_(records);
  const cell = byCaregiver['Barberi, Miku']['2026-07-27'];

  assert.equal(cell.totalMinutes, 345); // 5h45m
  assert.equal(code.cellValueFor_('completed', cell.totalMinutes, true), 5.75);
  // Two lines per shift: date + client, then the hours.
  assert.deepEqual(local(cell.noteLines), [
    '07/27/2026 (A. Palapati)\n3:00pm - 6:00pm = 3h',
    '07/27/2026 (S. Palapati)\n6:15pm - 9:00pm = 2h45m',
  ]);
});

test('an incomplete shift contributes no hours to the day total', () => {
  const records = [
    {
      caregiver_name: 'Amato, Savani', client_name: 'Joyner, Yusuf', shift_date: '2026-07-27',
      official_time_in: '11:00am', official_time_out: '6:00pm',
      duration_minutes: 0, label_duration_minutes: 420, status: 'incomplete',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_(records);
  const cell = byCaregiver['Amato, Savani']['2026-07-27'];

  // The scheduled span appears in the note (see the test below) but must not
  // reach the total, since nobody has verified those hours were worked.
  assert.equal(cell.totalMinutes, 0);
  assert.equal(code.cellValueFor_('incomplete', cell.totalMinutes, true), 0);
});

test('a no-shift record marks the day as having no real shift', () => {
  const records = [
    {
      caregiver_name: 'Abaigar, Kit', client_name: '-', shift_date: '2026-07-27',
      duration_minutes: null, status: 'no_shift',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_(records);
  const cell = byCaregiver['Abaigar, Kit']['2026-07-27'];

  assert.equal(cell.hasRealShift, false);
  assert.equal(code.cellValueFor_(code.mostUrgentStatus_(cell.statuses), 0, cell.hasRealShift), '-');
});

test('every status that can reach a cell has a color', () => {
  // A status with no color would silently render as an uncolored cell, losing
  // the at-a-glance signal the whole payroll view depends on.
  const colorless = local(code.STATUS_URGENCY).filter(
    (status) => status !== 'no_shift' && !code.STATUS_COLORS[status]
  );
  assert.deepEqual(colorless, []);
});

// ---- Incomplete shifts keep their scheduled breakdown in the note ----

test('an incomplete shift shows its scheduled span and client in the note, cell still 0', () => {
  const records = [
    {
      caregiver_name: 'Amato, Savani', client_name: 'Joyner, Yusuf', shift_date: '2026-07-27',
      official_time_in: '11:00am', official_time_out: '6:00pm',
      duration_minutes: 0,        // no payable hours until someone verifies them
      label_duration_minutes: 420, // but the schedule said 7h
      status: 'incomplete',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_(records);
  const cell = byCaregiver['Amato, Savani']['2026-07-27'];

  assert.equal(code.cellValueFor_('incomplete', cell.totalMinutes, true), 0);
  // Same plain format as any other line -- the red cell already signals that
  // this one needs follow-up, so the note doesn't restate it.
  assert.deepEqual(local(cell.noteLines), [
    '07/27/2026 (Joyner, Yusuf)\n11:00am - 6:00pm = 7h',
  ]);
});

// ---- Sibling care ----

test('sibling care counts identical times once, not per client', () => {
  // Same caregiver, same day, two siblings, exactly the same hours -- those
  // three hours were only worked once.
  const records = [
    {
      caregiver_name: 'Foketi, Ma\'ata', client_name: 'Pallapati, Samson', shift_date: '2026-07-27',
      official_time_in: '1:00pm', official_time_out: '4:00pm', duration_minutes: 180, label_duration_minutes: 180,
      status: 'completed',
    },
    {
      caregiver_name: 'Foketi, Ma\'ata', client_name: 'Pallapati, Aaron', shift_date: '2026-07-27',
      official_time_in: '1:00pm', official_time_out: '4:00pm', duration_minutes: 180, label_duration_minutes: 180,
      status: 'completed',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_(records);
  const cell = byCaregiver['Foketi, Ma\'ata']['2026-07-27'];

  assert.equal(cell.totalMinutes, 180, 'three hours, not six');
  assert.equal(code.cellValueFor_('completed', cell.totalMinutes, true), 3);
  assert.equal(cell.siblingCare, true);

  // Both siblings still get their own plain note line, and nothing else is
  // appended -- the hours being counted once is intentional, not annotated.
  assert.deepEqual(local(cell.noteLines), [
    '07/27/2026 (Pallapati, Samson)\n1:00pm - 4:00pm = 3h',
    '07/27/2026 (Pallapati, Aaron)\n1:00pm - 4:00pm = 3h',
  ]);
});

test('two shifts at different times are NOT treated as sibling care', () => {
  const records = [
    {
      caregiver_name: 'Barberi, Miku', client_name: 'A. Palapati', shift_date: '2026-07-27',
      official_time_in: '3:00pm', official_time_out: '6:00pm', duration_minutes: 180, label_duration_minutes: 180,
      status: 'completed',
    },
    {
      caregiver_name: 'Barberi, Miku', client_name: 'S. Palapati', shift_date: '2026-07-27',
      official_time_in: '6:15pm', official_time_out: '9:00pm', duration_minutes: 165, label_duration_minutes: 165,
      status: 'completed',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_(records);
  const cell = byCaregiver['Barberi, Miku']['2026-07-27'];

  assert.equal(cell.totalMinutes, 345, 'back-to-back shifts both count');
  assert.equal(cell.siblingCare, false);
  assert.equal(local(cell.noteLines).length, 2, 'one line per shift');
});

test('a partial overlap is not sibling care -- only exactly identical times are', () => {
  const records = [
    {
      caregiver_name: 'Overlap, Olive', client_name: 'Client A', shift_date: '2026-07-27',
      official_time_in: '1:00pm', official_time_out: '4:00pm', duration_minutes: 180, label_duration_minutes: 180,
      status: 'completed',
    },
    {
      caregiver_name: 'Overlap, Olive', client_name: 'Client B', shift_date: '2026-07-27',
      official_time_in: '1:00pm', official_time_out: '3:00pm', duration_minutes: 120, label_duration_minutes: 120,
      status: 'completed',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_(records);
  const cell = byCaregiver['Overlap, Olive']['2026-07-27'];

  assert.equal(cell.totalMinutes, 300, 'same start but different end -- both counted');
  assert.equal(cell.siblingCare, false);
});

test('sibling care on different days is counted separately per day', () => {
  const makePair = (date) => [
    {
      caregiver_name: 'Daily, Dana', client_name: 'Sib One', shift_date: date,
      official_time_in: '1:00pm', official_time_out: '4:00pm', duration_minutes: 180, label_duration_minutes: 180,
      status: 'completed',
    },
    {
      caregiver_name: 'Daily, Dana', client_name: 'Sib Two', shift_date: date,
      official_time_in: '1:00pm', official_time_out: '4:00pm', duration_minutes: 180, label_duration_minutes: 180,
      status: 'completed',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_([
    ...makePair('2026-07-27'),
    ...makePair('2026-07-28'),
  ]);

  assert.equal(byCaregiver['Daily, Dana']['2026-07-27'].totalMinutes, 180);
  assert.equal(byCaregiver['Daily, Dana']['2026-07-28'].totalMinutes, 180);
});

test('a completed shift keeps its hours when an incomplete sibling shares its times', () => {
  // Order matters here: a naive "first one wins" dedup would let the
  // incomplete shift's zero swallow the completed shift's real hours.
  const records = [
    {
      caregiver_name: 'Mixed, Morgan', client_name: 'Sib One', shift_date: '2026-07-27',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 0, label_duration_minutes: 180, status: 'incomplete',
    },
    {
      caregiver_name: 'Mixed, Morgan', client_name: 'Sib Two', shift_date: '2026-07-27',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_(records);
  const cell = byCaregiver['Mixed, Morgan']['2026-07-27'];

  assert.equal(cell.totalMinutes, 180, 'the real hours survive, counted once');
  // Incomplete still wins the COLOR -- a missing clock-in has to stay visible
  // for follow-up -- but the hours show. The caregiver demonstrably worked
  // 1-4pm; one of the two sibling logs proves it. Reading 0 here meant a
  // caregiver showed no hours for a day they had provably worked.
  assert.equal(code.mostUrgentStatus_(local(cell.statuses)), 'incomplete');
  assert.equal(code.cellValueFor_('incomplete', cell.totalMinutes, true), 3);
});

// ---- Header row integrity ----

// A deliberately small stand-in for a Sheets sheet: enough surface for
// ensureHeaderRow_ to be exercised for real, since getting this wrong would
// silently misalign payroll columns.
function makeFakeSheet(grid) {
  const cells = grid.map((row) => row.slice());
  let maxColumns = Math.max(8, ...cells.map((r) => r.length));
  let frozenRows = 0;

  const widthOf = () => Math.max(0, ...cells.map((r) => r.length));

  return {
    _cells: cells,
    getLastRow: () => cells.length,
    getLastColumn: () => widthOf(),
    getMaxColumns: () => maxColumns,
    insertColumnsAfter: (_after, count) => { maxColumns += count; },
    setFrozenRows: (n) => { frozenRows = n; },
    getFrozenRows: () => frozenRows,
    clear: () => { cells.length = 0; },
    getRange: (row, col, numRows, numCols) => ({
      getValues: () => {
        const out = [];
        for (let r = 0; r < numRows; r++) {
          const source = cells[row - 1 + r] || [];
          const line = [];
          for (let c = 0; c < numCols; c++) line.push(source[col - 1 + c] ?? '');
          out.push(line);
        }
        return out;
      },
      setValues: (values) => {
        values.forEach((line, r) => {
          const target = row - 1 + r;
          while (cells.length <= target) cells.push([]);
          line.forEach((value, c) => { cells[target][col - 1 + c] = value; });
        });
        return { setFontWeight: () => {} };
      },
    }),
  };
}

test('writes the header row into a brand new tab', () => {
  const sheet = makeFakeSheet([]);

  code.ensureHeaderRow_(sheet, code.LOG_HEADERS);

  assert.deepEqual(local(sheet._cells[0]), local(code.LOG_HEADERS));
  assert.equal(sheet.getFrozenRows(), 1);
});

test('restores a header row that was deleted by hand, keeping the data', () => {
  // Someone cleared row 1 but the data rows are still there.
  const sheet = makeFakeSheet([
    code.LOG_HEADERS.map(() => ''),
    ['Barberi, Miku', 'Kozuka-Ssenyan, Mia', '2026-07-27'],
  ]);

  code.ensureHeaderRow_(sheet, code.LOG_HEADERS);

  assert.deepEqual(local(sheet._cells[0]), local(code.LOG_HEADERS));
  assert.equal(sheet._cells[1][0], 'Barberi, Miku', 'the data row survived');
});

test('leaves a correct header row alone', () => {
  const sheet = makeFakeSheet([
    local(code.LOG_HEADERS),
    ['Barberi, Miku', 'Kozuka-Ssenyan, Mia', '2026-07-27'],
  ]);

  code.ensureHeaderRow_(sheet, code.LOG_HEADERS);

  assert.deepEqual(local(sheet._cells[0]), local(code.LOG_HEADERS));
  assert.equal(sheet._cells.length, 2, 'nothing was rewritten');
});

test('migrates rows by column name when an older tab is missing a column', () => {
  // The real case: a tab written before label_duration_minutes existed. Its
  // values must follow their column NAMES, not their old positions -- else
  // every field after the inserted column silently shifts one place left.
  const oldHeaders = local(code.LOG_HEADERS).filter((h) => h !== 'label_duration_minutes');
  const oldRow = oldHeaders.map((header) => 'value:' + header);
  const sheet = makeFakeSheet([oldHeaders, oldRow]);

  code.ensureHeaderRow_(sheet, code.LOG_HEADERS);

  assert.deepEqual(local(sheet._cells[0]), local(code.LOG_HEADERS));

  const migrated = {};
  code.LOG_HEADERS.forEach((header, index) => { migrated[header] = sheet._cells[1][index]; });

  // Every pre-existing value still sits under its own column name...
  oldHeaders.forEach((header) => {
    assert.equal(migrated[header], 'value:' + header, `${header} kept its value`);
  });
  // ...and the newly added column is simply blank rather than stealing the
  // value of whatever used to occupy its position.
  assert.equal(migrated.label_duration_minutes, '');
});

test('follows a renamed column so its values move instead of being dropped', () => {
  // time_in/time_out became official_time_in/official_time_out. Without a rename
  // map that is indistinguishable from "a column that no longer exists", and
  // every label time already scanned -- along with every payroll hour derived
  // from one -- would be blanked on the next write.
  const oldHeaders = local(code.LOG_HEADERS).map(function (h) {
    if (h === 'official_time_in') return 'time_in';
    if (h === 'official_time_out') return 'time_out';
    return h;
  });
  const oldRow = oldHeaders.map((header) => 'value:' + header);
  const sheet = makeFakeSheet([oldHeaders, oldRow]);

  code.ensureHeaderRow_(sheet, code.LOG_HEADERS);

  const migrated = {};
  code.LOG_HEADERS.forEach((header, index) => { migrated[header] = sheet._cells[1][index]; });

  assert.equal(migrated.official_time_in, 'value:time_in');
  assert.equal(migrated.official_time_out, 'value:time_out');
  assert.equal(migrated.actual_time_in, 'value:actual_time_in', 'neighbours are untouched');
});

test('a sheet holding both the old and new column name keeps the new one', () => {
  // A tab can be caught mid-migration -- e.g. a header row edited by hand. The
  // value under the CURRENT name is the one to trust, whichever of the two
  // columns happens to come first.
  const sheet = makeFakeSheet([
    ['caregiver_name', 'official_time_in', 'time_in'],
    ['Barberi, Miku', '9:00am', 'stale'],
  ]);
  code.ensureHeaderRow_(sheet, code.LOG_HEADERS);
  const migrated = {};
  code.LOG_HEADERS.forEach((header, index) => { migrated[header] = sheet._cells[1][index]; });
  assert.equal(migrated.official_time_in, '9:00am');

  // The other column order, where a single-pass remap would let the old
  // column's value overwrite the new column's.
  const reversed = makeFakeSheet([
    ['caregiver_name', 'time_in', 'official_time_in'],
    ['Barberi, Miku', 'stale', '9:00am'],
  ]);
  code.ensureHeaderRow_(reversed, code.LOG_HEADERS);
  const migratedReversed = {};
  code.LOG_HEADERS.forEach((header, index) => {
    migratedReversed[header] = reversed._cells[1][index];
  });
  assert.equal(migratedReversed.official_time_in, '9:00am');
});

test('a column this script does not own is kept, not dropped', () => {
  // This used to drop any column it did not recognise. That is wrong now the
  // Shift Verification app keeps its own columns in this sheet -- an unknown
  // column may hold verifications, appeals or admin sign-off, and the two are
  // indistinguishable from here. Keeping a genuinely retired column leaves a
  // stale column sitting there; dropping a live one destroys someone's work, so
  // the asymmetry decides it.
  const oldHeaders = ['caregiver_name', 'verified_by', 'client_name'];
  const sheet = makeFakeSheet([oldHeaders, ['Barberi, Miku', 'Angelica', 'Kozuka-Ssenyan, Mia']]);

  code.ensureHeaderRow_(sheet, code.LOG_HEADERS);

  const header = local(sheet._cells[0]);
  const migrated = {};
  header.forEach((name, index) => { migrated[name] = sheet._cells[1][index]; });

  assert.equal(migrated.caregiver_name, 'Barberi, Miku');
  assert.equal(migrated.client_name, 'Kozuka-Ssenyan, Mia');
  assert.equal(migrated.verified_by, 'Angelica', 'the foreign column survived');
  assert.ok(header.indexOf('verified_by') >= code.LOG_HEADERS.length,
    'and was appended after the columns this script owns');
});

// ---- Tab naming ----

test('derives each tab name from the record\'s own month', () => {
  // Not from when the tab was created or when the scan ran -- a 12/31 shift
  // belongs to December even if it is scanned in January.
  assert.equal(code.monthKeyOf_('2026-01-05'), '2026-01');
  assert.equal(code.logSheetName_(code.monthKeyOf_('2026-01-05')), '2026 - 01 Log (January)');
  assert.equal(
    code.payrollSheetName_(code.monthKeyOf_('2026-12-31')),
    '2026 - 12 Payroll (December)'
  );
});

// ---- Version handshake ----

test('the script reports a version the extension can check against', () => {
  assert.equal(typeof code.SCRIPT_VERSION, 'number');
  assert.ok(code.SCRIPT_VERSION > 0);
});

test('Code.gs SCRIPT_VERSION matches the extension\'s EXPECTED_SCRIPT_VERSION', () => {
  // These two must be bumped together. If they drift, the extension either
  // rejects a perfectly current deployment or accepts a stale one -- and a
  // stale one silently produces no monthly Log/Payroll tabs at all, which is
  // exactly the failure this handshake exists to make obvious.
  const popupSource = fs.readFileSync(path.join(__dirname, '..', 'extension', 'popup.js'), 'utf8');
  const match = popupSource.match(/EXPECTED_SCRIPT_VERSION\s*=\s*(\d+)/);

  assert.ok(match, 'popup.js should declare EXPECTED_SCRIPT_VERSION');
  assert.equal(Number(match[1]), code.SCRIPT_VERSION);
});

test('doGet reports the version so the live deployment can be checked in a browser', () => {
  const captured = [];
  code.ContentService.createTextOutput = (text) => {
    captured.push(text);
    return { setMimeType: () => 'output' };
  };

  code.doGet();

  const payload = JSON.parse(captured[0]);
  assert.equal(payload.ok, true);
  assert.equal(payload.script_version, code.SCRIPT_VERSION);
  assert.deepEqual(payload.log_headers, local(code.LOG_HEADERS));
});

// ---- Re-scanning: merge, don't clobber ----

test('an observed blank clears the cell -- the sheet mirrors WellSky', () => {
  // If a value was cleared in WellSky, the sheet has to clear it too, or it
  // stops being a faithful copy. Nothing is in unread_fields here, so every
  // blank was genuinely observed.
  const existing = {
    caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia', shift_date: '2026-07-27',
    actual_time_in: '07/27/2026 07:11:25 PM', note: 'an old note', row_key: 'evt-1',
  };
  const incoming = {
    caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia', shift_date: '2026-07-27',
    actual_time_in: '', note: '', row_key: 'evt-1', unread_fields: [],
  };

  const merged = code.mergeRecord_(existing, incoming);

  assert.equal(merged.actual_time_in, '');
  assert.equal(merged.note, '');
});

test('a field the scan could not read keeps its previous value', () => {
  // The Edit Care Log click-through occasionally fails to open. That blank is
  // not an observation about WellSky, so it must not erase a timestamp an
  // earlier scan captured correctly -- the scanner flags exactly which fields
  // it couldn't determine.
  const existing = {
    caregiver_name: 'Barberi, Miku', shift_date: '2026-07-27',
    actual_time_in: '07/27/2026 07:11:25 PM', scheduled_time_in: '07/27/2026 07:00:00 PM',
    actual_time_out: '07/27/2026 09:11:43 PM', scheduled_time_out: '07/27/2026 09:00:00 PM',
    note: 'a real note', row_key: 'evt-1',
  };
  const incoming = {
    caregiver_name: 'Barberi, Miku', shift_date: '2026-07-27',
    actual_time_in: null, scheduled_time_in: null,
    actual_time_out: null, scheduled_time_out: null,
    note: null, row_key: 'evt-1',
    unread_fields: [
      'actual_time_in', 'scheduled_time_in', 'actual_time_out', 'scheduled_time_out', 'note',
    ],
  };

  const merged = code.mergeRecord_(existing, incoming);

  assert.equal(merged.actual_time_in, '07/27/2026 07:11:25 PM');
  assert.equal(merged.scheduled_time_in, '07/27/2026 07:00:00 PM');
  assert.equal(merged.actual_time_out, '07/27/2026 09:11:43 PM');
  assert.equal(merged.scheduled_time_out, '07/27/2026 09:00:00 PM');
  assert.equal(merged.note, 'a real note');
});

test('a field that WAS read overwrites even when it is also listed as unread', () => {
  // Only some of the four can fail in one pass, so a value that did come
  // through must win regardless of what else failed alongside it.
  const merged = code.mergeRecord_(
    { actual_time_in: 'old value', scheduled_time_in: 'old scheduled', row_key: 'k' },
    {
      actual_time_in: '07/27/2026 07:11:25 PM',
      scheduled_time_in: null,
      row_key: 'k',
      unread_fields: ['actual_time_in', 'scheduled_time_in'],
    }
  );

  assert.equal(merged.actual_time_in, '07/27/2026 07:11:25 PM');
  assert.equal(merged.scheduled_time_in, 'old scheduled');
});

test('a real new value does overwrite the old one', () => {
  const existing = {
    caregiver_name: 'Barberi, Miku', shift_date: '2026-07-27',
    status: 'incomplete', duration_minutes: 0, row_key: 'evt-1',
  };
  const incoming = {
    caregiver_name: 'Barberi, Miku', shift_date: '2026-07-27',
    status: 'completed', duration_minutes: 180, row_key: 'evt-1',
  };

  const merged = code.mergeRecord_(existing, incoming);

  // A shift fixed up in WellSky between scans must be reflected.
  assert.equal(merged.status, 'completed');
  assert.equal(merged.duration_minutes, 180);
});

test('a zero is a real value and is not treated as blank', () => {
  const merged = code.mergeRecord_(
    { duration_minutes: 180, row_key: 'k' },
    { duration_minutes: 0, row_key: 'k' }
  );

  // 0 hours is a meaningful payroll value (an incomplete shift), so it has to
  // survive the merge rather than being mistaken for "nothing read".
  assert.equal(merged.duration_minutes, 0);
});

test('sorts by date, then caregiver, then client', () => {
  const sorted = code.sortRecordsForLog_([
    { shift_date: '2026-07-28', caregiver_name: 'Alpha, A', client_name: 'X' },
    { shift_date: '2026-07-27', caregiver_name: 'Zulu, Z', client_name: 'X' },
    { shift_date: '2026-07-27', caregiver_name: 'Alpha, A', client_name: 'B' },
    { shift_date: '2026-07-27', caregiver_name: 'Alpha, A', client_name: 'A' },
  ]);

  assert.deepEqual(
    local(sorted).map((r) => `${r.shift_date} ${r.caregiver_name} ${r.client_name}`),
    [
      '2026-07-27 Alpha, A A',
      '2026-07-27 Alpha, A B',
      '2026-07-27 Zulu, Z X',
      '2026-07-28 Alpha, A X',
    ]
  );
});

test('normalizes a Date object back to the ISO string form', () => {
  // Sheets can hand a date column back as a Date. Without normalising, a
  // re-scan wouldn't recognise its own previously-written rows.
  code.Utilities.formatDate = (date, _tz, _fmt) => date.toISOString().slice(0, 10);

  assert.equal(code.normalizeDateValue_(new Date('2026-07-27T00:00:00Z')), '2026-07-27');
  assert.equal(code.normalizeDateValue_('2026-07-27'), '2026-07-27');
  assert.equal(code.normalizeDateValue_(null), '');
});

test('a caregiver/date pair the scan covered is resynced, other dates are untouched', () => {
  // Mirrors the real workflow: 7/27 and 7/28 were already scanned, and now the
  // same week is rescanned once 7/29 has passed.
  const covered = {};
  const incoming = [
    { caregiver_name: 'A', shift_date: '2026-07-27', row_key: 'evt-a27' },
    { caregiver_name: 'A', shift_date: '2026-07-29', row_key: 'evt-a29' },
  ];
  incoming.forEach((r) => { covered[code.caregiverDateKey_(r)] = true; });

  const existing = [
    { caregiver_name: 'A', shift_date: '2026-07-27', row_key: 'evt-a27' },   // rescanned
    { caregiver_name: 'A', shift_date: '2026-07-27', row_key: 'evt-deleted' }, // gone from WellSky
    { caregiver_name: 'A', shift_date: '2026-07-20', row_key: 'evt-lastweek' }, // different week
    { caregiver_name: 'B', shift_date: '2026-07-27', row_key: 'evt-b27' },    // scrolled out of view
  ];

  const incomingKeys = {};
  incoming.forEach((r) => { incomingKeys[r.row_key] = true; });
  const kept = existing.filter(
    (r) => !incomingKeys[r.row_key] && !covered[code.caregiverDateKey_(r)]
  );

  assert.deepEqual(
    local(kept).map((r) => r.row_key),
    ['evt-lastweek', 'evt-b27'],
    'only rows outside this scan\'s coverage are preserved'
  );
  // evt-deleted was inside coverage but absent from the scan -> dropped, so a
  // shift removed in WellSky does not linger as a ghost row.
});

// ---- Sheets' time/date coercion ----

test('a time Sheets handed back as an 1899 Date is restored to 12-hour form', () => {
  // Sheets reads "2:13pm" as a time, stores it as a fraction of a day, and
  // hands it back as a Date on its own epoch (1899-12-30). Printed raw that
  // became "Sat Dec 30 1899 14:13:00 GMT-0800 (Pacific Standard Time)" in a
  // payroll note.
  code.Utilities.formatDate = (date, _tz, format) => {
    const h24 = date.getUTCHours();
    const minutes = String(date.getUTCMinutes()).padStart(2, '0');
    if (format === 'h:mma') {
      const h12 = ((h24 + 11) % 12) + 1;
      return `${h12}:${minutes}${h24 < 12 ? 'AM' : 'PM'}`;
    }
    return date.toISOString().slice(0, 10);
  };

  assert.equal(code.normalizeTimeValue_(new Date(Date.UTC(1899, 11, 30, 14, 13))), '2:13pm');
  assert.equal(code.normalizeTimeValue_(new Date(Date.UTC(1899, 11, 30, 0, 0))), '12:00am');
  assert.equal(code.normalizeTimeValue_(new Date(Date.UTC(1899, 11, 30, 12, 0))), '12:00pm');
  // Values that are already strings pass straight through, including "-".
  assert.equal(code.normalizeTimeValue_('5:45pm'), '5:45pm');
  assert.equal(code.normalizeTimeValue_('-'), '-');
  assert.equal(code.normalizeTimeValue_(null), '');
});

test("a clock punch's redundant date is dropped, a differing one kept", () => {
  // shift_date already says which day it was, so repeating it in every clock
  // punch is noise. A DIFFERENT date is not noise -- it is how an overnight
  // shift's clock-out stays visibly on the next day.
  assert.equal(code.stripRedundantDatePrefix_('07/27/2026 07:11:25 PM', '2026-07-27'), '07:11:25 PM');
  assert.equal(
    code.stripRedundantDatePrefix_('07/28/2026 06:00:00 AM', '2026-07-27'),
    '07/28/2026 06:00:00 AM',
    'a next-day clock-out keeps its date'
  );
  // Single-digit month/day, as a hand-edited cell might carry.
  assert.equal(code.stripRedundantDatePrefix_('7/5/2026 9:00:00 AM', '2026-07-05'), '9:00:00 AM');
  // Nothing to strip, or nothing to compare against -- passed through untouched
  // rather than guessed at.
  assert.equal(code.stripRedundantDatePrefix_('only had actual hours', '2026-07-27'), 'only had actual hours');
  assert.equal(code.stripRedundantDatePrefix_('-', '2026-07-27'), '-');
  assert.equal(code.stripRedundantDatePrefix_('07/27/2026 07:11:25 PM', ''), '07/27/2026 07:11:25 PM');
});

test("Sheets' 1899 epoch never reaches a clock-punch cell", () => {
  // A clock punch written before those columns were forced to plain text may
  // come back as a Date. If it has no real date it sits on Sheets' own time
  // epoch, 1899-12-30 -- bookkeeping, not an observation, so it must not appear.
  code.Utilities.formatDate = (date, _tz, format) => {
    if (format !== 'MM/dd/yyyy hh:mm:ss a') return date.toISOString().slice(0, 10);
    const h24 = date.getUTCHours();
    const h12 = String(((h24 + 11) % 12) + 1).padStart(2, '0');
    const mm = String(date.getUTCMinutes()).padStart(2, '0');
    const ss = String(date.getUTCSeconds()).padStart(2, '0');
    const d = `${String(date.getUTCMonth() + 1).padStart(2, '0')}/${String(date.getUTCDate()).padStart(2, '0')}/${date.getUTCFullYear()}`;
    return `${d} ${h12}:${mm}:${ss} ${h24 < 12 ? 'AM' : 'PM'}`;
  };

  assert.equal(
    code.normalizeClockPunchValue_(new Date(Date.UTC(1899, 11, 30, 19, 11, 25)), '2026-07-27'),
    '07:11:25 PM'
  );
  // A Date carrying the shift's own date loses it as redundant...
  assert.equal(
    code.normalizeClockPunchValue_(new Date(Date.UTC(2026, 6, 27, 19, 11, 25)), '2026-07-27'),
    '07:11:25 PM'
  );
  // ...but an overnight clock-out on the next day keeps it.
  assert.equal(
    code.normalizeClockPunchValue_(new Date(Date.UTC(2026, 6, 28, 6, 0, 0)), '2026-07-27'),
    '07/28/2026 06:00:00 AM'
  );
  assert.equal(code.normalizeClockPunchValue_(null, '2026-07-27'), '');
  assert.equal(code.normalizeClockPunchValue_('-', '2026-07-27'), '-');
});

test('formats a note date as mm/dd/yyyy', () => {
  assert.equal(code.formatMmDdYyyy_('2026-07-29'), '07/29/2026');
  assert.equal(code.formatMmDdYyyy_('2026-01-05'), '01/05/2026');
  // Anything unexpected is passed through rather than mangled into nonsense.
  assert.equal(code.formatMmDdYyyy_('not a date'), 'not a date');
});

test('every column Sheets would reinterpret is written as plain text', () => {
  // If a time or date column is left in Sheets' default format, the value gets
  // coerced on write and comes back as a Date -- so each of these has to be in
  // TEXT_COLUMNS, and each has to be a real column name.
  ['shift_date', 'official_time_in', 'official_time_out', 'actual_time_in', 'scheduled_time_in',
    'actual_time_out', 'scheduled_time_out'].forEach((name) => {
    assert.ok(local(code.TEXT_COLUMNS).indexOf(name) !== -1, `${name} should be plain text`);
  });
  local(code.TEXT_COLUMNS).forEach((name) => {
    assert.ok(local(code.LOG_HEADERS).indexOf(name) !== -1, `${name} should be a real column`);
  });
});

test('builds the note in the requested two-line shape', () => {
  const records = [
    {
      caregiver_name: 'Antonio, Imee', client_name: 'Leiker, Myles', shift_date: '2026-07-29',
      official_time_in: '12:00pm', official_time_out: '5:45pm',
      duration_minutes: 345, label_duration_minutes: 345, status: 'completed',
    },
  ];

  const cell = code.aggregateByCaregiverAndDate_(records)['Antonio, Imee']['2026-07-29'];

  assert.equal(local(cell.noteLines)[0], '07/29/2026 (Leiker, Myles)\n12:00pm - 5:45pm = 5h45m');
});

// ---- Human-readable tab names ----

test('names tabs to sort chronologically but still read clearly', () => {
  assert.equal(code.logSheetName_('2026-07'), '2026 - 07 Log (July)');
  assert.equal(code.payrollSheetName_('2026-07'), '2026 - 07 Payroll (July)');
  assert.equal(code.logSheetName_('2026-01'), '2026 - 01 Log (January)');
  assert.equal(code.logSheetName_('2026-12'), '2026 - 12 Log (December)');
});

test('tab names sort in true chronological order as plain strings', () => {
  // The whole reason for leading with the zero-padded year and month: a
  // month-name-first scheme sorted April before January.
  const names = ['2026-01', '2026-02', '2026-09', '2026-10', '2026-12', '2027-01']
    .map(code.logSheetName_);

  assert.deepEqual(local(names).slice().sort(), local(names));
});

test('a malformed month key still yields a usable tab name', () => {
  assert.equal(code.logSheetName_('nonsense'), 'nonsense Log');
  assert.equal(code.logSheetName_('2026-13'), '2026 - 13 Log');
});

test('a malformed month key falls back to itself rather than "undefined 2026"', () => {
  assert.equal(code.monthLabelOf_('nonsense'), 'nonsense');
  assert.equal(code.monthLabelOf_('2026-13'), '2026-13');
});

test('knows every previous tab naming so none is left orphaned', () => {
  // Both earlier schemes have to be recognised, or a tab created under one of
  // them keeps its already-scanned rows while a fresh empty tab appears too.
  assert.deepEqual(local(code.legacyLogSheetNames_('2026-07')), ['2026-07 Log', 'July 2026 Log']);
  assert.deepEqual(
    local(code.legacyPayrollSheetNames_('2026-07')),
    ['2026-07 Payroll', 'July 2026 Payroll']
  );
});

test('renames a legacy tab, but never over an existing current one', () => {
  const current = '2026 - 07 Log (July)';
  const legacyNames = ['2026-07 Log', 'July 2026 Log'];
  const renamed = [];
  const sheets = { 'July 2026 Log': { setName: (n) => renamed.push(n) } };
  code.SpreadsheetApp.getActiveSpreadsheet = () => ({
    getSheetByName: (name) => sheets[name] || null,
  });

  // Adopts whichever older naming is actually present.
  assert.equal(code.renameLegacyTabIfPresent_(legacyNames, current), true);
  assert.deepEqual(local(renamed), [current]);

  // With the current name already present, any legacy tab is left alone --
  // renaming would collide, and guessing which holds the real data risks
  // losing it.
  sheets[current] = { setName: () => { throw new Error('must not rename'); } };
  assert.equal(code.renameLegacyTabIfPresent_(legacyNames, current), false);

  // Nothing to adopt is simply a no-op.
  delete sheets[current];
  delete sheets['July 2026 Log'];
  assert.equal(code.renameLegacyTabIfPresent_(legacyNames, current), false);
});

// ---- Activity notes in the payroll cell ----

test('strips WellSky\'s "Added to shift that..." bookkeeping from a note', () => {
  const raw =
    '(Added to shift that Occurs once on 07/27/2026 from 06:00 AM PDT to 08:00 AM PDT ' +
    'for Samson Pallapati; assigned to caregiver Natalia Williams) 07/14/26: On a vacation ' +
    'with their father, July 22-31 (Added to shift that Occurs once on 07/27/2026 from ' +
    '06:00 AM PDT to 08:00 AM PDT for Samson Pallapati; assigned to caregiver Natalia Williams)';

  // Both copies of the parenthetical go, leaving only the human-written part.
  assert.equal(
    code.cleanActivityNote_(raw),
    '07/14/26: On a vacation with their father, July 22-31'
  );
});

test('treats an empty or placeholder note as no note at all', () => {
  assert.equal(code.cleanActivityNote_(''), '');
  assert.equal(code.cleanActivityNote_('-'), '');
  assert.equal(code.cleanActivityNote_(null), '');
  assert.equal(code.cleanActivityNote_(undefined), '');
  // A note that is nothing BUT the stripped parenthetical leaves nothing behind.
  assert.equal(code.cleanActivityNote_('(Added to shift that Occurs once on 07/27/2026)'), '');
});

test('leaves a note with no bookkeeping parenthetical untouched', () => {
  assert.equal(
    code.cleanActivityNote_('Client cancelled, family out of town'),
    'Client cancelled, family out of town'
  );
});

test('puts the hours first and the activity note last, with a separator', () => {
  const records = [
    {
      caregiver_name: 'Williams, Natalia', client_name: 'Kozuka-Ssenyan, Mia',
      shift_date: '2026-07-27', official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420, status: 'completed',
      note: '07/14/26: On a vacation with their father, July 22-31 (Added to shift that ' +
        'Occurs once on 07/27/2026 for Samson Pallapati; assigned to caregiver Natalia Williams)',
    },
  ];

  const cell = code.aggregateByCaregiverAndDate_(records)['Williams, Natalia']['2026-07-27'];

  assert.equal(
    local(cell.noteLines)[0],
    '07/27/2026 (Kozuka-Ssenyan, Mia)\n' +
      '9:00am - 4:00pm = 7h\n' +
      '-----------------------------\n' +
      'Activity Note: 07/14/26: On a vacation with their father, July 22-31'
  );
});

test('a shift with no note gets no separator line', () => {
  const records = [
    {
      caregiver_name: 'Plain, Pat', client_name: 'Client P', shift_date: '2026-07-27',
      official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420, status: 'completed', note: '',
    },
  ];

  const cell = code.aggregateByCaregiverAndDate_(records)['Plain, Pat']['2026-07-27'];

  assert.equal(local(cell.noteLines)[0], '07/27/2026 (Client P)\n9:00am - 4:00pm = 7h');
});

// ---- Re-scanning a day overwrites it rather than appending ----

// A fuller fake spreadsheet than makeFakeSheet, so upsertLogRows_ can be run
// end to end. Worth the setup: "does re-scanning the same day overwrite or
// duplicate?" is the single most important property of the Log tab, and the
// pure helpers alone can't answer it.
function makeFakeSpreadsheet() {
  const sheets = {};

  function makeSheet(name) {
    const cells = [];
    const backgrounds = {};
    const notes = {};
    const textFormatted = {};

    // Sheets coerces on write: "9/22" in a default-formatted cell becomes a DATE
    // value and reads back as a Date, not the string that went in. Modelling
    // that is the point -- a double storing strings verbatim let a real bug
    // straight through, where the grid's date header was matched by its text
    // and so never matched, and nothing was ever preserved.
    const coerce = (value, key) => {
      if (textFormatted[key]) return value;
      if (typeof value === 'string' && /^\d{1,2}\/\d{1,2}$/.test(value)) {
        const [m, d] = value.split('/').map(Number);
        return new Date(2026, m - 1, d);
      }
      return value;
    };
    const alignments = {};
    const columnWidths = {};
    const stripes = {};
    let maxColumns = 40;
    return {
      _cells: cells,
      getLastRow: () => cells.length,
      getLastColumn: () => Math.max(0, ...cells.map((r) => r.length)),
      getMaxColumns: () => maxColumns,
      insertColumnsAfter: (_after, count) => { maxColumns += count; },
      setFrozenRows: () => {},
      // Real clear() drops borders along with everything else. The double not
      // doing so made the preserved-stripe test pass against code that had
      // stopped recomputing them -- the stripe left over from the previous scan
      // was still sitting in the map.
      clear: () => {
        cells.length = 0;
        Object.keys(stripes).forEach((k) => delete stripes[k]);
      },
      clearContents: () => { cells.length = 0; },
      clearNotes: () => { Object.keys(notes).forEach((k) => delete notes[k]); },
      setName: (n) => { name = n; },
      getRange: (row, col, numRows, numCols) => ({
        getValues: () => {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const src = cells[row - 1 + r] || [];
            const line = [];
            for (let c = 0; c < numCols; c++) line.push(src[col - 1 + c] ?? '');
            out.push(line);
          }
          return out;
        },
        // Sheets hands these back as grids alongside the values; the grid
        // rebuild reads them to carry unscanned days over untouched.
        getNotes: () => {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const line = [];
            for (let c = 0; c < numCols; c++) line.push(notes[`${row + r},${col + c}`] ?? '');
            out.push(line);
          }
          return out;
        },
        getBackgrounds: () => {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const line = [];
            for (let c = 0; c < numCols; c++) line.push(backgrounds[`${row + r},${col + c}`] ?? '#ffffff');
            out.push(line);
          }
          return out;
        },
        setValues: (values) => {
          values.forEach((line, r) => {
            const target = row - 1 + r;
            while (cells.length <= target) cells.push([]);
            line.forEach((v, c) => {
              cells[target][col - 1 + c] = coerce(v, `${row + r},${col + c}`);
            });
          });
          return { setFontWeight: () => ({}) };
        },
        setNumberFormat: (format) => {
          if (format === '@') {
            for (let r = 0; r < numRows; r++) {
              for (let c = 0; c < numCols; c++) textFormatted[`${row + r},${col + c}`] = true;
            }
          }
          return {};
        },
        setNotes: (rows) => {
          rows.forEach((line, r) => {
            line.forEach((note, c) => { notes[`${row + r},${col + c}`] = note; });
          });
          return {};
        },
        // Recorded per cell rather than discarded, so the payroll tab's
        // formatting is testable at all -- backgrounds and alignment ARE the
        // deliverable there (the legend colors are how a reader tells a missed
        // clock-in from a completed shift), and until now nothing checked them.
        setBackgrounds: (rows) => {
          rows.forEach((line, r) => {
            line.forEach((color, c) => { backgrounds[`${row + r},${col + c}`] = color; });
          });
          return {};
        },
        setHorizontalAlignment: (value) => {
          for (let r = 0; r < numRows; r++) {
            for (let c = 0; c < numCols; c++) alignments[`${row + r},${col + c}`] = value;
          }
          return {};
        },
        sort: () => ({}),
      }),
      setColumnWidth: (column, width) => { columnWidths[column] = width; },
      // Borders are applied through a RangeList of A1 refs. Sheets gives no way
      // to read a border back, so the double records them for the tests to see.
      getRangeList: (a1List) => ({
        setBorder: (top, left, bottom, right, vertical, horizontal, color) => {
          a1List.forEach((ref) => { stripes[ref] = { bottom: Boolean(bottom), color }; });
          return {};
        },
      }),
      _stripeAt: (a1) => stripes[a1],
      _stripeCount: () => Object.keys(stripes).length,
      setFrozenColumns: () => {},
      _backgroundAt: (r, c) => backgrounds[`${r},${c}`],
      _noteAt: (r, c) => notes[`${r},${c}`],
      _setCell: (r, c, value) => { while (cells.length < r) cells.push([]); cells[r - 1][c - 1] = value; },
      _setNote: (r, c, note) => { notes[`${r},${c}`] = note; },
      _alignmentAt: (r, c) => alignments[`${r},${c}`],
      _widthOf: (c) => columnWidths[c],
    };
  }

  code.SpreadsheetApp.getActiveSpreadsheet = () => ({
    getSheetByName: (n) => sheets[n] || null,
    insertSheet: (n) => { sheets[n] = makeSheet(n); return sheets[n]; },
  });
  code.Utilities.formatDate = (d) => d.toISOString().slice(0, 10);

  return {
    rowsOf(sheetName) {
      const sheet = sheets[sheetName];
      if (!sheet) return [];
      return sheet._cells.slice(1).map((row) => {
        const record = {};
        local(code.LOG_HEADERS).forEach((h, i) => { record[h] = row[i]; });
        return record;
      });
    },
    sheetNamed(sheetName) {
      return sheets[sheetName] || null;
    },
  };
}

function logRecord(overrides) {
  const base = {};
  local(code.LOG_HEADERS).forEach((h) => { base[h] = ''; });
  base.status = 'completed';
  base.unread_fields = [];
  return Object.assign(base, overrides);
}

test('re-scanning the same day overwrites its rows instead of adding more', () => {
  const ss = makeFakeSpreadsheet();
  const tab = code.logSheetName_('2026-07');

  const firstScan = [
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia', shift_date: '2026-07-27',
      official_time_in: '9:00am', official_time_out: '4:00pm', duration_minutes: 420,
      event_id: '846292420', row_key: '846292420', scanned_at: 'run1',
    }),
    logRecord({
      caregiver_name: 'Abaigar, Kit', client_name: '-', shift_date: '2026-07-27',
      status: 'no_shift', row_key: 'no-shift:Abaigar, Kit:2026-07-27', scanned_at: 'run1',
    }),
  ];
  code.upsertLogRows_('2026-07', firstScan);
  assert.equal(ss.rowsOf(tab).length, 2);

  // Same day again, with the shift's hours corrected in WellSky in between.
  const reScan = [
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia', shift_date: '2026-07-27',
      official_time_in: '9:00am', official_time_out: '5:00pm', duration_minutes: 480,
      event_id: '846292420', row_key: '846292420', scanned_at: 'run2',
    }),
    logRecord({
      caregiver_name: 'Abaigar, Kit', client_name: '-', shift_date: '2026-07-27',
      status: 'no_shift', row_key: 'no-shift:Abaigar, Kit:2026-07-27', scanned_at: 'run2',
    }),
  ];
  code.upsertLogRows_('2026-07', reScan);

  const rows = ss.rowsOf(tab);
  assert.equal(rows.length, 2, 'still two rows -- updated in place, not appended');
  const shift = rows.find((r) => r.caregiver_name === 'Barberi, Miku');
  assert.equal(shift.duration_minutes, 480, 'the corrected hours replaced the old ones');
  assert.equal(shift.scanned_at, 'run2');
});

test('scanning a different day leaves the already-scanned day intact', () => {
  const ss = makeFakeSpreadsheet();
  const tab = code.logSheetName_('2026-07');

  code.upsertLogRows_('2026-07', [
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Client A', shift_date: '2026-07-27',
      duration_minutes: 420, event_id: 'a', row_key: 'a',
    }),
  ]);
  code.upsertLogRows_('2026-07', [
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Client A', shift_date: '2026-07-28',
      duration_minutes: 300, event_id: 'b', row_key: 'b',
    }),
  ]);

  const rows = ss.rowsOf(tab);
  assert.equal(rows.length, 2, 'the new day was added, the old one kept');
  assert.deepEqual(rows.map((r) => r.shift_date).sort(), ['2026-07-27', '2026-07-28']);
});

test('a shift deleted in WellSky is dropped on the next scan of that day', () => {
  const ss = makeFakeSpreadsheet();
  const tab = code.logSheetName_('2026-07');

  code.upsertLogRows_('2026-07', [
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Still There', shift_date: '2026-07-27',
      event_id: 'keep', row_key: 'keep',
    }),
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Since Deleted', shift_date: '2026-07-27',
      event_id: 'gone', row_key: 'gone',
    }),
  ]);
  assert.equal(ss.rowsOf(tab).length, 2);

  // Second scan of the same day reports only one of them.
  code.upsertLogRows_('2026-07', [
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Still There', shift_date: '2026-07-27',
      event_id: 'keep', row_key: 'keep',
    }),
  ]);

  const rows = ss.rowsOf(tab);
  assert.equal(rows.length, 1, 'the vanished shift left no ghost row');
  assert.equal(rows[0].client_name, 'Still There');
});

// ---- Payroll tab formatting ----

// Builds a July payroll tab from one scanned shift and hands back the sheet.
// July 2026 starts on a Wednesday, so the first Sat/Sun boundary -- and with it
// the first spacer column -- falls between the 4th and the 5th.
function buildJulyPayroll() {
  const ss = makeFakeSpreadsheet();
  code.upsertLogRows_('2026-07', [
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia',
      shift_date: '2026-07-01', official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420,
      event_id: 'fmt-1', row_key: 'fmt-1',
    }),
  ]);
  code.rebuildPayrollSheet_('2026-07');
  return ss.sheetNamed(code.payrollSheetName_('2026-07'));
}

test('date columns are 45 wide and the week spacers 20', () => {
  const sheet = buildJulyPayroll();

  // Column 1 is the caregiver name, so 2 is July 1st.
  assert.equal(sheet._widthOf(2), 45, 'a date column');
  assert.equal(sheet._widthOf(5), 45, 'July 4th, the last column before the spacer');
  assert.equal(sheet._widthOf(6), 20, 'the Sat/Sun spacer');
  assert.equal(sheet._widthOf(7), 45, 'July 5th, straight after the spacer');
  // The caregiver column is left at its default -- names need room the date
  // columns do not.
  assert.equal(sheet._widthOf(1), undefined);
});

test('both header rows are green, and the spacer stays grey through them', () => {
  const sheet = buildJulyPayroll();

  assert.equal(sheet._backgroundAt(1, 1), '#93c47d', 'the "Caregiver" corner');
  assert.equal(sheet._backgroundAt(1, 2), '#93c47d', 'the date row');
  assert.equal(sheet._backgroundAt(2, 2), '#93c47d', 'the weekday row');
  // A divider that only starts below the headers would break each week into two
  // visually unrelated pieces.
  assert.equal(sheet._backgroundAt(1, 6), '#d9d9d9');
  assert.equal(sheet._backgroundAt(2, 6), '#d9d9d9');
});

test('the header green is not the same green as a completed shift', () => {
  // If they matched, every header would read as a green data cell -- the legend
  // colors are the whole point of the tab, so they have to stay unambiguous.
  assert.notEqual(code.HEADER_COLOR, code.STATUS_COLORS.completed);
});

test('dates, weekdays and hours are centered; caregiver names are not', () => {
  const sheet = buildJulyPayroll();

  assert.equal(sheet._alignmentAt(1, 2), 'center', 'the date');
  assert.equal(sheet._alignmentAt(2, 2), 'center', 'the weekday');
  assert.equal(sheet._alignmentAt(3, 2), 'center', 'the hours cell');
  assert.equal(sheet._alignmentAt(1, 1), undefined, 'the "Caregiver" header');
  assert.equal(sheet._alignmentAt(3, 1), undefined, 'the caregiver name');
});

test('an empty month still gets its column widths and header colors', () => {
  // The tab is built for the whole month upfront, so a month with nothing
  // scanned yet takes the early return -- which must not skip the formatting.
  const ss = makeFakeSpreadsheet();
  code.rebuildPayrollSheet_('2026-08');
  const sheet = ss.sheetNamed(code.payrollSheetName_('2026-08'));

  assert.equal(sheet._widthOf(2), 45);
  assert.equal(sheet._backgroundAt(1, 2), '#93c47d');
  assert.equal(sheet._alignmentAt(1, 2), 'center');
});

test('the hours cell keeps its status color under the new formatting', () => {
  // Centering and the header green must not have displaced what the body
  // backgrounds mean: a completed shift is still green, per the WellSky legend.
  const sheet = buildJulyPayroll();
  assert.equal(sheet._backgroundAt(3, 2), code.STATUS_COLORS.completed);
});

// ---- Client Hours: the same grid pivoted onto clients ----

test('sibling care counts once for the caregiver but in full for each sibling', () => {
  // The reason the two tabs exist separately. One caregiver, two siblings, the
  // exact same 1-4pm: the caregiver worked three hours, and EACH child received
  // three hours of care. Payroll must not double-pay; Client Hours must not
  // halve what either child got.
  const records = [
    {
      caregiver_name: 'Solo, Sam', client_name: 'Sibling, One', shift_date: '2026-07-27',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
    },
    {
      caregiver_name: 'Solo, Sam', client_name: 'Sibling, Two', shift_date: '2026-07-27',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
    },
  ];

  const byCaregiver = code.aggregateByCaregiverAndDate_(records);
  assert.equal(
    byCaregiver['Solo, Sam']['2026-07-27'].totalMinutes, 180,
    'the caregiver worked three hours, not six'
  );

  const byClient = code.aggregateByClientAndDate_(records);
  assert.equal(byClient['Sibling, One']['2026-07-27'].totalMinutes, 180);
  assert.equal(byClient['Sibling, Two']['2026-07-27'].totalMinutes, 180);
});

test('a client with two caregivers in a day sums both visits', () => {
  // The mirror of a caregiver with two clients: a morning and an afternoon
  // caregiver on one child is six hours of care, and both appear in the note.
  const records = [
    {
      caregiver_name: 'Morning, Mo', client_name: 'Shared, Sky', shift_date: '2026-07-27',
      official_time_in: '9:00am', official_time_out: '12:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
    },
    {
      caregiver_name: 'Afternoon, Ana', client_name: 'Shared, Sky', shift_date: '2026-07-27',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
    },
  ];

  const cell = code.aggregateByClientAndDate_(records)['Shared, Sky']['2026-07-27'];

  assert.equal(cell.totalMinutes, 360);
  assert.equal(code.cellValueFor_('completed', cell.totalMinutes, true), 6);
  assert.equal(local(cell.noteLines).length, 2);
});

test("the client note names the caregiver, not the client's own name", () => {
  // Naming the row's own subject would just repeat the row label.
  const records = [
    {
      caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia',
      shift_date: '2026-07-27', official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420, status: 'completed',
      note: 'Client cancelled, family out of town',
    },
  ];

  const cell = code.aggregateByClientAndDate_(records)['Kozuka-Ssenyan, Mia']['2026-07-27'];

  assert.equal(
    local(cell.noteLines)[0],
    '07/27/2026 (Barberi, Miku)\n' +
      '9:00am - 4:00pm = 7h\n' +
      '-----------------------------\n' +
      'Activity Note: Client cancelled, family out of town'
  );
});

test('idle-caregiver placeholder rows never become a phantom "-" client', () => {
  // The Log carries a row per caregiver per past date, with client_name "-" for
  // the ones who did not work. Pivoted naively those all collapse into a client
  // called "-" spanning the whole month.
  const records = [
    {
      caregiver_name: 'Idle, Ida', client_name: '-', shift_date: '2026-07-27',
      official_time_in: '-', official_time_out: '-', status: 'no_shift',
      duration_minutes: null, label_duration_minutes: null,
    },
    {
      caregiver_name: 'Busy, Bea', client_name: 'Real, Rae', shift_date: '2026-07-27',
      official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420, status: 'completed',
    },
  ];

  const byClient = code.aggregateByClientAndDate_(records);

  assert.deepEqual(Object.keys(byClient), ['Real, Rae']);
});

test('an incomplete visit reads 0 in the client grid too', () => {
  const records = [
    {
      caregiver_name: 'Missed, Mel', client_name: 'Waiting, Wren', shift_date: '2026-07-27',
      official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 0, label_duration_minutes: 420, status: 'incomplete',
    },
  ];

  const cell = code.aggregateByClientAndDate_(records)['Waiting, Wren']['2026-07-27'];

  assert.equal(code.cellValueFor_('incomplete', cell.totalMinutes, cell.hasRealShift), 0);
  // The scheduled span still shows in the note, so the office can see what was
  // supposed to happen while the total stays zero.
  assert.match(local(cell.noteLines)[0], /9:00am - 4:00pm = 7h/);
});

test('the Client Hours tab is named alongside the others', () => {
  assert.equal(code.clientHoursSheetName_('2026-07'), '2026 - 07 Client Hours (July)');
  assert.equal(code.clientHoursSheetName_('2026-12'), '2026 - 12 Client Hours (December)');
});

test('the client grid gets the same layout as the payroll grid', () => {
  const ss = makeFakeSpreadsheet();
  code.upsertLogRows_('2026-07', [
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia',
      shift_date: '2026-07-01', official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420,
      event_id: 'ch-1', row_key: 'ch-1',
    }),
  ]);
  code.rebuildClientHoursSheet_('2026-07');
  const sheet = ss.sheetNamed(code.clientHoursSheetName_('2026-07'));

  assert.equal(sheet._cells[0][0], 'Client', 'the corner names the axis');
  assert.equal(sheet._cells[0][1], '7/1');
  assert.equal(sheet._cells[1][1], 'Wed');
  assert.equal(sheet._cells[2][0], 'Kozuka-Ssenyan, Mia', 'clients down the left');
  assert.equal(sheet._cells[2][1], 7);
  // Same formatting as Payroll -- 45px dates, 20px spacer, green headers, centered.
  assert.equal(sheet._widthOf(2), 45);
  assert.equal(sheet._widthOf(6), 20);
  assert.equal(sheet._backgroundAt(1, 2), '#93c47d');
  assert.equal(sheet._alignmentAt(3, 2), 'center');
  assert.equal(sheet._backgroundAt(3, 2), code.STATUS_COLORS.completed);
});

test('a scan rebuilds both grid tabs, not just payroll', () => {
  const ss = makeFakeSpreadsheet();
  code.doPost({
    postData: {
      contents: JSON.stringify([
        logRecord({
          caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia',
          shift_date: '2026-07-01', official_time_in: '9:00am', official_time_out: '4:00pm',
          duration_minutes: 420, label_duration_minutes: 420,
          event_id: 'both-1', row_key: 'both-1',
        }),
      ]),
    },
  });

  assert.ok(ss.sheetNamed(code.payrollSheetName_('2026-07')), 'payroll tab exists');
  assert.ok(ss.sheetNamed(code.clientHoursSheetName_('2026-07')), 'client hours tab exists');
});

test("WellSky's own \"Activity Note:\" label is not doubled by ours", () => {
  // Seen for real: "Activity Note: Activity Note: 07/18/26: No Shift as per Mom".
  // WellSky's note text carries its own label and the cell adds one when it
  // assembles the block, so the source's has to go.
  assert.equal(
    code.cleanActivityNote_('Activity Note: 07/18/26: No Shift as per Mom'),
    '07/18/26: No Shift as per Mom'
  );
  // Casing and spacing vary in real data; the label is stripped either way.
  assert.equal(code.cleanActivityNote_('activity note:  Called out sick'), 'Called out sick');
  assert.equal(code.cleanActivityNote_('ACTIVITY NOTE:Called out sick'), 'Called out sick');
  assert.equal(code.cleanActivityNote_('Activity Notes: Called out sick'), 'Called out sick');
  // Arriving more than once still leaves none behind.
  assert.equal(
    code.cleanActivityNote_('Activity Note: Activity Note: Called out sick'),
    'Called out sick'
  );
});

test('the label is stripped even when the boilerplate comes first', () => {
  // WellSky sometimes puts the parenthetical ahead of the label, so anchoring to
  // the start of the string only works once the parenthetical is gone.
  assert.equal(
    code.cleanActivityNote_(
      '(Added to shift that Occurs once on 07/18/2026 for Elias C.) Activity Note: No Shift as per Mom'
    ),
    'No Shift as per Mom'
  );
});

test('a note that merely mentions activity notes is left alone', () => {
  // Only a LEADING label is a duplicate of ours. Stripping the phrase anywhere
  // would edit what a human actually wrote.
  assert.equal(
    code.cleanActivityNote_('Mom asked us to check the activity note: it was wrong'),
    'Mom asked us to check the activity note: it was wrong'
  );
});

test('the assembled block carries exactly one label', () => {
  const records = [
    {
      caregiver_name: 'Labeled, Lee', client_name: 'Elias C.', shift_date: '2026-07-18',
      official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420, status: 'cancelled_by_client',
      note: 'Activity Note: 07/18/26: No Shift as per Mom',
    },
  ];

  const block = local(
    code.aggregateByCaregiverAndDate_(records)['Labeled, Lee']['2026-07-18'].noteLines
  )[0];

  assert.match(block, /Activity Note: 07\/18\/26: No Shift as per Mom/);
  assert.equal(block.match(/Activity Note:/g).length, 1, 'exactly one label');
});

test('the label is stripped even with junk in front of it', () => {
  // The ^ anchor fails silently if anything precedes the label -- a dash, a
  // bullet, or a fragment the parenthetical strip left behind -- and the result
  // looks identical to the fix not being deployed at all.
  assert.equal(
    code.cleanActivityNote_('- Activity Note: 07/30/26: care not needed'),
    '07/30/26: care not needed'
  );
  assert.equal(
    code.cleanActivityNote_('• Activity Note: care not needed'),
    'care not needed'
  );
  assert.equal(
    code.cleanActivityNote_(': Activity Note: care not needed'),
    'care not needed'
  );
  // A non-breaking space inside the label, as HTML often carries.
  assert.equal(
    code.cleanActivityNote_('Activity Note: care not needed'),
    'care not needed'
  );
});

test('doGet reports a build marker so a Sheet-only fix can be verified', () => {
  // SCRIPT_VERSION deliberately does not move for a fix the extension does not
  // depend on -- bumping it would force an extension update for nothing. That
  // left "did my re-deploy actually take?" unanswerable, which is how a deployed
  // fix and a forgotten one came to look identical. The build marker answers it.
  const captured = [];
  code.ContentService.createTextOutput = (text) => {
    captured.push(text);
    return { setMimeType: () => 'output' };
  };

  code.doGet();

  const payload = JSON.parse(captured[0]);
  assert.ok(payload.build, 'doGet carries a build marker');
  assert.equal(payload.build, code.CODE_GS_BUILD);
});

test('doPost reports the build marker too', () => {
  const captured = [];
  makeFakeSpreadsheet();
  code.ContentService.createTextOutput = (text) => {
    captured.push(text);
    return { setMimeType: () => 'output' };
  };

  code.doPost({ postData: { contents: JSON.stringify([]) } });

  assert.equal(JSON.parse(captured[0]).build, code.CODE_GS_BUILD);
});

test('a day mixing cancellations with real work shows the hours, in green', () => {
  // The reported case, end to end: 6:00-8:00a Pallapati Samson and Pallapati
  // Aaron both cancelled by the client, plus a completed 1:00-4:00p Wang
  // Jackson. The cell was reading blue with no hours; it must read 3, green.
  const records = [
    {
      caregiver_name: 'Mixed, Day', client_name: 'Pallapati, Samson', shift_date: '2026-07-30',
      official_time_in: '6:00am', official_time_out: '8:00am',
      duration_minutes: 120, label_duration_minutes: 120, status: 'cancelled_by_client',
    },
    {
      caregiver_name: 'Mixed, Day', client_name: 'Pallapati, Aaron', shift_date: '2026-07-30',
      official_time_in: '6:00am', official_time_out: '8:00am',
      duration_minutes: 120, label_duration_minutes: 120, status: 'cancelled_by_client',
    },
    {
      caregiver_name: 'Mixed, Day', client_name: 'Wang, Jackson', shift_date: '2026-07-30',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
    },
  ];

  const cell = code.aggregateByCaregiverAndDate_(records)['Mixed, Day']['2026-07-30'];
  const status = code.mostUrgentStatus_(local(cell.statuses));

  assert.equal(cell.totalMinutes, 180, 'only the worked shift adds hours');
  assert.equal(code.cellValueFor_(status, cell.totalMinutes, cell.hasRealShift), 3);
  assert.equal(status, 'completed');
  assert.equal(code.STATUS_COLORS[status], '#b7e1cd', 'green, not the cancelled blue');
  // All three visits still appear in the hover note, cancellations included.
  assert.equal(local(cell.noteLines).length, 3);
});

test('a day of nothing but cancellations still reads 0, in its own color', () => {
  // The other half: with no real work, the cancellation is what the day was,
  // and the cell must not suddenly claim the cancelled hours.
  const records = [
    {
      caregiver_name: 'AllOff, Ali', client_name: 'Client C', shift_date: '2026-07-30',
      official_time_in: '6:00am', official_time_out: '8:00am',
      duration_minutes: 120, label_duration_minutes: 120, status: 'cancelled_by_client',
    },
  ];

  const cell = code.aggregateByCaregiverAndDate_(records)['AllOff, Ali']['2026-07-30'];
  const status = code.mostUrgentStatus_(local(cell.statuses));

  assert.equal(cell.totalMinutes, 0);
  assert.equal(code.cellValueFor_(status, cell.totalMinutes, cell.hasRealShift), 0);
  assert.equal(status, 'cancelled_by_client');
  // The scheduled span still shows in the note so the office can see what was
  // meant to happen.
  assert.match(local(cell.noteLines)[0], /6:00am - 8:00am = 2h/);
});

test('an unresolved shift still colors a day that also has real hours', () => {
  // Hours showing must not cost the day its warning: a missed clock-in alongside
  // a completed shift still turns the cell red, it just no longer erases the
  // hours that were worked.
  const records = [
    {
      caregiver_name: 'Both, Bo', client_name: 'Client A', shift_date: '2026-07-30',
      official_time_in: '6:00am', official_time_out: '8:00am',
      duration_minutes: 0, label_duration_minutes: 120, status: 'incomplete',
    },
    {
      caregiver_name: 'Both, Bo', client_name: 'Client B', shift_date: '2026-07-30',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
    },
  ];

  const cell = code.aggregateByCaregiverAndDate_(records)['Both, Bo']['2026-07-30'];
  const status = code.mostUrgentStatus_(local(cell.statuses));

  assert.equal(status, 'incomplete', 'the day still needs following up');
  assert.equal(code.STATUS_COLORS[status], '#f4c7c3', 'still red');
  assert.equal(code.cellValueFor_(status, cell.totalMinutes, cell.hasRealShift), 3);
});

// ---- A scan must not disturb days it did not read ----

function scanDay(dateIso, eventId) {
  return logRecord({
    caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia',
    shift_date: dateIso, official_time_in: '9:00am', official_time_out: '4:00pm',
    duration_minutes: 420, label_duration_minutes: 420,
    event_id: eventId, row_key: eventId,
  });
}

function postScan(records) {
  code.doPost({ postData: { contents: JSON.stringify(records) } });
}

test("a one-day scan leaves the rest of the month's grid completely alone", () => {
  // The reported incident, reproduced: a full week is scanned, Angelica corrects
  // the 22nd by hand in the Payroll grid and leaves a note, then a ONE-DAY scan
  // of the 28th is run. Her work is on a day that scan never touched and must
  // still be there afterwards. Before this, the grid was redrawn for the whole
  // month on every scan and a week of corrections went with it.
  const ss = makeFakeSpreadsheet();
  postScan(['21', '22', '23', '24', '25', '26', '27'].map((d) => scanDay(`2026-09-${d}`, `evt-${d}`)));

  const pay = ss.sheetNamed(code.payrollSheetName_('2026-09'));
  const col22 = local(pay._cells[0]).indexOf('9/22') + 1; // 1-based
  assert.ok(col22 > 1, 'found the 9/22 column');
  assert.equal(pay._cells[2][col22 - 1], 7, 'the scan wrote its own value first');

  pay._setCell(3, col22, 8.5);
  pay._setNote(3, col22, 'Angelica: confirmed with parent, 9-6:30');

  postScan([scanDay('2026-09-28', 'evt-28')]);

  const col22After = local(pay._cells[0]).indexOf('9/22') + 1;
  assert.equal(pay._cells[2][col22After - 1], 8.5, 'her hours survived');
  assert.equal(pay._noteAt(3, col22After), 'Angelica: confirmed with parent, 9-6:30', 'her note survived');
});

test('the scanned day itself is still refreshed', () => {
  // Preservation must not become "never update anything" -- the day actually
  // scanned has to take the new value, or a re-scan would be pointless.
  const ss = makeFakeSpreadsheet();
  postScan([scanDay('2026-09-22', 'evt-22')]);

  const pay = ss.sheetNamed(code.payrollSheetName_('2026-09'));
  const col22 = local(pay._cells[0]).indexOf('9/22') + 1;
  pay._setCell(3, col22, 99);

  // Same day scanned again -- WellSky is authoritative for a day it just read.
  postScan([scanDay('2026-09-22', 'evt-22')]);

  assert.equal(pay._cells[2][local(pay._cells[0]).indexOf('9/22')], 7, 'the scanned day is rewritten');
});

test('the Client Hours grid is protected the same way', () => {
  const ss = makeFakeSpreadsheet();
  postScan([scanDay('2026-09-22', 'evt-22')]);

  const hours = ss.sheetNamed(code.clientHoursSheetName_('2026-09'));
  const col22 = local(hours._cells[0]).indexOf('9/22') + 1;
  hours._setCell(3, col22, 8.5);

  postScan([scanDay('2026-09-28', 'evt-28')]);

  assert.equal(hours._cells[2][local(hours._cells[0]).indexOf('9/22')], 8.5);
});

test('a brand new month still builds its whole grid', () => {
  // Nothing to preserve on a first scan; the rest of the month must still lay
  // out, or an untouched date would have no column.
  const ss = makeFakeSpreadsheet();
  postScan([scanDay('2026-09-22', 'evt-22')]);

  const pay = ss.sheetNamed(code.payrollSheetName_('2026-09'));
  assert.ok(local(pay._cells[0]).indexOf('9/1') > 0, 'the 1st has a column');
  assert.ok(local(pay._cells[0]).indexOf('9/30') > 0, 'so does the 30th');
});

test('a new caregiver shifts the rows without mispairing anyone else', () => {
  // Preserved cells are keyed by NAME and date, not by row position -- a new
  // hire sorting in above someone would otherwise hand that person's row their
  // neighbour's numbers.
  const ss = makeFakeSpreadsheet();
  postScan([scanDay('2026-09-22', 'evt-22')]);

  const pay = ss.sheetNamed(code.payrollSheetName_('2026-09'));
  const col22 = local(pay._cells[0]).indexOf('9/22') + 1;
  pay._setCell(3, col22, 8.5); // Barberi, Miku is the only row

  // "Aaa, Amy" sorts first, pushing Barberi down a row.
  postScan([
    logRecord({
      caregiver_name: 'Aaa, Amy', client_name: 'New Client', shift_date: '2026-09-28',
      official_time_in: '9:00am', official_time_out: '11:00am',
      duration_minutes: 120, label_duration_minutes: 120,
      event_id: 'evt-new', row_key: 'evt-new',
    }),
  ]);

  const names = pay._cells.slice(2).map((r) => r[0]);
  assert.deepEqual(names, ['Aaa, Amy', 'Barberi, Miku'], 'the new hire sorted in above');
  const c = local(pay._cells[0]).indexOf('9/22');
  assert.equal(pay._cells[3][c], 8.5, "Barberi's edit followed her down the sheet");
  assert.notEqual(pay._cells[2][c], 8.5, "and was not left on Amy's row");
});

test('preservation works on a sheet whose header is already stored as dates', () => {
  // The state every existing sheet is in right now: written by a build that let
  // Sheets coerce "9/22" into a date value. Those headers stay dates until the
  // tab is rewritten, so the very first scan after deploying has to cope with
  // them -- otherwise the fix does nothing on exactly the sheets that need it.
  const ss = makeFakeSpreadsheet();
  postScan([scanDay('2026-09-22', 'evt-22')]);

  const pay = ss.sheetNamed(code.payrollSheetName_('2026-09'));
  const col22 = local(pay._cells[0]).indexOf('9/22') + 1;
  pay._setCell(3, col22, 8.5);

  // Put the header back the way an older build left it: real Date objects.
  pay._cells[0].forEach((label, i) => {
    if (typeof label === 'string' && /^\d{1,2}\/\d{1,2}$/.test(label)) {
      const [m, d] = label.split('/').map(Number);
      pay._cells[0][i] = new Date(2026, m - 1, d);
    }
  });

  postScan([scanDay('2026-09-28', 'evt-28')]);

  const col22After = local(pay._cells[0]).indexOf('9/22') + 1;
  assert.ok(col22After > 1, 'the header is rewritten as text on the way out');
  assert.equal(pay._cells[2][col22After - 1], 8.5, 'the edit survived a date-typed header');
});

test('the date header is written as text so it cannot become a date value', () => {
  // The root cause, pinned at the source rather than only patched on read.
  const ss = makeFakeSpreadsheet();
  postScan([scanDay('2026-09-22', 'evt-22')]);

  const pay = ss.sheetNamed(code.payrollSheetName_('2026-09'));
  assert.equal(typeof pay._cells[0][1], 'string', 'header cell stayed a string');
  assert.equal(pay._cells[0][1], '9/1');
});

// ---- Unfinished shifts reach the sheet without claiming hours ----

test('an upcoming shift shows its scheduled hours as a projection', () => {
  // Scanning ahead is only worth doing if the planned hours actually appear.
  // They do -- coloured as scheduled, so the number reads as a forecast.
  const records = [
    {
      caregiver_name: 'Future, Fay', client_name: 'Client F', shift_date: '2026-12-01',
      official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420, status: 'upcoming',
    },
  ];

  const cell = code.aggregateByCaregiverAndDate_(records)['Future, Fay']['2026-12-01'];
  const status = code.mostUrgentStatus_(local(cell.statuses));

  assert.equal(cell.totalMinutes, 420);
  assert.equal(code.cellValueFor_(status, cell.totalMinutes, cell.hasRealShift), 7);
  assert.equal(code.STATUS_COLORS[status], '#4a86c8', 'blue says these are not worked yet');
  assert.match(local(cell.noteLines)[0], /9:00am - 4:00pm = 7h/);
});

test('an in-progress shift projects its full scheduled span', () => {
  const records = [
    {
      caregiver_name: 'Now, Nia', client_name: 'Client N', shift_date: '2026-12-01',
      official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420, status: 'ongoing',
    },
  ];

  const cell = code.aggregateByCaregiverAndDate_(records)['Now, Nia']['2026-12-01'];
  const status = code.mostUrgentStatus_(local(cell.statuses));

  assert.equal(code.cellValueFor_(status, cell.totalMinutes, cell.hasRealShift), 7);
  assert.equal(code.STATUS_COLORS[status], '#fce8b2', 'yellow: happening now');
});

test('an unverified or cancelled day still contributes nothing', () => {
  // The two statuses that must NOT be projected. A missed clock-in happened but
  // nobody has said for how long, and a cancelled visit is not happening at all
  // -- counting either would assert hours no one has confirmed.
  assert.equal(code.contributesHours_('incomplete'), false);
  assert.equal(code.contributesHours_('cancelled_by_client'), false);
  assert.equal(code.contributesHours_('cancelled_by_office'), false);
  assert.equal(code.contributesHours_('cancelled_by_caregiver'), false);
  assert.equal(code.contributesHours_('no_shift'), false);
  // And the two that now are.
  assert.equal(code.contributesHours_('upcoming'), true);
  assert.equal(code.contributesHours_('ongoing'), true);
});

test('a day mixing finished and planned work totals both, coloured as projected', () => {
  // A completed morning plus a scheduled afternoon is seven hours of expected
  // consumption. It must NOT read green: three of those hours are worked and
  // four are a forecast, and the colour is the only thing that can say so.
  const records = [
    {
      caregiver_name: 'Mix, Mo', client_name: 'Client A', shift_date: '2026-12-01',
      official_time_in: '9:00am', official_time_out: '12:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
    },
    {
      caregiver_name: 'Mix, Mo', client_name: 'Client B', shift_date: '2026-12-01',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'upcoming',
    },
  ];

  const cell = code.aggregateByCaregiverAndDate_(records)['Mix, Mo']['2026-12-01'];
  const status = code.mostUrgentStatus_(local(cell.statuses));

  assert.equal(cell.totalMinutes, 360, 'both halves count toward the projection');
  assert.equal(code.cellValueFor_(status, cell.totalMinutes, cell.hasRealShift), 6);
  assert.equal(status, 'upcoming', 'a part-projected day must not read as finished');
  assert.notEqual(code.STATUS_COLORS[status], code.STATUS_COLORS.completed);
});

// ---- Mixed days get a second colour as a stripe ----

test('the second colour on a mixed day is the next most urgent status', () => {
  // A cell background in Sheets is one colour, so a day that is part worked and
  // part projected needs a second channel to say so.
  assert.equal(
    code.secondaryStatusColor_(['completed', 'upcoming']),
    code.STATUS_COLORS.completed,
    'upcoming wins the fill, so completed is the stripe'
  );
  assert.equal(
    code.secondaryStatusColor_(['completed', 'cancelled_by_client']),
    code.STATUS_COLORS.cancelled_by_client,
    'completed wins the fill, cancelled is the stripe'
  );
  // An ordinary single-status day gets no stripe at all.
  assert.equal(code.secondaryStatusColor_(['completed']), null);
  assert.equal(code.secondaryStatusColor_(['completed', 'completed']), null);
  // A status with no colour of its own is skipped rather than striping blank.
  assert.equal(code.secondaryStatusColor_(['no_shift']), null);
});

test('a worked-plus-projected day is striped on the sheet', () => {
  const ss = makeFakeSpreadsheet();
  code.doPost({ postData: { contents: JSON.stringify([
    logRecord({
      caregiver_name: 'Mix, Mo', client_name: 'Client A', shift_date: '2026-09-22',
      official_time_in: '9:00am', official_time_out: '12:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
      event_id: 'm1', row_key: 'm1',
    }),
    logRecord({
      caregiver_name: 'Mix, Mo', client_name: 'Client B', shift_date: '2026-09-22',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'upcoming',
      event_id: 'm2', row_key: 'm2',
    }),
  ]) } });

  const pay = ss.sheetNamed(code.payrollSheetName_('2026-09'));
  const col = local(pay._cells[0]).indexOf('9/22') + 1;
  const a1 = code.columnLetter_(col) + '3';

  assert.equal(pay._cells[2][col - 1], 6, 'both halves still total in the cell');
  assert.equal(pay._backgroundAt(3, col), code.STATUS_COLORS.upcoming, 'fill says projected');
  const stripe = pay._stripeAt(a1);
  assert.ok(stripe, 'the cell carries a stripe');
  assert.equal(stripe.bottom, true, 'along the bottom edge');
  assert.equal(stripe.color, code.STATUS_COLORS.completed, 'in the worked colour');
});

test('an ordinary single-status day is left unstriped', () => {
  // The stripe has to mean something. If every cell had one it would just be
  // another gridline.
  const ss = makeFakeSpreadsheet();
  code.doPost({ postData: { contents: JSON.stringify([
    logRecord({
      caregiver_name: 'Plain, Pat', client_name: 'Client P', shift_date: '2026-09-22',
      official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420, status: 'completed',
      event_id: 'p1', row_key: 'p1',
    }),
  ]) } });

  const pay = ss.sheetNamed(code.payrollSheetName_('2026-09'));
  assert.equal(pay._stripeCount(), 0);
});

test('column letters survive past column Z', () => {
  // A 31-day month plus spacers runs well past Z, and a wrong letter would put
  // the stripe on an unrelated caregiver's cell.
  assert.equal(code.columnLetter_(1), 'A');
  assert.equal(code.columnLetter_(26), 'Z');
  assert.equal(code.columnLetter_(27), 'AA');
  assert.equal(code.columnLetter_(28), 'AB');
  assert.equal(code.columnLetter_(52), 'AZ');
  assert.equal(code.columnLetter_(53), 'BA');
});

test('a preserved day keeps its stripe even though borders cannot be read back', () => {
  // Sheets offers no getBorder(), so a stripe cannot be snapshotted and restored
  // the way the value and background are. It is recomputed from the Log instead,
  // which has not changed for an unscanned day.
  const ss = makeFakeSpreadsheet();
  const mixedDay = [
    logRecord({
      caregiver_name: 'Mix, Mo', client_name: 'Client A', shift_date: '2026-09-22',
      official_time_in: '9:00am', official_time_out: '12:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'completed',
      event_id: 'm1', row_key: 'm1',
    }),
    logRecord({
      caregiver_name: 'Mix, Mo', client_name: 'Client B', shift_date: '2026-09-22',
      official_time_in: '1:00pm', official_time_out: '4:00pm',
      duration_minutes: 180, label_duration_minutes: 180, status: 'upcoming',
      event_id: 'm2', row_key: 'm2',
    }),
  ];
  code.doPost({ postData: { contents: JSON.stringify(mixedDay) } });

  const pay = ss.sheetNamed(code.payrollSheetName_('2026-09'));
  const col = local(pay._cells[0]).indexOf('9/22') + 1;
  pay._setCell(3, col, 99); // a hand correction on that day

  // A one-day scan of a DIFFERENT date.
  code.doPost({ postData: { contents: JSON.stringify([
    logRecord({
      caregiver_name: 'Mix, Mo', client_name: 'Client C', shift_date: '2026-09-28',
      official_time_in: '9:00am', official_time_out: '10:00am',
      duration_minutes: 60, label_duration_minutes: 60, status: 'completed',
      event_id: 'm3', row_key: 'm3',
    }),
  ]) } });

  const colAfter = local(pay._cells[0]).indexOf('9/22') + 1;
  assert.equal(pay._cells[2][colAfter - 1], 99, 'the hand edit survived');
  const stripe = pay._stripeAt(code.columnLetter_(colAfter) + '3');
  assert.ok(stripe, 'and the stripe came back with it');
  assert.equal(stripe.color, code.STATUS_COLORS.completed);
});

// ---- Verification columns: kept, retired, and never written ----

test('the retired columns are dropped and the kept ones survive', () => {
  // The cleanup, end to end. The 15 retired columns belong to features that are
  // gone; the 9 kept ones are live and empty, and emptiness must not be read as
  // "safe to delete" -- the verification app writes into them.
  const existing = ['caregiver_name', 'client_name']
    .concat(local(code.RETIRED_COLUMNS))
    .concat(local(code.PRESERVED_COLUMNS));
  const row = existing.map((name) => 'v:' + name);
  const sheet = makeFakeSheet([existing, row]);

  code.ensureHeaderRow_(sheet, code.LOG_HEADERS);

  const header = local(sheet._cells[0]);
  local(code.RETIRED_COLUMNS).forEach((name) => {
    assert.equal(header.indexOf(name), -1, `${name} should be gone`);
  });
  const migrated = {};
  header.forEach((name, i) => { migrated[name] = sheet._cells[1][i]; });
  local(code.PRESERVED_COLUMNS).forEach((name) => {
    assert.equal(migrated[name], 'v:' + name, `${name} should have kept its value`);
  });
});

test('the retired and kept lists do not overlap, or collide with our own', () => {
  // A name in two lists would make the outcome depend on which check ran first.
  const retired = local(code.RETIRED_COLUMNS);
  const kept = local(code.PRESERVED_COLUMNS);
  const ours = local(code.LOG_HEADERS);

  retired.forEach((name) => {
    assert.equal(kept.indexOf(name), -1, `${name} is in both lists`);
    assert.equal(ours.indexOf(name), -1, `${name} is a column we own`);
  });
  kept.forEach((name) => {
    assert.equal(ours.indexOf(name), -1, `${name} is a column we own`);
  });
  assert.equal(retired.length, 15);
  assert.equal(kept.length, 9);
});

test("a scan never writes into a column it does not own", () => {
  // The whole point: the scan may rewrite its own 17 columns on a row, and must
  // leave the verification app's values on that same row exactly as they were.
  const ss = makeFakeSpreadsheet();
  const shift = logRecord({
    caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia',
    shift_date: '2026-09-22', official_time_in: '9:00am', official_time_out: '4:00pm',
    duration_minutes: 420, label_duration_minutes: 420,
    event_id: '900', row_key: '900',
  });
  code.doPost({ postData: { contents: JSON.stringify([shift]) } });

  const log = ss.sheetNamed(code.logSheetName_('2026-09'));
  // The verification app adds its column and signs the row off.
  log._cells[0].push('client_verified_at');
  log._cells[1].push('2026-09-23T10:00:00Z');

  code.doPost({ postData: { contents: JSON.stringify([shift]) } });

  const header = local(log._cells[0]);
  const verifiedAt = log._cells[1][header.indexOf('client_verified_at')];
  assert.equal(verifiedAt, '2026-09-23T10:00:00Z', 'the sign-off survived the re-scan');
});

test('a row the office added by hand is never deleted by a scan', () => {
  // upsertLogRows_ treats a scan as authoritative for the caregiver/date pairs
  // it read, and drops its own rows that no longer appear. A row with no
  // WellSky event behind it was not the scan's to begin with -- deleting it
  // would quietly throw away a shift the office entered deliberately.
  const ss = makeFakeSpreadsheet();
  code.doPost({ postData: { contents: JSON.stringify([
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia',
      shift_date: '2026-09-22', official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420,
      event_id: '901', row_key: '901',
    }),
  ]) } });

  const log = ss.sheetNamed(code.logSheetName_('2026-09'));
  const headers = local(code.LOG_HEADERS);
  // Same caregiver, same date -- squarely inside what the next scan covers.
  const officeRow = headers.map((h) => {
    if (h === 'caregiver_name') return 'Barberi, Miku';
    if (h === 'client_name') return 'Walk-in Client';
    if (h === 'shift_date') return '2026-09-22';
    if (h === 'row_key') return 'manual-abc123';
    if (h === 'status') return 'completed';
    return '';
  });
  log._cells.push(officeRow);

  code.doPost({ postData: { contents: JSON.stringify([
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Kozuka-Ssenyan, Mia',
      shift_date: '2026-09-22', official_time_in: '9:00am', official_time_out: '4:00pm',
      duration_minutes: 420, label_duration_minutes: 420,
      event_id: '901', row_key: '901',
    }),
  ]) } });

  const keys = log._cells.slice(1).map((r) => r[headers.indexOf('row_key')]);
  assert.ok(keys.indexOf('manual-abc123') !== -1, 'the office row is still there');
  assert.ok(keys.indexOf('901') !== -1, 'and so is the scanned one');
});

test("a scanned shift that vanished from WellSky is still cleaned up", () => {
  // The protection above must not become "never delete anything": a row with a
  // real event id behind it IS the scan's, and a shift deleted in WellSky has
  // to stop appearing.
  const ss = makeFakeSpreadsheet();
  const headers = local(code.LOG_HEADERS);
  code.doPost({ postData: { contents: JSON.stringify([
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Gone Client', shift_date: '2026-09-22',
      duration_minutes: 60, label_duration_minutes: 60, event_id: '902', row_key: '902',
    }),
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Still There', shift_date: '2026-09-22',
      duration_minutes: 60, label_duration_minutes: 60, event_id: '903', row_key: '903',
    }),
  ]) } });

  // Re-scan the same day; 902 no longer exists in WellSky.
  code.doPost({ postData: { contents: JSON.stringify([
    logRecord({
      caregiver_name: 'Barberi, Miku', client_name: 'Still There', shift_date: '2026-09-22',
      duration_minutes: 60, label_duration_minutes: 60, event_id: '903', row_key: '903',
    }),
  ]) } });

  const log = ss.sheetNamed(code.logSheetName_('2026-09'));
  const keys = log._cells.slice(1).map((r) => r[headers.indexOf('row_key')]);
  assert.equal(keys.indexOf('902'), -1, 'the deleted shift is gone');
  assert.ok(keys.indexOf('903') !== -1);
});

// ---------------------------------------------------------------------------
// Coverage scoping: what a scan is entitled to delete.
// ---------------------------------------------------------------------------

function clientScan(records, clientName, dates) {
  return {
    postData: {
      contents: JSON.stringify({
        records,
        coverage: { mode: 'client', client_name: clientName, dates },
      }),
    },
  };
}

test('a client scan does not delete the other clients that caregiver saw that day', () => {
  // The data-loss trap. Coverage used to be keyed (caregiver, date), and a
  // client scan sends rows for ONE client. Kulu works for Cochrane and for
  // Ali on the same day; scanning Cochrane would mark Kulu/that-date covered,
  // find no Ali row in the scan, and delete a shift that is still in WellSky.
  const ss = makeFakeSpreadsheet();
  const cochrane = logRecord({
    caregiver_name: 'Kulu, Larina', client_name: 'Cochrane, Kim',
    shift_date: '2026-12-01', official_time_in: '10:00am', official_time_out: '6:00pm',
    duration_minutes: 480, label_duration_minutes: 480, event_id: 'c1', row_key: 'c1',
  });
  const ali = logRecord({
    caregiver_name: 'Kulu, Larina', client_name: 'Ali, Aayan',
    shift_date: '2026-12-01', official_time_in: '7:00pm', official_time_out: '9:00pm',
    duration_minutes: 120, label_duration_minutes: 120, event_id: 'a1', row_key: 'a1',
  });
  code.doPost({ postData: { contents: JSON.stringify([cochrane, ali]) } });

  // Now a client scan of Cochrane alone.
  code.doPost(clientScan([cochrane], 'Cochrane, Kim', ['2026-12-01']));

  const log = ss.sheetNamed(code.logSheetName_('2026-12'));
  const header = local(log._cells[0]);
  const keys = local(log._cells).slice(1).map((row) => row[header.indexOf('row_key')]);
  assert.ok(keys.indexOf('a1') !== -1, "Ali's shift must survive a scan of Cochrane");
  assert.ok(keys.indexOf('c1') !== -1, "Cochrane's own shift is still there");
});

test('a client scan still drops that client\'s shift deleted in WellSky', () => {
  // The other half: scoping must not make the scan toothless. Within its own
  // slice it is still authoritative.
  const ss = makeFakeSpreadsheet();
  const kept = logRecord({
    caregiver_name: 'Kulu, Larina', client_name: 'Cochrane, Kim',
    shift_date: '2026-12-01', official_time_in: '10:00am', official_time_out: '6:00pm',
    duration_minutes: 480, label_duration_minutes: 480, event_id: 'c1', row_key: 'c1',
  });
  const removed = logRecord({
    caregiver_name: 'Toki, Kaliya', client_name: 'Cochrane, Kim',
    shift_date: '2026-12-01', official_time_in: '7:00pm', official_time_out: '9:00pm',
    duration_minutes: 120, label_duration_minutes: 120, event_id: 'c2', row_key: 'c2',
  });
  code.doPost({ postData: { contents: JSON.stringify([kept, removed]) } });

  code.doPost(clientScan([kept], 'Cochrane, Kim', ['2026-12-01']));

  const log = ss.sheetNamed(code.logSheetName_('2026-12'));
  const header = local(log._cells[0]);
  const keys = local(log._cells).slice(1).map((row) => row[header.indexOf('row_key')]);
  assert.ok(keys.indexOf('c2') === -1, 'the shift no longer in WellSky is gone');
  assert.ok(keys.indexOf('c1') !== -1);
});

test('a client scan covers a day the client had no shift on', () => {
  // A cancelled-to-nothing day sends no record at all, so coverage taken from
  // the returned rows would never reach it and the stale row would live on.
  // The dates come from the scan's column headers for exactly this reason.
  const ss = makeFakeSpreadsheet();
  const shift = logRecord({
    caregiver_name: 'Kulu, Larina', client_name: 'Cochrane, Kim',
    shift_date: '2026-12-02', official_time_in: '10:00am', official_time_out: '6:00pm',
    duration_minutes: 480, label_duration_minutes: 480, event_id: 'c3', row_key: 'c3',
  });
  code.doPost({ postData: { contents: JSON.stringify([shift]) } });

  // Re-scanned that week; the shift is gone from WellSky entirely.
  code.doPost(clientScan([], 'Cochrane, Kim', ['2026-12-01', '2026-12-02']));

  const log = ss.sheetNamed(code.logSheetName_('2026-12'));
  const rows = local(log._cells).slice(1);
  assert.equal(rows.length, 0, 'the emptied day was still within the scan');
});

test('a client scan with no client name deletes nothing', () => {
  // Coverage with nothing to scope it is the dangerous case -- it must fail
  // closed, not fall back to deleting by caregiver.
  const ss = makeFakeSpreadsheet();
  const shift = logRecord({
    caregiver_name: 'Kulu, Larina', client_name: 'Cochrane, Kim',
    shift_date: '2026-12-01', official_time_in: '10:00am', official_time_out: '6:00pm',
    duration_minutes: 480, label_duration_minutes: 480, event_id: 'c4', row_key: 'c4',
  });
  code.doPost({ postData: { contents: JSON.stringify([shift]) } });
  code.doPost(clientScan([], '', ['2026-12-01']));

  const log = ss.sheetNamed(code.logSheetName_('2026-12'));
  assert.equal(local(log._cells).slice(1).length, 1, 'nothing was deleted');
});

test('a schedule scan deletes by caregiver and date exactly as before', () => {
  // The default path must be untouched by the new scoping.
  const ss = makeFakeSpreadsheet();
  const kept = logRecord({
    caregiver_name: 'Kulu, Larina', client_name: 'Cochrane, Kim',
    shift_date: '2026-12-01', official_time_in: '10:00am', official_time_out: '6:00pm',
    duration_minutes: 480, label_duration_minutes: 480, event_id: 'd1', row_key: 'd1',
  });
  const removed = logRecord({
    caregiver_name: 'Kulu, Larina', client_name: 'Ali, Aayan',
    shift_date: '2026-12-01', official_time_in: '7:00pm', official_time_out: '9:00pm',
    duration_minutes: 120, label_duration_minutes: 120, event_id: 'd2', row_key: 'd2',
  });
  code.doPost({ postData: { contents: JSON.stringify([kept, removed]) } });
  code.doPost({ postData: { contents: JSON.stringify([kept]) } });

  const log = ss.sheetNamed(code.logSheetName_('2026-12'));
  const header = local(log._cells[0]);
  const keys = local(log._cells).slice(1).map((row) => row[header.indexOf('row_key')]);
  assert.ok(keys.indexOf('d2') === -1, 'a full scan of that caregiver/date still prunes');
});

test('an old extension sending a bare array still works', () => {
  // The payload gained a wrapper. A plain array has to keep meaning
  // "schedule scan", or an un-updated extension would start failing.
  const ss = makeFakeSpreadsheet();
  code.doPost({ postData: { contents: JSON.stringify([
    logRecord({
      caregiver_name: 'Kulu, Larina', client_name: 'Cochrane, Kim',
      shift_date: '2026-12-01', official_time_in: '10:00am', official_time_out: '6:00pm',
      duration_minutes: 480, label_duration_minutes: 480, event_id: 'e1', row_key: 'e1',
    }),
  ]) } });

  const log = ss.sheetNamed(code.logSheetName_('2026-12'));
  assert.equal(local(log._cells).slice(1).length, 1);
});

test('a recurring booking keeps one row per day, not one row total', () => {
  // WellSky reuses ONE event id for every day of a recurring schedule, so
  // row_key alone is not an identity -- Monday and Friday of the same weekly
  // booking share it. Keyed on row_key alone, each day overwrites the last and
  // the week collapses to a single row.
  const ss = makeFakeSpreadsheet();
  const days = ['2026-12-01', '2026-12-02', '2026-12-03'];
  code.doPost({ postData: { contents: JSON.stringify(days.map((date) =>
    logRecord({
      caregiver_name: 'Kulu, Larina', client_name: 'Cochrane, Kim',
      shift_date: date, official_time_in: '10:00am', official_time_out: '6:00pm',
      duration_minutes: 480, label_duration_minutes: 480,
      event_id: 'recurring-77', row_key: 'recurring-77',
    })
  )) } });

  const log = ss.sheetNamed(code.logSheetName_('2026-12'));
  const header = local(log._cells[0]);
  const dates = local(log._cells).slice(1).map((row) => row[header.indexOf('shift_date')]);
  assert.deepEqual(dates.slice().sort(), days, 'all three days survive');
});

test('scanning one day of a recurring booking does not delete its other days', () => {
  // The real shape of the bug. `kept` drops an existing row whose key is in
  // this scan; keyed on row_key alone, EVERY day of a recurring booking shares
  // the key, so a one-day scan matched all of them, dropped all of them, and
  // wrote back only the day it read. Four logged days became one.
  const ss = makeFakeSpreadsheet();
  const day = (date) => logRecord({
    caregiver_name: 'Toki, Kaliya', client_name: 'Chiang, Ryan',
    shift_date: date, official_time_in: '2:30pm', official_time_out: '6:30pm',
    duration_minutes: 240, label_duration_minutes: 240,
    event_id: 'recurring-99', row_key: 'recurring-99',
  });
  code.doPost({ postData: { contents: JSON.stringify(
    ['2026-12-01', '2026-12-02', '2026-12-04'].map(day)
  ) } });

  // Now a one-day scan of just 12/04, the way Scan Day sends it.
  code.doPost({ postData: { contents: JSON.stringify({
    records: [day('2026-12-04')],
    coverage: { mode: 'schedule', dates: ['2026-12-04'] },
  }) } });

  const log = ss.sheetNamed(code.logSheetName_('2026-12'));
  const header = local(log._cells[0]);
  const dates = local(log._cells).slice(1)
    .map((row) => row[header.indexOf('shift_date')]).sort();
  assert.deepEqual(dates, ['2026-12-01', '2026-12-02', '2026-12-04'],
    'the days this scan never looked at are still there');
});

test('a re-scan updates a recurring day in place rather than duplicating it', () => {
  const ss = makeFakeSpreadsheet();
  const shift = (date, out, minutes) => logRecord({
    caregiver_name: 'Kulu, Larina', client_name: 'Cochrane, Kim',
    shift_date: date, official_time_in: '10:00am', official_time_out: out,
    duration_minutes: minutes, label_duration_minutes: minutes,
    event_id: 'recurring-78', row_key: 'recurring-78',
  });
  code.doPost({ postData: { contents: JSON.stringify([
    shift('2026-12-01', '6:00pm', 480), shift('2026-12-02', '6:00pm', 480),
  ]) } });
  code.doPost({ postData: { contents: JSON.stringify([
    shift('2026-12-01', '7:00pm', 540), shift('2026-12-02', '6:00pm', 480),
  ]) } });

  const log = ss.sheetNamed(code.logSheetName_('2026-12'));
  const header = local(log._cells[0]);
  const rows = local(log._cells).slice(1);
  assert.equal(rows.length, 2, 'still two rows, not four');
  const dec1 = rows.find((row) => row[header.indexOf('shift_date')] === '2026-12-01');
  assert.equal(dec1[header.indexOf('official_time_out')], '7:00pm', 'and the edit landed');
});

test('doGet hands ?app=verify to the Shift Verification app', () => {
  // The verification app is served from this same deployment. Dropping the
  // route takes it offline, which has happened once already.
  const calls = [];
  code.serveVerificationApp_ = () => {
    calls.push(true);
    return 'verification-app-html';
  };

  assert.equal(code.doGet({ parameter: { app: 'verify' } }), 'verification-app-html');
  assert.equal(calls.length, 1);
});

test('doGet without ?app=verify still reports the build', () => {
  // Opening the Web App URL plain is how a deployment is checked, and it must
  // keep working now that the URL also carries the verification app.
  const captured = [];
  code.ContentService.createTextOutput = (text) => {
    captured.push(text);
    return { setMimeType: () => 'output' };
  };

  code.doGet({ parameter: {} });
  code.doGet(); // and called with nothing at all

  assert.equal(captured.length, 2);
  for (const text of captured) {
    const payload = JSON.parse(text);
    assert.equal(payload.ok, true);
    assert.equal(payload.build, code.CODE_GS_BUILD);
  }
});
