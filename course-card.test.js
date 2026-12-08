/**
 * Finished course-card store. MOCK holes only. No golfapi request is made.
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { handleGolfProxy } from './golf-proxy.js';
import {
  DEFAULT_PUTS_PER_COURSE_HOUR,
  DEFAULT_PUTS_PER_HOUR,
  MAX_PUT_BYTES,
  resetCourseCardInflightForTests,
} from './course-card.js';
import { putCourseCard } from './scripts/course-card-put.mjs';

class FakeKV {
  constructor() {
    this.store = new Map();
  }
  async get(key) {
    return this.store.get(key) ?? null;
  }
  async put(key, value) {
    this.store.set(key, String(value));
  }
}

/** MOCK. About 401 yd north of the green, inside a small outline. */
function mockCard(extra = {}) {
  return {
    source: 'golfapi',
    count: 1,
    holes: [
      {
        hole: 1,
        tee: { lat: 35.523295, lng: -92.04 },
        green: { lat: 35.52, lng: -92.04 },
        par: 4,
        yards: 401,
      },
    ],
    outline: [
      [35.51, -92.05],
      [35.51, -92.03],
      [35.53, -92.03],
      [35.53, -92.05],
    ],
    ...extra,
  };
}

const KEY = 'mock-write-key-0123456789abcdef0123456789';
const WRITE = { 'Content-Type': 'application/json', 'X-Course-Card-Key': KEY };

function env(extra = {}) {
  return {
    GOLFAPI_KV: new FakeKV(),
    ALERT_ADMIN_TOKEN: 'mock-admin-token',
    COURSE_CARD_WRITE_KEY: KEY,
    ...extra,
  };
}

function put(path, live, card = mockCard(), headers = WRITE) {
  return call(path, { method: 'PUT', headers, body: JSON.stringify(card) }, live);
}

async function call(path, init, live) {
  const response = await handleGolfProxy(
    new Request(`https://worker.test${path}`, init),
    live,
    {},
  );
  const body = await response.json();
  return { status: response.status, body };
}

test('a passing MOCK card is stored, the second read costs 0 credits, and golfapi is not called', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const put = await call('/course-card/v1/mock-course', {
    method: 'PUT',
    headers: WRITE,
    body: JSON.stringify(mockCard()),
  }, live);
  assert.equal(put.status, 200);
  assert.equal(put.body.published, true);
  assert.equal(put.body.credits, 0);
  const again = await call('/course-card/v1/mock-course', { method: 'GET' }, live);
  assert.equal(again.status, 200);
  assert.equal(again.body.credits, 0);
  assert.equal(again.body.mapped, true);
  assert.equal(again.body.card.holes[0].tee.lat, 35.523295);
  assert.equal([...live.GOLFAPI_KV.store.keys()].some((key) => key.startsWith('golfapi:')), false);
});

test('a bundled, hand-pinned, or guarded MOCK course is refused and not stored', async () => {
  resetCourseCardInflightForTests();
  for (const flag of ['bundled', 'handPinned', 'guarded']) {
    const live = env();
    const put = await call('/course-card/v1/mock-guard', {
      method: 'PUT',
      headers: WRITE,
      body: JSON.stringify(mockCard({ [flag]: true })),
    }, live);
    assert.equal(put.status, 409, flag);
    assert.equal(put.body.reason, 'hash-ok', flag);
    assert.equal(put.body.credits, 0, flag);
    assert.equal(live.GOLFAPI_KV.store.has('course-card:v1:mock-guard'), false, flag);
  }
});

