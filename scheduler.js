/**
 * scheduler.js
 *
 * Automated check runner for the Adobe Target Activity Monitor.
 *
 * Wakes up every minute via node-cron, queries the database for activities
 * that are due for a check (based on their configured frequency), runs the
 * full validation pipeline for each one, records results, updates state,
 * and fires alerts when warranted.
 *
 * Alerting rules (Piece 4 — regression-aware):
 *
 *   1. Alert on TRANSITION only. Healthy → Broken fires an alert.
 *      Broken → Broken (still broken) does NOT re-alert.
 *
 *   2. RECOVERY alert. Broken → Healthy fires a "recovered" email so the
 *      team knows the fix landed.
 *
 *   3. FLAP PROTECTION. Require N consecutive failures (configurable,
 *      default 2) before firing the first "broken" alert. This prevents
 *      3am pages for transient issues.
 *
 *   4. DEDUPLICATION. Same activity + same status + same day = don't
 *      send the same alert again.
 *
 *   5. TOKEN EXPIRY. Skip clients whose bearer token has expired. Log a
 *      warning so the operator knows to refresh it.
 *
 * The scheduler runs inside the Express process — no separate service needed.
 * It starts only after the vault is unlocked (credentials are encrypted at
 * rest and can't be read until the passphrase is entered).
 */

'use strict';

const cron = require('node-cron');
const db = require('./database');
const encryption = require('./encryption');
const { extractSelectors } = require('./selectorExtractor');
const { checkSelectorsOnUrl } = require('./domChecker');
const { classify } = require('./validationStatus');
const { applyQaParam, isQaConfigured } = require('./qaUrl');
const emailSender = require('./emailSender');
const reportGen = require('./reportGenerator');
const tokenManager = require('./tokenManager');
const { suggestReplacements } = require('./selectorSuggester');

// Dynamic import of node-fetch.
const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));

// --- Configuration -----------------------------------------------------------

// When a check finds broken selectors, how long to wait before running a
// confirmation check (seconds). This inline double-check replaces the old
// "wait N cycles" flap protection — no wasted hours on long intervals.
const CONFIRMATION_DELAY_SEC = parseInt(process.env.CONFIRMATION_DELAY_SEC, 10) || 15;

// Target API retry settings (same as email.js).
const TARGET_API_MAX_RETRIES = 3;
const TARGET_API_BASE_BACKOFF_MS = 1000;
const TARGET_API_TIMEOUT_MS = 30000;

// --- State -------------------------------------------------------------------

let cronJob = null;
let isRunning = false; // Prevents overlapping runs.

// --- Public API --------------------------------------------------------------

/**
 * Start the scheduler. Call this after the vault is unlocked.
 * The cron runs every minute — each tick checks what's due and runs it.
 */
function start() {
  if (cronJob) {
    console.log('[scheduler] Already running.');
    return;
  }

  if (!encryption.isUnlocked()) {
    console.log('[scheduler] Cannot start — vault is locked.');
    return;
  }

  cronJob = cron.schedule('* * * * *', async () => {
    if (isRunning) {
      console.log('[scheduler] Previous run still in progress, skipping tick.');
      return;
    }
    isRunning = true;
    try {
      await runDueChecks();
    } catch (err) {
      console.error('[scheduler] Unhandled error in run:', err.message);
    } finally {
      isRunning = false;
    }
  });

  console.log('[scheduler] Started — checking every minute.');

  // Run a retention cleanup once at startup.
  try {
    const pruned = db.pruneOldCheckRuns(90);
    const prunedAlerts = db.pruneOldAlerts(180);
    if (pruned > 0 || prunedAlerts > 0) {
      console.log(`[scheduler] Retention cleanup: ${pruned} old check runs, ${prunedAlerts} old alerts removed.`);
    }
  } catch (err) {
    console.error('[scheduler] Retention cleanup failed:', err.message);
  }
}

/**
 * Stop the scheduler. Call on shutdown or when locking the vault.
 */
function stop() {
  if (cronJob) {
    cronJob.stop();
    cronJob = null;
    console.log('[scheduler] Stopped.');
  }
}

/**
 * Is the scheduler currently running?
 */
function isActive() {
  return cronJob !== null;
}

