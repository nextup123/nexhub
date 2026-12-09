'use strict';

// Hub 1.14: project events (assign, timeline, photos, tagging people and departments), founders without
// attendance, deleting people, the Intern role, and QR labels with project details.
const test = require('node:test');
const assert = require('node:assert');
const { startHub, stopAll } = require('./helpers');

test.after(stopAll);

// A 1×1 JPEG, base64.
const JPEG = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

async function company() {
  const hub = await startHub();
  const founder = { token: await hub.founder() };
  const hr = await hub.person(founder.token, { name: 'Meena', email: 'meena@nextup.test', role: 'hr', team: 'People' });
  const lead = await hub.person(founder.token, { name: 'Anil', email: 'anil@nextup.test', role: 'lead', team: 'Production' });
  const site = await hub.person(founder.token, { name: 'Ravi', email: 'ravi@nextup.test', role: 'employee', team: 'Field service' });
  const store1 = await hub.person(founder.token, { name: 'Sara', email: 'sara@nextup.test', role: 'employee', team: 'Purchase' });
  const store2 = await hub.person(founder.token, { name: 'Kiran', email: 'kiran@nextup.test', role: 'employee', team: 'Purchase' });
  const other = await hub.person(founder.token, { name: 'Vik', email: 'vik@nextup.test', role: 'employee', team: 'Software' });
  const intern = await hub.person(founder.token, { name: 'Pooja', email: 'pooja@nextup.test', role: 'intern', team: 'Field service' });
  const as = (who) => (method, path, body) => hub.call(method, path, body, { token: who.token });
  const me = async (who) => (await as(who)('GET', '/auth/me')).body.user;
  for (const p of [founder, hr, lead, site, store1, store2, other, intern]) p.user = p.user || await me(p);
  const project = (await as(lead)('POST', '/projects', { name: 'Weld line', customer: { company: 'Tata Motors', city: 'Pune' } })).body.project;
  return { hub, founder, hr, lead, site, store1, store2, other, intern, as, project };
}

test('project events: raise, tag a department with a photo, everyone tagged is notified, timeline is logged', async () => {
  const { hub, lead, site, store1, store2, other, as, project } = await company();
  const meta = (await as(site)('GET', '/project-events/meta')).body;
  assert.ok(meta.types.includes('commissioning') && meta.types.includes('custom'));
  assert.ok(meta.teams.some((t) => t.name === 'Purchase' && t.count === 2));

  // The engineer at the site raises a problem (1.15: it is a ticket now); Anil (a lead) puts himself in charge.
  const made = await as(site)('POST', `/projects/${project._id}/events`, { type: 'problem', title: 'Damaged proximity sensor on fixture 2', priority: 'high', ownerId: lead.user._id });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  let ev = made.body.event;
  assert.match(ev.ref, /^TKT-\d+$/);
  assert.strictEqual(ev.ownerId, null, 'an employee cannot pick who is in charge (1.15)');
  assert.strictEqual(ev.reporterName, 'Ravi');
  assert.strictEqual(ev.can.assign, false, 'whoever raised it does not assign (1.15)');
  ev = (await as(lead)('POST', `/project-events/${ev._id}/assign`, { ownerId: lead.user._id })).body.event;
  assert.strictEqual(ev.ownerName, 'Anil');

  // A photo of the sensor he needs, then an update tagging Sara and the whole Purchase department.
  const photo = await as(site)('POST', `/project-events/${ev._id}/photos`, { name: 'sensor.jpg', type: 'image/jpeg', data: JPEG, thumb: JPEG, width: 1, height: 1, clientPhotoId: 'p1' });
  assert.strictEqual(photo.status, 201);
  const again = await as(site)('POST', `/project-events/${ev._id}/photos`, { name: 'sensor.jpg', type: 'image/jpeg', data: JPEG, clientPhotoId: 'p1' });
  assert.strictEqual(again.body.duplicate, true, 'the same photo sent twice (weak network) is stored once');
  // Since 1.18 a photo needs a sign-in (before, the link alone was enough).
  assert.strictEqual((await fetch(`${hub.base}/event-photos/${photo.body.photo.id}?size=thumb`)).status, 401);
  const img = await fetch(`${hub.base}/event-photos/${photo.body.photo.id}?size=thumb`, { headers: { Authorization: `Bearer ${site.token}` } });
  assert.strictEqual(img.headers.get('content-type'), 'image/jpeg');
  const upd = await as(site)('POST', `/project-events/${ev._id}/log`, { text: 'Need this sensor (IFM IG5594), please send 2', photoIds: [photo.body.photo.id], tagUserIds: [store1.user._id], tagTeams: ['purchase'] });
  assert.strictEqual(upd.status, 201, JSON.stringify(upd.body));
  assert.strictEqual(upd.body.notified, 2, 'Sara and Kiran (Purchase), once each');
  assert.deepStrictEqual(upd.body.entry.tags.teams, ['Purchase']);

  for (const who of [store1, store2]) {
    const box = (await as(who)('GET', '/notifications/inbox')).body;
    assert.strictEqual(box.unread, 1);
    assert.match(box.items[0].body, /Ravi tagged you and Purchase/);
    assert.strictEqual(box.items[0].eventId, ev._id);
  }
  assert.strictEqual((await as(other)('GET', '/notifications/inbox')).body.unread, 0, 'Software is not tagged');
  // Anil heard about the new ticket (it needed someone in charge) and, now in charge, the update.
  assert.strictEqual((await as(lead)('GET', '/notifications/inbox')).body.unread, 2);
  const siteBox = (await as(site)('GET', '/notifications/inbox')).body;
  assert.deepStrictEqual(siteBox.items.map((n) => n.reason), ['status'], 'only told that Anil took it, never about your own writing');

  // Tagged people now find it under "mine"; the timeline has both entries, newest first.
  assert.ok((await as(store2)('GET', '/project-events?scope=mine')).body.events.length === 0, 'a department tag notifies, it does not make it theirs');
  assert.strictEqual((await as(store1)('GET', '/project-events?scope=mine')).body.events[0]._id, ev._id);
  const full = (await as(store1)('GET', `/project-events/${ev._id}`)).body;
  assert.deepStrictEqual(full.log.map((l) => l.kind), ['comment', 'assign', 'created']);
  assert.strictEqual(full.event.photoCount, 1);
  assert.strictEqual(full.event.logCount, 3);
  assert.strictEqual(full.event.can.assign, false, 'a tagged person cannot assign');

  // Mark read.
  const box = (await as(store1)('GET', '/notifications/inbox')).body;
  await as(store1)('POST', '/notifications/inbox/read', { ids: [box.items[0]._id] });
  assert.strictEqual((await as(store1)('GET', '/notifications/inbox')).body.unread, 0);
  const home = (await as(store1)('GET', '/home')).body;
  assert.deepStrictEqual(home.events, { mine: 1, unread: 0, unassigned: 0 });
});

