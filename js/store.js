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
import { summarize, todayISO } from './pricing.js';

const SETTINGS_KEY = 'binder.settings';
const CACHE_KEY = 'binder.cache';
const PHOTO_CACHE = 'binder-photos-v1';
export const DATA_DIR = 'data';

const empty = () => ({
  collection: { version: 1, items: [] },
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
    collection: { ...e.collection, ...(d.collection || {}), items: d.collection?.items || [] },
    prices: { ...e.prices, ...(d.prices || {}), cards: d.prices?.cards || {} },
    history: { ...e.history, ...(d.history || {}), snapshots: d.history?.snapshots || [] },
  };
}

// ---------------------------------------------------------------- derived values

export const items = () => state.collection.items;
export const findItem = (id) => items().find((i) => i.id === id);
export const summary = () => summarize(items(), state.prices);

/**
 * Daily history plus a live point for today computed from current data, so a brand-new
 * collection has a chart before the first nightly snapshot, and edits show up right away.
 */
export function series() {
  const live = summary();
  const snaps = state.history.snapshots.filter((s) => s.date !== todayISO());
  if (items().length) snaps.push({ date: todayISO(), ...live, live: true });
  return snaps;
}

// ---------------------------------------------------------------- writing

function requireRepo() {
  const gh = repo();
  if (!gh) throw new Error('Connect your GitHub repository in Settings to save changes.');
  return gh;
}

async function commitCollection(message, mutateItems, extraFiles = []) {
  const gh = requireRepo();
  const { value } = await gh.commitJSON({
    path: `${DATA_DIR}/collection.json`,
    fallback: empty().collection,
    extraFiles,
    message,
    mutate: (col) => ({ ...col, version: 1, items: mutateItems(col.items || []) }),
  });
  state.collection = value;
  localStorage.setItem(CACHE_KEY, JSON.stringify({ collection: value, prices: state.prices, history: state.history }));
  emit();
}

export async function addItem(item, photos) {
  const files = [];
  if (photos?.full) {
    item.photo = `photos/${item.id}.jpg`;
    item.thumb = `photos/${item.id}.thumb.jpg`;
    files.push({ path: `${DATA_DIR}/${item.photo}`, base64: await blobToBase64(photos.full) });
    files.push({ path: `${DATA_DIR}/${item.thumb}`, base64: await blobToBase64(photos.thumb) });
    rememberPhoto(item.photo, photos.full);
    rememberPhoto(item.thumb, photos.thumb);
  }
  item.addedAt = new Date().toISOString();
  await commitCollection(`Add ${item.type}: ${item.name}`, (list) => [...list, item], files);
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