// --- Core loop ---------------------------------------------------------------

/**
 * Query all active monitored activities, filter to those that are due,
 * and run checks sequentially.
 */
async function runDueChecks() {
  if (!encryption.isUnlocked()) {
    console.log('[scheduler] Vault locked — skipping this tick.');
    return;
  }

  const allActivities = db.getAllActiveMonitoredActivities();
  const due = allActivities.filter((a) => db.isDueForCheck(a));

  if (due.length === 0) return; // Nothing due — silent, no log spam.

  console.log(`[scheduler] ${due.length} activit${due.length === 1 ? 'y' : 'ies'} due for check.`);

  // Group by client to avoid decrypting the same credentials multiple times.
  const byClient = {};
  for (const activity of due) {
    if (!byClient[activity.client_id]) byClient[activity.client_id] = [];
    byClient[activity.client_id].push(activity);
  }

  for (const [clientIdStr, activities] of Object.entries(byClient)) {
    const clientId = Number(clientIdStr);
    let client;

    try {
      client = db.getClient(clientId);
    } catch (err) {
      console.error(`[scheduler] Failed to load client ${clientId}:`, err.message);
      continue;
    }

    if (!client) {
      console.error(`[scheduler] Client ${clientId} not found — skipping.`);
      continue;
    }

    // --- Token management ---
    // OAuth clients: auto-refresh token before running checks.
    // Manual clients: check 23-hour expiry window.
    if (client.auth_method === 'oauth') {
      try {
        const tokenResult = await tokenManager.getToken(client, db);
        client.bearerToken = tokenResult.token;
        if (client.token_expired) {
          db.updateClientToken(client.id, tokenResult.token);
        }
      } catch (err) {
        console.error(`[scheduler] OAuth token refresh failed for "${client.name}": ${err.message}`);
        console.warn(`[scheduler] Skipping ${activities.length} activities — no valid token.`);
        db.markTokenExpired(client.id);
        continue;
      }
    } else if (db.isTokenExpired(client)) {
      console.warn(`[scheduler] Client "${client.name}" — token expired. Skipping ${activities.length} activities.`);
      db.markTokenExpired(clientId);
      continue;
    }

    for (const activity of activities) {
      try {
        await runSingleCheck(client, activity);
      } catch (err) {
        console.error(`[scheduler] Check failed for "${activity.activity_name}" (${activity.activity_id}):`, err.message);
        // Record the failure so the state updates and we don't retry immediately.
        try {
          const errorResult = {
            status: 'NAVIGATION_FAILED',
            impact: 'Operational Issue',
            alertable: false,
            reason: `Scheduler error: ${err.message}`,
            implementation: null,
            missingSelectors: null,
            navigation: { ok: false, error: err.message, attempts: 0 },
          };
          db.recordCheckRun(activity.id, errorResult);
          db.updateActivityState(activity.id, errorResult);
        } catch (dbErr) {
          console.error(`[scheduler] Failed to record error state:`, dbErr.message);
        }
      }
    }
  }
}

// --- Single check execution --------------------------------------------------

/**
 * Run a full validation for one monitored activity:
 *   1. Fetch activity definition from Target Admin API
 *   2. Extract selectors
 *   3. Navigate to the page and check DOM
 *   4. Classify the result
 *   5. Record in check_runs
 *   6. Update activity_state (tracks transitions and consecutive counts)
 *   7. Decide whether to alert (regression-aware)
 */
