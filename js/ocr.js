// On-device OCR with Tesseract.js (WebAssembly).
//
// Why on-device: it's free with no quota and no API key to leak from a static site, and
// your photos never go to a third party. The cost is a one-time ~5 MB download (engine +
// English model) the first time you scan; the service worker caches it after that.
//
// Rather than reading the whole card (art, attacks, flavour text - mostly noise), we crop
// the two strips where the facts live, straight from the full-resolution photo:
//   - top strip  -> the name. It is the *tallest* text up there, so we pick the word with
//                   the biggest bounding box, not the longest one ("Charmeleon" in
//                   "Evolves from Charmeleon" is longer than "Charizard", but smaller).
//   - bottom strip -> the collector number ("4/102"). On modern cards it is ~1/80 of the
//                   card's height, so it is cropped from the original pixels, never from a
//                   downscaled copy.
// (Tesseract's own `rectangle` option gave garbage on canvas input in testing; cropping
// ourselves is reliable.)

import { cropToCanvas } from './image.js';
import { parseCollectorNumber, buildNameIndex, matchNameInText } from './pricing.js';

const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
let workerPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load the OCR engine (are you offline?)'));
    document.head.append(s);
  });
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      await loadScript(TESSERACT_URL);
      return window.Tesseract.createWorker('eng');
    })().catch((e) => {
      workerPromise = null;
      throw e;
    });
  }
  return workerPromise;
}

/** Start downloading the engine while the user is still taking the photo. */
export const warmUp = () => getWorker().catch(() => {});

// Words printed near the name that are never the name itself.
const STOP = new Set(
  'basic stage stage1 stage2 hp evolves from put on the pokemon pokémon trainer item supporter stadium energy tool ability rule box lv level tera restored mega break prism star radiant baby'.split(' '),
);

/** Picks the name from Tesseract's words: tallest confident word that looks like a name. */
export function guessName(words) {
  const cands = [];
  for (const w of words || []) {
    const h = w.bbox.y1 - w.bbox.y0;
    // "Charizard@X" -> "Charizard", "X";  "LugiaV" -> "Lugia"
    for (let part of w.text.split(/[^A-Za-zÀ-ÿ'’.\-]+/)) {
      part = part.replace(/^[^A-Za-zÀ-ÿ]+|[^A-Za-zÀ-ÿ]+$/g, '').replace(/(?<=[a-z])(V|VMAX|VSTAR|EX|GX)$/, '');
      if (part.length < 3 || STOP.has(part.toLowerCase())) continue;
      if (!/[aeiouy]/i.test(part)) continue; // OCR noise like "YEE" survives, "BRK" doesn't
      cands.push({ text: part, h, conf: w.confidence });
    }
  }
  const confident = cands.filter((c) => c.conf >= 50);
  const pool = confident.length ? confident : cands;
  pool.sort((a, b) => b.h - a.h || b.text.length - a.text.length);
  return pool[0]?.text || '';
}

async function recognize(worker, canvas, psm, whitelist = '') {
  await worker.setParameters({ tessedit_char_whitelist: whitelist, tessedit_pageseg_mode: psm });
  return (await worker.recognize(canvas)).data;
}

let nameIndex = null;
async function getNameIndex() {
  if (!nameIndex) {
    nameIndex = fetch('assets/card-names.json')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('no names'))))
      .then(buildNameIndex)
      .catch(() => (nameIndex = null));
  }
  return nameIndex;
}

const titleCase = (w) => w.charAt(0).toUpperCase() + w.slice(1);

