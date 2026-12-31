// Side games wager store (SG-2): GET /v1/shared-games/:id/side-games, POST .../config and .../me.
// Made-up ids only. Not deployed.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import entry, { FriendGuessLimiter, SharedGame } from "./entry.js";
import { friendKvKey, SHARED_GAME_READ_LIMIT } from "./friends.js";
import { WAGER_KEYS, cleanSideConfig, normalizeSideConfig, normalizeSideMe, stripWagerKeys } from "./shared-games.js";

const ORIGIN = "https://shottrax-share.bcbaird.workers.dev";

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
        return { toArray: () => rows };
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
    db,
    blockConcurrencyWhile(fn) {
      ready = ready.then(() => fn());
      return ready;
    },
  };
}

function namespace(Klass) {
  const objects = new Map();
  return {
    idFromName(name) {
      return { name };
    },
    get(id) {
      let obj = objects.get(id.name);
      if (!obj) {
        obj = new Klass(sqliteState(id.name), {});
        objects.set(id.name, obj);
      }
      return {
        fetch(input, init) {
          return obj.fetch(input instanceof Request ? input : new Request(input, init));
        },
      };
    },
  };
}

function key(n) {
  return `k${String(n).padStart(3, "0")}${"b".repeat(40)}`;
}

function assertNoWager(value) {
  const text = JSON.stringify(value);
  for (const name of WAGER_KEYS) expect(text).not.toContain(`"${name}"`);
}


const SENTINEL = "SENTINEL_STAKE_7731";
const CONFIG = {
  unit: "dollar",
  amount: 5,
  whosPlaying: "perPlayer",
  stakeMode: "perMan",
  pays: "perHole",
  bets: [{ pays: "perHole", amount: 5 }],
  note: SENTINEL,
};

