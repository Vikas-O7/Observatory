/**
 * database.js
 *
 * SQLite persistence layer for the Adobe Target Activity Monitor.
 *
 * Uses `better-sqlite3` for synchronous, transactional access to a local
 * SQLite file. All credentials are encrypted via encryption.js before
 * they touch disk.
 *
 * The module exports a singleton — call init(dbPath) once at startup,
 * then use the CRUD functions from anywhere.
 *
 * Schema:
 *   app_config            — key/value store for salt, check hash, settings
 *   clients               — tenant configurations (credentials encrypted)
 *   monitored_pages       — URLs to visit
 *   monitored_activities  — activities to validate, with schedule
 *   activity_state        — current known state per activity
 *   check_runs            — full history of every check
 *   alert_history         — record of every alert sent
 */

'use strict';

const path = require('path');
const encryption = require('./encryption');

let db = null; // better-sqlite3 instance
let _dbPath = null; // stored for screenshot directory resolution

// =============================================================================
// Initialization
// =============================================================================

/**
 * Open (or create) the database file and ensure the schema exists.
 * Call this once at startup.
 *
 * @param {string} dbPath — path to the .sqlite file
 */
function init(dbPath) {
  const Database = require('better-sqlite3');
  db = new Database(dbPath);
  _dbPath = dbPath;

  // WAL mode for better concurrent read performance.
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  createSchema();
  return db;
}

/**
 * Close the database connection. Call on shutdown.
 */
function close() {
  if (db) {
    db.close();
    db = null;
  }
}

function getDb() {
  if (!db) throw new Error('Database not initialized — call init() first.');
  return db;
}

// =============================================================================
// Schema
// =============================================================================

function createSchema() {
  const d = getDb();

  d.exec(`
    CREATE TABLE IF NOT EXISTS app_config (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS clients (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      name                  TEXT NOT NULL,
      tenant_id             TEXT NOT NULL,
      api_key_encrypted     TEXT NOT NULL,
      bearer_token_encrypted TEXT NOT NULL,
      token_updated_at      TEXT NOT NULL,
      token_expired         INTEGER NOT NULL DEFAULT 0,
      auth_method           TEXT NOT NULL DEFAULT 'manual',
      oauth_client_id_encrypted TEXT,
      oauth_client_secret_encrypted TEXT,
      oauth_scopes          TEXT,
      is_active             INTEGER NOT NULL DEFAULT 1,
      created_at            TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at            TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS monitored_pages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id   INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      url         TEXT NOT NULL,
      is_active   INTEGER NOT NULL DEFAULT 1,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(client_id, url)
    );

    CREATE TABLE IF NOT EXISTS monitored_activities (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      page_id           INTEGER NOT NULL REFERENCES monitored_pages(id) ON DELETE CASCADE,
      client_id         INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      activity_id       TEXT NOT NULL,
      activity_name     TEXT NOT NULL,
      activity_type     TEXT,
      check_frequency   TEXT NOT NULL DEFAULT '1h',
      check_days        TEXT,
      alert_recipients  TEXT,
      is_active         INTEGER NOT NULL DEFAULT 1,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(client_id, activity_id)
    );

    CREATE TABLE IF NOT EXISTS activity_state (
      activity_monitor_id   INTEGER PRIMARY KEY REFERENCES monitored_activities(id) ON DELETE CASCADE,
      last_status           TEXT,
      last_impact           TEXT,
      last_checked_at       TEXT,
      last_healthy_at       TEXT,
      first_broken_at       TEXT,
      consecutive_failures  INTEGER NOT NULL DEFAULT 0,
      consecutive_successes INTEGER NOT NULL DEFAULT 0,
      implementation        TEXT,
      last_missing_selectors TEXT,
      baseline_screenshot_path TEXT,
      last_selectors_json   TEXT,
      last_priority         INTEGER
    );

    CREATE TABLE IF NOT EXISTS check_runs (
      id                      INTEGER PRIMARY KEY AUTOINCREMENT,
      activity_monitor_id     INTEGER NOT NULL REFERENCES monitored_activities(id) ON DELETE CASCADE,
      checked_at              TEXT NOT NULL DEFAULT (datetime('now')),
      status                  TEXT NOT NULL,
      impact                  TEXT,
      alertable               INTEGER NOT NULL DEFAULT 0,
      reason                  TEXT,
      implementation          TEXT,
      missing_selectors       TEXT,
      unreachable_selectors   TEXT,
      unresolved_js_calls     TEXT,
      delivered_activities    TEXT,
      navigation_ok           INTEGER,
      navigation_attempts     INTEGER,
      navigation_error        TEXT,
      duration_ms             INTEGER,
      cross_origin_iframe_count INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS alert_history (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      activity_monitor_id INTEGER NOT NULL REFERENCES monitored_activities(id) ON DELETE CASCADE,
      sent_at             TEXT NOT NULL DEFAULT (datetime('now')),
      recipients          TEXT NOT NULL,
      status              TEXT NOT NULL,
      impact              TEXT,
      subject             TEXT,
      dedup_key           TEXT,
      report_id           TEXT
    );

    -- Indexes for the scheduler's hot path
    CREATE INDEX IF NOT EXISTS idx_check_runs_activity
      ON check_runs(activity_monitor_id, checked_at DESC);
    CREATE INDEX IF NOT EXISTS idx_alert_history_dedup
      ON alert_history(dedup_key, sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_monitored_activities_client
      ON monitored_activities(client_id);
    CREATE INDEX IF NOT EXISTS idx_activity_state_status
      ON activity_state(last_status);

    CREATE TABLE IF NOT EXISTS reports (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      report_id         TEXT NOT NULL UNIQUE,
      activity_monitor_id INTEGER REFERENCES monitored_activities(id),
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      activity_name     TEXT,
      activity_id       TEXT,
      page_url          TEXT,
      client_name       TEXT,
      status            TEXT,
      impact            TEXT,
      reason            TEXT,
      implementation    TEXT,
      missing_selectors TEXT,
      unresolved_js     TEXT,
      selector_suggestions TEXT,
      screenshot_current_path  TEXT,
      screenshot_default_path  TEXT,
      screenshot_baseline_path TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_reports_report_id
      ON reports(report_id);

    CREATE TABLE IF NOT EXISTS page_delivered_activities (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      page_id     INTEGER NOT NULL REFERENCES monitored_pages(id) ON DELETE CASCADE,
      client_id   INTEGER NOT NULL,
      activity_id TEXT NOT NULL,
      activity_name TEXT,
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(page_id, activity_id)
    );

    CREATE INDEX IF NOT EXISTS idx_page_delivered_page
      ON page_delivered_activities(page_id);
  `);

  // --- Migrations for existing databases ---
  try { d.exec(`ALTER TABLE activity_state ADD COLUMN baseline_screenshot_path TEXT`); } catch {}
  try { d.exec(`ALTER TABLE clients ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'manual'`); } catch {}
  try { d.exec(`ALTER TABLE clients ADD COLUMN oauth_client_id_encrypted TEXT`); } catch {}
  try { d.exec(`ALTER TABLE clients ADD COLUMN oauth_client_secret_encrypted TEXT`); } catch {}
  try { d.exec(`ALTER TABLE clients ADD COLUMN oauth_scopes TEXT`); } catch {}
  try { d.exec(`ALTER TABLE activity_state ADD COLUMN last_selectors_json TEXT`); } catch {}
  try { d.exec(`ALTER TABLE activity_state ADD COLUMN last_priority INTEGER`); } catch {}
  try { d.exec(`ALTER TABLE alert_history ADD COLUMN report_id TEXT`); } catch {}
  try { d.exec(`ALTER TABLE reports ADD COLUMN selector_suggestions TEXT`); } catch {}
}

