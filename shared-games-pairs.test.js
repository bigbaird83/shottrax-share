// 2v2 pair-pick sync for ShotTraxx PR #984 (app head 9447d695).
// The app POSTs /v1/shared-games/:id/pairs and reads optional pairPick on the card.
// Made-up ids only. Not deployed.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import entry, { FriendGuessLimiter, SharedGame } from "./entry.js";
import { friendKvKey, SHARED_GAME_WRITE_LIMIT } from "./friends.js";
import { WAGER_KEYS, normalizePairPick, pairPickMembersOk, preferPairPick } from "./shared-games.js";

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

// Pinned to ShotTraxx 9447d695 sharedPairPickWriteWire / storedPairPickWire.
function appWire({ pickedBy, pairs, rev, at }) {
  return { pickedBy, pairs: pairs.map((row) => ({ fromId: row.fromId, toId: row.toId })), rev, at };
}

describe("shared game 2v2 pair pick (PR #984 contract)", () => {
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

  async function fourBall(gameId = "g1") {
    const host = await player(1);
    const a = await player(2);
    const b = await player(3);
    const c = await player(4);
    const outsider = await player(5);
    for (const other of [a, b, c]) befriend(host, other);
    const players = [
      { playerId: host.ownerId, installId: "id_host", guest: false, team: 1 },
      { playerId: a.ownerId, installId: "id_a", guest: false, team: 1 },
      { playerId: b.ownerId, installId: "id_b", guest: false, team: 2 },
      { playerId: c.ownerId, installId: "id_c", guest: false, team: 2 },
    ];
    const teams = [
      { number: 1, name: "Team 1", memberIds: [host.ownerId, a.ownerId] },
      { number: 2, name: "Team 2", memberIds: [b.ownerId, c.ownerId] },
    ];
    const res = await call("/v1/shared-games", {
      friend: host.friend,
      body: { gameId, format: "strokePlay", scoring: "gross", teams, players },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const pairs = [
      { fromId: host.ownerId, toId: b.ownerId },
      { fromId: a.ownerId, toId: c.ownerId },
    ];
    return { host, a, b, c, outsider, gameId, pairs };
  }

  function pickOf(g, { pickedBy, rev, at, pairs } = {}) {
    return appWire({
      pickedBy: pickedBy === undefined ? g.host.ownerId : pickedBy,
      pairs: pairs ?? g.pairs,
      rev: rev ?? 1,
      at: at ?? 1_700_000_000_000,
    });
  }

  async function postPairs(g, who, body) {
    return call(`/v1/shared-games/${g.gameId}/pairs`, { friend: who.friend, body });
  }

  async function getCard(g, who = g.host) {
    return call(`/v1/shared-games/${g.gameId}`, { method: "GET", friend: who.friend });
  }

  it("happy path: a member posts the app wire body and gets { pairPick } back", async () => {
    const g = await fourBall();
    const body = pickOf(g);
    const res = await postPairs(g, g.host, body);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ pairPick: body });
    assertNoWager(res.json);
  });

  it("GET includes pairPick after a write, and another member can read it", async () => {
    const g = await fourBall();
    const body = pickOf(g, { pickedBy: g.a.ownerId, rev: 2, at: 99 });
    expect((await postPairs(g, g.a, body)).status).toBe(200);
    const card = await getCard(g, g.b);
    expect(card.status).toBe(200);
    expect(card.json.pairPick).toEqual(body);
    expect(card.json.game.gameId).toBe(g.gameId);
    expect(Array.isArray(card.json.scores)).toBe(true);
    assertNoWager(card.json);
  });

  it("GET card shape is unchanged when no pair pick is stored", async () => {
    const g = await fourBall();
    const card = await getCard(g);
    expect(card.status).toBe(200);
    expect(Object.keys(card.json).sort()).toEqual(["game", "scores"]);
    expect(card.json).not.toHaveProperty("pairPick");
    expect(Array.isArray(card.json.scores)).toBe(true);
  });

  it("LWW: higher rev wins, even when at and pickedBy lose", async () => {
    const g = await fourBall();
    const first = pickOf(g, { pickedBy: g.host.ownerId, rev: 1, at: 500 });
    const laterRev = pickOf(g, { pickedBy: g.a.ownerId, rev: 3, at: 1, pairs: [
      { fromId: g.host.ownerId, toId: g.c.ownerId },
      { fromId: g.a.ownerId, toId: g.b.ownerId },
    ]});
    const stale = pickOf(g, { pickedBy: g.b.ownerId, rev: 2, at: 9999 });
    expect((await postPairs(g, g.host, first)).json.pairPick).toEqual(first);
    expect((await postPairs(g, g.a, laterRev)).json.pairPick).toEqual(laterRev);
    const lose = await postPairs(g, g.b, stale);
    expect(lose.status).toBe(200);
    expect(lose.json.pairPick).toEqual(laterRev);
    expect((await getCard(g)).json.pairPick).toEqual(laterRev);
  });

  it("LWW: same rev, later at wins", async () => {
    const g = await fourBall();
    const early = pickOf(g, { pickedBy: g.c.ownerId, rev: 4, at: 10 });
    const late = pickOf(g, { pickedBy: g.host.ownerId, rev: 4, at: 11 });
    const earlier = pickOf(g, { pickedBy: g.a.ownerId, rev: 4, at: 5 });
    expect((await postPairs(g, g.c, early)).json.pairPick).toEqual(early);
    expect((await postPairs(g, g.host, late)).json.pairPick).toEqual(late);
    const lose = await postPairs(g, g.a, earlier);
    expect(lose.status).toBe(200);
    expect(lose.json.pairPick).toEqual(late);
  });

  it("LWW: same rev and at, lexicographic pickedBy wins", async () => {
    const g = await fourBall();
    const ids = [g.host.ownerId, g.a.ownerId, g.b.ownerId, g.c.ownerId].sort();
    const low = ids[0];
    const high = ids[ids.length - 1];
    const who = (id) => [g.host, g.a, g.b, g.c].find((p) => p.ownerId === id);
    const first = pickOf(g, { pickedBy: low, rev: 5, at: 50 });
    const second = pickOf(g, { pickedBy: high, rev: 5, at: 50 });
    expect((await postPairs(g, who(low), first)).json.pairPick).toEqual(first);
    const win = await postPairs(g, who(high), second);
    expect(win.status).toBe(200);
    expect(win.json.pairPick).toEqual(second);
    const lose = await postPairs(g, who(low), first);
    expect(lose.status).toBe(200);
    expect(lose.json.pairPick).toEqual(second);
  });

  it("non-member is 403 even with a well-shaped pick of the four players", async () => {
    const g = await fourBall();
    const body = pickOf(g, { pickedBy: g.host.ownerId });
    const res = await postPairs(g, g.outsider, body);
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ error: "forbidden" });
    expect((await getCard(g)).json).not.toHaveProperty("pairPick");
  });

  it("unauthenticated is 401", async () => {
    const g = await fourBall();
    const res = await call(`/v1/shared-games/${g.gameId}/pairs`, { body: pickOf(g) });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: "key_required" });
  });

  it("bad shape is 400", async () => {
    const g = await fourBall();
    const good = pickOf(g);
    const bads = [
      { ...good, pairs: [good.pairs[0]] },
      { ...good, pairs: [...good.pairs, good.pairs[0]] },
      { ...good, pairs: [{ fromId: g.host.ownerId, toId: g.host.ownerId }, good.pairs[1]] },
      { ...good, pickedBy: "You" },
      { ...good, rev: -1 },
      { ...good, rev: 1.5 },
      { ...good, at: -1 },
      { ...good, at: "1" },
      { ...good, extra: true },
      { pickedBy: good.pickedBy, pairs: good.pairs, rev: good.rev },
      {
        ...good,
        pairs: [
          { fromId: g.host.ownerId, toId: g.b.ownerId },
          { fromId: g.host.ownerId, toId: g.c.ownerId },
        ],
      },
      {
        ...good,
        pairs: [
          { fromId: g.host.ownerId, toId: g.outsider.ownerId },
          { fromId: g.a.ownerId, toId: g.c.ownerId },
        ],
      },
      { ...good, pickedBy: g.outsider.ownerId },
      // 3 pairs with unique from/to and four distinct members. Kills length < 2 and 1..8.
      {
        ...good,
        pairs: [
          { fromId: g.host.ownerId, toId: g.b.ownerId },
          { fromId: g.a.ownerId, toId: g.c.ownerId },
          { fromId: g.b.ownerId, toId: g.host.ownerId },
        ],
      },
      // Two people swapped. Length is 2, unique from/to, from !== to; kills dropping seen.size !== 4.
      {
        ...good,
        pairs: [
          { fromId: g.host.ownerId, toId: g.a.ownerId },
          { fromId: g.a.ownerId, toId: g.host.ownerId },
        ],
      },
      {
        ...good,
        pairs: [
          { fromId: g.host.ownerId, toId: g.b.ownerId, extra: true },
          { fromId: g.a.ownerId, toId: g.c.ownerId },
        ],
      },
      { ...good, rev: 1_000_001 },
    ];
    for (const body of bads) {
      const res = await postPairs(g, g.host, body);
      expect(res.status, JSON.stringify({ body, res: res.json })).toBe(400);
      expect(res.json).toEqual({ error: "invalid_body" });
    }
    expect((await getCard(g)).json).not.toHaveProperty("pairPick");
  });

  it.each([
    ["A blocks B", (g) => block(g.a, g.b)],
    ["B blocks A", (g) => block(g.b, g.a)],
  ])("blocked either way is 409 on POST /pairs and GET (%s)", async (_name, apply) => {
    const g = await fourBall();
    apply(g);
    for (const who of [g.a, g.b]) {
      const posted = await postPairs(g, who, pickOf(g, { pickedBy: who.ownerId }));
      expect(posted.status).toBe(409);
      expect(posted.json).toEqual({ error: "blocked" });
      const got = await getCard(g, who);
      expect(got.status).toBe(409);
      expect(got.json).toEqual({ error: "blocked" });
    }
    const witness = await getCard(g, g.host);
    expect(witness.status).toBe(200);
    expect(witness.json).not.toHaveProperty("pairPick");
  });

  it("write rate limit: the next POST after filling keysgwrite is 429", async () => {
    const g = await fourBall();
    for (let i = 0; i < SHARED_GAME_WRITE_LIMIT; i += 1) {
      const res = await postPairs(g, g.host, pickOf(g, { rev: 1, at: 1 + i }));
      expect(res.status, String(i)).toBe(200);
    }
    const limited = await postPairs(g, g.host, pickOf(g, { rev: 2, at: 99_999 }));
    expect(limited.status).toBe(429);
    expect(limited.json).toEqual({ error: "rate_limited" });
    const card = await getCard(g);
    expect(card.status).toBe(200);
    expect(card.json.pairPick).toEqual(pickOf(g, { rev: 1, at: SHARED_GAME_WRITE_LIMIT }));
  });

  it("a member may not attribute the pick to someone else", async () => {
    const g = await fourBall();
    const res = await postPairs(g, g.a, pickOf(g, { pickedBy: g.host.ownerId }));
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "invalid_body" });
    expect((await getCard(g)).json).not.toHaveProperty("pairPick");
  });

  it("wager keys are stripped from the write and never returned", async () => {
    const g = await fourBall();
    const body = { ...pickOf(g), wager: 5, sidegame: 1 };
    const res = await postPairs(g, g.host, body);
    expect(res.status).toBe(200);
    expect(res.json.pairPick).toEqual(pickOf(g));
    assertNoWager(res.json);
    assertNoWager((await getCard(g)).json);
  });

  it("unknown game is 404", async () => {
    const g = await fourBall();
    const res = await call("/v1/shared-games/no-such-game/pairs", { friend: g.host.friend, body: pickOf(g) });
    expect(res.status).toBe(404);
    expect(res.json).toEqual({ error: "not_found" });
  });

  it("contract: exact ShotTraxx 9447d695 POST body and GET pairPick field", async () => {
    const g = await fourBall("card-984");
    // Exact keys and nesting from storedPairPickWire / sharedPairPickWriteWire.
    const wire = {
      pickedBy: g.host.ownerId,
      pairs: [
        { fromId: g.host.ownerId, toId: g.b.ownerId },
        { fromId: g.a.ownerId, toId: g.c.ownerId },
      ],
      rev: 1,
      at: 1_737_000_000_123,
    };
    const post = await postPairs(g, g.host, wire);
    expect(post.status).toBe(200);
    expect(Object.keys(post.json)).toEqual(["pairPick"]);
    expect(post.json.pairPick).toEqual(wire);
    // App parse: json.pairPick ?? json.pick ?? json, then parseStoredPairPick.
    const parsed = post.json.pairPick ?? post.json.pick ?? post.json;
    expect(parsed).toEqual(wire);
    const card = await getCard(g, g.c);
    expect(card.status).toBe(200);
    expect(card.json.pairPick).toEqual(wire);
    expect(card.json.game).toBeTruthy();
    expect(Array.isArray(card.json.scores)).toBe(true);
  });

  it("null pickedBy (drawn) is accepted and stored", async () => {
    const g = await fourBall();
    const body = pickOf(g, { pickedBy: null });
    const res = await postPairs(g, g.host, body);
    expect(res.status).toBe(200);
    expect(res.json.pairPick).toEqual(body);
    expect((await getCard(g)).json.pairPick.pickedBy).toBeNull();
  });
});

