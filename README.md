# Card Binder

A Pokémon card collection tracker that installs on an iPhone home screen. Hold your phone over a card and
it is recognised and added on its own, no photo button. A GitHub Action re-prices everything daily, so you
can watch the collection's value over time.

- **Scanner:** live camera. When a card is recognised it's added with its photo and price, and the scanner
  waits for the next card. Until then it says what's wrong: *Move closer*, *Glare — tilt the card*,
  *Blurry — hold still*, *Too dark*, *Center the card*.
- **Raw cards:** recognised by comparing the card's **picture** with the official card images, with OCR of the
  name and number only narrowing the search. Value = TCGplayer market price × condition (NM/LP/MP/HP/DMG).
- **Collections:** group cards however you like (binder, trade pile, PC…). Their value counts toward the main
  portfolio unless you tick **Leave out of main portfolio**.
- **Master sets:** pick a set and the collection becomes a checklist of every card *and* variant (normal, holo,
  reverse holo, the Poké Ball and Master Ball patterns of sets like Prismatic Evolutions, Black Bolt and White Flare,
  1st Edition; each can be switched off). Scanning inside it only matches that set's cards; it shows what's missing and what
  completing it would cost, and can copy the missing list.
- **PSA graded:** scan or type the cert number, pick the grade, and enter your own price.
- **Sealed:** search the set, pick the product type (booster box, ETB…), set the quantity, and enter your own price per unit.
- **Charts:** total value over time (30D/90D/1Y/All), value by type, and a price history for each item. Each chart has a table view.
- **Cost:** $0. Static hosting on GitHub Pages, GitHub Actions on the free tier, free APIs, no accounts besides GitHub.

---

## Setup (about 10 minutes)

1. **Create a repository** on GitHub, for example `card-binder`, and push these files to `main`.
   > It must be **public** for free GitHub Pages. That makes your collection and photos public too.
   > For privacy, see [Keeping the collection private](#keeping-the-collection-private).
2. **Turn on Pages:** *Settings → Pages → Build and deployment → Deploy from a branch → `main` / `/ (root)`*.
   After a minute the app is live at `https://<you>.github.io/card-binder/`.
3. **Create a token** for the app to save with:
   [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new) (fine-grained)
   - Repository access: **Only select repositories → card-binder**
   - Permissions: **Contents: Read and write**. Optionally **Actions: Read and write**, which powers the app's "Update prices now" button.
   - Pick an expiry you're comfortable with. The app tells you when the token stops working.
4. **On your iPhone**, open the Pages URL in **Safari**, go to **Settings**, paste the token and tap *Test and save*.
   Owner and repository are prefilled from the URL.
5. **Add it to the home screen:** Share button → *Add to Home Screen*. It now opens full screen, like an app.
6. **Run the price job once:** in the repo go to *Actions → Daily price snapshot → Run workflow*, or tap *Update prices now* in the app.
   After that it runs every day at 07:17 UTC.

Optional: add a repository secret `POKEMONTCG_API_KEY` (free at pokemontcg.io) to raise that API's rate limit.
The app only uses that API as a fallback.

### Scanning
*Add → Scan cards* (or *Scan cards* inside a collection). Safari asks for the camera once. Hold the phone about
**20 cm (8 in)** above the card, with the card inside the corners: phone cameras can't focus much closer. A green
outline shows the scanner has the card; the card is added a moment later. It doesn't have to be perfectly lined up. Take it out of
the frame and hold up the next one. Pick the condition at the bottom before you start; it applies to each card added.

After each card you get a strip for 5 seconds before it's saved: tap the right **variant** (normal / holo /
reverse), **Not this card?** for the next-best matches, or **Undo**. Saves are batched, so a run of cards costs
one commit every few seconds, not one each. If a card won't scan (sleeves, heavy glare, damaged), *Can't scan it?*
opens the photo and search screen.

**The first scan of a set is slower.** The scanner reads the card with OCR to find the candidates, then compares
pictures. While it does that, it downloads small images of that whole set in the background, so later cards from the
same set are matched in under a second with no OCR. In a master set this happens when you open the scanner.

**Variants can't be seen by the camera.** Holo, reverse holo and the ball patterns look nearly alike on a phone camera, so the scanner
picks the variant: in a master set, the next one you're missing (scan the same card twice and you get the normal,
then the reverse holo); otherwise the most common one. It's one tap to change on the strip.

---

## How it fits together

```
 iPhone (PWA on GitHub Pages)                         GitHub repo = the database
 ┌──────────────────────────────┐   Git Data API     ┌───────────────────────────────┐
 │ camera → OCR (Tesseract.js)  │ ── one commit ───▶ │ data/collection.json  (app)   │
 │ search/price ← TCGdex API    │    per change      │ data/photos/*.jpg     (app)   │
 │ charts ← history + live      │ ◀── Contents API ─ │ data/prices.json      (Action)│
 └──────────────────────────────┘                    │ data/history.json     (Action)│
                                                     └───────────────▲───────────────┘
                            GitHub Actions cron, daily:              │
                            scripts/snapshot.mjs → TCGdex prices ────┘
```

