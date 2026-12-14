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
  ctx.drawImage(card, -w / 2, -h / 2, w, h);
  ctx.restore();
  ctx.filter = 'none';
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
  return { canvas: c, guide };
}

export async function setCards(setId) {
  const s = await fetch(`${TCGDEX}/sets/${setId}`).then((r) => r.json());
  return s.cards.filter((c) => c.image).map((c) => ({ id: c.id, name: c.name, image: `${c.image}/low.webp`, high: `${c.image}/high.webp` }));
}

export { F, V };
