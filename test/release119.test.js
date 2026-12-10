'use strict';

// Hub 1.19: check-in proves where it came from. In the office: only from the office Wi-Fi's public
// address (HR keeps the list in the policy). Outside: the phone's location is required and kept,
// with the nearest known place. Each record says which method was used.
const test = require('node:test');
const assert = require('node:assert');
const { startHub, stopAll } = require('./helpers');
const R = require('../src/attendanceRules');

test.after(stopAll);

const OFFICE_IP = '49.36.120.7';
const OFFICE = { lat: 18.5204, lng: 73.8567 };   // Pune
const SITE = { lat: 18.6298, lng: 73.7997 };      // ~13 km away (Pimpri)

async function company(overrides) {
  const hub = await startHub(overrides);
  const founder = { token: await hub.founder() };
  const hr = await hub.person(founder.token, { name: 'Meena', email: 'meena@nextup.test', role: 'hr', team: 'People' });
  const lead = await hub.person(founder.token, { name: 'Anil', email: 'anil@nextup.test', role: 'lead', team: 'Production' });
  const ravi = await hub.person(founder.token, { name: 'Ravi', email: 'ravi@nextup.test', role: 'employee', team: 'Production' });
  const arjun = await hub.person(founder.token, { name: 'Arjun', email: 'arjun@nextup.test', role: 'employee', team: 'Software' });
  const as = (who, ip = '203.0.113.50', headers) => (method, path, body) => hub.call(method, path, body, { token: who.token, ip, headers });
  return { hub, founder, hr, lead, ravi, arjun, as };
}

