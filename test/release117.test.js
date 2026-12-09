'use strict';

// Hub 1.17: (1) tickets: the person in charge's temporary powers, tasks split by department and hidden
// from other departments, members move only their own tasks, pings; (2) HR policy: leave rules decided
// by HR (monthly casual leave carried forward until December, medical leave not carried, half days),
// comp off for working on Sundays and holidays; (3) expense reimbursement claims.
const test = require('node:test');
const assert = require('node:assert');
const { startHub, stopAll } = require('./helpers');
const D = require('../src/dates');

test.after(stopAll);
const TZ = 'Asia/Kolkata';
const today = D.todayIn(TZ);
const NEXT = String(Number(today.slice(0, 4)) + 1);
/** The first n working days (Monday to Saturday) of a month. */
const workdays = (month, n) => D.eachDay(`${month}-01`, `${month}-28`).filter((d) => D.weekday(d) !== 0).slice(0, n);
const lastSunday = () => { let d = D.addDays(today, -1); while (D.weekday(d) !== 0) d = D.addDays(d, -1); return d; };

async function company() {
  const hub = await startHub();
  const founder = { token: await hub.founder() };
  const hr = await hub.person(founder.token, { name: 'Meena', email: 'meena@nextup.test', role: 'hr', team: 'People', title: 'HR Manager' });
  const lead = await hub.person(founder.token, { name: 'Anil', email: 'anil@nextup.test', role: 'lead', team: 'Production' });
  const a = await hub.person(founder.token, { name: 'Ravi', email: 'ravi@nextup.test', role: 'employee', team: 'Production' });
  const sw = await hub.person(founder.token, { name: 'Arjun', email: 'arjun@nextup.test', role: 'employee', team: 'Software' });
  const el = await hub.person(founder.token, { name: 'Kiran', email: 'kiran@nextup.test', role: 'employee', team: 'Electrical' });
  const el2 = await hub.person(founder.token, { name: 'Imran', email: 'imran@nextup.test', role: 'employee', team: 'Electrical' });
  const hw = await hub.person(founder.token, { name: 'Sanjay', email: 'sanjay@nextup.test', role: 'employee', team: 'Mechanical' });
  const as = (who) => (method, path, body) => hub.call(method, path, body, { token: who.token });
  for (const p of [founder, hr, lead, a, sw, el, el2, hw]) p.user = p.user || (await as(p)('GET', '/auth/me')).body.user;
  return { hub, founder, hr, lead, a, sw, el, el2, hw, as };
}

