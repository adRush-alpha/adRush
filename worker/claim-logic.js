// Prize claims, monthly eligibility, and file checks.
// This file does not talk to Firebase, R2, or the network. worker/claim.js does.

import { DAY, OFF } from './game.js';

export { DAY, OFF };

export const FILE_KEEP_MS = 30 * DAY;
export const BUILD_DELAY_MS = 3 * 60 * 1000;
export const LINK_SECONDS = 10 * 60;
export const IMAGE_MAX = 1024 * 1024;
export const PDF_MAX = 2 * 1024 * 1024;
export const DEFAULT_PRIZES = [50, 20, 10];
export const DEFAULT_WINDOW_DAYS = 7;
export const DEFAULT_FIRST_ROUND = 20795;

// Placeholder until Legal drafts the real sentence. The app and the Worker
// must show this exact text. The Worker stores a hash of it.
export const CONSENT_TEXT = 'TODO-LEGAL: This sentence is a placeholder. Legal has not approved it. I consent to adRush storing a copy of my ID and my proof of banking in a private encrypted bucket so the prize can be checked and paid. Only the owner and the payout role can open the files. The files are deleted about 30 days after the prize is paid. My ID number is kept as the law requires for competition records.';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export function intEnv(value, fallback, min, max) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

export function claimDays(env) {
  return intEnv(env && env.CLAIM_WINDOW_DAYS, DEFAULT_WINDOW_DAYS, 1, 90);
}

export function firstRound(env) {
  return intEnv(env && env.CLAIM_FIRST_ROUND, DEFAULT_FIRST_ROUND, 0, 1000000);
}

export function parsePrizes(raw) {
  if (raw == null || String(raw).trim() === '') return DEFAULT_PRIZES.slice();
  const parts = String(raw).split(',').map((s) => Number(String(s).trim()));
  if (!parts.length || parts.length > 20 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 1000000)) {
    return DEFAULT_PRIZES.slice();
  }
  return parts;
}

export function sastYmd(ms) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Johannesburg',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(ms));
  const g = (type) => parts.find((p) => p.type === type).value;
  return { y: Number(g('year')), m: Number(g('month')), d: Number(g('day')) };
}

export function monthKey(ms) {
  const p = sastYmd(ms);
  return p.y + '-' + String(p.m).padStart(2, '0');
}

export function nextPrizeDate(closeMs) {
  const p = sastYmd(closeMs);
  const y = p.m === 12 ? p.y + 1 : p.y;
  const m = p.m === 12 ? 1 : p.m + 1;
  return { y, m, iso: y + '-' + String(m).padStart(2, '0') + '-01', label: '1 ' + MONTHS[m - 1] + ' ' + y };
}

export function eligibilityMessage(closeMs) {
  const until = nextPrizeDate(closeMs);
  return {
    until: until.iso,
    untilLabel: until.label,
    message: 'You already won a prize this month. You can still play, but you cannot win another prize until ' + until.label + '.'
  };
}

export function fmtSast(ms) {
  const p = sastYmd(ms);
  const hm = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Johannesburg',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(new Date(ms));
  return p.d + ' ' + MONTHS[p.m - 1] + ' ' + p.y + ', ' + hm + ' SAST';
}

// Live rounds last two days and close at 00:00 SAST on the second morning.
// Practice days (SCHEDULE=open) each close at the next 00:00 SAST.
export function roundCloseMs(roundId, daily) {
  return (roundId + (daily ? 1 : 2)) * DAY - OFF;
}

export function isRoundStart(roundId, daily) {
  if (daily) return true;
  const dw = (roundId + 4) % 7;
  return dw === 2 || dw === 5;
}

// The round a player would be starting: the open one, or the next one on a payday.
export function playRoundId(now, daily) {
  const di = Math.floor((now + OFF) / DAY);
  for (let id = di; id >= di - 3; id--) {
    if (!isRoundStart(id, daily)) continue;
    if (now < roundCloseMs(id, daily)) return id;
  }
  for (let id = di + 1; id <= di + 7; id++) {
    if (isRoundStart(id, daily)) return id;
  }
  return di;
}

// Closed rounds whose claim window is still open. Newest round is not special.
export function roundsInClaimWindow(now, windowDays, daily, first) {
  const days = windowDays;
  const di = Math.floor((now + OFF) / DAY);
  const out = [];
  for (let id = di - (days + 4); id <= di; id++) {
    if (Number.isInteger(first) && id < first) continue;
    if (!isRoundStart(id, daily)) continue;
    const close = roundCloseMs(id, daily);
    if (now < close) continue;
    if (now >= close + days * DAY) continue;
    out.push({ id, close, month: monthKey(close), windowEnds: close + days * DAY });
  }
  return out;
}

