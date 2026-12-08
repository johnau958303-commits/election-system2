'use strict';

const crypto = require('node:crypto');

const testOutbox = [];
let cachedTransportKey = '';
let cachedTransport = null;

function readConfig() {
  return {
    emailMode: String(process.env.EMAIL_MODE || '').trim().toLowerCase(),
    resendApiKey: String(process.env.RESEND_API_KEY || '').trim(),
    mailFrom: String(process.env.MAIL_FROM || '').trim(),
    timeoutMs: Number(process.env.EMAIL_TIMEOUT_MS) || 10000,
    smtpHost: String(process.env.SMTP_HOST || '').trim(),
    smtpPort: Number(process.env.SMTP_PORT) || 0,
    smtpSecure: String(process.env.SMTP_SECURE || '').trim().toLowerCase(),
    smtpUser: String(process.env.SMTP_USER || '').trim(),
    smtpPass: String(process.env.SMTP_PASS || '').trim(),
    smtpService: String(process.env.SMTP_SERVICE || '').trim()
  };
}

function deliveryMode() {
  const cfg = readConfig();
  if (cfg.emailMode === 'test' || process.env.NODE_ENV === 'test') return 'test';
  if (cfg.emailMode === 'console') return 'console';
  if (cfg.emailMode === 'smtp') return 'smtp';
  if (cfg.emailMode === 'resend') return 'resend';
  const smtpReady = Boolean(
    (cfg.smtpUser && cfg.smtpPass) ||
      (cfg.smtpHost && !cfg.smtpUser && cfg.mailFrom)
  );
  if (smtpReady) return 'smtp';
  if (cfg.resendApiKey && cfg.mailFrom) return 'resend';
  return 'console';
}

function resolveSmtpConfig() {
  const cfg = readConfig();
  const isGmailUser = /@(gmail|googlemail)\.com$/i.test(cfg.smtpUser);
  const host = cfg.smtpHost || (!cfg.smtpService && isGmailUser ? 'smtp.gmail.com' : '');

  if (!host && !cfg.smtpService) {
    throw new Error(
      'SMTP email delivery is not configured. Set SMTP_HOST (or SMTP_SERVICE), SMTP_USER, and SMTP_PASS.'
    );
  }
  if ((host === 'smtp.gmail.com' || cfg.smtpService) && (!cfg.smtpUser || !cfg.smtpPass)) {
    throw new Error('SMTP email delivery is not configured. Set SMTP_USER and SMTP_PASS.');
  }
  if (cfg.smtpUser && !cfg.smtpPass) {
    throw new Error('SMTP email delivery is not configured. Set SMTP_PASS.');
  }

  const secure =
    cfg.smtpSecure === 'true'
      ? true
      : cfg.smtpSecure === 'false'
        ? false
        : cfg.smtpPort === 465;
  const port = cfg.smtpPort || (secure ? 465 : 587);
  const from = cfg.mailFrom || (cfg.smtpUser ? `Election System <${cfg.smtpUser}>` : '');
  if (!from) {
    throw new Error('SMTP email delivery is not configured. Set MAIL_FROM or SMTP_USER.');
  }

  const transportOptions = {
    ...(cfg.smtpService ? { service: cfg.smtpService } : { host, port, secure }),
    ...(cfg.smtpUser ? { auth: { user: cfg.smtpUser, pass: cfg.smtpPass } } : {}),
    connectionTimeout: cfg.timeoutMs,
    greetingTimeout: cfg.timeoutMs,
    socketTimeout: cfg.timeoutMs
  };

  return { from, transportOptions };
}

function getSmtpTransport(transportOptions) {
  const key = JSON.stringify(transportOptions);
  if (cachedTransport && cachedTransportKey === key) {
    return cachedTransport;
  }
  const nodemailer = require('nodemailer');
  cachedTransport = nodemailer.createTransport(transportOptions);
  cachedTransportKey = key;
  return cachedTransport;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character]);
}

function numericCode(length = 6) {
  let value = '';
  while (value.length < length) {
    value += String(crypto.randomInt(0, 10));
  }
  return value;
}

function recordTestMessage(message) {
  testOutbox.push({ ...message, createdAt: new Date().toISOString() });
  if (testOutbox.length > 200) testOutbox.shift();
}

function testCodeFor(email, purpose) {
  const message = [...testOutbox]
    .reverse()
    .find(
      (item) =>
        item.to.toLowerCase() === String(email || '').toLowerCase() &&
        (!purpose || item.purpose === purpose)
    );
  return message?.code || null;
}

async function deliver({ to, subject, text, html, code, purpose }) {
  const mode = deliveryMode();
  if (mode === 'test') {
    recordTestMessage({ to, subject, code, purpose });
    return { delivered: true, mode };
  }
  if (mode === 'console') {
    console.log(`[email:${purpose || 'message'}] to=${to} subject="${subject}" code=${code || ''}`);
    return { delivered: true, mode };
  }
  if (mode === 'smtp') {
    const { from, transportOptions } = resolveSmtpConfig();
    const transporter = getSmtpTransport(transportOptions);
    await transporter.sendMail({ from, to, subject, text, html });
    return { delivered: true, mode };
  }

  const cfg = readConfig();
  if (!cfg.resendApiKey || !cfg.mailFrom) {
    throw new Error('Email delivery is not configured. Set RESEND_API_KEY and MAIL_FROM.');
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.resendApiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ from: cfg.mailFrom, to: [to], subject, text, html }),
    signal: AbortSignal.timeout(cfg.timeoutMs)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Email delivery failed (${response.status}). ${detail}`.trim());
  }
  return { delivered: true, mode };
}

function formatDuration(expiresMinutes) {
  const minutes = Math.max(1, Math.round(Number(expiresMinutes) || 15));
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hour${hours === 1 ? '' : 's'}`;
  }
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

async function sendVerificationEmail({ to, code, fullName, expiresMinutes = 15 }) {
  const name = fullName || 'there';
  const duration = formatDuration(expiresMinutes);
  return deliver({
    to,
    code,
    purpose: 'email-verification',
    subject: 'Verify your election account',
    text: `Hello ${name},\n\nYour verification code is ${code}. It expires in ${duration}.\n\nIf you did not create this account, you can ignore this email.`,
    html: `<p>Hello ${escapeHtml(name)},</p><p>Your verification code is <strong>${escapeHtml(code)}</strong>. It expires in ${escapeHtml(duration)}.</p><p>If you did not create this account, you can ignore this email.</p>`
  });
}

async function sendVoterCodeEmail({ to, code, fullName, electionTitle }) {
  const name = fullName || 'there';
  return deliver({
    to,
    code,
    purpose: 'voter-code',
    subject: `Your voting code for ${electionTitle}`,
    text: `Hello ${name},\n\nYour one-time voting code for ${electionTitle} is ${code}.\n\nUse this code while logged in with this email address. The code can be used once in each voting round.`,
    html: `<p>Hello ${escapeHtml(name)},</p><p>Your one-time voting code for <strong>${escapeHtml(electionTitle)}</strong> is <strong>${escapeHtml(code)}</strong>.</p><p>Use this code while logged in with this email address. The code can be used once in each voting round.</p>`
  });
}

module.exports = {
  deliveryMode,
  resolveSmtpConfig,
  numericCode,
  sendVerificationEmail,
  sendVoterCodeEmail,
  testCodeFor
};
