// adRush scoring Worker.
//
// The phone plays the 40 questions on its own, so a slow connection does not
// add a wait between taps. This Worker is called twice per run:
//   POST /api/run/start   checks the round, the 10-try limit and Turnstile,
//                         then returns shuffled questions with no answers
//   POST /api/run/finish  marks the taps, times the run on this clock, and
//                         is the only thing that writes scores and try counts
//
// Secrets (set with wrangler, never put them in this file):
//   FIREBASE_SERVICE_ACCOUNT   the Firebase admin key JSON
//   RUN_KEY                    32 random bytes, base64, locks the answer token
//   TURNSTILE_SECRET_KEY       Turnstile secret
//   TURNSTILE_SITE_KEY         Turnstile site key (public, stored as a secret
//                              so a deploy does not wipe it)
//   TURNSTILE_HOSTNAMES        comma-separated hostnames, no https://
//
// SCHEDULE=open (preview only) lets a practice deploy run on any day.

import {
  better, buildRun, canStart, grade, importRunKey, openToken, parseBank,
  roundKey, roundState, scoreKey, seal, TRIES
} from './game.js';

const MSG = {
  auth: 'Please sign in again.',
  turnstile: 'Could not confirm this browser. Please try again.',
  turnstile_test: 'Could not start the run. Please try again later.',
  closed: 'This round is closed.',
  closing: 'This round is about to close. Come back next round.',
  tries: 'You have no tries left this round.',
  questions: 'Questions are not ready yet. Please try again shortly.',
  fast: 'That run could not be saved. Please play it again.',
  clock: 'That run could not be saved. Please play it again.',
  expired: 'That run took too long and was not saved.',
  used: 'This run was already submitted.',
  bad: 'That run could not be saved. Please play it again.',
  server: 'Something went wrong. Please try again.'
};

// Cloudflare's published always-pass test secret. It is not a real key.
// It is accepted only when SCHEDULE=open, so it cannot be left on the live game.
const TEST_PASS_SECRET = '1x0000000000000000000000000000000AA';
const BANK_TTL_MS = 10 * 60 * 1000;
const MAX_BODY = 20000;

let bankMem = null;
let googleToken = null;
let runKeyPromise = null;
let accountCache = null;
let certCache = { at: 0, keys: new Map() };

function log(event, fields) {
  console.log(JSON.stringify({ event, ...fields }));
}

function logErr(event, err) {
  console.error(JSON.stringify({
    event,
    code: err && err.code || '',
    message: err && err.message ? err.message : String(err)
  }));
}

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    }
  });
}

function fail(code, status) {
  const err = new Error(MSG[code] || MSG.server);
  err.code = code;
  err.status = status || (code === 'auth' ? 401 : code === 'questions' ? 503 : 400);
  return err;
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a ?? ''));
  const y = new TextEncoder().encode(String(b ?? ''));
  const n = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

function cleanName(value) {
  const name = String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
  return name.length ? name : null;
}

function randomNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

