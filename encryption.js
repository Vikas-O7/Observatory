/**
 * encryption.js
 *
 * Passphrase-based encryption for storing credentials in SQLite.
 * Uses AES-256-GCM with a key derived from the user's passphrase via PBKDF2.
 *
 * Flow:
 *   1. On first run, user sets a passphrase. We store a PBKDF2-derived
 *      "check hash" (not the key itself) so we can verify the passphrase
 *      on subsequent startups without storing anything reversible.
 *   2. On each startup, user enters the passphrase. We verify it against
 *      the stored check hash. If it matches, we derive the encryption key
 *      and hold it in memory for the lifetime of the process.
 *   3. Credentials are encrypted before writing to SQLite and decrypted
 *      after reading.
 *
 * The encryption key never touches disk. If the process restarts, the user
 * must re-enter the passphrase — this is the security tradeoff for Option A.
 *
 * Zero external dependencies — uses Node's built-in `crypto` module.
 */

'use strict';

const crypto = require('crypto');

// --- Constants ---------------------------------------------------------------

const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32;          // 256 bits
const IV_LENGTH = 16;           // 128 bits
const AUTH_TAG_LENGTH = 16;     // 128 bits
const SALT_LENGTH = 32;         // 256 bits
const PBKDF2_ITERATIONS = 100000;
const PBKDF2_DIGEST = 'sha512';

// Separate salt for the check-hash so compromising the check doesn't
// compromise the encryption key derivation.
const CHECK_HASH_CONTEXT = 'observatory:passphrase-check';
const ENCRYPTION_CONTEXT = 'observatory:encryption-key';

// --- In-memory state ---------------------------------------------------------

let _derivedKey = null;   // Buffer, held in memory after unlock
let _isUnlocked = false;

// --- Public API --------------------------------------------------------------

/**
 * Generate a random salt for first-time setup. Store this in `app_config`.
 */
function generateSalt() {
  return crypto.randomBytes(SALT_LENGTH).toString('hex');
}

/**
 * Derive a "check hash" from a passphrase + salt. This is stored in the DB
 * so we can verify the passphrase on future startups without storing the
 * actual encryption key.
 *
 * The check hash uses a DIFFERENT derivation context than the encryption key,
 * so even if the check hash is leaked, the encryption key cannot be derived
 * from it.
 */
function deriveCheckHash(passphrase, salt) {
  const saltBuffer = Buffer.from(salt + CHECK_HASH_CONTEXT, 'utf8');
  return crypto
    .pbkdf2Sync(passphrase, saltBuffer, PBKDF2_ITERATIONS, KEY_LENGTH, PBKDF2_DIGEST)
    .toString('hex');
}

/**
 * Derive the encryption key from a passphrase + salt. The key is NOT stored —
 * it's held in memory only.
 */
function deriveEncryptionKey(passphrase, salt) {
  const saltBuffer = Buffer.from(salt + ENCRYPTION_CONTEXT, 'utf8');
  return crypto.pbkdf2Sync(passphrase, saltBuffer, PBKDF2_ITERATIONS, KEY_LENGTH, PBKDF2_DIGEST);
}

/**
 * First-time setup: set the passphrase. Returns the salt and check hash
 * to be stored in `app_config`.
 */
function setupPassphrase(passphrase) {
  if (!passphrase || passphrase.length < 4) {
    throw new Error('Passphrase must be at least 4 characters.');
  }
  const salt = generateSalt();
  const checkHash = deriveCheckHash(passphrase, salt);

  // Also unlock immediately — user just set the passphrase, no need to ask again.
  _derivedKey = deriveEncryptionKey(passphrase, salt);
  _isUnlocked = true;

  return { salt, checkHash };
}

/**
 * On startup: verify the passphrase against the stored salt + check hash.
 * If it matches, derive the encryption key and hold it in memory.
 *
 * Returns true if unlocked successfully, false if the passphrase is wrong.
 */
function unlock(passphrase, salt, storedCheckHash) {
  const computedHash = deriveCheckHash(passphrase, salt);
  if (computedHash !== storedCheckHash) {
    return false;
  }
  _derivedKey = deriveEncryptionKey(passphrase, salt);
  _isUnlocked = true;
  return true;
}

/**
 * Lock the vault — clear the in-memory key. Used on shutdown or manual lock.
 */
function lock() {
  if (_derivedKey) {
    // Overwrite the buffer before releasing it.
    _derivedKey.fill(0);
  }
  _derivedKey = null;
  _isUnlocked = false;
}

/**
 * Is the vault currently unlocked (key in memory)?
 */
function isUnlocked() {
  return _isUnlocked;
}

/**
 * Encrypt a plaintext string. Returns a string in the format:
 *   iv:authTag:ciphertext   (all hex-encoded)
 *
 * Throws if the vault is locked.
 */
function encrypt(plaintext) {
  if (!_isUnlocked || !_derivedKey) {
    throw new Error('Vault is locked — call unlock() first.');
  }
  if (plaintext == null) return null;
  const text = String(plaintext);
  if (text === '') return '';

  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, _derivedKey, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });

  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');

  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

/**
 * Decrypt a string produced by encrypt(). Returns the original plaintext.
 *
 * Throws if the vault is locked or the ciphertext is tampered.
 */
function decrypt(encryptedString) {
  if (!_isUnlocked || !_derivedKey) {
    throw new Error('Vault is locked — call unlock() first.');
  }
  if (encryptedString == null) return null;
  if (encryptedString === '') return '';

  const parts = encryptedString.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted string format.');
  }

  const [ivHex, authTagHex, ciphertext] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');

  const decipher = crypto.createDecipheriv(ALGORITHM, _derivedKey, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);

  let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

module.exports = {
  generateSalt,
  deriveCheckHash,
  setupPassphrase,
  unlock,
  lock,
  isUnlocked,
  encrypt,
  decrypt,
};
