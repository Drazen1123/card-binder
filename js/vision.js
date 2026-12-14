// Frame analysis for the live scanner: where is the card in the guide, and is the picture
// good enough to recognise? Everything here runs on a small (~360 px) copy of the frame,
// so it costs a few milliseconds and can run several times a second on a phone.
//
// The guide box on screen tells us roughly where the card is, so we don't need a general
// "find a rectangle anywhere" detector (that is what OpenCV is for, and OpenCV.js is an
// 8 MB download). We only look for the card's four edges near the guide's edges.
//
// Finding the edges is a help, not a gate. Real phone frames have soft edges (the camera
// focusing on the art), fingers over a corner, a card on a same-coloured table. So there are
// three tries: crisp edges, then faint ones, then simply "the card is where the guide is".
// The picture matcher decides in every case; these only make its crops more exact.

import { makeCanvas, drawRegion } from './fingerprint.js';

export const CARD_RATIO = 63 / 88;
const PAD = 0.3; // analyse the guide plus 30% on each side, so a card held a bit big is still found

export const MESSAGES = {
  nocard: 'Fit the card inside the corners',
  far: 'Move closer',
  close: 'Move back a little',
  center: 'Center the card in the frame',
  dark: 'Too dark — find more light',
  glare: 'Glare — tilt the card away from the light',
  blur: 'Blurry — hold still, about 20 cm (8 in) away',
  blurClose: 'Blurry — move the phone back a little, then hold still',
  ok: 'Hold still…',
};

function gray(canvas) {
  const { width: w, height: h } = canvas;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  return g;
}

// A card edge is one long straight line. Table texture, shadows and playmat print give
// strong gradients too, but in short strokes. So an edge is scored by *coverage*: the share
// of points along a candidate line where the gradient is strong. The line is tried at a few
// slopes, so a card held up to ~9 degrees off level still scores high.
const SLOPES = [-0.16, -0.12, -0.08, -0.04, 0, 0.04, 0.08, 0.12, 0.16];

// Two passes. STRICT finds crisp edges and rejects lookalike lines firmly. RELAXED accepts
// faint or partly covered edges and a card seen a little at an angle (not square on, so
// slightly out of proportion); a wrong box there costs nothing, the matcher just won't match.
const STRICT = { gradT: 40, minCov: 0.5, tol: 0.035, full: 0.6, over: 0.035 };
const RELAXED = { gradT: 18, minCov: 0.32, tol: 0.1, full: 0.4, over: 0 };

/** Coverage of the line at `pos` (+ slope * offset) between a0 and a1 along the other axis. */
function coverage(grad, W, H, pos, slope, a0, a1, vertical, gradT) {
  let hit = 0, n = 0;
  const mid = (vertical ? H : W) / 2; // a line's pos is where it crosses the middle of the frame
  const lim = vertical ? W : H;
  const step = vertical ? 1 : W;
  for (let a = Math.max(1, Math.round(a0)); a < Math.min(vertical ? H - 1 : W - 1, a1); a += 2) {
    n++;
    const p = Math.round(pos + slope * (a - mid));
    if (p < 1 || p >= lim - 1) continue;
    const i = vertical ? a * W + p : p * W + a;
    if (grad[i] > gradT || grad[i - step] > gradT || grad[i + step] > gradT) hit++;
  }
  return n ? hit / n : 0;
}

/**
 * Candidate edge lines between `from` and `to`: positions where coverage peaks above
 * minCov, strongest few. Several, because a card has inner frames and a table can have
 * long straight grain; findBox picks the set of four that forms a card.
 */
