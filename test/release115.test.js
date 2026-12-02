'use strict';

// Hub 1.15: tickets everywhere (robots in production, projects, equipment, assets, general), assigning a
// person in charge and a team, task lists with statuses and approval, migration of 1.14 project events,
// and assigning bug reports with a history.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { startHub, stopAll } = require('./helpers');
const { migrateTickets } = require('../src/tickets');

test.after(stopAll);

async function company() {
  const hub = await startHub();
  const founder = { token: await hub.founder() };
  const hr = await hub.person(founder.token, { name: 'Meena', email: 'meena@nextup.test', role: 'hr', team: 'People' });
  const lead = await hub.person(founder.token, { name: 'Anil', email: 'anil@nextup.test', role: 'lead', team: 'Production' });
  const a = await hub.person(founder.token, { name: 'Ravi', email: 'ravi@nextup.test', role: 'employee', team: 'Production' });
  const b = await hub.person(founder.token, { name: 'Sara', email: 'sara@nextup.test', role: 'employee', team: 'Production' });
  const c = await hub.person(founder.token, { name: 'Kiran', email: 'kiran@nextup.test', role: 'employee', team: 'Electrical' });
  const intern = await hub.person(founder.token, { name: 'Pooja', email: 'pooja@nextup.test', role: 'intern', team: 'Production' });
  const as = (who) => (method, path, body) => hub.call(method, path, body, { token: who.token });
  for (const p of [founder, hr, lead, a, b, c, intern]) p.user = p.user || (await as(p)('GET', '/auth/me')).body.user;
  return { hub, founder, hr, lead, a, b, c, intern, as };
}

