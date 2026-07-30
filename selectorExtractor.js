/**
 * selectorExtractor.js
 *
 * Deterministic extractor for CSS / ID / JS selectors referenced by an Adobe
 * Target activity's custom code. Replaces the previous Firefall (LLM) based
 * extraction, which was non-deterministic, slow, and occasionally
 * hallucinated selectors.
 *
 * Input shape (matches what processScriptParams / processOfferParams produce):
 *   {
 *     "Experience A": [ "<html or script blob>", "<another blob>" ],
 *     "Experience B": [ ... ]
 *   }
 *
 * Output shape:
 *   {
 *     CSS_Selectors:        [ ".hero", ".hero .title", "#banner", ... ],
 *     IDs_Selectors:        [ "header_section", ... ],
 *     JavaScript_Selectors: [ "document.querySelector('.cta')", ... ]
 *   }
 *
 * Design notes:
 *   - Zero external dependencies. The surface area of the parsing is narrow
 *     (Target custom code inside <style> and <script> tags), so a few focused
 *     regex passes are more reliable and predictable than pulling in a full
 *     CSS/HTML AST parser.
 *   - The extractor is PURE: same input -> same output, every time. No I/O,
 *     no globals, no side effects.
 *   - Duplicates are removed within each category. Ordering is preserved
 *     based on first appearance for stable diffs in logs.
 */

'use strict';

/**
 * Extract <tag> blocks from a blob of HTML-ish text. Returns the inner content
 * of each block.
 *
 * Handles:
 *   - Case-insensitive tag names
 *   - Attributes on the opening tag (e.g. <style type="text/css">)
 *   - Nested content (greedy up to matching closing tag)
 */
