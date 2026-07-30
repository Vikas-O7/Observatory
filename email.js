/**
 * Adobe Target Activity Monitor — Main Server
 *
 * Phase 2: adds SQLite persistence, passphrase-encrypted credential storage,
 * and configuration API endpoints alongside the existing ad-hoc validation.
 *
 * Startup flow:
 *   1. Express app initializes
 *   2. SQLite database opens (creates file + schema if first run)
 *   3. Static files served from /public
 *   4. API routes mounted at /api (passphrase, clients, monitoring, dashboard)
 *   5. Existing ad-hoc routes preserved (/fetch-ActivitySelectorData,
 *      /validateSelectorsOfActivity) for manual one-off checks
 *   6. Frontend checks /api/auth/status on load → shows passphrase screen
 *      if vault is locked, then the main observatory UI
 */

'use strict';

const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));

const express = require('express');
const cors = require('cors');
const puppeteer = require('puppeteer');
const path = require('path');
const bodyParser = require('body-parser');
require('dotenv').config();

const { extractSelectors } = require('./selectorExtractor');
const { checkSelectorsOnUrl } = require('./domChecker');
const { classify, STATUS } = require('./validationStatus');
const { applyQaParam, isQaConfigured } = require('./qaUrl');
const dbModule = require('./database');
const apiRoutes = require('./apiRoutes');
const scheduler = require('./scheduler');
const emailSender = require('./emailSender');

// --- Configuration -----------------------------------------------------------

const PORT = process.env.PORT || 4201;
const HOSTNAME = process.env.HOSTNAME || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'observatory.sqlite');

const ALERT_EMAIL_RECIPIENT = process.env.ALERT_EMAIL_RECIPIENT;

const TARGET_API_MAX_RETRIES = 3;
const TARGET_API_BASE_BACKOFF_MS = 1000;
const TARGET_API_TIMEOUT_MS = 30000;

// --- App setup ---------------------------------------------------------------

const app = express();
app.use(bodyParser.json({ limit: '5mb' }));
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

// Initialize database
try {
  dbModule.init(DB_PATH);
  console.log(`[startup] Database opened: ${DB_PATH}`);
} catch (err) {
  console.error(`[startup] Failed to open database: ${err.message}`);
  console.error('[startup] Install better-sqlite3: npm install better-sqlite3');
  process.exit(1);
}

// Initialize email transport (SendGrid or SMTP based on env)
emailSender.init();

if (isQaConfigured()) {
  console.log(`[startup] QA parameter: ${process.env.QA_PARAM_KEY}`);
}

// Mount API routes
app.use('/api', apiRoutes);

// =============================================================================
// INTERACTIVE REPORT ROUTES (public — unique slug acts as auth)
// =============================================================================

const fs = require('fs');

app.get('/report/:id', (req, res) => {
  const report = dbModule.getReport(req.params.id);
  if (!report) return res.status(404).send('Report not found.');
  res.type('html').send(generateReportHtml(report, req));
});

app.get('/report/:id/screenshot/:type', (req, res) => {
  const report = dbModule.getReport(req.params.id);
  if (!report) return res.status(404).send('Not found.');

  const pathMap = {
    current: report.screenshot_current_path,
    default: report.screenshot_default_path,
    baseline: report.screenshot_baseline_path,
  };
  const filePath = pathMap[req.params.type];
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('Screenshot not found.');
  res.type('png').sendFile(filePath);
});

