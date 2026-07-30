/**
 * validationStatus.js
 *
 * Classifies the result of a selector validation into a clear status, with
 * a human-readable reason. This is the single source of truth for what the
 * frontend UI and the alert email should say.
 *
 * Status taxonomy:
 *
 *   NAVIGATION_FAILED
 *     Puppeteer couldn't reach the page at all (timeout, DNS, etc.).
 *     This is an operational problem, not an activity problem. Not alerted
 *     as a broken activity. Retried independently by the caller.
 *
 *   NOT_DELIVERED
 *     Navigation succeeded, but the activity we were asked to validate did
 *     not appear in any intercepted delivery/interact response. Most
 *     common causes:
 *       - the activity's audience did not qualify this checker (fix: QA
 *         parameter or QA URL)
 *       - the activity is paused/expired in Target
 *       - the activity is on a different page than the one being checked
 *     This is NOT necessarily a selector break. Advisory, not critical.
 *
 *   DELIVERED_AND_HEALTHY
 *     The activity appeared in a delivery response AND all its selectors
 *     are present in the live DOM. The happy path.
 *
 *   DELIVERED_BUT_SELECTORS_MISSING
 *     The activity delivered, but selectors it depends on are missing from
 *     the DOM. This is the alert-worthy case — it means the frontend
 *     changed in a way the activity wasn't updated to match.
 *
 *   PARTIALLY_UNCHECKABLE
 *     Some selectors are missing, but we also detected cross-origin iframes
 *     we couldn't inspect. The missing selectors MIGHT be inside those
 *     iframes and we just can't see. Flagged as uncertain, not alerted as
 *     a failure.
 *
 *   NO_CODE
 *     The activity has no <script>/<style> code to extract selectors from.
 *     Nothing to check. Not an error.
 *
 * The module is pure — no I/O — so it's easy to unit-test and reuse.
 */

'use strict';

const STATUS = Object.freeze({
  NAVIGATION_FAILED: 'NAVIGATION_FAILED',
  NOT_DELIVERED: 'NOT_DELIVERED',
  DELIVERED_AND_HEALTHY: 'DELIVERED_AND_HEALTHY',
  DELIVERED_BUT_SELECTORS_MISSING: 'DELIVERED_BUT_SELECTORS_MISSING',
  PARTIALLY_UNCHECKABLE: 'PARTIALLY_UNCHECKABLE',
  NO_CODE: 'NO_CODE',
});

/**
 * UI-friendly impact labels. Kept separate from status because status is
 * about WHAT happened; impact is about HOW SERIOUS it is.
 */
const IMPACT = Object.freeze({
  OK: 'No Issues',
  ADVISORY: 'Advisory',
  MODERATE: 'Moderate Impact',
  CRITICAL: 'Critical Impact',
  OPERATIONAL: 'Operational Issue',
  UNKNOWN: 'Unknown',
});

/**
 * Build a validation verdict from raw inputs.
 *
 * @param {{
 *   navigation: { ok: boolean, error?: string, attempts?: number },
 *   expectedActivityId: string,
 *   deliveredActivities: Array<{ activityId: string }>,
 *   missing: { CSS_Selectors: string[], IDs_Selectors: string[], JavaScript_Selectors: string[] },
 *   unreachable: { CSS_Selectors: string[], IDs_Selectors: string[], JavaScript_Selectors: string[] },
 *   hadCode: boolean,
 *   qaParamConfigured: boolean,
 * }} inputs
 *
 * @returns {{
 *   status: keyof STATUS,
 *   impact: string,
 *   alertable: boolean,
 *   reason: string,
 * }}
 */
function classify(inputs) {
  const {
    navigation,
    expectedActivityId,
    deliveredActivities = [],
    missing,
    unreachable,
    hadCode,
    qaParamConfigured,
  } = inputs;

  // 1. Navigation failed — nothing else matters
  if (!navigation || !navigation.ok) {
    return {
      status: STATUS.NAVIGATION_FAILED,
      impact: IMPACT.OPERATIONAL,
      alertable: false,
      reason:
        `Puppeteer could not load the URL after ${navigation?.attempts ?? '?'} attempts` +
        (navigation?.error ? `: ${navigation.error}` : '.'),
    };
  }

  // 2. Activity had no custom code — nothing to verify
  if (hadCode === false) {
    return {
      status: STATUS.NO_CODE,
      impact: IMPACT.OK,
      alertable: false,
      reason: 'Activity has no <script> or <style> content — no selectors to verify.',
    };
  }

  // 3. Activity did not deliver on this URL
  const delivered = deliveredActivities.some(
    (a) => String(a.activityId) === String(expectedActivityId)
  );
  if (!delivered) {
    const hint = qaParamConfigured
      ? 'QA parameter is configured but the activity still did not deliver. Verify the QA audience is attached to this activity in Target.'
      : 'No QA parameter / QA URL is configured. If this activity targets a specific audience, the checker may not qualify. Consider configuring QA access.';
    return {
      status: STATUS.NOT_DELIVERED,
      impact: IMPACT.ADVISORY,
      alertable: false,
      reason: `Activity ${expectedActivityId} did not appear in any delivery / interact response on this page. ${hint}`,
    };
  }

  // 4. Activity delivered — now check selector health
  const missingCount = countSelectors(missing);
  const unreachableCount = countSelectors(unreachable);

  if (missingCount === 0) {
    return {
      status: STATUS.DELIVERED_AND_HEALTHY,
      impact: IMPACT.OK,
      alertable: false,
      reason: 'Activity delivered and all selectors are present in the live DOM.',
    };
  }

  // If everything missing is inside cross-origin iframes, we can't be sure.
  if (unreachableCount === missingCount && missingCount > 0) {
    return {
      status: STATUS.PARTIALLY_UNCHECKABLE,
      impact: IMPACT.UNKNOWN,
      alertable: false,
      reason:
        'Some selectors are not in the main document. The page contains cross-origin iframes ' +
        'we could not inspect, so we cannot confirm whether those selectors are truly broken.',
    };
  }

  // Genuine selector break
  const impact =
    missing.JavaScript_Selectors && missing.JavaScript_Selectors.length > 0
      ? IMPACT.CRITICAL
      : IMPACT.MODERATE;

  return {
    status: STATUS.DELIVERED_BUT_SELECTORS_MISSING,
    impact,
    alertable: true,
    reason: `Activity delivered, but ${missingCount} selector(s) are missing from the DOM.`,
  };
}

function countSelectors(bucket) {
  if (!bucket) return 0;
  return (
    (bucket.CSS_Selectors ? bucket.CSS_Selectors.length : 0) +
    (bucket.IDs_Selectors ? bucket.IDs_Selectors.length : 0) +
    (bucket.JavaScript_Selectors ? bucket.JavaScript_Selectors.length : 0)
  );
}

module.exports = {
  STATUS,
  IMPACT,
  classify,
  _internals: { countSelectors },
};
