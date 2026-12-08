import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  applyTap, better, buildRun, canStart, chargeThink, newRun, parseBank,
  publicQuestions, QUIZ_MS, roundKey, roundState, scoreKey, TAP_GRACE_MS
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
  assert.equal(run.qs[3].q, 'S1?');
  assert.equal(run.qs[7].q, 'S2?');
  assert.equal(run.qs[1].q.startsWith('B'), true);
  assert.equal(run.qs[39].q.startsWith('B'), true);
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

function fresh() {
  return newRun({
    uid: 'u',
    round: 1,
    used: 1,
    name: 'A',
    ans: Array.from({ length: 40 }, () => 0),
    nopt: Array.from({ length: 40 }, () => 5),
    sponsor: [1, ...Array.from({ length: 18 }, () => 0), 1, ...Array.from({ length: 19 }, () => 0), 1]
  });
}

test('connection time is given back, and a lied-about fast tap is not', () => {
  const honest = chargeThink(3000, 800);
  assert.equal(honest.ok, true);
  assert.equal(honest.charged, 800);
  const lied = chargeThink(10000, 100);
  assert.equal(lied.ok, true);
  assert.equal(lied.charged, 10000 - TAP_GRACE_MS);
  assert.equal(chargeThink(1000, 5000).code, 'clock');
  assert.equal(chargeThink(20, 20).code, 'fast');
});

test('a wrong tap adds 2 seconds and the right tap is told only after it is chosen', () => {
  const run = fresh();
  run.qSentAt = 1000;
  const wrong = applyTap(run, { i: 0, c: 1, clientMs: 500 }, 1500);
  assert.equal(wrong.result.correct, 0);
  assert.equal(wrong.result.answer, undefined);
  assert.equal(wrong.result.pen, 2000);
  assert.equal(wrong.result.wrong, 1);
  assert.equal(JSON.stringify(wrong.result).includes('"ans"'), false);
  const again = applyTap(run, { i: 0, c: 1, clientMs: 100 }, 1600);
  assert.equal(again.repeat, true);
  assert.equal(run.pen, 2000);
  const skip = applyTap(run, { i: 1, c: 0, clientMs: 400 }, 2000);
  assert.equal(skip.code, 'order');
  const right = applyTap(run, { i: 0, c: 0, clientMs: 400 }, 2200);
  assert.equal(right.result.correct, 1);
  assert.equal(right.result.answer, 0);
  assert.equal(right.result.done, 1);
  assert.equal(right.result.t, 500 + 400 + 2000);
  assert.equal(run.i, 1);
});

test('time running out does not count the late tap', () => {
  const run = fresh();
  run.qSentAt = 0;
  run.elapsed = 79000;
  const late = applyTap(run, { i: 0, c: 0, clientMs: 2000 }, 2000);
  assert.equal(late.result.over, 1);
  assert.equal(late.result.timedOut, 1);
  assert.equal(late.result.done, 0);
  assert.equal(late.result.answer, undefined);
  assert.equal(QUIZ_MS, 80000);
});

test('the phone payload has questions and no answer index', () => {
  let n = 0;
  const run = buildRun(bank(), () => {
    n += 1;
    return ((n * 17) % 100) / 100;
  });
  const qs = publicQuestions(run);
  assert.equal(qs[0].sp, 0);
  assert.equal(qs[3].sp, 1);
  assert.equal(qs[7].sp, 2);
  assert.equal(qs[1].sp, null);
  assert.equal(qs[19].sp, null);
  assert.equal(JSON.stringify(qs).includes('"ans"'), false);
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

test('the player page still praises a streak and does not write scores itself', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.equal(html.includes("doc(db,'bank'"), false);
  assert.equal(html.includes('/api/run/answer'), true);
  assert.equal(html.includes('function praise'), true);
  assert.equal(html.includes('.opt.bad'), true);
  assert.equal(html.includes("doc(db,'scores'"), true);
  assert.equal(html.includes('setDoc(doc(db,\'scores\''), false);
  assert.equal(html.includes('setDoc(doc(db,\'claims\''), false);
  assert.equal(html.includes('/api/claim/submit'), true);
});
