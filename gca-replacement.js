/**
 * Worker-side Golf Courses API (GCA) replacement.
 *
 * Serves /gca/v1/courses, /gca/v1/courses/{id}, and /gca/v1/courses/{id}/green-centers
 * in 100% backward-compatible GCA JSON shapes from our own KV artifacts:
 *   - BOARDS: gca:index:v1:all, gca:idmap:v1, gca:osm-greens:v1
 *   - GOLFAPI_KV: golfapi:permanent:course:{id}, golfapi:permanent:coordinates:{id} (0 credits, read-only)
 *
 * Controlled by env.GCA_SOURCE: "gca" (default kill switch) | "shadow" | "own".
 * Never calls paid golfapi endpoints and never writes to KV.
 */

const EARTH_RADIUS_M = 6371000;
const DEFAULT_NEARBY_RADIUS_KM = 64.37376; // 40 miles
const MAX_NEARBY_RADIUS_KM = 100;
const MAX_SEARCH_RESULTS = 50;
const MAX_STATE_RESULTS = 200;
const MAX_NEARBY_RESULTS = 100;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CLIENT_MAX_AGE = 300;
const NEGATIVE_MAX_AGE = 300;

const STRIP_WORDS = new Set(["golf", "club", "cc", "course", "the", "links"]);

const US_STATE_BY_NAME = {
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
const VALID_STATE_CODES = new Set(Object.values(US_STATE_BY_NAME));

const STATE_NAME_BY_CODE = Object.fromEntries(
  Object.entries(US_STATE_BY_NAME).map(([name, code]) => [
    code,
    name.replace(/\b\w/g, (ch) => ch.toUpperCase()),
  ])
);

let indexCache = null;
let idMapCache = null;
let osmGreensCache = null;

export function resetGcaReplacementCachesForTests() {
  indexCache = null;
  idMapCache = null;
  osmGreensCache = null;
}

export function readGcaSource(env) {
  const raw = typeof env?.GCA_SOURCE === "string" ? env.GCA_SOURCE.trim().toLowerCase() : "";
  if (raw === "own" || raw === "shadow" || raw === "gca") return raw;
  return "gca";
}

export function normalizeCourseName(name) {
  if (typeof name !== "string") return "";
  const spaced = name
    .toLowerCase()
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
    if (word.length === 1) letters += word;
    else {
      flush();
      if (word) folded.push(word);
    }
  }
  flush();
  return folded.filter((w) => !STRIP_WORDS.has(w)).join(" ");
}

