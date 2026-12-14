// Visual fingerprints: recognise a card by what it looks like, not just by what OCR reads.
//
// OCR on card text is finicky (stylised fonts, holo foil, tiny numbers). So OCR is only
// used to *narrow* the search to a few candidates; the decision is made by comparing the
// camera image with each candidate's official picture. A wrong OCR guess then produces
// candidates that don't look like the card, and the scanner simply keeps looking instead
// of saving the wrong card.
//
// A fingerprint is four small, cheap features of the card image:
//   art  - 64-bit perceptual hash (DCT) of the artwork window: shapes, robust to blur/light
//   full - 64-bit perceptual hash of the whole card: frame layout, text blocks
//   color- 6x4 grid of average colours of the artwork, normalised per channel so a warm or
//          dim room doesn't matter, only the relative colours do
//   hog  - which way the lines run in each of 10x14 cells: survives holo foil and plastic
// All four are compared at once; see `distance`, and `confident` for when to accept.

export const CARD_W = 240;
export const CARD_H = 336; // 63 x 88 mm
// Where the artwork sits on a standard card (fractions of width/height). Close enough for
// every modern and vintage layout; full-art cards simply have art there too.
const ART = { x: 0.1, y: 0.11, w: 0.8, h: 0.4 };

// ---------------------------------------------------------------- canvas helpers

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

const sizeOf = (src) => [src.videoWidth || src.naturalWidth || src.width, src.videoHeight || src.naturalHeight || src.height];

/**
 * drawImage with the source rectangle clipped to the source: parts of the region outside
 * the frame stay transparent. (Older Safari drew nothing at all for an out-of-bounds source.)
 */
function safeDraw(ctx, src, sx, sy, sw, sh, dx, dy, dw, dh) {
  const [W, H] = sizeOf(src);
  const x0 = Math.max(0, sx), y0 = Math.max(0, sy);
  const x1 = Math.min(W, sx + sw), y1 = Math.min(H, sy + sh);
  if (x1 <= x0 || y1 <= y0) return;
  const kx = dw / sw, ky = dh / sh;
  ctx.drawImage(src, x0, y0, x1 - x0, y1 - y0, dx + (x0 - sx) * kx, dy + (y0 - sy) * ky, (x1 - x0) * kx, (y1 - y0) * ky);
}

/** Draws `src` (image, video or canvas), region sx,sy,sw,sh, scaled into a w x h canvas. */
export function drawRegion(src, sx, sy, sw, sh, w, h) {
  // Halve in steps so a big frame shrinks without aliasing (one big drawImage step
  // samples sparse pixels and makes the hash depend on tiny offsets).
  let cur = src;
  let cx = sx, cy = sy, cw = sw, ch = sh;
  while (cw > w * 2.2 && ch > h * 2.2) {
    const nw = Math.round(cw / 2), nh = Math.round(ch / 2);
    const tmp = makeCanvas(nw, nh);
    safeDraw(tmp.getContext('2d'), cur, cx, cy, cw, ch, 0, 0, nw, nh);
    cur = tmp;
    cx = 0; cy = 0; cw = nw; ch = nh;
  }
  const out = makeCanvas(w, h);
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  safeDraw(ctx, cur, cx, cy, cw, ch, 0, 0, w, h);
  return out;
}

// Everything below works on plain arrays of the 60 x 84 working copy: reading pixels back
// from a canvas is the slow part on a phone, so it is done once per card.