| File | Written by | What's in it |
|---|---|---|
| `data/collection.json` | the app | every item (card id, variant, condition, qty, prices, photo, collection) and the collections |
| `data/photos/<id>.jpg`, `.thumb.jpg` | the app | your photo (1600 px; 900 px straightened crop from the scanner) + thumbnail |
| `data/prices.json` | the Action | latest USD price per card and variant |
| `data/history.json` | the Action | one snapshot per day: total, per type, per collection, value per item |
| `assets/card-names.json` | the Action | the ~4,600 English card names, used to clean up OCR |

Code: `js/pricing.js` (search, prices, valuation, shared by the app **and** the Action), `js/github.js` (repo as
database), `js/store.js` (state), `js/ocr.js`, `js/image.js`, `js/charts.js`, `js/app.js` + `js/add.js` (screens),
`js/scan.js` (live scanner), `js/vision.js` (card finding + quality hints), `js/fingerprint.js` (picture matching),
`js/sets.js` (master-set checklists), `sw.js` (offline), `scripts/snapshot.mjs` + `.github/workflows/price-snapshot.yml`
(daily job). `dev/` holds test helpers (simulated camera scenes, an in-memory GitHub); the app doesn't load them.

---

## Why it's built this way

**A static PWA with no framework and no build step.** GitHub Pages serves static files, and iOS installs
any site with a manifest and an apple-touch-icon. Plain ES modules mean no `npm install`, no bundler,
no build in CI, and nothing to break when a dependency changes. The whole thing is about 4,200 lines you can read.

**The repo is the database.** You asked for a JSON file in the repo or a free-tier DB. The repo wins
because the daily price job already runs *inside* the repo. It reads the collection and writes history with
the built-in `GITHUB_TOKEN`, with no external service, connection string or secret to manage. Free-tier
databases (Supabase, Firebase) pause or expire after inactivity, and would need a second credential in the
Action. You also get version history and a backup of every change for free (`git log data/collection.json`).

**One writer per file.** The phone writes `collection.json` and photos. The Action writes `prices.json` and
`history.json`. Because nothing is ever edited by both, the two can't clobber each other. A save that races
the nightly commit just retries on top of it: `github.js` rebuilds the commit from the new tip. The Action does
the same with `git pull --rebase`. This was tested against a simulated mid-save commit.

**One commit per action (Git Data API).** Adding a card is three files: photo, thumbnail and collection.json.
The simpler Contents API would make that three commits, and a dropped connection between them would leave the
collection pointing at a photo that doesn't exist. Building one tree and one commit makes every save all-or-nothing.

