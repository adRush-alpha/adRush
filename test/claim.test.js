import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../worker/index.js';
import { handleClaim } from '../worker/claim.js';
import {
  CONSENT_TEXT, DAY, IMAGE_MAX, PDF_MAX, claimDays, decryptString, eligibilityMessage,
  exportClaimMetadata, fileRetainUntil, firstRound, hmacHex, idChecksum, monthKey,
  nextPrizeDate, parsePrizes, playRoundId, rankScores, redactLog, roundCloseMs,
  roundsInClaimWindow, scoreEligibility, sniff, validId
} from '../worker/claim-logic.js';

const ID_A = '8001015009087';
const ID_B = '9001015000085';
const ID_YOUNG = '1001015000083';
const FRIDAY = Date.parse('2026-12-11T12:00:00+02:00');
const TUESDAY_15 = Date.parse('2026-12-15T12:00:00+02:00');
const KEY = Buffer.from(new Uint8Array(32).fill(9)).toString('base64');

function rkey(round, done, t) {
  return round * 100000000 + done * 1000000 + (1000000 - t);
}

test('round 20795 closes at 00:00 SAST on 10 Dec 2026 and stays claimable after the next round starts', () => {
  const close = roundCloseMs(20795, false);
  assert.equal(new Date(close).toISOString(), '2026-12-09T22:00:00.000Z');
  assert.equal(monthKey(close), '2026-12');
  assert.equal(nextPrizeDate(close).label, '1 January 2027');
  assert.equal(fmtWindow(close, 7), Date.parse('2026-12-17T00:00:00+02:00'));
  const friday = roundsInClaimWindow(FRIDAY, 7, false, 20795).map((r) => r.id);
  assert.deepEqual(friday, [20795]);
  const tuesday = roundsInClaimWindow(TUESDAY_15, 7, false, 20795).map((r) => r.id);
  assert.deepEqual(tuesday, [20795, 20798]);
  const ended = roundsInClaimWindow(Date.parse('2026-12-17T00:00:00+02:00'), 7, false, 20795).map((r) => r.id);
  assert.equal(ended.includes(20795), false);
  assert.equal(ended.includes(20798), true);
  const oneDay = roundsInClaimWindow(FRIDAY, 1, false, 20795);
  assert.deepEqual(oneDay, []);
  assert.equal(playRoundId(Date.parse('2026-12-08T12:00:00+02:00'), false), 20795);
  assert.equal(playRoundId(FRIDAY, false), 20798);
});

test('a close at 00:00 on the 1st belongs to that month', () => {
  const jan1 = Date.parse('2026-01-01T00:00:00+02:00');
  const jan29 = Date.parse('2026-01-29T00:00:00+02:00');
  const feb1 = Date.parse('2026-02-01T00:00:00+02:00');
  assert.equal(monthKey(jan1), '2026-01');
  assert.equal(nextPrizeDate(jan29).label, '1 February 2026');
  assert.equal(monthKey(feb1), '2026-02');
  assert.equal(nextPrizeDate(feb1).label, '1 March 2026');
  assert.match(eligibilityMessage(jan29).message, /1 February 2026/);
});

test('prize table and claim window stay configurable', () => {
  assert.deepEqual(parsePrizes(undefined), [50, 20, 10]);
  assert.deepEqual(parsePrizes('50,20,10'), [50, 20, 10]);
  assert.deepEqual(parsePrizes('5,4'), [5, 4]);
  assert.deepEqual(parsePrizes('nope'), [50, 20, 10]);
  assert.equal(claimDays({}), 7);
  assert.equal(claimDays({ CLAIM_WINDOW_DAYS: '30' }), 30);
  assert.equal(claimDays({ CLAIM_WINDOW_DAYS: '0' }), 7);
  assert.equal(firstRound({}), 20795);
  assert.equal(firstRound({ CLAIM_FIRST_ROUND: '0' }), 0);
});

