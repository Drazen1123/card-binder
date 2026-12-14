// Frame analysis for the live scanner: is there a card in the guide, and is the picture
// good enough to recognise? Everything here runs on a small (~360 px) copy of the frame,
// so it costs a few milliseconds and can run several times a second on a phone.
//
// The guide box on screen tells us roughly where the card is, so we don't need a general
// "find a rectangle anywhere" detector (that is what OpenCV is for, and OpenCV.js is an
// 8 MB download). We only look for the card's four edges near the guide's edges.

import { makeCanvas, drawRegion } from './fingerprint.js';

export const CARD_RATIO = 63 / 88;
const PAD = 0.16; // analyse the guide plus 16% on each side, so a slightly-off card is still found

export const MESSAGES = {
  nocard: 'Hold a card inside the frame',
  far: 'Move closer',
  close: 'Move back a little',
  center: 'Center the card in the frame',
  dark: 'Too dark — find more light',
  glare: 'Glare — tilt the card away from the light',
  blur: 'Blurry — hold still',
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
const GRAD_T = 40; // Sobel magnitude ~ a 10-level brightness step
const MIN_COV = 0.5;

/** Coverage of the line at `pos` (+ slope * offset) between a0 and a1 along the other axis. */
function coverage(grad, W, H, pos, slope, a0, a1, vertical) {
  let hit = 0, n = 0;
  const mid = (vertical ? H : W) / 2; // a line's pos is where it crosses the middle of the frame
  const lim = vertical ? W : H;
  const step = vertical ? 1 : W;
  for (let a = Math.max(1, Math.round(a0)); a < Math.min(vertical ? H - 1 : W - 1, a1); a += 2) {
    n++;
    const p = Math.round(pos + slope * (a - mid));
    if (p < 1 || p >= lim - 1) continue;
    const i = vertical ? a * W + p : p * W + a;
    if (grad[i] > GRAD_T || grad[i - step] > GRAD_T || grad[i + step] > GRAD_T) hit++;
  }
  return n ? hit / n : 0;
}

/**
 * Candidate edge lines between `from` and `to`: positions where coverage peaks above
 * MIN_COV, strongest few. Several, because a card has inner frames and a table can have
 * long straight grain; analyzeFrame picks the set of four that forms a card.
 */
function edgeCandidates(grad, W, H, from, to, a0, a1, vertical) {
  const scored = [];
  for (let p = from; p < to; p++) {
    let cov = 0, slope = 0;
    for (const s of SLOPES) {
      const c = coverage(grad, W, H, p, s, a0, a1, vertical);
      if (c > cov) {
        cov = c;
        slope = s;
      }
    }
    scored.push({ pos: p, slope, cov });
  }
  const peaks = scored.filter((e, k) => e.cov >= MIN_COV && e.cov >= (scored[k - 1]?.cov ?? 0) && e.cov > (scored[k + 1]?.cov ?? 0));
  // Refine the slope of each peak in finer steps, so long tilted edges stay on the line.
  for (const e of peaks) {
    for (const ds of [-0.02, -0.01, 0.01, 0.02]) {
      const c = coverage(grad, W, H, e.pos, e.slope + ds, a0, a1, vertical);
      if (c > e.cov) Object.assign(e, { cov: c, slope: e.slope + ds });
    }
  }
  return peaks.sort((a, b) => b.cov - a.cov).slice(0, 24);
}
/**
 * Looks at the guide area of a video frame.
 * guide: {x, y, w, h} in source pixels (the on-screen guide mapped onto the video).
 * Returns { status, box } - box is the card's bounding box in source pixels when found.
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
  // Coarse search in the middle half of the other axis (which a card in the guide always spans).
  const Ls = edgeCandidates(gxA, W, H, 2, Math.round(W * 0.42), H * 0.25, H * 0.75, true);
  const Rs = edgeCandidates(gxA, W, H, Math.round(W * 0.58), W - 2, H * 0.25, H * 0.75, true);
  const Ts = edgeCandidates(gyA, W, H, 2, Math.round(H * 0.42), W * 0.25, W * 0.75, false);
  const Bs = edgeCandidates(gyA, W, H, Math.round(H * 0.58), H - 2, W * 0.25, W * 0.75, false);
  if (!Ls.length || !Rs.length || !Ts.length || !Bs.length) return { status: 'nocard' };

  // Pick the four lines that form a card: right proportions, and each edge running (nearly)
  // the full length between the other two - stray straight lines on a table don't close
  // into a rectangle. Among valid ones the largest wins (the outer edge, not an inner frame).
  const kx = sw / W, ky = sh / H;
  // An edge of the card runs from corner to corner: check the whole length AND each end, so
  // two lines that merely have the right distance apart (a line in the artwork plus a line
  // on the table) don't pass for the top and bottom.
  const span = (grad, e, a0, a1, vertical) => {
    const len = a1 - a0;
    // inset 8%: on a card tilted ~10 degrees each edge ends ~6% short of the box line at one end
    return coverage(grad, W, H, e.pos, e.slope, a0 + len * 0.08, a1 - len * 0.08, vertical);
  };
  // How far a line keeps going past a corner (in px along the line), tolerating 1-px gaps.
  const runPast = (grad, e, corner, dir, vertical) => {
    const lim = vertical ? H : W;
    const mid = (vertical ? H : W) / 2;
    const step = vertical ? 1 : W;
    let run = 0, gap = 0;
    for (let a = Math.round(corner + dir * 3); a > 1 && a < lim - 1 && gap <= 2; a += dir) {
      const p = Math.round(e.pos + e.slope * (a - mid));
      if (p < 1 || p >= (vertical ? W : H) - 1) break;
      const i = vertical ? a * W + p : p * W + a;
      if (grad[i] > GRAD_T || grad[i - step] > GRAD_T || grad[i + step] > GRAD_T) {
        run += 1 + gap;
        gap = 0;
      } else gap++;
    }
    return run;
  };
  // Where line e (pos/slope about the frame middle) meets line f of the other direction.
  const meet = (e, f, eVertical) => {
    const across = eVertical ? f.pos + f.slope * (e.pos - W / 2) : f.pos + f.slope * (e.pos - H / 2);
    return across; // coordinate along e where f crosses it (approximate, fine for small tilts)
  };
  // A card's edge stops at its corners. If a side keeps going past the top or bottom line
  // (or top/bottom past a side), that line is a line *in* the card, not its edge. A finger
  // over an edge only makes it stop short, which is allowed.
  const overrun = (L, R, T, B) => {
    const maxV = (B.pos - T.pos) * 0.035;
    // Only the sides are checked: the box's sides are found reliably, and a wrong top/bottom
    // pair always leaves a side running past one of them. (Top and bottom lines can line up
    // with wood grain or a table edge and seem to "run on", so they'd give false alarms.)
    return (
      runPast(gxA, L, meet(L, T, true), -1, true) > maxV ||
      runPast(gxA, L, meet(L, B, true), 1, true) > maxV ||
      runPast(gxA, R, meet(R, T, true), -1, true) > maxV ||
      runPast(gxA, R, meet(R, B, true), 1, true) > maxV
    );
  };
  let best = null;
  for (const L of Ls) for (const R of Rs) {
    const bw = R.pos - L.pos;
    const hPred = (bw * kx) / CARD_RATIO / ky; // the height a card this wide must have
    if (hPred < 40) continue;
    for (const T of Ts) for (const B of Bs) {
      const bh = B.pos - T.pos;
      if (Math.abs(bh - hPred) > hPred * 0.035) continue;
      const area = bw * bh;
      if (best && area < best.area * 0.97) continue;
      const full = Math.min(
        span(gxA, L, T.pos, B.pos, true),
        span(gxA, R, T.pos, B.pos, true),
        span(gyA, T, L.pos, R.pos, false),
        span(gyA, B, L.pos, R.pos, false),
      );
      if (full < 0.6 || overrun(L, R, T, B)) continue;
      if (!best || area > best.area * 1.03 || full > best.full) best = { L, R, T, B, area, full };
    }
  }
  if (!best) return { status: 'nocard' };
  const left = best.L.pos, right = best.R.pos, top = best.T.pos, bottom = best.B.pos;
  const toSrc = (bx, by) => ({ x: sx + (bx / W) * sw, y: sy + (by / H) * sh });
  const guideH = H / (1 + 2 * PAD);

  const bw = right - left;
  const bh = bottom - top;
  const ratio = (bw * (sw / W)) / (bh * (sh / H));
  if (Math.abs(ratio - CARD_RATIO) > 0.1 || bh < guideH * 0.45) return { status: bh < guideH * 0.6 && Math.abs(ratio - CARD_RATIO) < 0.1 ? 'far' : 'nocard' };

  const a = toSrc(left, top);
  const b = toSrc(right, bottom);
  // Tilt, from the four edges' slopes (in source pixels). x = pos + s*y on the sides,
  // y = pos + s*x on top and bottom; a card turned clockwise by t has s = -tan t on the sides.
  const angle =
    ((Math.atan((-best.L.slope * kx) / ky) + Math.atan((-best.R.slope * kx) / ky) + Math.atan((best.T.slope * ky) / kx) + Math.atan((best.B.slope * ky) / kx)) / 4) *
    (180 / Math.PI);
  const box = { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y, angle };
  const m = 3;
  // Touching the edge of the analysed area: too big, or just off to one side?
  if (left < m + 2 || top < m + 2 || right > W - m - 3 || bottom > H - m - 3) return { status: bh > guideH * 1.02 ? 'close' : 'center', box };
  if (bh < guideH * 0.72) return { status: 'far', box };
  const cx = (left + right) / 2 / W, cy = (top + bottom) / 2 / H;
  if (Math.abs(cx - 0.5) > 0.12 || Math.abs(cy - 0.5) > 0.12) return { status: 'center', box };

  // Light, glare and sharpness, measured inside the card only.
  let sum = 0, bright = 0, n = 0;
  let lapSum = 0, lapSq = 0, lapN = 0;
  for (let y = top + 3; y < bottom - 3; y++) {
    for (let x = left + 3; x < right - 3; x++) {
      const v = g[y * W + x];
      sum += v;
      if (v > 247) bright++;
      n++;
      if (y > top + 4 && y < bottom - 4 && x > left + 4 && x < right - 4) {
        const lap = 4 * v - g[(y - 1) * W + x] - g[(y + 1) * W + x] - g[y * W + x - 1] - g[y * W + x + 1];
        lapSum += lap;
        lapSq += lap * lap;
        lapN++;
      }
    }
  }
  const mean = sum / n;
  const sharp = lapSq / lapN - (lapSum / lapN) ** 2; // variance of the Laplacian
  const metrics = { mean: Math.round(mean), glare: +(bright / n).toFixed(3), sharp: Math.round(sharp) };
  if (mean < 45) return { status: 'dark', box, metrics };
  if (bright / n > 0.025) return { status: 'glare', box, metrics };
  if (sharp < 70) return { status: 'blur', box, metrics };
  return { status: 'ok', box, metrics };
}

/**
 * A hand-held card is rarely level, and matching falls apart past ~4 degrees. Measuring the
 * tilt from the edges proved unreliable (the card's own inner frame looks like an edge too),
 * so the card is straightened at several angles and the matcher keeps whichever fits best.
 * analyzeFrame measures each edge across the middle of the card, so for a card turned by t
 * its box is the card's size stretched by 1/cos t; the real size is box * cos t.
 */
export const ANGLES = [0, -3, 3, -6, 6, -9, 9];

export function cardCrops(src, box, width = 240, angles = box.angle != null ? [box.angle, box.angle - 2, box.angle + 2, ...ANGLES] : ANGLES) {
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
    return out;
  });
}

/** One straightened crop at a known angle, at good resolution (for OCR and the saved photo). */
export function cropCard(src, box, width = 900, angle = 0) {
  return cardCrops(src, box, width, [angle])[0];
}
export { makeCanvas };
