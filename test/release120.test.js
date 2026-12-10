'use strict';

// Hub 1.20: client updates. Compose a message with photos on any record (project, robot, bug, ticket, client,
// enquiry), pick saved recipients, send by WhatsApp, email or both; every send is kept on the record.
// Meta and Brevo are not called: a fake fetch stands in for them and records what would have been sent.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { startHub, stopAll } = require('./helpers');
const { createMessenger, normalisePhone, flatParam } = require('../src/messaging');

test.after(stopAll);

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function fakeProviders({ failPhones = [], windowClosedPhones = [] } = {}) {
  const calls = [];
  let n = 0;
  async function fetchImpl(url, opts) {
    const isForm = typeof opts.body !== 'string';
    const body = isForm ? null : JSON.parse(opts.body);
    calls.push({ url, headers: opts.headers, body, isForm });
    const reply = (status, json) => ({ ok: status < 300, status, json: async () => json });
    if (url.includes('graph.facebook.com') && url.endsWith('/media')) return reply(200, { id: `media-${++n}` });
    if (url.includes('graph.facebook.com') && url.endsWith('/messages')) {
      if (failPhones.includes(body.to)) return reply(400, { error: { message: 'Invalid parameter', code: 100 } });
      if (body.type === 'image' && windowClosedPhones.includes(body.to)) return reply(400, { error: { message: 'Re-engagement message', code: 131047 } });
      return reply(200, { messages: [{ id: `wamid.${++n}` }] });
    }
    if (url.includes('api.brevo.com')) return reply(201, { messageId: `<brevo-${++n}@x>` });
    if (url.includes('api.resend.com')) return reply(200, { id: `resend-${++n}` });
    return reply(404, {});
  }
  return { calls, fetchImpl };
}

async function company(env = {}, providers = fakeProviders()) {
  const messenger = createMessenger({ env, fetchImpl: providers.fetchImpl, companyName: 'Nextup Robotics' });
  const hub = await startHub({ messenger, rawEnv: env });
  const founder = { token: await hub.founder() };
  const lead = await hub.person(founder.token, { name: 'Anil', email: 'anil@nextup.test', role: 'lead', team: 'Projects' });
  const ravi = await hub.person(founder.token, { name: 'Ravi', email: 'ravi@nextup.test', role: 'employee', team: 'Projects' });
  const sara = await hub.person(founder.token, { name: 'Sara', email: 'sara@nextup.test', role: 'employee', team: 'Software' });
  const as = (who) => (method, path, body, headers) => hub.call(method, path, body, { token: who.token, headers });
  const p = (await as(lead)('POST', '/projects', { name: 'Press tending', customer: { company: 'Verma CNC Works', contactName: 'Suresh', contactPhone: '098100 11111' }, team: [{ userId: ravi.user._id }] })).body.project;
  await as(lead)('PATCH', `/clients/${p.clientId}`, { contacts: [{ name: 'Mr. Verma', role: 'Owner', phone: '+91 98100 00000', email: 'owner@verma.example' }, { name: 'Priya', role: 'POC', phone: '9810022222', email: 'priya@verma.example' }] });
  return { hub, founder, lead, ravi, sara, as, project: p, providers };
}

async function photo(as, who) {
  const r = await as(who)('POST', '/updates/photos', { name: 'cell.png', type: 'image/png', data: PNG, thumb: PNG, width: 1, height: 1 });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  return r.body.photo.id;
}

test('phone numbers become WhatsApp numbers; template text loses new lines', () => {
  assert.strictEqual(normalisePhone('098100 11111'), '919810011111');
  assert.strictEqual(normalisePhone('98100-11111'), '919810011111');
  assert.strictEqual(normalisePhone('+971 50 123 4567'), '971501234567');
  assert.strictEqual(normalisePhone('0044 20 7946 0000'), '442079460000');
  assert.strictEqual(normalisePhone('12345'), '');
  assert.strictEqual(flatParam('Done.\n\nNeed:\n- air line\t ok'), 'Done. · Need: · - air line · ok');
});

