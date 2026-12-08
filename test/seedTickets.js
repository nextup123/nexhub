'use strict';

// Sample tickets for the in-memory hub (SEED=1), made through the API like a real day: a robot problem in
// production, site work on projects, a conveyor, a general request, task lists, and a bug given to someone.
// SEED_PHOTOS=<folder> with site1.jpg, site1-t.jpg, … adds photos to the updates.
const fs = require('fs');
const path = require('path');

async function seedTickets(base, photoDir = process.env.SEED_PHOTOS, password = 'nextup-demo') {
  const tokens = {};
  const as = async (h) => {
    if (!tokens[h]) {
      const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.77.0.${Object.keys(tokens).length + 1}` }, body: JSON.stringify({ email: `${h}@nextup.demo`, password }) });
      tokens[h] = (await r.json()).token;
    }
    return async (method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${tokens[h]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const data = await r.json();
      if (!r.ok) throw new Error(`${method} ${p}: ${data.error}`);
      return data;
    };
  };
  const anil = await as('anil');
  const users = (await anil('GET', '/users')).users;
  const id = (h) => users.find((u) => u.email.startsWith(`${h}@`))._id;
  const projects = (await anil('GET', '/projects')).projects;
  const weld = projects.find((p) => /welding/i.test(p.name));
  const cnc = projects.find((p) => /CNC machine/i.test(p.name)) || projects[1];
  const units = (await anil('GET', '/units')).units;
  const blocked = units.find((u) => (u.stages || []).some((s) => s.state === 'blocked')) || units[0];
  const photo = async (who, tId, n) => {
    if (!photoDir || !fs.existsSync(path.join(photoDir, `site${n}.jpg`))) return null;
    const data = fs.readFileSync(path.join(photoDir, `site${n}.jpg`)).toString('base64');
    const thumb = fs.readFileSync(path.join(photoDir, `site${n}-t.jpg`)).toString('base64');
    return (await who('POST', `/tickets/${tId}/photos`, { name: `site-${n}.jpg`, type: 'image/jpeg', data, thumb, width: 720, height: 406 })).photo.id;
  };

  const ravi = await as('ravi'); const sanjay = await as('sanjay'); const sara = await as('sara'); const arjun = await as('arjun');
  const tanvi = await as('tanvi'); const meena = await as('meena'); const imran = await as('imran'); const pooja = await as('pooja');

  // 1. A robot in production: Imran finds a problem, Meena (HR) puts Anil in charge with a team, tasks move along.
  const t1 = (await imran('POST', '/tickets', { type: 'production', title: 'J3 gearbox noisy during burn-in', priority: 'high', subject: { kind: 'robot', id: blocked._id }, description: 'Grinding noise from J3 above 60% speed. Stopped the burn-in at 2 h 10 min.' })).ticket;
  const p0 = await photo(imran, t1._id, 4);
  if (p0) await imran('POST', `/tickets/${t1._id}/log`, { text: 'J3 housing, noise is from here', photoIds: [p0] });
  await meena('POST', `/tickets/${t1._id}/assign`, { ownerId: id('anil'), add: [id('ravi'), id('sanjay'), id('pooja')], note: 'Anil leads; the robot must ship next week' });
  const tasks = (await anil('POST', `/tickets/${t1._id}/tasks`, { texts: ['Open J3 and inspect the gears'], assigneeId: id('ravi') })).tasks;
  const t2s = (await anil('POST', `/tickets/${t1._id}/tasks`, { texts: ['Order a replacement gearbox'], assigneeId: id('sara') })).tasks;
  const t3s = (await anil('POST', `/tickets/${t1._id}/tasks`, { texts: ['Check the J3 drive current log'], assigneeId: id('pooja') })).tasks;
  const t4s = (await anil('POST', `/tickets/${t1._id}/tasks`, { texts: ['Re-run burn-in for 8 hours'], assigneeId: id('sanjay') })).tasks;
  await ravi('PATCH', `/tickets/${t1._id}/tasks/${tasks[0]._id}`, { status: 'in_progress' });
  await ravi('PATCH', `/tickets/${t1._id}/tasks/${tasks[0]._id}`, { status: 'waiting_approval', note: 'Two teeth chipped on the second stage' });
  await anil('PATCH', `/tickets/${t1._id}/tasks/${tasks[0]._id}`, { status: 'done' });
  await sara('PATCH', `/tickets/${t1._id}/tasks/${t2s[0]._id}`, { status: 'on_hold', note: 'Supplier confirms dispatch Thursday' });
  await pooja('PATCH', `/tickets/${t1._id}/tasks/${t3s[0]._id}`, { status: 'waiting_approval', note: 'Current peaks at 7.8 A, normal is 5 A' });
  void t4s;
  await ravi('POST', `/tickets/${t1._id}/log`, { text: 'Gear set photos are in the folder. Bearing looks fine, only the gears.', tagUserIds: [id('sara')] });

  // 2. A damaged sensor at the welding cell: raised by Ravi, tagged Purchase.
  if (weld) {
    const e1 = (await ravi('POST', `/projects/${weld._id}/tickets`, { type: 'problem', title: 'Proximity sensor on fixture 2 damaged', priority: 'high', description: 'Spatter hit the sensor housing on fixture 2. The cell stops at step 14 (part present not seen).' })).ticket;
    const p1 = await photo(ravi, e1._id, 1);
    await ravi('POST', `/tickets/${e1._id}/log`, { text: 'This is the sensor we need: IFM IG5594 (M18, PNP). Please send 2, one spare.', photoIds: [p1].filter(Boolean), tagUserIds: [id('sara')], tagTeams: ['Purchase'] });
    await anil('POST', `/tickets/${e1._id}/assign`, { ownerId: id('ravi'), add: [id('sara')] });
    await sara('POST', `/tickets/${e1._id}/log`, { text: 'Ordered 2 from Kaushik Automation, should reach site by Saturday.' });
    await anil('PATCH', `/tickets/${e1._id}`, { status: 'on_hold', note: 'Waiting for the sensors to arrive' });
    // 3. Initial commissioning with a team and a task list.
    const e2 = (await anil('POST', `/projects/${weld._id}/tickets`, { type: 'commissioning', title: 'Initial commissioning, welding cell 1', ownerId: id('anil'), assigneeIds: [id('ravi'), id('sanjay'), id('arjun')], dueDate: new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 10) })).ticket;
    const ct = (await anil('POST', `/tickets/${e2._id}/tasks`, { texts: ['Grout and level the robot base', 'Mount fence and light curtain', 'Teach bracket A program', 'Teach bracket B program', 'Customer sign-off'] })).tasks;
    await anil('PATCH', `/tickets/${e2._id}/tasks/${ct[0]._id}`, { status: 'done' });
    await anil('PATCH', `/tickets/${e2._id}/tasks/${ct[1]._id}`, { status: 'done' });
    // 1.17: members move only the tasks given to them (or open tasks of their department).
    for (const k of [ct[2], ct[3]]) await anil('PATCH', `/tickets/${e2._id}/tasks/${k._id}`, { assigneeId: id('arjun') });
    await arjun('PATCH', `/tickets/${e2._id}/tasks/${ct[2]._id}`, { status: 'done' });
    await arjun('PATCH', `/tickets/${e2._id}/tasks/${ct[3]._id}`, { status: 'in_progress' });
    const p2 = await photo(sanjay, e2._id, 2);
    await sanjay('POST', `/tickets/${e2._id}/log`, { text: 'Robot base grouted and levelled. Fence and light curtain mounted.', photoIds: [p2].filter(Boolean) });
    await arjun('POST', `/tickets/${e2._id}/log`, { text: 'Welding program taught for bracket A, 42 s cycle. Bracket B tomorrow.', tagUserIds: [id('neha')] });
  }
  // 4. A service visit at the CNC cell, done.
  if (cnc) {
    const e3 = (await anil('POST', `/projects/${cnc._id}/tickets`, { type: 'service', title: '6-month preventive maintenance', ownerId: id('ravi') })).ticket;
    await ravi('POST', `/tickets/${e3._id}/log`, { text: 'Greased J4–J6, replaced the gripper pads, checked brake release. All fine.' });
    await ravi('PATCH', `/tickets/${e3._id}`, { status: 'resolved' });
    // 5. Equipment on the project.
    const full = (await anil('GET', `/projects/${cnc._id}`)).project;
    const eq = (full.equipment || [])[0];
    if (eq) await sanjay('POST', '/tickets', { type: 'repair', title: `${eq.name}: belt slipping under load`, subject: { kind: 'equipment', id: eq._id, projectId: cnc._id } });
  }
  // 6. Not about anything in particular, raised by an intern: waits for a manager.
  await tanvi('POST', '/tickets', { type: 'request', title: 'Laptop for the new intern batch', subject: { kind: 'general' }, priority: 'low', description: 'Three interns join on Monday and need laptops with the robot software installed.' });
  await arjun('POST', '/tickets', { type: 'custom', typeLabel: 'Software update', title: 'Update the controllers to v3.5.0', priority: 'low', subject: { kind: 'general' }, tagTeams: ['Software'] });

  // 7. Bug reports given to someone to fix.
  const bugs = (await anil('GET', '/bugs?status=open&limit=10')).bugs;
  if (bugs[0]) {
    await meena('POST', `/bugs/${bugs[0].number}/assign`, { assigneeId: id('arjun'), helperIds: [id('kavya')], note: 'Customer is waiting, please look today' });
    await arjun('PATCH', `/bugs/${bugs[0].number}`, { status: 'in_progress', note: 'Reproduced on 3.5.0' });
    await arjun('POST', `/bugs/${bugs[0].number}/comments`, { text: 'The E-stop reset does not re-enable the jog handler. Fix on the way.' });
  }
  if (bugs[1]) await anil('POST', `/bugs/${bugs[1].number}/assign`, { assigneeId: id('kavya'), note: 'Check after the next release' });
  return { tickets: 7 };
}

module.exports = { seedTickets };
