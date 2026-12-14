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
import { analyzeFrame, cardCrops, cropCard, MESSAGES } from './vision.js';
import { fingerprint, rank, withFingerprints } from './fingerprint.js';
import { readCard, warmUp } from './ocr.js';
import { findCandidates, getCard, getEurUsd, toUSD, CONDITIONS, FINISH_LABELS, finishOf, itemFinish, UNSORTED } from './pricing.js';
import { getSet, getChecklist, wantedFinishes, rememberSet, recentSets } from './sets.js';
import { toJpeg, drawScaled } from './image.js';
import { $, $$, esc, money, uid, toast } from './util.js';

// Distances from fingerprint.distance. Same card through a phone camera scores ~5-30,
// different cards ~25+. Two ways to be accepted (tested on simulated frames: no false
// accepts when the true card wasn't among the candidates):
//   - a close match (ACCEPT) that beats every differently-named card by MARGIN, or
//   - a decent match (ACCEPT_LOOSE) that beats *every* other candidate by MARGIN_LOOSE.
const ACCEPT = 26;
const MARGIN = 5;
const ACCEPT_LOOSE = 36;
const MARGIN_LOOSE = 10;
const SAVE_DELAY = 4500; // ms a card stays undoable before it is committed
const COND_KEY = 'binder.scanCondition';

export function renderScan(el, colId) {
  const col = colId && colId !== UNSORTED ? store.findCollection(colId) : null;
  const master = col?.kind === 'master' ? col : null;
  let target = col ? col.id : sessionStorage.getItem('binder.scanTarget') || UNSORTED;
  if (target !== UNSORTED && !store.findCollection(target)) target = UNSORTED;
  let condition = sessionStorage.getItem(COND_KEY) || 'NM';

  document.body.classList.add('scanning');
  el.innerHTML = `
    <div class="scanner">
      <video id="cam" playsinline muted autoplay></video>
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
      <div class="scan-result" id="result" hidden></div>
      <div class="scan-bottom">
        <div class="seg-control scan-cond" role="radiogroup" aria-label="Condition for scanned cards">
          ${Object.keys(CONDITIONS)
            .map((c) => `<label class="seg-opt"><input type="radio" name="scanCond" value="${c}" ${c === condition ? 'checked' : ''}><span>${c}</span></label>`)
            .join('')}
        </div>
        <a class="scan-manual" href="#/add/raw${col ? '?col=' + encodeURIComponent(col.id) : ''}">Can’t scan it? Search by name</a>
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
      const set = await getSet(setId);
      const cards = set.cards.filter((c) => c.image).map((c) => ({ source: 'tcgdex', ...c, setId: set.id, setName: set.name, number: c.localId }));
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
    getChecklist(master.setId).then((c) => (checklist = c)).catch(() => {});
  } else {
    warmUp(); // start downloading the OCR engine now
    recentSets().forEach((s) => learnSet(s));
  }

  // ---------------------------------------------------------------- OCR (free mode only)

  const ocr = { busy: false, tries: 0, last: 0, result: null };
  const ocrPool = new Set();

  async function runOcr(frameBox) {
    ocr.busy = true;
    ocr.tries++;
    try {
      const crop = cropCard(video, frameBox, 1000);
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
    // Drop OCR guesses for the previous card so the pool stays small and relevant.
    for (const id of ocrPool) pool.delete(id);
    ocrPool.clear();
  }

  // ---------------------------------------------------------------- deciding

  function decide(ranked) {
    const best = ranked[0];
    if (!best) return null;
    // The runner-up that is a *different* card name. Reprints with identical art (Base Set
    // vs Base Set 2) can't always be told apart by picture; there we take the best and
    // offer the others under "Not this card?".
    const rival = ranked.find((r) => r.name !== best.name);
    if (best.score <= ACCEPT && !(rival && rival.score - best.score < MARGIN)) return best;
    const next = ranked.find((r) => r.id !== best.id);
    if (best.score <= ACCEPT_LOOSE && (!next || next.score - best.score >= MARGIN_LOOSE)) return best;
    return null;
  }

  // ---------------------------------------------------------------- frame loop

  let streak = { id: null, n: 0 };
  let lock = null; // the card just added: ignore it until it leaves the frame
  let emptyFrames = 0;
  let okSince = 0;
  let timer = 0;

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

    if (a.status !== 'ok') {
      streak = { id: null, n: 0 };
      okSince = 0;
      if (a.status === 'nocard') {
        if (++emptyFrames >= 2 && lock) {
          lock = null;
          resetForNextCard();
        }
      }
      if (lock) return say('Added ✓ — next card', 'good');
      if (a.status === 'nocard' && learning) return say(`Getting ${master?.setName || 'the set'} ready… ${Math.round((learning.done / learning.total) * 100)}%`);
      let msg = MESSAGES[a.status];
      if (a.status === 'blur' && a.box && a.box.h > guide.h * 0.98) msg = 'Too close to focus — move back a little';
      return say(msg, a.status === 'nocard' ? '' : 'warn');
    }
    emptyFrames = 0;
    okSince ||= Date.now();

    const crops = cardCrops(video, a.box);
    const fps = crops.map(fingerprint);
    const ranked = pool.size ? rank(fps, [...pool.values()]) : [];
    const best = decide(ranked);

    if (lock) {
      if (!best || best.id === lock.id) return say('Added ✓ — next card', 'good');
      lock = null; // a different card is in the frame now
      resetForNextCard();
    }

    if (best) {
      streak = streak.id === best.id ? { id: best.id, n: streak.n + 1 } : { id: best.id, n: 1 };
      if (streak.n >= 2) {
        const angle = crops[best.at]?.angle ?? 0;
        const photo = cropCard(video, a.box, 900, angle);
        lock = { id: best.id };
        streak = { id: null, n: 0 };
        accept(best, ranked, photo);
        return say('Added ✓ — next card', 'good');
      }
      return say('Hold still…');
    }
    streak = { id: null, n: 0 };

    if (master) {
      if (learning) return say(`Getting ${master.setName} ready… ${Math.round((learning.done / learning.total) * 100)}%`);
      if (Date.now() - okSince > 2500) return say(`Not finding this in ${master.setName}. Wrong set, or tilt it out of the glare.`, 'warn');
      return say('Hold still…');
    }
    if (ocr.busy) return say('Reading the card…');
    if (ocr.tries >= 3) return say('Can’t identify this card. Try more light, or search by name below.', 'warn');
    if (Date.now() - ocr.last > 800 && Date.now() - okSince > 300) runOcr(a.box);
    return say(ocr.tries ? 'Still looking…' : 'Reading the card…');
  }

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
    return list.length ? list : [{ finish: 'normal', key: 'unknown', label: 'Unknown', usd: 0 }];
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
      ...(master ? { collectionId: master.id } : target !== UNSORTED ? { collectionId: target } : {}),
    };
    const entry = { item, photos: { full, thumb }, at: Date.now(), saved: false, variants, alts: ranked.filter((r) => r.id !== cand.id).slice(0, 4) };
    pending.push(entry);
    session.push(entry);
    if (!master && cand.setId) {
      rememberSet(cand.setId);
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
        lock = { id: c.id };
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
    lock = { id: entry.item.cardId }; // don't re-add it while it's still in front of the camera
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
      toast('Connect your GitHub repo in Settings to save scanned cards.', 'error');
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
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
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
