'use strict';

/**
 * HR: attendance, leave, holidays and the company calendar.
 *
 * Attendance (one document per person per day, _id "<userId>:<YYYY-MM-DD>")
 *   Founders do not track attendance (since 1.14): they count as always present, are left out of the
 *   boards and month grids, and cannot check in. Their leave works as before (and shows on the calendar).
 *   POST /attendance/check-in        { mode: office|wfh|site, note, location: { lat, lng, accuracy } }   yourself, today
 *   POST /attendance/check-out       { note, location }
 *   GET  /attendance/network         is this request on the office Wi-Fi? (+ every address candidate, for HR)
 *   Since 1.19 every check-in proves where it came from (src/attendanceRules.js, rules in HR → Policy):
 *     office      only from an office Wi-Fi address (method "office_ip"), or with the phone's location inside a
 *                 place marked "office" (method "gps"). Until HR lists an address: allowed, method "unverified".
 *     site / wfh  the phone's location is required and kept (method "gps"), with the nearest known place and
 *                 the distance; far from every place is flagged (or refused, when HR picks "near_place").
 *     HR edits    method "hr".
 *   GET  /attendance/today           your day, plus who is in / on leave / not in yet (team for leads, everyone for HR and founders)
 *   GET  /attendance/month?month=2026-11&userId=   day-by-day grid with totals (scope by role)
 *   PUT  /attendance/:userId/:date   correct a day (HR, founder)
 *
 * Leave (since 1.17 the types, how many days they give and carry forward are HR's policy: src/hrPolicy.js)
 *   GET  /leave?scope=mine|approvals|all&status=&year=
 *   GET  /leave/balance?userId=&year=   per type: allowed so far, used, waiting, left (+ comp off credits)
 *   POST /leave                      { type, from, to, halfDay, halfOf: first|second, reason }
 *   GET  /leave/comp-offs?userId=    POST /leave/comp-offs (HR)    DELETE /leave/comp-offs/:id (HR)
 *   Checking in on a Sunday (weekly off) or a company holiday earns a comp off automatically.
 *   POST /leave/:id/decision         { decision: approve|reject, comment }  (team lead, HR, founder; not your own)
 *   POST /leave/:id/cancel           your own, while pending or not yet started
 *
 * Holidays and calendar
 *   GET    /holidays?year=   POST /holidays   DELETE /holidays/:id         (manage: HR, founder)
 *   GET    /calendar?from=&to=   holidays, events, who is on leave, robot target and dispatch dates
 *   POST   /events   PATCH /events/:id   DELETE /events/:id                (HR, founder, lead)
 */

const crypto = require('crypto');
const express = require('express');
const { can, isTop, hasLeadPowers, tracksAttendance } = require('./permissions');
const D = require('./dates');
const R = require('./attendanceRules');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));

// The built-in leave types. Since 1.17 HR decides which are on, how many days they give and how they
// carry forward (src/hrPolicy.js), and may add more.
const LEAVE_TYPES = ['casual', 'sick', 'comp_off', 'earned', 'unpaid'];
const LEAVE_LABELS = { casual: 'Casual leave', sick: 'Medical leave', comp_off: 'Comp off', earned: 'Earned leave', unpaid: 'Unpaid leave' };
const LEAVE_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'];
const ATTENDANCE_STATUSES = ['present', 'half_day', 'absent', 'leave', 'holiday'];
const MODES = ['office', 'wfh', 'site'];
const EVENT_KINDS = ['meeting', 'demo', 'dispatch', 'training', 'visit', 'other'];
const HOLIDAY_KINDS = ['national', 'festival', 'optional'];

