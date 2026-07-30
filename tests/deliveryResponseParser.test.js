/**
 * tests/deliveryResponseParser.test.js
 *
 * Zero-dependency tests for deliveryResponseParser.
 * Run: node tests/deliveryResponseParser.test.js
 */

'use strict';

const {
  detectImplementation,
  parseDeliveryCall,
  parseAtJsResponse,
  parseAlloyResponse,
  dedupeActivities,
} = require('../deliveryResponseParser');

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

// ---------------------------------------------------------------------------
// Fixtures — modeled on real Adobe Target / Web SDK payloads
// ---------------------------------------------------------------------------

const AT_JS_RESPONSE_PAGELOAD = {
  execute: {
    pageLoad: {
      options: [
        {
          content: '<div>...</div>',
          type: 'html',
          responseTokens: {
            'activity.id': '1234567',
            'activity.name': 'Homepage Hero Test',
            'experience.id': '0',
            'experience.name': 'Experience A',
            'option.name': 'Default Content',
          },
        },
      ],
    },
  },
};

const AT_JS_RESPONSE_MBOX = {
  execute: {
    mboxes: [
      {
        name: 'product-page-banner',
        options: [
          {
            content: '<div>...</div>',
            responseTokens: {
              'activity.id': '9999',
              'activity.name': 'Product Banner AB',
              'experience.id': '1',
              'experience.name': 'Variant B',
            },
          },
        ],
      },
    ],
  },
};

const AT_JS_RESPONSE_PREFETCH_VIEWS = {
  prefetch: {
    views: [
      {
        name: 'checkout',
        options: [
          {
            responseTokens: {
              'activity.id': '5555',
              'activity.name': 'Checkout Upsell',
              'experience.id': '2',
              'experience.name': 'Control',
            },
          },
        ],
      },
    ],
  },
};

const AT_JS_RESPONSE_MIXED = {
  execute: {
    pageLoad: {
      options: [
        {
          responseTokens: {
            'activity.id': '111',
            'activity.name': 'A',
            'experience.id': '0',
          },
        },
      ],
    },
    mboxes: [
      {
        name: 'm1',
        options: [
          {
            responseTokens: {
              'activity.id': '222',
              'activity.name': 'B',
              'experience.id': '1',
            },
          },
        ],
      },
    ],
  },
  prefetch: {
    views: [
      {
        name: 'v1',
        options: [
          {
            responseTokens: {
              'activity.id': '333',
              'activity.name': 'C',
              'experience.id': '2',
            },
          },
        ],
      },
    ],
  },
};

const ALLOY_RESPONSE = {
  requestId: '5c539bd0-33bf-43b6-a054-2924ac58038b',
  handle: [
    {
      type: 'identity:result',
      payload: [{ id: 'XXX', namespace: { code: 'ECID' } }],
    },
    {
      type: 'personalization:decisions',
      eventIndex: 0,
      payload: [
        {
          id: 'AT:eyJhY3Rpdml0eUlkIjoiMTI3MDE5IiwiZXhwZXJpZW5jZUlkIjoiMCJ9',
          scope: 'cart',
          scopeDetails: {
            decisionProvider: 'TGT',
            activity: { id: '127019', name: 'Cart Upsell' },
            experience: { id: '0', name: 'Experience A' },
            strategies: [{ step: 'display', algorithmID: '0', trafficType: '0' }],
          },
          items: [
            {
              schema: 'https://ns.adobe.com/personalization/dom-action',
              data: { content: '<div>...</div>' },
            },
          ],
        },
      ],
    },
  ],
};

const ALLOY_RESPONSE_MIXED_PROVIDERS = {
  handle: [
    {
      type: 'personalization:decisions',
      payload: [
        {
          scope: 'a',
          scopeDetails: {
            decisionProvider: 'TGT',
            activity: { id: 'TGT-1' },
            experience: { id: '0' },
          },
        },
        {
          scope: 'b',
          scopeDetails: {
            decisionProvider: 'AJO',
            activity: { id: 'AJO-1' },
            experience: { id: '0' },
          },
        },
      ],
    },
  ],
};

// ---------------------------------------------------------------------------
// detectImplementation
// ---------------------------------------------------------------------------

