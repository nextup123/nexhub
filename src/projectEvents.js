'use strict';

/**
 * Project events (since 1.14): Jira-like work items inside a project. Anything that happens at a site
 * and needs people: initial commissioning, a problem (a damaged sensor), a repair, a service visit, an
 * inspection, training, or any custom type.
 *
 *   GET    /project-events/meta                 types, statuses, priorities, departments, people who can be tagged
 *   GET    /projects/:id/events?status=open|closed|all     the events of one project (light rows)
 *   POST   /projects/:id/events                 { type, typeLabel?, title, description?, priority?, dueDate?, unitId?,
 *                                                 ownerId?, assigneeIds?, tagUserIds?, tagTeams?, photoIds? }
 *   GET    /project-events?scope=mine|all&status=open|closed|all   across projects ("mine": owner, assigned, tagged)
 *   GET    /project-events/:id                  the event and the newest 40 timeline entries
 *   GET    /project-events/:id/log?before=ISO   older timeline entries, 40 at a time
 *   PATCH  /project-events/:id                  { status?, priority?, dueDate?, title?, description?, type?, typeLabel? }
 *   POST   /project-events/:id/assign           { add?: [userId], remove?: [userId], ownerId? }
 *   POST   /project-events/:id/log              { text?, photoIds?, tagUserIds?, tagTeams? }  an update on the timeline
 *   POST   /project-events/:id/photos           { name, type, data, thumb, width, height, clientPhotoId? } one photo, base64
 *   GET    /event-photos/:id[?size=thumb]       the photo (or its small preview); the id is random, so it works in <img>
 *   DELETE /project-events/:id                  (founder, HR) with its timeline and photos
 *   GET    /notifications/inbox?limit=          your notifications, newest first, with the unread count
 *   POST   /notifications/inbox/read            { ids: [...] } or { all: true }
 *
 * Who may do what (the reading chosen for "two people should be able to assign people"): two people on
 * every event can assign others to it: whoever raised it (the reporter) and the person in charge of it
 * (the owner). Leads, people with lead powers, founders, HR and the super user can always do it too.
 * They also edit the event and change who is in charge. People assigned to it may change its status.
 * Everyone who sees projects may read events, post updates and photos, and tag people and departments.
 *
 * Tagging: a person and/or a whole department (a team on the People page) can be tagged on any update.
 * Every one of them gets a notification (in the hub, live, and in their inbox), except the writer.
 *
 * Built for many writes:
 *   - The timeline is append-only: each update is its own small document in `event_log`, never a growing
 *     array inside the event, so a busy event never rewrites a large document or hits MongoDB's 16 MB limit.
 *   - Inserts (timeline entries, notifications for a whole department) and the event's counters
 *     (logCount, photoCount, lastActivityAt) go through src/writeBuffer.js: writes arriving within 15 ms
 *     share one insertMany / bulkWrite round trip.
 *   - Photos are made small in the browser before upload (about 1600 px, JPEG) with a separate preview of
 *     about 360 px; lists and timelines only load previews. Photos live in their own collection.
 *   - Their own cache generation (src/cache.js): event writes do not empty the cache of the rest of the hub.
 *   - Notifications expire after 120 days (MongoDB TTL index on expiresAt), so the collection stays small.
 */

const crypto = require('crypto');
const express = require('express');
const { can } = require('./permissions');
const D = require('./dates');
const { createInserter, createToucher } = require('./writeBuffer');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const ids = (v, max = 50) => [...new Set((Array.isArray(v) ? v : []).map((x) => str(x, 60)).filter(Boolean))].slice(0, max);

