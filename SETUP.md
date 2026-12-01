# Before you merge: set up server scoring

Merging this into `main` replaces the live site within about a minute. The live game will not start until the steps below are done. **Do not merge, and do not run a plain `wrangler deploy`, until you have played a practice game.**

Nothing in this folder is a password. The three secret values stay in Cloudflare, not in GitHub.

## What changed, in plain words

The phone still shows the ad, the countdown and the 40 questions, and each tap is instant. It does **not** mark the answers any more.

1. Near the end of the countdown the site asks the server to start a run. The server checks that a round is open, that this player has a try left (10 per round), and that Cloudflare Turnstile accepts the browser. It writes the try down and sends 40 shuffled questions **without** the right answers.
2. The player taps through on the phone. One tap per question. The phone is not told right or wrong during the run.
3. At the end the phone sends the taps and the time it saw. The server marks them. The length of the run is the server's own clock, minus up to 5 seconds for a slow connection. Impossible times are thrown out. If this run is the player's best this round, the server writes the score.

The score record is the same shape as before (`name`, `region`, `round`, `done`, `t`, `key`, `rkey`, `run`, `at`), so the admin page, the leaderboard and prize claims keep working.

Wrong answers still add 2 seconds, and those 2 seconds still eat the 80-second clock, but only when the server checks the run. The on-screen clock is the plain 80 seconds, because the phone does not know which taps were wrong yet.

## 1. Practice worker, not the live one

On your computer, in a copy of **this branch** (not `main`):

```bash
npx wrangler login
npx wrangler deploy --env preview
```

That creates a separate worker named `adrush-preview`. It does not replace `adrush`. Wrangler prints a `….workers.dev` address. That address is your practice site.

`SCHEDULE=open` is set only on this practice worker, so you can play on a Sunday. **Do not add `SCHEDULE` to the live worker.** If you do, the real game stops following Tue–Wed and Fri–Sat.

You need the Workers **Paid** plan ($5 a month). The free plan stops a request after 10 milliseconds of CPU, which is too small for checking a sign-in and writing the score.

## 2. Cloudflare Turnstile

In the Cloudflare dashboard: **Turnstile → Add widget**.

- Name: `adRush`
- Widget mode: **Managed**
- Domains: your real site name (the one players already use) **and** the practice `….workers.dev` name from step 1. No `https://`, no path.

You get a **site key** (public) and a **secret key**. You will paste both in step 4.

Also make a list of those same hostnames, separated by a comma, with no spaces and no `https://`. Example shape, using your real names:

```text
adrush.co.za,adrush-preview.<your-subdomain>.workers.dev
```

Until the widget exists you can click through the **practice** site only with Cloudflare's test keys (they always pass, and they do not prove Turnstile works):

- Site key: `1x00000000000000000000AA`
- Secret: `1x0000000000000000000000000000000AA`

The live worker **refuses** that test secret. Do not put it on `adrush`.

## 3. Firebase admin key

This key can read and write everything in Firestore, including the answer key. Treat it like a bank password.

1. Firebase console → the gear → **Project settings** → **Service accounts**.
2. **Generate new private key**. A JSON file downloads.
3. You will give that file to Cloudflare in step 4, then **delete the file** from your computer.
4. Do not email it, do not put it in GitHub, and do not paste it into `index.html`.

If it ever leaks: Google Cloud → IAM → the `firebase-adminsdk` service account → Keys → delete that key, then make a new one and update the Cloudflare secret.

## 4. Put the secrets on the practice worker

Dashboard path: **Workers & Pages → adrush-preview → Settings → Variables and Secrets → Add → Secret**.

Or, from the computer (the commands do not print the values). `RUN_KEY` is typed by you. The others are files or one line.

```bash
openssl rand -base64 32
```

Copy that line. It is `RUN_KEY`. Then:

```bash
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT --env preview < ~/Downloads/your-downloaded-key.json
npx wrangler secret put RUN_KEY --env preview
npx wrangler secret put TURNSTILE_SECRET_KEY --env preview
npx wrangler secret put TURNSTILE_SITE_KEY --env preview
npx wrangler secret put TURNSTILE_HOSTNAMES --env preview
```

