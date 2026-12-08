# Before you merge: set up server scoring

Merging this into `main` replaces the live site within about a minute. The live game will not start until the steps below are done. **Do not merge, and do not run a plain `wrangler deploy`, until you have played a practice game.**

Nothing in this folder is a password. The secret values stay in Cloudflare, not in GitHub.

## What changed, in plain words

The phone still shows the ad, the countdown, the praise words (Good, Great, Amazing…), the red strike-through and the clock jumping down 2 seconds on a wrong tap. It does **not** know the answers before the tap.

1. Near the end of the countdown the site asks the server to start a run. The server checks that a round is open, that this player has a try left (10 per round), and that Cloudflare Turnstile accepts the browser. It writes the try down and sends 40 shuffled questions **without** the right answers.
2. Each tap asks the server "was this the right one?" The button presses in straight away. The clock pauses while that answer is travelling, so a slow connection is not added to the time. When the reply arrives (right or wrong only), the praise or the red X and the −2 seconds play, the same way as the old game.
3. The server keeps the run in its own memory (a Durable Object, created by the deploy — you do not set one up by hand). It rejects a second answer to the same choice, and a tap on a later question before this one is finished. The score it writes is from that record, not from the phone.

The score record is the same shape as before (`name`, `region`, `round`, `done`, `t`, `key`, `rkey`, `run`, `at`), so the admin page, the leaderboard and prize claims keep working. Firestore is touched at the start (the try) and at the end (the score), not on every tap.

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

Or, from the computer (the commands do not print the values):

```bash
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT --env preview < ~/Downloads/your-downloaded-key.json
npx wrangler secret put TURNSTILE_SECRET_KEY --env preview
npx wrangler secret put TURNSTILE_SITE_KEY --env preview
npx wrangler secret put TURNSTILE_HOSTNAMES --env preview
```

| Secret name | What it is |
| --- | --- |
| `FIREBASE_SERVICE_ACCOUNT` | The whole JSON file from step 3 |
| `TURNSTILE_SECRET_KEY` | Turnstile secret key |
| `TURNSTILE_SITE_KEY` | Turnstile site key. It is public, but it is stored as a secret so a later deploy does not wipe it. |
| `TURNSTILE_HOSTNAMES` | The comma-separated hostnames from step 2 |

`FIREBASE_PROJECT_ID` is already `adrush-825e9` in `wrangler.jsonc`. It is not a secret.

Delete the downloaded JSON file after the secret is saved.

Firebase console → **Authentication → Settings → Authorized domains** → add the practice `….workers.dev` hostname, or Google sign-in on the practice site will fail.

## 5. Put the questions where the server can read them

Follow `QUESTIONS.md`. Short version: copy the `data` string from `bank` / `current` into a new document `answers` / `current`. Do **not** delete `bank` yet. The current live site still needs it.

The three sponsor questions are the `s` list in that same document. In every run they are questions 1, 4 and 8, in that order. The loading-screen name, the line under the logo, and the logo file are `sponsor.json` plus `sponsor-logo.svg` (or `.png` / `.webp`). The full swap is in `SPONSOR.md`.

For a first practice click-through you can paste `questions.example.json` instead. Those questions are fake. Replace them with the real ad before a real round.

A change can take up to 10 minutes to show up.

## 6. Play a practice game

Use a **spare Google account**, not an account that is in the live round. The practice site writes to the same Firestore project as the live game.

- On a real play day (Tue, Wed, Fri, Sat) the practice round number **is** the live round number. A spare account keeps that off the real leaderboard names you care about.
- On any other day the round number is just that day. The practice worker will not replace a score that account already has for a different round.
- Trying a practice run does use up tries on that account for that round number.

On the practice site:

1. Sign in, accept the terms, and press **PLAY**.
2. In the browser's network panel, open the `start` response. Each question has `q`, `o` and maybe `sp`. There is no answer index. A wrong tap's `answer` response has `correct: 0` and does **not** name the right option. A right tap has `correct: 1` and `answer` set to the button they just pressed.
3. Tap through. The button reacts at once. Praise or the red X follows as soon as the small check returns. On a slow connection the clock sits still during that wait, then jumps only for a wrong answer.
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
- Create `claims/{their uid}_12345` → **Deny**. Browsers no longer write claims. The same Deny applies to `winners`, `winMonth`, `claimLog`, `claimLink`, `claimDue`, and the `preview…` copies of those collections.

`at` has to be the request time, which is what the app sends. A hand-typed date will be denied even when the rule is right.

Pretend to be `vanzylmartinlouis@gmail.com` with the email marked verified:

- Read `answers/current` → **Allow**

## 8. Go live, in this order

