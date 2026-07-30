/**
 * tokenManager.js
 *
 * Manages Adobe IMS OAuth server-to-server access tokens for Observatory.
 *
 * Two auth modes per client:
 *   - "manual"  — user pastes a bearer token every 24 hours (legacy flow)
 *   - "oauth"   — tool auto-refreshes tokens using client_credentials grant
 *
 * For OAuth mode, tokens are:
 *   - Cached in memory per clientId (never stored unencrypted on disk)
 *   - Proactively refreshed when < REFRESH_BUFFER_SEC from expiry
 *   - Retried once on failure before falling back to cached token
 *
 * Adobe IMS endpoint:
 *   POST https://ims-na1.adobelogin.com/ims/token/v3
 *   Content-Type: application/x-www-form-urlencoded
 *   Body: grant_type=client_credentials&client_id=X&client_secret=Y&scope=Z
 *   Response: { access_token, token_type: "bearer", expires_in: 86399 }
 *
 * No refresh token needed — just request a new access token each time.
 */

'use strict';

// node-fetch v3 is ESM-only — use dynamic import, same as email.js and scheduler.js
const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));

// --- Configuration -----------------------------------------------------------

const IMS_TOKEN_URL = 'https://ims-na1.adobelogin.com/ims/token/v3';

// Refresh when token has less than this many seconds remaining.
// 1 hour buffer ensures we never hit the API with an expired token.
const REFRESH_BUFFER_SEC = 3600;

// Retry once if the IMS call fails (network blip).
const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 3000;

// --- In-memory token cache ---------------------------------------------------

// Map<clientId, { accessToken, expiresAt: Date, obtainedAt: Date }>
const _cache = new Map();

// --- Public API --------------------------------------------------------------

/**
 * Get a valid bearer token for a client. Handles both auth modes.
 *
 * @param {object} client — decrypted client row from database
 * @param {object} db — database module (for updating stored token)
 * @returns {Promise<{ token: string, source: 'oauth'|'manual'|'cached', expiresIn?: number }>}
 */
async function getToken(client, db) {
  // Manual mode — just return the stored bearer token as-is
  if (client.auth_method !== 'oauth') {
    return {
      token: client.bearerToken,
      source: 'manual',
    };
  }

  // OAuth mode — check cache first
  const cached = _cache.get(client.id);
  const now = new Date();

  if (cached && cached.expiresAt > now) {
    const remainingSec = Math.floor((cached.expiresAt - now) / 1000);

    // If still fresh (more than buffer remaining), use cached token
    if (remainingSec > REFRESH_BUFFER_SEC) {
      return {
        token: cached.accessToken,
        source: 'cached',
        expiresIn: remainingSec,
      };
    }

    // Token is getting stale — try to refresh, but fall back to cached if IMS fails
    try {
      return await refreshToken(client, db);
    } catch (err) {
      console.warn(
        `[tokenManager] Refresh failed for "${client.name}" — using cached token (${remainingSec}s remaining): ${err.message}`
      );
      return {
        token: cached.accessToken,
        source: 'cached',
        expiresIn: remainingSec,
      };
    }
  }

  // No valid cached token — must refresh
  return await refreshToken(client, db);
}

/**
 * Request a new access token from Adobe IMS.
 *
 * @param {object} client — must have oauthClientId, oauthClientSecret, oauthScopes
 * @param {object} db — database module
 * @returns {Promise<{ token: string, source: 'oauth', expiresIn: number }>}
 */
async function refreshToken(client, db) {
  if (!client.oauthClientId || !client.oauthClientSecret) {
    throw new Error('OAuth credentials not configured for this client.');
  }

  const scopes = client.oauthScopes || 'openid,AdobeID,read_organizations';

  let lastError = null;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const body = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: client.oauthClientId,
        client_secret: client.oauthClientSecret,
        scope: scopes,
      });

      const response = await fetch(IMS_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        timeout: 15000,
      });

      if (!response.ok) {
        const errorBody = await response.text();
        throw new Error(`IMS returned ${response.status}: ${errorBody}`);
      }

      const data = await response.json();

      if (!data.access_token) {
        throw new Error('IMS response missing access_token field.');
      }

      const expiresInSec = data.expires_in || 86399;
      const now = new Date();
      const expiresAt = new Date(now.getTime() + expiresInSec * 1000);

      // Cache in memory
      _cache.set(client.id, {
        accessToken: data.access_token,
        expiresAt,
        obtainedAt: now,
      });

      // Update the stored bearer token in the database so the scheduler
      // and ad-hoc validator use the fresh token automatically.
      try {
        db.updateClientToken(client.id, data.access_token);
      } catch (dbErr) {
        console.error(`[tokenManager] Failed to persist token to DB:`, dbErr.message);
      }

      console.log(
        `[tokenManager] Token refreshed for "${client.name}" — expires in ${Math.floor(expiresInSec / 3600)}h ${Math.floor((expiresInSec % 3600) / 60)}m`
      );

      return {
        token: data.access_token,
        source: 'oauth',
        expiresIn: expiresInSec,
      };
    } catch (err) {
      lastError = err;
      if (attempt < MAX_RETRIES) {
        console.warn(
          `[tokenManager] IMS attempt ${attempt} failed for "${client.name}": ${err.message} — retrying in ${RETRY_DELAY_MS}ms`
        );
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }
  }

  throw new Error(`Token refresh failed after ${MAX_RETRIES} attempts: ${lastError.message}`);
}

/**
 * Get the status of a client's token (for UI display).
 */
function getTokenStatus(clientId) {
  const cached = _cache.get(clientId);
  if (!cached) return { status: 'no_cache', message: 'No token in cache.' };

  const now = new Date();
  const remainingSec = Math.floor((cached.expiresAt - now) / 1000);

  if (remainingSec <= 0) {
    return { status: 'expired', message: 'Cached token has expired.', remainingSec: 0 };
  }

  const hours = Math.floor(remainingSec / 3600);
  const mins = Math.floor((remainingSec % 3600) / 60);

  return {
    status: remainingSec > REFRESH_BUFFER_SEC ? 'fresh' : 'stale',
    message: `Token valid for ${hours}h ${mins}m`,
    remainingSec,
    obtainedAt: cached.obtainedAt.toISOString(),
    expiresAt: cached.expiresAt.toISOString(),
  };
}

/**
 * Clear the cached token for a client (e.g., when credentials change).
 */
function clearCache(clientId) {
  _cache.delete(clientId);
}

/**
 * Clear all cached tokens.
 */
function clearAllCaches() {
  _cache.clear();
}

module.exports = {
  getToken,
  refreshToken,
  getTokenStatus,
  clearCache,
  clearAllCaches,
};