function extractTagContents(source, tagName) {
  const pattern = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)</${tagName}>`, 'gi');
  const blocks = [];
  let match;
  while ((match = pattern.exec(source)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

/**
 * Strip CSS comments and @-rule blocks so we don't extract selectors from
 * inside @media, @supports, @keyframes, etc.
 *
 * For @media and @supports we want the selectors INSIDE them (those are still
 * real rules). For @keyframes we do NOT — its "selectors" are keyframe stops
 * like `0%`, `to`, which are not DOM selectors.
 *
 * Strategy:
 *   - Drop /* ... *\/ comments
 *   - Remove @keyframes blocks entirely
 *   - For @media / @supports, drop just the at-rule prelude, leaving the
 *     nested rules in place
 */
function preprocessCss(css) {
  // Strip block comments.
  let out = css.replace(/\/\*[\s\S]*?\*\//g, '');

  // Remove @keyframes { ... } and @-webkit-keyframes { ... } blocks wholesale.
  out = stripBalancedAtRule(out, /@(?:-webkit-|-moz-|-o-|-ms-)?keyframes\b[^{]*\{/gi);

  // For @media and @supports, unwrap: keep inner content, drop the wrapper.
  out = unwrapBalancedAtRule(out, /@(?:media|supports)\b[^{]*\{/gi);

  // @font-face, @page etc. declare no DOM selectors; drop them.
  out = stripBalancedAtRule(out, /@(?:font-face|page|charset|import|namespace)\b[^{;]*[;{]/gi);

  return out;
}

/**
 * Find matches of `startPattern`, then for each match consume a balanced
 * `{ ... }` block starting where the match's `{` lands, removing the whole
 * thing (prelude + block) from the output.
 */
function stripBalancedAtRule(source, startPattern) {
  let result = '';
  let cursor = 0;
  startPattern.lastIndex = 0;

  let match;
  while ((match = startPattern.exec(source)) !== null) {
    const matchStart = match.index;
    const matchEnd = startPattern.lastIndex;

    result += source.slice(cursor, matchStart);

    // Some at-rules end with `;` instead of a block (e.g. @import).
    if (source[matchEnd - 1] === ';') {
      cursor = matchEnd;
      continue;
    }

    // Otherwise walk braces from matchEnd-1 (which is `{`).
    const blockEnd = findMatchingBrace(source, matchEnd - 1);
    if (blockEnd === -1) {
      // Unbalanced — bail out, keep the rest as-is.
      return result + source.slice(matchStart);
    }
    cursor = blockEnd + 1;
    startPattern.lastIndex = cursor;
  }

  return result + source.slice(cursor);
}

/**
 * Like stripBalancedAtRule, but keeps the INSIDE of the `{ ... }` block,
 * discarding only the `@foo ... {` prelude and the matching closing `}`.
 */
function unwrapBalancedAtRule(source, startPattern) {
  let result = '';
  let cursor = 0;
  startPattern.lastIndex = 0;

  let match;
  while ((match = startPattern.exec(source)) !== null) {
    const matchStart = match.index;
    const matchEnd = startPattern.lastIndex;

    result += source.slice(cursor, matchStart);

    const blockEnd = findMatchingBrace(source, matchEnd - 1);
    if (blockEnd === -1) return result + source.slice(matchStart);

    // Inner content only.
    result += source.slice(matchEnd, blockEnd);
    cursor = blockEnd + 1;
    startPattern.lastIndex = cursor;
  }

  return result + source.slice(cursor);
}

/**
 * Find the index of the `}` that matches the `{` at `openIdx`, respecting
 * nested braces and ignoring braces inside strings.
 */
function findMatchingBrace(source, openIdx) {
  let depth = 0;
  let inString = null; // '"' | "'" | null
  for (let i = openIdx; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (ch === '\\') { i++; continue; }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inString = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Parse CSS text and return every selector string. Walks the top-level block
 * structure (after preprocessCss has flattened @media/@supports), splitting
 * on `{ ... }` boundaries and then splitting each prelude on `,`.
 */
function extractCssSelectors(rawCss) {
  const css = preprocessCss(rawCss);
  const selectors = [];

  let i = 0;
  while (i < css.length) {
    const braceIdx = css.indexOf('{', i);
    if (braceIdx === -1) break;

    const prelude = css.slice(i, braceIdx);
    const closing = findMatchingBrace(css, braceIdx);
    if (closing === -1) break;

    // Split on commas, but not commas inside parentheses (e.g. :is(a, b)).
    const parts = splitSelectorList(prelude);
    for (const part of parts) {
      const cleaned = part.replace(/\s+/g, ' ').trim();
      if (cleaned) selectors.push(cleaned);
    }

    i = closing + 1;
  }

  return selectors;
}

/**
 * Split a selector list like ".a, .b:not(.c, .d), #e" into
 * [".a", ".b:not(.c, .d)", "#e"], respecting parentheses and brackets.
 */
function splitSelectorList(prelude) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(prelude.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(prelude.slice(start));
  return parts;
}

/**
 * Extract bare ID names (no leading `#`) from a CSS selector list. A selector
 * like `#foo .bar #baz` yields `["foo", "baz"]`.
 */
function extractIdsFromCssSelectors(selectors) {
  const ids = [];
  const idPattern = /#([a-zA-Z_][\w-]*)/g;
  for (const sel of selectors) {
    let m;
    while ((m = idPattern.exec(sel)) !== null) ids.push(m[1]);
  }
  return ids;
}

/**
 * Patterns for JavaScript DOM-query APIs and the selector (or id) they take
 * as their first argument. Each entry captures the full call expression and
 * the argument string.
 *
 * We deliberately do NOT try to parse JS here — we find call sites by name
 * and capture their first string literal argument. If the argument is a
 * variable or template literal, we record the call expression itself (so
 * the tool surfaces that the call exists) but we don't guess at the value.
 */
const JS_CALL_PATTERNS = [
  // document.querySelector('...') / querySelectorAll('...')
  {
    name: 'querySelector',
    regex: /document\s*\.\s*querySelector(?:All)?\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g,
    kind: 'selector',
  },
  // document.getElementById('...')
  {
    name: 'getElementById',
    regex: /document\s*\.\s*getElementById\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g,
    kind: 'id',
  },
  // document.getElementsByClassName('...')
  {
    name: 'getElementsByClassName',
    regex: /document\s*\.\s*getElementsByClassName\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g,
    kind: 'class',
  },
  // document.getElementsByTagName('...') — captured for completeness but
  // treated as a tag-name selector.
  {
    name: 'getElementsByTagName',
    regex: /document\s*\.\s*getElementsByTagName\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g,
    kind: 'tag',
  },
  // jQuery-style: $('...') or jQuery('...')
  // Matches $('.foo'), $("#bar"), jQuery('div > a'), but NOT $(function(){}) or $(document).
  {
    name: 'jQuery',
    regex: /(?:^|[^a-zA-Z0-9_$])(?:\$|jQuery)\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    kind: 'jquery',
  },
];

/**
 * Patterns for DOM-query calls whose argument is NOT a static string literal
 * — variables, template literals with interpolation, string concatenation.
 * We can't statically determine the selector these resolve to at runtime, so
 * we surface them separately as "unresolved" rather than silently skip.
 *
 * The intent is NOT to catch every dynamic pattern (that's what AST analysis
 * is for). It's to detect the common shapes that appear in real Target code
 * and report them honestly — "there are N selectors we couldn't analyze" is
 * much more useful than pretending they don't exist.
 */
const JS_UNRESOLVED_PATTERNS = [
  // querySelector(variable) — a bare identifier, not a string literal
  {
    regex: /document\s*\.\s*querySelector(?:All)?\s*\(\s*([a-zA-Z_$][\w$]*)\s*\)/g,
  },
  // querySelector(`template ${with interpolation}`)
  {
    regex: /document\s*\.\s*querySelector(?:All)?\s*\(\s*`[^`]*\$\{[^`]*`\s*\)/g,
  },
  // querySelector('.foo' + bar) or ('.' + cls)
  {
    regex: /document\s*\.\s*querySelector(?:All)?\s*\(\s*['"`][^'"`]*['"`]\s*\+/g,
  },
  // getElementById(variable)
  {
    regex: /document\s*\.\s*getElementById\s*\(\s*([a-zA-Z_$][\w$]*)\s*\)/g,
  },
  // jQuery with non-literal arg: $(variable), $(expression + ...)
  // Exclude common non-selector args: document, window, this, function(
  {
    regex: /(?:^|[^a-zA-Z0-9_$])(?:\$|jQuery)\s*\(\s*([a-zA-Z_$][\w$]*)\s*\)/g,
    excludeArgs: new Set(['document', 'window', 'this', 'self']),
  },
];

/**
 * Extract JS-referenced selectors from a block of JavaScript. Returns an
 * object with the raw call expressions plus the structured selector/ID they
 * target, so callers can both display the call site and validate the target.
 */
function extractJsSelectors(jsText) {
  const callExpressions = [];
  const cssSelectorTargets = [];
  const idTargets = [];
  const classTargets = [];
  const unresolvedCalls = [];

  // --- Pass 1: resolved calls (string-literal arguments) ------------------
  for (const pattern of JS_CALL_PATTERNS) {
    const re = new RegExp(pattern.regex.source, pattern.regex.flags);
    let m;
    while ((m = re.exec(jsText)) !== null) {
      const fullCall = m[0].trim();
      const arg = m[2];
      callExpressions.push(fullCall);

      switch (pattern.kind) {
        case 'selector':
          cssSelectorTargets.push(arg);
          break;
        case 'id':
          idTargets.push(arg);
          break;
        case 'class':
          classTargets.push(arg);
          break;
        case 'tag':
          cssSelectorTargets.push(arg);
          break;
        case 'jquery':
          cssSelectorTargets.push(arg);
          break;
      }
    }
  }

  // --- Pass 2: unresolved calls (dynamic arguments) -----------------------
  for (const pattern of JS_UNRESOLVED_PATTERNS) {
    const re = new RegExp(pattern.regex.source, pattern.regex.flags);
    let m;
    while ((m = re.exec(jsText)) !== null) {
      const fullCall = m[0].trim();
      // Trim any leading non-call character we matched for delimiting.
      const trimmed = fullCall.replace(/^[^a-zA-Z_$\\/\(\)\.`'"\s]+/, '').trim();

      // For the jQuery pattern we capture the arg name — skip non-selector ones.
      if (pattern.excludeArgs && m[1] && pattern.excludeArgs.has(m[1])) continue;

      unresolvedCalls.push(trimmed);
    }
  }

  return {
    callExpressions,
    cssSelectorTargets,
    idTargets,
    classTargets,
    unresolvedCalls,
  };
}

/**
 * Deduplicate while preserving first-seen order.
 */
function dedupe(arr) {
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Process a single code blob. A blob might contain one or more <style> and
 * <script> blocks, or raw markup with inline attributes — we handle each.
 */
function extractFromBlob(blob) {
  if (typeof blob !== 'string' || !blob) {
    return { css: [], ids: [], jsCalls: [], unresolvedCalls: [] };
  }

  // --- CSS ---
  const styleBlocks = extractTagContents(blob, 'style');
  const cssSelectors = [];
  for (const css of styleBlocks) {
    cssSelectors.push(...extractCssSelectors(css));
  }
  const idsFromCss = extractIdsFromCssSelectors(cssSelectors);

  // --- JS ---
  const scriptBlocks = extractTagContents(blob, 'script');
  const jsCalls = [];
  const cssFromJs = [];
  const idsFromJs = [];
  const classesFromJs = [];
  const unresolved = [];
  for (const js of scriptBlocks) {
    const extracted = extractJsSelectors(js);
    jsCalls.push(...extracted.callExpressions);
    cssFromJs.push(...extracted.cssSelectorTargets);
    idsFromJs.push(...extracted.idTargets);
    classesFromJs.push(...extracted.classTargets);
    unresolved.push(...extracted.unresolvedCalls);
  }

  // JS-derived class targets become ".foo" CSS selectors for DOM checks.
  const classAsCss = classesFromJs.map((c) => '.' + c.trim().split(/\s+/).join('.'));

  return {
    css: [...cssSelectors, ...cssFromJs, ...classAsCss],
    ids: [...idsFromCss, ...idsFromJs],
    jsCalls,
    unresolvedCalls: unresolved,
  };
}

/**
 * Public entry point. Accepts the { [experienceName]: [blob, blob, ...] }
 * shape produced upstream and returns the four selector categories.
 */
function extractSelectors(params) {
  const css = [];
  const ids = [];
  const jsCalls = [];
  const unresolvedCalls = [];

  if (params && typeof params === 'object') {
    for (const key of Object.keys(params)) {
      const blobs = params[key];
      if (!Array.isArray(blobs)) continue;
      for (const blob of blobs) {
        const result = extractFromBlob(blob);
        css.push(...result.css);
        ids.push(...result.ids);
        jsCalls.push(...result.jsCalls);
        unresolvedCalls.push(...result.unresolvedCalls);
      }
    }
  }

  return {
    CSS_Selectors: dedupe(css),
    IDs_Selectors: dedupe(ids),
    JavaScript_Selectors: dedupe(jsCalls),
    Unresolved_JS_Calls: dedupe(unresolvedCalls),
  };
}

module.exports = {
  extractSelectors,
  // Exported for tests:
  _internals: {
    extractTagContents,
    preprocessCss,
    extractCssSelectors,
    extractIdsFromCssSelectors,
    extractJsSelectors,
    splitSelectorList,
    findMatchingBrace,
  },
};