/** One colour plane (or grey) of RGBA pixels. */
function plane(d, n, c) {
  const p = new Float32Array(n);
  if (c === 'gray') for (let i = 0; i < n; i++) p[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  else for (let i = 0; i < n; i++) p[i] = d[i * 4 + c];
  return p;
}

/** Area-average a region of a w-wide plane down to ow x oh. */
function shrink(p, w, sx, sy, sw, sh, ow, oh) {
  const out = new Float32Array(ow * oh);
  const fx = sw / ow, fy = sh / oh;
  for (let oy = 0; oy < oh; oy++) {
    const y0 = sy + oy * fy, y1 = y0 + fy;
    for (let ox = 0; ox < ow; ox++) {
      const x0 = sx + ox * fx, x1 = x0 + fx;
      let s = 0, n = 0;
      for (let y = Math.floor(y0); y < y1; y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (let x = Math.floor(x0); x < x1; x++) {
          const wgt = wy * (Math.min(x + 1, x1) - Math.max(x, x0));
          s += p[y * w + x] * wgt;
          n += wgt;
        }
      }
      out[oy * ow + ox] = n ? s / n : 0;
    }
  }
  return out;
}

// ---------------------------------------------------------------- pHash

const N = 32;
const COS = (() => {
  const t = new Float32Array(N * N);
  for (let k = 0; k < N; k++) for (let n = 0; n < N; n++) t[k * N + n] = Math.cos(((2 * n + 1) * k * Math.PI) / (2 * N));
  return t;
})();

function phash(gray, w, sx, sy, sw, sh) {
  const g = shrink(gray, w, sx, sy, sw, sh, N, N);
  // 2-D DCT, only the 8x8 lowest frequencies are needed.
  const rows = new Float32Array(8 * N);
  for (let u = 0; u < 8; u++) {
    for (let x = 0; x < N; x++) {
      let s = 0;
      for (let y = 0; y < N; y++) s += g[y * N + x] * COS[u * N + y];
      rows[u * N + x] = s;
    }
  }
  const coef = new Float32Array(64);
  for (let u = 0; u < 8; u++) {
    for (let v = 0; v < 8; v++) {
      let s = 0;
      for (let x = 0; x < N; x++) s += rows[u * N + x] * COS[v * N + x];
      coef[u * 8 + v] = s;
    }
  }
  const ac = Array.from(coef.slice(1)).sort((a, b) => a - b);
  const median = ac[31];
  let hi = 0, lo = 0;
  for (let i = 0; i < 64; i++) {
    if (i === 0 || coef[i] <= median) continue;
    if (i < 32) hi |= 1 << i;
    else lo |= 1 << (i - 32);
  }
  return [hi >>> 0, lo >>> 0];
}

function colorGrid(d, w, h, sx, sy, sw, sh) {
  const GX = 6, GY = 4;
  const v = new Float32Array(GX * GY * 3);
  for (let c = 0; c < 3; c++) {
    const s = shrink(plane(d, w * h, c), w, sx, sy, sw, sh, GX, GY);
    let mean = 0;
    for (let i = 0; i < GX * GY; i++) mean += s[i];
    mean /= GX * GY;
    let sd = 0;
    for (let i = 0; i < GX * GY; i++) sd += (s[i] - mean) ** 2;
    sd = Math.sqrt(sd / (GX * GY)) || 1;
    for (let i = 0; i < GX * GY; i++) v[i * 3 + c] = (s[i] - mean) / sd;
  }
  return v;
}

// ---------------------------------------------------------------- reflections
//
// A card in a sleeve or toploader reflects the room: soft white streaks over the picture.
// A reflection mixes white into every pixel under it, seen = (1 - a) * card + a * 255, with
// `a` changing slowly across the card; a dim or warm room scales the pixels instead. Both
// are, locally, a straight-line change of brightness. Stretching every pixel between the
// darkest and brightest value of its small neighbourhood undoes any such change, so the
// card looks the same with or without the glare. The official images get the same
// treatment, so both sides stay comparable. On simulated toploader frames this doubled the
// gap between the right card and the nearest wrong one; bare cards match as well as before.

const FW = 60, FH = 84; // working size (the 32x32 hashes don't need more), ~1 ms per card
const R = 5; // neighbourhood radius in working pixels, ~8% of the card's width
const MIN_RANGE = 40; // don't blow up flat areas (plain borders, sky) into noise

function minFilter(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = 255;
      for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) m = Math.min(m, src[y * w + k]);
      tmp[y * w + x] = m;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let m = 255;
      for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) m = Math.min(m, tmp[k * w + x]);
      out[y * w + x] = m;
    }
  }
  return out;
}

function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++, n++) s += src[y * w + k];
      tmp[y * w + x] = s / n;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let s = 0, n = 0;
      for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++, n++) s += tmp[k * w + x];
      out[y * w + x] = s / n;
    }
  }
  return out;
}

/** Evens out reflections in RGBA pixels d (w x h), in place. */
function removeReflections(d, w, h) {
  const dark = new Float32Array(w * h), lit = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    dark[i] = Math.min(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    lit[i] = 255 - Math.max(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]); // inverted: a min filter finds the max
  }
  // smoothed, so the patch edges don't show up as blocks in the hash
  const lo = boxBlur(minFilter(dark, w, h, R), w, h, R);
  const hi = boxBlur(minFilter(lit, w, h, R), w, h, R);
  for (let i = 0; i < w * h; i++) {
    const m = Math.min(lo[i], 235);
    const k = 255 / Math.max(MIN_RANGE, 255 - hi[i] - m);
    for (let c = 0; c < 3; c++) d[i * 4 + c] = (d[i * 4 + c] - m) * k; // the array clamps to 0..255
  }
  return d;
}

/** The card's pixels at working size with reflections evened out: what fingerprints use. */
function workingPixels(cardCanvasOrImage) {
  const [w, h] = sizeOf(cardCanvasOrImage);
  const c = drawRegion(cardCanvasOrImage, 0, 0, w, h, FW, FH);
  return removeReflections(c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, FW, FH).data, FW, FH);
}

