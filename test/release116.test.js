'use strict';

// Hub 1.16: change counters for the phone app's saved data (GET /sync + ETag / 304), and push
// notifications through Firebase Cloud Messaging (tested against a stand-in for Google's servers).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const http = require('http');
const { startHub, stopAll } = require('./helpers');

test.after(stopAll);

const form = (n = 1) => ({
  name: 'Rakesh Sharma', email: `rakesh${n}@example.com`, phone: '+91 98100 12345', company: 'Sharma Auto',
  industry: 'Automotive and auto components', product: 'NexR20', message: `Spot welding of seat frames, cell ${n}`, website: '',
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('sync: counters move only on changes, per area; pages answer 304 when unchanged', async () => {
  const hub = await startHub();
  const token = await hub.founder();
  const as = (method, path, body, opts = {}) => hub.call(method, path, body, { token, ...opts });

  const s1 = (await as('GET', '/sync')).body;
  assert.ok(s1.epoch && s1.areas && Number.isInteger(s1.areas.main), JSON.stringify(s1));
  assert.ok(s1.server, 'server version');
  await as('GET', '/projects');
  await as('GET', '/home');
  const s2 = (await as('GET', '/sync')).body;
  assert.deepStrictEqual(s2.areas, s1.areas, 'reading changes nothing');
  assert.strictEqual(s2.epoch, s1.epoch);

  // A change in "main" (a new client) moves main only.
  const cl = await as('POST', '/clients', { name: 'Sharma Auto' });
  assert.ok(cl.status < 300, JSON.stringify(cl.body));
  const s3 = (await as('GET', '/sync')).body;
  assert.ok(s3.areas.main > s2.areas.main, 'main moved');
  assert.strictEqual(s3.areas.events, s2.areas.events);
  assert.strictEqual(s3.areas.robot, s2.areas.robot);

  // A ticket moves "events".
  const t = await as('POST', '/tickets', { title: 'Check the cell guard', subject: { kind: 'general' } });
  assert.ok(t.status < 300, JSON.stringify(t.body));
  const s4 = (await as('GET', '/sync')).body;
  assert.ok(s4.areas.events > s3.areas.events, 'events moved');

  // Kept in MongoDB: a new server on the same database starts from the same numbers.
  const doc = await hub.db.collection('sync_state').findOne({ _id: 'versions' });
  await wait(20);
  const saved = await hub.db.collection('sync_state').findOne({ _id: 'versions' });
  assert.strictEqual(saved.epoch, s1.epoch);
  assert.ok(saved.main >= s4.areas.main && saved.events >= s4.areas.events, JSON.stringify(doc));

  // ETag: an unchanged page answers 304 with no body; a changed one answers 200 with a new ETag.
  const a = await as('GET', '/clients');
  const etag = a.headers.get('etag');
  assert.ok(etag, 'ETag sent');
  // What a browser sends (it adds Cache-Control: no-cache to a conditional request): the app's own header.
  const app = await as('GET', '/clients', null, { headers: { 'X-If-None-Match': etag, 'Cache-Control': 'no-cache', Pragma: 'no-cache' } });
  assert.strictEqual(app.status, 304);
  await as('POST', '/clients', { name: 'Patil Forgings' });
  const changed = await as('GET', '/clients', null, { headers: { 'X-If-None-Match': etag, 'Cache-Control': 'no-cache' } });
  assert.strictEqual(changed.status, 200);
  assert.notStrictEqual(changed.headers.get('etag'), etag);
  assert.ok(changed.body.clients.some((c) => c.name === 'Patil Forgings'));

  // The browser may read the ETag (CORS).
  const pre = await fetch(`${hub.base}/clients`, { headers: { Authorization: `Bearer ${token}`, Origin: 'https://appassets.androidplatform.net' } });
  assert.match(pre.headers.get('access-control-expose-headers') || '', /ETag/);

  // Signing in and out, and push sign-ups, are not changes to the data.
  const before = (await as('GET', '/sync')).body.areas;
  await hub.call('POST', '/auth/login', { email: 'founder@nextup.test', password: 'correct-horse-9' }, { ip: '10.1.2.3' });
  assert.deepStrictEqual((await as('GET', '/sync')).body.areas, before);
  assert.strictEqual((await hub.call('GET', '/sync')).status, 401, 'needs a sign-in');
});

test('push: not set up -> the app is told so, nothing else changes', async () => {
  const hub = await startHub({ FIREBASE_ANDROID_CONFIG: '', FIREBASE_SERVICE_ACCOUNT: '' });
  const token = await hub.founder();
  const as = (method, path, body) => hub.call(method, path, body, { token });
  assert.deepStrictEqual((await as('GET', '/push/config')).body, { enabled: false });
  assert.strictEqual((await as('POST', '/push/devices', { token: 'x'.repeat(40) })).status, 409);
  assert.strictEqual((await as('POST', '/push/test')).status, 409);
  const st = (await as('GET', '/push/status')).body;
  assert.strictEqual(st.configured, false);
});

test('push: alerts go to the right phones through FCM; dead tokens and signed-out phones are dropped', async () => {
  // A stand-in for Google: the OAuth token endpoint and FCM's send endpoint.
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sent = [];
  let tokenCalls = 0;
  const google = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/token') {
        tokenCalls += 1;
        const assertion = new URLSearchParams(raw).get('assertion');
        const [h, c, s] = assertion.split('.');
        const ok = crypto.createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url'));
        const claim = JSON.parse(Buffer.from(c, 'base64url').toString());
        res.writeHead(ok && claim.scope.includes('firebase.messaging') ? 200 : 400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(ok ? { access_token: 'ya29.test', expires_in: 3599 } : { error: 'invalid_grant' }));
      }
      const m = req.url.match(/^\/v1\/projects\/([^/]+)\/messages:send$/);
      if (m && req.headers.authorization === 'Bearer ya29.test') {
        const body = JSON.parse(raw);
        if (body.message.token.startsWith('gone')) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.', details: [{ errorCode: 'UNREGISTERED' }] } }));
        }
        sent.push({ project: m[1], ...body.message });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ name: `projects/${m[1]}/messages/1` }));
      }
      res.writeHead(401); res.end('{}');
    });
  });
  await new Promise((r) => google.listen(0, '127.0.0.1', r));
  const g = `http://127.0.0.1:${google.address().port}`;
  const androidConfig = {
    project_info: { project_number: '123456789012', project_id: 'nextup-hub-test' },
    client: [
      { client_info: { mobilesdk_app_id: '1:123:android:other', android_client_info: { package_name: 'com.example.other' } }, api_key: [{ current_key: 'other' }] },
      { client_info: { mobilesdk_app_id: '1:123456789012:android:abc', android_client_info: { package_name: 'com.nextuprobotics.hub' } }, api_key: [{ current_key: 'AIzaTest' }] },
    ],
  };
  const account = { type: 'service_account', project_id: 'nextup-hub-test', client_email: 'firebase-adminsdk@nextup-hub-test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: `${g}/token` };
  const hub = await startHub({
    FIREBASE_ANDROID_CONFIG: JSON.stringify(androidConfig),
    // base64 works too (some people paste it that way)
    FIREBASE_SERVICE_ACCOUNT: Buffer.from(JSON.stringify(account)).toString('base64'),
    FCM_API: g,
  });
  const founderToken = await hub.founder();
  const f = (method, path, body) => hub.call(method, path, body, { token: founderToken });
  const emp = await hub.person(founderToken, { name: 'Ravi', email: 'ravi@nextup.test', role: 'employee', team: 'Production' });
  const e = (method, path, body) => hub.call(method, path, body, { token: emp.token });

  // The app learns the public Firebase settings from the hub (no new APK when they change).
  const cfg = (await e('GET', '/push/config')).body;
  assert.deepStrictEqual(cfg, { enabled: true, projectId: 'nextup-hub-test', senderId: '123456789012', appId: '1:123456789012:android:abc', apiKey: 'AIzaTest' });

  const founderPhone = `fcm-founder-${'a'.repeat(140)}`;
  const empPhone = `fcm-ravi-${'b'.repeat(140)}`;
  assert.strictEqual((await f('POST', '/push/devices', { token: founderPhone, appVersion: '1.5.0', model: 'Pixel 8' })).status, 200);
  assert.strictEqual((await f('POST', '/push/devices', { token: `gone-${'c'.repeat(60)}` })).status, 200);
  assert.strictEqual((await e('POST', '/push/devices', { token: empPhone, appVersion: '1.5.0' })).status, 200);
  assert.strictEqual((await e('POST', '/push/devices', { token: 'short' })).status, 400);
  assert.strictEqual((await f('GET', '/push/status')).body.phones, 3);

  // A website enquiry: founders may see enquiries, employees may not.
  const before = sent.length;
  await hub.call('POST', '/contact', form(1));
  for (let i = 0; i < 50 && sent.length === before; i++) await wait(20);
  await wait(60);
  const got = sent.slice(before);
  assert.strictEqual(got.length, 1, JSON.stringify(got));
  assert.strictEqual(got[0].token, founderPhone);
  assert.strictEqual(got[0].project, 'nextup-hub-test');
  assert.strictEqual(got[0].android.priority, 'HIGH');
  assert.strictEqual(got[0].data.kind, 'enquiry');
  assert.match(got[0].data.title, /New enquiry ENQ-/);
  assert.ok(!got[0].notification, 'data only: the app draws it');
  Object.values(got[0].data).forEach((v) => assert.strictEqual(typeof v, 'string'));
  // The dead token was dropped.
  assert.strictEqual((await f('GET', '/push/status')).body.phones, 2);
  assert.strictEqual(tokenCalls, 1);

  // A ticket for named people (Ravi raises one: founders are told) reaches the founder's phone only.
  const b2 = sent.length;
  const t = await e('POST', '/tickets', { title: 'Gripper slips on the left part', subject: { kind: 'general' } });
  assert.ok(t.status < 300, JSON.stringify(t.body));
  for (let i = 0; i < 50 && sent.length === b2; i++) await wait(20);
  await wait(60);
  const got2 = sent.slice(b2);
  assert.ok(got2.length >= 1 && got2.every((m) => m.token === founderPhone), JSON.stringify(got2.map((m) => m.token)));
  assert.strictEqual(got2[0].data.kind, 'ticket');

  // Test button: only to your own phones.
  const tst = await e('POST', '/push/test');
  assert.strictEqual(tst.status, 200, JSON.stringify(tst.body));
  assert.strictEqual(sent[sent.length - 1].token, empPhone);
  assert.strictEqual(sent[sent.length - 1].data.kind, 'test');

  // Ravi signs out on his phone: it no longer gets anything.
  await e('POST', '/auth/logout');
  assert.strictEqual((await f('GET', '/push/status')).body.phones, 1);

  // The same phone signed in by someone else belongs to them now.
  const meena = await hub.person(founderToken, { name: 'Meena', email: 'meena@nextup.test', role: 'hr', team: 'People' });
  await hub.call('POST', '/push/devices', { token: founderPhone }, { token: meena.token });
  const mine = (await hub.call('GET', '/push/status', null, { token: meena.token })).body.mine;
  assert.strictEqual(mine.length, 1);
  assert.strictEqual((await f('GET', '/push/status')).body.mine.length, 0);

  // Taking it off.
  assert.strictEqual((await hub.call('DELETE', '/push/devices', { token: founderPhone }, { token: meena.token })).body.removed, 1);
  google.close();
});

test('push: a wrong file is reported, not a crash', async () => {
  const hub = await startHub({ FIREBASE_ANDROID_CONFIG: '{"project_info":{"project_id":"x","project_number":"1"},"client":[]}', FIREBASE_SERVICE_ACCOUNT: '{not json' });
  const token = await hub.founder();
  const st = (await hub.call('GET', '/push/status', null, { token })).body;
  assert.strictEqual(st.configured, false);
  assert.ok(st.problems.some((p) => /com\.nextuprobotics\.hub/.test(p)), JSON.stringify(st.problems));
  assert.ok(st.problems.some((p) => /FIREBASE_SERVICE_ACCOUNT/.test(p)));
});
