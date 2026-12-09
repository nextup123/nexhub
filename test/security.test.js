'use strict';

// Hardening added in 1.18: headers, CORS, operator filter, locked routes, robot key, private ticket photos,
// the security log and signing out everywhere.
const test = require('node:test');
const assert = require('node:assert');
const { startHub, stopAll, PASSWORD } = require('./helpers');

test.after(stopAll);

const JPEG = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

test('every answer carries the security headers and no X-Powered-By', async () => {
  const hub = await startHub({ LOCK_BUG_ROUTES: true });
  const r = await hub.call('GET', '/auth/status');
  assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.strictEqual(r.headers.get('x-powered-by'), null);
  // Before setup the status says whether a setup key exists; after, it does not.
  assert.strictEqual(r.body.setupKeyConfigured, true);
  await hub.founder();
  assert.strictEqual((await hub.call('GET', '/auth/status')).body.setupKeyConfigured, undefined);
});

test('CORS: the dashboard, the app and listed sites may call; other sites may not', async () => {
  const hub = await startHub({ CORS_ORIGINS: ['https://hub.example.com'] });
  const allow = async (origin) => (await hub.call('GET', '/auth/status', null, { origin })).headers.get('access-control-allow-origin');
  assert.strictEqual(await allow('http://localhost:5174'), 'http://localhost:5174');
  assert.strictEqual(await allow('http://192.168.1.20:5174'), 'http://192.168.1.20:5174');
  assert.strictEqual(await allow('https://appassets.androidplatform.net'), 'https://appassets.androidplatform.net');
  assert.strictEqual(await allow('https://hub.example.com'), 'https://hub.example.com');
  assert.strictEqual(await allow('https://evil.example'), null);
  // The website form keeps working from any site until CONTACT_ORIGINS is set.
  const form = await hub.call('POST', '/contact', { name: 'A Buyer', email: 'buyer@example.com', message: 'Need a cobot for packing' }, { origin: 'https://nextuprobotics.com' });
  assert.strictEqual(form.headers.get('access-control-allow-origin'), 'https://nextuprobotics.com');
  const open = await startHub({ CORS_ORIGINS: ['*'] });
  assert.ok((await open.call('GET', '/auth/status', null, { origin: 'https://anything.example' })).headers.get('access-control-allow-origin'));
});