| Secret name | What it is |
| --- | --- |
| `FIREBASE_SERVICE_ACCOUNT` | The whole JSON file from step 3 |
| `RUN_KEY` | The line `openssl` printed. Locks the answer token. |
| `TURNSTILE_SECRET_KEY` | Turnstile secret key |
| `TURNSTILE_SITE_KEY` | Turnstile site key. It is public, but it is stored as a secret so a later deploy does not wipe it. |
| `TURNSTILE_HOSTNAMES` | The comma-separated hostnames from step 2 |

`FIREBASE_PROJECT_ID` is already `adrush-825e9` in `wrangler.jsonc`. It is not a secret.

Delete the downloaded JSON file after the secret is saved.

Firebase console → **Authentication → Settings → Authorized domains** → add the practice `….workers.dev` hostname, or Google sign-in on the practice site will fail.

## 5. Put the questions where the server can read them

Follow `QUESTIONS.md`. Short version: copy the `data` string from `bank` / `current` into a new document `answers` / `current`. Do **not** delete `bank` yet. The current live site still needs it.

For a first practice click-through you can paste `questions.example.json` instead. Those questions are fake. Replace them with the real ad before a real round.

A change can take up to 10 minutes to show up.

## 6. Play a practice game

Use a **spare Google account**, not an account that is in the live round. The practice site writes to the same Firestore project as the live game.

- On a real play day (Tue, Wed, Fri, Sat) the practice round number **is** the live round number. A spare account keeps that off the real leaderboard names you care about.
- On any other day the round number is just that day. The practice worker will not replace a score that account already has for a different round.
- Trying a practice run does use up tries on that account for that round number.

On the practice site:

1. Sign in, accept the terms, and press **PLAY**.
2. In the browser's network panel, open the `start` response. Each question has `q` and `o` only. There is no `ans`, `answer` or `correct` field. The `token` is unreadable on purpose.
3. Tap through. Taps should feel immediate. "Get ready…" should already be gone, or only flash, because the start call goes out during the countdown.
4. Finish. In Firestore, `scores` / that user's id has `done`, `t`, `key`, `rkey`, `run` and `at`. `players` / that id has `used` at least 1.
5. Press PLAY eleven times in one round. The eleventh must be refused.
6. Open `admin.html` on the practice site, sign in as the owner, and load that round. The row should show the same score. (On a non-play day, step the round arrows until the number matches the `round` field on the score. The arrows still follow Tue–Wed and Fri–Sat.)

`/api/health` on the practice site should return `{"ok":true}`.

## 7. Check the rules without publishing them

Firebase console → Firestore → **Rules** → **Rules Playground**. Do not press Publish yet.

Pretend to be a normal signed-in player:

- Write `scores/{their uid}` → **Deny**
- Write `players/{their uid}` → **Deny**
- Read `answers/current` → **Deny**
- Read `bank/current` → **Deny**
- Read `scores/{someone}` → **Allow** (the leaderboard)
- Create `consents/{their uid}` with `terms` (a short string), `minor` (false) and `at` set to the request time → **Allow**
- Create `claims/{their uid}_12345` with the same fields the claim form sends (`round`, `name`, `idno`, `cell`, `email`, `bank`, `acc`, `sig`, `consent`, `mkt`, and `at` set to the request time) → **Allow**

`at` has to be the request time, which is what the app sends. A hand-typed date will be denied even when the rule is right.

Pretend to be `vanzylmartinlouis@gmail.com` with the email marked verified:

- Read `answers/current` → **Allow**

## 8. Go live, in this order

1. Put the **same five secrets** on the live worker `adrush` (no `--env preview`). Use the **real** Turnstile secret, not the test one. `TURNSTILE_HOSTNAMES` must include the live hostname.
2. Merge the pull request, **or** run `npx wrangler deploy` from this branch. Either one replaces the live site. GitHub deploys `main` on its own, so merging is the live deploy.
3. As soon as the new site is up, Firebase console → Firestore → Rules → paste `firestore.rules` → **Publish**. Until you publish, an old copy of the page can still write its own score. After you publish, browsers cannot write scores or tries. The live site still can, because it uses the admin key.
4. Play one real run with the spare account (or watch the first player) and confirm a score appears.
5. Delete the `bank` / `current` document, or clear its `data` field. `answers` / `current` must stay.

