// Apps Script Web App bound to the destination Google Sheet.
// Deploy: Extensions -> Apps Script -> paste this in -> Deploy -> New deployment -> Web app.
//
// Receives the array of shift records the extension's background.js posts
// (see extension/background.js -- body is `JSON.stringify(records)`, a bare
// array, not wrapped in an object) and mirrors them into three tabs PER MONTH:
//
//   "2026 - 07 Log (July)"     -- one row per shift (or per caregiver/day with
//                          no shift, which reads "-"), sorted by date then
//                          caregiver name.
//   "2026 - 07 Payroll (July)" -- caregivers down the left, every date in the month
//                          across the top with its weekday beneath, a spacer
//                          column between each Saturday and Sunday. Each cell
//                          holds that caregiver's total hours for the day as a
//                          decimal, colored by shift status, with a hover note
//                          breaking down each client visit and its note.
//   "2026 - 07 Client Hours (July)" -- the same grid pivoted onto clients. Hours
//                          are what the CLIENT received rather than what the
//                          caregiver worked, so sibling care counts once in
//                          Payroll but in full for each sibling here.
//
// Which month a record lands in is decided by its own shift_date, so a scan
// spanning a month boundary files each row correctly.
//
// The Log tab is the source of truth: every scan upserts into it, then both grid
// tabs for that month are rebuilt from it. That keeps them correct even though
// each scan only sees one week of the schedule at a time.

// Bumped whenever this file changes in a way the extension depends on.
// Reported back on every doPost, and readable by opening the Web App URL in a
// browser (see doGet), so "is the deployed script actually current?" is a
// question with a definite answer instead of a guess. Saving the script does
// NOT change what a published Web App serves -- a new deployment version does.
var SCRIPT_VERSION = 12;

// Changes on EVERY edit to this file, including ones the extension does not
// depend on -- so "did my re-deploy actually take?" has a definite answer.
// SCRIPT_VERSION alone cannot answer it: a Sheet-only fix leaves it unchanged on
// purpose (bumping it would force an extension update for nothing), which left
// no way to tell a deployed fix from a forgotten one. Open the Web App URL in a
// browser and read `build`.
var CODE_GS_BUILD = 'client-scan-2';

// official_* is the time on the calendar label -- what WellSky's own Edit Care
// Log dialog labels "Official", i.e. the agreed hours the shift is paid on.
// It's read straight off the schedule with no click, and it's what
// duration_minutes and the payroll hours are computed from. actual_* is the raw
// clock punch and scheduled_* the original plan, both only obtainable by
// clicking into the dialog. Three different facts, so three pairs of columns --
// the pair used to be called plain time_in/time_out, which read as though it
// were a redundant copy of actual_time_in.
var LOG_HEADERS = [
  'caregiver_name', 'client_name', 'shift_date',
  'official_time_in', 'official_time_out', 'duration_minutes', 'label_duration_minutes',
  'actual_time_in', 'scheduled_time_in',
  'actual_time_out', 'scheduled_time_out',
  'status', 'status_raw', 'note', 'event_id', 'row_key', 'scanned_at'
];

// Old column name -> its current name. Consulted when the header row is
// rewritten, so values already in a sheet follow their column to its new name.
// Without this the remap would find no column called "official_time_in" in an
// existing sheet and start it blank, throwing away every label time already
// scanned -- and with it the payroll hours derived from them.
var COLUMN_RENAMES = {
  time_in: 'official_time_in',
  time_out: 'official_time_out'
};

// Columns the Shift Verification app owns. Documentation rather than
// machinery: fullHeaderRow_ keeps EVERY foreign column, listed or not, so the
// next one the app invents is safe without anyone editing this file. They are
// deliberately not pre-created on a fresh tab -- a column nobody has written to
// yet is just clutter in the view this cleanup was meant to tidy.
var PRESERVED_COLUMNS = [
  'client_verified_at', 'client_verified_snapshot', 'client_verified_how',
  'admin_verified_at', 'admin_verified_by', 'admin_verified_snapshot',
  'manual_entry', 'manual_entered_by', 'manual_entered_at'
];

// Retired features, removed from the Log on the next scan. Listed explicitly
// rather than handled by "keep only what I know about": a strict allowlist would
// clean these up but would also drop the next column the verification app adds,
// which is the bug that nearly cost a month of verifications. Naming the dead
// ones keeps the cleanup narrow and leaves everything unknown safe.
var RETIRED_COLUMNS = [
  'caregiver_verified_at', 'caregiver_verified_snapshot', 'caregiver_verified_how',
  'cg_appeal_status', 'cg_appeal_time_in', 'cg_appeal_time_out',
  'cg_appeal_note', 'cg_appeal_resolved_at', 'cg_appeal_resolution',
  'cl_appeal_status', 'cl_appeal_time_in', 'cl_appeal_time_out',
  'cl_appeal_note', 'cl_appeal_resolved_at', 'cl_appeal_resolution'
];

// The four columns holding a clock punch read out of the Edit Care Log dialog.
// Grouped because they share a format ("07:11:25 PM") distinct from the label
// times' shorter "7:11pm".
var CLOCK_PUNCH_COLUMNS = [
  'actual_time_in', 'scheduled_time_in',
  'actual_time_out', 'scheduled_time_out'
];

// Columns Sheets would otherwise reinterpret: a time like "2:13pm" becomes a
// time value stored as a fraction of a day, and a date string becomes a Date.
// Written as plain text so a value survives the round trip unchanged.
var TEXT_COLUMNS = [
  'shift_date', 'official_time_in', 'official_time_out',
  'actual_time_in', 'scheduled_time_in',
  'actual_time_out', 'scheduled_time_out',
  'scanned_at'
];

// Matches the WellSky legend colors the original scanner used, so a cell's
// color means the same thing here as it does on the schedule itself.
var STATUS_COLORS = {
  completed: '#b7e1cd',              // green
  incomplete: '#f4c7c3',             // red
  ongoing: '#fce8b2',                // yellow
  upcoming: '#4a86c8',               // dark blue
  cancelled_by_caregiver: '#f9cb9c', // orange
  cancelled_by_office: '#f6b26b',    // darker orange
  cancelled_by_client: '#a4c2f4',    // sky blue
  unparsed: '#d9d2e9'                // leftover: something needs a human look
};

// Which status decides a day's COLOR when a caregiver worked more than one shift.
// Ordered by what the day needs from a human, NOT by how bad the status sounds.
// A cancellation is a SETTLED fact -- nothing to chase -- so it must not outrank
// real work done the same day. A missed clock-in is unresolved and still does
// outrank it, since a day needing verification must never read as a finished
// green one.
//
// Cancelled used to sit above completed, which turned any day mixing a
// cancellation with a worked shift blue: two cancelled 6-8am sibling visits plus
// a completed 1-4pm one showed as cancelled, and the three real hours vanished.
//
// Upcoming and in-progress now outrank completed, for the opposite reason. Their
// scheduled hours are counted in the cell, so a day with a finished morning and
// a planned afternoon shows a total that is part projection. The colour is the
// ONLY thing saying so -- green on that cell would read as seven hours worked
// when three of them have not been.
var STATUS_URGENCY = [
  'unparsed',
  'incomplete',
  'ongoing',
  'upcoming',
  'completed',
  'cancelled_by_client',
  'cancelled_by_office',
  'cancelled_by_caregiver',
  'no_shift'
];

