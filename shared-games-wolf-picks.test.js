// Wolf picks (side games, mockups 42 and 43): GET and POST /v1/shared-games/:id/side-games/wolf-picks.
// Made-up ids only. Not deployed.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import entry, { FriendGuessLimiter, SharedGame } from "./entry.js";
import { friendKvKey } from "./friends.js";
import { normalizeWolfPick } from "./shared-games.js";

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

describe("shared game wolf picks", () => {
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


  // host (organizer), a, b, c on a wolf game, plus outsider (not on the game).
  async function wolfGame(gameId = "w1") {
    const host = await player(1);
    const a = await player(2);
    const b = await player(3);
    const c = await player(4);
    const outsider = await player(5);
    for (const other of [a, b, c]) befriend(host, other);
    const players = [host, a, b, c].map((who, i) => ({ playerId: who.ownerId, installId: `id_${i}`, guest: false, team: null }));
    const res = await call("/v1/shared-games", { friend: host.friend, body: { gameId, format: "wolf", scoring: "gross", players } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const order = [host, a, b, c].map((who) => who.ownerId);
    return { host, a, b, c, outsider, gameId, order };
  }

  const url = (g) => `/v1/shared-games/${g.gameId}/side-games/wolf-picks`;
  const read = (g, who) => call(url(g), { method: "GET", friend: who.friend });
  const post = (g, who, body) => call(url(g), { friend: who.friend, body });
  const pick = (g, extra) => ({ order: g.order, hole: 1, wolfId: g.order[0], kind: "partner", partnerId: g.order[1], teed: true, ...extra });
  const undo = (g, extra) => ({ clear: true, hole: 1, wolfId: g.order[0], kind: "partner", partnerId: g.order[1], ...extra });
  let wid = 0;
  async function score(g, who, playerId, hole = 1) {
    return call(`/v1/shared-games/${g.gameId}/scores`, {
      friend: who.friend,
      body: { playerId, hole, strokes: 4, rev: 0, clientWriteId: `s${(wid += 1)}` },
    });
  }

  it("requires a friend key, and only players on the game read or write", async () => {
    const g = await wolfGame();
    expect((await call(url(g), { method: "GET" })).status).toBe(401);
    expect((await call(url(g), { body: pick(g) })).status).toBe(401);
    expect((await read(g, g.outsider)).status).toBe(403);
    expect((await post(g, g.outsider, pick(g))).status).toBe(403);
    const empty = await read(g, g.b);
    expect(empty.status).toBe(200);
    expect(empty.json).toEqual({ order: null, picks: [] });
  });

  it("a block with someone on the game refuses the read", async () => {
    const g = await wolfGame();
    block(g.a, g.b);
    expect((await read(g, g.a)).status).toBe(409);
    expect((await read(g, g.host)).status).toBe(200);
  });

  it("the organizer's pick reaches every phone, with the tee order fixed by the first pick", async () => {
    const g = await wolfGame();
    const res = await post(g, g.host, pick(g));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.order).toEqual(g.order);
    expect(res.json.picks).toHaveLength(1);
    expect(res.json.picks[0]).toMatchObject({ hole: 1, wolfId: g.order[0], kind: "partner", partnerId: g.order[1], teed: true, pickedBy: g.host.ownerId });
    for (const who of [g.a, g.b, g.c]) expect((await read(g, who)).json).toEqual(res.json);
  });

  it("the hole's wolf picks on their own phone; another player who is not the wolf cannot", async () => {
    const g = await wolfGame();
    const two = { hole: 2, wolfId: g.order[1], kind: "beforeTee", partnerId: null, teed: false };
    expect((await post(g, g.b, pick(g, two))).status).toBe(403);
    const res = await post(g, g.a, pick(g, two));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.picks[0]).toMatchObject({ hole: 2, kind: "beforeTee", pickedBy: g.a.ownerId });
  });

  it("first pick wins: the same pick again is a safe repeat, a different one is 409 with the stored picks", async () => {
    const g = await wolfGame();
    const first = await post(g, g.host, pick(g));
    expect((await post(g, g.host, pick(g))).json).toEqual(first.json);
    const other = await post(g, g.host, pick(g, { kind: "lone", partnerId: null }));
    expect(other.status).toBe(409);
    expect(other.json).toEqual({ error: "wolf_pick_taken", ...first.json });
  });

  it("refuses another tee order once one is stored", async () => {
    const g = await wolfGame();
    await post(g, g.host, pick(g));
    const swapped = [g.order[1], g.order[0], g.order[2], g.order[3]];
    const res = await post(g, g.host, { ...pick(g, { hole: 2, wolfId: g.order[1], partnerId: g.order[2] }), order: swapped });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe("wolf_order_mismatch");
  });

  it("refuses a pick for a hole that already has a score", async () => {
    const g = await wolfGame();
    expect((await score(g, g.c, g.c.ownerId, 3)).status).toBe(200);
    const res = await post(g, g.host, pick(g, { hole: 3, wolfId: g.order[2], partnerId: g.order[3] }));
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "hole_scored", order: null, picks: [] });
  });

  it("undo clears the pick before any score and everyone sees the hole open again", async () => {
    const g = await wolfGame();
    await post(g, g.host, pick(g));
    const res = await post(g, g.host, undo(g));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toEqual({ order: g.order, picks: [] });
    expect((await read(g, g.c)).json).toEqual({ order: g.order, picks: [] });
    // A repeat with nothing there is safe, and the hole takes a new pick.
    expect((await post(g, g.host, undo(g))).status).toBe(200);
    expect((await post(g, g.host, pick(g, { kind: "lone", partnerId: null }))).status).toBe(200);
  });

  it("undo is refused once the hole has a score, and the pick stays", async () => {
    const g = await wolfGame();
    const first = await post(g, g.host, pick(g));
    expect((await score(g, g.b, g.b.ownerId, 1)).status).toBe(200);
    const res = await post(g, g.host, undo(g));
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "hole_scored", ...first.json });
    expect((await read(g, g.a)).json).toEqual(first.json);
  });

  it("undo only clears the pick it names, and only from the organizer or that pick's wolf", async () => {
    const g = await wolfGame();
    await post(g, g.host, pick(g));
    expect((await post(g, g.b, undo(g))).status).toBe(403);
    const stale = await post(g, g.host, undo(g, { kind: "lone", partnerId: null }));
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe("wolf_pick_taken");
    const two = { hole: 2, wolfId: g.order[1], kind: "lone", partnerId: null };
    await post(g, g.a, pick(g, { ...two, teed: true }));
    expect((await post(g, g.a, undo(g, two))).status).toBe(200);
  });

  it("refuses wolf picks on a game that is not wolf", async () => {
    const g = await wolfGame();
    const host = g.host;
    const players = [g.host, g.a].map((who) => ({ playerId: who.ownerId, installId: `sp_${who.ownerId}`, guest: false, team: null }));
    const made = await call("/v1/shared-games", { friend: host.friend, body: { gameId: "sp1", format: "strokePlay", scoring: "gross", players } });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const res = await call("/v1/shared-games/sp1/side-games/wolf-picks", { method: "GET", friend: host.friend });
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "not_wolf" });
  });
});

