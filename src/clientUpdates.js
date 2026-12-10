'use strict';

/**
 * Client updates (1.20): tell a client's POC or owner what was done, or what is needed before work can go on,
 * by WhatsApp and / or email, with photos, from any record in the hub. Every send is kept on that record.
 *
 *   GET    /updates/config                       how each channel is set up (cloud / brevo / … or link)
 *   GET    /updates/subject?kind=&id=            the record, who may be told (client contacts, enquirer…) and saved groups
 *   GET    /updates?kind=&id=&q=&page=           what was sent (one record, or everything)
 *   GET    /updates/:id
 *   POST   /updates                              { subject: { kind, id }, title, text, photoIds[], recipients[],
 *                                                  channels: ['whatsapp','email'], saveGroup?: { name, clientId? } }
 *   POST   /updates/:id/opened                   { channel, phone? }   link mode: the sender opened WhatsApp / mail
 *   POST   /updates/:id/retry                    { channel }           send the failed ones again
 *   POST   /updates/photos                       { name, type, data, thumb, width, height }
 *   GET    /update-photos/:id[?size=thumb]
 *   GET    /update-groups[?clientId=]            saved recipient lists
 *   POST   /update-groups                        { name, clientId?, members: [{ name, role, phone, email }] }
 *   PUT    /update-groups/:id
 *   DELETE /update-groups/:id
 *   GET    /whatsapp/webhook, POST /whatsapp/webhook   Meta's delivery receipts (sent → delivered → read)
 *
 * Records ("subjects"): project, robot (production unit), bug, ticket, client, enquiry, general.
 *
 * Who may send: founders, HR, leads (and lead powers), the super user (`updates.send`), the person in charge
 * of the project (or of an open ticket), and the team of the project the record belongs to (they already see the client's contacts on that project). Others who can open
 * the record see what was sent and by whom, without the phone numbers and addresses.
 *
 * Delivery itself is in src/messaging.js. In "link" mode the hub sends nothing: the record is kept, and the
 * dashboard opens WhatsApp or the mail app with everything filled in.
 */

const crypto = require('crypto');
const express = require('express');
const { can } = require('./permissions');
const { createMessenger, normalisePhone, normaliseEmail } = require('./messaging');
const { createRateLimiter } = require('./rateLimit');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const KINDS = ['project', 'robot', 'bug', 'ticket', 'client', 'enquiry', 'general'];
const KIND_LABELS = { project: 'Project', robot: 'Robot', bug: 'Bug report', ticket: 'Ticket', client: 'Client', enquiry: 'Enquiry', general: 'General' };
const VIEW_PERM = { project: 'projects.view', robot: 'production.view', bug: 'bugs.view', ticket: 'tickets.view', client: 'clients.view', enquiry: 'enquiries.view', general: 'updates.send' };
const CHANNELS = ['whatsapp', 'email'];
const MAX_RECIPIENTS = 25;
const MAX_PHOTOS = 6;
const MAX_TEXT = 3000;
const MAX_PHOTO_CHARS = 1600000;
const MAX_THUMB_CHARS = 120000;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const PAGE = 30;

