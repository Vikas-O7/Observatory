/**
 * emailSender.js
 *
 * Shared email transport that supports two backends:
 *
 *   1. SMTP (Gmail, Outlook, any SMTP server) — set EMAIL_METHOD=smtp
 *   2. SendGrid API — set EMAIL_METHOD=sendgrid (or just set SENDGRID_API_KEY)
 *
 * Both email.js (ad-hoc alerts) and scheduler.js (automated alerts) use this
 * module so the transport logic lives in one place.
 */

'use strict';

require('dotenv').config();

let _transport = null;
let _method = null;

/**
 * Initialize the email transport based on environment variables.
 * Call once at startup. Safe to call multiple times (idempotent).
 *
 * Returns: { method: 'smtp' | 'sendgrid' | 'none', ready: boolean }
 */
function init() {
  const method = (process.env.EMAIL_METHOD || '').toLowerCase();
  const sender = process.env.ALERT_EMAIL_SENDER || 'aiexperimentationvalidator@gmail.com';
  const recipient = process.env.ALERT_EMAIL_RECIPIENT;

  // --- SMTP ---
  if (method === 'smtp' || process.env.SMTP_HOST) {
    const host = process.env.SMTP_HOST;
    const port = parseInt(process.env.SMTP_PORT, 10) || 587;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;

    if (!host || !user || !pass) {
      console.warn('[email] EMAIL_METHOD=smtp but SMTP_HOST/SMTP_USER/SMTP_PASS not fully set — emails disabled.');
      _method = 'none';
      return { method: 'none', ready: false };
    }

    try {
      const nodemailer = require('nodemailer');
      _transport = nodemailer.createTransport({
        host,
        port,
        secure: port === 465, // true for 465, false for 587
        auth: { user, pass },
      });
      _method = 'smtp';
      console.log(`[email] SMTP transport ready (${host}:${port}, user: ${user})`);
      return { method: 'smtp', ready: true };
    } catch (err) {
      console.error('[email] Failed to create SMTP transport:', err.message);
      console.error('[email] Install nodemailer: npm install nodemailer');
      _method = 'none';
      return { method: 'none', ready: false };
    }
  }

  // --- SendGrid ---
  if (method === 'sendgrid' || process.env.SENDGRID_API_KEY) {
    const apiKey = process.env.SENDGRID_API_KEY;
    if (!apiKey) {
      console.warn('[email] EMAIL_METHOD=sendgrid but SENDGRID_API_KEY not set — emails disabled.');
      _method = 'none';
      return { method: 'none', ready: false };
    }

    try {
      const sgMail = require('@sendgrid/mail');
      sgMail.setApiKey(apiKey);
      _transport = sgMail;
      _method = 'sendgrid';
      console.log('[email] SendGrid transport ready.');
      return { method: 'sendgrid', ready: true };
    } catch (err) {
      console.error('[email] Failed to init SendGrid:', err.message);
      _method = 'none';
      return { method: 'none', ready: false };
    }
  }

  // --- No method configured ---
  if (!recipient) {
    console.warn('[email] No email method configured and ALERT_EMAIL_RECIPIENT not set — emails disabled.');
  } else {
    console.warn('[email] No email method configured (set EMAIL_METHOD=smtp or EMAIL_METHOD=sendgrid) — emails disabled.');
  }
  _method = 'none';
  return { method: 'none', ready: false };
}

/**
 * Send an email. Automatically uses whichever transport was initialized.
 *
 * @param {string} to — recipient(s), comma-separated
 * @param {string} subject
 * @param {string} html — HTML body (used as fallback / simple text)
 * @param {{ filename: string, content: Buffer }[]} [attachments] — optional file attachments
 * @returns {Promise<boolean>} — true if sent, false if skipped/failed
 */
async function send(to, subject, html, attachments) {
  if (!_method || _method === 'none') {
    console.error('[email] Skipped — no email transport configured.');
    return false;
  }

  const from = process.env.ALERT_EMAIL_SENDER || 'aiexperimentationvalidator@gmail.com';
  const recipients = to.split(',').map(e => e.trim()).filter(Boolean);

  if (recipients.length === 0) {
    console.error('[email] Skipped — no recipients.');
    return false;
  }

  try {
    if (_method === 'smtp') {
      const mailOpts = { from, to: recipients.join(', '), subject, html };
      if (attachments && attachments.length > 0) {
        mailOpts.attachments = attachments.map(a => ({
          filename: a.filename,
          content: a.content,
          contentType: 'application/pdf',
        }));
      }
      await _transport.sendMail(mailOpts);
    } else if (_method === 'sendgrid') {
      const sgOpts = {
        to: recipients.length === 1 ? recipients[0] : recipients,
        from, subject, html,
      };
      if (attachments && attachments.length > 0) {
        sgOpts.attachments = attachments.map(a => ({
          content: a.content.toString('base64'),
          filename: a.filename,
          type: 'application/pdf',
          disposition: 'attachment',
        }));
      }
      await _transport.send(sgOpts);
    }

    console.log(`[email] Sent to ${to}: ${subject}${attachments?.length ? ` (${attachments.length} attachment${attachments.length > 1 ? 's' : ''})` : ''}`);
    return true;
  } catch (err) {
    const detail = err.response?.body
      ? JSON.stringify(err.response.body)
      : err.message;
    console.error(`[email] Error (${_method}): ${detail}`);
    return false;
  }
}

/**
 * Is email sending available?
 */
function isReady() {
  return _method && _method !== 'none';
}

/**
 * Which method is active?
 */
function getMethod() {
  return _method || 'none';
}

module.exports = { init, send, isReady, getMethod };