// Whether a shift's hours belong in the day's total. A cancelled visit did not
// happen, and a missed clock-in is not verified yet, so neither adds hours --
// but neither may ZERO the day either, which is what deciding the whole cell
// from one winning status used to do. Hours are summed per shift; the color
// still comes from the most urgent status across the day.
function contributesHours_(status) {
  if (status === 'no_shift') return false;
  // Nothing was earned and nothing is coming: the visit is not happening.
  if (String(status).indexOf('cancelled_') === 0) return false;
  // A missed clock-in DID happen -- we just cannot say for how long until
  // someone verifies it. Counting the scheduled span would assert hours nobody
  // has confirmed, which is the one thing this tool exists to catch.
  if (status === 'incomplete') return false;
  // Everything else counts, INCLUDING upcoming and in-progress shifts, whose
  // scheduled span is the projection. The cell's colour is what separates
  // projected hours from worked ones -- see STATUS_URGENCY.
  return true;
}

// Payroll tab layout. A date column only ever holds "7/27", "Mon" or a number
// like 7.25, so it can be narrow -- and it has to be, since a month puts 31 of
// them plus spacers across the screen. The spacer is a divider rather than
// data, so it needs just enough width to read as a gap between the weeks.
var DATE_COLUMN_WIDTH = 45;
var SPACER_COLUMN_WIDTH = 20;

// The date/weekday header rows. Deliberately a stronger green than the
// completed-shift green below it, so a header never reads as a green (completed)
// data cell.
var HEADER_COLOR = '#93c47d';
var SPACER_COLOR = '#d9d9d9';

var WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

var MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

// Separates the hours from the activity note inside a payroll cell's note.
var NOTE_SEPARATOR = '-----------------------------';

// ---- Helpers ----

function monthKeyOf_(isoDate) {
  return isoDate ? isoDate.slice(0, 7) : null; // "2026-07-28" -> "2026-07"
}

// "2026-07" -> "July 2026". Used for the readable suffix and for reporting
// which months a scan touched.
function monthLabelOf_(monthKey) {
  var parts = String(monthKey).split('-');
  var monthIndex = parseInt(parts[1], 10) - 1;
  if (parts.length !== 2 || isNaN(monthIndex) || !MONTH_NAMES[monthIndex]) return String(monthKey);
  return MONTH_NAMES[monthIndex] + ' ' + parts[0];
}

// "2026-07" -> "2026 - 07". Leads with the zero-padded year and month so the
// tabs stay in chronological order, with the month name appended after the tab
// type for readability -- "2026 - 07 Log (July)".
function monthNumberPrefixOf_(monthKey) {
  var parts = String(monthKey).split('-');
  if (parts.length !== 2) return String(monthKey);
  return parts[0] + ' - ' + parts[1];
}

function monthNameOf_(monthKey) {
  var monthIndex = parseInt(String(monthKey).split('-')[1], 10) - 1;
  return MONTH_NAMES[monthIndex] || null;
}

function sheetNameFor_(monthKey, kind) {
  var monthName = monthNameOf_(monthKey);
  var base = monthNumberPrefixOf_(monthKey) + ' ' + kind;
  return monthName ? base + ' (' + monthName + ')' : base;
}

function logSheetName_(monthKey) {
  return sheetNameFor_(monthKey, 'Log');
}

function payrollSheetName_(monthKey) {
  return sheetNameFor_(monthKey, 'Payroll');
}

// Same grid as Payroll, pivoted onto clients. Named with the same scheme so the
// month's three tabs stay together in chronological order.
function clientHoursSheetName_(monthKey) {
  return sheetNameFor_(monthKey, 'Client Hours');
}

// Every naming scheme this script has used, so a tab created under an older one
// gets adopted instead of being left orphaned beside a newly-created tab -- that
// would strand every already-scanned row in it.
function legacyLogSheetNames_(monthKey) {
  return [
    monthKey + ' Log',                  // "2026-07 Log"
    monthLabelOf_(monthKey) + ' Log'    // "July 2026 Log"
  ];
}

function legacyPayrollSheetNames_(monthKey) {
  return [
    monthKey + ' Payroll',
    monthLabelOf_(monthKey) + ' Payroll'
  ];
}

function renameLegacyTabIfPresent_(legacyNames, currentName) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  // If a tab under the current name already exists, any legacy tab is a
  // leftover -- leave it alone rather than risk a name collision or clobbering
  // whichever one holds the real data. Nothing is ever deleted here.
  if (ss.getSheetByName(currentName)) return false;

  for (var i = 0; i < legacyNames.length; i++) {
    if (legacyNames[i] === currentName) continue;
    var legacy = ss.getSheetByName(legacyNames[i]);
    if (legacy) {
      legacy.setName(currentName);
      return true;
    }
  }
  return false;
}

function migrateLegacyTabNames_(monthKey) {
  renameLegacyTabIfPresent_(legacyLogSheetNames_(monthKey), logSheetName_(monthKey));
  renameLegacyTabIfPresent_(legacyPayrollSheetNames_(monthKey), payrollSheetName_(monthKey));
}

function getOrCreateSheet_(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  if (headers) ensureHeaderRow_(sheet, headers);
  return sheet;
}

// Checked on EVERY write, not just when a tab is first created: a tab may have
// been made by an older version of this script (fewer columns), or had its
// header row edited or cleared by hand.
//
// Where the headers differ, existing data rows are REMAPPED by their old
// column names rather than left in place. Simply stamping the new header row
// over the old one would leave every existing value under whatever column name
// now happens to sit at that position -- e.g. adding a column in the middle
// would silently relabel real payroll timestamps as durations. Values whose
// column no longer exists are dropped; genuinely new columns start blank.
function headersMatch_(current, headers) {
  for (var i = 0; i < headers.length; i++) {
    if (String(current[i] === undefined || current[i] === null ? '' : current[i]) !== headers[i]) {
      return false;
    }
  }
  return true;
}

