import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import entry from "./entry.js";
import {
  readGcaSource,
  resetGcaReplacementCachesForTests,
} from "./gca-replacement.js";
import { buildPipeline, fixSwappedUsLatLng, normalizeCountry } from "./scripts/build-gca-course-index.mjs";

function makeKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async getWithMetadata(key) {
      if (!store.has(key)) return { value: null, metadata: null };
      const val = store.get(key);
      if (val && typeof val === "object" && "value" in val) return val;
      return { value: val, metadata: null };
    },
    async put(key, value, opts) {
      store.set(key, opts?.metadata ? { value, metadata: opts.metadata } : value);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

// Include 25 WY courses to kill state-cap 200 -> 20 mutant, and a 25 km course from Cabot to kill default radius 40mi -> 10km mutant
const WY_ROWS = Array.from({ length: 25 }, (_, i) => [
  `gapi:wy-${i + 1}`,
  `Wyoming Course ${String(i + 1).padStart(2, "0")}`,
  "",
  "Cheyenne",
  "WY",
  "US",
  "82001",
  41.14 + i * 0.001,
  -104.82,
]);

const SAMPLE_INDEX = {
  v: 1,
  builtAt: "2026-12-19T15:00:00Z",
  rows: [
    ["14109", "El Dorado Country Club", "", "El Dorado", "AR", "US", "71730", 33.24099, -92.6605],
    ["local:greystone-cabot-ar", "Greystone Country Club", "", "Cabot", "AR", "US", "72023", 35.021, -92.061],
    ["local:cypress-creek-cabot-ar", "Cypress Creek Golf Club", "", "Cabot", "AR", "US", "72023", 35.02771, -92.03164],
    // ~25 km SW of Cabot (35.021, -92.061) -> inside 40 mi default radius, outside 10 km!
    ["local:north-hills-sherwood-ar", "The Greens at North Hills", "", "Sherwood", "AR", "US", "72120", 34.82193, -92.23133],
    ["local:opengolf:uuid-mag", "Magnolia Country Club", "", "Magnolia", "AR", "US", "", 33.267, -93.239],
    ["gapi:99001", "Firewheel Golf Park: Champion", "Firewheel Golf Park", "Garland", "TX", "US", "75044", 32.9769, -96.6348],
    ["gapi:99002", "Far Away Pines", "", "Austin", "TX", "", "78701", 30.2672, -97.7431],
    ...WY_ROWS,
  ],
};

const SAMPLE_IDMAP = {
  v: 1,
  builtAt: "2026-12-19T15:00:00Z",
  byGcaId: {
    "14109": {
      golfapiId: "012141520625994334160",
      hasCoords: false,
      openGolfUuid: "uuid-eldorado",
      localId: "local:opengolf:uuid-eldorado",
      name: "El Dorado Country Club",
    },
    "14229": {
      golfapiId: "012141520625599767534",
      hasCoords: true,
      localId: "local:cypress-creek-cabot-ar",
      name: "Cypress Creek Country Club",
    },
    "14137": {
      localId: "local:greystone-cabot-ar",
      openGolfUuid: "uuid-greystone",
      name: "Greystone Country Club",
    },
    "15695": {
      golfapiId: "012141521098141287178",
      hasCoords: true,
      name: "Highlands Course",
    },
  },
  byLocalId: {
    "local:cypress-creek-cabot-ar": {
      golfapiId: "012141520625599767534",
      hasCoords: true,
      name: "Cypress Creek Golf Club",
      city: "Cabot",
      state: "AR",
      lat: 35.02771,
      lng: -92.03164,
      holes: 18,
    },
    "local:greystone-cabot-ar": {
      openGolfUuid: "uuid-greystone",
      name: "Greystone Country Club",
      city: "Cabot",
      state: "AR",
      lat: 35.021,
      lng: -92.061,
      holes: 18,
    },
  },
};

const SAMPLE_OSM_GREENS = {
  v: 1,
  builtAt: "2026-12-19T15:00:00Z",
  byUuid: {
    "uuid-eldorado": [
      { hole: 1, par: 4, lat: 33.2412, lng: -92.6601 },
      { hole: 2, par: 4, lat: 33.2421, lng: -92.6592 },
    ],
    "uuid-greystone": [
      { hole: 1, par: 4, lat: 35.0211, lng: -92.0611 },
      { hole: 2, par: 3, lat: 35.0215, lng: -92.0615 },
      { hole: 3, par: 4, lat: 35.0219, lng: -92.0619 },
      { hole: 4, par: 4, lat: 35.0223, lng: -92.0623 },
      { hole: 5, par: 5, lat: 35.0227, lng: -92.0627 },
      { hole: 6, par: 3, lat: 35.0231, lng: -92.0631 },
      { hole: 7, par: 4, lat: 35.0235, lng: -92.0635 },
      { hole: 8, par: 4, lat: 35.0239, lng: -92.0639 },
      { hole: 9, par: 5, lat: 35.0243, lng: -92.0643 },
      { hole: 10, par: 4, lat: 35.0247, lng: -92.0647 },
      { hole: 11, par: 4, lat: 35.0251, lng: -92.0651 },
      { hole: 12, par: 3, lat: 35.0255, lng: -92.0655 },
      { hole: 13, par: 4, lat: 35.0259, lng: -92.0659 },
      { hole: 14, par: 5, lat: 35.0263, lng: -92.0663 },
      { hole: 15, par: 4, lat: 35.0267, lng: -92.0667 },
      { hole: 16, par: 3, lat: 35.0271, lng: -92.0671 },
      { hole: 17, par: 4, lat: 35.0275, lng: -92.0675 },
      { hole: 18, par: 5, lat: 35.0279, lng: -92.0679 },
    ],
  },
};

const CYPRESS_CREEK_GOLFAPI = {
  courseID: "012141520625599767534",
  clubName: "Cypress Creek Golf Club",
  courseName: "Cypress Creek",
  address: "100 Cypress Ln, Cabot, AR 72023",
  postalCode: "72023",
  city: "Cabot",
  state: "AR",
  country: "USA",
  latitude: "35.027715",
  longitude: "-92.031642",
  numHoles: 18,
  parsMen: [4, 4, 5, 3, 4, 4, 5, 4, 3, 4, 5, 4, 3, 4, 4, 3, 4, 5],
  indexesMen: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
  indexesWomen: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  tees: [
    {
      teeName: "Blue",
      courseRatingMen: 72.1,
      slopeMen: 130,
      courseRatingWomen: 0,
      slopeWomen: 0,
      length1: 400, length2: 380, length3: 520, length4: 180, length5: 410, length6: 390,
      length7: 540, length8: 370, length9: 165, length10: 405, length11: 515, length12: 395,
      length13: 175, length14: 420, length15: 385, length16: 160, length17: 415, length18: 530,
    },
  ],
};

const CYPRESS_CREEK_COORDS = {
  courseID: "012141520625599767534",
  coordinates: [
    { poi: 1, location: 1, hole: 1, latitude: 35.0281, longitude: -92.0311 },
    { poi: 1, location: 2, hole: 1, latitude: 35.0282, longitude: -92.0312 },
    { poi: 1, location: 3, hole: 1, latitude: 35.0283, longitude: -92.0313 },
    // Hole 2 has front only, no center (location 2) -> must NOT invent a center!
    { poi: 1, location: 1, hole: 2, latitude: 35.0291, longitude: -92.0321 },
    // Tee POI (poi: 11) -> must be ignored for green-centers
    { poi: 11, location: 2, hole: 1, latitude: 35.025, longitude: -92.03 },
  ],
};

function makeEnv(overrides = {}) {
  const boards = makeKv({
    "gca:index:v1:all": JSON.stringify(SAMPLE_INDEX),
    "gca:idmap:v1": JSON.stringify(SAMPLE_IDMAP),
    "gca:osm-greens:v1": JSON.stringify(SAMPLE_OSM_GREENS),
  });
  const golfapiKv = makeKv({
    "golfapi:permanent:course:012141520625599767534": JSON.stringify({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(CYPRESS_CREEK_GOLFAPI),
    }),
    "golfapi:permanent:coordinates:012141520625599767534": JSON.stringify({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(CYPRESS_CREEK_COORDS),
    }),
    "golfapi:permanent:course:012141521098141287178": JSON.stringify({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...CYPRESS_CREEK_GOLFAPI,
        courseID: "012141521098141287178",
        clubName: "Sevierville Golf Club",
        courseName: "Highlands Course",
        city: "Sevierville",
        state: "TN",
      }),
    }),
    "golfapi:permanent:coordinates:012141521098141287178": JSON.stringify({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(CYPRESS_CREEK_COORDS),
    }),
    "golfapi:permanent:course:012141520625994334160": JSON.stringify({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...CYPRESS_CREEK_GOLFAPI,
        courseID: "012141520625994334160",
        clubName: "El Dorado Country Club",
        courseName: "El Dorado Country Club",
        city: "El Dorado",
        postalCode: "71730",
        latitude: "33.24099",
        longitude: "-92.6605",
      }),
    }),
  });
  return {
    BOARDS: boards,
    GOLFAPI_KV: golfapiKv,
    GCA_SOURCE: "own",
    ...overrides,
  };
}

