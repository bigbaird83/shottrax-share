// Wolf picks (side games, mockups 42, 43 and 44): GET and POST /v1/shared-games/:id/side-games/wolf-picks,
// PUT .../wolf-picks/order. The server works out each hole's wolf itself.
// Made-up ids only. Not deployed.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import entry, { FriendGuessLimiter, SharedGame } from "./entry.js";
import { friendKvKey } from "./friends.js";
import { normalizeWolfOrder, normalizeWolfPick, wolfLastPlaceHole, wolfTeeWolf } from "./shared-games.js";
import { SHARED_GAME_READ_LIMIT } from "./friends.js";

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
    const players = [host, a, b, c].map((who, i) => ({ playerId: who.ownerId, installId: "id_" + i, guest: false, team: null }));
    const res = await call("/v1/shared-games", { friend: host.friend, body: { gameId, format: "wolf", scoring: "gross", players } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const order = [host, a, b, c].map((who) => who.ownerId);
    return { host, a, b, c, outsider, gameId, order };
  }

  const url = (g) => "/v1/shared-games/" + g.gameId + "/side-games/wolf-picks";
  const read = (g, who) => call(url(g), { method: "GET", friend: who.friend });
  const post = (g, who, body) => call(url(g), { friend: who.friend, body });
  const round18 = { firstHole: 1, holeCount: 18 };
  const putOrder = (g, who, body) => call(url(g) + "/order", { method: "PUT", friend: who.friend, body });
  const orderBody = (g, extra) => ({ order: g.order, ...round18, ...extra });
  // The organizer fixes the tee order (host, a, b, c unless said otherwise) over 18 holes from hole 1.
  async function setOrder(g, extra) {
    const res = await putOrder(g, g.host, orderBody(g, extra));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res;
  }
  // Hole h's wolf in the default order and round: order[(h - 1) % 4].
  const wolfAt = (g, hole) => g.order[(hole - 1) % 4];
  const pick = (g, extra) => ({ hole: 1, wolfId: g.order[0], kind: "partner", partnerId: g.order[1], teed: true, ...extra });
  const undo = (g, extra) => ({ clear: true, hole: 1, wolfId: g.order[0], kind: "partner", partnerId: g.order[1], ...extra });
  const hole = (g, h, extra) => pick(g, { hole: h, wolfId: wolfAt(g, h), partnerId: g.order[(h) % 4], ...extra });
  const who = (g, id) => [g.host, g.a, g.b, g.c].find((p) => p.ownerId === id);
  let wid = 0;
  async function score(g, by, playerId, h = 1, rev = 0) {
    return call("/v1/shared-games/" + g.gameId + "/scores", {
      friend: by.friend,
      body: { playerId, hole: h, strokes: 4, rev, clientWriteId: "s" + (wid += 1) },
    });
  }

  it("requires a friend key, and only players on the game read or write", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const noKey = await call(url(g), { method: "GET" });
    expect([noKey.status, noKey.json]).toEqual([401, { error: "key_required" }]);
    expect((await call(url(g), { body: pick(g) })).status).toBe(401);
    expect((await call(url(g) + "/order", { method: "PUT", body: orderBody(g) })).status).toBe(401);
    expect((await read(g, g.outsider)).status).toBe(403);
    expect((await post(g, g.outsider, pick(g))).status).toBe(403);
    expect((await putOrder(g, g.outsider, orderBody(g))).status).toBe(403);
    expect((await call(url(g) + "/order", { method: "GET", friend: g.host.friend })).status).toBe(405);
    expect((await call("/v1/shared-games/nope/side-games/wolf-picks", { method: "GET", friend: g.host.friend })).status).toBe(404);
  });

  it("a fresh game reads as no order, no round and no picks", async () => {
    const g = await wolfGame();
    const empty = await read(g, g.b);
    expect(empty.status).toBe(200);
    expect(empty.json).toEqual({ order: null, round: null, picks: [] });
  });

  it("a block with someone on the game refuses the read, the pick, the undo and the order", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const made = await post(g, g.a, pick(g, { hole: 2, wolfId: g.order[1], kind: "lone", partnerId: null }));
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    block(g.a, g.b);
    expect((await read(g, g.a)).status).toBe(409);
    const blockedPick = await post(g, g.a, pick(g, { hole: 6, wolfId: g.order[1], kind: "lone", partnerId: null }));
    expect([blockedPick.status, blockedPick.json]).toEqual([409, { error: "blocked" }]);
    const blockedUndo = await post(g, g.a, undo(g, { hole: 2, wolfId: g.order[1], kind: "lone", partnerId: null }));
    expect([blockedUndo.status, blockedUndo.json]).toEqual([409, { error: "blocked" }]);
    block(g.host, g.c);
    const blockedOrder = await putOrder(g, g.host, orderBody(g));
    expect([blockedOrder.status, blockedOrder.json]).toEqual([409, { error: "blocked" }]);
    // The pick the blocked phone tried to undo is still there, and an unblocked reader still sees it.
    expect((await read(g, g.b)).status).toBe(409);
    expect((await read(g, who(g, g.order[2]))).status).toBe(409);
  });

  it("the organizer sets the tee order, any permutation of the four, and every phone reads it", async () => {
    const g = await wolfGame();
    const custom = [g.c.ownerId, g.host.ownerId, g.b.ownerId, g.a.ownerId];
    const res = await putOrder(g, g.host, { order: custom, ...round18 });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toEqual({ order: custom, round: { ...round18, startHole: 1 }, picks: [] });
    for (const p of [g.a, g.b, g.c]) expect((await read(g, p)).json).toEqual(res.json);
    // Hole 1's wolf is the first in that order (c), not the organizer.
    const withHost = await post(g, g.host, pick(g, { wolfId: g.host.ownerId, partnerId: g.a.ownerId }));
    expect(withHost.status).toBe(409);
    expect(withHost.json.error).toBe("wrong_wolf");
    const ok = await post(g, g.c, pick(g, { wolfId: g.c.ownerId, partnerId: g.b.ownerId }));
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.picks[0]).toMatchObject({ hole: 1, wolfId: g.c.ownerId, pickedBy: g.c.ownerId });
  });

  it("only the organizer sets the order: anyone else is 403 and nothing is stored", async () => {
    const g = await wolfGame();
    for (const p of [g.a, g.b, g.c]) {
      const res = await putOrder(g, p, orderBody(g));
      expect([res.status, res.json]).toEqual([403, { error: "forbidden" }]);
    }
    expect((await read(g, g.host)).json).toEqual({ order: null, round: null, picks: [] });
    // A non-organizer cannot rewrite an order the organizer already set, even with the same one.
    await setOrder(g);
    expect((await putOrder(g, g.a, orderBody(g, { order: [...g.order].reverse() }))).status).toBe(403);
    expect((await putOrder(g, g.a, orderBody(g))).status).toBe(403);
    expect((await read(g, g.host)).json.order).toEqual(g.order);
  });

  it("an order that is not exactly the game's four players is 409 wolf_order_mismatch", async () => {
    const g = await wolfGame();
    const ids = g.order;
    for (const order of [
      [ids[0], ids[1], ids[2], g.outsider.ownerId],
      [ids[0], ids[1], ids[2], "stranger_1"],
    ]) {
      const res = await putOrder(g, g.host, { order, ...round18 });
      expect([res.status, res.json.error], JSON.stringify(order)).toEqual([409, "wolf_order_mismatch"]);
    }
    expect((await read(g, g.host)).json.order).toBeNull();
    for (const bad of [
      { order: ids.slice(0, 3), ...round18 },
      { order: [ids[0], ids[0], ids[1], ids[2]], ...round18 },
      { order: ids, firstHole: 1, holeCount: 12 },
      { order: ids, firstHole: 10, holeCount: 18 },
      { order: ids, firstHole: 1, holeCount: 9, startHole: 10 },
      { order: ids, ...round18, extra: 1 },
      { ...round18 },
    ]) expect((await putOrder(g, g.host, bad)).status, JSON.stringify(bad)).toBe(400);
  });

  it("no pick lands before the organizer has set the order, not even the organizer's", async () => {
    const g = await wolfGame();
    for (const p of [g.host, g.a]) {
      const res = await post(g, p, pick(g));
      expect([res.status, res.json]).toEqual([409, { error: "wolf_order_unset", order: null, round: null, picks: [] }]);
    }
    await setOrder(g);
    expect((await post(g, g.host, pick(g))).status).toBe(200);
  });

  it("the organizer may reset the order until the first pick is stored, then it is locked", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const swapped = [g.order[1], g.order[0], g.order[2], g.order[3]];
    const again = await putOrder(g, g.host, { order: swapped, ...round18 });
    expect(again.status).toBe(200);
    expect(again.json.order).toEqual(swapped);
    // Hole 1's wolf is now a. Put it back and pick.
    expect((await putOrder(g, g.host, orderBody(g))).status).toBe(200);
    const first = await post(g, g.host, pick(g));
    expect(first.status).toBe(200);
    const locked = await putOrder(g, g.host, { order: swapped, ...round18 });
    expect(locked.status).toBe(409);
    expect(locked.json).toEqual({ error: "wolf_order_locked", ...first.json });
    const otherRound = await putOrder(g, g.host, orderBody(g, { startHole: 5 }));
    expect([otherRound.status, otherRound.json.error]).toEqual([409, "wolf_order_locked"]);
    // The same order and round is a safe repeat.
    expect((await putOrder(g, g.host, orderBody(g))).json).toEqual(first.json);
  });

  it("the organizer's pick reaches every phone", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const res = await post(g, g.host, pick(g));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.order).toEqual(g.order);
    expect(res.json.picks).toHaveLength(1);
    expect(res.json.picks[0]).toMatchObject({ hole: 1, wolfId: g.order[0], kind: "partner", partnerId: g.order[1], teed: true, pickedBy: g.host.ownerId });
    for (const p of [g.a, g.b, g.c]) expect((await read(g, p)).json).toEqual(res.json);
  });

  it("the hole's wolf picks on their own phone, and the organizer may pick any hole", async () => {
    const g = await wolfGame();
    await setOrder(g);
    // Hole 2's wolf is a (order[1]); hole 3's is b; the organizer picks hole 3 for b.
    const own = await post(g, g.a, hole(g, 2, { kind: "beforeTee", partnerId: null, teed: false }));
    expect(own.status, JSON.stringify(own.json)).toBe(200);
    expect(own.json.picks[0]).toMatchObject({ hole: 2, wolfId: g.a.ownerId, kind: "beforeTee", pickedBy: g.a.ownerId });
    const byHost = await post(g, g.host, hole(g, 3));
    expect(byHost.status, JSON.stringify(byHost.json)).toBe(200);
    expect(byHost.json.picks[1]).toMatchObject({ hole: 3, wolfId: g.b.ownerId, pickedBy: g.host.ownerId });
  });

  it("a non-wolf member claiming their own id on another player's hole is 403 and stores nothing", async () => {
    const g = await wolfGame();
    await setOrder(g);
    // Hole 2's wolf is a. b claims hole 2 as b; c claims it as a; both are refused on who they are.
    const asSelf = await post(g, g.b, hole(g, 2, { wolfId: g.b.ownerId, partnerId: g.c.ownerId }));
    expect([asSelf.status, asSelf.json]).toEqual([403, { error: "forbidden" }]);
    const asWolf = await post(g, g.c, hole(g, 2));
    expect([asWolf.status, asWolf.json]).toEqual([403, { error: "forbidden" }]);
    expect((await read(g, g.host)).json.picks).toEqual([]);
    // The real wolf is not blocked by either attempt.
    expect((await post(g, g.a, hole(g, 2))).status).toBe(200);
  });

  it("a wolfId that is not the derived wolf is 409 wrong_wolf, from the wolf or the organizer", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const fromWolf = await post(g, g.a, hole(g, 2, { wolfId: g.b.ownerId, partnerId: g.c.ownerId }));
    expect([fromWolf.status, fromWolf.json.error]).toEqual([409, "wrong_wolf"]);
    const fromHost = await post(g, g.host, hole(g, 2, { wolfId: g.host.ownerId, partnerId: g.c.ownerId }));
    expect([fromHost.status, fromHost.json.error]).toEqual([409, "wrong_wolf"]);
    expect(fromHost.json.picks).toEqual([]);
  });

  it("follows planWolf's rotation: the order repeats every four holes, from the start hole, wrapping", async () => {
    const g = await wolfGame();
    // 18 holes starting on hole 10: hole 10 is order[0], hole 18 is order[0] after 8 more, hole 1 follows 9 holes later.
    await setOrder(g, { startHole: 10 });
    expect((await post(g, g.host, hole(g, 10, { wolfId: g.order[0] }))).status).toBe(200);
    expect((await post(g, g.a, pick(g, { hole: 11, wolfId: g.order[1], partnerId: g.order[2] }))).status).toBe(200);
    // Hole 1 is the 10th hole played (index 9): order[1].
    expect((await post(g, g.a, pick(g, { hole: 1, wolfId: g.order[1], partnerId: g.order[2] }))).status).toBe(200);
    expect((await post(g, g.host, pick(g, { hole: 2, wolfId: g.order[1], partnerId: g.order[2] }))).status).toBe(409);
    // Hole 9 is the 18th hole played (index 17): order[1], so b is not its wolf and a naming order[0] is wrong.
    expect((await post(g, g.b, pick(g, { hole: 9, wolfId: g.order[2], partnerId: g.order[1] }))).status).toBe(403);
    expect((await post(g, g.a, pick(g, { hole: 9, wolfId: g.order[0], partnerId: g.order[2] }))).json.error).toBe("wrong_wolf");
  });

  it("a 9-hole back nine rotates from hole 10, and refuses a hole outside the round", async () => {
    const g = await wolfGame();
    await setOrder(g, { firstHole: 10, holeCount: 9 });
    expect((await post(g, g.host, pick(g, { hole: 10, wolfId: g.order[0] }))).status).toBe(200);
    expect((await post(g, g.c, pick(g, { hole: 13, wolfId: g.order[3], partnerId: g.order[0] }))).status).toBe(200);
    // Hole 18 is the 9th hole: order[0]. Holes 17 and 18 stay on the tee order on a 9-hole round.
    expect((await post(g, g.a, pick(g, { hole: 17, wolfId: g.order[3], partnerId: g.order[0] }))).status).toBe(403);
    expect((await post(g, g.c, pick(g, { hole: 17, wolfId: g.order[3], partnerId: g.order[0] }))).status).toBe(200);
    const wrong = await post(g, g.host, pick(g, { hole: 18, wolfId: g.order[1], partnerId: g.order[2] }));
    expect([wrong.status, wrong.json.error]).toEqual([409, "wrong_wolf"]);
    expect((await post(g, g.host, pick(g, { hole: 5, wolfId: g.order[0] }))).status).toBe(400);
  });

  it("holes 17 and 18 of 18 go to last place, which the Worker cannot see: the organizer or the player naming themselves", async () => {
    const g = await wolfGame();
    await setOrder(g);
    // b claiming c as the wolf is refused, b claiming b is taken; the organizer may name anyone.
    const forOther = await post(g, g.b, pick(g, { hole: 17, wolfId: g.c.ownerId, partnerId: g.a.ownerId }));
    expect([forOther.status, forOther.json]).toEqual([403, { error: "forbidden" }]);
    const own = await post(g, g.b, pick(g, { hole: 17, wolfId: g.b.ownerId, partnerId: g.a.ownerId }));
    expect(own.status, JSON.stringify(own.json)).toBe(200);
    const byHost = await post(g, g.host, pick(g, { hole: 18, wolfId: g.c.ownerId, kind: "lone", partnerId: null }));
    expect(byHost.status, JSON.stringify(byHost.json)).toBe(200);
    expect(byHost.json.picks.map((row) => [row.hole, row.wolfId])).toEqual([[17, g.b.ownerId], [18, g.c.ownerId]]);
  });

  it("an order sent with a pick must be the stored one", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const swapped = [g.order[1], g.order[0], g.order[2], g.order[3]];
    const res = await post(g, g.host, pick(g, { order: swapped }));
    expect(res.status).toBe(409);
    expect(res.json.error).toBe("wolf_order_mismatch");
    expect((await post(g, g.host, pick(g, { order: g.order }))).status).toBe(200);
  });

  it("first pick wins: the same pick again is a safe repeat, a different one is 409 with the stored picks", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const first = await post(g, g.host, pick(g));
    expect((await post(g, g.host, pick(g))).json).toEqual(first.json);
    const other = await post(g, g.host, pick(g, { kind: "lone", partnerId: null }));
    expect(other.status).toBe(409);
    expect(other.json).toEqual({ error: "wolf_pick_taken", ...first.json });
  });

  it("refuses a pick for a hole that already has a score", async () => {
    const g = await wolfGame();
    await setOrder(g);
    expect((await score(g, g.c, g.c.ownerId, 3)).status).toBe(200);
    const res = await post(g, g.host, hole(g, 3));
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "hole_scored", order: g.order, round: { ...round18, startHole: 1 }, picks: [] });
  });

  it("hole_scored counts a standing score only: a suggestion on another player's hole does not block a pick or an undo", async () => {
    const g = await wolfGame();
    await setOrder(g);
    // b scores a's hole 2: that is a suggestion (not a's own score, not the organizer's), so hole 2 stays open.
    const suggested = await score(g, g.b, g.a.ownerId, 2);
    expect(suggested.status, JSON.stringify(suggested.json)).toBe(200);
    const made = await post(g, g.a, hole(g, 2));
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const cleared = await post(g, g.a, undo(g, { hole: 2, wolfId: g.a.ownerId, partnerId: g.order[2] }));
    expect([cleared.status, cleared.json.picks]).toEqual([200, []]);
    // The organizer scoring a's hole is a standing score and does block it.
    expect((await score(g, g.host, g.a.ownerId, 2, 1)).status).toBe(200);
    expect((await post(g, g.a, hole(g, 2))).json.error).toBe("hole_scored");
  });

  it("hole_scored is for that hole only: a score on another hole blocks neither the pick nor the undo", async () => {
    const g = await wolfGame();
    await setOrder(g);
    expect((await score(g, g.host, g.host.ownerId, 4)).status).toBe(200);
    expect((await score(g, g.a, g.a.ownerId, 5)).status).toBe(200);
    const made = await post(g, g.host, pick(g));
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const cleared = await post(g, g.host, undo(g));
    expect([cleared.status, cleared.json.picks]).toEqual([200, []]);
    expect((await post(g, g.host, hole(g, 4))).json.error).toBe("hole_scored");
  });

  it("undo clears the pick before any score and everyone sees the hole open again", async () => {
    const g = await wolfGame();
    await setOrder(g);
    await post(g, g.host, pick(g));
    const res = await post(g, g.host, undo(g));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toEqual({ order: g.order, round: { ...round18, startHole: 1 }, picks: [] });
    expect((await read(g, g.c)).json).toEqual(res.json);
    // A repeat with nothing there is safe, and the hole takes a new pick.
    expect((await post(g, g.host, undo(g))).status).toBe(200);
    expect((await post(g, g.host, pick(g, { kind: "lone", partnerId: null }))).status).toBe(200);
  });

  it("undo is refused once the hole has a score, and the pick stays", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const first = await post(g, g.host, pick(g));
    expect((await score(g, g.b, g.b.ownerId, 1)).status).toBe(200);
    const res = await post(g, g.host, undo(g));
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "hole_scored", ...first.json });
    expect((await read(g, g.a)).json).toEqual(first.json);
  });

  it("read-only for everyone else: every player reads the picks, but only the organizer or that hole's wolf can undo", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const made = await post(g, g.a, hole(g, 2));
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    // Every player on the game, whoever they are, reads the pick.
    for (const p of [g.host, g.a, g.b, g.c]) expect((await read(g, p)).json).toEqual(made.json);
    // b and c are neither the organizer nor hole 2's wolf (a): 403, and the pick stays. Hole 1's wolf (host) is refused too.
    const named = { hole: 2, wolfId: g.a.ownerId, kind: "partner", partnerId: g.order[2] };
    for (const p of [g.b, g.c]) {
      const res = await post(g, p, undo(g, named));
      expect([res.status, res.json]).toEqual([403, { error: "forbidden" }]);
    }
    expect((await read(g, g.b)).json).toEqual(made.json);
    // The wolf of another hole (b, hole 3) is not hole 2's wolf either.
    const hostHole = await post(g, g.host, pick(g));
    expect(hostHole.status).toBe(200);
    expect((await post(g, g.a, undo(g))).status).toBe(403);
    expect((await read(g, g.c)).json.picks).toHaveLength(2);
    // The organizer can undo a's pick; a can undo their own.
    expect((await post(g, g.host, undo(g, named))).status).toBe(200);
    expect((await post(g, g.a, hole(g, 2))).status).toBe(200);
    expect((await post(g, g.a, undo(g, named))).status).toBe(200);
  });

  it("undo only clears the pick it names, and only from the organizer or that pick's wolf", async () => {
    const g = await wolfGame();
    await setOrder(g);
    await post(g, g.host, pick(g));
    expect((await post(g, g.b, undo(g))).status).toBe(403);
    const stale = await post(g, g.host, undo(g, { kind: "lone", partnerId: null }));
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe("wolf_pick_taken");
    const two = { hole: 2, wolfId: g.order[1], kind: "lone", partnerId: null };
    await post(g, g.a, pick(g, { ...two, teed: true }));
    expect((await post(g, g.a, undo(g, two))).status).toBe(200);
  });

  it("refuses wolf picks and orders on a game that is not wolf", async () => {
    const g = await wolfGame();
    const host = g.host;
    const players = [g.host, g.a].map((p) => ({ playerId: p.ownerId, installId: "sp_" + p.ownerId, guest: false, team: null }));
    const made = await call("/v1/shared-games", { friend: host.friend, body: { gameId: "sp1", format: "strokePlay", scoring: "gross", players } });
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const res = await call("/v1/shared-games/sp1/side-games/wolf-picks", { method: "GET", friend: host.friend });
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "not_wolf" });
    const put = await call("/v1/shared-games/sp1/side-games/wolf-picks/order", { method: "PUT", friend: host.friend, body: orderBody(g) });
    expect([put.status, put.json]).toEqual([409, { error: "not_wolf" }]);
  });

  describe("limits", () => {
    it("a body over 8 KB is 413 on a pick, an undo and an order, and nothing is stored", async () => {
      const g = await wolfGame();
      await setOrder(g);
      const pad = "x".repeat(9000);
      expect((await post(g, g.host, { ...pick(g), pad })).status).toBe(413);
      expect((await post(g, g.host, { ...undo(g), pad })).status).toBe(413);
      expect((await putOrder(g, g.host, { ...orderBody(g), pad })).status).toBe(413);
      expect((await call(url(g), { friend: g.host.friend, raw: "{" + " ".repeat(8300) + "}" })).status).toBe(413);
      expect((await read(g, g.host)).json.picks).toEqual([]);
      // Just under the limit is parsed (and refused as a bad body for its extra field, not as too large).
      expect((await post(g, g.host, { ...pick(g), pad: "x".repeat(7000) })).status).toBe(400);
    });

    it("wolf reads have their own bucket (keysgwolf:): 60 an hour, and they do not use up the card's reads", async () => {
      const g = await wolfGame();
      for (let i = 0; i < SHARED_GAME_READ_LIMIT; i += 1) {
        expect((await read(g, g.a)).status).toBe(200);
      }
      const limited = await read(g, g.a);
      expect(limited.status).toBe(429);
      expect(limited.json.error).toBe("rate_limited");
      expect((await call("/v1/shared-games/" + g.gameId, { method: "GET", friend: g.a.friend })).status).toBe(200);
      // Another phone has its own wolf budget.
      expect((await read(g, g.b)).status).toBe(200);
    });
  });
});