async function runSingleCheck(client, activity) {
  const startTime = Date.now();
  const url = activity.page_url;

  console.log(`[scheduler] Checking "${activity.activity_name}" on ${url}`);

  // --- Step 1: Fetch activity definition from Target Admin API ---
  const targetHeaders = {
    Authorization: `Bearer ${client.bearerToken}`,
    'X-Api-Key': client.apiKey,
    Accept: 'application/vnd.adobe.target.v3+json',
  };

  let activityType = null;
  // Try all known Target activity types. 'ab' covers A/B and auto-allocate.
  // 'xt' covers Experience Targeting. 'abt' covers Automated Personalization.
  // The stored activity_type field (if available) is tried first as a fast path.
  const typesToTry = activity.activity_type
    ? [activity.activity_type, ...['ab', 'xt', 'abt'].filter(t => t !== activity.activity_type)]
    : ['ab', 'xt', 'abt'];

  for (const candidateType of typesToTry) {
    try {
      const probe = await fetchWithRetry(
        `https://mc.adobe.io/${client.tenant_id}/target/activities/${candidateType}/${activity.activity_id}`,
        { method: 'GET', headers: targetHeaders, redirect: 'follow' }
      );
      if (probe && probe.ok) { activityType = candidateType; break; }
      // Log non-ok status to help debug auth/scope issues.
      if (probe) {
        const status = probe.status;
        if (status === 403 || status === 401) {
          console.warn(`[scheduler] Target API returned ${status} for type "${candidateType}" — check API key and OAuth scopes.`);
        }
      }
    } catch (err) {
      // If we get a 401, the token is invalid — mark it expired.
      if (err.message && err.message.includes('401')) {
        db.markTokenExpired(client.id);
        console.warn(`[scheduler] Token rejected by Target API for client "${client.name}" — marked as expired.`);
        return;
      }
    }
  }

  if (!activityType) {
    console.warn(`[scheduler] Activity ${activity.activity_id} not found as ab or xt.`);
    const result = {
      status: 'NAVIGATION_FAILED',
      impact: 'Operational Issue',
      alertable: false,
      reason: 'Activity not found in Target API as ab or xt type.',
      navigation: { ok: true, attempts: 0 },
      durationMs: Date.now() - startTime,
    };
    db.recordCheckRun(activity.id, result);
    db.updateActivityState(activity.id, result);
    return;
  }

  // --- Step 2: Fetch the full activity definition ---
  let activityDefinition;
  try {
    const response = await fetchWithRetry(
      `https://mc.adobe.io/${client.tenant_id}/target/activities/${activityType}/${activity.activity_id}`,
      { method: 'GET', headers: targetHeaders, redirect: 'follow' }
    );

    if (response.status === 401) {
      db.markTokenExpired(client.id);
      console.warn(`[scheduler] 401 from Target API — token expired for "${client.name}".`);
      return;
    }

    activityDefinition = await response.json();
  } catch (err) {
    console.error(`[scheduler] Failed to fetch activity definition:`, err.message);
    return;
  }

  // --- Step 3: Extract selectors ---
  const offerList = (activityDefinition.options || []).filter((o) => o.offerId !== 0);
  let extractionInput;
  let hadCode = true;

  try {
    if (offerList.length === 0) {
      extractionInput = processScriptParams(activityDefinition);
      if (Object.keys(extractionInput).length === 0) hadCode = false;
    } else {
      const offerHeaders = {
        Authorization: `Bearer ${client.bearerToken}`,
        'X-Api-Key': client.apiKey,
        Accept: 'application/vnd.adobe.target.v2+json',
      };
      const offerResponses = await Promise.all(
        offerList.map((offer) =>
          fetchWithRetry(
            `https://mc.adobe.io/${client.tenant_id}/target/offers/content/${offer.offerId}`,
            { method: 'GET', headers: offerHeaders, redirect: 'follow' }
          ).then((r) => r.json())
        )
      );
      extractionInput = processOfferParams(offerResponses);
      if (Object.keys(extractionInput).length === 0) hadCode = false;
    }
  } catch (err) {
    console.error(`[scheduler] Failed to extract code:`, err.message);
    return;
  }

  const selectors = hadCode
    ? extractSelectors(extractionInput)
    : { CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [], Unresolved_JS_Calls: [] };

  // Persist selectors and priority for conflict detection analysis.
  if (hadCode) {
    const priority = activityDefinition.priority != null ? activityDefinition.priority : null;
    try { db.saveActivitySelectors(activity.id, selectors, priority); } catch {}
  }

  // --- Step 4: Navigate and check DOM ---
  const { url: navigableUrl } = applyQaParam(url);
  let domResult = await checkSelectorsOnUrl(navigableUrl, selectors);

  // Store all delivered activities for this page (enables full-account conflict detection).
  if (domResult.deliveredActivities && domResult.deliveredActivities.length > 0 && activity.page_id) {
    try {
      db.savePageDeliveredActivities(activity.page_id, activity.client_id, domResult.deliveredActivities);
    } catch {}
  }

  // --- Step 5: Classify ---
  let verdict = classify({
    navigation: domResult.navigation,
    expectedActivityId: activity.activity_id,
    deliveredActivities: domResult.deliveredActivities,
    missing: domResult.missing,
    unreachable: domResult.unreachable,
    hadCode,
    qaParamConfigured: isQaConfigured(),
  });

  let durationMs = Date.now() - startTime;
  let confirmed = true;

  // --- Step 5.5: Inline confirmation check ---
  if (verdict.status === 'DELIVERED_BUT_SELECTORS_MISSING') {
    console.log(
      `[scheduler] "${activity.activity_name}" appears broken — running confirmation check in ${CONFIRMATION_DELAY_SEC}s…`
    );

    // Don't record the first check — the confirmation check produces the
    // authoritative result. Users see one check run per scheduled check.

    await new Promise((r) => setTimeout(r, CONFIRMATION_DELAY_SEC * 1000));

    // Confirmation check captures screenshots for the PDF report.
    const domResult2 = await checkSelectorsOnUrl(navigableUrl, selectors, {
      captureScreenshots: true,
    });
    const verdict2 = classify({
      navigation: domResult2.navigation,
      expectedActivityId: activity.activity_id,
      deliveredActivities: domResult2.deliveredActivities,
      missing: domResult2.missing,
      unreachable: domResult2.unreachable,
      hadCode,
      qaParamConfigured: isQaConfigured(),
    });

    durationMs = Date.now() - startTime;

    if (verdict2.status === 'DELIVERED_BUT_SELECTORS_MISSING') {
      console.log(`[scheduler] "${activity.activity_name}" CONFIRMED broken on second check.`);
      domResult = domResult2;
      verdict = verdict2;
      confirmed = true;
    } else {
      console.log(
        `[scheduler] "${activity.activity_name}" first check was broken, but confirmation passed (${verdict2.status}) — treating as transient.`
      );
      domResult = domResult2;
      verdict = verdict2;
      confirmed = false;
    }
  }

  // --- Step 5.6: Capture baseline screenshot on healthy checks ---
  // When a check passes, capture a viewport screenshot and store it as the
  // "last healthy" baseline. This baseline is shown in the PDF report when
  // the activity later breaks — giving stakeholders a "before vs after" view.
  const isHealthy =
    verdict.status === 'DELIVERED_AND_HEALTHY' ||
    verdict.status === 'NO_CODE';

  if (isHealthy && !domResult.screenshotCurrent) {
    // We don't have a screenshot yet (screenshots are only captured during
    // confirmation checks). Run a quick capture now.
    try {
      const baselineDom = await checkSelectorsOnUrl(navigableUrl, selectors, {
        captureScreenshots: true,
      });
      if (baselineDom.screenshotCurrent) {
        const savedPath = db.saveBaselineScreenshot(activity.id, baselineDom.screenshotCurrent);
        console.log(`[scheduler] Baseline screenshot saved for "${activity.activity_name}" → ${savedPath}`);
      }
    } catch (err) {
      console.error(`[scheduler] Failed to capture baseline screenshot:`, err.message);
    }
  } else if (isHealthy && domResult.screenshotCurrent) {
    // We already have a screenshot from the confirmation check (transient case
    // where first check failed but second passed).
    try {
      const savedPath = db.saveBaselineScreenshot(activity.id, domResult.screenshotCurrent);
      console.log(`[scheduler] Baseline screenshot saved for "${activity.activity_name}" → ${savedPath}`);
    } catch (err) {
      console.error(`[scheduler] Failed to save baseline:`, err.message);
    }
  }

  // --- Step 6: Record check run and update state ---
  const checkResult = buildCheckResult(verdict, domResult, selectors, durationMs);
  db.recordCheckRun(activity.id, checkResult);
  const stateChange = db.updateActivityState(activity.id, checkResult);

  console.log(
    `[scheduler] "${activity.activity_name}" → ${verdict.status} (${verdict.impact}) [${durationMs}ms]` +
    (stateChange.transitioned ? ` *** TRANSITION from ${stateChange.previousStatus} ***` : '') +
    (!confirmed ? ' [transient — not alerting]' : '')
  );

  // --- Step 7: Regression-aware alerting ---
  if (confirmed) {
    // Load baseline screenshot for PDF comparison.
    const baselineScreenshot = db.loadBaselineScreenshot(activity.id);
    if (baselineScreenshot) {
      domResult.screenshotBaseline = baselineScreenshot;
      console.log(`[scheduler] Loaded baseline screenshot for "${activity.activity_name}" for PDF comparison.`);
    }

    // Generate selector suggestions for broken activities.
    if (verdict.status === 'DELIVERED_BUT_SELECTORS_MISSING' && domResult.domSnapshot) {
      try {
        const suggestions = {};
        const missing = domResult.missing || {};

        if (missing.CSS_Selectors && missing.CSS_Selectors.length > 0) {
          Object.assign(suggestions, suggestReplacements(missing.CSS_Selectors, domResult.domSnapshot, 'CSS'));
        }
        if (missing.IDs_Selectors && missing.IDs_Selectors.length > 0) {
          Object.assign(suggestions, suggestReplacements(missing.IDs_Selectors, domResult.domSnapshot, 'ID'));
        }

        const totalSuggestions = Object.values(suggestions).reduce((sum, arr) => sum + arr.length, 0);
        if (totalSuggestions > 0) {
          domResult.selectorSuggestions = suggestions;
          console.log(`[scheduler] Generated ${totalSuggestions} selector suggestions for "${activity.activity_name}".`);
        }
      } catch (err) {
        console.error(`[scheduler] Selector suggestion failed:`, err.message);
      }
    }

    await handleAlerting(activity, verdict, stateChange, domResult, selectors, client);
  }
}

