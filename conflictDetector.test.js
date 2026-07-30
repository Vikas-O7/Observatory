/**
 * conflictDetector.test.js — unit tests
 */
'use strict';

const { detectConflicts, _internals } = require('../conflictDetector');
const { checkContainment, splitSelector, extractClassNames, normalizeUrl, findConflictsBetween, parseActivity } = _internals;

let passed = 0, failed = 0;
function assert(condition, msg) {
  if (condition) { passed++; }
  else { failed++; console.error(`  FAIL: ${msg}`); }
}

// --- checkContainment ---
console.log('checkContainment:');
assert(checkContainment('.hero', '.hero .title') !== null, '.hero contains .hero .title');
assert(checkContainment('.hero .title', '.hero') !== null, 'reverse — .hero .title contained by .hero');
assert(checkContainment('.hero', '.hero .title').parent === '.hero', 'parent is .hero');
assert(checkContainment('.hero', '.hero .title').child === '.hero .title', 'child is .hero .title');
assert(checkContainment('.hero', '.banner') === null, 'no containment — different selectors');
assert(checkContainment('.hero', '.hero') === null, 'same selector — not parent/child');
assert(checkContainment('#nav .link', '#nav .link span') !== null, '#nav .link contains #nav .link span');
assert(checkContainment('div', 'div > p') !== null, 'div contains div > p');

// --- splitSelector ---
console.log('splitSelector:');
assert(splitSelector('.hero .title').length === 2, 'splits on space');
assert(splitSelector('.hero > .title').length === 3, 'splits with child combinator');
assert(splitSelector('.single').length === 1, 'single segment');

// --- extractClassNames ---
console.log('extractClassNames:');
assert(extractClassNames(['.hero', '.hero .title', '#banner']).includes('hero'), 'finds hero');
assert(extractClassNames(['.hero', '.hero .title', '#banner']).includes('title'), 'finds title');
assert(!extractClassNames(['.hero', '#banner']).includes('banner'), 'does not include IDs');

// --- normalizeUrl ---
console.log('normalizeUrl:');
assert(normalizeUrl('https://example.com/page/') === 'https://example.com/page', 'strips trailing slash');
assert(normalizeUrl('https://Example.COM/Page') === 'https://example.com/page', 'lowercases');
assert(normalizeUrl('https://example.com/page#section') === 'https://example.com/page', 'strips fragment');

// --- detectConflicts — exact match ---
console.log('detectConflicts — exact selector match:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Act A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero', '.cta'], IDs_Selectors: ['banner'], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '200', activity_name: 'Act B', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero', '.footer'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  assert(result.totalConflicts >= 1, 'detects at least 1 conflict');
  assert(result.pages.length === 1, 'one page with conflicts');
  const exactMatch = result.pages[0].conflicts.find(c => c.type === 'EXACT_SELECTOR_MATCH');
  assert(exactMatch !== undefined, 'found exact selector match');
  assert(exactMatch.selector === '.hero', 'conflicting selector is .hero');
  assert(exactMatch.severity === 'High', 'exact match is High severity');
}

// --- detectConflicts — shared ID ---
console.log('detectConflicts — shared ID target:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Act A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: [], IDs_Selectors: ['main-banner'], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '200', activity_name: 'Act B', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: [], IDs_Selectors: ['main-banner', 'sidebar'], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  const idConflict = result.pages[0].conflicts.find(c => c.type === 'SHARED_ID_TARGET');
  assert(idConflict !== undefined, 'found shared ID target');
  assert(idConflict.selector === '#main-banner', 'conflicting ID is main-banner');
}

// --- detectConflicts — JS target overlap ---
console.log('detectConflicts — shared JS target:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Act A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: ["document.querySelector('.cta-button')"] }) },
    { id: 2, activity_id: '200', activity_name: 'Act B', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: ["document.querySelector('.cta-button')"] }) },
  ];
  const result = detectConflicts(acts);
  const jsConflict = result.pages[0].conflicts.find(c => c.type === 'SHARED_JS_TARGET');
  assert(jsConflict !== undefined, 'found shared JS target');
}

// --- detectConflicts — parent/child ---
console.log('detectConflicts — parent/child:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Act A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '200', activity_name: 'Act B', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero .title'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  const pc = result.pages[0].conflicts.find(c => c.type === 'PARENT_CHILD');
  assert(pc !== undefined, 'found parent/child conflict');
  assert(pc.severity === 'Medium', 'parent/child is Medium severity');
}

// --- No conflict on different pages ---
console.log('detectConflicts — different pages:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Act A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '200', activity_name: 'Act B', page_url: 'https://site.com/about', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  assert(result.totalConflicts === 0, 'no conflicts on different pages');
}

