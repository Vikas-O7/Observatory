/**
 * tests/selectorExtractor.test.js
 *
 * Zero-dependency test harness for the selector extractor. Run with:
 *
 *   node tests/selectorExtractor.test.js
 *
 * Exits with status 0 on success, 1 on any failure.
 */

'use strict';

const { extractSelectors, _internals } = require('../selectorExtractor');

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

function arrayEqualSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

function describe(name, fn) {
  console.log('\n' + name);
  fn();
}

// ---------------------------------------------------------------------------
// Fixtures — representative of what Target activities actually contain
// ---------------------------------------------------------------------------

const FIXTURE_SIMPLE_STYLE = {
  'Experience A': [
    `<style>
      .hero-banner { color: red; }
      .hero-banner .title { font-weight: bold; }
      #main-cta { background: blue; }
    </style>`,
  ],
};

const FIXTURE_SIMPLE_SCRIPT = {
  'Experience A': [
    `<script>
      var el = document.querySelector('.promo-banner');
      if (el) el.style.display = 'block';
      var btn = document.getElementById('submit-btn');
      var items = document.getElementsByClassName('product-card');
    </script>`,
  ],
};

const FIXTURE_MEDIA_QUERIES = {
  'Experience A': [
    `<style>
      .header { padding: 10px; }
      @media (max-width: 768px) {
        .header { padding: 5px; }
        .header .logo { width: 80px; }
      }
      @keyframes slideIn {
        from { transform: translateX(-100%); }
        to { transform: translateX(0); }
      }
      .slide-target { animation: slideIn 0.3s; }
    </style>`,
  ],
};

const FIXTURE_JQUERY = {
  'Experience A': [
    `<script>
      $('.newsletter-cta').on('click', function() {});
      jQuery('#signup-form').submit();
      $(document).ready(function() {});
      $(function() { console.log('ready'); });
    </script>`,
  ],
};

const FIXTURE_MULTIPLE_EXPERIENCES = {
  'Experience A': [
    `<style>.variant-a { color: red; }</style>`,
  ],
  'Experience B': [
    `<style>.variant-b { color: blue; }</style>`,
    `<script>document.querySelector('.variant-b-cta');</script>`,
  ],
};

const FIXTURE_COMPLEX_SELECTORS = {
  'Experience A': [
    `<style>
      .nav > .item + .item { margin-left: 10px; }
      .card:not(.featured) { opacity: 0.8; }
      .list-item:nth-child(2n) { background: #eee; }
      [data-testid="hero"] { border: 1px solid #000; }
      .a, .b, .c { color: red; }
    </style>`,
  ],
};

const FIXTURE_COMMENTS_AND_EDGE_CASES = {
  'Experience A': [
    `<style>
      /* Comment with .fake-selector inside */
      .real-selector { color: red; }
      /* multi
         line
         .also-fake */
      #real-id { font-size: 14px; }
    </style>`,
  ],
};

const FIXTURE_EMPTY_AND_MALFORMED = {
  'Experience A': [
    '',
    '<style></style>',
    '<script></script>',
    null,
  ],
};

