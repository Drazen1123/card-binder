// Card lookup, price extraction and valuation.
//
// This module has no DOM dependencies on purpose: the browser app imports it to
// search for cards and show live values, and the GitHub Actions snapshot script
// (scripts/snapshot.mjs, Node 20+) imports the very same file. One
// implementation means the number on the phone and the number in the daily
// history can never drift apart because of two copies of the maths.

import { getMtgCard, priceMtgCards } from './mtg.js';

export const CONDITIONS = { NM: 1.0, LP: 0.85, MP: 0.7, HP: 0.5, DMG: 0.3 };
export const CONDITION_LABELS = {
  NM: 'Near Mint', LP: 'Lightly Played', MP: 'Moderately Played', HP: 'Heavily Played', DMG: 'Damaged',
};
export const TYPES = ['raw', 'graded', 'sealed'];
export const TYPE_LABELS = { raw: 'Raw', graded: 'Graded', sealed: 'Sealed' };

const TCGDEX = 'https://api.tcgdex.net/v2/en';
const PTCG = 'https://api.pokemontcg.io/v2';
const FX_URL = 'https://api.frankfurter.dev/v1/latest?from=EUR&to=USD';
export const DEFAULT_EUR_USD = 1.08;

export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const todayISO = () => new Date().toISOString().slice(0, 10);

async function getJSON(url, { retries = 2, headers } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (err) {
      if (attempt >= retries) throw err;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
}

// ---------------------------------------------------------------- numbers & names

/** "004" -> "4", "TG05" -> "TG5", "swsh050" -> "SWSH50" so printed and API numbers compare equal. */
export function normNum(s) {
  return String(s ?? '').trim().toUpperCase().replace(/^([A-Z]*)0+(?=\d)/, '$1');
}

/** Finds a collector number like "4/102", "TG05/TG30" or "201/165" in OCR text. */
export function parseCollectorNumber(text) {
  if (!text) return null;
  const t = text
    .replace(/[|\\]/g, '/')
    .replace(/(?<=\d)[oO]|[oO](?=\d)/g, '0') // OCR reads 0 as O next to digits
    .replace(/(?<=\d)[lI]|[lI](?=\d)/g, '1');
  const re = /([A-Z]{0,5}\d{1,3}[A-Z]?)\s?\/\s?([A-Z]{0,5}\d{1,3})(?!\d)/gi;
  let m;
  let best = null;
  while ((m = re.exec(t))) {
    let number = m[1].toUpperCase();
    const total = m[2].toUpperCase();
    if (/^\d+$/.test(total) && (Number(total) < 5 || Number(total) > 500)) continue;
    // Subset numbers carry the prefix on both sides (TG05/TG30). A letter glued onto the
    // number alone ("W4/102") is a neighbouring symbol misread as text.
    if (/^\d+$/.test(total)) number = number.replace(/^[A-Z]+/, '');
    if (!number) continue;
    best = { number, total }; // keep the last match: the collector number sits at the bottom
  }
  return best;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

const simplify = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]/g, '').trim();

/** 0..1 similarity between an OCR'd name and a candidate card name. */
export function nameScore(ocr, name) {
  const a = simplify(ocr);
  const b = simplify(name);
  if (!a || !b) return 0;
  if (a === b) return 1;
  let best = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  // The OCR line often carries extra words ("Basic Charizard 120 HP"): score word by word too.
  for (const word of a.split(' ')) {
    if (word.length < 3) continue;
    for (const part of b.split(' ')) {
      if (part.length < 3) continue;
      const s = 1 - levenshtein(word, part) / Math.max(word.length, part.length);
      best = Math.max(best, s * 0.95);
    }
  }
  return best;
}

// ---------------------------------------------------------------- OCR text -> card name
//
// OCR on stylised card titles is noisy ("Charmeleen", "FasdCharizard", "Lu gia"), and the
// text's bounding boxes are too unstable to pick "the biggest word". So instead of trusting
// the OCR, we look for the real card name hiding in it: every word OCR produced is
// fuzzy-matched against the dictionary of all ~4,600 English card names
// (assets/card-names.json, refreshed by the daily Action).

