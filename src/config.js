'use strict';

const envFileFound = require('./loadEnv').loadEnv();

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// People sign in to the company dashboard with their own account (src/auth.js); what each
// role may do is in src/permissions.js. The routes the robots call stay open.
module.exports = {
  PORT: Number(process.env.PORT) || 4060,
  HOST: process.env.HOST || '0.0.0.0',
  MONGO_URL: (process.env.MONGO_URL || process.env.MONGODB_URI || '').trim(),
  MONGO_DB: process.env.MONGO_DB || 'nextup_support',
  envFileFound,
  // Optional Redis cache (Render Key Value: its Internal URL). Empty = no cache, MongoDB answers everything.
  REDIS_URL: (process.env.REDIS_URL || '').trim(),
  // How long a cached dashboard answer may live, in seconds. Changes clear it at once anyway.
  CACHE_TTL: num(process.env.CACHE_TTL, 60),
  // Optional phone alerts for new website enquiries and bug reports (see README → Alerts).
  TELEGRAM_BOT_TOKEN: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  TELEGRAM_CHAT_ID: (process.env.TELEGRAM_CHAT_ID || '').trim(),
  // Optional push notifications to the Android app (see README → Push notifications): the whole
  // google-services.json and the whole service-account key file from the Firebase console.
  FIREBASE_ANDROID_CONFIG: (process.env.FIREBASE_ANDROID_CONFIG || '').trim(),
  FIREBASE_SERVICE_ACCOUNT: (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim(),
  // Render's free plan sleeps after 15 minutes without visitors. true: the hub opens its own public
  // address every 10 minutes so it never does. Render sets RENDER_EXTERNAL_URL; elsewhere give the URL.
  KEEP_AWAKE_URL: (() => {
    const v = (process.env.KEEP_AWAKE || '').trim();
    if (/^https?:\/\//i.test(v)) return v.replace(/\/$/, '');
    return /^(1|true|yes|on)$/i.test(v) ? (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '') : '';
  })(),

  // ── Company dashboard: accounts ──
  // Used once, to create the first founder account on the dashboard's setup screen.
  // ADMIN_KEY (from version 1.2) is accepted for the same purpose.
  SETUP_KEY: (process.env.SETUP_KEY || '').trim(),
  ADMIN_KEY: (process.env.ADMIN_KEY || '').trim(),
  COMPANY_NAME: process.env.COMPANY_NAME || 'Nextup Robotics',
  // The secret super user: a hidden account above Founder, kept in step with these settings at
  // every start. Both set: it exists and can sign in. Either removed: it is switched off.
  SUPERUSER_EMAIL: (process.env.SUPERUSER_EMAIL || '').trim().toLowerCase(),
  SUPERUSER_PASSWORD: process.env.SUPERUSER_PASSWORD || '',
  SUPERUSER_NAME: (process.env.SUPERUSER_NAME || '').trim() || 'Administrator',
  // Bug, release, machine and app routes used by the dashboard. Off (default): they stay open as
  // before, so the EtherCAT tool, the mobile app and the GitHub Action keep working; roles still apply
  // to anyone signed in. On: the maintainer routes need a signed-in user, and the release script
  // sends RELEASE_TOKEN. Routes the robots call (report a bug, heartbeat, update records, read
  // published releases, a machine's own bugs) are never locked.
  // The inventory app without sign-in: on unless INVENTORY_OPEN=false. Anyone with the hub's address can then
  // read and change the inventory (only the inventory; everything else still needs a login).
  // Since 1.18 both are locked unless you open them on purpose: INVENTORY_OPEN=true lets anyone with the
  // address use the inventory without signing in; LOCK_BUG_ROUTES=false reopens the maintainer routes.
  INVENTORY_OPEN: /^(1|true|yes|on)$/i.test(process.env.INVENTORY_OPEN || ''),
  LOCK_BUG_ROUTES: !/^(0|false|no|off)$/i.test(process.env.LOCK_BUG_ROUTES || ''),
  // Optional: the robots' own routes then need X-Robot-Key with this value (see src/app.js, robotKey).
  ROBOT_KEY: (process.env.ROBOT_KEY || '').trim(),
  // Browser pages allowed to call the API besides your computer / office network and the Android app
  // (comma-separated, e.g. https://hub.nextuprobotics.com). * = any site, as before 1.18.
  CORS_ORIGINS: (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  // General limits per 5 minutes (on top of the sign-in limits): per signed-in person, per address otherwise.
  RATE_USER_5MIN: num(process.env.RATE_USER_5MIN, 3000),
  RATE_IP_5MIN: num(process.env.RATE_IP_5MIN, 1500),
  RELEASE_TOKEN: (process.env.RELEASE_TOKEN || '').trim(),

  // ── HR ──
  COMPANY_TZ: process.env.COMPANY_TZ || 'Asia/Kolkata',
  TZ_OFFSET_MIN: num(process.env.TZ_OFFSET_MIN, 330),                // used when HR types a check-in time
  WORK_DAYS: (process.env.WORK_DAYS || '1,2,3,4,5,6').split(',').map(Number).filter((n) => n >= 0 && n <= 6), // 0 = Sunday
  OFFICE_START: process.env.OFFICE_START || '09:30',
  OFFICE_START_MIN: (() => { const [h, m] = (process.env.OFFICE_START || '09:30').split(':').map(Number); return h * 60 + (m || 0); })(),
  LATE_AFTER_MIN: num(process.env.LATE_AFTER_MIN, 15),
  HALF_DAY_HOURS: Number(process.env.HALF_DAY_HOURS) || 4.5,
  // Days per calendar year. Unpaid leave has no limit.
  LEAVE_POLICY: { casual: num(process.env.LEAVE_CASUAL, 12), sick: num(process.env.LEAVE_SICK, 7), earned: num(process.env.LEAVE_EARNED, 15), unpaid: null },

  // ── Website contact form ──
  // Comma-separated sites allowed to post the form, e.g. https://nextuprobotics.com.
  // Empty = any site (fine for testing; set it once the website is live).
  CONTACT_ORIGINS: (process.env.CONTACT_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean),
  // Rate limits for the public form, per visitor address.
  CONTACT_BURST: num(process.env.CONTACT_BURST, 3),             // sends per 10 minutes
  CONTACT_DAILY: num(process.env.CONTACT_DAILY, 10),            // stored enquiries per 24 hours
  CONTACT_PER_EMAIL_DAILY: num(process.env.CONTACT_PER_EMAIL_DAILY, 5), // per email or phone per 24 hours
  // How many proxies sit in front of the server (Render: 1). Needed to see the visitor's
  // real address in X-Forwarded-For; a wrong value makes everyone share one limit.
  // Where an office check-in reads the visitor's address (src/attendanceRules.js): auto | req.ip | cf-connecting-ip | xff:N
  ATTENDANCE_IP_FROM: (process.env.ATTENDANCE_IP_FROM || 'auto').trim(),
  TRUST_PROXY: process.env.TRUST_PROXY === undefined ? 1 : (/^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY),
  // Visitor addresses are stored only as a salted hash. Defaults to the setup key, which is already secret.
  IP_SALT: process.env.IP_SALT || (process.env.SETUP_KEY || process.env.ADMIN_KEY || '').trim() || 'nextup-release-hub',
};