describe("shared game side games wager store (SG-2)", () => {
  let kv;
  let env;
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    kv = new Map();
    globalThis.fetch = async () => new Response("{}", { status: 200 });
    env = {
      BOARDS: {
        async get(k) {
          return kv.has(k) ? kv.get(k) : null;
        },
        async put(k, v) {
          kv.set(k, v);
        },
        async delete(k) {
          kv.delete(k);
        },
        async list({ prefix = "" } = {}) {
          return {
            keys: [...kv.keys()].filter((name) => name.startsWith(prefix)).sort().map((name) => ({ name })),
            list_complete: true,
          };
        },
      },
      FRIEND_GUESSES: namespace(FriendGuessLimiter),
      SHARED_GAMES: namespace(SharedGame),
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  async function call(pathname, { method = "POST", body, friend, raw } = {}) {
    const headers = {};
    if (friend) headers["X-Friend-Key"] = friend;
    if (body !== undefined || raw !== undefined) headers["Content-Type"] = "application/json";
    const res = await entry.fetch(
      new Request(`${ORIGIN}${pathname}`, {
        method,
        headers,
        body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
      { waitUntil() {} },
    );
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  async function player(n) {
    const friend = key(n);
    const res = await call("/v1/friends/code", { friend });
    expect(res.status).toBe(200);
    return { friend, ownerId: res.json.ownerId };
  }

  function befriend(a, b) {
    kv.set(friendKvKey("friend", `${a.ownerId}:${b.ownerId}`), "1");
    kv.set(friendKvKey("friend", `${b.ownerId}:${a.ownerId}`), "1");
  }

  function block(a, b) {
    kv.set(friendKvKey("block", `${a.ownerId}:${b.ownerId}`), "1");
  }

  // host (organizer), a and b (friends), guest_1 (a guest the organizer scores for), outsider (not on the game).
  async function threeAndGuest(gameId = "g1") {
    const host = await player(1);
    const a = await player(2);
    const b = await player(3);
    const outsider = await player(4);
    for (const other of [a, b]) befriend(host, other);
    const guestId = "guest_1";
    const players = [
      { playerId: host.ownerId, installId: "id_host", guest: false, team: null },
      { playerId: a.ownerId, installId: "id_a", guest: false, team: null },
      { playerId: b.ownerId, installId: "id_b", guest: false, team: null },
      { playerId: guestId, installId: null, guest: true, team: null },
    ];
    const res = await call("/v1/shared-games", {
      friend: host.friend,
      body: { gameId, format: "strokePlay", scoring: "gross", players },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return { host, a, b, outsider, guestId, gameId };
  }

  const url = (g, tail = "") => `/v1/shared-games/${g.gameId}/side-games${tail}`;
  const getSide = (g, who) => call(url(g), { method: "GET", friend: who.friend });
  const postConfig = (g, who, body) => call(url(g, "/config"), { friend: who.friend, body });
  const postMe = (g, who, body) => call(url(g, "/me"), { friend: who.friend, body });
  let wid = 0;
  const nextId = () => `w${(wid += 1)}`;
  const cfg = (g, extra = {}) => ({ config: CONFIG, baseVersion: null, clientWriteId: nextId(), ...extra });

  async function score(g, who, playerId, { hole = 1, strokes = 4, rev = 0 } = {}) {
    return call(`/v1/shared-games/${g.gameId}/scores`, {
      friend: who.friend,
      body: { playerId, hole, strokes, rev, clientWriteId: nextId() },
    });
  }

  async function withConfig(g) {
    const res = await postConfig(g, g.host, cfg(g));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json;
  }

  describe("reads are for members only", () => {
    it("requires a friend key", async () => {
      const g = await threeAndGuest();
      expect((await call(url(g), { method: "GET" })).status).toBe(401);
      expect((await call(url(g, "/config"), { body: cfg(g) })).status).toBe(401);
      expect((await call(url(g, "/me"), { body: { optedIn: true, clientWriteId: "x1" } })).status).toBe(401);
    });

    it("answers 404 no_side_games to a member when no config is stored", async () => {
      const g = await threeAndGuest();
      const res = await getSide(g, g.a);
      expect(res.status).toBe(404);
      expect(res.json).toEqual({ error: "no_side_games" });
    });

    it("a member reads the full body; the organizer and other members see the same thing", async () => {
      const g = await threeAndGuest();
      const written = await withConfig(g);
      expect(written).toEqual({ configVersion: 1, config: CONFIG, organizerId: g.host.ownerId, players: [] });
      for (const who of [g.host, g.a, g.b]) {
        const res = await getSide(g, who);
        expect(res.status).toBe(200);
        expect(res.json).toEqual(written);
      }
    });

    it("a player who is not on the game gets 403, an unknown game 404, and neither carries the config", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const denied = await getSide(g, g.outsider);
      expect(denied.status).toBe(403);
      expect(JSON.stringify(denied.json)).not.toContain(SENTINEL);
      const missing = await call("/v1/shared-games/nope/side-games", { method: "GET", friend: g.a.friend });
      expect(missing.status).toBe(404);
      expect(missing.json).toEqual({ error: "not_found" });
      expect((await postConfig(g, g.outsider, cfg(g, { baseVersion: 1 }))).status).toBe(403);
      expect((await postMe(g, g.outsider, { optedIn: true, clientWriteId: nextId() })).status).toBe(403);
    });

    it("a block either way with someone on the game refuses the read and both writes", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      block(g.a, g.b);
      for (const who of [g.a, g.b]) {
        const res = await getSide(g, who);
        expect(res.status).toBe(409);
        expect(res.json).toEqual({ error: "blocked" });
        expect((await postMe(g, who, { optedIn: true, clientWriteId: nextId() })).status).toBe(409);
      }
      // Only the two people blocked from each other are refused; the organizer is not.
      expect((await getSide(g, g.host)).status).toBe(200);
    });

    it("other methods are 405 and unknown subroutes 404", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      expect((await call(url(g), { method: "POST", friend: g.a.friend, body: {} })).status).toBe(405);
      expect((await call(url(g, "/config"), { method: "GET", friend: g.a.friend })).status).toBe(405);
      expect((await call(url(g, "/me"), { method: "GET", friend: g.a.friend })).status).toBe(405);
      expect((await call(url(g, "/other"), { method: "GET", friend: g.a.friend })).status).toBe(404);
    });
  });

  describe("config is the organizer's", () => {
    it("a member who is not the organizer gets 403 and nothing is stored", async () => {
      const g = await threeAndGuest();
      const res = await postConfig(g, g.a, cfg(g));
      expect(res.status).toBe(403);
      expect(res.json).toEqual({ error: "forbidden" });
      expect((await getSide(g, g.host)).status).toBe(404);
    });

    it("the organizer writes version 1, then a later edit with the right base is version 2", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const next = { ...CONFIG, amount: 10 };
      const res = await postConfig(g, g.host, cfg(g, { config: next, baseVersion: 1 }));
      expect(res.status).toBe(200);
      expect(res.json.configVersion).toBe(2);
      expect(res.json.config).toEqual(next);
      expect((await getSide(g, g.b)).json).toEqual(res.json);
    });

    it("keeps the wager keys inside the config on its own reply path", async () => {
      const g = await threeAndGuest();
      const config = { wagers: [{ amount: 5 }], bets: [{ pays: "perHole" }], sidegame: { on: true } };
      const res = await postConfig(g, g.host, cfg(g, { config }));
      expect(res.status).toBe(200);
      expect(res.json.config).toEqual(config);
      expect((await getSide(g, g.a)).json.config).toEqual(config);
    });

    it("refuses a bad body: shape, size, depth, keys, ids and extra fields", async () => {
      const g = await threeAndGuest();
      const bad = [
        cfg(g, { config: [] }),
        cfg(g, { config: null }),
        cfg(g, { config: "x" }),
        cfg(g, { config: { text: "x".repeat(300) } }),
        cfg(g, { config: { list: Array.from({ length: 65 }, (_, i) => i) } }),
        cfg(g, { config: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } }),
        cfg(g, { config: { "bad key": 1 } }),
        cfg(g, { config: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, 1])) }),
        cfg(g, { config: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "y".repeat(250)])) }),
        cfg(g, { baseVersion: -1 }),
        cfg(g, { baseVersion: 1.5 }),
        cfg(g, { baseVersion: "1" }),
        cfg(g, { clientWriteId: "bad id!" }),
        { config: CONFIG, baseVersion: null },
        { config: CONFIG, clientWriteId: nextId() },
        { baseVersion: null, clientWriteId: nextId() },
        { ...cfg(g), extra: 1 },
      ];
      for (const body of bad) {
        const res = await postConfig(g, g.host, body);
        expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
        expect(res.json).toEqual({ error: "invalid_body" });
      }
      const huge = await call(url(g, "/config"), { friend: g.host.friend, raw: JSON.stringify({ pad: "z".repeat(20000) }) });
      expect(huge.status).toBe(413);
      const notJson = await call(url(g, "/config"), { friend: g.host.friend, raw: "{nope" });
      expect(notJson.status).toBe(400);
      expect((await getSide(g, g.host)).status).toBe(404);
    });

    it("cleanSideConfig keeps a plain object and drops nothing it accepts", () => {
      const ok = { a: 1, b: [true, null, "s", { c: 2.5 }], "p_1-x": {} };
      expect(cleanSideConfig(ok)).toEqual(ok);
      expect(cleanSideConfig(JSON.parse('{"__proto__": {"x": 1}}'))).toBeNull();
      expect(cleanSideConfig({ n: Number.NaN })).toBeNull();
      expect(cleanSideConfig({ f() {} })).toBeNull();
      expect(normalizeSideConfig({ config: ok, baseVersion: 0, clientWriteId: "w" }).write.baseVersion).toBe(0);
      expect(normalizeSideMe({ clientWriteId: "w" }).error).toBe("invalid_body");
      expect(normalizeSideMe({ optedIn: "yes", clientWriteId: "w" }).error).toBe("invalid_body");
      expect(normalizeSideMe({ confirmVersion: 0, clientWriteId: "w" }).error).toBe("invalid_body");
    });
  });

  describe("stale version", () => {
    it("a config write with the wrong base is 409 stale_version with the current version", async () => {
      const g = await threeAndGuest();
      const first = await postConfig(g, g.host, cfg(g, { baseVersion: 3 }));
      expect(first.status).toBe(409);
      expect(first.json).toEqual({ error: "stale_version", configVersion: 0 });
      await withConfig(g);
      const second = await postConfig(g, g.host, cfg(g, { baseVersion: null }));
      expect(second.status).toBe(409);
      expect(second.json).toEqual({ error: "stale_version", configVersion: 1 });
      const third = await postConfig(g, g.host, cfg(g, { baseVersion: 0 }));
      expect(third.json).toEqual({ error: "stale_version", configVersion: 1 });
      expect((await getSide(g, g.a)).json.configVersion).toBe(1);
    });

    it("a confirm for another version is 409 stale_version and changes nothing", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      expect((await postMe(g, g.a, { optedIn: true, clientWriteId: nextId() })).status).toBe(200);
      for (const version of [2, 99]) {
        const res = await postMe(g, g.a, { confirmVersion: version, clientWriteId: nextId() });
        expect(res.status).toBe(409);
        expect(res.json).toEqual({ error: "stale_version", configVersion: 1 });
      }
      expect((await getSide(g, g.a)).json.players[0].confirmedVersion).toBeNull();
    });

    it("an edit clears every confirm, keeps the opt-ins, and an old-version confirm then fails", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      for (const who of [g.a, g.b]) {
        await postMe(g, who, { optedIn: true, clientWriteId: nextId() });
        expect((await postMe(g, who, { confirmVersion: 1, clientWriteId: nextId() })).status).toBe(200);
      }
      const before = (await getSide(g, g.host)).json;
      expect(before.players.map((p) => p.confirmedVersion)).toEqual([1, 1]);
      const edited = await postConfig(g, g.host, cfg(g, { config: { ...CONFIG, amount: 20 }, baseVersion: 1 }));
      expect(edited.status).toBe(200);
      expect(edited.json.configVersion).toBe(2);
      expect(edited.json.players.map((p) => [p.optedIn, p.confirmedVersion])).toEqual([
        [true, null],
        [true, null],
      ]);
      const late = await postMe(g, g.a, { confirmVersion: 1, clientWriteId: nextId() });
      expect(late.status).toBe(409);
      expect(late.json).toEqual({ error: "stale_version", configVersion: 2 });
      const ok = await postMe(g, g.a, { confirmVersion: 2, clientWriteId: nextId() });
      expect(ok.status).toBe(200);
      expect(ok.json.players.find((p) => p.playerId === g.a.ownerId).confirmedVersion).toBe(2);
    });
  });

  describe("me: opt-in and confirm", () => {
    it("404 no_side_games before the organizer stores a config", async () => {
      const g = await threeAndGuest();
      const res = await postMe(g, g.a, { optedIn: true, clientWriteId: nextId() });
      expect(res.status).toBe(404);
      expect(res.json).toEqual({ error: "no_side_games" });
    });

    it("opt-in is last write wins per player and every member sees it", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const on = await postMe(g, g.a, { optedIn: true, clientWriteId: nextId() });
      expect(on.status).toBe(200);
      expect(on.json.players).toEqual([
        { playerId: g.a.ownerId, optedIn: true, confirmedVersion: null, updatedAt: expect.any(Number) },
      ]);
      expect((await postMe(g, g.a, { optedIn: false, clientWriteId: nextId() })).json.players[0].optedIn).toBe(false);
      await postMe(g, g.b, { optedIn: true, clientWriteId: nextId() });
      await postMe(g, g.a, { optedIn: true, clientWriteId: nextId() });
      const seen = (await getSide(g, g.host)).json;
      expect(seen.players.map((p) => [p.playerId, p.optedIn]).sort()).toEqual(
        [[g.a.ownerId, true], [g.b.ownerId, true]].sort(),
      );
    });

    it("a confirm needs an opt-in, and opting out clears the confirm", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const none = await postMe(g, g.a, { confirmVersion: 1, clientWriteId: nextId() });
      expect(none.status).toBe(409);
      expect(none.json).toEqual({ error: "not_opted_in" });
      await postMe(g, g.a, { optedIn: true, clientWriteId: nextId() });
      expect((await postMe(g, g.a, { confirmVersion: 1, clientWriteId: nextId() })).json.players[0].confirmedVersion).toBe(1);
      const out = await postMe(g, g.a, { optedIn: false, clientWriteId: nextId() });
      expect(out.json.players[0]).toMatchObject({ optedIn: false, confirmedVersion: null });
    });

    it("opt in and confirm in one write", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const res = await postMe(g, g.b, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      expect(res.status).toBe(200);
      expect(res.json.players[0]).toMatchObject({ playerId: g.b.ownerId, optedIn: true, confirmedVersion: 1 });
    });

    it("refuses an empty body, wrong types and unknown fields", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      for (const body of [
        { clientWriteId: "a1" },
        { optedIn: "true", clientWriteId: "a2" },
        { confirmVersion: "1", clientWriteId: "a3" },
        { confirmVersion: 1.5, clientWriteId: "a4" },
        { optedIn: true },
        { optedIn: true, clientWriteId: "a5", extra: 1 },
        { optedIn: true, playerId: "bad id", clientWriteId: "a6" },
      ]) {
        const res = await postMe(g, g.a, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }
    });
  });

  describe("a guest opts in through the organizer only", () => {
    it("the organizer sets and confirms a guest; the guest's row carries the guest id", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const on = await postMe(g, g.host, { playerId: g.guestId, optedIn: true, clientWriteId: nextId() });
      expect(on.status).toBe(200);
      expect(on.json.players).toEqual([
        { playerId: g.guestId, optedIn: true, confirmedVersion: null, updatedAt: expect.any(Number) },
      ]);
      const sure = await postMe(g, g.host, { playerId: g.guestId, confirmVersion: 1, clientWriteId: nextId() });
      expect(sure.status).toBe(200);
      expect(sure.json.players[0].confirmedVersion).toBe(1);
      // The organizer's own row is not touched by acting for the guest.
      expect(sure.json.players.some((p) => p.playerId === g.host.ownerId)).toBe(false);
    });

    it("another member cannot act for a guest", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const res = await postMe(g, g.a, { playerId: g.guestId, optedIn: true, clientWriteId: nextId() });
      expect(res.status).toBe(403);
      expect(res.json).toEqual({ error: "forbidden" });
      expect((await getSide(g, g.a)).json.players).toEqual([]);
    });

    it("the organizer cannot act for a non-guest friend, or for someone not on the game", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      for (const playerId of [g.a.ownerId, g.outsider.ownerId, "guest_unknown"]) {
        const res = await postMe(g, g.host, { playerId, optedIn: true, clientWriteId: nextId() });
        expect(res.status, playerId).toBe(403);
      }
      expect((await getSide(g, g.host)).json.players).toEqual([]);
    });

    it("naming yourself as playerId is the same as leaving it out", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const res = await postMe(g, g.a, { playerId: g.a.ownerId, optedIn: true, clientWriteId: nextId() });
      expect(res.status).toBe(200);
      expect(res.json.players[0].playerId).toBe(g.a.ownerId);
    });
  });

  describe("hole 1 lock", () => {
    it("a posted score locks the config and the confirm with 409 locked_after_hole_1", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      await postMe(g, g.a, { optedIn: true, clientWriteId: nextId() });
      await postMe(g, g.a, { confirmVersion: 1, clientWriteId: nextId() });
      await postMe(g, g.b, { optedIn: true, clientWriteId: nextId() });
      expect((await score(g, g.host, g.host.ownerId)).status).toBe(200);

      const edit = await postConfig(g, g.host, cfg(g, { config: { ...CONFIG, amount: 50 }, baseVersion: 1 }));
      expect(edit.status).toBe(409);
      expect(edit.json).toEqual({ error: "locked_after_hole_1" });
      const confirm = await postMe(g, g.b, { confirmVersion: 1, clientWriteId: nextId() });
      expect(confirm.status).toBe(409);
      expect(confirm.json).toEqual({ error: "locked_after_hole_1" });

      const stored = (await getSide(g, g.a)).json;
      expect(stored.configVersion).toBe(1);
      expect(stored.config).toEqual(CONFIG);
      expect(stored.players.map((p) => [p.playerId === g.a.ownerId, p.confirmedVersion])).toEqual(
        stored.players[0].playerId === g.a.ownerId ? [[true, 1], [false, null]] : [[false, null], [true, 1]],
      );
    });

    it("a host entry for a guest counts as a posted score", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      expect((await score(g, g.host, g.guestId)).status).toBe(200);
      const edit = await postConfig(g, g.host, cfg(g, { baseVersion: 1 }));
      expect(edit.status).toBe(409);
      expect(edit.json.error).toBe("locked_after_hole_1");
    });

    it("a bare suggestion on someone else's cell is not a posted score", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const suggested = await score(g, g.a, g.b.ownerId);
      expect(suggested.status).toBe(200);
      expect(suggested.json.cell.strokes).toBeNull();
      const edit = await postConfig(g, g.host, cfg(g, { config: { ...CONFIG, amount: 7 }, baseVersion: 1 }));
      expect(edit.status).toBe(200);
      expect(edit.json.configVersion).toBe(2);
    });

    it("before any score the lock is open, and the first config write is allowed", async () => {
      const g = await threeAndGuest();
      expect((await postConfig(g, g.host, cfg(g))).status).toBe(200);
    });

    it("original players and the organizer cannot opt in or leave after hole 1", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      await postMe(g, g.host, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      await postMe(g, g.a, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      await score(g, g.host, g.host.ownerId);

      // Original player cannot opt in or out after hole 1.
      expect((await postMe(g, g.b, { optedIn: true, clientWriteId: nextId() })).status).toBe(409);
      expect((await postMe(g, g.a, { optedIn: false, clientWriteId: nextId() })).status).toBe(409);
      expect((await postMe(g, g.a, { optedIn: false, leftAfterHole: 1, clientWriteId: nextId() })).status).toBe(409);
      // Organizer cannot leave after hole 1.
      expect((await postMe(g, g.host, { optedIn: false, clientWriteId: nextId() })).status).toBe(409);
    });

    it("mid-round joiner can opt in with confirmVersion before their own score, and leave with leftAfterHole at any point", async () => {
      const g = await threeAndGuest("g_joiner");
      const rosterConfig = {
        ...CONFIG,
        roster: [
          { playerId: g.host.ownerId, teamNo: 1, joinedHole: null },
          { playerId: g.a.ownerId, teamNo: 2, joinedHole: null },
          { playerId: g.b.ownerId, teamNo: 3, joinedHole: 4 },
          { playerId: g.guestId, teamNo: 4, joinedHole: 4 },
        ],
      };
      expect((await postConfig(g, g.host, cfg(g, { config: rosterConfig }))).status).toBe(200);
      await postMe(g, g.host, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      await postMe(g, g.a, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      // Hole 1 is scored by host.
      expect((await score(g, g.host, g.host.ownerId, { hole: 1, strokes: 4 })).status).toBe(200);

      // Mid-round joiner opts in and confirms version 1 after hole 1 (fixes confirmVersion bug).
      const optIn = await postMe(g, g.b, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      expect(optIn.status).toBe(200);
      const bRow = optIn.json.players.find((p) => p.playerId === g.b.ownerId);
      expect(bRow).toMatchObject({ playerId: g.b.ownerId, optedIn: true, confirmedVersion: 1 });
      expect(bRow.leftAfterHole).toBeUndefined();

      // Joiner can back out before scoring (0 finished holes -> leftAfterHole null/omitted) and opt back in.
      const backOut = await postMe(g, g.b, { optedIn: false, leftAfterHole: null, clientWriteId: nextId() });
      expect(backOut.status).toBe(200);
      expect(backOut.json.players.find((p) => p.playerId === g.b.ownerId)).toMatchObject({ optedIn: false, confirmedVersion: null });
      expect(backOut.json.players.find((p) => p.playerId === g.b.ownerId).leftAfterHole).toBeUndefined();
      expect((await postMe(g, g.b, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() })).status).toBe(200);

      // Joiner scores holes 4, 5, 6 and then leaves after hole 6.
      for (const h of [4, 5, 6]) {
        expect((await score(g, g.b, g.b.ownerId, { hole: h, strokes: 4 })).status).toBe(200);
      }
      const leave = await postMe(g, g.b, { optedIn: false, leftAfterHole: 6, clientWriteId: nextId() });
      expect(leave.status).toBe(200);
      expect(leave.json.players.find((p) => p.playerId === g.b.ownerId)).toMatchObject({
        playerId: g.b.ownerId,
        optedIn: false,
        confirmedVersion: null,
        leftAfterHole: 6,
      });

      // Other players read the synced leave point.
      const seen = await getSide(g, g.a);
      expect(seen.status).toBe(200);
      expect(seen.json.players.find((p) => p.playerId === g.b.ownerId)).toMatchObject({
        optedIn: false,
        confirmedVersion: null,
        leftAfterHole: 6,
      });

      // Rejoining after leaving with a leave point is allowed (Brian, Dec 30, 2026, 1:18 PM CT).
      const rejoin = await postMe(g, g.b, {
        optedIn: true,
        playSpans: [
          { fromHole: 4, throughHole: 6 },
          { fromHole: 9, throughHole: null },
        ],
        clientWriteId: nextId(),
      });
      expect(rejoin.status).toBe(200);
      const back = rejoin.json.players.find((p) => p.playerId === g.b.ownerId);
      expect(back).toMatchObject({ optedIn: true, confirmedVersion: 1 });
      expect(back.leftAfterHole).toBeUndefined();
      expect(back.playSpans).toEqual([
        { fromHole: 4, throughHole: 6 },
        { fromHole: 9, throughHole: null },
      ]);

      // Leave again after hole 11, then rejoin again: spans keep every cycle.
      const leaveAgain = await postMe(g, g.b, {
        optedIn: false,
        leftAfterHole: 11,
        playSpans: [
          { fromHole: 4, throughHole: 6 },
          { fromHole: 9, throughHole: 11 },
        ],
        clientWriteId: nextId(),
      });
      expect(leaveAgain.status).toBe(200);
      expect(leaveAgain.json.players.find((p) => p.playerId === g.b.ownerId)).toMatchObject({ optedIn: false, leftAfterHole: 11 });
      const rejoinAgain = await postMe(g, g.b, {
        optedIn: true,
        playSpans: [
          { fromHole: 4, throughHole: 6 },
          { fromHole: 9, throughHole: 11 },
          { fromHole: 14, throughHole: null },
        ],
        clientWriteId: nextId(),
      });
      expect(rejoinAgain.status).toBe(200);
      expect(rejoinAgain.json.players.find((p) => p.playerId === g.b.ownerId).playSpans).toHaveLength(3);

      // Malformed spans are refused.
      expect((await postMe(g, g.b, { optedIn: false, playSpans: [{ fromHole: 0, throughHole: 2 }], clientWriteId: nextId() })).status).toBe(400);

      // Organizer can opt a late guest in and leave with leftAfterHole for the guest.
      expect((await postMe(g, g.host, { playerId: g.guestId, optedIn: true, confirmVersion: 1, clientWriteId: nextId() })).status).toBe(200);
      expect((await score(g, g.host, g.guestId, { hole: 4, strokes: 5 })).status).toBe(200);
      const guestLeave = await postMe(g, g.host, { playerId: g.guestId, optedIn: false, leftAfterHole: 4, clientWriteId: nextId() });
      expect(guestLeave.status).toBe(200);
      expect(guestLeave.json.players.find((p) => p.playerId === g.guestId)).toMatchObject({
        optedIn: false,
        confirmedVersion: null,
        leftAfterHole: 4,
      });
    });

    it("mid-round joiner cannot opt in after scoring their own hole, and Wolf stays locked after hole 1", async () => {
      const g = await threeAndGuest("g_scored");
      const rosterConfig = {
        ...CONFIG,
        roster: [
          { playerId: g.host.ownerId, teamNo: 1, joinedHole: null },
          { playerId: g.a.ownerId, teamNo: 2, joinedHole: null },
          { playerId: g.b.ownerId, teamNo: 3, joinedHole: 4 },
        ],
      };
      expect((await postConfig(g, g.host, cfg(g, { config: rosterConfig }))).status).toBe(200);
      expect((await score(g, g.host, g.host.ownerId, { hole: 1, strokes: 4 })).status).toBe(200);
      expect((await score(g, g.b, g.b.ownerId, { hole: 4, strokes: 5 })).status).toBe(200);
      const late = await postMe(g, g.b, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      expect(late.status).toBe(409);
      expect(late.json).toEqual({ error: "locked_after_hole_1" });

      // Wolf game stays locked after hole 1 even for a player with joinedHole.
      const host = await player(10);
      const p2 = await player(11);
      const p3 = await player(12);
      const p4 = await player(13);
      for (const other of [p2, p3, p4]) befriend(host, other);
      const wolfRes = await call("/v1/shared-games", {
        friend: host.friend,
        body: {
          gameId: "g_wolf",
          format: "wolf",
          scoring: "gross",
          players: [
            { playerId: host.ownerId, installId: "ih", guest: false, team: null },
            { playerId: p2.ownerId, installId: "i2", guest: false, team: null },
            { playerId: p3.ownerId, installId: "i3", guest: false, team: null },
            { playerId: p4.ownerId, installId: "i4", guest: false, team: null },
          ],
        },
      });
      expect(wolfRes.status).toBe(200);
      const wg = { host, gameId: "g_wolf" };
      const wolfConfig = {
        ...CONFIG,
        unit: "points",
        roster: [
          { playerId: host.ownerId, teamNo: 1, joinedHole: null },
          { playerId: p2.ownerId, teamNo: 2, joinedHole: null },
          { playerId: p3.ownerId, teamNo: 3, joinedHole: null },
          { playerId: p4.ownerId, teamNo: 4, joinedHole: 4 },
        ],
      };
      expect((await postConfig(wg, host, cfg(wg, { config: wolfConfig }))).status).toBe(200);
      await postMe(wg, p4, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      expect((await score(wg, host, host.ownerId, { hole: 1, strokes: 4 })).status).toBe(200);
      const wolfLeave = await postMe(wg, p4, { optedIn: false, leftAfterHole: 4, clientWriteId: nextId() });
      expect(wolfLeave.status).toBe(409);
      expect(wolfLeave.json).toEqual({ error: "locked_after_hole_1" });
    });

    it("refuses invalid leftAfterHole payloads with 400 invalid_body", async () => {
      const g = await threeAndGuest("g_badleft");
      await withConfig(g);
      for (const body of [
        { optedIn: false, leftAfterHole: 0, clientWriteId: nextId() },
        { optedIn: false, leftAfterHole: 19, clientWriteId: nextId() },
        { optedIn: false, leftAfterHole: 2.5, clientWriteId: nextId() },
        { optedIn: false, leftAfterHole: "6", clientWriteId: nextId() },
        { optedIn: true, leftAfterHole: 6, clientWriteId: nextId() },
        { optedIn: false, confirmVersion: 1, leftAfterHole: 6, clientWriteId: nextId() },
      ]) {
        const res = await postMe(g, g.b, body);
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.json).toEqual({ error: "invalid_body" });
      }
    });
  });

  describe("idempotent retries", () => {
    it("a repeated config clientWriteId changes nothing and returns the standing state", async () => {
      const g = await threeAndGuest();
      const body = cfg(g);
      const first = await postConfig(g, g.host, body);
      expect(first.status).toBe(200);
      const again = await postConfig(g, g.host, body);
      expect(again.status).toBe(200);
      expect(again.json).toEqual(first.json);
      expect(again.json.configVersion).toBe(1);
      const other = await postConfig(g, g.host, { ...body, config: { ...CONFIG, amount: 99 } });
      expect(other.status).toBe(200);
      expect(other.json.config).toEqual(CONFIG);
      expect(other.json.configVersion).toBe(1);
    });

    it("a repeat keeps its 200 even after the lock, and does not clear confirms again", async () => {
      const g = await threeAndGuest();
      const body = cfg(g);
      await postConfig(g, g.host, body);
      await postMe(g, g.a, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      const repeat = await postConfig(g, g.host, body);
      expect(repeat.json.players[0].confirmedVersion).toBe(1);
      await score(g, g.host, g.host.ownerId);
      const late = await postConfig(g, g.host, body);
      expect(late.status).toBe(200);
      expect(late.json.configVersion).toBe(1);
    });

    it("a repeated me write is not applied twice", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      const on = { optedIn: true, clientWriteId: "same1" };
      await postMe(g, g.a, on);
      await postMe(g, g.a, { optedIn: false, clientWriteId: "other1" });
      const replay = await postMe(g, g.a, on);
      expect(replay.status).toBe(200);
      expect(replay.json.players[0].optedIn).toBe(false);
    });

    it("the same clientWriteId from two callers is two writes", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      await postMe(g, g.a, { optedIn: true, clientWriteId: "shared1" });
      const second = await postMe(g, g.b, { optedIn: true, clientWriteId: "shared1" });
      expect(second.json.players.map((p) => p.playerId).sort()).toEqual([g.a.ownerId, g.b.ownerId].sort());
    });

    it("a refused write is not remembered: the retry after the cause is fixed goes through", async () => {
      const g = await threeAndGuest();
      const early = await postConfig(g, g.host, cfg(g, { baseVersion: 2, clientWriteId: "retry1" }));
      expect(early.status).toBe(409);
      const fixed = await postConfig(g, g.host, cfg(g, { baseVersion: null, clientWriteId: "retry1" }));
      expect(fixed.status).toBe(200);
    });
  });

  describe("wagers stay out of every other payload", () => {
    function everyStoredText() {
      return JSON.stringify([...kv.entries()]);
    }

    it("the card, score replies, pairs, join, invites list and BOARDS carry no wager key or config text", async () => {
      const g = await threeAndGuest();
      await postConfig(g, g.host, cfg(g, { config: { ...CONFIG, wagers: [{ amount: 5 }] } }));
      await postMe(g, g.a, { optedIn: true, confirmVersion: 1, clientWriteId: nextId() });
      const outputs = [];
      outputs.push((await call(`/v1/shared-games/${g.gameId}`, { method: "GET", friend: g.a.friend })).json);
      outputs.push((await score(g, g.host, g.host.ownerId)).json);
      outputs.push((await score(g, g.a, g.a.ownerId, { hole: 2 })).json);
      outputs.push((await call("/v1/shared-games/invites", { method: "GET", friend: g.a.friend })).json);
      outputs.push((await call(`/v1/shared-games/${g.gameId}/join`, { friend: g.a.friend, body: { playerId: g.a.ownerId, joinedHole: null } })).json);
      for (const out of outputs) {
        expect(out).not.toBeNull();
        const text = JSON.stringify(out);
        for (const name of WAGER_KEYS) expect(text).not.toContain(`"${name}"`);
        expect(text).not.toContain(SENTINEL);
        expect(text).not.toContain("optedIn");
        expect(text).not.toContain("configVersion");
      }
      expect(everyStoredText()).not.toContain(SENTINEL);
      expect(everyStoredText()).not.toContain("optedIn");
    });

    it("wager keys sent to the other routes are still stripped from the input", async () => {
      const g = await threeAndGuest();
      const res = await call(`/v1/shared-games/${g.gameId}/scores`, {
        friend: g.host.friend,
        body: { playerId: g.host.ownerId, hole: 1, strokes: 4, rev: 0, clientWriteId: nextId(), wagers: [{ a: 1 }], bets: 3 },
      });
      expect(res.status).toBe(200);
      const created = await call("/v1/shared-games", {
        friend: g.host.friend,
        body: {
          gameId: "g2",
          format: "strokePlay",
          scoring: "gross",
          wager: { amount: 5 },
          players: [{ playerId: g.host.ownerId, installId: "id_host", guest: false, team: null }],
        },
      });
      expect(created.status).toBe(200);
      expect(JSON.stringify(created.json)).not.toContain("wager");
      expect((await getSide({ gameId: "g2" }, g.host)).status).toBe(404);
    });

    it("stripWagerKeys and WAGER_KEYS are unchanged", () => {
      expect([...WAGER_KEYS]).toEqual(["wager", "wagers", "sidegame", "sidegames", "side_game", "side_games", "bet", "bets"]);
      expect(stripWagerKeys({ config: { bets: [1], wagers: [], ok: 1 }, side_games: {}, keep: 2 })).toEqual({
        config: { ok: 1 },
        keep: 2,
      });
    });

    it("side games share are stored per game: a second game has its own config and players", async () => {
      const g = await threeAndGuest("g1");
      const h = await threeAndGuest("g2");
      await withConfig(g);
      await postMe(g, g.a, { optedIn: true, clientWriteId: nextId() });
      expect((await getSide(h, h.host)).status).toBe(404);
      expect((await postMe(h, h.a, { optedIn: true, clientWriteId: nextId() })).status).toBe(404);
    });
  });

  describe("limits", () => {
    it("side game reads have their own bucket and do not use up the card's reads", async () => {
      const g = await threeAndGuest();
      await withConfig(g);
      for (let i = 0; i < SHARED_GAME_READ_LIMIT; i += 1) {
        expect((await getSide(g, g.a)).status).toBe(200);
      }
      const limited = await getSide(g, g.a);
      expect(limited.status).toBe(429);
      expect(limited.json.error).toBe("rate_limited");
      const card = await call(`/v1/shared-games/${g.gameId}`, { method: "GET", friend: g.a.friend });
      expect(card.status).toBe(200);
    });
  });
});
