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

// Made-up people and course only (not a real course).

describe("one owner's rounds: writes at nearly the same time never overwrite each other", () => {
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

  async function invoke(pathname, { method = "POST", body, friend } = {}) {
    const headers = {};
    if (friend) headers["X-Friend-Key"] = friend;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await entry.fetch(new Request(ORIGIN + pathname, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env, { waitUntil() {} });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : null, headers: response.headers };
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

  const H1 = [[1, 0, 236, 1, 3, 3610000, -9420000, 200, 100], [2, 1, -1, 6]];

  function round(id, extra = {}) {
    return {
      id,
      courseName: "Mock Pines GC",
      playedOn: "2026-12-12",
      gross: 4,
      toPar: 0,
      holes: [{ hole: 1, score: 4, par: 4, putts: 1 }],
      ...extra,
    };
  }

  function shotRound(id) {
    return { ...round(id), holes: [{ hole: 1, score: 4, par: 4, putts: 1, sh: H1 }], shotsV: 1, shotClubs: ["Dr", "Putt"] };
  }

  const share = (who, body) => invoke("/v1/friends/rounds", { method: "PUT", friend: who.key, body: { share: true, round: body } });
  const stored = (who) => {
    const row = kv.get("fr:rounds:" + who.ownerId);
    return row ? JSON.parse(row.value) : [];
  };
  const ids = (who) => stored(who).map((item) => item.id).sort();

  /**
   * Every read of this owner's fr:rounds: value gets the value, then waits until a second read
   * of it arrives (or 60 ms pass) before handing it back. Two writes that are not kept apart
   * therefore both work from the same old list, the way two Workers racing in production do.
   */
  function holdRoundsReads(who) {
    const key = "fr:rounds:" + who.ownerId;
    const read = env.BOARDS.get;
    let waiting = [];
    const seen = { reads: 0, overlaps: 0 };
    env.BOARDS.get = async (name) => {
      if (name !== key) return read(name);
      const value = await read(name);
      seen.reads += 1;
      await new Promise((resolve) => {
        waiting.push(resolve);
        if (waiting.length >= 2) {
          seen.overlaps += 1;
          const all = waiting;
          waiting = [];
          for (const go of all) go();
          return;
        }
        setTimeout(() => {
          waiting = waiting.filter((go) => go !== resolve);
          resolve();
        }, 60);
      });
      return value;
    };
    return seen;
  }

  it("two publishes of different rounds at once: both are kept", async () => {
    const golfer = await mint("race-two");
    // An owner's list as older Workers stored it: one JSON array in the one fr:rounds: value.
    kv.set("fr:rounds:" + golfer.ownerId, { value: JSON.stringify([round("old_one", { playedOn: "2026-11-01" })]) });
    const seen = holdRoundsReads(golfer);
    const [a, b] = await Promise.all([share(golfer, round("front_nine")), share(golfer, round("back_nine"))]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(seen.reads).toBe(2);
    expect(ids(golfer)).toEqual(["back_nine", "front_nine", "old_one"]);
  });

  it("a publish and a past pick for a friend at once: both are kept", async () => {
    const golfer = await mint("race-past");
    const pal = await mint("race-past-pal");
    await befriend(pal, golfer);
    holdRoundsReads(golfer);
    const [published, picked] = await Promise.all([
      share(golfer, round("today")),
      invoke("/v1/friends/past", { method: "PUT", friend: golfer.key, body: { ownerId: pal.ownerId, choice: "10", rounds: [round("last_june", { playedOn: "2026-06-14" })] } }),
    ]);
    expect(published.status).toBe(200);
    expect(picked.status).toBe(200);
    expect(ids(golfer)).toEqual(["last_june", "today"]);
    expect(stored(golfer).find((item) => item.id === "last_june").to).toEqual([pal.ownerId]);
  });

  it("Share shots/stats off while a round publishes: the clear is never undone", async () => {
    const golfer = await mint("race-clear");
    expect((await share(golfer, shotRound("before"))).status).toBe(200);
    holdRoundsReads(golfer);
    const [published, cleared] = await Promise.all([
      share(golfer, round("after")),
      invoke("/v1/friends/rounds/shots/clear", { friend: golfer.key, body: {} }),
    ]);
    expect(published.status).toBe(200);
    expect(cleared.status).toBe(200);
    expect(ids(golfer)).toEqual(["after", "before"]);
    const before = stored(golfer).find((item) => item.id === "before");
    expect(before.shotsOff).toBe(true);
    expect(before.holes[0].sh).toBeUndefined();
  });

  it("remove while a round publishes: the removed friend's past pick does not come back", async () => {
    const golfer = await mint("race-remove");
    const pal = await mint("race-remove-pal");
    await befriend(pal, golfer);
    const picked = await invoke("/v1/friends/past", { method: "PUT", friend: golfer.key, body: { ownerId: pal.ownerId, choice: "10", rounds: [round("for_pal", { playedOn: "2026-05-02" })] } });
    expect(picked.status).toBe(200);
    holdRoundsReads(golfer);
    const [published, removed] = await Promise.all([
      share(golfer, round("new_one")),
      invoke("/v1/friends/remove", { friend: golfer.key, body: { ownerId: pal.ownerId } }),
    ]);
    expect(published.status).toBe(200);
    expect(removed.status).toBe(200);
    expect(ids(golfer)).toEqual(["new_one"]);
  });

  it("a delete while another round publishes: the deleted round stays deleted", async () => {
    const golfer = await mint("race-delete");
    expect((await share(golfer, round("drop_me"))).status).toBe(200);
    holdRoundsReads(golfer);
    const [published, deleted] = await Promise.all([
      share(golfer, round("keep_me")),
      invoke("/v1/friends/rounds/delete", { friend: golfer.key, body: { ids: ["drop_me"] } }),
    ]);
    expect(published.status).toBe(200);
    expect(deleted.status).toBe(200);
    expect(ids(golfer)).toEqual(["keep_me"]);
  });

  it("a lease left by a writer that died is waited out, then the publish goes through", async () => {
    const golfer = await mint("race-dead");
    const stub = env.FRIEND_GUESSES.get(env.FRIEND_GUESSES.idFromName("rlock:" + golfer.ownerId));
    const lease = (op) => stub.fetch("https://friend-guess.internal/rounds-lease", { method: "POST", body: JSON.stringify(op) }).then((r) => r.json());
    expect(await lease({ op: "lease", token: "00000000-0000-4000-8000-000000000001", ms: 150 })).toEqual({ ok: true });
    const started = Date.now();
    const res = await share(golfer, round("after_wait"));
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(ids(golfer)).toEqual(["after_wait"]);
  });

  it("the lease is free right after every kind of write to the owner's rounds", async () => {
    const golfer = await mint("lease-free");
    const pal = await mint("lease-free-pal");
    await befriend(pal, golfer);
    const stub = env.FRIEND_GUESSES.get(env.FRIEND_GUESSES.idFromName("rlock:" + golfer.ownerId));
    const probe = "00000000-0000-4000-8000-00000000f4ee";
    const leaseFree = async () => {
      const got = await stub.fetch("https://friend-guess.internal/rounds-lease", { method: "POST", body: JSON.stringify({ op: "lease", token: probe, ms: 1000 }) }).then((r) => r.json());
      if (got.ok === true) await stub.fetch("https://friend-guess.internal/rounds-lease", { method: "POST", body: JSON.stringify({ op: "release", token: probe }) });
      return got.ok === true;
    };
    const writes = [
      ["publish", () => share(golfer, shotRound("w1"))],
      ["delete", () => invoke("/v1/friends/rounds/delete", { friend: golfer.key, body: { ids: ["w1"] } })],
      ["past pick", () => invoke("/v1/friends/past", { method: "PUT", friend: golfer.key, body: { ownerId: pal.ownerId, choice: "10", rounds: [round("p1", { playedOn: "2026-05-02" })] } })],
      ["shots clear", () => invoke("/v1/friends/rounds/shots/clear", { friend: golfer.key, body: {} })],
      ["publish at the cap (evicts)", async () => {
        const planted = Array.from({ length: 100 }, (_, index) => round("c" + index));
        kv.set("fr:rounds:" + golfer.ownerId, { value: JSON.stringify(planted) });
        return share(golfer, round("c100"));
      }],
      ["remove", () => invoke("/v1/friends/remove", { friend: golfer.key, body: { ownerId: pal.ownerId } })],
      ["unshare all", () => invoke("/v1/friends/rounds", { method: "PUT", friend: golfer.key, body: { share: false, round: null } })],
    ];
    for (const [name, run] of writes) {
      const res = await run();
      expect(res.status, name).toBe(200);
      expect(await leaseFree(), name + ": lease free afterward").toBe(true);
    }
    // And an immediate second write is not held up by a lease the first one kept.
    const started = Date.now();
    expect((await share(golfer, round("again"))).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("at the cap, eviction drops only the oldest shared round and leaves the other rounds' shots intact", async () => {
    const golfer = await mint("evict-shots");
    const planted = Array.from({ length: 100 }, (_, index) => ({
      ...shotRound("s" + index),
      playedOn: index === 12 ? "2025-03-01" : "2026-12-12",
    }));
    kv.set("fr:rounds:" + golfer.ownerId, { value: JSON.stringify(planted) });
    const res = await share(golfer, shotRound("s100"));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, id: "s100", evicted: ["s12"] });
    const rows = stored(golfer);
    expect(rows).toHaveLength(100);
    expect(rows.some((item) => item.id === "s12")).toBe(false);
    for (const item of rows) {
      expect(item.shotsV, item.id).toBe(1);
      expect(item.shotClubs, item.id).toEqual(["Dr", "Putt"]);
      expect(item.holes[0].sh, item.id).toEqual(H1);
    }
  });

  it("the lease object: one holder at a time, expiry, and only the holder frees it", async () => {
    const stub = env.FRIEND_GUESSES.get(env.FRIEND_GUESSES.idFromName("rlock:" + "A".repeat(22)));
    const lease = (op) => stub.fetch("https://friend-guess.internal/rounds-lease", { method: "POST", body: JSON.stringify(op) }).then((r) => r.json());
    const first = "00000000-0000-4000-8000-00000000000a";
    const second = "00000000-0000-4000-8000-00000000000b";
    expect(await lease({ op: "lease", token: first, ms: 1000, now: 5000 })).toEqual({ ok: true });
    expect(await lease({ op: "lease", token: second, ms: 1000, now: 5400 })).toEqual({ ok: false, waitMs: 600 });
    expect(await lease({ op: "lease", token: first, ms: 1000, now: 5500 })).toEqual({ ok: true });
    await lease({ op: "release", token: second });
    expect(await lease({ op: "lease", token: second, ms: 1000, now: 6000 })).toEqual({ ok: false, waitMs: 500 });
    expect(await lease({ op: "lease", token: second, ms: 1000, now: 6500 })).toEqual({ ok: true });
    // The first writer's late release must not free the lease the second one now holds.
    await lease({ op: "release", token: first });
    expect(await lease({ op: "lease", token: first, ms: 1000, now: 6600 })).toEqual({ ok: false, waitMs: 900 });
    await lease({ op: "release", token: second });
    expect(await lease({ op: "lease", token: first, ms: 1000, now: 6700 })).toEqual({ ok: true });
    // A lease object takes only lease calls, and a guess-limit object takes no lease calls.
    expect(await lease({ op: "attempt", now: 1 })).toEqual({ error: "invalid_body" });
    expect(await lease({ op: "lease", token: "not-a-token", ms: 1000 })).toEqual({ error: "invalid_body" });
    const guess = env.FRIEND_GUESSES.get(env.FRIEND_GUESSES.idFromName("ippub:abc"));
    const refused = await guess.fetch("https://friend-guess.internal/rounds-lease", { method: "POST", body: JSON.stringify({ op: "lease", token: first, ms: 1000 }) });
    expect(await refused.json()).toEqual({ error: "invalid_body" });
  });
});
