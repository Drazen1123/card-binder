// Sets and master-set checklists.
//
// A master set is every card in a set in every printing it was made in: normal, holo,
// reverse holo, the Poké Ball and Master Ball patterns some sets have (Prismatic Evolutions,
// Black Bolt, White Flare), and 1st Edition for vintage sets, if you want those. TCGdex lists which
// printings exist for each card, but only on the card itself, so a checklist needs one
// request per card the first time (~200 requests, 10-20 seconds). The result is kept on the
// phone: printings never change, and prices are refreshed when the copy is a week old.

import { FINISHES, BALLS, ballVariants, finishOf, itemFinish, toUSD, getEurUsd, round2 } from './pricing.js';
import { getMtgChecklist, wantedMtgFinishes } from './mtg.js';

const TCGDEX = 'https://api.tcgdex.net/v2/en';
const WEEK = 7 * 864e5;

const getJSON = async (url) => {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${r.status} from TCGdex`);
      return await r.json();
    } catch (e) {
      if (i >= 2) throw e;
      await new Promise((res) => setTimeout(res, 600 * (i + 1)));
    }
  }
};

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
    // Storage full: drop old checklists and try once more.
    Object.keys(localStorage).filter((x) => /^chk\d:/.test(x)).forEach((x) => localStorage.removeItem(x));
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {}
  }
};

const memo = new Map();

/** A set and its card list: { id, name, logo, symbol, official, total, cards: [{ id, localId, name, image }] } */
export function getSet(setId) {
  if (memo.has(setId)) return memo.get(setId);
  const p = (async () => {
    const cached = lsGet(`set1:${setId}`);
    if (cached && Date.now() - cached.at < WEEK) return cached.set;
    const s = await getJSON(`${TCGDEX}/sets/${encodeURIComponent(setId)}`);
    if (!s) throw new Error('Set not found');
    const set = {
      id: s.id,
      name: s.name,
      logo: s.logo ? `${s.logo}.webp` : null,
      symbol: s.symbol ? `${s.symbol}.webp` : null,
      official: s.cardCount?.official || 0,
      total: s.cardCount?.total || s.cards?.length || 0,
      releaseDate: s.releaseDate || null,
      cards: (s.cards || []).map((c) => ({ id: c.id, localId: c.localId, name: c.name, image: c.image ? `${c.image}/low.webp` : null })),
    };
    lsSet(`set1:${setId}`, { at: Date.now(), set });
    return set;
  })();
  memo.set(setId, p);
  p.catch(() => memo.delete(setId));
  return p;
}

function finishPrices(pricing, eurUsd) {
  const out = {};
  for (const [key, o] of Object.entries(pricing?.tcgplayer || {})) {
    if (!o || typeof o !== 'object') continue;
    const price = o.marketPrice ?? o.midPrice;
    if (price > 0) {
      const f = finishOf(key);
      out[f] ??= { key, usd: round2(price) };
    }
  }
  const cm = pricing?.cardmarket;
  if (cm) {
    const normal = cm.trend || cm.avg;
    const holo = cm['trend-holo'] || cm['avg-holo'];
    if (!out.normal && normal) out.normal = { key: 'cm-normal', usd: toUSD(normal, 'EUR', eurUsd) };
    if (!out.holo && holo) out.holo = { key: 'cm-holo', usd: toUSD(holo, 'EUR', eurUsd) };
    if (!out.reverse && holo) out.reverse = { key: 'cm-holo', usd: toUSD(holo, 'EUR', eurUsd) };
  }
  return out;
}

/**
 * Checklist of a set: every card with the printings it exists in and a price for each.
 * { set, cards: [{ id, localId, name, image, finishes: ['normal','reverse'], prices: { normal: {key, usd} } }] }
 */
// chk3: checklists made before the ball patterns were known are fetched again
const CHK = 'chk3:';
for (const k of Object.keys(localStorage)) if (/^chk[12]:/.test(k)) localStorage.removeItem(k);

export async function getChecklist(setId, onProgress = () => {}) {
  const set = await getSet(setId);
  const cached = lsGet(CHK + setId);
  if (cached && Date.now() - cached.at < WEEK && cached.cards.length === set.cards.length) return { set, cards: cached.cards };
  const eurUsd = await getEurUsd();
  const old = new Map((cached?.cards || []).map((c) => [c.id, c]));
  const cards = new Array(set.cards.length);
  let i = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (i < set.cards.length) {
        const idx = i++;
        const brief = set.cards[idx];
        let c = null;
        try {
          c = await getJSON(`${TCGDEX}/cards/${encodeURIComponent(brief.id)}`);
        } catch {}
        const v = c?.variants || {};
        const balls = ballVariants(c);
        let finishes = FINISHES.filter((f) => v[f] || balls.some((b) => b.finish === f));
        if (!finishes.length) finishes = old.get(brief.id)?.finishes || ['normal'];
        const prices = c ? finishPrices(c.pricing, eurUsd) : old.get(brief.id)?.prices || {};
        for (const b of balls) if (b.price > 0) prices[b.finish] = { key: b.key, usd: toUSD(b.price, b.currency, eurUsd) };
        // TCGdex sometimes flags a common as normal AND holo (a holo exists only in some promo
        // product). When TCGplayer sells just one of the two, trust that.
        const tp = c?.pricing?.tcgplayer;
        if (tp && finishes.includes('normal') && finishes.includes('holo')) {
          const sold = new Set(Object.entries(tp).filter(([, o]) => o && typeof o === 'object').map(([k]) => finishOf(k)));
          const keep = ['normal', 'holo'].filter((f) => sold.has(f));
          if (keep.length) finishes = finishes.filter((f) => !['normal', 'holo'].includes(f) || keep.includes(f));
        }
        cards[idx] = { ...brief, rarity: c?.rarity || old.get(brief.id)?.rarity || '', finishes, prices };
        onProgress(++done, set.cards.length);
      }
    }),
  );
  lsSet(CHK + setId, { at: Date.now(), cards });
  return { set, cards };
}

/** The checklist of a master-set collection, Pokémon (TCGdex) or Magic (Scryfall). */
export const checklistFor = (col, onProgress) => (col.game === 'mtg' ? getMtgChecklist(col.setId) : getChecklist(col.setId, onProgress));
/** A set's card list, for the scanner. */
export const setFor = async (game, setId) => (game === 'mtg' ? (await getMtgChecklist(setId)).set : getSet(setId));

/** Which printings count toward this master set, given the collection's options. */
export function wantedFinishes(card, col) {
  if (col.game === 'mtg') return wantedMtgFinishes(card, col);
  let f = card.finishes.filter((x) =>
    x === 'reverse' ? col.includeReverse !== false : x === 'firstEdition' ? !!col.includeFirstEdition : BALLS[x] ? col.includeBalls !== false : true,
  );
  // Vintage holos are listed as "holo" + "1st edition"; when 1st editions are excluded the
  // holo (unlimited) printing is still wanted.
  if (!f.length) f = card.finishes.filter((x) => x !== 'firstEdition').slice(0, 1);
  if (!f.length) f = ['normal'];
  return f;
}

/**
 * Progress of a master-set collection.
 * Returns per-card rows { card, wanted, owned: {finish: count}, missing: [finish] } and totals.
 */
export function progress(checklist, col, items) {
  const mine = items.filter((i) => i.type === 'raw' && i.collectionId === col.id);
  const ownedBy = new Map();
  for (const it of mine) {
    const m = ownedBy.get(it.cardId) || {};
    const f = itemFinish(it);
    m[f] = (m[f] || 0) + (Number(it.qty) || 1);
    ownedBy.set(it.cardId, m);
  }
  let have = 0;
  let need = 0;
  let toComplete = 0;
  const rows = checklist.cards.map((card) => {
    const wanted = wantedFinishes(card, col);
    const owned = ownedBy.get(card.id) || {};
    const missing = wanted.filter((f) => !owned[f]);
    need += wanted.length;
    have += wanted.length - missing.length;
    for (const f of missing) toComplete += card.prices[f]?.usd || 0;
    return { card, wanted, owned, missing };
  }).filter((r) => r.wanted.length); // a Magic set can leave out its special versions
  const setIds = new Set(checklist.cards.map((c) => c.id));
  const outside = mine.filter((i) => !setIds.has(i.cardId));
  return { rows, have, need, pct: need ? have / need : 0, toComplete: round2(toComplete), outside };
}

// ---------------------------------------------------------------- recently scanned sets

// Kept per game, so the Pokémon scanner never loads Magic sets and the other way round.
const RECENT_KEY = 'binder.recentSets';
const recentKey = (game) => (game === 'mtg' ? `${RECENT_KEY}.mtg` : RECENT_KEY);
export const recentSets = (game) => lsGet(recentKey(game)) || [];
export function rememberSet(setId, game) {
  if (!setId) return;
  const list = [setId, ...recentSets(game).filter((s) => s !== setId)].slice(0, 3);
  lsSet(recentKey(game), list);
}
