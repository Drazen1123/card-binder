// The three add flows: raw (photo -> OCR -> match -> confirm), graded (cert + grade), sealed.
//
// OCR only ever *prefills* the search fields. It never decides on its own: you always see
// the candidates and tap the right one. Stylised card fonts, holo glare and the many
// reprints of the same Pokémon make silent auto-matching wrong often enough to poison the
// value history, and fixing the two text fields is quicker than undoing a wrong save.
//
// The photo is used twice: the card is found in it and straightened, OCR reads only that
// crop (so the name and number regions are where OCR expects them), and the search results
// are re-ordered by how much their official picture looks like your photo.

import * as store from './store.js';
import { processPhoto } from './image.js';
import { readCard, readMtgCard, readCert, warmUp } from './ocr.js';
import { isMtg } from './game.js';
import { findMtgCandidates, parseSetNumber, getMtgSets, MTG_PRODUCT_TYPES } from './mtg.js';
import { analyzeFrame, scanCrops, cropCard, CARD_RATIO } from './vision.js';
import { fingerprint, rank, confident, withFingerprints } from './fingerprint.js';
import { CONDITIONS, CONDITION_LABELS, findCandidates, getCard, getSets, getEurUsd, toUSD, parseCollectorNumber, round2, nameScore, finishOf } from './pricing.js';
import { $, $$, esc, money, uid, toast, busy, queryParams } from './util.js';

/** The sub-collection an add screen was opened from (#/add/raw?col=...), if any. */
function targetCollection() {
  const id = queryParams().col;
  return id && store.findCollection(id) ? store.findCollection(id) : null;
}
const inCol = () => {
  const c = targetCollection();
  return c ? { collectionId: c.id } : {};
};
const colSuffix = () => (targetCollection() ? `?col=${encodeURIComponent(targetCollection().id)}` : '');
const backTo = () => (targetCollection() ? `#/col/${encodeURIComponent(targetCollection().id)}` : '#/add');
const afterAdd = (item) => (location.hash = item.collectionId ? `#/col/${encodeURIComponent(item.collectionId)}` : `#/item/${item.id}`);

export function renderAdd(el, type) {
  if (type === 'raw') return addRaw(el);
  if (type === 'graded') return addGraded(el);
  if (type === 'sealed') return addSealed(el);
  const col = targetCollection();
  el.innerHTML = `
    <header class="page-head">${col ? `<a class="back" href="${backTo()}">‹ ${esc(col.name)}</a>` : ''}<h1>Add to ${col ? esc(col.name) : 'collection'}</h1></header>
    ${store.canSave() ? '' : `<a class="banner" href="#/settings">Sign in first so items can be saved →</a>`}
    <div class="choices">
      <a class="choice primary" href="#/scan${col ? '/' + encodeURIComponent(col.id) : ''}"><b>Scan cards</b><span>Hold cards under the camera one after another. Each is recognised and added, no photo button.</span></a>
      <a class="choice" href="#/add/raw${colSuffix()}"><b>Raw card from a photo</b><span>Take or pick a photo, or search by name and number</span></a>
      <a class="choice" href="#/add/graded${colSuffix()}"><b>PSA graded</b><span>Cert number and grade, your own price</span></a>
      <a class="choice" href="#/add/sealed${colSuffix()}"><b>Sealed product</b><span>${isMtg() ? 'Booster boxes, bundles, Commander decks' : 'Boxes, ETBs, packs'} — set, type, quantity</span></a>
    </div>`;
}

/**
 * Finds the card in a still photo: tries a few guide sizes around the centre, since a
 * photo may show the card large or small. Returns the analyzeFrame result with a box, or null.
 */
export function detectCard(img) {
  const W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
  for (const frac of [0.85, 0.65, 0.5]) {
    let gh = H * frac, gw = gh * CARD_RATIO;
    if (gw > W * frac) {
      gw = W * frac;
      gh = gw / CARD_RATIO;
    }
    const a = analyzeFrame(img, { x: (W - gw) / 2, y: (H - gh) / 2, w: gw, h: gh });
    if (a.found === 'edges' && a.status !== 'far') return a;
  }
  return null;
}