const EVENT_TYPES = ['commissioning', 'problem', 'repair', 'service', 'installation', 'inspection', 'training', 'custom'];
const EVENT_TYPE_LABELS = { commissioning: 'Commissioning', problem: 'Problem', repair: 'Repair', service: 'Service', installation: 'Installation', inspection: 'Inspection', training: 'Training', custom: 'Other' };
const EVENT_STATUSES = ['open', 'in_progress', 'waiting', 'resolved', 'closed'];
const EVENT_STATUS_LABELS = { open: 'Open', in_progress: 'In progress', waiting: 'Waiting (parts, customer)', resolved: 'Resolved', closed: 'Closed' };
const OPEN_EVENT_STATUSES = ['open', 'in_progress', 'waiting'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const PAGE = 40;
const MAX_PHOTO_CHARS = 1600000; // base64 of about 1.2 MB: the dashboard sends about 150-400 KB
const MAX_THUMB_CHARS = 120000;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const NOTIFICATION_DAYS = 120;

function createProjectEvents({ db, config, requireUser, live }) {
  const events = db.collection('project_events');
  const log = db.collection('event_log');
  const photos = db.collection('event_photos');
  const inbox = db.collection('notifications');
  const projects = db.collection('projects');
  const users = db.collection('users');
  const units = db.collection('production_units');
  const counters = db.collection('counters');
  const router = express.Router();

  const logWriter = createInserter(log);
  const inboxWriter = createInserter(inbox);
  const eventTouch = createToucher(events);

  const isManager = (u) => can(u, 'projects.manage');
  const canAssign = (u, ev) => isManager(u) || ev.ownerId === u._id || ev.reporterId === u._id;
  const isAssignee = (u, ev) => (ev.assignees || []).some((a) => a.userId === u._id);
  const canSetStatus = (u, ev) => canAssign(u, ev) || isAssignee(u, ev);
  const actorName = (u) => (u.hidden ? 'Nextup' : u.name);

  async function nextRef() {
    const r = await counters.findOneAndUpdate({ _id: 'project_event' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
    return `EVT-${r.seq}`;
  }

  /** People who can be assigned or tagged: active, visible, and able to open projects. */
  async function people() {
    const list = await users.find({ active: { $ne: false }, hidden: { $ne: true }, deleted: { $ne: true } }).toArray();
    return list.filter((u) => can(u, 'projects.view')).sort((a, b) => a.name.localeCompare(b.name));
  }
  async function peopleById(list) {
    const want = new Set(list);
    if (!want.size) return new Map();
    return new Map((await people()).filter((u) => want.has(u._id)).map((u) => [u._id, u]));
  }
  /** Everyone in these departments (teams) who can open projects. */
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

  function eventView(ev, u) {
    const out = { ...ev };
    delete out.involvedIds;
    out.can = { assign: canAssign(u, ev), status: canSetStatus(u, ev), edit: canAssign(u, ev), delete: can(u, 'projects.delete') };
    out.mine = ev.ownerId === u._id || isAssignee(u, ev) || (ev.involvedIds || []).includes(u._id);
    return out;
  }
  const ROW = { description: 0, involvedIds: 0 };
  const rowView = (ev, u) => ({ ...ev, mine: ev.ownerId === u._id || isAssignee(u, ev) || (ev.involvedIds || []).includes(u._id), involvedIds: undefined });

  /** Writes notifications for these people (not the actor) and tells their open dashboards. */
  async function notifyPeople(userIds, actor, ev, { reason, text }) {
    const to = [...new Set(userIds)].filter((x) => x && x !== actor._id);
    if (!to.length) return 0;
    const now = new Date();
    const title = `${ev.ref} · ${ev.title}`;
    const body = `${actorName(actor)} ${text}`.slice(0, 300);
    const docs = to.map((userId) => ({
      _id: crypto.randomUUID(), userId, kind: 'event', reason, eventId: ev._id, projectId: ev.projectId, ref: ev.ref,
      title, body, projectName: ev.projectName, by: actorName(actor), createdAt: now, readAt: null,
      expiresAt: new Date(now.getTime() + NOTIFICATION_DAYS * 86400000),
    }));
    await inboxWriter.add(docs);
    if (live) live.emit('notify', { kind: 'event', userIds: to, id: ev._id, ref: ev.ref, projectId: ev.projectId, title, lines: [body, ev.projectName] });
    return to.length;
  }

  /** One timeline entry; the event's counters move with it (both batched). */
  async function append(ev, actor, entry, { extraInc = {}, extraSet = {} } = {}) {
    const now = new Date();
    const doc = { _id: crypto.randomUUID(), eventId: ev._id, projectId: ev.projectId, at: now, byId: actor._id, by: actorName(actor), kind: 'comment', text: '', photos: [], tags: { users: [], teams: [] }, ...entry };
    const summary = doc.text || (doc.photos.length ? `${doc.photos.length} photo${doc.photos.length === 1 ? '' : 's'}` : doc.kind);
    await Promise.all([
      logWriter.add(doc),
      eventTouch.touch(ev._id, { inc: { logCount: 1, ...extraInc }, set: { lastActivityAt: now, updatedAt: now, lastLog: { by: doc.by, text: summary.slice(0, 160), at: now, kind: doc.kind }, ...extraSet } }),
    ]);
    return doc;
  }

  /** Photos already uploaded to this event, by id, in the order given. */
  async function photosFor(ev, photoIds) {
    const list = ids(photoIds, 12);
    if (!list.length) return [];
    const found = await photos.find({ _id: { $in: list }, eventId: ev._id }, { projection: { data: 0, thumb: 0 } }).toArray();
    const byId = new Map(found.map((p) => [p._id, p]));
    return list.map((x) => byId.get(x)).filter(Boolean).map((p) => ({ id: p._id, name: p.name, w: p.w, h: p.h }));
  }

  /** Tags on an update: real people and department names. */
  async function resolveTags(body) {
    const userIds = ids(body.tagUserIds, 30);
    const found = await peopleById(userIds);
    const tagUsers = userIds.map((x) => found.get(x)).filter(Boolean).map((u) => ({ userId: u._id, name: u.name, team: u.team || '' }));
    const known = new Map((await teamNames()).map((t) => [t.name.toLowerCase(), t.name]));
    const tagTeams = [...new Set((Array.isArray(body.tagTeams) ? body.tagTeams : []).map((t) => known.get(str(t, 60).toLowerCase())).filter(Boolean))].slice(0, 10);
    const teamPeople = await membersOf(tagTeams);
    return { tagUsers, tagTeams, notifyIds: [...tagUsers.map((t) => t.userId), ...teamPeople.map((u) => u._id)] };
  }

  function normalise(b, partial) {
    const out = {};
    if (!partial || b.title !== undefined) { out.title = str(b.title, 160); if (out.title.length < 3) return { error: 'Give the event a short title (what happened)' }; }
    if (!partial || b.type !== undefined) {
      if (!EVENT_TYPES.includes(b.type)) return { error: `type must be one of ${EVENT_TYPES.join(', ')}` };
      out.type = b.type;
    }
    if (b.typeLabel !== undefined || (!partial && b.type === 'custom')) out.typeLabel = str(b.typeLabel, 40);
    if (out.type === 'custom' && !out.typeLabel) return { error: 'Name the custom type (for example Calibration)' };
    if (out.type && out.type !== 'custom') out.typeLabel = '';
    if (b.description !== undefined) out.description = str(b.description, 6000);
    if (b.priority !== undefined || !partial) out.priority = PRIORITIES.includes(b.priority) ? b.priority : 'normal';
    if (b.status !== undefined) { if (!EVENT_STATUSES.includes(b.status)) return { error: `status must be one of ${EVENT_STATUSES.join(', ')}` }; out.status = b.status; }
    if (b.dueDate !== undefined) { const v = str(b.dueDate, 10); if (v && !D.isDate(v)) return { error: 'dueDate must look like 2026-12-01' }; out.dueDate = v || null; }
    return { value: out };
  }

  async function loadEvent(req, res) {
    const ev = await events.findOne({ _id: String(req.params.id) });
    if (!ev) { res.status(404).json({ error: 'Event not found' }); return null; }
    return ev;
  }

  // ── reading ───────────────────────────────────────────────────
  router.get('/project-events/meta', requireUser('projects.view'), wrap(async (req, res) => {
    res.json({
      types: EVENT_TYPES, typeLabels: EVENT_TYPE_LABELS, statuses: EVENT_STATUSES, statusLabels: EVENT_STATUS_LABELS,
      openStatuses: OPEN_EVENT_STATUSES, priorities: PRIORITIES,
      teams: await teamNames(),
      people: (await people()).map((u) => ({ _id: u._id, name: u.name, team: u.team || '', role: u.role, title: u.title || '' })),
    });
  }));

  const statusFilter = (s) => (s === 'closed' ? { status: { $in: ['resolved', 'closed'] } } : s === 'all' ? {} : { status: { $in: OPEN_EVENT_STATUSES } });

  router.get('/projects/:id/events', requireUser('projects.view'), wrap(async (req, res) => {
    const filter = { projectId: String(req.params.id), ...statusFilter(String(req.query.status || 'all')) };
    const list = await events.find(filter, { projection: ROW }).sort({ lastActivityAt: -1 }).limit(300).toArray();
    const all = await events.find({ projectId: String(req.params.id) }, { projection: { status: 1 } }).toArray();
    res.json({
      events: list.map((e) => rowView(e, req.user)),
      counts: { open: all.filter((e) => OPEN_EVENT_STATUSES.includes(e.status)).length, total: all.length },
    });
  }));

  router.get('/project-events', requireUser('projects.view'), wrap(async (req, res) => {
    const filter = statusFilter(String(req.query.status || 'open'));
    if (String(req.query.scope || 'mine') === 'mine') filter.involvedIds = req.user._id;
    const list = await events.find(filter, { projection: ROW }).sort({ lastActivityAt: -1 }).limit(200).toArray();
    res.json({ events: list.map((e) => rowView(e, req.user)) });
  }));

  router.get('/project-events/:id', requireUser('projects.view'), wrap(async (req, res) => {
    const ev = await loadEvent(req, res);
    if (!ev) return;
    const entries = await log.find({ eventId: ev._id }).sort({ at: -1 }).limit(PAGE + 1).toArray();
    res.json({ event: eventView(ev, req.user), log: entries.slice(0, PAGE), more: entries.length > PAGE });
  }));

  router.get('/project-events/:id/log', requireUser('projects.view'), wrap(async (req, res) => {
    const before = new Date(String(req.query.before || ''));
    if (Number.isNaN(before.getTime())) return res.status(400).json({ error: 'before must be a date and time' });
    const entries = await log.find({ eventId: String(req.params.id), at: { $lt: before } }).sort({ at: -1 }).limit(PAGE + 1).toArray();
    res.json({ log: entries.slice(0, PAGE), more: entries.length > PAGE });
  }));

  // ── creating and changing ─────────────────────────────────────
  router.post('/projects/:id/events', requireUser('projects.log'), wrap(async (req, res) => {
    const p = await projects.findOne({ _id: String(req.params.id) }, { projection: { _id: 1, ref: 1, name: 1, team: 1 } });
    if (!p) return res.status(404).json({ error: 'Project not found' });
    const b = req.body || {};
    const { value, error } = normalise(b, false);
    if (error) return res.status(400).json({ error });
    if (value.status && !OPEN_EVENT_STATUSES.includes(value.status)) delete value.status;
    let unit = null;
    if (b.unitId) {
      unit = await units.findOne({ _id: str(b.unitId, 60), projectId: p._id }, { projection: { serial: 1, model: 1 } });
      if (!unit) return res.status(400).json({ error: 'That robot is not on this project' });
    }
    // Assigning others when creating: anyone may name who is in charge (they are raising it), and
    // the reporter is one of the two who may assign (see the top of this file).
    const assigneeIds = ids(b.assigneeIds, 20);
    const ownerId = str(b.ownerId, 60) || req.user._id;
    const found = await peopleById([...assigneeIds, ownerId]);
    const owner = found.get(ownerId) || (ownerId === req.user._id ? req.user : null);
    if (!owner) return res.status(400).json({ error: 'The person in charge must be someone who can open projects' });
    const assignees = assigneeIds.map((x) => found.get(x)).filter(Boolean).map((u) => ({ userId: u._id, name: u.name, team: u.team || '' }));
    const tags = await resolveTags(b);
    const now = new Date();
    const ev = {
      _id: crypto.randomUUID(), ref: await nextRef(), projectId: p._id, projectRef: p.ref, projectName: p.name,
      status: 'open', description: '', dueDate: null, typeLabel: '', ...value,
      unitId: unit ? unit._id : null, serial: unit ? unit.serial : '',
      ownerId: owner._id, ownerName: actorName(owner), reporterId: req.user._id, reporterName: actorName(req.user),
      assignees, teams: tags.tagTeams,
      involvedIds: [...new Set([req.user._id, owner._id, ...assignees.map((a) => a.userId), ...tags.tagUsers.map((t) => t.userId)])],
      logCount: 0, photoCount: 0, lastActivityAt: now, lastLog: null, createdAt: now, updatedAt: now, closedAt: null,
    };
    await events.insertOne(ev);
    const pics = await photosFor(ev, b.photoIds);
    const typeName = ev.type === 'custom' ? ev.typeLabel : EVENT_TYPE_LABELS[ev.type];
    await append(ev, req.user, {
      kind: 'created', text: ev.description ? ev.description.slice(0, 2000) : `${typeName} raised`, photos: pics,
      tags: { users: tags.tagUsers, teams: tags.tagTeams },
    }, { extraInc: { photoCount: pics.length } });
    const what = `raised ${typeName.toLowerCase()} on ${p.name}`;
    await notifyPeople([owner._id, ...assignees.map((a) => a.userId)], req.user, ev, { reason: 'assigned', text: `${what} and assigned it to you` });
    await notifyPeople(tags.notifyIds.filter((x) => x !== owner._id && !assignees.some((a) => a.userId === x)), req.user, ev, { reason: 'tagged', text: `${what} and tagged you${tags.tagTeams.length ? ` (${tags.tagTeams.join(', ')})` : ''}` });
    res.status(201).json({ event: eventView(await events.findOne({ _id: ev._id }), req.user) });
  }));

  router.patch('/project-events/:id', requireUser('projects.log'), wrap(async (req, res) => {
    const ev = await loadEvent(req, res);
    if (!ev) return;
    const b = req.body || {};
    const { value, error } = normalise(b, true);
    if (error) return res.status(400).json({ error });
    const onlyStatus = Object.keys(value).every((k) => k === 'status');
    if (onlyStatus ? !canSetStatus(req.user, ev) : !canAssign(req.user, ev)) {
      return res.status(403).json({ error: onlyStatus ? 'Only the people on this event, whoever raised it, or a lead can change its status' : 'Only whoever raised it, the person in charge, or a lead can change this event' });
    }
    const changes = [];
    if (value.status && value.status !== ev.status) {
      changes.push(`Status: ${EVENT_STATUS_LABELS[value.status]}`);
      value.closedAt = OPEN_EVENT_STATUSES.includes(value.status) ? null : new Date();
    }
    if (value.priority && value.priority !== ev.priority) changes.push(`Priority: ${value.priority}`);
    if (value.dueDate !== undefined && value.dueDate !== ev.dueDate) changes.push(value.dueDate ? `Due ${value.dueDate}` : 'No due date');
    if (value.title && value.title !== ev.title) changes.push(`Title: ${value.title}`);
    if (value.type && (value.type !== ev.type || value.typeLabel !== ev.typeLabel)) changes.push(`Type: ${value.type === 'custom' ? value.typeLabel : EVENT_TYPE_LABELS[value.type]}`);
    if (value.description !== undefined && value.description !== ev.description) changes.push('Description changed');
    if (!changes.length) return res.json({ event: eventView(ev, req.user) });
    await events.updateOne({ _id: ev._id }, { $set: { ...value, updatedAt: new Date() } });
    const note = str(b.note, 2000);
    const fresh = { ...ev, ...value };
    await append(fresh, req.user, { kind: 'change', text: [changes.join(' · '), note].filter(Boolean).join('\n'), meta: { status: value.status || null } });
    if (value.status && value.status !== ev.status) {
      await notifyPeople([ev.reporterId, ev.ownerId, ...(ev.assignees || []).map((a) => a.userId)], req.user, fresh, { reason: 'status', text: `marked it ${EVENT_STATUS_LABELS[value.status].toLowerCase()}` });
    }
    res.json({ event: eventView(await events.findOne({ _id: ev._id }), req.user) });
  }));

  router.post('/project-events/:id/assign', requireUser('projects.log'), wrap(async (req, res) => {
    const ev = await loadEvent(req, res);
    if (!ev) return;
    if (!canAssign(req.user, ev)) return res.status(403).json({ error: 'Only whoever raised this event, the person in charge, or a lead can assign people' });
    const b = req.body || {};
    const add = ids(b.add, 20);
    const remove = new Set(ids(b.remove, 50));
    const ownerId = str(b.ownerId, 60);
    const found = await peopleById([...add, ownerId].filter(Boolean));
    if (ownerId && !found.get(ownerId)) return res.status(400).json({ error: 'The person in charge must be someone who can open projects' });
    const before = new Map((ev.assignees || []).map((a) => [a.userId, a]));
    const assignees = (ev.assignees || []).filter((a) => !remove.has(a.userId));
    const added = [];
    for (const x of add) {
      const u = found.get(x);
      if (u && !assignees.some((a) => a.userId === u._id)) { assignees.push({ userId: u._id, name: u.name, team: u.team || '' }); added.push(u); }
    }
    if (assignees.length > 20) return res.status(400).json({ error: 'At most 20 people on one event' });
    const removed = [...before.values()].filter((a) => remove.has(a.userId));
    const newOwner = ownerId && ownerId !== ev.ownerId ? found.get(ownerId) : null;
    if (!added.length && !removed.length && !newOwner) return res.json({ event: eventView(ev, req.user) });
    const set = { assignees, updatedAt: new Date() };
    if (newOwner) { set.ownerId = newOwner._id; set.ownerName = newOwner.name; }
    const joined = [...added.map((u) => u._id), ...(newOwner ? [newOwner._id] : [])];
    await events.updateOne({ _id: ev._id }, { $set: set, ...(joined.length ? { $addToSet: { involvedIds: { $each: joined } } } : {}) });
    const parts = [
      added.length && `Assigned ${added.map((u) => u.name).join(', ')}`,
      removed.length && `Took off ${removed.map((a) => a.name).join(', ')}`,
      newOwner && `${newOwner.name} is now in charge`,
    ].filter(Boolean);
    const fresh = { ...ev, ...set, involvedIds: [...new Set([...(ev.involvedIds || []), ...joined])] };
    await append(fresh, req.user, { kind: 'assign', text: parts.join(' · ') });
    await notifyPeople(added.map((u) => u._id), req.user, fresh, { reason: 'assigned', text: `assigned you to ${ev.ref}` });
    if (newOwner && !added.some((u) => u._id === newOwner._id)) await notifyPeople([newOwner._id], req.user, fresh, { reason: 'assigned', text: 'put you in charge' });
    res.json({ event: eventView(await events.findOne({ _id: ev._id }), req.user) });
  }));

  router.post('/project-events/:id/log', requireUser('projects.log'), wrap(async (req, res) => {
    const ev = await loadEvent(req, res);
    if (!ev) return;
    const b = req.body || {};
    const text = str(b.text, 4000);
    const pics = await photosFor(ev, b.photoIds);
    const tags = await resolveTags(b);
    if (!text && !pics.length) return res.status(400).json({ error: 'Write an update or add a photo' });
    const newIds = tags.tagUsers.map((t) => t.userId).filter((x) => !(ev.involvedIds || []).includes(x));
    const newTeams = tags.tagTeams.filter((t) => !(ev.teams || []).includes(t));
    // Arrays change rarely (only when someone new is tagged): a normal update ($addToSet, safe when two
    // people tag at the same moment), not through the batch.
    if (newIds.length || newTeams.length) {
      await events.updateOne({ _id: ev._id }, { $addToSet: { involvedIds: { $each: newIds }, teams: { $each: newTeams } } });
    }
    const entry = await append(ev, req.user, { kind: 'comment', text, photos: pics, tags: { users: tags.tagUsers, teams: tags.tagTeams } }, { extraInc: { photoCount: pics.length } });
    const tagged = new Set(tags.notifyIds);
    const snippet = text ? `: “${text.slice(0, 120)}${text.length > 120 ? '…' : ''}”` : ` (${pics.length} photo${pics.length === 1 ? '' : 's'})`;
    const sent = await notifyPeople([...tagged], req.user, ev, { reason: 'tagged', text: `tagged you${tags.tagTeams.length ? ` and ${tags.tagTeams.join(', ')}` : ''}${snippet}` });
    // The people on the event hear about every update (unless already told because they were tagged).
    const team = [ev.ownerId, ...(ev.assignees || []).map((a) => a.userId)].filter((x) => !tagged.has(x));
    await notifyPeople(team, req.user, ev, { reason: 'update', text: `posted an update${snippet}` });
    res.status(201).json({ entry, notified: sent });
  }));

  router.post('/project-events/:id/photos', requireUser('projects.log'), wrap(async (req, res) => {
    const ev = await loadEvent(req, res);
    if (!ev) return;
    const b = req.body || {};
    const clientPhotoId = str(b.clientPhotoId, 80);
    if (clientPhotoId) {
      const dup = await photos.findOne({ eventId: ev._id, clientPhotoId }, { projection: { data: 0, thumb: 0 } });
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
      _id: crypto.randomUUID(), eventId: ev._id, projectId: ev.projectId, name: str(b.name, 120) || 'photo.jpg', type,
      size: Math.floor(data.length * 0.75), data, thumb: thumb || null, w: Math.min(20000, Math.max(0, Number(b.width) || 0)), h: Math.min(20000, Math.max(0, Number(b.height) || 0)),
      clientPhotoId: clientPhotoId || null, byId: req.user._id, by: actorName(req.user), createdAt: new Date(),
    };
    await photos.insertOne(doc);
    res.status(201).json({ photo: { id: doc._id, name: doc.name, w: doc.w, h: doc.h } });
  }));

  router.get('/event-photos/:id', wrap(async (req, res) => {
    const thumb = req.query.size === 'thumb';
    const p = await photos.findOne({ _id: String(req.params.id) }, { projection: thumb ? { data: 0 } : { thumb: 0 } });
    if (!p) return res.status(404).json({ error: 'Photo not found' });
    const b64 = thumb ? (p.thumb || null) : p.data;
    if (!b64) return res.redirect(302, `${req.baseUrl}/event-photos/${p._id}`);
    res.set('Content-Type', thumb ? 'image/jpeg' : p.type);
    res.set('Content-Disposition', `inline; filename="${p.name.replace(/"/g, '')}"`);
    res.set('Cache-Control', 'private, max-age=604800, immutable');
    res.send(Buffer.from(b64, 'base64'));
  }));

  router.delete('/project-events/:id', requireUser('projects.delete'), wrap(async (req, res) => {
    const ev = await loadEvent(req, res);
    if (!ev) return;
    await Promise.all([log.deleteMany({ eventId: ev._id }), photos.deleteMany({ eventId: ev._id }), inbox.deleteMany({ eventId: ev._id })]);
    await events.deleteOne({ _id: ev._id });
    res.json({ ok: true });
  }));

  // ── notifications ─────────────────────────────────────────────
  router.get('/notifications/inbox', requireUser(), wrap(async (req, res) => {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const [items, unread] = await Promise.all([
      inbox.find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(limit).toArray(),
      inbox.countDocuments({ userId: req.user._id, readAt: null }),
    ]);
    res.json({ items: items.map(({ expiresAt, userId, ...n }) => n), unread });
  }));

  router.post('/notifications/inbox/read', requireUser(), wrap(async (req, res) => {
    const b = req.body || {};
    const filter = { userId: req.user._id, readAt: null };
    if (b.all !== true) {
      const list = ids(b.ids, 200);
      if (b.eventId) filter.eventId = str(b.eventId, 60);
      else if (!list.length) return res.status(400).json({ error: 'Send { ids: [...] }, { eventId } or { all: true }' });
      else filter._id = { $in: list };
    }
    const r = await inbox.updateMany(filter, { $set: { readAt: new Date() } });
    res.json({ ok: true, marked: r.modifiedCount ?? r.matchedCount ?? 0 });
  }));

  async function homeCounts(u) {
    const [mine, unread] = await Promise.all([
      events.countDocuments({ involvedIds: u._id, status: { $in: OPEN_EVENT_STATUSES } }),
      inbox.countDocuments({ userId: u._id, readAt: null }),
    ]);
    return { mine, unread };
  }

  /** A project was renamed or deleted. */
  async function projectChanged(projectId, { name, ref, deleted }) {
    if (deleted) {
      await Promise.all([log.deleteMany({ projectId }), photos.deleteMany({ projectId }), inbox.deleteMany({ projectId }), events.deleteMany({ projectId })]);
      return;
    }
    const set = {};
    if (name) set.projectName = name;
    if (ref) set.projectRef = ref;
    if (Object.keys(set).length) await events.updateMany({ projectId }, { $set: set });
  }

  const flush = () => Promise.all([logWriter.flush(), inboxWriter.flush(), eventTouch.flush()]);
  const stats = () => ({ log: logWriter.stats, notifications: inboxWriter.stats, counters: eventTouch.stats });
  return { router, homeCounts, projectChanged, flush, stats };
}

module.exports = { createProjectEvents, EVENT_TYPES, EVENT_STATUSES, OPEN_EVENT_STATUSES, PRIORITIES };
