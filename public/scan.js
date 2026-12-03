// Gorgon — transcription mode: a scanned score beside the transcription
// GPL-3.0
//
// A scan (photos or a PDF of a printed or handwritten score) is cut into its
// lines, and each line of the scan is shown above the notes written for it,
// so the two can be read one against the other and corrected with the pad.
//
// Where things live:
//   score.scan = { pages: [{ id, w, h, skew? }], lines: [{ page, y0, y1, skew? }] }
//     in the score itself (saved and synced like the rest). A line written
//     on a slant has skew, its rise per pixel across (dy/dx): y0 and y1
//     are then where its cuts cross the middle of the page;
//   { type: 'scanline', line: k } elements in score.elements, where line k
//     of the scan starts (app.js). They draw nothing outside transcription
//     mode and never print, so the score reflows as usual;
//   the page pictures, in this browser's IndexedDB (gorgon-scans), by page
//     id. They stay on the device that imported them: another device shows
//     the lines as blank strips.

import { detectLines as detectIn, musicTop as musicIn, skewAt, linesFromPages, headingLines } from './lines.js';

const DB_NAME = 'gorgon-scans';
const STORE = 'pages';
const MAX_W = 2400;          // pages are kept at most this wide (px): the small
                             // signs need the pixels, and the reader takes
                             // pictures up to 2576 px on the long edge
const MAX_READ_W = 2576;
const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/';

const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Page pictures (IndexedDB)
// ---------------------------------------------------------------------------

let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch(() => null);
  }
  return dbp;
}

async function idb(mode, fn) {
  const d = await db();
  if (!d) return null;
  return new Promise((resolve) => {
    const tx = d.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result ?? null);
    tx.onerror = tx.onabort = () => resolve(null);
  });
}

const putPage = (id, blob) => idb('readwrite', s => s.put(blob, id));
const getPage = (id) => idb('readonly', s => s.get(id));
export const deletePage = (id) => idb('readwrite', s => s.delete(id));

// Object URLs of the pages this browser holds: id -> url, or null if absent
const urls = new Map();

export function pageUrl(id) { return urls.get(id) || null; }

/** Load the pictures of a scan's pages. Resolves true if any new one came in. */
export async function loadPages(scan) {
  let got = false;
  for (const p of scan?.pages || []) {
    if (urls.has(p.id)) continue;
    urls.set(p.id, null);
    const blob = await getPage(p.id) || await fetchFile(p.id);
    if (blob) { urls.set(p.id, URL.createObjectURL(blob)); got = true; }
  }
  return got;
}

// ---------------------------------------------------------------------------
// The account's copy (lib/files.js): signed in, the pictures and the file
// they came from are sent once, so the account's other devices can fetch
// them. Signed out, these find nothing and the pictures stay on this device.
// ---------------------------------------------------------------------------

const FILES = '/api/admin/files';
const call = (path, opts = {}) => fetch(FILES + path, { cache: 'no-store', redirect: 'manual', credentials: 'same-origin', ...opts }).catch(() => null);

/** A picture or file this device lacks, from the account (then kept here) */
async function fetchFile(id) {
  const res = await call('/' + encodeURIComponent(id), { cache: 'default' });
  if (!res || !res.ok) return null;
  const blob = await res.blob().catch(() => null);
  if (blob?.size) await putPage(id, blob);
  return blob?.size ? blob : null;
}

/** The scan's files: its pages and the files they came from */
const filesOf = (scan) => [
  ...(scan?.pages || []).map(p => ({ id: p.id, name: '' })),
  ...(scan?.sources || []).map(s => ({ id: s.id, name: s.name || '' })),
];

const sent = new Set();     // ids the account has, as far as this page knows
/**
 * Send the account whichever of this scan's files it lacks and this device
 * holds. Resolves { sent, missing } (missing: on neither), or null when not
 * signed in.
 */
export async function sendFiles(scan) {
  const want = filesOf(scan).filter(f => !sent.has(f.id));
  if (!want.length) return { sent: 0, missing: 0 };
  const res = await call('');
  if (!res || !res.ok) return null;
  const { files = [] } = await res.json().catch(() => ({}));
  for (const f of files) sent.add(f.id);
  let n = 0, missing = 0;
  for (const f of want) {
    if (sent.has(f.id)) continue;
    const blob = await getPage(f.id);
    if (!blob) { missing++; continue; }
    const put = await call('/' + encodeURIComponent(f.id), {
      method: 'PUT',
      headers: { 'content-type': blob.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(f.name) },
      body: blob,
    });
    if (!put) return { sent: n, missing, failed: true };
    if (put.status === 401 || put.type === 'opaqueredirect') return null;
    if (!put.ok) return { sent: n, missing, failed: true, full: put.status === 507 };
    sent.add(f.id);
    n++;
  }
  return { sent: n, missing };
}