test('hidden serves Not mapped yet and revert serves the previous version', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const headers = { 'Content-Type': 'application/json', 'X-Admin-Token': 'mock-admin-token' };
  await call('/course-card/v1/mock-flag', {
    method: 'PUT',
    headers: WRITE,
    body: JSON.stringify(mockCard()),
  }, live);
  await call('/course-card/v1/mock-flag', {
    method: 'PUT',
    headers: WRITE,
    body: JSON.stringify(mockCard({
      holes: [{
        hole: 1,
        tee: { lat: 35.523295, lng: -92.04 },
        green: { lat: 35.52, lng: -92.04 },
        par: 4,
        yards: 390,
      }],
    })),
  }, live);
  const hidden = await call('/course-card/v1/mock-flag/flag', {
    method: 'POST',
    headers,
    body: JSON.stringify({ flag: 'hidden' }),
  }, live);
  assert.equal(hidden.body.message, 'Not mapped yet');
  const open = await call('/course-card/v1/mock-flag', { method: 'GET' }, live);
  assert.equal(open.body.mapped, false);
  assert.equal(open.body.message, 'Not mapped yet');
  const revert = await call('/course-card/v1/mock-flag/flag', {
    method: 'POST',
    headers,
    body: JSON.stringify({ flag: 'revert' }),
  }, live);
  assert.equal(revert.body.reverted, true);
  assert.equal(revert.body.card.holes[0].yards, 401);
  const noToken = await call('/course-card/v1/mock-flag/flag', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ flag: 'hidden' }),
  }, live);
  assert.equal(noToken.status, 401);
});

test('two PUTs of one MOCK course share one write', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const init = {
    method: 'PUT',
    headers: WRITE,
    body: JSON.stringify(mockCard()),
  };
  const [a, b] = await Promise.all([
    call('/course-card/v1/mock-race', init, live),
    call('/course-card/v1/mock-race', init, live),
  ]);
  assert.equal(a.body.published, true);
  assert.equal(b.body.published, true);
  const stored = JSON.parse(live.GOLFAPI_KV.store.get('course-card:v1:mock-race'));
  assert.equal(stored.versions.length, 1);
});

test('a 64-character course id is stored and a 65-character id is rejected', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const init = (id) => ({
    method: 'PUT',
    headers: WRITE,
    body: JSON.stringify(mockCard()),
  });
  const okId = 'a'.repeat(64);
  const put = await call(`/course-card/v1/${okId}`, init(okId), live);
  assert.equal(put.status, 200);
  assert.equal(put.body.published, true);
  assert.equal(live.GOLFAPI_KV.store.has(`course-card:v1:${okId}`), true);
  const badId = 'b'.repeat(65);
  const rejected = await call(`/course-card/v1/${badId}`, init(badId), live);
  assert.equal(rejected.status, 400);
  assert.deepEqual(rejected.body, { error: 'bad_id' });
  assert.equal(live.GOLFAPI_KV.store.has(`course-card:v1:${badId}`), false);
});

function countedHoles(n) {
  return Array.from({ length: n }, (_, i) => ({
    hole: i + 1,
    tee: { lat: 35.523295, lng: -92.04 + i * 0.0001 },
    green: { lat: 35.52, lng: -92.04 + i * 0.0001 },
    par: 4,
    yards: 401,
  }));
}

test('a card count of 36 is published and 37 is rejected', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const put = await call('/course-card/v1/count-36', {
    method: 'PUT',
    headers: WRITE,
    body: JSON.stringify(mockCard({ count: 36, holes: countedHoles(36) })),
  }, live);
  assert.equal(put.status, 200);
  assert.equal(put.body.published, true);
  const over = await call('/course-card/v1/count-37', {
    method: 'PUT',
    headers: WRITE,
    body: JSON.stringify(mockCard({ count: 37, holes: countedHoles(1) })),
  }, live);
  assert.equal(over.status, 400);
  assert.deepEqual(over.body, { error: 'bad_count' });
  assert.equal(live.GOLFAPI_KV.store.has('course-card:v1:count-37'), false);
});

test('the digest lists the MOCK course published in this window', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  await call('/course-card/v1/mock-digest', {
    method: 'PUT',
    headers: WRITE,
    body: JSON.stringify(mockCard()),
  }, live);
  const denied = await call('/admin/greens-no-tees-digest', { method: 'GET' }, live);
  assert.equal(denied.status, 401);
  const digest = await call('/admin/greens-no-tees-digest', {
    method: 'GET',
    headers: { 'X-Admin-Token': 'mock-admin-token' },
  }, live);
  assert.equal(digest.status, 200);
  assert.equal(digest.body.credits, 0);
  assert.equal(digest.body.published, 1);
  assert.deepEqual(digest.body.courses, ['mock-digest']);
});