1. Put the **same four secrets** on the live worker `adrush` (no `--env preview`). Use the **real** Turnstile secret, not the test one. `TURNSTILE_HOSTNAMES` must include the live hostname.
2. Merge the pull request, **or** run `npx wrangler deploy` from this branch. Either one replaces the live site. GitHub deploys `main` on its own, so merging is the live deploy.
3. As soon as the new site is up, Firebase console → Firestore → Rules → paste `firestore.rules` → **Publish**. Until you publish, an old copy of the page can still write its own score. After you publish, browsers cannot write scores or tries. The live site still can, because it uses the admin key.
4. Play one real run with the spare account (or watch the first player) and confirm a score appears.
5. Delete the `bank` / `current` document, or clear its `data` field. `answers` / `current` must stay.

If you merge before the secrets exist, PLAY will fail with a generic error and no scores will be written. Add the secrets and it starts working. You do not need another code change.

If you publish the rules **before** the new site is live, the current site cannot save scores. Wait until step 2 has finished.

## How a score is accepted

All of these are in `worker/game.js` if a real phone on a bad line is being marked unfairly.

- The clock is 80 seconds. Each wrong tap adds 2 seconds, on screen, as soon as the server says it was wrong. Once that budget is gone, later taps do not count.
- The server times the gap from when it handed over the question to when the tap arrives. It gives back the connection part of that gap, up to **3 seconds per tap** (`TAP_GRACE_MS`). A normal or slow mobile connection is not added to the score. Only the part of a delay beyond 3 seconds is.
- The phone also says how long the player was looking. That number cannot be longer than the server's gap (plus 2 seconds of clock skew), and it cannot be used to pretend a long think was a short one. A tap the server sees as under **50 milliseconds** of real thinking is ignored (`MIN_TAP_MS`) and can be tried again. It does not end the run.
- The same choice cannot be scored twice. A later question cannot be answered before this one is finished.
- No new run in the last **3 minutes** of a round. 10 tries. Best run is the one that is stored.
- More correct answers rank higher. The same number of correct answers, the faster time ranks higher. Same sums as the old site, so old scores still sort correctly.

The try is used when the run starts. A single rejected tap does not use another try.

## What a run costs

Prices checked on **1 December 2026**. This assumes 1 million runs in a month with no other traffic, so each product's included amount is used once.

