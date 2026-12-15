// Hands-free scanner: hold a card under the camera, it is recognised and added. No shutter.
//
// Each camera frame goes through three gates, cheapest first:
//   1. Is a card in the frame, and is the picture usable? (vision.js, a few ms)
//      If not, say what to fix: move closer, glare, blurry, too dark...
//   2. Does it look like a card we already have reference pictures for? (fingerprint.js)
//      In a master set that's every card of the set, so most scans stop here.
//      Otherwise it's the sets you scanned recently, plus whatever step 3 found.
//   3. Read the name and number (OCR), look those up, and download the matches' pictures
//      so step 2 can compare against them on the next frames.
// A card is only added when the same card wins on two frames in a row by a clear margin.
// OCR alone never adds anything: it only suggests which pictures to compare against. That is
// what stops a misread "11/059" from adding the wrong Charizard.

import * as store from './store.js';
import { analyzeFrame, scanCrops, sleeveBoxes, cropCard, sigDiff, MESSAGES } from './vision.js';
import { drawRegion, fingerprint, rank, confident, withFingerprints } from './fingerprint.js';
import { readCard, readMtgCard, warmUp } from './ocr.js';
import { findCandidates, getCard, getEurUsd, toUSD, CONDITIONS, FINISH_LABELS, finishOf, itemFinish, UNSORTED } from './pricing.js';
import { setFor, checklistFor, wantedFinishes, rememberSet, recentSets } from './sets.js';
import { findMtgCandidates } from './mtg.js';
import { game as currentGame } from './game.js';
import { toJpeg, drawScaled } from './image.js';
import { $, $$, esc, money, uid, toast } from './util.js';

// When a match is sure enough: fingerprint.confident (calibrated on photos of cards in a
// binder, toploader and sleeve). It must also win on two frames in a row.
const SAVE_DELAY = 4500; // ms a card stays undoable before it is committed
const COND_KEY = 'binder.scanCondition';
// sigDiff above this (mean brightness change per block of the guide area, 0-255) means the
// card in the frame was taken away, not just moved. Measured on simulated frames: the same
// card shifted and turned a little 7-32, card -> empty table 50-98.
const CHANGE = 42;