If you merge before the secrets exist, PLAY will fail with a generic error and no scores will be written. Add the secrets and it starts working. You do not need another code change.

If you publish the rules **before** the new site is live, the current site cannot save scores. Wait until step 2 has finished.

## How a score is accepted

All of these are in `worker/game.js` if a real phone on a bad line is being marked unfairly.

- The clock is 80 seconds. Each wrong answer adds 2 seconds. Once that budget is gone, later taps do not count.
- The server's start-to-finish time is the official time. Up to **5 seconds** of that is given back for the connection (`MAX_GRACE_MS`).
- The phone's own tap times are used only when they sit inside that window. A phone that claims a much faster run is slowed down to the server clock. A phone that claims to have taken longer than the server saw is rejected.
- Taps closer together than **120 milliseconds** are rejected (`MIN_TAP_MS`).
- The whole run must reach the server within **100 seconds** of the start, or it is dropped.
- No new run in the last **3 minutes** of a round. 10 tries. Best run is the one that is stored.
- More correct answers rank higher. The same number of correct answers, the faster time ranks higher. Same sums as the old site, so old scores still sort correctly.

A rejected run still uses the try. The player can spend another try. They cannot resubmit different answers for the same run.

## What a run costs

Prices checked on **1 December 2026**.

- Workers: [developers.cloudflare.com/workers/platform/pricing](https://developers.cloudflare.com/workers/platform/pricing/). Paid plan is $5 a month, then 10 million requests included and $0.30 per million after that. **Static files (the page, the ad, the icons) are free.** Calls the Worker makes onward (Firestore, Turnstile, Google) are not charged as extra Worker requests.
- Firestore Standard: [cloud.google.com/firestore/pricing](https://cloud.google.com/firestore/pricing/). The default rate shown there is **$0.03 per 100,000 document reads** and **$0.09 per 100,000 document writes**, after a free quota of 50,000 reads and 20,000 writes a day. Open that page and select your database's location. The table is per location.

For **1 million finished runs**, counting the expensive case where every run is a new personal best:

| | Count | List price |
| --- | --- | --- |
| Worker: start + finish | 2 million requests | $0 if you are inside the 10 million included, otherwise about **$0.60** |
| Worker CPU | a few milliseconds each, about 10 million ms | inside the 30 million ms included |
| Firestore reads | 3 per run (player at the start, player and score at the end) | **$0.90** |
| Firestore writes | 3 per run (try, close the run, save the score) | **$2.70** |

About **$3.60 of Firestore** plus **$0 to $0.60 of Worker requests**, on top of the $5 plan. A run that is not a personal best skips the score write (3 reads and 2 writes, about $2.70). The question file is cached in the Worker for 10 minutes, so it is not read on every run.

Opening the app also calls `/api/config` (no Firestore). That is one extra Worker request per open, not per question.

The leaderboard is unchanged and is extra: the phone still reads `scores` itself. Those reads are not in the table above.

The free Firestore quota is about **6,000 finished runs a day** (the write limit runs out first). A million runs is past that, so the prices above are the right planning numbers.

Workers Logs include 20 million events a month on the paid plan. This Worker writes one log line per start and one per finish. The pricing page also says log prices move to Observability pricing on 1 December 2026, so check the dashboard before you rely on the old $0.60 per extra million. If the logs get expensive, lower `head_sampling_rate` in `wrangler.jsonc`.

## Phone numbers later

Not built. The page already has a phone-login path switched off (`PHONE = false` in `index.html`).

To add "one phone number = one player" later:

1. Turn on Phone sign-in in Firebase Authentication.
2. Set `PHONE` to `true` in `index.html`.
3. In `worker/index.js`, the sign-in check only allows `google.com`. Also allow `phone`, and read `phone_number` from the Firebase token.
4. In the same start transaction, write a document `phones/{the number}` so a second account cannot take a number that is already used.

## If you need to correct a score

The admin page only reads. Browsers cannot edit `scores` once the new rules are published. To delete a cheat, use the Firestore console (the console skips the rules) or a script that uses the admin key.