function yardsCard(yards) {
  return mockCard({
    holes: [{
      hole: 1,
      tee: { lat: 35.523295, lng: -92.04 },
      green: { lat: 35.52, lng: -92.04 },
      par: 4,
      yards,
    }],
  });
}

const rowOf = (live, id) => JSON.parse(live.GOLFAPI_KV.store.get(`course-card:v1:${id}`));

// ---- B25: who may write, and what may be written ----

test('B25: a PUT with no key or a wrong key is refused and nothing is stored', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const plain = { 'Content-Type': 'application/json' };
  const none = await put('/course-card/v1/mock-auth', live, mockCard(), plain);
  assert.equal(none.status, 401);
  for (const bad of ['wrong', KEY.slice(0, -1), `${KEY}x`, KEY.toUpperCase(), '']) {
    const res = await put('/course-card/v1/mock-auth', live, mockCard(), { ...plain, 'X-Course-Card-Key': bad });
    assert.equal(res.status, 401, JSON.stringify(bad));
  }
  const adminToken = await put('/course-card/v1/mock-auth', live, mockCard(), { ...plain, 'X-Admin-Token': 'mock-admin-token' });
  assert.equal(adminToken.status, 401, 'the admin token does not write cards');
  assert.equal(live.GOLFAPI_KV.store.size, 0, 'no card, digest or rate-limit row was written');
  const ok = await put('/course-card/v1/mock-auth', live);
  assert.equal(ok.status, 200);
});

test('B25: an unset or short COURSE_CARD_WRITE_KEY accepts no writes at all', async () => {
  resetCourseCardInflightForTests();
  for (const secret of [undefined, '', '   ', 'short-key', KEY.slice(0, 31)]) {
    const live = env({ COURSE_CARD_WRITE_KEY: secret });
    const withKey = await put('/course-card/v1/mock-off', live, mockCard(), {
      ...WRITE,
      'X-Course-Card-Key': typeof secret === 'string' ? secret : KEY,
    });
    assert.equal(withKey.status, 503, JSON.stringify(secret));
    const noKey = await put('/course-card/v1/mock-off', live, mockCard(), { 'Content-Type': 'application/json' });
    assert.equal(noKey.status, 503, JSON.stringify(secret));
    assert.equal(live.GOLFAPI_KV.store.size, 0);
  }
});

test('B25: reads stay open and need no key', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  await put('/course-card/v1/mock-read', live);
  const get = await call('/course-card/v1/mock-read', { method: 'GET' }, live);
  assert.equal(get.status, 200);
  assert.equal(get.body.mapped, true);
  const off = env({ COURSE_CARD_WRITE_KEY: undefined });
  assert.equal((await call('/course-card/v1/mock-none', { method: 'GET' }, off)).status, 404);
});

test('B25: an empty card, or one with no outline, is refused and not stored', async () => {
  resetCourseCardInflightForTests();
  const live = env({ COURSE_CARD_PUTS_PER_COURSE_HOUR: '100', COURSE_CARD_PUTS_PER_HOUR: '100' });
  const empties = [
    {},
    { ...mockCard(), holes: [], count: 1 },
    mockCard({ count: null, holes: [] }),
  ];
  for (const card of empties) {
    const res = await put('/course-card/v1/mock-empty', live, card);
    assert.equal(res.status, 422, JSON.stringify(card).slice(0, 60));
    assert.equal(res.body.reason, 'empty-card');
    assert.equal(res.body.published, false);
  }
  const noOutline = mockCard();
  delete noOutline.outline;
  for (const card of [noOutline, mockCard({ outline: [] }), mockCard({ outline: [[35.5, -92.05], [35.5, -92.03]] }), mockCard({ outline: 'x' })]) {
    const res = await put('/course-card/v1/mock-empty', live, card);
    assert.equal(res.status, 422);
    assert.equal(res.body.reason, 'no-outline');
  }
  assert.equal(live.GOLFAPI_KV.store.has('course-card:v1:mock-empty'), false);
  assert.equal((await call('/course-card/v1/mock-empty', { method: 'GET' }, live)).status, 404);
});