describe("GCA replacement Worker", () => {
  beforeEach(() => {
    resetGcaReplacementCachesForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("readGcaSource defaults to gca and recognizes shadow/own", () => {
    expect(readGcaSource(undefined)).toBe("gca");
    expect(readGcaSource({})).toBe("gca");
    expect(readGcaSource({ GCA_SOURCE: "invalid" })).toBe("gca");
    expect(readGcaSource({ GCA_SOURCE: "SHADOW" })).toBe("shadow");
    expect(readGcaSource({ GCA_SOURCE: " own " })).toBe("own");
  });

  it("serves name, GC/CC abbrev, state (>20 rows), ZIP, and empty search without hardcoding US on empty country", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("GCA_SOURCE=own must never call upstream fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const env = makeEnv();

    // Name & GC abbreviation search
    const rName = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=El+Dorado+GC"), env, { waitUntil() {} });
    expect(rName.status).toBe(200);
    const jName = await rName.json();
    expect(jName.data).toHaveLength(1);
    expect(jName.data[0]).toMatchObject({
      id: 14109,
      name: "El Dorado Country Club",
      city: "El Dorado",
      state: "Arkansas",
      country: "US",
    });

    // Empty country stays null (not hardcoded "US")
    const rTx = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=Texas"), env, { waitUntil() {} });
    const jTx = await rTx.json();
    const farAway = jTx.data.find((r) => r.id === "gapi:99002");
    expect(farAway.country).toBeNull();

    // State query returns >20 rows (kills state cap 200 -> 20 mutant)
    const rWy = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=WY"), env, { waitUntil() {} });
    const jWy = await rWy.json();
    expect(jWy.data).toHaveLength(25);

    // ZIP search (exact + ZIP+4 + 3-digit SCF)
    const rZip = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=72023-1234"), env, { waitUntil() {} });
    const jZip = await rZip.json();
    expect(jZip.data.map((r) => r.id)).toEqual(["local:cypress-creek-cabot-ar", "local:greystone-cabot-ar"]);

    // Empty query
    const rEmpty = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q="), env, { waitUntil() {} });
    expect(rEmpty.status).toBe(200);
    expect(await rEmpty.json()).toEqual({ data: [] });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("single-word town boost never lifts town prefix matches above an exact-name course in another city", async () => {
    const rows = [
      // Exact raw-name course (1050) located in another city.
      ["gapi:exact-newport", "Newport", "Newport Golf Course", "Crosby", "TX", "US", "", 29.9, -94.06],
      // Exact normalized-name courses (1020) located in the queried town.
      ["local:opengolf:uuid-newport-cc-1", "Newport Country Club", "Newport Country Club", "Newport", "RI", "US", "", 41.49, -71.31],
      ["local:opengolf:uuid-newport-gc", "Newport Golf Club", "Newport Golf Club", "Newport", "RI", "US", "", 41.48, -71.3],
      // Prefix matches (860) located in the queried town.
      ["local:opengolf:uuid-newport-no1", "Newport Resort Country Club No 1", "", "Newport", "RI", "US", "", 41.47, -71.3],
      ["local:opengolf:uuid-newport-no2", "Newport Resort Country Club No 2", "", "Newport", "RI", "US", "", 41.46, -71.3],
    ];
    const boards = makeKv({
      "gca:index:v1:all": JSON.stringify({ v: 1, builtAt: "2026-12-19T15:00:00Z", rows }),
      "gca:idmap:v1": JSON.stringify(SAMPLE_IDMAP),
      "gca:osm-greens:v1": JSON.stringify(SAMPLE_OSM_GREENS),
    });
    const env = makeEnv({ BOARDS: boards });
    const res = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=Newport"), env, { waitUntil() {} });
    expect(res.status).toBe(200);
    const ids = (await res.json()).data.map((r) => r.id);
    expect(ids[0]).toBe("gapi:exact-newport");
    // Town prefix matches still rank ahead of nothing above the exact-name tier, and stay in the list.
    expect(ids).toContain("local:opengolf:uuid-newport-no2");
    expect(ids.indexOf("local:opengolf:uuid-newport-cc-1")).toBeGreaterThan(0);
  });

  it("rural ZIP search uses gca:zcta:v1 centroid when no index row carries that postal code", async () => {
    // Packed gca:zcta:v1 records (12 bytes LE each: uint32 zip, int32 lat*1e6, int32 lng*1e6), sorted by zip.
    const packZcta = (recs) => {
      const buf = Buffer.alloc(recs.length * 12);
      [...recs].sort((a, b) => a[0] - b[0]).forEach(([zip, lat, lng], i) => {
        buf.writeUInt32LE(zip, i * 12);
        buf.writeInt32LE(Math.round(lat * 1e6), i * 12 + 4);
        buf.writeInt32LE(Math.round(lng * 1e6), i * 12 + 8);
      });
      return buf.toString("base64");
    };
    const zcta = packZcta([
      [71929, 34.303737, -93.159556], // Bismarck, AR (rural)
      [2138, 42.379637, -71.135152], // Cambridge, MA
    ]);
    // OpenGolf-style rows: no postal codes at all, so only the ZCTA centroid can locate these ZIPs.
    const rows = [
      ["local:opengolf:uuid-bismarck-a", "Bismarck Golf Club", "", "Bismarck", "AR", "US", "", 34.31, -93.17],
      ["local:opengolf:uuid-bismarck-b", "Lake Degray Golf Course", "", "Arkadelphia", "AR", "US", "", 34.25, -93.1],
      ["local:opengolf:uuid-cambridge", "Cambridge Area Course", "", "Cambridge", "MA", "US", "", 42.38, -71.12],
      // Same 3-digit SCF as 71929 but ~150 km away: must not surface through the SCF fallback.
      ["local:opengolf:uuid-far-719", "Far Away SCF 719 Course", "", "Somewhere", "AR", "US", "71901", 35.6, -93.2],
      // > 40 mi from 02138.
      ["local:opengolf:uuid-far-ma", "Far Away Massachusetts Course", "", "Springfield", "MA", "US", "", 42.1, -72.59],
    ];
    const boards = makeKv({
      "gca:index:v1:all": JSON.stringify({ v: 1, builtAt: "2026-12-19T15:00:00Z", rows }),
      "gca:idmap:v1": JSON.stringify(SAMPLE_IDMAP),
      "gca:osm-greens:v1": JSON.stringify(SAMPLE_OSM_GREENS),
      "gca:zcta:v1": JSON.stringify({ v: 1, builtAt: "2026-12-19T15:00:00Z", records: 2, packedBytes: 24, b64: zcta }),
    });
    const env = makeEnv({ BOARDS: boards });
    const ids = async (q) => {
      const res = await entry.fetch(new Request(`https://shottrax-share.example/gca/v1/courses?q=${q}`), env, { waitUntil() {} });
      expect(res.status).toBe(200);
      return (await res.json()).data.map((r) => r.id);
    };

    const rural = await ids("71929");
    expect(rural).toEqual(["local:opengolf:uuid-bismarck-a", "local:opengolf:uuid-bismarck-b"]);

    const urban = await ids("02138");
    expect(urban).toEqual(["local:opengolf:uuid-cambridge"]);
  });

  it("does not cache empty search index if own flips before KV upload", async () => {
    const emptyBoards = makeKv({});
    const env = makeEnv({ BOARDS: emptyBoards });
    const r1 = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=El+Dorado"), env, { waitUntil() {} });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("Cache-Control")).toBe("no-store");
    expect(await r1.json()).toEqual({ data: [] });

    // Now KV blob lands -> next request immediately succeeds without waiting 10m!
    await emptyBoards.put("gca:index:v1:all", JSON.stringify(SAMPLE_INDEX));
    const r2 = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=El+Dorado"), env, { waitUntil() {} });
    const j2 = await r2.json();
    expect(j2.data).toHaveLength(1);
    expect(j2.data[0].id).toBe(14109);
  });

  it("serves nearby courses sorted by distance_meters and honors 40-mile default radius", async () => {
    const env = makeEnv();
    // Explicit 20 km radius excludes Sherwood (~27 km)
    const res20 = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses?lat=35.021&lng=-92.061&radius=20"),
      env,
      { waitUntil() {} },
    );
    expect(res20.status).toBe(200);
    const body20 = await res20.json();
    expect(body20.data.map((r) => r.id)).toEqual([
      "local:greystone-cabot-ar",
      "local:cypress-creek-cabot-ar",
    ]);
    expect(body20.data[0].distance_meters).toBe(0);

    // Default radius (no radius param = 40 mi / ~64.37 km) MUST include Sherwood at ~27 km (kills 40mi -> 10km mutant)
    const resDefault = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses?lat=35.021&lng=-92.061"),
      env,
      { waitUntil() {} },
    );
    const bodyDefault = await resDefault.json();
    expect(bodyDefault.data.map((r) => r.id)).toEqual([
      "local:greystone-cabot-ar",
      "local:cypress-creek-cabot-ar",
      "local:north-hills-sherwood-ar",
    ]);
  });

  it("resolves bundled local:<slug> courses (golfapi-backed and OSM-fallback) and 15695 full tees+greens", async () => {
    const env = makeEnv();
    // Bundled local:<slug> backed by golfapi KV
    const rBundled = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/local:cypress-creek-cabot-ar"),
      env,
      { waitUntil() {} },
    );
    expect(rBundled.status).toBe(200);
    const jBundled = await rBundled.json();
    expect(jBundled.data.id).toBe("local:cypress-creek-cabot-ar");
    expect(jBundled.data.scorecard.teeboxes).toHaveLength(1);
    expect(jBundled.data.green_centers_available).toBe(true);

    // Bundled local:<slug> green centers
    const rBundledGreens = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/local:cypress-creek-cabot-ar/green-centers"),
      env,
      { waitUntil() {} },
    );
    expect(rBundledGreens.status).toBe(200);
    expect((await rBundledGreens.json()).data).toHaveLength(1);

    // Bundled local:<slug> OSM fallback (Greystone)
    const rOsmLocal = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/local:greystone-cabot-ar"),
      env,
      { waitUntil() {} },
    );
    expect(rOsmLocal.status).toBe(200);
    const jOsmLocal = await rOsmLocal.json();
    expect(jOsmLocal.data.name).toBe("Greystone Country Club");
    expect(jOsmLocal.data.green_centers_available).toBe(true);

    // 15695 Sevierville Highlands resolves full tees + greens via golfapi KV
    const r15695 = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/15695"),
      env,
      { waitUntil() {} },
    );
    expect(r15695.status).toBe(200);
    const j15695 = await r15695.json();
    expect(j15695.data.scorecard.teeboxes).toHaveLength(1);
    expect(j15695.data.green_centers_available).toBe(true);
  });

  it("translates stored golfapi course detail, omits zero women fields, and applies gca-corrections.js (14229)", async () => {
    const env = makeEnv();
    const res = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/14229"),
      env,
      { waitUntil() {} },
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.id).toBe(14229);
    const blue = json.data.scorecard.teeboxes[0];
    expect(blue.rating).toBe(72.1);
    expect(blue.slope).toBe(130);
    expect(blue.rating_women).toBeUndefined();
    expect(blue.slope_women).toBeUndefined();
    expect(blue.total_yards).toBe(6755);
    expect(blue.holes[0].handicap).toBe(11);
    expect(blue.holes[1].handicap).toBe(9);
    expect(blue.holes[2].handicap).toBe(1);
    expect(json.data.scorecard.corrections?.mode).toBe("override");
  });

  it("resolves Worker-owned gapi:{id} detail and OSM-only fallback detail (14137) + 404 on unknown id", async () => {
    const env = makeEnv();
    const gapiRes = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/gapi:012141520625599767534"),
      env,
      { waitUntil() {} },
    );
    expect(gapiRes.status).toBe(200);
    const gapiJson = await gapiRes.json();
    expect(gapiJson.data.id).toBe("gapi:012141520625599767534");

    const osmRes = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/14137"),
      env,
      { waitUntil() {} },
    );
    expect(osmRes.status).toBe(200);
    const osmJson = await osmRes.json();
    expect(osmJson.data.scorecard.teeboxes[0].holes[0].handicap).toBe(13);

    const missing = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/999999"),
      env,
      { waitUntil() {} },
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Cache-Control")).toBe("public, max-age=300");
  });

  it("translates green-centers from stored golfapi (never inventing missing center) and falls back to OSM greens", async () => {
    const env = makeEnv();
    const res = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/14229/green-centers"),
      env,
      { waitUntil() {} },
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual([
      {
        hole: 1,
        lat: 35.0282,
        lng: -92.0312,
        front: { lat: 35.0281, lng: -92.0311 },
        back: { lat: 35.0283, lng: -92.0313 },
      },
    ]);

    const osmRes = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/14109/green-centers"),
      env,
      { waitUntil() {} },
    );
    expect(osmRes.status).toBe(200);
    expect((await osmRes.json()).data).toEqual([
      { hole: 1, lat: 33.2412, lng: -92.6601 },
      { hole: 2, lat: 33.2421, lng: -92.6592 },
    ]);
  });

  it("kill switch GCA_SOURCE=gca requires GOLF_COURSES_API_KEY and routes to upstream GCA", async () => {
    const noKeyEnv = makeEnv({ GCA_SOURCE: "gca" });
    const r503 = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses?q=El+Dorado"),
      noKeyEnv,
      { waitUntil() {} },
    );
    expect(r503.status).toBe(503);

    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 14109, name: "Live GCA El Dorado" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const liveEnv = makeEnv({ GCA_SOURCE: "gca", GOLF_COURSES_API_KEY: "test-gca-key" });
    const r200 = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses?q=El+Dorado"),
      liveEnv,
      { waitUntil() {} },
    );
    expect(r200.status).toBe(200);
    expect((await r200.json()).data[0].name).toBe("Live GCA El Dorado");
  });

  it("GCA_SOURCE=shadow returns live GCA response (distinct ID) unchanged and logs structured diff via waitUntil", async () => {
    // Use distinct ID 88888 on live GCA vs 14109 in replacement to kill shadow-returns-own mutant!
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 88888, name: "Live GCA Distinct Course" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const pending = [];
    const env = makeEnv({ GCA_SOURCE: "shadow", GOLF_COURSES_API_KEY: "test-gca-key" });
    const res = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses?q=El+Dorado"),
      env,
      { waitUntil(p) { pending.push(p); } },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].id).toBe(88888);
    expect(body.data[0].name).toBe("Live GCA Distinct Course");
    await Promise.all(pending);

    const shadowCall = logSpy.mock.calls.find((c) => c[0] === "[gca-shadow]");
    expect(shadowCall).toBeTruthy();
    const diff = JSON.parse(shadowCall[1]);
    expect(diff).toMatchObject({
      route: "search",
      gcaStatus: 200,
      ownStatus: 200,
      gcaCount: 1,
      ownCount: 1,
    });
  });

  it("GCA_SOURCE=shadow diff still reads the live GCA body after the runtime consumed the returned response", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 88888, name: "Live GCA Distinct Course" },
            { id: 88889, name: "Live GCA Second Course" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const pending = [];
    const env = makeEnv({ GCA_SOURCE: "shadow", GOLF_COURSES_API_KEY: "test-gca-key" });
    // Hold the replacement's KV reads so the shadow job cannot reach the diff until released,
    // like production where the replacement reads KV after the response has been sent.
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const realGet = env.BOARDS.get.bind(env.BOARDS);
    let returned = false;
    env.BOARDS.get = async (key) => { if (returned) await gate; return realGet(key); };

    const res = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses?q=El+Dorado"),
      env,
      { waitUntil(p) { pending.push(p); } },
    );
    returned = true;
    expect(res.status).toBe(200);
    // Cloudflare consumes the returned response body before waitUntil work completes.
    const body = await res.json();
    expect(body.data[0].id).toBe(88888);
    expect(res.bodyUsed).toBe(true);

    release();
    await Promise.all(pending);

    const shadowCall = logSpy.mock.calls.find((c) => c[0] === "[gca-shadow]");
    expect(shadowCall).toBeTruthy();
    const diff = JSON.parse(shadowCall[1]);
    expect(diff.diffError).toBeUndefined();
    expect(diff.diffErrorMsg).toBeUndefined();
    expect(diff).toMatchObject({ route: "search", gcaStatus: 200, ownStatus: 200, gcaCount: 2 });
    expect(typeof diff.ownCount).toBe("number");
    expect(typeof diff.top5Overlap).toBe("number");
  });

  it("fixes swapped NJ lat/lon, avoids hardcoding US on empty country, and enforces pipeline guards", () => {
    expect(fixSwappedUsLatLng(-74.593885, 40.279837, "US")).toEqual({ lat: 40.279837, lng: -74.593885, swapped: true });
    expect(normalizeCountry("")).toBe("");
    expect(normalizeCountry("USA")).toBe("US");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gca-pipe-"));
    try {
      const ogPath = path.join(dir, "catalog.json");
      const bundledPath = path.join(dir, "bundled.json");
      const gMetaPath = path.join(dir, "gmeta.json");
      const gKeysPath = path.join(dir, "gkeys.json");
      const gcaPath = path.join(dir, "gca.json");
      const outDir = path.join(dir, "out");

      fs.writeFileSync(ogPath, JSON.stringify({
        c: [
          ["uuid-wf-west", "Winged Foot Golf Club West", "Mamaroneck", "NY", 40.958, -73.753, 18],
          ["uuid-eld-cc", "El Dorado Golf & Country Club", "El Dorado", "AR", 33.241, -92.6605, 18],
          ["uuid-sheridan-9", "Sheridan Golf & Country Club", "Sheridan", "AR", 34.306, -92.401, 9],
          // Duplicate OpenGolf pair within 1.5 km -> must dedupe to 1 row
          ["uuid-dup-1", "Oak Ridge Golf Club", "Little Rock", "AR", 34.75, -92.35, 18],
          ["uuid-dup-2", "Oak Ridge Golf Club", "Little Rock", "AR", 34.751, -92.351, 9],
        ],
      }));
      fs.writeFileSync(bundledPath, JSON.stringify({ courses: [] }));
      fs.writeFileSync(gMetaPath, JSON.stringify({
        "ga-eld-cc": {
          courseID: "ga-eld-cc",
          clubName: "El Dorado Golf & Country Club",
          courseName: "El Dorado",
          city: "El Dorado",
          state: "AR",
          country: "USA",
          postalCode: "71730",
          latitude: "33.2411",
          longitude: "-92.6604",
          numHoles: 18,
        },
      }));
      fs.writeFileSync(gKeysPath, JSON.stringify({ course_ids: ["ga-eld-cc"], coord_ids: ["ga-eld-cc"] }));
      fs.writeFileSync(gcaPath, JSON.stringify({
        "19043": {
          data: {
            id: 19043,
            name: "East",
            club: "Winged Foot Golf Club",
            location: { city: "Mamaroneck", state: "New York" },
            coordinates: { latitude: 40.9582, longitude: -73.7532 },
            scorecard: { hole_count: 18 },
          },
        },
        "90001": {
          data: {
            id: 90001,
            name: "Winged Foot Golf Club",
            club: "Winged Foot Golf Club",
            location: { city: "Mamaroneck", state: "New York" },
            coordinates: { latitude: 40.9582, longitude: -73.7532 },
            scorecard: { hole_count: 18 },
          },
        },
        "90002": {
          data: {
            id: 90002,
            name: "Sheridan Country Club",
            club: "Sheridan Country Club",
            location: { city: "Sheridan", state: "Arkansas" },
            coordinates: { latitude: 34.3061, longitude: -92.4011 },
            scorecard: { hole_count: 18 },
          },
        },
        "90003": {
          data: {
            id: 90003,
            name: "El Dorado Municipal Park",
            club: "El Dorado Municipal Park",
            location: { city: "El Dorado", state: "Arkansas" },
            coordinates: { latitude: 33.242, longitude: -92.661 },
            scorecard: { hole_count: 18 },
          },
        },
        "14109": {
          data: {
            id: 14109,
            name: "El Dorado Country Club",
            club: "El Dorado Country Club",
            location: { city: "El Dorado", state: "Arkansas" },
            coordinates: { latitude: 33.241, longitude: -92.6605 },
            scorecard: { hole_count: 18 },
          },
        },
      }));

      const res = buildPipeline({
        opengolfCatalogPath: ogPath,
        opengolfHolesDir: null,
        bundledGolfapiPath: bundledPath,
        golfapiMetaPath: gMetaPath,
        golfapiKeysPath: gKeysPath,
        gcaCoursesPath: gcaPath,
        idmapAuditPath: null,
        zctaTsPath: null,
        outDir,
      });

      const idMap = JSON.parse(fs.readFileSync(path.join(outDir, "gca-idmap-v1.json"), "utf8")).byGcaId;
      expect(idMap["19043"]).toBeUndefined();
      expect(idMap["90001"]).toBeUndefined();
      expect(idMap["90002"]).toBeUndefined();
      expect(idMap["90003"]).toBeUndefined();
      expect(idMap["14109"]).toMatchObject({
        golfapiId: "ga-eld-cc",
        openGolfUuid: "uuid-eld-cc",
        localId: "local:opengolf:uuid-eld-cc",
      });
      expect(res.manifestDoc.counts.indexOpengolfDedupedSelf).toBe(1);
      expect(res.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