describe("normalizeWolfPick", () => {
  const order = ["p1", "p2", "p3", "p4"];
  const base = { order, hole: 1, wolfId: "p1", kind: "partner", partnerId: "p2", teed: true };
  it("takes a pick or an undo and nothing else", () => {
    expect(normalizeWolfPick(base)).toEqual({ pick: base });
    expect(normalizeWolfPick({ ...base, kind: "beforeTee", partnerId: null, teed: false }).pick.kind).toBe("beforeTee");
    expect(normalizeWolfPick({ clear: true, hole: 1, wolfId: "p1", kind: "lone" })).toEqual({ clear: { hole: 1, wolfId: "p1", kind: "lone", partnerId: null } });
    for (const bad of [
      { ...base, extra: 1 },
      { ...base, teed: false },
      { ...base, kind: "beforeTee", partnerId: null, teed: true },
      { ...base, partnerId: "p1" },
      { ...base, partnerId: "p9" },
      { ...base, kind: "lone" },
      { ...base, hole: 19 },
      { ...base, order: ["p1", "p1", "p3", "p4"] },
      { ...base, order: ["p1", "p2", "p3"] },
      { clear: true, hole: 1, wolfId: "p1", kind: "lone", teed: true },
      { clear: false, hole: 1, wolfId: "p1", kind: "lone" },
    ]) expect(normalizeWolfPick(bad)).toEqual({ error: "invalid_body" });
  });
});
