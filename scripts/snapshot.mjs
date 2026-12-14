// Daily price snapshot, run by .github/workflows/price-snapshot.yml (Node 20+, no npm deps).
//
//   1. read  data/collection.json  (written by the app)
//   2. fetch today's price for every raw card (js/pricing.js - the same code the app runs)
//   3. write data/prices.json      (latest prices; the app values cards from this)
//   4. write data/history.json     (append today's totals, per type and per item)
//
// The workflow then commits those two files. This script never touches collection.json,
// so it can't conflict with a card you add from your phone at the same moment.
//
// Run locally:  node scripts/snapshot.mjs

import { readFile, writeFile } from 'node:fs/promises';
import { refreshPrices, summarize, appendSnapshot, todayISO } from '../js/pricing.js';

const DIR = process.env.DATA_DIR || 'data';
const readJSON = async (file, fallback) => {
  try {
    return JSON.parse(await readFile(`${DIR}/${file}`, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
};
const writeJSON = (file, value) => writeFile(`${DIR}/${file}`, JSON.stringify(value, null, 1) + '\n');

const collection = await readJSON('collection.json', { items: [] });
const prevPrices = await readJSON('prices.json', { cards: {} });
const history = await readJSON('history.json', { snapshots: [] });
const items = collection.items || [];

console.log(`Pricing ${items.filter((i) => i.type === 'raw').length} raw cards (${items.length} items total)…`);
const prices = await refreshPrices(items, prevPrices, {
  concurrency: 4,
  log: console.warn,
  apiKey: process.env.POKEMONTCG_API_KEY || undefined,
});
console.log(`Prices: ${prices.stats.ok} updated, ${prices.stats.failed} failed (kept previous value). EUR/USD ${prices.eurUsd}`);

// If every lookup failed (API outage) don't record a misleading day; exit non-zero so the
// run shows red in the Actions tab and GitHub emails you.
const rawCount = Object.keys(prices.cards).length + prices.stats.failed;
if (prices.stats.ok === 0 && prices.stats.failed > 0 && rawCount > 0) {
  console.error('Every price lookup failed; leaving files unchanged.');
  process.exit(1);
}

const summary = summarize(items, prices, collection.collections || []);
await writeJSON('prices.json', prices);
if (items.length) {
  await writeJSON('history.json', appendSnapshot(history, summary, todayISO()));
  console.log(`Snapshot ${todayISO()}: total $${summary.total.toFixed(2)}`, summary.byType);
} else {
  // A $0 day before the first card would make every chart start with a fake jump.
  console.log('Collection is empty: no snapshot recorded.');
}

// Keep the OCR name dictionary current so cards from newly released sets are recognised.
// Best effort: a failure here must not fail the price snapshot.
try {
  const res = await fetch('https://api.tcgdex.net/v2/en/cards');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const names = [...new Set((await res.json()).map((c) => c.name?.trim()).filter(Boolean))].sort();
  const file = 'assets/card-names.json';
  const old = await readFile(file, 'utf8').catch(() => '[]');
  if (names.length > 1000 && JSON.stringify(names) !== JSON.stringify(JSON.parse(old))) {
    await writeFile(file, JSON.stringify(names));
    console.log(`Card name dictionary updated: ${names.length} names`);
  }
} catch (e) {
  console.warn(`Card name dictionary not refreshed: ${e.message}`);
}
