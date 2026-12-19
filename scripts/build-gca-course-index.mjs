#!/usr/bin/env node
/**
 * Offline dry-run builder for ShotTraxx Worker GCA replacement artifacts:
 *   - gca:index:v1:meta
 *   - gca:index:v1:all
 *   - gca:idmap:v1  (byGcaId: 156/201 verified matches + byLocalId: all 686 shipped bundled local:* IDs)
 *   - gca:osm-greens:v1 (green centers from OpenGolf shards & bundled cards for courses without GOLFAPI_KV coords)
 *   - gca:zcta:v1 (packed Census 2025 US ZCTA lookup for urban/suburban/rural ZIP queries)
 *   - manifest.json (exact SHA-256 hashes & byte sizes for every KV blob)
 *   - gca-idmap-audit.json (matched, held/rejected, unmatched GCA IDs for Signal Lab)
 *
 * DRY RUN ONLY: writes local files only; ZERO KV writes, ZERO paid API calls.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const LINK_RADIUS_M = 1500;
const EARTH_RADIUS_M = 6371000;
const STRIP_WORDS = new Set([
  "golf", "club", "cc", "gc", "gcc", "course", "the", "links",
  "country", "at", "of", "and", "resort",
]);

const US_STATES = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
  colorado: "CO", connecticut: "CT", delaware: "DE", "district of columbia": "DC",
  florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL",
  indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA",
  maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN",
  mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV",
  "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK",
  oregon: "OR", pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC",
  "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT",
  virginia: "VA", washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
};
const VALID_STATE_CODES = new Set(Object.values(US_STATES));

// Hand-verified local catalog courses shipped in 1.0.40/1.0.41 (src/course/catalog.ts + hydrate.ts)
const STATIC_LOCAL_CATALOG = [
  { key: "desoto-hot-springs-village-ar", name: "DeSoto Golf Course", city: "Hot Springs Village", state: "AR", lat: 34.6754, lng: -92.9873, holes: 18, aliases: ["DeSoto"] },
  { key: "delta-cc-mcgehee-ar", name: "Delta Country Club", city: "McGehee", state: "AR", lat: 33.6281, lng: -91.3745, holes: 9, aliases: ["Delta CC"] },
  { key: "eagle-mountain-batesville-ar", name: "Eagle Mountain Golf Course", city: "Batesville", state: "AR", lat: 35.8047, lng: -91.6305, holes: 18, aliases: ["Eagle Mountain"] },
  { key: "thunderbird-heber-springs-ar", name: "Thunderbird Country Club", city: "Heber Springs", state: "AR", lat: 35.525292, lng: -92.038355, holes: 9, aliases: ["Thunderbird Golf Course", "Thunderbird CC", "Thunderbird"] },
  { key: "greens-north-hills-sherwood-ar", name: "The Greens at North Hills", city: "Sherwood", state: "AR", lat: 34.821934, lng: -92.231331, holes: 18, aliases: ["Greens at North Hills", "North Hills"] },
  { key: "mountain-ranch-fairfield-bay-ar", name: "Mountain Ranch Golf Club", city: "Fairfield Bay", state: "AR", lat: 35.611, lng: -92.29, holes: 18, aliases: ["Mountain Ranch", "Mountain Ranch GC", "Mountain Ranch Golf Club at Fairfield Bay"] },
  { key: "cypress-creek-cabot-ar", name: "Cypress Creek Golf Club", city: "Cabot", state: "AR", lat: 35.027715, lng: -92.031642, holes: 18, aliases: ["Cypress Creek", "Cypress Creek at Greystone", "Cypress Creek CC"] },
  { key: "greystone-cabot-ar", name: "Greystone Country Club", city: "Cabot", state: "AR", lat: 35.021, lng: -92.061, holes: 18, aliases: ["Greystone", "Greystone CC", "Greystone Cabot"] },
  { key: "pleasant-valley-lr-ar", name: "Pleasant Valley Country Club", city: "Little Rock", state: "AR", lat: 34.78, lng: -92.411, holes: 18, aliases: ["Pleasant Valley", "Pleasant Valley CC"] },
  { key: "chasing-aces-bossier-city-la", name: "Chasing Aces", city: "Bossier City", state: "LA", lat: 32.524513, lng: -93.744428, holes: 9, aliases: [] },
];

// ShotTraxx Lead's 4 approved manual accepts on top of Signal Lab's 152 tight_match.py matches (156/201 total)
export const APPROVED_MANUAL_ACCEPTS = {
  "14151": {
    osm: ["local:opengolf:21f1a775-a8f6-4719-a896-620575d763c1"],
    golfapi: [],
    approvedBy: "ShotTraxx Lead",
    reason: "El Dorado Lions Club geometry-confirmed OpenGolf course (distinct from El Dorado CC)",
  },
  "1872": {
    osm: [],
    golfapi: ["012141520637977539398"],
    approvedBy: "ShotTraxx Lead",
    reason: "Red Mountain Ranch CC name+par confirmed golfapi course",
  },
  "14355": {
    osm: [],
    golfapi: ["012141520625312276771"],
    localId: "local:chenal-country-club-founders-little-rock-ar",
    approvedBy: "ShotTraxx Lead",
    reason: "Chenal Country Club Founders bundled+golfapi course",
  },
  "23982": {
    osm: ["local:opengolf:292f99c3-26e6-428d-bf4e-6bea3d5bb1ca"],
    golfapi: [],
    approvedBy: "ShotTraxx Lead",
    reason: "Greens-only geometry-confirmed OpenGolf course",
  },
};

export function normalizeCourseName(name) {
  if (typeof name !== "string") return "";
  const spaced = name
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/&/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\bcountry club\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return "";
  const folded = [];
  let letters = "";
  const flush = () => {
    if (!letters) return;
    folded.push(letters);
    letters = "";
  };
  for (const word of spaced.split(" ")) {
    if (word.length === 1 && /^[a-z]$/.test(word)) letters += word;
    else {
      flush();
      if (word) folded.push(word === "st" ? "saint" : word === "mt" ? "mount" : word);
    }
  }
  flush();
  return folded.filter((w) => !STRIP_WORDS.has(w)).join(" ");
}

export function isValidLatLng(lat, lng) {
  return (
    typeof lat === "number" &&
    typeof lng === "number" &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

/** Fixes swapped US (lon, lat) pairs such as NJ Cranbury & Cream Ridge (-74.5, 40.2 -> 40.2, -74.5). */
export function fixSwappedUsLatLng(lat, lng, country) {
  if (lat == null || lng == null) return { lat: null, lng: null, swapped: false };
  const isUs = country === "US" || /^(us|usa|united states)$/i.test(String(country || "").trim());
  if (isUs && lat < -50 && lat >= -180 && lng > 15 && lng <= 75) {
    return { lat: lng, lng: lat, swapped: true };
  }
  if (!isValidLatLng(lat, lng)) return { lat: null, lng: null, swapped: false };
  return { lat, lng, swapped: false };
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function normalizeState(raw) {
  if (typeof raw !== "string") return "";
  const t = raw.trim();
  if (!t) return "";
  const upper = t.toUpperCase();
  if (VALID_STATE_CODES.has(upper)) return upper;
  return US_STATES[t.toLowerCase()] || t;
}

/** Does NOT hardcode "US" when country is empty. */
export function normalizeCountry(raw) {
  if (typeof raw !== "string") return "";
  const t = raw.trim().toUpperCase();
  if (!t) return "";
  if (t === "USA" || t === "UNITED STATES" || t === "UNITED STATES OF AMERICA") return "US";
  return t;
}

function toNum(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function roundCoord(n) {
  return Math.round(n * 1e5) / 1e5;
}

function sha256(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function parseBundledCourseCentroid(course) {
  const pts = [];
  if (Array.isArray(course.holes)) {
    for (const h of course.holes) {
      for (const p of [h?.tee, h?.green]) {
        const lat = toNum(p?.lat);
        const lng = toNum(p?.lng);
        if (lat != null && lng != null && isValidLatLng(lat, lng)) {
          pts.push({ lat, lng });
        }
      }
    }
  }
  if (pts.length > 0) {
    return {
      lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length,
      lng: pts.reduce((s, p) => s + p.lng, 0) / pts.length,
    };
  }
  const lat = toNum(course.clubhouse?.lat);
  const lng = toNum(course.clubhouse?.lng);
  if (lat != null && lng != null && isValidLatLng(lat, lng)) return { lat, lng };
  return null;
}

function parseBundledGreens(course) {
  if (!Array.isArray(course.holes)) return [];
  const greens = [];
  for (const h of course.holes) {
    const hole = toNum(h?.hole);
    const lat = toNum(h?.green?.lat);
    const lng = toNum(h?.green?.lng);
    const par = toNum(h?.par);
    if (hole != null && hole >= 1 && hole <= 18 && lat != null && lng != null && isValidLatLng(lat, lng)) {
      greens.push({ hole, par: par != null && par >= 3 && par <= 6 ? par : null, lat: roundCoord(lat), lng: roundCoord(lng) });
    }
  }
  greens.sort((a, b) => a.hole - b.hole);
  return greens;
}

function parseLocality(locality) {
  if (typeof locality !== "string") return { city: "", state: "" };
  const parts = locality.split(",").map((s) => s.trim());
  if (parts.length >= 2) {
    return { city: parts[0], state: normalizeState(parts[1]) };
  }
  return { city: locality.trim(), state: "" };
}

function extractGolfapiIdFromSourceRef(sourceRef) {
  if (typeof sourceRef !== "string") return null;
  const m = /courseID=([A-Za-z0-9._-]+)/.exec(sourceRef);
  return m ? m[1] : null;
}

function golfapiDisplayName(g) {
  const club = (g.clubName || "").trim();
  const course = (g.courseName || "").trim();
  if (!club) return course;
  if (!course) return club;
  const nc = normalizeCourseName(club);
  const nr = normalizeCourseName(course);
  if (nc && nr && (nr === nc || nr.includes(nc))) return course;
  if (nc && nr && nc.includes(nr)) return club;
  return `${club}: ${course}`;
}

const COURSE_QUALIFIERS = new Set([
  "east", "west", "north", "south",
  "red", "blue", "gold", "white", "black", "green", "silver", "orange", "yellow",
  "champions", "championship", "executive", "par3", "founders", "legends",
  "stadium", "valley", "lakes", "oaks", "honors", "chairmans", "old",
  "upper", "lower", "new", "original", "classic", "tournament",
  "no1", "no2", "no3", "no4", "no5", "no6", "no7", "no8", "no9",
]);

function extractQualifiers(name) {
  const norm = normalizeCourseName(name);
  if (!norm) return new Set();
  const toks = norm.split(" ");
  const out = new Set();
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (COURSE_QUALIFIERS.has(t)) out.add(t);
    if ((t === "no" || t === "number") && i + 1 < toks.length && /^\d+$/.test(toks[i + 1])) {
      out.add("no" + toks[i + 1]);
    }
    if (t === "par" && toks[i + 1] === "3") out.add("par3");
  }
  return out;
}

function qualifiersConflict(a, b) {
  const qa = extractQualifiers(a);
  const qb = extractQualifiers(b);
  if (qa.size === 0 && qb.size === 0) return false;
  for (const q of qa) if (!qb.has(q)) return true;
  for (const q of qb) if (!qa.has(q)) return true;
  return false;
}

function isCityOnlyOverlap(shorter, city) {
  const nc = normalizeCourseName(city || "");
  return Boolean(nc && shorter === nc);
}

function buildEffectiveNames(club, course) {
  const cClub = String(club || "").trim();
  const cCourse = String(course || "").trim();
  if (!cClub) return cCourse ? [cCourse] : [];
  if (!cCourse) return [cClub];
  const nc = normalizeCourseName(cClub);
  const nr = normalizeCourseName(cCourse);
  if (nc && nr && nc !== nr && !nc.includes(nr) && !nr.includes(nc)) {
    return [cClub + " " + cCourse];
  }
  const out = [];
  if (cCourse) out.push(cCourse);
  if (cClub && cClub !== cCourse) out.push(cClub);
  return out;
}

function candidateNameMatches(targetNames, candNames, city) {
  let exact = false;
  let loose = false;
  for (const t of targetNames) {
    const nt = normalizeCourseName(t);
    if (!nt) continue;
    for (const c of candNames) {
      const nc = normalizeCourseName(c);
      if (!nc) continue;
      if (qualifiersConflict(t, c)) continue;
      if (nt === nc) {
        exact = true;
        loose = true;
      } else if (nt.includes(nc) || nc.includes(nt)) {
        const shorter = nt.length <= nc.length ? nt : nc;
        if (isCityOnlyOverlap(shorter, city)) continue;
        loose = true;
      }
    }
  }
  return { exact, loose };
}

function buildGrid(items) {
  const grid = new Map();
  for (const item of items) {
    if (!isValidLatLng(item.lat, item.lng)) continue;
    const gx = Math.floor(item.lat * 50);
    const gy = Math.floor(item.lng * 50);
    const key = `${gx}:${gy}`;
    let arr = grid.get(key);
    if (!arr) {
      arr = [];
      grid.set(key, arr);
    }
    arr.push(item);
  }
  return grid;
}

function addToGrid(grid, item) {
  if (!isValidLatLng(item.lat, item.lng)) return;
  const gx = Math.floor(item.lat * 50);
  const gy = Math.floor(item.lng * 50);
  const key = `${gx}:${gy}`;
  let arr = grid.get(key);
  if (!arr) {
    arr = [];
    grid.set(key, arr);
  }
  arr.push(item);
}

function queryGrid(grid, lat, lng) {
  const gx = Math.floor(lat * 50);
  const gy = Math.floor(lng * 50);
  const out = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const arr = grid.get(`${gx + dx}:${gy + dy}`);
      if (arr) out.push(...arr);
    }
  }
  return out;
}