function pemToBuffer(pem) {
  const b64 = String(pem || '').replace(/-----BEGIN [^-]+-----/g, '').replace(/-----END [^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function b64urlBytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecode(text) {
  const pad = text.length % 4 === 0 ? '' : '='.repeat(4 - (text.length % 4));
  const bin = atob(String(text).replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeValue(field) {
  if (!field || typeof field !== 'object') return undefined;
  if ('stringValue' in field) return field.stringValue;
  if ('integerValue' in field) return Number(field.integerValue);
  if ('doubleValue' in field) return field.doubleValue;
  if ('booleanValue' in field) return field.booleanValue;
  if ('nullValue' in field) return null;
  if ('timestampValue' in field) return field.timestampValue;
  if ('mapValue' in field) return decodeFields((field.mapValue && field.mapValue.fields) || {});
  if ('arrayValue' in field) return ((field.arrayValue && field.arrayValue.values) || []).map(decodeValue);
  return undefined;
}

function decodeFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) out[key] = decodeValue(value);
  return out;
}

function encodeValue(value) {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number' && Number.isInteger(value)) return { integerValue: String(value) };
  throw new Error('bad field');
}

function encodeFields(obj) {
  const fields = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    fields[key] = encodeValue(value);
  }
  return fields;
}

function account(env) {
  if (accountCache) return accountCache;
  if (!env.FIREBASE_SERVICE_ACCOUNT) throw fail('server', 500);
  let parsed;
  try {
    parsed = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  } catch (e) {
    throw fail('server', 500);
  }
  if (parsed.private_key && parsed.private_key.includes('\\n')) {
    parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
  }
  if (!parsed.client_email || !parsed.private_key || !parsed.project_id) throw fail('server', 500);
  if (env.FIREBASE_PROJECT_ID && env.FIREBASE_PROJECT_ID !== parsed.project_id) {
    logErr('project', new Error('FIREBASE_PROJECT_ID does not match the service account'));
    throw fail('server', 500);
  }
  accountCache = parsed;
  return parsed;
}

function projectOf(env) {
  return account(env).project_id;
}

let signingKeyPromise = null;
function signingKey(env) {
  account(env);
  if (!signingKeyPromise) {
    const sa = account(env);
    signingKeyPromise = crypto.subtle.importKey(
      'pkcs8',
      pemToBuffer(sa.private_key),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign']
    ).catch((err) => {
      signingKeyPromise = null;
      throw err;
    });
  }
  return signingKeyPromise;
}

async function signJwt(env, payload) {
  const key = await signingKey(env);
  const header = b64urlBytes(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const body = b64urlBytes(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    new TextEncoder().encode(header + '.' + body)
  ));
  return header + '.' + body + '.' + b64urlBytes(sig);
}

async function googleAccess(env) {
  const now = Date.now();
  if (googleToken && googleToken.exp > now + 60000) return googleToken.access;
  const sa = account(env);
  const iat = Math.floor(now / 1000);
  const jwt = await signJwt(env, {
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat,
    exp: iat + 3600
  });
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });
  if (!response.ok) throw fail('server', 502);
  const data = await response.json();
  if (!data.access_token) throw fail('server', 502);
  googleToken = { access: data.access_token, exp: now + Math.max(60, (data.expires_in || 3600) - 120) * 1000 };
  return data.access_token;
}

async function firebaseCert(kid) {
  const now = Date.now();
  if (!certCache.keys.has(kid) || now - certCache.at > 3600000) {
    const response = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com', {
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw fail('server', 502);
    const data = await response.json();
    const keys = new Map();
    for (const jwk of data.keys || []) {
      const key = await crypto.subtle.importKey(
        'jwk',
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256' },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      );
      keys.set(jwk.kid, key);
    }
    certCache = { at: now, keys };
  }
  const key = certCache.keys.get(kid);
  if (!key) throw fail('auth');
  return key;
}

// Phone sign-in is not turned on. When it is, also allow provider === 'phone'
// and record payload.phone_number. See SETUP.md.
async function verifyUser(env, request) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(\S+)$/);
  if (!match) throw fail('auth');
  const idToken = match[1];
  if (idToken.length < 20 || idToken.length > 8192) throw fail('auth');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw fail('auth');
  let headerJson;
  let payload;
  try {
    headerJson = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch (e) {
    throw fail('auth');
  }
  if (!headerJson || headerJson.alg !== 'RS256' || !headerJson.kid) throw fail('auth');
  const project = projectOf(env);
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== project) throw fail('auth');
  if (payload.iss !== 'https://securetoken.google.com/' + project) throw fail('auth');
  if (!payload.exp || payload.exp < now - 30) throw fail('auth');
  if (payload.iat && payload.iat > now + 300) throw fail('auth');
  if (!payload.sub || !/^[A-Za-z0-9]{1,128}$/.test(payload.sub)) throw fail('auth');
  const provider = payload.firebase && payload.firebase.sign_in_provider;
  if (provider !== 'google.com') throw fail('auth');
  const key = await firebaseCert(headerJson.kid);
  const ok = await crypto.subtle.verify(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    b64urlDecode(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1])
  );
  if (!ok) throw fail('auth');
  return { uid: payload.sub };
}

async function checkTurnstile(env, token, ip) {
  if (typeof token !== 'string' || token.length < 1 || token.length > 2048) return { ok: false, code: 'turnstile' };
  const secret = env.TURNSTILE_SECRET_KEY || '';
  if (!secret) return { ok: false, code: 'turnstile' };
  const test = safeEqual(secret, TEST_PASS_SECRET);
  if (test && env.SCHEDULE !== 'open') return { ok: false, code: 'turnstile_test' };
  const hosts = String(env.TURNSTILE_HOSTNAMES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!test && !hosts.length) return { ok: false, code: 'turnstile' };
  let result;
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10000),
      body: new URLSearchParams({ secret, response: token, remoteip: ip || '' })
    });
    if (!response.ok) return { ok: false, code: 'turnstile' };
    result = await response.json();
  } catch (e) {
    return { ok: false, code: 'turnstile' };
  }
  if (!result || result.success !== true) return { ok: false, code: 'turnstile' };
  if (test) return { ok: true, test: true };
  if (result.action !== 'start_run') return { ok: false, code: 'turnstile' };
  if (!hosts.includes(String(result.hostname || '').toLowerCase())) return { ok: false, code: 'turnstile' };
  return { ok: true };
}

