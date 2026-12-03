// Reading a line of a scanned score with Claude (transcription mode).
//
// POST /api/admin/read-line, behind Cloudflare Access like the rest of the
// account API, so only signed-in people can spend on it. The browser sends
// one line of the scan (a JPEG, a few tens of kB) and, as examples, up to
// two lines of the same score a person has written or checked, with their
// notes. The answer is the line's notes in Gorgon's own terms, each marked
// when Claude was unsure of it; the browser tints those for review.
//
// Needs the Worker secret ANTHROPIC_API_KEY (without it the endpoint answers
// 503 and the page says reading is not set up). Each account may read
// READ_LINES_PER_MONTH lines a calendar month (wrangler.jsonc vars), counted
// in D1 (`reads`), so the cost stays bounded.

import Anthropic from '@anthropic-ai/sdk';
import neumeValues from '../data/theory/neume-values.json';

const MODEL = 'claude-opus-5-5';
const MAX_IMAGE_B64 = 2_000_000;        // about 1.5 MB of JPEG
const DEFAULT_CAP = 400;                // lines per account per month

const READS_DDL = `CREATE TABLE IF NOT EXISTS reads (
  email TEXT NOT NULL,
  month TEXT NOT NULL,
  lines INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (email, month)
)`;

// The vocabulary: what Gorgon can draw
const NEUMES = Object.keys(neumeValues.neumeValues)
  .filter(n => !/^(Breath|VareiaDotted\d?|Cross)$/.test(n));
const TIMES = ['', 'klasmaAbove', 'klasmaBelow', 'apli', 'dipli', 'tripli', 'tetrapli'];
const GORGONS = ['', 'gorgonAbove', 'gorgonBelow', 'digorgon', 'trigorgon'];
const QUALITIES = ['', 'psifiston', 'vareia', 'omalon', 'antikenoma', 'heteron', 'endofonon', 'stavros'];
// The note a martyria names. The browser checks the notes before it against
// it: a martyria is the scribe's own checksum of the melody so far
const NOTES = ['', 'ni', 'pa', 'vou', 'ga', 'di', 'ke', 'zo'];

const SCHEMA = {
  type: 'object',
  properties: {
    symbols: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['note', 'martyria', 'rest'] },
          neume: { type: 'string', enum: ['', ...NEUMES] },
          note: { type: 'string', enum: NOTES },
          time: { type: 'string', enum: TIMES },
          gorgon: { type: 'string', enum: GORGONS },
          quality: { type: 'string', enum: QUALITIES },
          lyric: { type: 'string' },
          unsure: { type: 'boolean' },
        },
        required: ['kind', 'neume', 'note', 'time', 'gorgon', 'quality', 'lyric', 'unsure'],
        additionalProperties: false,
      },
    },
  },
  required: ['symbols'],
  additionalProperties: false,
};

const values = (n) => neumeValues.neumeValues[n];

const SYSTEM = `You transcribe one line of a scanned Byzantine chant score (neumes in Byzantine notation, with the words underneath, usually English) into Gorgon's symbols.

Read the line left to right. Write one symbol per neume group the singer sings as one note: the base (quantitative) neume, with the time sign, gorgon and quality sign that belong to it, and the syllable written under it.

- kind "note": neume = the quantitative neume (its step in brackets below). time / gorgon / quality = "" when there is none. note = "".
- kind "martyria": a pitch signature (a note letter such as πα, βου, γα, δι, κε, ζω, νη with a sign under it, e.g. a pi over a 9-like hook, or a delta over two dots). note = the note its letter names: ni (νη), pa (πα), vou (βου), ga (γα), di (δι), ke (κε), zo (ζω); "" only if the letter cannot be made out. Read the letter itself, do not work the note out from the neumes: it is used to check them. neume, time, gorgon, quality = "".
- kind "rest": a leimma (a hooked parenthesis with a dot). Everything else "".

Syllables: the syllable under the note, with "-" after it when the word goes on ("glo-", "ri-", "fied"); "_" when the note only holds the syllable before it (a melisma line); "-" alone when the note continues a word without a new syllable; "" when there is no word. Keep the scribe's punctuation.

Mark unsure: true on any symbol you are not confident of (the neume, a sign, or where it falls). Be honest: these are the ones a person checks first.

Neumes (step): ${NEUMES.map(n => `${n} (${values(n) > 0 ? '+' : ''}${values(n)})`).join(', ')}.
Time signs: klasmaAbove / klasmaBelow (a small arc over or under), apli (one dot under), dipli (two dots), tripli, tetrapli.
Gorgon: gorgonAbove / gorgonBelow (a small Γ), digorgon, trigorgon.
Quality: psifiston, vareia (a slanted stroke before the note), omalon, antikenoma (a curl at the right end of a line under the note), heteron, endofonon, stavros (a small cross).

Shapes: ison = a short flat stroke with a hook at its left end; oligon = a long straight horizontal stroke; apostrophos = a small reversed "c" or ")"; elaphron = a shallow arc, often drawn as a long swoop with a small hook; running elaphron = apostrophos joined to an elaphron; petasti = a bowl open upwards with a hooked end; kentima = one short stroke, kentemata = two short strokes or dots side by side (on top of an oligon: KentemataPlusOligon; under it: OligonPlusKentemata); hypsili = a short upright or slanted flag at the right end above an oligon or petasti (OligonPlusHypsiliRight, PetastiPlusHypsiliRight). Do not read a hypsili as a gorgon: a gorgon is a small Γ and changes time, not pitch. A hyporoe is two small descending curves joined in one stroke (two notes down); one long shallow swoop is an elaphron, however long it is drawn.

When examples of this scribe's lines with their correct symbols are given, they are lines a person has checked against the scan. Follow how this scribe draws each sign, and where an example and the descriptions above disagree, the example is right.`;