// ── Tickets ───────────────────────────────────────────────────
test('tickets: tasks are split by department; members see and move only theirs; the person in charge runs it until it is closed', async () => {
  const { hr, lead, a, sw, el, el2, hw, as } = await company();
  const made = await as(lead)('POST', '/tickets', { type: 'commissioning', title: 'Cell 4 commissioning at Kumar Pharma', subject: { kind: 'general' } });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  const id = made.body.ticket._id;
  // HR puts Ravi in charge with Arjun (Software), Kiran (Electrical) and Sanjay (Mechanical).
  const asg = await as(hr)('POST', `/tickets/${id}/assign`, { ownerId: a.user._id, add: [sw.user._id, { userId: el.user._id, department: 'electrical' }, hw.user._id] });
  assert.strictEqual(asg.status, 200, JSON.stringify(asg.body));
  assert.deepStrictEqual(asg.body.ticket.assignees.map((x) => [x.name, x.department]), [['Arjun', 'Software'], ['Kiran', 'Electrical'], ['Sanjay', 'Mechanical']]);
  const meta = (await as(a)('GET', '/tickets/meta')).body;
  assert.ok(meta.departments.includes('Software') && meta.departments.includes('Hardware'));

  // Ravi (in charge) builds the team further and the task list, per department.
  assert.strictEqual((await as(a)('POST', `/tickets/${id}/assign`, { add: [{ userId: el2.user._id, department: 'Electrical' }] })).status, 200);
  assert.strictEqual((await as(sw)('POST', `/tickets/${id}/assign`, { add: [a.user._id] })).status, 403, 'members do not build the team');
  const tSw = (await as(a)('POST', `/tickets/${id}/tasks`, { text: 'Load the PLC program v2.3', assigneeId: sw.user._id })).body.task;
  assert.strictEqual(tSw.department, 'Software', 'the department of whoever it is given to');
  const tEl = (await as(a)('POST', `/tickets/${id}/tasks`, { text: 'Wire the safety relay', assigneeId: el.user._id })).body.task;
  const tElOpen = (await as(a)('POST', `/tickets/${id}/tasks`, { text: 'Label the panel', department: 'Electrical' })).body.task;
  const tHw = (await as(a)('POST', `/tickets/${id}/tasks`, { text: 'Mount the gripper', department: 'Mechanical', assigneeId: hw.user._id })).body.task;
  const tGen = (await as(a)('POST', `/tickets/${id}/tasks`, { text: 'Customer sign-off' })).body.task;
  assert.ok(tSw && tEl && tElOpen && tHw && tGen);

  // Kiran (Electrical) sees Electrical tasks and the general one; not Software or Mechanical.
  const k = (await as(el)('GET', `/tickets/${id}`)).body;
  assert.deepStrictEqual(k.tasks.map((x) => x.text).sort(), ['Customer sign-off', 'Label the panel', 'Wire the safety relay']);
  assert.strictEqual(k.ticket.hiddenTasks, 2);
  assert.ok(!k.log.some((e) => /PLC|gripper/.test(e.text)), 'the timeline hides other departments');
  assert.deepStrictEqual(k.ticket.myDepartments, ['Electrical']);
  // The person in charge, whoever raised it (Anil) and HR see everything.
  for (const who of [a, lead, hr]) assert.strictEqual((await as(who)('GET', `/tickets/${id}`)).body.tasks.length, 5, who.user.name);
  // Someone not on the ticket sees only the general task.
  const outsider = (await as(el2)('GET', `/tickets/${id}`)).body; // el2 is Electrical on it
  assert.strictEqual(outsider.tasks.length, 3);

  // Members move only their own tasks. Another department's task: not found. A colleague's task: refused.
  assert.strictEqual((await as(el)('PATCH', `/tickets/${id}/tasks/${tSw._id}`, { status: 'done' })).status, 404);
  assert.strictEqual((await as(el2)('PATCH', `/tickets/${id}/tasks/${tEl._id}`, { status: 'in_progress' })).status, 403, 'Kiran\'s task, not Imran\'s');
  assert.strictEqual((await as(el)('PATCH', `/tickets/${id}/tasks/${tEl._id}`, { status: 'in_progress' })).status, 200);
  assert.strictEqual((await as(el)('PATCH', `/tickets/${id}/tasks/${tEl._id}`, { text: 'Rename' })).status, 403);
  assert.strictEqual((await as(el)('PATCH', `/tickets/${id}/tasks/${tGen._id}`, { status: 'done' })).status, 403, 'general task: the runners');
  // An open Electrical task: Imran takes it.
  const took = await as(el2)('PATCH', `/tickets/${id}/tasks/${tElOpen._id}`, { status: 'in_progress' });
  assert.strictEqual(took.status, 200);
  assert.strictEqual(took.body.task.assigneeName, 'Imran');
  // Ticket status: members only ask for approval.
  assert.strictEqual((await as(sw)('PATCH', `/tickets/${id}`, { status: 'resolved' })).status, 403);
  assert.strictEqual((await as(a)('PATCH', `/tickets/${id}`, { status: 'on_hold' })).status, 200, 'the person in charge sets the status');

  // A department-only update reaches only that department (and the runners).
  assert.strictEqual((await as(sw)('POST', `/tickets/${id}/log`, { text: 'Relay K3 is the wrong coil voltage', department: 'Electrical' })).status, 403);
  assert.strictEqual((await as(el)('POST', `/tickets/${id}/log`, { text: 'K3 coil is 110 V, need 24 V', department: 'Electrical' })).status, 201);
  assert.ok(!(await as(sw)('GET', `/tickets/${id}`)).body.log.some((e) => /K3/.test(e.text)));
  assert.ok((await as(el2)('GET', `/tickets/${id}`)).body.log.some((e) => /K3/.test(e.text)));
  assert.ok((await as(a)('GET', `/tickets/${id}`)).body.log.some((e) => /K3/.test(e.text)));
  // (1.18) A photo on an Electrical-only update: Electrical and the person in charge open it; Software does not.
  const JPEG = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
  const pic = (await as(el)('POST', `/tickets/${id}/photos`, { name: 'k3.jpg', type: 'image/jpeg', data: JPEG, width: 1, height: 1 })).body.photo;
  assert.strictEqual((await as(el)('POST', `/tickets/${id}/log`, { text: 'Photo of K3', department: 'Electrical', photoIds: [pic.id] })).status, 201);
  const photoAs = async (who) => (await as(who)('GET', `/ticket-photos/${pic.id}`)).status;
  assert.strictEqual(await photoAs(el2), 200);
  assert.strictEqual(await photoAs(a), 200);
  assert.strictEqual(await photoAs(sw), 404, 'another department cannot open the photo by its link');
  // The ticket list hides another department's last update too.
  const row = (await as(sw)('GET', '/tickets?scope=mine')).body.tickets.find((t) => t._id === id);
  assert.ok(!/K3/.test(row.lastLog.text));

  // Pings: the person in charge asks a department for a status update.
  assert.strictEqual((await as(sw)('POST', `/tickets/${id}/ping`, { department: 'Electrical' })).status, 403);
  const ping = await as(a)('POST', `/tickets/${id}/ping`, { department: 'Electrical', text: 'Customer visit tomorrow 10:00' });
  assert.strictEqual(ping.status, 200, JSON.stringify(ping.body));
  assert.deepStrictEqual(ping.body.names.sort(), ['Imran', 'Kiran']);
  const inbox = (await as(el)('GET', '/notifications/inbox')).body.items[0];
  assert.strictEqual(inbox.reason, 'ping');
  assert.match(inbox.body, /status update on “Wire the safety relay” \(in progress\).*Customer visit/);
  assert.strictEqual((await as(a)('POST', `/tickets/${id}/ping`, { department: 'Electrical' })).status, 400, 'not twice in two minutes');
  assert.strictEqual((await as(a)('POST', `/tickets/${id}/ping`, { taskIds: [tSw._id] })).body.names[0], 'Arjun');
  assert.ok(!(await as(sw)('GET', `/tickets/${id}`)).body.log.some((e) => e.kind === 'ping' && /Kiran/.test(e.text)), 'the Electrical ping is Electrical only');

  // The person in charge's powers end when the ticket is closed.
  assert.strictEqual((await as(a)('PATCH', `/tickets/${id}`, { status: 'closed' })).status, 200);
  assert.strictEqual((await as(a)('POST', `/tickets/${id}/tasks`, { text: 'One more' })).status, 403);
  assert.strictEqual((await as(a)('PATCH', `/tickets/${id}`, { status: 'in_progress' })).status, 403, 'reopening is for managers');
  assert.strictEqual((await as(lead)('PATCH', `/tickets/${id}`, { status: 'in_progress' })).status, 200);
});