describe('detectImplementation: URL-based detection', () => {
  assert(
    detectImplementation('https://client.tt.omtrdc.net/rest/v1/delivery?client=x') === 'at.js',
    'classic at.js /rest/v1/delivery endpoint is at.js'
  );
  assert(
    detectImplementation('https://mc.adobe.io/client/rest/v1/delivery?x=1') === 'at.js',
    'mc.adobe.io /rest/v1/delivery is at.js'
  );
  assert(
    detectImplementation('https://client.tt.omtrdc.net/m2/client/mbox/json?mbox=foo') === 'at.js',
    'legacy /mbox/ endpoint is at.js'
  );
  assert(
    detectImplementation('https://edge.adobedc.net/ee/v2/interact?dataStreamId=abc') === 'alloy',
    'edge.adobedc.net /ee/v2/interact is alloy'
  );
  assert(
    detectImplementation('https://edge.adobedc.net/ee/v1/interact') === 'alloy',
    'edge.adobedc.net /ee/v1/interact is alloy'
  );
  assert(
    detectImplementation('https://first-party.example.com/ee/v2/interact') === 'alloy',
    'CNAME\'d /ee/vN/interact path is alloy'
  );
  assert(
    detectImplementation('https://unrelated.example.com/foo') === 'unknown',
    'unrelated URL is unknown'
  );
  assert(
    detectImplementation('') === 'unknown',
    'empty URL is unknown'
  );
});

describe('detectImplementation: payload-shape fallback', () => {
  assert(
    detectImplementation('https://weird.example.com/api', null, { handle: [] }) === 'alloy',
    'responseBody.handle[] infers alloy when URL is ambiguous'
  );
  assert(
    detectImplementation('https://weird.example.com/api', null, { execute: { pageLoad: {} } }) ===
      'at.js',
    'responseBody.execute infers at.js when URL is ambiguous'
  );
  assert(
    detectImplementation(
      'https://weird.example.com/api',
      { query: { personalization: { decisionScopes: ['x'] } } },
      null
    ) === 'alloy',
    'request payload with query.personalization infers alloy'
  );
});

// ---------------------------------------------------------------------------
// parseAtJsResponse
// ---------------------------------------------------------------------------

describe('parseAtJsResponse: pageLoad options', () => {
  const acts = parseAtJsResponse(AT_JS_RESPONSE_PAGELOAD);
  assert(acts.length === 1, 'extracts one activity from pageLoad');
  assert(acts[0].activityId === '1234567', 'captures activity.id');
  assert(acts[0].activityName === 'Homepage Hero Test', 'captures activity.name');
  assert(acts[0].experienceId === '0', 'captures experience.id');
  assert(acts[0].experienceName === 'Experience A', 'captures experience.name');
  assert(acts[0].source === 'at.js', 'tags source as at.js');
});

describe('parseAtJsResponse: mbox options', () => {
  const acts = parseAtJsResponse(AT_JS_RESPONSE_MBOX);
  assert(acts.length === 1, 'extracts activity from execute.mboxes');
  assert(acts[0].mboxName === 'product-page-banner', 'captures mbox name');
  assert(acts[0].activityId === '9999', 'captures activity.id from mbox');
});

describe('parseAtJsResponse: prefetch views (SPA)', () => {
  const acts = parseAtJsResponse(AT_JS_RESPONSE_PREFETCH_VIEWS);
  assert(acts.length === 1, 'extracts view-based activity from prefetch.views');
  assert(acts[0].mboxName === 'checkout', 'captures view name as mboxName');
  assert(acts[0].activityId === '5555', 'captures activity.id from view');
});

describe('parseAtJsResponse: mixed response', () => {
  const acts = parseAtJsResponse(AT_JS_RESPONSE_MIXED);
  assert(acts.length === 3, 'extracts all three activities from mixed sections');
  const ids = acts.map((a) => a.activityId).sort();
  assert(
    ids.join(',') === '111,222,333',
    'extracts activities from pageLoad + mboxes + prefetch.views',
    'got ids: ' + ids.join(',')
  );
});