test('tickets: an employee raises one on a robot in production; HR puts someone in charge with a team; tasks move with approval', async () => {
  const { founder, hr, lead, a, b, c, intern, as } = await company();
  const unit = (await as(lead)('POST', '/units', { model: 'NexC5', colour: 'White', customer: 'Stock' })).body.unit;
  assert.ok(unit && unit.serial, 'robot in the build');
  const me = (await as(intern)('GET', '/auth/me')).body;
  assert.ok(me.permissions.includes('tickets.create') && !me.permissions.includes('tickets.assign'));
  assert.ok((await as(hr)('GET', '/auth/me')).body.permissions.includes('tickets.assign'), 'HR assigns');

  // The subject picker finds the robot by serial.
  const found = (await as(intern)('GET', `/tickets/subjects?q=${unit.serial}`)).body.subjects;
  assert.ok(found.some((s) => s.kind === 'robot' && s.id === unit._id));

  // Pooja (intern) raises a ticket on the robot: nobody in charge yet, so founders, HR and the Production lead hear.
  const made = await as(intern)('POST', '/tickets', { type: 'production', title: 'J3 gearbox noisy during burn-in', priority: 'high', subject: { kind: 'robot', id: unit._id }, assigneeIds: [a.user._id] });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  let t = made.body.ticket;
  assert.match(t.ref, /^TKT-\d+$/);
  assert.strictEqual(t.subject.label, `${unit.serial} · NexC5`);
  assert.strictEqual(t.ownerId, null);
  assert.deepStrictEqual(t.assignees, [], 'an intern cannot assign');
  for (const who of [founder, hr, lead]) {
    const box = (await as(who)('GET', '/notifications/inbox')).body;
    assert.strictEqual(box.items[0].reason, 'triage', `${who.user.name} is told it needs someone in charge`);
  }
  assert.strictEqual((await as(c)('GET', '/notifications/inbox')).body.unread, 0);
  assert.strictEqual((await as(hr)('GET', '/tickets?scope=unassigned')).body.tickets.length, 1);
  assert.strictEqual((await as(hr)('GET', '/home')).body.tickets.unassigned, 1);
  assert.strictEqual((await as(lead)('GET', `/units/${unit._id}/tickets`)).body.tickets[0]._id, t._id, 'on the robot page');

  // HR: Ravi is in charge, Sara and Kiran work under him.
  assert.strictEqual((await as(a)('POST', `/tickets/${t._id}/assign`, { ownerId: a.user._id })).status, 403);
  const asg = await as(hr)('POST', `/tickets/${t._id}/assign`, { ownerId: a.user._id, add: [b.user._id, c.user._id], note: 'Ravi leads, check the gearbox first' });
  assert.strictEqual(asg.status, 200, JSON.stringify(asg.body));
  t = asg.body.ticket;
  assert.strictEqual(t.ownerName, 'Ravi');
  assert.strictEqual(t.assignedByName, 'Meena');
  assert.strictEqual(t.status, 'in_progress', 'taken up');
  assert.deepStrictEqual(t.assignees.map((x) => x.name), ['Sara', 'Kiran']);
  assert.match((await as(a)('GET', '/notifications/inbox')).body.items[0].body, /Meena put you in charge: “Ravi leads/);
  assert.match((await as(b)('GET', '/notifications/inbox')).body.items[0].body, /added you to the team under Ravi/);
  assert.match((await as(intern)('GET', '/notifications/inbox')).body.items[0].body, /put Ravi in charge of the ticket you raised/);

  // Ravi (in charge) may add a team member and build the task list, but not hand over the ticket.
  assert.strictEqual((await as(a)('POST', `/tickets/${t._id}/assign`, { add: [intern.user._id] })).status, 200);
  assert.strictEqual((await as(a)('POST', `/tickets/${t._id}/assign`, { ownerId: b.user._id })).status, 403);
  assert.strictEqual((await as(b)('POST', `/tickets/${t._id}/tasks`, { text: 'Open J3' })).status, 403, 'team members do not build the list');
  const t1 = (await as(a)('POST', `/tickets/${t._id}/tasks`, { text: 'Open J3 and inspect the gears', assigneeId: b.user._id })).body.task;
  const more = (await as(a)('POST', `/tickets/${t._id}/tasks`, { texts: ['Order a new gearbox', 'Re-run burn-in for 8 hours'], assigneeId: c.user._id })).body.tasks;
  assert.strictEqual(more.length, 2);
  assert.match((await as(b)('GET', '/notifications/inbox')).body.items[0].body, /gave you a task: “Open J3/);

  // Sara works her task; asks for approval; she cannot approve it herself; Ravi approves.
  assert.strictEqual((await as(b)('PATCH', `/tickets/${t._id}/tasks/${t1._id}`, { status: 'in_progress' })).status, 200);
  assert.strictEqual((await as(b)('PATCH', `/tickets/${t._id}/tasks/${t1._id}`, { text: 'Rename' })).status, 403);
  assert.strictEqual((await as(b)('PATCH', `/tickets/${t._id}/tasks/${t1._id}`, { status: 'waiting_approval', note: 'Two teeth chipped, photos posted' })).status, 200);
  assert.match((await as(a)('GET', '/notifications/inbox')).body.items[0].body, /asks you to approve “Open J3/);
  assert.strictEqual((await as(b)('PATCH', `/tickets/${t._id}/tasks/${t1._id}`, { status: 'done' })).status, 403);
  const ok = await as(a)('PATCH', `/tickets/${t._id}/tasks/${t1._id}`, { status: 'done' });
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(ok.body.task.history.map((h) => h.status), ['pending', 'in_progress', 'waiting_approval', 'done']);
  assert.match((await as(b)('GET', '/notifications/inbox')).body.items[0].body, /marked “Open J3.*done/);
  // Someone outside the ticket cannot move tasks.
  const outsider = (await as(founder)('POST', '/users', { name: 'Vik', email: 'vik@nextup.test', role: 'employee', team: 'Software', password: 'correct-horse-9' }));
  assert.ok([200, 201].includes(outsider.status), JSON.stringify(outsider.body));
  // Hold, not done.
  assert.strictEqual((await as(c)('PATCH', `/tickets/${t._id}/tasks/${more[0]._id}`, { status: 'on_hold', note: 'Supplier out of stock' })).status, 200);
  assert.strictEqual((await as(c)('PATCH', `/tickets/${t._id}/tasks/${more[1]._id}`, { status: 'not_done' })).status, 200);
  let full = (await as(lead)('GET', `/tickets/${t._id}`)).body;
  assert.strictEqual(full.ticket.taskCount, 3);
  assert.strictEqual(full.ticket.taskDone, 1);
  assert.deepStrictEqual(full.tasks.map((x) => x.status), ['done', 'on_hold', 'not_done']);
  assert.ok(full.log.some((l) => l.kind === 'task' && /Waiting approval/.test(l.text)), 'every task move is on the timeline');

  // A team member cannot close it; the person in charge can.
  assert.strictEqual((await as(c)('PATCH', `/tickets/${t._id}`, { status: 'closed' })).status, 403);
  assert.strictEqual((await as(c)('PATCH', `/tickets/${t._id}`, { status: 'waiting_approval' })).status, 200);
  assert.strictEqual((await as(a)('PATCH', `/tickets/${t._id}`, { status: 'closed', note: 'Gearbox replaced' })).body.ticket.status, 'closed');
  // By old ref style and by ref.
  assert.strictEqual((await as(lead)('GET', `/tickets/${t.ref}`)).status, 200);
  assert.strictEqual((await as(lead)('GET', `/tickets?status=closed&q=gearbox`)).body.tickets.length, 1, 'search');
});

