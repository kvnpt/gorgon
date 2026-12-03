// The pages of a scanned PDF as pictures, in the Worker (no canvas there).
//
// A scan's PDF (Adobe Scan, a phone's document scanner, a copier) is a
// picture per page with, at most, an invisible text layer. So a page is made
// by drawing the pictures it paints where it paints them: pdf.js (unpdf's
// serverless build) decodes them (JPEG, JBIG2, CCITT, Flate…) and gives the
// operator list, whose transforms say where each goes, turned or flipped
// (Adobe Scan keeps a portrait page as a landscape JPEG, turned). A page
// whose pictures cover little of it is typeset, not scanned: null, and the
// editor renders that PDF in the browser as before.
//
// Also here: a page or a line of it as a JPEG (jpeg-js), as the editor makes
// them with a canvas (public/scan.js toBlob, lineJpeg).

import { getDocumentProxy, getResolvedPDFJS, registerImageDecoders } from 'unpdf';
import jpeg from 'jpeg-js';

export const MAX_W = 2400;          // as public/scan.js: pages at most this wide
const MAX_READ_W = 2576;            // the reader's longest side
const MIN_COVER = 0.6;              // of the page, for it to count as a scan

const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

function objectOf(page, id) {
  const objs = id.startsWith('g_') ? page.commonObjs : page.objs;
  return new Promise((resolve) => objs.get(id, resolve));
}

// pdf.js image data as a picture to sample: { width, height, ch, at(i) }
// (no copy: a page's picture can be tens of MB, and a Worker has 128)
function sourceOf(img, ImageKind) {
  const { data, width, height, kind } = img;
  if (!data) return null;
  if (kind === ImageKind.RGBA_32BPP) return { width, height, data, ch: 4 };
  if (kind === ImageKind.RGB_24BPP) return { width, height, data, ch: 3 };
  if (kind === ImageKind.GRAYSCALE_1BPP) {
    // One bit a pixel, rows padded to a byte: spread to one byte a pixel
    const row = Math.ceil(width / 8);
    const out = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) out[y * width + x] = (data[y * row + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
    }
    return { width, height, data: out, ch: 1 };
  }
  return null;
}

// Draw a picture into the page through its transform (the unit square to
// device pixels), sampling it bilinearly from the page's side
function paint(page, img, T) {
  const { width: W, height: H, data } = page;
  const { width: w, height: h, data: src, ch } = img;
  const det = T[0] * T[3] - T[1] * T[2];
  if (Math.abs(det) < 1e-9) return 0;
  // device -> unit square
  const inv = [T[3] / det, -T[1] / det, -T[2] / det, T[0] / det];
  const xs = [T[4], T[0] + T[4], T[2] + T[4], T[0] + T[2] + T[4]];
  const ys = [T[5], T[1] + T[5], T[3] + T[5], T[1] + T[3] + T[5]];
  const x0 = Math.max(0, Math.floor(Math.min(...xs)));
  const x1 = Math.min(W, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys)));
  const y1 = Math.min(H, Math.ceil(Math.max(...ys)));
  let covered = 0;
  for (let y = y0; y < y1; y++) {
    const dy = y + 0.5 - T[5];
    for (let x = x0; x < x1; x++) {
      const dx = x + 0.5 - T[4];
      const u = inv[0] * dx + inv[2] * dy;
      const v = inv[1] * dx + inv[3] * dy;
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;
      // The picture's first row is at the top of the unit square (v = 1)
      const fx = Math.min(w - 1, Math.max(0, u * w - 0.5));
      const fy = Math.min(h - 1, Math.max(0, (1 - v) * h - 0.5));
      const ix = fx | 0, iy = fy | 0;
      const ax = fx - ix, ay = fy - iy;
      const jx = Math.min(w - 1, ix + 1), jy = Math.min(h - 1, iy + 1);
      const a = (iy * w + ix) * ch, b = (iy * w + jx) * ch, c = (jy * w + ix) * ch, d = (jy * w + jx) * ch;
      const mix = (k) => (src[a + k] * (1 - ax) + src[b + k] * ax) * (1 - ay) + (src[c + k] * (1 - ax) + src[d + k] * ax) * ay;
      const o = (y * W + x) * 4;
      const alpha = ch === 4 ? mix(3) / 255 : 1;
      for (let k = 0; k < 3; k++) data[o + k] = data[o + k] * (1 - alpha) + mix(ch === 1 ? 0 : k) * alpha;
      covered++;
    }
  }
  return covered;
}