describe('parseAtJsResponse: empty / malformed input is safe', () => {
  assert(parseAtJsResponse(null).length === 0, 'null returns []');
  assert(parseAtJsResponse({}).length === 0, 'empty object returns []');
  assert(parseAtJsResponse({ execute: null }).length === 0, 'null execute returns []');
  assert(
    parseAtJsResponse({ execute: { mboxes: [{ options: null }] } }).length === 0,
    'null options array returns [] without throwing'
  );
  assert(
    parseAtJsResponse({
      execute: { pageLoad: { options: [{ responseTokens: {} }] } },
    }).length === 0,
    'options without activity.id are skipped'
  );
});

// ---------------------------------------------------------------------------
// parseAlloyResponse
// ---------------------------------------------------------------------------

describe('parseAlloyResponse: personalization:decisions block', () => {
  const acts = parseAlloyResponse(ALLOY_RESPONSE);
  assert(acts.length === 1, 'extracts one Target activity from handle[]');
  assert(acts[0].activityId === '127019', 'captures scopeDetails.activity.id');
  assert(acts[0].experienceId === '0', 'captures scopeDetails.experience.id');
  assert(acts[0].activityName === 'Cart Upsell', 'captures activity name');
  assert(acts[0].mboxName === 'cart', 'captures scope as mboxName');
  assert(acts[0].source === 'alloy', 'tags source as alloy');
});

describe('parseAlloyResponse: filters non-Target providers', () => {
  const acts = parseAlloyResponse(ALLOY_RESPONSE_MIXED_PROVIDERS);
  assert(acts.length === 1, 'returns only the TGT decision, skipping AJO');
  assert(acts[0].activityId === 'TGT-1', 'TGT decision is included');
  assert(
    !acts.some((a) => a.activityId === 'AJO-1'),
    'AJO decision is filtered out'
  );
});

describe('parseAlloyResponse: empty / malformed input is safe', () => {
  assert(parseAlloyResponse(null).length === 0, 'null returns []');
  assert(parseAlloyResponse({}).length === 0, 'empty object returns []');
  assert(parseAlloyResponse({ handle: null }).length === 0, 'null handle returns []');
  assert(
    parseAlloyResponse({ handle: [{ type: 'identity:result', payload: [{ id: 'x' }] }] }).length ===
      0,
    'non-personalization handle blocks return []'
  );
  assert(
    parseAlloyResponse({
      handle: [{ type: 'personalization:decisions', payload: [{ scopeDetails: {} }] }],
    }).length === 0,
    'payload without activity.id is skipped'
  );
});

// ---------------------------------------------------------------------------
// parseDeliveryCall (integration)
// ---------------------------------------------------------------------------

describe('parseDeliveryCall: routes to correct parser by URL', () => {
  const atJs = parseDeliveryCall(
    'https://client.tt.omtrdc.net/rest/v1/delivery',
    {},
    AT_JS_RESPONSE_PAGELOAD
  );
  assert(atJs.implementation === 'at.js', 'at.js URL → at.js implementation');
  assert(atJs.activities.length === 1, 'at.js activities extracted');

  const alloy = parseDeliveryCall(
    'https://edge.adobedc.net/ee/v2/interact',
    {},
    ALLOY_RESPONSE
  );
  assert(alloy.implementation === 'alloy', 'alloy URL → alloy implementation');
  assert(alloy.activities.length === 1, 'alloy activities extracted');

  const unknown = parseDeliveryCall('https://example.com/random', {}, {});
  assert(unknown.implementation === 'unknown', 'unknown URL → unknown');
  assert(unknown.activities.length === 0, 'unknown implementation returns no activities');
});

// ---------------------------------------------------------------------------
// dedupeActivities
// ---------------------------------------------------------------------------

describe('dedupeActivities: removes duplicates across calls', () => {
  const input = [
    { activityId: '1', experienceId: '0', activityName: 'A', source: 'at.js' },
    { activityId: '1', experienceId: '0', activityName: 'A', source: 'at.js' },
    { activityId: '1', experienceId: '1', activityName: 'A', source: 'at.js' },
    { activityId: '2', experienceId: '0', activityName: 'B', source: 'alloy' },
  ];
  const out = dedupeActivities(input);
  assert(out.length === 3, 'deduplicates identical (activityId, experienceId) pairs');
  assert(out[0].activityId === '1' && out[0].experienceId === '0', 'preserves first-seen order');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log('\n' + '='.repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(50));
process.exit(failed === 0 ? 0 : 1);
