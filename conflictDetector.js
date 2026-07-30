/**
 * conflictDetector.js
 *
 * Detects conflicts between Adobe Target activities that share the same page.
 * Two activities "conflict" when they both target the same DOM element(s) —
 * one can silently overwrite the other's changes, causing visual glitches,
 * broken tests, or stale experiences winning over fresh campaigns.
 *
 * Conflict types (by severity):
 *
 *   EXACT_SELECTOR_MATCH (High)
 *     Both activities have the exact same CSS selector. They will both try
 *     to modify the same element. The one with higher priority wins; the
 *     other silently fails.
 *
 *   SHARED_ID_TARGET (High)
 *     Both activities target the same element by ID (getElementById or #id
 *     in CSS). IDs are unique per document — this is a guaranteed collision.
 *
 *   SHARED_JS_TARGET (High)
 *     Both activities have JavaScript that queries the same selector or ID.
 *     Both scripts will run and fight over the same DOM node.
 *
 *   PARENT_CHILD (Medium)
 *     Activity A targets a parent element, Activity B targets a child within
 *     it. If A replaces innerHTML, B's target element is destroyed. Even if
 *     A only modifies styles, it can affect B's visual rendering.
 *
 *   CSS_RULE_OVERLAP (Low)
 *     Both activities inject CSS rules targeting the same selector. The
 *     cascade determines which styles apply. Usually additive, but can
 *     cause unexpected visual outcomes.
 *
 * Pure module — no I/O, no globals.
 */

'use strict';

const SEVERITY = Object.freeze({
  HIGH: 'High',
  MEDIUM: 'Medium',
  LOW: 'Low',
});

// =============================================================================
// Public API
// =============================================================================

/**
 * Analyze a set of activities for conflicts.
 *
 * @param {Array<{
 *   id: number,
 *   activity_id: string,
 *   activity_name: string,
 *   page_url: string,
 *   client_name: string,
 *   last_selectors_json: string,  // JSON of { CSS_Selectors, IDs_Selectors, JavaScript_Selectors }
 *   last_status: string,
 * }>} activities — from database
 *
 * @returns {{
 *   totalConflicts: number,
 *   bySeverity: { High: number, Medium: number, Low: number },
 *   pages: Array<{
 *     url: string,
 *     activityCount: number,
 *     conflicts: Array<Conflict>,
 *   }>
 * }}
 */
function detectConflicts(activities) {
  // Group activities by normalized URL.
  const byUrl = new Map();
  for (const act of activities) {
    const url = normalizeUrl(act.page_url);
    if (!byUrl.has(url)) byUrl.set(url, []);
    byUrl.get(url).push(parseActivity(act));
  }

  const pages = [];
  let totalConflicts = 0;
  const bySeverity = { High: 0, Medium: 0, Low: 0 };

  for (const [url, acts] of byUrl) {
    if (acts.length < 2) continue; // No conflict possible with a single activity.

    const conflicts = [];

    // Compare every pair of activities on this URL.
    for (let i = 0; i < acts.length; i++) {
      for (let j = i + 1; j < acts.length; j++) {
        const pairConflicts = findConflictsBetween(acts[i], acts[j]);
        conflicts.push(...pairConflicts);
      }
    }

    if (conflicts.length > 0) {
      pages.push({
        url,
        activityCount: acts.length,
        activities: acts.map(a => ({
          id: a.id,
          activityId: a.activityId,
          name: a.name,
          clientName: a.clientName,
          status: a.status,
          priority: a.priority,
        })),
        conflicts,
      });
      totalConflicts += conflicts.length;
      for (const c of conflicts) {
        bySeverity[c.severity] = (bySeverity[c.severity] || 0) + 1;
      }
    }
  }

  // Sort pages by conflict count descending.
  pages.sort((a, b) => b.conflicts.length - a.conflicts.length);

  // Count suppressed activities — activities that lose every conflict they're in.
  const suppressedSet = new Set();
  for (const page of pages) {
    for (const c of page.conflicts) {
      if (c.priorityResolution && c.priorityResolution.loser) {
        suppressedSet.add(c.priorityResolution.loser.activityId);
      }
    }
  }

  return { totalConflicts, bySeverity, suppressedActivities: suppressedSet.size, pages };
}