// --- Single activity — no conflict possible ---
console.log('detectConflicts — single activity:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Act A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero', '.cta'], IDs_Selectors: ['banner'], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  assert(result.totalConflicts === 0, 'single activity = no conflicts');
}

// --- CSS rule overlap (Low) ---
console.log('detectConflicts — CSS rule overlap:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Act A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['div.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '200', activity_name: 'Act B', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['section .hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  const cssOverlap = result.pages[0].conflicts.find(c => c.type === 'CSS_RULE_OVERLAP');
  assert(cssOverlap !== undefined, 'found CSS rule overlap on shared .hero class');
  assert(cssOverlap.severity === 'Low', 'CSS overlap is Low severity');
}

// --- Multiple conflicts in one pair ---
console.log('detectConflicts — multiple conflicts:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Act A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero', '.cta'], IDs_Selectors: ['banner'], JavaScript_Selectors: ["document.querySelector('.nav')"] }) },
    { id: 2, activity_id: '200', activity_name: 'Act B', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero', '.hero .title'], IDs_Selectors: ['banner'], JavaScript_Selectors: ["document.querySelector('.nav')"] }) },
  ];
  const result = detectConflicts(acts);
  assert(result.totalConflicts >= 3, 'detects multiple conflicts (exact CSS + shared ID + shared JS)');
  assert(result.bySeverity.High >= 3, 'at least 3 high severity conflicts');
}

// --- Priority annotation: lower number wins ---
console.log('detectConflicts — priority annotation:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Campaign A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 5, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '200', activity_name: 'Campaign B', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 10, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  const conflict = result.pages[0].conflicts.find(c => c.type === 'EXACT_SELECTOR_MATCH');
  assert(conflict.priorityResolution !== undefined, 'has priority resolution');
  assert(conflict.priorityResolution.winner.name === 'Campaign A', 'Campaign A wins (priority 5 < 10)');
  assert(conflict.priorityResolution.loser.name === 'Campaign B', 'Campaign B loses');
  assert(result.suppressedActivities === 1, '1 suppressed activity');
}

// --- Priority annotation: same priority — ID tiebreaker ---
console.log('detectConflicts — priority tiebreaker:');
{
  const acts = [
    { id: 1, activity_id: '300', activity_name: 'Late Campaign', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 5, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.cta'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '100', activity_name: 'Early Campaign', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 5, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.cta'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  const conflict = result.pages[0].conflicts.find(c => c.type === 'EXACT_SELECTOR_MATCH');
  assert(conflict.priorityResolution.winner.name === 'Early Campaign', 'Early Campaign wins (ID 100 < 300)');
  assert(conflict.priorityResolution.reason.includes('tiebreaker'), 'reason mentions tiebreaker');
}

// --- Priority: one unknown ---
console.log('detectConflicts — one priority unknown:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Known', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 5, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '200', activity_name: 'Unknown', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'UNMONITORED', last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  const conflict = result.pages[0].conflicts.find(c => c.type === 'EXACT_SELECTOR_MATCH');
  assert(conflict.priorityResolution !== undefined, 'has resolution even with one unknown');
  assert(conflict.priorityResolution.winner === null, 'winner is null when priority unknown');
  assert(conflict.priorityResolution.reason.includes('unknown'), 'reason mentions unknown');
}

// --- Priority: no annotation on Medium/Low severity ---
console.log('detectConflicts — no priority on medium/low:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Act A', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 1, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '200', activity_name: 'Act B', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 5, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero .title'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  const parentChild = result.pages[0].conflicts.find(c => c.type === 'PARENT_CHILD');
  assert(parentChild && !parentChild.priorityResolution, 'no priority annotation on PARENT_CHILD (Medium)');
}

// --- suppressedActivities count ---
console.log('detectConflicts — suppressedActivities:');
{
  const acts = [
    { id: 1, activity_id: '100', activity_name: 'Winner', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 0, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero', '.cta'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
    { id: 2, activity_id: '200', activity_name: 'Loser 1', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 5, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
    { id: 3, activity_id: '300', activity_name: 'Loser 2', page_url: 'https://site.com/home', client_name: 'C1', last_status: 'DELIVERED_AND_HEALTHY', last_priority: 10, last_selectors_json: JSON.stringify({ CSS_Selectors: ['.cta'], IDs_Selectors: [], JavaScript_Selectors: [] }) },
  ];
  const result = detectConflicts(acts);
  assert(result.suppressedActivities === 2, '2 activities suppressed by Winner');
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
