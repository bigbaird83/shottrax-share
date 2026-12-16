import { describe, expect, it } from "vitest";
import entry from "./entry.js";

// B8: the phone sends X-Board-Secret. The Worker stores only a hash of it and then
// refuses board writes without it. Reads are unchanged.
const ORIGIN = "https://shottrax-share.example";
const CODE = "BK3MCQ";
const SECRET = "a".repeat(20) + "0123456789abcdef0123456789abcdef0123456789ab";
const OTHER = "b".repeat(64);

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

function call(store, { method = "GET", body, secret, seq, path = `/${CODE}`, accept = "application/json" } = {}) {
  const headers = { Accept: accept };
  if (body) headers["Content-Type"] = "application/json";
  if (secret !== undefined) headers["X-Board-Secret"] = secret;
  if (seq !== undefined) headers["X-Board-Seq"] = String(seq);
  return entry.fetch(
    new Request(`${ORIGIN}${path}`, { method, body, headers }),
    { BOARDS: store.BOARDS, GOLFAPI_KV: store.BOARDS },
    { waitUntil() {} },
  );
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("live board writer secret (B8)", () => {
  it("the first PUT with a secret stores only its hash", async () => {
    const store = kvStore();
    const res = await call(store, { method: "PUT", body: '{"hole":1}', secret: SECRET, seq: 1 });
    expect(res.status).toBe(200);
    const row = store.rows.get(CODE);
    expect(row.metadata.wh).toBe(await sha256Hex("shottrax-board-writer-v1:" + SECRET));
    expect(row.metadata.seq).toBe(1);
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(await res.text()).not.toContain(SECRET);
  });

  it("refuses a later PUT with no secret or the wrong one, and writes nothing", async () => {
    const store = kvStore();
    await call(store, { method: "PUT", body: '{"hole":1}', secret: SECRET });
    for (const secret of [undefined, OTHER]) {
      const res = await call(store, { method: "PUT", body: '{"hole":9}', secret });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "board_locked" });
    }
    expect(store.rows.get(CODE).value).toBe('{"hole":1}');
  });

  it("a locked board refuses a stranger even with a newer seq, and does not show the stale header", async () => {
    const store = kvStore();
    await call(store, { method: "PUT", body: '{"hole":5}', secret: SECRET, seq: 50 });
    const newer = await call(store, { method: "PUT", body: '{"hole":9}', secret: OTHER, seq: 99 });
    expect(newer.status).toBe(403);
    const older = await call(store, { method: "PUT", body: '{"hole":9}', seq: 1 });
    expect(older.status).toBe(403);
    expect(older.headers.get("X-Board-Stale")).toBeNull();
    expect(store.rows.get(CODE).metadata.seq).toBe(50);
  });

  it("accepts the right secret and keeps the hash", async () => {
    const store = kvStore();
    await call(store, { method: "PUT", body: '{"hole":1}', secret: SECRET, seq: 1 });
    const wh = store.rows.get(CODE).metadata.wh;
    const res = await call(store, { method: "PUT", body: '{"hole":2}', secret: SECRET, seq: 2 });
    expect(res.status).toBe(200);
    expect(store.rows.get(CODE).value).toBe('{"hole":2}');
    expect(store.rows.get(CODE).metadata).toEqual({ seq: 2, wh });
  });

  it("legacy board: an old app with no secret keeps writing until a secret claims it", async () => {
    const store = kvStore();
    expect((await call(store, { method: "PUT", body: '{"hole":1}' })).status).toBe(200);
    expect(store.rows.get(CODE).metadata).toBeNull();
    expect((await call(store, { method: "PUT", body: '{"hole":2}' })).status).toBe(200);
    const claim = await call(store, { method: "PUT", body: '{"hole":3}', secret: SECRET });
    expect(claim.status).toBe(200);
    expect(store.rows.get(CODE).metadata.wh).toMatch(/^[0-9a-f]{64}$/);
    expect((await call(store, { method: "PUT", body: '{"hole":4}' })).status).toBe(403);
    expect((await call(store, { method: "PUT", body: '{"hole":4}', secret: OTHER })).status).toBe(403);
    expect(store.rows.get(CODE).value).toBe('{"hole":3}');
  });

  it("a second secret cannot re-claim a claimed board", async () => {
    const store = kvStore();
    await call(store, { method: "PUT", body: '{"hole":1}', secret: SECRET });
    const wh = store.rows.get(CODE).metadata.wh;
    await call(store, { method: "PUT", body: '{"hole":1}', secret: OTHER });
    expect(store.rows.get(CODE).metadata.wh).toBe(wh);
  });

  it("refuses a malformed secret with 400 and writes nothing", async () => {
    const store = kvStore();
    for (const bad of ["", "short", "x".repeat(31), "x".repeat(129), "has space".padEnd(40, "x"), "a/b".padEnd(40, "x")]) {
      const res = await call(store, { method: "PUT", body: '{"hole":1}', secret: bad });
      expect(res.status, bad).toBe(400);
    }
    expect(store.rows.size).toBe(0);
  });

  it("viewers read a locked board with no secret (JSON and the /s/ page)", async () => {
    const store = kvStore();
    await call(store, { method: "PUT", body: '{"token":"BK3MCQ","courseName":"Greystone","holes":[]}', secret: SECRET });
    const json = await call(store);
    expect(json.status).toBe(200);
    const text = await json.text();
    expect(text).toContain("Greystone");
    expect(text).not.toContain("wh");
    const page = await call(store, { path: `/s/${CODE}`, accept: "text/html" });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Greystone");
  });

  it("DELETE on a board stays 405, with or without the secret", async () => {
    const store = kvStore();
    await call(store, { method: "PUT", body: '{"hole":1}', secret: SECRET });
    for (const secret of [undefined, SECRET, OTHER]) {
      expect((await call(store, { method: "DELETE", secret })).status).toBe(405);
    }
    expect(store.rows.get(CODE).value).toBe('{"hole":1}');
  });
});