const photoField = (label) => `
  <label class="photo-drop">
    <input type="file" accept="image/*" capture="environment" id="photoIn">
    <img id="preview" alt="" hidden>
    <span id="photoLabel">${label}</span>
  </label>`;

// ---------------------------------------------------------------- raw

function addRaw(el) {
  const mtg = isMtg(); // Magic searches Scryfall only, Pokémon TCGdex only
  let photos = null;
  let cardFps = null; // fingerprints of the card found in the photo
  warmUp();
  el.innerHTML = `
    <header class="page-head"><a class="back" href="${backTo()}">‹ Back</a><h1>Raw card</h1></header>
    ${photoField('Take a photo of the card')}
    <p class="hint">Card flat, filling the frame, no glare on the name or the ${mtg ? 'set code and number at the bottom left' : 'number at the bottom'}.</p>
    <div id="status" class="status" hidden></div>
    <form id="searchForm" class="form inline">
      <label>Name<input name="name" autocapitalize="words" autocorrect="off" placeholder="${mtg ? 'Lightning Bolt' : 'Charizard'}"></label>
      <label class="narrow">${mtg ? 'Set &amp; number' : 'Number'}<input name="number" autocapitalize="characters" autocorrect="off" placeholder="${mtg ? 'MKM 123' : '4/102'}"></label>
      <button class="btn primary" type="submit">Find</button>
    </form>
    <div id="results"></div>
    <div id="confirm"></div>`;

  const form = $('#searchForm', el);
  const status = (msg) => {
    const s = $('#status', el);
    s.hidden = !msg;
    s.textContent = msg || '';
  };

  $('#photoIn', el).addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    $('#results', el).innerHTML = '';
    $('#confirm', el).innerHTML = '';
    status('Preparing photo…');
    try {
      photos = await processPhoto(file);
      Object.assign($('#preview', el), { src: photos.previewUrl, hidden: false });
      $('#photoLabel', el).textContent = 'Retake photo';
      status('Finding the card in the photo…');
      const found = detectCard(photos.img);
      // the outline may be a sleeve or toploader around the card, or a binder pocket: all of those
      cardFps = found ? [...scanCrops(photos.img, found, 1), ...scanCrops(photos.img, found, 2)].map(fingerprint) : null;
      if (mtg) {
        const r = await readMtgCard(found ? cropCard(photos.img, found.box, 1000) : photos.img, status);
        form.name.value = r.name;
        form.number.value = r.set && r.number ? `${r.set.toUpperCase()} ${r.number}` : '';
        status(r.name || r.number ? '' : 'Couldn’t read the card. Type the name, or the set code and number, and tap Find.');
        if (r.name || (r.set && r.number)) await search();
        return;
      }
      const r = await readCard(found ? cropCard(photos.img, found.box, 1000) : photos.img, status);
      form.name.value = r.name;
      form.number.value = r.number ? `${r.number}${r.total ? '/' + r.total : ''}` : '';
      status(r.name || r.number ? '' : 'Couldn’t read the card. Type the name or number and tap Find.');
      console.debug('OCR', r);
      if (r.name || r.number) await search(r.nameLine || r.name);
    } catch (err) {
      status(err.message);
    }
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    search();
  });

  // Magic: name and/or "MKM 123" on Scryfall; a photo then ranks the results by picture.
  async function searchMtg() {
    const name = form.name.value.trim();
    const sn = parseSetNumber(form.number.value);
    if (!name && !sn) return status('Enter a name, or a set code and number like MKM 123.');
    const box = $('#results', el);
    $('#confirm', el).innerHTML = '';
    box.innerHTML = `<p class="muted">Searching…</p>`;
    let results = await findMtgCandidates({ name, set: sn?.set, number: sn?.number }, { limit: cardFps ? 200 : 60, fuzzy: !!cardFps }).catch((e) => {
      box.innerHTML = `<p class="error-text">${esc(e.message)}</p>`;
      return null;
    });
    if (!results) return;
    let lookalike = null;
    if (cardFps && results.length) {
      box.innerHTML = `<p class="muted">Comparing ${results.length} cards with your photo…</p>`;
      const ranked = rank(cardFps, await withFingerprints(results));
      const score = new Map(ranked.map((r) => [r.id, r.score]));
      // the printing named by the set code and number goes first among look-alikes
      const exact = results.find((r) => r.exact);
      results.sort((a, b) => (score.get(a.id) ?? 99) - (score.get(b.id) ?? 99));
      lookalike = confident(ranked)?.id || null;
      if (exact && lookalike && results.find((r) => r.id === lookalike)?.name === exact.name) {
        lookalike = exact.id;
        results = [exact, ...results.filter((r) => r.id !== exact.id)];
      }
      results = results.slice(0, 40);
    }
    return showResults(results, lookalike);
  }

  async function search(rankBy) {
    if (mtg) return searchMtg();
    const name = form.name.value.trim();
    const raw = form.number.value.trim();
    const parsed = parseCollectorNumber(raw) || { number: raw.split('/')[0] || '', total: raw.split('/')[1] || '' };
    if (!name && !parsed.number) return status('Enter a name or a number.');
    const box = $('#results', el);
    $('#confirm', el).innerHTML = '';
    box.innerHTML = `<p class="muted">Searching…</p>`;
    let results = await findCandidates({ name, number: parsed.number, total: parsed.total }).catch((e) => {
      box.innerHTML = `<p class="error-text">${esc(e.message)}</p>`;
      return null;
    });
    if (!results) return;
    // Nothing for name + number? One of them was probably misread: try each on its own,
    // name first (the big title text is read more reliably than the tiny number).
    if (!results.length && name && parsed.number) {
      results = await findCandidates({ name });
      if (!results.length) results = await findCandidates({ number: parsed.number, total: parsed.total });
    }
    if (cardFps && name && parsed.number) {
      // With a photo to compare against, also look at name-only and number-only matches:
      // the picture decides, so a misread name or number no longer hides the right card.
      const more = await Promise.all([findCandidates({ name }, { limit: 200 }), parsed.total ? findCandidates({ number: parsed.number, total: parsed.total }) : []]).catch(() => [[], []]);
      const seen = new Set(results.map((r) => r.id));
      for (const r of more.flat()) if (!seen.has(r.id) && seen.add(r.id)) results.push(r);
    }
    let lookalike = null;
    if (cardFps && results.length) {
      box.innerHTML = `<p class="muted">Comparing ${Math.min(results.length, 200)} cards with your photo…</p>`;
      const ranked = rank(cardFps, await withFingerprints(results.slice(0, 200)));
      const score = new Map(ranked.map((r) => [r.id, r.score]));
      results.sort((a, b) => (score.get(a.id) ?? 99) - (score.get(b.id) ?? 99));
      results = results.slice(0, 40);
      lookalike = confident(ranked)?.id || null;
      rankBy = null; // the picture ranks better than the text
    }
    // Rank by the whole OCR'd title line ("Dark Charizard") rather than the search word.
    if (rankBy && rankBy !== name) {
      const score = (c) => nameScore(rankBy, c.name) + (c.totalMatch ? 0.5 : 0);
      results.sort((a, b) => score(b) - score(a));
    }
    return showResults(results, lookalike);
  }

  function showResults(results, lookalike) {
    const box = $('#results', el);
    if (!results.length) {
      box.innerHTML = `<p class="muted">No match. Check the spelling, or try just the name.</p>`;
      return;
    }
    box.innerHTML = `<h2 class="section-title">Which one is it? <span class="muted small">${results.length} match${results.length === 1 ? '' : 'es'}</span></h2>
      <div class="cand-list">${results
        .map(
          (c, i) => `<button class="cand" data-i="${i}">
            <img alt="" loading="lazy" ${c.image ? `src="${esc(c.image)}"` : ''}>
            <span class="cand-name">${esc(c.name)}</span>
            <span class="cand-sub">${esc(c.setName || '')} · #${esc(c.number)}</span>
            ${c.id === lookalike ? `<span class="cand-tag">Matches your photo</span>` : ''}
          </button>`,
        )
        .join('')}</div>`;
    const buttons = $$('.cand', box);
    const pick = (b) => {
      buttons.forEach((x) => x.classList.toggle('on', x === b));
      choose(results[b.dataset.i]);
    };
    buttons.forEach((b) => b.addEventListener('click', () => pick(b)));
    if (results.length === 1 || lookalike) pick(buttons[0]);
  }

  async function choose(cand) {
    const box = $('#confirm', el);
    box.innerHTML = `<p class="muted">Getting prices…</p>`;
    let card;
    let eurUsd;
    try {
      [card, eurUsd] = await Promise.all([getCard(cand.source, cand.id), getEurUsd()]);
    } catch (e) {
      box.innerHTML = `<p class="error-text">${esc(e.message)}</p>`;
      return;
    }
    if (!card) return (box.innerHTML = `<p class="error-text">Card not found.</p>`);
    // Default to the common printing: 1st Edition and reverse holos go last so a pricier
    // variant is never picked silently.
    const rarity = (k) => (/1st|first/i.test(k) ? 2 : /reverse/i.test(k) ? 1 : 0);
    const variants = card.variants
      .map((v) => ({ ...v, usd: toUSD(v.price, v.currency, eurUsd) }))
      .sort((a, b) => rarity(a.key) - rarity(b.key));

    box.innerHTML = `
      <section class="panel confirm">
        <div class="confirm-head">
          ${card.image ? `<img src="${esc(card.image)}" alt="">` : ''}
          <div><h2>${esc(card.name)}</h2><div class="muted">${esc(card.setName || '')} · #${esc(card.number)}</div></div>
        </div>
        <form id="saveForm" class="form">
          ${
            variants.length
              ? `<label>Variant<select name="variant">${variants
                  .map((v, i) => `<option value="${i}">${esc(v.label)} — ${money(v.usd)}${v.currency === 'EUR' ? ' (from €)' : ''}</option>`)
                  .join('')}</select></label>`
              : `<p class="warn-text">No market price listed for this card. It will be saved at $0 until a price appears.</p>`
          }
          <label>Condition<div class="seg-control" role="radiogroup">${Object.keys(CONDITIONS)
            .map((c) => `<label class="seg-opt" title="${CONDITION_LABELS[c]}"><input type="radio" name="condition" value="${c}" ${c === 'NM' ? 'checked' : ''}><span>${c}</span></label>`)
            .join('')}</div></label>
          <label>Quantity<input name="qty" type="number" inputmode="numeric" min="1" step="1" value="1"></label>
          <div class="value-line">Value <b id="valueOut"></b></div>
          <button class="btn primary" type="submit">Add to collection</button>
        </form>
      </section>`;
    const f = $('#saveForm', box);
    const calc = () => {
      const v = variants[f.variant?.value ?? -1];
      const unit = round2((v?.usd || 0) * CONDITIONS[f.condition.value]);
      const qty = Math.max(1, parseInt(f.qty.value, 10) || 1);
      $('#valueOut', box).textContent = `${money(unit * qty)}${qty > 1 ? ` (${money(unit)} each)` : ''}${
        f.condition.value !== 'NM' ? ` · ${Math.round(CONDITIONS[f.condition.value] * 100)}% of NM` : ''
      }`;
    };
    f.addEventListener('input', calc);
    calc();
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });

    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = variants[f.variant?.value ?? -1];
      const item = {
        id: uid(),
        type: 'raw',
        source: card.source,
        cardId: card.id,
        name: card.name,
        setId: card.setId,
        setName: card.setName,
        number: card.number,
        image: card.image,
        variant: v?.key || 'unknown',
        variantLabel: v?.label || 'Unknown',
        finish: finishOf(v?.key),
        marketPrice: v?.usd || 0,
        condition: f.condition.value,
        qty: Math.max(1, parseInt(f.qty.value, 10) || 1),
        ...(mtg ? { game: 'mtg' } : {}),
        ...inCol(),
      };
      await busy(e.submitter, () => store.addItem(item, photos));
      toast(`Added ${item.name}`);
      afterAdd(item);
    });
  }
}