test('B25: an oversized body is refused, by header and by actual size', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  assert.equal(MAX_PUT_BYTES, 64 * 1024);
  const big = mockCard({ source: 'x'.repeat(64 * 1024) });
  const body = JSON.stringify(big);
  assert.ok(body.length > 64 * 1024);
  const sized = await call('/course-card/v1/mock-big', { method: 'PUT', headers: WRITE, body }, live);
  assert.equal(sized.status, 413);
  // No Content-Length (chunked): the reader still stops at the cap.
  const stream = new ReadableStream({
    start(controller) {
      const bytes = new TextEncoder().encode(body);
      for (let i = 0; i < bytes.length; i += 8192) controller.enqueue(bytes.slice(i, i + 8192));
      controller.close();
    },
  });
  const chunked = await handleGolfProxy(
    new Request('https://worker.test/course-card/v1/mock-big', { method: 'PUT', headers: WRITE, body: stream, duplex: 'half' }),
    live,
    {},
  );
  assert.equal(chunked.status, 413);
  assert.equal(live.GOLFAPI_KV.store.has('course-card:v1:mock-big'), false);
  const many = mockCard({ holes: Array.from({ length: 37 }, (_, i) => ({ ...mockCard().holes[0], hole: i + 1 })), count: 37 });
  assert.equal((await put('/course-card/v1/mock-big', live, many)).body.reason, 'too-many-holes');
  assert.equal((await put('/course-card/v1/mock-big', live)).status, 200, 'a normal card still fits');
});

test('B25: the stored version count is capped, ids never repeat, and the newest card is served', async () => {
  resetCourseCardInflightForTests();
  const live = env({ COURSE_CARD_PUTS_PER_COURSE_HOUR: '100', COURSE_CARD_PUTS_PER_HOUR: '100' });
  const ids = [];
  for (let i = 0; i < 14; i += 1) {
    const res = await put('/course-card/v1/mock-cap', live, yardsCard(380 + i));
    assert.equal(res.status, 200);
    ids.push(res.body.version);
  }
  assert.equal(new Set(ids).size, 14, 'no version id is reused after trimming');
  const row = rowOf(live, 'mock-cap');
  assert.equal(row.versions.length, 10);
  assert.equal(row.versions[0].id, 'mock-cap:5');
  const get = await call('/course-card/v1/mock-cap', { method: 'GET' }, live);
  assert.equal(get.body.card.holes[0].yards, 393);
});

test('B25: the per-course and global hourly rate limits trip, and a bad key does not use them up', async () => {
  resetCourseCardInflightForTests();
  const live = env({ COURSE_CARD_PUTS_PER_COURSE_HOUR: '3', COURSE_CARD_PUTS_PER_HOUR: '5' });
  for (let i = 0; i < 20; i += 1) {
    await put('/course-card/v1/mock-rl', live, mockCard(), { 'Content-Type': 'application/json', 'X-Course-Card-Key': 'bad' });
  }
  for (let i = 0; i < 3; i += 1) assert.equal((await put('/course-card/v1/mock-rl', live)).status, 200);
  const course = await put('/course-card/v1/mock-rl', live);
  assert.equal(course.status, 429);
  assert.equal(course.body.error, 'rate_limited');
  // Refused cards count too, so a leaked key cannot hammer the Worker with junk.
  assert.equal((await put('/course-card/v1/mock-rl2', live, { count: 1, holes: [] })).status, 422);
  assert.equal((await put('/course-card/v1/mock-rl2', live)).status, 200);
  assert.equal((await put('/course-card/v1/mock-rl3', live)).status, 429, 'global limit of 5 reached');
  assert.equal((await call('/course-card/v1/mock-rl', { method: 'GET' }, live)).status, 200, 'reads are never limited');
});

test('B25: a course id with odd characters is refused on PUT', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const res = await put(`/course-card/v1/${encodeURIComponent('a b/../c')}`, live);
  assert.ok([400, 404].includes(res.status));
  assert.equal(live.GOLFAPI_KV.store.size, 0);
});