test('project events: who may assign, change status and delete', async () => {
  const { founder, lead, site, store1, other, intern, as, project } = await company();
  const ev = (await as(other)('POST', `/projects/${project._id}/events`, { type: 'custom', typeLabel: 'Calibration', title: 'Recalibrate TCP after crash' })).body.event;
  assert.strictEqual(ev.typeLabel, 'Calibration');
  assert.strictEqual((await as(other)('POST', `/projects/${project._id}/events`, { type: 'custom', title: 'No label' })).status, 400);

  // 1.15: managers (leads, HR, founders) assign; the reporter (Vik) and Ravi may not.
  assert.strictEqual((await as(site)('POST', `/project-events/${ev._id}/assign`, { add: [store1.user._id] })).status, 403);
  assert.strictEqual((await as(other)('POST', `/project-events/${ev._id}/assign`, { add: [store1.user._id] })).status, 403);
  const a = await as(lead)('POST', `/project-events/${ev._id}/assign`, { add: [site.user._id, intern.user._id], ownerId: lead.user._id });
  assert.strictEqual(a.status, 200, JSON.stringify(a.body));
  assert.deepStrictEqual(a.body.event.assignees.map((x) => x.name), ['Ravi', 'Pooja']);
  assert.strictEqual(a.body.event.ownerName, 'Anil');
  assert.strictEqual((await as(lead)('POST', `/project-events/${ev._id}/assign`, { remove: [intern.user._id] })).body.event.assignees.length, 1);
  assert.strictEqual((await as(site)('GET', '/notifications/inbox')).body.items[0].reason, 'assigned');

  // 1.17: an assignee may only mark it waiting approval (the person in charge runs the status), not the title; people not on it may not.
  assert.strictEqual((await as(site)('PATCH', `/project-events/${ev._id}`, { status: 'in_progress' })).status, 403);
  assert.strictEqual((await as(site)('PATCH', `/project-events/${ev._id}`, { status: 'waiting_approval' })).body.event.status, 'waiting_approval');
  assert.strictEqual((await as(site)('PATCH', `/project-events/${ev._id}`, { title: 'Something else' })).status, 403);
  assert.strictEqual((await as(store1)('PATCH', `/project-events/${ev._id}`, { status: 'closed' })).status, 403);
  const done = await as(lead)('PATCH', `/project-events/${ev._id}`, { status: 'resolved', note: 'TCP within 0.2 mm' });
  assert.ok(done.body.event.closedAt);
  const log = (await as(lead)('GET', `/project-events/${ev._id}`)).body.log;
  assert.match(log[0].text, /Status: Resolved\nTCP within 0.2 mm/);
  assert.strictEqual((await as(lead)('GET', `/projects/${project._id}/events?status=closed`)).body.events.length, 1);
  assert.strictEqual((await as(lead)('GET', `/projects/${project._id}/events?status=open`)).body.events.length, 0);

  // Interns can raise events and post updates.
  const iv = await as(intern)('POST', `/projects/${project._id}/events`, { type: 'service', title: 'Grease J4 and J5' });
  assert.strictEqual(iv.status, 201);
  assert.strictEqual((await as(intern)('POST', `/project-events/${iv.body.event._id}/log`, { text: 'Done' })).status, 201);

  // Delete: founder/HR only, and it takes the timeline and photos along.
  assert.strictEqual((await as(lead)('DELETE', `/project-events/${ev._id}`)).status, 403);
  assert.strictEqual((await as(founder)('DELETE', `/project-events/${ev._id}`)).status, 200);
  assert.strictEqual((await as(lead)('GET', `/project-events/${ev._id}`)).status, 404);
});