async function setRules(as, hr, attendance) {
  const cur = (await as(hr)('GET', '/hr/policy')).body.policy;
  const r = await as(hr)('PUT', '/hr/policy', { ...cur, attendance: { ...cur.attendance, ...attendance } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  return r.body.policy;
}

test('address helpers: ranges, IPv6, mapped IPv4, which header is read', () => {
  assert.strictEqual(R.cleanIp('::ffff:49.36.120.7'), '49.36.120.7');
  assert.strictEqual(R.cleanIp('49.36.120.7:5544'), '49.36.120.7');
  assert.strictEqual(R.cleanIp('[2401:4900:1c::5]:443'), '2401:4900:1c::5');
  assert.strictEqual(R.cleanIp('not-an-ip'), '');
  assert.ok(R.ipMatches('49.36.120.5', '49.36.120.0/29'));
  assert.ok(!R.ipMatches('49.36.120.9', '49.36.120.0/29'));
  assert.ok(R.ipMatches('2401:4900:1c:aa::5', '2401:4900:1c::/48'));
  assert.ok(!R.ipMatches('2401:4901::5', '2401:4900:1c::/48'));
  assert.strictEqual(R.cleanNetwork('0.0.0.0/0'), '', 'never the whole internet');
  assert.strictEqual(R.cleanNetwork(' 49.36.120.7/32 '), '49.36.120.7');
  const req = (h, ip = '10.0.0.1') => ({ ip, socket: {}, get: (n) => h[n.toLowerCase()] });
  assert.deepStrictEqual(R.clientAddress(req({ 'cf-connecting-ip': '1.2.3.4' }), {}), { ip: '1.2.3.4', source: 'cf-connecting-ip' });
  assert.deepStrictEqual(R.clientAddress(req({}), {}), { ip: '10.0.0.1', source: 'req.ip' });
  assert.strictEqual(R.clientAddress(req({ 'x-forwarded-for': '9.9.9.9, 1.2.3.4, 10.1.1.1' }), { ATTENDANCE_IP_FROM: 'xff:2' }).ip, '1.2.3.4');
  assert.strictEqual(R.clientAddress(req({ 'cf-connecting-ip': '1.2.3.4' }), { ATTENDANCE_IP_FROM: 'req.ip' }).ip, '10.0.0.1');
  assert.ok(Math.abs(R.distanceM(OFFICE, SITE) - 13300) < 1500);
});

test('office: only from the office Wi-Fi address; HR edits the list in the app; each record says office_ip', async () => {
  const { hr, ravi, arjun, lead, as } = await company();
  // Before HR lists an address: allowed, marked unverified (nobody is locked out on day one).
  const first = await as(lead)('POST', '/attendance/check-in', { mode: 'office' });
  assert.strictEqual(first.status, 201, JSON.stringify(first.body));
  assert.strictEqual(first.body.record.method, 'unverified');

  // HR, standing in the office, sees the address the hub reads and adds it.
  const seen = await as(hr, OFFICE_IP)('GET', '/attendance/network');
  assert.strictEqual(seen.body.ip, OFFICE_IP);
  assert.strictEqual(seen.body.onOfficeNetwork, false);
  assert.ok(seen.body.debug && seen.body.debug.candidates, 'HR sees every candidate address');
  assert.strictEqual((await as(ravi)('GET', '/attendance/network')).body.debug, undefined, 'others do not');
  const bad = await as(hr)('PUT', '/hr/policy', { attendance: { officeNetworks: ['not an address'] } });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual((await as(ravi)('PUT', '/hr/policy', { attendance: { officeNetworks: [OFFICE_IP] } })).status, 403);
  await setRules(as, hr, { officeNetworks: [{ ip: seen.body.ip, label: 'Office Jio fibre' }] });
  // Employees do not see the office's address in the policy.
  const pol = (await as(ravi)('GET', '/hr/policy')).body.policy.attendance;
  assert.strictEqual(pol.officeNetworks, undefined);
  assert.strictEqual(pol.officeNetworkCount, 1);

  // From home's address: refused, with a code the app understands.
  const home = await as(ravi, '106.51.4.4')('POST', '/attendance/check-in', { mode: 'office' });
  assert.strictEqual(home.status, 403);
  assert.strictEqual(home.body.code, 'not_office_network');
  // On the office Wi-Fi: accepted, method and network kept.
  assert.strictEqual((await as(ravi, OFFICE_IP)('GET', '/attendance/network')).body.onOfficeNetwork, true);
  const ok = await as(ravi, OFFICE_IP)('POST', '/attendance/check-in', { mode: 'office' });
  assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
  assert.strictEqual(ok.body.record.method, 'office_ip');
  assert.strictEqual(ok.body.record.network, 'Office Jio fibre');
  assert.strictEqual(ok.body.record.ip, OFFICE_IP);

  // A range works too (a line with several addresses), and an IP change is one more save.
  await setRules(as, hr, { officeNetworks: [{ ip: '49.36.120.0/29', label: 'Office' }] });
  const ranged = await as(arjun, '49.36.120.3')('POST', '/attendance/check-in', { mode: 'office' });
  assert.strictEqual(ranged.status, 201);
  assert.strictEqual(ranged.body.record.method, 'office_ip');

  // HR sees the method on the board and in the month grid.
  const board = (await as(hr)('GET', '/attendance/today')).body.board;
  assert.strictEqual(board.find((o) => o.user.name === 'Ravi').method, 'office_ip');
  const month = (await as(hr)('GET', '/attendance/month')).body.people.find((p) => p.user.name === 'Ravi');
  assert.strictEqual(month.totals.officeIp, 1);
});

test('outside: location is required and kept with the nearest place; far is flagged by default, refused with near_place', async () => {
  const { hr, ravi, arjun, lead, as } = await company();
  await setRules(as, hr, {
    officeNetworks: [{ ip: OFFICE_IP, label: 'Office' }],
    places: [{ name: 'Nextup office', kind: 'office', ...OFFICE, radiusM: 200 }, { name: 'Kumar Pharma, Pimpri', kind: 'site', ...SITE, radiusM: 300 }],
  });
  const none = await as(ravi, '157.32.1.1')('POST', '/attendance/check-in', { mode: 'site' });
  assert.strictEqual(none.status, 400);
  assert.strictEqual(none.body.code, 'location_required');
  const bogus = await as(ravi, '157.32.1.1')('POST', '/attendance/check-in', { mode: 'site', location: { lat: 0, lng: 0 } });
  assert.strictEqual(bogus.body.code, 'location_required', 'a phone with no fix sends 0,0');

  const atSite = await as(ravi, '157.32.1.1')('POST', '/attendance/check-in', { mode: 'site', location: { lat: SITE.lat + 0.001, lng: SITE.lng, accuracy: 25 } });
  assert.strictEqual(atSite.status, 201, JSON.stringify(atSite.body));
  const r = atSite.body.record;
  assert.strictEqual(r.method, 'gps');
  assert.strictEqual(r.location.place, 'Kumar Pharma, Pimpri');
  assert.ok(r.location.distanceM > 80 && r.location.distanceM < 140, String(r.location.distanceM));
  assert.strictEqual(r.location.inside, true);
  assert.strictEqual(r.location.away, false);
  assert.strictEqual(r.location.accuracyM, 25);
  assert.strictEqual(r.ip, undefined, 'the phone network address is not kept for GPS check-ins');

  // Work from home, far from everything: accepted by default, flagged for HR.
  const wfh = await as(arjun, '157.32.1.2')('POST', '/attendance/check-in', { mode: 'wfh', location: { lat: 19.076, lng: 72.8777, accuracy: 3000 } });
  assert.strictEqual(wfh.status, 201);
  assert.strictEqual(wfh.body.record.location.away, true);
  assert.strictEqual(wfh.body.record.location.lowAccuracy, true);
  const month = (await as(hr)('GET', '/attendance/month')).body.people.find((p) => p.user.name === 'Arjun');
  assert.strictEqual(month.totals.gps, 1);
  assert.strictEqual(month.totals.flagged, 1);
  // HR sees the locations; since 1.21 a lead no longer sees their team's attendance.
  const hrBoard = (await as(hr)('GET', '/attendance/today')).body.board;
  assert.strictEqual(hrBoard.find((o) => o.user.name === 'Ravi').location.place, 'Kumar Pharma, Pimpri');
  const leadBoard = (await as(lead)('GET', '/attendance/today')).body.board;
  assert.ok(!leadBoard.some((o) => o.user.name === 'Ravi' || o.user.name === 'Arjun'), 'attendance is private');

  // Office Wi-Fi down: an office check-in with the phone inside the office place is accepted as gps.
  const fallback = await as(lead, '157.32.9.9')('POST', '/attendance/check-in', { mode: 'office', location: { ...OFFICE, accuracy: 30 } });
  assert.strictEqual(fallback.status, 201, JSON.stringify(fallback.body));
  assert.strictEqual(fallback.body.record.method, 'gps');
  assert.strictEqual(fallback.body.record.location.place, 'Nextup office');

  // Check-out records where it came from but never refuses.
  const out = await as(ravi, '157.32.1.1')('POST', '/attendance/check-out', {});
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.body.record.checkOutMethod, 'none');

  // HR switches to "near_place": far check-ins are refused.
  await setRules(as, hr, { gpsRule: 'near_place' });
  const h2 = await company();
  await setRules(h2.as, h2.hr, { gpsRule: 'log', places: [{ name: 'Nextup office', kind: 'office', ...OFFICE, radiusM: 200 }] });
  await setRules(h2.as, h2.hr, { gpsRule: 'near_place' });
  const far = await h2.as(h2.ravi, '157.32.1.1')('POST', '/attendance/check-in', { mode: 'wfh', location: { lat: 19.076, lng: 72.8777, accuracy: 20 } });
  assert.strictEqual(far.status, 403);
  assert.strictEqual(far.body.code, 'too_far');
  // near_place needs at least one place.
  const h3 = await company();
  assert.strictEqual((await h3.as(h3.hr)('PUT', '/hr/policy', { attendance: { gpsRule: 'near_place' } })).status, 400);
});

test('HR corrections say method hr; founders still do not check in; the header setting is honoured', async () => {
  const { hub, founder, hr, ravi, as } = await company({ ATTENDANCE_IP_FROM: 'cf-connecting-ip' });
  await setRules(as, hr, { officeNetworks: [OFFICE_IP] });
  // Behind Cloudflare: the real address is in CF-Connecting-IP, X-Forwarded-For says something else.
  const viaCf = await as(ravi, '172.70.1.1', { 'CF-Connecting-IP': OFFICE_IP })('POST', '/attendance/check-in', { mode: 'office' });
  assert.strictEqual(viaCf.status, 201, JSON.stringify(viaCf.body));
  assert.strictEqual(viaCf.body.record.method, 'office_ip');
  const date = viaCf.body.record.date;
  const fix = await as(hr)('PUT', `/attendance/${ravi.user._id}/${date}`, { status: 'present', checkIn: '09:20', checkOut: '18:00' });
  assert.strictEqual(fix.body.record.method, 'hr');
  assert.strictEqual((await as(founder, OFFICE_IP)('POST', '/attendance/check-in', { mode: 'office' })).body.exempt, true);
  // The network answer is never cached (it depends on where you are).
  const a = await as(ravi, OFFICE_IP, { 'CF-Connecting-IP': OFFICE_IP })('GET', '/attendance/network');
  const b = await as(ravi, OFFICE_IP, { 'CF-Connecting-IP': '106.51.4.4' })('GET', '/attendance/network');
  assert.strictEqual(a.body.onOfficeNetwork, true);
  assert.strictEqual(b.body.onOfficeNetwork, false);
  assert.ok(hub);
});