const GENERIC = new Set(
  'energy basic stage evolves from with the and team dark light shining radiant special trainer item tool supporter stadium pokemon vstar vmax vunion tera break prime legend star mega'.split(' '),
);

export function buildNameIndex(names) {
  const words = new Map(); // word -> how many card names contain it
  for (const n of names) {
    for (const w of new Set(simplify(n).split(' '))) {
      if (w.length >= 4 && !GENERIC.has(w)) words.set(w, (words.get(w) || 0) + 1);
    }
  }
  return { names, words: [...words.keys()] };
}

/**
 * Best dictionary word found in OCR text, e.g. "Put Charizard on the Stage | {A3N Charizard 120"
 * -> "charizard". Returns { word, score } or null.
 */
export function matchNameInText(text, index) {
  const raw = String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^A-Za-z']+/)
    .map((t) => t.replace(/'/g, '').toLowerCase())
    .filter(Boolean);
  // "Evolves from Charmeleon" names the *previous* stage, not this card: skip that word.
  const skip = new Set(raw.filter((t, i) => i > 0 && raw[i - 1] === 'from'));
  const count = new Map();
  for (const t of raw) count.set(t, (count.get(t) || 0) + 1);
  const tokens = new Set(raw.filter((t) => t.length >= 4 && !skip.has(t)));
  for (let i = 0; i < raw.length - 1; i++) if (raw[i].length + raw[i + 1].length >= 5) tokens.add(raw[i] + raw[i + 1]); // "Lu gia"

  let best = null;
  for (const t of tokens) {
    const repeat = 0.03 * Math.min(2, (count.get(t) || 1) - 1); // the name is often printed twice
    for (const w of index.words) {
      let s;
      if (t === w) s = 1;
      else if (w.length >= 5 && t.includes(w)) s = 0.92; // "fasdcharizard"
      else {
        if (Math.abs(t.length - w.length) > 2) continue;
        s = 1 - levenshtein(t, w) / Math.max(t.length, w.length);
      }
      s = s * Math.min(1, 0.55 + w.length / 12) + repeat; // a long match is stronger evidence than "mew"
      if (!best || s > best.score || (s === best.score && w.length > best.word.length)) best = { word: w, score: s };
    }
  }
  return best && best.score >= 0.62 ? best : null;
}

// ---------------------------------------------------------------- search

let setsPromise = null;
/** TCGdex set list (id, name, cardCount.official), cached for the session. */
export function getSets() {
  if (!setsPromise) {
    setsPromise = getJSON(`${TCGDEX}/sets`).then((s) => s || []).catch((e) => {
      setsPromise = null;
      throw e;
    });
  }
  return setsPromise;
}

const setIdOf = (cardId) => cardId.slice(0, cardId.lastIndexOf('-'));

function tcgdexBrief(c, setName, setId) {
  return {
    source: 'tcgdex',
    id: c.id,
    name: c.name,
    number: c.localId,
    setId,
    setName,
    image: c.image ? `${c.image}/low.webp` : null,
  };
}

/**
 * Candidate cards for an OCR result (or manual input). Strategy, most specific first:
 *  1. number + printed total ("4/102"): every set whose official count is 102, then the
 *     card in it with local id 4. Two numbers narrow ~20,000 cards to a handful, which is
 *     why the number matters more than the name for OCR - names have stylised fonts.
 *  2. name search, filtered to the number when we have one (catches TG/GG subsets and
 *     promos whose total doesn't match a set count).
 *  3. pokemontcg.io as a fallback when TCGdex finds nothing.
 */
export async function findCandidates({ name = '', number = '', total = '' } = {}, { limit = 40 } = {}) {
  const found = new Map();
  const sets = await getSets().catch(() => []);
  const setName = (id) => sets.find((s) => s.id === id)?.name || id;
  const nNum = number ? normNum(number) : '';
  const nTotal = normNum(total);

  if (nNum && /^\d+$/.test(nTotal)) {
    const matching = sets.filter((s) => s.cardCount?.official === Number(nTotal)).slice(0, 12);
    const details = await Promise.all(
      matching.map((s) => getJSON(`${TCGDEX}/sets/${encodeURIComponent(s.id)}`).catch(() => null)),
    );
    for (const set of details) {
      for (const c of set?.cards || []) {
        if (normNum(c.localId) === nNum) found.set(c.id, { ...tcgdexBrief(c, set.name, set.id), totalMatch: true });
      }
    }
  }

  const q = name.trim();
  if (q.length >= 3) {
    const list = (await getJSON(`${TCGDEX}/cards?name=${encodeURIComponent(q)}`).catch(() => [])) || [];
    const byNumber = list.filter((c) => nNum && normNum(c.localId) === nNum);
    for (const c of byNumber) {
      if (!found.has(c.id)) found.set(c.id, { ...tcgdexBrief(c, setName(setIdOf(c.id)), setIdOf(c.id)), numberMatch: true });
    }
    // No card matched the number together with its set total: the number was probably
    // misread, so keep every card of that name in the list too (ranked below).
    const numberTrusted = [...found.values()].some((r) => r.totalMatch);
    if (!nNum || !numberTrusted) {
      for (const c of list) if (!found.has(c.id)) found.set(c.id, tcgdexBrief(c, setName(setIdOf(c.id)), setIdOf(c.id)));
    }
  }

  let results = [...found.values()];
  if (!results.length && (q || nNum)) results = await ptcgSearch({ name: q, number: nNum, total: nTotal }).catch(() => []);

  // Matching both the number and the set's printed total is strong evidence; the name breaks ties.
  for (const r of results) {
    r.score = (q ? nameScore(q, r.name) : 0) + (r.totalMatch ? 0.5 : 0) + (r.numberMatch ? 0.2 : 0);
  }
  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

async function ptcgSearch({ name, number, total }) {
  const parts = [];
  if (name) parts.push(`name:"${name.replace(/"/g, '')}*"`);
  if (number) parts.push(`number:${number}`);
  if (/^\d+$/.test(total)) parts.push(`set.printedTotal:${total}`);
  if (!parts.length) return [];
  const url = `${PTCG}/cards?q=${encodeURIComponent(parts.join(' '))}&pageSize=40&select=id,name,number,set,images`;
  const res = await getJSON(url, { retries: 1 });
  return (res?.data || []).map((c) => ({
    source: 'ptcg',
    id: c.id,
    name: c.name,
    number: c.number,
    setId: c.set?.id,
    setName: c.set?.name,
    image: c.images?.small || null,
  }));
}

// ---------------------------------------------------------------- card detail & prices

const prettyVariant = (k) =>
  k.replace(/-/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^\w|\s\w/g, (c) => c.toUpperCase());

function tcgdexVariants(pricing) {
  const out = [];
  const tp = pricing?.tcgplayer;
  if (tp) {
    for (const [key, o] of Object.entries(tp)) {
      if (!o || typeof o !== 'object') continue;
      const price = o.marketPrice ?? o.midPrice;
      if (price != null && price > 0) out.push({ key, label: prettyVariant(key), price, currency: tp.unit || 'USD' });
    }
  }
  const cm = pricing?.cardmarket;
  if (!out.length && cm) {
    const normal = cm.trend || cm.avg;
    const holo = cm['trend-holo'] || cm['avg-holo'];
    if (normal) out.push({ key: 'cm-normal', label: 'Normal (Cardmarket)', price: normal, currency: cm.unit || 'EUR' });
    if (holo) out.push({ key: 'cm-holo', label: 'Holo (Cardmarket)', price: holo, currency: cm.unit || 'EUR' });
  }
  return out;
}

// Some sets also have their reverse holo in special patterns, each a separate card to collect:
// a Poké Ball or a Master Ball in the foil (Prismatic Evolutions, Black Bolt, White Flare).
// TCGdex lists them, with their own prices, only in `variants_detailed`.
export const BALLS = { pokeball: 'Poké Ball', masterball: 'Master Ball' };

/** The ball-pattern printings of a TCGdex card: [{ finish, key, label, price, currency }] (price may be null). */
export function ballVariants(c) {
  const out = [];
  for (const v of c?.variants_detailed || []) {
    // stamped (league, staff...) and jumbo copies are promos, not part of the set
    if (!BALLS[v.foil] || v.stamp || (v.size && v.size !== 'standard') || out.some((o) => o.finish === v.foil)) continue;
    const tp = v.pricing?.tcgplayer;
    const o = tp && (tp.holofoil || tp['reverse-holofoil'] || Object.values(tp).find((x) => x && typeof x === 'object'));
    const cm = v.pricing?.cardmarket;
    const usd = o?.marketPrice ?? o?.midPrice;
    const eur = cm && (cm['trend-holo'] || cm.trend || cm['avg-holo'] || cm.avg);
    out.push({
      finish: v.foil,
      key: `${v.foil}-reverse-holofoil`,
      label: `${BALLS[v.foil]} Reverse Holo`,
      price: usd > 0 ? usd : eur > 0 ? eur : null,
      currency: usd > 0 ? 'USD' : 'EUR',
    });
  }
  return out;
}

function ptcgVariants(card) {
  const out = [];
  for (const [key, o] of Object.entries(card.tcgplayer?.prices || {})) {
    const price = o?.market ?? o?.mid;
    if (price != null && price > 0) out.push({ key, label: prettyVariant(key), price, currency: 'USD' });
  }
  const cm = card.cardmarket?.prices;
  if (!out.length && cm) {
    const normal = cm.trendPrice || cm.averageSellPrice;
    if (normal) out.push({ key: 'cm-normal', label: 'Normal (Cardmarket)', price: normal, currency: 'EUR' });
    if (cm.reverseHoloTrend) out.push({ key: 'cm-reverse', label: 'Reverse Holo (Cardmarket)', price: cm.reverseHoloTrend, currency: 'EUR' });
  }
  return out;
}

/** Full card with its price variants. Returns null when the card does not exist. */
export async function getCard(source, id, { apiKey } = {}) {
  if (source === 'scryfall') return getMtgCard(id); // Magic: see mtg.js
  if (source === 'ptcg') {
    const headers = apiKey ? { 'X-Api-Key': apiKey } : undefined;
    const res = await getJSON(`${PTCG}/cards/${encodeURIComponent(id)}`, { headers });
    const c = res?.data;
    if (!c) return null;
    return {
      source, id: c.id, name: c.name, number: c.number, setId: c.set?.id, setName: c.set?.name,
      image: c.images?.small, imageLarge: c.images?.large, variants: ptcgVariants(c),
      updated: c.tcgplayer?.updatedAt || c.cardmarket?.updatedAt || null,
    };
  }
  const c = await getJSON(`${TCGDEX}/cards/${encodeURIComponent(id)}`);
  if (!c) return null;
  return {
    source: 'tcgdex', id: c.id, name: c.name, number: c.localId, setId: c.set?.id, setName: c.set?.name,
    image: c.image ? `${c.image}/low.webp` : null, imageLarge: c.image ? `${c.image}/high.webp` : null,
    variants: [...tcgdexVariants(c.pricing), ...ballVariants(c).filter((v) => v.price > 0).map(({ finish, ...v }) => v)],
    updated: c.pricing?.tcgplayer?.updated || c.pricing?.cardmarket?.updated || null,
  };
}

/** EUR->USD from the ECB via frankfurter.dev (free, no key). Only used for Cardmarket-only cards. */
export async function getEurUsd() {
  try {
    const r = await getJSON(FX_URL, { retries: 1 });
    return r?.rates?.USD || DEFAULT_EUR_USD;
  } catch {
    return DEFAULT_EUR_USD;
  }
}

export const toUSD = (price, currency, eurUsd) => round2(currency === 'EUR' ? price * eurUsd : price);

// ---------------------------------------------------------------- valuation

export const cardKey = (item) => `${item.source || 'tcgdex'}:${item.cardId}`;

/**
 * Value of one unit of an item, in USD.
 *  raw:    latest market price for the chosen variant (prices.json from the daily job, or the
 *          price captured when the card was added) x condition multiplier
 *  graded / sealed: the manual price you entered
 */
export function unitValue(item, prices) {
  if (item.type === 'raw') {
    const base = prices?.cards?.[cardKey(item)]?.variants?.[item.variant] ?? item.marketPrice ?? 0;
    return round2(base * (CONDITIONS[item.condition] ?? 1));
  }
  return round2(item.manualPrice);
}

export const itemValue = (item, prices) => round2(unitValue(item, prices) * (Number(item.qty) || 1));

// ---------------------------------------------------------------- finishes (for master sets)

export const FINISHES = ['normal', 'holo', 'reverse', 'pokeball', 'masterball', 'firstEdition'];
// The last three are Magic's (mtg.js), whose price keys are the finish names themselves.
export const FINISH_LABELS = { normal: 'Normal', holo: 'Holo', reverse: 'Reverse Holo', pokeball: 'Poké Ball', masterball: 'Master Ball', firstEdition: '1st Edition', nonfoil: 'Non-foil', foil: 'Foil', etched: 'Etched foil' };
export const FINISH_SHORT = { normal: 'N', holo: 'H', reverse: 'R', pokeball: 'PB', masterball: 'MB', firstEdition: '1st', nonfoil: 'NF', foil: 'F', etched: 'E' };

/** Which printing a price key describes: "reverse-holofoil" -> reverse, "pokeball-reverse-holofoil" -> pokeball. */
export function finishOf(key = '') {
  const k = String(key).toLowerCase();
  if (k === 'nonfoil' || k === 'foil' || k === 'etched') return k; // Magic

  if (/1st|first/.test(k)) return 'firstEdition';
  if (/master/.test(k)) return 'masterball';
  if (/poke/.test(k)) return 'pokeball';
  if (/reverse/.test(k)) return 'reverse';
  if (/holo/.test(k)) return 'holo';
  return 'normal';
}
export const itemFinish = (item) => item.finish || finishOf(item.variant);

// ---------------------------------------------------------------- totals

/** '_' is the group of items that aren't in any sub-collection. */
export const UNSORTED = '_';
const groupOf = (item, collections) =>
  item.collectionId && collections.some((c) => c.id === item.collectionId) ? item.collectionId : UNSORTED;

/**
 * Totals for the main portfolio, plus a per-group breakdown (one group per sub-collection).
 * Items in a collection marked "leave out of main portfolio" are counted in their group but
 * not in `total` / `byType`. The daily snapshot stores the groups, so flipping that checkbox
 * later re-draws the whole history consistently (see mainOf) instead of making a fake jump.
 */
export function summarize(items, prices, collections = []) {
  const excluded = new Set(collections.filter((c) => c.excludeFromMain).map((c) => c.id));
  const byType = { raw: 0, graded: 0, sealed: 0 };
  const units = {};
  const groups = {};
  let total = 0;
  for (const it of items) {
    const unit = unitValue(it, prices);
    const v = round2(unit * (Number(it.qty) || 1));
    units[it.id] = unit;
    const g = groupOf(it, collections);
    const grp = (groups[g] ||= { total: 0, raw: 0, graded: 0, sealed: 0 });
    grp.total = round2(grp.total + v);
    grp[it.type] = round2((grp[it.type] || 0) + v);
    if (excluded.has(g)) continue;
    byType[it.type] = round2((byType[it.type] || 0) + v);
    total = round2(total + v);
  }
  return { total, byType, items: units, groups };
}

/**
 * Main-portfolio total of a (possibly old) snapshot under today's exclusion settings.
 * Snapshots from before sub-collections existed have no groups; for those, the items now in
 * left-out collections are subtracted using the per-item values the snapshot did record.
 */
export function mainOf(snapshot, collections = [], items = []) {
  const excluded = new Set(collections.filter((c) => c.excludeFromMain).map((c) => c.id));
  if (!snapshot.groups) {
    const byType = { ...(snapshot.byType || {}) };
    let total = snapshot.total || 0;
    for (const it of items) {
      if (!excluded.has(it.collectionId) || snapshot.items?.[it.id] == null) continue;
      const v = snapshot.items[it.id] * (Number(it.qty) || 1);
      total -= v;
      byType[it.type] = round2((byType[it.type] || 0) - v);
    }
    return { total: round2(total), byType };
  }
  const byType = { raw: 0, graded: 0, sealed: 0 };
  let total = 0;
  for (const [g, v] of Object.entries(snapshot.groups)) {
    if (excluded.has(g)) continue;
    total = round2(total + v.total);
    for (const t of TYPES) byType[t] = round2(byType[t] + (v[t] || 0));
  }
  return { total, byType };
}

async function pool(list, size, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(size, list.length) }, async () => {
    while (i < list.length) await fn(list[i++]);
  });
  await Promise.all(workers);
}

/**
 * Re-prices every raw card in the collection. Prices are stored per card (not per item)
 * and per variant, in USD, so two copies of a card share one lookup and changing an
 * item's variant or condition never needs a new fetch. A card whose lookup fails keeps
 * yesterday's price flagged stale, rather than dropping to $0 and making a fake crash
 * in the history chart.
 */
export async function refreshPrices(items, prev = {}, { concurrency = 4, log = () => {}, apiKey } = {}) {
  const eurUsd = await getEurUsd();
  const all = [...new Set(items.filter((i) => i.type === 'raw' && i.cardId).map(cardKey))];
  const keys = all.filter((k) => !k.startsWith('scryfall:'));
  const cards = {};
  let ok = 0;
  let failed = 0;
  // Magic cards are priced 75 at a time (Scryfall asks clients not to send one request per card).
  const mtgKeys = all.filter((k) => k.startsWith('scryfall:'));
  if (mtgKeys.length) {
    let got = {};
    try {
      got = await priceMtgCards(mtgKeys.map((k) => k.slice('scryfall:'.length)), eurUsd);
    } catch (err) {
      log(`! Scryfall: ${err.message}`);
    }
    for (const key of mtgKeys) {
      const v = got[key.slice('scryfall:'.length)];
      if (v) {
        cards[key] = { updated: todayISO(), variants: v };
        ok++;
      } else {
        failed++;
        log(`! ${key}: no prices listed`);
        if (prev.cards?.[key]) cards[key] = { ...prev.cards[key], stale: true };
      }
    }
  }
  await pool(keys, concurrency, async (key) => {
    const [source, ...rest] = key.split(':');
    const id = rest.join(':');
    try {
      const card = await getCard(source, id, { apiKey });
      if (!card?.variants.length) throw new Error('no prices listed');
      cards[key] = {
        updated: todayISO(),
        variants: Object.fromEntries(card.variants.map((v) => [v.key, toUSD(v.price, v.currency, eurUsd)])),
      };
      ok++;
    } catch (err) {
      failed++;
      log(`! ${key}: ${err.message}`);
      if (prev.cards?.[key]) cards[key] = { ...prev.cards[key], stale: true };
    }
  });
  return { updatedAt: new Date().toISOString(), eurUsd, cards, stats: { ok, failed } };
}

/** Adds (or replaces) the snapshot for `date`, keeping the list sorted. */
export function appendSnapshot(history, summary, date = todayISO()) {
  const snapshots = (history?.snapshots || []).filter((s) => s.date !== date);
  snapshots.push({ date, total: summary.total, byType: summary.byType, groups: summary.groups, items: summary.items });
  snapshots.sort((a, b) => a.date.localeCompare(b.date));
  return { version: 1, snapshots };
}