**OCR on the phone (Tesseract.js) instead of a cloud OCR API.** It's free with no quota, there's no API key to
hide (a static site can't keep secrets), and your photos don't go to a third party. The cost is about 5 MB
downloaded the first time you scan, which is then cached. Testing showed raw OCR on stylised card titles is
unreliable, so the app does two things on top of it:
- It crops the name strip and the number strip from the **full-resolution** photo rather than OCRing the whole
  card. The collector number on modern cards is about 1/80 of the card's height.
- It doesn't trust the OCR'd name. It fuzzy-matches every word OCR produced against the real list of card names,
  so "Charmeleen" or "FasdCharizard" still resolve to Charizard. It skips the word after "Evolves from", which
  names the previous stage.

**Recognition is by picture; text only narrows it down.** OCR of stylised card text was the weak point: it got
names and numbers wrong often enough to pick the wrong card. So the app now compares what the camera sees with
the official image of each candidate. It straightens the card from its four edges, then fingerprints it: a
perceptual hash of the artwork, one of the whole card, and a coarse colour grid. The same card through a phone
camera scores close; a different card, even another print of the same Pokémon, scores far. A match is only
accepted when it's close *and* clearly ahead of every other candidate, and on two frames in a row. On simulated
camera frames (tilt up to 11°, blur, textured tables) it made no wrong picks: when unsure it waits or asks you.
Fingerprints of the reference images are computed on the phone and cached, so each set downloads once.

**Finding the card in the frame without OpenCV.** OpenCV.js is an 8 MB download. Since the on-screen frame says
roughly where the card is, the app only looks for four long straight edges near the frame (scored by how much of
the line is a strong edge, at several slopes for tilted cards) and checks they form a card-shaped rectangle. It
takes ~10 ms per frame. Blur (Laplacian variance), glare (blown-out pixels) and darkness are measured on the same
small image, and give the hints.

**Master-set checklists come from TCGdex per card.** Which variants a card exists in is only in TCGdex's per-card
data, so the first open of a master set makes one request per card (~250 for a modern set, a few seconds) and caches
it for a week. Where TCGdex lists a holo that TCGplayer doesn't sell (common for modern commons), the checklist
trusts TCGplayer, so you aren't asked to hunt a version that doesn't exist.

**Collections live in `collection.json`, and history records each collection's value.** Each item belongs to at
most one collection. The daily snapshot stores the total per collection, so ticking or unticking *Leave out of main
portfolio* re-draws the whole history chart under the new setting, not just today.

**The number matters more than the name.** `4/102` alone narrows ~24,000 cards to two: every set whose printed
total is 102, then card 4 in each. The name then breaks the tie, and a card that matches number + set total
ranks first. If the number looks misread (no set has that total), every card with that name is shown instead.

**TCGdex as the main source, pokemontcg.io as fallback.** On the day this was built, TCGdex's TCGplayer and
Cardmarket prices were updated the previous day. pokemontcg.io's TCGplayer prices were two months old, and it
returned a server error on one of two requests. Both are free and allow browser requests (CORS). The source is
stored with each card, so one matched on pokemontcg.io keeps being priced there.

**Prices stored per card and per variant, in USD.** Two copies of a card share one lookup. Changing an item's
condition or variant (holo, reverse holo, 1st Edition) needs no new fetch. Cards that only have Cardmarket (EUR)
prices are converted with the ECB rate from frankfurter.dev (free, no key). When a lookup fails, yesterday's
price is kept and marked stale rather than recorded as $0, which would show up as a fake crash in your history.

**Condition = TCGplayer "market" (near mint) × multiplier.** Free APIs only publish a near-mint price. The
multipliers are NM 100%, LP 85%, MP 70%, HP 50% and DMG 30%, roughly where played cards sell. They live in one place
(`CONDITIONS` in `js/pricing.js`) that both the app and the Action use, so changing them changes both.

**Graded and sealed are manual.** No free API carries PSA or sealed prices. The daily snapshot records whatever
manual price is set that day, so these items still get a history. The app links each slab to psacard.com to verify the cert.

**Charts are hand-written SVG (~190 lines) instead of a chart library.** The app needs two chart forms, and a
library would be the largest download in the app. Writing them directly gets touch right: drag sideways to
scrub the value, while vertical swipes still scroll the page. Colours come from a colour-blind-safe palette in
both light and dark mode. Type is shown by legend and name as well as colour, and every chart has a table view.

**Today is drawn live.** The charts use the daily history plus a point for *now*, computed in the app. A new
collection gets a chart before the first nightly run, and edits show up right away.

**Photos are resized on the phone.** iPhone photos are 3–6 MB. Git keeps every version forever, so the app
commits a 1600 px JPEG and a 480 px thumbnail (~300 KB per card). A 1,000-card binder is ~300 MB, well inside
GitHub's recommended 1 GB per repo.

**Offline.** A service worker caches the app shell, card images and the OCR engine. Your last-loaded collection
is kept on the phone, so the app opens and shows values with no signal. Adding or editing needs a connection.

---

## Keeping the collection private

Free GitHub Pages requires a public repo. To keep your collection and photos private at no cost, split it in two:

1. **App repo (public):** this code, served by Pages.
2. **Data repo (private):** create it, then copy in `data/`, `assets/`, `js/pricing.js`, `scripts/`,
   `.github/` and `package.json`. The Action runs there, and private repos get 2,000 free Action minutes a
   month, of which this uses ~30.
3. In the app's Settings, enter the **data** repo's name, with a token scoped to the data repo.

The app reads and writes through the API with your token, so it doesn't matter that the data isn't on Pages.
Photos are fetched with the token and cached on the phone.

Security note: the token lives in the phone's `localStorage` for `<you>.github.io`, an origin shared by all your
Pages sites. Keep it scoped to the one data repo with only the permissions above.

---

## Running locally

```powershell
python -m http.server 8765
```
Then open http://localhost:8765. Without a token the app reads the `data/` files read-only.

```powershell
node scripts/snapshot.mjs
```
This runs the price job against `data/` (Node 20+).

To ship a change to the app, bump `VERSION` in `sw.js` so installed copies refresh their cache.

## Known limits

- Recognition is for English cards with an official image on TCGdex. Very new promos may have none yet: use search.
- Sleeves and toploaders work: the scanner looks for the card inside the plastic and evens out reflections before
  comparing. Strong glare still slows it down; tilt the card a little until the light streak moves off it.
- Cards that share identical artwork (some reprints) can't be told apart by picture. The scanner picks the closest
  print and offers the others under *Not this card?*.
- Holo vs reverse holo is assumed, not seen (see [Scanning](#scanning)).
- If the scanner won't recognise cards, tap *Not working? Send a test frame* in it. It saves the camera picture and what
  the scanner made of it to `debug/` in the repo, so the problem can be reproduced. Delete that folder any time.
- TCGplayer market prices are for ungraded near-mint copies. Condition multipliers are estimates, not sales data.
- GitHub may run the cron job late at busy times. On public repos it disables scheduled workflows after 60 days
  without repository activity. Re-enable it in the Actions tab if that happens.
