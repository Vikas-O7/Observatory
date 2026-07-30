# Observatory — Adobe Target Activity Monitor
# Project Handoff Document
# Last updated: April 26, 2026

---

## EXECUTIVE SUMMARY

Observatory is an enterprise-grade monitoring tool for Adobe Target personalization activities. It connects to Target's Admin API, extracts CSS/JS selectors from activity code, visits live pages with Puppeteer, checks if those selectors exist in the DOM, and alerts when selectors break. Think of it as "uptime monitoring, but for personalization."

The tool is fully functional, running in production on a local Windows machine. It monitors activities, detects breakages, sends PDF-attached email alerts with visual screenshot comparisons, provides interactive slider-based HTML reports, tracks history, and detects conflicts between activities competing for the same DOM elements.

**Scale:** Currently 1 installation, 1 client (agisinternal), 3 test activities. Designed for 2-3 clients with ~20 activities each.

**Stack:** Node.js (v18.16.0) + Express + Puppeteer + SQLite (better-sqlite3@11) + PDFKit + SendGrid/SMTP

**Codebase:** 9,470 lines across 23 files. 223 tests across 8 test files.

---

## PROBLEM BEING SOLVED

Adobe Target activities depend on CSS selectors existing on live web pages. When frontend developers deploy changes that rename a class, restructure HTML, or remove elements, Target activities silently stop working. There are no alerts, no error logs, no notifications. The personalization just disappears. A marketing team discovers the problem days later when conversion drops, or worse — they never discover it.

Observatory detects these breakages within minutes and alerts the team with a detailed report including visual evidence of what changed.

---

## FILE STRUCTURE & ARCHITECTURE