function ensureHeaderRow_(sheet, headers) {
  // Widen to whatever the sheet already has, so a column this script does not
  // know about is never remapped away. Without this the remap below treats a
  // verification column exactly like a retired one and drops it.
  headers = fullHeaderRow_(sheet).length >= headers.length ? fullHeaderRow_(sheet) : headers;
  var width = headers.length;
  var lastColumn = sheet.getLastColumn();
  var lastRow = sheet.getLastRow();

  var current = lastColumn > 0 ? sheet.getRange(1, 1, 1, lastColumn).getValues()[0] : [];
  if (headersMatch_(current, headers) && lastColumn >= width) return;

  if (sheet.getMaxColumns() < width) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), width - sheet.getMaxColumns());
  }

  // Nothing but a header row (or an empty sheet) -- just write the headers.
  var hasOldHeaders = current.some(function (value) { return String(value || '') !== ''; });
  if (lastRow < 2 || !hasOldHeaders) {
    sheet.getRange(1, 1, 1, width).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    return;
  }

  var oldRows = sheet.getRange(2, 1, lastRow - 1, lastColumn).getValues();
  var remapped = oldRows.map(function (row) {
    var byOldName = {};
    current.forEach(function (name, index) {
      if (name) byOldName[String(name)] = row[index];
    });
    // Renames applied in a second pass so the result doesn't depend on column
    // order: a sheet caught mid-migration can hold both the old and the new
    // name, and whichever of the two actually has a value should win.
    current.forEach(function (name, index) {
      var renamedTo = name ? COLUMN_RENAMES[String(name)] : null;
      if (renamedTo && isBlank_(byOldName[renamedTo])) byOldName[renamedTo] = row[index];
    });
    return headers.map(function (name) {
      var value = byOldName[name];
      return value === undefined ? '' : value;
    });
  });

  sheet.clear();
  sheet.getRange(1, 1, 1, width).setValues([headers]).setFontWeight('bold');
  if (remapped.length) {
    sheet.getRange(2, 1, remapped.length, width).setValues(remapped);
  }
  sheet.setFrozenRows(1);
}

// Payroll's official quarter-hour rounding table: 0-7 leftover minutes round
// down to :00, 8-22 -> :15, 23-37 -> :30, 38-52 -> :45, 53+ rounds up to the
// next full hour. Applied to the day's TOTAL, not to each shift separately.
function roundedDecimalHours_(totalMinutes) {
  var hours = Math.floor(totalMinutes / 60);
  var leftover = totalMinutes % 60;
  var fraction;
  if (leftover <= 7) fraction = 0;
  else if (leftover <= 22) fraction = 0.25;
  else if (leftover <= 37) fraction = 0.5;
  else if (leftover <= 52) fraction = 0.75;
  else fraction = 1;
  return hours + fraction;
}

function formatHoursMinutes_(totalMinutes) {
  var hours = Math.floor(totalMinutes / 60);
  var minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return hours + 'h' + minutes + 'm';
  if (hours > 0) return hours + 'h';
  return minutes + 'm';
}

// The colour for the stripe along the bottom of a mixed day: the next most
// urgent status after the one that won the fill.
//
// A cell background in Sheets is a single colour -- no gradients, no splitting
// it in half -- so a day that is part worked and part projected can only say so
// with a second channel. A thick bottom border is that channel: green fill with
// a blue band under it reads as "some of these hours are a forecast" at a
// glance, which the number alone cannot.
//
// Returns null for a day with only one status, which is almost every day.
function secondaryStatusColor_(statuses) {
  var seen = {};
  var ordered = [];
  STATUS_URGENCY.forEach(function (status) {
    if (statuses.indexOf(status) !== -1 && !seen[status]) {
      seen[status] = true;
      ordered.push(status);
    }
  });
  for (var i = 1; i < ordered.length; i++) {
    if (STATUS_COLORS[ordered[i]]) return STATUS_COLORS[ordered[i]];
  }
  return null;
}

// 1 -> "A", 27 -> "AA". Needed because borders are applied through a RangeList,
// which takes A1 notation.
function columnLetter_(index) {
  var letters = '';
  while (index > 0) {
    var remainder = (index - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    index = Math.floor((index - 1) / 26);
  }
  return letters;
}

function mostUrgentStatus_(statuses) {
  for (var i = 0; i < STATUS_URGENCY.length; i++) {
    if (statuses.indexOf(STATUS_URGENCY[i]) !== -1) return STATUS_URGENCY[i];
  }
  return statuses.length ? statuses[0] : 'no_shift';
}

function daysInMonth_(monthKey) {
  var parts = monthKey.split('-');
  var year = parseInt(parts[0], 10);
  var month = parseInt(parts[1], 10);
  return new Date(year, month, 0).getDate(); // day 0 of next month = last of this
}

function isoDate_(monthKey, day) {
  return monthKey + '-' + (day < 10 ? '0' + day : String(day));
}

function weekdayIndexOf_(isoDate) {
  var parts = isoDate.split('-');
  return new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10)).getDay();
}

// ---- Log tab ----

function rowValuesFor_(record, headers) {
  return (headers || LOG_HEADERS).map(function (key) {
    var value = record[key];
    if (value === null || value === undefined) return '';
    return value;
  });
}

// The columns this script owns are exactly LOG_HEADERS. Anything else in the
// sheet belongs to someone else -- the Shift Verification app adds its own for
// verifications, appeals, admin sign-off and office edits -- and must survive a
// scan untouched. Returning LOG_HEADERS first keeps their order stable, with
// foreign columns appended in the order the sheet already had them.
function fullHeaderRow_(sheet) {
  var lastColumn = sheet.getLastColumn();
  var present = lastColumn > 0
    ? sheet.getRange(1, 1, 1, lastColumn).getValues()[0]
    : [];

  var headers = LOG_HEADERS.slice();
  present.forEach(function (name) {
    var key = String(name === null || name === undefined ? '' : name).trim();
    if (!key) return;
    if (headers.indexOf(key) !== -1) return;
    if (COLUMN_RENAMES[key]) return;                 // an old name of a column we own
    if (RETIRED_COLUMNS.indexOf(key) !== -1) return; // a dead feature, cleaned up
    headers.push(key);
  });
  return headers;
}

// Rows this script created, and therefore may delete. The scanner only ever
// mints a row_key from WellSky's own event id or its "no-shift:" placeholder
// form, so anything else is a row the office added by hand and is never ours to
// remove -- even on a date this scan covered.
function isScannerRow_(record) {
  // An event id means WellSky has a shift behind this row, so the scan is
  // entitled to say it has gone. Deliberately NOT a test on the id's shape: a
  // row_key that merely looks numeric is a formatting accident, and keying
  // deletion off one would quietly stop cleaning up removed shifts the day
  // WellSky changed its id format.
  if (!isBlank_(record.event_id)) return true;
  var key = String(record.row_key === null || record.row_key === undefined ? '' : record.row_key);
  return key.indexOf('no-shift:') === 0;
}

function isBlank_(value) {
  return value === '' || value === null || value === undefined;
}