test('link mode (nothing set up): record kept, wa.me and mailto links, opened marks', async () => {
  const { as, lead, project, providers } = await company({});
  const cfg = (await as(lead)('GET', '/updates/config')).body;
  assert.strictEqual(cfg.whatsapp.mode, 'link');
  assert.strictEqual(cfg.email.mode, 'link');

  const subj = (await as(lead)('GET', `/updates/subject?kind=project&id=${project._id}`)).body;
  assert.strictEqual(subj.canSend, true);
  const phones = subj.contacts.map((c) => c.phone).sort();
  assert.deepStrictEqual(phones, ['919810000000', '919810011111', '919810022222'], 'site contact + client contacts, numbers cleaned');

  const r = await as(lead)('POST', '/updates', {
    subject: { kind: 'project', id: project._id }, channels: ['whatsapp', 'email'], title: 'Cell 2 wiring done',
    text: 'Wiring of cell 2 is finished.\nWe need compressed air at 6 bar before we can run the robot.',
    recipients: subj.contacts.filter((c) => c.role !== 'Site contact'),
  });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.match(r.body.update.ref, /^UPD-\d+$/);
  assert.strictEqual(r.body.update.whatsapp.status, 'link');
  assert.strictEqual(r.body.update.email.status, 'link');
  assert.strictEqual(r.body.links.whatsapp.length, 2);
  assert.match(r.body.links.whatsapp[0].url, /^https:\/\/wa\.me\/91981000\d{4}\?text=/);
  assert.ok(decodeURIComponent(r.body.links.whatsapp[0].url).includes('compressed air'));
  assert.match(r.body.links.email, /^mailto:owner%40verma\.example,priya%40verma\.example\?subject=Cell%202/);
  assert.strictEqual(providers.calls.length, 0, 'nothing sent by the hub');

  const id = r.body.update._id;
  const o = await as(lead)('POST', `/updates/${id}/opened`, { channel: 'whatsapp', phone: '9810000000' });
  assert.deepStrictEqual(o.body.update.whatsapp.results.map((x) => x.status), ['opened', 'link']);
  const e = await as(lead)('POST', `/updates/${id}/opened`, { channel: 'email' });
  assert.strictEqual(e.body.update.email.status, 'opened');

  const log = await as(lead)('GET', `/updates?kind=project&id=${project._id}`);
  assert.strictEqual(log.body.total, 1);
});