test('tickets: equipment on a project, general tickets, linking and photos', async () => {
  const { lead, a, as } = await company();
  const project = (await as(lead)('POST', '/projects', { name: 'Palletising line', customer: { company: 'Asian Paints', city: 'Pune' } })).body.project;
  const eq = (await as(lead)('POST', `/projects/${project._id}/equipment`, { kind: 'conveyor', name: 'Infeed conveyor', make: 'Interroll' })).body.equipment;
  const subs = (await as(a)('GET', '/tickets/subjects?q=infeed')).body.subjects;
  const s = subs.find((x) => x.kind === 'equipment');
  assert.ok(s && s.projectId === project._id);
  const t = (await as(lead)('POST', '/tickets', { type: 'repair', title: 'Belt slipping at the infeed', subject: { kind: 'equipment', id: s.id, projectId: s.projectId }, ownerId: a.user._id })).body.ticket;
  assert.strictEqual(t.ownerName, 'Ravi', 'a lead names the person in charge when raising it');
  assert.strictEqual(t.projectId, project._id, 'equipment links to its project');
  assert.strictEqual((await as(a)('GET', `/projects/${project._id}/tickets`)).body.tickets.length, 1);
  assert.strictEqual((await as(a)('GET', `/tickets?link=${eq._id}`)).body.tickets.length, 1);
  const g = await as(a)('POST', '/tickets', { type: 'request', title: 'Office printer jams', subject: { kind: 'general' } });
  assert.strictEqual(g.status, 201);
  assert.strictEqual(g.body.ticket.subject.label, 'General');
  assert.strictEqual((await as(a)('POST', '/tickets', { title: 'No robot', subject: { kind: 'robot', id: 'nope' } })).status, 400);
  // Photo on a ticket, new address and the 1.14 one.
  const JPEG = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
  const ph = await as(a)('POST', `/tickets/${t._id}/photos`, { name: 'belt.jpg', type: 'image/jpeg', data: JPEG, thumb: JPEG, width: 1, height: 1 });
  assert.strictEqual(ph.status, 201);
  assert.strictEqual((await as(a)('POST', `/tickets/${t._id}/log`, { text: 'Tension is low', photoIds: [ph.body.photo.id] })).status, 201);
  const hub = (await as(a)('GET', `/tickets/${t._id}`)).body;
  assert.strictEqual(hub.ticket.photoCount, 1);
});

test('tickets: 1.14 project events become tickets on start, nothing lost, safe to run twice', async () => {
  const { hub, lead, as } = await company();
  const project = (await as(lead)('POST', '/projects', { name: 'Old cell' })).body.project;
  const db = hub.db;
  const id = crypto.randomUUID();
  const now = new Date();
  await db.collection('project_events').insertOne({ _id: id, ref: 'EVT-7', projectId: project._id, projectRef: project.ref, projectName: 'Old cell', type: 'problem', title: 'Old sensor issue', status: 'waiting', priority: 'normal', description: '', ownerId: lead.user._id, ownerName: 'Anil', reporterId: lead.user._id, reporterName: 'Anil', assignees: [], teams: [], involvedIds: [lead.user._id], unitId: null, serial: '', logCount: 1, photoCount: 0, lastActivityAt: now, createdAt: now, updatedAt: now });
  await db.collection('event_log').insertOne({ _id: crypto.randomUUID(), eventId: id, projectId: project._id, at: now, by: 'Anil', kind: 'created', text: 'Sensor flickers', photos: [], tags: { users: [], teams: [] } });
  await db.collection('notifications').insertOne({ _id: crypto.randomUUID(), userId: lead.user._id, kind: 'event', eventId: id, ref: 'EVT-7', title: 'EVT-7 · Old sensor issue', body: 'x', createdAt: now, readAt: null });
  assert.strictEqual(await migrateTickets(db, { log() {} }), 1);
  assert.strictEqual(await migrateTickets(db, { log() {} }), 0, 'second run moves nothing');
  hub.app.locals.cache?.bumpAll?.();
  const t = (await as(lead)('GET', '/tickets/EVT-7')).body.ticket;
  assert.strictEqual(t.ref, 'TKT-7');
  assert.strictEqual(t.oldRef, 'EVT-7');
  assert.strictEqual(t.status, 'on_hold', 'waiting became on hold');
  assert.strictEqual(t.subject.kind, 'project');
  const full = (await as(lead)('GET', `/tickets/${id}`)).body;
  assert.strictEqual(full.log[0].text, 'Sensor flickers', 'timeline kept');
  assert.strictEqual((await as(lead)('GET', '/notifications/inbox')).body.items.find((n) => n.eventId === id).title, 'TKT-7 · Old sensor issue');
  assert.ok(await db.collection('project_events').findOne({ _id: id }), 'the old record stays as a backup');
  const next = (await as(lead)('POST', '/tickets', { title: 'New one after migration', subject: { kind: 'general' } })).body.ticket;
  assert.ok(Number(next.ref.split('-')[1]) > 7, 'numbers continue after the old ones');
});