// ---------------------------------------------------------------- graded

const PSA_GRADES = ['10', '9', '8.5', '8', '7.5', '7', '6.5', '6', '5.5', '5', '4.5', '4', '3.5', '3', '2.5', '2', '1.5', '1', 'Authentic'];

function addGraded(el) {
  let photos = null;
  let linked = null;
  warmUp();
  el.innerHTML = `
    <header class="page-head"><a class="back" href="${backTo()}">‹ Back</a><h1>PSA graded card</h1></header>
    ${photoField('Photo of the slab (optional, reads the cert)')}
    <div id="status" class="status" hidden></div>
    <form id="gForm" class="form">
      <label>Cert number<input name="cert" inputmode="numeric" pattern="[0-9]{6,10}" required placeholder="12345678"></label>
      <a id="verify" class="link-more" target="_blank" rel="noopener" hidden>Check this cert on psacard.com ↗</a>
      <label>Grade<select name="grade">${PSA_GRADES.map((g) => `<option>${g}</option>`).join('')}</select></label>
      <label>Card name<input name="name" required autocapitalize="words" placeholder="${isMtg() ? 'Black Lotus' : 'Charizard'}"></label>
      <button type="button" class="btn" id="findCard">Find card (for picture and set)</button>
      <div id="gResults"></div>
      <label>Your price (USD)<input name="manualPrice" type="number" inputmode="decimal" step="0.01" min="0" placeholder="0.00"></label>
      <p class="hint">Graded prices aren’t in any free API yet, so this one is manual. Update it from the item page whenever you like; the daily history records whatever it is that day.</p>
      <button class="btn primary" type="submit">Add to collection</button>
    </form>`;
  const f = $('#gForm', el);
  const status = (m) => Object.assign($('#status', el), { hidden: !m, textContent: m || '' });
  const syncVerify = () => {
    const a = $('#verify', el);
    a.hidden = !/^\d{6,10}$/.test(f.cert.value);
    a.href = `https://www.psacard.com/cert/${encodeURIComponent(f.cert.value)}`;
  };
  f.cert.addEventListener('input', syncVerify);

  $('#photoIn', el).addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      status('Preparing photo…');
      photos = await processPhoto(file);
      Object.assign($('#preview', el), { src: photos.previewUrl, hidden: false });
      const r = await readCert(photos.img, status);
      if (r.cert) f.cert.value = r.cert;
      if (r.grade && PSA_GRADES.includes(r.grade)) f.grade.value = r.grade;
      syncVerify();
      status(r.cert ? 'Check the cert number matches the label.' : 'Couldn’t find a cert number. Type it in.');
    } catch (err) {
      status(err.message);
    }
  });

  $('#findCard', el).addEventListener('click', async (e) => {
    const box = $('#gResults', el);
    const find = () => (isMtg() ? findMtgCandidates({ name: f.name.value }) : findCandidates({ name: f.name.value }));
    const results = await busy(e.target, find, 'Searching…').catch(() => []);
    box.innerHTML = results.length
      ? `<div class="cand-list">${results
          .map((c, i) => `<button type="button" class="cand" data-i="${i}"><img alt="" loading="lazy" ${c.image ? `src="${esc(c.image)}"` : ''}><span class="cand-name">${esc(c.name)}</span><span class="cand-sub">${esc(c.setName || '')} · #${esc(c.number)}</span></button>`)
          .join('')}</div>`
      : `<p class="muted">No match — the name you typed will be used as is.</p>`;
    $$('.cand', box).forEach((b) =>
      b.addEventListener('click', () => {
        linked = results[b.dataset.i];
        $$('.cand', box).forEach((x) => x.classList.toggle('on', x === b));
        f.name.value = linked.name;
      }),
    );
  });

  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const item = {
      id: uid(),
      type: 'graded',
      grader: 'PSA',
      cert: f.cert.value.trim(),
      grade: f.grade.value,
      name: f.name.value.trim(),
      manualPrice: Number(f.manualPrice.value) || 0,
      qty: 1,
      ...(linked ? { source: linked.source, cardId: linked.id, setName: linked.setName, number: linked.number, image: linked.image } : {}),
      ...inCol(),
    };
    if (store.items().some((i) => i.type === 'graded' && i.cert === item.cert) && !confirm('A slab with this cert number is already in your collection. Add it again?')) return;
    await busy(e.submitter, () => store.addItem(item, photos));
    toast(`Added ${item.name} PSA ${item.grade}`);
    afterAdd(item);
  });
}

// ---------------------------------------------------------------- sealed

const PRODUCT_TYPES = ['Booster Box', 'Elite Trainer Box', 'Booster Bundle', 'Booster Pack', 'Collection Box', 'Tin', 'Blister Pack', 'Build & Battle', 'Premium Collection', 'Other'];

/** A set's logo URL: TCGdex gives it without the extension, Scryfall a full (SVG) URL. */
export const setLogoUrl = (s) => s.logoUrl || (s.logo ? `${s.logo}.webp` : null);

function addSealed(el) {
  const mtg = isMtg();
  const types = mtg ? MTG_PRODUCT_TYPES : PRODUCT_TYPES;
  let photos = null;
  let set = null;
  el.innerHTML = `
    <header class="page-head"><a class="back" href="${backTo()}">‹ Back</a><h1>Sealed product</h1></header>
    <form id="sForm" class="form">
      <label>Set<input name="set" autocomplete="off" autocapitalize="words" placeholder="Search sets, e.g. ${mtg ? 'Bloomburrow' : 'Evolving Skies'}"></label>
      <div id="setList" class="set-list"></div>
      <label>Product<select name="productType">${types.map((t) => `<option>${t}</option>`).join('')}</select></label>
      <label>Name<input name="name" required placeholder="${mtg ? 'Bloomburrow Play Booster Box' : 'Evolving Skies Booster Box'}"></label>
      <label>Quantity<input name="qty" type="number" inputmode="numeric" min="1" step="1" value="1"></label>
      <label>Price per unit (USD)<input name="manualPrice" type="number" inputmode="decimal" step="0.01" min="0" placeholder="0.00"></label>
      ${photoField('Add a photo (optional)')}
      <button class="btn primary" type="submit">Add to collection</button>
    </form>`;
  const f = $('#sForm', el);
  let nameTouched = false;
  const autoName = () => {
    if (!nameTouched) f.name.value = [set?.name || f.set.value.trim(), f.productType.value].filter(Boolean).join(' ');
  };
  f.name.addEventListener('input', () => (nameTouched = true));
  f.productType.addEventListener('change', autoName);

  f.set.addEventListener('input', async () => {
    set = null;
    const q = f.set.value.trim().toLowerCase();
    const box = $('#setList', el);
    autoName();
    if (q.length < 2) return (box.innerHTML = '');
    const sets = await (mtg ? getMtgSets() : getSets()).catch(() => []);
    const hits = sets.filter((s) => s.name.toLowerCase().includes(q)).slice(-12).reverse(); // newest first
    box.innerHTML = hits
      .map((s, i) => `<button type="button" class="set-opt" data-i="${i}">${setLogoUrl(s) ? `<img src="${esc(setLogoUrl(s))}" alt=""${mtg ? ' class="mtg-icon"' : ''}>` : ''}<span>${esc(s.name)}</span></button>`)
      .join('');
    $$('.set-opt', box).forEach((b) =>
      b.addEventListener('click', () => {
        set = hits[b.dataset.i];
        f.set.value = set.name;
        box.innerHTML = '';
        autoName();
      }),
    );
  });

  $('#photoIn', el).addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    photos = await processPhoto(file);
    Object.assign($('#preview', el), { src: photos.previewUrl, hidden: false });
  });

  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const item = {
      id: uid(),
      type: 'sealed',
      name: f.name.value.trim(),
      productType: f.productType.value,
      setId: set?.id || null,
      setName: set?.name || f.set.value.trim(),
      image: set ? setLogoUrl(set) : null,
      qty: Math.max(1, parseInt(f.qty.value, 10) || 1),
      manualPrice: Number(f.manualPrice.value) || 0,
      ...inCol(),
    };
    await busy(e.submitter, () => store.addItem(item, photos));
    toast(`Added ${item.name}`);
    afterAdd(item);
  });
}