// ── HR policy ─────────────────────────────────────────────────
test('HR policy: everyone reads it, only HR changes it, every version is kept', async () => {
  const { hr, a, founder, as } = await company();
  const p = (await as(a)('GET', '/hr/policy')).body;
  assert.strictEqual(p.canEdit, false);
  const cl = p.policy.leaveTypes.find((t) => t.key === 'casual');
  const ml = p.policy.leaveTypes.find((t) => t.key === 'sick');
  assert.deepStrictEqual([cl.mode, cl.perMonth, ml.mode, ml.perMonth, ml.label, ml.halfDay], ['monthly_carry', 1, 'monthly', 1, 'Medical leave', true]);
  assert.strictEqual(p.policy.leaveTypes.find((t) => t.key === 'comp_off').mode, 'earned');
  assert.strictEqual((await as(a)('PUT', '/hr/policy', { notes: 'x' })).status, 403);
  assert.strictEqual((await as(hr)('PUT', '/hr/policy', { leaveTypes: [{ key: 'casual', label: 'Casual leave', mode: 'monthly' }] })).status, 400, 'days a month needed');
  assert.strictEqual((await as(hr)('PUT', '/hr/policy', { workDays: [] })).status, 400);
  const types = p.policy.leaveTypes.map((t) => (t.key === 'casual' ? { ...t, perMonth: 1.5 } : t));
  types.push({ label: 'Marriage leave', mode: 'yearly', perYear: 5, halfDay: false });
  const put = await as(hr)('PUT', '/hr/policy', { leaveTypes: types, reimbursement: { bikeRatePerKm: 3.5, categories: ['Travel', 'Food'] } });
  assert.strictEqual(put.status, 200, JSON.stringify(put.body));
  assert.strictEqual(put.body.policy.leaveTypes.find((t) => t.key === 'marriage_leave').perYear, 5);
  assert.strictEqual(put.body.policy.reimbursement.bikeRatePerKm, 3.5);
  assert.strictEqual(put.body.policy.updatedBy, 'Meena');
  // Built-in types cannot be removed (old requests need them), only switched off.
  const fewer = await as(founder)('PUT', '/hr/policy', { leaveTypes: types.filter((t) => t.key !== 'earned') });
  assert.ok(fewer.body.policy.leaveTypes.some((t) => t.key === 'earned' && t.active === false));
  const hist = (await as(hr)('GET', '/hr/policy/history')).body.history;
  assert.strictEqual(hist.length, 2);
  assert.strictEqual(hist[1].version, 0);
  assert.strictEqual((await as(a)('GET', '/hr/policy/history')).status, 403);
  // New types can be asked for.
  const lv = (await as(a)('GET', '/leave')).body;
  assert.ok(lv.types.includes('marriage_leave'));
});

