// Scoring rules for adRush. This file does not talk to Firebase or Turnstile.
// worker/index.js calls these functions. The tests call them too.
//
// A run is two steps: start (hand out shuffled questions, no answers) and
// finish (mark the taps). The answer key travels inside an encrypted token,
// not in a Firestore read on every run.

export const QUIZ_MS = 80000;
export const PENALTY_MS = 2000;
export const CLOSE_MS = 180000;
export const MIN_TAP_MS = 50;
// Per tap, give back at most this much of the gap between "server sent the
// question" and "server got the tap". That gap is mostly the connection.
export const TAP_GRACE_MS = 3000;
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

// 37 general questions plus the 3 sponsor questions, fixed slots: 1st, 4th, 8th.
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
  items.splice(3, 0, sponsor[1]);
  items.splice(7, 0, sponsor[2]);
  return {
    qs: items.map((it) => ({ q: it.q, o: it.o })),
    ans: items.map((it) => it.a),
    nopt: items.map((it) => it.o.length),
    sponsor: items.map((it) => it.sponsor)
  };
}

// Questions the phone is allowed to see. No answer index.
export function publicQuestions(built) {
  let seen = 0;
  return built.qs.map((q, i) => {
    const sp = built.sponsor[i] ? seen : null;
    if (built.sponsor[i]) seen += 1;
    return { q: q.q, o: q.o.slice(), sp };
  });
}

export function newRun(fields) {
  return {
    uid: fields.uid,
    round: fields.round,
    used: fields.used,
    name: fields.name,
    ans: fields.ans,
    nopt: fields.nopt,
    sponsor: fields.sponsor,
    i: 0,
    tried: [],
    elapsed: 0,
    pen: 0,
    done: 0,
    wrong: 0,
    t: 0,
    qSentAt: 0,
    over: false,
    timedOut: false,
    last: null
  };
}

export function remaining(run) {
  return Math.max(0, QUIZ_MS - run.elapsed - run.pen);
}

// serverGap is how long the server waited after it sent the question.
// clientMs is how long the phone says the player was looking at it.
// The difference is the connection. Give that back, up to TAP_GRACE_MS.
export function chargeThink(serverGap, clientMs) {
  if (!Number.isInteger(clientMs) || clientMs < 0 || clientMs > QUIZ_MS + CLOCK_SKEW_MS) {
    return { ok: false, code: 'bad' };
  }
  if (!Number.isFinite(serverGap) || serverGap < 0) return { ok: false, code: 'clock' };
  if (clientMs > serverGap + CLOCK_SKEW_MS) return { ok: false, code: 'clock' };
  const credit = Math.min(Math.max(serverGap - clientMs, 0), TAP_GRACE_MS);
  const charged = Math.round(serverGap - credit);
  if (charged < MIN_TAP_MS) return { ok: false, code: 'fast' };
  return { ok: true, charged };
}

function snapshot(run, extra) {
  return Object.assign({
    rem: remaining(run),
    pen: run.pen,
    wrong: run.wrong,
    done: run.done,
    t: run.t,
    over: run.over ? 1 : 0,
    timedOut: run.timedOut ? 1 : 0,
    round: run.round,
    used: run.used
  }, extra);
}

// One tap. Mutates run. The correct option is included only when this tap is right.
export function applyTap(run, input, now) {
  if (!run) return { ok: false, code: 'used' };
  if (run.last && run.last.i === input.i && run.last.c === input.c) {
    return { ok: true, repeat: true, result: Object.assign({}, run.last.result, { rem: remaining(run) }) };
  }
  if (run.over) return { ok: false, code: 'order' };
  if (!Number.isInteger(input.i) || !Number.isInteger(input.c)) return { ok: false, code: 'bad' };
  if (input.i !== run.i) return { ok: false, code: 'order' };
  if (input.c < 0 || input.c >= run.nopt[run.i]) return { ok: false, code: 'bad' };
  if (run.tried.includes(input.c)) return { ok: false, code: 'order' };

  const sentAt = run.qSentAt || (now - Math.min(Math.max(input.clientMs || 0, 0), QUIZ_MS));
  const think = chargeThink(now - sentAt, input.clientMs);
  if (!think.ok) return think;
  if (!run.qSentAt) run.qSentAt = sentAt;

  if (run.elapsed + run.pen >= QUIZ_MS || run.elapsed + think.charged + run.pen >= QUIZ_MS) {
    run.elapsed = Math.min(QUIZ_MS, run.elapsed + think.charged);
    run.over = true;
    run.timedOut = true;
    run.qSentAt = now;
    const result = snapshot(run, { correct: 0 });
    run.last = { i: input.i, c: input.c, result: Object.assign({}, result) };
    return { ok: true, result };
  }

  run.elapsed += think.charged;
  const correct = input.c === run.ans[run.i];
  if (!correct) {
    run.wrong += 1;
    run.pen += PENALTY_MS;
    run.tried = run.tried.concat([input.c]);
    run.qSentAt = now;
    if (run.elapsed + run.pen >= QUIZ_MS) {
      run.over = true;
      run.timedOut = true;
    }
    const result = snapshot(run, { correct: 0 });
    run.last = { i: input.i, c: input.c, result: Object.assign({}, result) };
    return { ok: true, result };
  }

  run.done += 1;
  run.t = run.elapsed + run.pen;
  run.i += 1;
  run.tried = [];
  run.qSentAt = now;
  if (run.i >= 40) run.over = true;
  const result = snapshot(run, { correct: 1, answer: input.c });
  run.last = { i: input.i, c: input.c, result: Object.assign({}, result) };
  return { ok: true, result };
}

export function closeRun(run, now) {
  if (!run) return { ok: false, code: 'used' };
  if (!run.over) {
    run.over = true;
    run.timedOut = run.i < 40;
    run.qSentAt = now || run.qSentAt;
  }
  return { ok: true, result: snapshot(run, { correct: 0 }) };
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