All files live in: `<project-root>\`

### Core Application Files

| File | Lines | Purpose |
|---|---|---|
| `email.js` | 613 | Main Express server (port 4201). Mounts API routes, serves static UI, hosts interactive report pages at `/report/:id`. Entry point: `node email.js` |
| `scheduler.js` | 729 | Cron-based check engine. Runs inside Express process. Every minute, checks which activities are due. Fetches activity definitions from Target API, extracts selectors, launches Puppeteer, checks DOM, classifies results, captures screenshots, sends alerts. The heart of the tool. |
| `database.js` | 1,259 | SQLite schema (9 tables), CRUD operations, activity state management, check history, alert dedup, report storage, conflict data, baseline screenshots. Uses better-sqlite3@11 for sync operations. |
| `apiRoutes.js` | 601 | REST API endpoints mounted at `/api/*`. Client CRUD, activity discovery, monitoring config, check history, dashboard data, conflict detection (quick + full scan), OAuth management. |
| `selectorExtractor.js` | 488 | Deterministic CSS/JS selector parser. Extracts CSS selectors from `<style>` blocks (handles @media, @keyframes, nested combinators). Extracts JS selectors via regex patterns (querySelector, getElementById, jQuery). Pure function, no I/O. |
| `deliveryResponseParser.js` | 248 | Parses Adobe Target delivery responses. Auto-detects at.js (classic) vs alloy.js (Web SDK). Normalizes both into `{ activityId, activityName, experienceId, experienceName, source }`. |
| `domChecker.js` | 556 | Puppeteer-based DOM verification. Navigates with retry (3 attempts, exponential backoff). Intercepts Target delivery calls. Checks CSS/ID/JS selectors in main document, shadow DOM, and same-origin iframes. Captures full-page screenshots (current state + default experience with Target JS blocked). |
| `validationStatus.js` | 193 | Classifier that maps raw check results to one of 6 statuses with impact levels. Pure logic, no I/O. |
| `conflictDetector.js` | 354 | Cross-references selectors across activities on the same page. Detects 5 conflict types: EXACT_SELECTOR_MATCH (High), SHARED_ID_TARGET (High), SHARED_JS_TARGET (High), PARENT_CHILD (Medium), CSS_RULE_OVERLAP (Low). Parent-child uses prefix-based containment analysis. |
| `tokenManager.js` | 229 | Adobe IMS OAuth server-to-server token management. Calls `POST https://ims-na1.adobelogin.com/ims/token/v3` with client_credentials grant. In-memory cache with 1-hour proactive refresh buffer. Retry on failure. Persists fresh tokens to DB. |
| `emailSender.js` | 171 | Dual email transport — SendGrid API or SMTP/Gmail. Auto-detected from .env. Supports PDF file attachments. |
| `reportGenerator.js` | 571 | PDFKit-based premium report generator. Page 1: data report (branding, alert banner, details table, missing selectors). Subsequent pages: side-by-side landscape screenshot comparisons with clip-region tiling for full-page images. Three-way comparison: Current (red) vs Default (gray) vs Baseline (green). |
| `encryption.js` | 200 | AES-256-GCM passphrase-based encryption. PBKDF2 key derivation. Used for all credentials at rest. |
| `qaUrl.js` | 70 | Injects configurable QA parameters into URLs so Target activities force-qualify regardless of audience rules. |

### UI

| File | Lines | Purpose |
|---|---|---|
| `Public/index.html` | 1,092 | Single-page app. Dark theme. Three tabs: Configure (clients, discover, monitor), Validator (ad-hoc checks), Dashboard (health overview, history, conflicts). jQuery-based. |

### Tests

| File | Tests | Purpose |
|---|---|---|
| `tests/selectorExtractor.test.js` | 47 | CSS parsing, JS extraction, edge cases |
| `tests/deliveryResponseParser.test.js` | 52 | at.js + alloy.js response parsing |
| `tests/validationStatus.test.js` | 25 | Status classification logic |
| `tests/conflictDetector.test.js` | 33 | All 5 conflict types, containment, helpers |
| `tests/encryption.test.js` | 28 | Encrypt/decrypt, vault lock/unlock |
| `tests/scheduling.test.js` | 23 | Frequency calculations, due-check logic |
| `tests/qaUrl.test.js` | 15 | QA parameter injection |
| `tests/database.test.js` | (skipped) | Needs better-sqlite3 at runtime |

**Total: 223 tests passing**

### Configuration

**.env file:**
```
EMAIL_METHOD=sendgrid
SENDGRID_API_KEY=SG.xxx
# Or for SMTP:
# EMAIL_METHOD=smtp
# SMTP_HOST=smtp.gmail.com
# SMTP_PORT=587
# SMTP_USER=you@gmail.com
# SMTP_PASS=app-password

ALERT_EMAIL_RECIPIENT=you@example.com
ALERT_EMAIL_SENDER=observatory@example.com

# Optional QA params (force-qualify activities)
# QA_PARAM_KEY=at_preview
# QA_PARAM_VALUE=true

# Inline confirmation check delay (default 15s)
CONFIRMATION_DELAY_SEC=15

# Base URL for interactive report links in emails
REPORT_BASE_URL=http://localhost:4201
```

### Dependencies (package.json)
```
express, cors, body-parser, puppeteer, node-fetch, dotenv,
@sendgrid/mail, better-sqlite3@11, node-cron, nodemailer, pdfkit, exceljs
```

### Auto-created at runtime
```
observatory.sqlite     — SQLite database (next to email.js)
screenshots/           — Baseline screenshots + report screenshots
```

---

## DATABASE SCHEMA

9 tables, all created automatically on first run:

**app_config** — Key-value store for passphrase hash and app settings.

**clients** — One row per Adobe Target account. Fields: name, tenant_id, api_key_encrypted, bearer_token_encrypted, auth_method ('manual'|'oauth'), oauth_client_id_encrypted, oauth_client_secret_encrypted, oauth_scopes, token_expired, token_updated_at.

**monitored_pages** — URLs being monitored. Linked to clients.

**monitored_activities** — Activities being monitored. Links to pages and clients. Has is_active (soft-delete), check_frequency, check_days (for weekly), alert_recipients. UNIQUE(client_id, activity_id) — re-adding reactivates instead of duplicating.

**activity_state** — Current state per activity. Tracks: last_status, last_impact, last_checked_at, last_healthy_at, first_broken_at, consecutive_failures/successes, implementation, last_missing_selectors, baseline_screenshot_path, last_selectors_json.

**check_runs** — Full history of every check. Timestamp, status, impact, duration, missing selectors JSON, raw details JSON. Retention: 90 days.

**alert_history** — Every alert sent. Recipients, subject, status, dedup key, timestamp. Retention: 180 days.

**reports** — Interactive HTML reports. Each has a unique report_id slug, activity metadata, screenshot file paths. Served at `/report/:id`.

**page_delivered_activities** — ALL activities observed on each page during checks (not just the monitored one). Used by full-account conflict scan. UNIQUE(page_id, activity_id), upserted on each check.

---

## HOW THE CHECK FLOW WORKS

```
Scheduler tick (every 1 minute)
  ↓
For each client:
  ├── OAuth client? → tokenManager.getToken() → auto-refresh if needed
  └── Manual client? → check 23-hour expiry
  ↓
For each due activity:
  1. Fetch activity definition from Target Admin API (try ab, then xt)
  2. Extract code (VEC template params or form-based offers)
  3. Run selectorExtractor → deterministic CSS/ID/JS selectors
  4. Save selectors to activity_state (for conflict detection)
  5. Navigate to page with Puppeteer (with QA params if configured)
  6. Store ALL delivered activities for this page (for full-scan conflicts)
  7. Check selectors in DOM (main doc + shadow DOM + same-origin iframes)
  8. Classify result → one of 6 statuses
  ↓
If BROKEN:
  9. Wait 15 seconds (configurable)
  10. Re-check on fresh page (captures screenshots)
  11. Both checks broken? → CONFIRMED
      ├── Generate PDF report (side-by-side landscape screenshots)
      ├── Save interactive HTML report with slider comparison
      ├── Load baseline screenshot (if available from last healthy check)
      ├── Send email with PDF attached + interactive report link
      └── Record alert (with same-day dedup)
  12. Second check passed? → TRANSIENT, don't alert
  ↓
If HEALTHY:
  13. Capture baseline screenshot → store on disk
  14. If previously broken → send RECOVERY alert
  ↓
Record check run + update activity state
```

---

## STATUS TAXONOMY

| Status | Impact | Alertable | Meaning |
|---|---|---|---|
| DELIVERED_AND_HEALTHY | No Issues | No | Activity delivered, all selectors present |
| DELIVERED_BUT_SELECTORS_MISSING | Critical/Moderate | Yes | Activity delivered, selectors missing from DOM |
| NOT_DELIVERED | Advisory | No | Page loaded but Target didn't deliver this activity |
| PARTIALLY_UNCHECKABLE | Advisory | No | Cross-origin iframes prevent full verification |
| NAVIGATION_FAILED | Operational Issue | No | Puppeteer couldn't load the page |
| NO_CODE | No Issues | No | Activity has no custom code (content-only) |

---

## CONFLICT DETECTION

Two modes:

**Quick Scan** — Instant. Uses selectors already stored in activity_state from previous checks. Only covers monitored activities.

**Full Account Scan** — Calls Target Admin API. Every scheduler check stores ALL activities that delivered on each page in `page_delivered_activities`. The full scan finds activities on those pages that aren't monitored, fetches their definitions, extracts selectors, and cross-references everything.

5 conflict types: EXACT_SELECTOR_MATCH (High), SHARED_ID_TARGET (High), SHARED_JS_TARGET (High), PARENT_CHILD (Medium), CSS_RULE_OVERLAP (Low).

---

## TOKEN MANAGEMENT

Two modes per client:

**Manual** — User pastes bearer token every 24 hours. 23-hour expiry window. Dashboard shows warnings.

**OAuth (recommended)** — Stores Client ID + Client Secret + Scopes (encrypted). Calls `POST https://ims-na1.adobelogin.com/ims/token/v3` with grant_type=client_credentials. In-memory cache. Proactive refresh when < 1 hour remaining. Retry on failure. Persists to DB. Zero manual intervention.

---

## EMAIL ALERTS

**Broken alert:** Subject: `[Critical Impact] Activity "X" — Selectors Missing`. Body: summary text + amber "View Interactive Report" button with link. Attachment: premium PDF report (multi-page, side-by-side landscape screenshots). Deduped: one per activity per day.

**Recovery alert:** Subject: `[Recovered] Activity "X" — Selectors Are Back`. Same format, green banner.

---

## TEST WEBSITE

URL: `https://velvety-otter-fd49f6.netlify.app/`
Tenant: `agisinternal`
Activities tested:
- "Demo: Validation Activity" (1764902) — VEC activity with 17 selectors
- "Demo: Exit Intent" (2239317) — Exit intent overlay
- "Demo: Multiple selector Copy" (3423823) — Form-based with mixed selector types

---

## KNOWN ISSUES / QUIRKS

1. **SendGrid API key is hardcoded in old email.js** — the new emailSender.js uses .env properly, but the legacy code in email.js still has a hardcoded key. Should be cleaned up.

2. **exceljs dependency** — Left over from the original tool. The Excel export code in email.js is dead code (all new reports use PDFKit). Can be removed.

3. **database.test.js skipped** — Requires better-sqlite3 which isn't available in all environments. Tests pass when run locally on the Windows machine.

4. **Screenshots add ~10s per check** — Full-page screenshots (current + default experience) are captured during confirmation checks only (when breakage is detected). Healthy checks capture a single viewport screenshot for baseline. This is by design — screenshots aren't captured on every check to avoid performance impact.

5. **Single-threaded checks** — Activities are checked sequentially per client. For 20+ activities, a full cycle can take 10+ minutes. Future improvement: parallel checks with browser pool.

---

## WHAT WAS BUILT (CHRONOLOGICAL)

### Phase 1 — Foundation
- Replaced LLM (GPT-3.5/Firefall) with deterministic selector extraction
- Fixed Puppeteer bugs, retry logic
- Moved secrets from hardcoded values to .env
- Removed dead code (Excel export, scoring, profile scripts, offers, LDAP)

### Phase 1.5 — Reliability
- at.js + alloy.js auto-detection
- Target/alloy settling with lifecycle events
- Status taxonomy (6 statuses instead of binary)
- Shadow DOM + same-origin iframe traversal
- Navigation retry with backoff
- Unresolved JS call detection
- QA parameter injection

### Phase 2 — Scheduled Monitoring
- Piece 1: SQLite database with full schema
- Piece 2: Configuration UI (passphrase, clients, discover, monitor)
- Piece 3: Cron scheduler with inline confirmation checks
- Piece 4: Regression-aware alerting with dedup
- Piece 5: Health dashboard with auto-refresh
- Piece 6: Check history drilldown

### Phase 2.5 — Premium Reporting
- PDF reports with PDFKit (replaced HTML emails that Outlook stripped)
- Dual email transport (SendGrid + SMTP)
- Screenshot capture (current state + default experience with Target JS blocked)
- Baseline screenshot storage on healthy checks
- Three-way visual comparison in PDF (current vs default vs baseline)
- Side-by-side landscape pages with clip-region tiling for full-page screenshots
- Interactive HTML reports with slider comparison, hosted at unique URLs

### Phase 2.6 — Soft Delete Fix
- Remove/re-add activities preserves all history
- Reactivation instead of duplicate creation

### Phase 3 — Token Auto-Refresh
- Adobe IMS OAuth server-to-server integration
- tokenManager.js with in-memory cache + proactive refresh
- Dual auth modes per client (OAuth vs Manual)
- UI toggle in Configure tab
- Switch between modes without losing data

### Phase 4 — Conflict Detection
- conflictDetector.js with 5 conflict types
- Quick Scan (instant, monitored only)
- Full Account Scan (fetches ALL activities from Target API)
- Stores all delivered activities per page during checks
- Discovers unmonitored activities competing for same DOM elements
- Dashboard panel with severity badges, per-page breakdown, explanations
- 33 tests

---

## APPROVED BUT NOT YET BUILT

### Authenticated Page Support (approved, next to build)
Support for activities behind login/authentication. Three approaches discussed:
1. **Cookie injection** — User exports cookies, tool injects before navigation
2. **Login recipe** — Stored login sequence (URL, selectors, credentials). Puppeteer replays.
3. **Hybrid** — Login once, capture cookies, reuse until expired, re-login on detection of auth failure

Recommended approach: Build hybrid (Phase 1: cookie injection + login recipe, Phase 2: smart session management with auto-detection of cookie expiry).

Design decisions made:
- Cookies/credentials stored encrypted (AES-256-GCM, same vault)
- Login flow isolated — auth failure for one page doesn't block other checks
- Login recipe format: JSON with steps array (type, click, wait actions)
- Cookie expiry detection: check if navigation landed on expected page or got redirected

---

## PROPOSED FUTURE FEATURES (not yet approved)

### High impact, moderate effort
1. **Priority-aware conflict analysis** — Fetch activity priorities from Admin API. Annotate "Activity X always wins because priority N."
2. **Slack/Teams webhook alerts** — Webhook URL per client. POST alert payload. ~20 lines of code.
3. **Weekly digest email** — Summary: activities monitored, broke, recovered, avg duration, longest broken.
4. **Proactive conflict detection on add** — Compare new activity's selectors against existing ones before first check.

### High impact, higher effort
5. **Live DOM resolution for conflicts** — Resolve selectors to actual DOM elements during checks. Catch different selectors targeting same physical element.
6. **Cross-environment validation** — Check same activity across staging/pre-prod/production. Comparison matrix.
7. **Activity lifecycle alerting** — Warn before campaign end dates. Flag stale 90+ day activities.
8. **CI/CD integration API** — REST endpoint: "will this deployment break any active Target activities?"

### Medium impact
9. **Flicker & performance monitoring** — Measure time-to-personalization per activity over time.
10. **Docker containerization** — Single `docker compose up` for deployment.
11. **Change detection & DOM drift** — Periodic DOM snapshots. Flag structural changes near Target selectors.
12. **Audience reach visibility** — Pull from Target reporting API. Flag activities with <1% qualification.

### Lower priority
13. **Multi-user auth with roles** — JWT login, Admin/Viewer roles.
14. **PostgreSQL migration** — For multi-server deployment.
15. **Job queue (BullMQ + Redis)** — Parallel check execution.
16. **Browser pool** — Reuse warm Chrome instances.
17. **Historical trend charts** — Sparklines on dashboard.
18. **Exportable reports** — CSV/Excel download, monthly PDF digests.

---

## HOW TO START THE TOOL

```powershell
cd <project-root>
node email.js
```

Open `http://localhost:4201` in browser. Set passphrase on first run. Add client, discover activities, add to monitoring, scheduler starts automatically.

To reset: `del observatory.sqlite` then restart.

---

## CONTEXT FOR NEW CHAT

When starting a new conversation about this project, provide this document and say:

"I'm continuing development of Observatory — an Adobe Target activity monitoring tool. The handoff document describes everything built so far. All source files are in `<project-root>\`. The tool is running in production. I want to continue building [next feature]."

If the new chat tool supports file uploads, upload the relevant source files that need modification for the next feature. The most commonly edited files are: `scheduler.js`, `database.js`, `apiRoutes.js`, `index.html` (UI), and `domChecker.js`.

---

*Document generated: April 26, 2026*
*Total codebase: 9,470 lines, 223 tests, 23 files*
