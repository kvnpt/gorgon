// Gorgon — finding the lines of a scanned page (GPL-3.0)
//
// Pure functions over a page's pixels ({ width, height, data }, RGBA data as
// getImageData gives it): used by the editor (scan.js) and by the Worker,
// which cuts a PDF sent on WhatsApp with nobody watching (lib/scanjobs.js).
// Neither DOM nor Worker APIs here.
// ---------------------------------------------------------------------------
// Finding the lines
//
// Ink per pixel row gives a profile with a peak for each row of neumes and
// another for its words. The lines of the score repeat at a steady spacing,
// which autocorrelation finds; the cuts are then the set of low points in
// the profile, spaced as near that period as they can be (dynamic
// programming), so a line's neumes and words stay together.
//
// Handwriting drifts: a line may climb or fall across the page, and a photo
// may be tilted. So the rows are not taken straight across but along the
// slant found for each part of the page: the one that gathers the ink into
// the sharpest rows. A cut is then a slanted line, given by where it
// crosses the middle of the page and the slant there (skewAt).
// ---------------------------------------------------------------------------

const BANDS = 32;            // the page in vertical bands, to shear the rows
const SLANTS = 57;           // slants tried, from -MAX_SLANT to +MAX_SLANT
const MAX_SLANT = 0.14;      // dy/dx, about 8 degrees either way

/** The slant of the writing at height y of a page (dy/dx; 0 = level) */
export function skewAt(page, y) {
  const f = page?.skew;
  if (!f?.length) return 0;
  if (y <= f[0][0]) return f[0][1];
  for (let i = 1; i < f.length; i++) {
    if (y <= f[i][0]) {
      const t = (y - f[i - 1][0]) / Math.max(1, f[i][0] - f[i - 1][0]);
      return f[i - 1][1] + (f[i][1] - f[i - 1][1]) * t;
    }
  }
  return f[f.length - 1][1];
}

function smooth(rows, k) {
  const H = rows.length;
  const sm = new Float64Array(H);
  let run = 0;
  for (let y = 0; y < H + (k >> 1); y++) {
    if (y < H) run += rows[y];
    if (y - k >= 0) run -= rows[y - k];
    const c = y - (k >> 1);
    if (c >= 0 && c < H) sm[c] = run / k;
  }
  return sm;
}

// The spacing of the lines: the strongest autocorrelation between H/40 and H/5
function period(sm, top, bot, H) {
  let mean = 0;
  for (let y = top; y < bot; y++) mean += sm[y];
  mean /= Math.max(1, bot - top);
  let best = -Infinity;
  let P = H / 12;
  for (let L = Math.round(H / 40); L < Math.round(H / 5); L++) {
    let s = 0;
    for (let y = top; y + L < bot; y++) s += (sm[y] - mean) * (sm[y + L] - mean);
    if (s > best) { best = s; P = L; }
  }
  return P;
}

