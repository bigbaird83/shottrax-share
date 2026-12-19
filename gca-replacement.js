/**
 * Worker-side Golf Courses API (GCA) replacement.
 *
 * Serves /gca/v1/courses, /gca/v1/courses/{id}, and /gca/v1/courses/{id}/green-centers
 * in 100% backward-compatible GCA JSON shapes from our own KV artifacts:
 *   - BOARDS: gca:index:v1:all, gca:idmap:v1, gca:osm-greens:v1, gca:zcta:v1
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
const MAX_NEARBY_RESULTS = 500;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CLIENT_MAX_AGE = 300;
const NEGATIVE_MAX_AGE = 300;
const ZCTA_RECORD_BYTES = 12;
const EXACT_NAME_TIER_MIN = 1000;
const TOWN_BOOST = 140;
const TOWN_BOOST_CAP = 1019;

const STRIP_WORDS = new Set([
  "golf", "club", "cc", "gc", "gcc", "course", "the", "links",
  "country", "at", "of", "and", "resort",
]);

const COURSE_QUALIFIERS = new Set([
  "east", "west", "north", "south",
  "red", "blue", "gold", "white", "black", "green", "silver", "orange", "yellow",
  "champions", "championship", "executive", "par3", "founders", "legends",
  "stadium", "valley", "lakes", "oaks", "honors", "chairmans", "old",
  "upper", "lower", "new", "original", "classic", "tournament",
  "no1", "no2", "no3", "no4", "no5", "no6", "no7", "no8", "no9",
]);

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
let zctaCache = null;

export function resetGcaReplacementCachesForTests() {
  indexCache = null;
  idMapCache = null;
  osmGreensCache = null;
  zctaCache = null;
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
    .replace(/['’]/g, "")
    .replace(/&/g, " ")
    .replace(/#\s*(\d+)/g, " no$1 ")
    .replace(/\bno\.?\s*(\d+)/g, " no$1 ")
    .replace(/\bnumber\s*(\d+)/g, " no$1 ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/linkstm\b/g, "links").replace(/\bcountry club\b/g, " ")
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

function extractQualifiers(normStr) {
  if (!normStr) return new Set();
  const out = new Set();
  for (const t of normStr.split(" ")) {
    if (COURSE_QUALIFIERS.has(t)) out.add(t);
  }
  return out;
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
    .replace(/['’]/g, "")
    .replace(/linkstm\b/g, "links")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const tokenDfCache = new WeakMap();
function tokenDfFor(rows) {
  let df = tokenDfCache.get(rows);
  if (!df) {
    df = new Map();
    for (const r of rows) for (const t of r.normTokens) df.set(t, (df.get(t) || 0) + 1);
    tokenDfCache.set(rows, df);
  }
  return df;
}

function hydrateIndexRows(rawRows) {
  if (!Array.isArray(rawRows)) return [];
  const out = [];
  for (const r of rawRows) {
    if (!Array.isArray(r) || r.length < 9) continue;
    const [id, name, clubRaw, city, state, countryRaw, postalCode, lat, lng] = r;
    if (!id || !name) continue;
    const club = clubRaw || name;
    const country = typeof countryRaw === "string" ? countryRaw : "";
    const stateCode = String(state || "").toUpperCase();
    const stateName = STATE_NAME_BY_CODE[stateCode] || String(state || "");
    const normName = normalizeCourseName(String(name));
    const normClub = normalizeCourseName(String(club));
    const normCombined = normClub && normClub !== normName ? `${normClub} ${normName}` : normName;
    const normTokens = Array.from(new Set(normCombined.split(" ").filter(Boolean)));
    const qualifiers = extractQualifiers(normCombined);
    out.push({
      id: String(id),
      name: String(name),
      club: String(club),
      city: String(city || ""),
      state: String(state || ""),
      stateCode,
      stateNameLower: stateName.toLowerCase(),
      country,
      postalCode: String(postalCode || ""),
      lat: typeof lat === "number" && Number.isFinite(lat) ? lat : null,
      lng: typeof lng === "number" && Number.isFinite(lng) ? lng : null,
      normName,
      normClub,
      normCombined,
      normTokens,
      qualifiers,
      rawName: normalizeText(name),
      rawClub: normalizeText(club),
      rawCity: normalizeText(city),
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
  if (rows.length > 0) {
    indexCache = { boards, loadedAt: now, rows };
  }
  return rows;
}

async function loadGcaIdMap(boards) {
  const now = Date.now();
  if (idMapCache && now - idMapCache.loadedAt < CACHE_TTL_MS && idMapCache.boards === boards) {
    return idMapCache.doc;
  }
  const doc = await readJsonFromKv(boards, "gca:idmap:v1");
  const parsed = {
    byGcaId: doc && doc.byGcaId && typeof doc.byGcaId === "object" ? doc.byGcaId : {},
    byLocalId: doc && doc.byLocalId && typeof doc.byLocalId === "object" ? doc.byLocalId : {},
  };
  if (doc) {
    idMapCache = { boards, loadedAt: now, doc: parsed };
  }
  return parsed;
}

async function loadOsmGreens(boards) {
  const now = Date.now();
  if (osmGreensCache && now - osmGreensCache.loadedAt < CACHE_TTL_MS && osmGreensCache.boards === boards) {
    return osmGreensCache.byUuid;
  }
  const doc = await readJsonFromKv(boards, "gca:osm-greens:v1");
  const byUuid = doc && doc.byUuid && typeof doc.byUuid === "object" ? doc.byUuid : {};
  if (doc) {
    osmGreensCache = { boards, loadedAt: now, byUuid };
  }
  return byUuid;
}

function decodeBase64ToBytes(b64) {
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function loadZctaTable(boards) {
  const now = Date.now();
  if (zctaCache && now - zctaCache.loadedAt < CACHE_TTL_MS && zctaCache.boards === boards) {
    return zctaCache.table;
  }
  const doc = await readJsonFromKv(boards, "gca:zcta:v1");
  if (!doc || typeof doc.b64 !== "string" || !Number.isInteger(doc.records)) return null;
  try {
    const bytes = decodeBase64ToBytes(doc.b64);
    if (bytes.length !== doc.records * ZCTA_RECORD_BYTES) return null;
    const table = {
      records: doc.records,
      view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    };
    zctaCache = { boards, loadedAt: now, table };
    return table;
  } catch {
    return null;
  }
}

export function lookupZctaCenter(zctaTable, zip5) {
  if (!zctaTable || !zip5) return null;
  const key = Number(zip5);
  if (!Number.isInteger(key)) return null;
  const { view, records } = zctaTable;
  let lo = 0;
  let hi = records - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const at = view.getUint32(mid * ZCTA_RECORD_BYTES, true);
    if (at === key) {
      const lat = view.getInt32(mid * ZCTA_RECORD_BYTES + 4, true) / 1e6;
      const lng = view.getInt32(mid * ZCTA_RECORD_BYTES + 8, true) / 1e6;
      return isValidLatLng(lat, lng) ? { lat, lng } : null;
    }
    if (at < key) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}

function formatSearchRow(row, distanceMeters) {
  const idOut = /^\d+$/.test(row.id) ? Number(row.id) : row.id;
  const out = {
    id: idOut,
    name: row.name,
    club: row.club,
    city: row.city || null,
    state: STATE_NAME_BY_CODE[row.stateCode] || row.state || null,
    country: row.country || null,
    latitude: row.lat,
    longitude: row.lng,
  };
  if (typeof distanceMeters === "number" && Number.isFinite(distanceMeters)) {
    out.distance_meters = Math.round(distanceMeters);
  }
  return out;
}

function editDistanceAtMost1(a, b) {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else {
      diffs++;
      if (diffs > 1) return false;
      if (la > lb) i++;
      else if (lb > la) j++;
      else {
        i++;
        j++;
      }
    }
  }
  return true;
}

function tokenMatchesRow(tok, rowTokens) {
  for (const rt of rowTokens) {
    if (rt === tok) return 2;
    if (tok.length >= 3 && rt.startsWith(tok)) return 1.5;
    if (tok.length >= 5 && rt.length >= 5 && editDistanceAtMost1(tok, rt)) return 1.2;
  }
  return 0;
}

export function searchCourseIndex(rows, rawQuery, zctaTable = null) {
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
    const center = lookupZctaCenter(zctaTable, zip);
    if (center) {
      const exactZip = [];
      const nearby40 = [];
      const nearby64 = [];
      const latDelta = 64.5 / 110.574 + 0.05;
      const cosLat = Math.max(0.1, Math.cos((center.lat * Math.PI) / 180));
      const lngDelta = 64.5 / (111.32 * cosLat) + 0.05;
      for (const row of rows) {
        const isExactZip = row.postalCode && row.postalCode.startsWith(zip);
        let distM = null;
        if (row.lat != null && row.lng != null) {
          if (isExactZip || (Math.abs(row.lat - center.lat) <= latDelta && Math.abs(row.lng - center.lng) <= lngDelta)) {
            distM = haversineMeters(center.lat, center.lng, row.lat, row.lng);
          }
        }
        if (isExactZip) {
          exactZip.push({ distM: distM ?? 0, row });
        } else if (distM != null && distM <= 40000) {
          nearby40.push({ distM, row });
        } else if (distM != null && distM <= 64400) {
          nearby64.push({ distM, row });
        }
      }
      exactZip.sort((a, b) => a.distM - b.distM || a.row.name.localeCompare(b.row.name));
      nearby40.sort((a, b) => a.distM - b.distM || a.row.name.localeCompare(b.row.name));
      const combined = [...exactZip, ...nearby40];
      if (combined.length < 5) {
        nearby64.sort((a, b) => a.distM - b.distM || a.row.name.localeCompare(b.row.name));
        combined.push(...nearby64);
      }
      return combined.slice(0, MAX_SEARCH_RESULTS).map((h) => formatSearchRow(h.row, h.distM));
    }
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

  // 3. General name / club / multi-course / city search
  const normQ = normalizeCourseName(q);
  const rawQ = normalizeText(q);
  const noParenQ = q.includes("(") ? normalizeCourseName(q.replace(/\([^)]*\)/g, " ")) : "";
  const normTokens = normQ ? normQ.split(" ").filter(Boolean) : [];
  const rawTokens = rawQ ? rawQ.split(" ").filter(Boolean) : [];
  const qQualifiers = extractQualifiers(normQ);
  let rarestToken = null;
  if (normTokens.length >= 2) {
    const df = tokenDfFor(rows);
    // Rarest query token that occurs in the index (e.g. "thunderbird" in "Thunderbird Hills North").
    let minDf = Infinity;
    for (const t of normTokens) {
      const f = df.get(t) || 0;
      if (f > 0 && f < minDf) {
        minDf = f;
        rarestToken = t;
      }
    }
  }
  if (rawTokens.length === 0) return [];

  const scored = [];
  for (const row of rows) {
    let score = 0;

    if (row.rawName === rawQ) {
      score = 1050;
    } else if (normQ && row.normName === normQ) {
      score = 1020;
    } else if (row.rawClub === rawQ) {
      score = 1005;
    } else if (normQ && (row.normClub === normQ || row.normCombined === normQ)) {
      score = 1000;
    } else if (noParenQ && (row.normName === noParenQ || row.normClub === noParenQ)) {
      score = 920;
    } else if (normQ && (row.normName.startsWith(normQ) || row.normClub.startsWith(normQ) || row.normCombined.startsWith(normQ))) {
      score = 860;
    } else if (row.rawName.startsWith(rawQ) || row.rawClub.startsWith(rawQ)) {
      score = 820;
    } else if (normQ && (row.normName.includes(normQ) || row.normClub.includes(normQ) || row.normCombined.includes(normQ))) {
      score = 760;
    } else if (row.rawName.includes(rawQ) || row.rawClub.includes(rawQ)) {
      score = 720;
    } else if (normTokens.length > 0) {
      let matched = 0;
      let quality = 0;
      for (const tok of normTokens) {
        const hit = tokenMatchesRow(tok, row.normTokens);
        if (hit > 0) {
          matched++;
          quality += hit;
        }
      }
      if (matched === normTokens.length) {
        score = 620 + Math.round((quality / normTokens.length) * 40);
      } else {
        const locTokens = [
          ...row.normTokens,
          ...row.rawCity.split(" ").filter(Boolean),
          row.stateCode.toLowerCase(),
          ...row.stateNameLower.split(" ").filter(Boolean),
        ];
        let locMatched = 0;
        let nameMatched = 0;
        for (const tok of normTokens) {
          if (tokenMatchesRow(tok, row.normTokens) > 0) {
            nameMatched++;
            locMatched++;
          } else if (tokenMatchesRow(tok, locTokens) > 0) {
            locMatched++;
          }
        }
        if (locMatched === normTokens.length && nameMatched > 0) {
          score = 480 + nameMatched * 30;
        } else if (normTokens.length >= 2 && matched >= normTokens.length - 1 && matched >= 2) {
          score = 320 + Math.round((matched / normTokens.length) * 100);
        }
      }
    }

    if (score > 0) {
      if (qQualifiers.size > 0) {
        let qMatch = 0;
        let qMiss = 0;
        for (const qq of qQualifiers) {
          if (row.qualifiers.has(qq)) qMatch++;
          else qMiss++;
        }
        score += qMatch * 80 - qMiss * 60;
      }
      // Rows missing the rarest (most distinctive) query token in both name and city rank lower.
      if (
        rarestToken &&
        tokenMatchesRow(rarestToken, row.normTokens) === 0 &&
        tokenMatchesRow(rarestToken, row.rawCity.split(" ").filter(Boolean)) === 0
      ) {
        score -= 150;
      }
      const extraTokens = Math.max(0, row.normTokens.length - normTokens.length);
      score -= Math.min(25, extraTokens * 3);
      if (/^\d+$/.test(row.id) || (row.id.startsWith("local:") && !row.id.startsWith("local:opengolf:"))) {
        score += 15;
      }
      // Single-word query naming a town (e.g. "Pinehurst"): courses located there rank ahead of
      // weaker matches elsewhere, but only below the exact-name tiers and capped at 1019 so an
      // exact-name course (1020/1050) in another city is never displaced.
      if (
        score < EXACT_NAME_TIER_MIN &&
        rawTokens.length === 1 &&
        row.rawCity &&
        row.rawCity === rawQ
      ) {
        score = Math.min(TOWN_BOOST_CAP, score + TOWN_BOOST);
      }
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
    if (ratingWomen != null) box.rating_women = ratingWomen;
    if (slopeWomen != null) box.slope_women = slopeWomen;
    if (hasAnyYards) box.total_yards = totalYards;
    teeboxes.push(box);
  }

  const clubName = String(golfapiCourse.clubName || "").trim();
  const courseName = String(golfapiCourse.courseName || "").trim();
  const displayName = courseName || clubName || String(courseIdOut);
  const rawLat = toFiniteNumber(golfapiCourse.latitude);
  const rawLng = toFiniteNumber(golfapiCourse.longitude);
  const countryRaw = String(golfapiCourse.country || "").trim();
  const isUs = /^(us|usa|united states|united states of america)$/i.test(countryRaw);
  let lat = rawLat;
  let lng = rawLng;
  if (isUs && lat != null && lng != null && lat < -50 && lat >= -180 && lng > 15 && lng <= 75) {
    [lat, lng] = [lng, lat];
  }
  const stateRaw = String(golfapiCourse.state || "").trim();
  const stateCode = stateRaw.toUpperCase();
  const stateDisplay = STATE_NAME_BY_CODE[stateCode] || stateRaw || null;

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
          : countryRaw
            ? { name: countryRaw, iso2: countryRaw.slice(0, 2).toUpperCase() }
            : null,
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
    if (typeof rec.lat === "number" && typeof rec.lng === "number") {
      out.push(rec);
    }
  }
  out.sort((a, b) => a.hole - b.hole);
  return out;
}

function buildFallbackDetail(courseIdOut, meta, osmGreens) {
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
  const holeCount = meta?.holes || (holes.length > 9 ? 18 : holes.length > 0 ? holes.length : 18);
  const stateCode = String(meta?.stateCode || meta?.state || "").toUpperCase();
  const country = meta?.country || null;
  return {
    data: {
      id: idVal,
      name: meta.name,
      club: meta.club || meta.name,
      address: null,
      postal_code: meta.postalCode || null,
      location: {
        city: meta.city || null,
        state: STATE_NAME_BY_CODE[stateCode] || meta.state || null,
        country: country === "US"
          ? { name: "United States", iso2: "US" }
          : country
            ? { name: country, iso2: country.slice(0, 2).toUpperCase() }
            : null,
      },
      coordinates:
        meta.lat != null && meta.lng != null
          ? { latitude: meta.lat, longitude: meta.lng }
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
    return { golfapiId: id.slice(5), openGolfUuid: null, localId: null, meta: null };
  }
  if (id.startsWith("local:opengolf:")) {
    return { golfapiId: null, openGolfUuid: id.slice("local:opengolf:".length), localId: id, meta: null };
  }
  const idMap = await loadGcaIdMap(boards);
  if (id.startsWith("local:")) {
    const localEntry = idMap.byLocalId[id];
    if (!localEntry || typeof localEntry !== "object") return null;
    return {
      golfapiId: typeof localEntry.golfapiId === "string" ? localEntry.golfapiId : null,
      openGolfUuid: typeof localEntry.openGolfUuid === "string" ? localEntry.openGolfUuid : null,
      localId: id,
      meta: localEntry,
    };
  }
  const entry = idMap.byGcaId[id];
  if (!entry || typeof entry !== "object") return null;
  const localMeta = entry.localId && idMap.byLocalId[entry.localId] ? idMap.byLocalId[entry.localId] : null;
  return {
    golfapiId: typeof entry.golfapiId === "string" ? entry.golfapiId : localMeta?.golfapiId || null,
    openGolfUuid: typeof entry.openGolfUuid === "string" ? entry.openGolfUuid : localMeta?.openGolfUuid || null,
    localId: typeof entry.localId === "string" ? entry.localId : null,
    meta: localMeta || (entry.name ? { name: entry.name } : null),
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
      return jsonResponse(200, { data }, cors, rows.length > 0 ? CLIENT_MAX_AGE : 0);
    }
    const q = url.searchParams.get("q") || "";
    const zctaTable = parseUsZip(q) ? await loadZctaTable(boards) : null;
    const data = searchCourseIndex(rows, q, zctaTable);
    return jsonResponse(200, { data }, cors, rows.length > 0 ? CLIENT_MAX_AGE : 0);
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
        if (!hasGreens && (target.localId || target.openGolfUuid)) {
          const osmGreensMap = await loadOsmGreens(boards);
          hasGreens = Boolean(
            (target.localId && osmGreensMap[target.localId]?.length) ||
            (target.openGolfUuid && osmGreensMap[target.openGolfUuid]?.length)
          );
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

    if (target.openGolfUuid || target.localId || target.meta?.name) {
      const [rows, osmGreensMap] = await Promise.all([
        loadCourseIndex(boards),
        loadOsmGreens(boards),
      ]);
      const indexRow = rows.find((r) => r.id === target.localId || r.id === id) || null;
      const meta = indexRow || (target.meta?.name ? target.meta : null);
      const greens =
        (target.localId && osmGreensMap[target.localId]) ||
        (target.openGolfUuid && osmGreensMap[target.openGolfUuid]) ||
        null;
      if (meta && meta.name) {
        const detail = buildFallbackDetail(id, meta, greens);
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

    if (target.localId || target.openGolfUuid) {
      const osmGreensMap = await loadOsmGreens(boards);
      const fallbackGreens =
        (target.localId && osmGreensMap[target.localId]) ||
        (target.openGolfUuid && osmGreensMap[target.openGolfUuid]) ||
        null;
      if (Array.isArray(fallbackGreens) && fallbackGreens.length > 0) {
        const data = fallbackGreens.map((g) => ({ hole: g.hole, lat: g.lat, lng: g.lng }));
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
  } catch (err) {
    record.diffError = true;
    record.diffErrorMsg = String(err && err.message ? err.message : err).slice(0, 160);
  }
  return record;
}