/**
 * Build a standardized check result object for recording.
 */
function buildCheckResult(verdict, domResult, selectors, durationMs) {
  return {
    ...verdict,
    implementation: domResult.implementation,
    missingSelectors: domResult.missing,
    unreachableSelectors: domResult.unreachable,
    unresolvedJsCalls: selectors.Unresolved_JS_Calls || [],
    deliveredActivities: domResult.deliveredActivities,
    navigation: domResult.navigation,
    durationMs,
    crossOriginIframeCount: domResult.crossOriginIframeCount || 0,
  };
}

// --- Alerting logic ----------------------------------------------------------

/**
 * Decide whether to send an alert. By the time this runs, broken results
 * have already been confirmed by the inline double-check in runSingleCheck.
 * So we just need:
 *   - Alert on confirmed broken (with dedup — once per day per activity)
 *   - Recovery alert when broken → healthy
 */
async function handleAlerting(activity, verdict, stateChange, domResult, selectors, client) {
  const recipients = activity.alert_recipients;
  if (!recipients) return;
  if (!emailSender.isReady()) return;

  const today = new Date().toDateString();
  const reportBaseUrl = process.env.REPORT_BASE_URL || `http://localhost:${process.env.PORT || 4201}`;

  // --- Case 1: Activity is broken (confirmed by inline double-check) ---
  if (verdict.status === 'DELIVERED_BUT_SELECTORS_MISSING') {
    const dedupKey = `${activity.id}:BROKEN:${today}`;
    if (db.wasAlertSentToday(dedupKey)) {
      console.log(`[alerting] "${activity.activity_name}" — broken alert already sent today, skipping.`);
      return;
    }

    // Save interactive report
    let reportUrl = null;
    try {
      const reportId = db.saveReport({
        monitorId: activity.id,
        activityName: activity.activity_name,
        activityId: activity.activity_id,
        pageUrl: activity.page_url,
        clientName: client.name,
        status: verdict.status,
        impact: verdict.impact,
        reason: verdict.reason,
        implementation: domResult.implementation,
        missingSelectors: domResult.missing,
        unresolvedJs: selectors.Unresolved_JS_Calls || [],
        selectorSuggestions: domResult.selectorSuggestions || null,
        screenshotCurrent: domResult.screenshotCurrent,
        screenshotDefault: domResult.screenshotDefault,
        screenshotBaseline: domResult.screenshotBaseline,
      });
      reportUrl = `${reportBaseUrl}/report/${reportId}`;
      console.log(`[alerting] Interactive report saved: ${reportUrl}`);
    } catch (err) {
      console.error(`[alerting] Failed to save interactive report:`, err.message);
    }

    const subject = `[${verdict.impact}] Activity "${activity.activity_name}" — Selectors Missing`;

    // Generate PDF report
    let attachments = [];
    try {
      const pdfBuffer = await reportGen.generateBrokenReport({ client, activity, verdict, domResult, selectors });
      const filename = `Observatory_Alert_${activity.activity_id}_${Date.now()}.pdf`;
      attachments = [{ filename, content: pdfBuffer }];
      console.log(`[alerting] PDF report generated: ${filename} (${(pdfBuffer.length / 1024).toFixed(1)} KB)`);
    } catch (err) {
      console.error(`[alerting] PDF generation failed — sending without attachment:`, err.message);
    }

    const html = renderSimpleEmailBody(activity, verdict, 'broken', reportUrl);
    await emailSender.send(recipients, subject, html, attachments);

    const reportId = reportUrl ? reportUrl.split('/report/')[1] : null;
    db.recordAlert(activity.id, { recipients, status: verdict.status, impact: verdict.impact, subject, dedupKey, reportId });
    console.log(`[alerting] BROKEN alert sent for "${activity.activity_name}" to ${recipients}`);
    return;
  }

  // --- Case 2: Activity recovered (broken → healthy) ---
  if (
    stateChange.transitioned &&
    stateChange.previousStatus === 'DELIVERED_BUT_SELECTORS_MISSING' &&
    (verdict.status === 'DELIVERED_AND_HEALTHY' || verdict.status === 'NO_CODE')
  ) {
    const dedupKey = `${activity.id}:RECOVERED:${today}`;
    if (db.wasAlertSentToday(dedupKey)) return;

    // Save recovery report
    let reportUrl = null;
    try {
      const reportId = db.saveReport({
        monitorId: activity.id,
        activityName: activity.activity_name,
        activityId: activity.activity_id,
        pageUrl: activity.page_url,
        clientName: client.name,
        status: verdict.status,
        impact: 'Recovered',
        reason: 'All selectors are present. Activity is healthy.',
        implementation: domResult.implementation || null,
        missingSelectors: null,
        unresolvedJs: null,
        screenshotCurrent: domResult.screenshotCurrent,
        screenshotDefault: domResult.screenshotDefault,
        screenshotBaseline: null,
      });
      reportUrl = `${reportBaseUrl}/report/${reportId}`;
    } catch (err) {
      console.error(`[alerting] Failed to save recovery report:`, err.message);
    }

    const subject = `[Recovered] Activity "${activity.activity_name}" — Selectors Are Back`;

    let attachments = [];
    try {
      const pdfBuffer = await reportGen.generateRecoveryReport({ client, activity, verdict });
      const filename = `Observatory_Recovery_${activity.activity_id}_${Date.now()}.pdf`;
      attachments = [{ filename, content: pdfBuffer }];
    } catch (err) {
      console.error(`[alerting] PDF generation failed:`, err.message);
    }

    const html = renderSimpleEmailBody(activity, verdict, 'recovered', reportUrl);
    await emailSender.send(recipients, subject, html, attachments);

    const recoveryReportId = reportUrl ? reportUrl.split('/report/')[1] : null;
    db.recordAlert(activity.id, { recipients, status: verdict.status, impact: 'Recovered', subject, dedupKey, reportId: recoveryReportId });
    console.log(`[alerting] RECOVERY alert sent for "${activity.activity_name}" to ${recipients}`);
    return;
  }
}

