'use strict';

/**
 * Push notifications to the Android app (since 1.16), through Firebase Cloud Messaging (FCM).
 *
 * Google's servers keep one connection open to every Android phone with Google Play services; a
 * message sent there wakes the phone even when the screen is off and the app is closed. The app
 * itself then shows the notification (lock screen and notification panel).
 *
 * Setup on Render (Environment), both from the Firebase console (see README → Push notifications):
 *   FIREBASE_ANDROID_CONFIG   the whole google-services.json (public app settings; the app reads
 *                             them from GET /push/config, so no new APK is needed)
 *   FIREBASE_SERVICE_ACCOUNT  the whole service-account key file (secret: lets this server send)
 * Either may also be a file path (Render "Secret Files": /etc/secrets/…) or base64 of the file.
 * Without them nothing changes: the open dashboards, the app's own alerts and Telegram work as before.
 *
 * Who gets what is decided exactly as for the live stream: alerts for named people (tickets, bugs
 * given to someone) go to those people only, the rest to everyone whose role may see them, checked
 * against each phone's sign-in at that moment. A phone that signed out, or whose sign-in ended, is
 * dropped. No Firebase library: one signed token (RS256) and one HTTPS call per phone.
 */

const crypto = require('crypto');
const fs = require('fs');
const { can } = require('./permissions');

const PACKAGE = 'com.nextuprobotics.hub';

/** A JSON setting: the JSON itself, base64 of it, or a path to a file that holds it. */
function readJsonSetting(raw) {
  const v = String(raw || '').trim();
  if (!v) return null;
  const tries = [];
  if (v.startsWith('{')) tries.push(() => v);
  else if (v.startsWith('/') || /^[A-Za-z]:\\/.test(v) || v.endsWith('.json')) tries.push(() => fs.readFileSync(v, 'utf8'));
  tries.push(() => Buffer.from(v, 'base64').toString('utf8'));
  for (const t of tries) {
    try { const o = JSON.parse(t()); if (o && typeof o === 'object') return o; } catch { /* next */ }
  }
  throw new Error('is not valid JSON (paste the whole file, from { to })');
}

function parseAndroidConfig(o) {
  if (!o) return null;
  const clients = Array.isArray(o.client) ? o.client : [];
  const c = clients.find((x) => x?.client_info?.android_client_info?.package_name === PACKAGE) || null;
  if (!c) throw new Error(`has no Android app with the package name ${PACKAGE} (add it in Firebase, then download google-services.json again)`);
  const out = {
    projectId: o.project_info?.project_id || '',
    senderId: String(o.project_info?.project_number || ''),
    appId: c.client_info?.mobilesdk_app_id || '',
    apiKey: (c.api_key || [])[0]?.current_key || '',
  };
  if (!out.projectId || !out.senderId || !out.appId || !out.apiKey) throw new Error('is missing project_id, project_number, mobilesdk_app_id or api_key');
  return out;
}

function parseServiceAccount(o) {
  if (!o) return null;
  if (!o.client_email || !o.private_key) throw new Error('is not a service-account key (no client_email / private_key). In Firebase: Project settings → Service accounts → Generate new private key');
  return { projectId: o.project_id || '', email: o.client_email, key: o.private_key, tokenUri: o.token_uri || 'https://oauth2.googleapis.com/token' };
}

const b64url = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

