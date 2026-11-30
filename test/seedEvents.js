'use strict';

// Sample project events for the in-memory hub (SEED=1), made through the API like a real day at a site.
// SEED_PHOTOS=<folder> with site1.jpg, site1-t.jpg, … adds photos to the updates.
const fs = require('fs');
const path = require('path');

async function seedEvents(base, photoDir = process.env.SEED_PHOTOS, password = 'nextup-demo') {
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
  const cnc = projects.find((p) => /CNC machine/i.test(p.name));
  const photo = async (who, evId, n) => {
    if (!photoDir || !fs.existsSync(path.join(photoDir, `site${n}.jpg`))) return null;
    const data = fs.readFileSync(path.join(photoDir, `site${n}.jpg`)).toString('base64');
    const thumb = fs.readFileSync(path.join(photoDir, `site${n}-t.jpg`)).toString('base64');
    return (await who('POST', `/project-events/${evId}/photos`, { name: `site-${n}.jpg`, type: 'image/jpeg', data, thumb, width: 720, height: 406 })).photo.id;
  };

  const ravi = await as('ravi'); const sanjay = await as('sanjay'); const sara = await as('sara'); const arjun = await as('arjun'); const tanvi = await as('tanvi');
  // 1. A damaged sensor at the welding cell: photo, tag Sara and the Purchase department.
  const e1 = (await ravi('POST', `/projects/${weld._id}/events`, { type: 'problem', title: 'Proximity sensor on fixture 2 damaged', priority: 'high', ownerId: id('anil'), assigneeIds: [id('ravi')], description: 'Spatter hit the sensor housing on fixture 2. The cell stops at step 14 (part present not seen). Running with the sensor bypassed is not allowed.' })).event;
  const p1 = await photo(ravi, e1._id, 1);
  await ravi('POST', `/project-events/${e1._id}/log`, { text: 'This is the sensor we need: IFM IG5594 (M18, PNP). Please send 2, one spare. A spatter guard would help too.', photoIds: [p1].filter(Boolean), tagUserIds: [id('sara')], tagTeams: ['Purchase'] });
  await sara('POST', `/project-events/${e1._id}/log`, { text: 'Ordered 2 from Kaushik Automation, dispatch today, should reach site by Saturday.' });
  await anil('PATCH', `/project-events/${e1._id}`, { status: 'waiting', note: 'Waiting for the sensors to arrive' });
  // 2. Initial commissioning of the welding cell, with a team.
  const e2 = (await anil('POST', `/projects/${weld._id}/events`, { type: 'commissioning', title: 'Initial commissioning, welding cell 1', ownerId: id('anil'), assigneeIds: [id('ravi'), id('sanjay'), id('arjun')], dueDate: new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 10) })).event;
  await anil('PATCH', `/project-events/${e2._id}`, { status: 'in_progress' });
  const p2 = await photo(sanjay, e2._id, 2); const p3 = await photo(sanjay, e2._id, 4);
  await sanjay('POST', `/project-events/${e2._id}/log`, { text: 'Robot base grouted and levelled. Fence and light curtain mounted.', photoIds: [p2, p3].filter(Boolean) });
  await arjun('POST', `/project-events/${e2._id}/log`, { text: 'Welding program taught for bracket A, 42 s cycle. Bracket B tomorrow.', tagUserIds: [id('neha')] });
  await tanvi('POST', `/project-events/${e2._id}/log`, { text: 'Backed up the controller (v3.4.1) to the project folder.' });
  // 3. A service visit at the CNC cell, done.
  const e3 = (await anil('POST', `/projects/${cnc._id}/events`, { type: 'service', title: '6-month preventive maintenance', ownerId: id('ravi') })).event;
  const p4 = await photo(ravi, e3._id, 3);
  await ravi('POST', `/project-events/${e3._id}/log`, { text: 'Greased J4–J6, replaced the gripper pads, checked brake release. All fine.', photoIds: [p4].filter(Boolean) });
  await ravi('PATCH', `/project-events/${e3._id}`, { status: 'resolved' });
  // 4. A custom type.
  await arjun('POST', `/projects/${cnc._id}/events`, { type: 'custom', typeLabel: 'Software update', title: 'Update the controller to v3.5.0', priority: 'low', ownerId: id('arjun'), tagTeams: ['Software'] });
  return { events: 4 };
}

module.exports = { seedEvents };