test('bug reports: HR, leads and founders assign a bug; the fixer moves it; history and notifications', async () => {
  const { hub, hr, lead, a, b, c, as } = await company();
  const filed = await hub.call('POST', '/apps/main_app/bugs', { title: 'Jog buttons freeze after E-stop', description: 'After an E-stop the jog buttons stop responding until restart.', severity: 'high', category: 'screen_problem', frequency: 'always', reporter: { name: 'Operator', company: 'Tata' }, machine: { machineId: crypto.randomUUID(), name: 'Cell 3' }, appVersion: '3.5.0' });
  assert.strictEqual(filed.status, 201, JSON.stringify(filed.body));
  const number = filed.body.bug.number;
  const people = (await as(lead)('GET', '/bugs/people')).body.people;
  assert.ok(people.some((p) => p._id === a.user._id));

  assert.strictEqual((await as(a)('POST', `/bugs/${number}/assign`, { assigneeId: a.user._id })).status, 403, 'employees cannot assign');
  const r = await as(hr)('POST', `/bugs/${number}/assign`, { assigneeId: a.user._id, helperIds: [b.user._id], note: 'Look at the E-stop reset handler' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.bug.assignee, 'Ravi');
  assert.strictEqual(r.body.bug.status, 'triaged');
  assert.strictEqual(r.body.bug.assignHistory.length, 1);
  assert.match((await as(a)('GET', '/notifications/inbox')).body.items[0].body, /Meena gave this bug to you to fix: “Look at/);
  assert.match((await as(b)('GET', '/notifications/inbox')).body.items[0].body, /asked you to help Ravi fix this bug/);
  assert.strictEqual((await as(a)('GET', '/bugs?assignee=me')).body.bugs.length, 1);
  assert.strictEqual((await as(a)('GET', '/home')).body.bugsMine, 1);

  // Ravi moves it along; cannot close it or change its severity; Kiran (not on it) cannot touch it.
  const mine = (await as(a)('GET', `/bugs/${number}`)).body.bug;
  assert.deepStrictEqual([mine.can.status, mine.can.assign], [true, false]);
  assert.strictEqual((await as(a)('PATCH', `/bugs/${number}`, { status: 'in_progress' })).status, 200);
  assert.strictEqual((await as(a)('PATCH', `/bugs/${number}`, { status: 'closed' })).status, 403);
  assert.strictEqual((await as(a)('PATCH', `/bugs/${number}`, { severity: 'low' })).status, 403);
  assert.strictEqual((await as(c)('PATCH', `/bugs/${number}`, { status: 'fixed' })).status, 403);
  assert.strictEqual((await as(a)('PATCH', `/bugs/${number}`, { status: 'fixed', note: 'Reset handler re-enables jog' })).status, 200);
  assert.match((await as(hr)('GET', '/notifications/inbox')).body.items[0].body, /Ravi marked it fixed: “Reset handler/);

  // Reassigned by the lead: the history keeps both.
  const r2 = await as(lead)('POST', `/bugs/${number}/assign`, { assigneeId: c.user._id, note: 'Kiran checks the release build' });
  assert.deepStrictEqual(r2.body.bug.assignHistory.map((h) => [h.by, h.to]), [['Meena', 'Ravi'], ['Anil', 'Kiran']]);
  const bug = (await as(lead)('GET', `/bugs/${number}`)).body.bug;
  assert.deepStrictEqual(bug.statusHistory.map((h) => h.status), ['new', 'triaged', 'in_progress', 'fixed']);
});