/**
 * Simple, short email body with report link. The PDF attachment is the detailed
 * report; the interactive report link provides slider comparisons.
 */
function renderSimpleEmailBody(activity, verdict, type, reportUrl) {
  const timestamp = new Date().toLocaleString();
  const reportLink = reportUrl
    ? `<p style="font-family:Arial,sans-serif;font-size:13px;margin-top:16px;">
        <a href="${esc(reportUrl)}" style="display:inline-block;padding:10px 20px;background:#e8a147;color:#1a1408;text-decoration:none;border-radius:4px;font-weight:600;font-size:13px;">View Interactive Report</a>
      </p>
      <p style="font-family:Arial,sans-serif;font-size:11px;color:#999;margin-top:4px;">
        Or copy this link: ${esc(reportUrl)}
      </p>`
    : '';

  if (type === 'broken') {
    return `
      <p style="font-family:Arial,sans-serif;font-size:14px;color:#333;">
        <strong>Activity "${esc(activity.activity_name)}"</strong> (ID: ${esc(activity.activity_id)}) has broken selectors.
      </p>
      <p style="font-family:Arial,sans-serif;font-size:13px;color:#555;">
        ${esc(verdict.reason)}
      </p>
      <p style="font-family:Arial,sans-serif;font-size:13px;color:#555;">
        URL: ${esc(activity.page_url)}<br/>
        Impact: <strong style="color:#c0392b;">${esc(verdict.impact)}</strong>
      </p>
      ${reportLink}
      <p style="font-family:Arial,sans-serif;font-size:12px;color:#999;margin-top:16px;">
        Full report also attached as PDF. — Observatory, ${esc(timestamp)}
      </p>
    `;
  }
  return `
    <p style="font-family:Arial,sans-serif;font-size:14px;color:#333;">
      <strong>Activity "${esc(activity.activity_name)}"</strong> (ID: ${esc(activity.activity_id)}) is <strong style="color:#27ae60;">healthy again</strong>.
    </p>
    <p style="font-family:Arial,sans-serif;font-size:13px;color:#555;">
      All selectors are present in the live DOM. No further action is required.
    </p>
    <p style="font-family:Arial,sans-serif;font-size:13px;color:#555;">
      URL: ${esc(activity.page_url)}
    </p>
    ${reportLink}
    <p style="font-family:Arial,sans-serif;font-size:12px;color:#999;margin-top:16px;">
      Full report also attached as PDF. — Observatory, ${esc(timestamp)}
    </p>
  `;
}

