// App state: the three data files, where they come from, and how to save.
//
//   data/collection.json  - your items.            Written only by the app.
//   data/prices.json      - latest card prices.    Written only by the daily Action.
//   data/history.json     - one snapshot per day.  Written only by the daily Action.
//   data/photos/*.jpg     - your photos.           Written only by the app.
//
// One writer per file is the whole conflict strategy: the phone and the cron job never
// edit the same file, so neither can clobber the other.

import { GitHubRepo, blobToBase64 } from './github.js';
import { summarize, mainOf, todayISO, UNSORTED } from './pricing.js';

const SETTINGS_KEY = 'binder.settings';
const CACHE_KEY = 'binder.cache';
const PHOTO_CACHE = 'binder-photos-v1';
export const DATA_DIR = 'data';

const empty = () => ({
  collection: { version: 2, items: [], collections: [] },
  prices: { cards: {} },
  history: { version: 1, snapshots: [] },
});

export const state = {
  ...empty(),
  loaded: false,
  origin: 'none', // 'github' | 'pages' | 'cache'
  error: null,
};

const listeners = new Set();
export const onChange = (fn) => listeners.add(fn);
const emit = () => listeners.forEach((fn) => fn());

// ---------------------------------------------------------------- settings

export function getSettings() {
  try {
    return { branch: 'main', ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { branch: 'main' };
  }
}
export function saveSettings(s) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}
export function repo() {
  const s = getSettings();
  return s.owner && s.repo && s.token ? new GitHubRepo(s) : null;
}
export const canSave = () => !!repo();

// ---------------------------------------------------------------- loading

/**
 * With a token: read straight from the repo via the API (always the latest commit).
 * Without one: read the copies GitHub Pages serves next to the app (read-only, can lag a
 * few minutes behind). Either way, keep a copy in localStorage so the app opens offline.
 */
export async function load() {
  const gh = repo();
  try {
    let data;
    if (gh) {
      const [collection, prices, history] = await Promise.all([
        gh.readJSON(`${DATA_DIR}/collection.json`, empty().collection),
        gh.readJSON(`${DATA_DIR}/prices.json`, empty().prices),
        gh.readJSON(`${DATA_DIR}/history.json`, empty().history),
      ]);
      data = { collection, prices, history };
      state.origin = 'github';
    } else {
      const get = (f, fb) =>
        fetch(`${DATA_DIR}/${f}?t=${Date.now()}`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : fb)).catch(() => fb);
      const e = empty();
      const [collection, prices, history] = await Promise.all([
        get('collection.json', e.collection),
        get('prices.json', e.prices),
        get('history.json', e.history),
      ]);
      data = { collection, prices, history };
      state.origin = 'pages';
    }
    Object.assign(state, normalize(data), { error: null });
    localStorage.setItem(CACHE_KEY, JSON.stringify(data));
  } catch (err) {
    const cached = localStorage.getItem(CACHE_KEY);
    if (cached) Object.assign(state, normalize(JSON.parse(cached)), { origin: 'cache' });
    state.error = err.message;
  }
  state.loaded = true;
  emit();
}

function normalize(d) {
  const e = empty();
  return {
    collection: { ...e.collection, ...(d.collection || {}), items: d.collection?.items || [], collections: d.collection?.collections || [] },
    prices: { ...e.prices, ...(d.prices || {}), cards: d.prices?.cards || {} },
    history: { ...e.history, ...(d.history || {}), snapshots: d.history?.snapshots || [] },
  };
}

// ---------------------------------------------------------------- derived values

