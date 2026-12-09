'use strict';

/**
 * Accounts and sign-in for the company dashboard.
 *
 *   GET  /auth/status            public: { needsSetup } (true until the first founder exists)
 *   POST /auth/setup             public, once: { setupKey, name, email, password } creates the first founder.
 *                                setupKey must equal SETUP_KEY (or ADMIN_KEY) from the server's environment.
 *   POST /auth/login             { email, password, remember } -> { token, user, permissions }
 *   POST /auth/logout
 *   GET  /auth/me
 *   POST /auth/password          { current, password } change your own password
 *   PATCH /auth/me               { name, phone } your own details
 *
 *   GET   /users                 directory (everyone signed in); HR records only for founder/hr
 *   POST  /users                 add a person (founder, hr)
 *   PATCH /users/:id             role, team, title, active, HR records (founder, hr)
 *   POST  /users/:id/lead-powers { grant: true|false } give an employee lead powers or take them back (founder, hr, super user)
 *   POST  /users/:id/password    set a temporary password; they must change it at next sign-in (founder, hr)
 *   DELETE /users/:id            { confirm: "<their full name>" } delete a person (founder, hr, super user). Suspending
 *                                (switching off) stays as it was and can be undone; deleting cannot. The account can no
 *                                longer sign in, leaves every list and project team, and its email is freed for reuse,
 *                                but its name stays on everything it did, so history stays readable.
 *   GET   /users?deleted=true    the people deleted so far: name, former email, when and by whom (founder, hr)
 *
 * Super user: a hidden account above Founder, made from SUPERUSER_EMAIL and SUPERUSER_PASSWORD in the
 * server's environment (ensureSuperuser, run at start). It can do everything, is left out of every list,
 * cannot be changed from the dashboard, and is switched off again when those variables are removed.
 *
 * Sessions: a random token sent as `Authorization: Bearer <token>`. Only its SHA-256 is stored
 * (collection `sessions`, removed by MongoDB when it expires). Passwords: scrypt with a random salt.
 */

const crypto = require('crypto');
const express = require('express');
const { ROLES, SUPERUSER, can, permissionsOf, isTop, hasLeadPowers } = require('./permissions');
const { createRateLimiter } = require('./rateLimit');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const sha256hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const EMAIL_RE = /^[^\s@<>()[\],;:"]{1,64}@[^\s@<>()[\],;:"]+\.[A-Za-z]{2,}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ── Passwords ─────────────────────────────────────────────────
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(password, stored) {
  const [kind, n, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: SCRYPT.r, p: SCRYPT.p });
  return crypto.timingSafeEqual(got, expected);
}
function passwordProblem(p) {
  if (typeof p !== 'string' || p.length < 8) return 'The password needs at least 8 characters';
  if (p.length > 200) return 'The password is too long';
  if (/^(.)\1+$/.test(p) || /^(password|12345678|nextup)/i.test(p)) return 'Choose a password that is harder to guess';
  return null;
}
// A dummy hash so a wrong email takes as long as a wrong password (no account probing by timing).
const DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex'));

// ── What others may see about a person ────────────────────────
function publicUser(u, viewer) {
  if (!u) return null;
  const out = {
    _id: u._id, name: u.name, email: u.email, phone: u.phone || '', role: u.role, team: u.team || '',
    title: u.title || '', active: u.active !== false,
  };
  // Lead powers are not secret: colleagues should know who runs their team.
  if (hasLeadPowers(u)) out.leadPowers = { by: u.leadPowers.by || '', at: u.leadPowers.at || null };
  const self = viewer && viewer._id === u._id;
  if (self || can(viewer, 'users.hr_records')) {
    out.hr = u.hr || {};
    out.mustChangePassword = !!u.mustChangePassword;
    out.createdAt = u.createdAt;
    out.lastLoginAt = u.lastLoginAt || null;
  }
  return out;
}