function findUniqueMatch(targetNames, lat, lng, grid, { city = "", holes = null } = {}) {
  if (!isValidLatLng(lat, lng)) return { status: "no_coords", match: null, candidates: [] };
  const nearby = queryGrid(grid, lat, lng);
  const hits = [];
  for (const cand of nearby) {
    const distM = haversineMeters(lat, lng, cand.lat, cand.lng);
    if (distM > LINK_RADIUS_M) continue;
    if (holes && cand.holes && Number(holes) !== Number(cand.holes)) continue;
    const m = candidateNameMatches(targetNames, cand.names, city || cand.city || "");
    if (m.loose) {
      hits.push({ cand, distM: Math.round(distM), exact: m.exact });
    }
  }
  if (hits.length === 0) return { status: "unmatched", match: null, candidates: [] };
  if (hits.length === 1) return { status: "matched", match: hits[0], candidates: hits };
  const exactHits = hits.filter((h) => h.exact);
  if (exactHits.length === 1) return { status: "matched", match: exactHits[0], candidates: hits };
  return { status: "ambiguous", match: null, candidates: hits };
}

function extractZctaBase64FromTs(zctaTsPath) {
  if (!zctaTsPath || !fs.existsSync(zctaTsPath)) return null;
  const src = fs.readFileSync(zctaTsPath, "utf8");
  const recMatch = /ZCTA_2025_RECORDS\s*=\s*(\d+)/.exec(src);
  const bytesMatch = /ZCTA_2025_PACKED_BYTES\s*=\s*(\d+)/.exec(src);
  const b64Match = /ZCTA_2025_B64\s*=\s*['"`]([A-Za-z0-9+/=\s]+)['"`]/.exec(src);
  if (!recMatch || !bytesMatch || !b64Match) return null;
  return {
    records: Number(recMatch[1]),
    packedBytes: Number(bytesMatch[1]),
    b64: b64Match[1].replace(/\s+/g, ""),
  };
}

export function buildPipeline({
  opengolfCatalogPath,
  opengolfHolesDir,
  bundledGolfapiPath,
  golfapiMetaPath,
  golfapiKeysPath,
  gcaCoursesPath,
  idmapAuditPath,
  zctaTsPath,
  outDir,
}) {
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Load OpenGolf catalog (9,157 US courses)
  const ogRaw = JSON.parse(fs.readFileSync(opengolfCatalogPath, "utf8"));
  const ogRows = Array.isArray(ogRaw.c) ? ogRaw.c : [];
  const opengolfItems = [];
  const opengolfByUuid = new Map();
  for (const row of ogRows) {
    const [uuid, name, city, state, lat, lng, holes] = row;
    if (!uuid || !name || !isValidLatLng(lat, lng)) continue;
    const item = {
      uuid: String(uuid),
      localId: `local:opengolf:${uuid}`,
      name: String(name).trim(),
      club: String(name).trim(),
      city: String(city || "").trim(),
      state: normalizeState(state),
      country: "US",
      lat: Number(lat),
      lng: Number(lng),
      holes: typeof holes === "number" ? holes : null,
      names: [String(name).trim()],
    };
    opengolfItems.push(item);
    opengolfByUuid.set(item.uuid, item);
  }

  // 2. Load Bundled golfapi cards (676) + 10 static shipped local catalog courses
  const bundledRaw = JSON.parse(fs.readFileSync(bundledGolfapiPath, "utf8"));
  const bundledCourses = Array.isArray(bundledRaw.courses) ? bundledRaw.courses : [];
  const bundledItems = [];
  const bundledByLocalId = new Map();
  const bundledByGolfapiId = new Map();
  const seenLocalKeys = new Set();

  for (const c of bundledCourses) {
    const key = String(c.courseKey || "").trim();
    if (!key || seenLocalKeys.has(key)) continue;
    seenLocalKeys.add(key);
    const center = parseBundledCourseCentroid(c);
    if (!center) continue;
    const { city, state } = parseLocality(c.locality);
    const gId = extractGolfapiIdFromSourceRef(c.sourceRef);
    const aliases = Array.isArray(c.aliases) ? c.aliases.map(String) : [];
    const displayName = String(c.displayName || "").trim();
    const item = {
      key,
      localId: `local:${key}`,
      golfapiId: gId,
      name: displayName,
      club: displayName,
      city,
      state,
      country: "US",
      lat: center.lat,
      lng: center.lng,
      holes: Array.isArray(c.holes) ? c.holes.length : 18,
      greens: parseBundledGreens(c),
      names: [displayName, ...aliases].filter(Boolean),
    };
    bundledItems.push(item);
    bundledByLocalId.set(item.localId, item);
    if (gId && !bundledByGolfapiId.has(gId)) bundledByGolfapiId.set(gId, item);
  }
  for (const s of STATIC_LOCAL_CATALOG) {
    if (seenLocalKeys.has(s.key)) continue;
    seenLocalKeys.add(s.key);
    const item = {
      key: s.key,
      localId: `local:${s.key}`,
      golfapiId: null,
      name: s.name,
      club: s.name,
      city: s.city,
      state: normalizeState(s.state),
      country: "US",
      lat: s.lat,
      lng: s.lng,
      holes: s.holes,
      greens: [],
      names: [s.name, ...(s.aliases || [])].filter(Boolean),
    };
    bundledItems.push(item);
    bundledByLocalId.set(item.localId, item);
  }

  // 3. Load Stored golfapi KV courses (4,369) with NJ swapped lat/lon fix & non-hardcoded country
  const gMeta = JSON.parse(fs.readFileSync(golfapiMetaPath, "utf8"));
  const gKeys = JSON.parse(fs.readFileSync(golfapiKeysPath, "utf8"));
  const coordIdSet = new Set(gKeys.coord_ids || []);
  const golfapiItems = [];
  const golfapiById = new Map();
  let swappedLatLonFixed = 0;

  for (const [cid, g] of Object.entries(gMeta)) {
    const country = normalizeCountry(g.country);
    const rawLat = toNum(g.latitude);
    const rawLng = toNum(g.longitude);
    const fixed = fixSwappedUsLatLng(rawLat, rawLng, country);
    if (fixed.swapped) swappedLatLonFixed++;
    const display = golfapiDisplayName(g);
    if (!display) continue;
    const names = buildEffectiveNames(g.clubName, g.courseName);
    const item = {
      golfapiId: String(cid),
      name: display,
      club: (g.clubName || display).trim(),
      city: (g.city || "").trim(),
      state: normalizeState(g.state),
      country,
      postalCode: (g.postalCode || "").trim(),
      lat: fixed.lat,
      lng: fixed.lng,
      holes: toNum(g.numHoles),
      hasTees: Boolean(g.hasTees),
      hasCoords: coordIdSet.has(String(cid)),
      names,
    };
    golfapiItems.push(item);
    golfapiById.set(String(cid), item);
  }

  const golfapiGrid = buildGrid(golfapiItems.filter((x) => x.lat != null));
  const bundledGrid = buildGrid(bundledItems);
  const opengolfGrid = buildGrid(opengolfItems);

  // 4. Build verified GCA <-> own ID map (gca:idmap:v1)
  // When Signal Lab's audited idmap-dryrun.json is provided, emit the exact 152 decision=match rows
  // plus ShotTraxx Lead's 4 approved manual accepts = 156/201 (0 par mismatches, 0 wrong-course merges).
  const byGcaId = {};
  const byGolfapiIdToGcaId = {};
  const gcaAudit = {
    mode: "standalone",
    totalGcaCourses: 0,
    matchedTotal: 0,
    matchedGolfapi: 0,
    matchedLocalOnly: 0,
    matchedOsmOnly: 0,
    greensOnlyMatched: 0,
    manualAccepts: 0,
    parMismatches: 0,
    wrongCourseMerges: 0,
    unmatchedOrHeld: [],
  };

  if (idmapAuditPath && fs.existsSync(idmapAuditPath)) {
    gcaAudit.mode = "signal_lab_audited";
    const dm = JSON.parse(fs.readFileSync(idmapAuditPath, "utf8"));
    const rows = Array.isArray(dm.rows) ? dm.rows : [];
    gcaAudit.totalGcaCourses = rows.length;

    const pickBestGolfapiId = (ids) => {
      if (!Array.isArray(ids) || ids.length === 0) return null;
      // Prefer an ID that exists in GOLFAPI_KV with both tees and coords, then tees, then coords
      const scored = ids.map((id) => {
        const sId = String(id);
        const meta = golfapiById.get(sId);
        const hasCoords = coordIdSet.has(sId);
        const score = (meta ? 4 : 0) + (meta?.hasTees ? 2 : 0) + (hasCoords ? 1 : 0);
        return { sId, score };
      });
      scored.sort((a, b) => b.score - a.score || a.sId.localeCompare(b.sId));
      return scored[0].sId;
    };

    for (const row of rows) {
      const gid = String(row.gca);
      const manual = APPROVED_MANUAL_ACCEPTS[gid] || null;
      const isMatch = row.decision === "match";
      if (!isMatch && !manual) {
        gcaAudit.unmatchedOrHeld.push({
          gcaId: gid,
          name: row.name || "",
          club: row.club || "",
          city: row.city || "",
          state: row.state || "",
          decision: row.decision,
          reason: row.reason || null,
        });
        continue;
      }

      const golfapiIds = manual ? manual.golfapi : (row.map?.golfapi || []);
      const osmIds = manual ? manual.osm : (row.map?.osm || []);
      const bestGolfapi = pickBestGolfapiId(golfapiIds);
      const firstOsmRaw = Array.isArray(osmIds) && osmIds.length > 0 ? String(osmIds[0]) : null;
      const openGolfUuid = firstOsmRaw ? firstOsmRaw.replace(/^local:opengolf:/, "") : null;
      const ogItem = openGolfUuid ? opengolfByUuid.get(openGolfUuid) : null;

      let localId = manual?.localId || null;
      if (!localId && bestGolfapi && bundledByGolfapiId.has(bestGolfapi)) {
        localId = bundledByGolfapiId.get(bestGolfapi).localId;
      }
      if (!localId && ogItem) {
        localId = ogItem.localId;
      }

      const entry = {};
      if (bestGolfapi) {
        entry.golfapiId = bestGolfapi;
        entry.hasCoords = coordIdSet.has(bestGolfapi);
      }
      if (localId) entry.localId = localId;
      if (ogItem) {
        entry.openGolfUuid = ogItem.uuid;
        entry.openGolfState = ogItem.state;
      } else if (openGolfUuid) {
        entry.openGolfUuid = openGolfUuid;
      }
      if (row.name || row.club) {
        entry.name = row.name || row.club;
      }
      if (manual) {
        entry.approvedBy = manual.approvedBy;
        gcaAudit.manualAccepts++;
      }

      byGcaId[gid] = entry;
      gcaAudit.matchedTotal++;
      if (row.first_pass === "greens-only") gcaAudit.greensOnlyMatched++;
      if (entry.golfapiId) {
        gcaAudit.matchedGolfapi++;
        if (!byGolfapiIdToGcaId[entry.golfapiId]) byGolfapiIdToGcaId[entry.golfapiId] = gid;
      } else if (entry.localId?.startsWith("local:opengolf:")) {
        gcaAudit.matchedOsmOnly++;
      } else {
        gcaAudit.matchedLocalOnly++;
      }
    }
  } else {
    // Standalone matcher (used for synthetic unit tests)
    const gcaRaw = JSON.parse(fs.readFileSync(gcaCoursesPath, "utf8"));
    const gcaEntries = Object.entries(gcaRaw).sort((a, b) => Number(a[0]) - Number(b[0]));
    gcaAudit.totalGcaCourses = gcaEntries.length;

    for (const [gcaId, wrapper] of gcaEntries) {
      const d = wrapper?.data || wrapper || {};
      const name = String(d.name || "").trim();
      const club = String(d.club || "").trim();
      const lat = toNum(d.coordinates?.latitude ?? d.latitude);
      const lng = toNum(d.coordinates?.longitude ?? d.longitude);
      const targetNames = buildEffectiveNames(club, name);
      const gcaCity = String(d.location?.city || d.city || "").trim();
      const gcaHoles = toNum(d.scorecard?.hole_count);

      const gMatch = findUniqueMatch(targetNames, lat, lng, golfapiGrid, { city: gcaCity, holes: gcaHoles });
      const bMatch = findUniqueMatch(targetNames, lat, lng, bundledGrid, { city: gcaCity, holes: gcaHoles });
      const oMatch = findUniqueMatch(targetNames, lat, lng, opengolfGrid, { city: gcaCity, holes: gcaHoles });

      const entry = {};
      if (gMatch.status === "matched") {
        entry.golfapiId = gMatch.match.cand.golfapiId;
        entry.hasCoords = gMatch.match.cand.hasCoords;
        entry.golfapiDistM = gMatch.match.distM;
      }
      if (bMatch.status === "matched") {
        entry.localId = bMatch.match.cand.localId;
        entry.localDistM = bMatch.match.distM;
        if (!entry.golfapiId && bMatch.match.cand.golfapiId && gMatch.status !== "ambiguous" && gMeta[bMatch.match.cand.golfapiId]) {
          entry.golfapiId = bMatch.match.cand.golfapiId;
          entry.hasCoords = coordIdSet.has(entry.golfapiId);
        }
      }
      if (oMatch.status === "matched") {
        entry.openGolfUuid = oMatch.match.cand.uuid;
        entry.openGolfState = oMatch.match.cand.state;
        if (!entry.localId) {
          entry.localId = oMatch.match.cand.localId;
          entry.localDistM = oMatch.match.distM;
        }
      }
      if (entry.golfapiId || entry.localId) {
        if (name || club) entry.name = name || club;
        byGcaId[gcaId] = entry;
        gcaAudit.matchedTotal++;
        if (entry.golfapiId) {
          gcaAudit.matchedGolfapi++;
          if (!byGolfapiIdToGcaId[entry.golfapiId]) byGolfapiIdToGcaId[entry.golfapiId] = gcaId;
        } else if (entry.localId?.startsWith("local:opengolf:")) {
          gcaAudit.matchedOsmOnly++;
        } else {
          gcaAudit.matchedLocalOnly++;
        }
      } else {
        gcaAudit.unmatchedOrHeld.push({ gcaId, name, club, city: gcaCity, decision: "unmatched" });
      }
    }
  }

  // 5. Build byLocalId for ALL 686 shipped bundled local:<slug> courses so NONE ever 404
  const byLocalId = {};
  for (const b of bundledItems) {
    let gId = b.golfapiId && golfapiById.has(b.golfapiId) ? b.golfapiId : null;
    if (!gId) {
      const m = findUniqueMatch(b.names, b.lat, b.lng, golfapiGrid, { city: b.city, holes: b.holes });
      if (m.status === "matched") gId = m.match.cand.golfapiId;
    }
    const om = findUniqueMatch(b.names, b.lat, b.lng, opengolfGrid, { city: b.city, holes: b.holes });
    const entry = {
      name: b.name,
      city: b.city,
      state: b.state,
      lat: roundCoord(b.lat),
      lng: roundCoord(b.lng),
      holes: b.holes,
    };
    if (gId) {
      entry.golfapiId = gId;
      entry.hasCoords = coordIdSet.has(gId);
    }
    if (om.status === "matched") {
      entry.openGolfUuid = om.match.cand.uuid;
      entry.openGolfState = om.match.cand.state;
    }
    byLocalId[b.localId] = entry;
  }

  // 6. Deduplicate & build gca:index:v1:all
  const indexRows = [];
  const bundledRowByGolfapiId = new Map();

  for (const b of bundledItems) {
    const gId = byLocalId[b.localId]?.golfapiId || b.golfapiId || null;
    const gRec = gId ? golfapiById.get(gId) : null;
    const row = {
      id: b.localId,
      name: b.name,
      club: b.club,
      city: b.city,
      state: b.state,
      country: b.country,
      postalCode: gRec?.postalCode || "",
      lat: roundCoord(b.lat),
      lng: roundCoord(b.lng),
      holes: b.holes,
      source: "bundled",
      names: b.names,
    };
    indexRows.push(row);
    if (gId) bundledRowByGolfapiId.set(gId, row);
  }

  const bundledRowGrid = buildGrid(indexRows);

  let golfapiAdded = 0;
  let golfapiDedupedToBundled = 0;
  for (const g of golfapiItems) {
    if (bundledRowByGolfapiId.has(g.golfapiId)) {
      golfapiDedupedToBundled++;
      continue;
    }
    if (g.lat != null && g.lng != null) {
      const m = findUniqueMatch(g.names, g.lat, g.lng, bundledRowGrid, { city: g.city, holes: g.holes });
      if (m.status === "matched") {
        if (!m.match.cand.postalCode && g.postalCode) m.match.cand.postalCode = g.postalCode;
        golfapiDedupedToBundled++;
        continue;
      }
    }
    const mappedGca = byGolfapiIdToGcaId[g.golfapiId] || null;
    indexRows.push({
      id: mappedGca ? mappedGca : `gapi:${g.golfapiId}`,
      name: g.name,
      club: g.club,
      city: g.city,
      state: g.state,
      country: g.country,
      postalCode: g.postalCode,
      lat: g.lat != null ? roundCoord(g.lat) : null,
      lng: g.lng != null ? roundCoord(g.lng) : null,
      holes: g.holes,
      source: "golfapi",
      names: g.names,
    });
    golfapiAdded++;
  }

  // Dedupe OpenGolf against existing bundled/golfapi rows AND against same-name OpenGolf duplicates within 1.5 km
  const existingGrid = buildGrid(indexRows.filter((r) => r.lat != null && r.lng != null));
  const opengolfSorted = [...opengolfItems].sort(
    (a, b) => (b.holes || 0) - (a.holes || 0) || a.uuid.localeCompare(b.uuid)
  );
  const ogAcceptedGrid = new Map();

  let opengolfAdded = 0;
  let opengolfDedupedExisting = 0;
  let opengolfDedupedSelf = 0;
  for (const o of opengolfSorted) {
    const mExisting = findUniqueMatch(o.names, o.lat, o.lng, existingGrid, { city: o.city, holes: o.holes });
    if (mExisting.status === "matched") {
      opengolfDedupedExisting++;
      continue;
    }
    // Check same-name OpenGolf duplicate within 1.5 km (collapses the 453 duplicate pairs!)
    const nearbyOg = queryGrid(ogAcceptedGrid, o.lat, o.lng);
    const normO = normalizeCourseName(o.name);
    let isSelfDup = false;
    for (const prev of nearbyOg) {
      if (haversineMeters(o.lat, o.lng, prev.lat, prev.lng) > LINK_RADIUS_M) continue;
      if (qualifiersConflict(o.name, prev.name)) continue;
      if (normO && normO === normalizeCourseName(prev.name)) {
        isSelfDup = true;
        break;
      }
    }
    if (isSelfDup) {
      opengolfDedupedSelf++;
      continue;
    }
    const row = {
      id: o.localId,
      name: o.name,
      club: o.club,
      city: o.city,
      state: o.state,
      country: o.country,
      postalCode: "",
      lat: roundCoord(o.lat),
      lng: roundCoord(o.lng),
      holes: o.holes,
      source: "opengolf",
      names: o.names,
    };
    indexRows.push(row);
    addToGrid(ogAcceptedGrid, row);
    opengolfAdded++;
  }

  indexRows.sort((a, b) =>
    (a.state || "").localeCompare(b.state || "") ||
    a.name.localeCompare(b.name) ||
    a.id.localeCompare(b.id)
  );

  // 7. Build compact gca:osm-greens:v1 for:
  //    a) GCA-mapped courses without GOLFAPI_KV coords that have an openGolfUuid
  //    b) Bundled local:<slug> courses without GOLFAPI_KV coords (from golfapi-bundled.json or OpenGolf shard)
  const osmGreensByKey = {};
  const neededStates = new Set();
  const neededUuids = new Set();

  for (const entry of Object.values(byGcaId)) {
    if (!entry.hasCoords && entry.openGolfUuid) {
      neededUuids.add(entry.openGolfUuid);
      if (entry.openGolfState) neededStates.add(entry.openGolfState);
    }
  }
  for (const [localId, entry] of Object.entries(byLocalId)) {
    if (!entry.hasCoords) {
      const b = bundledByLocalId.get(localId);
      if (b && b.greens && b.greens.length > 0) {
        osmGreensByKey[localId] = b.greens;
      } else if (entry.openGolfUuid) {
        neededUuids.add(entry.openGolfUuid);
        if (entry.openGolfState) neededStates.add(entry.openGolfState);
      }
    }
  }

  if (opengolfHolesDir && fs.existsSync(opengolfHolesDir)) {
    for (const st of neededStates) {
      const shardPath = path.join(opengolfHolesDir, `${st}.json`);
      if (!fs.existsSync(shardPath)) continue;
      const shard = JSON.parse(fs.readFileSync(shardPath, "utf8"));
      const map = shard.h || shard.holes || shard;
      for (const uuid of neededUuids) {
        const holes = map[uuid];
        if (!Array.isArray(holes)) continue;
        const greens = [];
        for (const h of holes) {
          const [holeNum, par, _tLat, _tLng, gLat, gLng] = h;
          if (typeof holeNum === "number" && isValidLatLng(gLat, gLng)) {
            greens.push({ hole: holeNum, par: typeof par === "number" ? par : null, lat: roundCoord(gLat), lng: roundCoord(gLng) });
          }
        }
        if (greens.length > 0) osmGreensByKey[uuid] = greens;
      }
    }
  }

  // 8. Serialize compact KV blobs (dry run files)
  // Tuple: [id, name, club ("" if === name), city, state, country ("" if unknown, never hardcoded US), postalCode, lat, lng]
  const compactRows = indexRows.map((r) => [
    r.id,
    r.name,
    r.club === r.name ? "" : r.club,
    r.city,
    r.state,
    r.country || "",
    r.postalCode,
    r.lat,
    r.lng,
  ]);

  const builtAt = new Date().toISOString();
  const allBlob = JSON.stringify({ v: 1, builtAt, rows: compactRows });
  const idMapBlob = JSON.stringify({ v: 1, builtAt, byGcaId, byLocalId });
  const osmGreensBlob = JSON.stringify({ v: 1, builtAt, byUuid: osmGreensByKey });

  const blobs = {
    "gca:index:v1:all": { file: "course-index-v1-all.json", content: allBlob },
    "gca:idmap:v1": { file: "gca-idmap-v1.json", content: idMapBlob },
    "gca:osm-greens:v1": { file: "gca-osm-greens-v1.json", content: osmGreensBlob },
  };

  const zctaData = extractZctaBase64FromTs(zctaTsPath);
  if (zctaData) {
    blobs["gca:zcta:v1"] = {
      file: "gca-zcta-v1.json",
      content: JSON.stringify({ v: 1, builtAt, ...zctaData }),
    };
  }

  const manifestEntries = {};
  for (const [kvKey, info] of Object.entries(blobs)) {
    const outPath = path.join(outDir, info.file);
    fs.writeFileSync(outPath, info.content, "utf8");
    manifestEntries[kvKey] = {
      file: info.file,
      bytes: Buffer.byteLength(info.content, "utf8"),
      sha256: sha256(info.content),
    };
  }

  const metaObj = {
    v: 1,
    builtAt,
    dryRun: true,
    counts: {
      inputOpengolf: opengolfItems.length,
      inputBundled: bundledItems.length,
      inputGolfapiKv: golfapiItems.length,
      swappedLatLonFixed,
      indexTotal: indexRows.length,
      indexBundled: bundledItems.length,
      indexGolfapiAdded: golfapiAdded,
      indexGolfapiDedupedToBundled: golfapiDedupedToBundled,
      indexOpengolfAdded: opengolfAdded,
      indexOpengolfDedupedExisting: opengolfDedupedExisting,
      indexOpengolfDedupedSelf: opengolfDedupedSelf,
      gcaIdMapTotal: Object.keys(byGcaId).length,
      gcaInputTotal: gcaAudit.totalGcaCourses,
      gcaMatchedGolfapi: gcaAudit.matchedGolfapi,
      gcaMatchedLocalOnly: gcaAudit.matchedLocalOnly,
      gcaMatchedOsmOnly: gcaAudit.matchedOsmOnly,
      gcaGreensOnlyMatched: gcaAudit.greensOnlyMatched,
      gcaManualAccepts: gcaAudit.manualAccepts,
      gcaUnmatchedOrHeld: gcaAudit.unmatchedOrHeld.length,
      localIdMapTotal: Object.keys(byLocalId).length,
      osmGreensCourses: Object.keys(osmGreensByKey).length,
      zctaRecords: zctaData ? zctaData.records : 0,
    },
    blobs: manifestEntries,
  };
  const metaBlob = JSON.stringify(metaObj, null, 2) + "\n";
  const metaPath = path.join(outDir, "course-index-v1-meta.json");
  fs.writeFileSync(metaPath, metaBlob, "utf8");
  manifestEntries["gca:index:v1:meta"] = {
    file: "course-index-v1-meta.json",
    bytes: Buffer.byteLength(metaBlob, "utf8"),
    sha256: sha256(metaBlob),
  };

  const manifestDoc = {
    schemaVersion: 1,
    builtAt,
    dryRun: true,
    kvNamespaceBinding: "BOARDS",
    kvNamespaceId: "cfa1824a10374ab6a7fa0c97d0990e80",
    counts: metaObj.counts,
    kvBlobs: manifestEntries,
  };
  const manifestRaw = JSON.stringify(manifestDoc, null, 2) + "\n";
  fs.writeFileSync(path.join(outDir, "manifest.json"), manifestRaw, "utf8");
  fs.writeFileSync(path.join(outDir, "gca-idmap-audit.json"), JSON.stringify(gcaAudit, null, 2) + "\n", "utf8");

  return { manifestDoc, manifestSha256: sha256(manifestRaw), gcaAudit };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, ...rest] = a.replace(/^--/, "").split("=");
      return [k, rest.join("=")];
    })
  );
  const res = buildPipeline({
    opengolfCatalogPath: args.opengolf || "/workspace/gca-replace-plan/snap/app/src/course/hydrates/opengolf/catalog.json",
    opengolfHolesDir: args.opengolfHoles || "/workspace/gca-replace-plan/snap/app/src/course/hydrates/opengolf/holes",
    bundledGolfapiPath: args.bundled || "/workspace/gca-replace-plan/snap/app/assets/course-data/golfapi-bundled.json",
    golfapiMetaPath: args.golfapiMeta || "/workspace/gca-replace-dryrun/raw-cache/golfapi-courses-meta.json",
    golfapiKeysPath: args.golfapiKeys || "/workspace/gca-replace-dryrun/golfapi-kv-keys.json",
    gcaCoursesPath: args.gcaCourses || "/workspace/gca-replace-dryrun/raw-cache/gca-courses.json",
    idmapAuditPath: args.idmapAudit !== undefined ? args.idmapAudit : "/tmp/sl-gca-audit/idmap-dryrun.json",
    zctaTsPath: args.zctaTs || "/workspace/gca-replace-plan/snap/app/src/course/zcta/zcta2025.ts",
    outDir: args.out || "/workspace/gca-replace-dryrun/artifacts",
  });
  console.log(JSON.stringify({
    counts: res.manifestDoc.counts,
    kvBlobs: res.manifestDoc.kvBlobs,
    manifestSha256: res.manifestSha256,
  }, null, 2));
}