test('leave: casual leave builds up every month and carries forward; medical leave does not; two half days of medical leave', async () => {
  const { a, sw, hr, as } = await company();
  const mar = workdays(`${NEXT}-03`, 5);
  const jan = workdays(`${NEXT}-01`, 2);
  const apr = workdays(`${NEXT}-04`, 3);
  // Casual: 1 a month, carried forward: by March, 3 days have built up.
  const three = await as(a)('POST', '/leave', { type: 'casual', from: mar[0], to: mar[2], reason: 'Wedding' });
  assert.strictEqual(three.status, 201, JSON.stringify(three.body));
  assert.strictEqual(three.body.leave.days, 3);
  const fourth = await as(a)('POST', '/leave', { type: 'casual', from: mar[3], to: mar[3] });
  assert.strictEqual(fourth.status, 400);
  assert.match(fourth.body.error, /Only 0 days of casual leave available by March/);
  // A January day would leave March short: refused too.
  assert.strictEqual((await as(a)('POST', '/leave', { type: 'casual', from: jan[0], to: jan[0] })).status, 400);
  // April has its own day.
  assert.strictEqual((await as(a)('POST', '/leave', { type: 'casual', from: apr[0], to: apr[0] })).status, 201);

  // Medical: 1 a month, not carried forward.
  assert.strictEqual((await as(sw)('POST', '/leave', { type: 'sick', from: jan[0], to: jan[1] })).status, 400, 'two medical days in one month');
  assert.strictEqual((await as(sw)('POST', '/leave', { type: 'sick', from: jan[0], to: jan[0] })).status, 201);
  assert.strictEqual((await as(sw)('POST', '/leave', { type: 'sick', from: jan[1], to: jan[1] })).status, 400, 'the month is used');
  // Unused January medical leave does not carry: still only 1 day in March.
  assert.strictEqual((await as(sw)('POST', '/leave', { type: 'sick', from: mar[0], to: mar[1] })).status, 400);
  // Two half days (morning and afternoon, or two different days) make the month's one day.
  const h1 = await as(sw)('POST', '/leave', { type: 'sick', from: mar[0], to: mar[0], halfDay: true, halfOf: 'first' });
  assert.strictEqual(h1.status, 201, JSON.stringify(h1.body));
  assert.strictEqual(h1.body.leave.days, 0.5);
  assert.strictEqual((await as(sw)('POST', '/leave', { type: 'sick', from: mar[0], to: mar[0], halfDay: true, halfOf: 'second' })).status, 201, 'the other half of the same day');
  assert.strictEqual((await as(sw)('POST', '/leave', { type: 'sick', from: mar[2], to: mar[2], halfDay: true })).status, 400, 'a third half day');
  assert.strictEqual((await as(sw)('POST', '/leave', { type: 'casual', from: mar[0], to: mar[0], halfDay: true, halfOf: 'first' })).status, 409, 'that half is taken');

  // Half days only where the policy allows them.
  const p = (await as(hr)('GET', '/hr/policy')).body.policy;
  await as(hr)('PUT', '/hr/policy', { leaveTypes: p.leaveTypes.map((t) => (t.key === 'casual' ? { ...t, halfDay: false } : t)) });
  const half = await as(sw)('POST', '/leave', { type: 'casual', from: apr[1], to: apr[1], halfDay: true });
  assert.strictEqual(half.status, 400);
  assert.match(half.body.error, /cannot be taken as half a day/);

  // The balance: per type, with the rules.
  const bal = (await as(sw)('GET', `/leave/balance?year=${NEXT}`)).body.balance;
  assert.strictEqual(bal.casual.mode, 'monthly_carry');
  assert.strictEqual(bal.sick.perMonth, 1);
  assert.ok('comp_off' in bal);
});