// =============================================================================
// Core comparison logic
// =============================================================================

function findConflictsBetween(actA, actB) {
  const conflicts = [];

  // --- 1. Exact CSS selector matches (HIGH) ---
  const sharedCss = intersect(actA.cssSelectors, actB.cssSelectors);
  for (const sel of sharedCss) {
    conflicts.push({
      type: 'EXACT_SELECTOR_MATCH',
      severity: SEVERITY.HIGH,
      selector: sel,
      activityA: briefActivity(actA),
      activityB: briefActivity(actB),
      explanation: `Both activities use the exact CSS selector "${sel}". They will both modify the same element — the higher-priority activity wins, the other is silently overridden.`,
    });
  }

  // --- 2. Shared ID targets (HIGH) ---
  const sharedIds = intersect(actA.idTargets, actB.idTargets);
  for (const id of sharedIds) {
    conflicts.push({
      type: 'SHARED_ID_TARGET',
      severity: SEVERITY.HIGH,
      selector: `#${id}`,
      activityA: briefActivity(actA),
      activityB: briefActivity(actB),
      explanation: `Both activities target the element with ID "${id}". Since IDs are unique in the DOM, both are modifying the exact same element.`,
    });
  }

  // --- 3. Shared JS selector targets (HIGH) ---
  const sharedJsTargets = intersect(actA.jsTargets, actB.jsTargets);
  for (const target of sharedJsTargets) {
    conflicts.push({
      type: 'SHARED_JS_TARGET',
      severity: SEVERITY.HIGH,
      selector: target,
      activityA: briefActivity(actA),
      activityB: briefActivity(actB),
      explanation: `Both activities have JavaScript targeting "${target}". Both scripts will execute and manipulate the same DOM node.`,
    });
  }

  // --- 4. Parent-child relationships (MEDIUM) ---
  // Check if any selector in A is an ancestor of any selector in B, or vice versa.
  // Skip pairs already reported as exact matches.
  const allSelectorsA = [...actA.cssSelectors, ...actA.jsTargets];
  const allSelectorsB = [...actB.cssSelectors, ...actB.jsTargets];
  const alreadyReported = new Set([...sharedCss, ...sharedJsTargets]);

  for (const selA of allSelectorsA) {
    for (const selB of allSelectorsB) {
      if (selA === selB) continue; // Already covered by exact match.
      if (alreadyReported.has(selA) && alreadyReported.has(selB)) continue;

      const relationship = checkContainment(selA, selB);
      if (relationship) {
        const key = [selA, selB].sort().join('|||');
        if (alreadyReported.has(key)) continue;
        alreadyReported.add(key);

        conflicts.push({
          type: 'PARENT_CHILD',
          severity: SEVERITY.MEDIUM,
          selector: `${relationship.parent} → ${relationship.child}`,
          parentSelector: relationship.parent,
          childSelector: relationship.child,
          activityA: briefActivity(actA),
          activityB: briefActivity(actB),
          explanation: `"${relationship.parentActivity}" targets "${relationship.parent}" which contains "${relationship.child}" targeted by "${relationship.childActivity}". If the parent activity replaces content, the child activity's target element may be destroyed.`,
          _parentAct: relationship.parentActivity,
          _childAct: relationship.childActivity,
        });
      }
    }
  }

  // --- 5. CSS rule overlap via shared selectors in style blocks (LOW) ---
  // Already partially covered by exact match. Add LOW severity for cases
  // where both inject <style> with rules on the same element but different
  // selector specificity (e.g., .hero vs div.hero).
  // This is heuristic — check if selectors target elements with shared class/ID.
  const classesA = extractClassNames(actA.cssSelectors);
  const classesB = extractClassNames(actB.cssSelectors);
  const sharedClasses = intersect(classesA, classesB);
  // Only flag if there are shared classes NOT already covered by exact match.
  for (const cls of sharedClasses) {
    const exactCssMatch = sharedCss.some(s => s.includes(`.${cls}`));
    if (exactCssMatch) continue;
    conflicts.push({
      type: 'CSS_RULE_OVERLAP',
      severity: SEVERITY.LOW,
      selector: `.${cls}`,
      activityA: briefActivity(actA),
      activityB: briefActivity(actB),
      explanation: `Both activities inject CSS rules that reference the class "${cls}" in different selectors. The cascade determines which styles apply, but the visual result may be unexpected.`,
    });
  }

  // --- 6. Priority annotation — who wins? ---
  // In Adobe Target, lower priority number = higher priority.
  // Priority 0 beats priority 5. When both have the same priority, Target
  // uses activity ID (lower ID wins) as a tiebreaker.
  annotatePriority(conflicts, actA, actB);

  return conflicts;
}

