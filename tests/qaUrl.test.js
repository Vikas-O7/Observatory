/**
 * tests/qaUrl.test.js
 */
'use strict';

const { appendQueryParam, applyQaParam, isQaConfigured } = require('../qaUrl');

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

describe('appendQueryParam', () => {
  assert(
    appendQueryParam('https://example.com/page', 'at_qa_mode', 'true') ===
      'https://example.com/page?at_qa_mode=true',
    'adds ?key=value to clean URL'
  );
  assert(
    appendQueryParam('https://example.com/page?foo=bar', 'at_qa_mode', 'true') ===
      'https://example.com/page?foo=bar&at_qa_mode=true',
    'adds &key=value when URL already has query params'
  );
  assert(
    appendQueryParam('https://example.com/page?at_qa_mode=custom', 'at_qa_mode', 'true') ===
      'https://example.com/page?at_qa_mode=custom',
    'respects existing value of the same key (does not overwrite)'
  );
  assert(
    appendQueryParam('https://example.com/#hash', 'at_qa_mode', 'true') ===
      'https://example.com/?at_qa_mode=true#hash',
    'preserves URL fragment'
  );
  assert(
    appendQueryParam('not a url', 'at_qa_mode', 'true') === 'not a url',
    'returns input unchanged for non-URL strings'
  );
  assert(
    appendQueryParam('', 'at_qa_mode', 'true') === '',
    'returns empty string as-is'
  );
  assert(
    appendQueryParam('https://example.com/', '', 'true') === 'https://example.com/',
    'returns URL unchanged when key is empty'
  );
});

describe('applyQaParam (reads env)', () => {
  const r1 = applyQaParam('https://example.com/', { QA_PARAM_KEY: 'at_qa_mode', QA_PARAM_VALUE: 'true' });
  assert(r1.applied === true, 'applied=true when env configured');
  assert(r1.url === 'https://example.com/?at_qa_mode=true', 'URL has QA param');

  const r2 = applyQaParam('https://example.com/', {});
  assert(r2.applied === false, 'applied=false when env not configured');
  assert(r2.url === 'https://example.com/', 'URL unchanged when no QA config');

  const r3 = applyQaParam('https://example.com/?at_qa_mode=x', {
    QA_PARAM_KEY: 'at_qa_mode',
    QA_PARAM_VALUE: 'true',
  });
  assert(
    r3.applied === false,
    'applied=false when URL already has the key (respects author intent)'
  );
});

describe('isQaConfigured', () => {
  assert(isQaConfigured({ QA_PARAM_KEY: 'x' }) === true, 'true when key is set');
  assert(isQaConfigured({}) === false, 'false when nothing is set');
  assert(isQaConfigured({ QA_PARAM_KEY: '' }) === false, 'false when key is empty string');
});

console.log('\n' + '='.repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(50));
process.exit(failed === 0 ? 0 : 1);
