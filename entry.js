// Deploy entry for the live shottrax-share Worker.
// The share module is the live shottrax-share script (boards, /s/ pages,
// paint, OSM, course reports, /gca/*, /meta/*, and the golfapi hotfix).
// Only the golf-proxy paths go to golf-proxy.js.
// An fr: golfapi id or search is 404 before that proxy.
import live from "./live-shottrax-share.js";
import { coverageFromOverlayResponse, handleGolfProxy, GolfapiCounter, runGolfapiStockpile, STOCKPILE_CRON } from "./golf-proxy.js";
import { FriendGuessLimiter, handleFriends, isFriendPath } from "./friends.js";
import { LeagueRoster, handleLeagueFriendRequest, handleLeagues, isLeagueFriendRequestPath, isLeaguePath } from "./leagues.js";
import { SharedGame, handleSharedGames, isSharedGamePath } from "./shared-games.js";
import { handleCourseCorrections, isCourseCorrectionsPath } from "./course-corrections.js";

export { GolfapiCounter };
export { FriendGuessLimiter };
export { LeagueRoster };
export { SharedGame };

function friendCors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Friend-Key, X-Install-Id, X-Device-Token",
  };
}

// Every /admin/* path belongs to the golf module (alert-test, demand, pulls,
// stockpile, greens-no-tees-digest). The live share script has no /admin routes,
// and a path that fell through would hit the public board route (a PUT could
// write a board key named "admin").
// The board route takes the first segment after stripping leading slashes and
// decoding (live-shottrax-share.js). Match that, and also fully decode so
// /%61dmin, //admin/pulls, /ADMIN, and /%2561dmin are caught. A malformed %
// is a 400, never a throw.
function isAdminPath(p) {
  return p === "/admin" || p.startsWith("/admin/");
}

function firstBoardSegment(pathname) {
  return pathname.replace(/^\/+/, "").split("/")[0] || "";
}

function decodePathSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function fullyDecodeSegment(raw) {
  let value = raw;
  for (let i = 0; i < 8; i += 1) {
    const next = decodePathSegment(value);
    if (next == null) return null;
    if (next === value) return value;
    value = next;
  }
  return value;
}

function hasEncodedSeparatorAfterAdmin(decoded) {
  const cut = decoded.search(/[\/\0]/);
  return cut >= 0 && decoded.slice(0, cut).toLowerCase() === "admin";
}

/** true, false, or "bad" (malformed %, or "admin" followed by an encoded / or NUL). */
function isAdminBoardKey(pathname) {
  const raw = firstBoardSegment(pathname);
  const once = decodePathSegment(raw);
  const full = fullyDecodeSegment(raw);
  if (once == null || full == null) return "bad";
  // An encoded slash (%2F) or NUL (%00) inside the first segment decodes to
  // "admin/", "admin/pulls" or "admin\0", which the board route would store
  // as a public board key. Those are a 400 here, like a malformed %.
  if (hasEncodedSeparatorAfterAdmin(once) || hasEncodedSeparatorAfterAdmin(full)) return "bad";
  return once.toLowerCase() === "admin" || full.toLowerCase() === "admin";
}

function adminJson(status, body, pathname) {
  return withLiveCors(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    }),
    pathname,
  );
}

function isPrPath(p) {
  return (
    p.startsWith("/golfapi/") ||
    p.startsWith("/terrain/") ||
    isAdminPath(p) ||
    p.startsWith("/course-card/")
  );
}

function isFriendToken(value) {
  if (typeof value !== "string" || value.length === 0) return false;
  let current = value;
  for (let i = 0; i < 4; i += 1) {
    if (current.startsWith("fr:")) return true;
    let decoded;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return false;
    }
    if (decoded === current) return false;
    current = decoded;
  }
  return current.startsWith("fr:");
}

