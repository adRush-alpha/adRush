# Loading the questions for a round

The phone is never given the right answers. Questions and answers live in Firestore, in a place only the server (and you) can read.

Do this **before** the new site goes live, and again whenever the ad changes.

## Where they live

Firebase console → Firestore → collection **`answers`** → document **`current`**.

One field:

| Field | Type | What to paste |
| --- | --- | --- |
| `data` | **string** | The JSON below, as one string. Not a map. |

The old file is the same shape. It is on `bank` / `current`, in the field `data`.

## First time: copy what you already have

1. Open `bank` → `current`.
2. Copy the whole `data` value.
3. Create collection `answers`, document id `current`.
4. Add field `data`, type **string**, and paste.
5. Save.

Leave `bank` / `current` where it is until `SETUP.md` says to remove it. The current live site still reads it. The new site does not.

## Shape of the JSON

`b` is the general questions. You need **at least 37**. Each run picks 37 of them at random.

`s` is the three sponsor questions. You need **exactly three**, in this order: question 1, question 4, and question 8 of every run. See `SPONSOR.md`.

Each question is three pieces: the words, the right answer, and the wrong answers.

```json
{
  "b": [
    ["What colour was the car?", "Red", "C"]
  ],
  "s": [
    ["Who is the sponsor?", "adRush", ["Other", "Brand", "Shop", "None"]]
  ]
}
```

Wrong answers can be written two ways:

- `"C"` — colour words (Red, Blue, Green, Yellow, Orange, Purple, Pink, Black, White, Grey, Brown). The answer is one of those words. The server picks four others.
- `"N"` — the numbers 1 through 8, used the same way.
- A list, such as `["No", "Maybe", "Later", "Never"]`. Put up to four wrong answers. Extra ones are ignored. The buttons are only A to E.

`questions.example.json` in this repo is a full fake set (37 + 3). You can paste that into `answers` / `current` to prove a practice game starts, then replace it with the real ad.

## After you save

New runs pick up the change within **10 minutes**. A run that already started keeps the questions it was given.

Keep each question short. The whole set has to fit in one Firestore document (about a megabyte, which is far more than a normal ad quiz).

## What players receive

For each run the server shuffles which 37 general questions appear, shuffles the order of the answers, and sends only the question text and the five buttons. The right answer stays on the server.