function isValidLatLng(lat, lng) {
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

function toFiniteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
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

function parseStateQuery(q) {
  const t = q.trim();
  if (!t) return null;
  const upper = t.toUpperCase();
  if (upper.length === 2 && VALID_STATE_CODES.has(upper)) return upper;
  return US_STATE_BY_NAME[t.toLowerCase()] || null;
}

function parseUsZip(q) {
  const m = /^(\d{5})(?:-\d{4})?$/.exec(q.trim());
  return m ? m[1] : null;
}

function normalizeText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hydrateIndexRows(rawRows) {
  if (!Array.isArray(rawRows)) return [];
  const out = [];
  for (const r of rawRows) {
    if (!Array.isArray(r) || r.length < 9) continue;
    const [id, name, clubRaw, city, state, countryRaw, postalCode, lat, lng] = r;
    if (!id || !name) continue;
    const club = clubRaw || name;
    const country = countryRaw || "US";
    out.push({
      id: String(id),
      name: String(name),
      club: String(club),
      city: String(city || ""),
      state: String(state || ""),
      country: String(country),
      postalCode: String(postalCode || ""),
      lat: typeof lat === "number" && Number.isFinite(lat) ? lat : null,
      lng: typeof lng === "number" && Number.isFinite(lng) ? lng : null,
      normName: normalizeCourseName(String(name)),
      normClub: normalizeCourseName(String(club)),
      rawName: normalizeText(name),
      rawClub: normalizeText(club),
      rawCity: normalizeText(city),
      stateCode: String(state || "").toUpperCase(),
    });
  }
  return out;
}

async function readJsonFromKv(kv, key) {
  if (!kv || typeof kv.get !== "function") return null;
  const raw = await kv.get(key);
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function loadCourseIndex(boards) {
  const now = Date.now();
  if (indexCache && now - indexCache.loadedAt < CACHE_TTL_MS && indexCache.boards === boards) {
    return indexCache.rows;
  }
  const doc = await readJsonFromKv(boards, "gca:index:v1:all");
  const rows = doc && Array.isArray(doc.rows) ? hydrateIndexRows(doc.rows) : [];
  indexCache = { boards, loadedAt: now, rows };
  return rows;
}

async function loadGcaIdMap(boards) {
  const now = Date.now();
  if (idMapCache && now - idMapCache.loadedAt < CACHE_TTL_MS && idMapCache.boards === boards) {
    return idMapCache.byGcaId;
  }
  const doc = await readJsonFromKv(boards, "gca:idmap:v1");
  const byGcaId = doc && doc.byGcaId && typeof doc.byGcaId === "object" ? doc.byGcaId : {};
  idMapCache = { boards, loadedAt: now, byGcaId };
  return byGcaId;
}

async function loadOsmGreens(boards) {
  const now = Date.now();
  if (osmGreensCache && now - osmGreensCache.loadedAt < CACHE_TTL_MS && osmGreensCache.boards === boards) {
    return osmGreensCache.byUuid;
  }
  const doc = await readJsonFromKv(boards, "gca:osm-greens:v1");
  const byUuid = doc && doc.byUuid && typeof doc.byUuid === "object" ? doc.byUuid : {};
  osmGreensCache = { boards, loadedAt: now, byUuid };
  return byUuid;
}

function formatSearchRow(row, distanceMeters) {
  const idOut = /^\d+$/.test(row.id) ? Number(row.id) : row.id;
  const out = {
    id: idOut,
    name: row.name,
    club: row.club,
    city: row.city || null,
    state: STATE_NAME_BY_CODE[row.stateCode] || row.state || null,
    country: row.country || "US",
    latitude: row.lat,
    longitude: row.lng,
  };
  if (typeof distanceMeters === "number" && Number.isFinite(distanceMeters)) {
    out.distance_meters = Math.round(distanceMeters);
  }
  return out;
}

export function searchCourseIndex(rows, rawQuery) {
  const q = typeof rawQuery === "string" ? rawQuery.trim() : "";
  if (!q || !Array.isArray(rows) || rows.length === 0) return [];

  // 1. State-only query (e.g. "AR" or "Arkansas")
  const stateCode = parseStateQuery(q);
  if (stateCode) {
    const matched = [];
    for (const row of rows) {
      if (row.stateCode === stateCode) matched.push(formatSearchRow(row));
    }
    matched.sort((a, b) => a.name.localeCompare(b.name));
    return matched.slice(0, MAX_STATE_RESULTS);
  }

  // 2. US ZIP query (5 digits or ZIP+4)
  const zip = parseUsZip(q);
  if (zip) {
    const exact = [];
    const scf = [];
    const zip3 = zip.slice(0, 3);
    for (const row of rows) {
      if (!row.postalCode) continue;
      if (row.postalCode.startsWith(zip)) exact.push(formatSearchRow(row));
      else if (row.postalCode.startsWith(zip3)) scf.push(formatSearchRow(row));
    }
    exact.sort((a, b) => a.name.localeCompare(b.name));
    if (exact.length > 0) return exact.slice(0, MAX_SEARCH_RESULTS);
    scf.sort((a, b) => a.name.localeCompare(b.name));
    return scf.slice(0, MAX_SEARCH_RESULTS);
  }

  // 3. General name / club / city search
  const normQ = normalizeCourseName(q);
  const rawQ = normalizeText(q);
  const tokens = rawQ.split(" ").filter((t) => t.length > 0);
  if (tokens.length === 0) return [];

  const scored = [];
  for (const row of rows) {
    let score = 0;
    if (normQ && (row.normName === normQ || row.normClub === normQ)) {
      score = 1000;
    } else if (row.rawName === rawQ || row.rawClub === rawQ) {
      score = 950;
    } else if (normQ && (row.normName.startsWith(normQ) || row.normClub.startsWith(normQ))) {
      score = 800;
    } else if (row.rawName.startsWith(rawQ) || row.rawClub.startsWith(rawQ)) {
      score = 750;
    } else if (normQ && (row.normName.includes(normQ) || row.normClub.includes(normQ))) {
      score = 600;
    } else if (row.rawName.includes(rawQ) || row.rawClub.includes(rawQ)) {
      score = 550;
    } else {
      const hay = `${row.rawName} ${row.rawClub} ${row.rawCity} ${row.stateCode.toLowerCase()} ${row.postalCode}`;
      let matchedTokens = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) matchedTokens++;
      }
      if (matchedTokens === tokens.length) {
        score = 300 + (row.rawCity.includes(rawQ) ? 50 : 0);
      }
    }
    if (score > 0) {
      scored.push({ score, row });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.row.name.localeCompare(b.row.name));
  return scored.slice(0, MAX_SEARCH_RESULTS).map((s) => formatSearchRow(s.row));
}

export function nearbyCourseIndex(rows, lat, lng, radiusKmRaw) {
  if (!isValidLatLng(lat, lng) || !Array.isArray(rows) || rows.length === 0) return [];
  const radiusKm =
    typeof radiusKmRaw === "number" && Number.isFinite(radiusKmRaw) && radiusKmRaw > 0
      ? Math.min(radiusKmRaw, MAX_NEARBY_RADIUS_KM)
      : DEFAULT_NEARBY_RADIUS_KM;
  const maxMeters = radiusKm * 1000;
  // Quick bounding-box prefilter before haversine
  const latDelta = radiusKm / 110.574 + 0.05;
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
  const lngDelta = radiusKm / (111.32 * cosLat) + 0.05;

  const hits = [];
  for (const row of rows) {
    if (row.lat == null || row.lng == null) continue;
    if (Math.abs(row.lat - lat) > latDelta || Math.abs(row.lng - lng) > lngDelta) continue;
    const distM = haversineMeters(lat, lng, row.lat, row.lng);
    if (distM <= maxMeters) {
      hits.push({ distM, row });
    }
  }
  hits.sort((a, b) => a.distM - b.distM || a.row.name.localeCompare(b.row.name));
  return hits.slice(0, MAX_NEARBY_RESULTS).map((h) => formatSearchRow(h.row, h.distM));
}

function unwrapGolfapiKvEnvelope(raw) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  let outer;
  try {
    outer = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!outer || typeof outer !== "object") return null;
  if (typeof outer.body === "string") {
    try {
      return JSON.parse(outer.body);
    } catch {
      return null;
    }
  }
  return outer;
}

