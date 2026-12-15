// App state: who is signed in, their cards, prices and value history, and how to save.
//
// Everything is kept in a Supabase project (see js/config.js and supabase/schema.sql):
//   items, collections  - your cards and sub-collections, one row each.  Written by the app.
//   snapshots           - one value snapshot per day, for the charts.   Written by the daily job.
//   prices              - latest price of every card anyone owns.      Written by the daily job.
//   photos (storage)    - <your user id>/photos/<item id>.jpg.          Written by the app.
// The database only ever hands you your own rows, so friends can share one app and one
// project without seeing each other's collections.
//
// The rest of the app sees the same shapes as before: state.collection = { items, collections },
// state.prices = { cards, updatedAt }, state.history = { snapshots }.

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { summarize, mainOf, todayISO, cardKey, refreshPrices, UNSORTED } from './pricing.js';
import { game, gameOf, chosen, setGame } from './game.js';

const CACHE_KEY = 'binder.cache2';
const PHOTO_CACHE = 'binder-photos-v2';
const BUCKET = 'photos';

export const configured = !!(SUPABASE_URL && SUPABASE_KEY);
export const sb = configured ? createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true } }) : null;

const empty = () => ({
  collection: { version: 2, items: [], collections: [] },
  prices: { cards: {} },
  history: { version: 1, snapshots: [] },
});

export const state = {
  ...empty(),
  user: null, // { id, email, username }
  loaded: false,
  origin: 'none', // 'db' | 'cache' | 'signed-out' | 'not-configured'
  error: null,
};

const listeners = new Set();
export const onChange = (fn) => listeners.add(fn);
const emit = () => listeners.forEach((fn) => fn());

export const signedIn = () => !!state.user;
export const canSave = () => signedIn();

const uidOrThrow = () => {
  if (!state.user) throw new Error('Sign in to save changes.');
  return state.user.id;
};
const check = ({ data, error }) => {
  if (error) throw new Error(error.message || String(error));
  return data;
};

// ---------------------------------------------------------------- accounts

export const USERNAME_RULE = /^[A-Za-z0-9_.-]{3,24}$/;

const friendly = (msg = '') =>
  /invalid login/i.test(msg) ? 'Wrong email or password.'
  : /already registered|already exists/i.test(msg) ? 'There is already an account with that email. Sign in instead.'
  : /password should be|weak/i.test(msg) ? 'Pick a longer password (at least 8 characters).'
  : /rate limit/i.test(msg) ? 'Too many tries. Wait a minute and try again.'
  : msg;

export async function signUp({ username, email, password }) {
  if (!USERNAME_RULE.test(username)) throw new Error('Usernames are 3–24 letters, numbers, dots, dashes or underscores.');
  if (password.length < 8) throw new Error(friendly('Password should be at least 8'));
  const free = check(await sb.rpc('username_available', { name: username }));
  if (!free) throw new Error('That username is taken. Try another.');
  const { data, error } = await sb.auth.signUp({ email, password, options: { data: { username } } });
  if (error) throw new Error(friendly(error.message));
  if (!data.session) throw new Error('Account made. Confirm it from the email Supabase sent, then sign in.');
  await load();
}

export async function signIn({ email, password }) {
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error(friendly(error.message));
  await load();
}

export async function signOut() {
  await sb.auth.signOut();
  localStorage.removeItem(CACHE_KEY);
  await clearLocalData();
  Object.assign(state, empty(), { user: null, origin: 'signed-out' });
  emit();
}

export async function changePassword(password) {
  if (password.length < 8) throw new Error(friendly('Password should be at least 8'));
  const { error } = await sb.auth.updateUser({ password });
  if (error) throw new Error(friendly(error.message));
}

// Sign-in in another tab, a token refresh that failed, etc.
sb?.auth.onAuthStateChange((event, session) => {
  if (event === 'SIGNED_OUT' && state.user) {
    Object.assign(state, empty(), { user: null, origin: 'signed-out' });
    emit();
  } else if (event === 'SIGNED_IN' && session?.user && state.loaded && state.user?.id !== session.user.id) {
    setTimeout(load); // never call the client from inside its own callback
  }
});

// ---------------------------------------------------------------- loading

/** Every row of a query, past the 1000-row page the API returns at most. */
async function selectAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const rows = check(await build().range(from, from + 999));
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

async function loadPrices(items) {
  const keys = [...new Set(items.filter((i) => i.type === 'raw' && i.cardId).map(cardKey))];
  const cards = {};
  await Promise.all(
    chunks(keys, 100).map(async (part) => {
      for (const r of check(await sb.from('prices').select('card_key, data').in('card_key', part))) cards[r.card_key] = r.data;
    }),
  );
  const meta = check(await sb.from('meta').select('data').eq('key', 'prices').maybeSingle());
  return { ...(meta?.data || {}), cards };
}