test('comp off: working on a Sunday or a holiday earns it; HR can add or remove one; it is used like leave', async () => {
  const { a, hr, lead, as } = await company();
  const sun = lastSunday();
  // HR records Ravi worked last Sunday (a check-in on a Sunday does the same by itself).
  const put = await as(hr)('PUT', `/attendance/${a.user._id}/${sun}`, { status: 'present', checkIn: '10:00', checkOut: '17:00' });
  assert.strictEqual(put.status, 200, JSON.stringify(put.body));
  let co = (await as(a)('GET', '/leave/comp-offs')).body;
  assert.strictEqual(co.balance.left, 1);
  assert.match(co.compOffs[0].reason, /Sunday/);
  // A half day on a holiday earns half.
  const hol = workdays(today.slice(0, 7), 1)[0] < today ? workdays(today.slice(0, 7), 1)[0] : D.addDays(sun, -6);
  await as(hr)('POST', '/holidays', { date: hol, name: 'Founders Day', kind: 'festival' });
  await as(hr)('PUT', `/attendance/${a.user._id}/${hol}`, { status: 'half_day', checkIn: '10:00', checkOut: '13:00' });
  co = (await as(a)('GET', '/leave/comp-offs')).body;
  assert.strictEqual(co.balance.left, 1.5);
  // A normal working day earns nothing.
  const wd = D.weekday(D.addDays(sun, -1)) !== 0 ? D.addDays(sun, -1) : D.addDays(sun, -2);
  if (wd !== hol) await as(hr)('PUT', `/attendance/${a.user._id}/${wd}`, { status: 'present', checkIn: '09:30', checkOut: '18:00' });
  assert.strictEqual((await as(a)('GET', '/leave/comp-offs')).body.balance.left, 1.5);
  // Used as leave; more than earned is refused.
  const day = workdays(`${NEXT}-02`, 2);
  assert.strictEqual((await as(a)('POST', '/leave', { type: 'comp_off', from: day[0], to: day[1] })).status, 400);
  const one = await as(a)('POST', '/leave', { type: 'comp_off', from: day[0], to: day[0] });
  assert.strictEqual(one.status, 201, JSON.stringify(one.body));
  assert.strictEqual((await as(a)('GET', '/leave/comp-offs')).body.balance.left, 0.5);
  // HR clears the Sunday (marked by mistake): the automatic credit goes.
  await as(hr)('PUT', `/attendance/${a.user._id}/${sun}`, { clear: true });
  assert.strictEqual((await as(a)('GET', '/leave/comp-offs')).body.balance.earned, 0.5);
  // HR adds one by hand; others cannot.
  assert.strictEqual((await as(lead)('POST', '/leave/comp-offs', { userId: a.user._id, date: sun, days: 1 })).status, 403);
  assert.strictEqual((await as(hr)('POST', '/leave/comp-offs', { userId: a.user._id, date: sun, days: 1, note: 'Site work at Pune' })).status, 201);
  assert.strictEqual((await as(a)('GET', '/leave/comp-offs')).body.balance.earned, 1.5);
  // Switched off in the policy: no automatic credit.
  const p = (await as(hr)('GET', '/hr/policy')).body.policy;
  await as(hr)('PUT', '/hr/policy', { compOff: { ...p.compOff, enabled: false } });
  const sun2 = D.addDays(sun, -7);
  await as(hr)('PUT', `/attendance/${a.user._id}/${sun2}`, { status: 'present' });
  assert.ok(!(await as(a)('GET', '/leave/comp-offs')).body.compOffs.some((c) => c.date === sun2));
});