function createClientUpdates({ db, config, requireUser, messenger = null, rawEnv = process.env }) {
  const updates = db.collection('client_updates');
  const groups = db.collection('update_groups');
  const photos = db.collection('update_photos');
  const counters = db.collection('counters');
  const projects = db.collection('projects');
  const units = db.collection('production_units');
  const bugs = db.collection('bug_reports');
  const tickets = db.collection('tickets');
  const clients = db.collection('clients');
  const enquiries = db.collection('contact_submissions');
  const router = express.Router();
  const send = messenger || createMessenger({ env: rawEnv, companyName: config.COMPANY_NAME || 'Nextup Robotics' });
  const limiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: Number(rawEnv.UPDATES_PER_HOUR) || 60 });
  const cc = () => send.settings().countryCode;

  const actorName = (u) => (u.hidden ? 'Nextup' : u.name);

  async function nextRef() {
    const r = await counters.findOneAndUpdate({ _id: 'client_update' }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
    const seq = (r && (r.value ? r.value.seq : r.seq)) || 1;
    return `UPD-${seq}`;
  }

  /** People to suggest, without duplicates (same phone or email = same person). */
  function addContact(list, c, source) {
    const name = str(c.name, 80);
    const phone = normalisePhone(c.phone, cc());
    const email = normaliseEmail(c.email);
    if (!phone && !email) return;
    if (list.some((x) => (phone && x.phone === phone) || (email && x.email === email))) return;
    list.push({ name, role: str(c.role, 80), phone, email, source });
  }

  /**
   * The record, checked: { kind, id, ref, label, clientId, clientName, projectId, team: [userId], contacts: [] }
   * or null when it does not exist.
   */
  async function resolve(kind, id) {
    id = str(id, 80);
    const base = { kind, id: id || null, ref: '', label: '', clientId: null, clientName: '', projectId: null, team: [], inCharge: [], contacts: [] };
    const withProject = async (out, projectId) => {
      if (!projectId) return out;
      const p = await projects.findOne({ _id: projectId }, { projection: { ref: 1, name: 1, clientId: 1, team: 1, customer: 1, inChargeId: 1 } });
      if (!p) return out;
      out.projectId = p._id;
      out.team = (p.team || []).map((m) => m.userId);
      if (p.inChargeId) out.inCharge.push(p.inChargeId);
      if (!out.clientId && p.clientId) out.clientId = p.clientId;
      const cu = p.customer || {};
      addContact(out.contacts, { name: cu.contactName, role: 'Site contact', phone: cu.contactPhone, email: cu.contactEmail }, `${p.ref} site contact`);
      out.projectLabel = `${p.ref} · ${p.name}`;
      return out;
    };
    let out;
    if (kind === 'general') return { ...base, id: null, label: 'General' };
    if (!id) return null;
    if (kind === 'project') {
      const p = await projects.findOne({ _id: id }, { projection: { ref: 1, name: 1 } });
      if (!p) return null;
      out = await withProject({ ...base, id: p._id, ref: p.ref, label: `${p.ref} · ${p.name}` }, p._id);
    } else if (kind === 'robot') {
      const u = await units.findOne({ $or: [{ _id: id }, { serial: id }] }, { projection: { serial: 1, model: 1, projectId: 1, customer: 1 } });
      if (!u) return null;
      out = await withProject({ ...base, id: u._id, ref: u.serial, label: `${u.serial} · ${u.model}${u.customer?.company ? ` · ${u.customer.company}` : ''}` }, u.projectId);
    } else if (kind === 'bug') {
      const b = await bugs.findOne({ number: id }, { projection: { number: 1, title: 1, reporter: 1 } });
      if (!b) return null;
      out = { ...base, id: b.number, ref: b.number, label: `${b.number} · ${b.title}` };
      const r = b.reporter || {};
      addContact(out.contacts, { name: r.name, role: r.company ? `Reported it · ${r.company}` : 'Reported it', phone: r.phone, email: r.email }, 'Bug reporter');
    } else if (kind === 'ticket') {
      const t = await tickets.findOne({ $or: [{ _id: id }, { ref: id }] }, { projection: { ref: 1, title: 1, projectId: 1, linkIds: 1, subject: 1, ownerId: 1, status: 1 } });
      if (!t) return null;
      // The ticket's person in charge sends updates on it while it is open (like their other powers).
      out = { ...base, id: t._id, ref: t.ref, label: `${t.ref} · ${t.title}`, inCharge: t.ownerId && t.status !== 'closed' ? [t.ownerId] : [] };
      if (t.subject?.kind === 'client') out.clientId = t.subject.id;
      out = await withProject(out, t.projectId);
    } else if (kind === 'client') {
      const c = await clients.findOne({ _id: id }, { projection: { ref: 1, name: 1 } });
      if (!c) return null;
      out = { ...base, id: c._id, ref: c.ref, label: `${c.ref} · ${c.name}`, clientId: c._id };
    } else if (kind === 'enquiry') {
      const e = await enquiries.findOne({ $or: [{ _id: id }, { ref: id }] }, { projection: { ref: 1, name: 1, company: 1, phone: 1, email: 1 } });
      if (!e) return null;
      out = { ...base, id: e._id, ref: e.ref, label: `${e.ref} · ${e.name}${e.company ? ` · ${e.company}` : ''}` };
      addContact(out.contacts, { name: e.name, role: e.company ? `Enquiry · ${e.company}` : 'Enquiry', phone: e.phone, email: e.email }, 'Enquiry');
    } else return null;
    if (out.clientId) {
      const c = await clients.findOne({ _id: out.clientId }, { projection: { name: 1, contacts: 1 } });
      if (c) {
        out.clientName = c.name;
        for (const x of c.contacts || []) addContact(out.contacts, x, c.name);
      }
    }
    return out;
  }

  const mayView = (u, s) => can(u, VIEW_PERM[s.kind]) || (s.kind !== 'general' && can(u, 'updates.send'));
  /** Senders: updates.send, the person in charge (of the project, or of the ticket), or the record's project team. */
  const maySend = (u, s) => can(u, 'updates.send') || (s.inCharge || []).includes(u._id) || (!!s.projectId && s.team.includes(u._id));
  const mayManageGroups = (u) => can(u, 'updates.send') || can(u, 'projects.log');
  /**
   * Saved groups hold the client's phone numbers, so the same rule as client contacts: managers see every group;
   * others the groups of clients whose projects they are on, and groups they made.
   */
  async function groupFilter(u, alsoClientId = null) {
    if (can(u, 'updates.send')) return {};
    const mine = await projects.find({ 'team.userId': u._id }, { projection: { clientId: 1 } }).toArray();
    const clientIds = [...new Set([...mine.map((p) => p.clientId), alsoClientId].filter(Boolean))];
    return { $or: [{ createdById: u._id }, ...(clientIds.length ? [{ clientId: { $in: clientIds } }] : [])] };
  }
  const mayEditGroup = (u, g) => can(u, 'updates.send') || g.createdById === u._id;

  function view(doc, u, senderView) {
    const out = { ...doc };
    delete out.searchText;
    if (!senderView) {
      out.recipients = (doc.recipients || []).map((r) => ({ name: r.name, role: r.role }));
      if (out.whatsapp) out.whatsapp = { ...out.whatsapp, results: (out.whatsapp.results || []).map(({ phone, ...r }) => r) };
      if (out.email) out.email = { ...out.email, to: undefined };
    }
    out.canSend = senderView;
    return out;
  }

  function cleanMember(m) {
    if (!m || typeof m !== 'object') return null;
    const phone = normalisePhone(m.phone, cc());
    const email = normaliseEmail(m.email);
    const name = str(m.name, 80);
    if (!phone && !email) return null;
    return { name, role: str(m.role, 80), phone, email };
  }

  // ── config and subject ──────────────────────────────────────
  router.get('/updates/config', requireUser(), (req, res) => {
    res.json({ ...send.publicConfig(), kinds: KINDS, kindLabels: KIND_LABELS, maxPhotos: MAX_PHOTOS, maxRecipients: MAX_RECIPIENTS, canSendAny: can(req.user, 'updates.send') });
  });

  async function loadSubject(req, res, kind, id) {
    kind = str(kind, 20);
    if (!KINDS.includes(kind)) { res.status(400).json({ error: `kind must be one of ${KINDS.join(', ')}` }); return null; }
    const s = await resolve(kind, id);
    if (!s) { res.status(404).json({ error: `${KIND_LABELS[kind]} not found` }); return null; }
    if (!mayView(req.user, s)) { res.status(403).json({ error: 'Your role does not allow this' }); return null; }
    return s;
  }

  router.get('/updates/subject', requireUser(), wrap(async (req, res) => {
    const s = await loadSubject(req, res, req.query.kind, req.query.id);
    if (!s) return;
    const sender = maySend(req.user, s);
    const savedGroups = sender ? await groups.find(await groupFilter(req.user, s.clientId)).sort({ name: 1 }).limit(200).toArray() : [];
    // The client's own groups first.
    savedGroups.sort((a, b) => (b.clientId === s.clientId && !!s.clientId) - (a.clientId === s.clientId && !!s.clientId) || a.name.localeCompare(b.name));
    const sentCount = await updates.countDocuments({ 'subject.kind': s.kind, 'subject.id': s.id });
    res.json({
      subject: { kind: s.kind, id: s.id, ref: s.ref, label: s.label, kindLabel: KIND_LABELS[s.kind], clientId: s.clientId, clientName: s.clientName, projectId: s.projectId, projectLabel: s.projectLabel || '' },
      canSend: sender,
      contacts: sender ? s.contacts : [],
      groups: savedGroups.map((g) => ({ ...g, forThisClient: !!s.clientId && g.clientId === s.clientId })),
      sentCount,
      senderPhone: req.user.phone || '',
    });
  }));

  // ── photos ──────────────────────────────────────────────────
  router.post('/updates/photos', requireUser(), wrap(async (req, res) => {
    const b = req.body || {};
    const type = str(b.type, 40).toLowerCase();
    if (!PHOTO_TYPES.includes(type)) return res.status(400).json({ error: 'Photos must be JPEG, PNG or WebP' });
    const data = String(b.data || '').replace(/^data:[^,]*,/, '');
    const thumb = String(b.thumb || '').replace(/^data:[^,]*,/, '');
    if (!data || !/^[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ error: 'The photo is missing or damaged' });
    if (data.length > MAX_PHOTO_CHARS) return res.status(413).json({ error: 'The photo is too large' });
    if (thumb && (thumb.length > MAX_THUMB_CHARS || !/^[A-Za-z0-9+/=]+$/.test(thumb))) return res.status(400).json({ error: 'The preview is too large or damaged' });
    // Photos picked but never sent are cleared after a day.
    await photos.deleteMany({ updateId: null, createdAt: { $lt: new Date(Date.now() - 24 * 3600 * 1000) } });
    const doc = {
      _id: crypto.randomUUID(), updateId: null, name: str(b.name, 120).replace(/[^\w .()-]/g, '_') || 'photo.jpg', type, size: Math.floor(data.length * 0.75), data, thumb: thumb || null,
      w: Math.min(20000, Math.max(0, Number(b.width) || 0)), h: Math.min(20000, Math.max(0, Number(b.height) || 0)), byId: req.user._id, createdAt: new Date(),
    };
    await photos.insertOne(doc);
    res.status(201).json({ photo: { id: doc._id, name: doc.name, w: doc.w, h: doc.h } });
  }));

  router.get('/update-photos/:id', requireUser(), wrap(async (req, res) => {
    const thumb = req.query.size === 'thumb';
    const p = await photos.findOne({ _id: String(req.params.id) }, { projection: thumb ? { data: 0 } : { thumb: 0 } });
    if (!p) return res.status(404).json({ error: 'Photo not found' });
    let ok = p.byId === req.user._id;
    if (!ok && p.updateId) {
      const u = await updates.findOne({ _id: p.updateId }, { projection: { subject: 1 } });
      const s = u && await resolve(u.subject.kind, u.subject.id);
      ok = !!s && mayView(req.user, s);
    }
    if (!ok) return res.status(404).json({ error: 'Photo not found' });
    const b64 = thumb ? (p.thumb || null) : p.data;
    if (!b64) return res.redirect(302, `${req.baseUrl}/update-photos/${p._id}`);
    res.set('Vary', 'Authorization');
    res.set('Content-Type', thumb ? 'image/jpeg' : p.type);
    res.set('Content-Disposition', `inline; filename="${p.name.replace(/"/g, '')}"`);
    res.set('Cache-Control', 'private, no-store');
    res.send(Buffer.from(b64, 'base64'));
  }));

  // ── saved groups ────────────────────────────────────────────
  function normaliseGroup(b) {
    const name = str(b?.name, 80);
    if (!name) return { error: 'Give the group a name' };
    if (!Array.isArray(b.members)) return { error: 'members must be a list' };
    const members = [];
    for (const m of b.members.slice(0, MAX_RECIPIENTS)) {
      const c = cleanMember(m);
      if (!c && m && (str(m.phone, 40) || str(m.email, 160))) return { error: `Check the phone number or email of ${str(m.name, 80) || 'a member'}` };
      if (c && !members.some((x) => (c.phone && x.phone === c.phone) || (c.email && x.email === c.email))) members.push(c);
    }
    if (!members.length) return { error: 'Add at least one person with a phone number or email' };
    return { value: { name, nameKey: name.toLowerCase(), clientId: str(b.clientId, 60) || null, note: str(b.note, 200), members } };
  }

  router.get('/update-groups', requireUser(), wrap(async (req, res) => {
    if (!mayManageGroups(req.user)) return res.status(403).json({ error: 'Your role does not allow this' });
    const base = await groupFilter(req.user);
    const filter = req.query.clientId ? { $and: [base, { clientId: str(req.query.clientId, 60) }] } : base;
    const list = await groups.find(filter).sort({ name: 1 }).limit(500).toArray();
    const names = new Map((await clients.find({ _id: { $in: [...new Set(list.map((g) => g.clientId).filter(Boolean))] } }, { projection: { name: 1 } }).toArray()).map((c) => [c._id, c.name]));
    res.json({ groups: list.map((g) => ({ ...g, clientName: names.get(g.clientId) || '' })) });
  }));

  router.post('/update-groups', requireUser(), wrap(async (req, res) => {
    if (!mayManageGroups(req.user)) return res.status(403).json({ error: 'Your role does not allow this' });
    const { value, error } = normaliseGroup(req.body);
    if (error) return res.status(400).json({ error });
    if (value.clientId && !(await clients.findOne({ _id: value.clientId }, { projection: { _id: 1 } }))) return res.status(400).json({ error: 'Client not found' });
    const now = new Date();
    const doc = { _id: crypto.randomUUID(), ...value, createdById: req.user._id, createdBy: actorName(req.user), createdAt: now, updatedAt: now };
    await groups.insertOne(doc);
    res.status(201).json({ group: doc });
  }));

  router.put('/update-groups/:id', requireUser(), wrap(async (req, res) => {
    if (!mayManageGroups(req.user)) return res.status(403).json({ error: 'Your role does not allow this' });
    const g = await groups.findOne({ _id: String(req.params.id) });
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (!mayEditGroup(req.user, g)) return res.status(403).json({ error: 'Only a manager or whoever made the group can change it' });
    const { value, error } = normaliseGroup({ clientId: g.clientId, ...req.body });
    if (error) return res.status(400).json({ error });
    await groups.updateOne({ _id: g._id }, { $set: { ...value, updatedAt: new Date(), updatedBy: actorName(req.user) } });
    res.json({ group: await groups.findOne({ _id: g._id }) });
  }));

  router.delete('/update-groups/:id', requireUser(), wrap(async (req, res) => {
    const g = await groups.findOne({ _id: String(req.params.id) });
    if (!g) return res.status(404).json({ error: 'Group not found' });
    if (!mayEditGroup(req.user, g)) return res.status(403).json({ error: 'Only a manager or whoever made the group can delete it' });
    await groups.deleteOne({ _id: g._id });
    res.json({ ok: true });
  }));

  // ── send ────────────────────────────────────────────────────
  function waLink(phone, text) { return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`; }
  function mailtoLink(emails, subject, text) { return `mailto:${emails.map(encodeURIComponent).join(',')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(text)}`; }
  const composeText = (doc) => [doc.title ? `*${doc.title}*` : '', doc.text, `— ${doc.by}, ${config.COMPANY_NAME || 'Nextup Robotics'}`].filter(Boolean).join('\n\n');
  const plainText = (doc) => [doc.text, `— ${doc.by}\n${config.COMPANY_NAME || 'Nextup Robotics'}${doc.byPhone ? `\n${doc.byPhone}` : ''}`].join('\n\n');

  /** Ready-made links for link mode (and for a sender who wants to forward it by hand anyway). */
  function linksFor(doc) {
    const wa = (doc.recipients || []).filter((r) => r.phone).map((r) => ({ name: r.name, phone: r.phone, url: waLink(r.phone, composeText(doc)) }));
    const emails = (doc.recipients || []).filter((r) => r.email).map((r) => r.email);
    return { whatsapp: wa, email: emails.length ? mailtoLink(emails, doc.title || `Update from ${config.COMPANY_NAME}`, plainText(doc)) : '', shareText: composeText(doc) };
  }

  async function deliver(doc, channels, photoDocs) {
    const msg = { title: doc.title, text: doc.text, recordLabel: doc.subject.label, senderName: doc.by, senderPhone: doc.byPhone, replyTo: doc.replyTo, photos: photoDocs.map((p) => ({ name: p.name, type: p.type, data: p.data })) };
    const set = {};
    if (channels.includes('whatsapp')) {
      const to = (doc.recipients || []).filter((r) => r.phone);
      const mode = send.settings().whatsapp.mode;
      const results = to.length ? await send.sendWhatsApp(msg, to) : [];
      const failed = results.filter((r) => r.status === 'failed').length;
      set.whatsapp = { mode, template: mode === 'cloud' ? send.settings().whatsapp.template || '' : '', status: !results.length ? 'nobody' : mode === 'link' ? 'link' : failed === results.length ? 'failed' : failed ? 'partly' : 'sent', results, at: new Date() };
    }
    if (channels.includes('email')) {
      const to = (doc.recipients || []).filter((r) => r.email);
      const r = to.length ? await send.sendEmail(msg, to) : { status: 'nobody', provider: send.settings().email.mode };
      set.email = { mode: send.settings().email.mode, ...r, to: to.map((x) => x.email), at: new Date() };
    }
    return set;
  }

  router.post('/updates', requireUser(), wrap(async (req, res) => {
    const b = req.body || {};
    const s = await loadSubject(req, res, b.subject?.kind || 'general', b.subject?.id);
    if (!s) return;
    if (!maySend(req.user, s)) return res.status(403).json({ error: 'Only managers and the project team can send client updates' });
    const channels = [...new Set((Array.isArray(b.channels) ? b.channels : []).filter((c) => CHANNELS.includes(c)))];
    if (!channels.length) return res.status(400).json({ error: 'Choose WhatsApp, email or both' });
    const text = String(b.text ?? '').replace(/\r\n/g, '\n').trim().slice(0, MAX_TEXT);
    const title = str(b.title, 200);
    const photoIds = [...new Set((Array.isArray(b.photoIds) ? b.photoIds : []).map((x) => str(x, 60)).filter(Boolean))];
    if (photoIds.length > MAX_PHOTOS) return res.status(400).json({ error: `At most ${MAX_PHOTOS} photos` });
    if (!text && !photoIds.length) return res.status(400).json({ error: 'Write a message or add a photo' });
    const recipients = [];
    for (const m of (Array.isArray(b.recipients) ? b.recipients : []).slice(0, MAX_RECIPIENTS + 1)) {
      const c = cleanMember(m);
      if (!c) { if (m && (str(m.phone, 40) || str(m.email, 160))) return res.status(400).json({ error: `Check the phone number or email of ${str(m.name, 80) || 'a recipient'}` }); continue; }
      if (!recipients.some((x) => (c.phone && x.phone === c.phone) || (c.email && x.email === c.email))) recipients.push(c);
    }
    if (!recipients.length) return res.status(400).json({ error: 'Add who should get it' });
    if (recipients.length > MAX_RECIPIENTS) return res.status(400).json({ error: `At most ${MAX_RECIPIENTS} people at once` });
    if (channels.includes('whatsapp') && !channels.includes('email') && !recipients.some((r) => r.phone)) return res.status(400).json({ error: 'Nobody in the list has a WhatsApp number' });
    if (channels.includes('email') && !channels.includes('whatsapp') && !recipients.some((r) => r.email)) return res.status(400).json({ error: 'Nobody in the list has an email address' });
    const photoDocs = photoIds.length ? await photos.find({ _id: { $in: photoIds }, updateId: null, byId: req.user._id }).toArray() : [];
    if (photoDocs.length !== photoIds.length) return res.status(400).json({ error: 'A photo is missing. Add it again.' });
    const hit = limiter.hit(req.user._id);
    if (!hit.ok) return res.status(429).json({ error: 'Too many updates in an hour. Wait a little.', retryAfterSec: hit.retryAfterSec });

    // Save the list for next time.
    let savedGroup = null;
    if (b.saveGroup && str(b.saveGroup.name, 80)) {
      const g = normaliseGroup({ name: b.saveGroup.name, clientId: b.saveGroup.clientId === undefined ? s.clientId : b.saveGroup.clientId, members: recipients });
      if (g.error) return res.status(400).json({ error: g.error });
      const existing = await groups.findOne({ nameKey: g.value.nameKey, clientId: g.value.clientId });
      const now = new Date();
      if (existing) { await groups.updateOne({ _id: existing._id }, { $set: { members: g.value.members, updatedAt: now, updatedBy: actorName(req.user) } }); savedGroup = { ...existing, members: g.value.members }; }
      else { savedGroup = { _id: crypto.randomUUID(), ...g.value, createdById: req.user._id, createdBy: actorName(req.user), createdAt: now, updatedAt: now }; await groups.insertOne(savedGroup); }
    }

    const now = new Date();
    const doc = {
      _id: crypto.randomUUID(), ref: await nextRef(),
      subject: { kind: s.kind, id: s.id, ref: s.ref, label: s.label }, clientId: s.clientId, projectId: s.projectId,
      title, text, photoIds: photoDocs.map((p) => p._id), photos: photoDocs.map((p) => ({ id: p._id, name: p.name, w: p.w, h: p.h })),
      recipients, channels, groupIds: [...new Set([...(Array.isArray(b.groupIds) ? b.groupIds.map((x) => str(x, 60)) : []), savedGroup?._id].filter(Boolean))],
      byId: req.user._id, by: actorName(req.user), byPhone: str(req.user.phone, 30), replyTo: normaliseEmail(req.user.email) && !req.user.hidden ? normaliseEmail(req.user.email) : '',
      at: now,
    };
    doc.searchText = [doc.ref, title, text, s.label, ...recipients.map((r) => r.name)].join(' ').toLowerCase();
    Object.assign(doc, await deliver(doc, channels, photoDocs));
    await updates.insertOne(doc);
    if (photoDocs.length) await photos.updateMany({ _id: { $in: doc.photoIds } }, { $set: { updateId: doc._id } });
    res.status(201).json({ update: view(doc, req.user, true), links: linksFor(doc), savedGroup });
  }));

  async function loadUpdate(req, res) {
    const u = await updates.findOne({ $or: [{ _id: String(req.params.id) }, { ref: String(req.params.id).toUpperCase() }] });
    if (!u) { res.status(404).json({ error: 'Update not found' }); return null; }
    const s = await resolve(u.subject.kind, u.subject.id) || { kind: u.subject.kind, id: u.subject.id, projectId: u.projectId, team: [], inCharge: [] };
    if (!mayView(req.user, s)) { res.status(404).json({ error: 'Update not found' }); return null; }
    return { u, s, sender: maySend(req.user, s) };
  }

  router.get('/updates/:id', requireUser(), wrap(async (req, res) => {
    const r = await loadUpdate(req, res);
    if (!r) return;
    res.json({ update: view(r.u, req.user, r.sender), links: r.sender ? linksFor(r.u) : null });
  }));

  // Link mode: the hub cannot know if WhatsApp or the mail app really sent it, so it keeps "opened by <sender>".
  router.post('/updates/:id/opened', requireUser(), wrap(async (req, res) => {
    const r = await loadUpdate(req, res);
    if (!r) return;
    if (!r.sender) return res.status(403).json({ error: 'Your role does not allow this' });
    const ch = str(req.body?.channel, 20);
    const now = new Date();
    if (ch === 'whatsapp' && r.u.whatsapp) {
      const phone = normalisePhone(req.body?.phone, cc());
      const results = (r.u.whatsapp.results || []).map((x) => (x.status === 'link' && (!phone || x.phone === phone) ? { ...x, status: 'opened', openedAt: now } : x));
      await updates.updateOne({ _id: r.u._id }, { $set: { 'whatsapp.results': results } });
    } else if (ch === 'email' && r.u.email && r.u.email.status === 'link') {
      await updates.updateOne({ _id: r.u._id }, { $set: { 'email.status': 'opened', 'email.openedAt': now } });
    } else if (ch === 'share') {
      await updates.updateOne({ _id: r.u._id }, { $set: { sharedAt: now } });
    } else return res.status(400).json({ error: 'Nothing to mark' });
    const u = await updates.findOne({ _id: r.u._id });
    res.json({ update: view(u, req.user, true) });
  }));

  router.post('/updates/:id/retry', requireUser(), wrap(async (req, res) => {
    const r = await loadUpdate(req, res);
    if (!r) return;
    if (!r.sender) return res.status(403).json({ error: 'Your role does not allow this' });
    const ch = str(req.body?.channel, 20);
    if (!CHANNELS.includes(ch)) return res.status(400).json({ error: 'channel must be whatsapp or email' });
    const photoDocs = r.u.photoIds?.length ? await photos.find({ _id: { $in: r.u.photoIds } }).toArray() : [];
    let set;
    if (ch === 'whatsapp') {
      const prev = r.u.whatsapp?.results || [];
      const again = prev.length ? r.u.recipients.filter((x) => x.phone && prev.some((p) => p.phone === x.phone && p.status === 'failed')) : r.u.recipients.filter((x) => x.phone);
      if (!again.length) return res.status(400).json({ error: 'Nothing failed on WhatsApp' });
      const d = await deliver({ ...r.u, recipients: again }, ['whatsapp'], photoDocs);
      const results = prev.length ? prev.map((p) => d.whatsapp.results.find((n) => n.phone === p.phone) || p) : d.whatsapp.results;
      const failed = results.filter((x) => x.status === 'failed').length;
      set = { whatsapp: { ...d.whatsapp, results, status: failed === results.length ? 'failed' : failed ? 'partly' : d.whatsapp.status } };
    } else {
      if (r.u.email && !['failed', 'nobody'].includes(r.u.email.status) && r.u.channels.includes('email')) return res.status(400).json({ error: 'The email did not fail' });
      set = await deliver(r.u, ['email'], photoDocs);
    }
    const channels = [...new Set([...(r.u.channels || []), ch])];
    await updates.updateOne({ _id: r.u._id }, { $set: { ...set, channels }, $push: { retries: { at: new Date(), by: actorName(req.user), channel: ch } } });
    const u = await updates.findOne({ _id: r.u._id });
    res.json({ update: view(u, req.user, true), links: linksFor(u) });
  }));

  router.get('/updates', requireUser(), wrap(async (req, res) => {
    const filter = {};
    let subjectSender = false;
    if (req.query.kind) {
      const s = await loadSubject(req, res, req.query.kind, req.query.id);
      if (!s) return;
      filter['subject.kind'] = s.kind;
      filter['subject.id'] = s.id;
      subjectSender = maySend(req.user, s);
    } else if (!can(req.user, 'updates.send')) {
      // Everything at once: managers. Others see what they sent themselves.
      filter.byId = req.user._id;
    }
    if (req.query.clientId) filter.clientId = str(req.query.clientId, 60);
    if (req.query.channel && CHANNELS.includes(req.query.channel)) filter.channels = req.query.channel;
    const q = str(req.query.q, 80).toLowerCase();
    if (q) filter.searchText = { $regex: escapeRegex(q) };
    const page = Math.max(1, Number(req.query.page) || 1);
    const [list, total] = await Promise.all([
      updates.find(filter).sort({ at: -1 }).skip((page - 1) * PAGE).limit(PAGE).toArray(),
      updates.countDocuments(filter),
    ]);
    const sender = (u) => subjectSender || can(req.user, 'updates.send') || u.byId === req.user._id;
    res.json({ updates: list.map((u) => view(u, req.user, sender(u))), total, page, pageSize: PAGE, kindLabels: KIND_LABELS });
  }));

  // ── WhatsApp delivery receipts (Meta webhook) ───────────────
  // In the Meta app: Webhook URL https://<hub>/api/v1/whatsapp/webhook, verify token = WHATSAPP_VERIFY_TOKEN,
  // subscribe to "messages". With WHATSAPP_APP_SECRET set, every call's signature is checked.
  router.get('/whatsapp/webhook', (req, res) => {
    const w = send.settings().whatsapp;
    if (w.verifyToken && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === w.verifyToken) return res.type('text').send(String(req.query['hub.challenge'] || ''));
    res.status(403).json({ error: 'Wrong verify token' });
  });

  router.post('/whatsapp/webhook', wrap(async (req, res) => {
    const w = send.settings().whatsapp;
    if (!w.verifyToken && !w.appSecret) return res.status(404).json({ error: 'Webhook not set up' });
    if (w.appSecret) {
      const sig = String(req.get('x-hub-signature-256') || '');
      const want = `sha256=${crypto.createHmac('sha256', w.appSecret).update(req.rawBody || Buffer.from('')).digest('hex')}`;
      if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return res.status(401).json({ error: 'Bad signature' });
    }
    const statuses = [];
    for (const e of Array.isArray(req.body?.entry) ? req.body.entry : []) {
      for (const c of Array.isArray(e?.changes) ? e.changes : []) for (const st of Array.isArray(c?.value?.statuses) ? c.value.statuses : []) statuses.push(st);
    }
    const order = { sent: 1, delivered: 2, read: 3, failed: 4 };
    for (const st of statuses.slice(0, 100)) {
      const id = str(st.id, 200);
      const status = str(st.status, 20);
      if (!id || !order[status]) continue;
      const u = await updates.findOne({ 'whatsapp.results.messageId': id }, { projection: { whatsapp: 1 } });
      if (!u) continue;
      const results = u.whatsapp.results.map((r) => {
        if (r.messageId !== id) return r;
        if (order[r.delivery] && order[r.delivery] >= order[status] && status !== 'failed') return r;
        return { ...r, delivery: status, deliveryAt: new Date(), ...(status === 'failed' ? { deliveryError: str(st.errors?.[0]?.title || st.errors?.[0]?.message, 200) } : {}) };
      });
      await updates.updateOne({ _id: u._id }, { $set: { 'whatsapp.results': results } });
    }
    res.json({ ok: true });
  }));

  return { router, resolve, kinds: KINDS };
}

module.exports = { createClientUpdates, KINDS, KIND_LABELS };
