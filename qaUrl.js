/**
 * qaUrl.js
 *
 * Applies a configured QA parameter to the URL the checker will visit,
 * so Adobe Target activities force-qualify regardless of the checker's
 * actual audience attributes.
 *
 * Two strategies are supported:
 *
 *   1. Static parameter (recommended default for enterprise deployments):
 *      Operator creates a Target audience with a single rule —
 *      "URL parameter X equals Y" — and attaches that audience to each
 *      monitored activity. This tool appends X=Y to every navigation.
 *      Configured via env vars QA_PARAM_KEY and QA_PARAM_VALUE.
 *
 *   2. Per-activity QA URL (from Target Admin API, future enhancement):
 *      Target exposes createABActivityQA / createXTActivityQA endpoints
 *      that return activity-specific QA URLs with encrypted tokens
 *      (at_preview_token / at_qa_mode). We document how to use these in
 *      README.md but do not call them automatically in Phase 1.5 — that
 *      lands in Phase 2 when we also add per-activity configuration.
 *
 * This module is pure. No network calls, no I/O.
 */

'use strict';

/**
 * Append ?key=value (or &key=value) to a URL. If the parameter is already
 * present, leave it alone. Returns the URL unchanged if `key` is falsy.
 */
function appendQueryParam(url, key, value) {
  if (!url || !key) return url;

  try {
    const parsed = new URL(url);
    if (parsed.searchParams.has(key)) return parsed.href; // respect existing value
    parsed.searchParams.set(key, value == null ? '' : String(value));
    return parsed.href;
  } catch {
    // Non-URL input — return as-is rather than guess.
    return url;
  }
}

/**
 * Apply the configured QA parameter (if any) to a URL.
 * Reads QA_PARAM_KEY and QA_PARAM_VALUE from process.env by default, but
 * accepts overrides for testing.
 */
function applyQaParam(url, env = process.env) {
  const key = env.QA_PARAM_KEY;
  const value = env.QA_PARAM_VALUE;
  if (!key) return { url, applied: false };
  const newUrl = appendQueryParam(url, key, value);
  return { url: newUrl, applied: newUrl !== url };
}

/**
 * Is a QA parameter configured at all?
 */
function isQaConfigured(env = process.env) {
  return Boolean(env.QA_PARAM_KEY);
}

module.exports = {
  appendQueryParam,
  applyQaParam,
  isQaConfigured,
};
