// Winner claims. Files go to the private R2 bucket, encrypted first.
// Firestore gets metadata only: no file bytes, no plaintext ID or account number.

import {
  BUILD_DELAY_MS, CONSENT_TEXT, DAY, LINK_SECONDS, actorRole, claimDays, cleanLegalName,
  clipName, dataKeyBytes, decryptBytes, decryptString, digits, eligibilityMessage,
  encryptBytes, encryptString, exportClaimMetadata, fileAllowed, fileRetainUntil,
  firstRound, fmtSast, hmacHex, isRoundStart, monthKey, namesMatch, objectPrefix, PDF_MAX, playRoundId,
  ownObjectKey, parsePrizes, pepperOk, randomHex, rankScores, readLink, redactLog,
  roundCloseMs, roundsInClaimWindow, sha256Hex, signLink, sniff, statusLabel,
  storeNames, validId
} from './claim-logic.js';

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

function problem(message, code, status) {
  const err = new Error(message);
  err.code = code;
  err.status = status || 400;
  return err;
}

function clock(deps) {
  return deps && deps.now ? deps.now() : Date.now();
}

function note(deps, event, fields) {
  if (deps && deps.log) deps.log(event, redactLog(fields || {}));
}

function namesOf(env) {
  return storeNames(env && env.SCHEDULE === 'open');
}

function previewOf(env) {
  return !!(env && env.SCHEDULE === 'open');
}

async function emailHmacOf(env, deps, uid) {
  if (!pepperOk(env)) return '';
  const player = await deps.getDoc(env, 'players/' + uid);
  const stored = player.exists && typeof player.data.emailHmac === 'string' ? player.data.emailHmac : '';
  if (/^[a-f0-9]{64}$/.test(stored)) return stored;
  if (!deps.lookupEmail) return '';
  const email = await deps.lookupEmail(env, uid);
  if (!email) return '';
  return hmacHex(env.CLAIM_ID_PEPPER, 'email:' + String(email).trim().toLowerCase());
}

async function priorWin(env, deps, names, month, round, uid, emailHmac) {
  const uidDoc = await deps.getDoc(env, names.month + '/' + month + '/uid/' + uid);
  if (uidDoc.exists && Number(uidDoc.data.round) !== Number(round)) return true;
  if (emailHmac) {
    const emailDoc = await deps.getDoc(env, names.month + '/' + month + '/email/' + emailHmac);
    if (emailDoc.exists && (emailDoc.data.uid !== uid || Number(emailDoc.data.round) !== Number(round))) return true;
  }
  return false;
}

function parseStored(data) {
  let winners = [];
  let skipped = [];
  let voided = [];
  try { winners = JSON.parse(data.winnersJson || '[]'); } catch (e) { winners = []; }
  try { skipped = JSON.parse(data.skippedJson || '[]'); } catch (e) { skipped = []; }
  try { voided = JSON.parse(data.voidedJson || '[]'); } catch (e) { voided = []; }
  return {
    winners: Array.isArray(winners) ? winners : [],
    skipped: Array.isArray(skipped) ? skipped : [],
    voided: Array.isArray(voided) ? voided : [],
    filled: data.filled === 1,
    month: data.month || '',
    close: Number(data.close) || 0,
    windowEnds: Number(data.windowEnds) || 0
  };
}

function publicWinner(row) {
  return { uid: row.uid, name: row.name, rank: row.rank, prize: row.prize, status: row.status || 'open' };
}

async function readWinners(env, deps, names, round) {
  const doc = await deps.getDoc(env, names.winners + '/' + round);
  if (!doc.exists) return null;
  return { doc, list: parseStored(doc.data) };
}

async function walkRound(env, deps, names, round, month, voidedUids) {
  const prizes = parsePrizes(env.PRIZE_TABLE);
  const scores = rankScores(await deps.queryScores(env, round, 100)).slice(0, 100);
  const winners = [];
  const skipped = [];
  let scoreRank = 0;
  for (const row of scores) {
    scoreRank += 1;
    if (winners.length >= prizes.length) break;
    if (voidedUids.has(row.id)) continue;
    const emailHmac = await emailHmacOf(env, deps, row.id);
    const won = await priorWin(env, deps, names, month, round, row.id, emailHmac);
    if (won) {
      skipped.push({
        uid: row.id,
        name: clipName(row.data.name),
        scoreRank,
        reason: 'already won this calendar month'
      });
      continue;
    }
    winners.push({
      uid: row.id,
      name: clipName(row.data.name),
      rank: winners.length + 1,
      prize: prizes[winners.length],
      status: 'open',
      emailHmac
    });
  }
  return { winners, skipped, prizes, scoresSeen: scores.length };
}

