import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  better, buildRun, canStart, CLOCK_SKEW_MS, grade, importRunKey, MAX_GRACE_MS,
  MIN_TAP_MS, openToken, parseBank, QUIZ_MS, roundKey, roundState, scoreKey, seal
} from '../worker/game.js';

const at = (iso) => Date.parse(iso);

test('Tue–Wed and Fri–Sat rounds follow South African time', () => {
  const tue = at('2026-12-01T12:00:00+02:00');
  assert.equal(new Date(tue).getUTCDay(), 2);
  const tueRound = roundState(tue, false);
  assert.equal(tueRound.open, 1);
  const wed = roundState(at('2026-12-02T12:00:00+02:00'), false);
  assert.equal(wed.open, 1);
  assert.equal(wed.id, tueRound.id);
  const thu = roundState(at('2026-12-03T12:00:00+02:00'), false);
  assert.equal(thu.open, 0);
  assert.equal(thu.msg, 'PAYDAY');
  assert.equal(thu.show, tueRound.id);
  const fri = roundState(at('2026-12-04T12:00:00+02:00'), false);
  const sat = roundState(at('2026-12-05T18:00:00+02:00'), false);
  assert.equal(fri.open, 1);
  assert.equal(sat.id, fri.id);
  assert.notEqual(fri.id, tueRound.id);
  const sun = roundState(at('2026-12-06T12:00:00+02:00'), false);
  const mon = roundState(at('2026-12-07T12:00:00+02:00'), false);
  assert.equal(sun.msg, 'REST DAY');
  assert.equal(mon.msg, 'PAYDAY');
  assert.equal(sun.show, fri.id);
  assert.equal(canStart(at('2026-12-02T23:50:00+02:00'), false).ok, true);
  assert.equal(canStart(at('2026-12-02T23:58:00+02:00'), false).code, 'closing');
  assert.equal(canStart(at('2026-12-06T12:00:00+02:00'), false).code, 'closed');
});

test('practice mode opens every day as its own round', () => {
  const sun = at('2026-12-06T12:00:00+02:00');
  const open = roundState(sun, true);
  assert.equal(open.open, 1);
  assert.notEqual(open.id, roundState(at('2026-12-05T12:00:00+02:00'), false).id);
  assert.equal(canStart(sun, true).ok, true);
});

function bank() {
  const b = Array.from({ length: 40 }, (_, i) => [`B${i}?`, 'Yes', ['No', 'Maybe', 'Later', 'Never']]);
  const s = [0, 1, 2].map((i) => [`S${i}?`, 'Red', ['Blue', 'Green', 'Yellow', 'White']]);
  return { b, s };
}

test('a run is 40 shuffled questions and the answer is not labelled', () => {
  let n = 0;
  const rand = () => {
    n += 1;
    return ((n * 17) % 100) / 100;
  };
  const run = buildRun(bank(), rand);
  assert.equal(run.qs.length, 40);
  assert.equal(run.qs[0].q, 'S0?');
  assert.equal(run.qs[19].q, 'S1?');
  assert.equal(run.qs[39].q, 'S2?');
  run.qs.forEach((q, i) => {
    assert.deepEqual(Object.keys(q).sort(), ['o', 'q']);
    const answer = q.q.startsWith('S') ? 'Red' : 'Yes';
    assert.equal(q.o[run.ans[i]], answer);
    assert.equal(new Set(q.o).size, q.o.length);
  });
  assert.equal(JSON.stringify(run.qs).includes('"ans"'), false);
});

test('colour pool still builds five options', () => {
  const run = buildRun({
    b: Array.from({ length: 37 }, (_, i) => [`C${i}?`, 'Red', 'C']),
    s: [['S?', '2', 'N'], ['S2?', '2', 'N'], ['S3?', '2', 'N']]
  }, Math.random);
  assert.equal(run.qs[1].o.length, 5);
  assert.ok(run.qs[1].o.includes('Red'));
  assert.equal(run.qs[0].o.length, 5);
});

test('the example question file is a full round', () => {
  const example = parseBank(readFileSync(new URL('../questions.example.json', import.meta.url), 'utf8'));
  const run = buildRun(example, () => 0.3);
  assert.equal(run.qs.length, 40);
  assert.equal(run.qs.some((q) => JSON.stringify(q).includes('"a"')), false);
});

test('question file accepts the old bank/current string', () => {
  const raw = JSON.stringify(bank());
  const parsed = parseBank({ data: raw });
  assert.equal(parsed.b.length, 40);
  assert.equal(parseBank(raw).s.length, 3);
});

function taps(n, step, choice) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ i, c: typeof choice === 'function' ? choice(i) : choice, t: (i + 1) * step });
  return out;
}

