'use strict';

/**
 * Expense reimbursement claims (since 1.17), laid out like Nextup's paper "Expense Reimbursement Form":
 *   1 employee details, 2 expense lines (A), 3 travel by bike: km × rate per km (B), 4 claim summary
 *   (A + B − advance C = net claimed), 5 supporting documents, 6 declaration, 7 signatures and approval.
 *
 * Life of a claim:
 *   draft      the person fills it in, saves, comes back later (only they see it)
 *   submitted  sent to HR (date and time kept); a ref RMB-n is given; the person may withdraw it to edit
 *   approved   HR approved it, with the amount approved (may be less than claimed) and the mode of payment
 *   rejected   HR rejected it and said why; the person may reopen it as a draft, fix it and send it again
 *   partly_paid / paid   HR records each payment; "reimbursed" adds them up, "due" is what is still owed
 * Every step is kept in the claim's history (who, when, what).
 *
 * Who sees what: your own claims; a lead sees the sent claims of their own team (and prints approved
 * ones); HR, founders and the super user see every sent claim and decide. Nobody decides their own claim.
 * Drafts are private. The printable form (PDF) is there once a claim is approved (HR: any time after it is sent).
 *
 *   GET    /reimbursements/meta                   categories, bike rate, documents list, your details
 *   GET    /reimbursements?scope=mine|team|all&status=
 *   GET    /reimbursements/summary                (HR) claimed, approved, reimbursed, still due
 *   POST   /reimbursements                        new draft (any fields below)
 *   GET    /reimbursements/:id
 *   PUT    /reimbursements/:id                    save the draft { employee, claimFrom, claimTo, purpose, expenses, bikeTrips, advance, documents, otherDocument, declaration }
 *   DELETE /reimbursements/:id                    delete your draft
 *   POST   /reimbursements/:id/submit             send to HR
 *   POST   /reimbursements/:id/withdraw           take it back to edit (before HR decides)
 *   POST   /reimbursements/:id/reopen             a rejected claim back to draft
 *   POST   /reimbursements/:id/decision           (HR) { decision: approve|reject, reason, approvedAmount?, paymentMode? }
 *   POST   /reimbursements/:id/payments           (HR) { amount, date, mode, reference?, note? }
 *   DELETE /reimbursements/:id/payments/:paymentId (HR) a payment entered by mistake
 *   POST   /reimbursements/:id/files              bill or receipt { name, type, data } (owner while draft)
 *   GET    /reimbursements/:id/files/:fileId
 *   DELETE /reimbursements/:id/files/:fileId
 *   GET    /reimbursements/:id/form.pdf           the filled-in form, to print and sign
 */

const crypto = require('crypto');
const express = require('express');
const { can, isTop } = require('./permissions');
const D = require('./dates');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const money = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 10000000 ? Math.round(n * 100) / 100 : null; };
const round2 = (n) => Math.round(n * 100) / 100;

const STATUSES = ['draft', 'submitted', 'approved', 'rejected', 'partly_paid', 'paid'];
const STATUS_LABELS = { draft: 'Draft', submitted: 'With HR', approved: 'Approved', rejected: 'Rejected', partly_paid: 'Partly paid', paid: 'Paid' };
const PAYMENT_MODES = ['cash', 'bank', 'payroll'];
const PAYMENT_LABELS = { cash: 'Cash', bank: 'Bank', payroll: 'Payroll' };
// Section 5 of the form.
const DOCUMENTS = [
  { key: 'bills', label: 'Original bills / invoices' },
  { key: 'receipts', label: 'Payment receipts (cash / UPI / card slip)' },
  { key: 'tickets', label: 'Travel tickets (bus / train / flight / cab)' },
  { key: 'fuel', label: 'Fuel receipts / odometer or map-distance proof (bike travel)' },
  { key: 'hotel', label: 'Hotel / lodging bills' },
  { key: 'other', label: 'Other' },
];
const MAX_LINES = 60;
const MAX_TRIPS = 60;
const MAX_FILES = 10;
const MAX_FILE_CHARS = 2200000; // about 1.6 MB
const FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const NOTIFICATION_DAYS = 120;
const AFTER_SUBMIT = ['submitted', 'approved', 'rejected', 'partly_paid', 'paid'];
const PRINTABLE = ['approved', 'partly_paid', 'paid'];