// =============================================================================
// Priority analysis
// =============================================================================

/**
 * Annotate conflicts with priority resolution information.
 * In Adobe Target:
 *   - Lower priority number = higher priority (0 beats 5)
 *   - Same priority = Target uses activity ID as tiebreaker (lower ID wins)
 *   - Priority is per-activity, not per-experience
 *
 * Adds to each conflict:
 *   - priorityResolution: { winner, loser, reason }
 *   - Enhanced explanation text
 */
function annotatePriority(conflicts, actA, actB) {
  const priA = actA.priority;
  const priB = actB.priority;

  // If neither has priority data, skip annotation.
  if (priA == null && priB == null) return;

  for (const conflict of conflicts) {
    // Only annotate High severity conflicts — these are the ones where
    // priority actually determines which activity renders.
    if (conflict.severity !== SEVERITY.HIGH) continue;

    let winner, loser, reason;

    if (priA != null && priB != null) {
      if (priA < priB) {
        winner = actA; loser = actB;
        reason = `"${actA.name}" has higher priority (${priA}) than "${actB.name}" (${priB}) — it always wins for this selector.`;
      } else if (priB < priA) {
        winner = actB; loser = actA;
        reason = `"${actB.name}" has higher priority (${priB}) than "${actA.name}" (${priA}) — it always wins for this selector.`;
      } else {
        // Same priority — tiebreaker is activity ID (lower wins).
        const idA = parseInt(actA.activityId, 10) || 0;
        const idB = parseInt(actB.activityId, 10) || 0;
        if (idA < idB) {
          winner = actA; loser = actB;
          reason = `Both have priority ${priA}. Target uses activity ID as tiebreaker — "${actA.name}" (ID: ${actA.activityId}) wins over "${actB.name}" (ID: ${actB.activityId}).`;
        } else {
          winner = actB; loser = actA;
          reason = `Both have priority ${priA}. Target uses activity ID as tiebreaker — "${actB.name}" (ID: ${actB.activityId}) wins over "${actA.name}" (ID: ${actA.activityId}).`;
        }
      }
    } else {
      // Only one has priority data.
      const known = priA != null ? actA : actB;
      const unknown = priA != null ? actB : actA;
      reason = `"${known.name}" has priority ${known.priority}. Priority for "${unknown.name}" is unknown — cannot determine winner.`;
      winner = null; loser = null;
    }

    conflict.priorityResolution = {
      winner: winner ? { name: winner.name, activityId: winner.activityId, priority: winner.priority } : null,
      loser: loser ? { name: loser.name, activityId: loser.activityId, priority: loser.priority } : null,
      reason,
    };

    // Append priority context to the human-readable explanation.
    if (winner && loser) {
      conflict.explanation += ` ⚡ Priority verdict: "${winner.name}" (priority ${winner.priority}) renders; "${loser.name}" (priority ${loser.priority}) is silently suppressed.`;
    }
  }
}

