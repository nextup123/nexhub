'use strict';

/**
 * Delivery of client updates (1.20): WhatsApp and email.
 *
 * Each channel works in one of two modes, chosen from the server's settings (env vars, see README → Client updates):
 *
 *   WhatsApp
 *     cloud   WHATSAPP_TOKEN + WHATSAPP_PHONE_NUMBER_ID set: the hub sends through Meta's WhatsApp Business
 *             Cloud API. With WHATSAPP_TEMPLATE set, every message goes out as that approved template (works any
 *             time); photos follow as image messages, which WhatsApp only lets through if the client wrote to
 *             the business number in the last 24 hours. Without a template, a plain message (24 hours only).
 *     link    nothing set: the hub sends nothing itself. The dashboard opens WhatsApp with the text filled in
 *             (wa.me link; in the Android app, WhatsApp's own share screen with the photos).
 *
 *   Email
 *     brevo   BREVO_API_KEY  (free 300 emails a day; HTTPS, so it works on Render's free plan)
 *     resend  RESEND_API_KEY (needs your own domain verified at Resend)
 *     smtp    SMTP_URL, e.g. smtps://you%40gmail.com:app-password@smtp.gmail.com:465
 *             (Render's free plan blocks SMTP ports: use it only on a paid plan or another host)
 *     link    nothing set: the dashboard opens the mail app with the addresses, subject and text filled in.
 *   EMAIL_PROVIDER picks one when several keys are set. EMAIL_FROM is the sender ("Nextup Robotics <updates@…>");
 *   Brevo and Resend only accept a sender address you verified with them.
 *
 * Nothing here throws on a delivery problem: every send returns { status: 'sent' | 'failed', … } per recipient,
 * so one bad number never stops the rest. `fetchImpl` is injectable for the tests.
 */

const GRAPH = 'https://graph.facebook.com';

const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));

function settings(env = process.env) {
  const e = (k) => str(env[k], 4000);
  const waToken = e('WHATSAPP_TOKEN');
  const waPhone = e('WHATSAPP_PHONE_NUMBER_ID');
  const forced = e('EMAIL_PROVIDER').toLowerCase();
  const keys = { brevo: e('BREVO_API_KEY'), resend: e('RESEND_API_KEY'), smtp: e('SMTP_URL') };
  let emailMode = 'link';
  if (forced && forced !== 'link' && keys[forced]) emailMode = forced;
  else if (!forced) emailMode = keys.brevo ? 'brevo' : keys.resend ? 'resend' : keys.smtp ? 'smtp' : 'link';
  return {
    whatsapp: {
      mode: waToken && waPhone ? 'cloud' : 'link',
      token: waToken,
      phoneNumberId: waPhone,
      apiVersion: e('WHATSAPP_API_VERSION') || 'v24.0',
      template: e('WHATSAPP_TEMPLATE'),
      templateLang: e('WHATSAPP_TEMPLATE_LANG') || 'en',
      // The template has an image header: the first photo goes in it.
      templateImage: /^(1|true|yes|on)$/i.test(e('WHATSAPP_TEMPLATE_IMAGE')),
      verifyToken: e('WHATSAPP_VERIFY_TOKEN'),
      appSecret: e('WHATSAPP_APP_SECRET'),
    },
    email: {
      mode: emailMode,
      key: keys[emailMode] || '',
      from: e('EMAIL_FROM'),
      replyTo: e('EMAIL_REPLY_TO'),
    },
    // Numbers typed without a country code (10 digits, or starting with 0) get this one. India: 91.
    countryCode: (e('DEFAULT_COUNTRY_CODE') || '91').replace(/\D/g, '') || '91',
  };
}

/** A phone number as WhatsApp wants it: country code + number, digits only. '' if it cannot be one. */
function normalisePhone(raw, countryCode = '91') {
  let s = str(raw, 40);
  if (!s) return '';
  const plus = s.startsWith('+');
  let d = s.replace(/\D/g, '');
  if (!d) return '';
  if (plus) return d.length >= 8 && d.length <= 15 ? d : '';
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0') && d.length === 11) d = countryCode + d.slice(1);
  else if (d.length === 10) d = countryCode + d;
  return d.length >= 8 && d.length <= 15 ? d : '';
}

