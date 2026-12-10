'use strict';

/**
 * How a check-in proves where it came from (since 1.19).
 *
 *  - In the office: the request must come from the office Wi-Fi's public address. HR keeps the list of
 *    office addresses in HR → Policy → Attendance (one address like 49.36.120.7, or a range like
 *    49.36.120.0/29 when the line has several), so a new address from the internet provider is a
 *    two-click change, not a server setting. Every such record says method "office_ip" and keeps the address.
 *  - Outside (customer site, work from home): the phone sends its location (lat, lng, accuracy) and it is
 *    kept with the check-in, method "gps". HR may list known places (the office, customer sites) with a
 *    radius: each GPS check-in records the nearest place and how far it was. By default a check-in far
 *    from every place is accepted and flagged ("log"); HR can switch to "near_place" to refuse it instead.
 *  - Office Wi-Fi down or the address changed: an "office" check-in from the phone whose location is
 *    inside a place marked as an office is accepted as method "gps".
 *
 * Where the visitor's address comes from (ATTENDANCE_IP_FROM):
 *   auto (default)    CF-Connecting-IP when the request has it (Render sits behind Cloudflare, which
 *                     replaces that header with the real address), otherwise Express's req.ip (trust proxy).
 *   req.ip            only Express's req.ip (set TRUST_PROXY to the number of proxies in front).
 *   cf-connecting-ip | true-client-ip | x-real-ip   that header only.
 *   xff:N             the Nth address from the right of X-Forwarded-For (xff:1 = the last one).
 * GET /attendance/network shows HR every candidate, so this can be checked once from the office.
 */

const net = require('net');

const PLACE_KINDS = ['office', 'site'];
const GPS_RULES = ['log', 'near_place'];
const DEFAULT_ATTENDANCE = {
  officeNetworks: [],          // [{ ip: '49.36.120.7' | '49.36.120.0/29', label }]
  officeNeedsNetwork: true,    // an office check-in must come from one of them (while the list is empty: allowed, marked "unverified")
  outsideNeedsLocation: true,  // site / work from home check-ins must send the phone's location
  gpsRule: 'log',              // log: accept anywhere, flag far ones · near_place: refuse when far from every place
  maxAccuracyM: 1000,          // a fix less accurate than this is flagged "low accuracy"
  places: [],                  // [{ name, kind: office|site, lat, lng, radiusM }]
};

const str = (v, max) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));

/** Plain address: no IPv6 brackets or port, IPv4-mapped IPv6 (::ffff:1.2.3.4) as IPv4. */
function cleanIp(v) {
  let s = str(v, 80).split(',')[0].trim();
  if (!s) return '';
  if (s.startsWith('[')) s = s.slice(1, s.indexOf(']') > 0 ? s.indexOf(']') : undefined);
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(s)) s = s.replace(/:\d+$/, '');
  s = s.replace(/^::ffff:(?=\d{1,3}(\.\d{1,3}){3}$)/i, '');
  return net.isIP(s) ? s.toLowerCase() : '';
}

const ipv4ToInt = (ip) => ip.split('.').reduce((n, p) => (n * 256) + Number(p), 0);

