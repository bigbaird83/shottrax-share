/**
 * Finished course card on the Worker. A write (PUT) needs the Worker secret
 * COURSE_CARD_WRITE_KEY in the X-Course-Card-Key header; reads are open and
 * every read is this KV row and costs 0 golfapi credits.
 * Bundled, hand-pinned, and guarded courses are not written (hash-OK).
 * No golfapi call lives here.
 */
import {
  MAX_CARD_HOLES,
  MAX_CARD_VERSIONS,
  appendCardVersion,
  buildDailyDigest,
  liveCardPublishVerdict,
  nextCardVersionSeq,
  readServedCard,
  setCardFlag,
} from './src/course/greensNoTeesPull.mjs';

const PREFIX = 'course-card:v1:';
const DIGEST_KEY = 'course-card:digest';
const inflight = new Map();

export const WRITE_KEY_HEADER = 'X-Course-Card-Key';
export const WRITE_KEY_MIN_LENGTH = 32;
/** A card is a few KB. The outline is the biggest part. */
export const MAX_PUT_BYTES = 64 * 1024;
export { MAX_CARD_HOLES };
export const DEFAULT_PUTS_PER_COURSE_HOUR = 6;
export const DEFAULT_PUTS_PER_HOUR = 120;
const COURSE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function resetCourseCardInflightForTests() {
  inflight.clear();
}

function json(status, body, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(headers ?? {}) },
  });
}

function kvOf(env) {
  return env?.GOLFAPI_KV ?? null;
}

