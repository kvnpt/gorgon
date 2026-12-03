// A scan's PDF sent on WhatsApp, cut into lines and read on the server.
//
// WHY (Kevin, 3 Dec 2026). Before, the PDF waited in D1 until the editor came
// back to fetch it, and only then was it cut and read, line by line, with
// the page open. Now, signed in, the work starts when the PDF arrives and
// goes on with the page closed: come back any time and the lines are there.
//
// HOW. The ticket the editor opened (lib/whatsapp.js) names the score. When
// the PDF comes, it goes into the account's files (lib/files.js, so the
// Scan sheet can offer it for download) and a job is queued (wrangler.jsonc,
// queue `gorgon-scans`, the SCANS binding; after agora's `agora-reads`):
//   { type: 'cut', job, n }  page n made a picture (lib/pdfpages.js), kept in
//                            the account's files, its lines found
//                            (public/lines.js, as the editor finds them) and
//                            each line kept as a JPEG to read. One page a
//                            message: a page is tens of MB, a Worker has 128.
//   { type: 'read', job }    the lines read with Claude (lib/read.js), a few
//                            at a time, counted against the month's cap like
//                            any other read; sent again when time runs short.
// Never retried by the queue: a read tried again is paid for again.
//
// The score itself is never written here: the editor that has it open, now
// or later, on any device signed in to the account, asks for the jobs of
// that score (/api/admin/scan-jobs?doc=), lays the pages and lines over it
// and puts the notes read into the empty lines, then says it has them
// (DELETE), and the job goes. So nothing here clashes with the editor's own
// saving. A PDF that is not a scan (typeset, no picture on its pages), or
// any failure, leaves the job 'browser': the editor then cuts it as before,
// from the copy in the account.

import { putFile, getFile } from './files.js';
import { readLine } from './read.js';
import { pdfPage, pdfPageCount, pageJpeg, lineJpeg } from './pdfpages.js';
import { detectLines, musicTop, linesFromPages, headingLines } from '../public/lines.js';

const DDL = [
  `CREATE TABLE IF NOT EXISTS scan_jobs (
    id         TEXT PRIMARY KEY,
    email      TEXT NOT NULL,
    doc        TEXT NOT NULL,
    state      TEXT NOT NULL,
    source     TEXT NOT NULL,
    name       TEXT NOT NULL DEFAULT '',
    size       INTEGER NOT NULL DEFAULT 0,
    mode       INTEGER,
    of         INTEGER NOT NULL DEFAULT 0,
    pages      TEXT NOT NULL DEFAULT '[]',
    error      TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS scan_job_lines (
    job     TEXT NOT NULL,
    k       INTEGER NOT NULL,
    state   TEXT NOT NULL,
    image   BLOB,
    symbols TEXT,
    error   TEXT,
    PRIMARY KEY (job, k)
  )`,
];

const KEEP_MS = 30 * 24 * 3600_000;   // a job nobody came back for
const READ_AT_ONCE = 3;               // lines read side by side
const READ_FOR_MS = 8 * 60_000;       // then the rest go in a new message
const MAX_PAGES = 30;

const ensured = new WeakSet();
async function ensure(db) {
  if (ensured.has(db)) return;
  for (const s of DDL) await db.prepare(s).run();
  ensured.add(db);
}

const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Can a PDF from WhatsApp be cut and read here? */
export const canQueueScans = (env) => !!(env?.SCANS && typeof env.SCANS.send === 'function' && env.DB);

/**
 * A PDF for a signed-in ticket that names a score: kept in the account and
 * queued. Resolves { job } or { full: true } (no room in the account), or
 * null when it can't be queued (the caller keeps it for the editor as before).
 */
export async function startJob(env, { email, doc, mode, bytes, name }) {
  if (!canQueueScans(env) || !email || !doc || !ID_RE.test(doc)) return null;
  const db = env.DB;
  await ensure(db);
  const source = newId();
  const ok = await putFile(db, email, source, bytes, 'application/pdf', String(name || 'scan.pdf').slice(0, 200));
  if (!ok) return { full: true };
  const id = newId();
  const now = Date.now();
  await db.prepare(
    `INSERT INTO scan_jobs (id, email, doc, state, source, name, size, mode, created_at, updated_at)
     VALUES (?, ?, ?, 'cutting', ?, ?, ?, ?, ?, ?)`
  ).bind(id, email, doc, source, String(name || 'scan.pdf').slice(0, 200), bytes.length, Number(mode) || null, now, now).run();
  try {
    await env.SCANS.send({ type: 'cut', job: id, n: 1 });
  } catch (e) {
    console.error(`[scanjobs] send ${id}: ${e?.message || e}`);
    await setState(db, id, 'browser', 'Could not queue it');
  }
  await sweep(db, now);
  return { job: id };
}