test('B25: the bulk writer script sends the key as a header, never prints it, and needs a real key', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const fetchImpl = (url, init) => handleGolfProxy(new Request(url, init), live, {});
  const res = await putCourseCard({ workerUrl: 'https://worker.test/', courseId: 'mock-script', card: mockCard(), key: KEY, fetchImpl });
  assert.equal(res.status, 200);
  assert.equal(JSON.stringify(res).includes(KEY), false);
  const denied = await putCourseCard({ workerUrl: 'https://worker.test', courseId: 'mock-script', card: mockCard(), key: `${KEY}0`, fetchImpl });
  assert.equal(denied.status, 401);
  await assert.rejects(
    () => putCourseCard({ workerUrl: 'https://worker.test', courseId: 'x', card: mockCard(), key: undefined, fetchImpl }),
    (error) => !String(error.message).includes(KEY),
  );
  await assert.rejects(() => putCourseCard({ workerUrl: 'https://worker.test', courseId: 'x', card: mockCard(), key: 'short', fetchImpl }));
});

// ---- B26: a revert stays pinned ----

test('B26: v1 good, v2 bad, revert, then a v3 PUT does not shift what is served', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const admin = { 'Content-Type': 'application/json', 'X-Admin-Token': 'mock-admin-token' };
  const flag = (value) => call('/course-card/v1/mock-pin/flag', { method: 'POST', headers: admin, body: JSON.stringify({ flag: value }) }, live);
  const served = async () => (await call('/course-card/v1/mock-pin', { method: 'GET' }, live)).body;
  assert.equal((await put('/course-card/v1/mock-pin', live, yardsCard(401))).status, 200); // v1 good
  assert.equal((await put('/course-card/v1/mock-pin', live, yardsCard(390))).status, 200); // v2 bad
  const reverted = await flag('revert');
  assert.equal(reverted.body.card.holes[0].yards, 401);
  assert.equal((await served()).card.holes[0].yards, 401);

  const v3 = await put('/course-card/v1/mock-pin', live, yardsCard(402));
  assert.equal(v3.status, 409);
  assert.equal(v3.body.reason, 'reverted');
  assert.equal((await served()).card.holes[0].yards, 401, 'still v1, not the bad v2');
  assert.equal(rowOf(live, 'mock-pin').versions.length, 2, 'the refused PUT stored nothing');
  assert.equal((await flag('revert')).body.card.holes[0].yards, 401, 'reverting again does not move the pin');

  // Releasing the hold serves the last good card, never the rejected v2.
  assert.equal((await flag('live')).body.card.holes[0].yards, 401);
  assert.equal((await served()).card.holes[0].yards, 401);
  const fixed = await put('/course-card/v1/mock-pin', live, yardsCard(403));
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.version, 'mock-pin:3');
  assert.equal((await served()).card.holes[0].yards, 403);
  // A revert after v3 pins v1 (the last good one before v3), and later PUTs cannot move it.
  assert.equal((await flag('revert')).body.card.holes[0].yards, 401);
});

test('B26: trimming old versions never drops the pinned one', async () => {
  resetCourseCardInflightForTests();
  const live = env({ COURSE_CARD_PUTS_PER_COURSE_HOUR: '100', COURSE_CARD_PUTS_PER_HOUR: '100' });
  const admin = { 'Content-Type': 'application/json', 'X-Admin-Token': 'mock-admin-token' };
  for (let i = 0; i < 3; i += 1) await put('/course-card/v1/mock-trim', live, yardsCard(380 + i));
  await call('/course-card/v1/mock-trim/flag', { method: 'POST', headers: admin, body: JSON.stringify({ flag: 'revert' }) }, live);
  await call('/course-card/v1/mock-trim/flag', { method: 'POST', headers: admin, body: JSON.stringify({ flag: 'live' }) }, live);
  for (let i = 0; i < 12; i += 1) await put('/course-card/v1/mock-trim', live, yardsCard(400 + i));
  const row = rowOf(live, 'mock-trim');
  assert.equal(row.versions.length, 10);
  assert.equal(row.versions[row.versions.length - 1].holes[0].yards, 411);
});