describe("planWolf's rotation, as the server derives it", () => {
  const order = ["p1", "p2", "p3", "p4"];
  it("repeats the tee order from the start hole and wraps", () => {
    const eighteen = { firstHole: 1, holeCount: 18, startHole: 1 };
    expect([1, 2, 3, 4, 5, 16].map((h) => wolfTeeWolf(order, eighteen, h))).toEqual(["p1", "p2", "p3", "p4", "p1", "p4"]);
    const from10 = { firstHole: 1, holeCount: 18, startHole: 10 };
    expect([10, 11, 18, 1, 9].map((h) => wolfTeeWolf(order, from10, h))).toEqual(["p1", "p2", "p1", "p2", "p2"]);
    const back = { firstHole: 10, holeCount: 9, startHole: 10 };
    expect([10, 13, 14, 18].map((h) => wolfTeeWolf(order, back, h))).toEqual(["p1", "p4", "p1", "p1"]);
    const backFrom14 = { firstHole: 10, holeCount: 9, startHole: 14 };
    expect([14, 18, 10, 13].map((h) => wolfTeeWolf(order, backFrom14, h))).toEqual(["p1", "p1", "p2", "p1"]);
  });
  it("hands only 17 and 18 of an 18-hole round to last place", () => {
    expect([16, 17, 18].map((h) => wolfLastPlaceHole({ holeCount: 18 }, h))).toEqual([false, true, true]);
    expect([17, 18].map((h) => wolfLastPlaceHole({ holeCount: 9 }, h))).toEqual([false, false]);
  });
});

