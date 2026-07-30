/**
 * selectorSuggester.js
 *
 * When a CSS selector is missing from the DOM, this module finds the closest
 * existing selectors and scores them on multiple signals — not just string
 * similarity but element type, DOM position, and structural match.
 *
 * Design principles:
 *   - Break compound selectors into segments, identify which part broke
 *   - Multi-signal confidence scoring (string + type + parent + count)
 *   - Suppress low-confidence suggestions rather than show them
 *   - Max 3 suggestions per missing selector
 *   - "Hints, not diagnoses" — always labeled as requiring verification
 *
 * Pure module — operates on data extracted from the DOM by domChecker.
 */

'use strict';

// --- Configuration ---

const MAX_SUGGESTIONS_PER_SELECTOR = 3;
const MIN_CONFIDENCE = 0.35;           // Below this, don't show
const HIGH_CONFIDENCE_THRESHOLD = 0.7;
const MEDIUM_CONFIDENCE_THRESHOLD = 0.5;

// --- Public API --------------------------------------------------------------

/**
 * Generate suggestions for missing selectors by comparing against the live DOM.
 *
 * @param {string[]} missingSelectors — selectors not found in the DOM
 * @param {object} domSnapshot — captured from Puppeteer: { classes, ids, elements }
 *   - classes: Array<{ className, tagName, parentClasses, depth, count }>
 *   - ids: Array<{ id, tagName, parentClasses, depth }>
 *   - elements: Array<{ selector, tagName, parentClasses, depth }> (all queryable)
 * @param {'CSS'|'ID'|'JS'} selectorType — type of the missing selector
 * @returns {Object<string, Array<Suggestion>>} — map of missing selector → suggestions
 */
function suggestReplacements(missingSelectors, domSnapshot, selectorType) {
  const results = {};

  for (const selector of missingSelectors) {
    let suggestions;

    if (selectorType === 'ID') {
      suggestions = suggestForId(selector, domSnapshot);
    } else {
      suggestions = suggestForCssSelector(selector, domSnapshot);
    }

    // Filter below minimum confidence and cap.
    suggestions = suggestions
      .filter(s => s.confidence >= MIN_CONFIDENCE)
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, MAX_SUGGESTIONS_PER_SELECTOR);

    // Add confidence labels.
    suggestions.forEach(s => {
      s.confidenceLabel = s.confidence >= HIGH_CONFIDENCE_THRESHOLD ? 'high'
        : s.confidence >= MEDIUM_CONFIDENCE_THRESHOLD ? 'medium' : 'low';
    });

    if (suggestions.length > 0) {
      results[selector] = suggestions;
    }
  }

  return results;
}

// --- CSS selector suggestions ------------------------------------------------

function suggestForCssSelector(selector, domSnapshot) {
  const segments = parseCompoundSelector(selector);
  const allClasses = domSnapshot.classes || [];
  const allIds = domSnapshot.ids || [];

  // If single segment (e.g., ".hero"), find similar classes.
  if (segments.length === 1) {
    return suggestForSingleSegment(segments[0], allClasses, allIds);
  }

  // Compound selector (e.g., ".blog .heading span").
  // 1. Identify which segment(s) exist and which are broken.
  // 2. For the broken segment(s), find matches scoped to the parent context.
  return suggestForCompoundSelector(segments, domSnapshot);
}

function suggestForSingleSegment(segment, allClasses, allIds) {
  const suggestions = [];

  if (segment.type === 'class') {
    for (const cls of allClasses) {
      const nameSim = stringSimilarity(segment.name, cls.className);
      if (nameSim < 0.3) continue; // Quick skip for very different names.

      const typeSim = segment.tagName && cls.tagName
        ? (segment.tagName === cls.tagName ? 0.15 : 0) : 0.05;

      const confidence = Math.min(nameSim * 0.8 + typeSim + 0.05, 1.0);

      suggestions.push({
        suggestion: `.${cls.className}`,
        confidence: round(confidence),
        reason: buildReason(segment.name, cls.className, nameSim, cls.tagName),
        matchedTag: cls.tagName,
        occurrences: cls.count,
      });
    }
  } else if (segment.type === 'id') {
    for (const idEntry of allIds) {
      const nameSim = stringSimilarity(segment.name, idEntry.id);
      if (nameSim < 0.3) continue;

      const typeSim = segment.tagName && idEntry.tagName
        ? (segment.tagName === idEntry.tagName ? 0.15 : 0) : 0.05;

      const confidence = Math.min(nameSim * 0.8 + typeSim + 0.05, 1.0);

      suggestions.push({
        suggestion: `#${idEntry.id}`,
        confidence: round(confidence),
        reason: buildReason(segment.name, idEntry.id, nameSim, idEntry.tagName),
        matchedTag: idEntry.tagName,
        occurrences: 1,
      });
    }
  } else if (segment.type === 'tag') {
    // Tag-only selectors (e.g., "span") — too generic to suggest meaningfully.
    return [];
  }

  // Deduplicate by suggestion string.
  return dedup(suggestions);
}