function marked(overrides) {
  const ans = Array.from({ length: 40 }, () => 0);
  return grade({
    ans,
    nopt: Array.from({ length: 40 }, () => 5),
    sponsor: [1, ...Array.from({ length: 18 }, () => 0), 1, ...Array.from({ length: 19 }, () => 0), 1],
    ...overrides
  });
}

test('honest run keeps the phone time when the network gap is inside the grace', () => {
  const client = taps(40, 1000, 0);
  const clientEnd = 40000;
  const result = marked({ startMs: 0, finishMs: clientEnd + 2000, taps: client });
  assert.equal(result.ok, true);
  assert.equal(result.done, 40);
  assert.equal(result.wrong, 0);
  assert.equal(result.t, 40000);
  assert.equal(result.timedOut, false);
  assert.deepEqual(result.sponsor, [1, 1, 1]);
});

test('a slow finish cannot be reported as a fast run', () => {
  const client = taps(40, 200, 0);
  const result = marked({ startMs: 0, finishMs: 60000, taps: client });
  assert.equal(result.ok, true);
  assert.equal(result.done, 40);
  assert.ok(result.t >= 60000 - MAX_GRACE_MS);
  assert.ok(result.t > 8000);
});

test('timestamps longer than the server saw are rejected', () => {
  const result = marked({ startMs: 0, finishMs: 10000, taps: taps(40, 1000, 0) });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'clock');
});

test('taps closer than a human gap are rejected', () => {
  const result = marked({
    startMs: 0,
    finishMs: 5000,
    taps: [{ i: 0, c: 0, t: MIN_TAP_MS }, { i: 1, c: 0, t: MIN_TAP_MS + 30 }]
  });
  assert.equal(result.code, 'fast');
});

test('a run that reaches the server too fast to have been played is rejected', () => {
  const result = marked({ startMs: 0, finishMs: 500, taps: taps(40, MIN_TAP_MS, 0) });
  assert.equal(result.ok, false);
});

test('wrong answers add 2 seconds and can use up the clock', () => {
  const penalties = marked({
    startMs: 0,
    finishMs: 4000,
    taps: [
      { i: 0, c: 1, t: 1000 },
      { i: 1, c: 0, t: 2000 },
      { i: 2, c: 0, t: 3000 }
    ]
  });
  assert.equal(penalties.done, 2);
  assert.equal(penalties.wrong, 1);
  assert.equal(penalties.t, 5000);

  const late = marked({
    startMs: 0,
    finishMs: 81000,
    taps: [
      { i: 0, c: 1, t: 79000 },
      { i: 1, c: 0, t: 79500 }
    ]
  });
  assert.equal(late.done, 0);
  assert.equal(late.wrong, 1);
  assert.equal(late.timedOut, true);
  assert.ok(81000 <= 100000);
  assert.ok(QUIZ_MS === 80000);
  assert.ok(CLOCK_SKEW_MS > 0);
});

test('ranking number matches the old score key', () => {
  assert.equal(scoreKey(40, 20000), 40 * 1000000 + (1000000 - 20000));
  assert.ok(scoreKey(10, 1000) > scoreKey(9, 1));
  assert.ok(scoreKey(10, 1000) > scoreKey(10, 5000));
  const round = 20000;
  const key = roundKey(round, 40, 20000);
  assert.ok(key >= round * 1e8 && key < (round + 1) * 1e8);
  assert.equal(better(null, round, key), true);
  assert.equal(better({ round, region: 'AF', key }, round, key), false);
  assert.equal(better({ round, region: 'AF', key: key - 1 }, round, key), true);
  assert.equal(better({ round: round - 1, region: 'AF', key: key + 10 }, round, key), true);
});

test('the answer token does not reveal the key, and a changed token is rejected', async () => {
  const key = await importRunKey(Buffer.from(new Uint8Array(32).map((_, i) => i + 1)).toString('base64'));
  const token = await seal(key, { v: 1, ans: [1, 2, 3] });
  assert.equal(token.includes('ans'), false);
  const opened = await openToken(key, token);
  assert.deepEqual(opened.ans, [1, 2, 3]);
  const chars = token.split('');
  chars[20] = chars[20] === 'a' ? 'b' : 'a';
  await assert.rejects(() => openToken(key, chars.join('')));
});

test('the player page no longer loads or writes the answer bank', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.equal(html.includes("doc(db,'bank'"), false);
  assert.equal(html.includes('/api/run/start'), true);
  assert.equal(html.includes('/api/run/finish'), true);
  assert.equal(html.includes("action:'start_run'"), true);
  assert.equal(html.includes("doc(db,'scores'"), true);
  assert.equal(html.includes('setDoc(doc(db,\'scores\''), false);
  assert.equal(html.includes('setDoc(doc(db,\'players\''), false);
  assert.equal(html.includes('setDoc(doc(db,\'claims\''), true);
});