async function fsFetch(env, path, init) {
  const token = await googleAccess(env);
  const url = 'https://firestore.googleapis.com/v1/projects/' + projectOf(env) + '/databases/(default)/documents' + path;
  const response = await fetch(url, {
    method: init && init.method || 'GET',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: init && init.body,
    signal: AbortSignal.timeout(10000)
  });
  if (response.status === 401) googleToken = null;
  return response;
}

async function getDoc(env, path) {
  const response = await fsFetch(env, '/' + path);
  if (response.status === 404) return { exists: false, data: {}, updateTime: null };
  if (!response.ok) throw fail('server', 502);
  const doc = await response.json();
  return { exists: true, data: decodeFields(doc.fields || {}), updateTime: doc.updateTime || null };
}

async function commit(env, writes) {
  const root = 'projects/' + projectOf(env) + '/databases/(default)/documents';
  const body = {
    writes: writes.map((write) => {
      const timeFields = write.timeFields || [];
      const out = {
        update: { name: root + '/' + write.path, fields: encodeFields(write.fields) },
        updateMask: { fieldPaths: Object.keys(write.fields).concat(timeFields) },
        currentDocument: write.updateTime ? { updateTime: write.updateTime } : { exists: false }
      };
      if (timeFields.length) {
        out.updateTransforms = timeFields.map((fieldPath) => ({
          fieldPath,
          setToServerValue: 'REQUEST_TIME'
        }));
      }
      return out;
    })
  };
  return fsFetch(env, ':commit', { method: 'POST', body: JSON.stringify(body) });
}

function kept(player, key, fallback) {
  if (!player.exists) return fallback;
  const value = player.data[key];
  if (typeof fallback === 'number') return Number.isInteger(value) ? value : fallback;
  return typeof value === 'string' ? value : fallback;
}

async function readBank(env) {
  const response = await fsFetch(env, '/answers/current');
  if (response.status === 404) throw fail('questions', 503);
  if (!response.ok) throw fail('server', 502);
  const doc = await response.json();
  const fields = decodeFields(doc.fields || {});
  try {
    return parseBank(fields.data !== undefined ? { data: fields.data } : fields);
  } catch (e) {
    throw fail('questions', 503);
  }
}

async function loadBank(env, ctx) {
  const now = Date.now();
  if (bankMem && now - bankMem.at < BANK_TTL_MS) return bankMem.data;
  const cacheReq = new Request('https://adrush-bank.internal/current');
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const hit = await caches.default.match(cacheReq);
      if (hit) {
        const data = parseBank(await hit.json());
        bankMem = { at: now, data };
        return data;
      }
    }
  } catch (e) {
    logErr('bank_cache', e);
  }
  const data = await readBank(env);
  bankMem = { at: now, data };
  try {
    if (typeof caches !== 'undefined' && caches.default && ctx && ctx.waitUntil) {
      const stored = new Response(JSON.stringify(data), { headers: { 'Cache-Control': 'public, max-age=600' } });
      ctx.waitUntil(caches.default.put(cacheReq, stored).catch((err) => logErr('bank_cache_put', err)));
    }
  } catch (e) {
    logErr('bank_cache_put', e);
  }
  return data;
}

function runKey(env) {
  if (!env.RUN_KEY) throw fail('server', 500);
  if (!runKeyPromise) {
    runKeyPromise = importRunKey(env.RUN_KEY).catch((err) => {
      runKeyPromise = null;
      logErr('run_key', err);
      throw fail('server', 500);
    });
  }
  return runKeyPromise;
}

async function readJson(request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > MAX_BODY) throw fail('bad');
  const text = await request.text();
  if (text.length > MAX_BODY) throw fail('bad');
  try {
    return JSON.parse(text || '{}');
  } catch (e) {
    throw fail('bad');
  }
}

