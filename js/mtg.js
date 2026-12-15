// Magic: The Gathering cards, from Scryfall (https://scryfall.com/docs/api): free, no key,
// with images and daily TCGplayer / Cardmarket prices.
//
// The Magic side of the app is kept apart from the Pokémon side on purpose: Magic items and
// collections carry `game: 'mtg'`, their cards come only from this file, and the scanner in
// Magic mode only ever compares against Scryfall pictures (and in Pokémon mode only against
// TCGdex ones). Nothing here is used while the app is on Pokémon.
//
// Like pricing.js this file has no DOM dependencies: the daily price job (Node) uses it too.

import { toUSD, getEurUsd, nameScore } from './pricing.js';

const API = 'https://api.scryfall.com';
// Scryfall asks every client for an Accept header, and scripts for a User-Agent naming them.
// (Browsers send their own User-Agent and don't let pages change it.)
const HEADERS = typeof window === 'undefined'
  ? { Accept: 'application/json', 'User-Agent': 'MasterSetter/1.0 (card collection app)' }
  : { Accept: 'application/json' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Scryfall's limit is about 10 requests a second: space every call 100 ms apart.
let nextSlot = 0;
async function slot() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + 100;
  if (at > now) await sleep(at - now);
}

async function api(path, { body, retries = 2 } = {}) {
  for (let attempt = 0; ; attempt++) {
    await slot();
    try {
      const res = await fetch(path.startsWith('http') ? path : API + path, {
        method: body ? 'POST' : 'GET',
        headers: body ? { ...HEADERS, 'Content-Type': 'application/json' } : HEADERS,
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 404) return null; // also "no cards matched" for searches
      if (!res.ok) throw new Error(`Scryfall ${res.status}`);
      return await res.json();
    } catch (e) {
      if (attempt >= retries) throw e;
      await sleep(800 * (attempt + 1));
    }
  }
}

/** Every page of a search, up to `max` cards. */
async function searchAll(query, { max = 1000, order = 'released', dir = 'auto' } = {}) {
  const out = [];
  let url = `/cards/search?q=${encodeURIComponent(query)}&unique=prints&order=${order}&dir=${dir}`;
  while (url && out.length < max) {
    const page = await api(url);
    if (!page) break;
    out.push(...(page.data || []));
    url = page.has_more ? page.next_page : null;
  }
  return out.slice(0, max);
}

// ---------------------------------------------------------------- cards

/** A card image of one size (small 146x204, normal 488x680, large 672x936). Double-faced: the front. */
export const imageOf = (c, size = 'small') => c?.image_uris?.[size] || c?.card_faces?.[0]?.image_uris?.[size] || null;
/** The big version of a stored small Scryfall image. */
export const largeImage = (url) => String(url || '').replace('/small/', '/large/');

// Borderless, showcase, extended-art and other alternate versions, and promos. A master set
// can count them or not.
export function isSpecial(c) {
  const fx = c.frame_effects || [];
  return (
    c.border_color === 'borderless' ||
    fx.includes('showcase') ||
    fx.includes('extendedart') ||
    !!c.promo ||
    !!c.variation ||
    /[^0-9]/.test(c.collector_number || '')
  );
}

export const MTG_FINISHES = ['nonfoil', 'foil', 'etched'];
const PRICE_FIELDS = { nonfoil: ['usd', 'eur'], foil: ['usd_foil', 'eur_foil'], etched: ['usd_etched', null] };
export const MTG_FINISH_LABELS = { nonfoil: 'Non-foil', foil: 'Foil', etched: 'Etched foil' };

/** Prices of each finish the card was printed in: [{ key, label, price, currency }]. */
export function mtgVariants(c) {
  const out = [];
  for (const f of MTG_FINISHES) {
    if (!(c.finishes || []).includes(f)) continue;
    const [usd, eur] = PRICE_FIELDS[f];
    const u = Number(c.prices?.[usd]);
    const e = eur ? Number(c.prices?.[eur]) : 0;
    if (u > 0) out.push({ key: f, label: MTG_FINISH_LABELS[f], price: u, currency: 'USD' });
    else if (e > 0) out.push({ key: f, label: `${MTG_FINISH_LABELS[f]} (Cardmarket)`, price: e, currency: 'EUR' });
  }
  return out;
}

/** The short form the search lists and the scanner use. */
export function brief(c) {
  return {
    source: 'scryfall',
    game: 'mtg',
    id: c.id,
    name: c.name,
    number: c.collector_number,
    setId: c.set,
    setName: c.set_name,
    image: imageOf(c),
    rarity: c.rarity,
    finishes: c.finishes || ['nonfoil'],
    special: isSpecial(c),
  };
}

/** Full card with its price variants, in the shape pricing.getCard returns. */
export async function getMtgCard(id) {
  const c = await api(`/cards/${encodeURIComponent(id)}`);
  if (!c) return null;
  return {
    source: 'scryfall', id: c.id, name: c.name, number: c.collector_number, setId: c.set, setName: c.set_name,
    image: imageOf(c), imageLarge: imageOf(c, 'large'), variants: mtgVariants(c), updated: null,
  };
}

/**
 * Today's prices of many cards at once (75 per request, Scryfall's maximum), in USD.
 * Returns { id: { variantKey: usd } }; cards Scryfall no longer knows are left out.
 */
export async function priceMtgCards(ids, eurUsd) {
  const out = {};
  for (let i = 0; i < ids.length; i += 75) {
    const res = await api('/cards/collection', { body: { identifiers: ids.slice(i, i + 75).map((id) => ({ id })) } });
    for (const c of res?.data || []) {
      const v = mtgVariants(c);
      if (v.length) out[c.id] = Object.fromEntries(v.map((x) => [x.key, toUSD(x.price, x.currency, eurUsd)]));
    }
  }
  return out;
}

/** "MKM 123", "mkm/123", "MKM-0123" -> { set: 'mkm', number: '123' }. */
export function parseSetNumber(text) {
  const m = String(text || '').trim().match(/^([A-Za-z0-9]{2,6})[\s\-/#:]+0*(\d{1,4}[A-Za-z★]?)$/);
  return m ? { set: m[1].toLowerCase(), number: m[2].toLowerCase() } : null;
}

/** OCR misreads set codes: O for 0, I for 1, and the other way round. A few spellings to try. */
function setSpellings(set) {
  const s = set.toLowerCase();
  return [...new Set([s, s.replace(/0/g, 'o'), s.replace(/o/g, '0'), s.replace(/1/g, 'i'), s.replace(/i/g, '1'), s.replace(/5/g, 's')])];
}

/**
 * Candidate cards for a name and/or set code + collector number (typed, or read by OCR).
 *  - set + number names one exact printing: it comes first (flag `exact`).
 *  - a name gives every printing of every card whose name contains it; with `fuzzy` (OCR
 *    text with typos) Scryfall's fuzzy lookup finds the intended name first.
 */
export async function findMtgCandidates({ name = '', set = '', number = '' } = {}, { limit = 60, fuzzy = false } = {}) {
  const found = new Map();
  if (set && number) {
    for (const s of setSpellings(set)) {
      const c = await api(`/cards/${encodeURIComponent(s)}/${encodeURIComponent(number)}`).catch(() => null);
      if (c?.id) {
        found.set(c.id, { ...brief(c), exact: true });
        break;
      }
    }
  }
  let q = name.trim();
  if (q.length >= 3) {
    let list = [];
    if (fuzzy) {
      // OCR text often has a stray word at either end ("lobblefiend FEAR"): try without it too.
      const words = q.split(' ');
      const tries = [q, words.slice(0, -1).join(' '), words.slice(1).join(' ')].filter((t, i, a) => t.length >= 4 && a.indexOf(t) === i);
      for (const t of tries) {
        const named = await api(`/cards/named?fuzzy=${encodeURIComponent(t)}`).catch(() => null);
        if (!named?.name) continue;
        q = named.name;
        list = await searchAll(`!"${q.replace(/"/g, '')}"`, { max: limit }).catch(() => []);
        break;
      }
    }
    if (!list.length) list = await searchAll(q.replace(/"/g, ''), { max: limit, dir: 'desc' }).catch(() => []);
    for (const c of list) if (!found.has(c.id)) found.set(c.id, brief(c));
  }
  const results = [...found.values()];
  const score = (r) => (r.exact ? 2 : 0) + (q ? nameScore(q, r.name) : 0);
  results.sort((a, b) => score(b) - score(a));
  return results.slice(0, limit);
}

// ---------------------------------------------------------------- sets

// Sets made only of tokens, art cards, online-only cards and the like are left out.
const SKIP_TYPES = new Set(['token', 'memorabilia', 'minigame', 'alchemy', 'vanguard', 'treasure_chest']);

let setsPromise = null;
/** Paper Magic sets, oldest first: { id, name, logoUrl, cardCount: { total, official }, releaseDate, type }. */
export function getMtgSets() {
  if (!setsPromise) {
    setsPromise = api('/sets')
      .then((r) =>
        (r?.data || [])
          .filter((s) => !s.digital && !SKIP_TYPES.has(s.set_type) && s.card_count > 0)
          .map((s) => ({
            id: s.code,
            name: s.name,
            logoUrl: s.icon_svg_uri || null,
            cardCount: { total: s.card_count, official: s.printed_size || s.card_count },
            releaseDate: s.released_at || null,
            type: s.set_type,
          }))
          .reverse(),
      )
      .catch((e) => {
        setsPromise = null;
        throw e;
      });
  }
  return setsPromise;
}

const WEEK = 7 * 864e5;
const lsGet = (k) => {
  try {
    return JSON.parse(localStorage.getItem(k) || 'null');
  } catch {
    return null;
  }
};
const lsSet = (k, v) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    try {
      Object.keys(localStorage).filter((x) => /^mtgchk\d:/.test(x)).forEach((x) => localStorage.removeItem(x));
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  }
};

const memo = new Map();

/**
 * A set with every card in it, prices included (one search does it all, a few requests).
 * Same shape as sets.getChecklist: { set: { id, name, logo, cards }, cards: [{ id, localId,
 * name, image, rarity, finishes, special, prices: { finish: { key, usd } } }] }.
 * Kept on the phone for a week, like the Pokémon checklists.
 */
export function getMtgChecklist(code) {
  if (memo.has(code)) return memo.get(code);
  const p = (async () => {
    const key = `mtgchk2:${code}`;
    const cached = lsGet(key);
    if (cached && Date.now() - cached.at < WEEK) return cached.data;
    const [sets, list, eurUsd] = await Promise.all([getMtgSets().catch(() => []), searchAll(`e:${code}`, { max: 3000, order: 'set', dir: 'asc' }), getEurUsd()]);
    if (!list.length) throw new Error('Set not found');
    const info = sets.find((s) => s.id === code);
    const cards = list.map((c) => {
      const b = brief(c);
      const prices = {};
      for (const v of mtgVariants(c)) prices[v.key] = { key: v.key, usd: toUSD(v.price, v.currency, eurUsd) };
      return { id: b.id, localId: b.number, name: b.name, image: b.image, rarity: b.rarity, finishes: b.finishes, special: b.special, prices };
    });
    const set = {
      id: code,
      name: info?.name || list[0].set_name,
      logo: info?.logoUrl || null,
      official: info?.cardCount.official || cards.length,
      total: cards.length,
      releaseDate: info?.releaseDate || null,
      cards: cards.map(({ id, localId, name, image, special }) => ({ id, localId, name, image, special })),
    };
    const data = { set, cards };
    lsSet(key, { at: Date.now(), data });
    return data;
  })();
  memo.set(code, p);
  p.catch(() => memo.delete(code));
  return p;
}

/** Which finishes of a card count toward a Magic master set, given the collection's options. */
export function wantedMtgFinishes(card, col) {
  if (card.special && col.includeSpecial === false) return [];
  let f = card.finishes.filter((x) => x === 'nonfoil' || col.includeFoil !== false);
  if (!f.length) f = card.finishes.slice(0, 1); // a foil-only card still counts once
  return f.length ? f : ['nonfoil'];
}

export const MTG_PRODUCT_TYPES = ['Play Booster Box', 'Collector Booster Box', 'Set Booster Box', 'Draft Booster Box', 'Bundle', 'Commander Deck', 'Booster Pack', 'Collector Booster Pack', 'Prerelease Kit', 'Secret Lair', 'Starter Kit', 'Other'];