// --- Email rendering moved to reportGenerator.js (PDF) + renderSimpleEmailBody above ---

// --- Helpers (shared with email.js) ------------------------------------------

async function fetchWithRetry(url, options) {
  for (let attempt = 1; attempt <= TARGET_API_MAX_RETRIES; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), TARGET_API_TIMEOUT_MS);
      const response = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timeoutId);
      if (response.ok) return response;
      if (response.status >= 400 && response.status < 500) return response;
      console.error(`[fetchWithRetry] ${attempt}/${TARGET_API_MAX_RETRIES} — status ${response.status}`);
    } catch (error) {
      console.error(`[fetchWithRetry] ${attempt}/${TARGET_API_MAX_RETRIES} — ${error.message}`);
    }
    if (attempt < TARGET_API_MAX_RETRIES) {
      await new Promise((r) => setTimeout(r, TARGET_API_BASE_BACKOFF_MS * Math.pow(2, attempt - 1)));
    }
  }
  throw new Error(`fetchWithRetry failed after ${TARGET_API_MAX_RETRIES} attempts: ${url}`);
}

function processScriptParams(apiResponse) {
  const optionToExperienceMap = {};
  const scriptParams = {};
  (apiResponse.experiences || []).forEach((exp) => {
    (exp.optionLocations || []).forEach((loc) => {
      optionToExperienceMap[loc.optionLocalId] = exp.name;
    });
  });
  (apiResponse.options || []).forEach((option) => {
    const experienceName = optionToExperienceMap[option.optionLocalId];
    if (!experienceName) return;
    (option.offerTemplates || []).forEach((template) => {
      (template.templateParameters || []).forEach((param) => {
        if (param.name === 'offerContent' && (param.value.includes('<script>') || param.value.includes('<style>'))) {
          if (!scriptParams[experienceName]) scriptParams[experienceName] = [];
          scriptParams[experienceName].push(param.value);
        }
      });
    });
  });
  return scriptParams;
}

function processOfferParams(responses) {
  const processedData = {};
  responses.forEach((response) => {
    if (!response || !response.name) return;
    if (!processedData[response.name]) processedData[response.name] = [];
    processedData[response.name].push(response.content);
  });
  return processedData;
}

function esc(s) {
  if (s == null) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// --- Export ------------------------------------------------------------------

module.exports = {
  start,
  stop,
  isActive,
  // Exposed for testing:
  _internals: {
    runDueChecks,
    runSingleCheck,
    handleAlerting,
    CONFIRMATION_DELAY_SEC,
  },
};
