'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { getDb, nowIso } = require('../db');
const {
  COOKIE_NAME,
  DEMO_MODE,
  EMAIL_CODE_SECRET,
  DUMMY_PASSWORD_HASH,
  DUMMY_PASSWORD_SALT,
  hashPassword,
  verifyPassword,
  parseCookies,
  createSession,
  setSessionCookie,
  clearSessionCookie,
  publicUser,
  requireAuth,
  isLoginThrottled,
  recordFailedLogin,
  resetLoginThrottle,
  throttleAction,
  validatePassword,
  validateUsername,
  validateEmail
} = require('../auth');
const { deliveryMode, sendVerificationEmail } = require('../mailer');
const {
  googleConfigured,
  oauthClient,
  pkcePair,
  findOrCreateGoogleUser
} = require('../google');

const router = express.Router();
const GOOGLE_STATE_COOKIE = 'emvs_google_state';
const GOOGLE_VERIFIER_COOKIE = 'emvs_google_verifier';
const GOOGLE_COOKIE_PATH = '/api/auth/google';
const REGISTRATION_CODE_TTL_HOURS = 24;
const REGISTRATION_CODE_TTL = REGISTRATION_CODE_TTL_HOURS * 60 * 60 * 1000;
const REGISTRATION_COOKIE = 'emvs_registration';
const REGISTRATION_COOKIE_PATH = '/api/auth/register';
const registrationCodes = new Map();
const MAX_PENDING_REGISTRATIONS = 5000;
const registrationCodeKey = crypto
  .createHmac('sha256', EMAIL_CODE_SECRET)
  .update(crypto.randomBytes(32))
  .digest();

function pruneRegistrationCodes(nowMs = Date.now()) {
  for (const [token, pending] of registrationCodes) {
    if (pending.expiresAt <= nowMs || pending.attemptsLeft <= 0) {
      registrationCodes.delete(token);
    }
  }
  while (registrationCodes.size >= MAX_PENDING_REGISTRATIONS) {
    const oldest = registrationCodes.keys().next();
    if (oldest.done) break;
    registrationCodes.delete(oldest.value);
  }
}

function registrationCodeHash(token, code) {
  return crypto.createHmac('sha256', registrationCodeKey)
    .update(token).update('\0').update(code).digest();
}