const cacheKey = () => `${CACHE_KEY}:${state.user?.id}`;
const saveCache = () => {
  try {
    localStorage.setItem(cacheKey(), JSON.stringify({ collection: state.collection, prices: state.prices, history: state.history }));
  } catch {}
};

/** Who is signed in, then all of their data. Falls back to the last copy on this phone when offline. */
export async function load() {
  if (!configured) {
    Object.assign(state, { loaded: true, origin: 'not-configured' });
    return emit();
  }
  try {
    const { data } = await sb.auth.getSession();
    const u = data.session?.user;
    if (!u) {
      Object.assign(state, empty(), { user: null, loaded: true, origin: 'signed-out', error: null });
      return emit();
    }
    state.user = { id: u.id, email: u.email, username: state.user?.id === u.id ? state.user.username : u.user_metadata?.username || '' };
    const [itemRows, colRows, snapRows, profile] = await Promise.all([
      selectAll(() => sb.from('items').select('data').order('id')),
      selectAll(() => sb.from('collections').select('data').order('id')),
      selectAll(() => sb.from('snapshots').select('date, data').order('date')),
      sb.from('profiles').select('username').eq('user_id', u.id).maybeSingle().then(check),
    ]);
    if (profile?.username) state.user.username = profile.username;
    const items = itemRows.map((r) => r.data);
    state.collection = { version: 2, items, collections: colRows.map((r) => r.data) };
    state.history = { version: 1, snapshots: snapRows.map((r) => ({ ...r.data, date: r.date })) };
    state.prices = await loadPrices(items);
    // Someone who only has Magic cards starts on the Magic side.
    if (!chosen() && items.length && items.every((i) => gameOf(i) === 'mtg')) setGame('mtg');
    Object.assign(state, { origin: 'db', error: null });
    saveCache();
  } catch (err) {
    const cached = state.user && localStorage.getItem(cacheKey());
    if (cached) Object.assign(state, JSON.parse(cached), { origin: 'cache' });
    state.error = err.message;
  }
  state.loaded = true;
  emit();
}

// ---------------------------------------------------------------- derived values

// Pokémon and Magic are two separate portfolios: items() and collections() are those of the
// game switched on (game.js). allItems() / allCollections() are both, for saving.
export const allItems = () => state.collection.items;
export const allCollections = () => state.collection.collections;
export const items = () => allItems().filter((i) => gameOf(i) === game());
export const findItem = (id) => allItems().find((i) => i.id === id);
export const collections = () => allCollections().filter((c) => gameOf(c) === game());
export const findCollection = (id) => allCollections().find((c) => c.id === id);
/** Items of one sub-collection; UNSORTED for the ones in none. */
export const itemsIn = (colId) =>
  items().filter((i) => (colId === UNSORTED ? !i.collectionId || !findCollection(i.collectionId) : i.collectionId === colId));
export const summary = () => summarize(items(), state.prices, collections());

/**
 * Daily history plus a live point for today computed from current data, so a brand-new
 * collection has a chart before the first nightly snapshot, and edits show up right away.
 * With a group id: that sub-collection's own value over time. Without: the main portfolio,
 * re-totalled under today's "leave out of main portfolio" settings.
 */
// A day's snapshot holds the Pokémon portfolio at the top level (as it always has) and the
// Magic one under `mtg`.
const gameSnapshots = () =>
  game() === 'mtg'
    ? state.history.snapshots.filter((s) => s.mtg).map((s) => ({ date: s.date, ...s.mtg }))
    : state.history.snapshots.filter((s) => s.total != null);

export function series(groupId) {
  const live = summary();
  const snaps = gameSnapshots().filter((s) => s.date !== todayISO());
  if (items().length) snaps.push({ date: todayISO(), ...live, live: true });
  if (!groupId) return snaps.map((s) => ({ ...s, ...mainOf(s, collections(), items()) }));
  const members = itemsIn(groupId);
  return snaps
    .map((s) => {
      const g = s.groups?.[groupId];
      if (g) return { date: s.date, live: s.live, total: g.total, byType: g };
      // Older snapshot without groups: rebuild from per-item unit values.
      let total = 0;
      let seen = false;
      for (const it of members) {
        if (s.items?.[it.id] == null) continue;
        seen = true;
        total += s.items[it.id] * (Number(it.qty) || 1);
      }
      return seen ? { date: s.date, live: s.live, total: Math.round(total * 100) / 100 } : null;
    })
    .filter(Boolean);
}