function normaliseUser(b, { partial = false } = {}) {
  const out = {};
  if (!partial || b.name !== undefined) {
    out.name = str(b.name, 80);
    if (out.name.length < 2) return { error: 'Name is required' };
  }
  if (!partial || b.email !== undefined) {
    out.email = str(b.email, 120).toLowerCase();
    if (!EMAIL_RE.test(out.email)) return { error: 'A valid email is required' };
  }
  if (!partial || b.role !== undefined) {
    if (!ROLES.includes(b.role)) return { error: `role must be one of ${ROLES.join(', ')}` };
    out.role = b.role;
  }
  if (b.phone !== undefined) out.phone = str(b.phone, 30);
  if (b.team !== undefined) out.team = str(b.team, 60);
  if (b.title !== undefined) out.title = str(b.title, 80);
  if (b.active !== undefined) out.active = b.active !== false;
  if (b.hr !== undefined && b.hr && typeof b.hr === 'object') {
    const joinedOn = str(b.hr.joinedOn, 10);
    if (joinedOn && !DATE_RE.test(joinedOn)) return { error: 'joinedOn must look like 2026-04-01' };
    out.hr = {
      employeeId: str(b.hr.employeeId, 30),
      joinedOn: joinedOn || null,
      birthday: DATE_RE.test(str(b.hr.birthday, 10)) ? str(b.hr.birthday, 10) : null,
      emergencyContact: str(b.hr.emergencyContact, 160),
      address: str(b.hr.address, 300),
    };
  }
  return { value: out };
}

// A signed-in person kept in the cache: everything but the password hash.
const SESSION_CACHE_SEC = 300;
const toCache = (u) => { const { passwordHash, ...rest } = u; return rest; };
const fromCache = (u) => {
  for (const k of ['createdAt', 'updatedAt', 'lastLoginAt']) if (u[k]) u[k] = new Date(u[k]);
  return u;
};

