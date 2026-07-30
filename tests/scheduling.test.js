/**
 * tests/scheduling.test.js
 *
 * Tests for the isDueForCheck scheduling logic. This function is pure —
 * it takes an activity object and returns boolean — so it doesn't need
 * the database to be initialized.
 *
 * Run: node tests/scheduling.test.js
 */

'use strict';

// isDueForCheck is exported from database.js, but that module defers
// the `require('better-sqlite3')` to inside init(), so we can require
// the module without having better-sqlite3 installed.
const { isDueForCheck } = require('../database');

let passed = 0;
let failed = 0;

function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label); if (detail) console.log('    ' + detail); }
}

function describe(name, fn) { console.log('\n' + name); fn(); }

function ago(ms) {
  return new Date(Date.now() - ms).toISOString();
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

// ---------------------------------------------------------------------------
// Time-based frequencies
// ---------------------------------------------------------------------------

describe('isDueForCheck: never checked → always due', () => {
  assert(
    isDueForCheck({ check_frequency: '15m', last_checked_at: null }),
    'due when never checked (15m)'
  );
  assert(
    isDueForCheck({ check_frequency: '1h', last_checked_at: null }),
    'due when never checked (1h)'
  );
  assert(
    isDueForCheck({ check_frequency: 'daily', last_checked_at: null }),
    'due when never checked (daily)'
  );
});

describe('isDueForCheck: 1m frequency (testing)', () => {
  assert(
    isDueForCheck({ check_frequency: '1m', last_checked_at: ago(2 * MINUTE) }),
    'due when last checked 2 min ago'
  );
  assert(
    !isDueForCheck({ check_frequency: '1m', last_checked_at: ago(30 * 1000) }),
    'not due when last checked 30 seconds ago'
  );
});

describe('isDueForCheck: 15m frequency', () => {
  assert(
    isDueForCheck({ check_frequency: '15m', last_checked_at: ago(16 * MINUTE) }),
    'due when last checked 16 min ago'
  );
  assert(
    !isDueForCheck({ check_frequency: '15m', last_checked_at: ago(10 * MINUTE) }),
    'not due when last checked 10 min ago'
  );
});

describe('isDueForCheck: 30m frequency', () => {
  assert(
    isDueForCheck({ check_frequency: '30m', last_checked_at: ago(31 * MINUTE) }),
    'due when last checked 31 min ago'
  );
  assert(
    !isDueForCheck({ check_frequency: '30m', last_checked_at: ago(20 * MINUTE) }),
    'not due when last checked 20 min ago'
  );
});

describe('isDueForCheck: 1h frequency', () => {
  assert(
    isDueForCheck({ check_frequency: '1h', last_checked_at: ago(61 * MINUTE) }),
    'due when last checked 61 min ago'
  );
  assert(
    !isDueForCheck({ check_frequency: '1h', last_checked_at: ago(30 * MINUTE) }),
    'not due when last checked 30 min ago'
  );
});

describe('isDueForCheck: 4h frequency', () => {
  assert(
    isDueForCheck({ check_frequency: '4h', last_checked_at: ago(4 * HOUR + MINUTE) }),
    'due when last checked 4h+ ago'
  );
  assert(
    !isDueForCheck({ check_frequency: '4h', last_checked_at: ago(2 * HOUR) }),
    'not due when last checked 2h ago'
  );
});

describe('isDueForCheck: daily frequency', () => {
  assert(
    isDueForCheck({ check_frequency: 'daily', last_checked_at: ago(25 * HOUR) }),
    'due when last checked 25h ago'
  );
  assert(
    !isDueForCheck({ check_frequency: 'daily', last_checked_at: ago(12 * HOUR) }),
    'not due when last checked 12h ago'
  );
});

// ---------------------------------------------------------------------------
// Weekly frequency
// ---------------------------------------------------------------------------

describe('isDueForCheck: weekly — correct day', () => {
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const today = dayNames[new Date().getDay()];

  assert(
    isDueForCheck({
      check_frequency: 'weekly',
      check_days: JSON.stringify([today]),
      last_checked_at: null,
    }),
    `due on today (${today}) when never checked`
  );
});

describe('isDueForCheck: weekly — wrong day', () => {
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const todayIdx = new Date().getDay();
  const tomorrow = dayNames[(todayIdx + 1) % 7];

  assert(
    !isDueForCheck({
      check_frequency: 'weekly',
      check_days: JSON.stringify([tomorrow]),
      last_checked_at: null,
    }),
    `not due on ${tomorrow} when today is ${dayNames[todayIdx]}`
  );
});

describe('isDueForCheck: weekly — already checked today', () => {
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const today = dayNames[new Date().getDay()];

  assert(
    !isDueForCheck({
      check_frequency: 'weekly',
      check_days: JSON.stringify([today]),
      last_checked_at: new Date().toISOString(), // just now
    }),
    'not due when already checked today (weekly only runs once per scheduled day)'
  );
});

describe('isDueForCheck: weekly — empty check_days', () => {
  assert(
    !isDueForCheck({
      check_frequency: 'weekly',
      check_days: JSON.stringify([]),
      last_checked_at: null,
    }),
    'not due when check_days is empty array'
  );
  assert(
    !isDueForCheck({
      check_frequency: 'weekly',
      check_days: null,
      last_checked_at: null,
    }),
    'not due when check_days is null'
  );
});

describe('isDueForCheck: weekly — case-insensitive day names', () => {
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const today = dayNames[new Date().getDay()];
  const todayCapitalized = today.charAt(0).toUpperCase() + today.slice(1);

  assert(
    isDueForCheck({
      check_frequency: 'weekly',
      check_days: JSON.stringify([todayCapitalized]),
      last_checked_at: null,
    }),
    `case-insensitive: "${todayCapitalized}" matches today`
  );
});

describe('isDueForCheck: weekly — multiple days', () => {
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const today = dayNames[new Date().getDay()];
  const tomorrow = dayNames[(new Date().getDay() + 1) % 7];

  assert(
    isDueForCheck({
      check_frequency: 'weekly',
      check_days: JSON.stringify([tomorrow, today]),
      last_checked_at: null,
    }),
    `due when today is one of multiple scheduled days`
  );
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('isDueForCheck: invalid frequency', () => {
  assert(
    !isDueForCheck({ check_frequency: 'invalid', last_checked_at: null }),
    'returns false for unrecognized frequency'
  );
});

console.log('\n' + '='.repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(50));
process.exit(failed === 0 ? 0 : 1);
