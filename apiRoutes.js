/**
 * apiRoutes.js
 *
 * Express router for all configuration and management endpoints.
 * Mounted at /api in the main server.
 *
 * Groups:
 *   /api/auth      — passphrase setup, unlock, status
 *   /api/clients   — CRUD for client/tenant configurations
 *   /api/monitor   — monitoring configuration (add/remove/update activities)
 *   /api/dashboard — health summary and activity states (Piece 5 stub)
 *   /api/history   — check run history per activity (Piece 6 stub)
 */

'use strict';

const express = require('express');
const db = require('./database');
const encryption = require('./encryption');
const scheduler = require('./scheduler');

const router = express.Router();

// =============================================================================
// Middleware: require vault to be unlocked for all routes except /auth/*
// =============================================================================

router.use((req, res, next) => {
  // Auth routes don't require unlock
  if (req.path.startsWith('/auth')) return next();

  if (!encryption.isUnlocked()) {
    return res.status(423).json({
      error: 'Vault is locked. Please unlock with your passphrase first.',
      code: 'VAULT_LOCKED',
    });
  }
  next();
});

// =============================================================================
// Auth — passphrase setup and unlock
// =============================================================================

router.get('/auth/status', (req, res) => {
  res.json({
    configured: db.isPassphraseConfigured(),
    unlocked: encryption.isUnlocked(),
    schedulerActive: scheduler.isActive(),
  });
});