function edgeCandidates(grad, W, H, from, to, a0, a1, vertical, p) {
  const scored = [];
  for (let pos = from; pos < to; pos++) {
    let cov = 0, slope = 0;
    for (const s of SLOPES) {
      const c = coverage(grad, W, H, pos, s, a0, a1, vertical, p.gradT);
      if (c > cov) {
        cov = c;
        slope = s;
      }
    }
    scored.push({ pos, slope, cov });
  }
  const peaks = scored.filter((e, k) => e.cov >= p.minCov && e.cov >= (scored[k - 1]?.cov ?? 0) && e.cov > (scored[k + 1]?.cov ?? 0));
  for (const e of peaks) {
    for (const ds of [-0.02, -0.01, 0.01, 0.02]) {
      const c = coverage(grad, W, H, e.pos, e.slope + ds, a0, a1, vertical, p.gradT);
      if (c > e.cov) Object.assign(e, { cov: c, slope: e.slope + ds });
    }
  }
  return peaks.sort((a, b) => b.cov - a.cov).slice(0, 24);
}

/** The four lines that best form a card, or null. kx/ky convert analysis px to source px. */
function findBox(gxA, gyA, W, H, kx, ky, p) {
  // Coarse search in the middle of the other axis, which a card in the guide always spans.
  const Ls = edgeCandidates(gxA, W, H, 2, Math.round(W * 0.42), H * 0.3, H * 0.7, true, p);
  const Rs = edgeCandidates(gxA, W, H, Math.round(W * 0.58), W - 2, H * 0.3, H * 0.7, true, p);
  const Ts = edgeCandidates(gyA, W, H, 2, Math.round(H * 0.42), W * 0.3, W * 0.7, false, p);
  const Bs = edgeCandidates(gyA, W, H, Math.round(H * 0.58), H - 2, W * 0.3, W * 0.7, false, p);
  if (!Ls.length || !Rs.length || !Ts.length || !Bs.length) return null;

  // An edge of the card runs from corner to corner: check (nearly) its whole length, so two
  // lines that merely have the right distance apart (a line in the artwork plus a line on
  // the table) don't pass for the top and bottom. Inset 8%: on a card tilted ~10 degrees each
  // edge ends ~6% short of the box line at one end.
  const span = (grad, e, a0, a1, vertical) => {
    const len = a1 - a0;
    return coverage(grad, W, H, e.pos, e.slope, a0 + len * 0.08, a1 - len * 0.08, vertical, p.gradT);
  };
  // How far a side keeps going past a corner (px along the line), tolerating 1-2 px gaps.
  // A card's side stops at its corners; a side that runs on is a line *in* the card or on the
  // table. (A finger over an edge only makes it stop short, which is fine.)
  const runPast = (e, corner, dir) => {
    const mid = H / 2;
    let run = 0, gap = 0;
    for (let a = Math.round(corner + dir * 3); a > 1 && a < H - 1 && gap <= 2; a += dir) {
      const x = Math.round(e.pos + e.slope * (a - mid));
      if (x < 1 || x >= W - 1) break;
      const i = a * W + x;
      if (gxA[i] > p.gradT || gxA[i - 1] > p.gradT || gxA[i + 1] > p.gradT) {
        run += 1 + gap;
        gap = 0;
      } else gap++;
    }
    return run;
  };
  const meet = (side, f) => f.pos + f.slope * (side.pos - W / 2); // y where line f crosses a side
  const overrun = (L, R, T, B) => {
    const maxV = (B.pos - T.pos) * p.over;
    return runPast(L, meet(L, T), -1) > maxV || runPast(L, meet(L, B), 1) > maxV || runPast(R, meet(R, T), -1) > maxV || runPast(R, meet(R, B), 1) > maxV;
  };

  let best = null;
  for (const L of Ls) for (const R of Rs) {
    const bw = R.pos - L.pos;
    const hPred = (bw * kx) / CARD_RATIO / ky; // the height a card this wide must have
    if (hPred < 40) continue;
    for (const T of Ts) for (const B of Bs) {
      const bh = B.pos - T.pos;
      if (Math.abs(bh - hPred) > hPred * p.tol) continue;
      const area = bw * bh;
      if (best && area < best.area * 0.97) continue;
      const full = Math.min(span(gxA, L, T.pos, B.pos, true), span(gxA, R, T.pos, B.pos, true), span(gyA, T, L.pos, R.pos, false), span(gyA, B, L.pos, R.pos, false));
      if (full < p.full || (p.over && overrun(L, R, T, B))) continue;
      if (!best || area > best.area * 1.03 || full > best.full) best = { L, R, T, B, area, full };
    }
  }
  return best;
}