function winnerFields(round, month, close, windowEnds, walked, voided, now) {
  return {
    round,
    month,
    close,
    windowEnds,
    prizes: walked.prizes.join(','),
    filled: walked.winners.length === walked.prizes.length ? 1 : 0,
    winnersJson: JSON.stringify(walked.winners.map(publicWinner)),
    skippedJson: JSON.stringify(walked.skipped),
    voidedJson: JSON.stringify(voided || []),
    builtAt: now
  };
}

function registerWrites(names, month, round, winners, now, already) {
  const writes = [];
  for (const row of winners) {
    if (already && already.has(row.uid)) continue;
    writes.push({
      path: names.month + '/' + month + '/uid/' + row.uid,
      fields: { uid: row.uid, round, rank: row.rank, emailHmac: row.emailHmac || '', at: now }
    });
    if (row.emailHmac) {
      writes.push({
        path: names.month + '/' + month + '/email/' + row.emailHmac,
        fields: { uid: row.uid, round }
      });
    }
  }
  return writes;
}

export async function selectRound(env, deps, round, opts) {
  if (!pepperOk(env)) throw problem('Prize claims are not set up yet.', 'claim_config', 503);
  const daily = previewOf(env);
  const names = namesOf(env);
  const now = clock(deps);
  const days = claimDays(env);
  const first = firstRound(env);
  if (!isRoundStart(round, daily)) throw problem('That is not a round.', 'round', 400);
  if (round < first) throw problem('Claims are not open for that round.', 'round', 400);
  const close = roundCloseMs(round, daily);
  if (now < close) throw problem('That round is still open.', 'round', 400);
  const force = opts && opts.force;
  if (!force && now < close + BUILD_DELAY_MS) {
    throw problem('Winners are counted a few minutes after the round closes.', 'round', 400);
  }
  if (!force && now >= close + days * DAY) throw problem('The claim window for that round has closed.', 'window', 403);

  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await readWinners(env, deps, names, round);
    if (existing) return existing.list;
    const month = monthKey(close);
    const walked = await walkRound(env, deps, names, round, month, new Set());
    const fields = winnerFields(round, month, close, close + days * DAY, walked, [], now);
    const writes = [{ path: names.winners + '/' + round, fields }].concat(
      registerWrites(names, month, round, walked.winners, now)
    );
    const response = await deps.commit(env, writes);
    if (response.ok) {
      note(deps, 'winners', { round, count: walked.winners.length, skipped: walked.skipped.length });
      return parseStored(fields);
    }
    if (response.status !== 409) throw problem('Could not save the winner list.', 'server', 502);
  }
  const again = await readWinners(env, deps, names, round);
  if (again) return again.list;
  throw problem('Could not save the winner list.', 'server', 502);
}

export async function lookupEligibility(env, user, roundId, daily, deps) {
  const names = storeNames(!!daily);
  const close = roundCloseMs(roundId, !!daily);
  const month = monthKey(close);
  const notice = eligibilityMessage(close);
  const uid = user && user.uid;
  if (!uid) return { eligible: true, month, checked: 0, ...notice, message: '' };
  const uidDoc = await deps.getDoc(env, names.month + '/' + month + '/uid/' + uid);
  let emailHit = false;
  if (pepperOk(env) && user.email && user.emailVerified === true) {
    const emailHmac = await hmacHex(env.CLAIM_ID_PEPPER, 'email:' + String(user.email).trim().toLowerCase());
    const emailDoc = await deps.getDoc(env, names.month + '/' + month + '/email/' + emailHmac);
    emailHit = emailDoc.exists;
  }
  const won = uidDoc.exists || emailHit;
  return {
    eligible: !won,
    month,
    checked: 1,
    until: notice.until,
    untilLabel: notice.untilLabel,
    message: won ? notice.message : ''
  };
}

function claimView(place, claimDoc, roundInfo) {
  let status = 'open';
  if (claimDoc && claimDoc.exists && claimDoc.data.status === 'void') status = 'void';
  else if (claimDoc && claimDoc.exists && claimDoc.data.fileClaim === 1) status = claimDoc.data.status || 'submitted';
  else if (place && place.status === 'void') status = 'void';
  return {
    round: roundInfo.id,
    rank: place ? place.rank : 0,
    prize: place ? place.prize : 0,
    status,
    statusLabel: statusLabel(status),
    windowEnds: roundInfo.windowEnds,
    windowLabel: fmtSast(roundInfo.windowEnds)
  };
}

