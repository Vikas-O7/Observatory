/**
 * tests/validationStatus.test.js
 *
 * Zero-dependency tests for the validation status classifier.
 * Run: node tests/validationStatus.test.js
 */

'use strict';

const { STATUS, IMPACT, classify } = require('../validationStatus');

let passed = 0;
let failed = 0;

function assert(cond, label, detail) {
  if (cond) {
    passed++;
    console.log('  ✓ ' + label);
  } else {
    failed++;
    console.log('  ✗ ' + label);
    if (detail) console.log('    ' + detail);
  }
}

function describe(name, fn) {
  console.log('\n' + name);
  fn();
}

const empty = () => ({ CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [] });

describe('classify: navigation failure', () => {
  const r = classify({
    navigation: { ok: false, error: 'net::ERR_CONNECTION_TIMED_OUT', attempts: 3 },
    expectedActivityId: '1',
    deliveredActivities: [],
    missing: empty(),
    unreachable: empty(),
    hadCode: true,
    qaParamConfigured: true,
  });
  assert(r.status === STATUS.NAVIGATION_FAILED, 'status is NAVIGATION_FAILED');
  assert(r.impact === IMPACT.OPERATIONAL, 'impact is Operational Issue');
  assert(r.alertable === false, 'not alerted as activity break');
  assert(r.reason.includes('attempts'), 'reason mentions attempts');
});

describe('classify: activity had no custom code', () => {
  const r = classify({
    navigation: { ok: true, attempts: 1 },
    expectedActivityId: '1',
    deliveredActivities: [],
    missing: empty(),
    unreachable: empty(),
    hadCode: false,
    qaParamConfigured: false,
  });
  assert(r.status === STATUS.NO_CODE, 'status is NO_CODE');
  assert(r.impact === IMPACT.OK, 'impact is No Issues');
  assert(r.alertable === false, 'not alerted');
});

describe('classify: activity did not deliver, with QA configured', () => {
  const r = classify({
    navigation: { ok: true, attempts: 1 },
    expectedActivityId: '999',
    deliveredActivities: [{ activityId: '1' }, { activityId: '2' }],
    missing: empty(),
    unreachable: empty(),
    hadCode: true,
    qaParamConfigured: true,
  });
  assert(r.status === STATUS.NOT_DELIVERED, 'status is NOT_DELIVERED');
  assert(r.impact === IMPACT.ADVISORY, 'impact is Advisory');
  assert(r.alertable === false, 'not alerted');
  assert(
    r.reason.includes('QA parameter is configured'),
    'reason mentions QA audience troubleshooting hint'
  );
});

describe('classify: activity did not deliver, without QA configured', () => {
  const r = classify({
    navigation: { ok: true, attempts: 1 },
    expectedActivityId: '999',
    deliveredActivities: [],
    missing: empty(),
    unreachable: empty(),
    hadCode: true,
    qaParamConfigured: false,
  });
  assert(r.status === STATUS.NOT_DELIVERED, 'status is NOT_DELIVERED');
  assert(r.reason.includes('No QA parameter'), 'reason suggests configuring QA');
});

describe('classify: delivered and healthy', () => {
  const r = classify({
    navigation: { ok: true, attempts: 1 },
    expectedActivityId: '1',
    deliveredActivities: [{ activityId: '1' }],
    missing: empty(),
    unreachable: empty(),
    hadCode: true,
    qaParamConfigured: true,
  });
  assert(r.status === STATUS.DELIVERED_AND_HEALTHY, 'status is DELIVERED_AND_HEALTHY');
  assert(r.impact === IMPACT.OK, 'impact is No Issues');
  assert(r.alertable === false, 'not alerted');
});

describe('classify: delivered but CSS selectors missing (Moderate)', () => {
  const r = classify({
    navigation: { ok: true, attempts: 1 },
    expectedActivityId: '1',
    deliveredActivities: [{ activityId: '1' }],
    missing: { CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] },
    unreachable: empty(),
    hadCode: true,
    qaParamConfigured: true,
  });
  assert(r.status === STATUS.DELIVERED_BUT_SELECTORS_MISSING, 'status is correct');
  assert(r.impact === IMPACT.MODERATE, 'impact is Moderate (no JS selectors missing)');
  assert(r.alertable === true, 'IS alerted');
});

describe('classify: delivered but JS selector missing (Critical)', () => {
  const r = classify({
    navigation: { ok: true, attempts: 1 },
    expectedActivityId: '1',
    deliveredActivities: [{ activityId: '1' }],
    missing: {
      CSS_Selectors: [],
      IDs_Selectors: [],
      JavaScript_Selectors: ["document.querySelector('.cta')"],
    },
    unreachable: empty(),
    hadCode: true,
    qaParamConfigured: true,
  });
  assert(r.impact === IMPACT.CRITICAL, 'impact is Critical when JS selectors missing');
  assert(r.alertable === true, 'IS alerted');
});

describe('classify: all missing selectors are unreachable (cross-origin iframes)', () => {
  const missing = { CSS_Selectors: ['.foo'], IDs_Selectors: ['bar'], JavaScript_Selectors: [] };
  const unreachable = {
    CSS_Selectors: ['.foo'],
    IDs_Selectors: ['bar'],
    JavaScript_Selectors: [],
  };
  const r = classify({
    navigation: { ok: true, attempts: 1 },
    expectedActivityId: '1',
    deliveredActivities: [{ activityId: '1' }],
    missing,
    unreachable,
    hadCode: true,
    qaParamConfigured: true,
  });
  assert(r.status === STATUS.PARTIALLY_UNCHECKABLE, 'status is PARTIALLY_UNCHECKABLE');
  assert(r.impact === IMPACT.UNKNOWN, 'impact is Unknown');
  assert(r.alertable === false, 'NOT alerted — we cannot be sure');
});

describe('classify: string/number activity id coercion', () => {
  const r = classify({
    navigation: { ok: true, attempts: 1 },
    expectedActivityId: 12345,
    deliveredActivities: [{ activityId: '12345' }],
    missing: empty(),
    unreachable: empty(),
    hadCode: true,
    qaParamConfigured: false,
  });
  assert(
    r.status === STATUS.DELIVERED_AND_HEALTHY,
    'numeric expected id matches string-id in delivery data'
  );
});

console.log('\n' + '='.repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(50));
process.exit(failed === 0 ? 0 : 1);