async function setState(db, id, state, error = null) {
  await db.prepare('UPDATE scan_jobs SET state = ?, error = ?, updated_at = ? WHERE id = ?')
    .bind(state, error, Date.now(), id).run();
}

async function sweep(db, now) {
  const old = now - KEEP_MS;
  await db.batch([
    db.prepare('DELETE FROM scan_job_lines WHERE job IN (SELECT id FROM scan_jobs WHERE updated_at < ?)').bind(old),
    db.prepare('DELETE FROM scan_jobs WHERE updated_at < ?').bind(old),
  ]);
}

// ---------------------------------------------------------------------------
// The queue's work
// ---------------------------------------------------------------------------

/** One queued message. Never throws: a job that fails is left for the editor. */
export async function consumeScan(env, msg) {
  const db = env.DB;
  try {
    await ensure(db);
    const job = await db.prepare('SELECT * FROM scan_jobs WHERE id = ?').bind(msg?.job || '').first();
    if (!job) return;                          // taken or removed since
    if (msg.type === 'cut') await cutPage(env, job, msg.n || 1);
    else if (msg.type === 'read') await readLines(env, job);
  } catch (e) {
    console.error(`[scanjobs] ${msg?.type} ${msg?.job}: ${e?.stack || e?.message || e}`);
    if (msg?.type === 'cut') await setState(db, msg.job, 'browser', 'Could not cut it here').catch(() => {});
    else if (msg?.job) await setState(db, msg.job, 'done', 'Could not read it all').catch(() => {});
  }
}

async function cutPage(env, job, n) {
  const db = env.DB;
  const file = await getFile(db, job.email, job.source);
  if (!file) return setState(db, job.id, 'failed', 'The PDF is gone');
  if (n === 1) {
    const of = await pdfPageCount(file.bytes);
    if (!of || of > MAX_PAGES) return setState(db, job.id, 'browser', of ? 'Too many pages' : 'Not a PDF Gorgon can open');
    await db.prepare('UPDATE scan_jobs SET of = ?, updated_at = ? WHERE id = ?').bind(of, Date.now(), job.id).run();
    job.of = of;
  }
  const img = await pdfPage(file.bytes, n);
  file.bytes = null;
  // Not a scanned page (typeset): the editor renders the PDF as before
  if (!img) return setState(db, job.id, 'browser', 'Not a scan');
  const { cuts, skew } = detectLines(img);
  const page = {
    id: newId(), w: img.width, h: img.height, cuts, skew,
    musicTop: musicTop(img, cuts, skew), src: job.source,
  };
  if (!await putFile(db, job.email, page.id, pageJpeg(img), 'image/jpeg')) {
    return setState(db, job.id, 'failed', 'The account has no room for more scans');
  }
  const pages = [...JSON.parse(job.pages || '[]'), page];
  // This page's lines, numbered after the pages before it
  const before = linesFromPages(pages.slice(0, -1)).length;
  const lines = linesFromPages([page]);
  const head = headingLines(linesFromPages(pages), pages);
  const stmts = lines.map((l, i) => {
    const k = before + i;
    return db.prepare('INSERT OR REPLACE INTO scan_job_lines (job, k, state, image) VALUES (?, ?, ?, ?)')
      .bind(job.id, k, k < head ? 'heading' : 'waiting', k < head ? null : lineJpeg(img, l));
  });
  const last = n >= (job.of || 1);
  stmts.push(db.prepare('UPDATE scan_jobs SET pages = ?, state = ?, updated_at = ? WHERE id = ?')
    .bind(JSON.stringify(pages), last ? 'reading' : 'cutting', Date.now(), job.id));
  for (let i = 0; i < stmts.length; i += 20) await db.batch(stmts.slice(i, i + 20));
  await env.SCANS.send(last ? { type: 'read', job: job.id } : { type: 'cut', job: job.id, n: n + 1 });
}