async function statusFor(env, deps, user) {
  const daily = previewOf(env);
  const names = namesOf(env);
  const now = clock(deps);
  const rounds = roundsInClaimWindow(now, claimDays(env), daily, firstRound(env));
  const claims = [];
  for (const round of rounds) {
    let list;
    try {
      list = await selectRound(env, deps, round.id, { force: false });
    } catch (err) {
      if (err && (err.code === 'round' || err.code === 'window')) continue;
      throw err;
    }
    const place = list.winners.find((row) => row.uid === user.uid);
    const voided = (list.voided || []).find((row) => row.uid === user.uid);
    if (!place && !voided) continue;
    const claimDoc = await deps.getDoc(env, names.claims + '/' + user.uid + '_' + round.id);
    const view = claimView(place || { rank: 0, prize: 0, status: 'void' }, claimDoc, round);
    if (voided && view.status === 'open') view.status = 'void';
    view.statusLabel = statusLabel(view.status);
    claims.push(view);
  }
  return { winner: claims.length > 0, claims };
}

async function fileParts(entry) {
  if (!entry || typeof entry.arrayBuffer !== 'function') return null;
  const size = typeof entry.size === 'number' ? entry.size : 0;
  if (size > PDF_MAX) return { size, bytes: null };
  const bytes = new Uint8Array(await entry.arrayBuffer());
  return { size: bytes.length, bytes };
}

async function checkedFile(entry, label) {
  const part = await fileParts(entry);
  if (!part || !part.bytes) {
    const tooBig = part && part.size > PDF_MAX;
    throw problem(
      tooBig
        ? 'The ' + label + ' file is too big. A photo must be under 1 MB. A PDF must be under 2 MB.'
        : 'Choose a ' + label + ' file.',
      tooBig ? 'size' : 'file',
      tooBig ? 413 : 400
    );
  }
  const type = sniff(part.bytes);
  if (!type) throw problem('The ' + label + ' file must be a PDF, JPG or PNG.', 'type', 415);
  if (!fileAllowed(type, part.bytes.length)) {
    throw problem(
      type === 'application/pdf'
        ? 'That PDF is over 2 MB. Photograph the page instead.'
        : 'That photo is over 1 MB. Crop it or take it again.',
      'size',
      413
    );
  }
  return { type, bytes: part.bytes };
}

async function putEncrypted(env, key, bytes) {
  const sealed = await encryptBytes(env.CLAIM_DATA_KEY, bytes);
  await env.CLAIM_FILES.put(key, sealed, {
    httpMetadata: { contentType: 'application/octet-stream' },
    customMetadata: { enc: 'aes-256-gcm' }
  });
}

async function deleteQuiet(env, key) {
  try {
    if (env.CLAIM_FILES && key) await env.CLAIM_FILES.delete(key);
  } catch (e) {
    /* the claim commit is the record; a leftover ciphertext stays unreadable without the key */
  }
}

async function voidDuplicate(env, deps, user, round, idHmac, idLast4) {
  const names = namesOf(env);
  const now = clock(deps);
  const doc = await deps.getDoc(env, names.winners + '/' + round);
  if (!doc.exists) throw problem('Winner list is not ready.', 'server', 503);
  const list = parseStored(doc.data);
  const month = list.month || monthKey(roundCloseMs(round, previewOf(env)));
  const voided = (list.voided || []).slice();
  if (!voided.some((row) => row.uid === user.uid)) {
    const place = list.winners.find((row) => row.uid === user.uid);
    voided.push({ uid: user.uid, name: place ? place.name : 'Player', reason: 'duplicate-id', at: now });
  }
  const voidSet = new Set(voided.map((row) => row.uid));
  const walked = await walkRound(env, deps, names, round, month, voidSet);
  for (const row of walked.winners) {
    const prev = list.winners.find((item) => item.uid === row.uid);
    if (prev && prev.status && prev.status !== 'open') row.status = prev.status;
  }
  const kept = new Set(list.winners.map((row) => row.uid));
  const fields = winnerFields(round, month, list.close, list.windowEnds, walked, voided, now);
  const claimPath = names.claims + '/' + user.uid + '_' + round;
  const existing = await deps.getDoc(env, claimPath);
  const claimWrite = {
    path: claimPath,
    fields: {
      round,
      uid: user.uid,
      status: 'void',
      fileClaim: 1,
      reason: 'duplicate-id',
      idHmac,
      idLast4,
      at: now
    }
  };
  if (existing.exists) {
    claimWrite.updateTime = existing.updateTime;
    claimWrite.deleteFields = ['idno', 'acc', 'email'];
  }
  const writes = [{ path: names.winners + '/' + round, updateTime: doc.updateTime, fields }]
    .concat(registerWrites(names, month, round, walked.winners, now, kept))
    .concat([claimWrite]);
  const response = await deps.commit(env, writes);
  if (!response.ok && response.status !== 409) throw problem('Could not update the winner list.', 'server', 502);
  note(deps, 'claim_void', { round, reason: 'duplicate-id' });
}

