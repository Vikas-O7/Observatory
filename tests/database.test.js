/**
 * tests/database.test.js
 *
 * Integration tests for the database module. Requires `better-sqlite3` to be
 * installed. If it's missing, the test prints a skip message and exits 0
 * (so CI doesn't fail on environments where SQLite isn't available yet).
 *
 * Uses an in-memory SQLite database (:memory:) so no cleanup is needed.
 *
 * Run: node tests/database.test.js
 */

'use strict';

// Guard: skip if better-sqlite3 is not installed.
try {
  require('better-sqlite3');
} catch {
  console.log('better-sqlite3 not installed — skipping database integration tests.');
  console.log('Install with: npm install better-sqlite3');
  console.log('\n==================================================');
  console.log('Results: 0 passed, 0 failed (SKIPPED)');
  console.log('==================================================');
  process.exit(0);
}

const db = require('../database');
const encryption = require('../encryption');

let passed = 0;
let failed = 0;

function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label); if (detail) console.log('    ' + detail); }
}

function describe(name, fn) { console.log('\n' + name); fn(); }

// ---------------------------------------------------------------------------
// Setup: in-memory database + passphrase
// ---------------------------------------------------------------------------

db.init(':memory:');
db.configurePassphrase('test-passphrase-2024');

// ---------------------------------------------------------------------------
// App Config
// ---------------------------------------------------------------------------

describe('app_config', () => {
  assert(db.isPassphraseConfigured(), 'passphrase is configured after setup');
  assert(db.getConfig('encryption_salt') !== null, 'salt is stored');
  assert(db.getConfig('encryption_check_hash') !== null, 'check hash is stored');

  db.setConfig('custom_key', 'custom_value');
  assert(db.getConfig('custom_key') === 'custom_value', 'setConfig / getConfig round-trip');

  assert(db.getConfig('nonexistent') === null, 'getConfig returns null for missing keys');
});

// ---------------------------------------------------------------------------
// Passphrase unlock
// ---------------------------------------------------------------------------

describe('passphrase unlock flow', () => {
  // Lock, then unlock with correct passphrase
  encryption.lock();
  assert(!encryption.isUnlocked(), 'locked after encryption.lock()');

  const result = db.unlockWithPassphrase('test-passphrase-2024');
  assert(result === true, 'unlockWithPassphrase returns true for correct passphrase');
  assert(encryption.isUnlocked(), 'vault is unlocked');

  // Try wrong passphrase
  encryption.lock();
  const wrong = db.unlockWithPassphrase('wrong-passphrase');
  assert(wrong === false, 'unlockWithPassphrase returns false for wrong passphrase');
  assert(!encryption.isUnlocked(), 'vault stays locked after wrong passphrase');

  // Re-unlock for remaining tests
  db.unlockWithPassphrase('test-passphrase-2024');
});

// ---------------------------------------------------------------------------
// Clients CRUD
// ---------------------------------------------------------------------------

let clientId;

describe('clients — create and read', () => {
  clientId = db.createClient({
    name: 'Test Client',
    tenantId: 'test-tenant',
    apiKey: 'my-api-key-123',
    bearerToken: 'my-bearer-token-456',
  });

  assert(typeof clientId === 'number' || typeof clientId === 'bigint', 'createClient returns an id');

  const client = db.getClient(Number(clientId));
  assert(client !== null, 'getClient finds the created client');
  assert(client.name === 'Test Client', 'name is correct');
  assert(client.tenant_id === 'test-tenant', 'tenant_id is correct');
  assert(client.apiKey === 'my-api-key-123', 'apiKey is decrypted correctly');
  assert(client.bearerToken === 'my-bearer-token-456', 'bearerToken is decrypted correctly');
  assert(client._encrypted === false, 'client is decrypted');
  assert(client.token_expired === 0, 'token is not expired on creation');
});