/** Brightness, blown-out share and sharpness inside a box (analysis px). */
function measure(g, W, left, top, right, bottom) {
  // Skip the outer 6%: the border and table edge are not what we care about, and a silver
  // border under a lamp easily clips to white without hiding anything.
  const ix = (right - left) * 0.06, iy = (bottom - top) * 0.06;
  const x0 = Math.round(left + ix), x1 = Math.round(right - ix), y0 = Math.round(top + iy), y1 = Math.round(bottom - iy);
  let sum = 0, sq = 0, bright = 0, n = 0, lapSum = 0, lapSq = 0, lapN = 0;
  for (let y = Math.max(1, y0); y < y1 - 1; y++) {
    for (let x = Math.max(1, x0); x < x1 - 1; x++) {
      const v = g[y * W + x];
      sum += v;
      sq += v * v;
      if (v > 247) bright++;
      n++;
      const lap = 4 * v - g[(y - 1) * W + x] - g[(y + 1) * W + x] - g[y * W + x - 1] - g[y * W + x + 1];
      lapSum += lap;
      lapSq += lap * lap;
      lapN++;
    }
  }
  if (!n) return { mean: 0, contrast: 0, glare: 0, sharp: 0 };
  const mean = sum / n;
  return { mean: Math.round(mean), contrast: Math.round(Math.sqrt(Math.max(0, sq / n - mean * mean))), glare: +(bright / n).toFixed(3), sharp: Math.round(lapSq / lapN - (lapSum / lapN) ** 2) };
}

/** The picture problem worth telling the user about, if any. */
function quality(m) {
  if (m.mean < 45) return 'dark';
  if (m.glare > 0.04) return 'glare';
  if (m.sharp < 60) return 'blur';
  return null;
}

/**
 * Looks at the guide area of a video frame.
 * guide: {x, y, w, h} in source pixels (the on-screen guide mapped onto the video).
 * Returns { status, found, box, metrics, sig }:
 *   found  - 'edges' (card outline seen) or 'guide' (not seen; box is the guide itself)
 *   box    - where to crop the card from, in source pixels (+ angle in degrees when seen)
 *   status - 'ok' or the first problem: dark, glare, blur, far, close, center, nocard
 *   sig    - a tiny summary of the guide area, to tell when the card in it changes
 */
