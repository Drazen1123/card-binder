// Photo handling, all on the phone before anything is uploaded.
//
// An iPhone photo is 3-6 MB HEIC/JPEG at 4032x3024. Committing that to git for every card
// would bloat the repo (git keeps every version forever) and make the grid slow to load.
// So each photo is stored twice, small: a 1600px JPEG for the detail view (~250 KB) and a
// 480px thumbnail for the grid (~40 KB). OCR reads crops of the original, which are never saved.

export async function loadImage(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  await img.decode(); // the browser applies the EXIF rotation when it draws the image
  return { img, url };
}

export function drawScaled(img, maxSide) {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export const toJpeg = (canvas, quality = 0.82) =>
  new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode the photo'))), 'image/jpeg', quality),
  );

/**
 * Crops a region (fractions of the image) from the ORIGINAL pixels and scales it to
 * `targetWidth` wide, for OCR. Small print needs the source resolution, not a thumbnail.
 */
export function cropToCanvas(img, { top = 0, height = 1, left = 0, width = 1 }, targetWidth = 1800) {
  const W = img.naturalWidth || img.width;
  const H = img.naturalHeight || img.height;
  const sx = left * W;
  const sy = top * H;
  const sw = width * W;
  const sh = height * H;
  // Never scale above 3x (blurry) or make a canvas iOS refuses (>16 MP).
  let scale = Math.min(targetWidth / sw, 3);
  scale = Math.min(scale, Math.sqrt(16e6 / (sw * sh)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export async function processPhoto(file) {
  const { img, url } = await loadImage(file);
  const [full, thumb] = await Promise.all([toJpeg(drawScaled(img, 1600), 0.82), toJpeg(drawScaled(img, 480), 0.78)]);
  return { img, previewUrl: url, full, thumb };
}