test('ID checksum, age, file headers, and log redaction', () => {
  assert.equal(idChecksum(ID_A), true);
  assert.equal(validId(ID_A, FRIDAY), true);
  assert.equal(validId(ID_YOUNG, FRIDAY), false);
  assert.equal(validId('8001015009088', FRIDAY), false);
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x54, 0x45, 0x53, 0x54]);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x54, 0x45, 0x53, 0x54]);
  const pdf = new TextEncoder().encode('%PDF-1.4\n%TEST\n');
  assert.equal(sniff(jpeg), 'image/jpeg');
  assert.equal(sniff(png), 'image/png');
  assert.equal(sniff(pdf), 'application/pdf');
  assert.equal(sniff(new TextEncoder().encode('GIF89a')), '');
  const scrubbed = JSON.stringify(redactLog({
    idno: ID_A,
    note: 'player ' + ID_A + ' wrote to a@b.co.za',
    email: 'a@b.co.za',
    token: 'secret-token',
    round: 20795
  }));
  assert.equal(scrubbed.includes(ID_A), false);
  assert.equal(scrubbed.includes('a@b.co.za'), false);
  assert.equal(scrubbed.includes('secret-token'), false);
  assert.equal(scrubbed.includes('20795'), true);
  assert.deepEqual(scoreEligibility(true, true), { fields: {}, deleteFields: ['eligible'] });
  assert.deepEqual(scoreEligibility(false, false).fields, { eligible: false });
  const meta = exportClaimMetadata({
    round: 20795, rank: 1, prize: 50, status: 'submitted', name: 'Test Person',
    idEnc: 'ciphertext', accEnc: 'ciphertext', idKey: 'c/x', idno: ID_A, acc: '1234567890',
    idLast4: '9087', accLast4: '7890'
  });
  assert.equal(JSON.stringify(meta).includes(ID_A), false);
  assert.equal(JSON.stringify(meta).includes('ciphertext'), false);
  assert.equal(meta.idLast4, '9087');
});

test('config publishes the prize table and not the claim keys', async () => {
  const response = await worker.fetch(new Request('https://adrush.test/api/config'), {
    TURNSTILE_SITE_KEY: 'site-key-public',
    PRIZE_TABLE: '50,20,10',
    CLAIM_WINDOW_DAYS: '7'
  }, { waitUntil() {} });
  const body = await response.json();
  assert.deepEqual(body.prizes, [50, 20, 10]);
  assert.equal(body.claimWindowDays, 7);
  const text = JSON.stringify(body);
  assert.equal(text.includes('CLAIM_DATA_KEY'), false);
  assert.equal(text.includes('PEPPER'), false);
});

test('claim routes refuse a signed-out caller and the purge job stays off', async () => {
  const denied = await worker.fetch(new Request('https://adrush.test/api/claim/status'), {
    FIREBASE_PROJECT_ID: 'adrush-825e9'
  }, { waitUntil() {} });
  assert.equal(denied.status, 401);
  const logs = [];
  const orig = console.log;
  console.log = (line) => logs.push(String(line));
  try {
    await worker.scheduled({}, {}, { waitUntil() {} });
  } finally {
    console.log = orig;
  }
  assert.equal(logs.some((line) => line.includes('claim_purge') && line.includes('"auto":0')), true);
});

function fmtWindow(close, days) {
  return close + days * DAY;
}