function publicResult(graded, saved, used, best) {
  return {
    done: graded.done || 0,
    wrong: graded.wrong || 0,
    t: graded.t || 0,
    saved: saved ? 1 : 0,
    timedOut: graded.timedOut ? 1 : 0,
    sponsor: graded.sponsor || [null, null, null],
    used,
    left: Math.max(0, TRIES - used),
    best: best && Number.isInteger(best.done) ? { done: best.done, t: best.t } : null
  };
}

function storedResult(player) {
  if (player.data.lastCode && player.data.lastCode !== 'ok') {
    throw fail(MSG[player.data.lastCode] ? player.data.lastCode : 'used');
  }
  const used = Number.isInteger(player.data.used) ? player.data.used : 0;
  return publicResult({
    done: player.data.lastDone || 0,
    wrong: player.data.lastWrong || 0,
    t: player.data.lastT || 0,
    timedOut: player.data.lastTimed === 1,
    sponsor: [null, null, null]
  }, player.data.lastSaved === 1, used, null);
}

async function spendTry(env, uid, name, round) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const player = await getDoc(env, 'players/' + uid);
    const same = player.exists && player.data.round === round && player.data.region === 'AF';
    const prev = same && Number.isInteger(player.data.used) ? player.data.used : 0;
    if (prev >= TRIES) throw fail('tries');
    const used = prev + 1;
    const nonce = randomNonce();
    const response = await commit(env, [{
      path: 'players/' + uid,
      updateTime: player.updateTime,
      timeFields: ['startAt'],
      fields: {
        name,
        region: 'AF',
        round,
        used,
        nonce,
        lastNonce: kept(player, 'lastNonce', ''),
        lastTry: kept(player, 'lastTry', 0),
        lastDone: kept(player, 'lastDone', 0),
        lastT: kept(player, 'lastT', 0),
        lastWrong: kept(player, 'lastWrong', 0),
        lastSaved: kept(player, 'lastSaved', 0),
        lastTimed: kept(player, 'lastTimed', 0),
        lastCode: kept(player, 'lastCode', '')
      }
    }]);
    if (response.ok) return { used, nonce };
    if (response.status === 409) continue;
    throw fail('server', 502);
  }
  throw fail('server', 503);
}

function config(env) {
  const daily = env.SCHEDULE === 'open';
  const state = roundState(Date.now(), daily);
  return json({
    siteKey: env.TURNSTILE_SITE_KEY || '',
    open: state.open ? 1 : 0,
    round: state.open ? state.id : state.show,
    show: state.show,
    end: state.end || 0,
    next: state.next || 0,
    msg: state.msg || '',
    daily: daily ? 1 : 0
  });
}

async function start(request, env, ctx) {
  const body = await readJson(request);
  const user = await verifyUser(env, request);
  const turnstile = await checkTurnstile(env, body.turnstile, request.headers.get('CF-Connecting-IP') || '');
  if (!turnstile.ok) throw fail(turnstile.code || 'turnstile', 403);
  const name = cleanName(body.name);
  if (!name) throw fail('bad');
  const bank = await loadBank(env, ctx);
  const gate = canStart(Date.now(), env.SCHEDULE === 'open');
  if (!gate.ok) throw fail(gate.code, 403);
  const built = buildRun(bank, () => {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] / 4294967296;
  });
  const spent = await spendTry(env, user.uid, name, gate.state.id);
  const startMs = Date.now();
  const token = await seal(await runKey(env), {
    v: 1,
    uid: user.uid,
    round: gate.state.id,
    used: spent.used,
    nonce: spent.nonce,
    start: startMs,
    ans: built.ans,
    nopt: built.nopt,
    sponsor: built.sponsor
  });
  log('start', { uid: user.uid, round: gate.state.id, used: spent.used, test: turnstile.test ? 1 : 0 });
  return json({
    token,
    used: spent.used,
    left: TRIES - spent.used,
    round: gate.state.id,
    quizMs: 80000,
    qs: built.qs.map((q) => ({ q: q.q, o: q.o }))
  });
}

function tokenShape(data, uid) {
  if (!data || data.uid !== uid) return false;
  if (!Number.isInteger(data.round) || !Number.isInteger(data.used) || !Number.isInteger(data.start)) return false;
  if (data.used < 1 || data.used > TRIES) return false;
  if (typeof data.nonce !== 'string' || data.nonce.length !== 32) return false;
  if (!Array.isArray(data.ans) || data.ans.length !== 40) return false;
  if (!Array.isArray(data.nopt) || data.nopt.length !== 40) return false;
  if (!Array.isArray(data.sponsor) || data.sponsor.length !== 40) return false;
  return true;
}