async function submitClaim(request, env, deps, user) {
  if (!pepperOk(env) || !dataKeyBytes(env.CLAIM_DATA_KEY) || !env.CLAIM_FILES) {
    throw problem('Prize claims are not set up yet.', 'claim_config', 503);
  }
  const length = Number(request.headers.get('content-length') || 0);
  if (length > 4.5 * 1024 * 1024) throw problem('Those files are too big.', 'size', 413);
  const form = await request.formData();
  const round = Number(form.get('round'));
  const daily = previewOf(env);
  const names = namesOf(env);
  const now = clock(deps);
  if (!Number.isInteger(round) || !isRoundStart(round, daily) || round < firstRound(env)) {
    throw problem('That round cannot be claimed.', 'round', 400);
  }
  const close = roundCloseMs(round, daily);
  if (now < close || now >= close + claimDays(env) * DAY) {
    throw problem('The claim window for that round has closed.', 'window', 403);
  }
  const name = cleanLegalName(form.get('name'));
  const idno = digits(form.get('idno'), 13, 13);
  const bank = String(form.get('bank') || '').replace(/[\u0000-\u001f]/g, '').trim();
  const acc = digits(form.get('acc'), 6, 16);
  const accName = cleanLegalName(form.get('accName'));
  const sig = String(form.get('sig') || '').replace(/[\u0000-\u001f]/g, '').trim();
  const cellRaw = String(form.get('cell') || '').replace(/[\s()-]/g, '');
  const cell = cellRaw ? ((/^(\+27|0)\d{9}$/.test(cellRaw)) ? cellRaw : null) : '';
  if (!name || !idno || !validId(idno, now)) throw problem('Enter your full name and a valid South African ID number. You must be 18 or older.', 'id', 400);
  if (bank.length < 2 || bank.length > 40 || !acc) throw problem('Enter the bank name and the account number.', 'bank', 400);
  if (cell === null) throw problem('That cell number does not look like a South African number. You can leave it blank.', 'cell', 400);
  if (!namesMatch(name, accName)) throw problem('The account holder name must match your full name.', 'name', 400);
  if (!namesMatch(name, sig)) throw problem('Your signature must match your full name.', 'name', 400);
  if (String(form.get('consent') || '') !== 'yes') throw problem('Tick the consent box to continue.', 'consent', 400);

  const list = await selectRound(env, deps, round, { force: false });
  const place = list.winners.find((row) => row.uid === user.uid);
  if (!place) throw problem('Only an official winner can claim.', 'not_winner', 403);
  const claimPath = names.claims + '/' + user.uid + '_' + round;
  const existing = await deps.getDoc(env, claimPath);
  if (existing.exists && (existing.data.fileClaim === 1 || existing.data.status === 'void')) {
    throw problem('This prize was already claimed.', 'once', 409);
  }

  const idHmac = await hmacHex(env.CLAIM_ID_PEPPER, 'id:' + idno);
  const idDoc = await deps.getDoc(env, names.month + '/' + list.month + '/id/' + idHmac);
  if (idDoc.exists && idDoc.data.uid !== user.uid) {
    await voidDuplicate(env, deps, user, round, idHmac, idno.slice(-4));
    throw problem('This ID number was already used for a prize this month.', 'duplicate', 409);
  }

  const idFile = await checkedFile(form.get('idFile'), 'ID');
  const bankFile = await checkedFile(form.get('bankFile'), 'bank');
  const stem = objectPrefix(previewOf(env)) + '/' + round + '/' + user.uid + '/' + randomHex(16);
  const idKey = stem + '/id';
  const bankKey = stem + '/bank';
  await putEncrypted(env, idKey, idFile.bytes);
  await putEncrypted(env, bankKey, bankFile.bytes);

  const emailHmac = user.email && user.emailVerified === true
    ? await hmacHex(env.CLAIM_ID_PEPPER, 'email:' + String(user.email).trim().toLowerCase())
    : '';
  const accHmac = await hmacHex(env.CLAIM_ID_PEPPER, 'acc:' + acc);
  const consentHash = await sha256Hex(CONSENT_TEXT);
  const winnersDoc = await deps.getDoc(env, names.winners + '/' + round);
  const current = winnersDoc.exists ? parseStored(winnersDoc.data) : list;
  const winners = current.winners.map((row) => row.uid === user.uid ? { ...row, status: 'submitted' } : row);
  const claimFields = {
    round,
    uid: user.uid,
    rank: place.rank,
    prize: place.prize,
    status: 'submitted',
    fileClaim: 1,
    name,
    bank: bank.slice(0, 40),
    accName,
    accLast4: acc.slice(-4),
    idLast4: idno.slice(-4),
    idEnc: await encryptString(env.CLAIM_DATA_KEY, idno),
    accEnc: await encryptString(env.CLAIM_DATA_KEY, acc),
    idHmac,
    accHmac,
    emailHmac,
    cell,
    sig: sig.slice(0, 80),
    consent: 'TODO-LEGAL',
    consentHash,
    mkt: String(form.get('mkt') || '') === 'yes' ? 1 : 0,
    idKey,
    bankKey,
    idBytes: idFile.bytes.length,
    bankBytes: bankFile.bytes.length,
    idType: idFile.type,
    bankType: bankFile.type,
    submittedAt: now
  };
  const claimWrite = { path: claimPath, fields: claimFields };
  if (existing.exists) {
    claimWrite.updateTime = existing.updateTime;
    claimWrite.deleteFields = ['idno', 'acc', 'email'];
  }
  const writes = [
    claimWrite,
    {
      path: names.winners + '/' + round,
      updateTime: winnersDoc.updateTime,
      fields: {
        round,
        month: current.month || list.month,
        close: current.close || list.close,
        windowEnds: current.windowEnds || list.windowEnds,
        prizes: (current.winners.length ? parsePrizes(env.PRIZE_TABLE) : parsePrizes(env.PRIZE_TABLE)).join(','),
        filled: current.filled ? 1 : 0,
        winnersJson: JSON.stringify(winners.map(publicWinner)),
        skippedJson: JSON.stringify(current.skipped || []),
        voidedJson: JSON.stringify(current.voided || []),
        builtAt: now
      }
    },
    { path: names.month + '/' + (current.month || list.month) + '/id/' + idHmac, fields: { uid: user.uid, round } },
    {
      path: names.log + '/' + randomHex(12),
      fields: { at: now, actor: String(user.email || '').slice(0, 120), role: 'winner', action: 'upload', round, objectKey: stem }
    }
  ];
  const response = await deps.commit(env, writes);
  if (!response.ok) {
    await deleteQuiet(env, idKey);
    await deleteQuiet(env, bankKey);
    if (response.status === 409) {
      const again = await deps.getDoc(env, names.month + '/' + (current.month || list.month) + '/id/' + idHmac);
      if (again.exists && again.data.uid !== user.uid) {
        await voidDuplicate(env, deps, user, round, idHmac, idno.slice(-4));
        throw problem('This ID number was already used for a prize this month.', 'duplicate', 409);
      }
      throw problem('This prize was already claimed.', 'once', 409);
    }
    throw problem('Could not save the claim.', 'server', 502);
  }
  note(deps, 'claim_upload', { round, bytes: idFile.bytes.length + bankFile.bytes.length });
  return {
    ok: true,
    round,
    rank: place.rank,
    prize: place.prize,
    status: 'submitted',
    statusLabel: statusLabel('submitted')
  };
}

