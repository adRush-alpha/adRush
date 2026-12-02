# Swapping the sponsor for a round

Four things change. Nothing else in the game needs an edit.

1. Replace `ad.mp4` with the new ad.
2. Replace the logo file (`sponsor-logo.svg`, or `sponsor-logo.png` / `sponsor-logo.webp` if you point `sponsor.json` at that name).
3. Edit `sponsor.json` (the name on the loading screen, and the line under the logo).
4. In Firestore, edit `answers` / `current`, field `data`. Change the `s` list: the three sponsor questions. This branch’s server reads them from there, not from `bank`. Leave `b` (the general questions) as it is unless those changed too.

The live site, until this branch is merged, still reads `bank` / `current`. Paste the same `s` list into both documents so they do not drift. After the cutover in `SETUP.md`, only `answers` / `current` matters.

Do this before the round opens. A change to the questions can take up to 10 minutes to show up. A run already on screen keeps the questions it started with. Players who already have the page open may need to refresh to see a new logo.

## sponsor.json

```json
{
  "name": "Sponsor name",
  "line": "Short line under the logo",
  "logo": "sponsor-logo.svg",
  "adSizeMB": 2.5,
  "adSeconds": 30
}
```

- `name` is the sponsor’s name. It is the image’s alt text, and the plain words shown if the picture fails to load.
- `line` is the sentence under the logo. This round uses “Our first Rush”.
- `logo` must be exactly one of `sponsor-logo.svg`, `sponsor-logo.png`, or `sponsor-logo.webp`.
- `adSizeMB` is the ad’s size in megabytes, rounded up (the current file is 2,401,058 bytes, so use `2.5`). The loading screen and the ad screen show “This ad is about 2.5 MB / 30 s.” Fill this in every round from the real file size. Do not leave it out.
- `adSeconds` is the ad’s length in seconds, rounded to the nearest second (the current file is 30.125 s, so use `30`). Fill this in every round from the real duration. If it is missing, the page can read the length from the video’s own metadata once the file starts loading; it will not download the ad just to measure it.

The loading screen shows the picture in its own colours. Do not recolour it in the page. If the file is missing or broken, the sponsor’s name appears as ordinary text.

## Logo

Use the sponsor’s real logo, not a recolour of it.

- SVG, PNG, or WebP.
- Wide marks work best. About 600 pixels wide is enough for a phone.
- Keep it small, well under 200 KB.
- A transparent background is fine if the mark is readable on both a near-black screen and a light screen. If it is not, put the mark on its own background inside the file (the sample `sponsor-logo.svg` does this).
- The page shows it at most about 300 pixels wide and 120 pixels tall, centred, without a colour filter or glow.

## The ad file

Replace `ad.mp4`. Keep it at **about 2.5 MB**, and smaller where possible. This is also a likely legal limit (OPEN, awaiting an SA attorney's written opinion): entry costs should stay within the CPA Regulation 11(1) R1.50 cap. Do not claim R1.50 compliance in player-facing text. The on-screen size and length must match the real ad.

- Video: H.264. Audio: AAC.
- Turn on fast start so the phone can begin playing before the whole file has downloaded. With ffmpeg: `-movflags +faststart`.
- 30 seconds, same as the game expects. Put the real length in `sponsor.json` as `adSeconds`.
- Bitrate: the whole file (picture and sound together) has to fit in about 2.5 MB. Bits per second, as a ceiling, is `(2.5 × 1024 × 1024 × 8) / seconds`. For a 30-second ad that is about **0.7 megabits per second**. Aim a little under that so the file stays about 2.5 MB after the audio is included.
- After you replace the file, check its size and length, round the size up (for example 2.4 MB → `adSizeMB` 2.5), and update `sponsor.json`. The site must not say a bare “free”.
- Consider a low-data option each round, such as a more compressed ad or a lower-resolution stream, if it still looks acceptable on a phone. Prefer the smaller file when quality allows.

## Sponsor questions

Open `answers` → document `current` → the string field `data`. It is JSON. The sponsor questions are the `s` array, and there are exactly three. Order matters:

| Place in `s` | Where it appears in every run |
| --- | --- |
| 1st | Question 1 |
| 2nd | Question 4 |
| 3rd | Question 8 |

Each one is `[question, correct answer, [wrong answers]]`. Up to four wrong answers. Example:

```json
"s": [
  ["What is the sponsor's name?", "Northwind", ["Eastwind", "Southwind", "Westwind", "Crosswind"]],
  ["What colour was the logo?", "Red", ["Blue", "Green", "Yellow", "White"]],
  ["How many shops were shown?", "3", ["1", "2", "4", "5"]]
]
```

The other questions (`b`) are not pinned. The server still needs at least 37 of them. It picks 37 at random and puts the three sponsor questions into slots 1, 4 and 8. The phone is not sent the right answer.

Save the document. The next run a player starts uses the new questions. A run already on screen keeps the questions it started with.