function suggestForCompoundSelector(segments, domSnapshot) {
  const allClasses = domSnapshot.classes || [];

  // Find which segments exist and which are missing.
  const segmentAnalysis = segments.map(seg => {
    if (seg.type === 'combinator') return { ...seg, exists: true };

    let exists = false;
    if (seg.type === 'class') {
      exists = allClasses.some(c => c.className === seg.name);
    } else if (seg.type === 'id') {
      exists = (domSnapshot.ids || []).some(i => i.id === seg.name);
    } else if (seg.type === 'tag') {
      exists = true; // Tags always "exist" — they're part of HTML spec.
    }
    return { ...seg, exists };
  });

  const brokenSegments = segmentAnalysis.filter(s => !s.exists && s.type !== 'combinator');
  const existingSegments = segmentAnalysis.filter(s => s.exists && s.type !== 'combinator');

  if (brokenSegments.length === 0) {
    // All segments exist individually but the compound doesn't match.
    // This means the structure changed — elements exist but not in this hierarchy.
    return [{
      suggestion: segments.map(s => s.raw).join(' '),
      confidence: round(0.4),
      confidenceLabel: 'low',
      reason: 'All parts of this selector exist in the DOM individually, but not in this parent-child relationship. The page structure may have changed.',
      structural: true,
    }];
  }

  // For each broken segment, find similar classes scoped to existing parent context.
  const suggestions = [];
  for (const broken of brokenSegments) {
    // Get parent context — the segments that come before this broken one.
    const brokenIdx = segmentAnalysis.indexOf(broken);
    const parentSegments = segmentAnalysis.slice(0, brokenIdx).filter(s => s.exists && s.type === 'class');

    // Find classes that exist inside the parent context.
    const scopedClasses = parentSegments.length > 0
      ? allClasses.filter(c =>
          parentSegments.some(p => (c.parentClasses || []).includes(p.name))
        )
      : allClasses;

    for (const cls of scopedClasses) {
      const nameSim = stringSimilarity(broken.name, cls.className);
      if (nameSim < 0.3) continue;

      // Boost confidence if the match is within the right parent context.
      const parentBoost = parentSegments.length > 0 ? 0.1 : 0;
      const confidence = Math.min(nameSim * 0.75 + parentBoost + 0.05, 1.0);

      // Rebuild the full selector with this replacement (use index, not reference).
      const fixedSegments = segments.map((s, i) =>
        i === brokenIdx ? `.${cls.className}` : s.raw
      );

      suggestions.push({
        suggestion: fixedSegments.join(' '),
        confidence: round(confidence),
        reason: `The segment "${broken.raw}" is missing. "${cls.className}" exists${parentSegments.length ? ' within the same parent context' : ''} and has ${Math.round(nameSim * 100)}% name similarity.`,
        brokenSegment: broken.raw,
        replacedWith: `.${cls.className}`,
        matchedTag: cls.tagName,
        occurrences: cls.count,
      });
    }
  }

  return dedup(suggestions);
}

// --- ID selector suggestions -------------------------------------------------

function suggestForId(idName, domSnapshot) {
  const allIds = domSnapshot.ids || [];
  const suggestions = [];

  for (const idEntry of allIds) {
    const nameSim = stringSimilarity(idName, idEntry.id);
    if (nameSim < 0.3) continue;

    const typeSim = 0.05;
    const confidence = Math.min(nameSim * 0.85 + typeSim, 1.0);

    suggestions.push({
      suggestion: idEntry.id,
      confidence: round(confidence),
      reason: buildReason(idName, idEntry.id, nameSim, idEntry.tagName),
      matchedTag: idEntry.tagName,
      occurrences: 1,
    });
  }

  return dedup(suggestions);
}

// --- Selector parsing --------------------------------------------------------

/**
 * Parse a compound CSS selector into typed segments.
 * ".blog .heading span" → [
 *   { raw: '.blog', type: 'class', name: 'blog', tagName: null },
 *   { raw: '.heading', type: 'class', name: 'heading', tagName: null },
 *   { raw: 'span', type: 'tag', name: 'span', tagName: 'span' },
 * ]
 *
 * Handles: .class, #id, tag, tag.class, .class1.class2, > combinator
 */
