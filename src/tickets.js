'use strict';

/**
 * Tickets (since 1.15; they were "project events" in 1.14 and are migrated, see migrateTickets below).
 *
 * A ticket is anything that needs people to act, anywhere in the company: a problem on a robot in
 * production, a repair at a customer's site, a faulty conveyor, a broken laptop, initial commissioning…
 * It is about one thing (its "subject"): a project, a robot (in the build or already delivered), a piece
 * of equipment on a project, a tagged asset, a stock item, a client, or nothing in particular ("general").
 * A robot or equipment on a project links the ticket to that project too, so it shows on both pages.
 *
 *   GET    /tickets/meta                       types, statuses, task statuses, priorities, departments, people
 *   GET    /tickets/subjects?q=&kind=          things a ticket can be about (for the picker)
 *   GET    /tickets?scope=mine|reported|unassigned|all&status=open|closed|all&link=<id>&q=
 *   POST   /tickets                            { type, typeLabel?, title, description?, priority?, dueDate?,
 *                                                subject: { kind, id, projectId? }, ownerId?, assigneeIds?,
 *                                                tagUserIds?, tagTeams? }
 *   GET    /projects/:id/tickets               the tickets of one project (status=open|closed|all)
 *   POST   /projects/:id/tickets               a ticket about the project (or { unitId } a robot on it)
 *   GET    /units/:id/tickets                  the tickets of one robot
 *   GET    /tickets/:id                        the ticket, its tasks and the newest 40 timeline entries
 *   GET    /tickets/:id/log?before=ISO         older timeline entries
 *   PATCH  /tickets/:id                        { status?, priority?, dueDate?, title?, description?, type?, typeLabel?, note? }
 *   POST   /tickets/:id/assign                 { ownerId?, add?: [userId], remove?: [userId], note? }
 *   POST   /tickets/:id/tasks                  { text, assigneeId?, dueDate? }
 *   PATCH  /tickets/:id/tasks/:taskId          { status?, text?, assigneeId?, dueDate?, note? }
 *   DELETE /tickets/:id/tasks/:taskId
 *   POST   /tickets/:id/log                    { text?, photoIds?, tagUserIds?, tagTeams? }
 *   POST   /tickets/:id/photos                 { name, type, data, thumb, width, height, clientPhotoId? }
 *   GET    /ticket-photos/:id[?size=thumb]
 *   DELETE /tickets/:id                        (founder, HR, super user) with its tasks, timeline and photos
 *   GET    /notifications/inbox?limit=         your notifications (tickets and bug reports), newest first
 *   POST   /notifications/inbox/read           { ids } | { ticketId } | { bugNumber } | { all: true }
 *
 * The 1.14 addresses (/project-events/…, /projects/:id/events, /event-photos/…) still answer, so the
 * Android app 1.3.0 keeps working until it is updated.
 *
 *   POST   /tickets/:id/ping                   { userIds?, department?, taskIds?, text? } ask for a status update (1.17)
 *
 * Who may do what (1.17: checked here, on the server, for every call):
 *   - Everyone signed in may raise a ticket, read its header and general updates, post updates and photos, tag people.
 *   - Founders, HR, leads (and people with lead powers) and the super user ("managers") assign: they pick
 *     the person in charge and the team under them, and may change anything on any ticket.
 *   - The person in charge has temporary powers on that one ticket, until it is closed: builds the team (each
 *     member in a department: Software, Electrical, Mechanical…), builds and changes the task list, moves any
 *     task, approves, changes the ticket's status, and pings members for a status update.
 *   - Departments: each task belongs to a department (or none: "General"). A team member sees the tasks of
 *     their own department, the general ones and the ones given to them, nothing else, and the timeline
 *     hides the other departments' task updates. The person in charge, whoever raised the ticket and the
 *     managers see everything.
 *   - A member moves only their own tasks (given to them), or takes an open task of their department.
 *     A task waiting for approval is approved (done or not done) by the person in charge or a manager.
 *   - Whoever raised it may still correct its title and description. Closing: managers and the person in charge.
 *
 * Collections: tickets, ticket_tasks (one document per task, so two people ticking tasks never overwrite
 * each other), event_log (the timeline, append-only; `eventId` is the ticket id), event_photos (same),
 * notifications (each person's inbox; expires after 120 days). The 1.14 collection project_events is left
 * as it was, as a backup of the old data.
 */