function clean(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

function normalizeEmail(value) {
  return clean(value, 120).toLowerCase();
}

function tooManyRequests(res) {
  return res.status(429).json({
    error: 'Too many requests. Please wait a while and try again.',
    code: 'RATE_LIMITED'
  });
}

function secureCookie(req) {
  return Boolean(
    req.secure ||
      req.get('x-forwarded-proto') === 'https' ||
      process.env.NODE_ENV === 'production'
  );
}

function setGoogleCookie(req, res, name, value) {
  res.cookie(name, value, {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookie(req),
    maxAge: 10 * 60 * 1000,
    path: GOOGLE_COOKIE_PATH
  });
}

function clearGoogleCookie(req, res, name) {
  res.clearCookie(name, {
    httpOnly: true,
    sameSite: 'lax',
    secure: secureCookie(req),
    path: GOOGLE_COOKIE_PATH
  });
}

router.get('/session', (req, res) => {
  res.json({
    user: req.user || null,
    demoMode: DEMO_MODE,
    googleEnabled: googleConfigured(),
    emailMode: deliveryMode()
  });
});

router.post('/register', async (req, res) => {
  if (!throttleAction('register', req.ip, 30, 60 * 60 * 1000)) return tooManyRequests(res);
  const db = getDb();
  const body = req.body || {};
  const username = String(body.username ?? '').trim();
  const password = String(body.password ?? '');
  const confirmPassword = String(body.confirm_password ?? body.confirmPassword ?? '');
  const fullName = clean(body.full_name ?? body.fullName, 80);
  const rawEmail = String(body.email || '').trim();
  const email = normalizeEmail(rawEmail);

  const usernameError = validateUsername(username);
  if (usernameError) return res.status(400).json({ error: usernameError });
  const passwordError = validatePassword(password);
  if (passwordError) return res.status(400).json({ error: passwordError });
  if (password !== confirmPassword) {
    return res.status(400).json({ error: 'The two passwords do not match.' });
  }
  if (fullName.length < 2) {
    return res.status(400).json({ error: 'Please enter your full name.' });
  }
  const emailError = validateEmail(rawEmail);
  if (emailError) return res.status(400).json({ error: emailError });
  if (db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(email) ||
      db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
    return res.status(409).json({ error: 'That username or email is already registered.' });
  }

  if (!throttleAction('registration-code-email', email, 5, 60 * 60 * 1000)) {
    return tooManyRequests(res);
  }
  const now = Date.now();
  pruneRegistrationCodes(now);
  for (const [token, pending] of registrationCodes) {
    if (pending.email === email && now - pending.issuedAt < 60 * 1000) {
      return res.status(429).json({ error: 'Wait one minute before starting signup again.' });
    }
    if (pending.email === email) {
      registrationCodes.delete(token);
    }
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const { salt, hash } = hashPassword(password);
  registrationCodes.set(token, {
    username, fullName, email, salt, passwordHash: hash,
    codeHash: registrationCodeHash(token, code),
    issuedAt: now,
    expiresAt: now + REGISTRATION_CODE_TTL,
    attemptsLeft: 5
  });
  const mode = deliveryMode();
  if (process.env.NODE_ENV !== 'production' || mode === 'console' || mode === 'test') {
    console.info('Verification Code : ' + code + ' (' + email + ')');
  }
  try {
    await sendVerificationEmail({
      to: email,
      code,
      fullName,
      expiresMinutes: Math.round(REGISTRATION_CODE_TTL / 60000)
    });
  } catch (mailError) {
    console.error('Failed to dispatch verification email:', mailError.message || mailError);
    if (mode === 'smtp' || mode === 'resend') {
      registrationCodes.delete(token);
      return res.status(503).json({
        error: 'Could not send the verification email. Please check email settings or try again later.',
        code: 'EMAIL_DELIVERY_FAILED'
      });
    }
  }
  res.cookie(REGISTRATION_COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: secureCookie(req),
    maxAge: REGISTRATION_CODE_TTL, path: REGISTRATION_COOKIE_PATH
  });
  return res.status(202).json({ requiresVerification: true });
});

router.post('/register/verify', (req, res) => {
  if (!throttleAction('registration-verify', req.ip, 60, 60 * 60 * 1000)) return tooManyRequests(res);
  const code = String(req.body?.code ?? '').trim();
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Enter the six-digit verification code.' });
  }
  const token = parseCookies(req.headers.cookie || '')[REGISTRATION_COOKIE];
  const pending = registrationCodes.get(token);
  if (!pending || pending.expiresAt <= Date.now() || pending.attemptsLeft <= 0) {
    if (token) registrationCodes.delete(token);
    res.clearCookie(REGISTRATION_COOKIE, {
      httpOnly: true, sameSite: 'lax', secure: secureCookie(req), path: REGISTRATION_COOKIE_PATH
    });
    return res.status(400).json({ error: 'This signup has expired. Return to Create an account to start again.' });
  }
  if (!crypto.timingSafeEqual(pending.codeHash, registrationCodeHash(token, code))) {
    pending.attemptsLeft -= 1;
    if (pending.attemptsLeft <= 0) {
      registrationCodes.delete(token);
      res.clearCookie(REGISTRATION_COOKIE, {
        httpOnly: true, sameSite: 'lax', secure: secureCookie(req), path: REGISTRATION_COOKIE_PATH
      });
      return res.status(400).json({
        error: 'Too many incorrect codes. Return to Create an account to request a new code.'
      });
    }
    return res.status(400).json({ error: 'That verification code is incorrect.' });
  }
  const { username, email, fullName, salt, passwordHash } = pending;
  const db = getDb();
  let row;
  try {
    const info = db
      .prepare(
        `INSERT INTO users
          (username, password_hash, salt, full_name, email, email_verified, auth_provider,
           role, is_eligible, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 'local', 'student', 1, ?)`
      )
      .run(username, passwordHash, salt, fullName, email, nowIso());
    row = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(info.lastInsertRowid));
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'That username or email is already registered.' });
    }
    throw error;
  }

  registrationCodes.delete(token);
  res.clearCookie(REGISTRATION_COOKIE, {
    httpOnly: true, sameSite: 'lax', secure: secureCookie(req), path: REGISTRATION_COOKIE_PATH
  });
  const session = createSession(row.id);
  setSessionCookie(res, session, secureCookie(req));
  return res.status(201).json({
    user: publicUser(row),
    requiresVerification: false,
    email,
    message: 'Account created. You are now logged in.'
  });
});