function memory(nowMs, extra) {
  const docs = new Map();
  let seq = 1;
  const logs = [];
  const objects = new Map();
  const state = { now: nowMs, user: null };
  const bucket = {
    async put(key, value) {
      const buf = value instanceof Uint8Array ? value : new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, buf.slice());
    },
    async get(key) {
      const buf = objects.get(key);
      if (!buf) return null;
      return { arrayBuffer: async () => buf.slice().buffer };
    },
    async delete(key) { objects.delete(key); }
  };
  const env = Object.assign({
    CLAIM_DATA_KEY: KEY,
    CLAIM_ID_PEPPER: 'test-pepper-value-32b-long!!',
    PRIZE_TABLE: '50,20,10',
    CLAIM_WINDOW_DAYS: '7',
    CLAIM_FIRST_ROUND: '20795',
    OWNER_EMAIL: 'vanzylmartinlouis@gmail.com',
    PAYOUT_ROLE_EMAIL: 'payout@example.com',
    CLAIM_FILES: bucket
  }, extra || {});
  const deps = {
    now: () => state.now,
    log(event, fields) { logs.push(redactLog({ event, ...(fields || {}) })); },
    logErr() {},
    async verifyUser() { return state.user; },
    async lookupEmail(_env, uid) { return uid + '@example.com'; },
    async getDoc(_env, path) {
      const doc = docs.get(path);
      if (!doc) return { exists: false, data: {}, updateTime: null };
      return { exists: true, data: { ...doc.fields }, updateTime: doc.updateTime };
    },
    async commit(_env, writes) {
      for (const write of writes) {
        const cur = docs.get(write.path);
        if (write.updateTime) {
          if (!cur || cur.updateTime !== write.updateTime) return { ok: false, status: 409 };
        } else if (cur) return { ok: false, status: 409 };
      }
      for (const write of writes) {
        const cur = docs.get(write.path);
        const fields = { ...(cur ? cur.fields : {}), ...write.fields };
        for (const key of write.deleteFields || []) delete fields[key];
        docs.set(write.path, { fields, updateTime: 't' + (seq += 1) });
      }
      return { ok: true, status: 200 };
    },
    async queryScores(_env, round) {
      const lo = round * 100000000;
      const hi = lo + 100000000;
      const rows = [];
      for (const [path, doc] of docs) {
        if (!path.startsWith('scores/')) continue;
        const key = Number(doc.fields.rkey) || 0;
        if (key < lo || key >= hi) continue;
        rows.push({ id: path.slice(7), data: { ...doc.fields }, updateTime: doc.updateTime });
      }
      return rows;
    },
    async queryDocs(_env, collectionId) {
      const prefix = collectionId + '/';
      const rows = [];
      for (const [path, doc] of docs) {
        if (!path.startsWith(prefix) || path.slice(prefix.length).includes('/')) continue;
        rows.push({ id: path.slice(prefix.length), path, data: { ...doc.fields }, updateTime: doc.updateTime });
      }
      return rows;
    }
  };
  return { env, deps, docs, logs, objects, state, bucket };
}

function score(docs, uid, round, done, t) {
  docs.set('scores/' + uid, {
    fields: { name: uid, region: 'AF', round, done, t, rkey: rkey(round, done, t) },
    updateTime: 's-' + uid
  });
}

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x54, 0x45, 0x53, 0x54]);
const pdf = new TextEncoder().encode('%PDF-1.4\n%TEST document only\n');

function claimForm(round, idno, extra) {
  const fd = new FormData();
  fd.set('round', String(round));
  fd.set('name', 'Test Person');
  fd.set('idno', idno);
  fd.set('cell', '');
  fd.set('bank', 'Test Bank');
  fd.set('acc', '1234567890');
  fd.set('accName', 'Test Person');
  fd.set('sig', 'test person');
  fd.set('consent', 'yes');
  fd.set('mkt', '');
  fd.set('idFile', new File([jpeg], 'TEST-id.jpg', { type: 'image/jpeg' }));
  fd.set('bankFile', new File([pdf], 'TEST-bank.pdf', { type: 'application/pdf' }));
  if (extra) extra(fd);
  return fd;
}