// ---- B33: a bad id never throws ----

test('B33: a malformed % or an over-long course id is a 400, on every course-card route', async () => {
  resetCourseCardInflightForTests();
  const live = env();
  const admin = { 'Content-Type': 'application/json', 'X-Admin-Token': 'mock-admin-token' };
  const long = 'a'.repeat(65);
  for (const bad of ['%E0', '%', '%zz', '%C0%AF', long]) {
    const get = await call(`/course-card/v1/${bad}`, { method: 'GET' }, live);
    assert.equal(get.status, 400, `GET ${bad.slice(0, 12)}`);
    assert.equal(get.body.error, 'bad_id');
    assert.equal((await put(`/course-card/v1/${bad}`, live)).status, 400, `PUT ${bad.slice(0, 12)}`);
    const flag = await call(`/course-card/v1/${bad}/flag`, { method: 'POST', headers: admin, body: '{"flag":"hidden"}' }, live);
    assert.equal(flag.status, 400, `flag ${bad.slice(0, 12)}`);
  }
  assert.equal(live.GOLFAPI_KV.store.size, 0);
  // 64 characters is the longest id served. A real id and a slug id still work.
  assert.equal((await call(`/course-card/v1/${'a'.repeat(64)}`, { method: 'GET' }, live)).status, 404);
  assert.equal((await put('/course-card/v1/desoto-hot-springs-village-ar', live)).status, 200);
  assert.equal((await call('/course-card/v1/012141520625312276771', { method: 'GET' }, live)).status, 404);
});

test('B25: count must be omitted or an integer 1..36; a huge count is a 422, not an OOM', async () => {
  resetCourseCardInflightForTests();
  const live = env({ COURSE_CARD_PUTS_PER_COURSE_HOUR: '100', COURSE_CARD_PUTS_PER_HOUR: '100' });
  const started = Date.now();
  for (const count of [1e9, -1, 1.5, '36', 37, 0]) {
    const res = await put('/course-card/v1/mock-count', live, mockCard({ count }));
    assert.equal(res.status, 400, String(count));
    assert.deepEqual(res.body, { error: 'bad_count' }, String(count));
  }
  assert.ok(Date.now() - started < 2000, 'count 1e9 must return quickly');
  assert.equal(live.GOLFAPI_KV.store.has('course-card:v1:mock-count'), false);
  const holes18 = Array.from({ length: 18 }, (_, i) => ({ ...mockCard().holes[0], hole: i + 1 }));
  const ok = await put('/course-card/v1/mock-count', live, mockCard({ holes: holes18, count: 18 }));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.published, true);
  // 36 is the cap and is accepted when every hole is present.
  const holes36 = Array.from({ length: 36 }, (_, i) => ({ ...mockCard().holes[0], hole: i + 1 }));
  assert.equal((await put('/course-card/v1/mock-count-36', live, mockCard({ holes: holes36, count: 36 }))).status, 200);
});

test('B25: the default rate limits are 6 per course per hour and 120 per hour', async () => {
  assert.equal(DEFAULT_PUTS_PER_COURSE_HOUR, 6);
  assert.equal(DEFAULT_PUTS_PER_HOUR, 120);
  resetCourseCardInflightForTests();
  const live = env(); // no override: the shipped defaults
  for (let i = 0; i < 6; i += 1) assert.equal((await put('/course-card/v1/mock-def', live)).status, 200);
  const seventh = await put('/course-card/v1/mock-def', live);
  assert.equal(seventh.status, 429);
  // 20 courses x 6 PUTs would be 120. After 6 on mock-def (already at the course cap)
  // and 6 on each of 19 more courses = 120, the next course is refused.
  for (let c = 0; c < 19; c += 1) {
    for (let i = 0; i < 6; i += 1) {
      assert.equal((await put(`/course-card/v1/mock-def-${c}`, live)).status, 200, `${c}:${i}`);
    }
  }
  assert.equal((await put('/course-card/v1/mock-def-last', live)).status, 429);
});