// What a scan is ENTITLED to delete.
//
// A scan reads a slice of WellSky and the Sheet mirrors it, so a previously
// logged shift that no longer appears in that slice has been deleted in
// WellSky and its row goes too. The slice differs by scan:
//
//   schedule scan -> every caregiver on screen, every visible day. A caregiver
//                    and date it read is fully known, so (caregiver, date).
//   client scan   -> ONE client across the visible week. It knows nothing about
//                    the other clients a caregiver saw that day, so the slice
//                    is (client, date).
//
// Using (caregiver, date) for a client scan would be silent data loss: scanning
// client A would delete the rows of every OTHER client seen by A's caregivers
// on those days, because the scan has no record for them and coverage would
// claim it did.
function coverageIndexFor_(records, coverage) {
  var mode = (coverage && coverage.mode) || 'schedule';

  if (mode === 'client') {
    var client = normalizeNameValue_(coverage && coverage.client_name);
    // Dates come from the scan's own column headers, not from the rows it
    // happened to find. A day where the client had NO shift is still a day the
    // scan read -- and it is exactly the day whose stale row must be removed.
    var dates = {};
    ((coverage && coverage.dates) || []).forEach(function (date) {
      var normalized = normalizeDateValue_(date);
      if (normalized) dates[normalized] = true;
    });
    if (!client || !Object.keys(dates).length) {
      // Nothing trustworthy to scope a deletion with, so delete nothing.
      return function () { return false; };
    }
    return function (record) {
      return (
        normalizeNameValue_(record.client_name) === client &&
        dates[normalizeDateValue_(record.shift_date)] === true
      );
    };
  }

  var covered = {};
  records.forEach(function (record) {
    if (record.caregiver_name && record.shift_date) covered[caregiverDateKey_(record)] = true;
  });
  return function (record) {
    return covered[caregiverDateKey_(record)] === true;
  };
}

// Names are compared for coverage only, where "Cochrane, Kim" and
// "cochrane,  kim" must mean the same row. Never used for display.
function normalizeNameValue_(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().toLowerCase();
}

function caregiverDateKey_(record) {
  return String(record.caregiver_name) + '|' + String(record.shift_date);
}

// The Sheet mirrors WellSky, so a re-scan's result wins -- including a blank.
// If a field was cleared in WellSky, the cell gets cleared too.
//
// The single exception is a field the scan could not DETERMINE, which the
// scanner reports in `unread_fields` (the Edit Care Log click-through does
// occasionally fail to open). A failed read is not an observation about
// WellSky, so blanking a cell on the strength of one would put a claim in the
// sheet that was never actually seen. Those fields keep their previous value;
// the popup's log names every shift this happened to.
function mergeRecord_(existing, incoming) {
  var unread = {};
  (incoming.unread_fields || []).forEach(function (field) {
    unread[field] = true;
  });

  // Start from what is already in the row, so columns this script does not own
  // -- the verification app's, the office's -- come through untouched. Only
  // LOG_HEADERS are then overwritten from the scan.
  var merged = {};
  Object.keys(existing).forEach(function (key) {
    merged[key] = existing[key];
  });
  LOG_HEADERS.forEach(function (key) {
    var keepPrevious = unread[key] && isBlank_(incoming[key]) && !isBlank_(existing[key]);
    merged[key] = keepPrevious ? existing[key] : incoming[key];
  });
  return merged;
}

function sortRecordsForLog_(records) {
  return records.slice().sort(function (a, b) {
    var dateA = String(a.shift_date || '');
    var dateB = String(b.shift_date || '');
    if (dateA !== dateB) return dateA < dateB ? -1 : 1;
    var nameA = String(a.caregiver_name || '').toLowerCase();
    var nameB = String(b.caregiver_name || '').toLowerCase();
    if (nameA !== nameB) return nameA < nameB ? -1 : 1;
    var clientA = String(a.client_name || '').toLowerCase();
    var clientB = String(b.client_name || '').toLowerCase();
    return clientA < clientB ? -1 : clientA > clientB ? 1 : 0;
  });
}

// Read the whole month, merge this scan into it, write it back sorted -- one
// read and one write rather than a per-row shuffle, and every decision made
// against a complete picture.
//
// The scan emits a row for EVERY caregiver on screen x EVERY past visible
// date, so the (caregiver, date) pairs in `records` are exactly what this scan
// had authoritative knowledge of. For those pairs, whatever the scan found IS
// the truth -- so a previously-logged shift that no longer appears there has
// been deleted or recreated in WellSky and its old row is dropped. Rows for
// any other pair (a different week, or a caregiver who was scrolled out of
// view) are left completely untouched.
function upsertLogRows_(monthKey, records, coverage) {
  var sheet = getOrCreateSheet_(logSheetName_(monthKey), LOG_HEADERS);
  var existing = readLogRecords_(monthKey);

  // WellSky reuses ONE event id across every day of a recurring schedule, so
  // row_key alone collides: Monday's shift and Friday's shift of the same
  // weekly booking share it. Every day after the first would overwrite the one
  // before and only a single row of the week would survive. The date makes the
  // identity unique per actual shift.
  var keyOf = function (record) {
    return record.row_key
      ? String(record.row_key) + '|' + normalizeDateValue_(record.shift_date)
      : '';
  };

  var existingByKey = {};
  existing.forEach(function (record) {
    if (record.row_key) existingByKey[keyOf(record)] = record;
  });

  var isCovered = coverageIndexFor_(records, coverage);
  var incomingKeys = {};
  records.forEach(function (record) {
    if (record.row_key) incomingKeys[keyOf(record)] = true;
  });

  var kept = existing.filter(function (record) {
    // Anything this scan is about to write is handled by the merge below.
    if (record.row_key && incomingKeys[keyOf(record)]) return false;
    // Not a row this script created -- the office added it, so it is not ours
    // to delete even on a date the scan covered. Coverage says "WellSky is
    // authoritative for the shifts I read", not "nothing else may exist here".
    if (!isScannerRow_(record)) return true;
    // Outside this scan's coverage -- not ours to judge, leave it alone.
    return !isCovered(record);
  });

  var mergedIncoming = records.map(function (record) {
    var previous = record.row_key ? existingByKey[keyOf(record)] : null;
    return previous ? mergeRecord_(previous, record) : record;
  });

  var finalRows = sortRecordsForLog_(kept.concat(mergedIncoming));

  var headers = fullHeaderRow_(sheet);

  sheet.clearContents();
  sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
  if (finalRows.length) {
    // Force the text-ish columns to plain text BEFORE writing, so Sheets stops
    // helpfully reinterpreting them: "2:13pm" was being stored as a time value
    // (a fraction of a day) and read back as a Date on 1899-12-30, and a date
    // string likewise became a Date. Keeping them as text means what goes in is
    // exactly what comes back out.
    TEXT_COLUMNS.forEach(function (name) {
      var index = headers.indexOf(name);
      if (index >= 0) {
        sheet.getRange(2, index + 1, finalRows.length, 1).setNumberFormat('@');
      }
    });
    sheet.getRange(2, 1, finalRows.length, headers.length)
      .setValues(finalRows.map(function (record) {
        return rowValuesFor_(record, headers);
      }));
  }
  sheet.setFrozenRows(1);

  return records.length;
}