describe("live board CORS headers (B4/B8)", () => {
  const allow = (res) => (res.headers.get("Access-Control-Allow-Headers") ?? "").split(",").map((h) => h.trim().toLowerCase());

  it("the board OPTIONS preflight allows X-Board-Seq and X-Board-Secret and exposes X-Board-Stale", async () => {
    const store = kvStore();
    const res = await call(store, { method: "OPTIONS" });
    expect(allow(res)).toEqual(expect.arrayContaining(["content-type", "x-install-id", "x-board-seq", "x-board-secret"]));
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe("X-Board-Stale");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("a board PUT response lists the same headers, including a stale answer", async () => {
    const store = kvStore();
    const ok = await call(store, { method: "PUT", body: '{"hole":2}', secret: SECRET, seq: 2 });
    expect(ok.status).toBe(200);
    expect(allow(ok)).toEqual(expect.arrayContaining(["x-board-seq", "x-board-secret"]));
    expect(ok.headers.get("Access-Control-Expose-Headers")).toBe("X-Board-Stale");
    const stale = await call(store, { method: "PUT", body: '{"hole":1}', secret: SECRET, seq: 1 });
    expect(stale.headers.get("X-Board-Stale")).toBe("1");
    expect(stale.headers.get("Access-Control-Expose-Headers")).toBe("X-Board-Stale");
    const refused = await call(store, { method: "PUT", body: '{"hole":3}', secret: OTHER, seq: 3 });
    expect(refused.status).toBe(403);
    expect(allow(refused)).toEqual(expect.arrayContaining(["x-board-seq", "x-board-secret"]));
  });

  it("golf and overlay routes keep their CORS as it was", async () => {
    const store = kvStore();
    for (const path of ["/golfapi/v2.3/courses/pebble", "/osm/v1/overlay", "/meta/golfapi"]) {
      const res = await call(store, { method: "OPTIONS", path });
      expect(allow(res), path).toEqual(["content-type", "x-install-id"]);
      expect(res.headers.get("Access-Control-Expose-Headers"), path).toBeNull();
    }
  });

  it("course report CORS is unchanged", async () => {
    const store = kvStore();
    const res = await call(store, { method: "OPTIONS", path: "/v1/course-reports" });
    expect(allow(res)).toEqual(["content-type", "x-install-id", "authorization"]);
    expect(res.headers.get("Access-Control-Expose-Headers")).toBeNull();
  });

  it("entry.js live CORS list matches (used when entry wraps a live response)", async () => {
    const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("./entry.js", import.meta.url), "utf8"));
    const fn = src.slice(src.indexOf("function liveCorsHeaders"), src.indexOf("function withLiveCors"));
    expect(fn).toContain('headers["Access-Control-Allow-Headers"] += ", X-Board-Seq, X-Board-Secret"');
    expect(fn).toContain('headers["Access-Control-Expose-Headers"] = "X-Board-Stale"');
    expect(fn).toContain('"Content-Type, X-Install-Id, Authorization"');
  });
});
