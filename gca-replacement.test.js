import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import entry from "./entry.js";
import {
  buildShadowDiff,
  normalizeCourseName,
  readGcaSource,
  resetGcaReplacementCachesForTests,
  translateGolfapiCoordsToGcaGreens,
  translateGolfapiCourseToGcaDetail,
} from "./gca-replacement.js";
import { buildPipeline } from "./scripts/build-gca-course-index.mjs";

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

const SAMPLE_INDEX = {
  v: 1,
  builtAt: "2026-12-19T15:00:00Z",
  rows: [
    ["14109", "El Dorado Country Club", "", "El Dorado", "AR", "", "71730", 33.24099, -92.6605],
    ["local:greystone-cabot-ar", "Greystone Country Club", "", "Cabot", "AR", "", "72023", 35.021, -92.061],
    ["local:cypress-creek-cabot-ar", "Cypress Creek Golf Club", "", "Cabot", "AR", "", "72023", 35.02771, -92.03164],
    ["local:opengolf:uuid-mag", "Magnolia Country Club", "", "Magnolia", "AR", "", "", 33.267, -93.239],
    ["gapi:99001", "Firewheel Golf Park: Champion", "Firewheel Golf Park", "Garland", "TX", "", "75044", 32.9769, -96.6348],
    ["gapi:99002", "Far Away Pines", "", "Austin", "TX", "", "78701", 30.2672, -97.7431],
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
    },
    "14229": {
      golfapiId: "012141520625599767534",
      hasCoords: true,
      localId: "local:cypress-creek-cabot-ar",
    },
    "14137": {
      localId: "local:greystone-cabot-ar",
      openGolfUuid: "uuid-greystone",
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
  // Matches Cypress Creek par in gca-corrections.js (14229)
  parsMen: [4, 4, 5, 3, 4, 4, 5, 4, 3, 4, 5, 4, 3, 4, 4, 3, 4, 5],
  // Wrong upstream indexes (should be overridden by 14229 correction!)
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

  it("serves name, state, ZIP, and empty search in GCA JSON shape without GOLF_COURSES_API_KEY", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("GCA_SOURCE=own must never call upstream fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const env = makeEnv(); // intentionally no GOLF_COURSES_API_KEY

    // Name search
    const rName = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=El+Dorado"), env, { waitUntil() {} });
    expect(rName.status).toBe(200);
    const jName = await rName.json();
    expect(jName.data).toHaveLength(1);
    expect(jName.data[0]).toMatchObject({
      id: 14109,
      name: "El Dorado Country Club",
      city: "El Dorado",
      state: "Arkansas",
      country: "US",
      latitude: 33.24099,
      longitude: -92.6605,
    });

    // State-only search (code and full name)
    const rAr = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=AR"), env, { waitUntil() {} });
    const jAr = await rAr.json();
    expect(jAr.data.map((r) => r.id)).toEqual([
      "local:cypress-creek-cabot-ar",
      14109,
      "local:greystone-cabot-ar",
      "local:opengolf:uuid-mag",
    ]);

    const rTx = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=Texas"), env, { waitUntil() {} });
    const jTx = await rTx.json();
    expect(jTx.data.map((r) => r.id)).toEqual(["gapi:99002", "gapi:99001"]);

    // ZIP search (exact + ZIP+4 + 3-digit SCF)
    const rZip = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=72023-1234"), env, { waitUntil() {} });
    const jZip = await rZip.json();
    expect(jZip.data.map((r) => r.id)).toEqual(["local:cypress-creek-cabot-ar", "local:greystone-cabot-ar"]);

    const rScf = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q=72099"), env, { waitUntil() {} });
    const jScf = await rScf.json();
    expect(jScf.data.length).toBe(2);

    // Empty query
    const rEmpty = await entry.fetch(new Request("https://shottrax-share.example/gca/v1/courses?q="), env, { waitUntil() {} });
    expect(rEmpty.status).toBe(200);
    expect(await rEmpty.json()).toEqual({ data: [] });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("serves nearby courses sorted by distance_meters and respects radius clamp", async () => {
    const env = makeEnv();
    // Near Cabot AR (Greystone is closer to 35.021, -92.061 than Cypress Creek)
    const res = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses?lat=35.021&lng=-92.061&radius=20"),
      env,
      { waitUntil() {} },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((r) => r.id)).toEqual([
      "local:greystone-cabot-ar",
      "local:cypress-creek-cabot-ar",
    ]);
    expect(body.data[0].distance_meters).toBe(0);
    expect(body.data[1].distance_meters).toBeGreaterThan(2000);
    expect(body.data[1].distance_meters).toBeLessThan(3500);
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
    expect(json.data.green_centers_available).toBe(true);
    expect(json.data.location).toMatchObject({
      city: "Cabot",
      state: "Arkansas",
      country: { name: "United States", iso2: "US" },
    });
    const blue = json.data.scorecard.teeboxes[0];
    expect(blue.name).toBe("Blue");
    expect(blue.rating).toBe(72.1);
    expect(blue.slope).toBe(130);
    // Missing/zero women values must be omitted, not zeroed
    expect(blue.rating_women).toBeUndefined();
    expect(blue.slope_women).toBeUndefined();
    expect(blue.total_yards).toBe(6755);
    // gca-corrections.js 14229 overrides Blue tee handicap with upper row [11, 9, 1, ...]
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
    expect(gapiJson.data.scorecard.teeboxes).toHaveLength(1);

    const osmRes = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/14137"),
      env,
      { waitUntil() {} },
    );
    expect(osmRes.status).toBe(200);
    const osmJson = await osmRes.json();
    expect(osmJson.data.id).toBe(14137);
    expect(osmJson.data.green_centers_available).toBe(true);
    // 14137 Greystone fill correction fills handicaps onto the matching 18-hole par card!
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
    // Only hole 1 has location=2 center; hole 2 (front only) must NOT be invented
    expect(json.data).toEqual([
      {
        hole: 1,
        lat: 35.0282,
        lng: -92.0312,
        front: { lat: 35.0281, lng: -92.0311 },
        back: { lat: 35.0283, lng: -92.0313 },
      },
    ]);

    // 14109 has no golfapi coords -> falls back to OSM greens
    const osmRes = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/14109/green-centers"),
      env,
      { waitUntil() {} },
    );
    expect(osmRes.status).toBe(200);
    const osmJson = await osmRes.json();
    expect(osmJson.data).toEqual([
      { hole: 1, lat: 33.2412, lng: -92.6601 },
      { hole: 2, lat: 33.2421, lng: -92.6592 },
    ]);

    // Unknown id returns 404
    const miss = await entry.fetch(
      new Request("https://shottrax-share.example/gca/v1/courses/999999/green-centers"),
      env,
      { waitUntil() {} },
    );
    expect(miss.status).toBe(404);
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
    const body = await r200.json();
    expect(body.data[0].name).toBe("Live GCA El Dorado");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("GCA_SOURCE=shadow returns live GCA response unchanged and logs structured diff via waitUntil", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 14109, name: "El Dorado Country Club" }] }), {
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
    expect(body.data[0].id).toBe(14109);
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
      top1Match: true,
      top5Overlap: 1,
    });
  });

  it("offline pipeline blocks false-positive qualifier, city-only, and hole-count merges", () => {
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
        ],
      }));
      fs.writeFileSync(bundledPath, JSON.stringify({ courses: [] }));
      fs.writeFileSync(gMetaPath, JSON.stringify({
        "ga-reb-exec": {
          courseID: "ga-reb-exec",
          clubName: "Rebsamen Park Golf Course",
          courseName: "Executive",
          city: "Little Rock",
          state: "AR",
          country: "USA",
          postalCode: "72202",
          latitude: "34.76",
          longitude: "-92.31",
          numHoles: 9,
        },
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
      fs.writeFileSync(gKeysPath, JSON.stringify({ course_ids: ["ga-reb-exec", "ga-eld-cc"], coord_ids: ["ga-eld-cc"] }));
      fs.writeFileSync(gcaPath, JSON.stringify({
        // 19043 Winged Foot East must NOT merge to Winged Foot West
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
        // 14151 El Dorado Lions Club must NOT merge to El Dorado Golf & Country Club
        "14151": {
          data: {
            id: 14151,
            name: "El Dorado Lions Club",
            club: "El Dorado Lions Club",
            location: { city: "El Dorado", state: "Arkansas" },
            coordinates: { latitude: 33.242, longitude: -92.661 },
            scorecard: { hole_count: 18 },
          },
        },
        // 252 Rebsamen 18-hole must NOT merge to Rebsamen Executive 9-hole
        "252": {
          data: {
            id: 252,
            name: "Rebsamen Golf Course",
            club: "Rebsamen Golf Course",
            location: { city: "Little Rock", state: "Arkansas" },
            coordinates: { latitude: 34.7602, longitude: -92.3102 },
            scorecard: { hole_count: 18 },
          },
        },
        // 90001 bare "Winged Foot" vs "Winged Foot Golf Club West" -> blocked ONLY by qualifier guard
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
        // 90002 "Sheridan Country Club" 18h vs OpenGolf 9h -> blocked ONLY by hole-count guard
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
        // 14109 El Dorado CC SHOULD uniquely match ga-eld-cc + uuid-eld-cc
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
        outDir,
      });

      const idMap = JSON.parse(fs.readFileSync(path.join(outDir, "gca-idmap-v1.json"), "utf8")).byGcaId;
      expect(idMap["19043"]).toBeUndefined();
      expect(idMap["14151"]).toBeUndefined();
      expect(idMap["252"]).toBeUndefined();
      expect(idMap["90001"]).toBeUndefined();
      expect(idMap["90002"]).toBeUndefined();
      expect(idMap["14109"]).toMatchObject({
        golfapiId: "ga-eld-cc",
        openGolfUuid: "uuid-eld-cc",
        localId: "local:opengolf:uuid-eld-cc",
      });
      expect(res.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