test('WhatsApp Cloud API with a template + Brevo email: photos uploaded once, per-person results', async () => {
  const providers = fakeProviders({ failPhones: ['919810022222'], windowClosedPhones: ['919810000000'] });
  const env = { WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '1111', WHATSAPP_TEMPLATE: 'project_update', BREVO_API_KEY: 'bk', EMAIL_FROM: 'Nextup Robotics <updates@nextup.example>' };
  const { as, lead, project } = await company(env, providers);
  const cfg = (await as(lead)('GET', '/updates/config')).body;
  assert.strictEqual(cfg.whatsapp.mode, 'cloud');
  assert.strictEqual(cfg.email.mode, 'brevo');
  assert.ok(!JSON.stringify(cfg).includes('tok') && !JSON.stringify(cfg).includes('"bk"'), 'no secrets');

  const p1 = await photo(as, lead);
  const p2 = await photo(as, lead);
  const r = await as(lead)('POST', '/updates', {
    subject: { kind: 'project', id: project._id }, channels: ['whatsapp', 'email'], title: 'Cell 2 wiring done', text: 'Line one.\nLine two.', photoIds: [p1, p2],
    recipients: [{ name: 'Mr. Verma', phone: '+91 98100 00000', email: 'owner@verma.example' }, { name: 'Priya', phone: '9810022222', email: 'priya@verma.example' }, { name: 'Accounts', email: 'accounts@verma.example' }],
  });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  const u = r.body.update;
  assert.strictEqual(u.whatsapp.status, 'partly');
  const [verma, priya] = u.whatsapp.results;
  assert.strictEqual(verma.status, 'sent');
  assert.match(verma.messageId, /^wamid\./);
  assert.strictEqual(verma.photos.failed, 2);
  assert.match(verma.photos.error, /24 hours/);
  assert.strictEqual(priya.status, 'failed');
  assert.strictEqual(u.email.status, 'sent');
  assert.strictEqual(u.email.provider, 'brevo');
  assert.deepStrictEqual(u.email.to, ['owner@verma.example', 'priya@verma.example', 'accounts@verma.example']);

  const media = providers.calls.filter((c) => c.url.endsWith('/media'));
  assert.strictEqual(media.length, 2, 'each photo uploaded once for everyone');
  const tpl = providers.calls.find((c) => c.body?.type === 'template');
  assert.strictEqual(tpl.body.template.name, 'project_update');
  assert.deepStrictEqual(tpl.body.template.components[0].parameters.map((x) => x.text), ['Mr. Verma', 'Cell 2 wiring done', 'Line one. · Line two.', 'Anil']);
  assert.strictEqual(tpl.headers.Authorization, 'Bearer tok');
  const mail = providers.calls.find((c) => c.url.includes('brevo'));
  assert.strictEqual(mail.body.sender.email, 'updates@nextup.example');
  assert.strictEqual(mail.body.attachment.length, 2);
  assert.strictEqual(mail.body.replyTo.email, 'anil@nextup.test', 'client replies go to the sender');
  assert.ok(mail.body.htmlContent.includes('Line one.<br>Line two.'));

  // Retry only the failed WhatsApp number.
  const before = providers.calls.length;
  const again = await as(lead)('POST', `/updates/${u._id}/retry`, { channel: 'whatsapp' });
  assert.strictEqual(again.status, 200);
  const tos = providers.calls.slice(before).filter((c) => c.body?.to).map((c) => c.body.to);
  assert.deepStrictEqual([...new Set(tos)], ['919810022222']);

  // Delivery receipts from Meta's webhook.
  const hook = await as(lead)('POST', '/whatsapp/webhook', { entry: [{ changes: [{ value: { statuses: [{ id: verma.messageId, status: 'delivered' }] } }] }] });
  assert.strictEqual(hook.status, 404, 'no webhook until WHATSAPP_VERIFY_TOKEN / APP_SECRET is set');
});

