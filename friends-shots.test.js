import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import entry, { FriendGuessLimiter } from "./entry.js";

const ORIGIN = "https://shottrax-share.bcbaird.workers.dev";

function friendKey(suffix) {
  return `${suffix}${"a".repeat(32)}`.slice(0, 43);
}

function sqliteState(name) {
  const db = new DatabaseSync(":memory:");
  const storage = {
    sql: {
      exec(query, ...bindings) {
        const text = String(query);
        const select = /^\s*select\b/i.test(text);
        let rows = [];
        if (!select && bindings.length === 0) db.exec(text);
        else if (select) rows = db.prepare(text).all(...bindings);
        else db.prepare(text).run(...bindings);
        return {
          toArray() {
            return rows;
          },
          one() {
            if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`);
            return rows[0];
          },
        };
      },
    },
    transactionSync(fn) {
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
  let ready = Promise.resolve();
  return {
    id: { name },
    storage,
    blockConcurrencyWhile(fn) {
      ready = ready.then(() => fn());
      return ready;
    },
  };
}

function createLimiterNamespace() {
  const objects = new Map();
  return {
    idFromName(name) {
      if (typeof name !== "string" || name.length === 0 || name.length > 512) throw new Error("bad durable object name");
      return { name };
    },
    get(id) {
      const name = id && id.name;
      let obj = objects.get(name);
      if (!obj) {
        obj = new FriendGuessLimiter(sqliteState(name), {});
        objects.set(name, obj);
      }
      // A real stub accepts fetch(input, init) and delivers one Request to the class.
      return {
        fetch(input, init) {
          const request = input instanceof Request ? input : new Request(input, init);
          return obj.fetch(request);
        },
      };
    },
  };
}


// Made-up people, course and coordinates only (not a real course).

describe("friend round shots on shared rounds", () => {
  let kv;
  let env;

  beforeEach(() => {
    kv = new Map();
    env = {
      BOARDS: {
        async get(key) {
          const row = kv.get(key);
          return row ? row.value : null;
        },
        async put(key, value, options) {
          kv.set(key, { value, expirationTtl: options && Number.isFinite(options.expirationTtl) ? options.expirationTtl : undefined });
        },
        async delete(key) {
          kv.delete(key);
        },
        async list(options = {}) {
          const prefix = typeof options.prefix === "string" ? options.prefix : "";
          const names = [...kv.keys()].filter((name) => name.startsWith(prefix)).sort();
          return { keys: names.map((name) => ({ name })), list_complete: true };
        },
      },
      FRIEND_GUESSES: createLimiterNamespace(),
    };
  });

  afterEach(() => {
    kv = new Map();
  });

  async function invoke(pathname, { method = "POST", body, friend, ip } = {}) {
    const headers = {};
    if (friend) headers["X-Friend-Key"] = friend;
    if (ip) headers["CF-Connecting-IP"] = ip;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await entry.fetch(new Request(ORIGIN + pathname, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }), env, { waitUntil() {} });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, text, json };
  }

  async function mint(suffix) {
    const key = friendKey(suffix);
    const created = await invoke("/v1/friends/code", { friend: key, body: {} });
    expect(created.status).toBe(200);
    return { key, code: created.json.code, ownerId: created.json.ownerId };
  }

  async function befriend(from, to) {
    const sent = await invoke("/v1/friends/requests", { friend: from.key, body: { code: to.code } });
    expect(sent.json).toEqual({ status: "pending", ownerId: to.ownerId });
    const accepted = await invoke("/v1/friends/requests/accept", { friend: to.key, body: { ownerId: from.ownerId } });
    expect(accepted.json).toEqual({ status: "friends", ownerId: from.ownerId });
  }

  // Hole 1: Dr 236 yd (both points), 7i 158 yd (start only), two putts. Club table [Dr, 7i, Putt].
  const H1 = [
    [1, 0, 236, 1, 3, 3610000, -9420000, 200, 100],
    [2, 1, 158, 4, 1, 0, 0],
    [3, 2, -1, 6],
    [4, 2, -1, 5],
  ];
  const H2 = [[1, 0, 220, 2, 3, 3610100, -9420100, 180, 90], [2, 2, -1, 5]];

  function round(id, extra = {}) {
    return {
      id,
      courseName: "Mock Pines GC",
      playedOn: "2026-12-12",
      gross: 9,
      toPar: 1,
      holes: [
        { hole: 1, score: 4, par: 4, putts: 2, sh: H1 },
        { hole: 2, score: 5, par: 4, putts: 1, sh: H2 },
      ],
      shotsV: 1,
      shotClubs: ["Dr", "7i", "Putt"],
      ...extra,
    };
  }

  function plain(id) {
    const r = round(id);
    const { shotsV: _v, shotClubs: _c, ...rest } = r;
    return { ...rest, holes: r.holes.map(({ sh: _sh, ...h }) => h) };
  }

  const share = (who, body, ip) => invoke("/v1/friends/rounds", { method: "PUT", friend: who.key, body: { share: true, round: body }, ip });
  const fetchRounds = async (who) => {
    const res = await invoke("/v1/friends/rounds", { method: "GET", friend: who.key });
    expect(res.status).toBe(200);
    return res.json.rounds;
  };
  const clear = (who, body = {}, ip) => invoke("/v1/friends/rounds/shots/clear", { friend: who.key, body, ip });

  async function crew(tag) {
    const golfer = await mint(tag + "-golfer");
    const pal = await mint(tag + "-pal");
    const outsider = await mint(tag + "-out");
    await befriend(pal, golfer);
    return { golfer, pal, outsider };
  }

  it("publish stores the compact shots and serves them to friends only", async () => {
    const { golfer, pal, outsider } = await crew("sh-pub");
    const res = await share(golfer, round("r1"));
    expect(res.status).toBe(200);
    const seen = (await fetchRounds(pal)).find((r) => r.id === "r1");
    expect(seen.shotsV).toBe(1);
    expect(seen.shotClubs).toEqual(["Dr", "7i", "Putt"]);
    expect(seen.holes[0].sh).toEqual(H1);
    expect(seen.holes[1].sh).toEqual(H2);
    expect(seen.ownerId).toBe(golfer.ownerId);
    expect((await fetchRounds(outsider)).some((r) => r.id === "r1")).toBe(false);
    const stored = JSON.parse(kv.get("fr:rounds:" + golfer.ownerId).value);
    expect(stored[0].holes[0].sh).toEqual(H1);
  });

  it("a round without shots and an off round are stored as sent", async () => {
    const { golfer, pal } = await crew("sh-plain");
    expect((await share(golfer, plain("old1"))).status).toBe(200);
    const off = { ...plain("off1"), shotsV: 1, shotsOff: true };
    expect((await share(golfer, off)).status).toBe(200);
    const rows = await fetchRounds(pal);
    const old = rows.find((r) => r.id === "old1");
    expect(old.shotsV).toBeUndefined();
    expect(old.holes.some((h) => "sh" in h)).toBe(false);
    const gone = rows.find((r) => r.id === "off1");
    expect(gone.shotsOff).toBe(true);
    expect(gone.shotClubs).toBeUndefined();
  });

  const BAD = [
    ["version 2", { shotsV: 2 }],
    ["rows without version", { shotsV: undefined }],
    ["off with rows", { shotsOff: true }],
    ["off not true", { shotsOff: false }],
    ["club table not a list", { shotClubs: "Dr" }],
    ["repeat club", { shotClubs: ["Dr", "Dr", "Putt"] }],
    ["club with a name", { shotClubs: ["Chris P. driver", "7i", "Putt"] }],
    ["too many clubs", { shotClubs: Array.from({ length: 25 }, (_, i) => "C" + i) }],
  ];

  it.each(BAD)("refuses %s with invalid_body and stores nothing", async (_label, extra) => {
    const { golfer } = await crew("sh-bad-" + _label.replace(/\W/g, ""));
    const body = { ...round("bad1"), ...extra };
    for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
    const res = await share(golfer, body);
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "invalid_body" });
    expect(kv.has("fr:rounds:" + golfer.ownerId)).toBe(false);
  });

  const BAD_ROWS = [
    ["stroke numbers not rising", [[1, 0, 200, 0], [1, 0, 100, 0]]],
    ["club index past the table", [[1, 3, 200, 0]]],
    ["putt with yards", [[1, 2, 5, 0]]],
    ["putt with a point", [[1, 2, -1, 0, 1, 10, 10]]],
    ["over 700 yards", [[1, 0, 701, 0]]],
    ["mask 3 with one point", [[1, 0, 200, 0, 3, 1, 1]]],
    ["fraction", [[1, 0, 200.5, 0]]],
    ["coordinate off the globe", [[1, 0, 200, 0, 1, 9000001, 0]]],
    ["16 shots", Array.from({ length: 16 }, (_, i) => [i + 1, 0, 100, 0])],
    ["a name in a row", [[1, 0, 200, "Chris P."]]],
    ["an object row", [{ lat: 36.1, lon: -94.2 }]],
  ];

  it.each(BAD_ROWS)("refuses a hole whose rows have %s", async (_label, rows) => {
    const { golfer } = await crew("sh-row-" + _label.replace(/\W/g, ""));
    const body = round("bad2");
    body.holes[0].sh = rows;
    const res = await share(golfer, body);
    expect(res.status).toBe(400);
    expect(kv.has("fr:rounds:" + golfer.ownerId)).toBe(false);
  });

  it("GPS keys on a hole are still refused", async () => {
    const { golfer } = await crew("sh-gps");
    const body = round("gps1");
    body.holes[0].lat = 36.1;
    expect((await share(golfer, body)).status).toBe(400);
  });

  it("clear drops shots from every shared round and past pick, marks them off, keeps scores", async () => {
    const { golfer, pal, outsider } = await crew("sh-clear");
    await befriend(outsider, golfer);
    expect((await share(golfer, round("r1"))).status).toBe(200);
    expect((await share(golfer, plain("r2"))).status).toBe(200);
    // A past pick written straight to KV with shots (an older stored shape), only for pal.
    const rows = JSON.parse(kv.get("fr:rounds:" + golfer.ownerId).value);
    rows.push({ ...round("p1"), ownerId: golfer.ownerId, to: [pal.ownerId] });
    kv.set("fr:rounds:" + golfer.ownerId, { value: JSON.stringify(rows) });
    const palOwn = await share(pal, round("pal1"));
    expect(palOwn.status).toBe(200);

    const res = await clear(golfer);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, cleared: 2 });
    const stored = JSON.parse(kv.get("fr:rounds:" + golfer.ownerId).value);
    expect(stored.length).toBe(3);
    for (const r of stored) {
      expect(r.shotsOff).toBe(true);
      expect(r.shotsV).toBe(1);
      expect(r.shotClubs).toBeUndefined();
      expect(r.holes.every((h) => !("sh" in h))).toBe(true);
      expect(r.holes.map((h) => h.score)).toEqual([4, 5]);
    }
    expect(stored.find((r) => r.id === "p1").to).toEqual([pal.ownerId]);
    expect(JSON.stringify(stored).includes("3610000")).toBe(false);
    // The friend's own rounds are untouched.
    const palRow = JSON.parse(kv.get("fr:rounds:" + pal.ownerId).value)[0];
    expect(palRow.holes[0].sh).toEqual(H1);
    const seen = (await fetchRounds(pal)).filter((r) => r.ownerId === golfer.ownerId);
    expect(seen.map((r) => r.id).sort()).toEqual(["p1", "r1", "r2"]);
    expect(seen.every((r) => r.shotsOff === true)).toBe(true);
    // The past pick still reaches only pal.
    expect((await fetchRounds(outsider)).some((r) => r.id === "p1")).toBe(false);
    // Again: harmless.
    expect((await clear(golfer)).json).toEqual({ ok: true, cleared: 0 });
  });

  it("clear: empty body is fine; unknown fields, no key, or an unknown key are refused", async () => {
    const { golfer } = await crew("sh-clear-body");
    const empty = await invoke("/v1/friends/rounds/shots/clear", { friend: golfer.key });
    expect(empty.status).toBe(200);
    expect(empty.json).toEqual({ ok: true, cleared: 0 });
    expect(kv.has("fr:rounds:" + golfer.ownerId)).toBe(false);
    expect((await clear(golfer, { all: true })).status).toBe(400);
    expect((await invoke("/v1/friends/rounds/shots/clear", { body: {} })).status).toBe(401);
    expect((await clear({ key: friendKey("sh-nobody") })).status).toBe(401);
    expect((await invoke("/v1/friends/rounds/shots/clear", { method: "GET", friend: golfer.key })).status).toBe(405);
  });

  it("clear counts toward the 60 per hour publish limit per IP", async () => {
    const { golfer } = await crew("sh-clear-ip");
    const ip = "203.0.113.77";
    for (let i = 0; i < 60; i += 1) {
      const ok = await clear(golfer, {}, ip);
      expect(ok.status).toBe(200);
    }
    const over = await clear(golfer, {}, ip);
    expect(over.status).toBe(429);
    expect(over.json).toEqual({ error: "rate_limited" });
    expect((await share(golfer, round("r9"), ip)).status).toBe(429);
  });

  it("remove and block end a friend's access to the rounds and their shots", async () => {
    const { golfer, pal } = await crew("sh-access");
    const other = await mint("sh-access-other");
    await befriend(other, golfer);
    expect((await share(golfer, round("r1"))).status).toBe(200);
    expect((await fetchRounds(pal)).some((r) => r.id === "r1")).toBe(true);
    expect((await invoke("/v1/friends/remove", { friend: golfer.key, body: { ownerId: pal.ownerId } })).status).toBe(200);
    const palText = (await invoke("/v1/friends/rounds", { method: "GET", friend: pal.key })).text;
    expect(palText.includes("r1")).toBe(false);
    expect(palText.includes("3610000")).toBe(false);
    expect((await fetchRounds(other)).some((r) => r.id === "r1")).toBe(true);
    expect((await invoke("/v1/friends/block", { friend: other.key, body: { ownerId: golfer.ownerId } })).status).toBe(200);
    const otherText = (await invoke("/v1/friends/rounds", { method: "GET", friend: other.key })).text;
    expect(otherText.includes("3610000")).toBe(false);
  });

  it("unshare and delete remove the round, shots included", async () => {
    const { golfer, pal } = await crew("sh-del");
    await share(golfer, round("r1"));
    await share(golfer, round("r2"));
    expect((await invoke("/v1/friends/rounds/delete", { friend: golfer.key, body: { ids: ["r1"] } })).json).toEqual({ ok: true, removed: 1 });
    expect((await fetchRounds(pal)).map((r) => r.id)).toEqual(["r2"]);
    expect((await invoke("/v1/friends/rounds", { method: "PUT", friend: golfer.key, body: { share: false, round: null } })).status).toBe(200);
    expect(kv.has("fr:rounds:" + golfer.ownerId)).toBe(false);
  });

  it("a stored row with bad shot data keeps its scorecard and is served without shots", async () => {
    const { golfer, pal } = await crew("sh-stored");
    const bad = { ...round("r1"), ownerId: golfer.ownerId };
    bad.holes[0] = { ...bad.holes[0], sh: [[1, 9, 200, 0]] };
    kv.set("fr:rounds:" + golfer.ownerId, { value: JSON.stringify([bad]) });
    const seen = (await fetchRounds(pal)).find((r) => r.id === "r1");
    expect(seen).toBeTruthy();
    expect(seen.holes.map((h) => h.score)).toEqual([4, 5]);
    expect(seen.holes.some((h) => "sh" in h)).toBe(false);
    expect(seen.shotsV).toBeUndefined();
  });

  const setPast = (who, friend, choice, rounds, ip) =>
    invoke("/v1/friends/past", { method: "PUT", friend: who.key, body: { ownerId: friend.ownerId, choice, rounds }, ip });

  /** An 18-hole round whose publish body is over 8192 bytes once its shots ride along. */
  function oversized(id) {
    const holes = Array.from({ length: 18 }, (_, i) => ({
      hole: i + 1, score: 11, par: 4, putts: 2,
      sh: Array.from({ length: 11 }, (_, k) => k === 0 ? [1, 0, 240, 1, 3, 3610000 + i * 500, -9420000, 1234567, -1234567] : k < 9 ? [k + 1, 1, 123, 2, 3, -1234567, 1234567, 1234567, -1234567] : [k + 1, 2, -1, 6]),
    }));
    return { ...round(id), gross: 198, toPar: 126, holes };
  }

  it("a past pick keeps its shots and serves them only to the friend it was given to", async () => {
    const { golfer, pal, outsider } = await crew("sh-past");
    await befriend(outsider, golfer);
    const res = await setPast(golfer, pal, "10", [round("p1")]);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, shots: true });
    const stored = JSON.parse(kv.get("fr:rounds:" + golfer.ownerId).value)[0];
    expect(stored.to).toEqual([pal.ownerId]);
    expect(stored.shotsV).toBe(1);
    expect(stored.holes[0].sh).toEqual(H1);
    const seen = (await fetchRounds(pal)).find((r) => r.id === "p1");
    expect(seen.shotsV).toBe(1);
    expect(seen.shotClubs).toEqual(["Dr", "7i", "Putt"]);
    expect(seen.holes[0].sh).toEqual(H1);
    expect(seen.holes[1].sh).toEqual(H2);
    expect("to" in seen).toBe(false);
    // A friend of the golfer who was not given the pick sees neither the round nor its shots.
    const otherText = (await invoke("/v1/friends/rounds", { method: "GET", friend: outsider.key })).text;
    expect(otherText.includes("p1")).toBe(false);
    expect(otherText.includes("3610000")).toBe(false);
  });

  it("a past pick's shots go through the publish checks: a bad row refuses the pick, an off round stays off", async () => {
    const { golfer, pal } = await crew("sh-past-check");
    const bad = round("p1");
    bad.holes[0] = { ...bad.holes[0], sh: [[1, 9, 200, 0]] };
    expect((await setPast(golfer, pal, "10", [bad])).status).toBe(400);
    expect(kv.has("fr:rounds:" + golfer.ownerId)).toBe(false);
    const off = { ...plain("p2"), shotsV: 1, shotsOff: true };
    expect((await setPast(golfer, pal, "10", [off])).status).toBe(200);
    const seen = (await fetchRounds(pal)).find((r) => r.id === "p2");
    expect(seen.shotsOff).toBe(true);
    expect(seen.holes.some((h) => "sh" in h)).toBe(false);
  });

  it("an oversized past round keeps its scorecard without shot rows; the rest of the pick keeps theirs", async () => {
    const { golfer, pal } = await crew("sh-past-big");
    const big = oversized("big1");
    expect(new TextEncoder().encode(JSON.stringify({ share: true, round: big })).length).toBeGreaterThan(8192);
    const res = await setPast(golfer, pal, "10", [big, round("p1")]);
    expect(res.status).toBe(200);
    const rows = await fetchRounds(pal);
    const seenBig = rows.find((r) => r.id === "big1");
    expect(seenBig.gross).toBe(198);
    expect(seenBig.holes.map((h) => h.score)).toEqual(Array(18).fill(11));
    expect(seenBig.holes.some((h) => "sh" in h)).toBe(false);
    expect(seenBig.shotClubs).toBeUndefined();
    expect(seenBig.shotsOff).toBeUndefined();
    // Like the phone's fitRoundShots: shotsV stays, so a friend can tell size-dropped from never sent.
    expect(seenBig.shotsV).toBe(1);
    expect(JSON.parse(kv.get("fr:rounds:" + golfer.ownerId).value).find((r) => r.id === "big1").shotsV).toBe(1);
    expect(rows.find((r) => r.id === "p1").holes[0].sh).toEqual(H1);
  });

  /** 18 holes, 9 shots each plus one more GPS row on `extra` holes, course name padded by `pad`. No ownerId. */
  function sized(id, extra, pad) {
    const holes = Array.from({ length: 18 }, (_, i) => ({
      hole: i + 1, score: 15, par: 4, putts: 2,
      sh: Array.from({ length: 9 }, (_, k) => k === 0 ? [1, 0, 240, 1, 3, 3610000 + i * 500, -9420000, 1234567, -1234567] : k < 7 ? [k + 1, 1, 123, 2, 3, -1234567, 1234567, 1234567, -1234567] : [k + 1, 2, -1, 6]),
    }));
    for (let j = 0; j < extra; j += 1) holes[j].sh.splice(7, 0, [8, 1, 123, 2, 3, -1234567, 1234567, 1234567, -1234567]);
    for (const h of holes) h.sh.forEach((row, k) => { row[0] = k + 1; });
    return { id, courseName: "Mock Pines GC" + ".".repeat(pad), playedOn: "2026-12-12", gross: 200, toPar: 128, holes, shotsV: 1, shotClubs: ["Dr", "7i", "Putt"] };
  }
  const publishBytes = (r) => new TextEncoder().encode(JSON.stringify({ share: true, round: r })).length;

  it("boundary: a past round of exactly 8192 publish bytes keeps its shots, 8193 drops them", async () => {
    const { golfer, pal } = await crew("sh-past-edge");
    const at = sized("e1", 14, 44);
    const over = sized("e2", 14, 45);
    expect(publishBytes(at)).toBe(8192);
    expect(publishBytes(over)).toBe(8193);
    expect((await setPast(golfer, pal, "10", [at])).status).toBe(200);
    let seen = (await fetchRounds(pal)).find((r) => r.id === "e1");
    expect(seen.shotClubs).toEqual(["Dr", "7i", "Putt"]);
    expect(seen.holes.map((h) => h.sh)).toEqual(at.holes.map((h) => h.sh));
    expect((await setPast(golfer, pal, "10", [over])).status).toBe(200);
    seen = (await fetchRounds(pal)).find((r) => r.id === "e2");
    expect(seen.holes.some((h) => "sh" in h)).toBe(false);
    expect(seen.shotClubs).toBeUndefined();
    expect(seen.shotsV).toBe(1);
    expect(seen.holes.map((h) => h.score)).toEqual(Array(18).fill(15));
  });

  it("the size is measured on the raw round as sent, not the stored round (which adds ownerId)", async () => {
    const { golfer, pal } = await crew("sh-past-raw");
    // Raw publish body exactly 8192. The cleaned round gains ownerId (22 chars), so it would be over 8192.
    const at = sized("w1", 14, 44);
    expect(Object.hasOwn(at, "ownerId")).toBe(false);
    expect(publishBytes(at)).toBe(8192);
    expect(publishBytes({ ...at, ownerId: golfer.ownerId })).toBeGreaterThan(8192);
    expect((await setPast(golfer, pal, "10", [at])).status).toBe(200);
    const seen = (await fetchRounds(pal)).find((r) => r.id === "w1");
    expect(seen.ownerId).toBe(golfer.ownerId);
    expect(seen.holes.map((h) => h.sh)).toEqual(at.holes.map((h) => h.sh));
    expect(seen.shotClubs).toEqual(["Dr", "7i", "Putt"]);
  });

  it("past picks without shots (older phones, rows already stored) still work", async () => {
    const { golfer, pal } = await crew("sh-past-old");
    expect((await setPast(golfer, pal, "10", [plain("p1")])).status).toBe(200);
    // A row stored by the old Worker, which kept no shots.
    const rows = JSON.parse(kv.get("fr:rounds:" + golfer.ownerId).value);
    rows.push({ ...plain("p0"), ownerId: golfer.ownerId, to: [pal.ownerId] });
    kv.set("fr:rounds:" + golfer.ownerId, { value: JSON.stringify(rows) });
    const seen = await fetchRounds(pal);
    expect(seen.map((r) => r.id).sort()).toEqual(["p0", "p1"]);
    for (const r of seen) {
      expect(r.shotsV).toBeUndefined();
      expect(r.holes.map((h) => h.score)).toEqual([4, 5]);
    }
  });

  it("a past pick of 100 rounds with shots is one publish and fits the 256 KB body limit", async () => {
    const { golfer, pal } = await crew("sh-past-all");
    const ip = "203.0.113.78";
    const rounds = Array.from({ length: 100 }, (_, i) => ({ ...round("a" + i), playedOn: "2026-0" + (1 + (i % 9)) + "-1" + (i % 10) }));
    const bytes = new TextEncoder().encode(JSON.stringify({ ownerId: pal.ownerId, choice: "all", rounds })).length;
    expect(bytes).toBeLessThan(256 * 1024);
    for (let i = 0; i < 59; i += 1) expect((await clear(golfer, {}, ip)).status).toBe(200);
    expect((await setPast(golfer, pal, "all", rounds, ip)).status).toBe(200);
    expect((await clear(golfer, {}, ip)).status).toBe(429);
    const seen = (await fetchRounds(pal)).filter((r) => r.ownerId === golfer.ownerId);
    expect(seen.length).toBe(100);
  });

  it("an 18-hole round with shots fits the unchanged 8192-byte publish limit", async () => {
    const { golfer } = await crew("sh-size");
    const holes = Array.from({ length: 18 }, (_, i) => ({ hole: i + 1, score: 5, par: 4, putts: 2, sh: [[1, 0, 240, 1, 3, 3610000 + i * 500, -9420000, 200, 100], [2, 1, 150, 4, 3, 10, 10, 150, 80], [3, 0, 40, 4, 3, 5, 5, 30, 20], [4, 2, -1, 6], [5, 2, -1, 5]] }));
    const body = { ...round("big1"), gross: 90, toPar: 18, holes };
    const bytes = new TextEncoder().encode(JSON.stringify({ share: true, round: body })).length;
    expect(bytes).toBeLessThan(8192);
    expect((await share(golfer, body)).status).toBe(200);
  });
});
