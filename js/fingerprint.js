// Visual fingerprints: recognise a card by what it looks like, not just by what OCR reads.
//
// OCR on card text is finicky (stylised fonts, holo foil, tiny numbers). So OCR is only
// used to *narrow* the search to a few candidates; the decision is made by comparing the
// camera image with each candidate's official picture. A wrong OCR guess then produces
// candidates that don't look like the card, and the scanner simply keeps looking instead
// of saving the wrong card.
//
// A fingerprint is three small, cheap features of the card image:
//   art  - 64-bit perceptual hash (DCT) of the artwork window: shapes, robust to blur/light
//   full - 64-bit perceptual hash of the whole card: frame layout, text blocks
//   color- 6x4 grid of average colours of the artwork, normalised per channel so a warm or
//          dim room doesn't matter, only the relative colours do
// All three are compared at once; see `distance`.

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

function grayOf(canvas) {
  const { width: w, height: h } = canvas;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  return g;
}

// ---------------------------------------------------------------- pHash

const N = 32;
const COS = (() => {
  const t = new Float32Array(N * N);
  for (let k = 0; k < N; k++) for (let n = 0; n < N; n++) t[k * N + n] = Math.cos(((2 * n + 1) * k * Math.PI) / (2 * N));
  return t;
})();

function phash(canvas, sx, sy, sw, sh) {
  const small = drawRegion(canvas, sx, sy, sw, sh, N, N);
  const g = grayOf(small);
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

function colorGrid(canvas, sx, sy, sw, sh) {
  const GX = 6, GY = 4;
  const small = drawRegion(canvas, sx, sy, sw, sh, GX, GY);
  const d = small.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, GX, GY).data;
  const v = new Float32Array(GX * GY * 3);
  for (let c = 0; c < 3; c++) {
    let mean = 0;
    for (let i = 0; i < GX * GY; i++) mean += d[i * 4 + c];
    mean /= GX * GY;
    let sd = 0;
    for (let i = 0; i < GX * GY; i++) sd += (d[i * 4 + c] - mean) ** 2;
    sd = Math.sqrt(sd / (GX * GY)) || 1;
    for (let i = 0; i < GX * GY; i++) v[i * 3 + c] = (d[i * 4 + c] - mean) / sd;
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

function removeReflections(canvas) {
  const w = canvas.width, h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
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
  ctx.putImageData(img, 0, 0);
  return canvas;
}
/** Fingerprint of a card image that is already cropped to the card's edges. */
export function fingerprint(cardCanvasOrImage) {
  const [w, h] = sizeOf(cardCanvasOrImage);
  const card = removeReflections(drawRegion(cardCanvasOrImage, 0, 0, w, h, FW, FH));
  const ax = ART.x * FW, ay = ART.y * FH, aw = ART.w * FW, ah = ART.h * FH;
  return {
    art: phash(card, ax, ay, aw, ah),
    full: phash(card, 0, 0, FW, FH),
    color: colorGrid(card, ax, ay, aw, ah),
  };
}

const popcount = (x) => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};
const hamming = (a, b) => popcount(a[0] ^ b[0]) + popcount(a[1] ^ b[1]);

/** Lower is more alike. Same card under phone-camera conditions scores ~10-25; different cards ~35+. */
export function distance(a, b) {
  let c = 0;
  for (let i = 0; i < a.color.length; i++) c += (a.color[i] - b.color[i]) ** 2;
  c = Math.sqrt(c / a.color.length); // 0 (same) .. ~1.4 (unrelated)
  return hamming(a.art, b.art) + 0.5 * hamming(a.full, b.full) + 14 * c;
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

// ---------------------------------------------------------------- (de)serialising for caches

export function encodeFp(fp) {
  const bytes = new Int8Array(fp.color.length);
  fp.color.forEach((v, i) => (bytes[i] = Math.max(-127, Math.min(127, Math.round(v * 40)))));
  const hex = (n) => n.toString(16).padStart(8, '0');
  return `${hex(fp.art[0])}${hex(fp.art[1])}${hex(fp.full[0])}${hex(fp.full[1])}${btoa(String.fromCharCode(...new Uint8Array(bytes.buffer)))}`;
}

export function decodeFp(s) {
  const n = (i) => parseInt(s.slice(i, i + 8), 16) >>> 0;
  const raw = atob(s.slice(32));
  const bytes = new Int8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = (raw.charCodeAt(i) << 24) >> 24;
  return { art: [n(0), n(8)], full: [n(16), n(24)], color: Float32Array.from(bytes, (b) => b / 40) };
}

// ---------------------------------------------------------------- reference fingerprints

const memo = new Map();
// fp3: fingerprints with reflection removal. Older cached ones are cleared on load.
const LS_PREFIX = 'fp3:';
try {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (/^fp[12]:/.test(k || '')) localStorage.removeItem(k);
  }
} catch {}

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
    const cached = localStorage.getItem(LS_PREFIX + cardId);
    if (cached) return decodeFp(cached);
    const fp = fingerprint(await loadImg(imageUrl));
    try {
      localStorage.setItem(LS_PREFIX + cardId, encodeFp(fp));
    } catch {}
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
