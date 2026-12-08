import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import worker from './entry.js';

const INSTALL = 'id_1700000000000_abcdefgh';
const KEY = 'k'.repeat(40);

function boards() {
  const writes = [];
  return {
    writes,
    async get() {
      return null;
    },
    async put(key) {
      writes.push(key);
    },
  };
}

describe('entry.js sends /golfapi/* only to golf-proxy.js', () => {
  test('a GOLFAPI_ALLOWLIST secret exempts nobody; only the exempt key does', async () => {
    const env = { GOLFAPI_ALLOWLIST: INSTALL, GOLFAPI_EXEMPT_KEY: KEY, BOARDS: boards() };
    const status = async (headers) => {
      const response = await worker.fetch(new Request('https://x.test/golfapi/v2.3/status', { headers }), env, {});
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.equal((await status({ 'X-Install-Id': INSTALL })).exempt, false);
    assert.equal((await status({ 'X-Install-Id': INSTALL, 'X-ShotTraxx-Exempt-Key': 'wrong'.repeat(8) })).exempt, false);
    assert.equal((await status({ 'X-Install-Id': 'id_other_install', 'X-ShotTraxx-Exempt-Key': KEY })).exempt, true);
  });

  test('a lookup for an allowlisted install never reaches the old live golfapi handler', async () => {
    const previous = globalThis.fetch;
    let upstream = 0;
    globalThis.fetch = async () => {
      upstream += 1;
      throw new Error('no upstream calls in this test');
    };
    try {
      const store = boards();
      const env = { GOLFAPI_ALLOWLIST: INSTALL, GOLFAPI_KEY: 'k', BOARDS: store };
      for (const path of ['/golfapi/v2.3/courses/abc', '/golfapi/v2.3/courses/abc/', '/golfapi/v2.3/', '/golfapi/v2.3', '/golfapi/v2.3//courses/abc']) {
        await worker.fetch(new Request(`https://x.test${path}`, { headers: { 'X-Install-Id': INSTALL } }), env, {});
      }
      assert.equal(upstream, 0);
      assert.deepEqual(store.writes, []);
    } finally {
      globalThis.fetch = previous;
    }
  });
});