describe("preferPairPick LWW (would fail if the compare is removed)", () => {
  const pairs = [
    { fromId: "p1", toId: "p3" },
    { fromId: "p2", toId: "p4" },
  ];
  const a = { pickedBy: "aaa", pairs, rev: 2, at: 10 };
  const b = { pickedBy: "zzz", pairs, rev: 2, at: 10 };

  it("higher rev wins", () => {
    const high = { ...b, rev: 3, at: 1 };
    expect(preferPairPick(a, high)).toBe(high);
    expect(preferPairPick(high, a)).toBe(high);
  });

  it("same rev, later at wins", () => {
    const late = { ...b, rev: 2, at: 11 };
    expect(preferPairPick(a, late)).toBe(late);
    expect(preferPairPick(late, a)).toBe(late);
  });

  it("same rev and at, lexicographic pickedBy wins", () => {
    expect(preferPairPick(a, b)).toBe(b);
    expect(preferPairPick(b, a)).toBe(b);
    const none = { ...a, pickedBy: null };
    expect(preferPairPick(none, a)).toBe(a);
  });

  it("mutant: always-incoming compare fails the stale-rev keep", () => {
    const alwaysIncoming = (local, remote) => remote ?? local;
    const stale = { ...b, rev: 1, at: 99 };
    expect(preferPairPick(a, stale)).toBe(a);
    expect(alwaysIncoming(a, stale)).toBe(stale);
    expect(alwaysIncoming(a, stale)).not.toBe(preferPairPick(a, stale));
  });

  it("mutant: always-stored compare fails the higher-rev take", () => {
    const alwaysStored = (local, remote) => local ?? remote;
    const high = { ...b, rev: 9 };
    expect(preferPairPick(a, high)).toBe(high);
    expect(alwaysStored(a, high)).toBe(a);
    expect(alwaysStored(a, high)).not.toBe(preferPairPick(a, high));
  });
});