describe('clients — credentials are actually encrypted in DB', () => {
  const rawRow = db.getDb()
    .prepare('SELECT api_key_encrypted, bearer_token_encrypted FROM clients WHERE id = ?')
    .get(Number(clientId));

  assert(rawRow.api_key_encrypted !== 'my-api-key-123', 'API key is NOT stored as plaintext');
  assert(rawRow.bearer_token_encrypted !== 'my-bearer-token-456', 'Bearer token is NOT stored as plaintext');
  assert(rawRow.api_key_encrypted.includes(':'), 'encrypted format has iv:tag:ciphertext');
});

describe('clients — token update', () => {
  db.updateClientToken(Number(clientId), 'new-bearer-token-789');
  const client = db.getClient(Number(clientId));
  assert(client.bearerToken === 'new-bearer-token-789', 'bearer token updated');
  assert(client.token_expired === 0, 'token_expired reset to 0 on update');
});

describe('clients — mark token expired', () => {
  db.markTokenExpired(Number(clientId));
  const client = db.getClient(Number(clientId));
  assert(client.token_expired === 1, 'token marked as expired');
});

describe('clients — isTokenExpired', () => {
  // Reset token to non-expired
  db.updateClientToken(Number(clientId), 'fresh-token');
  const fresh = db.getClient(Number(clientId));
  assert(!db.isTokenExpired(fresh), 'freshly updated token is not expired');

  // Manually set token_updated_at to 24 hours ago
  const oldTime = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  db.getDb()
    .prepare('UPDATE clients SET token_updated_at = ? WHERE id = ?')
    .run(oldTime, Number(clientId));

  const stale = db.getClient(Number(clientId));
  assert(db.isTokenExpired(stale), 'token older than 23 hours is expired');
});

describe('clients — list', () => {
  // Reset token for remaining tests
  db.updateClientToken(Number(clientId), 'valid-token');

  const all = db.getAllClients();
  assert(all.length >= 1, 'getAllClients returns at least one');

  const active = db.getActiveClients();
  assert(active.length >= 1, 'getActiveClients returns at least one');
});

// ---------------------------------------------------------------------------
// Monitored Pages
// ---------------------------------------------------------------------------

let pageId;

describe('monitored pages', () => {
  pageId = db.addMonitoredPage(Number(clientId), 'https://example.com/page1');
  assert(typeof pageId === 'number' || typeof pageId === 'bigint', 'addMonitoredPage returns id');

  // Duplicate insert returns existing id
  const dupeId = db.addMonitoredPage(Number(clientId), 'https://example.com/page1');
  assert(Number(dupeId) === Number(pageId), 'duplicate URL returns existing page id');

  const pages = db.getMonitoredPages(Number(clientId));
  assert(pages.length === 1, 'one page for this client');
  assert(pages[0].url === 'https://example.com/page1', 'URL is correct');
});

// ---------------------------------------------------------------------------
// Monitored Activities
// ---------------------------------------------------------------------------

let monitorId;

describe('monitored activities — create', () => {
  monitorId = db.addMonitoredActivity({
    pageId: Number(pageId),
    clientId: Number(clientId),
    activityId: '1764902',
    activityName: 'Ohlan: Validation Activity',
    activityType: 'ab',
    checkFrequency: '1h',
    alertRecipients: 'team@example.com',
  });

  assert(typeof monitorId === 'number' || typeof monitorId === 'bigint', 'returns monitor id');

  const activity = db.getMonitoredActivity(Number(monitorId));
  assert(activity.activity_id === '1764902', 'activity_id stored');
  assert(activity.check_frequency === '1h', 'frequency stored');
  assert(activity.alert_recipients === 'team@example.com', 'recipients stored');
});