const FIXTURE_NO_SCRIPT_OR_STYLE = {
  'Experience A': [
    `<div class="hero">Just plain HTML with <b>no</b> script or style tags.</div>`,
  ],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('extractSelectors: simple <style> block', () => {
  const result = extractSelectors(FIXTURE_SIMPLE_STYLE);
  assert(
    arrayEqualSet(result.CSS_Selectors, [
      '.hero-banner',
      '.hero-banner .title',
      '#main-cta',
    ]),
    'extracts all top-level CSS selectors',
    'got: ' + JSON.stringify(result.CSS_Selectors)
  );
  assert(
    arrayEqualSet(result.IDs_Selectors, ['main-cta']),
    'extracts bare ID names (no leading #)',
    'got: ' + JSON.stringify(result.IDs_Selectors)
  );
  assert(
    result.JavaScript_Selectors.length === 0,
    'returns no JS selectors when there is no <script>'
  );
});

describe('extractSelectors: simple <script> block', () => {
  const result = extractSelectors(FIXTURE_SIMPLE_SCRIPT);
  assert(
    result.JavaScript_Selectors.length === 3,
    'captures all three JS call expressions',
    'got: ' + JSON.stringify(result.JavaScript_Selectors)
  );
  assert(
    result.JavaScript_Selectors.some((c) => c.includes('.promo-banner')),
    'includes querySelector call'
  );
  assert(
    result.JavaScript_Selectors.some((c) => c.includes('submit-btn')),
    'includes getElementById call'
  );
  assert(
    result.CSS_Selectors.includes('.promo-banner'),
    'querySelector arg ends up in CSS_Selectors for DOM checking'
  );
  assert(
    result.IDs_Selectors.includes('submit-btn'),
    'getElementById arg ends up in IDs_Selectors'
  );
  assert(
    result.CSS_Selectors.includes('.product-card'),
    'getElementsByClassName arg becomes a .class CSS selector'
  );
});

describe('extractSelectors: @media rules kept, @keyframes stripped', () => {
  const result = extractSelectors(FIXTURE_MEDIA_QUERIES);
  assert(
    result.CSS_Selectors.includes('.header'),
    'keeps top-level selectors'
  );
  assert(
    result.CSS_Selectors.includes('.header .logo'),
    'keeps selectors nested inside @media'
  );
  assert(
    result.CSS_Selectors.includes('.slide-target'),
    'keeps selectors that appear after @keyframes'
  );
  assert(
    !result.CSS_Selectors.some((s) => s === 'from' || s === 'to' || s.includes('%')),
    '@keyframes stops (from/to/50%) are NOT treated as selectors',
    'got: ' + JSON.stringify(result.CSS_Selectors)
  );
});

describe('extractSelectors: jQuery-style calls', () => {
  const result = extractSelectors(FIXTURE_JQUERY);
  assert(
    result.CSS_Selectors.includes('.newsletter-cta'),
    'captures $(\'...\') selector'
  );
  assert(
    result.CSS_Selectors.includes('#signup-form'),
    'captures jQuery(\'...\') selector'
  );
  assert(
    !result.CSS_Selectors.includes('document'),
    'does NOT treat $(document) as a selector'
  );
  assert(
    !result.JavaScript_Selectors.some((c) => /\$\s*\(\s*function/.test(c)),
    'does NOT treat $(function) as a selector call'
  );
});

describe('extractSelectors: multiple experiences merge correctly', () => {
  const result = extractSelectors(FIXTURE_MULTIPLE_EXPERIENCES);
  assert(
    result.CSS_Selectors.includes('.variant-a'),
    'includes selectors from Experience A'
  );
  assert(
    result.CSS_Selectors.includes('.variant-b'),
    'includes selectors from Experience B'
  );
  assert(
    result.JavaScript_Selectors.length === 1,
    'includes JS call from Experience B only'
  );
});

describe('extractSelectors: complex CSS selectors preserved verbatim', () => {
  const result = extractSelectors(FIXTURE_COMPLEX_SELECTORS);
  assert(
    result.CSS_Selectors.includes('.nav > .item + .item'),
    'preserves combinators (> and +)'
  );
  assert(
    result.CSS_Selectors.includes('.card:not(.featured)'),
    'preserves pseudo-classes with parenthesized args'
  );
  assert(
    result.CSS_Selectors.includes('.list-item:nth-child(2n)'),
    'preserves :nth-child()'
  );
  assert(
    result.CSS_Selectors.includes('[data-testid="hero"]'),
    'preserves attribute selectors'
  );
  assert(
    result.CSS_Selectors.includes('.a') &&
      result.CSS_Selectors.includes('.b') &&
      result.CSS_Selectors.includes('.c'),
    'splits comma-separated selector lists'
  );
});

describe('extractSelectors: comments are ignored', () => {
  const result = extractSelectors(FIXTURE_COMMENTS_AND_EDGE_CASES);
  assert(
    result.CSS_Selectors.includes('.real-selector'),
    'finds real selectors'
  );
  assert(
    !result.CSS_Selectors.some((s) => s.includes('fake')),
    'does not extract anything from inside CSS comments'
  );
  assert(
    result.IDs_Selectors.includes('real-id'),
    'finds real IDs'
  );
});

describe('extractSelectors: empty/malformed input is safe', () => {
  const result = extractSelectors(FIXTURE_EMPTY_AND_MALFORMED);
  assert(
    Array.isArray(result.CSS_Selectors) &&
      Array.isArray(result.IDs_Selectors) &&
      Array.isArray(result.JavaScript_Selectors),
    'returns arrays for all three categories'
  );
  assert(
    result.CSS_Selectors.length === 0 &&
      result.IDs_Selectors.length === 0 &&
      result.JavaScript_Selectors.length === 0,
    'extracts nothing from empty/malformed input, does not throw'
  );
});

describe('extractSelectors: HTML without <script>/<style> yields nothing', () => {
  const result = extractSelectors(FIXTURE_NO_SCRIPT_OR_STYLE);
  assert(
    result.CSS_Selectors.length === 0,
    'does not mine selectors from inline class attributes (by design)'
  );
});

describe('extractSelectors: determinism', () => {
  const r1 = extractSelectors(FIXTURE_COMPLEX_SELECTORS);
  const r2 = extractSelectors(FIXTURE_COMPLEX_SELECTORS);
  const r3 = extractSelectors(FIXTURE_COMPLEX_SELECTORS);
  assert(
    JSON.stringify(r1) === JSON.stringify(r2) &&
      JSON.stringify(r2) === JSON.stringify(r3),
    'same input produces byte-identical output across calls'
  );
});

describe('extractSelectors: deduplication within categories', () => {
  const input = {
    'Experience A': [
      `<style>.same { color: red; } .same { color: blue; }</style>`,
      `<script>document.querySelector('.same');</script>`,
    ],
  };
  const result = extractSelectors(input);
  const sameCount = result.CSS_Selectors.filter((s) => s === '.same').length;
  assert(
    sameCount === 1,
    `.same appears exactly once in CSS_Selectors (got ${sameCount})`
  );
});

describe('extractSelectors: null/undefined input is safe', () => {
  assert(
    extractSelectors(null).CSS_Selectors.length === 0,
    'null input returns empty result'
  );
  assert(
    extractSelectors(undefined).CSS_Selectors.length === 0,
    'undefined input returns empty result'
  );
  assert(
    extractSelectors({}).CSS_Selectors.length === 0,
    'empty object returns empty result'
  );
});

describe('internals: findMatchingBrace respects strings', () => {
  const { findMatchingBrace } = _internals;
  const src = '{ "a": "has } in string" }';
  const idx = findMatchingBrace(src, 0);
  assert(idx === src.length - 1, 'finds the final } even with } inside strings');
});

describe('extractSelectors: Unresolved_JS_Calls — dynamic argument detection', () => {
  const input = {
    'Experience A': [
      `<script>
        var sel = '.dynamic';
        document.querySelector(sel);
        document.querySelector(\`.prefix-\${suffix}\`);
        document.querySelector('.static');
        document.getElementById(varId);
        $(dynamicJq);
        $(document).ready(function(){});
        $(window);
      </script>`,
    ],
  };
  const result = extractSelectors(input);

  assert(
    Array.isArray(result.Unresolved_JS_Calls),
    'Unresolved_JS_Calls is always an array'
  );
  assert(
    result.Unresolved_JS_Calls.some((c) => /querySelector\s*\(\s*sel\s*\)/.test(c)),
    'detects querySelector with bare variable argument'
  );
  assert(
    result.Unresolved_JS_Calls.some((c) => c.includes('`')),
    'detects template-literal-with-interpolation argument'
  );
  assert(
    result.Unresolved_JS_Calls.some((c) => /getElementById\s*\(\s*varId\s*\)/.test(c)),
    'detects getElementById with variable argument'
  );
  assert(
    result.Unresolved_JS_Calls.some((c) => /\$\s*\(\s*dynamicJq\s*\)/.test(c)),
    'detects jQuery $() with variable argument'
  );
  assert(
    !result.Unresolved_JS_Calls.some((c) => /\$\s*\(\s*document\s*\)/.test(c)),
    'does NOT flag $(document) as unresolved'
  );
  assert(
    !result.Unresolved_JS_Calls.some((c) => /\$\s*\(\s*window\s*\)/.test(c)),
    'does NOT flag $(window) as unresolved'
  );
  assert(
    result.CSS_Selectors.includes('.static'),
    'static-literal calls still resolve into CSS_Selectors (unchanged behavior)'
  );
});

describe('extractSelectors: Unresolved_JS_Calls empty on clean code', () => {
  const input = {
    'Experience A': [
      `<script>document.querySelector('.clean');</script>`,
    ],
  };
  const result = extractSelectors(input);
  assert(
    result.Unresolved_JS_Calls.length === 0,
    'no unresolved calls when all arguments are static literals'
  );
});

describe('extractSelectors: Unresolved_JS_Calls deduped', () => {
  const input = {
    'Experience A': [
      `<script>
        document.querySelector(x);
        document.querySelector(x);
      </script>`,
    ],
  };
  const result = extractSelectors(input);
  const dupes = result.Unresolved_JS_Calls.filter((c) => /querySelector\s*\(\s*x\s*\)/.test(c));
  assert(dupes.length === 1, `duplicates collapse (got ${dupes.length})`);
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log('\n' + '='.repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(50));

process.exit(failed === 0 ? 0 : 1);
