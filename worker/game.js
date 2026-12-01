// Scoring rules for adRush. This file does not talk to Firebase or Turnstile.
// worker/index.js calls these functions. The tests call them too.
//
// A run is two steps: start (hand out shuffled questions, no answers) and
// finish (mark the taps). The answer key travels inside an encrypted token,
// not in a Firestore read on every run.

export const QUIZ_MS = 80000;
export const PENALTY_MS = 2000;
export const CLOSE_MS = 180000;
export const MIN_TAP_MS = 120;
export const MAX_GRACE_MS = 5000;
export const CLOCK_SKEW_MS = 2000;
export const MAX_RUN_MS = 100000;
export const TRIES = 10;
export const DAY = 86400000;
export const OFF = 7200000;

// Same pools the old page used when a question said "C" or "N".
export const POOLS = {
  C: ['Red', 'Blue', 'Green', 'Yellow', 'Orange', 'Purple', 'Pink', 'Black', 'White', 'Grey', 'Brown'],
  N: ['1', '2', '3', '4', '5', '6', '7', '8']
};

// South African time is UTC+2 all year. Tue–Wed and Fri–Sat are the two rounds.
// daily=true is only for a practice deploy (SCHEDULE=open), never the live site.
export function roundState(now, daily) {
  const di = Math.floor((now + OFF) / DAY);
  const mid = (k) => k * DAY - OFF;
  if (daily) return { open: 1, id: di, show: di, end: mid(di + 1), daily: 1 };
  const dw = (di + 4) % 7;
  if (dw === 2 || dw === 3 || dw === 5 || dw === 6) {
    const st = dw <= 3 ? di - (dw - 2) : di - (dw - 5);
    return { open: 1, id: st, show: st, end: mid(st + 2) };
  }
  if (dw === 4) return { open: 0, show: di - 2, next: mid(di + 1), msg: 'PAYDAY' };
  if (dw === 1) return { open: 0, show: di - 3, next: mid(di + 1), msg: 'PAYDAY' };
  return { open: 0, show: di - 2, next: mid(di + 2), msg: 'REST DAY' };
}

export function canStart(now, daily) {
  const state = roundState(now, daily);
  if (!state.open) return { ok: false, code: 'closed', state };
  if (state.end - now < CLOSE_MS) return { ok: false, code: 'closing', state };
  return { ok: true, code: 'open', state };
}

export function shuffle(list, rand) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return a;
}

// Accepts the JSON the owner already keeps on bank/current: a string, or
// { data: "<that json>" }, or the object itself.
export function parseBank(raw) {
  let data = raw;
  if (typeof raw === 'string') data = JSON.parse(raw);
  if (data && typeof data.data === 'string') data = JSON.parse(data.data);
  else if (data && data.data && typeof data.data === 'object') data = data.data;
  if (!data || !Array.isArray(data.b) || !Array.isArray(data.s)) {
    throw Object.assign(new Error('Question file must be JSON with b and s arrays'), { code: 'questions' });
  }
  return { b: data.b, s: data.s };
}

function optionsFor(row, rand) {
  if (!Array.isArray(row) || row.length < 3) {
    throw Object.assign(new Error('A question needs text, an answer, and wrong answers'), { code: 'questions' });
  }
  const q = String(row[0] ?? '').trim();
  const answer = String(row[1] ?? '').trim();
  const pool = row[2];
  if (!q || !answer) throw Object.assign(new Error('A question is missing text or an answer'), { code: 'questions' });
  let wrongs;
  if (typeof pool === 'string') {
    const list = POOLS[pool];
    if (!list) throw Object.assign(new Error('Unknown answer pool ' + pool), { code: 'questions' });
    wrongs = shuffle(list.filter((x) => x !== answer), rand).slice(0, 4);
    if (wrongs.length < 4) throw Object.assign(new Error('Answer pool ' + pool + ' is too small'), { code: 'questions' });
  } else if (Array.isArray(pool)) {
    wrongs = shuffle(pool.map((x) => String(x)).filter((x) => x && x !== answer), rand).slice(0, 4);
    if (!wrongs.length) throw Object.assign(new Error('A question needs at least one wrong answer'), { code: 'questions' });
  } else {
    throw Object.assign(new Error('A question has a bad answer list'), { code: 'questions' });
  }
  const o = shuffle([answer, ...wrongs], rand);
  return { q, o, a: o.indexOf(answer) };
}

// 37 general questions plus the 3 sponsor questions, fixed slots: 1st, 20th, 40th.
export function buildRun(bank, rand) {
  if (!bank || !Array.isArray(bank.b) || bank.b.length < 37) {
    throw Object.assign(new Error('Need at least 37 questions in b'), { code: 'questions' });
  }
  if (!Array.isArray(bank.s) || bank.s.length < 3) {
    throw Object.assign(new Error('Need 3 sponsor questions in s'), { code: 'questions' });
  }
  const picked = shuffle(bank.b.map((_, i) => i), rand).slice(0, 37);
  const items = picked.map((i) => ({ ...optionsFor(bank.b[i], rand), sponsor: 0 }));
  const sponsor = [0, 1, 2].map((i) => ({ ...optionsFor(bank.s[i], rand), sponsor: 1 }));
  items.splice(0, 0, sponsor[0]);
  items.splice(19, 0, sponsor[1]);
  items.push(sponsor[2]);
  return {
    qs: items.map((it) => ({ q: it.q, o: it.o })),
    ans: items.map((it) => it.a),
    nopt: items.map((it) => it.o.length),
    sponsor: items.map((it) => it.sponsor)
  };
}