router.post('/login', (req, res) => {
  const db = getDb();
  const body = req.body || {};
  const username = String(body.username ?? '').trim();
  const password = String(body.password ?? '');

  if (!username || !password) {
    return res.status(400).json({ error: 'Enter your username and password.' });
  }

  const throttleKey = `${req.ip}:${username.toLowerCase().slice(0, 60)}`;
  if (isLoginThrottled(throttleKey)) {
    return tooManyRequests(res);
  }

  const row = username.length <= 30
    ? db.prepare('SELECT * FROM users WHERE username = ?').get(username)
    : null;
  if (!row) {
    verifyPassword(password, DUMMY_PASSWORD_SALT, DUMMY_PASSWORD_HASH);
    recordFailedLogin(throttleKey);
    return res.status(401).json({ error: 'Incorrect username or password.' });
  }
  if (!verifyPassword(password, row.salt, row.password_hash)) {
    recordFailedLogin(throttleKey);
    return res.status(401).json({ error: 'Incorrect username or password.' });
  }
  if (!row.email_verified) {
    return res.status(403).json({
      error: 'Please verify your email address before logging in.',
      code: 'EMAIL_NOT_VERIFIED'
    });
  }

  resetLoginThrottle(throttleKey);
  const session = createSession(row.id);
  setSessionCookie(res, session, secureCookie(req));
  return res.json({ user: publicUser(row) });
});

router.post('/logout', (req, res) => {
  const sid = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
  if (sid) {
    try {
      getDb().prepare('DELETE FROM sessions WHERE id = ?').run(sid);
    } catch (_) {
      /* ignore malformed session ids */
    }
  }
  clearSessionCookie(res, secureCookie(req));
  res.json({ ok: true });
});

router.post('/demo-admin', (req, res) => {
  if (!DEMO_MODE) {
    return res.status(403).json({ error: 'The administrator demo is disabled.' });
  }
  const db = getDb();
  const row = db.prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();
  if (!row) {
    return res.status(404).json({ error: 'No administrator account is available.' });
  }
  const session = createSession(row.id);
  setSessionCookie(res, session, secureCookie(req));
  res.json({ user: publicUser(row) });
});

router.get('/google/start', (req, res) => {
  if (!googleConfigured()) {
    return res.status(503).json({
      error: 'Google login is not configured.',
      code: 'GOOGLE_NOT_CONFIGURED'
    });
  }
  const state = crypto.randomBytes(24).toString('base64url');
  const { verifier, challenge } = pkcePair();
  setGoogleCookie(req, res, GOOGLE_STATE_COOKIE, state);
  setGoogleCookie(req, res, GOOGLE_VERIFIER_COOKIE, verifier);
  const url = oauthClient(req).generateAuthUrl({
    access_type: 'online',
    scope: ['openid', 'email', 'profile'],
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account'
  });
  return res.redirect(url);
});

router.get('/google/callback', async (req, res) => {
  const clearState = () => {
    clearGoogleCookie(req, res, GOOGLE_STATE_COOKIE);
    clearGoogleCookie(req, res, GOOGLE_VERIFIER_COOKIE);
  };
  const fail = (message) => {
    clearState();
    return res.redirect(`/?google_error=${encodeURIComponent(message)}`);
  };
  if (!googleConfigured()) {
    return fail('Google login is not configured.');
  }
  if ((req.query || {}).error) {
    return fail('Google login was cancelled.');
  }
  const cookies = parseCookies(req.headers.cookie || '');
  const state = String((req.query || {}).state || '');
  const code = String((req.query || {}).code || '');
  const expectedState = cookies[GOOGLE_STATE_COOKIE];
  const verifier = cookies[GOOGLE_VERIFIER_COOKIE];
  if (!state || !expectedState || state !== expectedState || !verifier || !code) {
    return fail('The Google login request expired. Please try again.');
  }
  try {
    const client = oauthClient(req);
    const { tokens } = await client.getToken({ code, codeVerifier: verifier });
    if (!tokens.id_token) return fail('Google did not return an identity token.');
    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: process.env.GOOGLE_CLIENT_ID
    });
    const row = findOrCreateGoogleUser(ticket.getPayload());
    const session = createSession(row.id);
    setSessionCookie(res, session, secureCookie(req));
    clearState();
    return res.redirect('/');
  } catch (error) {
    console.error('Google login failed:', error.message);
    const message =
      error.code === 'GOOGLE_ACCOUNT_CONFLICT'
        ? error.message
        : 'Google login failed. Please try again.';
    return fail(message);
  }
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

module.exports = router;
