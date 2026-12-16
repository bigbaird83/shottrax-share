import { beforeEach, describe, expect, it } from "vitest";
import live from "./live-shottrax-share.js";
import entry from "./entry.js";

const ORIGIN = "https://shottrax-share.example";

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
      async put(key, value, opts) {
        kv.set(key, { value, opts });
      },
      async delete(key) {
        kv.delete(key);
      },
      async list({ prefix } = {}) {
        const keys = [...kv.keys()].filter((key) => !prefix || key.startsWith(prefix)).sort();
        return { keys: keys.map((name) => ({ name })), list_complete: true };
      },
    },
  };
});

// Same paths as the fr: reservation tests, for the league keys lg:code:<CODE> and lg:claim:<ownerId>.
const paths = [
  "/lg:code:AB3K7NP2",
  "/lg:claim:k3mR9xQ2nB8wL4pT6vYs1A",
  "/lg%3Acode:AB3K7NP2",
  "/lg%3acode:AB3K7NP2",
  "/lg%3Aclaim:k3mR9xQ2nB8wL4pT6vYs1A",
  "/lg%3aclaim:k3mR9xQ2nB8wL4pT6vYs1A",
];

async function expectReserved(fetchImpl, label) {
  const counts = { get: 0, put: 0, delete: 0, list: 0 };
  const boards = env.BOARDS;
  env.BOARDS = {
    async get(key) {
      counts.get += 1;
      return boards.get(key);
    },
    async put(key, value, options) {
      counts.put += 1;
      return boards.put(key, value, options);
    },
    async delete(key) {
      counts.delete += 1;
      return boards.delete(key);
    },
    async list(options) {
      counts.list += 1;
      return boards.list(options);
    },
  };
  try {
    const proof = await fetchImpl(new Request(`${ORIGIN}/board2345`, {
      method: "PUT",
      body: "{\"ok\":true}",
    }), env, { waitUntil() {} });
    expect(proof.status, label).toBe(200);
    expect(counts.put, label).toBe(1);
    const read = await fetchImpl(new Request(`${ORIGIN}/board2345`), env, { waitUntil() {} });
    expect(read.status, label).toBe(200);
    expect(await read.text()).toBe("{\"ok\":true}");
    expect(counts.get, label).toBeGreaterThan(0);
    counts.get = 0;
    counts.put = 0;
    counts.delete = 0;
    counts.list = 0;
    kv.set("lg:code:AB3K7NP2", { value: "league-keep" });
    kv.set("lg:claim:k3mR9xQ2nB8wL4pT6vYs1A", { value: "claim-keep" });
    for (const path of paths) {
      for (const method of ["GET", "PUT", "DELETE"]) {
        const response = await fetchImpl(new Request(`${ORIGIN}${path}`, {
          method,
          body: method === "PUT" ? "{\"forged\":true}" : undefined,
        }), env, { waitUntil() {} });
        expect(response.status, `${label} ${method} ${path}`).toBe(400);
        expect(await response.text(), `${label} ${method} ${path}`).toBe("bad key");
      }
    }
    expect(counts, label).toEqual({ get: 0, put: 0, delete: 0, list: 0 });
    expect(kv.get("lg:code:AB3K7NP2")).toEqual({ value: "league-keep" });
    expect(kv.get("lg:claim:k3mR9xQ2nB8wL4pT6vYs1A")).toEqual({ value: "claim-keep" });
    expect(kv.get("board2345").value).toBe("{\"ok\":true}");
  } finally {
    env.BOARDS = boards;
  }
}

describe("lg: board reservation", () => {
  it("live-shottrax-share reserves lg: for raw and percent-encoded paths", async () => {
    await expectReserved(live.fetch.bind(live), "live");
  });

  it("deployed entry reserves lg: for raw and percent-encoded paths", async () => {
    await expectReserved(entry.fetch.bind(entry), "entry");
  });
});