// ---------------------------------------------------------------- writing

const now = () => new Date().toISOString();

async function putRows(table, list) {
  const uid = uidOrThrow();
  for (const part of chunks(list, 200)) {
    check(await sb.from(table).upsert(part.map((d) => ({ user_id: uid, id: d.id, data: d, updated_at: now() })), { onConflict: 'user_id,id' }));
  }
}

async function dropRows(table, ids) {
  const uid = uidOrThrow();
  for (const part of chunks(ids, 100)) check(await sb.from(table).delete().eq('user_id', uid).in('id', part));
}

/** Apply a change to the in-memory copy, then show it. */
function applyLocal(mutateItems = (l) => l, mutateCols = (c) => c) {
  state.collection = { ...state.collection, items: mutateItems(items()), collections: mutateCols(collections()) };
  saveCache();
  emit();
}

const storagePath = (path) => `${uidOrThrow()}/${path}`;

async function uploadPhoto(path, blob) {
  check(await sb.storage.from(BUCKET).upload(storagePath(path), blob, { contentType: 'image/jpeg', upsert: true, cacheControl: '31536000' }));
}

async function removePhotos(paths) {
  const list = paths.filter(Boolean).map(storagePath);
  if (list.length) await sb.storage.from(BUCKET).remove(list).catch(() => {}); // a leftover photo is harmless
}

export async function addItem(item, photos) {
  return addItems([{ item, photos }]);
}

/** Several items (and their photos) at once: the scanner saves in batches. */
export async function addItems(entries) {
  if (!entries.length) return;
  uidOrThrow();
  const at = now();
  for (const { item, photos } of entries) {
    item.addedAt ||= at;
    if (game() === 'mtg') item.game ||= 'mtg'; // added on the Magic side: a Magic item
    if (!photos?.full) continue;
    item.photo = `photos/${item.id}.jpg`;
    item.thumb = `photos/${item.id}.thumb.jpg`;
    rememberPhoto(item.photo, photos.full);
    rememberPhoto(item.thumb, photos.thumb);
    await Promise.all([uploadPhoto(item.photo, photos.full), uploadPhoto(item.thumb, photos.thumb)]);
  }
  const added = entries.map((e) => e.item);
  await putRows('items', added);
  const ids = new Set(added.map((i) => i.id));
  applyLocal((list) => [...list.filter((i) => !ids.has(i.id)), ...added]);
}

/** Switch between the Pokémon and Magic portfolios. */
export function switchGame(g) {
  setGame(g);
  emit();
}

/**
 * Scanner test frame: the camera picture plus what the scanner made of it, saved next to your
 * photos under debug/, so scanning problems can be looked at later.
 */
export async function saveScanReport(jpeg, info) {
  const id = now().replace(/[:.]/g, '-');
  await uploadPhoto(`debug/scan-${id}.jpg`, jpeg);
  const json = new Blob([JSON.stringify({ at: now(), ...info }, null, 1)], { type: 'application/json' });
  check(await sb.storage.from(BUCKET).upload(storagePath(`debug/scan-${id}.json`), json, { contentType: 'application/json', upsert: true }));
}

export async function moveItems(ids, collectionId) {
  const set = new Set(ids);
  const target = collectionId && collectionId !== UNSORTED ? collectionId : undefined;
  const moved = items()
    .filter((i) => set.has(i.id))
    .map((i) => {
      const { collectionId: _, ...rest } = i;
      return target ? { ...rest, collectionId: target } : rest;
    });
  await putRows('items', moved);
  const byId = new Map(moved.map((i) => [i.id, i]));
  applyLocal((list) => list.map((i) => byId.get(i.id) || i));
}

export async function updateItem(id, patch) {
  const it = findItem(id);
  if (!it) throw new Error('That card is no longer in your collection.');
  const next = { ...it, ...patch };
  await putRows('items', [next]);
  applyLocal((list) => list.map((i) => (i.id === id ? next : i)));
}

export async function deleteItem(id) {
  const it = findItem(id);
  await dropRows('items', [id]);
  await removePhotos([it?.photo, it?.thumb]);
  applyLocal((list) => list.filter((i) => i.id !== id));
}

// ---------------------------------------------------------------- sub-collections

export async function createCollection(c) {
  const col = { ...c, ...(game() === 'mtg' ? { game: 'mtg' } : {}), createdAt: now() };
  await putRows('collections', [col]);
  applyLocal(undefined, (cols) => [...cols, col]);
  return col;
}

export async function updateCollection(id, patch) {
  const next = { ...findCollection(id), ...patch };
  await putRows('collections', [next]);
  applyLocal(undefined, (cols) => cols.map((c) => (c.id === id ? next : c)));
}