/** The cuts of a page (where they cross its middle) and its slant: { cuts, skew } */
export function detectLines(img) {
  const W = img.width;
  const H = img.height;
  const data = img.data;
  const x0 = Math.floor(W * 0.05);
  const x1 = Math.ceil(W * 0.95);

  // Ink threshold: well below the paper's brightness (photos are rarely white)
  const hist = new Uint32Array(256);
  const lum = new Uint8Array(W * H);
  for (let i = 0, p = 0; p < W * H; i += 4, p++) {
    const v = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000 | 0;
    lum[p] = v;
    hist[v]++;
  }
  let acc = 0;
  let paper = 255;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > W * H * 0.5) { paper = v; break; } }
  const thr = paper * 0.62;

  // Ink per row in each vertical band of the page
  const bw = (x1 - x0) / BANDS;
  const band = Array.from({ length: BANDS }, () => new Float32Array(H));
  for (let y = 0; y < H; y++) {
    for (let x = x0, p = y * W + x0; x < x1; x++, p++) {
      if (lum[p] < thr) band[Math.min(BANDS - 1, ((x - x0) / bw) | 0)][y]++;
    }
  }
  const xc = Array.from({ length: BANDS }, (_, b) => x0 + (b + 0.5) * bw - W / 2);   // from the middle
  // The rows taken along a slant: row y is the line through the middle of
  // the page at y; slantOf gives the slant for each y
  const rowsAlong = (slantOf) => {
    const rows = new Float64Array(H);
    for (let y = 0; y < H; y++) {
      const s = slantOf(y);
      let n = 0;
      for (let b = 0; b < BANDS; b++) {
        const yy = Math.round(y + s * xc[b]);
        if (yy >= 0 && yy < H) n += band[b][yy];
      }
      rows[y] = n;
    }
    return rows;
  };

  const k = Math.max(3, Math.round(H / 150)) | 1;
  const empty = { cuts: [0, H], skew: [] };

  // Each slant's rows, and how sharp they are (ink squared, summed up the page)
  const slants = Array.from({ length: SLANTS }, (_, i) => -MAX_SLANT + i * (2 * MAX_SLANT / (SLANTS - 1)));
  const level = (SLANTS - 1) / 2;
  const sharp = slants.map((s) => {
    const rows = smooth(rowsAlong(() => s), 3);
    const cum = new Float64Array(H + 1);
    for (let y = 0; y < H; y++) cum[y + 1] = cum[y] + rows[y] * rows[y];
    return cum;
  });
  if (sharp[level][H] <= 0) return empty;
  let whole = level;
  for (let i = 0; i < SLANTS; i++) if (sharp[i][H] > sharp[whole][H] * (i === level ? 1 : 1.02)) whole = i;

  // Line spacing, from the rows along the slant that suits the whole page
  const P0 = period(smooth(rowsAlong(() => slants[whole]), k), 0, H, H);

  // The slant by height: for each stretch of about three lines, the slant
  // with the sharpest rows there. Level wins unless another is clearly
  // sharper, so a straight page stays straight
  const field = [];
  const step = Math.max(8, Math.round(P0 / 2));
  const half = Math.round(P0 * 1.5);
  // A stretch with next to no ink (margins, specks) has no slant of its own
  const faint = sharp[whole][H] / H * 2 * half * 0.05;
  for (let yc = step; yc < H; yc += step) {
    const a = Math.max(0, yc - half);
    const b = Math.min(H, yc + half);
    const at = (i) => sharp[i][b] - sharp[i][a];
    if (at(level) <= faint && at(whole) <= faint) { field.push([yc, null]); continue; }
    let best = level;
    for (let i = 0; i < SLANTS; i++) if (at(i) > at(best) * (best === level && i !== level ? 1.04 : 1)) best = i;
    field.push([yc, slants[best]]);
  }
  // Blank stretches take their neighbours' slant; then a median of three
  for (let i = 0; i < field.length; i++) {
    if (field[i][1] !== null) continue;
    let j = i - 1;
    while (j >= 0 && field[j][1] === null) j--;
    let n = i + 1;
    while (n < field.length && field[n][1] === null) n++;
    field[i] = [field[i][0], j >= 0 ? field[j][1] : n < field.length ? field[n][1] : 0];
  }
  const med = field.map((f, i) => {
    const v = [field[Math.max(0, i - 1)][1], f[1], field[Math.min(field.length - 1, i + 1)][1]].sort((p, q) => p - q);
    return [f[0], Math.round(v[1] * 1000) / 1000];
  });
  const skew = med.some(f => Math.abs(f[1]) >= 0.004) ? med : [];
  const slantOf = (y) => skewAt({ skew }, y);

  const sm = smooth(rowsAlong(slantOf), k);
  let peak = 0;
  for (const v of sm) peak = Math.max(peak, v);
  if (peak <= 0) return empty;

  let top = 0;
  while (top < H - 1 && sm[top] <= peak * 0.02) top++;
  let bot = H - 1;
  while (bot > top && sm[bot] <= peak * 0.02) bot--;
  top = Math.max(0, top - k);
  bot = Math.min(H, bot + k);

  const P = period(sm, top, bot, H);

  // Low points
  const valleys = [];
  for (let y = top + 1; y < bot - 1; y++) {
    if (sm[y] <= sm[y - 1] && sm[y] <= sm[y + 1]) {
      const last = valleys[valleys.length - 1];
      if (last !== undefined && y - last < k) { if (sm[y] < sm[last]) valleys[valleys.length - 1] = y; }
      else valleys.push(y);
    }
  }
  const cand = [top, ...valleys, bot];
  const n = cand.length;
  const cost = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  cost[0] = 0;
  for (let j = 1; j < n; j++) {
    for (let i = j - 1; i >= 0; i--) {
      const L = cand[j] - cand[i];
      if (L > 1.6 * P) break;
      if (L < 0.5 * P || cost[i] === Infinity) continue;
      const c = cost[i] + (j === n - 1 ? 0 : (sm[cand[j]] / peak) * 10) + ((L - P) / P) ** 2 * 3;
      if (c < cost[j]) { cost[j] = c; prev[j] = i; }
    }
  }
  if (cost[n - 1] === Infinity) return { cuts: [top, bot], skew };
  const cuts = [];
  for (let j = n - 1; j >= 0; j = prev[j]) cuts.unshift(cand[j]);
  return { cuts, skew };
}

/**
 * Where the music starts on a page: the top of the first band whose ink
 * spreads across most of the width. A heading (title, tone) is centred
 * and narrower, so its bands come before it.
 */
export function musicTop(img, cuts, skew = []) {
  const W = img.width;
  const data = img.data;
  const x0 = Math.floor(W * 0.05);
  const x1 = Math.ceil(W * 0.95);
  const lumAt = (x, y) => { const i = (y * W + x) * 4; return (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000; };
  for (let b = 0; b + 1 < cuts.length; b++) {
    const ya = Math.round(cuts[b]);
    const yb = Math.round(cuts[b + 1]);
    const s = skewAt({ skew }, (ya + yb) / 2);
    let first = -1;
    let last = -1;
    for (let x = x0; x < x1; x += 2) {
      const dy = Math.round(s * (x - W / 2));
      for (let y = ya; y < yb; y += 2) {
        const yy = y + dy;
        if (yy >= 0 && yy < img.height && lumAt(x, yy) < 110) { if (first < 0) first = x; last = x; break; }
      }
    }
    if (first >= 0 && (last - first) / (x1 - x0) > 0.7) return ya;
  }
  return 0;
}

/** Cuts -> lines: [{ page, y0, y1, skew? }] */
export function linesFromPages(pages) {
  const lines = [];
  for (const p of pages) {
    const cuts = [...p.cuts].sort((a, b) => a - b);
    for (let i = 0; i + 1 < cuts.length; i++) {
      if (cuts[i + 1] - cuts[i] <= 8) continue;
      const line = { page: p.id, y0: Math.round(cuts[i]), y1: Math.round(cuts[i + 1]) };
      const skew = Math.round(skewAt(p, (line.y0 + line.y1) / 2) * 1000) / 1000;
      if (skew) line.skew = skew;
      lines.push(line);
    }
  }
  return lines;
}

/**
 * The lines above the music (title, mode) on the first page: they get no
 * notes when the lines are first laid over a score.
 */
export function headingLines(lines, pages) {
  const first = pages[0];
  if (!first?.musicTop) return 0;
  let n = 0;
  while (n < lines.length - 1 && lines[n].page === first.id && lines[n].y1 <= first.musicTop + 4) n++;
  return n;
}