// One row per call, with the tokens it used, so the real cost per line (and
// per page) can be worked out from what Anthropic reported, not estimated
const READ_LOG_DDL = `CREATE TABLE IF NOT EXISTS read_log (
  at INTEGER NOT NULL,
  email TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  examples INTEGER NOT NULL DEFAULT 0
)`;

let ensured = false;
async function ensure(db) {
  if (ensured) return;
  await db.prepare(READS_DDL).run();
  await db.prepare(READ_LOG_DDL).run();
  ensured = true;
}

const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const month = () => new Date().toISOString().slice(0, 7);

function imageBlock(b64) {
  return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } };
}

// An example's symbols, cut down to what the reader's own answer may hold
// (they go into the prompt as text, so nothing else is passed through)
const pick = (v, list) => (list.includes(v) ? v : '');
function cleanSymbols(symbols) {
  return symbols.slice(0, 60).map(x => ({
    kind: ['note', 'martyria', 'rest'].includes(x?.kind) ? x.kind : 'note',
    neume: pick(x?.neume, NEUMES),
    note: pick(x?.note, NOTES),
    time: pick(x?.time, TIMES),
    gorgon: pick(x?.gorgon, GORGONS),
    quality: pick(x?.quality, QUALITIES),
    lyric: typeof x?.lyric === 'string' ? x.lyric.slice(0, 40) : '',
    unsure: false,
  }));
}

function validImage(b64) {
  return typeof b64 === 'string' && b64.length > 100 && b64.length < MAX_IMAGE_B64 && /^[A-Za-z0-9+/=]+$/.test(b64);
}

/**
 * Read one line for a signed-in email, counting it against the month's cap:
 * { symbols, used, cap }, or { error, status } (and used/cap when capped).
 * image: the line as base64 JPEG; examples: [{ image, symbols }].
 * Also used by the queue (lib/scanjobs.js), for a PDF sent on WhatsApp.
 */
export async function readLine(env, db, email, { image, examples = [], mode = null }) {
  if (!env.ANTHROPIC_API_KEY) return { error: 'Reading is not set up', status: 503, ready: false };
  if (!validImage(image)) return { error: 'No line picture', status: 400 };
  examples = (Array.isArray(examples) ? examples : [])
    .filter(x => validImage(x?.image) && Array.isArray(x?.symbols)).slice(0, 2);

  const cap = Number(env.READ_LINES_PER_MONTH) || DEFAULT_CAP;
  await ensure(db);
  const m = month();
  const row = await db.prepare('SELECT lines FROM reads WHERE email = ? AND month = ?').bind(email, m).first();
  const used = row ? row.lines : 0;
  if (used >= cap) return { error: `This month's ${cap} lines have been read. More next month.`, status: 429, used, cap };

  mode = Number(mode) >= 1 && Number(mode) <= 8 ? Number(mode) : null;
  const content = [];
  examples.forEach((x, i) => {
    content.push({ type: 'text', text: `Example ${i + 1}: a line by the same scribe, and its correct symbols.` });
    content.push(imageBlock(x.image));
    content.push({ type: 'text', text: JSON.stringify({ symbols: cleanSymbols(x.symbols) }) });
  });
  content.push({ type: 'text', text: `Transcribe this line${mode ? ` (the piece is in mode ${mode})` : ''}.` });
  content.push(imageBlock(image));

  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  let res;
  try {
    res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content }],
    });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return { error: 'Claude is busy. Try again in a minute.', status: 503, busy: true };
    if (e instanceof Anthropic.APIError) return { error: `Claude could not read it (${e.status ?? 'error'}).`, status: 502 };
    return { error: 'Could not reach Claude.', status: 502 };
  }
  if (res.stop_reason === 'refusal') return { error: 'Claude declined to read this line.', status: 422 };
  if (res.stop_reason === 'max_tokens') return { error: 'The line was too long to read in one go.', status: 422 };

  const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
  let out;
  try { out = JSON.parse(text); } catch { return { error: 'Claude answered in a form Gorgon could not read.', status: 502 }; }

  await db.prepare(`INSERT INTO reads (email, month, lines) VALUES (?, ?, 1)
    ON CONFLICT (email, month) DO UPDATE SET lines = lines + 1`).bind(email, m).run();
  // The log is for measuring: a failure to write it must not lose the reading
  const u = res.usage || {};
  try {
    await db.prepare('INSERT INTO read_log (at, email, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, examples) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(Date.now(), email, u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0, examples.length).run();
  } catch { /* not logged */ }
  return { symbols: Array.isArray(out?.symbols) ? out.symbols : [], used: used + 1, cap };
}

/** POST /api/admin/read-line, for a signed-in email */
export async function handleReadLine(request, env, db, email) {
  if (request.method === 'GET') {
    // What the page needs to know before offering the button
    const cap = Number(env.READ_LINES_PER_MONTH) || DEFAULT_CAP;
    if (!env.ANTHROPIC_API_KEY) return json({ ready: false, cap });
    await ensure(db);
    const row = await db.prepare('SELECT lines FROM reads WHERE email = ? AND month = ?').bind(email, month()).first();
    return json({ ready: true, used: row ? row.lines : 0, cap });
  }
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  if (!env.ANTHROPIC_API_KEY) return json({ error: 'Reading is not set up', ready: false }, 503);

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
  const got = await readLine(env, db, email, { image: body?.image, examples: body?.examples, mode: body?.mode });
  if (got.error) {
    const { status, busy, ...rest } = got;
    return json(rest, status);
  }
  return json(got);
}
