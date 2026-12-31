// Manual Side Games presses after hole 1: POST /v1/shared-games/:id/side-games/presses.
// Made-up ids only. Not deployed.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import entry, { FriendGuessLimiter, SharedGame } from "./entry.js";
import { friendKvKey } from "./friends.js";
import { evaluateManualPress, normalizeSidePress } from "./side-game-press.js";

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

const key = (n) => "k" + String(n).padStart(3, "0") + "b".repeat(40);

describe("manual side-game presses after hole 1", () => {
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

  async function call(pathname, { method = "POST", body, friend } = {}) {
    const headers = {};
    if (friend) headers["X-Friend-Key"] = friend;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await entry.fetch(
      new Request(ORIGIN + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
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
    kv.set(friendKvKey("friend", a.ownerId + ":" + b.ownerId), "1");
    kv.set(friendKvKey("friend", b.ownerId + ":" + a.ownerId), "1");
  }

  let wid = 0;
  const nextId = () => "pw" + (wid += 1);

  // host (organizer), a, b. Nassau (per 9), gross, presses Manual unless overridden.
  async function setup({ format = "strokePlay", pressMode = "manual", scoring = "gross", handicaps = {}, extra = {} } = {}) {
    const host = await player(1);
    const a = await player(2);
    const b = await player(3);
    const outsider = await player(4);
    for (const other of [a, b]) befriend(host, other);
    const gameId = "gp" + (wid += 1);
    const players = [host, a, b].map((p, i) => ({ playerId: p.ownerId, installId: "id_" + i, guest: false, team: null }));
    const created = await call("/v1/shared-games", { friend: host.friend, body: { gameId, format, scoring: "gross", players } });
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    const config = {
      unit: "dollar",
      customLabel: null,
      whosPlaying: "perPlayer",
      stakeMode: "perMan",
      bets: [{ pays: "per9", amountMinor: 500 }],
      roster: [host, a, b].map((p) => ({
        playerId: p.ownerId,
        teamNo: 1,
        joinedHole: null,
        ...(handicaps[p === host ? "host" : p === a ? "a" : "b"] !== undefined ? { handicap: handicaps[p === host ? "host" : p === a ? "a" : "b"] } : {}),
      })),
      scoring,
      pressMode,
      ...extra,
    };
    const g = { host, a, b, outsider, gameId, config };
    const res = await postConfig(g, host, { config, baseVersion: null, clientWriteId: nextId() });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    for (const p of [host, a, b]) {
      expect((await postMe(g, p, { optedIn: true, clientWriteId: nextId() })).status).toBe(200);
      expect((await postMe(g, p, { confirmVersion: 1, clientWriteId: nextId() })).status).toBe(200);
    }
    return g;
  }

  const url = (g, tail = "") => "/v1/shared-games/" + g.gameId + "/side-games" + tail;
  const getSide = (g, who) => call(url(g), { method: "GET", friend: who.friend });
  const postConfig = (g, who, body) => call(url(g, "/config"), { friend: who.friend, body });
  const postMe = (g, who, body) => call(url(g, "/me"), { friend: who.friend, body });
  const postPress = (g, who, body) => call(url(g, "/presses"), { friend: who.friend, body });
  const press = (segment, startHole, extra = {}) => ({ segment, startHole, clientWriteId: nextId(), holeCount: 18, ...extra });

  async function score(g, who, hole, strokes) {
    const res = await call("/v1/shared-games/" + g.gameId + "/scores", {
      friend: who.friend,
      body: { playerId: who.ownerId, hole, strokes, rev: 0, clientWriteId: nextId() },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  }

  // Hole h: host wins (3), a and b lose (5).
  async function hostWinsHole(g, h) {
    await score(g, g.host, h, 3);
    await score(g, g.a, h, 5);
    await score(g, g.b, h, 5);
  }

  const pressesOf = async (g) => (await getSide(g, g.host)).json.config.presses ?? [];

  it("the organizer's manual press after hole 1 succeeds and keeps version and confirms", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    const before = (await getSide(g, g.host)).json;
    const res = await postPress(g, g.host, press("front", 2));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.configVersion).toBe(before.configVersion);
    expect(res.json.players).toEqual(before.players);
    expect(res.json.config.presses).toEqual([
      { id: "manual:front:2", segment: "front", startHole: 2, endHole: 9, source: "manual", calledBy: g.host.ownerId, triggeredAfterHole: 1, leaderAtTrigger: g.host.ownerId },
    ]);
    const { presses, ...terms } = res.json.config;
    const { presses: _p, ...beforeTerms } = before.config;
    expect(terms).toEqual(beforeTerms);
  });

  it("a player on the down side may press after hole 1", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    const res = await postPress(g, g.a, press("front", 2));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.config.presses[0]).toMatchObject({ segment: "front", startHole: 2, calledBy: g.a.ownerId });
  });

  it("the leader (up side) who is not the organizer is refused with 403 forbidden", async () => {
    const g = await setup();
    await score(g, g.a, 1, 3);
    await score(g, g.host, 1, 5);
    await score(g, g.b, 1, 5);
    const res = await postPress(g, g.a, press("front", 2));
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ error: "forbidden" });
    expect(await pressesOf(g)).toEqual([]);
  });

  it("when the segment is all square nobody is down, so a non-organizer is refused", async () => {
    const g = await setup();
    await score(g, g.a, 1, 4);
    await score(g, g.host, 1, 4);
    await score(g, g.b, 1, 4);
    const res = await postPress(g, g.b, press("front", 2));
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "nobody_down" });
  });

  it("an outsider is refused", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    const res = await postPress(g, g.outsider, press("front", 2));
    expect(res.status).toBe(403);
  });

  it("base terms stay locked after hole 1, with or without presses in the body", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    expect((await postPress(g, g.a, press("front", 2))).status).toBe(200);
    const withPresses = await postConfig(g, g.host, {
      config: { ...g.config, bets: [{ pays: "per9", amountMinor: 900 }], presses: [] },
      baseVersion: 1,
      clientWriteId: nextId(),
    });
    expect(withPresses.status).toBe(409);
    expect(withPresses.json).toEqual({ error: "locked_after_hole_1" });
    const pressOnlyViaConfig = await postConfig(g, g.a, {
      config: { ...g.config, presses: [{ id: "manual:back:11", segment: "back", startHole: 11, endHole: 18, source: "manual", calledBy: g.a.ownerId }] },
      baseVersion: 1,
      clientWriteId: nextId(),
    });
    expect(pressOnlyViaConfig.status).toBe(403);
    const stored = (await getSide(g, g.host)).json;
    expect(stored.configVersion).toBe(1);
    expect(stored.config.bets).toEqual([{ pays: "per9", amountMinor: 500 }]);
    expect(stored.config.presses).toHaveLength(1);
  });

  it("presses on different segments from different phones both stay (no clobber)", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    for (let h = 2; h <= 10; h += 1) await hostWinsHole(g, h);
    const [x, y] = await Promise.all([postPress(g, g.a, press("front", 2)), postPress(g, g.b, press("back", 11))]);
    expect([x.status, y.status]).toEqual([200, 200]);
    const overall = await postPress(g, g.host, press("overall", 11));
    expect(overall.status, JSON.stringify(overall.json)).toBe(200);
    const stored = await pressesOf(g);
    expect(stored.map((p) => p.segment).sort()).toEqual(["back", "front", "overall"]);
  });

  it("a repeated or concurrent press on the same segment and start hole is idempotent", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    const body = press("front", 2);
    expect((await postPress(g, g.a, body)).status).toBe(200);
    const again = await postPress(g, g.a, body);
    expect(again.status).toBe(200);
    const other = await postPress(g, g.b, press("front", 2));
    expect(other.status).toBe(200);
    const stored = await pressesOf(g);
    expect(stored).toHaveLength(1);
    expect(stored[0].calledBy).toBe(g.a.ownerId);
  });

  it("a second press on a segment that already has one is 409 press_cap", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    await hostWinsHole(g, 2);
    expect((await postPress(g, g.a, press("front", 2))).status).toBe(200);
    const second = await postPress(g, g.b, press("front", 3));
    expect(second.status).toBe(409);
    expect(second.json).toEqual({ error: "press_cap" });
    expect(await pressesOf(g)).toHaveLength(1);
  });

  it("a late push is accepted after the press's start hole has been scored", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    await hostWinsHole(g, 2);
    await hostWinsHole(g, 3);
    const res = await postPress(g, g.a, press("front", 2));
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect((await pressesOf(g))[0]).toMatchObject({ segment: "front", startHole: 2 });
  });

  it("a start hole ahead of the scored prefix is refused", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    const res = await postPress(g, g.a, press("front", 4));
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "start_hole_mismatch" });
  });

  it("presses off, and Wolf, refuse presses", async () => {
    const off = await setup({ pressMode: "off" });
    await hostWinsHole(off, 1);
    const res = await postPress(off, off.host, press("front", 2));
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "presses_off" });
  });

  it("Auto (2 down): once a side is 2 down an auto press is active, so a manual press is capped", async () => {
    const g = await setup({ pressMode: "auto2Down" });
    await hostWinsHole(g, 1);
    await hostWinsHole(g, 2);
    const res = await postPress(g, g.a, press("front", 3));
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: "press_cap" });
  });

  it("Net: the down side is judged on net scores with the stroke indexes sent", async () => {
    // a gets a stroke on hole 1 (SI 1): gross 4 - 1 = 3 wins the hole over host 4 and b 6.
    // On gross, host and a would tie the hole and nobody would be down.
    const g = await setup({ scoring: "net", handicaps: { host: 0, a: 1, b: 0 } });
    await score(g, g.host, 1, 4);
    await score(g, g.a, 1, 4);
    await score(g, g.b, 1, 6);
    const si = { strokeIndexes: { 1: 1 } };
    const tied = await postPress(g, g.a, press("front", 2, si));
    expect(tied.status).toBe(403);
    const down = await postPress(g, g.b, press("front", 2, si));
    expect(down.status, JSON.stringify(down.json)).toBe(200);
  });

  it("bad bodies are 400", async () => {
    const g = await setup();
    await hostWinsHole(g, 1);
    for (const body of [
      { segment: "front", clientWriteId: nextId() },
      { segment: "middle", startHole: 2, clientWriteId: nextId() },
      { segment: "front", startHole: 19, clientWriteId: nextId() },
      { segment: "front", startHole: 2, clientWriteId: nextId(), presses: [] },
      { segment: "front", startHole: 2, clientWriteId: "bad id!" },
    ]) {
      const res = await postPress(g, g.host, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("no side games stored is 404 no_side_games", async () => {
    const host = await player(1);
    const a = await player(2);
    befriend(host, a);
    const gameId = "gnone";
    const players = [host, a].map((p, i) => ({ playerId: p.ownerId, installId: "n_" + i, guest: false, team: null }));
    expect((await call("/v1/shared-games", { friend: host.friend, body: { gameId, format: "strokePlay", scoring: "gross", players } })).status).toBe(200);
    const res = await call("/v1/shared-games/" + gameId + "/side-games/presses", { friend: host.friend, body: press("front", 2) });
    expect(res.status).toBe(404);
    expect(res.json).toEqual({ error: "no_side_games" });
  });
});

describe("normalizeSidePress", () => {
  const ID = /^[A-Za-z0-9_-]{1,64}$/;
  it("accepts the optional round facts and stroke indexes", () => {
    const out = normalizeSidePress({ segment: "back", startHole: 12, clientWriteId: "w1", holeCount: 18, startHoleOfRound: 10, strokeIndexes: { 1: 3, 2: null } }, ID);
    expect(out.write).toEqual({ segment: "back", startHole: 12, clientWriteId: "w1", holeCount: 18, startHoleOfRound: 10, strokeIndexes: { 1: 3 } });
  });
  it("refuses arrays and unknown fields", () => {
    expect(normalizeSidePress([], ID).error).toBe("invalid_body");
    expect(normalizeSidePress({ segment: "back", startHole: 12, clientWriteId: "w1", holeCount: 12 }, ID).error).toBe("invalid_body");
  });
});

describe("evaluateManualPress teams", () => {
  it("a member of the down team may press, a member of the leading team may not", () => {
    const config = {
      whosPlaying: "perTeam",
      bets: [{ pays: "per9", amountMinor: 500 }],
      pressMode: "manual",
      roster: [
        { playerId: "p1", teamNo: 1, joinedHole: null },
        { playerId: "p2", teamNo: 1, joinedHole: null },
        { playerId: "p3", teamNo: 2, joinedHole: null },
        { playerId: "p4", teamNo: 2, joinedHole: null },
      ],
    };
    const players = ["p1", "p2", "p3", "p4"].map((playerId) => ({ playerId, optedIn: true, confirmedVersion: 1 }));
    players.configVersion = 1;
    players.organizerId = "org";
    const scores = [{ hole: 1, scores: { p1: 4, p2: 5, p3: 3, p4: 6 } }];
    const base = { config, players, format: "bestBall", scores, segment: "front", startHole: 2, holeCount: 18 };
    const down = evaluateManualPress({ ...base, callerId: "p2" });
    expect(down.ok).toBe(true);
    expect(down.press.leaderAtTrigger).toBe("team:2");
    expect(evaluateManualPress({ ...base, callerId: "p3" })).toEqual({ ok: false, reason: "not_authorized" });
  });
});

describe("evaluateManualPress with mid-round joiner leave point", () => {
  it("refuses a departed joiner calling a press and lets a remaining down player press", () => {
    const config = {
      whosPlaying: "perPlayer",
      bets: [{ pays: "per9", amountMinor: 500 }],
      pressMode: "manual",
      roster: [
        { playerId: "p1", teamNo: 1, joinedHole: null },
        { playerId: "p2", teamNo: 2, joinedHole: null },
        { playerId: "p3", teamNo: 3, joinedHole: 2 },
      ],
    };
    const players = [
      { playerId: "p1", optedIn: true, confirmedVersion: 1, leftAfterHole: null },
      { playerId: "p2", optedIn: true, confirmedVersion: 1, leftAfterHole: null },
      { playerId: "p3", optedIn: false, confirmedVersion: null, leftAfterHole: 2 },
    ];
    players.configVersion = 1;
    players.organizerId = "p1";
    const scores = [
      { hole: 1, scores: { p1: 3, p2: 5 } },
      { hole: 2, scores: { p1: 4, p2: 5, p3: 3 } },
      { hole: 3, scores: { p1: 4, p2: 5 } },
    ];
    const departed = evaluateManualPress({ config, players, format: "strokePlay", scores, callerId: "p3", segment: "front", startHole: 4, holeCount: 9, roundStartHole: 1, strokeIndexes: null });
    expect(departed).toEqual({ ok: false, reason: "not_authorized" });
    const down = evaluateManualPress({ config, players, format: "strokePlay", scores, callerId: "p2", segment: "front", startHole: 4, holeCount: 9, roundStartHole: 1, strokeIndexes: null });
    expect(down.ok).toBe(true);
  });
});
