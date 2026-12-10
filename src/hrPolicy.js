'use strict';

/**
 * HR policy (since 1.17): leave types and their rules, comp offs, the work week, office hours and the
 * reimbursement settings, all decided by HR on the dashboard (HR → Policy) instead of being written in
 * the code. One document, collection hr_settings, _id "policy". Every save keeps the old version in
 * hr_policy_history (who, when, what it was), so a change can be looked up later.
 *
 *   GET /hr/policy            everyone signed in (people should know the rules); history for HR
 *   PUT /hr/policy            HR, founders, super user (perm hr.policy): the whole policy, checked
 *   GET /hr/policy/history    HR, founders, super user: the last 50 versions
 *
 * Leave modes (how a type gives days):
 *   monthly_carry  perMonth days each month; what is not used carries to the next month, until December.
 *                  On 1 January it starts again from zero (the rest lapses).
 *   monthly        perMonth days each month; what is not used that month lapses (no carry forward).
 *   yearly         perYear days on 1 January for the whole year; the rest lapses at year end.
 *   earned         no allowance: each day worked on a weekly off day or a company holiday earns a
 *                  credit (comp off). Credits may expire after compOff.expiryDays (0 = never).
 *   unlimited      no limit (unpaid leave).
 * A person who joined this year starts accruing in the month they joined.
 * halfDay: a request for one day may be half a day (0.5). Two half days of medical leave = one day.
 */

const express = require('express');
const { DEFAULT_ATTENDANCE, normaliseAttendance } = require('./attendanceRules');

const MODES = ['monthly_carry', 'monthly', 'yearly', 'earned', 'unlimited'];
const MODE_LABELS = {
  monthly_carry: 'Every month, carries forward until December',
  monthly: 'Every month, no carry forward',
  yearly: 'Once a year (1 January)',
  earned: 'Earned by working on an off day or holiday (comp off)',
  unlimited: 'No limit',
};
const BUILT_IN = ['casual', 'sick', 'comp_off', 'earned', 'unpaid'];

// Nextup's policy as of December 2026 (Dhirendra, 2026-12-08): 1 casual + 1 medical leave a month;
// casual carries forward month to month until December, medical does not; medical can be one full day
// or two half days; comp off for working on Sundays and holidays.
const DEFAULT_POLICY = {
  leaveTypes: [
    { key: 'casual', label: 'Casual leave', short: 'CL', mode: 'monthly_carry', perMonth: 1, perYear: 0, halfDay: true, active: true, paid: true },
    { key: 'sick', label: 'Medical leave', short: 'ML', mode: 'monthly', perMonth: 1, perYear: 0, halfDay: true, active: true, paid: true },
    { key: 'comp_off', label: 'Comp off', short: 'CO', mode: 'earned', perMonth: 0, perYear: 0, halfDay: true, active: true, paid: true },
    { key: 'earned', label: 'Earned leave', short: 'EL', mode: 'yearly', perMonth: 0, perYear: 15, halfDay: false, active: false, paid: true },
    { key: 'unpaid', label: 'Unpaid leave', short: 'LWP', mode: 'unlimited', perMonth: 0, perYear: 0, halfDay: true, active: true, paid: false },
  ],
  compOff: { enabled: true, weeklyOff: true, holidays: true, expiryDays: 0 },
  workDays: [1, 2, 3, 4, 5, 6],
  officeStart: '09:30',
  lateAfterMin: 15,
  halfDayHours: 4.5,
  reimbursement: {
    bikeRatePerKm: 4,
    submitWithinDays: 30,
    categories: ['Travel (bus / train / flight / cab)', 'Food', 'Lodging', 'Fuel', 'Tools and material', 'Courier', 'Phone and internet', 'Other'],
  },
  // Since 1.19: office Wi-Fi addresses, location for check-ins outside, known places (src/attendanceRules.js).
  attendance: DEFAULT_ATTENDANCE,
  notes: '',
};

const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const numIn = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const half = (n) => Math.round(n * 2) / 2;