export function analyzeFrame(src, guide) {
  const sw = guide.w * (1 + 2 * PAD);
  const sh = guide.h * (1 + 2 * PAD);
  const sx = guide.x - guide.w * PAD;
  const sy = guide.y - guide.h * PAD;
  const H = 360;
  const W = Math.round((H * sw) / sh);
  const c = drawRegion(src, sx, sy, sw, sh, W, H);
  const g = gray(c);
  const kx = sw / W, ky = sh / H;
  const toSrc = (bx, by) => ({ x: sx + bx * kx, y: sy + by * ky });
  const gL = Math.round(W * (PAD / (1 + 2 * PAD))), gR = W - gL;
  const gT = Math.round(H * (PAD / (1 + 2 * PAD))), gB = H - gT;
  const guideH = gB - gT;
  const sig = signature(g, W, gL, gT, gR, gB);
  const ga = toSrc(gL, gT), gb = toSrc(gR, gB);
  const guideBox = { x: ga.x, y: ga.y, w: gb.x - ga.x, h: gb.y - ga.y, angle: null };

  // Sobel gradients: |gx| finds vertical edges, |gy| horizontal ones.
  const gxA = new Float32Array(W * H);
  const gyA = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      gxA[i] = Math.abs(g[i - W + 1] + 2 * g[i + 1] + g[i + W + 1] - g[i - W - 1] - 2 * g[i - 1] - g[i + W - 1]);
      gyA[i] = Math.abs(g[i + W - 1] + 2 * g[i + W] + g[i + W + 1] - g[i - W - 1] - 2 * g[i - W] - g[i - W + 1]);
    }
  }

  let best = findBox(gxA, gyA, W, H, kx, ky, STRICT);
  let pass = 'strict';
  if (!best) {
    best = findBox(gxA, gyA, W, H, kx, ky, RELAXED);
    pass = 'relaxed';
  }

  if (!best) {
    // Outline not found: assume the card is where the guide is and let the matcher try.
    const metrics = measure(g, W, gL, gT, gR, gB);
    // Without an outline, only call it blurry or glary if something card-like (lots of
    // contrast) is in the guide: a plain table has no fine detail and isn't 'blurry'.
    const q = quality(metrics);
    const status = q === 'dark' || (q && metrics.contrast > 35) ? q : 'nocard';
    return { status, found: 'guide', pass: 'none', box: guideBox, guideBox, metrics, sig };
  }

  // Tilt, from the four edges' slopes (in source pixels). x = pos + s*y on the sides,
  // y = pos + s*x on top and bottom; a card turned clockwise by t has s = -tan t on the sides.
  const toBox = (q) => {
    const a = toSrc(q.L.pos, q.T.pos), b = toSrc(q.R.pos, q.B.pos);
    const angle = ((Math.atan((-q.L.slope * kx) / ky) + Math.atan((-q.R.slope * kx) / ky) + Math.atan((q.T.slope * ky) / kx) + Math.atan((q.B.slope * ky) / kx)) / 4) * (180 / Math.PI);
    return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y, angle };
  };
  const box = toBox(best);

  // In a sleeve or toploader this is usually the plastic's outline; sleeveCrops covers that.
  const left = best.L.pos, right = best.R.pos, top = best.T.pos, bottom = best.B.pos;
  const metrics = measure(g, W, left, top, right, bottom);
  const out = { found: 'edges', pass, box, guideBox, metrics, sig };
  const bh = bottom - top;

  const q = quality(metrics);
  if (q) return { ...out, status: q === 'blur' && bh > guideH * 1.05 ? 'blurClose' : q };
  if (left < 4 || top < 4 || right > W - 5 || bottom > H - 5 || bh > guideH * 1.15) return { ...out, status: 'close' };
  if (bh < guideH * 0.7) return { ...out, status: 'far' };
  const cx = (left + right) / 2 / W, cy = (top + bottom) / 2 / H;
  if (Math.abs(cx - 0.5) > 0.1 || Math.abs(cy - 0.5) > 0.1) return { ...out, status: 'center' };
  return { ...out, status: 'ok' };
}

/** 6x8 block averages of the guide area, blurred enough that holding still reads as "same". */
function signature(g, W, x0, y0, x1, y1) {
  const cols = 6, rows = 8, s = new Float32Array(cols * rows);
  const bw = (x1 - x0) / cols, bh = (y1 - y0) / rows;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let sum = 0, n = 0;
      for (let y = Math.round(y0 + r * bh); y < y0 + (r + 1) * bh; y += 2) {
        for (let x = Math.round(x0 + c * bw); x < x0 + (c + 1) * bw; x += 2) {
          sum += g[y * W + x];
          n++;
        }
      }
      s[r * cols + c] = n ? sum / n : 0;
    }
  }
  return s;
}

/** How different two signatures are: mean brightness change per block, 0-255. */
export function sigDiff(a, b) {
  if (!a || !b) return 255;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
  return d / a.length;
}

/**
 * A hand-held card is rarely level, and matching falls apart past ~4 degrees. The tilt read
 * from the edges is a good first guess but not exact, so the card is straightened at several
 * angles and the matcher keeps whichever fits best. analyzeFrame measures each edge across
 * the middle of the card, so for a card turned by t its box is the card's size stretched by
 * 1/cos t; the real size is box * cos t.
 */
export const ANGLES = [0, -3, 3, -6, 6, -9, 9];
// Crops only feed fingerprints, which work on a 60 px wide copy: twice that is plenty.
export const CROP_W = 120;