/**
 * Page n (from 1) of a PDF as RGBA pixels, MAX_W wide: { n, of, width,
 * height, data }. Null when the page is not a scan (too little picture on
 * it), or there is no such page. The document is opened for the one page
 * and gone before this resolves: pdf.js holds on to the decoded pictures
 * while it is open, and a Worker has 128 MB.
 */
export async function pdfPage(bytes, n) {
  registerImageDecoders();
  const { OPS, ImageKind } = await getResolvedPDFJS();
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { isOffscreenCanvasSupported: false, isImageDecoderSupported: false });
  let out = null;
  try {
    const of = pdf.numPages;
    if (n < 1 || n > of) return null;
    const page = await pdf.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: MAX_W / base.width });
    const W = Math.round(vp.width);
    const H = Math.round(vp.height);
    out = { n, of, width: W, height: H, data: new Uint8ClampedArray(W * H * 4).fill(255) };
    const list = await page.getOperatorList();
    let ctm = [1, 0, 0, 1, 0, 0];
    const stack = [];
    let covered = 0;
    for (let i = 0; i < list.fnArray.length; i++) {
      const fn = list.fnArray[i];
      const args = list.argsArray[i];
      if (fn === OPS.save) stack.push(ctm);
      else if (fn === OPS.restore) ctm = stack.pop() || ctm;
      else if (fn === OPS.transform) ctm = mul(ctm, args);
      else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm); if (args?.[0]) ctm = mul(ctm, args[0]); }
      else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
      else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
        const img = fn === OPS.paintInlineImageXObject ? args[0] : await objectOf(page, args[0]);
        const src = img && sourceOf(img, ImageKind);
        if (!src) continue;
        covered += paint(out, src, mul(vp.transform, ctm));
      }
    }
    if (covered < W * H * MIN_COVER) out = null;
  } finally {
    await pdf.loadingTask.destroy();
  }
  return out;
}

/** How many pages a PDF has (0 when it can't be opened) */
export async function pdfPageCount(bytes) {
  const pdf = await getDocumentProxy(new Uint8Array(bytes), { isOffscreenCanvasSupported: false, isImageDecoderSupported: false }).catch(() => null);
  if (!pdf) return 0;
  const n = pdf.numPages;
  await pdf.loadingTask.destroy();
  return n;
}

/** A page's pixels as a JPEG (as the editor keeps them) */
export const pageJpeg = (img) => jpeg.encode(img, 82).data;

/**
 * A line of a page as a JPEG, level (its slant taken out), at most
 * MAX_READ_W on its long side: as public/scan.js lineJpeg draws it.
 */
export function lineJpeg(img, line) {
  const W = img.width;
  const h = Math.max(1, line.y1 - line.y0);
  const s = Math.min(1, MAX_READ_W / Math.max(W, h));
  const w = Math.round(W * s);
  const oh = Math.max(1, Math.round(h * s));
  const out = new Uint8ClampedArray(w * oh * 4);
  const sk = line.skew || 0;
  for (let y = 0; y < oh; y++) {
    for (let x = 0; x < w; x++) {
      const px = (x + 0.5) / s;
      // Level in the strip: the page sheared by the slant about its middle
      const py = (y + 0.5) / s + line.y0 + sk * (px - W / 2);
      const ix = Math.min(W - 1, px | 0);
      const iy = Math.round(py);
      const o = (y * w + x) * 4;
      if (iy < 0 || iy >= img.height) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 255; continue; }
      const i = (iy * W + ix) * 4;
      out[o] = img.data[i]; out[o + 1] = img.data[i + 1]; out[o + 2] = img.data[i + 2]; out[o + 3] = 255;
    }
  }
  return jpeg.encode({ width: w, height: oh, data: out }, 85).data;
}