function requireStaff(user, env, ownerOnly) {
  const role = actorRole(user, env);
  if (!role || (ownerOnly && role !== 'owner')) throw problem('You cannot open these files.', 'role', 403);
  if (!user.mfa) throw problem('Turn on an authenticator app, then sign in again, before opening a file.', 'mfa', 403);
  return role;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > 20000) throw problem('That request is too large.', 'bad', 413);
  try {
    return JSON.parse(text || '{}');
  } catch (e) {
    throw problem('That request could not be read.', 'bad', 400);
  }
}

async function issueLink(env, deps, user, body) {
  const role = requireStaff(user, env, false);
  const names = namesOf(env);
  const round = Number(body.round);
  const uid = String(body.uid || '');
  const kind = body.kind === 'bank' ? 'bank' : body.kind === 'id' ? 'id' : '';
  if (!kind || !/^[A-Za-z0-9]{1,128}$/.test(uid) || !Number.isInteger(round)) {
    throw problem('That file could not be found.', 'file', 404);
  }
  const claim = await deps.getDoc(env, names.claims + '/' + uid + '_' + round);
  if (!claim.exists || claim.data.fileClaim !== 1) throw problem('That file could not be found.', 'file', 404);
  const key = kind === 'id' ? claim.data.idKey : claim.data.bankKey;
  if (!ownObjectKey(key, previewOf(env), round, uid)) throw problem('That file could not be found.', 'file', 404);
  const now = clock(deps);
  const exp = Math.floor(now / 1000) + LINK_SECONDS;
  const nonce = randomHex(16);
  const token = await signLink(env.CLAIM_DATA_KEY, { k: key, exp, n: nonce, rnd: round, kind });
  await deps.commit(env, [{
    path: names.log + '/' + randomHex(12),
    fields: { at: now, actor: String(user.email || '').slice(0, 120), role, action: 'link', round, objectKey: key }
  }]);
  note(deps, 'claim_access', { action: 'link', round, role });
  return { token, exp };
}