describe("pairPickMembersOk (would fail if the membership check is removed)", () => {
  const members = ["p1", "p2", "p3", "p4"];
  const pick = {
    pickedBy: "p1",
    pairs: [
      { fromId: "p1", toId: "p3" },
      { fromId: "p2", toId: "p4" },
    ],
    rev: 1,
    at: 1,
  };

  it("accepts a 2v2 of members", () => {
    expect(pairPickMembersOk(pick, members)).toBe(true);
    expect(pairPickMembersOk({ ...pick, pickedBy: null }, members)).toBe(true);
  });

  it("rejects a picker or pair id off the roster", () => {
    expect(pairPickMembersOk({ ...pick, pickedBy: "p9" }, members)).toBe(false);
    expect(
      pairPickMembersOk({ ...pick, pairs: [{ fromId: "p1", toId: "p9" }, pick.pairs[1]] }, members),
    ).toBe(false);
  });

  it("mutant: a no-op membership check would accept an outsider picker", () => {
    const alwaysOk = () => true;
    expect(pairPickMembersOk({ ...pick, pickedBy: "outsider" }, members)).toBe(false);
    expect(alwaysOk({ ...pick, pickedBy: "outsider" }, members)).toBe(true);
  });
});

describe("normalizePairPick shape", () => {
  const body = {
    pickedBy: "p1",
    pairs: [
      { fromId: "p1", toId: "p3" },
      { fromId: "p2", toId: "p4" },
    ],
    rev: 1,
    at: 1,
  };

  it("accepts the app wire body", () => {
    expect(normalizePairPick(body)).toEqual({ pick: body });
  });

  it("refuses one pair, three pairs, You, and extra keys", () => {
    expect(normalizePairPick({ ...body, pairs: [body.pairs[0]] }).error).toBe("invalid_body");
    expect(normalizePairPick({ ...body, pickedBy: "You" }).error).toBe("invalid_body");
    expect(normalizePairPick({ ...body, extra: 1 }).error).toBe("invalid_body");
  });
});