function readLogRecords_(monthKey) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(logSheetName_(monthKey));
  if (!sheet) return [];
  var lastRow = sheet.getLastRow();
  var lastColumn = sheet.getLastColumn();
  if (lastRow < 2 || lastColumn < 1) return [];

  // Read by the header row actually present rather than assuming LOG_HEADERS'
  // order, so this can't quietly misread a tab whose columns have been
  // reordered or that predates a column being added.
  var headerRow = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
  var values = sheet.getRange(2, 1, lastRow - 1, lastColumn).getValues();
  return values.map(function (row) {
    var record = {};
    headerRow.forEach(function (key, index) {
      if (key) record[String(key)] = row[index];
    });
    // Sheets may hand a date or time column back as a Date object rather than
    // the string that was written. Normalising here means every comparison,
    // sort and lookup downstream works on one consistent form -- otherwise a
    // re-scan would fail to recognise its own previously-written rows, and the
    // payroll notes would print raw Date objects.
    record.shift_date = normalizeDateValue_(record.shift_date);
    record.official_time_in = normalizeTimeValue_(record.official_time_in);
    record.official_time_out = normalizeTimeValue_(record.official_time_out);
    CLOCK_PUNCH_COLUMNS.forEach(function (name) {
      record[name] = normalizeClockPunchValue_(record[name], record.shift_date);
    });
    return record;
  });
}

function isDateLike_(value) {
  // Duck-typed rather than `instanceof Date`: instanceof compares against one
  // specific realm's Date constructor and quietly returns false for a Date
  // that came from anywhere else, which would send the value down the
  // String() path and produce "Mon Jul 27 2026 00:00:00 GMT..." instead.
  return Boolean(value) && typeof value.getTime === 'function';
}

function normalizeDateValue_(value) {
  if (isDateLike_(value)) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  return value === null || value === undefined ? '' : String(value);
}

// Sheets recognises "2:13pm" as a time and stores it as a fraction of a day,
// handing it back as a Date on its time epoch (1899-12-30). Left alone that
// surfaces in a payroll note as "Sat Dec 30 1899 14:13:00 GMT-0800 (Pacific
// Standard Time)". Reading it back through here restores the 12-hour form.
// (Newly written rows also get a plain-text column format so the coercion
// stops happening in the first place -- this covers rows already in the sheet.)
function normalizeTimeValue_(value) {
  if (isDateLike_(value)) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'h:mma').toLowerCase();
  }
  return value === null || value === undefined ? '' : String(value);
}

// The scanner drops a clock punch's leading date when it matches the shift's own
// date, since shift_date already says it -- but keeps it when it differs, which
// is how an overnight shift's clock-out stays visibly on the next day. Rows
// already in the sheet may predate that, and Sheets may hand one back as a Date,
// so the same rule is applied on the way in. Sharing one rule means a re-scan's
// merge can't quietly reformat a field it never actually read.
function stripRedundantDatePrefix_(value, isoDate) {
  var match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(.+)$/.exec(String(value).trim());
  if (!match || !isoDate) return String(value);
  var pad = function (part) { return part.length === 1 ? '0' + part : part; };
  var asIso = match[3] + '-' + pad(match[1]) + '-' + pad(match[2]);
  return asIso === String(isoDate) ? match[4] : String(value);
}

// A time with no date is stored on Sheets' own time epoch, 1899-12-30. That
// date is Sheets bookkeeping rather than anything observed in WellSky, so it
// must never reach a cell -- left in, it produces the "Sat Dec 30 1899" strings
// that used to show up in payroll notes.
var SHEETS_TIME_EPOCH_PREFIX = '12/30/1899 ';

function normalizeClockPunchValue_(value, isoDate) {
  if (isDateLike_(value)) {
    var formatted = Utilities.formatDate(
      value, Session.getScriptTimeZone(), 'MM/dd/yyyy hh:mm:ss a');
    value = formatted.indexOf(SHEETS_TIME_EPOCH_PREFIX) === 0
      ? formatted.slice(SHEETS_TIME_EPOCH_PREFIX.length)
      : formatted;
  }
  if (value === null || value === undefined) return '';
  return stripRedundantDatePrefix_(String(value), isoDate);
}

// "2026-07-29" -> "07/29/2026"
function formatMmDdYyyy_(isoDate) {
  var parts = String(isoDate).split('-');
  if (parts.length !== 3) return String(isoDate);
  return parts[1] + '/' + parts[2] + '/' + parts[0];
}

// WellSky pads every activity note with a bookkeeping parenthetical -- e.g.
// "(Added to shift that Occurs once on 07/27/2026 from 06:00 AM PDT to 08:00 AM
// PDT for Samson Pallapati; assigned to caregiver Natalia Williams)" -- often
// twice, once before the note text and once after. It repeats the shift, client
// and caregiver the payroll cell already identifies, so it's stripped out here
// and only the human-written part is kept. The full untouched note stays in the
// Log tab's `note` column for anyone who needs it.
function cleanActivityNote_(note) {
  if (note === null || note === undefined) return '';
  var text = String(note).trim();
  if (text === '' || text === '-') return '';
  text = text.replace(/\(\s*Added to shift[^)]*\)/gi, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  // WellSky's note text already opens with its own "Activity Note:" label, and
  // the grid cell adds one when it assembles the block -- which read as
  // "Activity Note: Activity Note: 07/18/26: No Shift as per Mom". Strip the
  // source's label so exactly one survives, the one this script controls.
  //
  // The + handles the label arriving more than once, and this runs AFTER the
  // parenthetical strip on purpose: WellSky sometimes puts "(Added to shift...)"
  // in front of the label, so anchoring to the start only works once that is
  // gone. The Log tab's `note` column still holds the full untouched text.
  // The leading [^A-Za-z0-9]* tolerates junk in front of the label -- a dash, a
  // colon, a bullet, or a fragment the parenthetical strip left behind. Without
  // it the ^ anchor fails and the label survives, which is not obvious from
  // looking at the cell.
  text = text.replace(/^(?:[^A-Za-z0-9]*activity\s*notes?\s*:\s*)+/i, '');
  return text.trim();
}

// ---- Payroll tab ----

// Builds the column layout: every date in the month in order, with a spacer
// column inserted between each Saturday and Sunday so weeks read separately.
function buildPayrollColumns_(monthKey) {
  var columns = [];
  var total = daysInMonth_(monthKey);
  for (var day = 1; day <= total; day++) {
    var date = isoDate_(monthKey, day);
    var weekday = weekdayIndexOf_(date);
    // Sunday starts a new week, so the divider goes just before it -- i.e.
    // between Saturday and Sunday. Not needed before the month's first column.
    if (weekday === 0 && columns.length > 0) {
      columns.push({ spacer: true });
    }
    columns.push({ spacer: false, date: date, weekday: WEEKDAY_NAMES[weekday] });
  }
  return columns;
}