describe('monitored activities — weekly frequency with days', () => {
  const weeklyId = db.addMonitoredActivity({
    pageId: Number(pageId),
    clientId: Number(clientId),
    activityId: '9999',
    activityName: 'Weekly Check Activity',
    checkFrequency: 'weekly',
    checkDays: ['monday', 'wednesday', 'friday'],
  });

  const activity = db.getMonitoredActivity(Number(weeklyId));
  assert(activity.check_frequency === 'weekly', 'weekly frequency stored');
  assert(
    JSON.parse(activity.check_days).length === 3,
    'check_days stored as JSON array with 3 entries'
  );
});

describe('monitored activities — invalid frequency rejected', () => {
  let threw = false;
  try {
    db.addMonitoredActivity({
      pageId: Number(pageId),
      clientId: Number(clientId),
      activityId: 'bad',
      activityName: 'Bad',
      checkFrequency: 'every_second',
    });
  } catch { threw = true; }
  assert(threw, 'rejects invalid frequency');
});

describe('monitored activities — update', () => {
  db.updateMonitoredActivity(Number(monitorId), {
    check_frequency: '4h',
    alert_recipients: 'new@example.com',
  });
  const updated = db.getMonitoredActivity(Number(monitorId));
  assert(updated.check_frequency === '4h', 'frequency updated');
  assert(updated.alert_recipients === 'new@example.com', 'recipients updated');
});

describe('monitored activities — list for client', () => {
  const list = db.getMonitoredActivitiesForClient(Number(clientId));
  assert(list.length >= 1, 'returns activities for client');
  assert(list[0].page_url === 'https://example.com/page1', 'joins page URL');
});

// ---------------------------------------------------------------------------
// Activity State + Check Runs
// ---------------------------------------------------------------------------

describe('activity state — initial', () => {
  const state = db.getActivityState(Number(monitorId));
  assert(state !== null, 'state row exists (created by addMonitoredActivity)');
  assert(state.last_status === null, 'initial status is null');
  assert(state.consecutive_failures === 0, 'initial consecutive_failures is 0');
});

describe('activity state — update on healthy check', () => {
  const result = db.updateActivityState(Number(monitorId), {
    status: 'DELIVERED_AND_HEALTHY',
    impact: 'No Issues',
    implementation: 'at.js',
    missingSelectors: { CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [] },
  });

  assert(result.currentStatus === 'DELIVERED_AND_HEALTHY', 'currentStatus is healthy');
  assert(result.transitioned === true, 'first check is always a transition');
  assert(result.consecutiveFailures === 0, 'no failures');
  assert(result.consecutiveSuccesses === 1, 'one success');
  assert(result.firstBrokenAt === null, 'not broken');
});

describe('activity state — update on broken check', () => {
  const result = db.updateActivityState(Number(monitorId), {
    status: 'DELIVERED_BUT_SELECTORS_MISSING',
    impact: 'Critical Impact',
    implementation: 'at.js',
    missingSelectors: { CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] },
  });

  assert(result.currentStatus === 'DELIVERED_BUT_SELECTORS_MISSING', 'status is broken');
  assert(result.transitioned === true, 'healthy → broken is a transition');
  assert(result.consecutiveFailures === 1, 'one failure');
  assert(result.consecutiveSuccesses === 0, 'successes reset');
  assert(result.firstBrokenAt !== null, 'first_broken_at is set');
});

describe('activity state — second consecutive failure', () => {
  const result = db.updateActivityState(Number(monitorId), {
    status: 'DELIVERED_BUT_SELECTORS_MISSING',
    impact: 'Critical Impact',
    implementation: 'at.js',
    missingSelectors: { CSS_Selectors: ['.hero'], IDs_Selectors: [], JavaScript_Selectors: [] },
  });

  assert(result.consecutiveFailures === 2, 'two consecutive failures');
  assert(result.transitioned === false, 'broken → broken is NOT a transition');
});