function createHr({ db, config, requireUser, publicUser, policy }) {
  const users = db.collection('users');
  const attendance = db.collection('attendance');
  const leaves = db.collection('leave_requests');
  const holidays = db.collection('holidays');
  const events = db.collection('events');
  const units = db.collection('production_units');
  const compOffs = db.collection('comp_offs');
  const router = express.Router();
  const tz = config.COMPANY_TZ;
  // The work week comes from HR's policy; it is read again before every request (kept in memory 30 s).
  let workDays = new Set(config.WORK_DAYS);
  router.use(wrap(async (req, res, next) => { workDays = new Set((await policy.get()).workDays); next(); }));

  // ── Helpers ─────────────────────────────────────────────────
  const activeUsers = () => users.find({ active: { $ne: false }, hidden: { $ne: true } }).sort({ name: 1 }).toArray();
  /** People a lead (or an employee with lead powers) looks after: same team, not founders or HR, not themselves. */
  const isTeamMember = (lead, u) => !!lead.team && u.team === lead.team && u._id !== lead._id && !isTop(u);

  /** Whose leave this person may see: everyone (founders, HR), their team (leads who approve it), or only their own. */
  async function scopeUsers(viewer) {
    const all = await activeUsers();
    if (can(viewer, 'attendance.all')) return all;
    if (can(viewer, 'leave.approve_team') || can(viewer, 'attendance.team')) return all.filter((u) => u._id === viewer._id || isTeamMember(viewer, u));
    return all.filter((u) => u._id === viewer._id);
  }
  /**
   * Whose attendance this person may see (since 1.21, Dhirendra's rule): attendance is private. Founders, HR
   * and the super user see everyone's; everybody else, leads and lead powers included, only their own.
   */
  async function attendanceUsers(viewer) {
    const all = await activeUsers();
    if (can(viewer, 'attendance.all')) return all;
    if (can(viewer, 'attendance.team')) return all.filter((u) => u._id === viewer._id || isTeamMember(viewer, u));
    return all.filter((u) => u._id === viewer._id);
  }
  function canDecide(viewer, owner) {
    if (owner._id === viewer._id) return isTop(viewer) && can(viewer, 'leave.approve_all');
    if (isTop(owner) && !isTop(viewer)) return false;
    if (can(viewer, 'leave.approve_all')) return true;
    return can(viewer, 'leave.approve_team') && isTeamMember(viewer, owner) && ((owner.role === 'employee' && !hasLeadPowers(owner)) || owner.role === 'intern');
  }

  async function holidayMap(from, to) {
    const list = await holidays.find({ date: { $gte: from, $lte: to } }).toArray();
    return new Map(list.map((h) => [h.date, h]));
  }
  /** Working days between two dates (both included): not a weekly off day, not a holiday. */
  async function workingDays(from, to) {
    const hol = await holidayMap(from, to);
    return D.eachDay(from, to).filter((d) => workDays.has(D.weekday(d)) && !(hol.get(d) && hol.get(d).kind !== 'optional'));
  }
  const leaveDays = async (l) => (l.halfDay ? 0.5 : (await workingDays(l.from, l.to)).length);

  // ── Attendance ──────────────────────────────────────────────
  const dayId = (userId, date) => `${userId}:${date}`;
  const hoursBetween = (a, b) => (a && b ? Math.round(((new Date(b) - new Date(a)) / 3600000) * 100) / 100 : null);

  /**
   * Working on a weekly off day (Sunday) or a company holiday earns a comp off, if HR's policy says so.
   * One credit per person per day (_id "<userId>:<date>"); a credit HR added or removed by hand is left alone.
   */
  async function creditCompOff(user, date, days) {
    const p = await policy.get();
    if (!p.compOff.enabled || !tracksAttendance(user)) return null;
    const hol = (await holidayMap(date, date)).get(date);
    const offDay = !workDays.has(D.weekday(date));
    const holiday = hol && hol.kind !== 'optional';
    if (!((offDay && p.compOff.weeklyOff) || (holiday && p.compOff.holidays))) return null;
    const _id = `${user._id}:${date}`;
    const existing = await compOffs.findOne({ _id });
    if (existing && existing.source !== 'attendance') return existing;
    const now = new Date();
    const doc = { _id, userId: user._id, date, days, source: 'attendance', reason: holiday ? `Worked on ${hol.name}` : `Worked on ${D.weekday(date) === 0 ? 'Sunday' : 'a weekly off day'}`, createdAt: existing?.createdAt || now, updatedAt: now };
    await compOffs.updateOne({ _id }, { $set: doc }, { upsert: true });
    return doc;
  }
  async function dropAutoCompOff(userId, date) {
    await compOffs.deleteMany({ _id: `${userId}:${date}`, source: 'attendance' });
  }

  /**
   * How a check-in shows where it came from: the office Wi-Fi address, or the phone's location.
   * Returns { fields } to keep on the record, or { error, status, code } to refuse it.
   * lenient (check-out): never refuses, only records what it can.
   */
  function whereFrom(req, p, mode, { lenient = false } = {}) {
    const rules = { ...R.DEFAULT_ATTENDANCE, ...(p.attendance || {}) };
    const { ip } = R.clientAddress(req, config);
    const office = R.officeNetworkOf(rules, ip);
    const loc = R.parseLocation(req.body?.location);
    const gps = (l, kind) => {
      const near = R.nearestPlace(rules, l, kind ? { kind } : {});
      const lowAccuracy = l.accuracyM !== null && l.accuracyM > rules.maxAccuracyM;
      return {
        ...l,
        place: near ? near.name : null, placeKind: near ? near.kind : null, distanceM: near ? near.distanceM : null,
        inside: near ? near.inside : null,
        // Far from every known place (only when HR has listed some), or a rough fix: HR sees a flag.
        away: !!near && !near.inside, lowAccuracy,
      };
    };
    if (lenient) {
      if (office) return { fields: { method: 'office_ip', ip, network: office.label || office.ip } };
      if (loc) return { fields: { method: 'gps', location: gps(loc) } };
      return { fields: { method: 'none' } };
    }
    if (mode === 'office') {
      if (office) return { fields: { method: 'office_ip', ip, network: office.label || office.ip, onOfficeNetwork: true } };
      // Office Wi-Fi down, or its address changed: the phone's location inside a place marked "office".
      if (loc) {
        const near = R.nearestPlace(rules, loc, { kind: 'office' });
        if (near && near.inside) return { fields: { method: 'gps', location: gps(loc, 'office'), onOfficeNetwork: false } };
      }
      if (!rules.officeNetworks.length || !rules.officeNeedsNetwork) {
        return { fields: { method: rules.officeNetworks.length ? 'not_checked' : 'unverified', ip, ...(loc ? { location: gps(loc) } : {}), onOfficeNetwork: false } };
      }
      return {
        status: 403, code: 'not_office_network',
        error: loc
          ? 'You are not on the office Wi-Fi and your location is not at the office. Connect to the office Wi-Fi, or check in as Customer site or Work from home.'
          : 'You are not on the office Wi-Fi. Connect to it and try again, or check in as Customer site or Work from home (your phone will ask for your location).',
        extra: { ip },
      };
    }
    // Customer site or work from home: the phone's location.
    if (!loc) {
      if (rules.outsideNeedsLocation) {
        return { status: 400, code: 'location_required', error: 'Outside the office, check-in needs your location. Allow location for the Nextup app and try again.' };
      }
      return { fields: { method: office ? 'office_ip' : 'none', ...(office ? { ip, network: office.label || office.ip } : {}), onOfficeNetwork: !!office } };
    }
    const where = gps(loc);
    if (rules.gpsRule === 'near_place' && where.away) {
      return {
        status: 403, code: 'too_far',
        error: `You are ${(where.distanceM / 1000).toFixed(1)} km from the nearest known place (${where.place}). Check-in from here is not allowed: ask HR to add this site.`,
        extra: { nearest: { name: where.place, distanceM: where.distanceM } },
      };
    }
    return { fields: { method: 'gps', location: where, onOfficeNetwork: !!office } };
  }

  router.get('/attendance/network', requireUser('attendance.self'), wrap(async (req, res) => {
    const p = await policy.get();
    const rules = { ...R.DEFAULT_ATTENDANCE, ...(p.attendance || {}) };
    const { ip, source } = R.clientAddress(req, config);
    const office = R.officeNetworkOf(rules, ip);
    const body = {
      ip,
      onOfficeNetwork: !!office,
      network: office ? (office.label || office.ip) : null,
      officeConfigured: rules.officeNetworks.length > 0,
      officeNeedsNetwork: rules.officeNeedsNetwork,
      outsideNeedsLocation: rules.outsideNeedsLocation,
      gpsRule: rules.gpsRule,
      officePlaces: rules.places.filter((x) => x.kind === 'office').length,
    };
    // HR checks once, from the office, that the hub reads the right address (ATTENDANCE_IP_FROM).
    if (can(req.user, 'hr.policy')) body.debug = { source, setting: String(config.ATTENDANCE_IP_FROM || 'auto'), trustProxy: String(config.TRUST_PROXY), candidates: R.addressCandidates(req) };
    res.json(body);
  }));

  const ALWAYS_PRESENT = 'Founders do not track attendance: you are always counted as present. Leave still works as usual.';
  router.post('/attendance/check-in', requireUser('attendance.self'), wrap(async (req, res) => {
    if (!tracksAttendance(req.user)) return res.status(400).json({ error: ALWAYS_PRESENT, exempt: true });
    const date = D.todayIn(tz);
    const existing = await attendance.findOne({ _id: dayId(req.user._id, date) });
    if (existing && existing.checkIn) return res.status(409).json({ error: 'You already checked in today', record: existing });
    const now = new Date();
    const p = await policy.get();
    const mode = MODES.includes(req.body?.mode) ? req.body.mode : 'office';
    const proof = whereFrom(req, p, mode);
    if (proof.error) return res.status(proof.status).json({ error: proof.error, code: proof.code, ...(proof.extra || {}) });
    const late = D.minutesIn(tz, now) > policy.officeStartMin(p) + p.lateAfterMin && workDays.has(D.weekday(date));
    const record = {
      _id: dayId(req.user._id, date), userId: req.user._id, date, checkIn: now, checkOut: null, hours: null,
      mode, status: 'present', late,
      note: str(req.body?.note, 300), source: 'self', updatedAt: now,
      ...proof.fields,
    };
    await attendance.updateOne({ _id: record._id }, { $set: record }, { upsert: true });
    const compOff = await creditCompOff(req.user, date, 1);
    res.status(201).json({ record, compOff });
  }));

  router.post('/attendance/check-out', requireUser('attendance.self'), wrap(async (req, res) => {
    if (!tracksAttendance(req.user)) return res.status(400).json({ error: ALWAYS_PRESENT, exempt: true });
    const date = D.todayIn(tz);
    const rec = await attendance.findOne({ _id: dayId(req.user._id, date) });
    if (!rec || !rec.checkIn) return res.status(409).json({ error: 'Check in first' });
    if (rec.checkOut) return res.status(409).json({ error: 'You already checked out today', record: rec });
    const now = new Date();
    const hours = hoursBetween(rec.checkIn, now);
    const p = await policy.get();
    const set = { checkOut: now, hours, status: hours < p.halfDayHours ? 'half_day' : 'present', updatedAt: now };
    // Where the check-out came from is kept too, but never stops anyone from checking out.
    const out = whereFrom(req, p, rec.mode, { lenient: true });
    set.checkOutMethod = out.fields.method;
    if (out.fields.location) set.checkOutLocation = out.fields.location;
    if (out.fields.ip) set.checkOutIp = out.fields.ip;
    if (req.body?.note) set.note = [rec.note, str(req.body.note, 300)].filter(Boolean).join(' · ');
    await attendance.updateOne({ _id: rec._id }, { $set: set });
    // Less than a half day's work on an off day earns half a comp off.
    await creditCompOff(req.user, date, set.status === 'half_day' ? 0.5 : 1);
    res.json({ record: { ...rec, ...set } });
  }));

  /** Status of one person on one day, from their record, approved leave, holidays and the work week. */
  function dayStatus({ date, record, leave, holiday, today }) {
    if (record && record.status && record.source !== 'self' && !record.checkIn) return { status: record.status, note: record.note };
    if (record && record.checkIn) {
      return {
        status: record.status, checkIn: record.checkIn, checkOut: record.checkOut, hours: record.hours ?? null, mode: record.mode, late: record.late, note: record.note,
        // Since 1.19: how the check-in proved where it came from.
        method: record.method || (record.source === 'hr' ? 'hr' : 'none'), network: record.network || null, location: record.location || null,
        checkOutMethod: record.checkOutMethod || null, checkOutLocation: record.checkOutLocation || null,
      };
    }
    if (holiday && holiday.kind !== 'optional') return { status: 'holiday', label: holiday.name };
    if (leave) return { status: 'leave', leaveType: leave.type, halfDay: leave.halfDay };
    if (!workDays.has(D.weekday(date))) return { status: 'off' };
    if (date > today) return { status: 'upcoming' };
    if (date === today) return { status: 'not_in' };
    return { status: 'absent' };
  }

  async function grid(people, from, to) {
    const ids = people.map((u) => u._id);
    const [records, leaveList, hol] = await Promise.all([
      attendance.find({ userId: { $in: ids }, date: { $gte: from, $lte: to } }).toArray(),
      leaves.find({ userId: { $in: ids }, status: 'approved', from: { $lte: to }, to: { $gte: from } }).toArray(),
      holidayMap(from, to),
    ]);
    const rec = new Map(records.map((r) => [r._id, r]));
    const today = D.todayIn(tz);
    const days = D.eachDay(from, to);
    return people.map((u) => {
      const mine = leaveList.filter((l) => l.userId === u._id);
      const cells = {};
      const totals = { present: 0, half_day: 0, absent: 0, leave: 0, late: 0, wfh: 0, hours: 0, officeIp: 0, gps: 0, flagged: 0 };
      for (const date of days) {
        const leave = mine.find((l) => l.from <= date && l.to >= date);
        const c = dayStatus({ date, record: rec.get(dayId(u._id, date)), leave, holiday: hol.get(date), today });
        cells[date] = c;
        if (c.status in totals) totals[c.status] += 1;
        if (c.late) totals.late += 1;
        if (c.mode === 'wfh') totals.wfh += 1;
        if (c.method === 'office_ip') totals.officeIp += 1;
        if (c.method === 'gps') totals.gps += 1;
        if (c.location && (c.location.away || c.location.lowAccuracy)) totals.flagged += 1;
        if (c.hours) totals.hours += c.hours;
      }
      totals.hours = Math.round(totals.hours * 10) / 10;
      return { user: { _id: u._id, name: u.name, team: u.team, role: u.role, title: u.title }, days: cells, totals };
    });
  }

  router.get('/attendance/today', requireUser('attendance.self'), wrap(async (req, res) => {
    const today = D.todayIn(tz);
    const people = (await attendanceUsers(req.user)).filter((u) => tracksAttendance(u) || u._id === req.user._id);
    const rows = await grid(people, today, today);
    const mine = rows.find((r) => r.user._id === req.user._id);
    const exempt = !tracksAttendance(req.user);
    const record = exempt ? null : await attendance.findOne({ _id: dayId(req.user._id, today) });
    const others = rows.filter((r) => r.user._id !== req.user._id).map((r) => ({ user: r.user, ...r.days[today] }));
    const count = (s) => others.filter((o) => o.status === s).length;
    res.json({
      date: today,
      officeStart: (await policy.get()).officeStart,
      // A founder: always present, unless on leave today.
      me: exempt ? { record: null, exempt: true, status: mine && mine.days[today].status === 'leave' ? 'leave' : 'present', ...(mine && mine.days[today].status === 'leave' ? { leaveType: mine.days[today].leaveType } : {}) } : { record, ...(mine ? mine.days[today] : {}) },
      board: others,
      counts: { present: count('present') + count('half_day'), leave: count('leave'), notIn: count('not_in'), total: others.length },
    });
  }));

  router.get('/attendance/month', requireUser('attendance.self'), wrap(async (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : D.todayIn(tz).slice(0, 7);
    const { from, to } = D.monthRange(month);
    let people = (await attendanceUsers(req.user)).filter(tracksAttendance);
    if (req.query.userId) people = people.filter((u) => u._id === String(req.query.userId));
    if (req.query.team) people = people.filter((u) => u.team === String(req.query.team));
    const [rows, hol] = await Promise.all([grid(people, from, to), holidayMap(from, to)]);
    res.json({
      month, from, to, today: D.todayIn(tz),
      days: D.eachDay(from, to).map((date) => ({ date, weekday: D.weekday(date), workday: workDays.has(D.weekday(date)), holiday: hol.get(date)?.name || null })),
      people: rows || [],
      canEdit: can(req.user, 'attendance.edit'),
      exempt: !tracksAttendance(req.user),
    });
  }));

  router.put('/attendance/:userId/:date', requireUser('attendance.edit'), wrap(async (req, res) => {
    const { userId, date } = req.params;
    if (!D.isDate(date)) return res.status(400).json({ error: 'date must look like 2026-11-18' });
    const u = await users.findOne({ _id: userId, hidden: { $ne: true } });
    if (!u) return res.status(404).json({ error: 'Person not found' });
    if (!tracksAttendance(u)) return res.status(400).json({ error: `${u.name} is a founder: founders do not track attendance` });
    const b = req.body || {};
    if (b.clear === true) {
      await attendance.deleteOne({ _id: dayId(userId, date) });
      await dropAutoCompOff(userId, date);
      return res.json({ ok: true });
    }
    if (!ATTENDANCE_STATUSES.includes(b.status)) return res.status(400).json({ error: `status must be one of ${ATTENDANCE_STATUSES.join(', ')}` });
    const at = (t) => (/^\d{2}:\d{2}$/.test(str(t, 5)) ? new Date(new Date(`${date}T${t}:00Z`).getTime() - config.TZ_OFFSET_MIN * 60000) : null);
    const checkIn = at(b.checkIn);
    const checkOut = at(b.checkOut);
    const record = {
      _id: dayId(userId, date), userId, date, status: b.status, checkIn, checkOut, hours: hoursBetween(checkIn, checkOut),
      mode: MODES.includes(b.mode) ? b.mode : 'office', late: false, note: str(b.note, 300), source: 'hr', method: 'hr', editedBy: req.user.name, updatedAt: new Date(),
    };
    await attendance.updateOne({ _id: record._id }, { $set: record }, { upsert: true });
    // HR marking someone present on a Sunday or holiday gives the comp off too; anything else takes an automatic one back.
    if (b.status === 'present' || b.status === 'half_day') await creditCompOff(u, date, b.status === 'half_day' ? 0.5 : 1);
    else await dropAutoCompOff(userId, date);
    res.json({ record });
  }));

  // ── Leave ───────────────────────────────────────────────────
  // How many days each type gives, and whether they carry forward, is HR's policy (src/hrPolicy.js).
  const monthOf = (d) => d.slice(0, 7);
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const monthName = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
  const fmtDays = (n) => `${n} day${n === 1 ? '' : 's'}`;

  /** Days of one request in each month: { '2026-12': 1.5 }. */
  function daysByMonth(l, wd, hol) {
    const out = {};
    if (l.halfDay) { out[monthOf(l.from)] = 0.5; return out; }
    for (const d of D.eachDay(l.from, l.to)) {
      if (!wd.has(D.weekday(d)) || (hol.get(d) && hol.get(d).kind !== 'optional')) continue;
      out[monthOf(d)] = (out[monthOf(d)] || 0) + 1;
    }
    return out;
  }
  /** First month (1–12) of `year` that gives leave to this person: the month they joined, if this year. */
  function startMonth(u, year) {
    const j = u?.hr?.joinedOn;
    if (!j || !D.isDate(j) || j.slice(0, 4) < year) return 1;
    if (j.slice(0, 4) > year) return 13;
    return Number(j.slice(5, 7));
  }
  /** approved + pending requests of one type in a year, as month → days (approved and pending apart). */
  async function usage(userId, type, year, p, excludeId) {
    const from = `${year}-01-01`;
    const to = `${year}-12-31`;
    const [list, hol] = await Promise.all([
      leaves.find({ userId, type, status: { $in: ['approved', 'pending'] }, from: { $lte: to }, to: { $gte: from } }).toArray(),
      holidayMap(from, to),
    ]);
    const wd = new Set(p.workDays);
    const used = {};
    const pending = {};
    for (const l of list) {
      if (l._id === excludeId) continue;
      for (const [m, n] of Object.entries(daysByMonth(l, wd, hol))) {
        if (m.slice(0, 4) !== year) continue;
        const bucket = l.status === 'approved' ? used : pending;
        bucket[m] = (bucket[m] || 0) + n;
      }
    }
    return { used, pending };
  }
  const sum = (o, pred = () => true) => Object.entries(o).filter(([m]) => pred(m)).reduce((t, [, n]) => t + n, 0);
  const ym = (year, m) => `${year}-${String(m).padStart(2, '0')}`;

  /** Comp off: credits earned (worked on an off day or holiday) minus comp off taken; oldest credits used first. */
  async function compOffBalance(userId, p, today) {
    const [credits, taken] = await Promise.all([
      compOffs.find({ userId, days: { $gt: 0 } }).sort({ date: 1 }).toArray(),
      leaves.find({ userId, type: 'comp_off', status: { $in: ['approved', 'pending'] } }).toArray(),
    ]);
    const usedDays = taken.filter((l) => l.status === 'approved').reduce((t, l) => t + (l.days || 0), 0);
    const pendingDays = taken.filter((l) => l.status === 'pending').reduce((t, l) => t + (l.days || 0), 0);
    let toCover = usedDays + pendingDays;
    let available = 0;
    let expired = 0;
    const expiry = p.compOff.expiryDays || 0;
    const live = [];
    for (const c of credits) {
      const take = Math.min(c.days, toCover);
      toCover -= take;
      const rest = c.days - take;
      if (!rest) continue;
      const expiresOn = expiry ? D.addDays(c.date, expiry) : null;
      if (expiresOn && expiresOn < today) expired += rest;
      else { available += rest; live.push({ date: c.date, days: rest, expiresOn }); }
    }
    const earned = credits.reduce((t, c) => t + c.days, 0);
    return { earned, used: usedDays, pending: pendingDays, left: available, expired, credits: live.slice(0, 20) };
  }

  async function balance(userId, year) {
    const p = await policy.get();
    const u = await users.findOne({ _id: userId }, { projection: { hr: 1 } });
    const today = D.todayIn(tz);
    const start = startMonth(u, year);
    const nowMonth = year < today.slice(0, 4) ? 12 : year > today.slice(0, 4) ? 1 : Number(today.slice(5, 7));
    const out = {};
    for (const t of p.leaveTypes) {
      if (!t.active && !(await leaves.findOne({ userId, type: t.key, from: { $lte: `${year}-12-31` }, to: { $gte: `${year}-01-01` } }, { projection: { _id: 1 } }))) continue;
      const base = { key: t.key, label: t.label, short: t.short, mode: t.mode, halfDay: t.halfDay, active: t.active };
      if (t.mode === 'earned') {
        const c = await compOffBalance(userId, p, today);
        out[t.key] = { ...base, allowed: c.earned, used: c.used, pending: c.pending, left: c.left, expired: c.expired, credits: c.credits };
        continue;
      }
      const { used, pending } = await usage(userId, t.key, year, p);
      const usedYear = sum(used);
      const pendingYear = sum(pending);
      if (t.mode === 'unlimited') { out[t.key] = { ...base, allowed: null, used: usedYear, pending: pendingYear, left: null }; continue; }
      if (t.mode === 'yearly') {
        out[t.key] = { ...base, allowed: t.perYear, yearTotal: t.perYear, used: usedYear, pending: pendingYear, left: t.perYear - usedYear - pendingYear };
        continue;
      }
      const months = Math.max(0, nowMonth - start + 1);
      const yearTotal = t.perMonth * Math.max(0, 12 - start + 1);
      if (t.mode === 'monthly') {
        const m = ym(year, nowMonth);
        const allowed = nowMonth >= start ? t.perMonth : 0;
        out[t.key] = { ...base, perMonth: t.perMonth, month: m, allowed, yearTotal, used: used[m] || 0, pending: pending[m] || 0, left: allowed - (used[m] || 0) - (pending[m] || 0), usedYear, pendingYear };
        continue;
      }
      // monthly_carry: what has built up so far this year, minus what was taken up to this month.
      const upTo = (m) => m <= ym(year, nowMonth);
      const accrued = t.perMonth * months;
      const u0 = sum(used, upTo);
      const p0 = sum(pending, upTo);
      out[t.key] = { ...base, perMonth: t.perMonth, allowed: accrued, yearTotal, used: u0, pending: p0, left: accrued - u0 - p0, bookedAhead: usedYear + pendingYear - u0 - p0, usedYear, pendingYear };
    }
    return out;
  }

  /** Can this request be given under the policy? Returns an error message or null. */
  async function checkAllowance(user, t, req, p, excludeId) {
    if (t.mode === 'unlimited') return null;
    const hol = await holidayMap(`${req.from.slice(0, 4)}-01-01`, `${req.to.slice(0, 4)}-12-31`);
    const want = daysByMonth(req, new Set(p.workDays), hol);
    if (t.mode === 'earned') {
      const c = await compOffBalance(user._id, p, D.todayIn(tz));
      const total = sum(want);
      if (c.left < total) return c.left ? `Only ${fmtDays(c.left)} of comp off available` : 'No comp off available. Comp off is earned by working on a Sunday or a holiday.';
      return null;
    }
    const years = [...new Set(Object.keys(want).map((m) => m.slice(0, 4)))];
    for (const year of years) {
      const { used, pending } = await usage(user._id, t.key, year, p, excludeId);
      const have = {};
      for (const o of [used, pending]) for (const [m, n] of Object.entries(o)) have[m] = (have[m] || 0) + n;
      const mine = Object.fromEntries(Object.entries(want).filter(([m]) => m.startsWith(year)));
      const start = startMonth(user, year);
      const firstAsked = Math.min(...Object.keys(mine).map((m) => Number(m.slice(5, 7))));
      if (firstAsked < start) return `${t.label} starts from the month you joined`;
      if (t.mode === 'yearly') {
        const left = t.perYear - sum(have);
        if (left < sum(mine)) return `Only ${fmtDays(Math.max(0, left))} of ${t.label.toLowerCase()} left in ${year}`;
      } else if (t.mode === 'monthly') {
        for (const [m, n] of Object.entries(mine)) {
          const left = t.perMonth - (have[m] || 0);
          if (left < n) return `Only ${fmtDays(Math.max(0, left))} of ${t.label.toLowerCase()} left in ${monthName(m)} (${fmtDays(t.perMonth)} a month, not carried forward)`;
        }
      } else if (t.mode === 'monthly_carry') {
        // Every month from the first one asked to December must stay within what has built up by then.
        let cum = 0;
        for (let m = 1; m <= 12; m++) {
          const k = ym(year, m);
          cum += (have[k] || 0) + (mine[k] || 0);
          if (m < firstAsked) continue;
          const built = t.perMonth * Math.max(0, m - start + 1);
          if (cum > built) {
            const k0 = ym(year, firstAsked);
            let before = 0;
            for (let x = 1; x <= firstAsked; x++) before += have[ym(year, x)] || 0;
            const avail = t.perMonth * Math.max(0, firstAsked - start + 1) - before;
            return `Only ${fmtDays(Math.max(0, avail))} of ${t.label.toLowerCase()} available by ${monthName(k0)} (${fmtDays(t.perMonth)} a month, unused days carry forward until December)`;
          }
        }
      }
    }
    return null;
  }

  /** What a viewer sees of a leave request: the reason only if it is theirs or theirs to decide. */
  function leaveView(l, viewer, owner) {
    const mine = l.userId === viewer._id;
    const decider = owner && canDecide(viewer, owner);
    const out = { ...l, user: owner ? { _id: owner._id, name: owner.name, team: owner.team, role: owner.role } : null, canDecide: !!decider && l.status === 'pending', mine };
    if (!mine && !decider && !can(viewer, 'leave.approve_all')) { delete out.reason; delete out.comment; }
    return out;
  }
  async function typeList() {
    const p = await policy.get();
    return { types: p.leaveTypes.filter((t) => t.active).map((t) => t.key), labels: Object.fromEntries(p.leaveTypes.map((t) => [t.key, t.label])), leaveTypes: p.leaveTypes };
  }

  router.get('/leave', requireUser('leave.self'), wrap(async (req, res) => {
    const scope = String(req.query.scope || 'mine');
    const people = await scopeUsers(req.user);
    const byId = new Map((await activeUsers()).map((u) => [u._id, u]));
    const filter = {};
    if (scope === 'mine') filter.userId = req.user._id;
    else filter.userId = { $in: people.map((u) => u._id) };
    if (req.query.status) filter.status = { $in: String(req.query.status).split(',') };
    if (req.query.year) { const y = String(req.query.year); filter.from = { $lte: `${y}-12-31` }; filter.to = { $gte: `${y}-01-01` }; }
    let list = await leaves.find(filter).sort({ createdAt: -1 }).limit(500).toArray();
    list = list.map((l) => leaveView(l, req.user, byId.get(l.userId)));
    if (scope === 'approvals') list = list.filter((l) => l.canDecide);
    res.json({ leave: list, ...(await typeList()) });
  }));

  router.get('/leave/balance', requireUser('leave.self'), wrap(async (req, res) => {
    const year = /^\d{4}$/.test(String(req.query.year)) ? String(req.query.year) : D.todayIn(tz).slice(0, 4);
    const userId = String(req.query.userId || req.user._id);
    if (userId !== req.user._id && !(await scopeUsers(req.user)).some((u) => u._id === userId)) return res.status(403).json({ error: 'Your role does not allow this' });
    const { labels } = await typeList();
    res.json({ year, userId, balance: await balance(userId, year), labels });
  }));

  router.post('/leave', requireUser('leave.self'), wrap(async (req, res) => {
    const b = req.body || {};
    const p = await policy.get();
    const t = policy.typeOf(p, str(b.type, 30));
    if (!t || !t.active) return res.status(400).json({ error: `type must be one of ${p.leaveTypes.filter((x) => x.active).map((x) => x.key).join(', ')}` });
    const from = str(b.from, 10);
    const to = str(b.to, 10) || from;
    if (!D.isDate(from) || !D.isDate(to) || to < from) return res.status(400).json({ error: 'Pick a start and end date (the end on or after the start)' });
    if (D.eachDay(from, to).length > 90) return res.status(400).json({ error: 'A leave request can cover at most 90 days. Split it up.' });
    const halfDay = b.halfDay === true && from === to;
    if (halfDay && !t.halfDay) return res.status(400).json({ error: `${t.label} cannot be taken as half a day` });
    const halfOf = halfDay ? (b.halfOf === 'second' ? 'second' : 'first') : null;
    const days = halfDay ? ((await workingDays(from, to)).length ? 0.5 : 0) : (await workingDays(from, to)).length;
    if (!days) return res.status(400).json({ error: 'Those dates are all holidays or weekly offs' });
    const overlap = await leaves.findOne({ userId: req.user._id, status: { $in: ['pending', 'approved'] }, from: { $lte: to }, to: { $gte: from } });
    // Two half days on the same date (morning and afternoon) are allowed; anything else that overlaps is not.
    const halves = overlap && halfDay && overlap.halfDay && overlap.from === from && overlap.halfOf && overlap.halfOf !== halfOf
      && !(await leaves.findOne({ userId: req.user._id, status: { $in: ['pending', 'approved'] }, from, halfOf }));
    if (overlap && !halves) return res.status(409).json({ error: `You already have leave from ${overlap.from} to ${overlap.to}` });
    const short = await checkAllowance(req.user, t, { from, to, halfDay }, p);
    if (short) return res.status(400).json({ error: short });
    const now = new Date();
    const doc = { _id: crypto.randomUUID(), userId: req.user._id, type: t.key, typeLabel: t.label, from, to, halfDay, halfOf, days, reason: str(b.reason, 1000), status: 'pending', decidedBy: null, decidedAt: null, comment: '', createdAt: now, updatedAt: now };
    await leaves.insertOne(doc);
    res.status(201).json({ leave: leaveView(doc, req.user, req.user) });
  }));

  router.post('/leave/:id/decision', requireUser('leave.self'), wrap(async (req, res) => {
    const l = await leaves.findOne({ _id: String(req.params.id) });
    if (!l) return res.status(404).json({ error: 'Leave request not found' });
    const owner = await users.findOne({ _id: l.userId });
    if (!owner || !canDecide(req.user, owner)) return res.status(403).json({ error: 'You cannot decide this request' });
    if (l.status !== 'pending') return res.status(409).json({ error: `This request is already ${l.status}` });
    const decision = req.body?.decision;
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'decision must be approve or reject' });
    const set = { status: decision === 'approve' ? 'approved' : 'rejected', decidedBy: req.user.name, decidedById: req.user._id, decidedAt: new Date(), comment: str(req.body.comment, 500), updatedAt: new Date() };
    await leaves.updateOne({ _id: l._id }, { $set: set });
    res.json({ leave: leaveView({ ...l, ...set }, req.user, owner) });
  }));

  router.post('/leave/:id/cancel', requireUser('leave.self'), wrap(async (req, res) => {
    const l = await leaves.findOne({ _id: String(req.params.id) });
    if (!l || l.userId !== req.user._id) return res.status(404).json({ error: 'Leave request not found' });
    if (!['pending', 'approved'].includes(l.status)) return res.status(409).json({ error: `This request is already ${l.status}` });
    if (l.status === 'approved' && l.from <= D.todayIn(tz)) return res.status(409).json({ error: 'This leave has started. Ask HR to change it.' });
    await leaves.updateOne({ _id: l._id }, { $set: { status: 'cancelled', updatedAt: new Date() } });
    res.json({ ok: true });
  }));

  // ── Comp offs ───────────────────────────────────────────────
  //   GET    /leave/comp-offs?userId=      credits (yours; your team for leads; anyone for HR)
  //   POST   /leave/comp-offs              { userId, date, days: 0.5|1, note }   HR adds one by hand
  //   DELETE /leave/comp-offs/:id          HR removes one (a credit given by mistake)
  router.get('/leave/comp-offs', requireUser('leave.self'), wrap(async (req, res) => {
    const userId = String(req.query.userId || req.user._id);
    if (userId !== req.user._id && !(await scopeUsers(req.user)).some((u) => u._id === userId)) return res.status(403).json({ error: 'Your role does not allow this' });
    const p = await policy.get();
    const list = await compOffs.find({ userId }).sort({ date: -1 }).limit(200).toArray();
    res.json({ compOffs: list, balance: await compOffBalance(userId, p, D.todayIn(tz)), canEdit: can(req.user, 'hr.policy') });
  }));
  router.post('/leave/comp-offs', requireUser('hr.policy'), wrap(async (req, res) => {
    const b = req.body || {};
    const u = await users.findOne({ _id: str(b.userId, 60), hidden: { $ne: true }, deleted: { $ne: true } });
    if (!u) return res.status(404).json({ error: 'Person not found' });
    const date = str(b.date, 10);
    if (!D.isDate(date)) return res.status(400).json({ error: 'date must look like 2026-12-06' });
    const days = Number(b.days) === 0.5 ? 0.5 : 1;
    const doc = { _id: `${u._id}:${date}`, userId: u._id, date, days, source: 'hr', reason: str(b.note, 300) || 'Added by HR', by: req.user.name, createdAt: new Date(), updatedAt: new Date() };
    await compOffs.updateOne({ _id: doc._id }, { $set: doc }, { upsert: true });
    res.status(201).json({ compOff: doc });
  }));
  router.delete('/leave/comp-offs/:id', requireUser('hr.policy'), wrap(async (req, res) => {
    const r = await compOffs.deleteOne({ _id: String(req.params.id) });
    if (!r.deletedCount) return res.status(404).json({ error: 'Comp off not found' });
    res.json({ ok: true });
  }));

  // ── Holidays ────────────────────────────────────────────────
  router.get('/holidays', requireUser('calendar.view'), wrap(async (req, res) => {
    const year = /^\d{4}$/.test(String(req.query.year)) ? String(req.query.year) : D.todayIn(tz).slice(0, 4);
    res.json({ year, holidays: await holidays.find({ date: { $gte: `${year}-01-01`, $lte: `${year}-12-31` } }).sort({ date: 1 }).toArray() });
  }));
  router.post('/holidays', requireUser('holidays.manage'), wrap(async (req, res) => {
    const date = str(req.body?.date, 10);
    const name = str(req.body?.name, 80);
    if (!D.isDate(date) || !name) return res.status(400).json({ error: 'A date and a name are required' });
    if (await holidays.findOne({ date })) return res.status(409).json({ error: 'There is already a holiday on that date' });
    const doc = { _id: crypto.randomUUID(), date, name, kind: HOLIDAY_KINDS.includes(req.body.kind) ? req.body.kind : 'festival', createdBy: req.user.name, createdAt: new Date() };
    await holidays.insertOne(doc);
    res.status(201).json({ holiday: doc });
  }));
  router.delete('/holidays/:id', requireUser('holidays.manage'), wrap(async (req, res) => {
    const r = await holidays.deleteOne({ _id: String(req.params.id) });
    if (!r.deletedCount) return res.status(404).json({ error: 'Holiday not found' });
    res.json({ ok: true });
  }));

  // ── Events and the calendar ─────────────────────────────────
  function normaliseEvent(b, partial) {
    const out = {};
    if (!partial || b.title !== undefined) { out.title = str(b.title, 120); if (!out.title) return { error: 'A title is required' }; }
    if (!partial || b.date !== undefined) { out.date = str(b.date, 10); if (!D.isDate(out.date)) return { error: 'date must look like 2026-11-18' }; }
    if (b.endDate !== undefined) { const e = str(b.endDate, 10); out.endDate = D.isDate(e) && e >= (out.date || '') ? e : null; }
    if (b.time !== undefined) out.time = /^\d{2}:\d{2}$/.test(str(b.time, 5)) ? str(b.time, 5) : '';
    if (b.kind !== undefined || !partial) out.kind = EVENT_KINDS.includes(b.kind) ? b.kind : 'other';
    if (b.description !== undefined) out.description = str(b.description, 1000);
    if (b.location !== undefined) out.location = str(b.location, 120);
    return { value: out };
  }
  router.post('/events', requireUser('calendar.manage'), wrap(async (req, res) => {
    const { value, error } = normaliseEvent(req.body || {}, false);
    if (error) return res.status(400).json({ error });
    const doc = { _id: crypto.randomUUID(), endDate: null, time: '', description: '', location: '', ...value, createdBy: req.user.name, createdById: req.user._id, createdAt: new Date() };
    await events.insertOne(doc);
    res.status(201).json({ event: doc });
  }));
  const ownsEvent = (u, e) => e.createdById === u._id || isTop(u) || u.role === 'hr';
  router.patch('/events/:id', requireUser('calendar.manage'), wrap(async (req, res) => {
    const e = await events.findOne({ _id: String(req.params.id) });
    if (!e) return res.status(404).json({ error: 'Event not found' });
    if (!ownsEvent(req.user, e)) return res.status(403).json({ error: 'Only whoever added it, HR or a founder can change this' });
    const { value, error } = normaliseEvent(req.body || {}, true);
    if (error) return res.status(400).json({ error });
    await events.updateOne({ _id: e._id }, { $set: value });
    res.json({ event: { ...e, ...value } });
  }));
  router.delete('/events/:id', requireUser('calendar.manage'), wrap(async (req, res) => {
    const e = await events.findOne({ _id: String(req.params.id) });
    if (!e) return res.status(404).json({ error: 'Event not found' });
    if (!ownsEvent(req.user, e)) return res.status(403).json({ error: 'Only whoever added it, HR or a founder can delete this' });
    await events.deleteOne({ _id: e._id });
    res.json({ ok: true });
  }));

  router.get('/calendar', requireUser('calendar.view'), wrap(async (req, res) => {
    const today = D.todayIn(tz);
    const from = D.isDate(String(req.query.from)) ? String(req.query.from) : `${today.slice(0, 7)}-01`;
    let to = D.isDate(String(req.query.to)) ? String(req.query.to) : D.monthRange(today.slice(0, 7)).to;
    if (D.eachDay(from, to).length > 120) to = D.addDays(from, 119);
    const byId = new Map((await activeUsers()).map((u) => [u._id, u]));
    const [hol, ev, lv, un] = await Promise.all([
      holidays.find({ date: { $gte: from, $lte: to } }).toArray(),
      events.find({ date: { $lte: to } }).toArray(),
      leaves.find({ status: 'approved', from: { $lte: to }, to: { $gte: from } }).toArray(),
      can(req.user, 'production.view') ? units.find({}, { projection: { serial: 1, model: 1, targetDate: 1, dispatchedOn: 1, installedOn: 1 } }).toArray() : [],
    ]);
    // Site visits of projects, for those who see projects.
    let visits = [];
    if (can(req.user, 'projects.view')) {
      const vs = await db.collection('project_entries').find({ kind: 'visit', date: { $gte: D.addDays(from, -14), $lte: to } }).toArray();
      const ps = new Map((await db.collection('projects').find({ _id: { $in: [...new Set(vs.map((v) => v.projectId))] } }, { projection: { ref: 1, name: 1 } }).toArray()).map((p) => [p._id, p]));
      visits = vs.filter((v) => ps.has(v.projectId) && (v.endDate || v.date) >= from).map((v) => ({
        type: 'visit', id: v._id, projectId: v.projectId, date: v.date, endDate: v.endDate || v.date,
        title: `${ps.get(v.projectId).name}: site visit`, description: v.purpose, people: (v.engineers || []).map((x) => x.name),
      }));
    }
    const items = [
      ...hol.map((h) => ({ type: 'holiday', id: h._id, date: h.date, endDate: h.date, title: h.name, kind: h.kind })),
      ...ev.filter((e) => (e.endDate || e.date) >= from).map((e) => ({ type: 'event', id: e._id, date: e.date, endDate: e.endDate || e.date, title: e.title, kind: e.kind, time: e.time, location: e.location, description: e.description, createdBy: e.createdBy, canEdit: can(req.user, 'calendar.manage') && ownsEvent(req.user, e) })),
      // Everyone can see who is away (planning), not why.
      ...lv.filter((l) => byId.has(l.userId)).map((l) => ({ type: 'leave', id: l._id, date: l.from, endDate: l.to, title: `${byId.get(l.userId).name}`, halfDay: l.halfDay, userId: l.userId, ...(l.userId === req.user._id || can(req.user, 'leave.approve_all') ? { kind: l.type } : {}) })),
      ...un.flatMap((u) => [
        u.targetDate && !u.dispatchedOn && !u.installedOn && u.targetDate >= from && u.targetDate <= to ? { type: 'unit', id: u._id, date: u.targetDate, endDate: u.targetDate, title: `${u.serial} due`, kind: 'target', model: u.model } : null,
        u.dispatchedOn && u.dispatchedOn >= from && u.dispatchedOn <= to ? { type: 'unit', id: u._id, date: u.dispatchedOn, endDate: u.dispatchedOn, title: `${u.serial} dispatched`, kind: 'dispatched', model: u.model } : null,
      ].filter(Boolean)),
      ...visits,
    ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    res.json({ from, to, today, items, workDays: [...workDays] });
  }));

  return { router, scopeUsers, canDecide, publicUser, LEAVE_TYPES, creditCompOff };
}

module.exports = { createHr, LEAVE_TYPES, LEAVE_LABELS, LEAVE_STATUSES, ATTENDANCE_STATUSES, EVENT_KINDS, HOLIDAY_KINDS };