function shortDateLabel_(isoDate) {
  var parts = isoDate.split('-');
  return parseInt(parts[1], 10) + '/' + parseInt(parts[2], 10); // "2026-07-05" -> "7/5"
}

// The two grid views are the same aggregation seen from opposite ends, so they
// share one function rather than drifting apart:
//
//   Payroll      -- axis = caregiver, note names the client
//   Client Hours -- axis = client,    note names the caregiver
//
// Swapping the axis is all sibling care needs. One caregiver covering two
// siblings 1-4pm is ONE cell in Payroll (3h, counted once -- they only worked
// three hours) and TWO cells in Client Hours (3h each -- each child received
// three hours of care). The dedup below is keyed within a cell, so pivoting
// makes it stop applying across siblings without any special case. Totals
// legitimately differ between the two tabs for those days.
function aggregateByCaregiverAndDate_(records) {
  return aggregateByAxisAndDate_(records, 'caregiver_name', 'client_name');
}

// Clients have no equivalent of WellSky's caregiver column, so there is no
// client roster to enumerate -- a client exists here only if they had a shift.
// The idle-caregiver placeholder rows carry client_name "-", which would
// otherwise become a phantom client, so they are dropped rather than plotted.
function aggregateByClientAndDate_(records) {
  var realShifts = records.filter(function (record) {
    return record.status !== 'no_shift';
  });
  return aggregateByAxisAndDate_(realShifts, 'client_name', 'caregiver_name');
}

// axis -> date -> { totalMinutes, statuses, noteLines, hasRealShift }
function aggregateByAxisAndDate_(records, axisField, counterpartField) {
  var byCaregiver = {};
  records.forEach(function (record) {
    var caregiver = record[axisField];
    var date = normalizeDateValue_(record.shift_date);
    if (!caregiver || !date) return;

    if (!byCaregiver[caregiver]) byCaregiver[caregiver] = {};
    if (!byCaregiver[caregiver][date]) {
      byCaregiver[caregiver][date] = {
        totalMinutes: 0,
        statuses: [],
        noteLines: [],
        hasRealShift: false,
        // Sibling care (Payroll axis): one caregiver looking after two siblings
        // in the same house over the exact same hours shows up as two separate
        // shifts with identical start AND end times. Those hours were only
        // worked once, so minutes are tracked PER DISTINCT TIME RANGE and
        // summed at the end -- deliberately not "first one wins", which would
        // zero out a real shift that happened to share its times with an
        // incomplete one processed just before it. Both clients still show in
        // the note. On the client axis siblings are separate cells, so this
        // only fires there if one client somehow had two identical shifts.
        minutesByTimeRange: {},
        timeRangeCounts: {},
        siblingCare: false
      };
    }
    var cell = byCaregiver[caregiver][date];
    cell.statuses.push(record.status);

    if (record.status === 'no_shift') return;
    cell.hasRealShift = true;

    var minutes = toMinutes_(record.duration_minutes);
    // For a missed clock-in/out this is the *scheduled* span rather than
    // hours worked -- shown in the note so the office can see what was
    // supposed to happen, while the cell total stays zero.
    var labelMinutes = toMinutes_(record.label_duration_minutes);
    var noteMinutes = labelMinutes !== null ? labelMinutes : minutes;

    var timeRangeKey = String(record.official_time_in) + '|' + String(record.official_time_out);
    cell.timeRangeCounts[timeRangeKey] = (cell.timeRangeCounts[timeRangeKey] || 0) + 1;
    if (cell.timeRangeCounts[timeRangeKey] > 1) cell.siblingCare = true;

    // A cancelled or unverified shift occupies its time range but earns no
    // hours. Recording it as 0 rather than skipping it matters for sibling
    // care: the range still has to be present so a completed shift sharing it
    // is not double-counted, and "highest wins" below then lets the completed
    // one's real hours through instead of the cancelled one's zero.
    var earned = contributesHours_(record.status) ? minutes : 0;
    if (earned !== null) {
      var existing = cell.minutesByTimeRange[timeRangeKey];
      if (existing === undefined || earned > existing) {
        cell.minutesByTimeRange[timeRangeKey] = earned;
      }
    }

    if (noteMinutes !== null) {
      // Per shift: date and the OTHER party, then the hours, then its activity
      // note if it has one -- hours first, note last:
      //   07/27/2026 (Kozuka-Ssenyan, Mia)
      //   9:00am - 4:00pm = 7h
      //   -----------------------------
      //   Activity Note: On a vacation with their father, July 22-31
      // Same shape whatever the status; the cell's own color already says
      // which shifts need follow-up, so the note doesn't repeat it. On the
      // client axis the parenthetical names the caregiver instead -- naming the
      // row's own subject would just repeat the row label.
      var block =
        formatMmDdYyyy_(date) + ' (' + (record[counterpartField] || 'unknown') + ')\n' +
        normalizeTimeValue_(record.official_time_in || '?') + ' - ' +
        normalizeTimeValue_(record.official_time_out || '?') +
        ' = ' + formatHoursMinutes_(noteMinutes);

      var activityNote = cleanActivityNote_(record.note);
      if (activityNote) {
        block += '\n' + NOTE_SEPARATOR + '\nActivity Note: ' + activityNote;
      }

      cell.noteLines.push(block);
    }
  });

  Object.keys(byCaregiver).forEach(function (caregiver) {
    Object.keys(byCaregiver[caregiver]).forEach(function (date) {
      var cell = byCaregiver[caregiver][date];
      cell.totalMinutes = Object.keys(cell.minutesByTimeRange).reduce(function (sum, key) {
        return sum + cell.minutesByTimeRange[key];
      }, 0);
    });
  });

  return byCaregiver;
}

function toMinutes_(value) {
  if (value === '' || value === null || value === undefined) return null;
  var number = Number(value);
  return isNaN(number) ? null : number;
}

// totalMinutes already counts only the shifts that earn hours (see
// contributesHours_), so any hours present are real hours worked -- show them,
// whatever else happened that day. The status is consulted only when there are
// none, to say WHY the day is empty. Deciding the whole cell from the winning
// status is what discarded a completed shift's hours whenever a cancellation
// shared the day with it.
function cellValueFor_(status, totalMinutes, hasRealShift) {
  if (!hasRealShift) return '-';
  // Every status now resolves to a number of hours: contributesHours_ has
  // already decided what counts, so a cancelled or unverified day arrives here
  // as zero rather than needing a special case. Upcoming and in-progress days
  // arrive as their scheduled span -- the projected hours -- and the colour is
  // what says those are not yet earned.
  return roundedDecimalHours_(totalMinutes);
}

