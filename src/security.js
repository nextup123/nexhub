'use strict';

/**
 * Hardening that applies to every request (since 1.18). Kept in one file so it is easy to review.
 *
 *  - Security headers on every answer (the API only sends JSON, files and images, never pages).
 *  - CORS: only the places the hub is really used from may call it from a browser (the dashboard on
 *    your own computer or office network, the Android app, the website form). CORS_ORIGINS adds more;
 *    CORS_ORIGINS=* opens it to every site as before. Sessions are Bearer tokens, never cookies, so this is
 *    a second wall, not the only one.
 *  - Request shape: a body or query that carries MongoDB operators ($ne, $gt, $where…) or __proto__ keys is
 *    refused before any route sees it (no "NoSQL injection", whatever a route forgets to check).
 *  - A general rate limit per signed-in person and per address, on top of the sign-in limits.
 *  - A security log (collection security_log): sign-ins, failed sign-ins, lock-outs, password changes,
 *    new people, role changes, deletes, refused requests. Founders, HR and the super user can read it.
 */

const crypto = require('crypto');
const { createRateLimiter } = require('./rateLimit');

// ── Headers ───────────────────────────────────────────────────
function securityHeaders(req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    // Nothing the API sends may run scripts or be framed, even if a stored file pretends to be a page.
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Cross-Origin-Opener-Policy': 'same-origin',
    // Ticket photos are shown by the dashboard from another address (your computer, the app).
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'X-DNS-Prefetch-Control': 'off',
    'X-Permitted-Cross-Domain-Policies': 'none',
  });
  // Only over HTTPS (Render): browsers then refuse plain http for this address for a year.
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
}

// ── CORS ──────────────────────────────────────────────────────
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})(:\d{1,5})?$/i;
const ANDROID_APP_ORIGIN = 'https://appassets.androidplatform.net';
const clean = (o) => String(o || '').trim().replace(/\/$/, '');

/** Options for the cors package: who may call the API from a browser page. */
function corsOptions(config, exposedHeaders) {
  const extra = (config.CORS_ORIGINS || []).map(clean);
  const any = extra.includes('*');
  const contact = (config.CONTACT_ORIGINS || []).map(clean);
  return (req, cb) => {
    const origin = clean(req.get('origin'));
    const base = { exposedHeaders, maxAge: 86400 };
    // No Origin: not a browser page (robots, curl, the release script). CORS does not apply.
    if (!origin || any) return cb(null, { ...base, origin: true });
    // The website form: CONTACT_ORIGINS when set (the route checks it again), any site until it is.
    if (/^\/api\/v1\/contact\/?$/.test(req.path)) return cb(null, { ...base, origin: !contact.length || contact.includes(origin) });
    const ok = origin === ANDROID_APP_ORIGIN || LOCAL_ORIGIN.test(origin) || extra.includes(origin) || contact.includes(origin);
    return cb(null, { ...base, origin: ok });
  };
}

// ── Request shape ─────────────────────────────────────────────
/** True when a value holds a key that MongoDB would read as an operator (or that could poison objects). */
function hasOperatorKey(v, depth = 0) {
  if (depth > 20) return true;
  if (Array.isArray(v)) return v.some((x) => hasOperatorKey(x, depth + 1));
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) {
      if (k.startsWith('$') || k === '__proto__' || k === 'constructor' || k === 'prototype') return true;
      if (hasOperatorKey(v[k], depth + 1)) return true;
    }
  }
  return false;
}
function rejectOperators(req, res, next) {
  if (hasOperatorKey(req.query) || hasOperatorKey(req.body) || hasOperatorKey(req.params)) {
    req.securityEvent?.('blocked_request', { detail: `operator key in ${req.method} ${req.path}` });
    return res.status(400).json({ error: 'The request has fields the hub does not accept' });
  }
  next();
}

// ── Rate limit for everything ─────────────────────────────────
// Generous on purpose: the app loads every project and robot when it opens (one request each).
function generalLimit(config) {
  const perUser = createRateLimiter({ windowMs: 5 * 60 * 1000, max: config.RATE_USER_5MIN || 3000 });
  const perIp = createRateLimiter({ windowMs: 5 * 60 * 1000, max: config.RATE_IP_5MIN || 1500 });
  return (req, res, next) => {
    const r = req.user ? perUser.hit(`u:${req.user._id}`) : perIp.hit(`ip:${req.ip}`);
    if (r.ok) return next();
    if (r.remaining === 0 && r.retryAfterSec) req.securityEvent?.('rate_limited', { detail: `${req.method} ${req.path}` });
    res.set('Retry-After', String(r.retryAfterSec));
    return res.status(429).json({ error: 'Too many requests. Please wait a moment.', retryAfterSec: r.retryAfterSec });
  };
}

// ── Security log ──────────────────────────────────────────────
const LOG_DAYS = 180;
function createSecurityLog({ db, config }) {
  const col = db.collection('security_log');
  const salt = config.IP_SALT || 'nextup';
  // The address is kept as a short salted hash (enough to tell "same place" from "somewhere new").
  const ipTag = (ip) => (ip ? crypto.createHash('sha256').update(`${salt}|${ip}`).digest('hex').slice(0, 12) : '');
  async function record(type, { req, user, email, detail } = {}) {
    try {
      const u = user || (req && req.user) || null;
      await col.insertOne({
        _id: crypto.randomUUID(), type, at: new Date(),
        userId: u ? u._id : null, name: u ? (u.hidden ? 'Super user' : u.name) : '', email: String(email || (u && !u.hidden ? u.email : '') || '').slice(0, 120),
        ip: req ? ipTag(req.ip) : '', agent: req ? String(req.get('user-agent') || '').slice(0, 160) : '',
        detail: String(detail || '').slice(0, 300),
        expiresAt: new Date(Date.now() + LOG_DAYS * 864e5),
      });
    } catch { /* the log must never break a request */ }
  }
  /** Adds req.securityEvent(type, { detail }) for the routes. */
  const attach = (req, res, next) => { req.securityEvent = (type, extra = {}) => record(type, { req, ...extra }); next(); };
  async function list({ limit = 200, type } = {}) {
    const filter = type ? { type: String(type) } : {};
    return col.find(filter, { projection: { expiresAt: 0 } }).sort({ at: -1 }).limit(Math.min(1000, Math.max(1, Number(limit) || 200))).toArray();
  }
  async function setupIndexes() {
    try { await col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }); await col.createIndex({ at: -1 }); } catch { /* fake db */ }
  }
  return { record, attach, list, setupIndexes };
}

module.exports = { securityHeaders, corsOptions, rejectOperators, hasOperatorKey, generalLimit, createSecurityLog, LOCAL_ORIGIN };