/** Deletes a sub-collection. Its items either move to Unsorted or are deleted with their photos. */
export async function deleteCollection(id, { deleteItems = false } = {}) {
  const members = items().filter((i) => i.collectionId === id);
  if (deleteItems) {
    await dropRows('items', members.map((i) => i.id));
    await removePhotos(members.flatMap((i) => [i.photo, i.thumb]));
  } else if (members.length) {
    await moveItems(members.map((i) => i.id), UNSORTED);
  }
  await dropRows('collections', [id]);
  applyLocal(
    (list) => (deleteItems ? list.filter((i) => i.collectionId !== id) : list),
    (cols) => cols.filter((c) => c.id !== id),
  );
}

// ---------------------------------------------------------------- prices

/**
 * Re-price your own cards right now, on this phone. The daily job saves prices for everyone;
 * this only refreshes what you see until then.
 */
export async function refreshMyPrices() {
  const fresh = await refreshPrices(items(), state.prices, { concurrency: 6 });
  state.prices = { ...state.prices, ...fresh, cards: { ...state.prices.cards, ...fresh.cards } };
  saveCache();
  emit();
  return fresh.stats;
}

// ---------------------------------------------------------------- photos

// Photos never change once written (a new photo gets a new id), so they are fetched once
// (they're private: it takes your sign-in) and kept on the phone in Cache Storage.
const urlCache = new Map();

async function rememberPhoto(path, blob) {
  try {
    const cache = await caches.open(PHOTO_CACHE);
    await cache.put(`/__photo/${state.user?.id}/${path}`, new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } }));
  } catch {}
  urlCache.set(path, URL.createObjectURL(blob));
}

let active = 0;
const queue = [];
const throttle = (fn) =>
  new Promise((resolve, reject) => {
    const run = async () => {
      active++;
      try {
        resolve(await fn());
      } catch (e) {
        reject(e);
      } finally {
        active--;
        queue.shift()?.();
      }
    };
    active < 6 ? run() : queue.push(run);
  });

export async function photoURL(path) {
  if (!path || !state.user) return null;
  if (urlCache.has(path)) return urlCache.get(path);
  const key = `/__photo/${state.user.id}/${path}`;
  try {
    const cache = await caches.open(PHOTO_CACHE);
    let blob = await (await cache.match(key))?.blob();
    if (!blob) {
      blob = await throttle(async () => check(await sb.storage.from(BUCKET).download(storagePath(path))));
      await cache.put(key, new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } }));
    }
    const url = URL.createObjectURL(blob);
    urlCache.set(path, url);
    return url;
  } catch {
    return null;
  }
}

export async function clearLocalData() {
  for (const k of Object.keys(localStorage)) if (k.startsWith(CACHE_KEY)) localStorage.removeItem(k);
  await caches.delete(PHOTO_CACHE).catch(() => {});
  await caches.delete('binder-photos-v1').catch(() => {});
  urlCache.clear();
}

// ---------------------------------------------------------------- moving in from the old GitHub files

// Before accounts, the collection was saved as files in the app's GitHub repository
// (data/collection.json, data/history.json, data/photos/). This copies them into your
// account. Running it twice is harmless: rows and photos are overwritten, not duplicated.

export async function legacyAvailable() {
  try {
    const r = await fetch(`data/collection.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!r.ok) return 0;
    return (await r.json()).items?.length || 0;
  } catch {
    return 0;
  }
}

export async function importLegacy(onProgress = () => {}) {
  uidOrThrow();
  const get = (f, fb) => fetch(`data/${f}?t=${Date.now()}`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : fb));
  const [col, hist] = await Promise.all([get('collection.json', { items: [], collections: [] }), get('history.json', { snapshots: [] })]);
  const list = col.items || [];
  const photos = list.flatMap((i) => [i.photo, i.thumb]).filter(Boolean);
  let done = 0;
  let missing = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (photos.length) {
        const p = photos.shift();
        const r = await fetch(`data/${p}`).catch(() => null);
        if (r?.ok) await uploadPhoto(p, await r.blob());
        else missing++;
        onProgress(++done, done + photos.length);
      }
    }),
  );
  await putRows('collections', col.collections || []);
  await putRows('items', list);
  const uid = uidOrThrow();
  for (const part of chunks(hist.snapshots || [], 200)) {
    check(await sb.from('snapshots').upsert(part.map(({ date, ...data }) => ({ user_id: uid, date, data })), { onConflict: 'user_id,date' }));
  }
  await load();
  return { items: list.length, collections: (col.collections || []).length, days: (hist.snapshots || []).length, missing };
}