test('project events: many updates at once are batched and none is lost', async () => {
  const { hub, lead, site, as, project } = await company();
  const ev = (await as(site)('POST', `/projects/${project._id}/events`, { type: 'commissioning', title: 'Initial commissioning, cell 1' })).body.event;
  const N = 40;
  const results = await Promise.all(Array.from({ length: N }, (_, i) => as(i % 2 ? site : lead)('POST', `/project-events/${ev._id}/log`, { text: `Step ${i}` })));
  assert.ok(results.every((r) => r.status === 201));
  const full = (await as(lead)('GET', `/project-events/${ev._id}`)).body;
  assert.strictEqual(full.event.logCount, N + 1, 'every counter bump arrived');
  assert.strictEqual(full.log.length, 40);
  assert.strictEqual(full.more, true);
  const older = (await as(lead)('GET', `/project-events/${ev._id}/log?before=${encodeURIComponent(full.log.at(-1).at)}`)).body;
  assert.strictEqual(full.log.length + older.log.length, N + 1);
  const stats = hub.app.locals.projectEvents.stats();
  assert.ok(stats.log.batches < stats.log.docs, `timeline writes shared round trips (${stats.log.batches} batches for ${stats.log.docs} entries)`);
  assert.ok(stats.counters.merged > 0, 'counter bumps for the same event were merged');
});

test('founders do not track attendance but keep leave', async () => {
  const { founder, hr, lead, as } = await company();
  const c = await as(founder)('POST', '/attendance/check-in', { mode: 'office' });
  assert.strictEqual(c.status, 400);
  assert.strictEqual(c.body.exempt, true);
  const today = (await as(founder)('GET', '/attendance/today')).body;
  assert.strictEqual(today.me.exempt, true);
  assert.ok(['present', 'leave'].includes(today.me.status));
  assert.ok(!today.board.some((o) => o.user.role === 'founder'), 'founders are not on the board');
  const month = (await as(hr)('GET', '/attendance/month')).body;
  assert.ok(!month.people.some((p) => p.user.role === 'founder'), 'nor in the month grid');
  assert.ok(month.people.some((p) => p.user.name === 'Anil'));
  assert.strictEqual((await as(hr)('PUT', `/attendance/${founder.user._id}/2026-11-02`, { status: 'absent' })).status, 400);
  // Leave works for founders as before.
  let d = new Date(Date.now() + 14 * 86400000);
  while (d.getUTCDay() !== 2) d = new Date(d.getTime() + 86400000);
  const day = d.toISOString().slice(0, 10);
  const lv = await as(founder)('POST', '/leave', { type: 'casual', from: day, to: day, reason: 'Family' });
  assert.strictEqual(lv.status, 201, JSON.stringify(lv.body));
  // Leads still check in.
  assert.strictEqual((await as(lead)('POST', '/attendance/check-in', { mode: 'office' })).status, 201);
});