// Caregivers down the left. Hours are what the caregiver worked, so sibling
// care counts once.
function rebuildPayrollSheet_(monthKey, scannedDates) {
  var records = readLogRecords_(monthKey);
  return rebuildGridSheet_(
    payrollSheetName_(monthKey),
    monthKey,
    'Caregiver',
    aggregateByCaregiverAndDate_(records),
    scannedDates
  );
}

// The same grid pivoted onto clients. Hours are what the client received, so
// two siblings each show the full span rather than sharing it.
function rebuildClientHoursSheet_(monthKey, scannedDates) {
  var records = readLogRecords_(monthKey);
  return rebuildGridSheet_(
    clientHoursSheetName_(monthKey),
    monthKey,
    'Client',
    aggregateByClientAndDate_(records),
    scannedDates
  );
}

// Snapshots the grid as it stands, keyed by row label + date rather than by
// position, so a caregiver appearing or leaving shifts rows without mispairing
// anything. Value, note AND background are captured: a day the scan didn't cover
// has to come back byte-identical, and a hand-picked colour is as much someone's
// work as a hand-typed number.
// What a date-header cell says, whichever form it comes back in.
//
// Sheets reads "9/22" as a DATE and stores it as one, so getValues() hands back
// a Date and a plain String() comparison against "9/22" never matches. That is
// exactly what broke preservation in the field: no header matched, so the map of
// which column holds which day came back empty, nothing was recognised as
// preservable, and the whole month was redrawn -- silently, because an empty map
// looks identical to a first-ever scan. New sheets avoid the coercion entirely
// (the header row is written as plain text below); this covers the ones already
// out there holding dates.
function headerLabelOf_(value) {
  if (isDateLike_(value)) {
    return (value.getMonth() + 1) + '/' + value.getDate();
  }
  return value === null || value === undefined ? '' : String(value).trim();
}

function readGridCells_(sheet, columns) {
  var lastRow = sheet.getLastRow();
  var lastColumn = sheet.getLastColumn();
  if (lastRow < 3 || lastColumn < 2) return {};

  var dateRow = sheet.getRange(1, 1, 1, lastColumn).getValues()[0];
  // The header shows "9/22", not an ISO date, so map the labels back.
  var dateByColumnIndex = {};
  columns.forEach(function (column) {
    if (column.spacer) return;
    var label = shortDateLabel_(column.date);
    for (var i = 1; i < dateRow.length; i++) {
      if (headerLabelOf_(dateRow[i]) === label) {
        dateByColumnIndex[i] = column.date;
        break;
      }
    }
  });

  var body = sheet.getRange(3, 1, lastRow - 2, lastColumn);
  var values = body.getValues();
  var notes = body.getNotes();
  var backgrounds = body.getBackgrounds();

  var previous = {};
  values.forEach(function (row, r) {
    var name = String(row[0] || '');
    if (!name) return;
    Object.keys(dateByColumnIndex).forEach(function (index) {
      var i = Number(index);
      previous[name + '|' + dateByColumnIndex[i]] = {
        value: row[i],
        note: (notes[r] && notes[r][i]) || '',
        background: (backgrounds[r] && backgrounds[r][i]) || null
      };
    });
  });
  return previous;
}

// `scannedDates` is the set of dates this scan actually read, as {iso: true}.
// Only those columns are recomputed; every other day is restored exactly as it
// was found.
//
// This grid used to be cleared and redrawn for the WHOLE MONTH on every scan,
// however few days were scanned -- so a one-day scan of the 28th erased a week
// of hand corrections and notes on the 21st-27th. Nothing is lost by keeping
// them: an unscanned day's Log rows did not change, so recomputing that column
// would produce exactly what is already there. The only thing preservation can
// possibly save is a human edit.
//
// Omitting scannedDates rebuilds everything, which is the right default for a
// deliberate full refresh.
function rebuildGridSheet_(sheetName, monthKey, axisHeader, byCaregiver, scannedDates) {
  var sheet = getOrCreateSheet_(sheetName, null);
  var columns = buildPayrollColumns_(monthKey);
  // Taken BEFORE the clear below, which is what destroys it.
  var previous = scannedDates ? readGridCells_(sheet, columns) : {};
  // clear() drops values and formatting but leaves cell notes behind, which
  // would strand an old hours breakdown on a cell whose data has since
  // changed -- so notes are cleared explicitly. The whole tab is rebuilt from
  // the Log tab each time, so its date/weekday header rows are always
  // rewritten fresh and can't drift or go missing.
  sheet.clear();
  sheet.clearNotes();

  var caregivers = Object.keys(byCaregiver).sort(function (a, b) {
    return a.toLowerCase() < b.toLowerCase() ? -1 : 1;
  });

  var width = columns.length + 1; // +1 for the row-label column

  // Header rows: dates across the top, weekday beneath each.
  var dateRow = [axisHeader];
  var weekdayRow = [''];
  columns.forEach(function (column) {
    dateRow.push(column.spacer ? '' : shortDateLabel_(column.date));
    weekdayRow.push(column.spacer ? '' : column.weekday);
  });
  // Plain text BEFORE the write, not after: "9/22" left in a default-formatted
  // cell is parsed as a date on the way in, and by then the string is gone.
  sheet.getRange(1, 1, 1, width).setNumberFormat('@');
  sheet.getRange(1, 1, 1, width).setValues([dateRow]).setFontWeight('bold');
  sheet.getRange(2, 1, 1, width).setValues([weekdayRow]).setFontWeight('bold');

  // Green across both header rows -- except the spacer columns, which stay grey
  // all the way to the top so each week reads as one block rather than having
  // its divider start halfway down the tab.
  var headerColors = [HEADER_COLOR];
  columns.forEach(function (column) {
    headerColors.push(column.spacer ? SPACER_COLOR : HEADER_COLOR);
  });
  sheet.getRange(1, 1, 2, width).setBackgrounds([headerColors.slice(), headerColors.slice()]);

  // Everything but the caregiver-name column is centered: a date, a weekday and
  // a decimal are all short enough that centering keeps the grid readable
  // column-wise. Names stay left-aligned, where they're easiest to scan down.
  sheet.getRange(1, 2, 2, columns.length).setHorizontalAlignment('center');

  applyPayrollColumnWidths_(sheet, columns);

  if (caregivers.length === 0) {
    sheet.setFrozenRows(2);
    sheet.setFrozenColumns(1);
    return 0;
  }

  var grid = [];
  var notes = [];
  var colors = [];
  // A1 references grouped by stripe colour, so every cell sharing one is set in
  // a single call rather than one API round trip per cell.
  var stripesByColor = {};

  caregivers.forEach(function (caregiver) {
    var rowValues = [caregiver];
    var rowNotes = [''];
    var rowColors = [null];

    columns.forEach(function (column) {
      if (column.spacer) {
        rowValues.push('');
        rowNotes.push('');
        rowColors.push(SPACER_COLOR); // visible divider between weeks
        return;
      }

      var cell = byCaregiver[caregiver][column.date];

      // Worked out for every cell, preserved ones included. Sheets offers no way
      // to READ a border back, so a stripe cannot be snapshotted and restored
      // like the value and background are -- but it is derived from the Log,
      // which has not changed for an unscanned day, so recomputing it gives
      // exactly what was there before.
      var stripe = cell ? secondaryStatusColor_(cell.statuses) : null;
      if (stripe) {
        var a1 = columnLetter_(rowValues.length + 1) + (grid.length + 3);
        if (!stripesByColor[stripe]) stripesByColor[stripe] = [];
        stripesByColor[stripe].push(a1);
      }

      // A day this scan did not read is put back exactly as it was found.
      var kept = scannedDates && !scannedDates[column.date]
        ? previous[caregiver + '|' + column.date]
        : null;
      if (kept) {
        rowValues.push(kept.value);
        rowNotes.push(kept.note);
        rowColors.push(kept.background);
        return;
      }

      if (!cell) {
        // No record at all for this caregiver/date -- e.g. a date that hasn't
        // been scanned yet, or one still in the future. Left blank rather than
        // "-", since "-" means "scanned, and they didn't work".
        rowValues.push('');
        rowNotes.push('');
        rowColors.push(null);
        return;
      }

      var status = mostUrgentStatus_(cell.statuses);
      rowValues.push(cellValueFor_(status, cell.totalMinutes, cell.hasRealShift));
      // Blank line between shifts: each entry is already two lines, so without
      // the gap a caregiver with two clients reads as one four-line blur.
      rowNotes.push(cell.noteLines.join('\n\n'));
      rowColors.push(STATUS_COLORS[status] || null);
    });

    grid.push(rowValues);
    notes.push(rowNotes);
    colors.push(rowColors);
  });

  var body = sheet.getRange(3, 1, grid.length, width);
  body.setValues(grid);
  body.setNotes(notes);
  body.setBackgrounds(colors);
  sheet.getRange(3, 2, grid.length, columns.length).setHorizontalAlignment('center');

  // One call per distinct colour rather than one per cell. sheet.clear() above
  // already removed any previous borders, so only the bottom edge is set here
  // and the other three are left alone.
  Object.keys(stripesByColor).forEach(function (color) {
    sheet.getRangeList(stripesByColor[color]).setBorder(
      null, null, true, null, null, null, color, SpreadsheetApp.BorderStyle.SOLID_THICK);
  });

  sheet.setFrozenRows(2);
  sheet.setFrozenColumns(1);
  return caregivers.length;
}