/** The same as a canvas, to look at (development). */
export function prepared(cardCanvasOrImage) {
  const c = makeCanvas(FW, FH);
  c.getContext('2d').putImageData(new ImageData(workingPixels(cardCanvasOrImage), FW, FH), 0, 0);
  return c;
}

// ---------------------------------------------------------------- edge directions
//
// The hashes above see shapes as light and dark areas, and a holo card behind three layers
// of plastic (binder pocket, toploader, sleeve) changes light and dark a lot: rainbow foil,
// reflections of the room. Which way the lines of the drawing run changes much less. So the
// card is also described by a histogram of edge directions in each of 10 x 14 cells
// ("HOG"). On photos of cards in a binder, in toploaders, in sleeves, this put the right card
// first out of its whole set in 5 of 5 cases (the hashes alone: 4 of 5, by smaller margins).

const HOG_X = 10, HOG_Y = 14, HOG_BINS = 8;

function hog(g, w, h) {
  const v = new Float32Array(HOG_X * HOG_Y * HOG_BINS);
  for (let y = 1; y < h - 1; y++) {
    const cy = Math.min(HOG_Y - 1, Math.floor((y / h) * HOG_Y));
    for (let x = 1; x < w - 1; x++) {
      const dx = g[y * w + x + 1] - g[y * w + x - 1];
      const dy = g[(y + 1) * w + x] - g[(y - 1) * w + x];
      const m = Math.hypot(dx, dy);
      if (m < 1) continue;
      let a = Math.atan2(dy, dx);
      if (a < 0) a += Math.PI; // a line's direction, not which side is brighter
      const fb = (a / Math.PI) * HOG_BINS - 0.5;
      const b0 = Math.floor(fb), t = fb - b0;
      const cell = (cy * HOG_X + Math.min(HOG_X - 1, Math.floor((x / w) * HOG_X))) * HOG_BINS;
      v[cell + ((b0 + HOG_BINS) % HOG_BINS)] += m * (1 - t);
      v[cell + ((b0 + 1) % HOG_BINS)] += m * t;
    }
  }
  // Each cell on its own scale (a dim corner counts as much as a bright one), but not
  // blown up from nothing (+20), and no single direction dominating (0.4 cap).
  for (let c = 0; c < HOG_X * HOG_Y; c++) {
    let s = 0;
    for (let b = 0; b < HOG_BINS; b++) s += v[c * HOG_BINS + b] ** 2;
    s = Math.sqrt(s) + 20;
    for (let b = 0; b < HOG_BINS; b++) v[c * HOG_BINS + b] = Math.min(0.4, v[c * HOG_BINS + b] / s);
  }
  let s = 0;
  for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= s;
  return v;
}

/** Fingerprint of a card image that is already cropped to the card's edges. */
export function fingerprint(cardCanvasOrImage) {
  const d = workingPixels(cardCanvasOrImage);
  const gray = plane(d, FW * FH, 'gray');
  const ax = ART.x * FW, ay = ART.y * FH, aw = ART.w * FW, ah = ART.h * FH;
  return {
    art: phash(gray, FW, ax, ay, aw, ah),
    full: phash(gray, FW, 0, 0, FW, FH),
    color: colorGrid(d, FW, FH, ax, ay, aw, ah),
    hog: hog(gray, FW, FH),
  };
}

const popcount = (x) => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};
const hamming = (a, b) => popcount(a[0] ^ b[0]) + popcount(a[1] ^ b[1]);

/**
 * Lower is more alike. Half the hash-and-colour score (0 same .. ~60 unrelated) plus the
 * edge-direction difference (0 same .. ~25 unrelated) x 3. Cards photographed in a binder,
 * in toploaders: the right card ~42-72, a typical wrong one ~95.
 */
export function distance(a, b) {
  let c = 0;
  for (let i = 0; i < a.color.length; i++) c += (a.color[i] - b.color[i]) ** 2;
  c = Math.sqrt(c / a.color.length); // 0 (same) .. ~1.4 (unrelated)
  let d = 0;
  for (let i = 0; i < a.hog.length; i++) d += a.hog[i] * b.hog[i];
  return 0.5 * (hamming(a.art, b.art) + 0.5 * hamming(a.full, b.full) + 14 * c) + 300 * (1 - d);
}