const crypto = require('crypto');
const express = require('express');
const { can } = require('./permissions');
const D = require('./dates');
const { createInserter, createToucher } = require('./writeBuffer');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const ids = (v, max = 50) => [...new Set((Array.isArray(v) ? v : []).map((x) => str(x, 60)).filter(Boolean))].slice(0, max);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const TICKET_TYPES = ['problem', 'repair', 'production', 'quality', 'service', 'commissioning', 'installation', 'inspection', 'training', 'request', 'custom'];
const TYPE_LABELS = { problem: 'Problem', repair: 'Repair', production: 'Production issue', quality: 'Quality', service: 'Service', commissioning: 'Commissioning', installation: 'Installation', inspection: 'Inspection', training: 'Training', request: 'Request', custom: 'Other' };
const STATUSES = ['open', 'in_progress', 'on_hold', 'waiting_approval', 'resolved', 'closed'];
const STATUS_LABELS = { open: 'Open', in_progress: 'In progress', on_hold: 'On hold', waiting_approval: 'Waiting approval', resolved: 'Resolved', closed: 'Closed' };
const OPEN_STATUSES = ['open', 'in_progress', 'on_hold', 'waiting_approval'];
const TASK_STATUSES = ['pending', 'in_progress', 'on_hold', 'waiting_approval', 'done', 'not_done'];
const TASK_STATUS_LABELS = { pending: 'Pending', in_progress: 'In progress', on_hold: 'On hold', waiting_approval: 'Waiting approval', done: 'Done', not_done: 'Not done' };
const FINISHED_TASK = ['done', 'not_done'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const SUBJECT_KINDS = ['project', 'robot', 'equipment', 'asset', 'item', 'client', 'general'];
const SUBJECT_LABELS = { project: 'Project', robot: 'Robot', equipment: 'Equipment', asset: 'Tagged asset', item: 'Stock item', client: 'Client', general: 'General' };
const PAGE = 40;
const MAX_TASKS = 100;
const MAX_PHOTO_CHARS = 1600000;
const MAX_THUMB_CHARS = 120000;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const NOTIFICATION_DAYS = 120;
// Departments a ticket's work is split into. The hub's team names are added to these.
const DEFAULT_DEPARTMENTS = ['Software', 'Electrical', 'Mechanical', 'Hardware', 'Production', 'Quality', 'Purchase', 'Service'];
const PING_GAP_MS = 2 * 60 * 1000; // the same person is pinged on the same ticket at most every 2 minutes

function createTickets({ db, requireUser, live }) {
  const tickets = db.collection('tickets');
  const tasks = db.collection('ticket_tasks');
  const log = db.collection('event_log');
  const photos = db.collection('event_photos');
  const inbox = db.collection('notifications');
  const projects = db.collection('projects');
  const users = db.collection('users');
  const units = db.collection('production_units');
  const assets = db.collection('assets');
  const items = db.collection('inventory_items');
  const clients = db.collection('clients');
  const counters = db.collection('counters');
  const router = express.Router();

  const logWriter = createInserter(log);
  const inboxWriter = createInserter(inbox);
  const touch = createToucher(tickets);

  const isManager = (u) => can(u, 'tickets.assign');
  const isOwner = (u, t) => !!t.ownerId && t.ownerId === u._id;
  const isAssignee = (u, t) => (t.assignees || []).some((a) => a.userId === u._id);
  // The person in charge's powers are temporary: they end when the ticket is closed.
  const ownerActive = (u, t) => isOwner(u, t) && t.status !== 'closed';
  const canAssign = (u, t) => isManager(u) || ownerActive(u, t);
  const canEdit = (u, t) => canAssign(u, t) || t.reporterId === u._id;
  // A team member may only hand the ticket back for review (waiting approval); the rest is the runners'.
  const canSetStatus = (u, t, status) => canAssign(u, t) || (isAssignee(u, t) && status === 'waiting_approval' && t.status !== 'closed');
  /** Sees every task and every task update: managers, the person in charge, whoever raised it. */
  const seesAll = (u, t) => isManager(u) || isOwner(u, t) || t.reporterId === u._id;
  const deptKey = (d) => String(d || '').trim().toLowerCase();
  /** The departments this person works in on this ticket. */
  const myDepts = (u, t) => (t.assignees || []).filter((a) => a.userId === u._id && a.department).map((a) => deptKey(a.department));
  const deptVisible = (u, t, dept) => !dept || seesAll(u, t) || myDepts(u, t).includes(deptKey(dept));
  const taskVisible = (u, t, task) => !!task && (task.assigneeId === u._id || deptVisible(u, t, task.department));
  /** Moves a task along: the runners, whoever it is given to, or a member of its department taking an open task. */
  const canWorkTask = (u, t, task) => !!task && (canAssign(u, t) || task.assigneeId === u._id
    || (!task.assigneeId && !!task.department && myDepts(u, t).includes(deptKey(task.department)) && t.status !== 'closed'));
  const entryVisible = (u, t, e) => (!e.department && !(e.private && e.private.length)) || seesAll(u, t)
    || (e.department ? myDepts(u, t).includes(deptKey(e.department)) : false) || (e.private || []).includes(u._id);
  const actorName = (u) => (u.hidden ? 'Nextup' : u.name);
  const typeName = (t) => (t.type === 'custom' ? t.typeLabel || 'Other' : TYPE_LABELS[t.type] || t.type);

  async function nextRef() {
    const r = await counters.findOneAndUpdate({ _id: 'ticket' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
    return `TKT-${r.seq}`;
  }

  /** People who can be put on a ticket or tagged: every active, visible account. */
  async function people() {
    const list = await users.find({ active: { $ne: false }, hidden: { $ne: true }, deleted: { $ne: true } }).toArray();
    return list.filter((u) => can(u, 'tickets.view')).sort((a, b) => a.name.localeCompare(b.name));
  }
  async function peopleById(list) {
    const want = new Set(list.filter(Boolean));
    if (!want.size) return new Map();
    return new Map((await people()).filter((u) => want.has(u._id)).map((u) => [u._id, u]));
  }
  async function membersOf(teams) {
    if (!teams.length) return [];
    const want = new Set(teams.map((t) => t.toLowerCase()));
    return (await people()).filter((u) => u.team && want.has(u.team.toLowerCase()));
  }
  async function teamNames() {
    const map = new Map();
    for (const u of await people()) if (u.team) map.set(u.team, (map.get(u.team) || 0) + 1);
    return [...map.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
  }
  async function departmentList() {
    const map = new Map(DEFAULT_DEPARTMENTS.map((d) => [d.toLowerCase(), d]));
    for (const t of await teamNames()) if (!map.has(t.name.toLowerCase())) map.set(t.name.toLowerCase(), t.name);
    return [...map.values()];
  }
  /** A department as typed, in the spelling of the known one ('software' → 'Software'); '' for none. */
  async function department(v) {
    const s = str(v, 40).replace(/\s+/g, ' ');
    if (!s) return '';
    const known = (await departmentList()).find((d) => d.toLowerCase() === s.toLowerCase());
    return known || s.replace(/\b\w/g, (c) => c.toUpperCase());
  }
  /** A new team member's department: their team, if it is one of the departments. */
  async function defaultDepartment(u) {
    if (!u?.team) return '';
    return (await departmentList()).find((d) => d.toLowerCase() === u.team.toLowerCase()) || '';
  }
  const member = async (u, dept) => ({ userId: u._id, name: u.name, team: u.team || '', department: dept !== undefined ? await department(dept) : await defaultDepartment(u) });

  /** Who hears about a new ticket nobody is in charge of yet: founders, HR, and the leads of the reporter's team (all leads if none). */
  async function triagers(reporter) {
    const all = (await people()).filter((u) => isManager(u) && u._id !== reporter._id);
    const top = all.filter((u) => u.role === 'founder' || u.role === 'hr');
    const leads = all.filter((u) => !top.includes(u));
    const mine = reporter.team ? leads.filter((u) => (u.team || '').toLowerCase() === reporter.team.toLowerCase()) : [];
    return [...top, ...(mine.length ? mine : leads)];
  }

  const mineOf = (t, u) => t.ownerId === u._id || isAssignee(u, t) || (t.involvedIds || []).includes(u._id);
  function ticketView(t, u) {
    const out = { ...t };
    delete out.involvedIds;
    delete out.searchText;
    out.can = {
      assign: canAssign(u, t), owner: isManager(u), status: canAssign(u, t), askApproval: canSetStatus(u, t, 'waiting_approval'), close: canAssign(u, t), edit: canEdit(u, t),
      tasks: canAssign(u, t), work: canAssign(u, t), ping: canAssign(u, t), seeAll: seesAll(u, t), delete: can(u, 'tickets.delete'),
    };
    out.myDepartments = (t.assignees || []).filter((a) => a.userId === u._id && a.department).map((a) => a.department);
    out.inCharge = isOwner(u, t);
    if (out.lastLog && !entryVisible(u, t, out.lastLog)) out.lastLog = { ...out.lastLog, text: 'Task update (another department)' };
    out.mine = mineOf(t, u);
    return out;
  }
  const ROW = { description: 0, involvedIds: 0, searchText: 0 };
  const rowView = (t, u) => {
    const out = { ...t, mine: mineOf(t, u), involvedIds: undefined };
    if (out.lastLog && !entryVisible(u, t, out.lastLog)) out.lastLog = { ...out.lastLog, text: 'Task update (another department)' };
    return out;
  };
  const searchTextOf = (t) => [t.ref, t.oldRef, t.title, t.description, t.subject?.label, t.subject?.ref, t.projectName, t.serial, t.ownerName, t.reporterName, typeName(t)].filter(Boolean).join(' ').toLowerCase();

  async function notifyPeople(userIds, actor, t, { reason, text }) {
    const to = [...new Set(userIds)].filter((x) => x && x !== actor._id);
    if (!to.length) return 0;
    const now = new Date();
    const title = `${t.ref} · ${t.title}`;
    const body = `${actorName(actor)} ${text}`.slice(0, 300);
    const where = t.subject?.label || t.projectName || '';
    const docs = to.map((userId) => ({
      _id: crypto.randomUUID(), userId, kind: 'ticket', reason, eventId: t._id, projectId: t.projectId || null, ref: t.ref,
      title, body, projectName: where, by: actorName(actor), createdAt: now, readAt: null,
      expiresAt: new Date(now.getTime() + NOTIFICATION_DAYS * 86400000),
    }));
    await inboxWriter.add(docs);
    if (live) live.emit('notify', { kind: 'ticket', perm: 'tickets.view', userIds: to, id: t._id, ref: t.ref, projectId: t.projectId || null, title, lines: [body, where] });
    return to.length;
  }

  async function append(t, actor, entry, { extraInc = {}, extraSet = {} } = {}) {
    const now = new Date();
    const doc = { _id: crypto.randomUUID(), eventId: t._id, projectId: t.projectId || null, at: now, byId: actor._id, by: actorName(actor), kind: 'comment', text: '', photos: [], tags: { users: [], teams: [] }, department: '', private: [], ...entry };
    const summary = doc.text || (doc.photos.length ? `${doc.photos.length} photo${doc.photos.length === 1 ? '' : 's'}` : doc.kind);
    await Promise.all([
      logWriter.add(doc),
      touch.touch(t._id, { inc: { logCount: 1, ...extraInc }, set: { lastActivityAt: now, updatedAt: now, lastLog: { by: doc.by, text: summary.slice(0, 160), at: now, kind: doc.kind, department: doc.department || '', private: doc.private || [] }, ...extraSet } }),
    ]);
    return doc;
  }

  async function photosFor(t, photoIds) {
    const list = ids(photoIds, 12);
    if (!list.length) return [];
    const found = await photos.find({ _id: { $in: list }, eventId: t._id }, { projection: { data: 0, thumb: 0 } }).toArray();
    const byId = new Map(found.map((p) => [p._id, p]));
    return list.map((x) => byId.get(x)).filter(Boolean).map((p) => ({ id: p._id, name: p.name, w: p.w, h: p.h }));
  }

  async function resolveTags(body) {
    const userIds = ids(body.tagUserIds, 30);
    const found = await peopleById(userIds);
    const tagUsers = userIds.map((x) => found.get(x)).filter(Boolean).map((u) => ({ userId: u._id, name: u.name, team: u.team || '' }));
    const known = new Map((await teamNames()).map((t) => [t.name.toLowerCase(), t.name]));
    const tagTeams = [...new Set((Array.isArray(body.tagTeams) ? body.tagTeams : []).map((t) => known.get(str(t, 60).toLowerCase())).filter(Boolean))].slice(0, 10);
    const teamPeople = await membersOf(tagTeams);
    return { tagUsers, tagTeams, notifyIds: [...tagUsers.map((t) => t.userId), ...teamPeople.map((u) => u._id)] };
  }

  /**
   * What the ticket is about, checked against the database: { subject, projectId, projectRef, projectName, unitId, serial, linkIds }.
   * subject: { kind, id, ref, label, projectId? } — label is what people read ("C5-0042 · NexC5").
   */
  async function resolveSubject(s) {
    const kind = SUBJECT_KINDS.includes(s?.kind) ? s.kind : 'general';
    const id = str(s?.id, 80);
    const none = { subject: { kind: 'general', id: null, ref: '', label: str(s?.label, 120) || 'General' }, projectId: null, projectRef: '', projectName: '', unitId: null, serial: '', linkIds: [] };
    if (kind === 'general') return { value: none };
    if (!id) return { error: `Pick the ${SUBJECT_LABELS[kind].toLowerCase()} this ticket is about` };
    const withProject = async (out, projectId) => {
      if (!projectId) return out;
      const p = await projects.findOne({ _id: projectId }, { projection: { ref: 1, name: 1, clientId: 1 } });
      if (!p) return out;
      return { ...out, projectId: p._id, projectRef: p.ref, projectName: p.name, linkIds: [...new Set([...out.linkIds, p._id, p.clientId].filter(Boolean))] };
    };
    if (kind === 'project') {
      const p = await projects.findOne({ _id: id }, { projection: { ref: 1, name: 1, clientId: 1 } });
      if (!p) return { error: 'Project not found' };
      return { value: { ...none, subject: { kind, id: p._id, ref: p.ref, label: `${p.ref} · ${p.name}` }, projectId: p._id, projectRef: p.ref, projectName: p.name, linkIds: [p._id, p.clientId].filter(Boolean) } };
    }
    if (kind === 'robot') {
      const u = await units.findOne({ $or: [{ _id: id }, { serial: id.toUpperCase() }] }, { projection: { serial: 1, model: 1, projectId: 1, customer: 1 } });
      if (!u) return { error: 'Robot not found' };
      return { value: await withProject({ ...none, subject: { kind, id: u._id, ref: u.serial, label: `${u.serial} · ${u.model}` }, unitId: u._id, serial: u.serial, linkIds: [u._id] }, u.projectId) };
    }
    if (kind === 'equipment') {
      const projectId = str(s.projectId, 80);
      const p = projectId ? await projects.findOne({ _id: projectId }, { projection: { ref: 1, name: 1, equipment: 1 } }) : null;
      const q = p && (p.equipment || []).find((x) => x._id === id);
      if (!q) return { error: 'That equipment was not found on the project' };
      return { value: await withProject({ ...none, subject: { kind, id: q._id, ref: q.kind || '', label: `${q.name}${q.make ? ` · ${q.make}` : ''}`, projectId: p._id }, linkIds: [q._id] }, p._id) };
    }
    if (kind === 'asset') {
      const a = await assets.findOne({ _id: id }, { projection: { tag: 1, name: 1, projectId: 1, itemId: 1 } });
      if (!a) return { error: 'Asset not found' };
      return { value: await withProject({ ...none, subject: { kind, id: a._id, ref: a.tag, label: `${a.tag} · ${a.name}` }, linkIds: [a._id, a.itemId].filter(Boolean) }, a.projectId) };
    }
    if (kind === 'item') {
      const it = await items.findOne({ _id: id }, { projection: { ref: 1, name: 1 } });
      if (!it) return { error: 'Stock item not found' };
      return { value: { ...none, subject: { kind, id: it._id, ref: it.ref, label: `${it.ref} · ${it.name}` }, linkIds: [it._id] } };
    }
    const c = await clients.findOne({ _id: id }, { projection: { ref: 1, name: 1 } });
    if (!c) return { error: 'Client not found' };
    return { value: { ...none, subject: { kind, id: c._id, ref: c.ref, label: `${c.ref} · ${c.name}` }, linkIds: [c._id] } };
  }

  function normalise(b, partial) {
    const out = {};
    if (!partial || b.title !== undefined) { out.title = str(b.title, 160); if (out.title.length < 3) return { error: 'Give the ticket a short title (what happened)' }; }
    if (!partial || b.type !== undefined) {
      const type = b.type === undefined && !partial ? 'problem' : b.type;
      if (!TICKET_TYPES.includes(type)) return { error: `type must be one of ${TICKET_TYPES.join(', ')}` };
      out.type = type;
    }
    if (b.typeLabel !== undefined || (!partial && out.type === 'custom')) out.typeLabel = str(b.typeLabel, 40);
    if (out.type === 'custom' && !out.typeLabel) return { error: 'Name the custom type (for example Calibration)' };
    if (out.type && out.type !== 'custom') out.typeLabel = '';
    if (b.description !== undefined) out.description = str(b.description, 6000);
    if (b.priority !== undefined || !partial) out.priority = PRIORITIES.includes(b.priority) ? b.priority : 'normal';
    if (b.status !== undefined) {
      const st = b.status === 'waiting' ? 'on_hold' : b.status; // 1.14 name
      if (!STATUSES.includes(st)) return { error: `status must be one of ${STATUSES.join(', ')}` };
      out.status = st;
    }
    if (b.dueDate !== undefined) { const v = str(b.dueDate, 10); if (v && !D.isDate(v)) return { error: 'dueDate must look like 2026-12-01' }; out.dueDate = v || null; }
    return { value: out };
  }

  async function loadTicket(req, res) {
    const key = String(req.params.id);
    const t = await tickets.findOne(/^(TKT|EVT)-\d+$/i.test(key) ? { $or: [{ ref: key.toUpperCase() }, { oldRef: key.toUpperCase() }] } : { _id: key });
    if (!t) { res.status(404).json({ error: 'Ticket not found' }); return null; }
    return t;
  }
  const taskList = (ticketId) => tasks.find({ ticketId }).sort({ order: 1 }).toArray();
  async function taskCounts(ticketId) {
    const list = await tasks.find({ ticketId }, { projection: { status: 1 } }).toArray();
    return { taskCount: list.length, taskDone: list.filter((x) => x.status === 'done').length, taskFinished: list.filter((x) => FINISHED_TASK.includes(x.status)).length, taskWaiting: list.filter((x) => x.status === 'waiting_approval').length };
  }

  // ── reading ───────────────────────────────────────────────────
  const meta = wrap(async (req, res) => {
    res.json({
      types: TICKET_TYPES, typeLabels: TYPE_LABELS, statuses: STATUSES, statusLabels: STATUS_LABELS, openStatuses: OPEN_STATUSES,
      taskStatuses: TASK_STATUSES, taskStatusLabels: TASK_STATUS_LABELS, priorities: PRIORITIES, subjectKinds: SUBJECT_KINDS, subjectLabels: SUBJECT_LABELS,
      canAssign: isManager(req.user),
      teams: await teamNames(),
      departments: await departmentList(),
      people: (await people()).map((u) => ({ _id: u._id, name: u.name, team: u.team || '', role: u.role, title: u.title || '', manager: isManager(u) })),
    });
  });
  router.get(['/tickets/meta', '/project-events/meta'], requireUser('tickets.view'), meta);

  router.get('/tickets/subjects', requireUser('tickets.view'), wrap(async (req, res) => {
    const kind = String(req.query.kind || '');
    const words = str(req.query.q, 80).toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (...xs) => { const s = xs.filter(Boolean).join(' ').toLowerCase(); return words.every((w) => s.includes(w)); };
    const out = [];
    const want = (k) => !kind || kind === k;
    const projList = (want('project') || want('equipment')) ? await projects.find({}, { projection: { ref: 1, name: 1, status: 1, equipment: 1, customer: 1, updatedAt: 1 } }).sort({ updatedAt: -1 }).limit(500).toArray() : [];
    if (want('project')) projList.filter((p) => hit(p.ref, p.name, p.customer?.company)).slice(0, 15).forEach((p) => out.push({ kind: 'project', id: p._id, ref: p.ref, label: `${p.ref} · ${p.name}`, hint: [p.customer?.company, p.status].filter(Boolean).join(' · ') }));
    if (want('robot')) {
      const list = await units.find({}, { projection: { serial: 1, model: 1, phase: 1, customer: 1, projectId: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(1000).toArray();
      const cust = (u) => (u.customer && typeof u.customer === 'object' ? [u.customer.company, u.customer.city].filter(Boolean).join(', ') : u.customer || '');
      list.filter((u) => hit(u.serial, u.model, cust(u))).slice(0, 15).forEach((u) => out.push({ kind: 'robot', id: u._id, ref: u.serial, label: `${u.serial} · ${u.model}`, hint: [u.phase, cust(u)].filter(Boolean).join(' · ') }));
    }
    if (want('equipment')) projList.flatMap((p) => (p.equipment || []).map((q) => ({ q, p }))).filter(({ q, p }) => hit(q.name, q.kind, q.make, q.model, q.serial, p.ref, p.name)).slice(0, 15)
      .forEach(({ q, p }) => out.push({ kind: 'equipment', id: q._id, projectId: p._id, ref: q.kind || '', label: `${q.name}${q.make ? ` · ${q.make}` : ''}`, hint: `${p.ref} · ${p.name}` }));
    if (want('asset') && words.length) {
      const list = await assets.find({ status: { $ne: 'scrapped' } }, { projection: { tag: 1, name: 1, serial: 1, projectId: 1, createdAt: 1 } }).sort({ createdAt: -1 }).limit(3000).toArray();
      list.filter((a) => hit(a.tag, a.name, a.serial)).slice(0, 15).forEach((a) => out.push({ kind: 'asset', id: a._id, ref: a.tag, label: `${a.tag} · ${a.name}`, hint: a.serial ? `S/N ${a.serial}` : '' }));
    }
    if (want('item') && (words.length || kind === 'item')) {
      const list = await items.find({}, { projection: { ref: 1, name: 1, make: 1, model: 1, quantity: 1, unit: 1 } }).limit(5000).toArray();
      list.filter((i) => hit(i.ref, i.name, i.make, i.model)).slice(0, 15).forEach((i) => out.push({ kind: 'item', id: i._id, ref: i.ref, label: `${i.ref} · ${i.name}`, hint: `${i.quantity} ${i.unit || ''} in store` }));
    }
    if (want('client') && can(req.user, 'clients.view')) {
      const list = await clients.find({}, { projection: { ref: 1, name: 1, city: 1 } }).limit(1000).toArray();
      list.filter((c) => hit(c.ref, c.name, c.city)).slice(0, 10).forEach((c) => out.push({ kind: 'client', id: c._id, ref: c.ref, label: `${c.ref} · ${c.name}`, hint: c.city || '' }));
    }
    res.json({ subjects: out.slice(0, 60) });
  }));

  const statusFilter = (s) => (s === 'closed' ? { status: { $in: ['resolved', 'closed'] } } : s === 'all' ? {} : { status: { $in: OPEN_STATUSES } });
  async function listTickets(filter, u, limit = 300) {
    const list = await tickets.find(filter, { projection: ROW }).sort({ lastActivityAt: -1 }).limit(limit).toArray();
    return list.map((t) => rowView(t, u));
  }

  router.get(['/tickets', '/project-events'], requireUser('tickets.view'), wrap(async (req, res) => {
    const filter = statusFilter(String(req.query.status || 'open'));
    const scope = String(req.query.scope || (req.path === '/project-events' ? 'mine' : 'all'));
    if (scope === 'mine') filter.involvedIds = req.user._id;
    else if (scope === 'reported') filter.reporterId = req.user._id;
    else if (scope === 'unassigned') filter.ownerId = null;
    if (req.query.link) filter.linkIds = str(req.query.link, 80);
    if (req.query.kind && SUBJECT_KINDS.includes(req.query.kind)) filter['subject.kind'] = req.query.kind;
    if (req.query.q) filter.searchText = { $regex: escapeRegex(str(req.query.q, 80).toLowerCase()) };
    const list = await listTickets(filter, req.user, 300);
    const counts = {};
    if (req.query.counts) {
      const open = await tickets.find({ status: { $in: OPEN_STATUSES } }, { projection: { ownerId: 1, involvedIds: 1, reporterId: 1 } }).toArray();
      counts.mine = open.filter((t) => (t.involvedIds || []).includes(req.user._id)).length;
      counts.unassigned = open.filter((t) => !t.ownerId).length;
      counts.reported = open.filter((t) => t.reporterId === req.user._id).length;
      counts.open = open.length;
    }
    res.json({ tickets: list, events: list, counts });
  }));

  router.get(['/projects/:id/tickets', '/projects/:id/events'], requireUser('tickets.view'), wrap(async (req, res) => {
    const pid = String(req.params.id);
    const list = await listTickets({ projectId: pid, ...statusFilter(String(req.query.status || 'all')) }, req.user);
    const all = await tickets.find({ projectId: pid }, { projection: { status: 1 } }).toArray();
    res.json({ tickets: list, events: list, counts: { open: all.filter((e) => OPEN_STATUSES.includes(e.status)).length, total: all.length } });
  }));

  router.get('/units/:id/tickets', requireUser('tickets.view'), wrap(async (req, res) => {
    const list = await listTickets({ linkIds: String(req.params.id), ...statusFilter(String(req.query.status || 'all')) }, req.user, 100);
    res.json({ tickets: list, counts: { open: list.filter((t) => OPEN_STATUSES.includes(t.status)).length, total: list.length } });
  }));

  router.get(['/tickets/:id', '/project-events/:id'], requireUser('tickets.view'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    const [page, taskDocs] = await Promise.all([visibleLog(t, req.user, null), taskList(t._id)]);
    const view = ticketView(t, req.user);
    const shown = taskDocs.filter((k) => taskVisible(req.user, t, k));
    view.hiddenTasks = taskDocs.length - shown.length;
    res.json({ ticket: view, event: view, tasks: shown.map((k) => ({ ...k, canWork: canWorkTask(req.user, t, k) })), log: page.log, more: page.more });
  }));

  /** One page of the timeline this person may see (other departments' task updates left out). */
  async function visibleLog(t, u, before) {
    const out = [];
    let cursor = before;
    let more = false;
    for (let round = 0; round < 10 && out.length <= PAGE; round++) {
      const filter = { eventId: t._id, ...(cursor ? { at: { $lt: cursor } } : {}) };
      const batch = await log.find(filter).sort({ at: -1 }).limit(PAGE * 2).toArray();
      for (const e of batch) if (entryVisible(u, t, e)) out.push(e);
      if (batch.length < PAGE * 2) { more = out.length > PAGE; break; }
      cursor = batch[batch.length - 1].at;
      more = true;
    }
    return { log: out.slice(0, PAGE).map(({ private: p, ...e }) => e), more: more || out.length > PAGE };
  }
  router.get(['/tickets/:id/log', '/project-events/:id/log'], requireUser('tickets.view'), wrap(async (req, res) => {
    const before = new Date(String(req.query.before || ''));
    if (Number.isNaN(before.getTime())) return res.status(400).json({ error: 'before must be a date and time' });
    const t = await loadTicket(req, res);
    if (!t) return;
    res.json(await visibleLog(t, req.user, before));
  }));

  // ── creating ──────────────────────────────────────────────────
  async function create(req, res, subjectIn) {
    const b = req.body || {};
    const { value, error } = normalise(b, false);
    if (error) return res.status(400).json({ error });
    const sub = await resolveSubject(subjectIn);
    if (sub.error) return res.status(400).json({ error: sub.error });
    const manager = isManager(req.user);
    // Only managers pick who is in charge and the team. Anyone else's ticket waits for a manager
    // (they are told), unless they say they will handle it themselves.
    let ownerId = manager ? str(b.ownerId, 60) : (b.ownerId === req.user._id || b.selfOwner === true ? req.user._id : '');
    const assigneeIds = manager ? ids(b.assigneeIds, 20) : [];
    const found = await peopleById([...assigneeIds, ownerId]);
    let owner = ownerId ? (found.get(ownerId) || (ownerId === req.user._id ? req.user : null)) : null;
    if (ownerId && !owner) return res.status(400).json({ error: 'The person in charge must be someone in the hub' });
    if (!owner) ownerId = null;
    const deptOf = b.assigneeDepartments && typeof b.assigneeDepartments === 'object' ? b.assigneeDepartments : {};
    const assignees = [];
    for (const u of assigneeIds.filter((x) => x !== ownerId).map((x) => found.get(x)).filter(Boolean)) assignees.push(await member(u, deptOf[u._id]));
    const tags = await resolveTags(b);
    const now = new Date();
    const t = {
      _id: crypto.randomUUID(), ref: await nextRef(), status: 'open', description: '', dueDate: null, typeLabel: '', ...value,
      ...sub.value,
      ownerId: owner ? owner._id : null, ownerName: owner ? actorName(owner) : '',
      reporterId: req.user._id, reporterName: actorName(req.user), reporterTeam: req.user.team || '',
      assignedById: owner && manager ? req.user._id : null, assignedByName: owner && manager ? actorName(req.user) : '', assignedAt: owner ? now : null,
      assignees, teams: tags.tagTeams,
      involvedIds: [...new Set([req.user._id, owner?._id, ...assignees.map((a) => a.userId), ...tags.tagUsers.map((x) => x.userId)].filter(Boolean))],
      taskCount: 0, taskDone: 0, taskFinished: 0, taskWaiting: 0,
      logCount: 0, photoCount: 0, lastActivityAt: now, lastLog: null, createdAt: now, updatedAt: now, closedAt: null,
    };
    t.searchText = searchTextOf(t);
    await tickets.insertOne(t);
    const pics = await photosFor(t, b.photoIds);
    await append(t, req.user, {
      kind: 'created', text: t.description ? t.description.slice(0, 2000) : `${typeName(t)} raised`, photos: pics,
      tags: { users: tags.tagUsers, teams: tags.tagTeams },
    }, { extraInc: { photoCount: pics.length } });
    const about = t.subject.kind === 'general' ? '' : ` on ${t.subject.label}`;
    const what = `raised ${typeName(t).toLowerCase()}${about}`;
    if (owner) {
      await notifyPeople([owner._id], req.user, t, { reason: 'assigned', text: `${what} and put you in charge` });
      await notifyPeople(assignees.map((a) => a.userId), req.user, t, { reason: 'assigned', text: `${what} and assigned you to it` });
    } else {
      await notifyPeople((await triagers(req.user)).map((u) => u._id), req.user, t, { reason: 'triage', text: `${what}. It needs someone in charge` });
    }
    const already = new Set([owner?._id, ...assignees.map((a) => a.userId)]);
    await notifyPeople(tags.notifyIds.filter((x) => !already.has(x)), req.user, t, { reason: 'tagged', text: `${what} and tagged you${tags.tagTeams.length ? ` (${tags.tagTeams.join(', ')})` : ''}` });
    const view = ticketView(await tickets.findOne({ _id: t._id }), req.user);
    res.status(201).json({ ticket: view, event: view });
  }

  router.post('/tickets', requireUser('tickets.create'), wrap((req, res) => create(req, res, req.body?.subject)));
  router.post(['/projects/:id/tickets', '/projects/:id/events'], requireUser('tickets.create'), wrap(async (req, res) => {
    const pid = String(req.params.id);
    const unitId = str(req.body?.unitId, 60);
    if (unitId) {
      const u = await units.findOne({ _id: unitId, projectId: pid }, { projection: { _id: 1 } });
      if (!u) return res.status(400).json({ error: 'That robot is not on this project' });
      return create(req, res, { kind: 'robot', id: unitId });
    }
    if (!(await projects.findOne({ _id: pid }, { projection: { _id: 1 } }))) return res.status(404).json({ error: 'Project not found' });
    return create(req, res, { kind: 'project', id: pid });
  }));

  // ── changing ──────────────────────────────────────────────────
  router.patch(['/tickets/:id', '/project-events/:id'], requireUser('tickets.view'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    const b = req.body || {};
    const { value, error } = normalise(b, true);
    if (error) return res.status(400).json({ error });
    let sub = null;
    if (b.subject !== undefined) { sub = await resolveSubject(b.subject); if (sub.error) return res.status(400).json({ error: sub.error }); }
    const onlyStatus = Object.keys(value).every((k) => k === 'status') && !sub;
    if (onlyStatus ? !canSetStatus(req.user, t, value.status) : !canEdit(req.user, t)) {
      return res.status(403).json({ error: onlyStatus ? 'Only the person in charge, HR, a lead or a founder can change its status. Team members update their own tasks, or mark the ticket waiting approval.' : 'Only whoever raised it, the person in charge, or a lead can change this ticket' });
    }
    if (value.status === 'closed' && t.status !== 'closed' && !canAssign(req.user, t)) return res.status(403).json({ error: 'Only the person in charge or a lead can close a ticket. Mark it resolved or waiting approval.' });
    const changes = [];
    if (value.status && value.status !== t.status) { changes.push(`Status: ${STATUS_LABELS[value.status]}`); value.closedAt = OPEN_STATUSES.includes(value.status) ? null : new Date(); }
    if (value.priority && value.priority !== t.priority) changes.push(`Priority: ${value.priority}`);
    if (value.dueDate !== undefined && value.dueDate !== t.dueDate) changes.push(value.dueDate ? `Due ${value.dueDate}` : 'No due date');
    if (value.title && value.title !== t.title) changes.push(`Title: ${value.title}`);
    if (value.type && (value.type !== t.type || value.typeLabel !== t.typeLabel)) changes.push(`Type: ${value.type === 'custom' ? value.typeLabel : TYPE_LABELS[value.type]}`);
    if (value.description !== undefined && value.description !== t.description) changes.push('Description changed');
    if (sub && (sub.value.subject.kind !== t.subject?.kind || sub.value.subject.id !== t.subject?.id)) { Object.assign(value, sub.value); changes.push(`About: ${sub.value.subject.label}`); }
    if (!changes.length) return res.json({ ticket: ticketView(t, req.user), event: ticketView(t, req.user) });
    const fresh = { ...t, ...value };
    value.searchText = searchTextOf(fresh);
    value.updatedAt = new Date();
    await tickets.updateOne({ _id: t._id }, { $set: value });
    const note = str(b.note, 2000);
    await append(fresh, req.user, { kind: 'change', text: [changes.join(' · '), note].filter(Boolean).join('\n'), meta: { status: value.status || null } });
    if (value.status && value.status !== t.status) {
      const to = [t.reporterId, t.ownerId, t.assignedById, ...(t.assignees || []).map((a) => a.userId)];
      await notifyPeople(to, req.user, fresh, { reason: 'status', text: `marked it ${STATUS_LABELS[value.status].toLowerCase()}` });
    }
    const view = ticketView(await tickets.findOne({ _id: t._id }), req.user);
    res.json({ ticket: view, event: view });
  }));

  router.post(['/tickets/:id/assign', '/project-events/:id/assign'], requireUser('tickets.view'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    if (!canAssign(req.user, t)) return res.status(403).json({ error: 'Only HR, a lead, a founder or the person in charge can assign people to this ticket' });
    const b = req.body || {};
    // add: [userId] or [{ userId, department }]; departments: { userId: 'Software' } moves people already on it.
    const addList = (Array.isArray(b.add) ? b.add : []).slice(0, 20).map((x) => (x && typeof x === 'object' ? { id: str(x.userId, 60), department: x.department } : { id: str(x, 60) })).filter((x) => x.id);
    const addDept = new Map(addList.filter((x) => x.department !== undefined).map((x) => [x.id, x.department]));
    const add = [...new Set(addList.map((x) => x.id))];
    const moveDept = b.departments && typeof b.departments === 'object' && !Array.isArray(b.departments) ? Object.entries(b.departments).slice(0, 50) : [];
    const remove = new Set(ids(b.remove, 50));
    const ownerId = str(b.ownerId, 60);
    if (ownerId && ownerId !== t.ownerId && !isManager(req.user)) return res.status(403).json({ error: 'Only HR, a lead or a founder can change who is in charge' });
    const found = await peopleById([...add, ownerId]);
    if (ownerId && !found.get(ownerId)) return res.status(400).json({ error: 'The person in charge must be someone in the hub' });
    const newOwner = ownerId && ownerId !== t.ownerId ? found.get(ownerId) : null;
    const finalOwner = newOwner ? newOwner._id : t.ownerId;
    const before = new Map((t.assignees || []).map((a) => [a.userId, a]));
    const assignees = (t.assignees || []).filter((a) => !remove.has(a.userId) && a.userId !== finalOwner).map((a) => ({ ...a }));
    const added = [];
    for (const x of add) {
      const u = found.get(x);
      if (u && u._id !== finalOwner && !assignees.some((a) => a.userId === u._id)) { assignees.push(await member(u, addDept.get(u._id))); added.push(u); }
    }
    const moved = [];
    for (const [userId, dept] of moveDept) {
      const a = assignees.find((x) => x.userId === userId);
      if (!a) continue;
      const d = await department(dept);
      if (d !== (a.department || '')) { a.department = d; moved.push(`${a.name} → ${d || 'no department'}`); }
    }
    // The old person in charge stays on the team (they know the story), unless taken off.
    if (newOwner && t.ownerId && !remove.has(t.ownerId) && !assignees.some((a) => a.userId === t.ownerId)) assignees.push({ userId: t.ownerId, name: t.ownerName, team: '', department: '' });
    if (assignees.length > 20) return res.status(400).json({ error: 'At most 20 people on one ticket' });
    const removed = [...before.values()].filter((a) => remove.has(a.userId));
    if (!added.length && !removed.length && !newOwner && !moved.length) return res.json({ ticket: ticketView(t, req.user), event: ticketView(t, req.user) });
    const now = new Date();
    const set = { assignees, updatedAt: now };
    if (newOwner) Object.assign(set, { ownerId: newOwner._id, ownerName: newOwner.name, assignedById: req.user._id, assignedByName: actorName(req.user), assignedAt: now });
    if (newOwner && t.status === 'open') set.status = 'in_progress';
    const joined = [...added.map((u) => u._id), ...(newOwner ? [newOwner._id] : [])];
    const fresh = { ...t, ...set, involvedIds: [...new Set([...(t.involvedIds || []), ...joined])] };
    set.searchText = searchTextOf(fresh);
    await tickets.updateOne({ _id: t._id }, { $set: set, ...(joined.length ? { $addToSet: { involvedIds: { $each: joined } } } : {}) });
    const parts = [
      newOwner && `${newOwner.name} is in charge`,
      added.length && `Team: added ${added.map((u) => { const a = assignees.find((x) => x.userId === u._id); return a?.department ? `${u.name} (${a.department})` : u.name; }).join(', ')}`,
      moved.length && `Departments: ${moved.join(', ')}`,
      removed.length && `Took off ${removed.map((a) => a.name).join(', ')}`,
      set.status && 'Status: In progress',
    ].filter(Boolean);
    const note = str(b.note, 1000);
    await append(fresh, req.user, { kind: 'assign', text: [parts.join(' · '), note].filter(Boolean).join('\n') });
    if (newOwner) await notifyPeople([newOwner._id], req.user, fresh, { reason: 'assigned', text: `put you in charge${note ? `: “${note.slice(0, 120)}”` : ''}` });
    await notifyPeople(added.map((u) => u._id).filter((x) => x !== newOwner?._id), req.user, fresh, { reason: 'assigned', text: `added you to the team${fresh.ownerName ? ` under ${fresh.ownerName}` : ''}` });
    if (newOwner && t.reporterId !== req.user._id) await notifyPeople([t.reporterId], req.user, fresh, { reason: 'status', text: `put ${newOwner.name} in charge of the ticket you raised` });
    const view = ticketView(await tickets.findOne({ _id: t._id }), req.user);
    res.json({ ticket: view, event: view });
  }));

  // ── tasks ─────────────────────────────────────────────────────
  async function afterTasks(t) {
    const c = await taskCounts(t._id);
    await tickets.updateOne({ _id: t._id }, { $set: c });
    return c;
  }
  async function taskAssignee(id) {
    if (!id) return { value: { assigneeId: null, assigneeName: '' } };
    const u = (await peopleById([id])).get(id);
    if (!u) return { error: 'That person is not in the hub' };
    return { value: { assigneeId: u._id, assigneeName: u.name }, user: u };
  }

  router.post('/tickets/:id/tasks', requireUser('tickets.view'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    if (!canAssign(req.user, t)) return res.status(403).json({ error: 'Only the person in charge, HR, a lead or a founder can build the task list' });
    const b = req.body || {};
    const lines = (Array.isArray(b.texts) ? b.texts : [b.text]).map((x) => str(x, 300)).filter(Boolean).slice(0, 30);
    if (!lines.length) return res.status(400).json({ error: 'Write the task' });
    if ((await tasks.countDocuments({ ticketId: t._id })) + lines.length > MAX_TASKS) return res.status(400).json({ error: `A ticket can have up to ${MAX_TASKS} tasks` });
    const who = await taskAssignee(str(b.assigneeId, 60));
    if (who.error) return res.status(400).json({ error: who.error });
    const due = str(b.dueDate, 10);
    if (due && !D.isDate(due)) return res.status(400).json({ error: 'dueDate must look like 2026-12-01' });
    // The task's department: as given, else the department of whoever it is given to on this ticket.
    const onTeam = who.user ? (t.assignees || []).find((a) => a.userId === who.user._id) : null;
    const dept = b.department !== undefined ? await department(b.department) : (onTeam?.department || (who.user ? await defaultDepartment(who.user) : ''));
    // Giving a task to someone not on the team puts them on it, in that department.
    if (who.user && !onTeam && who.user._id !== t.ownerId) {
      const m = await member(who.user, dept);
      if ((t.assignees || []).length >= 20) return res.status(400).json({ error: 'At most 20 people on one ticket' });
      t.assignees = [...(t.assignees || []), m];
      await tickets.updateOne({ _id: t._id }, { $set: { assignees: t.assignees } });
    }
    const last = await tasks.find({ ticketId: t._id }).sort({ order: -1 }).limit(1).toArray();
    let order = last.length ? last[0].order : 0;
    const now = new Date();
    const docs = lines.map((text) => ({
      _id: crypto.randomUUID(), ticketId: t._id, order: ++order, text, status: 'pending', ...who.value, department: dept, dueDate: due || null,
      createdById: req.user._id, createdBy: actorName(req.user), createdAt: now, updatedAt: now, updatedBy: actorName(req.user),
      history: [{ at: now, byId: req.user._id, by: actorName(req.user), status: 'pending', note: 'Added' }],
    }));
    for (const d of docs) await tasks.insertOne(d);
    if (who.user && !(t.involvedIds || []).includes(who.user._id)) await tickets.updateOne({ _id: t._id }, { $addToSet: { involvedIds: who.user._id } });
    await afterTasks(t);
    await append(t, req.user, { kind: 'task', department: dept, text: `${dept ? `${dept} · ` : ''}Task${docs.length > 1 ? 's' : ''} added: ${docs.map((d) => d.text).join('; ')}${who.user ? ` (for ${who.user.name})` : ''}` });
    if (who.user) await notifyPeople([who.user._id], req.user, t, { reason: 'task', text: `gave you a task: “${docs[0].text.slice(0, 120)}”${docs.length > 1 ? ` and ${docs.length - 1} more` : ''}` });
    res.status(201).json({ tasks: docs, task: docs[0] });
  }));

  router.patch('/tickets/:id/tasks/:taskId', requireUser('tickets.view'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    const task = await tasks.findOne({ _id: String(req.params.taskId), ticketId: t._id });
    if (!task || !taskVisible(req.user, t, task)) return res.status(404).json({ error: 'Task not found' });
    const b = req.body || {};
    const set = {};
    const said = [];
    const runner = canAssign(req.user, t);
    if (b.text !== undefined || b.assigneeId !== undefined || b.dueDate !== undefined || b.department !== undefined) {
      if (!runner) return res.status(403).json({ error: 'Only the person in charge, HR, a lead or a founder can change a task' });
      if (b.text !== undefined) { const v = str(b.text, 300); if (!v) return res.status(400).json({ error: 'Write the task' }); if (v !== task.text) { set.text = v; said.push(`renamed to “${v}”`); } }
      if (b.dueDate !== undefined) { const v = str(b.dueDate, 10); if (v && !D.isDate(v)) return res.status(400).json({ error: 'dueDate must look like 2026-12-01' }); if ((v || null) !== task.dueDate) { set.dueDate = v || null; said.push(v ? `due ${v}` : 'no due date'); } }
      if (b.assigneeId !== undefined) {
        const who = await taskAssignee(str(b.assigneeId, 60));
        if (who.error) return res.status(400).json({ error: who.error });
        if (who.value.assigneeId !== task.assigneeId) { Object.assign(set, who.value); said.push(who.user ? `given to ${who.user.name}` : 'nobody on it'); set._newAssignee = who.user || null; }
      }
      if (b.department !== undefined) { const d = await department(b.department); if (d !== (task.department || '')) { set.department = d; said.push(`department ${d || 'General'}`); } }
    }
    if (b.status !== undefined) {
      if (!TASK_STATUSES.includes(b.status)) return res.status(400).json({ error: `status must be one of ${TASK_STATUSES.join(', ')}` });
      if (!canWorkTask(req.user, t, task)) return res.status(403).json({ error: task.assigneeId ? `Only ${task.assigneeName || 'the person it is given to'}, the person in charge or a lead can move this task` : 'Only the person in charge, a lead, or someone in its department can move this task' });
      // A member taking an open task of their department: it becomes theirs.
      if (!task.assigneeId && !runner) { set.assigneeId = req.user._id; set.assigneeName = req.user.name; said.push(`taken by ${req.user.name}`); }
      if (task.status === 'waiting_approval' && FINISHED_TASK.includes(b.status) && !runner) return res.status(403).json({ error: 'This task is waiting for approval: the person in charge or a lead marks it done or not done' });
      if (b.status !== task.status) { set.status = b.status; said.push(TASK_STATUS_LABELS[b.status]); }
    }
    const newAssignee = set._newAssignee;
    delete set._newAssignee;
    if (!Object.keys(set).length) return res.json({ task });
    const now = new Date();
    const note = str(b.note, 500);
    Object.assign(set, { updatedAt: now, updatedBy: actorName(req.user) });
    if (set.status) Object.assign(set, { doneAt: FINISHED_TASK.includes(set.status) ? now : null });
    const entry = { at: now, byId: req.user._id, by: actorName(req.user), status: set.status || task.status, note: [said.join(', '), note].filter(Boolean).join(' · ') };
    await tasks.updateOne({ _id: task._id }, { $set: set, $push: { history: entry } });
    if (newAssignee && !(t.involvedIds || []).includes(newAssignee._id)) await tickets.updateOne({ _id: t._id }, { $addToSet: { involvedIds: newAssignee._id } });
    const c = await afterTasks(t);
    const taskDept = set.department !== undefined ? set.department : (task.department || '');
    await append(t, req.user, { kind: 'task', department: taskDept, text: `${taskDept ? `${taskDept} · ` : ''}Task “${(set.text || task.text).slice(0, 120)}”: ${said.join(', ')}${note ? `\n${note}` : ''}`, meta: { taskId: task._id, status: set.status || null } });
    if (set.status === 'waiting_approval') await notifyPeople([t.ownerId, t.assignedById].filter(Boolean), req.user, t, { reason: 'approval', text: `asks you to approve “${task.text.slice(0, 100)}”` });
    else if (set.status && task.status === 'waiting_approval') {
      const asked = (task.history || []).slice().reverse().find((h) => h.status === 'waiting_approval' && h.byId);
      if (asked) await notifyPeople([asked.byId], req.user, t, { reason: 'task', text: `marked “${task.text.slice(0, 100)}” ${TASK_STATUS_LABELS[set.status].toLowerCase()}` });
    }
    if (newAssignee) await notifyPeople([newAssignee._id], req.user, t, { reason: 'task', text: `gave you a task: “${(set.text || task.text).slice(0, 120)}”` });
    // Every task finished and the ticket still open: tell the person in charge it can be closed.
    if (c.taskCount && c.taskFinished === c.taskCount && OPEN_STATUSES.includes(t.status) && set.status && FINISHED_TASK.includes(set.status)) {
      await notifyPeople([t.ownerId].filter(Boolean), req.user, t, { reason: 'status', text: 'finished the last task. The ticket can be resolved' });
    }
    const after = await tasks.findOne({ _id: task._id });
    res.json({ task: { ...after, canWork: canWorkTask(req.user, t, after) }, counts: c });
  }));

  router.delete('/tickets/:id/tasks/:taskId', requireUser('tickets.view'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    if (!canAssign(req.user, t)) return res.status(403).json({ error: 'Only the person in charge, HR, a lead or a founder can remove tasks' });
    const task = await tasks.findOne({ _id: String(req.params.taskId), ticketId: t._id });
    if (!task) return res.status(404).json({ error: 'Task not found' });
    await tasks.deleteOne({ _id: task._id });
    const c = await afterTasks(t);
    await append(t, req.user, { kind: 'task', department: task.department || '', text: `Task removed: “${task.text.slice(0, 120)}”` });
    res.json({ ok: true, counts: c });
  }));

  // ── updates and photos ────────────────────────────────────────
  router.post(['/tickets/:id/log', '/project-events/:id/log'], requireUser('tickets.view'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    const b = req.body || {};
    const text = str(b.text, 4000);
    const pics = await photosFor(t, b.photoIds);
    const tags = await resolveTags(b);
    if (!text && !pics.length) return res.status(400).json({ error: 'Write an update or add a photo' });
    // An update for one department only (its members, the person in charge, whoever raised it and the managers see it).
    const dept = b.department ? await department(b.department) : '';
    if (dept && !seesAll(req.user, t) && !myDepts(req.user, t).includes(deptKey(dept))) return res.status(403).json({ error: `You are not in ${dept} on this ticket` });
    const newIds = tags.tagUsers.map((x) => x.userId).filter((x) => !(t.involvedIds || []).includes(x));
    const newTeams = tags.tagTeams.filter((x) => !(t.teams || []).includes(x));
    if (newIds.length || newTeams.length) await tickets.updateOne({ _id: t._id }, { $addToSet: { involvedIds: { $each: newIds }, teams: { $each: newTeams } } });
    const entry = await append(t, req.user, { kind: 'comment', text, photos: pics, department: dept, tags: { users: tags.tagUsers, teams: tags.tagTeams } }, { extraInc: { photoCount: pics.length } });
    const tagged = new Set(tags.notifyIds);
    // A department-only update reaches only the people who can read it.
    const reads = (x) => !dept || x === t.ownerId || x === t.reporterId || (t.assignees || []).some((a) => a.userId === x && deptKey(a.department) === deptKey(dept));
    const snippet = text ? `: “${text.slice(0, 120)}${text.length > 120 ? '…' : ''}”` : ` (${pics.length} photo${pics.length === 1 ? '' : 's'})`;
    const sent = await notifyPeople([...tagged].filter(reads), req.user, t, { reason: 'tagged', text: `tagged you${tags.tagTeams.length ? ` and ${tags.tagTeams.join(', ')}` : ''}${snippet}` });
    const team = [t.ownerId, t.reporterId, ...(t.assignees || []).map((a) => a.userId)].filter((x) => x && !tagged.has(x) && reads(x));
    await notifyPeople(team, req.user, t, { reason: 'update', text: `posted an update${snippet}` });
    res.status(201).json({ entry, notified: sent });
  }));

  // The person in charge (or a manager) asks team members for a status update. Each person is told
  // which of their tasks are still open; it is written in the timeline (only for that department, if one).
  const lastPing = new Map();
  router.post('/tickets/:id/ping', requireUser('tickets.view'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    if (!canAssign(req.user, t)) return res.status(403).json({ error: 'Only the person in charge, HR, a lead or a founder can ping the team' });
    const b = req.body || {};
    const team = (t.assignees || []).filter((a) => a.userId !== req.user._id);
    const dept = b.department ? await department(b.department) : '';
    const taskIds = ids(b.taskIds, 50);
    const allTasks = await taskList(t._id);
    const open = allTasks.filter((k) => !FINISHED_TASK.includes(k.status));
    let to = new Set(ids(b.userIds, 20).filter((x) => team.some((a) => a.userId === x)));
    if (dept) team.filter((a) => deptKey(a.department) === deptKey(dept)).forEach((a) => to.add(a.userId));
    if (taskIds.length) allTasks.filter((k) => taskIds.includes(k._id) && k.assigneeId && k.assigneeId !== req.user._id).forEach((k) => to.add(k.assigneeId));
    if (!to.size && !dept && !taskIds.length && !ids(b.userIds).length) {
      // Nobody named: everyone on the team who still has an open task.
      open.filter((k) => k.assigneeId && k.assigneeId !== req.user._id).forEach((k) => to.add(k.assigneeId));
    }
    const now = Date.now();
    to = [...to].filter((x) => now - (lastPing.get(`${t._id}:${x}`) || 0) > PING_GAP_MS);
    if (!to.length) return res.status(400).json({ error: 'Nobody to ping (nobody picked, nobody with an open task, or they were pinged in the last 2 minutes)' });
    const text = str(b.text, 500);
    const people = await peopleById(to);
    let sent = 0;
    for (const x of to) {
      const theirs = open.filter((k) => k.assigneeId === x && (!taskIds.length || taskIds.includes(k._id)) && (!dept || deptKey(k.department) === deptKey(dept)));
      const list = theirs.slice(0, 3).map((k) => `“${k.text.slice(0, 60)}” (${TASK_STATUS_LABELS[k.status].toLowerCase()})`).join(', ');
      sent += await notifyPeople([x], req.user, t, { reason: 'ping', text: `asks for a status update${list ? ` on ${list}${theirs.length > 3 ? ` and ${theirs.length - 3} more` : ''}` : ''}${text ? `: “${text.slice(0, 160)}”` : ''}` });
      lastPing.set(`${t._id}:${x}`, now);
    }
    const names = to.map((x) => people.get(x)?.name).filter(Boolean);
    await append(t, req.user, { kind: 'ping', department: dept, text: `Asked ${names.join(', ')} for a status update${text ? `: ${text}` : ''}` });
    res.json({ ok: true, pinged: sent, names });
  }));

  router.post(['/tickets/:id/photos', '/project-events/:id/photos'], requireUser('tickets.view'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    const b = req.body || {};
    const clientPhotoId = str(b.clientPhotoId, 80);
    if (clientPhotoId) {
      const dup = await photos.findOne({ eventId: t._id, clientPhotoId }, { projection: { data: 0, thumb: 0 } });
      if (dup) return res.json({ photo: { id: dup._id, name: dup.name, w: dup.w, h: dup.h }, duplicate: true });
    }
    const type = str(b.type, 40).toLowerCase();
    if (!PHOTO_TYPES.includes(type)) return res.status(400).json({ error: 'Photos must be JPEG, PNG or WebP' });
    const data = String(b.data || '').replace(/^data:[^,]*,/, '');
    const thumb = String(b.thumb || '').replace(/^data:[^,]*,/, '');
    if (!data || !/^[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ error: 'The photo is missing or damaged' });
    if (data.length > MAX_PHOTO_CHARS) return res.status(413).json({ error: 'The photo is too large. The dashboard makes photos smaller before sending; update it.' });
    if (thumb && (thumb.length > MAX_THUMB_CHARS || !/^[A-Za-z0-9+/=]+$/.test(thumb))) return res.status(400).json({ error: 'The preview is too large or damaged' });
    const doc = {
      _id: crypto.randomUUID(), eventId: t._id, projectId: t.projectId || null, name: str(b.name, 120) || 'photo.jpg', type,
      size: Math.floor(data.length * 0.75), data, thumb: thumb || null, w: Math.min(20000, Math.max(0, Number(b.width) || 0)), h: Math.min(20000, Math.max(0, Number(b.height) || 0)),
      clientPhotoId: clientPhotoId || null, byId: req.user._id, by: actorName(req.user), createdAt: new Date(),
    };
    await photos.insertOne(doc);
    res.status(201).json({ photo: { id: doc._id, name: doc.name, w: doc.w, h: doc.h } });
  }));

  // Since 1.18 a photo needs a signed-in person who may open its ticket (the app loads it with the token,
  // see PhotoImg in the dashboard). Before, anyone holding the link could open it.
  // Who may open a photo: whoever sees the whole ticket (managers, the person in charge, the reporter),
  // whoever uploaded it, or someone who can see a timeline entry that shows it (department-private
  // entries stay private, their photos too).
  async function mayOpenPhoto(user, t, p) {
    if (!user || !t) return false;
    if (seesAll(user, t) || p.byId === user._id) return true;
    const entries = await log.find({ eventId: t._id, 'photos.id': p._id }).toArray();
    return entries.some((e) => entryVisible(user, t, e));
  }

  router.get(['/ticket-photos/:id', '/event-photos/:id'], requireUser('tickets.view'), wrap(async (req, res) => {
    const thumb = req.query.size === 'thumb';
    const p = await photos.findOne({ _id: String(req.params.id) }, { projection: thumb ? { data: 0 } : { thumb: 0 } });
    if (!p) return res.status(404).json({ error: 'Photo not found' });
    const owner = await tickets.findOne({ _id: p.eventId });
    if (!owner || !(await mayOpenPhoto(req.user, owner, p))) return res.status(404).json({ error: 'Photo not found' });
    const b64 = thumb ? (p.thumb || null) : p.data;
    if (!b64) return res.redirect(302, `${req.baseUrl}/ticket-photos/${p._id}`);
    res.set('Vary', 'Authorization');
    res.set('Content-Type', thumb ? 'image/jpeg' : p.type);
    res.set('Content-Disposition', `inline; filename="${p.name.replace(/"/g, '')}"`);
    res.set('Cache-Control', 'private, no-store');
    res.send(Buffer.from(b64, 'base64'));
  }));

  router.delete(['/tickets/:id', '/project-events/:id'], requireUser('tickets.delete'), wrap(async (req, res) => {
    const t = await loadTicket(req, res);
    if (!t) return;
    await Promise.all([log.deleteMany({ eventId: t._id }), photos.deleteMany({ eventId: t._id }), inbox.deleteMany({ eventId: t._id }), tasks.deleteMany({ ticketId: t._id })]);
    await tickets.deleteOne({ _id: t._id });
    res.json({ ok: true });
  }));

  // ── notifications ─────────────────────────────────────────────
  router.get('/notifications/inbox', requireUser(), wrap(async (req, res) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const [list, unread] = await Promise.all([
      inbox.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(limit).toArray(),
      inbox.countDocuments({ userId: req.user._id, readAt: null }),
    ]);
    res.json({ items: list.map(({ expiresAt, userId, ...n }) => n), unread });
  }));

  router.post('/notifications/inbox/read', requireUser(), wrap(async (req, res) => {
    const b = req.body || {};
    const filter = { userId: req.user._id, readAt: null };
    if (b.all !== true) {
      const list = ids(b.ids, 200);
      if (b.ticketId || b.eventId) filter.eventId = str(b.ticketId || b.eventId, 60);
      else if (b.bugNumber) filter.bugNumber = str(b.bugNumber, 30).toUpperCase();
      else if (b.claimId) filter.claimId = str(b.claimId, 60);
      else if (!list.length) return res.status(400).json({ error: 'Send { ids: [...] }, { ticketId }, { bugNumber }, { claimId } or { all: true }' });
      else filter._id = { $in: list };
    }
    const r = await inbox.updateMany(filter, { $set: { readAt: new Date() } });
    res.json({ ok: true, marked: r.modifiedCount ?? r.matchedCount ?? 0 });
  }));

  async function homeCounts(u) {
    const [mine, unread, unassigned] = await Promise.all([
      tickets.countDocuments({ involvedIds: u._id, status: { $in: OPEN_STATUSES } }),
      inbox.countDocuments({ userId: u._id, readAt: null }),
      isManager(u) ? tickets.countDocuments({ ownerId: null, status: { $in: OPEN_STATUSES } }) : Promise.resolve(0),
    ]);
    return { mine, unread, unassigned };
  }

  /** A project was renamed or deleted: its tickets keep their history and show the new name (or that it is gone). */
  async function projectChanged(projectId, { name, ref, deleted }) {
    const list = await tickets.find({ projectId }, { projection: { subject: 1 } }).toArray();
    for (const t of list) {
      const set = {};
      if (deleted) { set.projectName = `${t.projectName || 'Project'} (deleted)`; if (t.subject?.kind === 'project') set['subject.label'] = `${t.subject.label} (deleted)`; }
      else {
        if (name) set.projectName = name;
        if (ref) set.projectRef = ref;
        if (t.subject?.kind === 'project' && (name || ref)) set['subject.label'] = `${ref || t.subject.ref} · ${name || t.projectName}`;
      }
      if (Object.keys(set).length) await tickets.updateOne({ _id: t._id }, { $set: set });
    }
  }

  const flush = () => Promise.all([logWriter.flush(), inboxWriter.flush(), touch.flush()]);
  const stats = () => ({ log: logWriter.stats, notifications: inboxWriter.stats, counters: touch.stats });
  return { router, homeCounts, projectChanged, flush, stats, notifyUsers: async (userIds, payload) => {
    const to = [...new Set(userIds)].filter(Boolean);
    if (!to.length) return 0;
    const now = new Date();
    await inboxWriter.add(to.map((userId) => ({ _id: crypto.randomUUID(), userId, createdAt: now, readAt: null, expiresAt: new Date(now.getTime() + NOTIFICATION_DAYS * 86400000), ...payload })));
    if (live) live.emit('notify', { kind: payload.kind, perm: payload.perm || 'bugs.view', userIds: to, id: payload.bugNumber || payload.eventId, ref: payload.ref, title: payload.title, lines: [payload.body, payload.projectName] });
    return to.length;
  } };
}

