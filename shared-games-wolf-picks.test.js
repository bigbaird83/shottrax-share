// Wolf picks (side games, mockups 42, 43 and 44): GET and POST /v1/shared-games/:id/side-games/wolf-picks,
// PUT .../wolf-picks/order. The server works out each hole's wolf itself.
// Made-up ids only. Not deployed.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import entry, { FriendGuessLimiter, SharedGame } from "./entry.js";
import { friendKvKey } from "./friends.js";
import { normalizeWolfOrder, normalizeWolfPick, wolfForHole, wolfLastPlaceHole, wolfTeeWolf } from "./shared-games.js";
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
  async function wolfGame(gameId = "w1", scoring = "gross") {
    const host = await player(1);
    const a = await player(2);
    const b = await player(3);
    const c = await player(4);
    const outsider = await player(5);
    for (const other of [a, b, c]) befriend(host, other);
    const players = [host, a, b, c].map((who, i) => ({ playerId: who.ownerId, installId: "id_" + i, guest: false, team: null }));
    const res = await call("/v1/shared-games", { friend: host.friend, body: { gameId, format: "wolf", scoring, players } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const order = [host, a, b, c].map((who) => who.ownerId);
    return { host, a, b, c, outsider, gameId, order };
  }

  const url = (g) => "/v1/shared-games/" + g.gameId + "/side-games/wolf-picks";
  const read = (g, who) => call(url(g), { method: "GET", friend: who.friend });
  const post = (g, who, body) => call(url(g), { friend: who.friend, body });
  const round18 = { firstHole: 1, holeCount: 18 };
  const putOrder = (g, who, body) => call(url(g) + "/order", { method: "PUT", friend: who.friend, body });
  const zeroStrokes = (order, count = 18) => Object.fromEntries(order.map((id) => [id, Array(count).fill(0)]));
  // The organizer's PUT body: the order, the round and (zero unless given) each player's strokes.
  const orderBody = (g, extra) => {
    const body = { order: g.order, ...round18, ...extra };
    return { ...body, strokes: body.strokes ?? zeroStrokes(body.order, body.holeCount) };
  };
  const roundOf = (g, extra) => ({ ...round18, startHole: 1, strokes: zeroStrokes(g.order), ...extra });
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
  async function score(g, by, playerId, h = 1, rev = 0, strokes = 4) {
    return call("/v1/shared-games/" + g.gameId + "/scores", {
      friend: by.friend,
      body: { playerId, hole: h, strokes, rev, clientWriteId: "s" + (wid += 1) },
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
    const strokes = Object.fromEntries(custom.map((id, i) => [id, Array(18).fill(i)]));
    const res = await putOrder(g, g.host, orderBody(g, { order: custom, strokes }));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    // GET returns the strokes inside round.
    expect(res.json).toEqual({ order: custom, round: { ...round18, startHole: 1, strokes }, picks: [] });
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
      const res = await putOrder(g, g.host, orderBody(g, { order }));
      expect([res.status, res.json.error], JSON.stringify(order)).toEqual([409, "wolf_order_mismatch"]);
    }
    expect((await read(g, g.host)).json.order).toBeNull();
    const z = zeroStrokes(ids);
    for (const bad of [
      { order: ids.slice(0, 3), ...round18, strokes: z },
      { order: [ids[0], ids[0], ids[1], ids[2]], ...round18, strokes: z },
      { order: ids, firstHole: 1, holeCount: 12, strokes: z },
      { order: ids, firstHole: 10, holeCount: 18, strokes: z },
      { order: ids, firstHole: 1, holeCount: 9, startHole: 10, strokes: zeroStrokes(ids, 9) },
      { order: ids, ...round18, strokes: z, extra: 1 },
      { ...round18, strokes: z },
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
    const again = await putOrder(g, g.host, orderBody(g, { order: swapped }));
    expect(again.status).toBe(200);
    expect(again.json.order).toEqual(swapped);
    // Hole 1's wolf is now a. Put it back and pick.
    expect((await putOrder(g, g.host, orderBody(g))).status).toBe(200);
    const first = await post(g, g.host, pick(g));
    expect(first.status).toBe(200);
    const locked = await putOrder(g, g.host, orderBody(g, { order: swapped }));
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

  // Everyone writes their own score for a hole (strokes in the order of g.order, whoever the order is).
  async function scoreHole(g, h, strokesInOrder) {
    for (let i = 0; i < 4; i += 1) {
      const res = await score(g, who(g, g.order[i]), g.order[i], h, 0, strokesInOrder[i]);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
    }
  }
  const lone = (g, h, wolfId) => ({ hole: h, wolfId, kind: "lone", partnerId: null, teed: true });

  // Order host, a, b, c. Hole 2's wolf is a and goes lone with a 5 against three 4s: a loses, so host, b and c
  // are on 1 point and a alone is on 0, last place. The tee wolf for 17 is host, who is not last.
  async function aLast(scoring = "gross", strokes) {
    const g = await wolfGame("w17" + scoring, scoring);
    await setOrder(g, strokes ? { strokes } : undefined);
    expect((await post(g, g.a, lone(g, 2, g.a.ownerId))).status).toBe(200);
    await scoreHole(g, 2, [4, 5, 4, 4]);
    return g;
  }

  it("holes 17 and 18: a member who is not alone in last place claiming 17 is 403, and nothing is stored", async () => {
    const g = await aLast();
    // b, c and the real last place's name are all refused on who the caller is.
    for (const p of [g.b, g.c]) {
      for (const wolfId of [p.ownerId, g.a.ownerId]) {
        const res = await post(g, p, lone(g, 17, wolfId));
        expect([res.status, res.json], p.ownerId + " names " + wolfId).toEqual([403, { error: "forbidden" }]);
      }
    }
    // a is the wolf, so a naming anyone else is a wrong wolf, not a 403.
    const named = await post(g, g.a, lone(g, 17, g.b.ownerId));
    expect([named.status, named.json.error]).toEqual([409, "wrong_wolf"]);
    expect((await read(g, g.host)).json.picks.map((row) => row.hole)).toEqual([2]);
  });

  it("holes 17 and 18: the player alone in last place picks on their own phone; the organizer may too, but not name another wolf", async () => {
    const g = await aLast();
    const own = await post(g, g.a, lone(g, 17, g.a.ownerId));
    expect(own.status, JSON.stringify(own.json)).toBe(200);
    expect(own.json.picks.map((row) => [row.hole, row.wolfId, row.pickedBy])).toEqual([[2, g.a.ownerId, g.a.ownerId], [17, g.a.ownerId, g.a.ownerId]]);
    // The tee wolf (host, the organizer) naming themselves is not last place: wrong_wolf. Naming a is fine for the organizer.
    const wrong = await post(g, g.host, lone(g, 18, g.host.ownerId));
    expect([wrong.status, wrong.json.error]).toEqual([409, "wrong_wolf"]);
    const byHost = await post(g, g.host, lone(g, 18, g.a.ownerId));
    expect(byHost.status, JSON.stringify(byHost.json)).toBe(200);
    expect(byHost.json.picks.at(-1)).toMatchObject({ hole: 18, wolfId: g.a.ownerId, pickedBy: g.host.ownerId });
  });

  it("holes 17 and 18: with nothing scored, or no single last place, it falls back to the tee order like planWolf", async () => {
    // Nothing scored: everyone is on 0, so the tee wolf. Order a, b, c, host: hole 17 is a's, hole 18 is b's.
    const g = await wolfGame("w17t");
    const order = [g.a.ownerId, g.b.ownerId, g.c.ownerId, g.host.ownerId];
    await setOrder(g, { order });
    expect((await post(g, g.c, lone(g, 17, g.c.ownerId))).status).toBe(403);
    expect((await post(g, g.a, lone(g, 17, g.a.ownerId))).status).toBe(200);
    expect((await post(g, g.b, lone(g, 18, g.b.ownerId))).status).toBe(200);
    // A tie for last: hole 1 (a's) is won lone by a, so b, c and host are tied on 0 and the tee wolf, a, still has 17.
    const h = await wolfGame("w17u");
    await setOrder(h, { order });
    expect((await post(h, h.a, lone(h, 1, h.a.ownerId))).status).toBe(200);
    await scoreHole(h, 1, [3, 4, 4, 4]);
    expect((await post(h, h.b, lone(h, 17, h.b.ownerId))).status).toBe(403);
    expect((await post(h, h.host, lone(h, 17, h.host.ownerId))).json.error).toBe("wrong_wolf");
    expect((await post(h, h.a, lone(h, 17, h.a.ownerId))).status).toBe(200);
    // A hole with a pick but a missing score awards nothing, so that is still a tie.
    const m = await wolfGame("w17m");
    await setOrder(m, { order });
    expect((await post(m, m.a, lone(m, 1, m.a.ownerId))).status).toBe(200);
    expect((await score(m, m.a, m.a.ownerId, 1, 0, 3)).status).toBe(200);
    expect((await post(m, m.b, lone(m, 17, m.b.ownerId))).status).toBe(403);
    expect((await post(m, m.a, lone(m, 17, m.a.ownerId))).status).toBe(200);
  });

  it("holes 17 and 18: strokes change who is last in a net game, and a gross game ignores them", async () => {
    // Host wolf on 1 (partner b), a on 2 (lone), b on 3 (lone). Scores (host, a, b, c): 4 5 5 4, then 5 4 4 4, then 4 4 5 5.
    // Strokes: a gets 1 on hole 1, b gets 1 on holes 2 and 3. Gross: b is alone in last place. Net: a is.
    const strokes = (g) => ({
      ...zeroStrokes(g.order),
      [g.a.ownerId]: [1, ...Array(17).fill(0)],
      [g.b.ownerId]: [0, 1, 1, ...Array(15).fill(0)],
    });
    async function threeHoles(scoring) {
      const g = await wolfGame("w17s" + scoring, scoring);
      await setOrder(g, { strokes: strokes(g) });
      expect((await post(g, g.host, pick(g, { hole: 1, wolfId: g.host.ownerId, partnerId: g.b.ownerId }))).status).toBe(200);
      expect((await post(g, g.a, lone(g, 2, g.a.ownerId))).status).toBe(200);
      expect((await post(g, g.b, lone(g, 3, g.b.ownerId))).status).toBe(200);
      await scoreHole(g, 1, [4, 5, 5, 4]);
      await scoreHole(g, 2, [5, 4, 4, 4]);
      await scoreHole(g, 3, [4, 4, 5, 5]);
      return g;
    }
    const gross = await threeHoles("gross");
    expect((await post(gross, gross.a, lone(gross, 17, gross.a.ownerId))).status).toBe(403);
    const grossWolf = await post(gross, gross.b, lone(gross, 17, gross.b.ownerId));
    expect(grossWolf.status, JSON.stringify(grossWolf.json)).toBe(200);
    const net = await threeHoles("net");
    expect((await post(net, net.b, lone(net, 17, net.b.ownerId))).status).toBe(403);
    const netWolf = await post(net, net.a, lone(net, 17, net.a.ownerId));
    expect(netWolf.status, JSON.stringify(netWolf.json)).toBe(200);
    // The strokes are on the stored round for every phone.
    expect((await read(net, net.c)).json.round.strokes).toEqual(strokes(net));
  });

  it("the tee order locks with the strokes, and undoing the only pick unlocks both", async () => {
    const g = await wolfGame();
    await setOrder(g);
    const other = Object.fromEntries(g.order.map((id, i) => [id, Array(18).fill(i === 0 ? 1 : 0)]));
    const first = await post(g, g.host, pick(g));
    expect(first.status).toBe(200);
    const locked = await putOrder(g, g.host, orderBody(g, { strokes: other }));
    expect([locked.status, locked.json.error]).toEqual([409, "wolf_order_locked"]);
    expect(locked.json.round.strokes).toEqual(zeroStrokes(g.order));
    expect((await putOrder(g, g.host, orderBody(g))).status).toBe(200);
    const undone = await post(g, g.host, undo(g));
    expect(undone.status).toBe(200);
    const reset = await putOrder(g, g.host, orderBody(g, { order: [g.order[1], g.order[0], g.order[2], g.order[3]], strokes: { ...other } }));
    expect(reset.status, JSON.stringify(reset.json)).toBe(200);
    expect(reset.json.round.strokes).toEqual(other);
    expect((await read(g, g.c)).json.round.strokes).toEqual(other);
  });

  it("strokes are the organizer's to set: anyone else is 403 and nothing is stored", async () => {
    const g = await wolfGame();
    const strokes = Object.fromEntries(g.order.map((id) => [id, Array(18).fill(1)]));
    for (const p of [g.a, g.b, g.c]) {
      const res = await putOrder(g, p, orderBody(g, { strokes }));
      expect([res.status, res.json]).toEqual([403, { error: "forbidden" }]);
    }
    expect((await read(g, g.host)).json).toEqual({ order: null, round: null, picks: [] });
  });

  it("a bad strokes shape is 400 and stores nothing", async () => {
    const g = await wolfGame();
    const ids = g.order;
    const ok = zeroStrokes(ids);
    const row = (n) => Array(18).fill(n);
    for (const strokes of [
      undefined,
      null,
      [],
      "none",
      Object.fromEntries(ids.slice(0, 3).map((id) => [id, row(0)])),
      { ...ok, [g.outsider.ownerId]: row(0) },
      { ...Object.fromEntries(ids.slice(0, 3).map((id) => [id, row(0)])), [g.outsider.ownerId]: row(0) },
      { ...ok, [ids[0]]: Array(17).fill(0) },
      { ...ok, [ids[0]]: Array(19).fill(0) },
      { ...ok, [ids[0]]: "0".repeat(18) },
      { ...ok, [ids[0]]: row(5) },
      { ...ok, [ids[0]]: row(-3) },
      { ...ok, [ids[0]]: row(0.5) },
      { ...ok, [ids[0]]: row(null) },
    ]) {
      const body = { order: ids, ...round18, ...(strokes === undefined ? {} : { strokes }) };
      expect((await putOrder(g, g.host, body)).status, JSON.stringify(strokes)).toBe(400);
    }
    // The limits themselves are fine: -2 and 4.
    const edge = { ...ok, [ids[0]]: [...row(4).slice(0, 9), ...row(-2).slice(0, 9)] };
    expect((await putOrder(g, g.host, orderBody(g, { strokes: edge }))).status).toBe(200);
    // A 9-hole round wants 9 strokes a player.
    const nine = await putOrder(g, g.host, orderBody(g, { firstHole: 10, holeCount: 9 }));
    expect(nine.status, JSON.stringify(nine.json)).toBe(200);
    expect((await putOrder(g, g.host, { order: ids, firstHole: 10, holeCount: 9, strokes: ok })).status).toBe(400);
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
    expect(res.json).toEqual({ error: "hole_scored", order: g.order, round: roundOf(g), picks: [] });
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
    expect(res.json).toEqual({ order: g.order, round: roundOf(g), picks: [] });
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

  // Holes 17 and 18 after a score edit. Tee order a, b, c, host (the organizer is host, so neither wolf below is the
  // organizer). Each of holes 1 to 4 is a lone wolf who wins, 3 against three 4s, so all four are level on 2 points and
  // the tee wolf, a, has 17. If b's hole 2 then reads 5 instead, b lost it and is alone in last place: 17 is b's.
  async function levelAfterFour(scoring = "gross", gameId = "w17e") {
    const g0 = await wolfGame(gameId, scoring);
    const order = [g0.a, g0.b, g0.c, g0.host].map((p) => p.ownerId);
    const g = { ...g0, order };
    await setOrder(g, { order });
    for (let h = 1; h <= 4; h += 1) {
      const res = await post(g, who(g, order[h - 1]), lone(g, h, order[h - 1]));
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      await scoreHole(g, h, order.map((id) => (id === order[h - 1] ? 3 : 4)));
    }
    return g;
  }
  const editBsHole2 = (g) => score(g, g.b, g.b.ownerId, 2, 1, 5);
  const wolfOf17 = (g, id) => ({ hole: 17, wolfId: id, kind: "lone", partnerId: null });

  it("holes 17 and 18: a score edit hands 17 to a new last place, who may undo the old wolf's pick and pick again; the old wolf may not", async () => {
    const g = await levelAfterFour();
    const first = await post(g, g.a, lone(g, 17, g.a.ownerId));
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    // Before the edit a is the wolf: b is neither wolf nor organizer, so b is 403 on the undo.
    expect((await post(g, g.b, undo(g, wolfOf17(g, g.a.ownerId)))).status).toBe(403);
    // b's own hole 2 changes from 3 to 5. b lost that hole, so b is alone in last place and now has 17.
    const edited = await editBsHole2(g);
    expect(edited.status, JSON.stringify(edited.json)).toBe(200);
    // The old wolf, a, is 403 on a pick and on the undo of their own pick, and the organizer cannot name a: wrong_wolf.
    const oldPick = await post(g, g.a, lone(g, 17, g.a.ownerId));
    expect([oldPick.status, oldPick.json]).toEqual([403, { error: "forbidden" }]);
    const oldUndo = await post(g, g.a, undo(g, wolfOf17(g, g.a.ownerId)));
    expect([oldUndo.status, oldUndo.json]).toEqual([403, { error: "forbidden" }]);
    const named = await post(g, g.host, lone(g, 17, g.a.ownerId));
    expect([named.status, named.json.error]).toEqual([409, "wrong_wolf"]);
    expect((await read(g, g.c)).json.picks.find((row) => row.hole === 17)).toMatchObject({ wolfId: g.a.ownerId, pickedBy: g.a.ownerId });
    // c is neither. b cannot pick over a's pick (wolf_pick_taken), but can undo it, naming the pick they see, and pick again.
    expect((await post(g, g.c, undo(g, wolfOf17(g, g.a.ownerId)))).status).toBe(403);
    const taken = await post(g, g.b, lone(g, 17, g.b.ownerId));
    expect([taken.status, taken.json.error]).toEqual([409, "wolf_pick_taken"]);
    const cleared = await post(g, g.b, undo(g, wolfOf17(g, g.a.ownerId)));
    expect(cleared.status, JSON.stringify(cleared.json)).toBe(200);
    expect(cleared.json.picks.map((row) => row.hole)).toEqual([1, 2, 3, 4]);
    const again = await post(g, g.b, lone(g, 17, g.b.ownerId));
    expect(again.status, JSON.stringify(again.json)).toBe(200);
    expect(again.json.picks.at(-1)).toMatchObject({ hole: 17, wolfId: g.b.ownerId, pickedBy: g.b.ownerId });
    // Every phone reads b's pick, and a, no longer the wolf, cannot undo it.
    expect((await read(g, g.a)).json).toEqual(again.json);
    expect((await post(g, g.a, undo(g, wolfOf17(g, g.b.ownerId)))).status).toBe(403);
  });

  it("holes 17 and 18: the organizer's rights do not change when a score edit moves the wolf", async () => {
    const g = await levelAfterFour("gross", "w17o");
    expect((await post(g, g.a, lone(g, 17, g.a.ownerId))).status).toBe(200);
    expect((await editBsHole2(g)).status).toBe(200);
    // The organizer may undo the old pick, then pick for the new wolf (and still not name anyone else).
    const cleared = await post(g, g.host, undo(g, wolfOf17(g, g.a.ownerId)));
    expect(cleared.status, JSON.stringify(cleared.json)).toBe(200);
    expect((await post(g, g.host, lone(g, 17, g.a.ownerId))).json.error).toBe("wrong_wolf");
    const made = await post(g, g.host, lone(g, 17, g.b.ownerId));
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    expect(made.json.picks.at(-1)).toMatchObject({ hole: 17, wolfId: g.b.ownerId, pickedBy: g.host.ownerId });
    expect((await post(g, g.host, undo(g, wolfOf17(g, g.b.ownerId)))).status).toBe(200);
  });

  it("holes 17 and 18: undo after the wolf moved is still hole_scored once the hole has a score, and the pick stays", async () => {
    const g = await levelAfterFour("gross", "w17h");
    const first = await post(g, g.a, lone(g, 17, g.a.ownerId));
    expect((await editBsHole2(g)).status).toBe(200);
    expect((await score(g, g.c, g.c.ownerId, 17)).status).toBe(200);
    // The new wolf and the organizer are refused on the score; the old wolf is refused on who they are first.
    for (const p of [g.b, g.host]) {
      const res = await post(g, p, undo(g, wolfOf17(g, g.a.ownerId)));
      expect([res.status, res.json], p.ownerId).toEqual([409, { error: "hole_scored", ...first.json }]);
    }
    expect((await post(g, g.a, undo(g, wolfOf17(g, g.a.ownerId)))).status).toBe(403);
    expect((await read(g, g.c)).json).toEqual(first.json);
  });

  it("wolf points ignore score suggestions: an open or kept suggestion, or another player's entry, does not move last place; an accepted one does", async () => {
    const g = await levelAfterFour("gross", "w17s1");
    const suggest = (id, rev, strokes = 5) =>
      call("/v1/shared-games/" + g.gameId + "/suggestions", {
        friend: g.c.friend,
        body: { suggestionId: id, playerId: g.b.ownerId, hole: 2, strokes, rev },
      });
    const resolve = (id, by, action) => call("/v1/shared-games/" + g.gameId + "/suggestions/" + id, { friend: by.friend, body: { action } });
    // Were b's hole 2 a 5, b would be alone in last place and the wolf of 17. It is not, so a still is.
    const stillA = async (label) => {
      const bTry = await post(g, g.b, lone(g, 17, g.b.ownerId));
      expect([label, bTry.status, bTry.json], label).toEqual([label, 403, { error: "forbidden" }]);
      const named = await post(g, g.host, lone(g, 17, g.b.ownerId));
      expect([label, named.status, named.json.error]).toEqual([label, 409, "wrong_wolf"]);
    };
    // 1. c suggests b's hole 2 is a 5 (an open suggestion).
    const open = await suggest("sug1", 1);
    expect(open.status, JSON.stringify(open.json)).toBe(200);
    await stillA("open suggestion");
    // 2. c writes a 5 on b's hole 2 straight to the card: that is stored as a suggestion entry, not b's score.
    const entry = await score(g, g.c, g.b.ownerId, 2, 1, 5);
    expect(entry.status, JSON.stringify(entry.json)).toBe(200);
    expect([entry.json.cell.strokes, entry.json.cell.history.at(-1).source]).toEqual([3, "suggestion"]);
    await stillA("suggestion entry on the card");
    // 3. b keeps their own score: the suggestion is closed and nothing moves.
    expect((await resolve("sug1", g.b, "keep")).status).toBe(200);
    await stillA("kept suggestion");
    // The wolf's own pick then lands for a, the tee wolf.
    expect((await post(g, g.a, lone(g, 17, g.a.ownerId))).status).toBe(200);

    // Contrast, so the check above can fail: when b accepts the suggestion it is b's own score, b is last, and 17 is b's.
    const h = await levelAfterFour("gross", "w17s2");
    const sug = await call("/v1/shared-games/" + h.gameId + "/suggestions", {
      friend: h.c.friend,
      body: { suggestionId: "sug2", playerId: h.b.ownerId, hole: 2, strokes: 5, rev: 1 },
    });
    expect(sug.status, JSON.stringify(sug.json)).toBe(200);
    expect((await post(h, h.b, lone(h, 17, h.b.ownerId))).status).toBe(403);
    const accepted = await call("/v1/shared-games/" + h.gameId + "/suggestions/sug2", { friend: h.b.friend, body: { action: "accept" } });
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
    expect((await post(h, h.a, lone(h, 17, h.a.ownerId))).status).toBe(403);
    expect((await post(h, h.b, lone(h, 17, h.b.ownerId))).status).toBe(200);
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

describe("wolfForHole (planWolf's last place on 17 and 18, src/domain/sharedFormats.ts planWolf)", () => {
  const order = ["p1", "p2", "p3", "p4"];
  const zero = Object.fromEntries(order.map((id) => [id, Array(18).fill(0)]));
  const round = { firstHole: 1, holeCount: 18, startHole: 1, strokes: zero };
  const scores = (rows) => (id, hole) => rows[id + "|" + hole] ?? null;
  // p2 (wolf on 2) goes lone and loses 5 to 4: p1, p3 and p4 each take a point, p2 stays on 0.
  const lostLone = { picks: [{ hole: 2, kind: "lone", partnerId: null }], rows: { "p1|2": 4, "p2|2": 5, "p3|2": 4, "p4|2": 4 } };
  const input = (extra) => ({ order, round, picks: lostLone.picks, net: false, scoreOf: scores(lostLone.rows), ...extra });

  it("is the tee wolf everywhere else, and when nothing is scored or everyone is level", () => {
    expect([1, 2, 16, 17, 18].map((h) => wolfForHole(input({ picks: [], scoreOf: scores({}) }), h))).toEqual(["p1", "p2", "p4", "p1", "p2"]);
    expect([2, 16].map((h) => wolfForHole(input(), h))).toEqual(["p2", "p4"]);
  });

  it("hands 17 to the player strictly behind on wolf points over the holes before it", () => {
    expect(wolfForHole(input(), 17)).toBe("p2");
    expect(wolfForHole(input(), 18)).toBe("p2");
  });

  it("a tie for last falls back to the tee wolf", () => {
    // p1 wins a lone hole 1: p2, p3 and p4 are level on 0, so 17 stays p1's and 18 stays p2's.
    const win = { picks: [{ hole: 1, kind: "lone", partnerId: null }], scoreOf: scores({ "p1|1": 3, "p2|1": 4, "p3|1": 4, "p4|1": 4 }) };
    expect([17, 18].map((h) => wolfForHole(input(win), h))).toEqual(["p1", "p2"]);
  });

  it("hole 18 counts hole 17's points, scored with the derived wolf", () => {
    // p3 (wolf on 3) goes lone and loses 5 to 4: p3 is alone on 0, so p3 is wolf on 17 (tee wolf p1) and on 18 (tee wolf p2).
    const hole3 = { picks: [{ hole: 3, kind: "lone", partnerId: null }], rows: { "p1|3": 4, "p2|3": 4, "p3|3": 5, "p4|3": 4 } };
    const level = (extra) => input({ picks: hole3.picks, scoreOf: scores(hole3.rows), ...extra });
    expect([17, 18].map((h) => wolfForHole(level(), h))).toEqual(["p3", "p3"]);
    // p3 then wins hole 17 lone (3 against 4s): p3 on 2, the rest on 1, so the three others are level and 18 is the tee wolf p2.
    const picks = [...hole3.picks, { hole: 17, kind: "lone", partnerId: null }];
    const rows = { ...hole3.rows, "p1|17": 4, "p2|17": 4, "p3|17": 3, "p4|17": 4 };
    expect(wolfForHole(level({ picks, scoreOf: scores(rows) }), 17)).toBe("p3");
    expect(wolfForHole(level({ picks, scoreOf: scores(rows) }), 18)).toBe("p2");
    // The pick on 17 is scored with the wolf derived for 17 (p3), not whoever the stored pick says: unscored 17 changes nothing.
    expect(wolfForHole(level({ picks, scoreOf: scores(hole3.rows) }), 18)).toBe("p3");
  });

  it("holes before the start hole in play order do not count: from hole 10 only 10 to 16 are behind 17", () => {
    expect(wolfForHole(input({ round: { ...round, startHole: 10 } }), 17)).toBe("p4");
    // The 8th hole played is 17 (index 7): tee wolf p4. Hole 11 counts, hole 2 does not.
    const p11 = { picks: [{ hole: 11, kind: "lone", partnerId: null }], scoreOf: scores({ "p1|11": 4, "p2|11": 5, "p3|11": 4, "p4|11": 4 }) };
    expect(wolfForHole(input({ ...p11, round: { ...round, startHole: 10 } }), 17)).toBe("p2");
    // From hole 1, hole 11 is p3's (a tie, no points), so 17 is the tee wolf p1. From hole 12, hole 11 is the last hole
    // played, after 17: it does not count and 17 is the tee wolf p2.
    expect(wolfForHole(input({ ...p11, round: { ...round, startHole: 1 } }), 17)).toBe("p1");
    expect(wolfForHole(input({ ...p11, round: { ...round, startHole: 12 } }), 17)).toBe("p2");
  });

  it("strokes count only in a net game", () => {
    const strokes = { ...zero, p2: [0, 1, ...Array(16).fill(0)] };
    const withStrokes = { round: { ...round, strokes } };
    expect(wolfForHole(input({ ...withStrokes, net: false }), 17)).toBe("p2");
    // p2's 5 less 1 stroke ties the 4s: nothing is awarded, everyone is level, the tee wolf p1.
    expect(wolfForHole(input({ ...withStrokes, net: true }), 17)).toBe("p1");
  });

  it("a 9-hole round never uses last place, and a pick with no usable partner or score awards nothing", () => {
    const nine = { firstHole: 1, holeCount: 9, startHole: 1, strokes: Object.fromEntries(order.map((id) => [id, Array(9).fill(0)])) };
    expect(wolfForHole(input({ round: nine }), 9)).toBe("p1");
    const back = { firstHole: 10, holeCount: 9, startHole: 10, strokes: nine.strokes };
    expect(wolfForHole(input({ round: back, picks: [], scoreOf: scores({}) }), 17)).toBe("p4");
    const noPartner = { picks: [{ hole: 2, kind: "partner", partnerId: "p2" }], scoreOf: scores(lostLone.rows) };
    expect(wolfForHole(input(noPartner), 17)).toBe("p1");
    const missing = { picks: lostLone.picks, scoreOf: scores({ "p1|2": 4, "p2|2": 5, "p3|2": 4 }) };
    expect(wolfForHole(input(missing), 17)).toBe("p1");
    const outOfRange = { picks: [{ hole: 2, kind: "lone", partnerId: null }], scoreOf: scores({ "p1|2": 4, "p2|2": 25, "p3|2": 4, "p4|2": 4 }) };
    expect(wolfForHole(input(outOfRange), 17)).toBe("p1");
  });

  it("a lone wolf called before the tee shots scores 3, not 2, and that moves who is last", () => {
    // Eight holes of picks (hole 2 is the only beforeTee). With 3 points p3 is alone in last on 17; with 2 it would be p1.
    const kinds = ["lone", "beforeTee", "lone", "lone", "lone", "lone", "partner", "partner"];
    const partners = [null, null, null, null, null, null, "p1", "p3"];
    const picks = kinds.map((kind, i) => ({ hole: i + 1, kind, partnerId: partners[i] }));
    const rows = {};
    const table = [[3,5,4,4],[4,3,5,4],[4,5,4,5],[5,5,5,4],[4,5,4,4],[5,5,3,5],[3,5,3,5],[4,3,5,3]];
    table.forEach((line, i) => order.forEach((id, j) => { rows[id + "|" + (i + 1)] = line[j]; }));
    expect(wolfForHole(input({ picks, scoreOf: scores(rows) }), 17)).toBe("p3");
  });

  it("a 9-hole back nine ignores last place even when someone is far behind", () => {
    const back = { firstHole: 10, holeCount: 9, startHole: 10, strokes: Object.fromEntries(order.map((id) => [id, Array(9).fill(0)])) };
    const picks = [{ hole: 11, kind: "lone", partnerId: null }];
    const rows = { "p1|11": 4, "p2|11": 5, "p3|11": 4, "p4|11": 4 };
    // Hole 11 is p2's and p2 loses it alone, but 17 is the 8th hole played: the tee wolf p4.
    expect(wolfForHole(input({ round: back, picks, scoreOf: scores(rows) }), 17)).toBe("p4");
    expect(wolfForHole(input({ round: { ...round, startHole: 10 }, picks, scoreOf: scores(rows) }), 17)).toBe("p2");
  });

  it("scores a partner hole by the better ball of each side", () => {
    // p2 and p3 against p1 and p4: p2 4 and p3 6 against 5 and 5, so the wolf's side wins: p2 and p3 take a point.
    const picks = [{ hole: 2, kind: "partner", partnerId: "p3" }];
    const rows = { "p1|2": 5, "p2|2": 4, "p3|2": 6, "p4|2": 5 };
    expect(wolfForHole(input({ picks, scoreOf: scores(rows) }), 17)).toBe("p1");
    // The other side wins: p2 and p3 are behind, p2 and p3 are tied on 0 with each other: no single last.
    expect(wolfForHole(input({ picks, scoreOf: scores({ ...rows, "p2|2": 6 }) }), 17)).toBe("p1");
    // A lone p2 beating the field wins 3 before the tee shots: p1, p3 and p4 are tied on 0.
    expect(wolfForHole(input({ picks: [{ hole: 2, kind: "beforeTee", partnerId: null }], scoreOf: scores({ ...rows, "p2|2": 3 }) }), 17)).toBe("p1");
  });
});

describe("normalizeWolfOrder", () => {
  const order = ["p1", "p2", "p3", "p4"];
  const zero = (count) => Object.fromEntries(order.map((id) => [id, Array(count).fill(0)]));
  it("takes the order, the round and the strokes and nothing else", () => {
    expect(normalizeWolfOrder({ order, firstHole: 1, holeCount: 18, strokes: zero(18) })).toEqual({
      write: { order, firstHole: 1, holeCount: 18, startHole: 1, strokes: zero(18) },
    });
    expect(normalizeWolfOrder({ order, firstHole: 10, holeCount: 9, startHole: 12, strokes: zero(9) }).write.startHole).toBe(12);
    const base = { order, firstHole: 1, holeCount: 18, strokes: zero(18) };
    for (const bad of [
      null,
      [],
      { ...base, extra: 1 },
      { ...base, order: order.slice(0, 3) },
      { ...base, order: ["p1", "p1", "p3", "p4"] },
      { ...base, firstHole: 2 },
      { ...base, firstHole: 10 },
      { ...base, firstHole: 1, holeCount: 9, startHole: 10, strokes: zero(9) },
      { ...base, startHole: 19 },
      { ...base, startHole: 1.5 },
      { order, firstHole: 1, holeCount: 18 },
      { ...base, strokes: zero(9) },
      { ...base, strokes: { ...zero(18), p5: Array(18).fill(0) } },
      { ...base, strokes: { ...zero(18), p4: Array(18).fill(5) } },
      { ...base, strokes: { ...zero(18), p4: Array(18).fill(-3) } },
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