async function readLines(env, job) {
  const db = env.DB;
  const until = Date.now() + READ_FOR_MS;
  for (;;) {
    const { results } = await db.prepare(
      "SELECT k, image FROM scan_job_lines WHERE job = ? AND state = 'waiting' ORDER BY k LIMIT ?"
    ).bind(job.id, READ_AT_ONCE).all();
    const todo = results || [];
    if (!todo.length) break;
    if (Date.now() > until) { await env.SCANS.send({ type: 'read', job: job.id }); return; }
    // Still wanted? The editor may have taken the job meanwhile
    if (!await db.prepare('SELECT 1 AS n FROM scan_jobs WHERE id = ?').bind(job.id).first()) return;
    await db.batch(todo.map(t => db.prepare("UPDATE scan_job_lines SET state = 'reading' WHERE job = ? AND k = ?").bind(job.id, t.k)));
    await db.prepare('UPDATE scan_jobs SET updated_at = ? WHERE id = ?').bind(Date.now(), job.id).run();
    const got = await Promise.all(todo.map(t => readLine(env, db, job.email, { image: b64(new Uint8Array(t.image)), mode: job.mode })));
    const stmts = todo.map((t, i) => {
      const g = got[i];
      if (g.error) {
        const state = g.status === 429 ? 'capped' : g.busy ? 'waiting' : 'failed';
        return db.prepare('UPDATE scan_job_lines SET state = ?, error = ? WHERE job = ? AND k = ?').bind(state, g.error, job.id, t.k);
      }
      return db.prepare("UPDATE scan_job_lines SET state = 'read', symbols = ?, image = NULL WHERE job = ? AND k = ?")
        .bind(JSON.stringify(g.symbols), job.id, t.k);
    });
    await db.batch(stmts);
    // Out of reads this month, or Claude busy: stop here (busy lines wait,
    // the editor's Read button is there for them)
    if (got.some(g => g.status === 429)) {
      await db.prepare("UPDATE scan_job_lines SET state = 'capped', image = NULL WHERE job = ? AND state = 'waiting'").bind(job.id).run();
      break;
    }
    if (got.some(g => g.busy)) {
      await db.prepare("UPDATE scan_job_lines SET state = 'failed', error = 'Claude was busy' WHERE job = ? AND state = 'waiting'").bind(job.id).run();
      break;
    }
  }
  await setState(db, job.id, 'done');
}

// ---------------------------------------------------------------------------
// The editor's side: GET /api/admin/scan-jobs?doc=<score id>,
// DELETE /api/admin/scan-jobs/:id (it has what it needs)
// ---------------------------------------------------------------------------

export async function handleScanJobs(request, env, db, email, pathname) {
  await ensure(db);
  const m = pathname.match(/^\/api\/admin\/scan-jobs(?:\/([^/]+))?\/?$/);
  if (!m) return json({ error: 'not found' }, 404);
  if (m[1]) {
    if (request.method !== 'DELETE') return json({ error: 'method not allowed' }, 405);
    const id = decodeURIComponent(m[1]);
    const job = await db.prepare('SELECT id FROM scan_jobs WHERE id = ? AND email = ?').bind(id, email).first();
    if (job) {
      await db.batch([
        db.prepare('DELETE FROM scan_job_lines WHERE job = ?').bind(id),
        db.prepare('DELETE FROM scan_jobs WHERE id = ?').bind(id),
      ]);
    }
    return json({ ok: true });
  }
  if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  const doc = new URL(request.url).searchParams.get('doc') || '';
  const { results } = await db.prepare(
    'SELECT id, state, source, name, size, of, pages, error, created_at, updated_at FROM scan_jobs WHERE email = ? AND doc = ? ORDER BY created_at'
  ).bind(email, doc).all();
  const jobs = [];
  for (const j of results || []) {
    const lines = (await db.prepare('SELECT k, state, symbols, error FROM scan_job_lines WHERE job = ? ORDER BY k').bind(j.id).all()).results || [];
    jobs.push({
      ...j,
      pages: JSON.parse(j.pages || '[]'),
      lines: lines.map(l => ({ k: l.k, state: l.state, ...(l.symbols ? { symbols: JSON.parse(l.symbols) } : {}), ...(l.error ? { error: l.error } : {}) })),
      now: Date.now(),
    });
  }
  return json({ jobs });
}