/**
 * 1.14 → 1.15: every project event becomes a ticket (same id, so its timeline, photos and notifications
 * stay attached). EVT-12 becomes TKT-12 (oldRef keeps EVT-12, and both find it). "Waiting" becomes
 * "On hold". The old collection is left untouched. Safe to run on every start.
 */
async function migrateTickets(db, log = console) {
  const old = db.collection('project_events');
  const tickets = db.collection('tickets');
  const inbox = db.collection('notifications');
  const counters = db.collection('counters');
  const list = await old.find({}).toArray();
  let moved = 0;
  let maxSeq = 0;
  for (const e of list) {
    const n = Number(String(e.ref || '').split('-')[1]) || 0;
    maxSeq = Math.max(maxSeq, n);
    if (await tickets.findOne({ _id: e._id }, { projection: { _id: 1 } })) continue;
    const ref = n ? `TKT-${n}` : e.ref;
    const robot = !!e.unitId;
    const t = {
      ...e, ref, oldRef: e.ref, status: e.status === 'waiting' ? 'on_hold' : e.status,
      subject: robot ? { kind: 'robot', id: e.unitId, ref: e.serial, label: `${e.serial}` } : { kind: 'project', id: e.projectId, ref: e.projectRef, label: `${e.projectRef} · ${e.projectName}` },
      linkIds: [e.projectId, e.unitId].filter(Boolean), reporterTeam: '',
      assignedById: null, assignedByName: '', assignedAt: e.ownerId ? e.createdAt : null,
      taskCount: 0, taskDone: 0, taskFinished: 0, taskWaiting: 0, migratedFrom: 'project_events',
    };
    t.searchText = [t.ref, t.oldRef, t.title, t.description, t.subject.label, t.projectName, t.serial, t.ownerName, t.reporterName].filter(Boolean).join(' ').toLowerCase();
    await tickets.insertOne(t);
    await inbox.updateMany({ eventId: e._id }, { $set: { kind: 'ticket', ref, title: `${ref} · ${e.title}` } });
    moved++;
  }
  if (maxSeq) {
    const c = await counters.findOne({ _id: 'ticket' });
    if (!c || (c.seq || 0) < maxSeq) await counters.updateOne({ _id: 'ticket' }, { $set: { seq: maxSeq } }, { upsert: true });
  }
  if (moved) log.log(`[HUB] ${moved} project event(s) are now tickets (TKT-n); the old records stay in project_events`);
  return moved;
}

module.exports = { createTickets, migrateTickets, TICKET_TYPES, STATUSES, OPEN_STATUSES, TASK_STATUSES, PRIORITIES, SUBJECT_KINDS };
