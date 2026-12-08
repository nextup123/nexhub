'use strict';

// Sample data for hub 1.17 on the in-memory hub (SEED=1): a commissioning ticket split by department
// (Software, Electrical, Mechanical) with Ravi in charge, comp offs, and reimbursement claims in every state.
const D = require('../src/dates');

async function seedRelease117(base, password = 'nextup-demo') {
  const tokens = {};
  const as = async (h) => {
    if (!tokens[h]) {
      const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.78.0.${Object.keys(tokens).length + 1}` }, body: JSON.stringify({ email: `${h}@nextup.demo`, password }) });
      tokens[h] = (await r.json()).token;
    }
    return async (method, p, body) => {
      const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${tokens[h]}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const data = await r.json();
      if (!r.ok) throw new Error(`${method} ${p}: ${data.error}`);
      return data;
    };
  };
  const meena = await as('meena'); const anil = await as('anil'); const ravi = await as('ravi'); const arjun = await as('arjun');
  const pooja = await as('pooja'); const imran = await as('imran'); const sanjay = await as('sanjay'); const dhirendra = await as('dhirendra');
  const users = (await anil('GET', '/users')).users;
  const id = (h) => users.find((u) => u.email.startsWith(`${h}@`))._id;
  const today = D.todayIn('Asia/Kolkata');
  const ago = (n) => D.addDays(today, -n);

  // A ticket split by department.
  const t = (await anil('POST', '/tickets', { type: 'commissioning', title: 'Cell 4 commissioning at Kumar Pharma', priority: 'high', description: 'Robot cell with conveyor and vision. Customer sign-off on Friday.', subject: { kind: 'general', label: 'Kumar Pharma cell 4' } })).ticket;
  await meena('POST', `/tickets/${t._id}/assign`, { ownerId: id('ravi'), add: [{ userId: id('arjun'), department: 'Software' }, { userId: id('pooja'), department: 'Electrical' }, { userId: id('imran'), department: 'Electrical' }, { userId: id('sanjay'), department: 'Mechanical' }], note: 'Ravi runs it on site' });
  const task = async (text, who, department) => (await ravi('POST', `/tickets/${t._id}/tasks`, { text, assigneeId: who ? id(who) : undefined, department })).task;
  const a1 = await task('Load PLC program v2.3 and test the recipes', 'arjun');
  await task('Teach the 6 pick points on the vision tray', 'arjun');
  const e1 = await task('Wire the safety relay and the door switches', 'pooja');
  await task('Label the panel (IEC tags)', null, 'Electrical');
  const m1 = await task('Mount the gripper and check the TCP', 'sanjay');
  await task('Customer sign-off sheet', null, '');
  await arjun('PATCH', `/tickets/${t._id}/tasks/${a1._id}`, { status: 'in_progress' });
  await pooja('PATCH', `/tickets/${t._id}/tasks/${e1._id}`, { status: 'waiting_approval', note: 'Done, please check the door switch on the left' });
  await sanjay('PATCH', `/tickets/${t._id}/tasks/${m1._id}`, { status: 'done' });
  await pooja('POST', `/tickets/${t._id}/log`, { text: 'K3 coil is 110 V, we need 24 V. Imran is getting one from the store.', department: 'Electrical' });
  await ravi('POST', `/tickets/${t._id}/ping`, { department: 'Software', text: 'Customer visit tomorrow 10:00' });
  await imran('POST', `/tickets/${t._id}/log`, { text: 'Got the 24 V relay from the store.', department: 'Electrical' });

  // Comp offs: Ravi worked last Sunday; Sanjay half a day on a holiday (added by HR).
  let sun = ago(1); while (D.weekday(sun) !== 0) sun = D.addDays(sun, -1);
  await meena('PUT', `/attendance/${id('ravi')}/${sun}`, { status: 'present', checkIn: '10:00', checkOut: '17:30', note: 'Site work' });
  await meena('POST', '/leave/comp-offs', { userId: id('sanjay'), date: D.addDays(sun, -7), days: 0.5, note: 'Dispatch on Sunday morning' });

  // Reimbursement claims.
  const claim = async (who, body) => (await who('POST', '/reimbursements', body)).claim;
  // Ravi: approved, partly paid.
  const c1 = await claim(ravi, { purpose: 'Commissioning visit, Kumar Pharma', claimFrom: ago(9), claimTo: ago(7), advance: 500, declaration: true,
    expenses: [{ date: ago(9), description: 'Bus Pune to Nashik', category: 'Travel (bus / train / flight / cab)', amount: 650, billNo: 'MSRTC-1182' }, { date: ago(8), description: 'Hotel, 2 nights', category: 'Lodging', amount: 2400, billNo: 'HTL-3391' }, { date: ago(8), description: 'Lunch with site team', category: 'Food', amount: 240.5, billNo: 'H-77' }],
    bikeTrips: [{ date: ago(7), from: 'Office', to: 'Bhosari MIDC', purpose: 'Pick up gripper', km: 23.5 }],
    documents: [{ key: 'bills', attached: true, pages: 3 }, { key: 'tickets', attached: true, pages: 1 }, { key: 'hotel', attached: true, pages: 1 }] });
  await ravi('POST', `/reimbursements/${c1._id}/submit`);
  await meena('POST', `/reimbursements/${c1._id}/decision`, { decision: 'approve', approvedAmount: 2884.5, paymentMode: 'bank', reason: 'Lunch limit is Rs. 200' });
  await meena('POST', `/reimbursements/${c1._id}/payments`, { amount: 2000, mode: 'bank', reference: 'UTR 4411' });
  // Arjun: waiting for HR.
  const c2 = await claim(arjun, { purpose: 'Vision camera pick-up, Mumbai', claimFrom: ago(4), claimTo: ago(4), declaration: true,
    expenses: [{ date: ago(4), description: 'Train Pune to Mumbai and back', category: 'Travel (bus / train / flight / cab)', amount: 520, billNo: 'PNR 8124' }, { date: ago(4), description: 'Courier of the old camera', category: 'Courier', amount: 380, billNo: 'BD-55102' }],
    documents: [{ key: 'tickets', attached: true, pages: 2 }, { key: 'receipts', attached: true, pages: 1 }] });
  await arjun('POST', `/reimbursements/${c2._id}/submit`);
  // Sanjay: bike trips, waiting.
  const c3 = await claim(sanjay, { purpose: 'Vendor visits for gripper parts', claimFrom: ago(6), claimTo: ago(2), declaration: true,
    bikeTrips: [{ date: ago(6), from: 'Office', to: 'Chakan', purpose: 'Gripper fingers', km: 31 }, { date: ago(2), from: 'Office', to: 'Bhosari', purpose: 'Powder coating', km: 18.4 }],
    documents: [{ key: 'fuel', attached: true, pages: 1 }] });
  await sanjay('POST', `/reimbursements/${c3._id}/submit`);
  // Pooja: rejected.
  const c4 = await claim(pooja, { purpose: 'Tools for site', claimFrom: ago(12), claimTo: ago(12), declaration: true, expenses: [{ date: ago(12), description: 'Crimping tool', category: 'Tools and material', amount: 1450 }] });
  await pooja('POST', `/reimbursements/${c4._id}/submit`);
  await meena('POST', `/reimbursements/${c4._id}/decision`, { decision: 'reject', reason: 'Tools are bought by Purchase. Please raise a purchase request.' });
  // Ravi: a draft in progress.
  await claim(ravi, { purpose: 'Site visit, Shree Auto', expenses: [{ date: ago(1), description: 'Auto rickshaw', category: 'Travel (bus / train / flight / cab)', amount: 120 }] });
  // Meena's own claim goes to a founder.
  const c5 = await claim(meena, { purpose: 'HR conference registration', claimFrom: ago(3), claimTo: ago(3), declaration: true, expenses: [{ date: ago(3), description: 'Registration fee', category: 'Other', amount: 1800, billNo: 'SHRM-22' }], documents: [{ key: 'bills', attached: true, pages: 1 }] });
  await meena('POST', `/reimbursements/${c5._id}/submit`);
  return { ticket: t.ref, dhirendra: !!dhirendra };
}

module.exports = { seedRelease117 };
