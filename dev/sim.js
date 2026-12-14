// Dev-only: simulated phone-camera frames to calibrate the scanner. Not part of the app.
import * as F from '../js/fingerprint.js';
import * as V from '../js/vision.js';

const TCGDEX = 'https://api.tcgdex.net/v2/en';

export function loadImg(url) {
  return new Promise((res, rej) => {
    const i = new Image();
    i.crossOrigin = 'anonymous';
    i.onload = () => res(i);
    i.onerror = () => rej(new Error(url));
    i.src = url;
  });
}

let seed = 7;
export const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const pick = (a, b) => a + rnd() * (b - a);

/** A 1080x1920 "video frame" with the card on a textured table. */
export function scene(card, o = {}) {
  const W = 1080, H = 1920;
  const c = F.makeCanvas(W, H);
  const ctx = c.getContext('2d');
  ctx.fillStyle = o.bg || '#5b4636';
  ctx.fillRect(0, 0, W, H);
  for (let i = 0; i < 400; i++) {
    ctx.fillStyle = `rgba(${rnd() * 60 | 0},${rnd() * 40 | 0},${rnd() * 30 | 0},0.25)`;
    ctx.fillRect(rnd() * W, rnd() * H, pick(20, 300), pick(2, 8));
  }
  const gw = W * 0.72, gh = gw / V.CARD_RATIO;
  const guide = o.guide || { x: (W - gw) / 2, y: (H - gh) / 2, w: gw, h: gh };
  const h = guide.h * (o.scale ?? pick(0.84, 0.97));
  const w = h * V.CARD_RATIO;
  ctx.save();
  ctx.translate(guide.x + guide.w / 2 + (o.dx ?? pick(-25, 25)), guide.y + guide.h / 2 + (o.dy ?? pick(-25, 25)));
  ctx.rotate(((o.rot ?? pick(-2.5, 2.5)) * Math.PI) / 180);
  ctx.filter = `brightness(${o.bright ?? pick(0.75, 1.15)}) contrast(${o.contrast ?? pick(0.85, 1.1)}) saturate(${pick(0.8, 1.2)}) blur(${o.blur ?? pick(0, 1.2)}px)`;
  if (o.persp) {
    // phone not square over the card: the far edge looks narrower (drawn in horizontal strips)
    const strips = 120;
    const sh = card.naturalHeight / strips;
    for (let i = 0; i < strips; i++) {
      const f = i / strips; // 0 top .. 1 bottom
      const k = 1 - o.persp * (1 - f) + o.persp / 2; // top narrower, keep mean width
      ctx.drawImage(card, 0, i * sh, card.naturalWidth, sh + 0.5, (-w * k) / 2, -h / 2 + f * h, w * k, h / strips + 0.6);
    }
  } else ctx.drawImage(card, -w / 2, -h / 2, w, h);
  if (o.sleeve) {
    // plastic over the card: a penny sleeve (barely bigger) or a toploader (3x4 in, thick
    // clear walls, the card resting at the bottom). Haze, bright plastic edges, reflections.
    ctx.filter = 'none';
    const k = h / 88; // px per mm
    const r = o.sleeve === 'toploader'
      ? { x0: -w / 2 - 6.5 * k, x1: w / 2 + 6.5 * k, y0: -h / 2 - 12 * k, y1: h / 2 + 2 * k, wall: 2.2 * k }
      : { x0: -w / 2 - 1.5 * k, x1: w / 2 + 1.5 * k, y0: -h / 2 - 1.5 * k, y1: h / 2 + 3 * k, wall: 0.4 * k };
    const rw = r.x1 - r.x0, rh = r.y1 - r.y0;
    ctx.fillStyle = `rgba(255,255,255,${o.haze ?? (o.sleeve === 'toploader' ? 0.12 : 0.07)})`;
    ctx.fillRect(r.x0, r.y0, rw, rh);
    ctx.strokeStyle = 'rgba(225,232,240,0.55)';
    ctx.lineWidth = r.wall;
    ctx.strokeRect(r.x0 + r.wall / 2, r.y0 + r.wall / 2, rw - r.wall, rh - r.wall);
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = Math.max(1, 0.35 * k);
    ctx.strokeRect(r.x0, r.y0, rw, rh);
    if (o.sleeve === 'toploader') ctx.strokeRect(r.x0 + r.wall, r.y0 + r.wall, rw - 2 * r.wall, rh - 2 * r.wall);
    // reflections: soft diagonal bands of the room light
    const bands = o.streaks ?? 2;
    for (let i = 0; i < bands; i++) {
      const cx = r.x0 + rw * pick(0.15, 0.85), cy = r.y0 + rh * pick(0.15, 0.85), bw = rw * pick(0.06, 0.18);
      const ang = pick(-0.9, -0.5);
      const gx = Math.cos(ang) * bw, gy = Math.sin(ang) * bw;
      const grad = ctx.createLinearGradient(cx - gx, cy - gy, cx + gx, cy + gy);
      const a = o.shine ?? pick(0.18, 0.4);
      grad.addColorStop(0, 'rgba(255,255,255,0)');
      grad.addColorStop(0.5, `rgba(255,255,255,${a})`);
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.save();
      ctx.beginPath();
      ctx.rect(r.x0, r.y0, rw, rh);
      ctx.clip();
      ctx.fillStyle = grad;
      ctx.fillRect(r.x0, r.y0, rw, rh);
      ctx.restore();
    }
  }
  if (o.finger) {
    // a thumb over the bottom-left edge
    ctx.filter = 'blur(3px)';
    ctx.fillStyle = '#c99a7d';
    ctx.beginPath();
    ctx.ellipse(-w / 2 + w * 0.05, h * 0.3, w * 0.13, h * 0.09, 0.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
  ctx.filter = 'none';
  if (o.defocus) {
    // the whole picture soft, like a camera that can't focus that close
    const tmp = F.makeCanvas(W, H);
    const t = tmp.getContext('2d');
    t.filter = `blur(${o.defocus}px)`;
    t.drawImage(c, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(tmp, 0, 0);
  }
  // colour cast (warm indoor light)
  ctx.globalCompositeOperation = 'multiply';
  ctx.fillStyle = o.cast || `rgb(255,${pick(225, 255) | 0},${pick(190, 255) | 0})`;
  ctx.fillRect(0, 0, W, H);
  ctx.globalCompositeOperation = 'source-over';
  if (o.glare) {
    const gx = W / 2 + pick(-150, 150), gy = H / 2 + pick(-250, 250);
    const r = ctx.createRadialGradient(gx, gy, 0, gx, gy, o.glare);
    r.addColorStop(0, 'rgba(255,255,255,1)');
    r.addColorStop(0.5, 'rgba(255,255,255,0.9)');
    r.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = r;
    ctx.fillRect(0, 0, W, H);
  }
  if (o.noise) {
    // sensor noise (dim room)
    const d = ctx.getImageData(0, 0, W, H);
    for (let i = 0; i < d.data.length; i += 4) {
      const n = (rnd() + rnd() + rnd() - 1.5) * o.noise * 2;
      d.data[i] += n; d.data[i + 1] += n; d.data[i + 2] += n;
    }
    ctx.putImageData(d, 0, 0);
  }
  return { canvas: c, guide };
}

export async function setCards(setId) {
  const s = await fetch(`${TCGDEX}/sets/${setId}`).then((r) => r.json());
  return s.cards.filter((c) => c.image).map((c) => ({ id: c.id, name: c.name, image: `${c.image}/low.webp`, high: `${c.image}/high.webp` }));
}

export { F, V };