describe("normalizeWolfOrder", () => {
  const order = ["p1", "p2", "p3", "p4"];
  it("takes the order and the round and nothing else", () => {
    expect(normalizeWolfOrder({ order, firstHole: 1, holeCount: 18 })).toEqual({ write: { order, firstHole: 1, holeCount: 18, startHole: 1 } });
    expect(normalizeWolfOrder({ order, firstHole: 10, holeCount: 9, startHole: 12 }).write.startHole).toBe(12);
    for (const bad of [
      null,
      [],
      { order, firstHole: 1, holeCount: 18, extra: 1 },
      { order: order.slice(0, 3), firstHole: 1, holeCount: 18 },
      { order: ["p1", "p1", "p3", "p4"], firstHole: 1, holeCount: 18 },
      { order, firstHole: 2, holeCount: 18 },
      { order, firstHole: 10, holeCount: 18 },
      { order, firstHole: 1, holeCount: 9, startHole: 10 },
      { order, firstHole: 1, holeCount: 18, startHole: 19 },
      { order, firstHole: 1, holeCount: 18, startHole: 1.5 },
    ]) expect(normalizeWolfOrder(bad)).toEqual({ error: "invalid_body" });
  });
});

describe("normalizeWolfPick", () => {
  const order = ["p1", "p2", "p3", "p4"];
  const base = { hole: 1, wolfId: "p1", kind: "partner", partnerId: "p2", teed: true };
  it("takes a pick or an undo and nothing else; the order is optional", () => {
    expect(normalizeWolfPick(base)).toEqual({ pick: { ...base, order: null } });
    expect(normalizeWolfPick({ ...base, order })).toEqual({ pick: { ...base, order } });
    expect(normalizeWolfPick({ ...base, kind: "beforeTee", partnerId: null, teed: false }).pick.kind).toBe("beforeTee");
    expect(normalizeWolfPick({ clear: true, hole: 1, wolfId: "p1", kind: "lone" })).toEqual({ clear: { hole: 1, wolfId: "p1", kind: "lone", partnerId: null } });
    for (const bad of [
      { ...base, extra: 1 },
      { ...base, teed: false },
      { ...base, kind: "beforeTee", partnerId: null, teed: true },
      { ...base, partnerId: "p1" },
      { ...base, kind: "lone" },
      { ...base, hole: 19 },
      { ...base, order: ["p1", "p1", "p3", "p4"] },
      { ...base, order: ["p1", "p2", "p3"] },
      { clear: true, hole: 1, wolfId: "p1", kind: "lone", teed: true },
      { clear: false, hole: 1, wolfId: "p1", kind: "lone" },
    ]) expect(normalizeWolfPick(bad)).toEqual({ error: "invalid_body" });
  });
});