- Workers: [developers.cloudflare.com/workers/platform/pricing](https://developers.cloudflare.com/workers/platform/pricing/). Paid plan is $5 a month, then 10 million requests included and $0.30 per million after that. **Static files (the page, the ad, the icons) are free.** Calls the Worker makes onward (Firestore, Turnstile, Google) are not charged as extra Worker requests.
- Durable Objects: [developers.cloudflare.com/durable-objects/platform/pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/). On the paid plan: 1 million requests included, then $0.15 per million. 400,000 GB-seconds of duration included, then $12.50 per million GB-seconds. SQLite storage: 25 billion row reads and 50 million row writes included, then $0.001 per million reads and $1 per million writes. The object sleeps between taps, so the thinking time is not billed.
- Firestore Standard: [cloud.google.com/firestore/pricing](https://cloud.google.com/firestore/pricing/). The default rate shown there is **$0.03 per 100,000 document reads** and **$0.09 per 100,000 document writes**, after a free quota of 50,000 reads and 20,000 writes a day. Open that page and select your database's location.

For **1 million finished runs** where every answer is right (40 checks) and every run is a new personal best:

| | Count | List price |
| --- | --- | --- |
| Worker requests (start, arm, 40 checks) | 42 million | (42 − 10) × $0.30 = **$9.60** |
| Durable Object requests (same moments) | 42 million | (42 − 1) × $0.15 = **$6.15** |
| Durable Object duration | about 20 ms of work per check, then it sleeps | **$0** (about 110,000 GB-seconds, inside 400,000) |
| Durable Object row writes | 42 million | **$0** (inside 50 million) |
| Firestore | 3 reads + 3 writes per run | **$3.60** |

About **$19.50 per million clean runs**, on top of the $5 plan.

Wrong taps add one Worker request and one Durable Object request each, about **$0.45 per million extra taps**. A run with 15 wrong taps is about 55 checks: Worker about $14, Durable Objects about $8.40, and the row writes go past the 50 million included so storage is about $7. With Firestore that is about **$33**. There is still no Firestore read or write per tap.

A run that is not a personal best skips the score write (about $0.90 less of Firestore). The question file is cached for 10 minutes. Opening the app also calls `/api/config`. The leaderboard still reads `scores` from the phone, and those reads are not in the table.

Workers Logs include 20 million events a month on the paid plan. This Worker logs the start and the finish, not every tap. The pricing page says log prices move to Observability pricing on 1 December 2026, so check the dashboard before you rely on the old rate. If the logs get expensive, lower `head_sampling_rate` in `wrangler.jsonc`.

## Phone numbers later

Not built. The page already has a phone-login path switched off (`PHONE = false` in `index.html`).

To add "one phone number = one player" later:

1. Turn on Phone sign-in in Firebase Authentication.
2. Set `PHONE` to `true` in `index.html`.
3. In `worker/index.js`, the sign-in check only allows `google.com`. Also allow `phone`, and read `phone_number` from the Firebase token.
4. In the same start transaction, write a document `phones/{the number}` so a second account cannot take a number that is already used.

## Winner claims (do this before you merge the claim pull request)

The claim screen cannot go live on the old site by itself. It needs the server-scoring Worker from pull request 1. Merge that one first, after the steps above, then merge the claim pull request. Do not merge the claim pull request into `main` while pull request 1 is still open, or GitHub will not have a clean base.

Round **20795** (Tue 8 Dec to Thu 10 Dec 2026, closing 00:00 South African time on Thursday) is included. Its winners can claim for **7 days** after that close, until 00:00 on Thu 17 Dec, even after the Friday round has started. `CLAIM_WINDOW_DAYS` is `7`. Change that number in `wrangler.jsonc` if you and Legal settle a different window.

Nothing here sends an email. You still write to the winners yourself. Do not put a real ID or a real bank letter on the practice site. Use a file that says TEST.

### A. Create two private buckets

In the Cloudflare dashboard: **R2 → Create bucket**.

1. Name: `adrush-claims`. Location: **Western Europe (WEUR)**. Leave public access off. Do not turn on the r2.dev website.
2. Name: `adrush-claims-preview`. Same location. Same privacy. This one is only for the practice worker.

The game site and Firestore do not store the files. Losing the encryption key below means the files cannot be read. Write the key down in your password manager before you continue.

### B. Create two secrets

On your computer:

```bash
openssl rand -base64 32
openssl rand -base64 32
```

The first value is `CLAIM_DATA_KEY` (file encryption). The second is `CLAIM_ID_PEPPER` (the HMAC key for ID numbers). They are different keys. Store both offline. Do not put them in GitHub, in Firestore, or in a chat.

```bash
npx wrangler secret put CLAIM_DATA_KEY --env preview
npx wrangler secret put CLAIM_ID_PEPPER --env preview
npx wrangler secret put PAYOUT_ROLE_EMAIL --env preview
```

`PAYOUT_ROLE_EMAIL` is the Google address of the person who may open the files with you. Until you name someone, leave this unset and only your owner login can open files. Repeat the three commands **without** `--env preview` before the live deploy.

`PRIZE_TABLE` is already `50,20,10` (1st, 2nd, 3rd). The home-screen prize art is a separate change. This table is the one the winner list uses.

### C. Turn on an authenticator app

Firebase console → **Authentication → Sign-in method → Multi-factor authentication** (or Identity Platform, if Firebase sends you there). Enrol **TOTP** (an authenticator app, not SMS) for your owner Google account and for the payout-role account.

If Firebase asks you to upgrade the project before it will turn this on, that upgrade is the Blaze plan. The rest of this feature does not need Blaze. File links stay closed until the token shows the authenticator step. Google’s own 2-step verification is not enough.

### D. Publish the rules after the new site is up

Paste `firestore.rules` only after this Worker is the live site, same as in step 8 above. A player must not be able to create a claim, and must not be able to read `winners`, `winMonth`, or `claimLog`.

### E. Rehearse, then go live

1. `npx wrangler deploy --env preview` from **this** branch.
2. Sign in with a spare Google account. Do not use a real ID. Upload two files whose names or contents say TEST.
3. On the admin page, sign in with the authenticator app, open each file, and confirm the page does not offer a spreadsheet of full ID numbers.
4. The practice worker writes to the **same** Firestore project as the live game. A practice winner is stored under `previewWinners` and `previewWinMonth`, not the live winner list. Still use a spare account.
5. When you are ready for Friday: create the live bucket if you have not, set the three live secrets, merge pull request 1, then merge this pull request (or deploy from this branch once pull request 1 is on `main`). Publish the rules. Do not run a plain `wrangler deploy` from `main` before the buckets exist, or the deploy will fail.

After a round closes, the Worker builds the official top 3 a few minutes later, the first time someone signed in opens the app. You can also open admin and press **Official prize claims**. Players who already won in that South African calendar month are skipped and the prize moves down. They see “not prize-eligible” before they play, and on the leaderboard, until the 1st of the next month.

Files are deleted 30 days after payout. If you later record certification, the 30 days start again from the later of those two dates. Press **Delete files that are due** on the admin page, or set the secret `CLAIM_AUTO_DELETE` to `1` if you want the Monday job to delete them without that click. Encrypted ID numbers are not deleted on that clock.

## If you need to correct a score

The admin page only reads. Browsers cannot edit `scores` once the new rules are published. To delete a cheat, use the Firestore console (the console skips the rules) or a script that uses the admin key.