function positiveIntOrNull(v, min, max) {
  const n = toFiniteNumber(v);
  if (n == null || !Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function positiveNumOrNull(v) {
  const n = toFiniteNumber(v);
  if (n == null || n <= 0) return null;
  return n;
}

export function translateGolfapiCourseToGcaDetail(courseIdOut, golfapiCourse, greenCentersAvailable) {
  if (!golfapiCourse || typeof golfapiCourse !== "object") return null;
  const numHoles = positiveIntOrNull(golfapiCourse.numHoles, 1, 18) || 18;
  const parsMen = Array.isArray(golfapiCourse.parsMen) ? golfapiCourse.parsMen : [];
  const indexesMen = Array.isArray(golfapiCourse.indexesMen) ? golfapiCourse.indexesMen : [];
  const indexesWomen = Array.isArray(golfapiCourse.indexesWomen) ? golfapiCourse.indexesWomen : [];
  const rawTees = Array.isArray(golfapiCourse.tees) ? golfapiCourse.tees : [];

  const teeboxes = [];
  for (const tee of rawTees) {
    if (!tee || typeof tee !== "object") continue;
    const name = typeof tee.teeName === "string" ? tee.teeName.trim() : "";
    if (!name) continue;
    const holes = [];
    let totalYards = 0;
    let hasAnyYards = false;
    for (let h = 1; h <= numHoles; h++) {
      const par = positiveIntOrNull(parsMen[h - 1], 3, 6);
      const yards = positiveIntOrNull(tee[`length${h}`], 1, 999);
      const handicap = positiveIntOrNull(indexesMen[h - 1], 1, 18);
      const handicapWomen = positiveIntOrNull(indexesWomen[h - 1], 1, 18);
      if (yards != null) {
        totalYards += yards;
        hasAnyYards = true;
      }
      const holeObj = { hole: h };
      if (par != null) holeObj.par = par;
      if (yards != null) holeObj.yards = yards;
      if (handicap != null) holeObj.handicap = handicap;
      if (handicapWomen != null) holeObj.handicap_women = handicapWomen;
      holes.push(holeObj);
    }
    const ratingMen = positiveNumOrNull(tee.courseRatingMen);
    const slopeMen = positiveIntOrNull(tee.slopeMen, 55, 155);
    const ratingWomen = positiveNumOrNull(tee.courseRatingWomen);
    const slopeWomen = positiveIntOrNull(tee.slopeWomen, 55, 155);

    const box = { name, holes };
    if (ratingMen != null) box.rating = ratingMen;
    if (slopeMen != null) box.slope = slopeMen;
    // Omit missing/zero women values (never zero them!)
    if (ratingWomen != null) box.rating_women = ratingWomen;
    if (slopeWomen != null) box.slope_women = slopeWomen;
    if (hasAnyYards) box.total_yards = totalYards;
    teeboxes.push(box);
  }

  const clubName = String(golfapiCourse.clubName || "").trim();
  const courseName = String(golfapiCourse.courseName || "").trim();
  const displayName = courseName || clubName || String(courseIdOut);
  const lat = toFiniteNumber(golfapiCourse.latitude);
  const lng = toFiniteNumber(golfapiCourse.longitude);
  const stateRaw = String(golfapiCourse.state || "").trim();
  const stateCode = stateRaw.toUpperCase();
  const stateDisplay = STATE_NAME_BY_CODE[stateCode] || stateRaw || null;
  const countryRaw = String(golfapiCourse.country || "").trim();
  const isUs = !countryRaw || /^(us|usa|united states)$/i.test(countryRaw);

  const idVal = /^\d+$/.test(String(courseIdOut)) ? Number(courseIdOut) : String(courseIdOut);

  return {
    data: {
      id: idVal,
      name: displayName,
      club: clubName || displayName,
      address: golfapiCourse.address || null,
      postal_code: golfapiCourse.postalCode || null,
      phone: golfapiCourse.telephone || null,
      website: golfapiCourse.website || null,
      location: {
        city: golfapiCourse.city || null,
        state: stateDisplay,
        country: isUs
          ? { name: "United States", iso2: "US" }
          : { name: countryRaw, iso2: countryRaw.slice(0, 2).toUpperCase() },
      },
      coordinates:
        lat != null && lng != null && isValidLatLng(lat, lng)
          ? { latitude: lat, longitude: lng }
          : null,
      scorecard: {
        hole_count: numHoles,
        teeboxes,
      },
      green_centers_available: Boolean(greenCentersAvailable),
    },
  };
}

export function translateGolfapiCoordsToGcaGreens(golfapiCoords) {
  if (!golfapiCoords || typeof golfapiCoords !== "object") return [];
  const points = Array.isArray(golfapiCoords.coordinates) ? golfapiCoords.coordinates : [];
  const byHole = new Map();
  for (const pt of points) {
    if (!pt || typeof pt !== "object") continue;
    // poi === 1 is green; location: 1 = front, 2 = center, 3 = back
    if (Number(pt.poi) !== 1) continue;
    const hole = positiveIntOrNull(pt.hole, 1, 18);
    const lat = toFiniteNumber(pt.latitude);
    const lng = toFiniteNumber(pt.longitude);
    if (hole == null || lat == null || lng == null || !isValidLatLng(lat, lng)) continue;
    let rec = byHole.get(hole);
    if (!rec) {
      rec = { hole };
      byHole.set(hole, rec);
    }
    const loc = Number(pt.location);
    if (loc === 2) {
      rec.lat = lat;
      rec.lng = lng;
    } else if (loc === 1) {
      rec.front = { lat, lng };
    } else if (loc === 3) {
      rec.back = { lat, lng };
    }
  }
  const out = [];
  for (const rec of byHole.values()) {
    // Never invent a center point if location 2 is absent
    if (typeof rec.lat === "number" && typeof rec.lng === "number") {
      out.push(rec);
    }
  }
  out.sort((a, b) => a.hole - b.hole);
  return out;
}

function buildOsmFallbackDetail(courseIdOut, indexRow, osmGreens) {
  const idVal = /^\d+$/.test(String(courseIdOut)) ? Number(courseIdOut) : String(courseIdOut);
  const holes = Array.isArray(osmGreens)
    ? osmGreens
        .map((g) => {
          const h = { hole: g.hole };
          if (typeof g.par === "number" && g.par >= 3 && g.par <= 6) h.par = g.par;
          return h;
        })
        .sort((a, b) => a.hole - b.hole)
    : [];
  const holeCount = holes.length > 9 ? 18 : holes.length > 0 ? holes.length : 18;
  return {
    data: {
      id: idVal,
      name: indexRow?.name || String(courseIdOut),
      club: indexRow?.club || indexRow?.name || String(courseIdOut),
      address: null,
      postal_code: indexRow?.postalCode || null,
      location: {
        city: indexRow?.city || null,
        state: indexRow ? STATE_NAME_BY_CODE[indexRow.stateCode] || indexRow.state || null : null,
        country: { name: "United States", iso2: indexRow?.country || "US" },
      },
      coordinates:
        indexRow && indexRow.lat != null && indexRow.lng != null
          ? { latitude: indexRow.lat, longitude: indexRow.lng }
          : null,
      scorecard: {
        hole_count: holeCount,
        teeboxes: holes.length > 0 ? [{ name: "Default", holes }] : [],
      },
      green_centers_available: Array.isArray(osmGreens) && osmGreens.length > 0,
    },
  };
}

function jsonResponse(status, bodyObj, cors, maxAge) {
  return new Response(JSON.stringify(bodyObj), {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/json",
      "Cache-Control": maxAge ? `public, max-age=${maxAge}` : "no-store",
    },
  });
}

async function resolveCourseTarget(id, boards) {
  if (id.startsWith("gapi:")) {
    return { golfapiId: id.slice(5), openGolfUuid: null, localId: null };
  }
  if (id.startsWith("local:opengolf:")) {
    return { golfapiId: null, openGolfUuid: id.slice("local:opengolf:".length), localId: id };
  }
  const idMap = await loadGcaIdMap(boards);
  const entry = idMap[id];
  if (!entry || typeof entry !== "object") return null;
  return {
    golfapiId: typeof entry.golfapiId === "string" ? entry.golfapiId : null,
    openGolfUuid: typeof entry.openGolfUuid === "string" ? entry.openGolfUuid : null,
    localId: typeof entry.localId === "string" ? entry.localId : null,
  };
}

export async function handleGcaOwn({ parsed, url, env, cors, presentGcaCourseBody }) {
  const boards = env && env.BOARDS;
  if (!boards || typeof boards.get !== "function") {
    return jsonResponse(503, { error: "boards_not_configured" }, cors, 0);
  }

  // 1. Search or Nearby (/gca/v1/courses)
  if (parsed.kind === "search") {
    const rows = await loadCourseIndex(boards);
    const lat = toFiniteNumber(url.searchParams.get("lat"));
    const lng = toFiniteNumber(url.searchParams.get("lng"));
    if (lat != null && lng != null) {
      const radiusKm = toFiniteNumber(url.searchParams.get("radius"));
      const data = nearbyCourseIndex(rows, lat, lng, radiusKm);
      return jsonResponse(200, { data }, cors, CLIENT_MAX_AGE);
    }
    const q = url.searchParams.get("q") || "";
    const data = searchCourseIndex(rows, q);
    return jsonResponse(200, { data }, cors, CLIENT_MAX_AGE);
  }

  // 2. Detail (/gca/v1/courses/{id})
  if (parsed.kind === "course") {
    const id = parsed.id;
    const target = await resolveCourseTarget(id, boards);
    if (!target) {
      return jsonResponse(404, { error: "not_found" }, cors, NEGATIVE_MAX_AGE);
    }

    const golfapiKv = env && env.GOLFAPI_KV;
    if (target.golfapiId && golfapiKv && typeof golfapiKv.get === "function") {
      const rawCourse = await golfapiKv.get(`golfapi:permanent:course:${target.golfapiId}`);
      const courseObj = unwrapGolfapiKvEnvelope(rawCourse);
      if (courseObj) {
        const rawCoords = await golfapiKv.get(`golfapi:permanent:coordinates:${target.golfapiId}`);
        const hasGolfapiGreens = Boolean(
          rawCoords && translateGolfapiCoordsToGcaGreens(unwrapGolfapiKvEnvelope(rawCoords)).length > 0
        );
        let hasGreens = hasGolfapiGreens;
        if (!hasGreens && target.openGolfUuid) {
          const osmGreensMap = await loadOsmGreens(boards);
          hasGreens = Boolean(osmGreensMap[target.openGolfUuid]?.length);
        }
        const detail = translateGolfapiCourseToGcaDetail(id, courseObj, hasGreens);
        const rawJson = JSON.stringify(detail);
        const presented =
          typeof presentGcaCourseBody === "function"
            ? presentGcaCourseBody("course", id, rawJson, "application/json")
            : rawJson;
        return new Response(presented, {
          status: 200,
          headers: {
            ...cors,
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${CLIENT_MAX_AGE}`,
          },
        });
      }
    }

    // Fallback to OSM-only metadata if mapped to an OpenGolf course
    if (target.openGolfUuid || target.localId) {
      const [rows, osmGreensMap] = await Promise.all([
        loadCourseIndex(boards),
        target.openGolfUuid ? loadOsmGreens(boards) : Promise.resolve({}),
      ]);
      const indexRow = rows.find((r) => r.id === target.localId || r.id === id) || null;
      const osmGreens = target.openGolfUuid ? osmGreensMap[target.openGolfUuid] || null : null;
      if (indexRow || osmGreens) {
        const detail = buildOsmFallbackDetail(id, indexRow, osmGreens);
        const rawJson = JSON.stringify(detail);
        const presented =
          typeof presentGcaCourseBody === "function"
            ? presentGcaCourseBody("course", id, rawJson, "application/json")
            : rawJson;
        return new Response(presented, {
          status: 200,
          headers: {
            ...cors,
            "Content-Type": "application/json",
            "Cache-Control": `public, max-age=${CLIENT_MAX_AGE}`,
          },
        });
      }
    }

    return jsonResponse(404, { error: "not_found" }, cors, NEGATIVE_MAX_AGE);
  }

  // 3. Green centers (/gca/v1/courses/{id}/green-centers)
  if (parsed.kind === "green-centers") {
    const id = parsed.id;
    const target = await resolveCourseTarget(id, boards);
    if (!target) {
      return jsonResponse(404, { error: "not_found" }, cors, NEGATIVE_MAX_AGE);
    }

    const golfapiKv = env && env.GOLFAPI_KV;
    if (target.golfapiId && golfapiKv && typeof golfapiKv.get === "function") {
      const rawCoords = await golfapiKv.get(`golfapi:permanent:coordinates:${target.golfapiId}`);
      const coordsObj = unwrapGolfapiKvEnvelope(rawCoords);
      const greens = translateGolfapiCoordsToGcaGreens(coordsObj);
      if (greens.length > 0) {
        return jsonResponse(200, { data: greens }, cors, CLIENT_MAX_AGE);
      }
    }

    if (target.openGolfUuid) {
      const osmGreensMap = await loadOsmGreens(boards);
      const osmGreens = osmGreensMap[target.openGolfUuid];
      if (Array.isArray(osmGreens) && osmGreens.length > 0) {
        const data = osmGreens.map((g) => ({ hole: g.hole, lat: g.lat, lng: g.lng }));
        return jsonResponse(200, { data }, cors, CLIENT_MAX_AGE);
      }
    }

    return jsonResponse(404, { error: "not_found" }, cors, NEGATIVE_MAX_AGE);
  }

  return jsonResponse(404, { error: "unknown_route" }, cors, 0);
}

/**
 * Computes a compact shadow diff record between the live GCA response and the
 * replacement response without throwing or mutating the returned GCA response.
 */
export async function buildShadowDiff({ parsed, url, gcaResponse, ownResponse, gcaMs, ownMs }) {
  const route =
    parsed.kind === "search"
      ? url.searchParams.has("lat") && url.searchParams.has("lng")
        ? "nearby"
        : "search"
      : parsed.kind;
  const record = {
    route,
    id: parsed.id || null,
    gcaStatus: gcaResponse ? gcaResponse.status : null,
    ownStatus: ownResponse ? ownResponse.status : null,
    gcaMs: Math.round(gcaMs),
    ownMs: Math.round(ownMs),
  };
  try {
    const gcaJson = gcaResponse && gcaResponse.status === 200 ? await gcaResponse.clone().json() : null;
    const ownJson = ownResponse && ownResponse.status === 200 ? await ownResponse.clone().json() : null;
    if (route === "search" || route === "nearby") {
      const gRows = Array.isArray(gcaJson?.data) ? gcaJson.data : [];
      const oRows = Array.isArray(ownJson?.data) ? ownJson.data : [];
      record.gcaCount = gRows.length;
      record.ownCount = oRows.length;
      const oTop10Norm = new Set(oRows.slice(0, 10).map((r) => normalizeCourseName(r?.name || "")));
      const gTop1 = gRows[0] ? normalizeCourseName(gRows[0].name || "") : "";
      const oTop1 = oRows[0] ? normalizeCourseName(oRows[0].name || "") : "";
      record.top1Match = Boolean(gTop1 && oTop1 && (gTop1 === oTop1 || gTop1.includes(oTop1) || oTop1.includes(gTop1)));
      let overlap = 0;
      for (const r of gRows.slice(0, 5)) {
        const n = normalizeCourseName(r?.name || "");
        if (n && oTop10Norm.has(n)) overlap++;
      }
      record.top5Overlap = overlap;
    } else if (route === "course") {
      const gTees = Array.isArray(gcaJson?.data?.scorecard?.teeboxes) ? gcaJson.data.scorecard.teeboxes : [];
      const oTees = Array.isArray(ownJson?.data?.scorecard?.teeboxes) ? ownJson.data.scorecard.teeboxes : [];
      record.gcaTees = gTees.length;
      record.ownTees = oTees.length;
      let parMismatches = 0;
      const gHoles = gTees[0]?.holes || [];
      const oHolesByNum = new Map((oTees[0]?.holes || []).map((h) => [h.hole, h]));
      for (const gh of gHoles) {
        const oh = oHolesByNum.get(gh.hole);
        if (oh && typeof gh.par === "number" && typeof oh.par === "number" && gh.par !== oh.par) {
          parMismatches++;
        }
      }
      record.parMismatches = parMismatches;
    } else if (route === "green-centers") {
      const gPts = Array.isArray(gcaJson?.data) ? gcaJson.data : [];
      const oPts = Array.isArray(ownJson?.data) ? ownJson.data : [];
      record.gcaHoles = gPts.length;
      record.ownHoles = oPts.length;
      const oByHole = new Map(oPts.map((p) => [p.hole, p]));
      const dists = [];
      for (const gp of gPts) {
        const op = oByHole.get(gp.hole);
        if (op && isValidLatLng(gp.lat, gp.lng) && isValidLatLng(op.lat, op.lng)) {
          dists.push(haversineMeters(gp.lat, gp.lng, op.lat, op.lng));
        }
      }
      if (dists.length > 0) {
        dists.sort((a, b) => a - b);
        record.medianDistM = Math.round(dists[Math.floor(dists.length / 2)]);
      }
    }
  } catch {
    record.diffError = true;
  }
  return record;
}