// =============================================================================
// Containment analysis
// =============================================================================

/**
 * Check if one CSS selector is a parent (ancestor) of the other.
 * Uses a simplified model: split each selector by descendant combinators
 * (space) and check if the segments of one are a prefix of the other.
 *
 * Example: ".hero" is a parent of ".hero .title" because ".hero" appears
 * as a prefix when ".hero .title" is split into [".hero", ".title"].
 *
 * Returns null if no containment, or { parent, child, parentActivity, childActivity }.
 */
function checkContainment(selA, selB) {
  const partsA = splitSelector(selA);
  const partsB = splitSelector(selB);

  if (partsA.length === 0 || partsB.length === 0) return null;
  if (partsA.length === partsB.length) return null; // Same depth — not parent/child.

  // Check if A is a prefix of B (A is parent, B is child).
  if (partsA.length < partsB.length && isPrefix(partsA, partsB)) {
    return { parent: selA, child: selB };
  }

  // Check if B is a prefix of A.
  if (partsB.length < partsA.length && isPrefix(partsB, partsA)) {
    return { parent: selB, child: selA };
  }

  return null;
}

/**
 * Split a CSS selector into its descendant-combinator segments.
 * "div.hero > h2 span" → ["div.hero", ">", "h2", "span"]
 * We normalize by collapsing whitespace and splitting on spaces,
 * keeping child combinators (>) as separate tokens.
 */
function splitSelector(sel) {
  return sel.trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
}

function isPrefix(shorter, longer) {
  for (let i = 0; i < shorter.length; i++) {
    if (shorter[i] !== longer[i]) return false;
  }
  return true;
}

// =============================================================================
// Helpers
// =============================================================================

function parseActivity(row) {
  let selectors = { CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [] };
  try {
    selectors = JSON.parse(row.last_selectors_json || '{}');
  } catch {}

  // Extract bare targets from JS call expressions for comparison.
  const jsTargets = (selectors.JavaScript_Selectors || []).map(call => {
    const match = call.match(/['"`]([^'"`]+)['"`]/);
    return match ? match[1] : null;
  }).filter(Boolean);

  return {
    id: row.id,
    activityId: row.activity_id,
    name: row.activity_name,
    clientName: row.client_name,
    status: row.last_status,
    priority: row.last_priority != null ? row.last_priority : null,
    cssSelectors: selectors.CSS_Selectors || [],
    idTargets: selectors.IDs_Selectors || [],
    jsCalls: selectors.JavaScript_Selectors || [],
    jsTargets,
  };
}

function briefActivity(act) {
  return { id: act.id, activityId: act.activityId, name: act.name, clientName: act.clientName, priority: act.priority };
}

function intersect(arrA, arrB) {
  const setB = new Set(arrB);
  return [...new Set(arrA)].filter(x => setB.has(x));
}

/**
 * Extract class names from a list of CSS selectors.
 * ".hero .title" → ["hero", "title"]
 */
function extractClassNames(selectors) {
  const classes = new Set();
  const re = /\.([a-zA-Z_][\w-]*)/g;
  for (const sel of selectors) {
    let m;
    while ((m = re.exec(sel)) !== null) classes.add(m[1]);
  }
  return [...classes];
}

function normalizeUrl(url) {
  try {
    const u = new URL(url);
    // Strip trailing slash, fragment, and common tracking params for grouping.
    return (u.origin + u.pathname).replace(/\/$/, '').toLowerCase();
  } catch {
    return (url || '').toLowerCase().replace(/\/$/, '');
  }
}

module.exports = {
  detectConflicts,
  SEVERITY,
  _internals: {
    findConflictsBetween,
    checkContainment,
    splitSelector,
    extractClassNames,
    normalizeUrl,
    parseActivity,
    annotatePriority,
  },
};