// Set after the header rows are written, and before the early return for a
// month with no caregivers yet -- an empty tab still shows its date columns, so
// they need to be the right width too.
function applyPayrollColumnWidths_(sheet, columns) {
  columns.forEach(function (column, index) {
    var columnNumber = index + 2; // +1 for the caregiver column, +1 for 1-based
    sheet.setColumnWidth(
      columnNumber,
      column.spacer ? SPACER_COLUMN_WIDTH : DATE_COLUMN_WIDTH
    );
  });
}

// ---- Entry point ----

function jsonOutput_(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

// Open the Web App URL in a browser to see which version is actually live.
// A published Web App keeps serving the last DEPLOYED version, so editing and
// saving the script changes nothing until a new deployment version is
// published -- this makes that difference visible instead of leaving you to
// infer it from missing tabs.
function doGet(e) {
  var params = (e && e.parameter) || {};
  // The Shift Verification app is served from this same deployment, so its
  // URL is this one with ?app=verify. serveVerificationApp_ lives in the
  // project's other script file; leaving this route out takes the app offline.
  if (params.app === 'verify') return serveVerificationApp_();

  return jsonOutput_({
    ok: true,
    script_version: SCRIPT_VERSION,
    build: CODE_GS_BUILD,
    log_headers: LOG_HEADERS,
    message: 'THC WellSky Shift Log — Apps Script is deployed and reachable.'
  });
}

function doPost(e) {
  var payload = JSON.parse(e.postData.contents);
  var records = Array.isArray(payload) ? payload : payload.records || [];
  // Says which slice of WellSky this scan actually read, so the delete rule
  // below can be scoped to it. Absent on an older extension, which only ever
  // sent whole-schedule scans -- hence the 'schedule' default.
  var coverage = (!Array.isArray(payload) && payload.coverage) || null;

  // Group by month so a scan spanning a month boundary files each row in the
  // right pair of tabs.
  var byMonth = {};
  var undated = 0;
  records.forEach(function (record) {
    var monthKey = monthKeyOf_(record.shift_date);
    if (!monthKey) {
      undated++;
      return;
    }
    if (!byMonth[monthKey]) byMonth[monthKey] = [];
    byMonth[monthKey].push(record);
  });

  // A scan that found NOTHING still read something. Without this, a client
  // whose whole week was cancelled sends zero rows, no month is opened, and
  // the stale cells stay on the grid looking like hours nobody ever worked.
  // The declared coverage is what says those days were genuinely looked at.
  ((coverage && coverage.dates) || []).forEach(function (date) {
    var monthKey = monthKeyOf_(normalizeDateValue_(date));
    if (monthKey && !byMonth[monthKey]) byMonth[monthKey] = [];
  });

  var written = 0;
  var monthsTouched = [];
  Object.keys(byMonth).sort().forEach(function (monthKey) {
    // Before anything is written: adopt a tab left over from the old
    // "2026-07 Log" naming, so previously-scanned rows carry over instead of
    // being stranded in an orphaned tab next to a newly-created one.
    migrateLegacyTabNames_(monthKey);
    written += upsertLogRows_(monthKey, byMonth[monthKey], coverage);
    // Exactly the days this scan read. Every other day's grid cells are left
    // alone, so a one-day scan cannot disturb the rest of the month.
    //
    // Taken from the scan's declared coverage where it gave one, NOT from the
    // rows it returned: a day the client had no shift on produces no row, yet
    // it is precisely the day whose now-stale cell has to be redrawn.
    var scannedDates = {};
    byMonth[monthKey].forEach(function (record) {
      var date = normalizeDateValue_(record.shift_date);
      if (date) scannedDates[date] = true;
    });
    ((coverage && coverage.dates) || []).forEach(function (date) {
      var normalized = normalizeDateValue_(date);
      if (normalized && monthKeyOf_(normalized) === monthKey) scannedDates[normalized] = true;
    });
    rebuildPayrollSheet_(monthKey, scannedDates);
    rebuildClientHoursSheet_(monthKey, scannedDates);
    monthsTouched.push(monthLabelOf_(monthKey));
  });

  return jsonOutput_({
    ok: true,
    script_version: SCRIPT_VERSION,
    build: CODE_GS_BUILD,
    written: written,
    // Surfaced rather than silently swallowed: a record with no parseable
    // shift_date has no month to file under, so it is not written anywhere.
    skipped_undated: undated,
    months: monthsTouched
  });
}
