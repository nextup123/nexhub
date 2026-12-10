'use strict';

const express = require('express');
const cors = require('cors');
const config = require('./config');
const { connect, setup } = require('./db');
const { createApp } = require('./app');
const { createCache } = require('./cache');
const { securityHeaders, corsOptions } = require('./security');

// The web server starts straight away, so Render's health check passes and
// /api/v1/health can say what is wrong while the database is not reachable.
// The API itself answers 503 until MongoDB is connected; connecting is retried.
// What this server can do, so the tool and the app can tell an older server apart.
const VERSION = require('../package.json').version;
const FEATURES = ['pictures', 'contact', 'accounts', 'hr', 'production', 'projects', 'cache', 'live', 'alerts', 'clients', 'equipment', 'software', 'import', 'inventory', 'assets', 'tickets', 'sync', 'push', 'security', 'attendance-proof'];
const cache = createCache({ url: config.REDIS_URL, ttl: config.CACHE_TTL });
if (!config.REDIS_URL) console.log('[HUB] REDIS_URL is not set: no cache, MongoDB answers every request.');
const state = { db: 'connecting', error: '', since: new Date().toISOString(), attempts: 0 };
let api = null;
let client = null;

const outer = express();
outer.disable('x-powered-by');
outer.set('trust proxy', config.TRUST_PROXY);
outer.use(securityHeaders);
// Browsers: the dashboard on your computer or office network, the Android app, the website form, and
// CORS_ORIGINS (src/security.js). Sign-in is a token in the Authorization header, never a cookie.
outer.use(cors(corsOptions(config, ['Retry-After', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Content-Disposition', 'ETag'])));
if (!config.SETUP_KEY && !config.ADMIN_KEY) console.warn('[HUB] SETUP_KEY is not set: the first founder account cannot be created until it is.');
outer.get(['/', '/api/v1/health'], (req, res) => {
  // Always 200 so Render keeps the service up and the page can show what is wrong.
  // Public, so it says only whether things work. The reason for a failure is in the Render logs.
  res.json({ ok: !!api, version: VERSION, features: FEATURES, db: state.db, cache: /connected$/.test(cache.status()) ? 'on' : (config.REDIS_URL ? 'not connected' : 'off'), time: new Date().toISOString() });
});
outer.use((req, res, next) => {
  if (api) return api(req, res, next);
  res.status(503).json({ error: `The server is running but the database is not ready (${state.db}). See the Render logs.` });
});

const server = outer.listen(config.PORT, config.HOST, () => console.log(`[HUB] version ${VERSION} listening on http://${config.HOST}:${config.PORT}/api/v1`));
if (config.envFileFound) console.log('[HUB] read settings from .env');
// Show where it connects, without the user name and password.
if (config.MONGO_URL) {
  const host = (config.MONGO_URL.match(/^[a-z+]+:\/\/(?:[^@/]*@)?([^/?]+)/i) || [])[1] || '?';
  console.log(`[HUB] database ${config.MONGO_DB} on ${host}`);
}

function explain(err) {
  const m = String(err && err.message || err);
  if (/bad auth|authentication failed/i.test(m)) return `MongoDB user name or password in MONGO_URL is wrong (${m})`;
  if (/ENOTFOUND|querySrv/i.test(m)) return `MongoDB address in MONGO_URL was not found (${m})`;
  if (/Server selection timed out|ECONNREFUSED|timed out/i.test(m)) return `MongoDB did not answer. On Atlas, open Network Access and allow 0.0.0.0/0 so Render can connect (${m})`;
  return m;
}

async function start() {
  if (!config.MONGO_URL) {
    state.db = 'not configured';
    state.error = config.envFileFound
      ? 'MONGO_URL is not set. The .env file was read but has no MONGO_URL line.'
      : 'MONGO_URL is not set. Put it in a .env file in the release_hub folder, or set it as an environment variable (on Render: Environment).';
    console.error(`[HUB] ${state.error}`);
    return;
  }
  for (;;) {
    state.attempts += 1;
    try {
      const c = await connect(config.MONGO_URL, config.MONGO_DB);
      client = c.client;
      const problems = await setup(c.db);
      problems.forEach((p) => console.warn(`[HUB] setup: ${p}`));
      const next = createApp({ db: c.db, cache });
      await next.locals.migrate().catch((e) => console.error(`[HUB] data update: ${e.message}`));
      await next.locals.ensureSuperuser().catch((e) => console.error(`[HUB] super user: ${e.message}`));
      api = next;
      state.db = 'connected';
      state.error = '';
      console.log(`[HUB] connected to MongoDB, database ${config.MONGO_DB}`);
      return;
    } catch (err) {
      state.db = 'not connected';
      state.error = explain(err);
      console.error(`[HUB] database connection failed (attempt ${state.attempts}): ${state.error}. Retrying in 10 s.`);
      if (client) await client.close().catch(() => {});
      client = null;
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
}
start();

// Keep Render's free instance awake: a visit to its own public address every 10 minutes counts as
// traffic. (While it is asleep nothing runs, so this only works from the moment it is up; it then
// stays up. An outside monitor such as UptimeRobot also wakes it and tells you when it is down.)
if (config.KEEP_AWAKE_URL) {
  const ping = () => fetch(`${config.KEEP_AWAKE_URL}/api/v1/health`, { signal: AbortSignal.timeout(30000) })
    .catch((err) => console.warn(`[HUB] keep-awake ping failed: ${err.message}`));
  setInterval(ping, 10 * 60 * 1000).unref();
  console.log(`[HUB] keep-awake: opening ${config.KEEP_AWAKE_URL}/api/v1/health every 10 minutes`);
} else if (process.env.KEEP_AWAKE) {
  console.warn('[HUB] KEEP_AWAKE is set but there is no address to ping: set KEEP_AWAKE to the full https:// address of the hub.');
}

const stop = async () => { server.close(); await cache.close(); if (client) await client.close().catch(() => {}); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
