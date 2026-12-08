# Swapping the sponsor for a round

Four things change. Nothing else in the game needs an edit.

1. Replace `ad.mp4` with the new ad.
2. Replace the logo file (`sponsor-logo.svg`, or `sponsor-logo.png` / `sponsor-logo.webp` if you point `sponsor.json` at that name).
3. Edit `sponsor.json` (the name on the loading screen, and the line under the logo).
4. In Firestore, edit `bank` / `current`, field `data`. Change only the `s` list: the three sponsor questions. Leave `b` (the general questions) as it is unless those changed too.

Do this before the round opens. Players who already have the page open may need to refresh.

## sponsor.json

```json
{
  "name": "Sponsor name",
  "line": "Short line under the logo",
  "logo": "sponsor-logo.svg",
  "adSizeMB": 2.5
}
```

- `name` is the sponsor’s name. It is the image’s alt text, and the plain words shown if the picture fails to load.
- `line` is the sentence under the logo. This round uses “Our first Rush”.
- `logo` must be exactly one of `sponsor-logo.svg`, `sponsor-logo.png`, or `sponsor-logo.webp`.
- `adSizeMB` is the ad’s size in megabytes, rounded up. This file is 2,401,058 bytes, so use `2.5` (about 2.5 MB).

The loading screen shows the picture in its own colours. Do not recolour it in the page. If the file is missing or broken, the sponsor’s name appears as ordinary text.

## Logo

Use the sponsor’s real logo, not a recolour of it.

- SVG, PNG, or WebP.
- Wide marks work best. About 600 pixels wide is enough for a phone.
- Keep it small, well under 200 KB.
- A transparent background is fine if the mark is readable on both a near-black screen and a light screen. If it is not, put the mark on its own background inside the file (the sample `sponsor-logo.svg` does this).
- The page shows it at most about 300 pixels wide and 120 pixels tall, centred, without a colour filter or glow.

## The ad file

Replace `ad.mp4`. Keep it at **about 2.5 MB**.

- Video: H.264. Audio: AAC.
- Turn on fast start so the phone can begin playing before the whole file has downloaded. With ffmpeg: `-movflags +faststart`.
- 30 seconds, same as the game expects.
- Bitrate: the whole file (picture and sound together) has to fit in about 2.5 MB. Bits per second, as a ceiling, is `(2.5 × 1024 × 1024 × 8) / seconds`. For a 30-second ad that is about **0.7 megabits per second**. Aim a little under that so the file stays about 2.5 MB after the audio is included.

## Sponsor questions

In Firestore, open `bank` → document `current` → the string field `data`. It is JSON. The sponsor questions are the `s` array, and there are exactly three. Order matters:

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

The other questions (`b`) are not pinned. The game still needs at least 37 of them. It picks 37 at random and puts the three sponsor questions into slots 1, 4 and 8.

Save the document. The next run a player starts uses the new questions. A run already on screen keeps the questions it started with.