describe('activity state — recovery', () => {
  const result = db.updateActivityState(Number(monitorId), {
    status: 'DELIVERED_AND_HEALTHY',
    impact: 'No Issues',
    implementation: 'at.js',
    missingSelectors: { CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [] },
  });

  assert(result.transitioned === true, 'broken → healthy IS a transition');
  assert(result.consecutiveFailures === 0, 'failures reset');
  assert(result.consecutiveSuccesses === 1, 'one success');
  assert(result.firstBrokenAt === null, 'first_broken_at cleared on recovery');
});

describe('activity state — NOT_DELIVERED does not change counters', () => {
  // First set to healthy
  db.updateActivityState(Number(monitorId), {
    status: 'DELIVERED_AND_HEALTHY',
    impact: 'No Issues',
  });

  // Then NOT_DELIVERED
  const result = db.updateActivityState(Number(monitorId), {
    status: 'NOT_DELIVERED',
    impact: 'Advisory',
  });

  assert(result.consecutiveFailures === 0, 'NOT_DELIVERED does not increment failures');
  assert(result.consecutiveSuccesses === 1, 'NOT_DELIVERED does not reset successes');
});

// ---------------------------------------------------------------------------
// Check Runs
// ---------------------------------------------------------------------------

describe('check runs — record and retrieve', () => {
  const runId = db.recordCheckRun(Number(monitorId), {
    status: 'DELIVERED_BUT_SELECTORS_MISSING',
    impact: 'Critical Impact',
    alertable: true,
    reason: '3 selectors missing',
    implementation: 'at.js',
    missingSelectors: { CSS_Selectors: ['.hero', '.cta'], IDs_Selectors: [], JavaScript_Selectors: [] },
    navigation: { ok: true, attempts: 1 },
    durationMs: 8500,
    crossOriginIframeCount: 2,
  });

  assert(typeof runId === 'number' || typeof runId === 'bigint', 'returns run id');

  const history = db.getCheckHistory(Number(monitorId));
  assert(history.length >= 1, 'check history has at least one entry');
  assert(history[0].status === 'DELIVERED_BUT_SELECTORS_MISSING', 'status stored');
  assert(history[0].duration_ms === 8500, 'duration stored');

  const latest = db.getLatestCheckRun(Number(monitorId));
  assert(latest.status === 'DELIVERED_BUT_SELECTORS_MISSING', 'latest check is correct');
});

// ---------------------------------------------------------------------------
// Alert History
// ---------------------------------------------------------------------------

describe('alert history — record and dedup', () => {
  const dedupKey = `${monitorId}:DELIVERED_BUT_SELECTORS_MISSING:${new Date().toDateString()}`;

  db.recordAlert(Number(monitorId), {
    recipients: 'team@example.com',
    status: 'DELIVERED_BUT_SELECTORS_MISSING',
    impact: 'Critical Impact',
    subject: 'Activity broken',
    dedupKey,
  });

  assert(db.wasAlertSentToday(dedupKey), 'alert dedup detects same-day alert');
  assert(!db.wasAlertSentToday('nonexistent-key'), 'dedup returns false for unknown key');

  const alerts = db.getAlertHistory(Number(monitorId));
  assert(alerts.length === 1, 'one alert in history');
  assert(alerts[0].recipients === 'team@example.com', 'recipients stored');
});

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

describe('dashboard summary', () => {
  const summary = db.getDashboardSummary();
  assert(typeof summary.totalMonitored === 'number', 'totalMonitored is a number');
  assert(typeof summary.statusCounts === 'object', 'statusCounts is an object');
  assert(summary.lastCheckAt !== null, 'lastCheckAt is not null after a check run');
});

describe('dashboard — all activity states', () => {
  const states = db.getAllActivityStatesForDashboard();
  assert(Array.isArray(states) && states.length >= 1, 'returns activity states');
  assert(states[0].client_name === 'Test Client', 'joins client name');
  assert(states[0].page_url === 'https://example.com/page1', 'joins page URL');
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

db.close();
encryption.lock();

console.log('\n' + '='.repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(50));
process.exit(failed === 0 ? 0 : 1);