function createReimbursements({ db, config, requireUser, policy, live }) {
  const claims = db.collection('reimbursements');
  const files = db.collection('reimbursement_files');
  const users = db.collection('users');
  const counters = db.collection('counters');
  const inbox = db.collection('notifications');
  const router = express.Router();
  const tz = config.COMPANY_TZ;
  const actorName = (u) => (u.hidden ? 'Nextup' : u.name);

  // ── who may do what ──
  const isOwner = (u, c) => c.userId === u._id;
  const isManager = (u) => can(u, 'reimburse.manage');
  const isTeamLead = (u, c) => can(u, 'reimburse.team') && !!u.team && c.team === u.team && c.userId !== u._id && !c.ownerTop;
  const canSee = (u, c) => isOwner(u, c) || (c.status !== 'draft' && (isManager(u) || isTeamLead(u, c)));
  // HR does not approve their own claim: a founder (or the super user) does; a founder's own goes to HR.
  const canDecide = (u, c) => isManager(u) && !isOwner(u, c);
  const canPrint = (u, c) => (isManager(u) && c.status !== 'draft') || ((isOwner(u, c) || isTeamLead(u, c)) && PRINTABLE.includes(c.status));

  function view(c, u) {
    const out = { ...c };
    out.statusLabel = STATUS_LABELS[c.status];
    out.can = {
      edit: isOwner(u, c) && c.status === 'draft', submit: isOwner(u, c) && c.status === 'draft',
      withdraw: isOwner(u, c) && c.status === 'submitted', reopen: isOwner(u, c) && c.status === 'rejected',
      decide: canDecide(u, c) && c.status === 'submitted', pay: canDecide(u, c) && ['approved', 'partly_paid'].includes(c.status),
      print: canPrint(u, c), delete: isOwner(u, c) && c.status === 'draft' && !c.ref,
    };
    return out;
  }
  const rowView = (c, u) => {
    const { history, expenses, bikeTrips, documents, payments, ...row } = view(c, u);
    return { ...row, lineCount: (expenses || []).length, tripCount: (bikeTrips || []).length, paymentCount: (payments || []).length };
  };

  async function load(req, res) {
    const key = String(req.params.id);
    const c = await claims.findOne(/^RMB-\d+$/i.test(key) ? { ref: key.toUpperCase() } : { _id: key });
    if (!c || !canSee(req.user, c)) { res.status(404).json({ error: 'Claim not found' }); return null; }
    return c;
  }

  /** The lead(s) of a person's team, for "Reporting manager" on the form. */
  async function reportingManager(u) {
    if (!u.team) return '';
    const list = await users.find({ team: u.team, active: { $ne: false }, hidden: { $ne: true }, deleted: { $ne: true } }).toArray();
    const leads = list.filter((x) => x._id !== u._id && (x.role === 'lead' || (x.role === 'employee' && x.leadPowers)));
    return leads.map((x) => x.name).join(', ');
  }
  async function employeeDefaults(u) {
    return {
      name: u.name || '', employeeId: u.hr?.employeeId || '', designation: u.title || '', department: u.team || '',
      reportingManager: await reportingManager(u), contact: u.phone || '',
    };
  }

  // ── checking what the person typed ──
  function lines(list, max, fn) {
    if (list === undefined) return { value: undefined };
    if (!Array.isArray(list)) return { error: 'must be a list' };
    if (list.length > max) return { error: `at most ${max} rows` };
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const r = fn(list[i] || {}, i + 1);
      if (r.error) return r;
      if (r.value) out.push(r.value);
    }
    return { value: out };
  }
  const dateOk = (v) => !v || D.isDate(v);

  function normalise(b, p) {
    const out = {};
    if (b.employee !== undefined) {
      const e = b.employee || {};
      out.employee = {
        name: str(e.name, 80), employeeId: str(e.employeeId, 30), designation: str(e.designation, 80), department: str(e.department, 60),
        reportingManager: str(e.reportingManager, 120), contact: str(e.contact, 40),
      };
    }
    for (const k of ['claimFrom', 'claimTo']) {
      if (b[k] !== undefined) { const v = str(b[k], 10); if (!dateOk(v)) return { error: `${k === 'claimFrom' ? 'Claim period from' : 'Claim period to'} must be a date` }; out[k] = v || null; }
    }
    if (out.claimFrom && out.claimTo && out.claimTo < out.claimFrom) return { error: 'The claim period ends before it starts' };
    if (b.purpose !== undefined) out.purpose = str(b.purpose, 500);
    const ex = lines(b.expenses, MAX_LINES, (r, n) => {
      const row = { id: str(r.id, 40) || crypto.randomUUID(), date: str(r.date, 10), description: str(r.description, 300), category: str(r.category, 60), amount: r.amount === '' || r.amount == null ? 0 : money(r.amount), billNo: str(r.billNo, 60) };
      if (row.amount === null) return { error: `Expense row ${n}: the amount must be a number (0 to 1,00,00,000)` };
      if (!dateOk(row.date)) return { error: `Expense row ${n}: the date must look like 2026-12-01` };
      if (!row.date && !row.description && !row.amount && !row.billNo) return {}; // an empty row is dropped
      return { value: row };
    });
    if (ex.error) return { error: ex.error.startsWith('Expense') ? ex.error : `Expenses: ${ex.error}` };
    if (ex.value !== undefined) out.expenses = ex.value;
    const rate = p.reimbursement.bikeRatePerKm;
    const bt = lines(b.bikeTrips, MAX_TRIPS, (r, n) => {
      const km = r.km === '' || r.km == null ? 0 : Number(r.km);
      if (!Number.isFinite(km) || km < 0 || km > 5000) return { error: `Bike trip ${n}: the distance must be 0 to 5000 km` };
      const row = { id: str(r.id, 40) || crypto.randomUUID(), date: str(r.date, 10), from: str(r.from, 120), to: str(r.to, 120), purpose: str(r.purpose, 300), km: Math.round(km * 10) / 10 };
      if (!dateOk(row.date)) return { error: `Bike trip ${n}: the date must look like 2026-12-01` };
      if (!row.date && !row.from && !row.to && !row.purpose && !row.km) return {};
      row.rate = rate; // the company's rate, never typed by the person
      row.amount = round2(row.km * rate);
      return { value: row };
    });
    if (bt.error) return { error: bt.error.startsWith('Bike') ? bt.error : `Bike travel: ${bt.error}` };
    if (bt.value !== undefined) out.bikeTrips = bt.value;
    if (b.advance !== undefined) { const v = b.advance === '' || b.advance == null ? 0 : money(b.advance); if (v === null) return { error: 'The advance must be a number' }; out.advance = v; }
    if (b.documents !== undefined) {
      const given = Array.isArray(b.documents) ? b.documents : [];
      out.documents = DOCUMENTS.map((d) => {
        const g = given.find((x) => x && x.key === d.key) || {};
        const pages = Math.max(0, Math.min(500, Math.floor(Number(g.pages) || 0)));
        return { key: d.key, label: d.label, attached: g.attached === true, pages };
      });
    }
    if (b.otherDocument !== undefined) out.otherDocument = str(b.otherDocument, 120);
    if (b.declaration !== undefined) out.declaration = b.declaration === true;
    return { value: out };
  }

  function totalsOf(c) {
    const A = round2((c.expenses || []).reduce((t, r) => t + (r.amount || 0), 0));
    const km = Math.round((c.bikeTrips || []).reduce((t, r) => t + (r.km || 0), 0) * 10) / 10;
    const B = round2((c.bikeTrips || []).reduce((t, r) => t + (r.amount || 0), 0));
    const C = round2(c.advance || 0);
    return { expenses: A, km, bike: B, advance: C, net: round2(A + B - C) };
  }
  const paidOf = (c) => round2((c.payments || []).reduce((t, x) => t + x.amount, 0));
  const historyEntry = (u, action, note = '') => ({ at: new Date(), byId: u._id, by: actorName(u), action, note: str(note, 1000) });

  async function notify(userIds, c, { title, body }) {
    const to = [...new Set(userIds)].filter(Boolean);
    if (!to.length) return 0;
    const now = new Date();
    const docs = to.map((userId) => ({
      _id: crypto.randomUUID(), userId, kind: 'reimbursement', reason: 'reimbursement', claimId: c._id, ref: c.ref || '', title, body: body.slice(0, 300),
      by: '', createdAt: now, readAt: null, expiresAt: new Date(now.getTime() + NOTIFICATION_DAYS * 86400000),
    }));
    for (const d of docs) await inbox.insertOne(d);
    if (live) live.emit('notify', { kind: 'reimbursement', perm: 'reimburse.self', userIds: to, id: c._id, ref: c.ref || '', title, lines: [body] });
    return to.length;
  }
  /** Who hears about a sent claim: HR (founders if there is no HR, or the claim is HR's own). */
  async function deciders(c) {
    const all = (await users.find({ active: { $ne: false }, hidden: { $ne: true }, deleted: { $ne: true } }).toArray()).filter((u) => u._id !== c.userId && can(u, 'reimburse.manage'));
    const hr = all.filter((u) => u.role === 'hr');
    return hr.length ? hr : all;
  }
  const fmtMoney = (n) => `Rs. ${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // ── reading ──
  router.get('/reimbursements/meta', requireUser('reimburse.self'), wrap(async (req, res) => {
    const p = await policy.get();
    res.json({
      categories: p.reimbursement.categories, bikeRatePerKm: p.reimbursement.bikeRatePerKm, submitWithinDays: p.reimbursement.submitWithinDays,
      documents: DOCUMENTS, statuses: STATUSES, statusLabels: STATUS_LABELS, paymentModes: PAYMENT_MODES, paymentLabels: PAYMENT_LABELS,
      me: await employeeDefaults(req.user), canManage: isManager(req.user), canTeam: can(req.user, 'reimburse.team'),
    });
  }));

  router.get('/reimbursements', requireUser('reimburse.self'), wrap(async (req, res) => {
    const scope = String(req.query.scope || 'mine');
    let filter;
    if (scope === 'all') {
      if (!isManager(req.user)) return res.status(403).json({ error: 'Only HR sees every claim' });
      filter = { status: { $in: AFTER_SUBMIT } };
    } else if (scope === 'team') {
      if (!can(req.user, 'reimburse.team') || !req.user.team) return res.json({ claims: [] });
      filter = { team: req.user.team, status: { $in: AFTER_SUBMIT }, userId: { $ne: req.user._id }, ownerTop: { $ne: true } };
    } else filter = { userId: req.user._id };
    if (req.query.status) {
      const want = String(req.query.status).split(',').filter((s) => STATUSES.includes(s));
      if (want.length) filter.status = { $in: scope === 'mine' ? want : want.filter((s) => s !== 'draft') };
    }
    const list = await claims.find(filter, { projection: { history: 0 } }).sort({ updatedAt: -1 }).limit(500).toArray();
    res.json({ claims: list.filter((c) => canSee(req.user, c)).map((c) => rowView(c, req.user)) });
  }));

  router.get('/reimbursements/summary', requireUser('reimburse.manage'), wrap(async (req, res) => {
    const list = await claims.find({ status: { $in: AFTER_SUBMIT } }, { projection: { status: 1, totals: 1, approvedAmount: 1, reimbursed: 1 } }).toArray();
    const out = { waiting: 0, waitingAmount: 0, claimed: 0, approved: 0, reimbursed: 0, due: 0, rejected: 0 };
    for (const c of list) {
      out.claimed += c.totals?.net || 0;
      if (c.status === 'submitted') { out.waiting += 1; out.waitingAmount += c.totals?.net || 0; }
      if (c.status === 'rejected') out.rejected += 1;
      if (PRINTABLE.includes(c.status)) { out.approved += c.approvedAmount || 0; out.reimbursed += c.reimbursed || 0; out.due += Math.max(0, (c.approvedAmount || 0) - (c.reimbursed || 0)); }
    }
    for (const k of Object.keys(out)) out[k] = round2(out[k]);
    res.json({ summary: out });
  }));

  router.get('/reimbursements/:id', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    res.json({ claim: view(c, req.user) });
  }));

  // ── the draft ──
  router.post('/reimbursements', requireUser('reimburse.self'), wrap(async (req, res) => {
    const p = await policy.get();
    if ((await claims.countDocuments({ userId: req.user._id, status: 'draft' })) >= 20) return res.status(400).json({ error: 'You have 20 drafts already. Send or delete some first.' });
    const { value, error } = normalise(req.body || {}, p);
    if (error) return res.status(400).json({ error });
    const now = new Date();
    const c = {
      _id: crypto.randomUUID(), ref: null, userId: req.user._id, userName: req.user.name, team: req.user.team || '', ownerTop: isTop(req.user), status: 'draft',
      employee: await employeeDefaults(req.user), claimFrom: null, claimTo: null, purpose: '', expenses: [], bikeTrips: [], advance: 0,
      documents: DOCUMENTS.map((d) => ({ key: d.key, label: d.label, attached: false, pages: 0 })), otherDocument: '', declaration: false, files: [],
      ...value,
      approvedAmount: null, paymentMode: null, payments: [], reimbursed: 0, due: 0, decision: null,
      submittedAt: null, submitCount: 0, history: [historyEntry(req.user, 'created', 'Draft started')], createdAt: now, updatedAt: now,
    };
    c.bikeRate = p.reimbursement.bikeRatePerKm;
    c.totals = totalsOf(c);
    await claims.insertOne(c);
    res.status(201).json({ claim: view(c, req.user) });
  }));

  router.put('/reimbursements/:id', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!isOwner(req.user, c)) return res.status(403).json({ error: 'Only the person who made this claim can change it' });
    if (c.status !== 'draft') return res.status(409).json({ error: c.status === 'submitted' ? 'This claim is with HR. Withdraw it first to change it.' : 'This claim cannot be changed any more' });
    const p = await policy.get();
    const { value, error } = normalise(req.body || {}, p);
    if (error) return res.status(400).json({ error });
    // Trips saved earlier get today's rate too: the rate is fixed when the claim is sent.
    const fresh = { ...c, ...value };
    if (value.bikeTrips === undefined) fresh.bikeTrips = (c.bikeTrips || []).map((r) => ({ ...r, rate: p.reimbursement.bikeRatePerKm, amount: round2(r.km * p.reimbursement.bikeRatePerKm) }));
    const set = { ...value, bikeTrips: fresh.bikeTrips, bikeRate: p.reimbursement.bikeRatePerKm, totals: totalsOf(fresh), updatedAt: new Date() };
    await claims.updateOne({ _id: c._id }, { $set: set });
    res.json({ claim: view({ ...fresh, ...set }, req.user) });
  }));

  router.delete('/reimbursements/:id', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!isOwner(req.user, c) || c.status !== 'draft' || c.ref) return res.status(403).json({ error: 'Only a draft that was never sent can be deleted (by whoever made it)' });
    await Promise.all([files.deleteMany({ claimId: c._id }), claims.deleteOne({ _id: c._id })]);
    res.json({ ok: true });
  }));

  // ── sending, deciding, paying ──
  router.post('/reimbursements/:id/submit', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!isOwner(req.user, c)) return res.status(403).json({ error: 'Only the person who made this claim can send it' });
    if (c.status !== 'draft') return res.status(409).json({ error: 'This claim was already sent' });
    const p = await policy.get();
    // The rate in force when it is sent applies.
    const trips = (c.bikeTrips || []).map((r) => ({ ...r, rate: p.reimbursement.bikeRatePerKm, amount: round2(r.km * p.reimbursement.bikeRatePerKm) }));
    const fresh = { ...c, bikeTrips: trips };
    const totals = totalsOf(fresh);
    const e = c.employee || {};
    const problems = [];
    if (!e.name) problems.push('your name');
    if (!e.department) problems.push('your department');
    if (!c.purpose) problems.push('the purpose of the expense');
    if (!c.claimFrom || !c.claimTo) problems.push('the claim period (from and to)');
    if (!(c.expenses || []).length && !trips.length) problems.push('at least one expense or bike trip');
    if ((c.expenses || []).some((r) => !r.date || !r.description || !r.amount)) problems.push('a date, description and amount on every expense row');
    if (trips.some((r) => !r.date || !r.from || !r.to || !r.km)) problems.push('a date, from, to and kms on every bike trip');
    if (!c.declaration) problems.push('the declaration (tick it)');
    if (problems.length) return res.status(400).json({ error: `Before sending, fill in ${problems.join(', ')}`, missing: problems });
    if (totals.net <= 0) return res.status(400).json({ error: 'The net amount claimed (A + B − C) must be more than zero' });
    const dates = [...(c.expenses || []), ...trips].map((r) => r.date).filter(Boolean).sort();
    const today = D.todayIn(tz);
    if (dates.some((d) => d > today)) return res.status(400).json({ error: 'An expense date is in the future' });
    const within = p.reimbursement.submitWithinDays;
    const late = !!within && !!dates.length && D.addDays(dates[0], within) < today;
    const ref = c.ref || `RMB-${(await counters.findOneAndUpdate({ _id: 'reimbursement' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' })).seq}`;
    const now = new Date();
    const set = {
      ref, status: 'submitted', bikeTrips: trips, bikeRate: p.reimbursement.bikeRatePerKm, totals, submittedAt: now, submitCount: (c.submitCount || 0) + 1,
      late, lateDays: late ? within : 0, decision: null, updatedAt: now, team: req.user.team || c.team || '', ownerTop: isTop(req.user),
    };
    await claims.updateOne({ _id: c._id }, { $set: set, $push: { history: historyEntry(req.user, 'submitted', `${set.submitCount > 1 ? 'Sent again' : 'Sent to HR'}: ${fmtMoney(totals.net)}${late ? ` (oldest expense is more than ${within} days old)` : ''}`) } });
    const fresh2 = { ...c, ...set };
    await notify((await deciders(fresh2)).map((u) => u._id), fresh2, { title: `${ref} · Reimbursement claim`, body: `${actorName(req.user)} sent a claim for ${fmtMoney(totals.net)}${c.purpose ? `: ${c.purpose.slice(0, 120)}` : ''}` });
    res.json({ claim: view(await claims.findOne({ _id: c._id }), req.user) });
  }));

  router.post('/reimbursements/:id/withdraw', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!isOwner(req.user, c) || c.status !== 'submitted') return res.status(409).json({ error: 'Only a claim still waiting for HR can be taken back, by whoever sent it' });
    await claims.updateOne({ _id: c._id }, { $set: { status: 'draft', updatedAt: new Date() }, $push: { history: historyEntry(req.user, 'withdrawn', str(req.body?.note, 500) || 'Taken back to edit') } });
    res.json({ claim: view(await claims.findOne({ _id: c._id }), req.user) });
  }));

  router.post('/reimbursements/:id/reopen', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!isOwner(req.user, c) || c.status !== 'rejected') return res.status(409).json({ error: 'Only a rejected claim can be reopened, by whoever made it' });
    await claims.updateOne({ _id: c._id }, { $set: { status: 'draft', declaration: false, updatedAt: new Date() }, $push: { history: historyEntry(req.user, 'reopened', 'Reopened to fix and send again') } });
    res.json({ claim: view(await claims.findOne({ _id: c._id }), req.user) });
  }));

  router.post('/reimbursements/:id/decision', requireUser('reimburse.manage'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!canDecide(req.user, c)) return res.status(403).json({ error: 'You cannot decide your own claim. A founder or HR does.' });
    if (c.status !== 'submitted') return res.status(409).json({ error: `This claim is ${STATUS_LABELS[c.status].toLowerCase()}, not waiting for a decision` });
    const b = req.body || {};
    if (!['approve', 'reject'].includes(b.decision)) return res.status(400).json({ error: 'decision must be approve or reject' });
    const reason = str(b.reason, 1000);
    const now = new Date();
    let set;
    if (b.decision === 'reject') {
      if (reason.length < 3) return res.status(400).json({ error: 'Say why it is rejected (the person sees this)' });
      set = { status: 'rejected', decision: { decision: 'reject', reason, by: actorName(req.user), byId: req.user._id, byTitle: req.user.title || '', at: now }, approvedAmount: null, due: 0, updatedAt: now };
    } else {
      const amount = b.approvedAmount === undefined || b.approvedAmount === '' || b.approvedAmount === null ? c.totals.net : money(b.approvedAmount);
      if (amount === null || amount <= 0) return res.status(400).json({ error: 'The amount approved must be more than zero' });
      if (amount > c.totals.net) return res.status(400).json({ error: `The amount approved cannot be more than claimed (${fmtMoney(c.totals.net)})` });
      if (amount < c.totals.net && reason.length < 3) return res.status(400).json({ error: 'Say why less than the claimed amount is approved (the person sees this)' });
      const mode = PAYMENT_MODES.includes(b.paymentMode) ? b.paymentMode : null;
      set = { status: 'approved', decision: { decision: 'approve', reason, by: actorName(req.user), byId: req.user._id, byTitle: req.user.title || '', at: now }, approvedAmount: amount, paymentMode: mode, due: round2(amount - paidOf(c)), updatedAt: now };
    }
    const what = set.status === 'approved' ? `Approved ${fmtMoney(set.approvedAmount)}${set.approvedAmount < c.totals.net ? ` of ${fmtMoney(c.totals.net)}` : ''}` : 'Rejected';
    await claims.updateOne({ _id: c._id }, { $set: set, $push: { history: historyEntry(req.user, set.status, [what, reason].filter(Boolean).join(': ')) } });
    await notify([c.userId], c, { title: `${c.ref} · Reimbursement ${set.status}`, body: `${actorName(req.user)}: ${what}${reason ? ` (${reason.slice(0, 160)})` : ''}` });
    res.json({ claim: view(await claims.findOne({ _id: c._id }), req.user) });
  }));

  router.post('/reimbursements/:id/payments', requireUser('reimburse.manage'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!canDecide(req.user, c)) return res.status(403).json({ error: 'You cannot record payments on your own claim' });
    if (!['approved', 'partly_paid'].includes(c.status)) return res.status(409).json({ error: 'Payments are recorded on approved claims' });
    const b = req.body || {};
    const amount = money(b.amount);
    const due = round2(c.approvedAmount - paidOf(c));
    if (!amount || amount <= 0) return res.status(400).json({ error: 'The amount paid must be more than zero' });
    if (amount > due) return res.status(400).json({ error: `Only ${fmtMoney(due)} is still due on this claim` });
    const date = str(b.date, 10) || D.todayIn(tz);
    if (!D.isDate(date)) return res.status(400).json({ error: 'The payment date must look like 2026-12-01' });
    const mode = PAYMENT_MODES.includes(b.mode) ? b.mode : (c.paymentMode || 'bank');
    const pay = { id: crypto.randomUUID(), amount, date, mode, reference: str(b.reference, 80), note: str(b.note, 300), by: actorName(req.user), byId: req.user._id, at: new Date() };
    const reimbursed = round2(paidOf(c) + amount);
    const status = reimbursed >= c.approvedAmount ? 'paid' : 'partly_paid';
    await claims.updateOne({ _id: c._id }, {
      $set: { status, reimbursed, due: round2(c.approvedAmount - reimbursed), paymentMode: c.paymentMode || mode, lastPaidAt: pay.at, updatedAt: new Date() },
      $push: { payments: pay },
    });
    await claims.updateOne({ _id: c._id }, { $push: { history: historyEntry(req.user, 'paid', `${fmtMoney(amount)} paid by ${PAYMENT_LABELS[mode].toLowerCase()} on ${date}${pay.reference ? ` (ref ${pay.reference})` : ''}`) } });
    await notify([c.userId], c, { title: `${c.ref} · ${status === 'paid' ? 'Reimbursed' : 'Part paid'}`, body: `${fmtMoney(amount)} paid by ${PAYMENT_LABELS[mode].toLowerCase()}. ${status === 'paid' ? 'Fully reimbursed.' : `${fmtMoney(c.approvedAmount - reimbursed)} still due.`}` });
    res.status(201).json({ claim: view(await claims.findOne({ _id: c._id }), req.user) });
  }));

  router.delete('/reimbursements/:id/payments/:paymentId', requireUser('reimburse.manage'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!canDecide(req.user, c)) return res.status(403).json({ error: 'You cannot change payments on your own claim' });
    const pay = (c.payments || []).find((x) => x.id === String(req.params.paymentId));
    if (!pay) return res.status(404).json({ error: 'Payment not found' });
    const payments = c.payments.filter((x) => x.id !== pay.id);
    const reimbursed = round2(payments.reduce((t, x) => t + x.amount, 0));
    const status = reimbursed <= 0 ? 'approved' : reimbursed >= c.approvedAmount ? 'paid' : 'partly_paid';
    await claims.updateOne({ _id: c._id }, { $set: { payments, reimbursed, due: round2(c.approvedAmount - reimbursed), status, updatedAt: new Date() }, $push: { history: historyEntry(req.user, 'payment_removed', `Removed the payment of ${fmtMoney(pay.amount)} on ${pay.date}${req.body?.note ? `: ${str(req.body.note, 300)}` : ''}`) } });
    res.json({ claim: view(await claims.findOne({ _id: c._id }), req.user) });
  }));

  // ── bills and receipts ──
  router.post('/reimbursements/:id/files', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!isOwner(req.user, c) || c.status !== 'draft') return res.status(403).json({ error: 'Bills are added to your own claim while it is a draft' });
    if ((c.files || []).length >= MAX_FILES) return res.status(400).json({ error: `At most ${MAX_FILES} files on one claim` });
    const b = req.body || {};
    const type = str(b.type, 40).toLowerCase();
    if (!FILE_TYPES.includes(type)) return res.status(400).json({ error: 'Bills must be photos (JPEG, PNG, WebP) or PDF' });
    const data = String(b.data || '').replace(/^data:[^,]*,/, '');
    if (!data || !/^[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ error: 'The file is missing or damaged' });
    if (data.length > MAX_FILE_CHARS) return res.status(413).json({ error: 'The file is too large (1.5 MB at most). Photos are made smaller before sending; for a PDF, scan at a lower resolution.' });
    // The bytes must really be what the type says.
    const head = Buffer.from(data.slice(0, 24), 'base64');
    const sig = type === 'application/pdf' ? head.slice(0, 4).toString() === '%PDF' : type === 'image/png' ? head[0] === 0x89 && head[1] === 0x50 : type === 'image/jpeg' ? head[0] === 0xff && head[1] === 0xd8 : head.slice(8, 12).toString() === 'WEBP';
    if (!sig) return res.status(400).json({ error: 'The file is not the kind it says it is' });
    const meta = { id: crypto.randomUUID(), name: str(b.name, 120).replace(/[\\/"\r\n]/g, '_') || 'bill', type, size: Math.floor(data.length * 0.75), at: new Date(), by: actorName(req.user) };
    await files.insertOne({ _id: meta.id, claimId: c._id, ...meta, data });
    await claims.updateOne({ _id: c._id }, { $push: { files: meta }, $set: { updatedAt: new Date() } });
    res.status(201).json({ file: meta });
  }));
  router.get('/reimbursements/:id/files/:fileId', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    const f = await files.findOne({ _id: String(req.params.fileId), claimId: c._id });
    if (!f) return res.status(404).json({ error: 'File not found' });
    res.set('Content-Type', f.type);
    res.set('Content-Disposition', `${f.type === 'application/pdf' ? 'attachment' : 'inline'}; filename="${f.name}"`);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(Buffer.from(f.data, 'base64'));
  }));
  router.delete('/reimbursements/:id/files/:fileId', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!isOwner(req.user, c) || c.status !== 'draft') return res.status(403).json({ error: 'Bills are removed from your own claim while it is a draft' });
    const id = String(req.params.fileId);
    await files.deleteOne({ _id: id, claimId: c._id });
    await claims.updateOne({ _id: c._id }, { $set: { files: (c.files || []).filter((x) => x.id !== id), updatedAt: new Date() } });
    res.json({ ok: true });
  }));

  // ── the printable form ──
  router.get('/reimbursements/:id/form.pdf', requireUser('reimburse.self'), wrap(async (req, res) => {
    const c = await load(req, res);
    if (!c) return;
    if (!canPrint(req.user, c)) return res.status(403).json({ error: 'The form can be printed once HR has approved the claim' });
    const pdf = await formPdf(c, config.COMPANY_NAME || 'Nextup Robotics');
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${c.ref || 'claim'}-reimbursement-form.pdf"`);
    res.set('Cache-Control', 'private, no-store');
    res.send(pdf);
  }));

  return { router };
}