async function finish(request, env) {
  const body = await readJson(request);
  const user = await verifyUser(env, request);
  let packed;
  try {
    packed = await openToken(await runKey(env), body.token);
  } catch (e) {
    throw fail('used');
  }
  if (!tokenShape(packed, user.uid)) throw fail('used');
  const taps = Array.isArray(body.taps) ? body.taps.slice(0, 41) : null;
  if (!taps) throw fail('bad');
  const finishMs = Date.now();
  const graded = grade({
    startMs: packed.start,
    finishMs,
    taps,
    ans: packed.ans,
    nopt: packed.nopt,
    sponsor: packed.sponsor
  });

  for (let attempt = 0; attempt < 5; attempt++) {
    const player = await getDoc(env, 'players/' + user.uid);
    if (!player.exists) throw fail('used');
    if (!safeEqual(player.data.nonce || '', packed.nonce)) {
      if (safeEqual(player.data.lastNonce || '', packed.nonce)) return json(storedResult(player));
      throw fail('used');
    }
    const code = graded.ok ? 'ok' : graded.code;
    const done = graded.ok ? graded.done : 0;
    const t = graded.ok ? graded.t : 0;
    const wrong = graded.ok ? graded.wrong : 0;
    const key = graded.ok && done > 0 ? scoreKey(done, t) : 0;
    const score = graded.ok && done > 0 ? await getDoc(env, 'scores/' + user.uid) : { exists: false, data: {}, updateTime: null };
    const prev = score.exists ? score.data : null;
    // A practice deploy (SCHEDULE=open) must not replace a real round's score
    // on this account. Same-round practice still updates, so use a spare login.
    const protectLive = env.SCHEDULE === 'open' && prev && prev.round !== packed.round;
    const save = graded.ok && done > 0 && !protectLive && better(prev, packed.round, key);
    const best = save ? { done, t } : (prev && prev.round === packed.round ? { done: prev.done, t: prev.t } : null);
    if (player.data.used !== packed.used || player.data.round !== packed.round) throw fail('used');
    const writes = [{
      path: 'players/' + user.uid,
      updateTime: player.updateTime,
      fields: {
        name: typeof player.data.name === 'string' ? player.data.name : 'Player',
        region: 'AF',
        round: player.data.round,
        used: player.data.used,
        nonce: '',
        lastNonce: packed.nonce,
        lastTry: packed.used,
        lastDone: done,
        lastT: t,
        lastWrong: wrong,
        lastSaved: save ? 1 : 0,
        lastTimed: graded.ok && graded.timedOut ? 1 : 0,
        lastCode: code
      }
    }];
    if (save) {
      writes.push({
        path: 'scores/' + user.uid,
        updateTime: score.updateTime,
        timeFields: ['at'],
        fields: {
          name: writes[0].fields.name,
          region: 'AF',
          round: packed.round,
          done,
          t,
          key,
          rkey: roundKey(packed.round, done, t),
          run: packed.used
        }
      });
    }
    const response = await commit(env, writes);
    if (response.ok) {
      log('finish', {
        uid: user.uid,
        round: packed.round,
        done,
        t,
        saved: save ? 1 : 0,
        code,
        protectLive: protectLive ? 1 : 0
      });
      if (!graded.ok) throw fail(graded.code);
      return json(publicResult(graded, save, writes[0].fields.used, best));
    }
    if (response.status === 409) continue;
    throw fail('server', 502);
  }
  throw fail('server', 503);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        if (request.method === 'GET' && url.pathname === '/api/health') return json({ ok: true });
        if (request.method === 'GET' && url.pathname === '/api/config') return config(env);
        if (request.method === 'POST' && url.pathname === '/api/run/start') return await start(request, env, ctx);
        if (request.method === 'POST' && url.pathname === '/api/run/finish') return await finish(request, env);
        return json({ error: 'Not found', code: 'bad' }, 404);
      } catch (err) {
        const code = err && err.code && MSG[err.code] ? err.code : 'server';
        if (code === 'server') logErr('api', err);
        else log('reject', { code, path: url.pathname });
        const status = (err && err.status) || (code === 'auth' ? 401 : code === 'questions' ? 503 : code === 'server' ? 500 : 400);
        return json({ error: MSG[code] || MSG.server, code }, status);
      }
    }
    if (!env || !env.ASSETS) return new Response('Not found', { status: 404 });
    return env.ASSETS.fetch(request);
  }
};