async function call(h, path, body) {
  const init = { method: body ? 'POST' : 'GET' };
  if (body instanceof FormData) init.body = body;
  else if (body) {
    init.method = 'POST';
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await handleClaim(new Request('https://adrush.test' + path, init), h.env, {}, h.deps);
  const type = response.headers.get('content-type') || '';
  if (type.includes('json')) return { status: response.status, body: await response.json(), raw: null };
  const raw = new Uint8Array(await response.arrayBuffer());
  return { status: response.status, body: null, raw };
}

test('official top 3 can claim a closed round while a newer round is open', async () => {
  const h = memory(FRIDAY);
  score(h.docs, 'a', 20795, 40, 1000);
  score(h.docs, 'b', 20795, 40, 2000);
  score(h.docs, 'c', 20795, 39, 1000);
  score(h.docs, 'd', 20795, 10, 1000);
  h.state.user = { uid: 'a', email: 'a@example.com', emailVerified: true, mfa: false };
  const status = await call(h, '/api/claim/status');
  assert.equal(status.status, 200);
  assert.equal(status.body.claims.length, 1);
  assert.equal(status.body.claims[0].round, 20795);
  assert.equal(status.body.claims[0].rank, 1);
  assert.equal(status.body.claims[0].prize, 50);
  assert.equal(status.body.claims[0].status, 'open');
  assert.match(status.body.claims[0].windowLabel, /17 December 2026/);

  h.state.user = { uid: 'd', email: 'd@example.com', emailVerified: true, mfa: false };
  const no = await call(h, '/api/claim/status');
  assert.equal(no.body.winner, false);
  const refused = await call(h, '/api/claim/submit', claimForm(20795, ID_B));
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'not_winner');

  h.state.user = { uid: 'a', email: 'a@example.com', emailVerified: true, mfa: false };
  const bad = await call(h, '/api/claim/submit', claimForm(20795, ID_A, (fd) => {
    fd.set('idFile', new File([new TextEncoder().encode('GIF89a TEST')], 'TEST.gif', { type: 'image/gif' }));
  }));
  assert.equal(bad.status, 415);
  const noTick = await call(h, '/api/claim/submit', claimForm(20795, ID_A, (fd) => fd.set('consent', '')));
  assert.equal(noTick.status, 400);
  const young = await call(h, '/api/claim/submit', claimForm(20795, ID_YOUNG));
  assert.equal(young.status, 400);

  const playerLink = await call(h, '/api/claim/link', { round: 20795, uid: 'a', kind: 'id' });
  assert.equal(playerLink.status, 403);
  assert.equal(playerLink.body.code, 'role');

  const sent = await call(h, '/api/claim/submit', claimForm(20795, ID_A));
  assert.equal(sent.status, 200);
  assert.equal(sent.body.status, 'submitted');
  assert.match(sent.body.statusLabel, /not paid yet/);
  const again = await call(h, '/api/claim/submit', claimForm(20795, ID_A));
  assert.equal(again.status, 409);

  const claim = h.docs.get('claims/a_20795').fields;
  const packed = JSON.stringify(claim);
  assert.equal(packed.includes(ID_A), false);
  assert.equal(packed.includes('1234567890'), false);
  assert.equal(claim.fileClaim, 1);
  assert.equal(claim.idLast4, '9087');
  assert.equal(await decryptString(KEY, claim.idEnc), ID_A);
  assert.equal(h.objects.size, 2);
  for (const bytes of h.objects.values()) {
    assert.equal(bytes[0] === 0xff && bytes[1] === 0xd8, false);
    assert.equal(new TextDecoder().decode(bytes).includes('%PDF'), false);
  }
  const exported = JSON.stringify([exportClaimMetadata(claim)]);
  assert.equal(exported.includes(ID_A), false);
  assert.equal(exported.includes('%PDF'), false);
  assert.equal(exported.includes('idEnc'), false);

  h.state.user = { uid: 'b', email: 'b@example.com', emailVerified: true, mfa: false };
  const dup = await call(h, '/api/claim/submit', claimForm(20795, ID_A));
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, 'duplicate');
  assert.equal(h.objects.size, 2);
  const voided = await call(h, '/api/claim/status');
  assert.equal(voided.body.claims[0].status, 'void');

  h.state.user = { uid: 'd', email: 'd@example.com', emailVerified: true, mfa: false };
  const moved = await call(h, '/api/claim/status');
  assert.equal(moved.body.claims[0].status, 'open');
  assert.equal(moved.body.claims[0].prize, 10);

  h.state.user = { uid: 'owner', email: 'vanzylmartinlouis@gmail.com', emailVerified: true, mfa: false };
  const needMfa = await call(h, '/api/claim/link', { round: 20795, uid: 'a', kind: 'id' });
  assert.equal(needMfa.status, 403);
  assert.equal(needMfa.body.code, 'mfa');
  h.state.user = { uid: 'owner', email: 'vanzylmartinlouis@gmail.com', emailVerified: true, mfa: true };
  const link = await call(h, '/api/claim/link', { round: 20795, uid: 'a', kind: 'id' });
  assert.equal(link.status, 200);
  const file = await call(h, '/api/claim/file', { token: link.body.token });
  assert.equal(file.status, 200);
  assert.equal(file.raw[0], 0xff);
  assert.equal(file.raw[1], 0xd8);
  const used = await call(h, '/api/claim/file', { token: link.body.token });
  assert.equal(used.status, 410);

  h.state.user = { uid: 'pay', email: 'payout@example.com', emailVerified: true, mfa: true };
  const payLink = await call(h, '/api/claim/link', { round: 20795, uid: 'a', kind: 'bank' });
  assert.equal(payLink.status, 200);
  const bank = await call(h, '/api/claim/file', { token: payLink.body.token });
  assert.equal(new TextDecoder().decode(bank.raw).includes('%PDF'), true);
  assert.equal(new TextDecoder().decode(bank.raw).includes('TEST'), true);
  const payPurge = await call(h, '/api/claim/purge', {});
  assert.equal(payPurge.status, 403);

  h.state.user = { uid: 'owner', email: 'vanzylmartinlouis@gmail.com', emailVerified: true, mfa: true };
  const revealed = await call(h, '/api/claim/reveal', { round: 20795, uid: 'a' });
  assert.equal(revealed.body.idno, ID_A);
  const logged = JSON.stringify(h.logs);
  assert.equal(logged.includes(ID_A), false);
  assert.equal(logged.includes('1234567890'), false);
  assert.equal(logged.includes('a@example.com'), false);

  const early = await call(h, '/api/claim/purge', {});
  assert.equal(early.body.deleted, 0);
  assert.equal(h.objects.size, 2);
  await call(h, '/api/claim/payout', { round: 20795, uid: 'a' });
  h.state.now += 10 * DAY;
  const soon = await call(h, '/api/claim/purge', {});
  assert.equal(soon.body.deleted, 0);
  h.state.now += 21 * DAY;
  const purged = await call(h, '/api/claim/purge', {});
  assert.equal(purged.body.deleted, 1);
  assert.equal(h.objects.size, 0);
  assert.equal(h.docs.get('claims/a_20795').fields.filesDeleted, 1);
  assert.equal(await decryptString(KEY, h.docs.get('claims/a_20795').fields.idEnc), ID_A);

  h.state.now = TUESDAY_15;
  h.state.user = { uid: 'a', email: 'a@example.com', emailVerified: true, mfa: false };
  const later = await call(h, '/api/claim/status');
  assert.equal(later.body.claims.some((row) => row.round === 20795), true);
});

