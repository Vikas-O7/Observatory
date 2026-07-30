/**
 * deliveryResponseParser.js
 *
 * Identifies the Adobe Target / Web SDK implementation used by an intercepted
 * network call and extracts the activities delivered.
 *
 * Supports:
 *   - at.js  — classic Target delivery (/rest/v1/delivery, mc.adobe.io hosts,
 *              response shape: execute.pageLoad.options / execute.mboxes /
 *              prefetch, with response tokens like "activity.id").
 *   - alloy  — Adobe Experience Platform Web SDK
 *              (edge.adobedc.net/ee/v1|v2/interact, response shape:
 *              handle[{ type: "personalization:decisions", payload: [...] }]
 *              where each item has scopeDetails.activity.id / .experience.id).
 *
 * References (verified):
 *   - at.js response tokens: activity.id, activity.name, experience.id,
 *     experience.name
 *   - alloy personalization:decisions: scopeDetails.activity.id /
 *     experience.id and scopeDetails.decisionProvider === "TGT" for Target
 *     (vs AJO which also uses this channel)
 *
 * Design notes:
 *   - Pure module: no I/O, no globals, deterministic.
 *   - Returns a normalized shape so callers don't need to branch on
 *     implementation.
 */

'use strict';

// --- Implementation detection ------------------------------------------------

/**
 * Decide whether an intercepted network call looks like at.js, alloy, or
 * neither. Inference is by URL path first, then payload shape as a tiebreaker.
 *
 * Matching is deliberately broad:
 *   - at.js endpoints live on mc.adobe.io or tt.omtrdc.net and the path
 *     contains either /rest/v1/delivery, /m2/..., or /mbox/.
 *   - alloy endpoints live on adobedc.net (or CNAME'd) and the path contains
 *     /interact (v1 or v2) or /collect.
 */
function detectImplementation(requestUrl, requestPayload, responseBody) {
  if (!requestUrl) return 'unknown';

  const url = String(requestUrl);

  const isAtJsUrl =
    /\/rest\/v1\/delivery/i.test(url) ||
    /tt\.omtrdc\.net\//i.test(url) ||
    /\/m2\/[^/]+\/mbox\//i.test(url);

  const isAlloyUrl =
    /adobedc\.net\/ee(\/v\d+)?\/interact/i.test(url) ||
    /\/ee(\/v\d+)?\/interact/i.test(url);

  if (isAlloyUrl) return 'alloy';
  if (isAtJsUrl) return 'at.js';

  // Fall back on payload shape if URL is ambiguous (CNAMEs, custom edges).
  if (responseBody && typeof responseBody === 'object') {
    if (Array.isArray(responseBody.handle)) return 'alloy';
    if (responseBody.execute || responseBody.prefetch) return 'at.js';
  }
  if (requestPayload && typeof requestPayload === 'object') {
    if (requestPayload.query && requestPayload.query.personalization) return 'alloy';
    if (requestPayload.execute || requestPayload.prefetch) return 'at.js';
  }

  return 'unknown';
}

// --- at.js parsing -----------------------------------------------------------

/**
 * Extract activities from an at.js delivery response.
 *
 * Response shape (summarized):
 *   {
 *     execute: {
 *       pageLoad: { options: [ { responseTokens: { "activity.id": ..., ... } } ] },
 *       mboxes:   [ { name, options: [...], responseTokens: {...} } ]
 *     },
 *     prefetch: {
 *       pageLoad: {...},
 *       mboxes:   [...],
 *       views:    [ { name, options: [...] } ]
 *     }
 *   }
 */