test('webhook: verify handshake, signature check, read receipts', async () => {
  const env = { WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '1111', WHATSAPP_VERIFY_TOKEN: 'v-123', WHATSAPP_APP_SECRET: 'shh' };
  const { hub, as, lead, project } = await company(env);
  const v = await hub.call('GET', '/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=v-123&hub.challenge=42');
  assert.strictEqual(v.body, '42');
  assert.strictEqual((await hub.call('GET', '/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42')).status, 403);

  const r = await as(lead)('POST', '/updates', { subject: { kind: 'project', id: project._id }, channels: ['whatsapp'], text: 'Robot is running.', recipients: [{ name: 'Priya', phone: '9810022222' }] });
  assert.strictEqual(r.body.update.whatsapp.results[0].status, 'sent', 'no template: plain text message');
  const wamid = r.body.update.whatsapp.results[0].messageId;
  const payload = JSON.stringify({ entry: [{ changes: [{ value: { statuses: [{ id: wamid, status: 'read' }] } }] }] });
  const sign = (s) => `sha256=${crypto.createHmac('sha256', s).update(payload).digest('hex')}`;
  const post = (sig) => fetch(`${hub.base}/whatsapp/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body: payload });
  assert.strictEqual((await post(sign('wrong'))).status, 401);
  assert.strictEqual((await post(sign('shh'))).status, 200);
  const got = await as(lead)('GET', `/updates/${r.body.update._id}`);
  assert.strictEqual(got.body.update.whatsapp.results[0].delivery, 'read');
});

test('who may send, who sees numbers; saved groups', async () => {
  const { as, lead, ravi, sara, project, hub, founder } = await company({ RESEND_API_KEY: 'rk', EMAIL_FROM: 'updates@nextup.example' });
  // Ravi is on the project team: he may send on it and on its robots, and sees the client's contacts.
  const unit = (await as(lead)('POST', '/units', { model: 'NexC5', projectId: project._id })).body.unit;
  const s1 = (await as(ravi)('GET', `/updates/subject?kind=robot&id=${unit._id}`)).body;
  assert.strictEqual(s1.canSend, true);
  assert.ok(s1.contacts.length >= 2);
  // Sara is not: she can read the record's log but not send, and sees no numbers.
  const s2 = (await as(sara)('GET', `/updates/subject?kind=project&id=${project._id}`)).body;
  assert.strictEqual(s2.canSend, false);
  assert.deepStrictEqual(s2.contacts, []);
  const refused = await as(sara)('POST', '/updates', { subject: { kind: 'project', id: project._id }, channels: ['email'], text: 'x', recipients: [{ email: 'a@b.example' }] });
  assert.strictEqual(refused.status, 403);

  // Send and save the list as a group for this client.
  const sent = await as(ravi)('POST', '/updates', {
    subject: { kind: 'robot', id: unit._id }, channels: ['email'], title: 'Robot delivered', text: 'Your NexC5 reached the site.',
    recipients: [{ name: 'Priya', email: 'priya@verma.example', phone: '9810022222' }, { name: 'Mr. Verma', email: 'owner@verma.example' }], saveGroup: { name: 'Verma POC + owner' },
  });
  assert.strictEqual(sent.status, 201, JSON.stringify(sent.body));
  assert.strictEqual(sent.body.update.email.provider, 'resend');
  assert.strictEqual(sent.body.update.whatsapp, undefined, 'email only');
  assert.strictEqual(sent.body.savedGroup.clientId, project.clientId);

  const s3 = (await as(lead)('GET', `/updates/subject?kind=project&id=${project._id}`)).body;
  assert.strictEqual(s3.groups[0].name, 'Verma POC + owner');
  assert.strictEqual(s3.groups[0].forThisClient, true);
  assert.strictEqual(s3.groups[0].members.length, 2);
  assert.deepStrictEqual((await as(sara)('GET', '/update-groups')).body.groups, [], 'groups hold numbers: not for people outside the client\'s projects');
  const g = s3.groups[0];
  const edit = await as(lead)('PUT', `/update-groups/${g._id}`, { name: g.name, members: [...g.members, { name: 'Site', phone: 'abc' }] });
  assert.strictEqual(edit.status, 400, 'a bad number is refused, not dropped');
  assert.strictEqual((await as(sara)('DELETE', `/update-groups/${g._id}`)).status, 403);

  // Sara sees the robot's log, without addresses.
  const log = (await as(sara)('GET', `/updates?kind=robot&id=${unit._id}`)).body;
  assert.strictEqual(log.total, 1);
  assert.strictEqual(log.updates[0].recipients[0].email, undefined);
  assert.strictEqual(log.updates[0].recipients[0].name, 'Priya');
  assert.strictEqual(log.updates[0].canSend, false);

  // Ticket, bug and enquiry records work too.
  const t = (await as(lead)('POST', '/tickets', { type: 'service', title: 'Gripper service', subject: { kind: 'project', id: project._id } })).body.ticket;
  const st = (await as(lead)('GET', `/updates/subject?kind=ticket&id=${t._id}`)).body;
  assert.strictEqual(st.subject.clientName, 'Verma CNC Works');
  assert.ok(st.contacts.some((c) => c.email === 'owner@verma.example'));
  await hub.call('POST', '/contact', { name: 'Kiran', email: 'kiran@acme.example', phone: '9000000001', message: 'Need a quote for two cobots' }, { ip: '198.51.100.9' });
  const enq = (await as(lead)('GET', '/contact-submissions')).body;
  const ref = enq.submissions[0].ref;
  const se = (await as(lead)('GET', `/updates/subject?kind=enquiry&id=${ref}`)).body;
  assert.strictEqual(se.contacts[0].phone, '919000000001');
  assert.strictEqual((await as(lead)('GET', '/updates/subject?kind=bug&id=MAIN-999')).status, 404);

  // Photos: only the uploader until sent; a photo cannot be borrowed by someone else.
  const pid = await photo(as, lead);
  assert.strictEqual((await as(sara)('GET', `/update-photos/${pid}`)).status, 404);
  const borrow = await as(ravi)('POST', '/updates', { subject: { kind: 'project', id: project._id }, channels: ['email'], text: 'x', photoIds: [pid], recipients: [{ email: 'a@b.example' }] });
  assert.strictEqual(borrow.status, 400);

  // Everything view: managers see all sends, an employee only theirs.
  assert.strictEqual((await as({ token: founder.token })('GET', '/updates')).body.total, 1);
  assert.strictEqual((await as(sara)('GET', '/updates')).body.total, 0);
});

test('validation: channel, recipients, message', async () => {
  const { as, lead, project } = await company({});
  const base = { subject: { kind: 'project', id: project._id }, text: 'Hello', recipients: [{ name: 'A', phone: '9810000000' }] };
  assert.strictEqual((await as(lead)('POST', '/updates', { ...base, channels: [] })).status, 400);
  assert.strictEqual((await as(lead)('POST', '/updates', { ...base, channels: ['email'] })).status, 400, 'nobody has an email');
  assert.strictEqual((await as(lead)('POST', '/updates', { ...base, channels: ['whatsapp'], text: '' })).status, 400);
  assert.strictEqual((await as(lead)('POST', '/updates', { ...base, channels: ['whatsapp'], recipients: [{ name: 'X', phone: '12' }] })).status, 400);
  assert.strictEqual((await as(lead)('POST', '/updates', { ...base, channels: ['whatsapp'], subject: { kind: 'project', id: 'nope' } })).status, 404);
  const ok = await as(lead)('POST', '/updates', { ...base, channels: ['whatsapp'], subject: { kind: 'general' } });
  assert.strictEqual(ok.status, 201, 'a general update is fine for managers');
});

test('1.21: the person in charge of a project (or of a ticket) sends client updates', async () => {
  const { as, lead, sara, project } = await company({});
  const s0 = (await as(sara)('GET', `/updates/subject?kind=project&id=${project._id}`)).body;
  assert.strictEqual(s0.canSend, false);
  // Made person in charge: joins the team and may send, with the client's contacts.
  const r = await as(lead)('PATCH', `/projects/${project._id}`, { inChargeId: sara.user._id });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.project.inChargeName, 'Sara');
  assert.ok(r.body.project.team.some((m) => m.userId === sara.user._id && m.role === 'In charge'));
  assert.strictEqual((await as(sara)('GET', `/projects/${project._id}`)).body.project.inCharge, true);
  const s1 = (await as(sara)('GET', `/updates/subject?kind=project&id=${project._id}`)).body;
  assert.strictEqual(s1.canSend, true);
  assert.ok(s1.contacts.some((c) => c.email === 'owner@verma.example'));
  const sent = await as(sara)('POST', '/updates', { subject: { kind: 'project', id: project._id }, channels: ['whatsapp'], text: 'Cell is running.', recipients: [s1.contacts[0]] });
  assert.strictEqual(sent.status, 201);
  // Taken off the team: no longer in charge.
  const off = await as(lead)('PATCH', `/projects/${project._id}`, { team: r.body.project.team.filter((m) => m.userId !== sara.user._id) });
  assert.strictEqual(off.body.project.inChargeId, null);
  assert.strictEqual((await as(lead)('PATCH', `/projects/${project._id}`, { inChargeId: 'nobody' })).status, 400);

  // A ticket's person in charge sends on that ticket while it is open.
  const t = (await as(lead)('POST', '/tickets', { type: 'service', title: 'Gripper service', subject: { kind: 'client', id: project.clientId }, ownerId: sara.user._id })).body.ticket;
  assert.strictEqual(t.ownerId, sara.user._id, JSON.stringify(t).slice(0, 200));
  const st = (await as(sara)('GET', `/updates/subject?kind=ticket&id=${t._id}`)).body;
  assert.strictEqual(st.canSend, true);
  assert.ok(st.contacts.length >= 2, 'the client\'s contacts');
});