/** Checks a policy sent by HR. Returns { value } or { error }. Unknown fields are dropped. */
function normalisePolicy(b, current) {
  const base = current || DEFAULT_POLICY;
  if (!b || typeof b !== 'object') return { error: 'Send the policy' };
  const out = structuredClone(base);
  if (b.leaveTypes !== undefined) {
    if (!Array.isArray(b.leaveTypes) || b.leaveTypes.length > 20) return { error: 'leaveTypes must be a list (at most 20)' };
    const seen = new Set();
    const list = [];
    for (const t of b.leaveTypes) {
      const label = str(t?.label, 40);
      if (!label) return { error: 'Every leave type needs a name' };
      let key = str(t?.key, 30).toLowerCase().replace(/[^a-z0-9_]/g, '_');
      if (!key) key = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'leave';
      if (seen.has(key)) return { error: `Two leave types have the same key (${key})` };
      seen.add(key);
      const mode = MODES.includes(t.mode) ? t.mode : null;
      if (!mode) return { error: `${label}: pick how it is given (${MODES.join(', ')})` };
      if (key === 'comp_off' && mode !== 'earned') return { error: 'Comp off is always earned by working on off days' };
      const perMonth = numIn(t.perMonth ?? 0, 0, 31);
      const perYear = numIn(t.perYear ?? 0, 0, 366);
      if (perMonth === null || perYear === null) return { error: `${label}: days must be between 0 and 31 a month (366 a year)` };
      if ((mode === 'monthly' || mode === 'monthly_carry') && !perMonth) return { error: `${label}: how many days a month?` };
      if (mode === 'yearly' && !perYear) return { error: `${label}: how many days a year?` };
      list.push({
        key, label, short: str(t.short, 6) || label.split(/\s+/).map((w) => w[0]).join('').toUpperCase().slice(0, 4), mode,
        perMonth: half(perMonth), perYear: half(perYear), halfDay: t.halfDay !== false, active: t.active !== false, paid: t.paid !== false,
      });
    }
    // Built-in types can be switched off but not removed: old requests still need their names.
    for (const k of BUILT_IN) if (!seen.has(k)) list.push({ ...(base.leaveTypes.find((x) => x.key === k) || DEFAULT_POLICY.leaveTypes.find((x) => x.key === k)), active: false });
    if (!list.some((t) => t.active)) return { error: 'Keep at least one leave type switched on' };
    out.leaveTypes = list;
  }
  if (b.compOff !== undefined) {
    const c = b.compOff || {};
    const exp = numIn(c.expiryDays ?? 0, 0, 3650);
    if (exp === null) return { error: 'Comp off expiry must be 0 (never) to 3650 days' };
    out.compOff = { enabled: c.enabled !== false, weeklyOff: c.weeklyOff !== false, holidays: c.holidays !== false, expiryDays: Math.floor(exp) };
  }
  if (b.workDays !== undefined) {
    const days = [...new Set((Array.isArray(b.workDays) ? b.workDays : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort();
    if (!days.length) return { error: 'Pick at least one working day' };
    out.workDays = days;
  }
  if (b.officeStart !== undefined) { const v = str(b.officeStart, 5); if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return { error: 'Office start must look like 09:30' }; out.officeStart = v; }
  if (b.lateAfterMin !== undefined) { const v = numIn(b.lateAfterMin, 0, 240); if (v === null) return { error: 'Late after must be 0 to 240 minutes' }; out.lateAfterMin = Math.floor(v); }
  if (b.halfDayHours !== undefined) { const v = numIn(b.halfDayHours, 1, 12); if (v === null) return { error: 'Half day hours must be 1 to 12' }; out.halfDayHours = Math.round(v * 4) / 4; }
  if (b.reimbursement !== undefined) {
    const r = b.reimbursement || {};
    const rate = numIn(r.bikeRatePerKm ?? base.reimbursement.bikeRatePerKm, 0, 1000);
    const within = numIn(r.submitWithinDays ?? base.reimbursement.submitWithinDays, 0, 365);
    if (rate === null) return { error: 'Bike rate per km must be 0 to 1000' };
    if (within === null) return { error: 'Submit within must be 0 (no limit) to 365 days' };
    const cats = Array.isArray(r.categories) ? [...new Set(r.categories.map((c) => str(c, 60)).filter(Boolean))].slice(0, 30) : base.reimbursement.categories;
    if (!cats.length) return { error: 'Keep at least one expense category' };
    out.reimbursement = { bikeRatePerKm: Math.round(rate * 100) / 100, submitWithinDays: Math.floor(within), categories: cats };
  }
  if (b.attendance !== undefined) {
    const r = normaliseAttendance(b.attendance, base.attendance || DEFAULT_ATTENDANCE);
    if (r.error) return { error: r.error };
    out.attendance = r.value;
  }
  if (b.notes !== undefined) out.notes = str(b.notes, 4000);
  return { value: out };
}

function createPolicy({ db, config, requireUser }) {
  const coll = db.collection('hr_settings');
  const history = db.collection('hr_policy_history');
  let cached = null;
  let cachedAt = 0;

  // The defaults take the work week and office hours from the server settings, as before 1.17.
  const defaults = () => ({
    ...structuredClone(DEFAULT_POLICY),
    workDays: (config.WORK_DAYS && config.WORK_DAYS.length ? config.WORK_DAYS : DEFAULT_POLICY.workDays).slice(),
    officeStart: config.OFFICE_START || DEFAULT_POLICY.officeStart,
    lateAfterMin: config.LATE_AFTER_MIN ?? DEFAULT_POLICY.lateAfterMin,
    halfDayHours: config.HALF_DAY_HOURS || DEFAULT_POLICY.halfDayHours,
  });

  /** The policy in force (kept in memory for 30 s; a save replaces it at once). */
  async function get() {
    if (cached && Date.now() - cachedAt < 30000) return cached;
    const doc = await coll.findOne({ _id: 'policy' });
    const d = defaults();
    const p = doc ? { ...d, ...doc, reimbursement: { ...d.reimbursement, ...(doc.reimbursement || {}) }, compOff: { ...d.compOff, ...(doc.compOff || {}) }, attendance: { ...d.attendance, ...(doc.attendance || {}) } } : { ...d, _id: 'policy', version: 0 };
    // Types added in a later version show up (switched off) in older saved policies.
    for (const t of d.leaveTypes) if (!p.leaveTypes.some((x) => x.key === t.key)) p.leaveTypes.push({ ...t, active: false });
    cached = p;
    cachedAt = Date.now();
    return p;
  }
  const officeStartMin = (p) => { const [h, m] = p.officeStart.split(':').map(Number); return h * 60 + (m || 0); };
  const typeOf = (p, key) => p.leaveTypes.find((t) => t.key === key) || null;

  const router = express.Router();
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const { can } = require('./permissions');

  router.get('/hr/policy', requireUser(), wrap(async (req, res) => {
    let p = await get();
    // The office's addresses and the places list are for HR: others only see how check-in works.
    if (!can(req.user, 'hr.policy') && p.attendance) {
      const a = p.attendance;
      p = { ...p, attendance: { officeNeedsNetwork: a.officeNeedsNetwork, outsideNeedsLocation: a.outsideNeedsLocation, gpsRule: a.gpsRule, officeNetworkCount: (a.officeNetworks || []).length, placeCount: (a.places || []).length } };
    }
    res.json({ policy: p, modes: MODES, modeLabels: MODE_LABELS, builtIn: BUILT_IN, canEdit: can(req.user, 'hr.policy') });
  }));
  router.put('/hr/policy', requireUser('hr.policy'), wrap(async (req, res) => {
    const current = await get();
    const { value, error } = normalisePolicy(req.body || {}, current);
    if (error) return res.status(400).json({ error });
    const now = new Date();
    const version = (current.version || 0) + 1;
    const { _id, ...old } = current;
    await history.insertOne({ _id: `v${version}-${now.getTime()}`, version: current.version || 0, policy: old, replacedAt: now, replacedBy: req.user.name, replacedById: req.user._id });
    const doc = { ...value, version, updatedAt: now, updatedBy: req.user.hidden ? 'Nextup' : req.user.name, updatedById: req.user._id };
    delete doc._id;
    delete doc.createdAt;
    // The whole policy is sent every time, so setting every field replaces it.
    await coll.updateOne({ _id: 'policy' }, { $set: doc }, { upsert: true });
    cached = null;
    res.json({ policy: await get() });
  }));
  router.get('/hr/policy/history', requireUser('hr.policy'), wrap(async (req, res) => {
    const list = await history.find({}).sort({ replacedAt: -1 }).limit(50).toArray();
    res.json({ history: list });
  }));

  return { router, get, officeStartMin, typeOf, forget: () => { cached = null; } };
}

module.exports = { createPolicy, normalisePolicy, DEFAULT_POLICY, MODES, MODE_LABELS, BUILT_IN };