function generateReportHtml(report, req) {
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  const reportUrl = `${baseUrl}/report/${report.report_id}`;
  const currentUrl = report.screenshot_current_path ? `${reportUrl}/screenshot/current` : null;
  const defaultUrl = report.screenshot_default_path ? `${reportUrl}/screenshot/default` : null;
  const baselineUrl = report.screenshot_baseline_path ? `${reportUrl}/screenshot/baseline` : null;

  let missing = { CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [] };
  try { missing = JSON.parse(report.missing_selectors || '{}'); } catch {}
  let unresolved = [];
  try { unresolved = JSON.parse(report.unresolved_js || '[]'); } catch {}

  const totalMissing =
    (missing.CSS_Selectors || []).length +
    (missing.IDs_Selectors || []).length +
    (missing.JavaScript_Selectors || []).length;

  const selectorList = (items) => items && items.length
    ? items.map(s => `<div class="sel">${escapeHtml(s)}</div>`).join('')
    : '<span class="dim">None</span>';

  const STATUS_COLORS = {
    DELIVERED_AND_HEALTHY: '#27ae60',
    DELIVERED_BUT_SELECTORS_MISSING: '#c0392b',
    NOT_DELIVERED: '#7f8c8d',
    NAVIGATION_FAILED: '#7f8c8d',
    NO_CODE: '#27ae60',
  };
  const statusColor = STATUS_COLORS[report.status] || '#7f8c8d';

  // Build comparison tabs
  const tabs = [];
  if (currentUrl && defaultUrl) tabs.push({ id: 'current-vs-default', label: 'Current vs Default', left: currentUrl, right: defaultUrl, leftLabel: 'Current State', rightLabel: 'Without Target' });
  if (currentUrl && baselineUrl) tabs.push({ id: 'current-vs-baseline', label: 'Current vs Healthy', left: currentUrl, right: baselineUrl, leftLabel: 'Current (Broken)', rightLabel: 'Last Healthy' });
  if (currentUrl && !defaultUrl && !baselineUrl) tabs.push({ id: 'current-only', label: 'Current State', left: currentUrl, right: null, leftLabel: 'Current State', rightLabel: null });

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Observatory Report — ${escapeHtml(report.activity_name)}</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Inter',sans-serif;background:#0e0f13;color:#e8e6df;min-height:100vh}
.header{background:#1a1a2e;padding:20px 40px;display:flex;align-items:center;justify-content:space-between}
.brand{font-size:22px;font-weight:600;color:#fff;letter-spacing:-0.5px}.brand span{color:#e8a147}
.tag{font-size:10px;text-transform:uppercase;letter-spacing:2px;color:#888899}
.alert-bar{padding:14px 40px;color:#fff;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:2px;display:flex;justify-content:space-between;align-items:center}
.alert-bar.critical{background:#c0392b}.alert-bar.recovered{background:#27ae60}
.main{max-width:1200px;margin:0 auto;padding:32px 40px}
h1{font-size:28px;font-weight:600;margin-bottom:8px}
.reason{color:#9c9a91;font-size:14px;margin-bottom:28px;line-height:1.5}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:32px}
.card{background:#161820;border:1px solid #2a2d38;border-radius:6px;padding:16px 20px}
.card .label{font-size:10px;text-transform:uppercase;letter-spacing:1.5px;color:#6b6a65;margin-bottom:4px;font-weight:600}
.card .value{font-size:14px;color:#e8e6df}.card .value.red{color:#c0392b;font-weight:600}
.section-title{font-size:11px;text-transform:uppercase;letter-spacing:2px;color:#6b6a65;font-weight:600;padding-bottom:10px;border-bottom:2px solid #1a1a2e;margin-bottom:14px;margin-top:32px}
.sel{font-family:'Courier New',monospace;font-size:13px;padding:6px 12px;background:#0a0b0f;border-left:2px solid #e8a147;margin-bottom:4px;border-radius:0 4px 4px 0;color:#e8e6df}
.dim{color:#6b6a65;font-style:italic;font-size:13px}

/* Comparison tabs */
.comp-tabs{display:flex;gap:0;border-bottom:1px solid #2a2d38;margin-top:36px;margin-bottom:0}
.comp-tab{padding:10px 20px;font-size:11px;text-transform:uppercase;letter-spacing:1px;color:#6b6a65;cursor:pointer;border-bottom:2px solid transparent;transition:all 0.15s;background:none;border-top:none;border-left:none;border-right:none;font-family:'Inter',sans-serif;font-weight:500}
.comp-tab:hover{color:#e8e6df}.comp-tab.active{color:#e8a147;border-bottom-color:#e8a147}
.comp-panel{display:none}.comp-panel.active{display:block}

/* Slider */
.slider-wrap{position:relative;overflow:hidden;border:1px solid #2a2d38;border-radius:6px;margin-top:16px;background:#0a0b0f;user-select:none;-webkit-user-select:none}
.slider-wrap img{display:block;width:100%;pointer-events:none}
.slider-overlay{position:absolute;top:0;left:0;height:100%;overflow:hidden}
.slider-overlay img{display:block;height:100%;pointer-events:none;max-width:none}
.slider-handle{position:absolute;top:0;width:4px;height:100%;background:#e8a147;cursor:ew-resize;z-index:10}
.slider-handle::after{content:'';position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:36px;height:36px;border-radius:50%;background:#e8a147;border:3px solid #1a1a2e;box-shadow:0 2px 12px rgba(0,0,0,0.5)}
.slider-handle::before{content:'⟨ ⟩';position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);font-size:14px;color:#1a1a2e;font-weight:700;z-index:1;letter-spacing:4px}
.slider-labels{display:flex;justify-content:space-between;padding:10px 16px;font-size:11px;text-transform:uppercase;letter-spacing:1px;font-weight:600}
.slider-labels .left{color:#c0392b}.slider-labels .right{color:#7f8c8d}
.slider-labels .right.green{color:#27ae60}
.single-img{border:1px solid #2a2d38;border-radius:6px;overflow:hidden;margin-top:16px}
.single-img img{display:block;width:100%}

.footer{margin-top:40px;padding:20px 0;border-top:1px solid #2a2d38;font-size:11px;color:#6b6a65;text-align:center}
@media(max-width:720px){.main{padding:20px 16px}.grid{grid-template-columns:1fr}h1{font-size:22px}}
</style>
</head>
<body>
<div class="header">
  <div class="brand">Observatory<span>.</span></div>
  <div class="tag">Adobe Target · Activity Monitor</div>
</div>
<div class="alert-bar ${report.status === 'DELIVERED_BUT_SELECTORS_MISSING' ? 'critical' : 'recovered'}">
  <span>${report.status === 'DELIVERED_BUT_SELECTORS_MISSING' ? '⚠ CRITICAL ALERT' : '✓ RECOVERED'}</span>
  <span style="font-weight:400;font-size:11px;letter-spacing:1px;">${escapeHtml(report.created_at)}</span>
</div>
<div class="main">
  <h1>${escapeHtml(report.activity_name)}</h1>
  <p class="reason">${escapeHtml(report.reason || '')}</p>

  <div class="grid">
    <div class="card"><div class="label">Client</div><div class="value">${escapeHtml(report.client_name || '')}</div></div>
    <div class="card"><div class="label">Activity ID</div><div class="value" style="font-family:'Courier New',monospace;">${escapeHtml(report.activity_id || '')}</div></div>
    <div class="card"><div class="label">URL</div><div class="value" style="font-size:12px;word-break:break-all;">${escapeHtml(report.page_url || '')}</div></div>
    <div class="card"><div class="label">Implementation</div><div class="value">${escapeHtml(report.implementation || 'unknown')}</div></div>
    <div class="card"><div class="label">Impact</div><div class="value red">${escapeHtml(report.impact || '')}</div></div>
    <div class="card"><div class="label">Missing Selectors</div><div class="value red">${totalMissing} found</div></div>
  </div>

  ${totalMissing > 0 ? `
  <div class="section-title">Missing Selectors</div>
  ${(missing.CSS_Selectors||[]).length ? `<div style="margin-bottom:8px;font-size:10px;text-transform:uppercase;letter-spacing:1px;color:#6b6a65;font-weight:600;">CSS</div>${selectorList(missing.CSS_Selectors)}` : ''}
  ${(missing.IDs_Selectors||[]).length ? `<div style="margin-bottom:8px;margin-top:12px;font-size:10px;text-transform:uppercase;letter-spacing:1px;color:#6b6a65;font-weight:600;">IDs</div>${selectorList(missing.IDs_Selectors)}` : ''}
  ${(missing.JavaScript_Selectors||[]).length ? `<div style="margin-bottom:8px;margin-top:12px;font-size:10px;text-transform:uppercase;letter-spacing:1px;color:#6b6a65;font-weight:600;">JavaScript</div>${selectorList(missing.JavaScript_Selectors)}` : ''}
  ` : ''}

  ${unresolved.length ? `
  <div class="section-title" style="border-bottom-color:#e8a147;">Unresolved JS Calls</div>
  ${selectorList(unresolved)}
  ` : ''}

  ${renderSuggestionsHtml(report)}

  ${tabs.length ? `
  <div class="comp-tabs">
    ${tabs.map((t, i) => `<button class="comp-tab ${i === 0 ? 'active' : ''}" onclick="switchTab('${t.id}')">${t.label}</button>`).join('')}
  </div>

  ${tabs.map((t, i) => {
    if (!t.right) {
      // Single image only
      return `<div class="comp-panel ${i === 0 ? 'active' : ''}" id="panel-${t.id}">
        <div class="single-img"><img src="${t.left}" alt="Current state"></div>
      </div>`;
    }
    return `<div class="comp-panel ${i === 0 ? 'active' : ''}" id="panel-${t.id}">
      <div class="slider-labels">
        <span class="left">${escapeHtml(t.leftLabel)}</span>
        <span class="right ${t.id.includes('baseline') ? 'green' : ''}">${escapeHtml(t.rightLabel)}</span>
      </div>
      <div class="slider-wrap" id="slider-${t.id}">
        <img src="${t.right}" alt="Right comparison" class="slider-bg">
        <div class="slider-overlay"><img src="${t.left}" alt="Left comparison" class="slider-fg"></div>
        <div class="slider-handle"></div>
      </div>
      <div style="text-align:center;padding:12px;font-size:11px;color:#6b6a65;">Drag the slider left and right to compare</div>
    </div>`;
  }).join('')}
  ` : ''}

  <div class="footer">
    Observatory — Adobe Target Activity Monitor · Report ID: ${escapeHtml(report.report_id)}
  </div>
</div>

<script>
function switchTab(id) {
  document.querySelectorAll('.comp-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.comp-panel').forEach(p => p.classList.remove('active'));
  document.querySelector('[onclick*="'+id+'"]').classList.add('active');
  document.getElementById('panel-' + id).classList.add('active');
  // Re-init slider for newly visible panel
  initSlider(document.querySelector('#panel-' + id + ' .slider-wrap'));
}

function initSlider(wrap) {
  if (!wrap) return;
  const overlay = wrap.querySelector('.slider-overlay');
  const handle = wrap.querySelector('.slider-handle');
  const fg = wrap.querySelector('.slider-fg');
  const bg = wrap.querySelector('.slider-bg');
  if (!overlay || !handle) return;

  // Wait for images to load
  const tryInit = () => {
    const w = wrap.offsetWidth;
    const h = bg.offsetHeight || bg.naturalHeight * (w / bg.naturalWidth);
    if (!w) return;
    fg.style.width = w + 'px';
    const pos = w * 0.5; // start at 50%
    overlay.style.width = pos + 'px';
    handle.style.left = (pos - 2) + 'px';
  };

  bg.onload = tryInit;
  fg.onload = tryInit;
  if (bg.complete && fg.complete) tryInit();

  let dragging = false;
  const onMove = (clientX) => {
    const rect = wrap.getBoundingClientRect();
    let x = clientX - rect.left;
    x = Math.max(0, Math.min(x, rect.width));
    overlay.style.width = x + 'px';
    handle.style.left = (x - 2) + 'px';
  };

  handle.addEventListener('mousedown', (e) => { dragging = true; e.preventDefault(); });
  wrap.addEventListener('mousedown', (e) => { dragging = true; onMove(e.clientX); });
  window.addEventListener('mousemove', (e) => { if (dragging) onMove(e.clientX); });
  window.addEventListener('mouseup', () => { dragging = false; });

  // Touch support
  handle.addEventListener('touchstart', (e) => { dragging = true; e.preventDefault(); });
  wrap.addEventListener('touchstart', (e) => { dragging = true; onMove(e.touches[0].clientX); });
  window.addEventListener('touchmove', (e) => { if (dragging) onMove(e.touches[0].clientX); });
  window.addEventListener('touchend', () => { dragging = false; });
}

// Init all visible sliders on load
window.addEventListener('load', () => {
  document.querySelectorAll('.slider-wrap').forEach(initSlider);
});
</script>
</body>
</html>`;
}

// =============================================================================
// AD-HOC ROUTES (existing manual validation — unchanged)
// These use credentials from the request body, not from the database.
// =============================================================================

app.post('/fetch-ActivitySelectorData', async (req, res) => {
  const { url, tenantId, apiKey, bearerToken } = req.body;

  if (!url || !tenantId || !apiKey || !bearerToken) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }

  const { url: navigableUrl, applied: qaApplied } = applyQaParam(url);

  const result = await checkSelectorsOnUrl(
    navigableUrl,
    { CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [] }
  );

  if (!result.navigation.ok) {
    return res.status(500).json({
      error: `Could not load URL: ${result.navigation.error}`,
      attempts: result.navigation.attempts,
    });
  }

  const formattedData = result.deliveredActivities.map((a) => ({
    URL: navigableUrl,
    ActivityId: a.activityId,
    ActivityName: a.activityName,
    ExperienceId: a.experienceId,
    ExperienceName: a.experienceName,
    MboxName: a.mboxName,
    Implementation: a.source,
  }));

  res.json({
    implementation: result.implementation,
    qaApplied,
    activities: formattedData,
  });
});

app.post('/validateSelectorsOfActivity', async (req, res) => {
  const { tenantId, apiKey, bearerToken, activityId, activityName, url } = req.body;

  if (!tenantId || !apiKey || !bearerToken || !activityId || !url) {
    return res.status(400).json({ error: 'Missing required parameters' });
  }

  const targetHeaders = {
    Authorization: `Bearer ${bearerToken}`,
    'X-Api-Key': apiKey,
    Accept: 'application/vnd.adobe.target.v3+json',
  };

  let activityType = null;
  for (const candidateType of ['ab', 'xt']) {
    try {
      const probe = await fetchWithRetry(
        `https://mc.adobe.io/${tenantId}/target/activities/${candidateType}/${activityId}`,
        { method: 'GET', headers: targetHeaders, redirect: 'follow' }
      );
      if (probe && probe.ok) { activityType = candidateType; break; }
    } catch (error) {
      console.error(`[validate] probing ${candidateType}:`, error.message);
    }
  }

  if (!activityType) {
    return res.status(404).json({ error: 'Activity not found as "ab" or "xt".' });
  }

  try {
    const response = await fetchWithRetry(
      `https://mc.adobe.io/${tenantId}/target/activities/${activityType}/${activityId}`,
      { method: 'GET', headers: targetHeaders, redirect: 'follow' }
    );
    const activityDefinition = await response.json();

    const offerList = (activityDefinition.options || []).filter((o) => o.offerId !== 0);
    let extractionInput;
    let hadCode = true;

    if (offerList.length === 0) {
      extractionInput = processScriptParams(activityDefinition);
      if (Object.keys(extractionInput).length === 0) hadCode = false;
    } else {
      const offerHeaders = {
        Authorization: `Bearer ${bearerToken}`,
        'X-Api-Key': apiKey,
        Accept: 'application/vnd.adobe.target.v2+json',
      };
      const offerResponses = await Promise.all(
        offerList.map((offer) =>
          fetchWithRetry(
            `https://mc.adobe.io/${tenantId}/target/offers/content/${offer.offerId}`,
            { method: 'GET', headers: offerHeaders, redirect: 'follow' }
          ).then((r) => r.json())
        )
      );
      extractionInput = processOfferParams(offerResponses);
      if (Object.keys(extractionInput).length === 0) hadCode = false;
    }

    const selectors = hadCode
      ? extractSelectors(extractionInput)
      : { CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [], Unresolved_JS_Calls: [] };

    const { url: navigableUrl } = applyQaParam(url);
    const domResult = await checkSelectorsOnUrl(navigableUrl, selectors);

    const verdict = classify({
      navigation: domResult.navigation,
      expectedActivityId: activityId,
      deliveredActivities: domResult.deliveredActivities,
      missing: domResult.missing,
      unreachable: domResult.unreachable,
      hadCode,
      qaParamConfigured: isQaConfigured(),
    });

    if (verdict.alertable && ALERT_EMAIL_RECIPIENT) {
      await sendEmail(
        ALERT_EMAIL_RECIPIENT,
        `[${verdict.impact}] Activity "${activityName}" — Selectors Missing`,
        renderAlertHtml({
          activityName, activityId, url: navigableUrl, verdict,
          missing: domResult.missing,
          unresolved: selectors.Unresolved_JS_Calls || [],
          implementation: domResult.implementation,
        })
      );
    }

    res.json({
      status: verdict.status,
      impact: verdict.impact,
      alertable: verdict.alertable,
      reason: verdict.reason,
      implementation: domResult.implementation,
      navigation: domResult.navigation,
      deliveredActivities: domResult.deliveredActivities,
      selectors,
      missingSelectors: domResult.missing,
      unreachableSelectors: domResult.unreachable,
      unresolvedJsCalls: selectors.Unresolved_JS_Calls || [],
      crossOriginIframeCount: domResult.crossOriginIframeCount || 0,
      qaParamConfigured: isQaConfigured(),
    });
  } catch (error) {
    console.error('Error processing activity:', error);
    res.status(500).send('Error processing the activity.');
  }
});

// =============================================================================
// Shared helpers
// =============================================================================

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

async function sendEmail(toEmail, subject, htmlContent) {
  if (!emailSender.isReady() || !toEmail) {
    console.error('[sendEmail] Skipped — email not configured or no recipient.');
    return;
  }
  await emailSender.send(toEmail, subject, htmlContent);
}

function renderAlertHtml({ activityName, activityId, url, verdict, missing, unresolved, implementation }) {
  const timestamp = new Date().toLocaleString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });

  const cssSelectors = (missing.CSS_Selectors || []).map(escapeHtml);
  const idSelectors = (missing.IDs_Selectors || []).map(escapeHtml);
  const jsSelectors = (missing.JavaScript_Selectors || []).map(escapeHtml);
  const totalMissing = cssSelectors.length + idSelectors.length + jsSelectors.length;

  const selectorRows = (type, items) => {
    if (!items.length) return '';
    return items.map((s, i) =>
      `<tr>${i === 0 ? `<td rowspan="${items.length}" style="padding:10px 14px;border-bottom:1px solid #e8e8e8;font-family:Arial,sans-serif;font-size:12px;font-weight:600;color:#666666;text-transform:uppercase;letter-spacing:1px;vertical-align:top;width:100px;">${type}</td>` : ''}<td style="padding:8px 14px;border-bottom:1px solid #f0f0f0;font-family:'Courier New',Courier,monospace;font-size:13px;color:#333333;background-color:${i % 2 === 0 ? '#fafafa' : '#ffffff'};">${s}</td></tr>`
    ).join('');
  };

  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml"><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8" /><title>Alert</title></head>
<body style="margin:0;padding:0;background-color:#f4f4f7;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background-color:#f4f4f7;"><tr><td align="center" style="padding:30px 20px;">
<table role="presentation" cellpadding="0" cellspacing="0" width="640" style="background-color:#ffffff;border:1px solid #e0e0e0;">
<tr><td style="background-color:#1a1a2e;padding:28px 36px;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-family:Georgia,'Times New Roman',serif;font-size:22px;color:#ffffff;">Observatory<span style="color:#e8a147;">.</span></td><td align="right" style="font-family:Arial,sans-serif;font-size:10px;color:#888899;text-transform:uppercase;letter-spacing:2px;">Activity Monitor</td></tr></table></td></tr>
<tr><td style="background-color:#c0392b;padding:20px 36px;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-family:Arial,sans-serif;font-size:13px;font-weight:700;color:#ffffff;text-transform:uppercase;letter-spacing:2px;">&#9888; CRITICAL ALERT</td><td align="right" style="font-family:Arial,sans-serif;font-size:11px;color:#f5c6c6;">${escapeHtml(timestamp)}</td></tr></table></td></tr>
<tr><td style="padding:32px 36px 20px 36px;">
<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-family:Georgia,'Times New Roman',serif;font-size:24px;color:#1a1a2e;padding-bottom:12px;">${escapeHtml(activityName)}</td></tr><tr><td style="font-family:Arial,sans-serif;font-size:14px;color:#555555;line-height:1.6;padding-bottom:24px;">${escapeHtml(verdict.reason)}</td></tr></table>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border:1px solid #e8e8e8;margin-bottom:28px;">
<tr><td width="140" style="padding:12px 14px;background-color:#f8f8fa;font-family:Arial,sans-serif;font-size:11px;font-weight:600;color:#888888;text-transform:uppercase;letter-spacing:1px;border-bottom:1px solid #e8e8e8;">Activity ID</td><td style="padding:12px 14px;font-family:'Courier New',monospace;font-size:13px;color:#333333;border-bottom:1px solid #e8e8e8;">${escapeHtml(String(activityId))}</td></tr>
<tr><td style="padding:12px 14px;background-color:#f8f8fa;font-family:Arial,sans-serif;font-size:11px;font-weight:600;color:#888888;text-transform:uppercase;letter-spacing:1px;border-bottom:1px solid #e8e8e8;">URL</td><td style="padding:12px 14px;font-family:Arial,sans-serif;font-size:13px;color:#2980b9;border-bottom:1px solid #e8e8e8;word-break:break-all;">${escapeHtml(url)}</td></tr>
<tr><td style="padding:12px 14px;background-color:#f8f8fa;font-family:Arial,sans-serif;font-size:11px;font-weight:600;color:#888888;text-transform:uppercase;letter-spacing:1px;border-bottom:1px solid #e8e8e8;">Implementation</td><td style="padding:12px 14px;font-family:'Courier New',monospace;font-size:13px;color:#333333;border-bottom:1px solid #e8e8e8;">${escapeHtml(implementation || 'unknown')}</td></tr>
<tr><td style="padding:12px 14px;background-color:#f8f8fa;font-family:Arial,sans-serif;font-size:11px;font-weight:600;color:#888888;text-transform:uppercase;letter-spacing:1px;">Impact</td><td style="padding:12px 14px;font-family:Arial,sans-serif;font-size:14px;color:#c0392b;font-weight:700;">${escapeHtml(verdict.impact)}</td></tr>
</table>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:6px;"><tr><td style="font-family:Arial,sans-serif;font-size:11px;font-weight:600;color:#888888;text-transform:uppercase;letter-spacing:2px;padding-bottom:12px;border-bottom:2px solid #1a1a2e;">Missing Selectors &mdash; ${totalMissing} found</td></tr></table>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border:1px solid #e8e8e8;margin-bottom:28px;">
${selectorRows('CSS', cssSelectors)}${selectorRows('IDs', idSelectors)}${selectorRows('JS', jsSelectors)}
${totalMissing === 0 ? '<tr><td colspan="2" style="padding:14px;font-family:Arial,sans-serif;font-size:13px;color:#999999;text-align:center;">No missing selectors</td></tr>' : ''}
</table>
${unresolved && unresolved.length ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:6px;"><tr><td style="font-family:Arial,sans-serif;font-size:11px;font-weight:600;color:#888888;text-transform:uppercase;letter-spacing:2px;padding-bottom:12px;border-bottom:2px solid #e8a147;">Unresolved JS Calls</td></tr></table><table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border:1px solid #e8e8e8;margin-bottom:28px;">${unresolved.map((c, i) => `<tr><td style="padding:8px 14px;border-bottom:1px solid #f0f0f0;font-family:'Courier New',monospace;font-size:12px;color:#555555;background-color:${i % 2 === 0 ? '#fafafa' : '#ffffff'};">${escapeHtml(c)}</td></tr>`).join('')}</table>` : ''}
</td></tr>
<tr><td style="background-color:#f8f8fa;padding:20px 36px;border-top:1px solid #e8e8e8;"><table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr><td style="font-family:Arial,sans-serif;font-size:11px;color:#999999;line-height:1.5;"><strong style="color:#666666;">Observatory</strong> &mdash; Adobe Target Activity Monitor<br />This is an automated alert from an ad-hoc validation.</td></tr></table></td></tr>
</table></td></tr></table></body></html>`;
}

function renderSuggestionsHtml(report) {
  let suggestions = {};
  try { suggestions = JSON.parse(report.selector_suggestions || '{}'); } catch {}
  const entries = Object.entries(suggestions);
  if (entries.length === 0) return '';

  let html = `<div class="section-title" style="border-bottom-color:#2980b9;">Possible Replacements — Manual Verification Required</div>`;
  html += `<p style="font-size:12px;color:var(--text-muted);margin-bottom:14px;">These selectors exist in the live DOM and appear similar to the missing ones.</p>`;

  for (const [missing, suggs] of entries) {
    html += `<div style="margin-bottom:12px;">`;
    html += `<div style="font-family:'Courier New',monospace;font-size:13px;color:#c0392b;padding:4px 0;font-weight:600;">${escapeHtml(missing)}</div>`;
    for (const s of suggs) {
      const confColor = s.confidenceLabel === 'high' ? '#27ae60' : s.confidenceLabel === 'medium' ? '#e8a147' : '#7f8c8d';
      html += `<div style="margin-left:16px;padding:6px 12px;background:rgba(41,128,185,0.06);border-left:2px solid #2980b9;border-radius:0 4px 4px 0;margin-bottom:4px;">`;
      html += `<div style="display:flex;justify-content:space-between;align-items:center;">`;
      html += `<code style="font-size:12px;color:#2980b9;">${escapeHtml(s.suggestion)}</code>`;
      html += `<span style="font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:${confColor};padding:2px 6px;border-radius:3px;background:${confColor}15;">${s.confidenceLabel} (${Math.round(s.confidence * 100)}%)</span>`;
      html += `</div>`;
      html += `<div style="font-size:11px;color:#9c9a91;margin-top:3px;">${escapeHtml(s.reason)}</div>`;
      html += `</div>`;
    }
    html += `</div>`;
  }
  return html;
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

// --- Graceful shutdown -------------------------------------------------------

process.on('SIGINT', () => {
  console.log('\n[shutdown] Stopping scheduler, closing database, exiting...');
  scheduler.stop();
  dbModule.close();
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('[shutdown] Stopping scheduler, closing database, exiting...');
  scheduler.stop();
  dbModule.close();
  process.exit(0);
});

// --- Start server ------------------------------------------------------------

app.listen(PORT, HOSTNAME, () => {
  console.log(`Server running at http://localhost:${PORT}/`);
  console.log(`Database: ${DB_PATH}`);
  if (dbModule.isPassphraseConfigured()) {
    console.log('Passphrase is configured — unlock via the UI to start.');
  } else {
    console.log('First run — set your passphrase in the UI.');
  }
});
