# Master Setter

A Pokémon (and Magic: The Gathering) card collection tracker that installs on an iPhone home screen. Hold your phone over a card and
it is recognised and added on its own, no photo button. Everything is re-priced daily, so you can watch the
collection's value over time. Friends can make their own account in the same app; every collection is private.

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
- **Magic: The Gathering:** a switch at the top (*Pokémon | Magic*) turns the whole app to a separate Magic
  portfolio, with its own cards, collections, master sets, value and chart. See [Magic cards](#magic-cards).
- **Accounts:** sign up with a username, email and password. Each account sees only its own cards, photos and history.
- **Cost:** $0. Static hosting on GitHub Pages, a free Supabase project (database, sign-in, photos), a free GitHub
  Action for the daily prices, free card APIs.

---

## Using it (you and your friends)

1. Open **https://drazen1123.github.io/card-binder/** in **Safari** on the iPhone.
2. Tap **Create account**: pick a username, enter an email and a password (8+ characters). Already have one? *Sign in*.
3. **Add it to the home screen:** Share button → *Add to Home Screen*. It now opens full screen, like an app.

Forgot a password? The free email service can't send reset emails to friends, so the project owner sets a new one:
Supabase *SQL Editor*, run (with the friend's email and a temporary password), then the friend signs in and changes
it under *Settings → Change password*:

```sql
update auth.users set encrypted_password = extensions.crypt('temporary-password', extensions.gen_salt('bf'))
where email = 'friend@example.com';
```
## Running your own copy (about 15 minutes)

1. **Fork or copy this repository**, and turn on Pages: *Settings → Pages → Deploy from a branch → `main` / `/ (root)`*.
2. **Create a free Supabase project** at supabase.com. In its *SQL Editor*, paste all of `supabase/schema.sql` and run it.
3. In Supabase, *Authentication → Sign In / Providers*: turn **off** *Confirm email* (the free email service only
   sends to the project's own team, so nobody else could finish signing up).
4. Put the project's **URL** and **publishable key** (*Project Settings → API Keys*) in `js/config.js`. Both are public by design.
5. **Daily prices:** in the GitHub repo, *Settings → Secrets and variables → Actions*, add two repository secrets:
   `SUPABASE_URL` (the project URL) and `SUPABASE_SECRET_KEY` (the project's **secret** key, which only GitHub keeps).
   Then *Actions → Daily price snapshot → Run workflow* once. It runs every day at 07:17 UTC after that.

Optional: add a repository secret `POKEMONTCG_API_KEY` (free at pokemontcg.io) to raise that API's rate limit.
The app only uses that API as a fallback.
### Scanning
*Add → Scan cards* (or *Scan cards* inside a collection). Safari asks for the camera once. Hold the phone about
**20 cm (8 in)** above the card, with the card inside the corners: phone cameras can't focus much closer. A green
outline shows the scanner has the card; the card is added a moment later. It doesn't have to be perfectly lined up. Take it out of
the frame and hold up the next one. Pick the condition at the bottom before you start; it applies to each card added.

After each card you get a strip for 5 seconds before it's saved: tap the right **variant** (normal / holo /
reverse), **Not this card?** for the next-best matches, or **Undo**. Saves are batched every few seconds. If a card won't scan (sleeves, heavy glare, damaged), *Can't scan it?*
opens the photo and search screen.

**The first scan of a set is slower.** The scanner reads the card with OCR to find the candidates, then compares
pictures. While it does that, it downloads small images of that whole set in the background, so later cards from the
same set are matched in under a second with no OCR. In a master set this happens when you open the scanner.

**Variants can't be seen by the camera.** Holo, reverse holo and the ball patterns look nearly alike on a phone camera, so the scanner
picks the variant: in a master set, the next one you're missing (scan the same card twice and you get the normal,
then the reverse holo); otherwise the most common one. It's one tap to change on the strip.

### Magic cards

Switch to **Magic** at the top of the Value or Cards tab (or in Settings). The app then shows only Magic cards: a
second portfolio with its own total, chart, collections and master sets. Switch back to **Pokémon** and nothing of
it shows. Each phone remembers the side it was on; someone who only has Magic cards starts on Magic.

- **Card data and prices** come from [Scryfall](https://scryfall.com/docs/api) (free, no key): TCGplayer market
  price per finish (**non-foil**, **foil**, **etched foil**) × condition, re-priced by the same daily job.
- **Kept apart on purpose.** Magic items and collections are marked `game: "mtg"`. The scanner in Pokémon mode only
  ever compares against TCGdex's Pokémon pictures, and in Magic mode only against Scryfall's Magic pictures, so a
  card of the other game can't be added.
- **Scanning:** in a Magic master set it compares with that set's cards, like Pokémon. With no set chosen it reads
  the name (top left) and, on cards from 2019 on, the set code and number (bottom left, e.g. `DMU • EN`, `107/281`),
  before adding: the same artwork is often printed in several sets, and the set code says which printing it is.
  Without it, the regular printing is taken over promos and special versions; the others are under *Not this card?*.
- **Master sets:** every card of the set, non-foil and foil (each card in the finishes it was printed in). Options:
  *Count foils*, *Count special versions* (borderless, showcase, extended art, promos).
- **Search:** by name, or set code and number (`MKM 123`).

---

## How it fits together

```
 iPhone (PWA on GitHub Pages)                         Supabase project (free tier)
 ┌──────────────────────────────┐   sign-in + API    ┌───────────────────────────────────┐
 │ camera → OCR (Tesseract.js)  │ ── your rows ────▶ │ items, collections       (app)    │
 │ search/price ← TCGdex API    │    only            │ photos/<user id>/…       (app)    │
 │ charts ← history + live      │ ◀───────────────── │ prices, meta             (Action) │
 └──────────────────────────────┘                    │ snapshots (per user)     (Action) │
                                                     └───────────────▲───────────────────┘
                            GitHub Actions cron, daily:              │ secret key
                            scripts/snapshot.mjs → TCGdex prices ────┘
```

| Table / folder | Written by | What's in it |
|---|---|---|
| `items` | the app | one row per item (card id, variant, condition, qty, price when added, photo, collection), per user |
| `collections` | the app | one row per collection (custom or master set, options), per user |
| `photos` bucket, `<user id>/photos/<id>.jpg` | the app | your photo + thumbnail; private to you |
| `snapshots` | the Action | one per user per day: total, per type, per collection, value per item |
| `prices`, `meta` | the Action | latest USD price per card and variant, shared by everyone; when it last ran |
| `profiles` | sign-up | usernames |
| `assets/card-names.json` (repo) | the Action | the ~4,600 English card names, used to clean up OCR |

Database rules (`supabase/schema.sql`) let each signed-in person read and change only their own rows and photo
folder; prices are read-only to everyone but the daily job. Signed-out visitors can't read anything.

Code: `js/pricing.js` (search, prices, valuation, shared by the app **and** the Action), `js/store.js` (accounts,
state, saving), `js/config.js` (which Supabase project), `js/ocr.js`, `js/image.js`, `js/charts.js`, `js/app.js` +
`js/add.js` (screens), `js/scan.js` (live scanner), `js/vision.js` (card finding + quality hints),
`js/fingerprint.js` (picture matching), `js/sets.js` (master-set checklists), `sw.js` (offline),
`scripts/snapshot.mjs` + `.github/workflows/price-snapshot.yml` (daily job). `dev/` holds test helpers (simulated
camera scenes); the app doesn't load them.

---
## Why it's built this way

**A static PWA with no framework and no build step.** GitHub Pages serves static files, and iOS installs
any site with a manifest and an apple-touch-icon. Plain ES modules mean no `npm install`, no bundler,
no build in CI, and nothing to break when a dependency changes. The whole thing is about 4,200 lines you can read.

**Accounts and data in Supabase.** The first version saved everything as files in this GitHub repository. That
was simple, but free GitHub Pages needs a public repository, so the collection was public, and friends could only
join with their own GitHub repository and token. A free Supabase project gives sign-in, a database with per-user
security rules, and private photo storage, while the app itself stays a static site on Pages. Prices are stored
once per card for everybody, so a card many friends own is looked up once a day.

**One row per card.** Adding, editing or deleting a card changes just that row, so two phones can't overwrite each
other's unrelated changes, and a save is small however big the collection gets.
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

**Each card belongs to at most one collection, and history records each collection's value.** Each item belongs to at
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

**Photos are resized on the phone.** iPhone photos are 3–6 MB; the app saves a scanner crop or 1600 px JPEG and a
small thumbnail (well under 300 KB per card). The free Supabase plan stores 1 GB of photos across all accounts.

**Offline.** A service worker caches the app shell, card images and the OCR engine. Your last-loaded collection
is kept on the phone, so the app opens and shows values with no signal. Adding or editing needs a connection.

---

## Running locally

```powershell
python -m http.server 8765
```
Then open http://localhost:8765 and sign in; it uses the project in `js/config.js`.

```powershell
$env:SUPABASE_URL = "https://<project>.supabase.co"; $env:SUPABASE_SECRET_KEY = "<secret key>"; node scripts/snapshot.mjs
```
This runs the price job (Node 20+).

To ship a change to the app, bump `VERSION` in `sw.js` so installed copies refresh their cache.
## Known limits

- Recognition is for English cards with an official image on TCGdex. Very new promos may have none yet: use search.
- Magic cards from before 2019 have no set code printed on them: identical-art reprints are then told apart by
  picture only, and the regular printing is assumed. Pick another under *Not this card?*.
- Sleeves, toploaders and binder pages work: the scanner finds the nested outlines (pocket, toploader, card), evens
  out reflections, and compares which way the lines of the art run, which holo foil and plastic change little.
  Hold the phone straight above the card: from an angle the card looks squashed. Strong glare still slows it down.
  A few cards stay out of reach behind three layers of plastic (on test photos, a dark full-art Duskull): the
  scanner would rather miss them than add a wrong card. Use search, or take that one card out.
- Cards that share identical artwork (some reprints) can't be told apart by picture. The scanner picks the closest
  print and offers the others under *Not this card?*.
- Holo vs reverse holo is assumed, not seen (see [Scanning](#scanning)).
- If the scanner won't recognise cards, tap *Not working? Send a test frame* in it. It saves the camera picture and what
  the scanner made of it to a `debug` folder next to your photos (Supabase *Storage → photos*), so the problem can be reproduced.
- TCGplayer market prices are for ungraded near-mint copies. Condition multipliers are estimates, not sales data.
- Free Supabase projects pause after a week with no activity; the daily price job keeps it awake. If it ever pauses,
  *Restore* it from the Supabase dashboard.
- Password reset emails can't be sent on the free email service (see [Using it](#using-it-you-and-your-friends)).
- GitHub may run the cron job late at busy times. On public repos it disables scheduled workflows after 60 days
  without repository activity. Re-enable it in the Actions tab if that happens.