export const items = () => state.collection.items;
export const findItem = (id) => items().find((i) => i.id === id);
export const collections = () => state.collection.collections;
export const findCollection = (id) => collections().find((c) => c.id === id);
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
export function series(groupId) {
  const live = summary();
  const snaps = state.history.snapshots.filter((s) => s.date !== todayISO());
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

function requireRepo() {
  const gh = repo();
  if (!gh) throw new Error('Connect your GitHub repository in Settings to save changes.');
  return gh;
}

/**
 * Every change is a function of the *latest* collection.json, re-applied if the price job
 * (or another phone) committed in between, so nothing is lost to a race.
 * mutateItems(items) -> items, mutateCols(collections) -> collections.
 */
async function commitCollection(message, mutateItems, extraFiles = [], mutateCols = (c) => c) {
  const gh = requireRepo();
  const { value } = await gh.commitJSON({
    path: `${DATA_DIR}/collection.json`,
    fallback: empty().collection,
    extraFiles,
    message,
    mutate: (col) => ({ ...col, version: 2, items: mutateItems(col.items || []), collections: mutateCols(col.collections || []) }),
  });
  state.collection = value;
  localStorage.setItem(CACHE_KEY, JSON.stringify({ collection: value, prices: state.prices, history: state.history }));
  emit();
}

async function photoFiles(item, photos) {
  if (!photos?.full) return [];
  item.photo = `photos/${item.id}.jpg`;
  item.thumb = `photos/${item.id}.thumb.jpg`;
  rememberPhoto(item.photo, photos.full);
  rememberPhoto(item.thumb, photos.thumb);
  return [
    { path: `${DATA_DIR}/${item.photo}`, base64: await blobToBase64(photos.full) },
    { path: `${DATA_DIR}/${item.thumb}`, base64: await blobToBase64(photos.thumb) },
  ];
}

export async function addItem(item, photos) {
  return addItems([{ item, photos }]);
}

/** Several items (and their photos) in one commit: the scanner saves in batches. */
export async function addItems(entries) {
  if (!entries.length) return;
  const files = [];
  const now = new Date().toISOString();
  for (const { item, photos } of entries) {
    item.addedAt ||= now;
    files.push(...(await photoFiles(item, photos)));
  }
  const added = entries.map((e) => e.item);
  const ids = new Set(added.map((i) => i.id));
  const msg = added.length === 1 ? `Add ${added[0].type}: ${added[0].name}` : `Add ${added.length} cards: ${added.map((i) => i.name).slice(0, 5).join(', ')}${added.length > 5 ? '…' : ''}`;
  await commitCollection(msg, (list) => [...list.filter((i) => !ids.has(i.id)), ...added], files);
}

/**
 * Scanner test frame: the camera picture plus what the scanner made of it, saved to debug/
 * (one commit), so scanning problems can be reproduced on a computer. Keeps the last 30.
 */
export async function saveScanReport(jpeg, info) {
  const gh = requireRepo();
  const id = new Date().toISOString().replace(/[:.]/g, '-');
  const path = `debug/scan-${id}.jpg`;
  await gh.commitJSON({
    path: 'debug/scans.json',
    fallback: [],
    message: 'Scanner test frame',
    extraFiles: [{ path, base64: await blobToBase64(jpeg) }],
    mutate: (list) => [...(Array.isArray(list) ? list : []), { at: new Date().toISOString(), image: path, ...info }].slice(-30),
  });
}

export async function moveItems(ids, collectionId) {
  const set = new Set(ids);
  const target = collectionId && collectionId !== UNSORTED ? collectionId : undefined;
  await commitCollection(`Move ${ids.length} item${ids.length === 1 ? '' : 's'}`, (list) =>
    list.map((i) => {
      if (!set.has(i.id)) return i;
      const { collectionId: _, ...rest } = i;
      return target ? { ...rest, collectionId: target } : rest;
    }),
  );
}

// ---------------------------------------------------------------- sub-collections

export async function createCollection(c) {
  const col = { ...c, createdAt: new Date().toISOString() };
  await commitCollection(`New collection: ${c.name}`, (l) => l, [], (cols) => [...cols, col]);
  return col;
}

export async function updateCollection(id, patch) {
  await commitCollection(`Update collection: ${findCollection(id)?.name || id}`, (l) => l, [], (cols) =>
    cols.map((c) => (c.id === id ? { ...c, ...patch } : c)),
  );
}

/** Deletes a sub-collection. Its items either move to Unsorted or are deleted with their photos. */
export async function deleteCollection(id, { deleteItems = false } = {}) {
  const members = items().filter((i) => i.collectionId === id);
  const files = deleteItems
    ? members.flatMap((it) => [it.photo, it.thumb]).filter(Boolean).map((p) => ({ path: `${DATA_DIR}/${p}`, delete: true }))
    : [];
  await commitCollection(
    `Delete collection: ${findCollection(id)?.name || id}`,
    (list) =>
      deleteItems
        ? list.filter((i) => i.collectionId !== id)
        : list.map((i) => {
            if (i.collectionId !== id) return i;
            const { collectionId: _, ...rest } = i;
            return rest;
          }),
    files,
    (cols) => cols.filter((c) => c.id !== id),
  );
}

export async function updateItem(id, patch) {
  const name = findItem(id)?.name || id;
  await commitCollection(`Update ${name}`, (list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));
}

export async function deleteItem(id) {
  const it = findItem(id);
  const files = [it?.photo, it?.thumb].filter(Boolean).map((p) => ({ path: `${DATA_DIR}/${p}`, delete: true }));
  await commitCollection(`Remove ${it?.name || id}`, (list) => list.filter((i) => i.id !== id), files);
}

// ---------------------------------------------------------------- photos

// Photos never change once written (a new photo gets a new id), so they can be cached
// forever. With a private data repo they can't be plain <img src> URLs - they need the
// token - so we fetch them once through the API and keep the bytes in Cache Storage.
const urlCache = new Map();

async function rememberPhoto(path, blob) {
  try {
    const cache = await caches.open(PHOTO_CACHE);
    await cache.put(`/__photo/${path}`, new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } }));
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
  if (!path) return null;
  if (urlCache.has(path)) return urlCache.get(path);
  const gh = repo();
  if (!gh) return `${DATA_DIR}/${path}`; // public Pages copy
  const key = `/__photo/${path}`;
  try {
    const cache = await caches.open(PHOTO_CACHE);
    let res = await cache.match(key);
    if (!res) {
      res = await throttle(() => gh.readRaw(`${DATA_DIR}/${path}`));
      if (!res) return null;
      const blob = await res.blob();
      await cache.put(key, new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } }));
      res = new Response(blob);
    }
    const url = URL.createObjectURL(await res.blob());
    urlCache.set(path, url);
    return url;
  } catch {
    return null;
  }
}

export async function clearLocalData() {
  localStorage.removeItem(CACHE_KEY);
  await caches.delete(PHOTO_CACHE).catch(() => {});
  urlCache.clear();
}