// =============================================================================
// App Config (key-value store)
// =============================================================================

function getConfig(key) {
  const row = getDb().prepare('SELECT value FROM app_config WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setConfig(key, value) {
  getDb()
    .prepare('INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)')
    .run(key, value);
}

// =============================================================================
// Passphrase management (wraps encryption.js + app_config)
// =============================================================================

/**
 * Has a passphrase been set up yet?
 */
function isPassphraseConfigured() {
  return getConfig('encryption_salt') !== null && getConfig('encryption_check_hash') !== null;
}

/**
 * First-time setup: set the passphrase, store salt + check hash.
 */
function configurePassphrase(passphrase) {
  const { salt, checkHash } = encryption.setupPassphrase(passphrase);
  setConfig('encryption_salt', salt);
  setConfig('encryption_check_hash', checkHash);
}

/**
 * On startup: verify the passphrase and unlock the vault.
 * Returns true on success, false if the passphrase is wrong.
 */
function unlockWithPassphrase(passphrase) {
  const salt = getConfig('encryption_salt');
  const checkHash = getConfig('encryption_check_hash');
  if (!salt || !checkHash) {
    throw new Error('Passphrase not configured — call configurePassphrase() first.');
  }
  return encryption.unlock(passphrase, salt, checkHash);
}

// =============================================================================
// Clients CRUD
// =============================================================================

function createClient({ name, tenantId, apiKey, bearerToken, authMethod, oauthClientId, oauthClientSecret, oauthScopes }) {
  if (!encryption.isUnlocked()) throw new Error('Vault is locked.');

  const now = new Date().toISOString();
  const method = authMethod || 'manual';

  const stmt = getDb().prepare(`
    INSERT INTO clients (name, tenant_id, api_key_encrypted, bearer_token_encrypted,
      token_updated_at, auth_method, oauth_client_id_encrypted, oauth_client_secret_encrypted,
      oauth_scopes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const result = stmt.run(
    name,
    tenantId,
    encryption.encrypt(apiKey),
    encryption.encrypt(bearerToken || 'pending-oauth-refresh'),
    now,
    method,
    oauthClientId ? encryption.encrypt(oauthClientId) : null,
    oauthClientSecret ? encryption.encrypt(oauthClientSecret) : null,
    oauthScopes || null,
    now
  );

  return result.lastInsertRowid;
}

function getClient(id) {
  const row = getDb().prepare('SELECT * FROM clients WHERE id = ?').get(id);
  if (!row) return null;
  return decryptClientRow(row);
}

function getAllClients() {
  const rows = getDb().prepare('SELECT * FROM clients ORDER BY name').all();
  return rows.map(decryptClientRow);
}

function getActiveClients() {
  const rows = getDb()
    .prepare('SELECT * FROM clients WHERE is_active = 1 ORDER BY name')
    .all();
  return rows.map(decryptClientRow);
}

function updateClientToken(clientId, bearerToken) {
  if (!encryption.isUnlocked()) throw new Error('Vault is locked.');

  const now = new Date().toISOString();
  getDb()
    .prepare(`
      UPDATE clients
      SET bearer_token_encrypted = ?, token_updated_at = ?, token_expired = 0, updated_at = ?
      WHERE id = ?
    `)
    .run(encryption.encrypt(bearerToken), now, now, clientId);
}

function markTokenExpired(clientId) {
  getDb()
    .prepare("UPDATE clients SET token_expired = 1, updated_at = datetime('now') WHERE id = ?")
    .run(clientId);
}

function deleteClient(clientId) {
  getDb().prepare('DELETE FROM clients WHERE id = ?').run(clientId);
}

/**
 * Check if a client's bearer token is likely expired.
 * OAuth clients auto-refresh — only flag if API explicitly rejected.
 */
function isTokenExpired(client) {
  if (client.auth_method === 'oauth') {
    return Boolean(client.token_expired);
  }
  if (client.token_expired) return true;
  if (!client.token_updated_at) return true;
  const updatedAt = new Date(client.token_updated_at).getTime();
  const now = Date.now();
  const twentyThreeHours = 23 * 60 * 60 * 1000;
  return (now - updatedAt) > twentyThreeHours;
}

function updateClientOAuth(clientId, { oauthClientId, oauthClientSecret, oauthScopes }) {
  if (!encryption.isUnlocked()) throw new Error('Vault is locked.');
  getDb().prepare(`
    UPDATE clients
    SET auth_method = 'oauth',
        oauth_client_id_encrypted = ?,
        oauth_client_secret_encrypted = ?,
        oauth_scopes = ?,
        token_expired = 0,
        updated_at = datetime('now')
    WHERE id = ?
  `).run(
    encryption.encrypt(oauthClientId),
    encryption.encrypt(oauthClientSecret),
    oauthScopes || 'openid,AdobeID,read_organizations',
    clientId
  );
}

function setClientManualAuth(clientId) {
  getDb().prepare(`UPDATE clients SET auth_method = 'manual', updated_at = datetime('now') WHERE id = ?`).run(clientId);
}

function decryptClientRow(row) {
  if (!encryption.isUnlocked()) {
    return { ...row, apiKey: null, bearerToken: null, oauthClientId: null, oauthClientSecret: null, _encrypted: true };
  }
  return {
    ...row,
    apiKey: encryption.decrypt(row.api_key_encrypted),
    bearerToken: encryption.decrypt(row.bearer_token_encrypted),
    oauthClientId: row.oauth_client_id_encrypted ? encryption.decrypt(row.oauth_client_id_encrypted) : null,
    oauthClientSecret: row.oauth_client_secret_encrypted ? encryption.decrypt(row.oauth_client_secret_encrypted) : null,
    oauthScopes: row.oauth_scopes || null,
    _encrypted: false,
  };
}

// =============================================================================
// Monitored Pages CRUD
// =============================================================================

function addMonitoredPage(clientId, url) {
  const stmt = getDb().prepare(`
    INSERT OR IGNORE INTO monitored_pages (client_id, url) VALUES (?, ?)
  `);
  const result = stmt.run(clientId, url);

  // If the insert was ignored (duplicate), fetch the existing row.
  if (result.changes === 0) {
    const existing = getDb()
      .prepare('SELECT id FROM monitored_pages WHERE client_id = ? AND url = ?')
      .get(clientId, url);
    return existing ? existing.id : null;
  }
  return result.lastInsertRowid;
}

function getMonitoredPages(clientId) {
  return getDb()
    .prepare('SELECT * FROM monitored_pages WHERE client_id = ? ORDER BY url')
    .all(clientId);
}

function deleteMonitoredPage(pageId) {
  getDb().prepare('DELETE FROM monitored_pages WHERE id = ?').run(pageId);
}

// =============================================================================
// Monitored Activities CRUD
// =============================================================================

/**
 * Valid check frequencies. 'weekly' uses the `check_days` field for day selection.
 */
const VALID_FREQUENCIES = ['1m', '15m', '30m', '1h', '4h', 'daily', 'weekly'];

function addMonitoredActivity({
  pageId, clientId, activityId, activityName, activityType,
  checkFrequency = '1h', checkDays = null, alertRecipients = null,
}) {
  if (!VALID_FREQUENCIES.includes(checkFrequency)) {
    throw new Error(`Invalid check frequency: ${checkFrequency}. Valid: ${VALID_FREQUENCIES.join(', ')}`);
  }

  // Check if this activity was previously monitored (possibly soft-deleted).
  // If so, reactivate it instead of creating a new row — preserves history.
  const existing = getDb()
    .prepare('SELECT id FROM monitored_activities WHERE client_id = ? AND activity_id = ?')
    .get(clientId, String(activityId));

  let monitorId;

  if (existing) {
    // Reactivate and update settings.
    getDb().prepare(`
      UPDATE monitored_activities
      SET page_id = ?, activity_name = ?, activity_type = ?,
          check_frequency = ?, check_days = ?, alert_recipients = ?,
          is_active = 1, updated_at = datetime('now')
      WHERE id = ?
    `).run(
      pageId, activityName, activityType || null,
      checkFrequency,
      checkDays ? JSON.stringify(checkDays) : null,
      alertRecipients || null,
      existing.id
    );
    monitorId = existing.id;
  } else {
    // Insert new row.
    const result = getDb().prepare(`
      INSERT INTO monitored_activities
        (page_id, client_id, activity_id, activity_name, activity_type,
         check_frequency, check_days, alert_recipients, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(
      pageId, clientId, String(activityId), activityName, activityType || null,
      checkFrequency,
      checkDays ? JSON.stringify(checkDays) : null,
      alertRecipients || null
    );
    monitorId = result.lastInsertRowid;
  }

  // Ensure activity_state row exists.
  getDb()
    .prepare('INSERT OR IGNORE INTO activity_state (activity_monitor_id) VALUES (?)')
    .run(monitorId);

  return monitorId;
}

function getMonitoredActivity(monitorId) {
  return getDb()
    .prepare('SELECT * FROM monitored_activities WHERE id = ?')
    .get(monitorId);
}

function getMonitoredActivitiesForClient(clientId) {
  return getDb()
    .prepare(`
      SELECT ma.*, mp.url AS page_url,
             ast.last_status, ast.last_impact, ast.last_checked_at,
             ast.first_broken_at, ast.consecutive_failures, ast.implementation
      FROM monitored_activities ma
      JOIN monitored_pages mp ON ma.page_id = mp.id
      LEFT JOIN activity_state ast ON ast.activity_monitor_id = ma.id
      WHERE ma.client_id = ? AND ma.is_active = 1
      ORDER BY mp.url, ma.activity_name
    `)
    .all(clientId);
}

function getAllActiveMonitoredActivities() {
  return getDb()
    .prepare(`
      SELECT ma.*, mp.url AS page_url, c.name AS client_name,
             c.tenant_id, c.token_expired,
             ast.last_status, ast.last_impact, ast.last_checked_at,
             ast.consecutive_failures, ast.consecutive_successes
      FROM monitored_activities ma
      JOIN monitored_pages mp ON ma.page_id = mp.id
      JOIN clients c ON ma.client_id = c.id
      LEFT JOIN activity_state ast ON ast.activity_monitor_id = ma.id
      WHERE ma.is_active = 1 AND mp.is_active = 1 AND c.is_active = 1
      ORDER BY ma.id
    `)
    .all();
}

function updateMonitoredActivity(monitorId, updates) {
  const allowed = ['check_frequency', 'check_days', 'alert_recipients', 'is_active', 'activity_name'];
  const sets = [];
  const values = [];

  for (const [key, value] of Object.entries(updates)) {
    if (!allowed.includes(key)) continue;
    if (key === 'check_days') {
      sets.push(`${key} = ?`);
      values.push(value ? JSON.stringify(value) : null);
    } else {
      sets.push(`${key} = ?`);
      values.push(value);
    }
  }

  if (sets.length === 0) return;
  sets.push("updated_at = datetime('now')");
  values.push(monitorId);

  getDb()
    .prepare(`UPDATE monitored_activities SET ${sets.join(', ')} WHERE id = ?`)
    .run(...values);
}

function deleteMonitoredActivity(monitorId) {
  // Soft-delete: deactivate instead of deleting. History (check_runs,
  // alert_history, activity_state) is preserved for future reference.
  getDb()
    .prepare("UPDATE monitored_activities SET is_active = 0, updated_at = datetime('now') WHERE id = ?")
    .run(monitorId);
}

// =============================================================================
// Activity State
// =============================================================================

function getActivityState(monitorId) {
  return getDb()
    .prepare('SELECT * FROM activity_state WHERE activity_monitor_id = ?')
    .get(monitorId);
}

/**
 * Update the state after a check run. This is called by the scheduler after
 * every check. It manages consecutive failure/success counts, broken
 * timestamps, and healthy timestamps — the data the regression engine uses.
 */
function updateActivityState(monitorId, checkResult) {
  const current = getActivityState(monitorId);
  const now = new Date().toISOString();

  const isBroken =
    checkResult.status === 'DELIVERED_BUT_SELECTORS_MISSING';
  const isHealthy =
    checkResult.status === 'DELIVERED_AND_HEALTHY' ||
    checkResult.status === 'NO_CODE';

  let consecutiveFailures = current ? current.consecutive_failures : 0;
  let consecutiveSuccesses = current ? current.consecutive_successes : 0;
  let firstBrokenAt = current ? current.first_broken_at : null;
  let lastHealthyAt = current ? current.last_healthy_at : null;

  if (isBroken) {
    consecutiveFailures += 1;
    consecutiveSuccesses = 0;
    if (!firstBrokenAt) firstBrokenAt = now;
  } else if (isHealthy) {
    consecutiveSuccesses += 1;
    consecutiveFailures = 0;
    firstBrokenAt = null;
    lastHealthyAt = now;
  } else {
    // NOT_DELIVERED, NAVIGATION_FAILED, PARTIALLY_UNCHECKABLE — don't change
    // failure/success counters (these are infrastructure issues, not activity issues).
  }

  getDb()
    .prepare(`
      INSERT INTO activity_state
        (activity_monitor_id, last_status, last_impact, last_checked_at,
         last_healthy_at, first_broken_at, consecutive_failures, consecutive_successes,
         implementation, last_missing_selectors)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(activity_monitor_id) DO UPDATE SET
        last_status = excluded.last_status,
        last_impact = excluded.last_impact,
        last_checked_at = excluded.last_checked_at,
        last_healthy_at = COALESCE(excluded.last_healthy_at, activity_state.last_healthy_at),
        first_broken_at = excluded.first_broken_at,
        consecutive_failures = excluded.consecutive_failures,
        consecutive_successes = excluded.consecutive_successes,
        implementation = excluded.implementation,
        last_missing_selectors = excluded.last_missing_selectors
    `)
    .run(
      monitorId,
      checkResult.status,
      checkResult.impact || null,
      now,
      lastHealthyAt,
      firstBrokenAt,
      consecutiveFailures,
      consecutiveSuccesses,
      checkResult.implementation || null,
      checkResult.missingSelectors ? JSON.stringify(checkResult.missingSelectors) : null
    );

  return {
    previousStatus: current ? current.last_status : null,
    currentStatus: checkResult.status,
    consecutiveFailures,
    consecutiveSuccesses,
    firstBrokenAt,
    transitioned: current ? current.last_status !== checkResult.status : true,
  };
}

/**
 * Save a baseline screenshot for a monitored activity.
 * Stores the PNG file on disk in a screenshots/ directory and
 * records the path in activity_state.
 *
 * @param {number} monitorId
 * @param {Buffer} pngBuffer
 * @returns {string} — file path where the screenshot was saved
 */
function saveBaselineScreenshot(monitorId, pngBuffer) {
  const fs = require('fs');
  const screenshotDir = getScreenshotDir();

  // Ensure directory exists.
  if (!fs.existsSync(screenshotDir)) {
    fs.mkdirSync(screenshotDir, { recursive: true });
  }

  // Use a stable filename per activity so each new healthy check overwrites the old one.
  const filename = `baseline_${monitorId}.png`;
  const filePath = path.join(screenshotDir, filename);

  fs.writeFileSync(filePath, pngBuffer);

  // Update database reference.
  getDb()
    .prepare('UPDATE activity_state SET baseline_screenshot_path = ? WHERE activity_monitor_id = ?')
    .run(filePath, monitorId);

  return filePath;
}

/**
 * Load the baseline screenshot for a monitored activity.
 * Returns a Buffer of the PNG, or null if no baseline exists.
 */
function loadBaselineScreenshot(monitorId) {
  const fs = require('fs');
  const state = getActivityState(monitorId);
  if (!state || !state.baseline_screenshot_path) return null;

  try {
    if (fs.existsSync(state.baseline_screenshot_path)) {
      return fs.readFileSync(state.baseline_screenshot_path);
    }
  } catch (err) {
    console.error(`[database] Failed to read baseline screenshot:`, err.message);
  }
  return null;
}

/**
 * Get the screenshots directory path (next to the database file).
 */
function getScreenshotDir() {
  const dbDir = _dbPath ? path.dirname(path.resolve(_dbPath)) : process.cwd();
  return path.join(dbDir, 'screenshots');
}

// =============================================================================
// Check Runs (history)
// =============================================================================

function recordCheckRun(monitorId, result) {
  const stmt = getDb().prepare(`
    INSERT INTO check_runs
      (activity_monitor_id, status, impact, alertable, reason, implementation,
       missing_selectors, unreachable_selectors, unresolved_js_calls,
       delivered_activities, navigation_ok, navigation_attempts, navigation_error,
       duration_ms, cross_origin_iframe_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  return stmt.run(
    monitorId,
    result.status,
    result.impact || null,
    result.alertable ? 1 : 0,
    result.reason || null,
    result.implementation || null,
    result.missingSelectors ? JSON.stringify(result.missingSelectors) : null,
    result.unreachableSelectors ? JSON.stringify(result.unreachableSelectors) : null,
    result.unresolvedJsCalls ? JSON.stringify(result.unresolvedJsCalls) : null,
    result.deliveredActivities ? JSON.stringify(result.deliveredActivities) : null,
    result.navigation?.ok ? 1 : 0,
    result.navigation?.attempts || null,
    result.navigation?.error || null,
    result.durationMs || null,
    result.crossOriginIframeCount || 0
  ).lastInsertRowid;
}

function getCheckHistory(monitorId, limit = 50) {
  return getDb()
    .prepare(`
      SELECT * FROM check_runs
      WHERE activity_monitor_id = ?
      ORDER BY checked_at DESC
      LIMIT ?
    `)
    .all(monitorId, limit);
}

function getLatestCheckRun(monitorId) {
  return getDb()
    .prepare('SELECT * FROM check_runs WHERE activity_monitor_id = ? ORDER BY checked_at DESC LIMIT 1')
    .get(monitorId);
}

// =============================================================================
// Alert History
// =============================================================================

function recordAlert(monitorId, { recipients, status, impact, subject, dedupKey, reportId }) {
  getDb()
    .prepare(`
      INSERT INTO alert_history
        (activity_monitor_id, recipients, status, impact, subject, dedup_key, report_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    .run(monitorId, recipients, status, impact || null, subject || null, dedupKey || null, reportId || null);
}

/**
 * Check whether an alert with the given dedup key was already sent today.
 * Used to prevent spamming the same alert within a 24-hour window.
 */
function wasAlertSentToday(dedupKey) {
  const row = getDb()
    .prepare(`
      SELECT id FROM alert_history
      WHERE dedup_key = ? AND sent_at > datetime('now', '-1 day')
      LIMIT 1
    `)
    .get(dedupKey);
  return !!row;
}

function getAlertHistory(monitorId, limit = 20) {
  return getDb()
    .prepare('SELECT * FROM alert_history WHERE activity_monitor_id = ? ORDER BY sent_at DESC LIMIT ?')
    .all(monitorId, limit);
}

/**
 * Get recent reports across all activities — for the dashboard reports panel.
 */
function getRecentReports(limit = 20) {
  return getDb().prepare(`
    SELECT
      r.report_id, r.created_at, r.activity_name, r.activity_id,
      r.page_url, r.client_name, r.status, r.impact,
      r.screenshot_current_path, r.screenshot_default_path, r.screenshot_baseline_path
    FROM reports r
    ORDER BY r.created_at DESC
    LIMIT ?
  `).all(limit);
}

/**
 * Get the most recent report_id for each monitored activity.
 * Used by the dashboard table to show a "Latest Report" link per activity.
 */
function getLatestReportPerActivity() {
  return getDb().prepare(`
    SELECT activity_monitor_id, report_id, created_at, status, impact
    FROM reports
    WHERE id IN (
      SELECT MAX(id) FROM reports
      WHERE activity_monitor_id IS NOT NULL
      GROUP BY activity_monitor_id
    )
  `).all();
}

// =============================================================================
// Scheduler helpers
// =============================================================================

/**
 * Determine whether an activity is due for a check based on its frequency,
 * check_days, and the last time it was checked.
 */
function isDueForCheck(activity) {
  const now = new Date();

  // Check day-of-week for weekly schedules
  if (activity.check_frequency === 'weekly') {
    const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const today = dayNames[now.getDay()];
    let scheduledDays = [];
    try {
      scheduledDays = JSON.parse(activity.check_days || '[]');
    } catch { scheduledDays = []; }

    if (!Array.isArray(scheduledDays) || scheduledDays.length === 0) return false;

    // Normalize to lowercase
    const normalizedDays = scheduledDays.map(d => String(d).toLowerCase().trim());
    if (!normalizedDays.includes(today)) return false;

    // For weekly, only check once per scheduled day — if already checked today, skip.
    if (activity.last_checked_at) {
      const lastChecked = new Date(activity.last_checked_at);
      if (lastChecked.toDateString() === now.toDateString()) return false;
    }
    return true;
  }

  // For time-based frequencies, check elapsed time since last check.
  const frequencyMs = {
    '1m':    1 * 60 * 1000,
    '15m':   15 * 60 * 1000,
    '30m':   30 * 60 * 1000,
    '1h':    60 * 60 * 1000,
    '4h':    4 * 60 * 60 * 1000,
    'daily': 24 * 60 * 60 * 1000,
  };

  const intervalMs = frequencyMs[activity.check_frequency];
  if (!intervalMs) return false;

  if (!activity.last_checked_at) return true; // never checked → overdue

  const lastChecked = new Date(activity.last_checked_at).getTime();
  return (now.getTime() - lastChecked) >= intervalMs;
}

/**
 * Calculate the next scheduled check time for an activity.
 * Returns an ISO string or a human-readable description.
 */
function getNextCheckTime(activity) {
  const FREQUENCY_MS = {
    '1m':    1 * 60 * 1000,
    '15m':   15 * 60 * 1000,
    '30m':   30 * 60 * 1000,
    '1h':    60 * 60 * 1000,
    '4h':    4 * 60 * 60 * 1000,
    'daily': 24 * 60 * 60 * 1000,
  };

  const FREQUENCY_LABELS = {
    '1m': 'Every minute (testing)',
    '15m': 'Every 15 minutes',
    '30m': 'Every 30 minutes',
    '1h': 'Every hour',
    '4h': 'Every 4 hours',
    'daily': 'Daily',
    'weekly': 'Weekly',
  };

  const freq = activity.check_frequency;
  const label = FREQUENCY_LABELS[freq] || freq;

  if (freq === 'weekly') {
    let scheduledDays = [];
    try { scheduledDays = JSON.parse(activity.check_days || '[]'); } catch { scheduledDays = []; }
    if (!scheduledDays.length) return { label, nextAt: null, nextIn: 'No days configured' };

    const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const now = new Date();
    const todayIdx = now.getDay();
    const normalizedDays = scheduledDays.map(d => String(d).toLowerCase().trim());

    // Already checked today?
    const today = dayNames[todayIdx];
    if (normalizedDays.includes(today)) {
      if (!activity.last_checked_at || new Date(activity.last_checked_at).toDateString() !== now.toDateString()) {
        return { label, nextAt: now.toISOString(), nextIn: 'Due now' };
      }
    }

    // Find next scheduled day
    for (let offset = 1; offset <= 7; offset++) {
      const checkDay = dayNames[(todayIdx + offset) % 7];
      if (normalizedDays.includes(checkDay)) {
        const nextDate = new Date(now);
        nextDate.setDate(nextDate.getDate() + offset);
        nextDate.setHours(0, 0, 0, 0);
        return { label: label + ' (' + scheduledDays.join(', ') + ')', nextAt: nextDate.toISOString(), nextIn: `in ${offset} day${offset > 1 ? 's' : ''}` };
      }
    }
    return { label, nextAt: null, nextIn: 'Unknown' };
  }

  // Time-based frequencies
  const intervalMs = FREQUENCY_MS[freq];
  if (!intervalMs) return { label, nextAt: null, nextIn: 'Unknown frequency' };

  if (!activity.last_checked_at) {
    return { label, nextAt: new Date().toISOString(), nextIn: 'Due now' };
  }

  const lastChecked = new Date(activity.last_checked_at).getTime();
  const nextAt = new Date(lastChecked + intervalMs);
  const now = Date.now();

  if (nextAt.getTime() <= now) {
    return { label, nextAt: nextAt.toISOString(), nextIn: 'Due now' };
  }

  const diffMs = nextAt.getTime() - now;
  const mins = Math.floor(diffMs / 60000);
  let nextIn;
  if (mins < 60) nextIn = `in ${mins}m`;
  else if (mins < 1440) nextIn = `in ${Math.floor(mins / 60)}h ${mins % 60}m`;
  else nextIn = `in ${Math.floor(mins / 1440)}d`;

  return { label, nextAt: nextAt.toISOString(), nextIn };
}

// =============================================================================
// Retention / cleanup
// =============================================================================

/**
 * Delete check runs older than `days`. Call periodically (e.g. daily).
 * Default retention: 90 days.
 */
function pruneOldCheckRuns(days = 90) {
  const result = getDb()
    .prepare(`DELETE FROM check_runs WHERE checked_at < datetime('now', '-' || ? || ' days')`)
    .run(days);
  return result.changes;
}

/**
 * Delete alert history older than `days`. Default: 180 days.
 */
function pruneOldAlerts(days = 180) {
  const result = getDb()
    .prepare(`DELETE FROM alert_history WHERE sent_at < datetime('now', '-' || ? || ' days')`)
    .run(days);
  return result.changes;
}

// =============================================================================
// Dashboard aggregates
// =============================================================================

function getDashboardSummary() {
  const d = getDb();

  const total = d.prepare('SELECT COUNT(*) AS count FROM monitored_activities WHERE is_active = 1').get();
  const byStatus = d.prepare(`
    SELECT ast.last_status, COUNT(*) AS count
    FROM activity_state ast
    JOIN monitored_activities ma ON ast.activity_monitor_id = ma.id
    WHERE ma.is_active = 1
    GROUP BY ast.last_status
  `).all();

  const expiredTokenClients = d.prepare(`
    SELECT COUNT(*) AS count FROM clients WHERE is_active = 1 AND token_expired = 1
  `).get();

  const lastCheck = d.prepare(`
    SELECT MAX(checked_at) AS last FROM check_runs
  `).get();

  const statusCounts = {};
  for (const row of byStatus) {
    statusCounts[row.last_status || 'NEVER_CHECKED'] = row.count;
  }

  return {
    totalMonitored: total.count,
    statusCounts,
    expiredTokenClients: expiredTokenClients.count,
    lastCheckAt: lastCheck.last || null,
    neverChecked: total.count - byStatus.reduce((s, r) => s + r.count, 0),
  };
}

function getAllActivityStatesForDashboard() {
  return getDb()
    .prepare(`
      SELECT
        ma.id AS monitor_id,
        ma.activity_id,
        ma.activity_name,
        ma.check_frequency,
        mp.url AS page_url,
        c.name AS client_name,
        c.tenant_id,
        c.token_expired,
        ast.last_status,
        ast.last_impact,
        ast.last_checked_at,
        ast.last_healthy_at,
        ast.first_broken_at,
        ast.consecutive_failures,
        ast.implementation,
        ast.last_missing_selectors
      FROM monitored_activities ma
      JOIN monitored_pages mp ON ma.page_id = mp.id
      JOIN clients c ON ma.client_id = c.id
      LEFT JOIN activity_state ast ON ast.activity_monitor_id = ma.id
      WHERE ma.is_active = 1
      ORDER BY
        CASE ast.last_status
          WHEN 'DELIVERED_BUT_SELECTORS_MISSING' THEN 0
          WHEN 'NOT_DELIVERED' THEN 1
          WHEN 'NAVIGATION_FAILED' THEN 2
          WHEN 'PARTIALLY_UNCHECKABLE' THEN 3
          WHEN 'DELIVERED_AND_HEALTHY' THEN 4
          WHEN 'NO_CODE' THEN 5
          ELSE 6
        END,
        ma.activity_name
    `)
    .all();
}

// =============================================================================
// Reports (interactive HTML reports)
// =============================================================================

/**
 * Save a report and its screenshots to disk. Returns the report_id slug.
 */
function saveReport({ monitorId, activityName, activityId, pageUrl, clientName,
                       status, impact, reason, implementation,
                       missingSelectors, unresolvedJs, selectorSuggestions,
                       screenshotCurrent, screenshotDefault, screenshotBaseline }) {
  const crypto = require('crypto');
  const fs = require('fs');

  const reportId = crypto.randomBytes(12).toString('hex'); // 24-char unique slug
  const screenshotDir = getScreenshotDir();
  if (!fs.existsSync(screenshotDir)) fs.mkdirSync(screenshotDir, { recursive: true });

  // Save screenshot files
  let currentPath = null, defaultPath = null, baselinePath = null;

  if (screenshotCurrent) {
    currentPath = path.join(screenshotDir, `report_${reportId}_current.png`);
    fs.writeFileSync(currentPath, screenshotCurrent);
  }
  if (screenshotDefault) {
    defaultPath = path.join(screenshotDir, `report_${reportId}_default.png`);
    fs.writeFileSync(defaultPath, screenshotDefault);
  }
  if (screenshotBaseline) {
    baselinePath = path.join(screenshotDir, `report_${reportId}_baseline.png`);
    fs.writeFileSync(baselinePath, screenshotBaseline);
  }

  getDb().prepare(`
    INSERT INTO reports
      (report_id, activity_monitor_id, activity_name, activity_id, page_url, client_name,
       status, impact, reason, implementation, missing_selectors, unresolved_js,
       selector_suggestions,
       screenshot_current_path, screenshot_default_path, screenshot_baseline_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    reportId, monitorId || null,
    activityName, activityId, pageUrl, clientName,
    status, impact, reason, implementation,
    missingSelectors ? JSON.stringify(missingSelectors) : null,
    unresolvedJs ? JSON.stringify(unresolvedJs) : null,
    selectorSuggestions ? JSON.stringify(selectorSuggestions) : null,
    currentPath, defaultPath, baselinePath
  );

  return reportId;
}

/**
 * Load a report by its public report_id slug.
 */
function getReport(reportId) {
  return getDb()
    .prepare('SELECT * FROM reports WHERE report_id = ?')
    .get(reportId);
}

// =============================================================================
// Conflict Detection — selector data for cross-activity analysis
// =============================================================================

function saveActivitySelectors(monitorId, selectorsJson, priority) {
  getDb()
    .prepare('UPDATE activity_state SET last_selectors_json = ?, last_priority = ? WHERE activity_monitor_id = ?')
    .run(
      typeof selectorsJson === 'string' ? selectorsJson : JSON.stringify(selectorsJson),
      priority != null ? priority : null,
      monitorId
    );
}

/**
 * Get all active monitored activities with their stored selectors, grouped by URL.
 */
function getActivitiesForConflictAnalysis() {
  return getDb().prepare(`
    SELECT
      ma.id, ma.activity_id, ma.activity_name, ma.activity_type,
      mp.url AS page_url,
      ma.client_id, c.name AS client_name,
      ast.last_status, ast.last_selectors_json, ast.implementation,
      ast.last_priority
    FROM monitored_activities ma
    JOIN monitored_pages mp ON ma.page_id = mp.id
    JOIN clients c ON ma.client_id = c.id
    LEFT JOIN activity_state ast ON ast.activity_monitor_id = ma.id
    WHERE ma.is_active = 1
      AND ast.last_selectors_json IS NOT NULL
    ORDER BY mp.url, ma.activity_name
  `).all();
}

/**
 * Store all activities observed on a page during a check.
 * Uses UPSERT to update last_seen_at on repeat observations.
 */
function savePageDeliveredActivities(pageId, clientId, deliveredActivities) {
  const stmt = getDb().prepare(`
    INSERT INTO page_delivered_activities (page_id, client_id, activity_id, activity_name, last_seen_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(page_id, activity_id)
    DO UPDATE SET activity_name = excluded.activity_name, last_seen_at = datetime('now')
  `);
  for (const act of deliveredActivities) {
    stmt.run(pageId, clientId, String(act.activityId), act.activityName || 'Unknown');
  }
}

/**
 * Get activities that were observed on monitored pages but are NOT in the
 * monitored_activities table. These are the "unmonitored" activities that
 * fire on the same pages as our monitored ones — potential conflict sources.
 */
function getUnmonitoredActivitiesForScan(clientId) {
  return getDb().prepare(`
    SELECT DISTINCT
      pda.activity_id,
      pda.activity_name,
      pda.client_id,
      mp.url AS page_url,
      mp.id AS page_id
    FROM page_delivered_activities pda
    JOIN monitored_pages mp ON pda.page_id = mp.id
    WHERE pda.client_id = ?
      AND pda.activity_id NOT IN (
        SELECT ma.activity_id FROM monitored_activities ma
        WHERE ma.client_id = ? AND ma.is_active = 1
      )
    ORDER BY mp.url, pda.activity_name
  `).all(clientId, clientId);
}

/**
 * Get all monitored pages for a client.
 */
function getMonitoredPagesForClient(clientId) {
  return getDb().prepare(`
    SELECT * FROM monitored_pages WHERE client_id = ? AND is_active = 1
  `).all(clientId);
}

// =============================================================================
// Export
// =============================================================================

module.exports = {
  init,
  close,
  getDb,

  // Config
  getConfig,
  setConfig,

  // Passphrase
  isPassphraseConfigured,
  configurePassphrase,
  unlockWithPassphrase,

  // Clients
  createClient,
  getClient,
  getAllClients,
  getActiveClients,
  updateClientToken,
  updateClientOAuth,
  setClientManualAuth,
  markTokenExpired,
  deleteClient,
  isTokenExpired,

  // Pages
  addMonitoredPage,
  getMonitoredPages,
  deleteMonitoredPage,

  // Activities
  VALID_FREQUENCIES,
  addMonitoredActivity,
  getMonitoredActivity,
  getMonitoredActivitiesForClient,
  getAllActiveMonitoredActivities,
  updateMonitoredActivity,
  deleteMonitoredActivity,

  // State
  getActivityState,
  updateActivityState,
  saveBaselineScreenshot,
  loadBaselineScreenshot,

  // Check runs
  recordCheckRun,
  getCheckHistory,
  getLatestCheckRun,

  // Alerts
  recordAlert,
  wasAlertSentToday,
  getAlertHistory,
  getRecentReports,
  getLatestReportPerActivity,

  // Scheduler
  isDueForCheck,
  getNextCheckTime,

  // Maintenance
  pruneOldCheckRuns,
  pruneOldAlerts,

  // Dashboard
  getDashboardSummary,
  getAllActivityStatesForDashboard,

  // Reports
  saveReport,
  getReport,

  // Conflict detection
  saveActivitySelectors,
  getActivitiesForConflictAnalysis,
  savePageDeliveredActivities,
  getUnmonitoredActivitiesForScan,
  getMonitoredPagesForClient,
};
