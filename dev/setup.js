// Dev-only: mock GitHub + fake camera in one call, for testing in a desktop browser.
import { installMockGitHub } from './mockgh.js';
import * as S from './sim.js';

export async function setup({ items = [], collections = [], snapshots = [] } = {}) {
  window.__gh = installMockGitHub({
    files: {
      'data/collection.json': JSON.stringify({ version: 2, items, collections }),
      'data/prices.json': JSON.stringify({ cards: {} }),
      'data/history.json': JSON.stringify({ version: 1, snapshots }),
    },
  });
  localStorage.setItem('binder.settings', JSON.stringify({ owner: 'o', repo: 'r', branch: 'main', token: 'test' }));
  const store = await import('../js/store.js');
  await store.load();

  // Fake camera: a 1080x1920 canvas stream showing window.__cam.scene (or an empty table).
  const cam = document.createElement('canvas');
  cam.width = 1080;
  cam.height = 1920;
  const ctx = cam.getContext('2d');
  const empty = S.scene(document.createElement('canvas'), { scale: 0.0001 }).canvas;
  window.__cam = { scene: null };
  setInterval(() => ctx.drawImage(window.__cam.scene || empty, 0, 0), 80);
  navigator.mediaDevices.getUserMedia = async () => cam.captureStream(15);
  window.__statusLog = [];
  setInterval(() => {
    const s = document.querySelector('#status')?.textContent;
    if (s && window.__statusLog.at(-1) !== s) window.__statusLog.push(s);
  }, 100);
  return store;
}

/** The on-screen guide mapped into camera pixels (call while the scanner is open). */
export function guideInVideo() {
  const v = document.querySelector('#cam'), g = document.querySelector('#guide');
  const r = v.getBoundingClientRect(), gr = g.getBoundingClientRect();
  const scale = Math.max(r.width / v.videoWidth, r.height / v.videoHeight);
  const ox = (r.width - v.videoWidth * scale) / 2, oy = (r.height - v.videoHeight * scale) / 2;
  return { x: (gr.left - r.left - ox) / scale, y: (gr.top - r.top - oy) / scale, w: gr.width / scale, h: gr.height / scale };
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export { S };