const EMAIL_RX = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/;
const normaliseEmail = (raw) => { const s = str(raw, 160).toLowerCase(); return EMAIL_RX.test(s) ? s : ''; };

/** "Name <a@b.c>" → { name, email } */
function parseFrom(from) {
  const m = /^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/.exec(from || '');
  return m ? { name: m[1].trim(), email: m[2].trim() } : { name: '', email: str(from, 160) };
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** WhatsApp template parameters may not hold new lines, tabs or more than 4 spaces in a row. */
const flatParam = (s, max = 1000) => String(s || '').replace(/\s*[\r\n\t]+\s*/g, ' · ').replace(/ {4,}/g, '   ').replace(/( · )+/g, ' · ').trim().slice(0, max) || '-';

/** What a failed Graph call says, in a line. Error 131047 = outside the 24 hour window. */
function graphError(body, status) {
  const err = body && body.error;
  if (!err) return `WhatsApp answered ${status}`;
  const code = err.code || err.error_subcode;
  if (code === 131047) return 'WhatsApp only allows this within 24 hours of the client\'s last message to your business number';
  if (code === 132001) return 'The WhatsApp template name or language is wrong, or it is not approved yet';
  if (code === 131030) return 'This number is not on the allowed test list of your WhatsApp app';
  if (code === 190) return 'The WhatsApp token has expired or is wrong (WHATSAPP_TOKEN)';
  return `${err.message || 'WhatsApp refused it'}${code ? ` (code ${code})` : ''}`.slice(0, 300);
}

function createMessenger({ env = process.env, fetchImpl = globalThis.fetch, companyName = 'Nextup Robotics', log = console } = {}) {
  const cfg = () => settings(env);

  // ── WhatsApp Cloud API ──────────────────────────────────────
  async function graph(path, body, isForm) {
    const w = cfg().whatsapp;
    const res = await fetchImpl(`${GRAPH}/${w.apiVersion}/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${w.token}`, ...(isForm ? {} : { 'Content-Type': 'application/json' }) },
      body: isForm ? body : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    return { ok: res.ok, status: res.status, json };
  }

  /** Uploads a photo once; its media id is then used for every recipient. */
  async function uploadMedia(photo) {
    const w = cfg().whatsapp;
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', photo.type);
    form.append('file', new Blob([Buffer.from(photo.data, 'base64')], { type: photo.type }), photo.name || 'photo.jpg');
    const r = await graph(`${w.phoneNumberId}/media`, form, true);
    if (!r.ok || !r.json?.id) throw new Error(graphError(r.json, r.status));
    return r.json.id;
  }

  /**
   * msg: { text, title, recordLabel, senderName, photos: [{ name, type, data }] }
   * recipients: [{ name, phone }] (phone already normalised). Returns [{ phone, name, status, messageId?, error?, photos? }].
   */
  async function sendWhatsApp(msg, recipients) {
    const w = cfg().whatsapp;
    if (w.mode !== 'cloud') return recipients.map((r) => ({ name: r.name, phone: r.phone, status: 'link' }));
    let mediaIds = [];
    let mediaError = '';
    if (msg.photos.length) {
      try { mediaIds = []; for (const p of msg.photos) mediaIds.push(await uploadMedia(p)); } catch (err) { mediaError = err.message; mediaIds = []; }
    }
    const fullText = [msg.title ? `*${msg.title}*` : '', msg.text, `— ${msg.senderName}, ${companyName}`].filter(Boolean).join('\n\n').slice(0, 4096);
    const out = [];
    for (const r of recipients) {
      const one = { name: r.name, phone: r.phone, status: 'failed' };
      try {
        let photosLeft = mediaIds;
        let first;
        if (w.template) {
          const components = [];
          if (w.templateImage && mediaIds[0]) { components.push({ type: 'header', parameters: [{ type: 'image', image: { id: mediaIds[0] } }] }); photosLeft = mediaIds.slice(1); }
          // Template body: {{1}} recipient name, {{2}} what it is about, {{3}} the message, {{4}} who sent it.
          components.push({ type: 'body', parameters: [flatParam(r.name || 'Sir/Madam', 60), flatParam(msg.title || msg.recordLabel, 200), flatParam(msg.text, 900), flatParam(msg.senderName, 60)].map((text) => ({ type: 'text', text })) });
          first = await graph(`${w.phoneNumberId}/messages`, { messaging_product: 'whatsapp', to: r.phone, type: 'template', template: { name: w.template, language: { code: w.templateLang }, components } });
        } else {
          first = await graph(`${w.phoneNumberId}/messages`, { messaging_product: 'whatsapp', to: r.phone, type: 'text', text: { body: fullText, preview_url: false } });
        }
        if (!first.ok) { one.error = graphError(first.json, first.status); out.push(one); continue; }
        one.status = 'sent';
        one.messageId = first.json?.messages?.[0]?.id || '';
        one.photos = { sent: 0, failed: 0, error: mediaError };
        for (let i = 0; i < photosLeft.length; i++) {
          const p = await graph(`${w.phoneNumberId}/messages`, { messaging_product: 'whatsapp', to: r.phone, type: 'image', image: { id: photosLeft[i] } });
          if (p.ok) one.photos.sent += 1;
          else { one.photos.failed += 1; one.photos.error = graphError(p.json, p.status); }
        }
        if (w.templateImage && w.template && mediaIds[0]) one.photos.sent += 1;
        if (mediaError) one.photos.failed = msg.photos.length;
      } catch (err) {
        one.error = `Could not reach WhatsApp: ${err.message}`.slice(0, 300);
      }
      out.push(one);
    }
    return out;
  }

  // ── Email ────────────────────────────────────────────────────
  function emailBody(msg, inlineCids) {
    const paras = escapeHtml(msg.text).split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${p.replace(/\n/g, '<br>')}</p>`).join('');
    const pics = inlineCids.length
      ? `<div style="margin:18px 0">${inlineCids.map((cid) => `<img src="cid:${cid}" alt="" style="max-width:100%;border-radius:8px;margin:0 0 10px;display:block">`).join('')}</div>`
      : (msg.photos.length ? `<p style="color:#667085;font-size:13px">${msg.photos.length} photo${msg.photos.length === 1 ? '' : 's'} attached.</p>` : '');
    const html = `<!doctype html><html><body style="margin:0;background:#f5f7fa;padding:24px;font-family:Segoe UI,Roboto,Arial,sans-serif;color:#1d2433">
<div style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #e4e8ee;border-radius:12px;padding:28px">
<div style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#1f6feb;font-weight:600;margin-bottom:6px">${escapeHtml(companyName)}</div>
<h2 style="margin:0 0 4px;font-size:20px">${escapeHtml(msg.title || 'Update')}</h2>
${msg.recordLabel ? `<div style="color:#667085;font-size:13px;margin-bottom:18px">${escapeHtml(msg.recordLabel)}</div>` : ''}
${paras}${pics}
<p style="margin:22px 0 0;color:#475467">— ${escapeHtml(msg.senderName)}<br>${escapeHtml(companyName)}${msg.senderPhone ? `<br>${escapeHtml(msg.senderPhone)}` : ''}</p>
</div></body></html>`;
    const text = `${msg.title || 'Update'}${msg.recordLabel ? `\n${msg.recordLabel}` : ''}\n\n${msg.text}\n\n— ${msg.senderName}\n${companyName}${msg.senderPhone ? `\n${msg.senderPhone}` : ''}`;
    return { html, text };
  }

  /**
   * One email to all recipients (they see each other, as with a normal email to the client's POC and owner).
   * Returns { status, provider, messageId?, error? }.
   */
  async function sendEmail(msg, recipients) {
    const e = cfg().email;
    if (e.mode === 'link') return { status: 'link', provider: 'link' };
    const from = e.from || '';
    if (!from) return { status: 'failed', provider: e.mode, error: 'EMAIL_FROM is not set on the server' };
    const sender = parseFrom(from);
    const replyTo = msg.replyTo || e.replyTo || '';
    const subject = (msg.title || `Update from ${companyName}`).slice(0, 200);
    const files = msg.photos.map((p, i) => ({ ...p, cid: `photo${i + 1}@nextup`, filename: p.name || `photo-${i + 1}.jpg` }));
    try {
      if (e.mode === 'brevo') {
        const { html, text } = emailBody(msg, []);
        const res = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: { 'api-key': e.key, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({
            sender: { name: sender.name || companyName, email: sender.email }, to: recipients.map((r) => ({ email: r.email, ...(r.name ? { name: r.name } : {}) })),
            subject, htmlContent: html, textContent: text, ...(replyTo ? { replyTo: { email: replyTo } } : {}),
            ...(files.length ? { attachment: files.map((f) => ({ name: f.filename, content: f.data })) } : {}),
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) return { status: 'failed', provider: 'brevo', error: `Brevo: ${body.message || res.status}`.slice(0, 300) };
        return { status: 'sent', provider: 'brevo', messageId: body.messageId || '' };
      }
      if (e.mode === 'resend') {
        const { html, text } = emailBody(msg, files.map((f) => f.cid));
        const res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${e.key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from, to: recipients.map((r) => r.email), subject, html, text, ...(replyTo ? { reply_to: replyTo } : {}),
            ...(files.length ? { attachments: files.map((f) => ({ filename: f.filename, content: f.data, content_id: f.cid })) } : {}),
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) return { status: 'failed', provider: 'resend', error: `Resend: ${body.message || res.status}`.slice(0, 300) };
        return { status: 'sent', provider: 'resend', messageId: body.id || '' };
      }
      // SMTP
      let nodemailer;
      try { nodemailer = require('nodemailer'); } catch { return { status: 'failed', provider: 'smtp', error: 'nodemailer is not installed (npm install)' }; }
      const { html, text } = emailBody(msg, files.map((f) => f.cid));
      const transport = nodemailer.createTransport(e.key, { connectionTimeout: 15000, greetingTimeout: 15000 });
      const info = await transport.sendMail({
        from, to: recipients.map((r) => (r.name ? { name: r.name, address: r.email } : r.email)), subject, html, text, ...(replyTo ? { replyTo } : {}),
        attachments: files.map((f) => ({ filename: f.filename, content: Buffer.from(f.data, 'base64'), contentType: f.type, cid: f.cid })),
      });
      return { status: 'sent', provider: 'smtp', messageId: info.messageId || '' };
    } catch (err) {
      const why = /ETIMEDOUT|ECONNREFUSED|ENETUNREACH|timeout/i.test(err.message) && e.mode === 'smtp'
        ? 'The mail server could not be reached (Render\'s free plan blocks SMTP; use BREVO_API_KEY instead)' : err.message;
      log.warn?.(`client update email failed: ${err.message}`);
      return { status: 'failed', provider: e.mode, error: String(why).slice(0, 300) };
    }
  }

  /** What the dashboard is told (no secrets). */
  function publicConfig() {
    const s = cfg();
    return {
      whatsapp: { mode: s.whatsapp.mode, template: s.whatsapp.mode === 'cloud' ? s.whatsapp.template || '' : '', templateImage: s.whatsapp.templateImage },
      email: { mode: s.email.mode, from: s.email.mode === 'link' ? '' : s.email.from, fromMissing: s.email.mode !== 'link' && !s.email.from },
      countryCode: s.countryCode,
    };
  }

  return { settings: cfg, sendWhatsApp, sendEmail, publicConfig, emailBody };
}

module.exports = { createMessenger, settings, normalisePhone, normaliseEmail, flatParam, parseFrom, graphError };