export function cardCrops(src, box, width = CROP_W, angles = box.angle != null ? [box.angle, box.angle - 2, box.angle + 2, ...ANGLES] : ANGLES) {
  const height = Math.round(width / CARD_RATIO);
  const pad = 0.12;
  const rw = box.w * (1 + 2 * pad), rh = box.h * (1 + 2 * pad);
  const scale = Math.min(1, (height * 1.5) / box.h);
  // shrink the area around the card once, then turn the small copy
  const region = drawRegion(src, box.x - box.w * pad, box.y - box.h * pad, rw, rh, Math.max(1, Math.round(rw * scale)), Math.max(1, Math.round(rh * scale)));
  const inset = 0.008;
  return angles.map((deg) => {
    const t = (Math.abs(deg) * Math.PI) / 180;
    const c = Math.cos(t);
    const h = ((box.h + box.w / CARD_RATIO) / 2) * scale * c;
    const w = h * CARD_RATIO;
    const out = makeCanvas(width, height);
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(width / 2, height / 2);
    ctx.scale(width / (w * (1 - 2 * inset)), height / (h * (1 - 2 * inset)));
    ctx.rotate((-deg * Math.PI) / 180);
    ctx.drawImage(region, -region.width / 2, -region.height / 2);
    out.angle = deg;
    out.box = box;
    return out;
  });
}

/**
 * Crops for when the outline wasn't seen: the card is roughly where the guide is, maybe a
 * bit smaller, bigger or shifted, so try a few sizes and positions around it.
 */
export function guideCrops(src, box) {
  const out = [];
  const tries = [
    [1, 0, 0], [0.92, 0, 0], [0.84, 0, 0], [1.08, 0, 0],
    [0.92, -0.04, 0], [0.92, 0.04, 0], [0.92, 0, -0.04], [0.92, 0, 0.04],
  ];
  for (const [s, dx, dy] of tries) {
    const w = box.w * s, h = box.h * s;
    const b = { x: box.x + (box.w - w) / 2 + dx * box.w, y: box.y + (box.h - h) / 2 + dy * box.h, w, h, angle: null };
    out.push(...cardCrops(src, b, CROP_W, s === 1 || s === 0.92 && !dx && !dy ? [0, -4, 4] : [0]));
  }
  return out;
}

/**
 * Crops for a card inside a sleeve or toploader whose outline is `box`. A toploader is
 * ~76 x 102 mm around a 63 x 88 card, which slides to the top, middle or bottom; a penny
 * sleeve is ~66 x 92. The lines of the card itself are often lost in the plastic's own
 * edges and reflections, so these come from the sizes instead. The matcher keeps whichever
 * crop (bare card, inner outline, these) fits best.
 */
export function sleeveBoxes(box) {
  const a = box.angle ?? 0;
  const r = (a * Math.PI) / 180;
  // fw, fh: the card's size as a share of the outline; fy: its top edge, from the outline's top
  const at = (fw, fh, fy) => {
    const w = box.w * fw, h = box.h * fh;
    const dy = box.h * (fy + fh / 2 - 0.5); // card centre below the outline's, along its tilt
    const cx = box.x + box.w / 2 - dy * Math.sin(r), cy = box.y + box.h / 2 + dy * Math.cos(r);
    return { x: cx - w / 2, y: cy - h / 2, w, h, angle: a };
  };
  const tw = 63 / 76, th = 88 / 102;
  return [
    at(tw, th, 1 - th - 0.015), // toploader, card at the bottom
    at(tw, th, (1 - th) / 2), // ...in the middle
    at(tw, th, 0.015), // ...at the top
    at(63 / 66, 88 / 92, 0.02), // penny sleeve
  ];
}

export const sleeveCrops = (src, box) => sleeveBoxes(box).flatMap((b) => cardCrops(src, b, CROP_W, [b.angle]));

/** One straightened crop at a known angle, at good resolution (for OCR and the saved photo). */
export function cropCard(src, box, width = 900, angle = 0) {
  return cardCrops(src, box, width, [angle])[0];
}
export { makeCanvas };