// Mark one run.
// startMs / finishMs are the Worker clock. taps are the phone's own timings.
// We trust the Worker clock for the length of the run, and give back at most
// MAX_GRACE_MS for the network. Tap times that could not have happened are rejected.
export function grade({ startMs, finishMs, taps, ans, nopt, sponsor }) {
  if (!Number.isFinite(startMs) || !Number.isFinite(finishMs)) return { ok: false, code: 'expired' };
  const serverElapsed = finishMs - startMs;
  if (serverElapsed < 0 || serverElapsed > MAX_RUN_MS) return { ok: false, code: 'expired' };
  if (!Array.isArray(taps) || !Array.isArray(ans) || ans.length !== 40) return { ok: false, code: 'bad' };
  if (!Array.isArray(nopt) || nopt.length !== 40 || !Array.isArray(sponsor)) return { ok: false, code: 'bad' };
  if (taps.length > 40) return { ok: false, code: 'bad' };

  let prev = 0;
  for (let n = 0; n < taps.length; n++) {
    const tap = taps[n];
    if (!tap || typeof tap !== 'object') return { ok: false, code: 'bad' };
    if (tap.i !== n) return { ok: false, code: 'bad' };
    if (!Number.isInteger(tap.c) || tap.c < 0 || tap.c >= nopt[n]) return { ok: false, code: 'bad' };
    if (!Number.isInteger(tap.t) || tap.t < prev + MIN_TAP_MS || tap.t > QUIZ_MS + CLOCK_SKEW_MS) {
      return { ok: false, code: 'fast' };
    }
    prev = tap.t;
  }
  if (taps.length && serverElapsed + CLOCK_SKEW_MS < taps.length * MIN_TAP_MS) {
    return { ok: false, code: 'fast' };
  }

  const clientEnd = taps.length ? taps[taps.length - 1].t : 0;
  if (clientEnd > serverElapsed + CLOCK_SKEW_MS) return { ok: false, code: 'clock' };

  const gap = serverElapsed - clientEnd;
  const credit = Math.min(Math.max(gap, 0), MAX_GRACE_MS);
  const adjust = taps.length ? serverElapsed - credit - clientEnd : 0;

  let pen = 0;
  let done = 0;
  let wrong = 0;
  let t = 0;
  let timedOut = false;
  const sponsorAt = [];
  for (let i = 0; i < sponsor.length; i++) if (sponsor[i]) sponsorAt.push(i);
  const sponsorHits = sponsorAt.map(() => null);

  for (const tap of taps) {
    const at = Math.max(0, tap.t + adjust);
    if (at + pen >= QUIZ_MS) {
      timedOut = true;
      break;
    }
    const correct = tap.c === ans[tap.i];
    const slot = sponsorAt.indexOf(tap.i);
    if (slot >= 0) sponsorHits[slot] = correct ? 1 : 0;
    if (correct) {
      done += 1;
      t = Math.round(at + pen);
    } else {
      wrong += 1;
      pen += PENALTY_MS;
    }
  }
  if (!timedOut && taps.length < 40) timedOut = true;
  return { ok: true, done, wrong, t, timedOut, sponsor: sponsorHits };
}

// Same ranking number the old page wrote: more correct answers first, then a faster time.
export function scoreKey(done, t) {
  return done * 1000000 + (1000000 - t);
}

export function roundKey(round, done, t) {
  return round * 100000000 + scoreKey(done, t);
}

export function better(prev, round, key) {
  if (!prev) return true;
  if (prev.round !== round || prev.region !== 'AF') return true;
  if (!Number.isFinite(prev.key)) return true;
  return key > prev.key;
}

function bytesToString(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

export function base64url(bytes) {
  return btoa(bytesToString(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64urlDecode(text) {
  const pad = text.length % 4 === 0 ? '' : '='.repeat(4 - (text.length % 4));
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function importRunKey(b64) {
  const raw = Uint8Array.from(atob(String(b64 || '')), (c) => c.charCodeAt(0));
  if (raw.byteLength !== 32) throw new Error('RUN_KEY must be 32 bytes, base64');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function seal(key, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(JSON.stringify(payload))
  ));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return base64url(out);
}

export async function openToken(key, token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 4000) {
    throw Object.assign(new Error('token'), { code: 'used' });
  }
  const bytes = base64urlDecode(token);
  if (bytes.length < 13) throw Object.assign(new Error('token'), { code: 'used' });
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  } catch (e) {
    throw Object.assign(new Error('token'), { code: 'used' });
  }
  const data = JSON.parse(new TextDecoder().decode(plain));
  if (!data || data.v !== 1) throw Object.assign(new Error('token'), { code: 'used' });
  return data;
}