async function downloadFile(request, env, deps, user) {
  const role = requireStaff(user, env, false);
  const body = await readJson(request);
  const payload = await readLink(env.CLAIM_DATA_KEY, body.token);
  const now = clock(deps);
  if (!payload || !payload.k || !payload.n || !payload.exp || payload.exp < Math.floor(now / 1000)) {
    throw problem('That link has expired.', 'link', 410);
  }
  if (!ownObjectKey(payload.k, previewOf(env), payload.rnd, payload.k.split('/')[2])) {
    throw problem('That file could not be found.', 'file', 404);
  }
  const names = namesOf(env);
  const opened = await deps.commit(env, [{
    path: names.link + '/' + payload.n,
    fields: { exp: payload.exp, round: Number(payload.rnd) || 0, kind: String(payload.kind || ''), at: now, role }
  }, {
    path: names.log + '/' + randomHex(12),
    fields: {
      at: now,
      actor: String(user.email || '').slice(0, 120),
      role,
      action: 'download',
      round: Number(payload.rnd) || 0,
      objectKey: String(payload.k).slice(0, 200)
    }
  }]);
  if (!opened.ok) throw problem('That link was already used.', 'link', 410);
  const object = await env.CLAIM_FILES.get(payload.k);
  if (!object) throw problem('That file could not be found.', 'file', 404);
  const sealed = new Uint8Array(await object.arrayBuffer());
  const plain = await decryptBytes(env.CLAIM_DATA_KEY, sealed);
  const type = sniff(plain) || 'application/octet-stream';
  const ext = type === 'application/pdf' ? '.pdf' : type === 'image/png' ? '.png' : '.jpg';
  note(deps, 'claim_access', { action: 'download', round: Number(payload.rnd) || 0, role });
  return new Response(plain, {
    status: 200,
    headers: {
      'content-type': type,
      'content-disposition': 'attachment; filename="' + (payload.kind === 'bank' ? 'bank' : 'id') + ext + '"',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    }
  });
}

async function revealNumbers(env, deps, user, body) {
  const role = requireStaff(user, env, false);
  const names = namesOf(env);
  const round = Number(body.round);
  const uid = String(body.uid || '');
  if (!/^[A-Za-z0-9]{1,128}$/.test(uid) || !Number.isInteger(round)) throw problem('That claim could not be found.', 'file', 404);
  const claim = await deps.getDoc(env, names.claims + '/' + uid + '_' + round);
  if (!claim.exists || !claim.data.idEnc) throw problem('That claim could not be found.', 'file', 404);
  const idno = await decryptString(env.CLAIM_DATA_KEY, claim.data.idEnc);
  const acc = claim.data.accEnc ? await decryptString(env.CLAIM_DATA_KEY, claim.data.accEnc) : '';
  const now = clock(deps);
  const logged = await deps.commit(env, [{
    path: names.log + '/' + randomHex(12),
    fields: { at: now, actor: String(user.email || '').slice(0, 120), role, action: 'reveal', round, objectKey: '' }
  }]);
  if (!logged.ok) throw problem('Could not open that record.', 'server', 502);
  note(deps, 'claim_access', { action: 'reveal', round, role });
  return { idno, acc };
}