/** The claim drawn as the paper form (A4, portrait). */
function formPdf(c, company) {
  const PDFDocument = require('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 36, bottom: 36, left: 40, right: 40 }, info: { Title: `${c.ref || 'Claim'} expense reimbursement form`, Author: company } });
    const chunks = [];
    doc.on('data', (b) => chunks.push(b));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const L = 40;
    const W = doc.page.width - 80;
    const INK = '#111827';
    const MUTED = '#4b5563';
    const LINE = '#9ca3af';
    const FILL = '#eef2f7';
    const amt = (n) => (n === null || n === undefined || n === '' ? '' : Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    const day = (d) => (d ? `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}` : '');
    const when = (t) => (t ? day(new Date(t).toISOString().slice(0, 10)) : '');
    let y = 36;
    const need = (h) => { if (y + h > doc.page.height - 40) { doc.addPage(); y = 36; } };

    function cell(x, yy, w, h, text, { bold = false, size = 8.5, fill = null, align = 'left', color = INK } = {}) {
      if (fill) doc.rect(x, yy, w, h).fill(fill);
      doc.rect(x, yy, w, h).lineWidth(0.6).strokeColor(LINE).stroke();
      if (text !== undefined && text !== null && text !== '') {
        doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color)
          .text(String(text), x + 4, yy + 4, { width: w - 8, height: h - 5, align, ellipsis: true });
      }
    }
    function row(cols, h = 18, opts = {}) {
      need(h);
      let x = L;
      cols.forEach((col) => { cell(x, y, col.w, h, col.t, { ...opts, ...col.o }); x += col.w; });
      y += h;
    }
    function heading(t) { need(30); y += 8; doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text(t, L, y); y += 15; }
    function note(t) { doc.font('Helvetica-Oblique').fontSize(7.8).fillColor(MUTED).text(t, L, y, { width: W }); y += doc.heightOfString(t, { width: W }) + 4; }

    // Title
    doc.font('Helvetica-Bold').fontSize(15).fillColor(INK).text(`${company} Private Limited`.replace(/ Private Limited Private Limited$/, ' Private Limited'), L, y, { width: W, align: 'center' });
    y += 20;
    doc.font('Helvetica-Bold').fontSize(12.5).text('EXPENSE REIMBURSEMENT FORM', L, y, { width: W, align: 'center' });
    y += 17;
    doc.font('Helvetica-Oblique').fontSize(8.5).fillColor(MUTED).text('To be submitted to the HR Department with all supporting documents', L, y, { width: W, align: 'center' });
    y += 14;

    // 1. Employee details (label | value | label | value)
    heading('1. Employee Details');
    const e = c.employee || {};
    const q = W / 4;
    const pair = (a, av, b, bv, h = 18) => row([{ w: q * 0.85, t: a, o: { bold: true, fill: FILL } }, { w: q * 1.15, t: av }, { w: q * 0.85, t: b, o: { bold: true, fill: FILL } }, { w: q * 1.15, t: bv }], h);
    pair('Employee Name', e.name, 'Employee ID', e.employeeId);
    pair('Designation', e.designation, 'Department', e.department);
    pair('Reporting Manager', e.reportingManager, 'Contact No.', e.contact);
    pair('Claim Period', `From: ${day(c.claimFrom)}    To: ${day(c.claimTo)}`, 'Date of Submission', when(c.submittedAt));
    pair('Purpose of Expense', c.purpose, 'Claim Ref. No. (HR use)', c.ref || '', (c.purpose || '').length > 34 ? 28 : 18);

    // 2. Expense details
    heading('2. Expense Details');
    note('List all expenses with date and amount. Attach the original bill / receipt for each entry.');
    const ew = [30, 62, 160, 115, 70, W - 437];
    row([{ w: ew[0], t: 'S.No' }, { w: ew[1], t: 'Date' }, { w: ew[2], t: 'Description of Expense' }, { w: ew[3], t: 'Category' }, { w: ew[4], t: 'Amount' }, { w: ew[5], t: 'Bill / Receipt No.' }], 18, { bold: true, fill: FILL });
    const ex = c.expenses || [];
    for (let i = 0; i < Math.max(7, ex.length); i++) {
      const r = ex[i] || {};
      row([{ w: ew[0], t: i + 1, o: { align: 'center' } }, { w: ew[1], t: day(r.date) }, { w: ew[2], t: r.description }, { w: ew[3], t: r.category }, { w: ew[4], t: r.amount ? amt(r.amount) : '', o: { align: 'right' } }, { w: ew[5], t: r.billNo }]);
    }
    row([{ w: ew[0] + ew[1] + ew[2] + ew[3], t: 'TOTAL EXPENSES (A)', o: { bold: true, align: 'right', fill: FILL } }, { w: ew[4], t: amt(c.totals?.expenses || 0), o: { bold: true, align: 'right' } }, { w: ew[5], t: '' }]);

    // 3. Bike travel
    heading('3. Travel by Bike (Personal Vehicle)');
    note(`Enter the distance travelled in kms for each trip. Amount = Kms × Rate per Km (as per company policy${c.bikeRate ? `: Rs. ${amt(c.bikeRate)} per km` : ''}).`);
    const bw = [30, 58, 70, 70, 108, 58, 49, W - 443];
    row([{ w: bw[0], t: 'S.No' }, { w: bw[1], t: 'Date' }, { w: bw[2], t: 'From' }, { w: bw[3], t: 'To' }, { w: bw[4], t: 'Purpose of Travel' }, { w: bw[5], t: 'Distance (Kms)' }, { w: bw[6], t: 'Rate / Km' }, { w: bw[7], t: 'Amount' }], 24, { bold: true, fill: FILL, size: 8 });
    const bt = c.bikeTrips || [];
    for (let i = 0; i < Math.max(5, bt.length); i++) {
      const r = bt[i] || {};
      row([{ w: bw[0], t: i + 1, o: { align: 'center' } }, { w: bw[1], t: day(r.date) }, { w: bw[2], t: r.from }, { w: bw[3], t: r.to }, { w: bw[4], t: r.purpose }, { w: bw[5], t: r.km || '', o: { align: 'right' } }, { w: bw[6], t: r.km ? amt(r.rate) : '', o: { align: 'right' } }, { w: bw[7], t: r.km ? amt(r.amount) : '', o: { align: 'right' } }]);
    }
    row([{ w: bw[0] + bw[1] + bw[2] + bw[3] + bw[4], t: 'TOTAL KMS / TOTAL BIKE TRAVEL AMOUNT (B)', o: { bold: true, align: 'right', fill: FILL } }, { w: bw[5], t: c.totals?.km || 0, o: { bold: true, align: 'right' } }, { w: bw[6], t: '' }, { w: bw[7], t: amt(c.totals?.bike || 0), o: { bold: true, align: 'right' } }]);

    // 4. Summary
    heading('4. Claim Summary');
    const sw = [W - 150, 150];
    row([{ w: sw[0], t: 'Total General Expenses (A)', o: { fill: FILL } }, { w: sw[1], t: amt(c.totals?.expenses || 0), o: { align: 'right' } }]);
    row([{ w: sw[0], t: 'Total Bike Travel Reimbursement (B)', o: { fill: FILL } }, { w: sw[1], t: amt(c.totals?.bike || 0), o: { align: 'right' } }]);
    row([{ w: sw[0], t: 'Less: Advance Already Received (C)', o: { fill: FILL } }, { w: sw[1], t: amt(c.totals?.advance || 0), o: { align: 'right' } }]);
    row([{ w: sw[0], t: 'NET AMOUNT CLAIMED  (A + B – C)', o: { bold: true, fill: FILL } }, { w: sw[1], t: amt(c.totals?.net || 0), o: { bold: true, align: 'right' } }]);

    // 5. Documents
    heading('5. Supporting Documents Attached');
    const dw = [30, W - 200, 100, 70];
    row([{ w: dw[0], t: 'S.No' }, { w: dw[1], t: 'Supporting Document' }, { w: dw[2], t: 'Attached (Yes / No)' }, { w: dw[3], t: 'No. of Pages' }], 18, { bold: true, fill: FILL });
    (c.documents || []).forEach((d, i) => {
      const label = d.key === 'other' ? `Other (please specify): ${c.otherDocument || '______________________'}` : d.label;
      row([{ w: dw[0], t: i + 1, o: { align: 'center' } }, { w: dw[1], t: label }, { w: dw[2], t: d.attached ? '[X] Yes   [ ] No' : '[ ] Yes   [X] No' }, { w: dw[3], t: d.pages || '', o: { align: 'center' } }]);
    });
    if ((c.files || []).length) note(`Uploaded to the hub with this claim: ${c.files.map((f) => f.name).join(', ')}`);

    // 6. Declaration
    heading('6. Declaration');
    const decl = 'I hereby declare that the above expenses were incurred solely for official purposes, the information provided is true and correct, and the attached documents are genuine. I understand that any false claim may lead to disciplinary action.';
    need(40);
    doc.font('Helvetica').fontSize(8.5).fillColor(INK).text(`${c.declaration ? '[X] ' : ''}${decl}`, L, y, { width: W });
    y += doc.heightOfString(decl, { width: W }) + 6;

    // 7. Signatures and approval
    heading('7. Signatures & Approval');
    const half = W / 2;
    const hw = [half * 0.35, half * 0.65];
    row([{ w: half, t: 'EMPLOYEE (Claimant)' }, { w: half, t: 'REPORTING MANAGER (Approved By)' }], 18, { bold: true, fill: FILL });
    row([{ w: hw[0], t: 'Name', o: { fill: FILL } }, { w: hw[1], t: e.name }, { w: hw[0], t: 'Name', o: { fill: FILL } }, { w: hw[1], t: e.reportingManager }]);
    row([{ w: hw[0], t: 'Signature', o: { fill: FILL } }, { w: hw[1], t: '' }, { w: hw[0], t: 'Signature', o: { fill: FILL } }, { w: hw[1], t: '' }], 26);
    row([{ w: hw[0], t: 'Date', o: { fill: FILL } }, { w: hw[1], t: when(c.submittedAt) }, { w: hw[0], t: 'Date', o: { fill: FILL } }, { w: hw[1], t: '' }]);
    y += 6;
    const approved = c.decision?.decision === 'approve';
    const modeBox = (m) => `${c.paymentMode === m ? '[X]' : '[ ]'} ${PAYMENT_LABELS[m]}`;
    row([{ w: W, t: 'HR DEPARTMENT (Verified & Approved By)' }], 18, { bold: true, fill: FILL });
    row([{ w: hw[0], t: 'Name & Designation', o: { fill: FILL } }, { w: hw[1], t: approved ? [c.decision.by, c.decision.byTitle].filter(Boolean).join(', ') : '' }, { w: hw[0], t: 'Mode of Payment', o: { fill: FILL } }, { w: hw[1], t: PAYMENT_MODES.map(modeBox).join('   ') }]);
    row([{ w: hw[0], t: 'Signature', o: { fill: FILL } }, { w: hw[1], t: '' }, { w: hw[0], t: 'Company Seal', o: { fill: FILL } }, { w: hw[1], t: '' }], 30);
    row([{ w: hw[0], t: 'Date', o: { fill: FILL } }, { w: hw[1], t: approved ? when(c.decision.at) : '' }, { w: hw[0], t: 'Amount Approved', o: { fill: FILL } }, { w: hw[1], t: approved ? amt(c.approvedAmount) : '', o: { bold: true } }]);
    if (approved && c.decision.reason) { y += 4; note(`HR note: ${c.decision.reason}`); }

    // Payments made (kept by the hub, below the form)
    if ((c.payments || []).length) {
      heading('Reimbursement record');
      const pw = [80, 80, 90, W - 250];
      row([{ w: pw[0], t: 'Date' }, { w: pw[1], t: 'Amount' }, { w: pw[2], t: 'Mode' }, { w: pw[3], t: 'Reference' }], 18, { bold: true, fill: FILL });
      c.payments.forEach((p) => row([{ w: pw[0], t: day(p.date) }, { w: pw[1], t: amt(p.amount), o: { align: 'right' } }, { w: pw[2], t: PAYMENT_LABELS[p.mode] || p.mode }, { w: pw[3], t: p.reference }]));
      row([{ w: pw[0], t: 'Reimbursed', o: { bold: true, fill: FILL } }, { w: pw[1], t: amt(c.reimbursed), o: { bold: true, align: 'right' } }, { w: pw[2], t: 'Still due', o: { bold: true, fill: FILL } }, { w: pw[3], t: amt(Math.max(0, (c.approvedAmount || 0) - (c.reimbursed || 0))) }]);
    }
    y += 8;
    need(24);
    note('Note: Claims without supporting documents will not be processed. Claims must be submitted within 30 days of the expense date.');
    doc.page.margins.bottom = 0; // the footer sits below the margin without starting a new page
    doc.font('Helvetica').fontSize(7).fillColor(MUTED).text(`Printed from the Nextup hub · ${c.ref || ''} · ${STATUS_LABELS[c.status]}`, L, doc.page.height - 26, { width: W, align: 'right', lineBreak: false });
    doc.end();
  });
}

module.exports = { createReimbursements, formPdf, STATUSES, STATUS_LABELS, DOCUMENTS, PAYMENT_MODES };