export function idChecksum(id) {
  if (!/^\d{13}$/.test(id)) return false;
  let sum = 0;
  for (let i = 0; i < 13; i++) {
    let d = id.charCodeAt(i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function validId(id, nowMs) {
  if (!idChecksum(id)) return false;
  const mm = Number(id.slice(2, 4));
  const dd = Number(id.slice(4, 6));
  const today = sastYmd(nowMs);
  let y = 2000 + Number(id.slice(0, 2));
  if (y > today.y) y -= 100;
  const born = new Date(Date.UTC(y, mm - 1, dd));
  if (born.getUTCMonth() !== mm - 1 || born.getUTCDate() !== dd) return false;
  const adultYear = y + 18;
  if (today.y !== adultYear) return today.y > adultYear;
  if (today.m !== mm) return today.m > mm;
  return today.d >= dd;
}

export function namesMatch(a, b) {
  const left = String(a || '').trim().toLowerCase();
  const right = String(b || '').trim().toLowerCase();
  return left.length >= 3 && left === right;
}

export function cleanLegalName(name) {
  const n = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (n.length < 3 || n.length > 80) return '';
  return n;
}

export function clipName(name) {
  const n = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
  return n || 'Player';
}

export function digits(value, min, max) {
  const d = String(value || '').replace(/\s/g, '');
  if (!/^\d+$/.test(d) || d.length < min || d.length > max) return '';
  return d;
}

export function sniff(bytes) {
  if (!bytes || bytes.length < 5) return '';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) return 'application/pdf';
  return '';
}

export function fileAllowed(type, size) {
  if (type === 'application/pdf') return size > 0 && size <= PDF_MAX;
  if (type === 'image/jpeg' || type === 'image/png') return size > 0 && size <= IMAGE_MAX;
  return false;
}

export function fileRetainUntil(payoutAt, certifiedAt) {
  if (!payoutAt) return 0;
  return Math.max(payoutAt, certifiedAt || 0) + FILE_KEEP_MS;
}

export function storeNames(preview) {
  if (preview) {
    return {
      winners: 'previewWinners',
      claims: 'previewClaims',
      month: 'previewWinMonth',
      log: 'previewClaimLog',
      link: 'previewClaimLink',
      due: 'previewClaimDue'
    };
  }
  return {
    winners: 'winners',
    claims: 'claims',
    month: 'winMonth',
    log: 'claimLog',
    link: 'claimLink',
    due: 'claimDue'
  };
}

export function objectPrefix(preview) {
  return preview ? 'p' : 'c';
}

export function ownObjectKey(key, preview, round, uid) {
  const prefix = objectPrefix(preview) + '/' + round + '/' + uid + '/';
  return typeof key === 'string' && key.startsWith(prefix) && key.length < 200 && !key.includes('..');
}

export function scoreEligibility(eligible, hadFlag) {
  if (eligible) return { fields: {}, deleteFields: hadFlag ? ['eligible'] : [] };
  return { fields: { eligible: false }, deleteFields: [] };
}

export function statusLabel(status) {
  if (status === 'submitted') return 'Submitted. We have your files. The prize is not paid yet.';
  if (status === 'verified') return 'Verified. The owner still has to release the payment.';
  if (status === 'failed') return 'Failed. Write to admin@adrush.co.za if you need to send a replacement.';
  if (status === 'void') return 'This place was withdrawn because this ID number was already used for a prize this month. Write to admin@adrush.co.za.';
  return '';
}

export function actorRole(user, env) {
  if (!user || user.emailVerified !== true) return '';
  const email = String(user.email || '').trim().toLowerCase();
  if (!email) return '';
  const owner = String((env && env.OWNER_EMAIL) || 'vanzylmartinlouis@gmail.com').trim().toLowerCase();
  const payout = String((env && env.PAYOUT_ROLE_EMAIL) || '').trim().toLowerCase();
  if (email === owner) return 'owner';
  if (payout && email === payout) return 'payout';
  return '';
}

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const SENSITIVE_KEY = /idno|idnumber|identity|account|accenc|idenc|email|file|bytes|token|authorization|pepper|secret|cookie|bearer|objectkey/i;

export function redactString(value) {
  return String(value).replace(EMAIL, '[email]').replace(/\b\d{13}\b/g, (m) => idChecksum(m) ? '[id]' : m);
}

export function redactLog(value, key) {
  if (value == null) return value;
  if (typeof key === 'string' && SENSITIVE_KEY.test(key)) return '[redacted]';
  if (typeof value === 'string') return redactString(value);
  if (value instanceof Uint8Array) return '[bytes]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redactLog(item));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactLog(v, k);
    return out;
  }
  return value;
}

export function exportClaimMetadata(doc) {
  const allow = ['round', 'rank', 'prize', 'status', 'name', 'bank', 'accLast4', 'idLast4', 'submittedAt', 'retainUntil', 'filesDeleted', 'mkt'];
  const out = {};
  if (!doc || typeof doc !== 'object') return out;
  for (const k of allow) if (doc[k] !== undefined) out[k] = doc[k];
  return out;
}

export function rankScores(rows) {
  return (rows || []).filter((row) => {
    if (!row || !row.data || !(row.data.done > 0)) return false;
    if (row.data.region && row.data.region !== 'AF') return false;
    return true;
  }).sort((a, b) => {
    const ak = Number(a.data.rkey) || 0;
    const bk = Number(b.data.rkey) || 0;
    if (bk !== ak) return bk - ak;
    const at = String(a.data.at || '');
    const bt = String(b.data.at || '');
    if (at !== bt) return at < bt ? -1 : 1;
    return String(a.id) < String(b.id) ? -1 : 1;
  });
}

export async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(text))));
  let hex = '';
  for (let i = 0; i < sig.length; i++) hex += sig[i].toString(16).padStart(2, '0');
  return hex;
}