function createPush({ db, config, live, auth, log = console, fetchImpl = (...a) => fetch(...a), now = () => Date.now() }) {
  const devices = db.collection('push_devices');
  const problems = [];
  let android = null;
  let account = null;
  try { android = parseAndroidConfig(readJsonSetting(config.FIREBASE_ANDROID_CONFIG)); } catch (err) { problems.push(`FIREBASE_ANDROID_CONFIG ${err.message}`); }
  try { account = parseServiceAccount(readJsonSetting(config.FIREBASE_SERVICE_ACCOUNT)); } catch (err) { problems.push(`FIREBASE_SERVICE_ACCOUNT ${err.message}`); }
  if (android && account && account.projectId && android.projectId !== account.projectId) {
    problems.push(`The two Firebase files are from different projects (${android.projectId} and ${account.projectId})`);
  }
  problems.forEach((p) => log.warn(`[push] ${p}`));
  const projectId = (account && account.projectId) || (android && android.projectId) || '';
  const configured = !!(android && account && !problems.length);
  const fcmBase = (config.FCM_API || 'https://fcm.googleapis.com').replace(/\/$/, '');
  const stats = { sent: 0, failed: 0, dropped: 0, lastError: '', lastSentAt: null };

  // ── Google sign-in for this server (OAuth 2 with a signed JWT), kept until 5 minutes before it ends ──
  let access = { token: '', until: 0 };
  async function accessToken() {
    if (access.token && access.until > now()) return access.token;
    const iat = Math.floor(now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = b64url(JSON.stringify({ iss: account.email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: account.tokenUri, iat, exp: iat + 3600 }));
    const sig = b64url(crypto.createSign('RSA-SHA256').update(`${head}.${claim}`).sign(account.key));
    const res = await fetchImpl(config.GOOGLE_TOKEN_URI || account.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` }).toString(),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) throw new Error(`Google sign-in failed: ${data.error_description || data.error || res.status}`);
    access = { token: data.access_token, until: now() + Math.max(60, (Number(data.expires_in) || 3600) - 300) * 1000 };
    return access.token;
  }

  /** One message to one phone. Returns 'ok', 'gone' (the phone's token is no longer valid) or throws. */
  async function sendOne(token, data) {
    const strings = {};
    Object.entries(data).forEach(([k, v]) => { if (v !== undefined && v !== null) strings[k] = String(v).slice(0, 1000); });
    const res = await fetchImpl(`${fcmBase}/v1/projects/${projectId}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
      // Data only, high priority: the app builds the notification itself, the same way whether it is
      // open, in the background or closed, and Android lets a high-priority message wake the phone.
      body: JSON.stringify({ message: { token, data: strings, android: { priority: 'HIGH', ttl: '86400s' } } }),
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) return 'ok';
    const body = await res.json().catch(() => ({}));
    const code = body?.error?.details?.find?.((d) => d.errorCode)?.errorCode || body?.error?.status || '';
    if (res.status === 404 || code === 'UNREGISTERED' || (res.status === 400 && /registration token/i.test(body?.error?.message || ''))) return 'gone';
    if (res.status === 401) access = { token: '', until: 0 };
    throw new Error(`FCM ${res.status}${code ? ` ${code}` : ''}: ${body?.error?.message || 'error'}`);
  }

  async function sendTo(list, data) {
    let ok = 0;
    for (const d of list) {
      try {
        const r = await sendOne(d.token, data);
        if (r === 'gone') { stats.dropped += 1; await devices.deleteOne({ _id: d._id }); continue; }
        ok += 1;
        stats.sent += 1;
        stats.lastSentAt = new Date().toISOString();
      } catch (err) {
        stats.failed += 1;
        stats.lastError = err.message;
        log.warn(`[push] ${err.message}`);
      }
    }
    return ok;
  }

  /** The phones that should hear about this alert: the same rule as the live stream (src/app.js). */
  async function phonesFor(n) {
    const filter = n.userIds ? { userId: { $in: n.userIds } } : {};
    const list = await devices.find(filter).toArray();
    const out = [];
    for (const d of list) {
      const u = d.sessionId ? await auth.userForSession(d.sessionId) : null;
      if (!u || u._id !== d.userId) { await devices.deleteOne({ _id: d._id }); continue; } // signed out on that phone
      const allowed = n.userIds ? n.userIds.includes(u._id) && (!n.perm || can(u, n.perm)) : can(u, n.perm);
      if (allowed) out.push(d);
    }
    return out;
  }

  const dataOf = (n) => ({
    kind: n.kind, id: n.id, ref: n.ref || '', projectId: n.projectId || '',
    title: n.title, body: (n.lines || []).filter(Boolean).join('\n'),
    tag: `${n.kind}-${n.id}`, at: new Date().toISOString(),
  });

  // Every alert the hub raises also goes to the phones (never delays or fails the request behind it).
  if (configured && live) {
    live.on('notify', (n) => {
      phonesFor(n).then((list) => (list.length ? sendTo(list, dataOf(n)) : 0)).catch((err) => { stats.lastError = err.message; log.warn(`[push] ${err.message}`); });
    });
  }

  return {
    configured,
    problems,
    stats,
    /** What the app needs to sign up with Firebase (public values from google-services.json). */
    clientConfig: () => (configured ? { enabled: true, ...android } : { enabled: false }),
    async register({ token, user, sessionId, appVersion, model }) {
      const t = String(token || '').trim();
      if (t.length < 20 || t.length > 4096 || /\s/.test(t)) { const e = new Error('Not a valid push token'); e.status = 400; throw e; }
      const _id = crypto.createHash('sha256').update(t).digest('hex').slice(0, 40);
      const at = new Date();
      // One phone, one person: the newest sign-in on that phone owns it.
      await devices.updateOne({ _id }, {
        $set: { token: t, userId: user._id, sessionId, platform: 'android', appVersion: String(appVersion || '').slice(0, 40), model: String(model || '').slice(0, 80), lastSeenAt: at },
        $setOnInsert: { createdAt: at },
      }, { upsert: true });
      return _id;
    },
    async unregister({ token, user }) {
      const t = String(token || '').trim();
      if (!t) return 0;
      const _id = crypto.createHash('sha256').update(t).digest('hex').slice(0, 40);
      const r = await devices.deleteOne({ _id, userId: user._id });
      return r.deletedCount || 0;
    },
    /** Signing out ends pushes to that phone at once. */
    async forgetSession(sessionId) { if (sessionId) await devices.deleteMany({ sessionId }); },
    phonesOf: (userId) => devices.find({ userId }).toArray(),
    countPhones: () => devices.countDocuments({}),
    async test(user) {
      const list = await devices.find({ userId: user._id }).toArray();
      if (!list.length) return { phones: 0, sent: 0 };
      const sent = await sendTo(list, { kind: 'test', id: 'test', ref: '', title: 'Nextup hub', body: `Test notification for ${user.name}. Alerts will look like this, even with the screen off.`, tag: `test-${Date.now()}`, at: new Date().toISOString() });
      return { phones: list.length, sent };
    },
  };
}

module.exports = { createPush, parseAndroidConfig, parseServiceAccount, readJsonSetting };