test('a player who already won this month is skipped and told the date', async () => {
  const h = memory(FRIDAY);
  score(h.docs, 'a', 20795, 40, 1000);
  score(h.docs, 'b', 20795, 40, 3000);
  score(h.docs, 'c', 20795, 20, 1000);
  score(h.docs, 'd', 20795, 10, 1000);
  h.docs.set('winMonth/2026-12/uid/a', { fields: { uid: 'a', round: 20791 }, updateTime: 'old' });
  h.state.user = { uid: 'b', email: 'b@example.com', emailVerified: true, mfa: false };
  const status = await call(h, '/api/claim/status');
  assert.equal(status.body.claims[0].uid || status.body.claims[0].rank, 1);
  assert.equal(status.body.claims[0].prize, 50);
  h.state.user = { uid: 'a', email: 'a@example.com', emailVerified: true, mfa: false };
  const skipped = await call(h, '/api/claim/status');
  assert.equal(skipped.body.winner, false);
  const notice = await call(h, '/api/eligibility?round=20798');
  assert.equal(notice.body.eligible, false);
  assert.match(notice.body.message, /1 January 2027/);
  h.state.user = { uid: 'owner', email: 'vanzylmartinlouis@gmail.com', emailVerified: true, mfa: true };
  const admin = await call(h, '/api/claim/admin?round=20795');
  assert.equal(admin.body.winners.some((row) => row.uid === 'a'), false);
  assert.equal(admin.body.skipped.some((row) => row.uid === 'a'), true);
  assert.equal(admin.body.winners.map((row) => row.uid).join(','), 'b,c,d');
});