function parseCompoundSelector(selector) {
  const parts = selector.trim().split(/\s+/);
  return parts.map(raw => {
    if (raw === '>' || raw === '+' || raw === '~') {
      return { raw, type: 'combinator' };
    }

    // Extract tag name if present (e.g., "div.hero" → tag=div, class=hero)
    const tagMatch = raw.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
    const tagName = tagMatch ? tagMatch[1].toLowerCase() : null;

    // Extract class name (first class in the segment)
    const classMatch = raw.match(/\.([a-zA-Z_][\w-]*)/);
    if (classMatch) {
      return { raw, type: 'class', name: classMatch[1], tagName };
    }

    // Extract ID
    const idMatch = raw.match(/#([a-zA-Z_][\w-]*)/);
    if (idMatch) {
      return { raw, type: 'id', name: idMatch[1], tagName };
    }

    // Tag-only (e.g., "span", "div")
    if (tagName) {
      return { raw, type: 'tag', name: tagName, tagName };
    }

    // Pseudo-selectors or other complex things — skip.
    return { raw, type: 'unknown', name: raw };
  });
}

// --- String similarity -------------------------------------------------------

/**
 * Compute normalized similarity between two strings.
 * Combines Levenshtein distance with common-subsequence detection.
 * Returns 0.0 (completely different) to 1.0 (identical).
 */
function stringSimilarity(a, b) {
  if (!a || !b) return 0;
  a = a.toLowerCase();
  b = b.toLowerCase();
  if (a === b) return 1.0;

  // Exact containment boost (e.g., "heading" vs "heading-v2")
  if (a.includes(b) || b.includes(a)) {
    const shorter = a.length < b.length ? a : b;
    const longer = a.length < b.length ? b : a;
    return Math.max(0.65, shorter.length / longer.length);
  }

  // Levenshtein-based similarity
  const dist = levenshtein(a, b);
  const maxLen = Math.max(a.length, b.length);
  const levSim = 1 - (dist / maxLen);

  // Token overlap (split on common delimiters: -, _, camelCase boundaries)
  const tokensA = tokenize(a);
  const tokensB = tokenize(b);
  const commonTokens = tokensA.filter(t => tokensB.includes(t));
  const tokenSim = commonTokens.length / Math.max(tokensA.length, tokensB.length);

  // Weighted combination
  return levSim * 0.6 + tokenSim * 0.4;
}

/**
 * Levenshtein distance (optimized for short strings).
 */
function levenshtein(a, b) {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const matrix = [];
  for (let i = 0; i <= b.length; i++) matrix[i] = [i];
  for (let j = 0; j <= a.length; j++) matrix[0][j] = j;

  for (let i = 1; i <= b.length; i++) {
    for (let j = 1; j <= a.length; j++) {
      const cost = b[i - 1] === a[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );
    }
  }
  return matrix[b.length][a.length];
}

/**
 * Tokenize a CSS name by splitting on delimiters and camelCase boundaries.
 * "blog-heading-v2" → ["blog", "heading", "v2"]
 * "blogHeading" → ["blog", "heading"]
 * "blog__heading" → ["blog", "heading"]
 */
function tokenize(name) {
  return name
    .replace(/([a-z])([A-Z])/g, '$1-$2') // camelCase → hyphen
    .toLowerCase()
    .split(/[-_]+/)
    .filter(t => t.length > 0);
}

// --- Helpers -----------------------------------------------------------------

function buildReason(original, matched, similarity, tagName) {
  const pct = Math.round(similarity * 100);
  const parts = [];

  if (pct >= 90) {
    parts.push(`Very similar name (${pct}% match)`);
  } else if (pct >= 70) {
    parts.push(`Similar name (${pct}% match)`);
  } else {
    parts.push(`Partial name match (${pct}%)`);
  }

  // Explain what specifically is similar.
  const tokOrig = tokenize(original);
  const tokMatch = tokenize(matched);
  const common = tokOrig.filter(t => tokMatch.includes(t));
  if (common.length > 0) {
    parts.push(`shares token${common.length > 1 ? 's' : ''}: ${common.join(', ')}`);
  }

  if (tagName) parts.push(`on <${tagName}>`);

  return parts.join(' — ');
}

function dedup(suggestions) {
  const seen = new Set();
  return suggestions.filter(s => {
    const key = s.suggestion;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function round(n) {
  return Math.round(n * 100) / 100;
}

module.exports = {
  suggestReplacements,
  // Exported for tests
  _internals: {
    stringSimilarity,
    levenshtein,
    tokenize,
    parseCompoundSelector,
    suggestForCssSelector,
    suggestForId,
    suggestForSingleSegment,
    MIN_CONFIDENCE,
    HIGH_CONFIDENCE_THRESHOLD,
    MEDIUM_CONFIDENCE_THRESHOLD,
  },
};