test('MongoDB operators in a body or query are refused before any route', async () => {
  const hub = await startHub();
  await hub.founder();
  // The classic: sign in without a password.
  const r = await hub.call('POST', '/auth/login', { email: 'founder@nextup.test', password: { $ne: 'x' } });
  assert.strictEqual(r.status, 400);
  const q = await hub.call('GET', '/auth/status?x[$gt]=1');
  assert.strictEqual(q.status, 400);
  const deep = await hub.call('POST', '/auth/login', { email: 'a@b.co', password: 'x', extra: [{ ok: { $where: '1' } }] });
  assert.strictEqual(deep.status, 400);
  const proto = await fetch(`${hub.base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"__proto__":{"admin":true},"email":"a@b.co","password":"x"}' });
  assert.strictEqual(proto.status, 400);
  // Ordinary text that merely contains a $ is fine.
  assert.strictEqual((await hub.call('POST', '/auth/login', { email: 'founder@nextup.test', password: '$ne costs $5' })).status, 401);
});

test('locked by default: maintainer routes and the inventory need a sign-in; robots still report', async () => {
  const config = require('../src/config');
  assert.strictEqual(config.LOCK_BUG_ROUTES, process.env.LOCK_BUG_ROUTES ? config.LOCK_BUG_ROUTES : true);
  assert.strictEqual(config.INVENTORY_OPEN, process.env.INVENTORY_OPEN ? config.INVENTORY_OPEN : false);
  const hub = await startHub({ LOCK_BUG_ROUTES: true, INVENTORY_OPEN: false });
  const token = await hub.founder();
  await hub.call('PUT', '/apps/main_app', { name: 'Main app', prefix: 'MAIN' }, { token });
  // A robot reports a bug and a heartbeat without signing in.
  const bug = await hub.call('POST', '/apps/main_app/bugs', { title: 'Arm stops at joint 3', description: 'twice today' });
  assert.strictEqual(bug.status, 201, JSON.stringify(bug.body));
  // Nobody signed in may read, change or comment on it, or open its pictures.
  assert.strictEqual((await hub.call('GET', '/apps/main_app/bugs')).status, 401);
  assert.strictEqual((await hub.call('PATCH', `/bugs/${bug.body.bug.number}`, { status: 'closed' })).status, 401);
  assert.strictEqual((await hub.call('POST', `/bugs/${bug.body.bug.number}/comments`, { text: 'spam' })).status, 401);
  assert.strictEqual((await hub.call('PUT', '/apps/main_app/releases/9.9.9', { notes: 'fake' })).status, 401);
  const pic = await hub.call('POST', `/bugs/${bug.body.bug.number}/attachments`, { name: 'a.jpg', data: JPEG });
  assert.strictEqual(pic.status, 201, JSON.stringify(pic.body));
  assert.strictEqual((await hub.call('GET', `/attachments/${pic.body.attachment.id}`)).status, 401);
  assert.strictEqual((await hub.call('GET', `/attachments/${pic.body.attachment.id}`, null, { token })).status, 200);
  // Inventory: nothing without a sign-in.
  assert.strictEqual((await hub.call('GET', '/inventory/summary')).status, 401);
  assert.strictEqual((await hub.call('GET', '/inventory/projects')).status, 401);
  assert.strictEqual((await hub.call('GET', '/inventory/summary', null, { token })).status, 200);
});

test('a signed-in person cannot pass a comment off as someone else', async () => {
  const hub = await startHub({ LOCK_BUG_ROUTES: true });
  const token = await hub.founder();
  await hub.call('PUT', '/apps/main_app', { name: 'Main app', prefix: 'MAIN' }, { token });
  const bug = await hub.call('POST', '/apps/main_app/bugs', { title: 'Pendant freezes', description: 'x' });
  const c = await hub.call('POST', `/bugs/${bug.body.bug.number}/comments`, { text: 'Looking', author: 'Someone Else' }, { token, headers: { 'X-User-Name': 'Someone Else' } });
  assert.strictEqual(c.status, 201, JSON.stringify(c.body));
  const after = await hub.call('GET', `/bugs/${bug.body.bug.number}`, null, { token });
  assert.strictEqual(after.body.bug.comments.at(-1).author, 'Dhirendra');
});

test('ROBOT_KEY: when set, robots must send it', async () => {
  const hub = await startHub({ ROBOT_KEY: 'robot-secret-123' });
  const token = await hub.founder();
  await hub.call('PUT', '/apps/main_app', { name: 'Main app', prefix: 'MAIN' }, { token });
  assert.strictEqual((await hub.call('POST', '/apps/main_app/bugs', { title: 'x bug', description: 'x' })).status, 401);
  assert.strictEqual((await hub.call('POST', '/apps/main_app/bugs', { title: 'x bug', description: 'x' }, { headers: { 'X-Robot-Key': 'wrong' } })).status, 401);
  assert.strictEqual((await hub.call('POST', '/apps/main_app/bugs', { title: 'x bug', description: 'x' }, { headers: { 'X-Robot-Key': 'robot-secret-123' } })).status, 201);
  assert.strictEqual((await hub.call('POST', '/apps/main_app/machines/heartbeat', { machineId: '6f1c2b1e-1111-4a2b-9c3d-000000000001', version: '1.0.0' })).status, 401);
  const log = await hub.call('GET', '/security/log?type=robot_key_refused', null, { token });
  assert.ok(log.body.events.length >= 3);
});

test('ticket photos need a sign-in', async () => {
  const hub = await startHub();
  const token = await hub.founder();
  const t = await hub.call('POST', '/tickets', { title: 'Gripper slips', subjectKind: 'general' }, { token });
  assert.strictEqual(t.status, 201, JSON.stringify(t.body));
  const id = (t.body.ticket || t.body.event)._id;
  const photo = await hub.call('POST', `/tickets/${id}/photos`, { name: 'g.jpg', type: 'image/jpeg', data: JPEG, thumb: JPEG, width: 1, height: 1 }, { token });
  assert.strictEqual(photo.status, 201, JSON.stringify(photo.body));
  assert.strictEqual((await hub.call('GET', `/ticket-photos/${photo.body.photo.id}`)).status, 401);
  const ok = await hub.call('GET', `/ticket-photos/${photo.body.photo.id}`, null, { token });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.headers.get('content-type'), 'image/jpeg');
});

test('security log: sign-ins, wrong passwords, lock-outs and people changes; only the top can read it', async () => {
  const hub = await startHub();
  const token = await hub.founder();
  const emp = await hub.person(token, { name: 'Ravi', email: 'ravi@nextup.test', role: 'employee' });
  for (let i = 0; i < 11; i++) await hub.call('POST', '/auth/login', { email: 'ravi@nextup.test', password: 'wrong-one-123' }, { ip: `198.51.100.${i}` });
  await hub.call('PATCH', `/users/${emp.user._id}`, { role: 'lead' }, { token });
  const log = await hub.call('GET', '/security/log', null, { token });
  assert.strictEqual(log.status, 200);
  const types = log.body.events.map((e) => e.type);
  for (const t of ['setup_done', 'user_added', 'login', 'login_failed', 'login_locked', 'password_changed', 'user_changed']) assert.ok(types.includes(t), `${t} in ${types}`);
  assert.strictEqual(types.filter((t) => t === 'login_locked').length, 1, 'one line per lock-out');
  const failed = log.body.events.find((e) => e.type === 'login_failed');
  assert.ok(failed.ip && !failed.ip.includes('.'), 'the address is kept only as a short hash');
  assert.ok(!JSON.stringify(log.body).includes('wrong-one-123'), 'passwords are never logged');
  assert.strictEqual((await hub.call('GET', '/security/log', null, { token: emp.token })).status, 403);
});

test('sign out on every device', async () => {
  const hub = await startHub();
  await hub.founder();
  const a = (await hub.call('POST', '/auth/login', { email: 'founder@nextup.test', password: PASSWORD }, { ip: '192.0.2.1' })).body.token;
  const b = (await hub.call('POST', '/auth/login', { email: 'founder@nextup.test', password: PASSWORD }, { ip: '192.0.2.2' })).body.token;
  const r = await hub.call('POST', '/auth/logout-all', { keepThis: true }, { token: a });
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.ended >= 2);
  assert.strictEqual((await hub.call('GET', '/auth/me', null, { token: a })).status, 200);
  assert.strictEqual((await hub.call('GET', '/auth/me', null, { token: b })).status, 401);
});

test('general rate limit per person', async () => {
  const hub = await startHub({ RATE_USER_5MIN: 5 });
  const token = await hub.founder();
  let last;
  for (let i = 0; i < 7; i++) last = await hub.call('GET', '/auth/me', null, { token });
  assert.strictEqual(last.status, 429);
});