// ── Reimbursements ────────────────────────────────────────────
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('reimbursement: draft, send, reject with a reason, fix, approve less, print, pay in parts', async () => {
  const { a, lead, hr, founder, sw, as } = await company();
  const meta = (await as(a)('GET', '/reimbursements/meta')).body;
  assert.strictEqual(meta.me.name, 'Ravi');
  assert.strictEqual(meta.me.reportingManager, 'Anil', 'the lead of the team');
  assert.strictEqual(meta.bikeRatePerKm, 4);
  const d1 = D.addDays(today, -6);
  const d2 = D.addDays(today, -5);

  // A draft, saved and resumed later.
  const draft = await as(a)('POST', '/reimbursements', { purpose: 'Site visit, Kumar Pharma' });
  assert.strictEqual(draft.status, 201);
  const id = draft.body.claim._id;
  assert.strictEqual(draft.body.claim.status, 'draft');
  assert.strictEqual(draft.body.claim.ref, null);
  assert.strictEqual((await as(hr)('GET', `/reimbursements/${id}`)).status, 404, 'drafts are private');
  const saved = await as(a)('PUT', `/reimbursements/${id}`, {
    claimFrom: d1, claimTo: d2,
    expenses: [{ date: d1, description: 'Bus Pune to Nashik', category: 'Travel', amount: 650, billNo: 'MSRTC-1182' }, { date: d2, description: 'Lunch', category: 'Food', amount: '240.50' }, {}],
    bikeTrips: [{ date: d2, from: 'Office', to: 'Bhosari MIDC', purpose: 'Pick up gripper', km: 23.5, rate: 99 }],
    advance: 200,
  });
  assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
  const c0 = saved.body.claim;
  assert.strictEqual(c0.expenses.length, 2, 'empty rows dropped');
  assert.strictEqual(c0.bikeTrips[0].rate, 4, 'the rate is the company\'s, not typed');
  assert.deepStrictEqual(c0.totals, { expenses: 890.5, km: 23.5, bike: 94, advance: 200, net: 784.5 });
  assert.strictEqual((await as(a)('PUT', `/reimbursements/${id}`, { expenses: [{ date: d1, description: 'x', amount: 'abc' }] })).status, 400);

  // Sending checks the form.
  const missing = await as(a)('POST', `/reimbursements/${id}/submit`);
  assert.strictEqual(missing.status, 400);
  assert.match(missing.body.error, /declaration/);
  await as(a)('PUT', `/reimbursements/${id}`, { declaration: true, documents: [{ key: 'bills', attached: true, pages: 2 }, { key: 'tickets', attached: true, pages: 1 }] });
  // A bill photo; a file that is not what it says is refused.
  assert.strictEqual((await as(a)('POST', `/reimbursements/${id}/files`, { name: 'bill.png', type: 'image/png', data: Buffer.from('<script>').toString('base64') })).status, 400);
  const file = await as(a)('POST', `/reimbursements/${id}/files`, { name: 'bill.png', type: 'image/png', data: PNG });
  assert.strictEqual(file.status, 201, JSON.stringify(file.body));
  const sent = await as(a)('POST', `/reimbursements/${id}/submit`);
  assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
  assert.match(sent.body.claim.ref, /^RMB-\d+$/);
  assert.ok(sent.body.claim.submittedAt);
  assert.strictEqual(sent.body.claim.status, 'submitted');
  assert.strictEqual((await as(a)('PUT', `/reimbursements/${id}`, { purpose: 'x' })).status, 409, 'not while HR has it');
  const box = (await as(hr)('GET', '/notifications/inbox')).body.items[0];
  assert.strictEqual(box.kind, 'reimbursement');
  assert.match(box.body, /Ravi sent a claim for Rs\. 784\.50/);
  assert.strictEqual((await as(hr)('GET', '/home')).body.claimsWaiting, 1);

  // Who sees it: Ravi, his lead, HR; not a colleague in another team.
  assert.strictEqual((await as(sw)('GET', `/reimbursements/${id}`)).status, 404);
  assert.strictEqual((await as(sw)('GET', `/reimbursements/${id}/files/${file.body.file.id}`)).status, 404);
  assert.strictEqual((await as(lead)('GET', '/reimbursements?scope=team')).body.claims.length, 1);
  assert.strictEqual((await as(sw)('GET', '/reimbursements?scope=all')).status, 403);
  assert.strictEqual((await as(hr)('GET', '/reimbursements?scope=all')).body.claims.length, 1);
  const img = await as(hr)('GET', `/reimbursements/${id}/files/${file.body.file.id}`);
  assert.strictEqual(img.status, 200);
  // Not printable before approval (HR may).
  assert.strictEqual((await as(a)('GET', `/reimbursements/${id}/form.pdf`)).status, 403);
  assert.strictEqual((await as(lead)('POST', `/reimbursements/${id}/decision`, { decision: 'approve' })).status, 403, 'leads do not decide');

  // HR rejects: a reason is needed and Ravi sees it.
  assert.strictEqual((await as(hr)('POST', `/reimbursements/${id}/decision`, { decision: 'reject' })).status, 400);
  const rej = await as(hr)('POST', `/reimbursements/${id}/decision`, { decision: 'reject', reason: 'Lunch bill missing' });
  assert.strictEqual(rej.body.claim.status, 'rejected');
  assert.match((await as(a)('GET', '/notifications/inbox')).body.items[0].body, /Lunch bill missing/);
  // Ravi reopens, fixes it, sends again: same ref.
  assert.strictEqual((await as(a)('POST', `/reimbursements/${id}/reopen`)).body.claim.status, 'draft');
  await as(a)('PUT', `/reimbursements/${id}`, { declaration: true, expenses: [{ date: d1, description: 'Bus Pune to Nashik', category: 'Travel', amount: 650, billNo: 'MSRTC-1182' }, { date: d2, description: 'Lunch', category: 'Food', amount: 240.5, billNo: 'H-77' }] });
  const again = await as(a)('POST', `/reimbursements/${id}/submit`);
  assert.strictEqual(again.body.claim.ref, sent.body.claim.ref);
  assert.strictEqual(again.body.claim.submitCount, 2);

  // HR approves less than claimed: needs a reason.
  assert.strictEqual((await as(hr)('POST', `/reimbursements/${id}/decision`, { decision: 'approve', approvedAmount: 700 })).status, 400);
  assert.strictEqual((await as(hr)('POST', `/reimbursements/${id}/decision`, { decision: 'approve', approvedAmount: 900 })).status, 400, 'not more than claimed');
  const ok = await as(hr)('POST', `/reimbursements/${id}/decision`, { decision: 'approve', approvedAmount: 744.5, paymentMode: 'bank', reason: 'Lunch limit is Rs. 200' });
  assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
  assert.strictEqual(ok.body.claim.approvedAmount, 744.5);
  assert.strictEqual(ok.body.claim.due, 744.5);

  // Printable now, by Ravi and his lead; a PDF of the form.
  for (const who of [a, lead, hr]) {
    const pdf = await as(who)('GET', `/reimbursements/${id}/form.pdf`);
    assert.strictEqual(pdf.status, 200, who.user?.name);
    assert.match(pdf.headers.get('content-type'), /application\/pdf/);
    assert.match(String(pdf.body).slice(0, 5), /%PDF/);
  }

  // Paid in two parts.
  assert.strictEqual((await as(hr)('POST', `/reimbursements/${id}/payments`, { amount: 800 })).status, 400, 'more than due');
  const p1 = await as(hr)('POST', `/reimbursements/${id}/payments`, { amount: 500, mode: 'bank', reference: 'UTR 4411' });
  assert.strictEqual(p1.body.claim.status, 'partly_paid');
  assert.strictEqual(p1.body.claim.reimbursed, 500);
  assert.strictEqual(p1.body.claim.due, 244.5);
  const p2 = await as(hr)('POST', `/reimbursements/${id}/payments`, { amount: 244.5, mode: 'cash' });
  assert.strictEqual(p2.body.claim.status, 'paid');
  assert.strictEqual(p2.body.claim.due, 0);
  // Undo a payment entered by mistake.
  const undo = await as(hr)('DELETE', `/reimbursements/${id}/payments/${p2.body.claim.payments[1].id}`);
  assert.strictEqual(undo.body.claim.status, 'partly_paid');
  const sum = (await as(hr)('GET', '/reimbursements/summary')).body.summary;
  assert.deepStrictEqual([sum.claimed, sum.approved, sum.reimbursed, sum.due], [784.5, 744.5, 500, 244.5]);
  const hist = (await as(a)('GET', `/reimbursements/${id}`)).body.claim.history.map((h) => h.action);
  assert.deepStrictEqual(hist, ['created', 'submitted', 'rejected', 'reopened', 'submitted', 'approved', 'paid', 'paid', 'payment_removed']);

  // Nobody decides their own claim: HR's own goes to a founder.
  const mine = (await as(hr)('POST', '/reimbursements', { purpose: 'Training', claimFrom: d1, claimTo: d1, declaration: true, expenses: [{ date: d1, description: 'Course fee', amount: 1000, category: 'Other' }] })).body.claim;
  await as(hr)('PUT', `/reimbursements/${mine._id}`, { employee: { ...mine.employee, department: 'People' } });
  assert.strictEqual((await as(hr)('POST', `/reimbursements/${mine._id}/submit`)).status, 200);
  assert.strictEqual((await as(hr)('POST', `/reimbursements/${mine._id}/decision`, { decision: 'approve' })).status, 403);
  assert.strictEqual((await as(founder)('POST', `/reimbursements/${mine._id}/decision`, { decision: 'approve' })).status, 200);
  // A draft never sent can be deleted; a sent one cannot.
  const junk = (await as(a)('POST', '/reimbursements', {})).body.claim;
  assert.strictEqual((await as(a)('DELETE', `/reimbursements/${junk._id}`)).status, 200);
  assert.strictEqual((await as(a)('DELETE', `/reimbursements/${id}`)).status, 403);
});
