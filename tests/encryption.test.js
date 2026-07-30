/**
 * tests/encryption.test.js
 *
 * Tests for the passphrase-based encryption module.
 * Run: node tests/encryption.test.js
 */

'use strict';

const encryption = require('../encryption');

let passed = 0;
let failed = 0;

function assert(cond, label, detail) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label); if (detail) console.log('    ' + detail); }
}

function describe(name, fn) { console.log('\n' + name); fn(); }

// Clean state before each group
function reset() { encryption.lock(); }

describe('setupPassphrase', () => {
  reset();
  const { salt, checkHash } = encryption.setupPassphrase('mySecret123');

  assert(typeof salt === 'string' && salt.length === 64, 'salt is a 64-char hex string');
  assert(typeof checkHash === 'string' && checkHash.length === 64, 'checkHash is a 64-char hex string');
  assert(encryption.isUnlocked(), 'vault is unlocked after setup');
  assert(salt !== checkHash, 'salt and checkHash are different');
});

describe('setupPassphrase — rejects short passphrases', () => {
  reset();
  let threw = false;
  try { encryption.setupPassphrase('ab'); } catch { threw = true; }
  assert(threw, 'throws for passphrase < 4 chars');
});

describe('encrypt / decrypt round-trip', () => {
  reset();
  encryption.setupPassphrase('testPhrase');

  const original = 'my-super-secret-api-key-abc123';
  const encrypted = encryption.encrypt(original);

  assert(typeof encrypted === 'string', 'encrypt returns a string');
  assert(encrypted !== original, 'encrypted text differs from plaintext');
  assert(encrypted.split(':').length === 3, 'format is iv:authTag:ciphertext');

  const decrypted = encryption.decrypt(encrypted);
  assert(decrypted === original, 'decrypt recovers the original plaintext');
});

describe('encrypt / decrypt — handles edge cases', () => {
  reset();
  encryption.setupPassphrase('edgeTest');

  assert(encryption.encrypt(null) === null, 'encrypt(null) returns null');
  assert(encryption.decrypt(null) === null, 'decrypt(null) returns null');
  assert(encryption.encrypt('') === '', 'encrypt("") returns ""');
  assert(encryption.decrypt('') === '', 'decrypt("") returns ""');

  const unicode = 'héllo wörld 日本語 🎉';
  const enc = encryption.encrypt(unicode);
  assert(encryption.decrypt(enc) === unicode, 'round-trips unicode and emoji');

  const long = 'x'.repeat(10000);
  const encLong = encryption.encrypt(long);
  assert(encryption.decrypt(encLong) === long, 'round-trips 10KB strings');
});

describe('different plaintexts produce different ciphertexts', () => {
  reset();
  encryption.setupPassphrase('diffTest');

  const enc1 = encryption.encrypt('secret-a');
  const enc2 = encryption.encrypt('secret-b');
  assert(enc1 !== enc2, 'different inputs produce different outputs');
});

describe('same plaintext produces different ciphertexts (random IV)', () => {
  reset();
  encryption.setupPassphrase('ivTest');

  const enc1 = encryption.encrypt('same-input');
  const enc2 = encryption.encrypt('same-input');
  assert(enc1 !== enc2, 'same input encrypted twice produces different ciphertexts (random IV)');

  assert(encryption.decrypt(enc1) === encryption.decrypt(enc2),
    'both decrypt to the same plaintext');
});

describe('unlock — correct passphrase', () => {
  reset();
  const { salt, checkHash } = encryption.setupPassphrase('correctPhrase');
  encryption.lock();

  assert(!encryption.isUnlocked(), 'vault is locked after lock()');

  const result = encryption.unlock('correctPhrase', salt, checkHash);
  assert(result === true, 'unlock returns true for correct passphrase');
  assert(encryption.isUnlocked(), 'vault is unlocked');
});

describe('unlock — wrong passphrase', () => {
  reset();
  const { salt, checkHash } = encryption.setupPassphrase('rightPhrase');
  encryption.lock();

  const result = encryption.unlock('wrongPhrase', salt, checkHash);
  assert(result === false, 'unlock returns false for wrong passphrase');
  assert(!encryption.isUnlocked(), 'vault stays locked');
});

describe('encrypt/decrypt throw when locked', () => {
  reset();
  let encThrew = false;
  let decThrew = false;
  try { encryption.encrypt('test'); } catch { encThrew = true; }
  try { encryption.decrypt('aa:bb:cc'); } catch { decThrew = true; }
  assert(encThrew, 'encrypt throws when vault is locked');
  assert(decThrew, 'decrypt throws when vault is locked');
});

describe('decrypt with wrong passphrase fails', () => {
  reset();
  const { salt: salt1 } = encryption.setupPassphrase('phrase-A');
  const encrypted = encryption.encrypt('sensitive data');
  encryption.lock();

  // Unlock with a different passphrase (simulating the wrong one)
  // We need a different salt+hash for phrase-B — but here we're testing
  // that the SAME encrypted string can't be decrypted with a different key.
  const { salt: salt2, checkHash: hash2 } = encryption.setupPassphrase('phrase-B');

  let threw = false;
  try {
    encryption.decrypt(encrypted);
  } catch (e) {
    threw = true;
    // Should fail with an auth tag mismatch or similar
  }
  assert(threw, 'decrypting with wrong passphrase throws (auth tag mismatch)');
});

describe('lock clears the key', () => {
  reset();
  encryption.setupPassphrase('lockTest');
  assert(encryption.isUnlocked(), 'unlocked before lock');
  encryption.lock();
  assert(!encryption.isUnlocked(), 'locked after lock');
});

// Cleanup
encryption.lock();

console.log('\n' + '='.repeat(50));
console.log(`Results: ${passed} passed, ${failed} failed`);
console.log('='.repeat(50));
process.exit(failed === 0 ? 0 : 1);