function normalizeSearch(value) {
  if (typeof value !== "string") return "";
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** An fr: golfapi id or search must not reach the proxy or its KV. */
function friendGolfapiBlocked(pathname, url) {
  if (!pathname.startsWith("/golfapi/v2.3/")) return false;
  const rest = pathname.replace(/\/+$/, "").slice("/golfapi/v2.3/".length);
  if (rest === "courses") {
    const name = url.searchParams.get("name");
    const query = name != null && name.trim() !== "" ? name : url.searchParams.get("q");
    return query != null && isFriendToken(normalizeSearch(query));
  }
  const match = /^(?:courses|coordinates)\/([^/]+)$/.exec(rest);
  if (!match) return false;
  let id = match[1];
  try {
    id = decodeURIComponent(id);
  } catch {
    // Keep the raw segment. isFriendToken still checks it.
  }
  return isFriendToken(id);
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function stockpileOverlay(course, env, ctx) {
  const id = typeof course?.courseId === "string" ? course.courseId.trim() : "";
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id) || course.lat == null || course.lng == null) {
    return { kind: "unknown", reason: "no_match" };
  }
  const params = new URLSearchParams({
    courseId: id,
    lat: String(course.lat),
    lng: String(course.lng),
    radius: "1800",
  });
  const request = new Request(`https://stockpile.internal/osm/v1/overlay?${params}`);
  try {
    const response = await withTimeout(live.fetch(request, env, ctx), 8000);
    return coverageFromOverlayResponse(response, course.numHoles);
  } catch {
    return { kind: "unknown", reason: "error" };
  }
}

function isCourseReportPath(pathname) {
  return pathname === "/v1/course-reports" || pathname.startsWith("/v1/course-reports/");
}

function liveCorsHeaders(pathname) {
  const courseReports = isCourseReportPath(pathname);
  const headers = {
    "Access-Control-Allow-Methods": courseReports ? "GET,POST,OPTIONS" : "GET,PUT,OPTIONS",
    "Access-Control-Allow-Headers": courseReports
      ? "Content-Type, X-Install-Id, Authorization"
      : "Content-Type, X-Install-Id",
  };
  // Same board CORS as live-shottrax-share.js: one path segment is a board.
  const boardSegment = pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!courseReports && boardSegment.length > 0 && !boardSegment.includes("/")) {
    headers["Access-Control-Allow-Headers"] += ", X-Board-Seq, X-Board-Secret";
    headers["Access-Control-Expose-Headers"] = "X-Board-Stale";
  }
  if (!pathname.startsWith("/gca/") && !pathname.startsWith("/golfapi/")) {
    headers["Access-Control-Allow-Origin"] = "*";
  }
  return headers;
}

function withLiveCors(response, pathname) {
  const headers = new Headers(response.headers);
  const cors = liveCorsHeaders(pathname);
  for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  if (!Object.prototype.hasOwnProperty.call(cors, "Access-Control-Allow-Origin")) {
    headers.delete("Access-Control-Allow-Origin");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    // The league roster's friend request lives under /v1/friends/ but needs the league roster.
    if (isLeagueFriendRequestPath(pathname)) {
      const cors = friendCors();
      if (request.method === "OPTIONS") return new Response(null, { headers: cors });
      return handleLeagueFriendRequest(request, url, env, cors);
    }
    if (isFriendPath(pathname)) {
      const cors = friendCors();
      if (request.method === "OPTIONS") return new Response(null, { headers: cors });
      return handleFriends(request, url, env, cors);
    }
    if (isLeaguePath(pathname)) {
      const cors = friendCors();
      if (request.method === "OPTIONS") return new Response(null, { headers: cors });
      return handleLeagues(request, url, env, cors);
    }
    if (isSharedGamePath(pathname)) {
      const cors = friendCors();
      if (request.method === "OPTIONS") return new Response(null, { headers: cors });
      return handleSharedGames(request, url, env, cors);
    }
    if (request.method !== "OPTIONS" && friendGolfapiBlocked(pathname, url)) {
      return withLiveCors(new Response(JSON.stringify({ error: "unknown_route" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      }), pathname);
    }
    if (request.method !== "OPTIONS" && isCourseCorrectionsPath(pathname)) {
      return withLiveCors(handleCourseCorrections(request), pathname);
    }
    if (request.method !== "OPTIONS") {
      const adminKey = isAdminBoardKey(pathname);
      if (adminKey === "bad") return adminJson(400, { error: "bad_key" }, pathname);
      if (isPrPath(pathname) || adminKey === true) {
        const res = await handleGolfProxy(request, env, ctx);
        if (res) return withLiveCors(res, pathname);
        // An unknown /admin/* path (including encodings of "admin") is a 404
        // here, never a board read or write.
        if (isAdminPath(pathname) || adminKey === true) {
          return adminJson(404, { error: "unknown_route" }, pathname);
        }
      }
    }
    return live.fetch(request, env, ctx);
  },
  async scheduled(event, env, ctx) {
    if (event && event.cron === STOCKPILE_CRON) {
      return runGolfapiStockpile(env, ctx, event, { overlay: (course) => stockpileOverlay(course, env, ctx) });
    }
    return { skipped: "cron" };
  },
};