router.post('/auth/setup', (req, res) => {
  const { passphrase } = req.body;
  if (!passphrase || passphrase.length < 4) {
    return res.status(400).json({ error: 'Passphrase must be at least 4 characters.' });
  }
  if (db.isPassphraseConfigured()) {
    return res.status(409).json({ error: 'Passphrase is already configured.' });
  }
  try {
    db.configurePassphrase(passphrase);
    scheduler.start();
    res.json({ ok: true, message: 'Passphrase configured, vault unlocked, scheduler started.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/auth/unlock', (req, res) => {
  const { passphrase } = req.body;
  if (!passphrase) {
    return res.status(400).json({ error: 'Passphrase is required.' });
  }
  if (!db.isPassphraseConfigured()) {
    return res.status(400).json({ error: 'Passphrase not configured yet. Use /auth/setup first.' });
  }
  const success = db.unlockWithPassphrase(passphrase);
  if (success) {
    scheduler.start();
    res.json({ ok: true, message: 'Vault unlocked, scheduler started.' });
  } else {
    res.status(401).json({ error: 'Wrong passphrase.' });
  }
});

router.post('/auth/lock', (req, res) => {
  scheduler.stop();
  encryption.lock();
  res.json({ ok: true, message: 'Scheduler stopped, vault locked.' });
});

// =============================================================================
// Clients CRUD
// =============================================================================

router.get('/clients', (req, res) => {
  try {
    const clients = db.getAllClients();
    // Strip encrypted fields from response, add computed fields
    const safe = clients.map(c => ({
      id: c.id,
      name: c.name,
      tenantId: c.tenant_id,
      authMethod: c.auth_method || 'manual',
      tokenExpired: Boolean(c.token_expired),
      tokenAge: c.token_updated_at ? timeSince(c.token_updated_at) : 'unknown',
      isTokenExpired: db.isTokenExpired(c),
      isActive: Boolean(c.is_active),
      createdAt: c.created_at,
    }));
    res.json(safe);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/clients', (req, res) => {
  const { name, tenantId, apiKey, bearerToken, authMethod, oauthClientId, oauthClientSecret, oauthScopes } = req.body;
  if (!name || !tenantId || !apiKey) {
    return res.status(400).json({ error: 'Required: name, tenantId, apiKey.' });
  }
  if (authMethod === 'oauth') {
    if (!oauthClientId || !oauthClientSecret) {
      return res.status(400).json({ error: 'OAuth mode requires oauthClientId and oauthClientSecret.' });
    }
  } else {
    if (!bearerToken) {
      return res.status(400).json({ error: 'Manual mode requires bearerToken.' });
    }
  }
  try {
    const id = db.createClient({ name, tenantId, apiKey, bearerToken, authMethod, oauthClientId, oauthClientSecret, oauthScopes });
    res.json({ ok: true, clientId: Number(id) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/clients/:id', (req, res) => {
  try {
    const client = db.getClient(Number(req.params.id));
    if (!client) return res.status(404).json({ error: 'Client not found.' });
    res.json({
      id: client.id,
      name: client.name,
      tenantId: client.tenant_id,
      authMethod: client.auth_method || 'manual',
      tokenExpired: Boolean(client.token_expired),
      isTokenExpired: db.isTokenExpired(client),
      tokenUpdatedAt: client.token_updated_at,
      isActive: Boolean(client.is_active),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/clients/:id/token', (req, res) => {
  const { bearerToken } = req.body;
  if (!bearerToken) {
    return res.status(400).json({ error: 'bearerToken is required.' });
  }
  try {
    db.updateClientToken(Number(req.params.id), bearerToken);
    res.json({ ok: true, message: 'Token refreshed.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/clients/:id/oauth', (req, res) => {
  const { oauthClientId, oauthClientSecret, oauthScopes } = req.body;
  if (!oauthClientId || !oauthClientSecret) {
    return res.status(400).json({ error: 'oauthClientId and oauthClientSecret are required.' });
  }
  try {
    db.updateClientOAuth(Number(req.params.id), { oauthClientId, oauthClientSecret, oauthScopes });
    // Clear any cached token so the next check gets a fresh one.
    const tokenManager = require('./tokenManager');
    tokenManager.clearCache(Number(req.params.id));
    res.json({ ok: true, message: 'OAuth credentials saved. Token will auto-refresh on next check.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/clients/:id/auth-method', (req, res) => {
  const { authMethod } = req.body;
  if (authMethod === 'manual') {
    try {
      db.setClientManualAuth(Number(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  } else {
    res.status(400).json({ error: 'Use PUT /clients/:id/oauth to switch to OAuth mode.' });
  }
});

router.get('/clients/:id/token-status', (req, res) => {
  try {
    const tokenManager = require('./tokenManager');
    const status = tokenManager.getTokenStatus(Number(req.params.id));
    const client = db.getClient(Number(req.params.id));
    res.json({
      authMethod: client ? client.auth_method : 'unknown',
      tokenExpired: client ? Boolean(client.token_expired) : true,
      tokenUpdatedAt: client ? client.token_updated_at : null,
      cache: status,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/clients/:id', (req, res) => {
  try {
    db.deleteClient(Number(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Monitoring configuration
// =============================================================================

/**
 * Discover activities on a URL for a client. Uses the client's stored
 * credentials (decrypted from the vault). Returns the activity list without
 * saving anything — the user then picks which to monitor.
 */
router.post('/clients/:id/discover', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'url is required.' });

  const client = db.getClient(Number(req.params.id));
  if (!client) return res.status(404).json({ error: 'Client not found.' });

  if (db.isTokenExpired(client)) {
    return res.status(401).json({
      error: 'Bearer token has expired. Please refresh it before discovering activities.',
      code: 'TOKEN_EXPIRED',
    });
  }

  // Delegate to the existing discovery logic via internal fetch
  // (reuse the existing /fetch-ActivitySelectorData handler)
  try {
    const { applyQaParam } = require('./qaUrl');
    const { checkSelectorsOnUrl } = require('./domChecker');

    const { url: navigableUrl, applied: qaApplied } = applyQaParam(url);

    const result = await checkSelectorsOnUrl(
      navigableUrl,
      { CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [] }
    );

    if (!result.navigation.ok) {
      return res.status(502).json({ error: `Could not load URL: ${result.navigation.error}` });
    }

    const activities = result.deliveredActivities.map(a => ({
      activityId: a.activityId,
      activityName: a.activityName,
      experienceId: a.experienceId,
      experienceName: a.experienceName,
      implementation: a.source,
    }));

    res.json({
      url,
      implementation: result.implementation,
      qaApplied,
      activities,
    });
  } catch (err) {
    console.error('[discover] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Get all monitored activities for a client.
 */
router.get('/clients/:id/monitored', (req, res) => {
  try {
    const activities = db.getMonitoredActivitiesForClient(Number(req.params.id));
    // Enrich with next check time
    const enriched = activities.map(a => ({
      ...a,
      nextCheck: db.getNextCheckTime(a),
    }));
    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Add one or more activities to monitoring for a client.
 * Body: { url, activities: [{ activityId, activityName, activityType, checkFrequency, checkDays, alertRecipients }] }
 */
router.post('/clients/:id/monitor', (req, res) => {
  const { url, activities } = req.body;
  const clientId = Number(req.params.id);

  if (!url || !activities || !Array.isArray(activities) || activities.length === 0) {
    return res.status(400).json({ error: 'url and activities[] are required.' });
  }

  try {
    // Ensure the page exists
    const pageId = db.addMonitoredPage(clientId, url);

    const results = [];
    for (const act of activities) {
      if (!act.activityId || !act.activityName) continue;

      const monitorId = db.addMonitoredActivity({
        pageId: Number(pageId),
        clientId,
        activityId: String(act.activityId),
        activityName: act.activityName,
        activityType: act.activityType || null,
        checkFrequency: act.checkFrequency || '1h',
        checkDays: act.checkDays || null,
        alertRecipients: act.alertRecipients || null,
      });

      results.push({ activityId: act.activityId, monitorId: Number(monitorId) });
    }

    res.json({ ok: true, monitored: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Update a monitored activity's configuration.
 */
router.put('/monitor/:id', (req, res) => {
  try {
    db.updateMonitoredActivity(Number(req.params.id), req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Stop monitoring an activity.
 */
router.delete('/monitor/:id', (req, res) => {
  try {
    db.deleteMonitoredActivity(Number(req.params.id));
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Dashboard (Piece 5 — functional stubs that already return real data)
// =============================================================================

router.get('/dashboard/summary', (req, res) => {
  try {
    res.json(db.getDashboardSummary());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/dashboard/activities', (req, res) => {
  try {
    res.json(db.getAllActivityStatesForDashboard());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Check history (Piece 6 — functional stub)
// =============================================================================

router.get('/history/:monitorId', (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 50;
    const history = db.getCheckHistory(Number(req.params.monitorId), limit);
    res.json(history);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/history/:monitorId/alerts', (req, res) => {
  try {
    const alerts = db.getAlertHistory(Number(req.params.monitorId));
    // Attach report URL if a report_id exists
    const baseUrl = process.env.REPORT_BASE_URL || `http://localhost:${process.env.PORT || 4201}`;
    const enriched = alerts.map(a => ({
      ...a,
      reportUrl: a.report_id ? `${baseUrl}/report/${a.report_id}` : null,
    }));
    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Recent reports across all activities — for dashboard panel
router.get('/reports/recent', (req, res) => {
  try {
    const baseUrl = process.env.REPORT_BASE_URL || `http://localhost:${process.env.PORT || 4201}`;
    const reports = db.getRecentReports(20);
    res.json(reports.map(r => ({
      ...r,
      reportUrl: `${baseUrl}/report/${r.report_id}`,
      hasScreenshots: !!(r.screenshot_current_path || r.screenshot_default_path),
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Latest report per activity — for dashboard table badges
router.get('/reports/latest-per-activity', (req, res) => {
  try {
    const baseUrl = process.env.REPORT_BASE_URL || `http://localhost:${process.env.PORT || 4201}`;
    const rows = db.getLatestReportPerActivity();
    const map = {};
    for (const r of rows) {
      map[r.activity_monitor_id] = {
        reportId: r.report_id,
        reportUrl: `${baseUrl}/report/${r.report_id}`,
        createdAt: r.created_at,
        status: r.status,
        impact: r.impact,
      };
    }
    res.json(map);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// =============================================================================
// Conflict Detection
// =============================================================================

const { detectConflicts } = require('./conflictDetector');
const { extractSelectors } = require('./selectorExtractor');

// Quick scan — uses only stored selectors from monitored activities.
router.get('/conflicts', (req, res) => {
  try {
    const activities = db.getActivitiesForConflictAnalysis();
    const result = detectConflicts(activities);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Full account scan — fetches definitions for ALL activities seen on monitored
// pages (including unmonitored ones), extracts selectors, and cross-references.
router.post('/conflicts/full-scan', async (req, res) => {
  try {
    const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));
    const clients = db.getActiveClients();
    const monitoredActivities = db.getActivitiesForConflictAnalysis();

    // Collect all activities (monitored + unmonitored) with selectors.
    const allActivities = [...monitoredActivities];
    const processedIds = new Set(monitoredActivities.map(a => `${a.client_id}:${a.activity_id}`));

    let fetchedCount = 0;
    let errorCount = 0;

    for (const client of clients) {
      if (!client.bearerToken || client._encrypted) continue;

      const unmonitored = db.getUnmonitoredActivitiesForScan(client.id);
      if (unmonitored.length === 0) continue;

      console.log(`[full-scan] Client "${client.name}": ${unmonitored.length} unmonitored activities to scan.`);

      const targetHeaders = {
        Authorization: `Bearer ${client.bearerToken}`,
        'X-Api-Key': client.apiKey,
        Accept: 'application/vnd.adobe.target.v3+json',
      };
      const offerHeaders = {
        Authorization: `Bearer ${client.bearerToken}`,
        'X-Api-Key': client.apiKey,
        Accept: 'application/vnd.adobe.target.v2+json',
      };

      for (const unmon of unmonitored) {
        const key = `${client.id}:${unmon.activity_id}`;
        if (processedIds.has(key)) continue;
        processedIds.add(key);

        try {
          // Try ab then xt to find the activity type.
          let activityDef = null;
          for (const type of ['ab', 'xt']) {
            try {
              const resp = await fetch(
                `https://mc.adobe.io/${client.tenant_id}/target/activities/${type}/${unmon.activity_id}`,
                { method: 'GET', headers: targetHeaders }
              );
              if (resp.ok) {
                activityDef = await resp.json();
                break;
              }
            } catch {}
          }

          if (!activityDef) { errorCount++; continue; }

          // Extract code — same logic as scheduler
          let extractionInput = {};
          const offerList = (activityDef.options || []).filter(o => o.offerId !== 0);

          if (offerList.length === 0) {
            extractionInput = processScriptParamsForScan(activityDef);
          } else {
            const offerResponses = [];
            for (const offer of offerList) {
              try {
                const oResp = await fetch(
                  `https://mc.adobe.io/${client.tenant_id}/target/offers/content/${offer.offerId}`,
                  { method: 'GET', headers: offerHeaders }
                );
                if (oResp.ok) offerResponses.push(await oResp.json());
              } catch {}
            }
            extractionInput = processOfferParamsForScan(offerResponses);
          }

          if (Object.keys(extractionInput).length === 0) continue;

          const selectors = extractSelectors(extractionInput);
          if (selectors.CSS_Selectors.length === 0 && selectors.IDs_Selectors.length === 0 && selectors.JavaScript_Selectors.length === 0) continue;

          allActivities.push({
            id: null, // Not a monitored activity
            activity_id: String(unmon.activity_id),
            activity_name: unmon.activity_name || activityDef.name || 'Unknown',
            activity_type: activityDef.type || null,
            page_url: unmon.page_url,
            client_id: client.id,
            client_name: client.name,
            last_status: 'UNMONITORED',
            last_selectors_json: JSON.stringify(selectors),
            last_priority: activityDef.priority != null ? activityDef.priority : null,
          });
          fetchedCount++;

        } catch (err) {
          errorCount++;
          console.error(`[full-scan] Failed to scan activity ${unmon.activity_id}:`, err.message);
        }
      }
    }

    console.log(`[full-scan] Scanned ${fetchedCount} unmonitored activities (${errorCount} errors). Total: ${allActivities.length} activities.`);

    const result = detectConflicts(allActivities);
    result.scanStats = {
      monitoredActivities: monitoredActivities.length,
      unmonitoredScanned: fetchedCount,
      errors: errorCount,
      totalAnalyzed: allActivities.length,
    };
    res.json(result);

  } catch (err) {
    console.error('[full-scan] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Helper: extract code params from VEC activity definition (same as scheduler's processScriptParams)
function processScriptParamsForScan(apiResponse) {
  const optionToExperienceMap = {};
  const scriptParams = {};
  if (!apiResponse.experiences || !apiResponse.options) return scriptParams;

  apiResponse.experiences.forEach(exp => {
    (exp.optionLocations || []).forEach(loc => {
      optionToExperienceMap[loc.optionLocalId] = exp.name;
    });
  });

  apiResponse.options.forEach(option => {
    const experienceName = optionToExperienceMap[option.optionLocalId];
    if (!experienceName) return;
    (option.offerTemplates || []).forEach(template => {
      (template.templateParameters || []).forEach(param => {
        if (param.name === 'offerContent' && (param.value.includes('<script>') || param.value.includes('<style>'))) {
          if (!scriptParams[experienceName]) scriptParams[experienceName] = [];
          scriptParams[experienceName].push(param.value);
        }
      });
    });
  });
  return scriptParams;
}

// Helper: extract code from offer-based activities
function processOfferParamsForScan(responses) {
  const processedData = {};
  for (const resp of responses) {
    if (!resp || !resp.content) continue;
    const name = resp.name || 'offer';
    if (processedData[name]) processedData[name].push(resp.content);
    else processedData[name] = [resp.content];
  }
  return processedData;
}

// =============================================================================
// Helpers
// =============================================================================

function timeSince(isoString) {
  const ms = Date.now() - new Date(isoString).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

module.exports = router;
