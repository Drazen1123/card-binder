// Daily price snapshot, run by .github/workflows/price-snapshot.yml (Node 20+, no npm deps).
//
//   1. read every account's cards and collections from the Supabase database
//   2. fetch today's price of every raw card anyone owns, once per card
//      (js/pricing.js - the same code the app runs; Magic cards via js/mtg.js, Scryfall)
//   3. save the prices (shared by everyone) and the time of this update
//   4. record today's value snapshot for each account, for its charts
//
// It needs two repository secrets (Settings -> Secrets and variables -> Actions):
//   SUPABASE_URL         https://<project>.supabase.co
//   SUPABASE_SECRET_KEY  the project's *secret* key (sb_secret_...). It bypasses the
//                        database's security rules, so it lives only in GitHub's secrets.
//
// Run locally:  SUPABASE_URL=... SUPABASE_SECRET_KEY=... node scripts/snapshot.mjs

import { readFile, writeFile } from 'node:fs/promises';
import { refreshPrices, summarize, todayISO } from '../js/pricing.js';

const URL_ = process.env.SUPABASE_URL?.replace(/\/$/, '');
const KEY = process.env.SUPABASE_SECRET_KEY;
if (!URL_ || !KEY) {
  console.error('SUPABASE_URL and SUPABASE_SECRET_KEY must be set (repository secrets).');
  process.exit(1);
}
// New-style secret keys go in the apikey header only; old service_role JWTs also as Bearer.
const HEADERS = { apikey: KEY, 'Content-Type': 'application/json', ...(KEY.startsWith('eyJ') ? { Authorization: `Bearer ${KEY}` } : {}) };

async function rest(path, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(`${URL_}/rest/v1/${path}`, {
    method,
    headers: { ...HEADERS, ...(prefer ? { Prefer: prefer } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path.split('?')[0]}: ${res.status} ${await res.text()}`);
  return res.status === 204 || method !== 'GET' ? null : res.json();
}

async function all(table, select) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const rows = await rest(`${table}?select=${select}&order=user_id&offset=${from}&limit=1000`);
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

const upsert = async (table, rows, onConflict) => {
  for (let i = 0; i < rows.length; i += 500) {
    await rest(`${table}?on_conflict=${onConflict}`, { method: 'POST', body: rows.slice(i, i + 500), prefer: 'resolution=merge-duplicates,return=minimal' });
  }
};

// ---------------------------------------------------------------- read everyone's cards

const itemRows = await all('items', 'user_id,data');
const colRows = await all('collections', 'user_id,data');
const users = new Map(); // user id -> { items, collections }
const of = (id) => users.get(id) || users.set(id, { items: [], collections: [] }).get(id);
for (const r of itemRows) of(r.user_id).items.push(r.data);
for (const r of colRows) of(r.user_id).collections.push(r.data);
const allItems = itemRows.map((r) => r.data);

const prevRows = [];
for (let from = 0; ; from += 1000) {
  const rows = await rest(`prices?select=card_key,data&order=card_key&offset=${from}&limit=1000`);
  prevRows.push(...rows);
  if (rows.length < 1000) break;
}
const prevPrices = { cards: Object.fromEntries(prevRows.map((r) => [r.card_key, r.data])) };

// ---------------------------------------------------------------- price every card once

console.log(`Pricing ${allItems.filter((i) => i.type === 'raw').length} raw cards of ${users.size} account(s)…`);
const prices = await refreshPrices(allItems, prevPrices, {
  concurrency: 4,
  log: console.warn,
  apiKey: process.env.POKEMONTCG_API_KEY || undefined,
});
console.log(`Prices: ${prices.stats.ok} updated, ${prices.stats.failed} failed (kept previous value). EUR/USD ${prices.eurUsd}`);

// If every lookup failed (API outage) don't record a misleading day; exit non-zero so the
// run shows red in the Actions tab and GitHub emails you.
if (prices.stats.ok === 0 && prices.stats.failed > 0) {
  console.error('Every price lookup failed; nothing saved.');
  process.exit(1);
}

const now = new Date().toISOString();
await upsert('prices', Object.entries(prices.cards).map(([card_key, data]) => ({ card_key, data, updated_at: now })), 'card_key');
await upsert('meta', [{ key: 'prices', data: { updatedAt: prices.updatedAt, eurUsd: prices.eurUsd } }], 'key');

// ---------------------------------------------------------------- one snapshot per account

// Pokémon and Magic are separate portfolios: the Pokémon one is stored at the top level of the
// day's snapshot (as before Magic existed), the Magic one under `mtg`.
const date = todayISO();
const snaps = [];
const isMtg = (x) => x.game === 'mtg';
const part = (s) => ({ total: s.total, byType: s.byType, groups: s.groups, items: s.items });
for (const [user_id, u] of users) {
  // A $0 day before the first card would make every chart start with a fake jump.
  if (!u.items.length) continue;
  const data = {};
  const pokemon = u.items.filter((i) => !isMtg(i));
  const magic = u.items.filter(isMtg);
  if (pokemon.length) Object.assign(data, part(summarize(pokemon, prices, u.collections.filter((c) => !isMtg(c)))));
  if (magic.length) data.mtg = part(summarize(magic, prices, u.collections.filter(isMtg)));
  snaps.push({ user_id, date, data });
}
await upsert('snapshots', snaps, 'user_id,date');
console.log(`Snapshot ${date}: ${snaps.length} account(s) recorded.`);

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