/** Forget a page or file here and in the account (kept there while another score uses it) */
export async function deleteFile(id, doc = '') {
  await deletePage(id);
  const u = urls.get(id);
  if (u) URL.revokeObjectURL(u);
  urls.delete(id);
  sent.delete(id);
  await call('/' + encodeURIComponent(id) + (doc ? '?doc=' + encodeURIComponent(doc) : ''), { method: 'DELETE' });
}

/** The file a scan came from, to save: { blob, name } or null */
export async function sourceFile(src) {
  const blob = await getPage(src.id) || await fetchFile(src.id);
  return blob ? { blob, name: src.name || 'scan.pdf' } : null;
}

// ---------------------------------------------------------------------------
// Import: image files and PDFs become page canvases
// ---------------------------------------------------------------------------

function fitCanvas(src, w, h) {
  const scale = Math.min(1, MAX_W / w);
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

async function imageCanvas(file) {
  // createImageBitmap honours the photo's EXIF rotation where supported
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => null);
  if (bmp) return fitCanvas(bmp, bmp.width, bmp.height);
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    return fitCanvas(img, img.naturalWidth, img.naturalHeight);
  } finally { URL.revokeObjectURL(url); }
}

// pdf.js is loaded only when a PDF is chosen (cdnjs, about 350 kB)
let pdfjs = null;
async function pdfCanvases(file) {
  if (!pdfjs) {
    pdfjs = await import(/* @vite-ignore */ PDFJS + 'pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + 'pdf.worker.min.mjs';
  }
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const out = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: MAX_W / base.width });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    out.push(c);
  }
  return out;
}

const toBlob = (c) => new Promise(r => c.toBlob(r, 'image/jpeg', 0.82));

/**
 * Files -> pages: each page kept (IndexedDB) and its lines found.
 * Returns [{ id, w, h, url, cuts }].
 */
export async function importFiles(files) {
  const canvases = [];
  for (const f of files) {
    if (f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) {
      // A PDF is kept as it came, beside its pages' pictures (a photo's
      // picture is the photo, near enough)
      const src = { id: newId(), name: f.name || 'scan.pdf', size: f.size };
      await putPage(src.id, f);
      for (const c of await pdfCanvases(f)) canvases.push({ c, src });
    } else canvases.push({ c: await imageCanvas(f) });
  }
  const pages = [];
  for (const { c, src } of canvases) {
    const id = newId();
    const blob = await toBlob(c);
    await putPage(id, blob);
    const url = URL.createObjectURL(blob);
    urls.set(id, url);
    const { cuts, skew } = detectLines(c);
    pages.push({ id, w: c.width, h: c.height, url, cuts, skew, musicTop: musicTop(c, cuts, skew), ...(src ? { src } : {}) });
  }
  return pages;
}

// ---------------------------------------------------------------------------
// Finding the lines: lines.js (shared with the Worker), given the pixels
// ---------------------------------------------------------------------------

const pixels = (c) => ({ width: c.width, height: c.height, data: c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data });
export const detectLines = (canvas) => detectIn(pixels(canvas));
export const musicTop = (canvas, cuts, skew = []) => musicIn(pixels(canvas), cuts, skew);
export { skewAt, linesFromPages, headingLines };

/** A page's lines found afresh from its picture: { cuts, skew, musicTop }, or null without it */
export async function findAgain(page) {
  const url = page.url || pageUrl(page.id);
  if (!url) return null;
  const img = await new Promise((resolve) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => resolve(null);
    i.src = url;
  });
  if (!img) return null;
  const c = document.createElement('canvas');
  c.width = page.w;
  c.height = page.h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  const { cuts, skew } = detectLines(c);
  return { cuts, skew, musicTop: musicTop(c, cuts, skew) };
}

/** Cuts of each page from the lines already set */
export function cutsFromLines(scan) {
  return (scan.pages || []).map(p => {
    const set = new Set();
    for (const l of scan.lines || []) if (l.page === p.id) { set.add(l.y0); set.add(l.y1); }
    return { ...p, url: pageUrl(p.id), cuts: [...set].sort((a, b) => a - b) };
  });
}

// ---------------------------------------------------------------------------
// A line of the scan as a JPEG (base64), to send to be read (lib/read.js),
// at the sharpness the page was kept at.
// ---------------------------------------------------------------------------

const pictures = new Map();     // page id -> loaded <img>
async function pagePicture(id) {
  if (pictures.has(id)) return pictures.get(id);
  const url = pageUrl(id);
  if (!url) return null;
  const img = await new Promise((resolve) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => resolve(null);
    i.src = url;
  });
  if (img) pictures.set(id, img);
  return img;
}