async function adminView(env, deps, user, round) {
  requireStaff(user, env, false);
  const names = namesOf(env);
  const list = await selectRound(env, deps, round, { force: false });
  const claims = [];
  for (const row of list.winners.concat(list.voided || [])) {
    const doc = await deps.getDoc(env, names.claims + '/' + row.uid + '_' + round);
    claims.push({ uid: row.uid, claim: doc.exists ? doc.data : null });
  }
  const hmacCount = (key) => {
    const map = new Map();
    for (const item of claims) {
      const value = item.claim && item.claim[key];
      if (!value) continue;
      map.set(value, (map.get(value) || 0) + 1);
    }
    return map;
  };
  const idCounts = hmacCount('idHmac');
  const accCounts = hmacCount('accHmac');
  const pack = (row) => {
    const found = claims.find((item) => item.uid === row.uid);
    const claim = found && found.claim;
    const meta = claim ? exportClaimMetadata(claim) : null;
    return {
      uid: row.uid,
      name: row.name,
      rank: row.rank || 0,
      prize: row.prize || 0,
      status: claim && claim.status ? claim.status : (row.status || row.reason || 'open'),
      idLast4: claim && claim.idLast4 || '',
      accLast4: claim && claim.accLast4 || '',
      hasId: !!(claim && claim.idKey),
      hasBank: !!(claim && claim.bankKey),
      dupId: !!(claim && idCounts.get(claim.idHmac) > 1),
      dupAcc: !!(claim && accCounts.get(claim.accHmac) > 1),
      meta
    };
  };
  return {
    round,
    month: list.month,
    filled: list.filled,
    tableNotFilled: !list.filled,
    prizes: parsePrizes(env.PRIZE_TABLE),
    winners: list.winners.map(pack),
    skipped: list.skipped,
    voided: (list.voided || []).map(pack)
  };
}

async function setClaimStatus(env, deps, user, body, status) {
  const role = requireStaff(user, env, false);
  const names = namesOf(env);
  const round = Number(body.round);
  const uid = String(body.uid || '');
  if (!/^[A-Za-z0-9]{1,128}$/.test(uid)) throw problem('That claim could not be found.', 'file', 404);
  const path = names.claims + '/' + uid + '_' + round;
  const doc = await deps.getDoc(env, path);
  if (!doc.exists || doc.data.fileClaim !== 1) throw problem('That claim could not be found.', 'file', 404);
  const now = clock(deps);
  const response = await deps.commit(env, [{
    path,
    updateTime: doc.updateTime,
    fields: { status, reviewedAt: now }
  }, {
    path: names.log + '/' + randomHex(12),
    fields: { at: now, actor: String(user.email || '').slice(0, 120), role, action: 'review', round, objectKey: '' }
  }]);
  if (!response.ok) throw problem('Could not save that review.', 'server', 502);
  note(deps, 'claim_access', { action: 'review', round, role });
  return { ok: true, status };
}

async function markPayout(env, deps, user, body, which) {
  const role = requireStaff(user, env, true);
  const names = namesOf(env);
  const round = Number(body.round);
  const uid = String(body.uid || '');
  const path = names.claims + '/' + uid + '_' + round;
  const doc = await deps.getDoc(env, path);
  if (!doc.exists) throw problem('That claim could not be found.', 'file', 404);
  const now = clock(deps);
  const payoutAt = which === 'payout' ? now : (Number(doc.data.payoutAt) || 0);
  const certifiedAt = which === 'certify' ? now : (Number(doc.data.certifiedAt) || 0);
  const retainUntil = fileRetainUntil(payoutAt, certifiedAt);
  const writes = [{
    path,
    updateTime: doc.updateTime,
    fields: which === 'payout'
      ? { payoutAt, retainUntil, certifiedAt }
      : { certifiedAt, payoutAt, retainUntil }
  }, {
    path: names.log + '/' + randomHex(12),
    fields: { at: now, actor: String(user.email || '').slice(0, 120), role, action: which, round, objectKey: '' }
  }];
  if (retainUntil) {
    const duePath = names.due + '/' + uid + '_' + round;
    const due = await deps.getDoc(env, duePath);
    writes.push({
      path: duePath,
      updateTime: due.exists ? due.updateTime : undefined,
      fields: {
        round,
        uid,
        retainUntil,
        idKey: doc.data.idKey || '',
        bankKey: doc.data.bankKey || '',
        done: 0
      }
    });
  }
  const response = await deps.commit(env, writes);
  if (!response.ok) throw problem('Could not save that date.', 'server', 502);
  note(deps, 'claim_access', { action: which, round, role });
  return { ok: true, retainUntil };
}