test('the same ID HMAC matches across accounts and a one-day window can hide 20795', async () => {
  const left = await hmacHex('test-pepper-value-32b-long!!', 'id:' + ID_A);
  const right = await hmacHex('test-pepper-value-32b-long!!', 'id:' + ID_A);
  const other = await hmacHex('test-pepper-value-32b-long!!', 'id:' + ID_B);
  assert.equal(left, right);
  assert.notEqual(left, other);
  const h = memory(FRIDAY, { CLAIM_WINDOW_DAYS: '1' });
  score(h.docs, 'a', 20795, 40, 1000);
  h.state.user = { uid: 'a', email: 'a@example.com', emailVerified: true, mfa: false };
  const status = await call(h, '/api/claim/status');
  assert.equal(status.body.claims.length, 0);
  assert.equal(h.docs.has('winners/20795'), false);
});

test('practice selection stays out of the live winner collections', async () => {
  const closed = Date.parse('2026-12-08T12:00:00+02:00');
  const h = memory(closed, { SCHEDULE: 'open', CLAIM_FIRST_ROUND: '0' });
  score(h.docs, 'a', 20794, 40, 1000);
  h.state.user = { uid: 'a', email: 'a@example.com', emailVerified: true, mfa: false };
  const status = await call(h, '/api/claim/status');
  assert.equal(status.body.claims[0].round, 20794);
  assert.equal(h.docs.has('previewWinners/20794'), true);
  assert.equal(h.docs.has('winners/20794'), false);
});

test('an oversized photo is refused and a legacy plaintext claim can be replaced once', async () => {
  const h = memory(FRIDAY);
  score(h.docs, 'a', 20795, 40, 1000);
  h.docs.set('claims/a_20795', { fields: { round: 20795, idno: ID_A, acc: '1234567890', email: 'old@example.com' }, updateTime: 'legacy' });
  h.state.user = { uid: 'a', email: 'a@example.com', emailVerified: true, mfa: false };
  const big = new Uint8Array(IMAGE_MAX + 1);
  big[0] = 0xff; big[1] = 0xd8; big[2] = 0xff; big[3] = 0x54;
  const tooBig = await call(h, '/api/claim/submit', claimForm(20795, ID_A, (fd) => {
    fd.set('idFile', new File([big], 'TEST-big.jpg', { type: 'image/jpeg' }));
  }));
  assert.equal(tooBig.status, 413);
  assert.equal(h.docs.get('claims/a_20795').fields.idno, ID_A);
  const sent = await call(h, '/api/claim/submit', claimForm(20795, ID_B));
  assert.equal(sent.status, 200);
  const saved = h.docs.get('claims/a_20795').fields;
  assert.equal(saved.idno, undefined);
  assert.equal(saved.acc, undefined);
  assert.equal(saved.email, undefined);
  assert.equal(await decryptString(KEY, saved.idEnc), ID_B);
});

test('file retention is 30 days after payout, and longer if certification is later', () => {
  const payout = Date.parse('2026-12-11T00:00:00+02:00');
  const certified = Date.parse('2026-12-20T00:00:00+02:00');
  assert.equal(fileRetainUntil(payout, 0) - payout, 30 * DAY);
  assert.equal(fileRetainUntil(payout, certified) - certified, 30 * DAY);
  assert.equal(fileRetainUntil(0, certified), 0);
});

test('the page asks the server who won and does not write a claim itself', () => {
  const page = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const admin = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
  assert.equal(page.includes(CONSENT_TEXT), true);
  assert.equal(page.includes('Winner? Claim your prize'), true);
  assert.equal(page.includes('not prize-eligible'), true);
  assert.equal(page.includes("doc(db,'claims'"), false);
  assert.equal(page.includes('1st R50'), true);
  assert.equal(page.includes('${cur()}50'), true);
  assert.equal(page.includes('Winner? Click here'), true);
  assert.equal(page.includes('2,000'), false);
  assert.equal(admin.includes("doc(db,'claims'"), false);
  assert.equal(admin.includes('ID last 4'), true);
  assert.equal(admin.includes("'ID number'"), false);
  const ranked = rankScores([
    { id: 'b', data: { done: 40, t: 2, rkey: 2, region: 'AF' } },
    { id: 'a', data: { done: 40, t: 1, rkey: 3, region: 'AF' } }
  ]);
  assert.deepEqual(ranked.map((row) => row.id), ['a', 'b']);
});