/** Expands an IPv6 address to 8 groups of 16-bit numbers. */
function ipv6Groups(ip) {
  let [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  let t = tail !== undefined ? (tail ? tail.split(':') : []) : [];
  // An embedded IPv4 at the end (::ffff:1.2.3.4 that was not mapped above, 64:ff9b::1.2.3.4)
  const last = (tail !== undefined ? t : h);
  if (last.length && last[last.length - 1].includes('.')) {
    const v4 = last.pop();
    const n = ipv4ToInt(v4);
    last.push(((n >>> 16) & 0xffff).toString(16), (n & 0xffff).toString(16));
  }
  if (tail === undefined) t = [];
  const fill = 8 - h.length - t.length;
  return [...h, ...Array(Math.max(0, fill)).fill('0'), ...t].map((g) => parseInt(g || '0', 16));
}

/** Checks an entry HR typed: "1.2.3.4", "1.2.3.0/29", "2401:4900::/48". Returns the clean form or ''. */
function cleanNetwork(v) {
  const s = str(v, 80).replace(/\s+/g, '');
  const [addr, bits, extra] = s.split('/');
  if (extra !== undefined) return '';
  const ip = cleanIp(addr);
  if (!ip) return '';
  if (bits === undefined) return ip;
  if (!/^\d{1,3}$/.test(bits)) return '';
  const b = Number(bits);
  const max = net.isIPv4(ip) ? 32 : 128;
  if (b < (max === 32 ? 8 : 16) || b > max) return ''; // never a whole chunk of the internet
  return b === max ? ip : `${ip}/${b}`;
}

/** True when the address is the network entry (exact address or inside the range). */
function ipMatches(ip, entry) {
  const a = cleanIp(ip);
  if (!a) return false;
  const [addr, bitsStr] = String(entry).split('/');
  const e = cleanIp(addr);
  if (!e || net.isIP(a) !== net.isIP(e)) return false;
  if (bitsStr === undefined) return a === e;
  const bits = Number(bitsStr);
  if (net.isIPv4(a)) {
    if (bits === 0) return true;
    const mask = bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0;
    return ((ipv4ToInt(a) & mask) >>> 0) === ((ipv4ToInt(e) & mask) >>> 0);
  }
  const x = ipv6Groups(a);
  const y = ipv6Groups(e);
  let left = bits;
  for (let i = 0; i < 8 && left > 0; i++) {
    const take = Math.min(16, left);
    const mask = take === 16 ? 0xffff : (0xffff << (16 - take)) & 0xffff;
    if ((x[i] & mask) !== (y[i] & mask)) return false;
    left -= take;
  }
  return true;
}

/** Every place the visitor's address could be read from, for the check in GET /attendance/network. */
function addressCandidates(req) {
  const xff = String(req.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    reqIp: cleanIp(req.ip),
    socket: cleanIp(req.socket && req.socket.remoteAddress),
    cfConnectingIp: cleanIp(req.get('cf-connecting-ip')),
    trueClientIp: cleanIp(req.get('true-client-ip')),
    xRealIp: cleanIp(req.get('x-real-ip')),
    forwardedFor: xff.slice(-8),
  };
}

/** The visitor's public address, as chosen by ATTENDANCE_IP_FROM. Returns { ip, source }. */
function clientAddress(req, config = {}) {
  const how = String(config.ATTENDANCE_IP_FROM || 'auto').trim().toLowerCase();
  const header = (name) => ({ ip: cleanIp(req.get(name)), source: name });
  if (how === 'req.ip') return { ip: cleanIp(req.ip), source: 'req.ip' };
  if (['cf-connecting-ip', 'true-client-ip', 'x-real-ip'].includes(how)) return header(how);
  const m = /^xff:(\d{1,2})$/.exec(how);
  if (m) {
    const list = String(req.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const n = Number(m[1]);
    return { ip: n >= 1 && n <= list.length ? cleanIp(list[list.length - n]) : '', source: how };
  }
  const cf = cleanIp(req.get('cf-connecting-ip'));
  if (cf) return { ip: cf, source: 'cf-connecting-ip' };
  return { ip: cleanIp(req.ip), source: 'req.ip' };
}

/** Which office network (if any) the address belongs to. */
function officeNetworkOf(rules, ip) {
  if (!ip) return null;
  return (rules.officeNetworks || []).find((n) => ipMatches(ip, n.ip)) || null;
}

// ── Location ────────────────────────────────────────────────
const numIn = (v, lo, hi) => { const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };

/** The location a phone sent: { lat, lng, accuracyM, at } or null when missing or not a real position. */
function parseLocation(v) {
  if (!v || typeof v !== 'object') return null;
  const lat = numIn(v.lat ?? v.latitude, -90, 90);
  const lng = numIn(v.lng ?? v.lon ?? v.longitude, -180, 180);
  if (lat === null || lng === null) return null;
  if (lat === 0 && lng === 0) return null; // "null island": a phone that has no fix yet
  const acc = numIn(v.accuracy ?? v.accuracyM, 0, 1e6);
  const at = v.at || v.timestamp ? new Date(v.at || v.timestamp) : null;
  return {
    lat: Math.round(lat * 1e6) / 1e6,
    lng: Math.round(lng * 1e6) / 1e6,
    accuracyM: acc === null ? null : Math.round(acc),
    at: at && !Number.isNaN(at.getTime()) ? at : null,
  };
}

/** Distance in metres between two points (haversine). */
function distanceM(a, b) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
}

/** The nearest known place: { name, kind, distanceM, inside } or null when HR has listed none. */
function nearestPlace(rules, loc, { kind } = {}) {
  let best = null;
  for (const p of rules.places || []) {
    if (kind && p.kind !== kind) continue;
    const d = distanceM(loc, p);
    // A fix of ±80 m counts as inside a 200 m place when it is within 280 m (the phone may be right).
    const slack = Math.min(loc.accuracyM || 0, 500);
    const inside = d <= p.radiusM + slack;
    if (!best || d < best.distanceM) best = { name: p.name, kind: p.kind, distanceM: d, inside, radiusM: p.radiusM };
  }
  return best;
}

/** Checks the attendance part of HR's policy. Returns { value } or { error }. */
function normaliseAttendance(b, base = DEFAULT_ATTENDANCE) {
  const a = b && typeof b === 'object' ? b : {};
  const out = { ...DEFAULT_ATTENDANCE, ...structuredClone(base) };
  if (a.officeNetworks !== undefined) {
    if (!Array.isArray(a.officeNetworks) || a.officeNetworks.length > 30) return { error: 'Office networks must be a list (at most 30)' };
    const list = [];
    for (const n of a.officeNetworks) {
      const raw = typeof n === 'string' ? n : n?.ip;
      const ip = cleanNetwork(raw);
      if (!ip) return { error: `"${str(raw, 60)}" is not an internet address like 49.36.120.7 (or a range like 49.36.120.0/29)` };
      if (list.some((x) => x.ip === ip)) continue;
      list.push({ ip, label: str(typeof n === 'string' ? '' : n?.label, 60) });
    }
    out.officeNetworks = list;
  }
  if (a.officeNeedsNetwork !== undefined) out.officeNeedsNetwork = a.officeNeedsNetwork !== false;
  if (a.outsideNeedsLocation !== undefined) out.outsideNeedsLocation = a.outsideNeedsLocation !== false;
  if (a.gpsRule !== undefined) {
    if (!GPS_RULES.includes(a.gpsRule)) return { error: `GPS rule must be one of ${GPS_RULES.join(', ')}` };
    out.gpsRule = a.gpsRule;
  }
  if (a.maxAccuracyM !== undefined) {
    const v = numIn(a.maxAccuracyM, 10, 100000);
    if (v === null) return { error: 'Low accuracy above must be 10 to 100000 metres' };
    out.maxAccuracyM = Math.round(v);
  }
  if (a.places !== undefined) {
    if (!Array.isArray(a.places) || a.places.length > 100) return { error: 'Places must be a list (at most 100)' };
    const list = [];
    for (const p of a.places) {
      const name = str(p?.name, 80);
      if (!name) return { error: 'Every place needs a name' };
      const loc = parseLocation(p);
      if (!loc) return { error: `${name}: needs a real latitude and longitude` };
      const r = numIn(p.radiusM ?? 300, 25, 50000);
      if (r === null) return { error: `${name}: radius must be 25 to 50000 metres` };
      list.push({ name, kind: PLACE_KINDS.includes(p.kind) ? p.kind : 'site', lat: loc.lat, lng: loc.lng, radiusM: Math.round(r) });
    }
    out.places = list;
  }
  if (out.gpsRule === 'near_place' && !out.places.length) return { error: 'Add at least one place before refusing check-ins far from every place' };
  return { value: out };
}

module.exports = {
  DEFAULT_ATTENDANCE, PLACE_KINDS, GPS_RULES,
  cleanIp, cleanNetwork, ipMatches, addressCandidates, clientAddress, officeNetworkOf,
  parseLocation, distanceM, nearestPlace, normaliseAttendance,
};