function parseAtJsResponse(responseBody) {
  const activities = [];
  if (!responseBody || typeof responseBody !== 'object') return activities;

  const pushFromOptions = (options, mboxName) => {
    if (!Array.isArray(options)) return;
    for (const opt of options) {
      const tokens = opt.responseTokens || {};
      const activityId = tokens['activity.id'];
      const activityName = tokens['activity.name'];
      if (!activityId) continue;
      activities.push({
        activityId: String(activityId),
        activityName: activityName || 'Unknown',
        experienceId:
          tokens['experience.id'] !== undefined ? String(tokens['experience.id']) : 'N/A',
        experienceName: tokens['experience.name'] || 'N/A',
        mboxName: mboxName || tokens['mbox.name'] || null,
        source: 'at.js',
      });
    }
  };

  const walkContainer = (container) => {
    if (!container) return;
    if (container.pageLoad && Array.isArray(container.pageLoad.options)) {
      pushFromOptions(container.pageLoad.options, null);
    }
    if (Array.isArray(container.mboxes)) {
      for (const mbox of container.mboxes) {
        pushFromOptions(mbox.options, mbox.name);
      }
    }
    if (Array.isArray(container.views)) {
      for (const view of container.views) {
        pushFromOptions(view.options, view.name);
      }
    }
  };

  walkContainer(responseBody.execute);
  walkContainer(responseBody.prefetch);

  return activities;
}

// --- alloy (Web SDK) parsing -------------------------------------------------

/**
 * Extract Target activities from an alloy interact response.
 *
 * Response shape (summarized — from Adobe's hybrid personalization docs):
 *   {
 *     handle: [
 *       { type: "identity:result", payload: [...] },
 *       {
 *         type: "personalization:decisions",
 *         payload: [
 *           {
 *             id, scope,
 *             scopeDetails: {
 *               decisionProvider: "TGT" | "AJO" | ...,
 *               activity:   { id, ... },
 *               experience: { id, ... },
 *               ...
 *             },
 *             items: [...]
 *           }
 *         ]
 *       }
 *     ]
 *   }
 */
function parseAlloyResponse(responseBody) {
  const activities = [];
  if (!responseBody || !Array.isArray(responseBody.handle)) return activities;

  for (const block of responseBody.handle) {
    if (!block || block.type !== 'personalization:decisions') continue;
    if (!Array.isArray(block.payload)) continue;

    for (const proposition of block.payload) {
      const details = proposition.scopeDetails;
      if (!details) continue;

      // Only include Target-provided decisions. AJO / other providers appear
      // on the same channel but aren't Adobe Target activities.
      if (details.decisionProvider && details.decisionProvider !== 'TGT') continue;

      const activityId = details.activity && details.activity.id;
      if (!activityId) continue;

      activities.push({
        activityId: String(activityId),
        activityName: (details.activity && details.activity.name) || 'Unknown',
        experienceId:
          details.experience && details.experience.id !== undefined
            ? String(details.experience.id)
            : 'N/A',
        experienceName: (details.experience && details.experience.name) || 'N/A',
        mboxName: proposition.scope || null,
        source: 'alloy',
      });
    }
  }

  return activities;
}

// --- Public entry ------------------------------------------------------------

/**
 * Given an intercepted network call, return:
 *   {
 *     implementation: 'at.js' | 'alloy' | 'unknown',
 *     activities:     [ { activityId, activityName, experienceId,
 *                         experienceName, mboxName, source } ]
 *   }
 *
 * Callers can merge `activities` across multiple intercepted calls.
 */
function parseDeliveryCall(requestUrl, requestPayload, responseBody) {
  const implementation = detectImplementation(requestUrl, requestPayload, responseBody);

  let activities = [];
  if (implementation === 'at.js') {
    activities = parseAtJsResponse(responseBody);
  } else if (implementation === 'alloy') {
    activities = parseAlloyResponse(responseBody);
  }

  return { implementation, activities };
}

/**
 * Deduplicate activities across multiple calls by (activityId, experienceId).
 * Preserves first-seen order. Useful when a page fires multiple delivery /
 * interact calls that include the same activity.
 */
function dedupeActivities(activities) {
  const seen = new Set();
  const out = [];
  for (const act of activities) {
    const key = `${act.activityId}::${act.experienceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(act);
  }
  return out;
}

module.exports = {
  detectImplementation,
  parseDeliveryCall,
  parseAtJsResponse,
  parseAlloyResponse,
  dedupeActivities,
};