export async function lineJpeg(scan, k) {
  const line = scan?.lines?.[k];
  const page = line && scan.pages.find(p => p.id === line.page);
  if (!page) return null;
  await loadPages(scan);
  const img = await pagePicture(page.id);
  if (!img) return null;
  const h = Math.max(1, line.y1 - line.y0);
  const out = Math.min(1, MAX_READ_W / Math.max(page.w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(page.w * out);
  c.height = Math.max(1, Math.round(h * out));
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  // The page drawn so that the line lies level along the top of the canvas:
  // sheared by the line's slant about the middle of the page
  const sk = line.skew || 0;
  ctx.setTransform(out, -sk * out, 0, out, 0, (sk * page.w / 2 - line.y0) * out);
  ctx.drawImage(img, 0, 0, page.w, page.h);
  return c.toDataURL('image/jpeg', 0.85).split(',')[1];
}

// ---------------------------------------------------------------------------
// One line of the scan, as drawn above its notes
// ---------------------------------------------------------------------------

export function stripHtml(scan, k, { zoomed = false, read = '', off = '' } = {}) {
  const line = scan?.lines?.[k];
  if (!line) return '';
  const page = scan.pages.find(p => p.id === line.page);
  if (!page) return '';
  const h = Math.max(1, line.y1 - line.y0);
  const url = pageUrl(page.id);
  const top = (-line.y0 / h * 100).toFixed(3);
  // A line written on a slant is drawn level: the page sheared about its middle
  const level = line.skew ? `;transform:skewY(${(-Math.atan(line.skew) * 180 / Math.PI).toFixed(3)}deg)` : '';
  const pic = url
    ? `<img src="${esc(url)}" alt="" draggable="false" style="top:${top}%${level}">`
    : `<span class="scan-missing">This picture is on the device that added the scan. Open the score there once, signed in, to bring it here.</span>`;
  return `<div class="scan-strip${zoomed ? ' zoomed' : ''}" data-scan-line="${k}">
    <div class="scan-view"><div class="scan-frame" style="aspect-ratio:${page.w} / ${h}">${pic}</div></div>
    <div class="scan-tools">
      <span class="scan-n">Line ${k + 1}${off ? ` <span class="scan-off">${esc(off)}</span>` : ''}</span>
      ${read === 'offer' ? `<button type="button" class="scan-read" data-scan-read title="Have Claude write this line's notes, for you to check">Read</button>` : ''}
      ${read === 'busy' ? '<span class="scan-reading">Reading…</span>' : ''}
      ${read === 'check' ? `<button type="button" class="scan-read" data-scan-checked title="This line is right now: clear its tints, and have Claude follow it on the lines it reads next">Checked</button>` : ''}
      <button type="button" class="scan-more" data-scan-options title="The scan: read all, adjust the lines, add pages" aria-label="Scan options">⋯</button>
    </div>
  </div>`;
}

// ---------------------------------------------------------------------------
// The cutter: the pages with their cuts, to check and correct by hand.
// Drag an orange line to move it, tap its handle to take it away, tap the
// page to add one. Resolves with the pages and their cuts, or null.
// ---------------------------------------------------------------------------

// With letterbox, the hint offers the letterbox instead (letterbox.js): the
// promise then resolves { letterbox: true, pages } with the pages uncut.
export function openCutter(pages, { title = 'Lines of the scan', letterbox = false } = {}) {
  return new Promise((resolve) => {
    const sheet = document.createElement('div');
    sheet.className = 'cutter';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-label', title);
    const state = pages.map(p => ({ ...p, cuts: [...p.cuts].sort((a, b) => a - b) }));

    const count = () => linesFromPages(state).length;
    sheet.innerHTML = `
      <div class="cutter-head">
        <button type="button" class="header-btn" data-cancel>Cancel</button>
        <span class="cutter-title"></span>
        <button type="button" class="header-btn accent" data-done>Use</button>
      </div>
      <p class="cutter-hint">Each band is one line of the score: its neumes and its words. Drag an orange line to move it, tap its handle to remove it, tap the page to add one.${pages.some(p => p.url) ? ' <button type="button" class="cutter-again" data-again>Find the lines again</button>' : ''}${letterbox ? `</p>
      <p class="cutter-hint cutter-lb">Hard to cut? <button type="button" class="cutter-again" data-letterbox>Use a letterbox</button> instead: no lines, just a slit of the page above your notes that you move along as you write.` : ''}</p>
      <div class="cutter-pages"></div>`;
    const wrap = sheet.querySelector('.cutter-pages');

    function draw() {
      sheet.querySelector('.cutter-title').textContent = `${count()} line${count() === 1 ? '' : 's'}`;
      let n = 0;
      wrap.innerHTML = state.map((p, pi) => {
        const bands = [];
        const tilt = (y) => { const s = skewAt(p, y); return s ? `;transform:skewY(${(Math.atan(s) * 180 / Math.PI).toFixed(3)}deg)` : ''; };
        for (let i = 0; i + 1 < p.cuts.length; i++) {
          const a = p.cuts[i] / p.h * 100;
          const b = p.cuts[i + 1] / p.h * 100;
          bands.push(`<div class="cut-band${n % 2 ? ' odd' : ''}" style="top:${a}%;height:${b - a}%${tilt((p.cuts[i] + p.cuts[i + 1]) / 2)}"><span>${++n}</span></div>`);
        }
        const lines = p.cuts.map((y, ci) => `<div class="cut" data-page="${pi}" data-cut="${ci}" style="top:${y / p.h * 100}%${tilt(y)}">
            <button type="button" class="cut-handle" aria-label="Cut ${ci + 1}: drag to move, tap to remove"></button></div>`).join('');
        return `<div class="cutter-page" data-page="${pi}" style="aspect-ratio:${p.w} / ${p.h}">
          ${p.url ? `<img src="${esc(p.url)}" alt="Page ${pi + 1}" draggable="false">` : '<span class="scan-missing">Page not on this device</span>'}
          ${bands.join('')}${lines}</div>`;
      }).join('');
    }

    // Pointer handling: a handle drags (or, unmoved, removes); the page adds
    let drag = null;
    wrap.addEventListener('pointerdown', (e) => {
      const handle = e.target.closest('.cut-handle');
      const pageEl = e.target.closest('.cutter-page');
      if (!pageEl) return;
      const pi = +pageEl.dataset.page;
      const rect = pageEl.getBoundingClientRect();
      const yOf = (cy) => Math.max(0, Math.min(state[pi].h, (cy - rect.top) / rect.height * state[pi].h));
      // A cut is kept as where it crosses the middle of the page: a touch
      // off to one side of a slanted cut is that much above or below it
      const xOff = (cx) => (cx - rect.left) / rect.width * state[pi].w - state[pi].w / 2;
      if (handle) {
        e.preventDefault();
        const cutEl = handle.closest('.cut');
        const ci = +cutEl.dataset.cut;
        drag = { pi, ci, el: cutEl, y0: e.clientY, moved: false, yOf, grab: state[pi].cuts[ci] - yOf(e.clientY) };
        handle.setPointerCapture?.(e.pointerId);
      } else {
        drag = { pi, add: true, y0: e.clientY, x0: e.clientX, yOf, xOff };
      }
    });
    wrap.addEventListener('pointermove', (e) => {
      if (!drag) return;
      if (drag.add) {
        if (Math.abs(e.clientY - drag.y0) > 8 || Math.abs(e.clientX - drag.x0) > 8) drag = null;   // a scroll
        return;
      }
      if (Math.abs(e.clientY - drag.y0) > 4) drag.moved = true;
      if (!drag.moved) return;
      e.preventDefault();
      const y = Math.max(0, Math.min(state[drag.pi].h, drag.yOf(e.clientY) + drag.grab));
      state[drag.pi].cuts[drag.ci] = y;
      drag.el.style.top = `${y / state[drag.pi].h * 100}%`;
    });
    const end = (e) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      const p = state[d.pi];
      if (d.add) {
        if (e.type === 'pointercancel') return;
        const y = d.yOf(e.clientY);
        p.cuts.push(Math.round(Math.max(0, Math.min(p.h, y - skewAt(p, y) * d.xOff(e.clientX)))));
      } else if (!d.moved) {
        if (p.cuts.length > 2) p.cuts.splice(d.ci, 1);
      }
      p.cuts = p.cuts.map(Math.round).sort((a, b) => a - b).filter((y, i, a) => i === 0 || y - a[i - 1] > 4);
      draw();
    };
    wrap.addEventListener('pointerup', end);
    wrap.addEventListener('pointercancel', end);

    const close = (result) => {
      sheet.remove();
      document.removeEventListener('keydown', onKey);
      resolve(result);
    };
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
    document.addEventListener('keydown', onKey);
    // Find the lines again from the pictures (the cuts made by hand go)
    sheet.querySelector('[data-again]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      for (const p of state) {
        const found = await findAgain(p);
        if (found) Object.assign(p, found);
      }
      e.target.disabled = false;
      draw();
    });
    sheet.querySelector('[data-cancel]').addEventListener('click', () => close(null));
    sheet.querySelector('[data-done]').addEventListener('click', () => close(state));
    sheet.querySelector('[data-letterbox]')?.addEventListener('click', () => close({ letterbox: true, pages: state }));

    draw();
    document.body.appendChild(sheet);
  });
}

// ---------------------------------------------------------------------------
// File picker
// ---------------------------------------------------------------------------

export function pickFiles() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*,application/pdf,.pdf';
    input.multiple = true;
    input.style.display = 'none';
    input.addEventListener('change', () => {
      resolve([...(input.files || [])]);
      input.remove();
    });
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.appendChild(input);
    input.click();
  });
}