function tokenOk(request, env) {
  const expected = typeof env?.ALERT_ADMIN_TOKEN === 'string' ? env.ALERT_ADMIN_TOKEN.trim() : '';
  const got = (request.headers.get('X-Admin-Token') || '').trim();
  if (!expected || got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

function writeKeyOf(env) {
  const key = typeof env?.COURSE_CARD_WRITE_KEY === 'string' ? env.COURSE_CARD_WRITE_KEY.trim() : '';
  return key.length >= WRITE_KEY_MIN_LENGTH ? key : '';
}

/** Constant-time compare: the loop covers the longer string and the length gap is folded in. */
function writeKeyOk(request, expected) {
  const got = (request.headers.get(WRITE_KEY_HEADER) || '').trim();
  const len = Math.max(expected.length, got.length);
  let diff = expected.length ^ got.length;
  for (let i = 0; i < len; i += 1) diff |= (expected.charCodeAt(i) || 0) ^ (got.charCodeAt(i) || 0);
  return diff === 0;
}

function limitFrom(env, name, fallback) {
  const n = Number.parseInt(String(env?.[name] ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Counts one authenticated PUT against the course and global hourly limits.
 * KV read then write, so it is a soft limit. Past a limit nothing is written.
 */
async function putRateLimited(kv, env, id, now) {
  const hour = Math.floor(now / 3_600_000);
  const keys = [
    [`course-card:rl:${hour}:g`, limitFrom(env, 'COURSE_CARD_PUTS_PER_HOUR', DEFAULT_PUTS_PER_HOUR)],
    [`course-card:rl:${hour}:c:${id}`, limitFrom(env, 'COURSE_CARD_PUTS_PER_COURSE_HOUR', DEFAULT_PUTS_PER_COURSE_HOUR)],
  ];
  const counts = await Promise.all(keys.map(async ([key]) => Number.parseInt((await kv.get(key)) ?? '0', 10) || 0));
  if (counts.some((count, i) => count >= keys[i][1])) return true;
  await Promise.all(keys.map(([key], i) => kv.put(key, String(counts[i] + 1), { expirationTtl: 7200 })));
  return false;
}

/** Reads the body up to maxBytes. Returns null when it is larger. */
async function readCappedText(request, maxBytes) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

async function readRow(kv, id) {
  const raw = await kv.get(PREFIX + id);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

async function writeRow(kv, id, row) {
  await kv.put(PREFIX + id, JSON.stringify(row));
}

async function readDigest(kv) {
  const raw = await kv.get(DIGEST_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function pushDigest(kv, event) {
  const events = await readDigest(kv);
  events.push(event);
  await kv.put(DIGEST_KEY, JSON.stringify(events.slice(-500)));
}

/** Longest course id accepted (matches COURSE_ID). */
export const MAX_COURSE_ID_LENGTH = 64;

/** A bad escape (%E0) or an over-long id comes back as { bad: true }, never a throw. */
function decodeId(raw) {
  try {
    const id = decodeURIComponent(raw);
    return id.length > 0 && id.length <= MAX_COURSE_ID_LENGTH ? id : null;
  } catch {
    return null;
  }
}

function courseIdFrom(pathname) {
  const flag = pathname.match(/^\/course-card\/v1\/([^/]+)\/flag$/);
  const card = flag ? null : pathname.match(/^\/course-card\/v1\/([^/]+)$/);
  const hit = flag ?? card;
  if (!hit) return null;
  const id = decodeId(hit[1]);
  return id == null ? { bad: true } : { id, flag: Boolean(flag) };
}

export async function handleCourseCard(request, env) {
  const url = new URL(request.url);
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  if (pathname === '/admin/greens-no-tees-digest') {
    if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' });
    if (!tokenOk(request, env)) return json(401, { error: 'unauthorized' });
    const kv = kvOf(env);
    if (!kv) return json(503, { error: 'not_configured' });
    const now = Date.now();
    return json(200, { ...buildDailyDigest(await readDigest(kv), now), credits: 0 });
  }
  const match = courseIdFrom(pathname);
  if (!match) return null;
  if (match.bad || !COURSE_ID.test(match.id)) return json(400, { error: 'bad_id' });
  const kv = kvOf(env);
  if (!kv) return json(503, { error: 'not_configured' });
  if (match.flag) {
    if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
    if (!tokenOk(request, env)) return json(401, { error: 'unauthorized' });
    let body = null;
    try {
      body = await request.json();
    } catch {
      return json(400, { error: 'bad_json' });
    }
    const store = new Map();
    const row = await readRow(kv, match.id);
    if (!row) return json(404, { error: 'not_found' });
    store.set(match.id, row);
    try {
      const served = setCardFlag(store, match.id, body?.flag);
      await writeRow(kv, match.id, store.get(match.id));
      if (body.flag === 'hidden') {
        await pushDigest(kv, { id: match.id, kind: 'hidden', at: Date.now(), flags: [] });
      }
      return json(200, { ...served, credits: 0 });
    } catch {
      return json(400, { error: 'unknown_flag' });
    }
  }
  if (request.method === 'GET') {
    const served = readServedCard(await readRow(kv, match.id));
    if (!served) return json(404, { error: 'not_found', credits: 0 });
    return json(200, { ...served, credits: 0 });
  }
  if (request.method !== 'PUT') return json(405, { error: 'method_not_allowed' });
  // Auth comes before anything else: no body read, no KV write, no joining a
  // write already in flight.
  const writeKey = writeKeyOf(env);
  if (!writeKey) return json(503, { error: 'writes_disabled' });
  if (!writeKeyOk(request, writeKey)) return json(401, { error: 'unauthorized' });
  const declared = Number.parseInt(request.headers.get('Content-Length') ?? '', 10);
  if (Number.isFinite(declared) && declared > MAX_PUT_BYTES) return json(413, { error: 'too_large' });
  const existing = inflight.get(match.id);
  if (existing) return existing.then((payload) => json(payload.status, payload.body, payload.headers));
  const run = guardedPublish(request, env, kv, match.id).finally(() => {
    if (inflight.get(match.id) === run) inflight.delete(match.id);
  });
  inflight.set(match.id, run);
  return run.then((payload) => json(payload.status, payload.body, payload.headers));
}

async function guardedPublish(request, env, kv, id) {
  if (await putRateLimited(kv, env, id, Date.now())) {
    return { status: 429, body: { error: 'rate_limited' }, headers: { 'Retry-After': '3600' } };
  }
  return publish(request, env, kv, id);
}

async function publish(request, env, kv, id) {
  let body = null;
  try {
    const text = await readCappedText(request, MAX_PUT_BYTES);
    if (text === null) return { status: 413, body: { error: 'too_large' } };
    body = JSON.parse(text);
  } catch {
    return { status: 400, body: { error: 'bad_json' } };
  }
  const card = {
    holes: Array.isArray(body?.holes) ? body.holes : [],
    count: body?.count ?? null,
    bundled: body?.bundled === true,
    handPinned: body?.handPinned === true,
    guarded: body?.guarded === true,
    blocklisted: body?.blocklisted === true,
    sisterCourse: body?.sisterCourse === true,
    outline: Array.isArray(body?.outline) ? body.outline : null,
  };
  if (card.holes.length > MAX_CARD_HOLES) {
    return { status: 422, body: { published: false, reason: 'too-many-holes', fails: [], credits: 0 } };
  }
  // count is only valid when omitted, or when it is an integer 1..36. Check
  // before the verdict loop, which would otherwise walk 1..count.
  if (card.count != null && !(Number.isInteger(card.count) && card.count >= 1 && card.count <= MAX_CARD_HOLES)) {
    return { status: 400, body: { error: 'bad_count' } };
  }
  const verdict = liveCardPublishVerdict(card, { requireOutline: true });
  if (!verdict.ok && verdict.reason === 'bad_count') {
    return { status: 400, body: { error: 'bad_count' } };
  }
  if (!verdict.ok) {
    return {
      status: verdict.reason === 'hash-ok' ? 409 : 422,
      body: {
        published: false,
        reason: verdict.reason,
        fails: verdict.fails,
        credits: 0,
      },
    };
  }
  const store = new Map();
  const prior = await readRow(kv, id);
  if (prior) store.set(id, prior);
  if (prior?.flag === 'revert') {
    // Held: the card was reverted. Release it (POST .../flag live) before publishing again.
    return { status: 409, body: { published: false, reason: 'reverted', fails: [], credits: 0 } };
  }
  const version = {
    id: `${id}:${nextCardVersionSeq(prior)}`,
    at: Date.now(),
    source: typeof body?.source === 'string' ? body.source : null,
    holes: card.holes,
    count: card.count,
    checks: { fails: verdict.fails, flags: verdict.flags },
  };
  appendCardVersion(store, id, version, MAX_CARD_VERSIONS);
  await writeRow(kv, id, store.get(id));
  await pushDigest(kv, { id, kind: 'published', at: version.at, flags: verdict.flags });
  return { status: 200, body: { published: true, credits: 0, flags: verdict.flags, version: version.id } };
}