// When is the best match sure enough to add? Calibrated with the scanner's own crops on
// photos of cards in a binder, in toploaders, in sleeves, framed 4 ways (on the card, on the
// toploader, loose, off-centre), against every card of their set, and against 4 other sets
// where the card is *not* among the candidates (80 frames: none may be accepted):
//   - a close enough match (MATCH; right cards accepted 42-60, card absent 68.8+),
//   - clearly ahead of the best differently-named card (LEAD; right 21-36, absent 0-12.2),
//   - and, with enough candidates to tell, ahead by a good part of the way to a typical
//     candidate (SPREAD; right 0.53-0.67, absent up to 0.45).
// Some cards stay out of reach behind three layers of plastic (a dark full-art card scoring
// 68 with a lead of 10, just like absent ones): better to miss them than add a wrong card.
// Reprints with identical art (Base Set vs Base Set 2) can't always be told apart by picture;
// there the best is taken and the others are offered under "Not this card?".
export const MATCH = 66;
const LEAD = 14;
const SPREAD = 0.45;

/** The best of `ranked` (from rank) if it is a confident match, else null. */
export function confident(ranked) {
  const best = ranked[0];
  if (!best || best.score > MATCH) return null;
  const rival = ranked.find((r) => r.name !== best.name);
  if (!rival) return best;
  const lead = rival.score - best.score;
  if (lead < LEAD) return null;
  if (ranked.length >= 30) {
    const typical = ranked[Math.floor(ranked.length / 2)].score;
    if (lead < SPREAD * (typical - best.score)) return null;
  }
  return best;
}

/**
 * Best candidate for a fingerprint: { best, score, gap } where gap is how much worse the
 * runner-up is. Identical artwork reprints (Base Set vs Base Set 2) score alike; callers
 * treat a small gap between two cards with the *same name* as fine.
 */
export function rank(fp, candidates) {
  const fps = Array.isArray(fp) ? fp : [fp];
  const scored = candidates
    .filter((c) => c.fp)
    .map((c) => {
      let score = Infinity, at = 0;
      fps.forEach((f, i) => {
        const d = distance(f, c.fp);
        if (d < score) {
          score = d;
          at = i;
        }
      });
      return { ...c, score, at };
    });
  scored.sort((a, b) => a.score - b.score);
  return scored;
}

// ---------------------------------------------------------------- the phone's cache
//
// Reference fingerprints are kept on the phone (official images don't change), so a set is
// downloaded once. With edge directions a fingerprint is ~4.6 KB: too big for localStorage
// (5 MB, ~4 sets), so they live in IndexedDB. Bump FP_VERSION whenever fingerprints are
// computed differently: the stored ones are then dropped. The older ones in localStorage
// (before edge directions) are removed.

try {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (/^fp\d:/.test(k || '')) localStorage.removeItem(k);
  }
} catch {}

const FP_VERSION = 5;
let dbp = null;
function db() {
  dbp ||= new Promise((resolve) => {
    try {
      const req = indexedDB.open('master-setter-fingerprints', FP_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (d.objectStoreNames.contains('fp')) d.deleteObjectStore('fp');
        d.createObjectStore('fp');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null); // private mode etc.: work without a cache
    } catch {
      resolve(null);
    }
  });
  return dbp;
}
async function cacheGet(key) {
  const d = await db();
  if (!d) return null;
  return new Promise((resolve) => {
    const req = d.transaction('fp').objectStore('fp').get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
}
async function cachePut(key, value) {
  const d = await db();
  if (!d) return;
  try {
    d.transaction('fp', 'readwrite').objectStore('fp').put(value, key);
  } catch {}
}

// ---------------------------------------------------------------- reference fingerprints

const memo = new Map();

function loadImg(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous'; // TCGdex and pokemontcg.io send CORS headers, so pixels are readable
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`image ${url}`));
    img.src = url;
  });
}

/** Fingerprint of a card's official image, cached on the phone forever (images don't change). */
export async function referenceFp(cardId, imageUrl) {
  if (!imageUrl) return null;
  if (memo.has(cardId)) return memo.get(cardId);
  const p = (async () => {
    const cached = await cacheGet(cardId);
    if (cached?.hog) return cached;
    const fp = fingerprint(await loadImg(imageUrl));
    cachePut(cardId, fp);
    return fp;
  })().catch(() => null);
  memo.set(cardId, p);
  const fp = await p;
  if (!fp) memo.delete(cardId);
  return fp;
}

/** Fingerprints for many candidates, a few downloads at a time. */
export async function withFingerprints(cands, onProgress = () => {}, concurrency = 6) {
  let i = 0;
  let done = 0;
  const out = cands.map((c) => ({ ...c }));
  await Promise.all(
    Array.from({ length: Math.min(concurrency, out.length) }, async () => {
      while (i < out.length) {
        const c = out[i++];
        c.fp = await referenceFp(c.id, c.image);
        onProgress(++done, out.length);
      }
    }),
  );
  return out;
}