export async function purgeDue(env, deps, actor) {
  if (!env.CLAIM_FILES) return { deleted: 0 };
  const names = namesOf(env);
  const now = clock(deps);
  const rows = deps.queryDocs ? await deps.queryDocs(env, names.due, 50) : [];
  let deleted = 0;
  for (const row of rows) {
    const data = row.data || {};
    if (data.done === 1) continue;
    const retainUntil = Number(data.retainUntil) || 0;
    if (!retainUntil || retainUntil > now) continue;
    const round = Number(data.round) || 0;
    const uid = String(data.uid || '');
    for (const key of [data.idKey, data.bankKey]) {
      if (ownObjectKey(key, previewOf(env), round, uid)) await env.CLAIM_FILES.delete(key);
    }
    const claimPath = names.claims + '/' + uid + '_' + round;
    const claim = await deps.getDoc(env, claimPath);
    const writes = [{
      path: row.path || (names.due + '/' + uid + '_' + round),
      updateTime: row.updateTime,
      fields: { done: 1, round, uid, retainUntil }
    }, {
      path: names.log + '/' + randomHex(12),
      fields: { at: now, actor: actor === 'cron' ? 'cron' : actor, role: actor === 'cron' ? 'cron' : 'owner', action: 'delete', round, objectKey: '' }
    }];
    if (claim.exists) {
      writes.push({
        path: claimPath,
        updateTime: claim.updateTime,
        deleteFields: ['idKey', 'bankKey'],
        fields: { filesDeleted: 1, deletedAt: now }
      });
    }
    const response = await deps.commit(env, writes);
    if (response.ok) deleted += 1;
  }
  note(deps, 'claim_purge', { deleted, auto: actor === 'cron' ? 1 : 0 });
  return { deleted };
}

async function dueList(env, deps, user) {
  requireStaff(user, env, true);
  const names = namesOf(env);
  const now = clock(deps);
  const rows = deps.queryDocs ? await deps.queryDocs(env, names.due, 50) : [];
  return {
    due: rows.filter((row) => row.data && row.data.done !== 1 && Number(row.data.retainUntil) > 0 && Number(row.data.retainUntil) <= now).map((row) => ({
      round: Number(row.data.round) || 0,
      uid: row.data.uid || '',
      retainUntil: Number(row.data.retainUntil) || 0
    }))
  };
}

export async function handleClaim(request, env, ctx, deps) {
  const url = new URL(request.url);
  try {
    const user = await deps.verifyUser(env, request);
    if (request.method === 'GET' && url.pathname === '/api/eligibility') {
      const daily = previewOf(env);
      const requested = Number(url.searchParams.get('round')) || 0;
      const roundId = requested || playRoundId(clock(deps), daily);
      if (!Number.isInteger(roundId) || roundId < 1) throw problem('That round is not open.', 'round', 400);
      const body = await lookupEligibility(env, user, roundId, daily, deps);
      body.round = roundId;
      return json(body);
    }
    if (request.method === 'GET' && url.pathname === '/api/claim/status') {
      return json(await statusFor(env, deps, user));
    }
    if (request.method === 'POST' && url.pathname === '/api/claim/submit') {
      return json(await submitClaim(request, env, deps, user));
    }
    if (request.method === 'POST' && url.pathname === '/api/claim/link') {
      return json(await issueLink(env, deps, user, await readJson(request)));
    }
    if (request.method === 'POST' && url.pathname === '/api/claim/file') {
      return await downloadFile(request, env, deps, user);
    }
    if (request.method === 'POST' && url.pathname === '/api/claim/reveal') {
      return json(await revealNumbers(env, deps, user, await readJson(request)));
    }
    if (request.method === 'GET' && url.pathname === '/api/claim/admin') {
      const round = Number(url.searchParams.get('round'));
      return json(await adminView(env, deps, user, round));
    }
    if (request.method === 'POST' && url.pathname === '/api/claim/select') {
      requireStaff(user, env, true);
      const body = await readJson(request);
      const list = await selectRound(env, deps, Number(body.round), { force: body.force === true });
      return json({ ok: true, count: list.winners.length, filled: list.filled, skipped: list.skipped.length });
    }
    if (request.method === 'POST' && url.pathname === '/api/claim/review') {
      const body = await readJson(request);
      if (body.status !== 'verified' && body.status !== 'failed') throw problem('Choose verified or failed.', 'bad', 400);
      return json(await setClaimStatus(env, deps, user, body, body.status));
    }
    if (request.method === 'POST' && url.pathname === '/api/claim/payout') {
      return json(await markPayout(env, deps, user, await readJson(request), 'payout'));
    }
    if (request.method === 'POST' && url.pathname === '/api/claim/certify') {
      return json(await markPayout(env, deps, user, await readJson(request), 'certify'));
    }
    if (request.method === 'GET' && url.pathname === '/api/claim/due') {
      return json(await dueList(env, deps, user));
    }
    if (request.method === 'POST' && url.pathname === '/api/claim/purge') {
      requireStaff(user, env, true);
      return json(await purgeDue(env, deps, 'owner'));
    }
    return json({ error: 'Not found', code: 'bad' }, 404);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    const code = err && err.code ? err.code : 'server';
    note(deps, 'reject', { code, path: url.pathname });
    const message = status === 500 ? 'Something went wrong. Please try again.' : (err && err.message) || 'Something went wrong. Please try again.';
    return json({ error: message, code }, status);
  }
}

export { exportClaimMetadata };