function createAuth({ db, config, cache = null, secLog = null }) {
  const audit = (type, opts) => (secLog ? secLog.record(type, opts) : Promise.resolve());
  const users = db.collection('users');
  const sessions = db.collection('sessions');
  const router = express.Router();
  const setupKey = config.SETUP_KEY || config.ADMIN_KEY || '';

  // ── Middleware ──────────────────────────────────────────────
  /** Reads the Bearer token if there is one; sets req.user. Never refuses. */
  async function loadUser(req, res, next) {
    try {
      const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
      if (token && token.length >= 20) {
        const id = sha256hex(token);
        // With the cache: the session and its person come from Redis. Its key holds the current
        // generation, so any change (sign-out, role, switched off, password) makes MongoDB answer again.
        const gens = cache && cache.enabled ? await cache.generations() : null;
        req.cacheGens = gens;
        const key = gens && `sess:${gens.main}:${id}`;
        const hit = key && await cache.get(key);
        const c = hit ? JSON.parse(hit) : null;
        if (c && new Date(c.expiresAt) > new Date()) {
          req.user = fromCache(c.user); req.sessionId = id;
        } else {
          const s = await sessions.findOne({ _id: id });
          if (s && new Date(s.expiresAt) > new Date()) {
            const u = await users.findOne({ _id: s.userId });
            if (u && u.active !== false) {
              req.user = u; req.sessionId = s._id;
              if (key) await cache.set(key, JSON.stringify({ expiresAt: s.expiresAt, user: toCache(u) }), Math.min(SESSION_CACHE_SEC, (new Date(s.expiresAt) - Date.now()) / 1000));
            }
          }
        }
      }
      next();
    } catch (err) { next(err); }
  }
  /** Signed in, and (if given) allowed one of the permissions. */
  const requireUser = (...perms) => (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Please sign in' });
    if (req.user.mustChangePassword && !/^\/auth\/(password|me|logout)$/.test(req.path)) {
      return res.status(403).json({ error: 'Change your temporary password first', mustChangePassword: true });
    }
    if (perms.length && !perms.some((p) => can(req.user, p))) return res.status(403).json({ error: 'Your role does not allow this' });
    res.set('Cache-Control', 'no-store');
    next();
  };

  // ── Sign-in ─────────────────────────────────────────────────
  const tries = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
  const lockedLogged = new Set();

  async function startSession(user, remember, req) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + (remember ? 30 : 1) * 24 * 3600 * 1000);
    await sessions.insertOne({ _id: sha256hex(token), userId: user._id, createdAt: now, expiresAt, userAgent: str(req.get('user-agent'), 200) });
    await users.updateOne({ _id: user._id }, { $set: { lastLoginAt: now } });
    return { token, expiresAt };
  }
  // Hidden accounts (the super user) are never counted, listed or editable.
  // Deleted people (since 1.14) are kept only so their name stays on their history.
  const VISIBLE = { hidden: { $ne: true }, deleted: { $ne: true } };

  /** Creates, updates or switches off the hidden super user from the environment. Safe to run on every start. */
  async function ensureSuperuser(log = console) {
    try { return await syncSuperuser(log); }
    finally { if (cache) await cache.bump('main'); } // the change must not be hidden by cached answers
  }
  async function syncSuperuser(log) {
    const email = config.SUPERUSER_EMAIL;
    const password = config.SUPERUSER_PASSWORD;
    const existing = await users.find({ hidden: true }).toArray();
    if (!email || !password) {
      for (const u of existing.filter((x) => x.active !== false)) {
        await users.updateOne({ _id: u._id }, { $set: { active: false, updatedAt: new Date() } });
        await sessions.deleteMany({ userId: u._id });
        log.log('[superuser] SUPERUSER_EMAIL / SUPERUSER_PASSWORD are not set: the super user is switched off');
      }
      return null;
    }
    if (!EMAIL_RE.test(email)) { log.warn('[superuser] SUPERUSER_EMAIL is not a valid email; no super user'); return null; }
    const pw = passwordProblem(password);
    if (pw) { log.warn(`[superuser] SUPERUSER_PASSWORD is too weak (${pw.toLowerCase()}); no super user`); return null; }
    const clash = await users.findOne({ email, hidden: { $ne: true } });
    if (clash) { log.warn('[superuser] SUPERUSER_EMAIL already belongs to a normal account; use another email'); return null; }
    const now = new Date();
    // Only one super user: an old one under a different email is switched off.
    for (const u of existing.filter((x) => x.email !== email && x.active !== false)) {
      await users.updateOne({ _id: u._id }, { $set: { active: false, updatedAt: now } });
      await sessions.deleteMany({ userId: u._id });
    }
    const current = existing.find((x) => x.email === email);
    if (!current) {
      const user = { _id: crypto.randomUUID(), name: config.SUPERUSER_NAME, email, role: SUPERUSER, hidden: true, team: '', title: '', phone: '', hr: {},
        active: true, passwordHash: hashPassword(password), mustChangePassword: false, createdAt: now, updatedAt: now };
      await users.insertOne(user);
      log.log('[superuser] created');
      return user;
    }
    const set = { name: config.SUPERUSER_NAME, role: SUPERUSER, active: true, mustChangePassword: false, updatedAt: now };
    const passwordChanged = !verifyPassword(password, current.passwordHash);
    if (passwordChanged) set.passwordHash = hashPassword(password);
    await users.updateOne({ _id: current._id }, { $set: set });
    if (passwordChanged || current.active === false) await sessions.deleteMany({ userId: current._id });
    return users.findOne({ _id: current._id });
  }

  const me = (u) => ({ user: publicUser(u, u), permissions: permissionsOf(u) });

  router.get('/auth/status', wrap(async (req, res) => {
    const needsSetup = (await users.countDocuments(VISIBLE)) === 0;
    // Whether a setup key exists only matters (and is only told) before the first founder exists.
    res.json({ needsSetup, ...(needsSetup ? { setupKeyConfigured: !!setupKey } : {}), company: config.COMPANY_NAME, tz: config.COMPANY_TZ });
  }));

  router.post('/auth/setup', wrap(async (req, res) => {
    const r = tries.hit(`setup:${req.ip}`);
    if (!r.ok) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.', retryAfterSec: r.retryAfterSec });
    if ((await users.countDocuments(VISIBLE)) > 0) return res.status(409).json({ error: 'Setup is already done. Sign in instead.' });
    if (!setupKey) return res.status(503).json({ error: 'Set SETUP_KEY (or ADMIN_KEY) on the server first, then use it here once.' });
    const given = sha256hex(str(req.body?.setupKey, 200));
    if (!crypto.timingSafeEqual(Buffer.from(given), Buffer.from(sha256hex(setupKey)))) { audit('setup_key_wrong', { req }); return res.status(401).json({ error: 'Wrong setup key' }); }
    const { value, error } = normaliseUser({ ...req.body, role: 'founder' });
    if (error) return res.status(400).json({ error });
    const pw = passwordProblem(req.body.password);
    if (pw) return res.status(400).json({ error: pw });
    const now = new Date();
    const user = { _id: crypto.randomUUID(), ...value, team: value.team || 'Management', title: value.title || 'Founder', active: true, passwordHash: hashPassword(req.body.password), hr: {}, createdAt: now, updatedAt: now };
    await users.insertOne(user);
    audit('setup_done', { req, user });
    res.status(201).json({ ...(await startSession(user, false, req)), ...me(user) });
  }));

  router.post('/auth/login', wrap(async (req, res) => {
    const email = str(req.body?.email, 120).toLowerCase();
    const a = tries.hit(`ip:${req.ip}`);
    const b = tries.hit(`email:${email}`);
    if (!a.ok || !b.ok) {
      res.set('Retry-After', String(Math.max(a.retryAfterSec, b.retryAfterSec)));
      // One line per lock-out, not one per refused try.
      if (!b.ok && b.remaining === 0 && !lockedLogged.has(email)) { lockedLogged.add(email); setTimeout(() => lockedLogged.delete(email), 15 * 60 * 1000).unref?.(); audit('login_locked', { req, email, detail: 'too many wrong passwords for this email' }); }
      else if (!a.ok && !lockedLogged.has(`ip:${req.ip}`)) { lockedLogged.add(`ip:${req.ip}`); setTimeout(() => lockedLogged.delete(`ip:${req.ip}`), 15 * 60 * 1000).unref?.(); audit('login_locked', { req, email, detail: 'too many sign-in tries from one address' }); }
      return res.status(429).json({ error: 'Too many sign-in attempts. Wait a few minutes and try again.' });
    }
    const user = email ? await users.findOne({ email }) : null;
    const ok = verifyPassword(String(req.body?.password || ''), user ? user.passwordHash : DUMMY_HASH);
    if (!user || !ok) { audit('login_failed', { req, email, user: user && !user.hidden ? user : null, detail: user ? 'wrong password' : 'no such account' }); return res.status(401).json({ error: 'Wrong email or password' }); }
    if (user.active === false) { audit('login_refused', { req, user, detail: user.deleted ? 'deleted account' : 'switched-off account' }); return res.status(403).json({ error: 'This account is switched off. Ask HR.' }); }
    tries.forgive(`ip:${req.ip}`); tries.forgive(`email:${email}`);
    audit('login', { req, user, detail: req.body.remember === true ? 'kept signed in (30 days)' : '1 day' });
    res.json({ ...(await startSession(user, req.body.remember === true, req)), ...me(user) });
  }));

  router.post('/auth/logout', requireUser(), wrap(async (req, res) => {
    await sessions.deleteOne({ _id: req.sessionId });
    audit('logout', { req });
    // That phone stops getting push notifications for this person at once (src/push.js).
    await db.collection('push_devices').deleteMany({ sessionId: req.sessionId }).catch(() => {});
    res.json({ ok: true });
  }));

  // Lost a phone? Sign out on every device (this one too, unless keepThis is true).
  router.post('/auth/logout-all', requireUser(), wrap(async (req, res) => {
    const keep = req.body?.keepThis === true;
    const filter = keep ? { userId: req.user._id, _id: { $ne: req.sessionId } } : { userId: req.user._id };
    const r = await sessions.deleteMany(filter);
    await db.collection('push_devices').deleteMany(keep ? { userId: req.user._id, sessionId: { $ne: req.sessionId } } : { userId: req.user._id }).catch(() => {});
    audit('logout_all', { req, detail: `${r.deletedCount || 0} session(s) ended${keep ? ', this one kept' : ''}` });
    res.json({ ok: true, ended: r.deletedCount || 0 });
  }));

  router.get('/auth/me', requireUser(), (req, res) => res.json({ ...me(req.user), tz: config.COMPANY_TZ }));

  router.patch('/auth/me', requireUser(), wrap(async (req, res) => {
    const set = {};
    if (req.body?.name !== undefined) { set.name = str(req.body.name, 80); if (set.name.length < 2) return res.status(400).json({ error: 'Name is required' }); }
    if (req.body?.phone !== undefined) set.phone = str(req.body.phone, 30);
    await users.updateOne({ _id: req.user._id }, { $set: { ...set, updatedAt: new Date() } });
    res.json(me(await users.findOne({ _id: req.user._id })));
  }));

  router.post('/auth/password', requireUser(), wrap(async (req, res) => {
    if (req.user.hidden) return res.status(400).json({ error: 'This password is set by SUPERUSER_PASSWORD on the server. Change it there.' });
    const stored = await users.findOne({ _id: req.user._id }, { projection: { passwordHash: 1 } });
    if (!verifyPassword(String(req.body?.current || ''), stored && stored.passwordHash)) { audit('password_change_failed', { req, detail: 'current password wrong' }); return res.status(400).json({ error: 'Your current password is not right' }); }
    const pw = passwordProblem(req.body.password);
    if (pw) return res.status(400).json({ error: pw });
    await users.updateOne({ _id: req.user._id }, { $set: { passwordHash: hashPassword(req.body.password), mustChangePassword: false, updatedAt: new Date() } });
    // Sign out everywhere else.
    await sessions.deleteMany({ userId: req.user._id, _id: { $ne: req.sessionId } });
    await db.collection('push_devices').deleteMany({ userId: req.user._id, sessionId: { $ne: req.sessionId } }).catch(() => {});
    audit('password_changed', { req });
    res.json(me(await users.findOne({ _id: req.user._id })));
  }));

  // ── People ──────────────────────────────────────────────────
  router.get('/users', requireUser('users.view'), wrap(async (req, res) => {
    if (req.query.deleted === 'true') {
      if (!can(req.user, 'users.delete')) return res.status(403).json({ error: 'Your role does not allow this' });
      const gone = await users.find({ deleted: true, hidden: { $ne: true } }).sort({ deletedAt: -1 }).toArray();
      return res.json({ users: gone.map((u) => ({ _id: u._id, name: u.name, role: u.role, team: u.team || '', title: u.title || '', formerEmail: u.formerEmail || '', deletedAt: u.deletedAt, deletedBy: u.deletedBy || '' })) });
    }
    const filter = can(req.user, 'users.manage') && req.query.all === 'true' ? { ...VISIBLE } : { ...VISIBLE, active: { $ne: false } };
    const list = await users.find(filter).sort({ name: 1 }).toArray();
    res.json({ users: list.map((u) => publicUser(u, req.user)) });
  }));

  // Only the top (founders, HR, the super user) may create or change founders.
  const roleAllowed = (actor, role) => isTop(actor) || role !== 'founder';
  const findVisible = (id) => users.findOne({ _id: String(id), ...VISIBLE });

  router.post('/users', requireUser('users.manage'), wrap(async (req, res) => {
    const { value, error } = normaliseUser(req.body || {});
    if (error) return res.status(400).json({ error });
    if (!roleAllowed(req.user, value.role)) return res.status(403).json({ error: 'Only a founder can add another founder' });
    if (await users.findOne({ email: value.email })) return res.status(409).json({ error: 'Someone already has this email' });
    const temp = str(req.body.password, 200) || crypto.randomBytes(6).toString('base64url');
    const pw = passwordProblem(temp);
    if (pw) return res.status(400).json({ error: pw });
    const now = new Date();
    const user = { _id: crypto.randomUUID(), team: '', title: '', phone: '', hr: {}, ...value, active: true, passwordHash: hashPassword(temp), mustChangePassword: true, createdAt: now, updatedAt: now, createdBy: req.user._id };
    await users.insertOne(user);
    audit('user_added', { req, detail: `${user.name} <${user.email}> as ${user.role}` });
    res.status(201).json({ user: publicUser(user, req.user), temporaryPassword: temp });
  }));

  router.patch('/users/:id', requireUser('users.manage'), wrap(async (req, res) => {
    const target = await findVisible(req.params.id);
    if (!target) return res.status(404).json({ error: 'Person not found' });
    const { value, error } = normaliseUser(req.body || {}, { partial: true });
    if (error) return res.status(400).json({ error });
    if (!roleAllowed(req.user, target.role) || (value.role && !roleAllowed(req.user, value.role))) {
      return res.status(403).json({ error: 'Only a founder can change a founder' });
    }
    if (target._id === req.user._id && (value.role && value.role !== target.role)) return res.status(400).json({ error: 'You cannot change your own role' });
    if (target._id === req.user._id && value.active === false) return res.status(400).json({ error: 'You cannot switch off your own account' });
    if (value.email && value.email !== target.email && await users.findOne({ email: value.email })) return res.status(409).json({ error: 'Someone already has this email' });
    if (target.role === 'founder' && (value.role && value.role !== 'founder' || value.active === false)) {
      const founders = await users.countDocuments({ ...VISIBLE, role: 'founder', active: { $ne: false } });
      if (founders <= 1) return res.status(400).json({ error: 'There must be at least one active founder' });
    }
    // Lead powers belong to employees only: a new role drops them (a lead or founder has them anyway).
    if (value.role && value.role !== 'employee' && target.leadPowers) value.leadPowers = null;
    await users.updateOne({ _id: target._id }, { $set: { ...value, updatedAt: new Date() } });
    if (value.active === false) await sessions.deleteMany({ userId: target._id });
    const changed = [value.role && value.role !== target.role && `role ${target.role} -> ${value.role}`, value.active === false && target.active !== false && 'switched off', value.active === true && target.active === false && 'switched on', value.email && value.email !== target.email && `email ${target.email} -> ${value.email}`].filter(Boolean);
    if (changed.length) audit('user_changed', { req, detail: `${target.name}: ${changed.join(', ')}` });
    res.json({ user: publicUser(await users.findOne({ _id: target._id }), req.user) });
  }));

  // Give one employee lead powers (they lead a team but stay an Employee), or take them back.
  router.post('/users/:id/lead-powers', requireUser('users.grant_lead'), wrap(async (req, res) => {
    const target = await findVisible(req.params.id);
    if (!target) return res.status(404).json({ error: 'Person not found' });
    if (typeof req.body?.grant !== 'boolean') return res.status(400).json({ error: 'Send { grant: true } or { grant: false }' });
    if (target.role !== 'employee') return res.status(400).json({ error: `Only employees can be given lead powers; ${target.name} already has their own role's powers` });
    if (target._id === req.user._id) return res.status(400).json({ error: 'You cannot change your own powers' });
    const now = new Date();
    const update = req.body.grant
      ? { $set: { leadPowers: { by: req.user.hidden ? 'Nextup' : req.user.name, byId: req.user._id, at: now }, updatedAt: now } }
      : { $set: { leadPowers: null, updatedAt: now } };
    await users.updateOne({ _id: target._id }, update);
    audit('lead_powers', { req, detail: `${target.name}: ${req.body.grant ? 'given' : 'taken back'}` });
    res.json({ user: publicUser(await users.findOne({ _id: target._id }), req.user) });
  }));

  router.post('/users/:id/password', requireUser('users.manage'), wrap(async (req, res) => {
    const target = await findVisible(req.params.id);
    if (!target) return res.status(404).json({ error: 'Person not found' });
    if (!roleAllowed(req.user, target.role)) return res.status(403).json({ error: 'Only a founder can reset a founder' });
    const temp = str(req.body?.password, 200) || crypto.randomBytes(6).toString('base64url');
    const pw = passwordProblem(temp);
    if (pw) return res.status(400).json({ error: pw });
    await users.updateOne({ _id: target._id }, { $set: { passwordHash: hashPassword(temp), mustChangePassword: true, updatedAt: new Date() } });
    await sessions.deleteMany({ userId: target._id });
    await db.collection('push_devices').deleteMany({ userId: target._id }).catch(() => {});
    audit('password_reset', { req, detail: `temporary password set for ${target.name}` });
    res.json({ temporaryPassword: temp });
  }));

  // Delete a person for good (suspending is PATCH { active: false }). Asks for their full name as the confirmation.
  router.delete('/users/:id', requireUser('users.delete'), wrap(async (req, res) => {
    const target = await findVisible(req.params.id);
    if (!target) return res.status(404).json({ error: 'Person not found' });
    if (target._id === req.user._id) return res.status(400).json({ error: 'You cannot delete your own account' });
    if (!roleAllowed(req.user, target.role)) return res.status(403).json({ error: 'Only a founder can delete a founder' });
    if (str(req.body?.confirm, 80).toLowerCase().replace(/\s+/g, ' ') !== target.name.toLowerCase().replace(/\s+/g, ' ')) {
      return res.status(400).json({ error: `To confirm, type their full name: ${target.name}` });
    }
    if (target.role === 'founder' && target.active !== false) {
      const founders = await users.countDocuments({ ...VISIBLE, role: 'founder', active: { $ne: false } });
      if (founders <= 1) return res.status(400).json({ error: 'There must be at least one active founder' });
    }
    const now = new Date();
    const by = req.user.hidden ? 'Nextup' : req.user.name;
    await users.updateOne({ _id: target._id }, { $set: {
      deleted: true, active: false, deletedAt: now, deletedBy: by, deletedById: req.user._id,
      formerEmail: target.email, email: `deleted-${target._id}@deleted.invalid`, // frees the email for a new account
      passwordHash: '!', mustChangePassword: false, leadPowers: null, phone: '', updatedAt: now,
    } });
    await sessions.deleteMany({ userId: target._id });
    await db.collection('push_devices').deleteMany({ userId: target._id }).catch(() => {});
    audit('user_deleted', { req, detail: `${target.name} <${target.email}>` });
    // Off every project team (with a line in the project's history); everything they wrote keeps their name.
    const projectsCol = db.collection('projects');
    for (const p of await projectsCol.find({ 'team.userId': target._id }, { projection: { team: 1 } }).toArray()) {
      await projectsCol.updateOne({ _id: p._id }, {
        $set: { team: (p.team || []).filter((m) => m.userId !== target._id), updatedAt: now },
        $push: { history: { at: now, by, text: `Left the team: ${target.name} (account deleted)` } },
      });
    }
    res.json({ ok: true, deleted: { _id: target._id, name: target.name } });
  }));

  /** The person behind a session right now, or null (signed out, expired, switched off). */
  async function userForSession(id) {
    const s = await sessions.findOne({ _id: id });
    if (!s || new Date(s.expiresAt) <= new Date()) return null;
    const u = await users.findOne({ _id: s.userId });
    return u && u.active !== false ? u : null;
  }

  return { router, loadUser, requireUser, publicUser, ensureSuperuser, userForSession };
}

module.exports = { createAuth, hashPassword, verifyPassword, publicUser, normaliseUser, passwordProblem };