export function renderScan(el, colId) {
  // Pokémon or Magic, fixed while the scanner is open. Every reference picture comes from that
  // game's own source (TCGdex or Scryfall), so a card of the other game can never be matched.
  const G = currentGame();
  const mtg = G === 'mtg';
  const col = colId && colId !== UNSORTED ? store.findCollection(colId) : null;
  const master = col?.kind === 'master' ? col : null;
  let target = col ? col.id : sessionStorage.getItem('binder.scanTarget') || UNSORTED;
  if (target !== UNSORTED && !store.findCollection(target)) target = UNSORTED;
  let condition = sessionStorage.getItem(COND_KEY) || 'NM';

  document.body.classList.add('scanning');
  el.innerHTML = `
    <div class="scanner">
      <video id="cam" playsinline muted autoplay></video>
      <canvas id="overlay" class="scan-overlay"></canvas>
      <div class="scan-guide" id="guide"><i></i><i></i><i></i><i></i></div>
      <div class="scan-top">
        <button class="scan-close" id="close" aria-label="Close scanner">✕</button>
        ${
          master
            ? `<div class="scan-target"><b>${esc(master.name)}</b><span>Master set · only cards from ${esc(master.setName)}</span></div>`
            : `<label class="scan-target">Add to<select id="target">
                <option value="${UNSORTED}">Main collection</option>
                ${store
                  .collections()
                  .filter((c) => c.kind !== 'master')
                  .map((c) => `<option value="${esc(c.id)}" ${c.id === target ? 'selected' : ''}>${esc(c.name)}</option>`)
                  .join('')}
              </select></label>`
        }
        <div class="scan-count" id="count" aria-live="polite"></div>
      </div>
      <div class="scan-status" id="status" role="status" aria-live="polite">Starting camera…</div>
      <div class="scan-tip" id="tip">Hold the phone straight above the card, about 20 cm (8 in) away</div>
      <div class="scan-result" id="result" hidden></div>
      <div class="scan-bottom">
        <div class="seg-control scan-cond" role="radiogroup" aria-label="Condition for scanned cards">
          ${Object.keys(CONDITIONS)
            .map((c) => `<label class="seg-opt"><input type="radio" name="scanCond" value="${c}" ${c === condition ? 'checked' : ''}><span>${c}</span></label>`)
            .join('')}
        </div>
        <div class="scan-links">
          <a class="scan-manual" href="#/add/raw${col ? '?col=' + encodeURIComponent(col.id) : ''}">Can’t scan it? Search by name</a>
          <button class="scan-manual link-btn" id="report">Not working? Send a test frame</button>
        </div>
      </div>
    </div>`;

  const video = $('#cam', el);
  const statusEl = $('#status', el);
  const resultEl = $('#result', el);
  const countEl = $('#count', el);
  let alive = true;
  let stream = null;

  const say = (msg, kind = '') => {
    if (statusEl.textContent !== msg) statusEl.textContent = msg;
    statusEl.dataset.kind = kind;
  };

  // ---------------------------------------------------------------- reference pictures

  const pool = new Map(); // id -> candidate with .fp
  const addToPool = (list) => list.forEach((c) => c.fp && pool.set(c.id, c));
  let checklist = null;
  let learning = null; // { done, total } while a set's pictures download

  async function learnSet(setId, { primary = false } = {}) {
    try {
      const set = await setFor(G, setId);
      const cards = set.cards
        .filter((c) => c.image)
        .map((c) => ({ source: mtg ? 'scryfall' : 'tcgdex', ...c, setId: set.id, setName: set.name, number: c.localId }));
      if (primary) learning = { done: 0, total: cards.length };
      const withFp = await withFingerprints(cards, (d, t) => primary && (learning = { done: d, total: t }));
      if (!alive) return;
      addToPool(withFp);
    } catch (e) {
      if (primary) say(`Couldn’t load ${master?.setName || 'the set'}: ${e.message}`, 'bad');
    } finally {
      if (primary) learning = null;
    }
  }

  if (master) {
    learnSet(master.setId, { primary: true });
    checklistFor(master).then((c) => (checklist = c)).catch(() => {});
  } else {
    warmUp(); // start downloading the OCR engine now
    recentSets(G).forEach((s) => learnSet(s));
  }

  // ---------------------------------------------------------------- OCR (free mode only)

  const ocr = { busy: false, tries: 0, last: 0, result: null, sig: null };
  const ocrPool = new Set();

  // Magic: the name and the set code + number from the bottom left, looked up on Scryfall.
  // The exact printing they name is preferred when same-named reprints look alike.
  async function runMtgOcr(crop) {
    const r = await readMtgCard(crop);
    ocr.result = r;
    if (!r.name && !(r.set && r.number)) return;
    const cands = (await findMtgCandidates({ name: r.name, set: r.set, number: r.number }, { limit: 200, fuzzy: true }).catch(() => [])).filter((c) => c.image);
    ocr.exactId = cands.find((c) => c.exact)?.id || ocr.exactId;
    const withFp = await withFingerprints(cands);
    withFp.forEach((c) => c.fp && ocrPool.add(c.id));
    addToPool(withFp);
  }

  async function runOcr(frameBox, angle = 0) {
    ocr.busy = true;
    ocr.tries++;
    try {
      const crop = cropCard(video, frameBox, 1000, angle);
      if (mtg) return await runMtgOcr(crop);
      const r = await readCard(crop, () => {}, { quick: true });
      ocr.result = r;
      if (!r.name && !r.number) return;
      const lists = await Promise.all([
        // every print of that name (popular Pokémon have 100+), so the right one is among them
        findCandidates({ name: r.name, number: r.number, total: r.total }, { limit: 200 }).catch(() => []),
        r.number && r.total ? findCandidates({ number: r.number, total: r.total }).catch(() => []) : [],
      ]);
      const seen = new Set();
      const cands = lists.flat().filter((c) => c.image && !seen.has(c.id) && seen.add(c.id)).slice(0, 200);
      const withFp = await withFingerprints(cands);
      withFp.forEach((c) => c.fp && ocrPool.add(c.id));
      addToPool(withFp);
    } catch (e) {
      console.warn('scan OCR', e);
    } finally {
      ocr.busy = false;
      ocr.last = Date.now();
    }
  }

  function resetForNextCard() {
    ocr.tries = 0;
    ocr.result = null;
    ocr.exactId = null;
    // Drop OCR guesses for the previous card so the pool stays small and relevant.
    for (const id of ocrPool) pool.delete(id);
    ocrPool.clear();
  }

  // ---------------------------------------------------------------- frame loop

  let streak = { id: null, n: 0 };
  let lock = null; // the card just added: { id, sig, changed } - ignored until it leaves the frame
  let okSince = 0;
  let timer = 0;
  let last = null; // the latest frame's analysis, for the test-frame report

  function guideInVideo() {
    const vw = video.videoWidth, vh = video.videoHeight;
    const r = video.getBoundingClientRect();
    const g = $('#guide', el).getBoundingClientRect();
    const scale = Math.max(r.width / vw, r.height / vh); // object-fit: cover
    const ox = (r.width - vw * scale) / 2, oy = (r.height - vh * scale) / 2;
    return { x: (g.left - r.left - ox) / scale, y: (g.top - r.top - oy) / scale, w: g.width / scale, h: g.height / scale };
  }

  async function tick() {
    if (!alive) return;
    const t0 = performance.now();
    try {
      if (video.readyState >= 2 && video.videoWidth) await step();
    } catch (e) {
      console.warn('scan', e);
    }
    // ~5 frames a second is plenty and leaves the phone cool.
    timer = setTimeout(tick, Math.max(60, 200 - (performance.now() - t0)));
  }

  async function step() {
    const guide = guideInVideo();
    const a = analyzeFrame(video, guide);
    drawOverlay(a);
    last = { a, guide, ranked: [] };
    $('#tip', el).hidden = !!session.length; // the distance tip, until the first card is in


    // Recognition runs on every usable frame, outline seen or not: the quality checks only
    // explain a miss, they don't block a match (a bit of glare rarely hides a whole card).
    let crops = [], ranked = [], best = null;
    if (a.status !== 'dark' && pool.size) {
      const refs = [...pool.values()];
      crops = scanCrops(video, a, 1);
      let fps = crops.map(fingerprint);
      ranked = rank(fps, refs);
      best = confident(ranked);
      // No sure match: the card may be inside a sleeve or toploader, or the outline nearest
      // the guide may be the wrong one (in a binder: the pocket, a neighbour's edge).
      if (!best) {
        const more = scanCrops(video, a, 2);
        if (more.length) {
          crops = crops.concat(more);
          fps = fps.concat(more.map(fingerprint));
          ranked = rank(fps, refs);
          best = confident(ranked);
        }
      }
      // Magic reprints often share the artwork: when the printed set and number named one of
      // the look-alikes, take that printing.
      if (mtg && best && ocr.exactId && best.id !== ocr.exactId) {
        const exact = ranked.find((r) => r.id === ocr.exactId);
        if (exact && exact.name === best.name && exact.score - best.score < 12) best = exact;
      } else if (mtg && best?.special) {
        // No set and number read, and a promo or special version only just ahead of the
        // regular printing with the same art: take the regular one, the far more common.
        const regular = ranked.find((r) => r.name === best.name && r.special === false && r.score - best.score < 6);
        if (regular) best = regular;
      }
      last.ranked = ranked.slice(0, 5).map((r) => ({ id: r.id, name: r.name, score: +r.score.toFixed(1) }));
    }

    // The card just added stays locked, so leaving it there doesn't add it twice. It's
    // released when another card is recognised, or when the picture in the guide changes a
    // lot for a moment (card taken away) - so the same card can be scanned again on purpose.
    if (lock) {
      if (best?.id === lock.id) {
        lock.sig = a.sig; // still there, maybe moved: compare against where it is now
        lock.changed = 0;
        return say('Added ✓ — next card', 'good');
      }
      if (!best) {
        lock.changed = sigDiff(a.sig, lock.sig) > CHANGE ? lock.changed + 1 : 0;
        if (lock.changed < 2) return say('Added ✓ — next card', 'good');
      }
      lock = null;
      resetForNextCard();
    }

    if (best) {
      // Magic, no set chosen: the same artwork is often printed in several sets (reprints,
      // promos). Read the card once first, from the outline that matched: its name brings
      // every printing into the comparison, its set code and number say which one it is.
      if (mtg && !master && (ocr.busy || !ocr.tries)) {
        if (!ocr.busy) {
          const crop = crops[best.at];
          ocr.sig = a.sig;
          runOcr(crop.box, crop.angle);
        }
        return say('Reading the card…');
      }
      streak = streak.id === best.id ? { id: best.id, n: streak.n + 1 } : { id: best.id, n: 1 };
      if (streak.n >= 2) {
        const crop = crops[best.at];
        const photo = cropCard(video, crop.box, 900, crop.angle);
        lock = { id: best.id, sig: a.sig, changed: 0 };
        streak = { id: null, n: 0 };
        okSince = 0;
        accept(best, ranked, photo);
        return say('Added ✓ — next card', 'good');
      }
      return say('Hold still…');
    }
    streak = { id: null, n: 0 };

    // Not recognised (yet): say what would help.
    const looksOk = a.status === 'ok';
    if (looksOk) okSince ||= Date.now();
    else okSince = 0;
    if (learning) return say(`Getting ${master?.setName || 'the set'} ready… ${Math.round((learning.done / learning.total) * 100)}%`);
    const hint = () => say(MESSAGES[a.status] || MESSAGES.nocard, a.status === 'nocard' ? '' : 'warn');

    if (master) {
      if (looksOk && Date.now() - okSince > 2500) return say(`Not finding this in ${master.setName}. Wrong set, or tilt it out of the glare.`, 'warn');
      return looksOk ? say('Hold still…') : hint();
    }

    // Free mode: read the name and number to find which pictures to compare against.
    // A new card (the picture changed) gets fresh tries; the same view isn't re-read forever.
    if (ocr.busy) return say('Reading the card…');
    // a different view, or a while since the last try: read again
    if (ocr.tries && (sigDiff(a.sig, ocr.sig) > CHANGE || Date.now() - ocr.last > 8000)) ocr.tries = 0;
    const readable = a.status === 'ok' || (a.found === 'guide' && a.status === 'nocard');
    const maxTries = a.found === 'edges' ? 3 : 2;
    if (readable && ocr.tries < maxTries && Date.now() - ocr.last > 800 && (a.found === 'guide' || Date.now() - okSince > 300)) {
      ocr.sig = a.sig;
      // Every other try reads where the card would sit in a toploader, in case it's in one.
      // An outline shaped like a toploader is one: then read where the card sits in it.
      const inside = a.found === 'edges' ? sleeveBoxes(a.box) : null;
      const box = !inside ? a.box : a.box.kind === 'toploader' ? inside[ocr.tries % 2 ? 1 : 0] : ocr.tries % 2 ? inside[1] : a.box;
      runOcr(box);
      return say('Reading the card…');
    }
    if (ocr.tries >= maxTries && readable) return say('Can’t identify this card. Line it up with the corners, or search by name below.', 'warn');
    return looksOk ? say(ocr.tries ? 'Still looking…' : 'Hold still…') : hint();
  }

  // The outline the scanner found, drawn over the video: you can see it has the card.
  const overlay = $('#overlay', el);
  function drawOverlay(a) {
    const r = video.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (overlay.width !== Math.round(r.width * dpr)) {
      overlay.width = Math.round(r.width * dpr);
      overlay.height = Math.round(r.height * dpr);
    }
    const ctx = overlay.getContext('2d');
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    if (a.found !== 'edges') return;
    const vw = video.videoWidth, vh = video.videoHeight;
    const scale = Math.max(r.width / vw, r.height / vh) * dpr;
    const ox = (r.width * dpr - vw * scale) / 2, oy = (r.height * dpr - vh * scale) / 2;
    const b = a.box;
    const t = ((b.angle || 0) * Math.PI) / 180;
    const h = ((b.h + b.w / (63 / 88)) / 2) * Math.cos(t) * scale;
    const w = h * (63 / 88);
    ctx.save();
    ctx.translate(ox + (b.x + b.w / 2) * scale, oy + (b.y + b.h / 2) * scale);
    ctx.rotate(t);
    ctx.lineWidth = 3 * dpr;
    ctx.strokeStyle = a.status === 'ok' ? 'rgba(80, 230, 160, 0.95)' : 'rgba(255, 200, 80, 0.95)';
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(-w / 2, -h / 2, w, h, w * 0.045) : ctx.rect(-w / 2, -h / 2, w, h);
    ctx.stroke();
    ctx.restore();
  }

  // "Not working? Send a test frame": saves what the camera sees, plus what the scanner made
  // of it, to debug/ next to your photos, so a problem can be reproduced on a computer.
  $('#report', el).addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (!video.videoWidth) return toast('The camera isn’t running yet.', 'error');
    if (!store.canSave()) return toast('Sign in first.', 'error');
    btn.disabled = true;
    btn.textContent = 'Sending…';
    try {
      const vw = video.videoWidth, vh = video.videoHeight;
      const k = Math.min(1, 1920 / Math.max(vw, vh));
      const frame = drawRegion(video, 0, 0, vw, vh, Math.round(vw * k), Math.round(vh * k));
      const jpeg = await toJpeg(frame, 0.9);
      const a = last?.a || {};
      await store.saveScanReport(jpeg, {
        video: [vw, vh],
        savedScale: +k.toFixed(4),
        screen: [innerWidth, innerHeight, devicePixelRatio],
        guide: last?.guide,
        analysis: { status: a.status, found: a.found, pass: a.pass, box: a.box, metrics: a.metrics },
        top: last?.ranked || [],
        pool: pool.size,
        master: master?.setId || null,
        game: G,
        ocr: ocr.result ? { name: ocr.result.name, number: ocr.result.number, total: ocr.result.total, set: ocr.result.set } : null,
        status: statusEl.textContent,
        userAgent: navigator.userAgent,
      });
      toast('Test frame saved (debug folder of your photos).');
    } catch (err) {
      toast(`Couldn’t send it: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Not working? Send a test frame';
    }
  });

  // ---------------------------------------------------------------- adding

  const pending = []; // { item, photos, at, saved }
  const session = []; // everything added since the scanner opened
  let saving = false;
  let eurUsd = null;
  getEurUsd().then((r) => (eurUsd = r));

  function ownedFinishes(cardId) {
    const all = [...store.items(), ...pending.filter((p) => !p.saved).map((p) => p.item)];
    return new Set(all.filter((i) => i.cardId === cardId && i.collectionId === master.id).map(itemFinish));
  }

  /** Variants with prices for one card: [{ finish, key, label, usd }] */
  async function variantsFor(cand) {
    if (master && checklist) {
      const c = checklist.cards.find((x) => x.id === cand.id);
      if (c) {
        return wantedFinishes(c, master).map((f) => ({
          finish: f,
          key: c.prices[f]?.key || f,
          label: FINISH_LABELS[f],
          usd: c.prices[f]?.usd || 0,
        }));
      }
    }
    const card = await getCard(cand.source || 'tcgdex', cand.id).catch(() => null);
    const rate = eurUsd || (await getEurUsd());
    const rarity = (k) => (/1st|first/i.test(k) ? 2 : /reverse/i.test(k) ? 1 : 0);
    const list = (card?.variants || [])
      .map((v) => ({ finish: finishOf(v.key), key: v.key, label: v.label, usd: toUSD(v.price, v.currency, rate) }))
      .sort((a, b) => rarity(a.key) - rarity(b.key));
    return list.length ? list : [{ finish: mtg ? 'nonfoil' : 'normal', key: 'unknown', label: 'Unknown', usd: 0 }];
  }

  async function accept(cand, ranked, photoCanvas) {
    if (navigator.vibrate) navigator.vibrate(30);
    const variants = await variantsFor(cand);
    let v = variants[0];
    let note = '';
    if (master) {
      const owned = ownedFinishes(cand.id);
      const next = variants.find((x) => !owned.has(x.finish));
      if (next) v = next;
      else note = 'You already have every version — added as a duplicate.';
    }
    const [full, thumb] = await Promise.all([toJpeg(photoCanvas, 0.85), toJpeg(drawScaled(photoCanvas, 360), 0.78)]);
    const item = {
      id: uid(),
      type: 'raw',
      source: cand.source || 'tcgdex',
      cardId: cand.id,
      name: cand.name,
      setId: cand.setId,
      setName: cand.setName,
      number: cand.number,
      image: cand.image,
      variant: v.key,
      variantLabel: v.label,
      finish: v.finish,
      marketPrice: v.usd,
      condition,
      qty: 1,
      ...(mtg ? { game: 'mtg' } : {}),
      ...(master ? { collectionId: master.id } : target !== UNSORTED ? { collectionId: target } : {}),
    };
    const entry = { item, photos: { full, thumb }, at: Date.now(), saved: false, variants, alts: ranked.filter((r) => r.id !== cand.id).slice(0, 4) };
    pending.push(entry);
    session.push(entry);
    if (!master && cand.setId) {
      rememberSet(cand.setId, G);
      if (![...pool.values()].some((c) => c.setId === cand.setId && !ocrPool.has(c.id))) learnSet(cand.setId);
    }
    showResult(entry, note);
    updateCount();
  }

  function showResult(entry, note = '') {
    const it = entry.item;
    resultEl.hidden = false;
    resultEl.innerHTML = `
      <img src="${esc(it.image || '')}" alt="">
      <div class="scan-result-main">
        <b>${esc(it.name)}</b>
        <span>${esc(it.setName || '')} · #${esc(it.number || '')} · ${money(it.marketPrice * CONDITIONS[it.condition])}</span>
        ${note ? `<span class="warn-text">${esc(note)}</span>` : ''}
        ${
          entry.variants.length > 1
            ? `<div class="chips">${entry.variants
                .map((v, i) => `<button class="chip ${v.key === it.variant && v.finish === it.finish ? 'on' : ''}" data-v="${i}">${esc(FINISH_LABELS[v.finish] && master ? FINISH_LABELS[v.finish] : v.label)}</button>`)
                .join('')}</div>`
            : ''
        }
        ${entry.alts.length ? `<button class="link-btn" data-alts>Not this card?</button><div class="chips alts" hidden>${entry.alts
          .map((c, i) => `<button class="chip" data-alt="${i}">${esc(c.name)} · ${esc(c.setName || '')} #${esc(c.number || '')}</button>`)
          .join('')}</div>` : ''}
      </div>
      <button class="btn small" data-undo>Undo</button>`;
    $$('[data-v]', resultEl).forEach((b) =>
      b.addEventListener('click', () => {
        const v = entry.variants[b.dataset.v];
        change(entry, { variant: v.key, variantLabel: v.label, finish: v.finish, marketPrice: v.usd });
        showResult(entry);
      }),
    );
    $('[data-alts]', resultEl)?.addEventListener('click', (e) => {
      e.target.hidden = true;
      $('.alts', resultEl).hidden = false;
      entry.at = Date.now(); // give time to choose
    });
    $$('[data-alt]', resultEl).forEach((b) =>
      b.addEventListener('click', async () => {
        const c = entry.alts[b.dataset.alt];
        entry.variants = await variantsFor(c);
        const v = entry.variants[0];
        entry.alts = [];
        change(entry, {
          source: c.source || 'tcgdex', cardId: c.id, name: c.name, setId: c.setId, setName: c.setName, number: c.number, image: c.image,
          variant: v.key, variantLabel: v.label, finish: v.finish, marketPrice: v.usd,
        });
        lock = { id: c.id, sig: last?.a.sig, changed: 0 };
        showResult(entry);
      }),
    );
    $('[data-undo]', resultEl).addEventListener('click', () => undo(entry));
    clearTimeout(showResult.t);
    showResult.t = setTimeout(() => (resultEl.hidden = true), 6000);
  }

  function change(entry, patch) {
    Object.assign(entry.item, patch);
    entry.at = Date.now();
    if (entry.saved) store.updateItem(entry.item.id, patch).catch((e) => toast(e.message, 'error'));
  }

  async function undo(entry) {
    resultEl.hidden = true;
    const i = pending.indexOf(entry);
    if (i >= 0 && !entry.saved) pending.splice(i, 1);
    session.splice(session.indexOf(entry), 1);
    if (entry.saved) await store.deleteItem(entry.item.id).catch((e) => toast(e.message, 'error'));
    lock = { id: entry.item.cardId, sig: last?.a.sig, changed: 0 }; // don't re-add it while it's still in front of the camera
    updateCount();
    toast(`Removed ${entry.item.name}`);
  }

  function updateCount() {
    const unsaved = pending.filter((p) => !p.saved).length;
    const total = session.reduce((s, e) => s + e.item.marketPrice * CONDITIONS[e.item.condition], 0);
    countEl.textContent = session.length ? `${session.length} added · ${money(total)}${unsaved ? ' · saving…' : ''}` : '';
  }

  async function flush(all = false) {
    if (saving) return;
    const ready = pending.filter((p) => !p.saved && (all || Date.now() - p.at > SAVE_DELAY));
    if (!ready.length) return;
    if (!store.canSave()) {
      toast('Sign in to save scanned cards.', 'error');
      return;
    }
    saving = true;
    try {
      await store.addItems(ready.map((p) => ({ item: p.item, photos: p.photos })));
      ready.forEach((p) => (p.saved = true));
      for (let i = pending.length - 1; i >= 0; i--) if (pending[i].saved && Date.now() - pending[i].at > 15000) pending.splice(i, 1);
    } catch (e) {
      toast(`Couldn’t save yet: ${e.message}. Will retry.`, 'error');
    } finally {
      saving = false;
      updateCount();
    }
  }
  const flushTimer = setInterval(() => flush(), 1000);
  async function flushAll() {
    while (saving) await new Promise((r) => setTimeout(r, 200));
    await flush(true);
  }

  // ---------------------------------------------------------------- controls

  $$('input[name=scanCond]', el).forEach((r) =>
    r.addEventListener('change', () => {
      condition = r.value;
      sessionStorage.setItem(COND_KEY, condition);
    }),
  );
  $('#target', el)?.addEventListener('change', (e) => {
    target = e.target.value;
    sessionStorage.setItem('binder.scanTarget', target);
  });
  $('#close', el).addEventListener('click', () => {
    location.hash = master || col ? `#/col/${encodeURIComponent((master || col).id)}` : '#/collection';
  });
  const beforeUnload = (e) => {
    if (pending.some((p) => !p.saved)) {
      flush(true);
      e.preventDefault();
      e.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', beforeUnload);

  // ---------------------------------------------------------------- camera

  (async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      say('This browser can’t use the camera here. Open the app over https in Safari.', 'bad');
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        // As sharp as the phone offers: with the card ~20 cm away (where phone cameras focus)
        // it fills less of the picture, so resolution matters.
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } },
      });
      if (!alive) return stream.getTracks().forEach((t) => t.stop());
      video.srcObject = stream;
      await video.play().catch(() => {});
      say('Hold a card inside the frame');
      tick();
    } catch (e) {
      say(
        e.name === 'NotAllowedError'
          ? 'Camera access is off. Allow it in Settings › Safari › Camera (or tap aA › Website Settings), then reopen the scanner.'
          : `Camera unavailable: ${e.message}`,
        'bad',
      );
    }
  })();

  // Called by the router when you leave the scanner.
  return () => {
    alive = false;
    clearTimeout(timer);
    clearInterval(flushTimer);
    clearTimeout(showResult.t);
    window.removeEventListener('beforeunload', beforeUnload);
    stream?.getTracks().forEach((t) => t.stop());
    document.body.classList.remove('scanning');
    flushAll();
    const n = session.length;
    if (n) toast(`${n} card${n === 1 ? '' : 's'} added`);
  };
}