export async function sha256Hex(text) {
  const buf = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text))));
  let hex = '';
  for (let i = 0; i < buf.length; i++) hex += buf[i].toString(16).padStart(2, '0');
  return hex;
}

export function b64ToBytes(text) {
  const bin = atob(String(text || '').replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function bytesToB64url(bytes) {
  return bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64urlToBytes(text) {
  const pad = text.length % 4 === 0 ? '' : '='.repeat(4 - (text.length % 4));
  return b64ToBytes(String(text).replace(/-/g, '+').replace(/_/g, '/') + pad);
}

export function dataKeyBytes(secret) {
  try {
    const raw = b64ToBytes(secret);
    return raw.length === 32 ? raw : null;
  } catch (e) {
    return null;
  }
}

export function pepperOk(env) {
  return !!(env && typeof env.CLAIM_ID_PEPPER === 'string' && env.CLAIM_ID_PEPPER.length >= 16);
}

export async function importAes(secret) {
  const raw = dataKeyBytes(secret);
  if (!raw) return null;
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptBytes(secret, plain) {
  const key = await importAes(secret);
  if (!key) throw new Error('key');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);
  return out;
}

export async function decryptBytes(secret, blob) {
  const key = await importAes(secret);
  if (!key || !blob || blob.length < 13) throw new Error('key');
  const iv = blob.slice(0, 12);
  const ct = blob.slice(12);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
}

export async function encryptString(secret, text) {
  return bytesToB64(await encryptBytes(secret, new TextEncoder().encode(String(text))));
}

export async function decryptString(secret, encoded) {
  return new TextDecoder().decode(await decryptBytes(secret, b64ToBytes(encoded)));
}

async function hmacRaw(raw, text) {
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}

function safeEqualBytes(a, b) {
  const x = a instanceof Uint8Array ? a : new Uint8Array();
  const y = b instanceof Uint8Array ? b : new Uint8Array();
  const n = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

export async function signLink(secret, payload) {
  const raw = dataKeyBytes(secret);
  if (!raw) throw new Error('key');
  const body = bytesToB64url(new TextEncoder().encode(JSON.stringify(payload)));
  const mac = await hmacRaw(raw, 'link:' + body);
  return body + '.' + bytesToB64url(mac);
}

export async function readLink(secret, token) {
  const raw = dataKeyBytes(secret);
  if (!raw) return null;
  const parts = String(token || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const mac = await hmacRaw(raw, 'link:' + parts[0]);
  let got;
  try {
    got = b64urlToBytes(parts[1]);
  } catch (e) {
    return null;
  }
  if (!safeEqualBytes(mac, got)) return null;
  try {
    return JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
  } catch (e) {
    return null;
  }
}

export function randomHex(n) {
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}
