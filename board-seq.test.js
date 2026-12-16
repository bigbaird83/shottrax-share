import { describe, expect, it } from "vitest";
import entry from "./entry.js";

// B4: live board uploads carry X-Board-Seq. An older seq never replaces a newer board.
const ORIGIN = "https://shottrax-share.example";
const CODE = "BK3MCQ";
const DAY = 60 * 60 * 24;

function kvStore() {
  const rows = new Map();
  return {
    rows,
    BOARDS: {
      async get(key) {
        return rows.get(key)?.value ?? null;
      },
      async getWithMetadata(key) {
        const row = rows.get(key);
        return row ? { value: row.value, metadata: row.metadata ?? null } : { value: null, metadata: null };
      },
      async put(key, value, opts) {
        rows.set(key, { value, opts, metadata: opts?.metadata ?? null });
      },
      async delete(key) {
        rows.delete(key);
      },
      async list() {
        return { keys: [], list_complete: true };
      },
    },
  };
}

async function put(store, body, seq, code = CODE) {
  const headers = { "Content-Type": "application/json" };
  if (seq !== undefined) headers["X-Board-Seq"] = String(seq);
  return entry.fetch(
    new Request(`${ORIGIN}/${code}`, { method: "PUT", body, headers }),
    { BOARDS: store.BOARDS, GOLFAPI_KV: store.BOARDS },
    { waitUntil() {} },
  );
}

async function read(store, code = CODE) {
  const res = await entry.fetch(
    new Request(`${ORIGIN}/${code}`, { headers: { Accept: "application/json" } }),
    { BOARDS: store.BOARDS, GOLFAPI_KV: store.BOARDS },
    { waitUntil() {} },
  );
  return res.text();
}

describe("live board seq (B4)", () => {
  it("stores the seq and replaces the board with a newer one", async () => {
    const store = kvStore();
    expect((await put(store, '{"hole":1}', 100)).status).toBe(200);
    expect(store.rows.get(CODE).metadata).toEqual({ seq: 100 });
    expect(store.rows.get(CODE).opts.expirationTtl).toBe(7 * DAY);
    const newer = await put(store, '{"hole":2}', 101);
    expect(newer.status).toBe(200);
    expect(await newer.text()).toBe('{"hole":2}');
    expect(await read(store)).toBe('{"hole":2}');
    expect(store.rows.get(CODE).metadata).toEqual({ seq: 101 });
  });

  it("ignores an older seq with a harmless 200 and keeps the newer board", async () => {
    const store = kvStore();
    await put(store, '{"hole":5}', 500);
    const stale = await put(store, '{"hole":3}', 499);
    expect(stale.status).toBe(200);
    expect(stale.headers.get("X-Board-Stale")).toBe("1");
    expect(await stale.text()).toBe('{"hole":5}');
    expect(await read(store)).toBe('{"hole":5}');
    expect(store.rows.get(CODE).metadata).toEqual({ seq: 500 });
  });

  it("accepts the same seq again (a retry of the upload that already landed)", async () => {
    const store = kvStore();
    await put(store, '{"hole":5}', 500);
    const again = await put(store, '{"hole":5,"x":1}', 500);
    expect(again.status).toBe(200);
    expect(again.headers.get("X-Board-Stale")).toBeNull();
    expect(await read(store)).toBe('{"hole":5,"x":1}');
  });

  it("old apps with no seq keep working and never get seq metadata", async () => {
    const store = kvStore();
    const first = await put(store, '{"hole":1}');
    expect(first.status).toBe(200);
    expect(store.rows.get(CODE).opts).toEqual({ expirationTtl: 7 * DAY });
    expect(store.rows.get(CODE).metadata).toBeNull();
    const second = await put(store, '{"hole":2}');
    expect(second.status).toBe(200);
    expect(await read(store)).toBe('{"hole":2}');
  });

  it("a no-seq upload replaces the board but keeps the stored seq", async () => {
    const store = kvStore();
    await put(store, '{"hole":4}', 40);
    expect((await put(store, '{"hole":5}')).status).toBe(200);
    expect(await read(store)).toBe('{"hole":5}');
    expect(store.rows.get(CODE).metadata).toEqual({ seq: 40 });
    const stale = await put(store, '{"hole":3}', 39);
    expect(stale.headers.get("X-Board-Stale")).toBe("1");
    expect(await read(store)).toBe('{"hole":5}');
  });

  it("a first upload with a seq lands on a board an old app wrote", async () => {
    const store = kvStore();
    await put(store, '{"hole":1}');
    const res = await put(store, '{"hole":2}', 7);
    expect(res.status).toBe(200);
    expect(await read(store)).toBe('{"hole":2}');
    expect(store.rows.get(CODE).metadata).toEqual({ seq: 7 });
  });

  it("refuses a malformed seq with 400 and writes nothing", async () => {
    const store = kvStore();
    for (const bad of ["abc", "-1", "0", "1.5", "12345678901234567", " ", "9007199254740993"]) {
      const res = await put(store, '{"hole":1}', bad);
      expect(res.status, bad).toBe(400);
    }
    expect(store.rows.size).toBe(0);
  });

  it("works on a KV without getWithMetadata (seq still stored on write)", async () => {
    const store = kvStore();
    delete store.BOARDS.getWithMetadata;
    expect((await put(store, '{"hole":1}', 3)).status).toBe(200);
    expect(store.rows.get(CODE).metadata).toEqual({ seq: 3 });
  });
});