test('delete people: founder/HR only, confirmed by name, history stays, email can be reused', async () => {
  const { hub, founder, hr, lead, site, as, project } = await company();
  await as(lead)('PATCH', `/projects/${project._id}`, { team: [{ userId: site.user._id, role: 'Site engineer' }] });
  const ev = (await as(site)('POST', `/projects/${project._id}/events`, { type: 'repair', title: 'Replace gripper finger' })).body.event;

  assert.strictEqual((await as(lead)('DELETE', `/users/${site.user._id}`, { confirm: 'Ravi' })).status, 403, 'leads cannot delete people');
  assert.strictEqual((await as(hr)('DELETE', `/users/${site.user._id}`, { confirm: 'Rav' })).status, 400, 'the name must match');
  assert.strictEqual((await as(hr)('DELETE', `/users/${hr.user._id}`, { confirm: 'Meena' })).status, 400, 'not yourself');
  const del = await as(hr)('DELETE', `/users/${site.user._id}`, { confirm: 'ravi' });
  assert.strictEqual(del.status, 200, JSON.stringify(del.body));

  // Signed out, cannot sign in, gone from every list (also from "show switched-off accounts").
  assert.strictEqual((await as(site)('GET', '/auth/me')).status, 401);
  assert.strictEqual((await hub.call('POST', '/auth/login', { email: 'ravi@nextup.test', password: 'correct-horse-9' })).status, 401);
  const all = (await as(founder)('GET', '/users?all=true')).body.users;
  assert.ok(!all.some((u) => u._id === site.user._id));
  const gone = (await as(founder)('GET', '/users?deleted=true')).body.users;
  assert.deepStrictEqual(gone.map((u) => [u.name, u.formerEmail, u.deletedBy]), [['Ravi', 'ravi@nextup.test', 'Meena']]);
  assert.strictEqual((await as(lead)('GET', '/users?deleted=true')).status, 403);
  // Off the project team, with a line in its history; the event they raised keeps their name.
  const p = (await as(lead)('GET', `/projects/${project._id}`)).body.project;
  assert.strictEqual(p.team.length, 0);
  assert.match(p.history.at(-1).text, /Ravi \(account deleted\)/);
  assert.strictEqual((await as(lead)('GET', `/project-events/${ev._id}`)).body.event.reporterName, 'Ravi');
  // The email is free for a new account.
  assert.strictEqual((await as(founder)('POST', '/users', { name: 'Ravi K', email: 'ravi@nextup.test', role: 'employee' })).status, 201);
  // The last founder cannot be deleted (only one founder here, and HR cannot delete themselves anyway).
  assert.strictEqual((await as(hr)('DELETE', `/users/${founder.user._id}`, { confirm: 'Dhirendra' })).status, 400);
});

test('intern role: can be added, sees projects and events, cannot manage assets; leads approve their leave', async () => {
  const { founder, lead, intern, as } = await company();
  const me = (await as(intern)('GET', '/auth/me')).body;
  assert.strictEqual(me.user.role, 'intern');
  assert.ok(me.permissions.includes('projects.log'));
  assert.ok(me.permissions.includes('assets.view'));
  assert.ok(!me.permissions.includes('assets.manage'));
  assert.ok(!me.permissions.includes('users.manage'));
  assert.strictEqual((await as(founder)('GET', '/meta')).body.roleLabels.intern, 'Intern');
  assert.strictEqual((await as(founder)('POST', `/users/${intern.user._id}/lead-powers`, { grant: true })).status, 400, 'lead powers are for employees');
  // A lead of the same team decides an intern's leave.
  await as(founder)('PATCH', `/users/${intern.user._id}`, { team: 'Production' });
  let d = new Date(Date.now() + 21 * 86400000);
  while (d.getUTCDay() !== 3) d = new Date(d.getTime() + 86400000);
  const day = d.toISOString().slice(0, 10);
  const lv = (await as(intern)('POST', '/leave', { type: 'casual', from: day, to: day })).body.leave;
  assert.strictEqual((await as(lead)('POST', `/leave/${lv._id}/decision`, { decision: 'approve' })).status, 200);
});

test('QR labels hold the project, client and assembly, and a scanned label still finds the tag', async () => {
  const { lead, as, project } = await company();
  const asm = await as(lead)('POST', '/assets', { kind: 'assembly', name: 'Main panel', assemblyType: 'Panel', projectId: project._id });
  asm.body.asset = asm.body.assets[0];
  assert.strictEqual(asm.status, 201, JSON.stringify(asm.body));
  const part = await as(lead)('POST', '/assets', { kind: 'unit', name: 'Safety relay', serial: 'SR-77', parentId: asm.body.asset._id });
  part.body.asset = part.body.assets[0];
  assert.strictEqual(part.status, 201, JSON.stringify(part.body));
  const { labelText, parseTag } = require('../src/assets');
  const text = labelText({ ...part.body.asset, inside: ['Main panel'] }, { ref: project.ref, name: 'Weld line', customer: { company: 'Tata Motors' } });
  assert.match(text, new RegExp(`^${part.body.asset.tag}\\n`));
  assert.match(text, /Project: PRJ-\d+ Weld line/);
  assert.match(text, /Client: Tata Motors/);
  assert.match(text, /In: Main panel/);
  assert.strictEqual(parseTag(text).seq, part.body.asset.seq, 'the whole scanned text still finds the tag');
  const pdf = await as(lead)('GET', `/assets/labels.pdf?projectId=${project._id}`);
  assert.strictEqual(pdf.status, 200);
  assert.ok(pdf.headers.get('content-type').includes('pdf'));
  const looked = await as(lead)('GET', `/assets/tag/${encodeURIComponent(text)}`);
  assert.strictEqual(looked.status, 200, JSON.stringify(looked.body));
});