export async function readCard(img, onStatus = () => {}, { quick = false } = {}) {
  onStatus('Loading text recognition…');
  const [worker, index] = await Promise.all([getWorker(), getNameIndex()]);
  const findName = (texts) => {
    if (index) {
      const m = matchNameInText(texts.join('\n'), index);
      if (m) return titleCase(m.word);
    }
    return '';
  };

  onStatus('Reading the name…');
  // Two layouts, two scales: OCR on stylised titles is unstable, and each pass is ~1 s.
  const top = await recognize(worker, cropToCanvas(img, { top: 0.02, height: 0.11 }, 1300), '6');
  let name = findName([top.text]);
  if (!name) {
    const sparse = await recognize(worker, cropToCanvas(img, { top: 0, height: 0.15 }, 1800), '11');
    name = findName([top.text, sparse.text]) || guessName(top.words) || guessName(sparse.words);
  }

  onStatus('Reading the card number…');
  const bottomCrop = cropToCanvas(img, { top: 0.86, height: 0.14 }, 2400);
  const bottom = await recognize(worker, bottomCrop, '11');
  let num = parseCollectorNumber(bottom.text);
  if (!num) {
    const strict = await recognize(worker, bottomCrop, '11', '0123456789/ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    num = parseCollectorNumber(strict.text);
  }
  if (!num && !quick) {
    // The card may not fill the frame: look for the number anywhere. (The scanner skips this:
    // its crop is exactly the card, and it will simply try again on the next frame.)
    onStatus('Looking for the number on the whole card…');
    const full = await recognize(worker, cropToCanvas(img, { top: 0, height: 1 }, 2000), '11');
    num = parseCollectorNumber(full.text);
    if (!name) name = findName([full.text]) || guessName(full.words);
  }

  return {
    name,
    nameLine: top.text.split('\n').find((l) => name && l.toLowerCase().includes(name.toLowerCase())) || name,
    number: num?.number || '',
    total: num?.total || '',
    debug: { top: top.text, bottom: bottom.text },
  };
}

// ---------------------------------------------------------------- Magic

/**
 * "MKM • EN", "0123 R", "123/280 C": the set code and collector number printed at the bottom
 * left of Magic cards since 2019 (older cards have neither: then only the name is read).
 */
export function parseMtgInfo(text) {
  const t = String(text || '').toUpperCase().replace(/[|]/g, '/');
  // "MKM • EN": the dot is read as «, *, · ... or nothing
  const set = t.match(/\b([A-Z0-9]{3,5})\s*[^A-Z0-9\s]{0,2}\s*(?:EN|EM|FN|EH)\b/)?.[1] || '';
  // The number: "123/280 C" (2019-2022), "C 0123" (2023 on: rarity first, four digits).
  const num =
    t.match(/\b(\d{1,4})\s*\/\s*\d{1,4}\b/) ||
    t.match(/\b[CURMSLTP]\s+(\d{3,4})\b/) ||
    t.match(/\b(\d{1,4})\s+[CURMSLTP]\b/) ||
    t.match(/\b(\d{4})\b/);
  return { set: /\d/.test(set) && !/[A-Z]/.test(set) ? '' : set.toLowerCase(), number: num ? String(Number(num[1])) : '' };
}

/** Cleans an OCR'd Magic title line down to the words of the name. */
export function mtgNameFrom(text) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/[^A-Za-zÀ-ÿ ,'’\-]/g, ' ').replace(/\s+/g, ' ').trim());
  const best = lines.sort((a, b) => b.replace(/[^A-Za-z]/g, '').length - a.replace(/[^A-Za-z]/g, '').length)[0] || '';
  // drop stray one- or two-letter bits at the ends (mana symbols read as letters)
  return best.replace(/^(?:\S{1,2} )+/, '').replace(/(?: \S{1,2})+$/, '').trim();
}

/** Reads a Magic card: the name (top left) and the set code and number (bottom left). */
export async function readMtgCard(img, onStatus = () => {}) {
  onStatus('Loading text recognition…');
  const worker = await getWorker();
  onStatus('Reading the name…');
  // Generous strips: the outline found may be the card's edge or the inside of its black
  // border (~4% in), and in a sleeve a little outside. The title bar, left of the mana cost:
  const top = await recognize(worker, cropToCanvas(img, { top: 0, height: 0.11, left: 0.04, width: 0.7 }, 1400), '6');
  const name = mtgNameFrom(top.text);
  onStatus('Reading the set and number…');
  const bottom = await recognize(worker, cropToCanvas(img, { top: 0.885, height: 0.115, left: 0, width: 0.52 }, 1600), '6');
  const info = parseMtgInfo(bottom.text);
  return { name, set: info.set, number: info.number, debug: { top: top.text, bottom: bottom.text } };
}

/** PSA cert numbers are 7-9 digits, printed on the slab label. */
export async function readCert(img, onStatus = () => {}) {
  onStatus('Loading text recognition…');
  const worker = await getWorker();
  onStatus('Reading the label…');
  const data = await recognize(worker, cropToCanvas(img, { top: 0, height: 1 }, 2000), '11');
  const text = data.text.replace(/(?<=\d)[oO]|[oO](?=\d)/g, '0');
  const certs = [...text.matchAll(/(?<!\d)(\d{7,9})(?!\d)/g)].map((m) => m[1]);
  const grade = text.match(/\b(?:GEM\s*MT|MINT|NM-MT|NM|EX-MT|EX|VG-EX|VG|GOOD|FR|PR)\b[^\d]{0,6}(10|[1-9](?:\.5)?)\b/i);
  return { cert: certs.sort((a, b) => b.length - a.length)[0] || '', grade: grade?.[1] || '', debug: data.text };
}
