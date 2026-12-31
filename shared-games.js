/**
 * Shared scorecard (SC-2). One SQLite Durable Object per game (SharedGame)
 * holds the roster, every score cell, the history of every edit, and the
 * optional 2v2 pair pick. A score write compare-and-sets the expected
 * current rev inside one transaction, so two writes cannot both win the
 * same rev. A pair-pick write is last-writer-wins (higher rev, then later
 * at, then lexicographic pickedBy) and returns the winning value.
 *
 * Auth is the friends X-Friend-Key (friends.js readFriendKey / loadCaller).
 * The caller must already have a friend code. Their player id is that ownerId.
 * Reads and writes are only for players on the game's list. A block either
 * way with anyone else on that list refuses the caller: the card would
 * otherwise include the blocked person's scores. KV is not used for the card.
 * BOARDS stays the friend auth and block rows only, so a board GET cannot
 * read a score or a wager. The one exception is the invitee's invite list
 * (fr:sginv:<ownerId>:<gameId>): game id, time, host name and course only.
 *
 * Side games (SG-2): the organizer's wager config and each player's opt-in and
 * confirm live in the same game Durable Object (side_game_* tables). They are
 * served only by /v1/shared-games/:id/side-games… to players on the game, with
 * their own reply path. stripWagerKeys still runs on every other route's input
 * and reply, so no card, share image, Friends Board, feed or live payload
 * can carry them.
 *
 * Not deployed. A deploy needs Brian's OK. No new secrets and no new vars.
 */
import {
  EXPO_PUSH_URL,
  PUSH_TOKEN_RE,
  areFriends,
  boardsBinding,
  consumeIpAction,
  friendGet,
  friendKvKey,
  consumeReadLimit,
  friendDelete,
  friendJson,
  friendPut,
  guessNamespace,
  hasBlock,
  listKeysByPrefix,
  loadCaller,
  randomOwnerId,
  readFriendKey,
  readInviteName,
  readJsonObject,
  unknownFields,
} from "./friends.js";
import { evaluateManualPress, normalizeSidePress, storedPresses } from "./side-game-press.js";

export const SHARED_MAX_PLAYERS = 8;
export const SHARED_MAX_TEAMS = 2;
export const SHARED_MAX_PER_TEAM = 4;
export const SHARED_WOLF_PLAYERS = 4;
export const SHARED_TEAM_NAME_MAX = 20;
/**
 * Team-name filter, the same list and rule as the app (src/domain/sharedGame.ts
 * SHARED_TEAM_NAME_BLOCKLIST / nameHitsBlocklist): whole word, any case; a listed
 * word of 4+ letters also matches inside the letters-only spelling.
 */
export const SHARED_TEAM_NAME_BLOCKLIST = Object.freeze([
  "ass",
  "asshole",
  "bastard",
  "bitch",
  "cock",
  "cunt",
  "dick",
  "fag",
  "faggot",
  "fuck",
  "nigga",
  "nigger",
  "piss",
  "pussy",
  "shit",
  "slut",
]);
/** Invite push data kind. The app opens the in-app invite for this game on tap. */
export const SHARED_INVITE_PUSH_KIND = "shared_game_invite";
const PUSH_TITLE_MAX = 200;
/** An invite stays on the invitee's list this long after it is sent, unless joined or declined first. */
export const SHARED_INVITE_LIST_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Most invites GET /v1/shared-games/invites returns, newest first. */
export const SHARED_INVITE_LIST_MAX = 20;
const INVITE_TITLE_RE = /^(.+) invited you to a shared scorecard$/;
const INVITE_SCRAMBLE_BODY_RE = /^Scramble match at (.+)\. Your scores show for everyone in the match\.$/;
const PUSH_BODY_MAX = 500;
/** Optional course id / name on create and invite. Empty after trim is absent. */
export const COURSE_ID_MAX = 128;
export const COURSE_NAME_MAX = 200;
export const SHARED_FORMATS = Object.freeze([
  "strokePlay",
  "matchPlay",
  "skins",
  "bestBall",
  "scramble",
  "shamble",
  "wolf",
]);
/** Keys that must never appear on a shared-card response, empty or not. */
export const WAGER_KEYS = Object.freeze([
  "wager",
  "wagers",
  "sidegame",
  "sidegames",
  "side_game",
  "side_games",
  "bet",
  "bets",
]);

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WAGER_KEY_RE = /^(wagers?|sidegames?|side_games?|bets?)$/i;
const CREATE_BODY_LIMIT = 8192;
const STROKE_MIN = 1;
const STROKE_MAX = 25;
const HOLE_MAX = 18;
const SIDE_BODY_LIMIT = 12288;
const SIDE_CONFIG_MAX_CHARS = 8192;
const SIDE_CONFIG_MAX_DEPTH = 6;
const SIDE_CONFIG_MAX_NODES = 400;
const SIDE_CONFIG_MAX_STRING = 256;
const SIDE_CONFIG_MAX_ARRAY = 64;
const SIDE_CONFIG_MAX_KEYS = 64;
const SIDE_VERSION_MAX = 1_000_000;
const SIDE_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SIDE_BAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const GAME_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS game (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    game_id TEXT NOT NULL,
    organizer_id TEXT NOT NULL,
    format TEXT NOT NULL,
    scoring TEXT NOT NULL,
    options_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    course_id TEXT,
    course_name TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS team (
    number INTEGER PRIMARY KEY,
    name TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS player (
    player_id TEXT PRIMARY KEY,
    install_id TEXT,
    guest INTEGER NOT NULL,
    team INTEGER,
    name TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS score_history (
    player_id TEXT NOT NULL,
    hole INTEGER NOT NULL,
    rev INTEGER NOT NULL,
    strokes INTEGER NOT NULL,
    entered_by TEXT NOT NULL,
    source TEXT NOT NULL,
    client_write_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (player_id, hole, rev)
  )`,
  `CREATE TABLE IF NOT EXISTS write_id (
    client_write_id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    hole INTEGER NOT NULL
  )`,
  // Invites sent by the organizer. A row stays as "sent" until that friend joins.
  `CREATE TABLE IF NOT EXISTS invite (
    player_id TEXT PRIMARY KEY,
    friend_id TEXT NOT NULL,
    team INTEGER NOT NULL,
    status TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  // Score suggestions. Open until the player accepts or keeps their own score.
  `CREATE TABLE IF NOT EXISTS suggestion (
    id TEXT PRIMARY KEY,
    player_id TEXT NOT NULL,
    hole INTEGER NOT NULL,
    strokes INTEGER NOT NULL,
    suggested_by TEXT NOT NULL,
    against_rev INTEGER NOT NULL,
    status TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  // First hole a player who joined mid-round plays. Null: from the start.
  `CREATE TABLE IF NOT EXISTS joined_hole (
    player_id TEXT PRIMARY KEY,
    hole INTEGER
  )`,
  // Optional 2v2 pair pick (one row). Existing game DOs gain the table on first open.
  `CREATE TABLE IF NOT EXISTS pair_pick (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    picked_by TEXT,
    pairs_json TEXT NOT NULL,
    rev INTEGER NOT NULL,
    at REAL NOT NULL
  )`,
  // Side games (SG-2). One organizer config row, one row per player who has opted in or out,
  // and the client write ids already applied. Existing game DOs gain the tables on first open.
  `CREATE TABLE IF NOT EXISTS side_game_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    config_json TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS side_game_player (
    player_id TEXT PRIMARY KEY,
    opted_in INTEGER NOT NULL,
    confirmed_version INTEGER,
    left_after_hole INTEGER,
    play_spans TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS side_game_write (
    caller_id TEXT NOT NULL,
    client_write_id TEXT NOT NULL,
    PRIMARY KEY (caller_id, client_write_id)
  )`,
  // Wolf picks (side games, mockups 42, 43 and 44): the tee order the organizer sets (it locks with the first
  // pick), the round it rotates over, and one row per hole. Existing game DOs gain the tables on first open.
  // Undo deletes the hole's row while it has no score.
  `CREATE TABLE IF NOT EXISTS wolf_order (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    order_json TEXT NOT NULL,
    first_hole INTEGER NOT NULL,
    hole_count INTEGER NOT NULL,
    start_hole INTEGER NOT NULL,
    strokes_json TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS wolf_pick (
    hole INTEGER PRIMARY KEY,
    wolf_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    partner_id TEXT,
    teed INTEGER NOT NULL,
    picked_by TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
];

export function isSharedGamePath(pathname) {
  return pathname === "/v1/shared-games" || pathname.startsWith("/v1/shared-games/");
}

/** Whole word, any case; a listed word of 4+ letters also hits inside the letters-only spelling. */
export function teamNameHitsBlocklist(name, blocklist = SHARED_TEAM_NAME_BLOCKLIST) {
  const lower = String(name).toLowerCase();
  const letters = lower.replace(/[^a-z]/g, "");
  for (const word of blocklist) {
    const listed = String(word).toLowerCase();
    if (!/^[a-z]+$/.test(listed)) continue;
    if (new RegExp(`(?:^|[^a-z])${listed}(?:[^a-z]|$)`).test(lower)) return true;
    if (listed.length >= 4 && letters.includes(listed)) return true;
  }
  return false;
}

/**
 * Drop wager keys at every level. An empty object or array is removed with the key,
 * not returned as `wagers: []`.
 */
export function stripWagerKeys(value) {
  if (Array.isArray(value)) return value.map((item) => stripWagerKeys(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) {
      if (WAGER_KEY_RE.test(key)) continue;
      out[key] = stripWagerKeys(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Standing cell from history. For a non-guest, the latest own entry wins over a
 * later suggestion or a host entry. A host entry shows only until that own entry
 * exists. A suggestion never becomes the standing score. A guest's standing score
 * is the organizer's host entry, never an own entry.
 */
export function projectStanding(guest, entries) {
  let own = null;
  let host = null;
  for (const entry of entries) {
    if (!guest && entry.source === "own") own = entry;
    if (entry.source === "host") host = entry;
  }
  const standing = guest ? host : own || host;
  const rev = entries.length ? entries[entries.length - 1].rev : 0;
  let conflict = false;
  if (standing && !guest && standing.source === "own") {
    conflict = entries.some((entry) => entry.source !== "own" && entry.strokes !== standing.strokes);
  } else if (standing && guest && standing.source === "host") {
    conflict = entries.some((entry) => entry.source !== "host" && entry.strokes !== standing.strokes);
  }
  return {
    strokes: standing ? standing.strokes : null,
    rev,
    enteredBy: standing ? standing.enteredBy : null,
    source: standing ? standing.source : null,
    conflict,
  };
}

export async function handleSharedGames(request, url, env, cors) {
  if (!isSharedGamePath(url.pathname)) return null;
  if (url.pathname === "/v1/shared-games/invites") {
    if (request.method !== "GET") return reply(405, { error: "method_not_allowed" }, cors);
    return listMyInvites(request, env, cors);
  }
  const route = routeOf(url.pathname);
  if (route.kind === "unknown") return reply(404, { error: "unknown_route" }, cors);
  if (route.kind === "bad") return reply(404, { error: "not_found" }, cors);
  if (route.kind === "collection") {
    if (request.method !== "POST") return reply(405, { error: "method_not_allowed" }, cors);
    return createGame(request, env, cors);
  }
  if (route.kind === "game") {
    if (request.method !== "GET") return reply(405, { error: "method_not_allowed" }, cors);
    return readGame(request, env, cors, route.gameId);
  }
  if (route.kind === "wolfOrder") {
    if (request.method !== "PUT") return reply(405, { error: "method_not_allowed" }, cors);
    return putWolfOrder(request, env, cors, route.gameId);
  }
  if (route.kind === "wolfPicks") {
    if (request.method === "GET") return readWolfPicks(request, env, cors, route.gameId);
    if (request.method === "POST") return postWolfPick(request, env, cors, route.gameId);
    return reply(405, { error: "method_not_allowed" }, cors);
  }
  if (route.kind === "sideGames") {
    if (request.method !== "GET") return reply(405, { error: "method_not_allowed" }, cors);
    return readSideGames(request, env, cors, route.gameId);
  }
  if (request.method !== "POST") return reply(405, { error: "method_not_allowed" }, cors);
  if (route.kind === "invites") return postInvites(request, env, cors, route.gameId);
  if (route.kind === "join") return postJoin(request, env, cors, route.gameId);
  if (route.kind === "decline") return postDecline(request, env, cors, route.gameId);
  if (route.kind === "team") return postTeamName(request, env, cors, route.gameId, route.team);
  if (route.kind === "suggestions") return postSuggestion(request, env, cors, route.gameId);
  if (route.kind === "suggestion") return postSuggestionAction(request, env, cors, route.gameId, route.suggestionId);
  if (route.kind === "pairs") return postPairs(request, env, cors, route.gameId);
  if (route.kind === "sideConfig") return postSideConfig(request, env, cors, route.gameId);
  if (route.kind === "sidePress") return postSidePress(request, env, cors, route.gameId);
  if (route.kind === "sideMe") return postSideMe(request, env, cors, route.gameId);
  return postScore(request, env, cors, route.gameId);
}

function routeOf(pathname) {
  if (pathname === "/v1/shared-games") return { kind: "collection" };
  const rest = pathname.slice("/v1/shared-games/".length);
  let parts;
  try {
    parts = rest.split("/").map((part) => decodeURIComponent(part));
  } catch {
    return { kind: "bad" };
  }
  if (parts.length === 1) {
    if (!ID_RE.test(parts[0])) return { kind: "bad" };
    return { kind: "game", gameId: parts[0] };
  }
  if (parts.length === 2 && ["scores", "invites", "join", "decline", "suggestions", "pairs"].includes(parts[1])) {
    if (!ID_RE.test(parts[0])) return { kind: "bad" };
    return { kind: parts[1], gameId: parts[0] };
  }
  if (parts.length === 2 && parts[1] === "side-games") {
    if (!ID_RE.test(parts[0])) return { kind: "bad" };
    return { kind: "sideGames", gameId: parts[0] };
  }
  if (parts.length === 4 && parts[1] === "side-games" && parts[2] === "wolf-picks" && parts[3] === "order") {
    if (!ID_RE.test(parts[0])) return { kind: "bad" };
    return { kind: "wolfOrder", gameId: parts[0] };
  }
  if (parts.length === 3 && parts[1] === "side-games" && parts[2] === "wolf-picks") {
    if (!ID_RE.test(parts[0])) return { kind: "bad" };
    return { kind: "wolfPicks", gameId: parts[0] };
  }
  if (parts.length === 3 && parts[1] === "side-games" && parts[2] === "presses") {
    if (!ID_RE.test(parts[0])) return { kind: "bad" };
    return { kind: "sidePress", gameId: parts[0] };
  }
  if (parts.length === 3 && parts[1] === "side-games" && (parts[2] === "config" || parts[2] === "me")) {
    if (!ID_RE.test(parts[0])) return { kind: "bad" };
    return { kind: parts[2] === "config" ? "sideConfig" : "sideMe", gameId: parts[0] };
  }
  if (parts.length === 3 && parts[1] === "teams") {
    if (!ID_RE.test(parts[0])) return { kind: "bad" };
    const team = /^[1-9][0-9]?$/.test(parts[2]) ? Number(parts[2]) : NaN;
    if (!Number.isInteger(team) || team < 1 || team > SHARED_MAX_TEAMS) return { kind: "bad" };
    return { kind: "team", gameId: parts[0], team };
  }
  if (parts.length === 3 && parts[1] === "suggestions") {
    if (!ID_RE.test(parts[0]) || !ID_RE.test(parts[2])) return { kind: "bad" };
    return { kind: "suggestion", gameId: parts[0], suggestionId: parts[2] };
  }
  return { kind: "unknown" };
}

async function createGame(request, env, cors) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const normalized = normalizeCreate(stripWagerKeys(parsed.value), ready.caller.ownerId);
  if (normalized.error === "invalid_body") return reply(400, { error: "invalid_body" }, cors);
  if (normalized.error === "cap" || normalized.error === "wolf") return reply(409, { error: normalized.error }, cors);
  const ids = normalized.game.players.map((player) => player.playerId);
  if (await rosterHasBlock(ready.boards, ids)) return reply(409, { error: "blocked" }, cors);
  const limited = await consumeIpAction(request, env, "ipsgnew:", cors);
  if (limited) return limited;
  return storeNewGame(ready, env, cors, normalized.game);
}

async function readGame(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const rejected = await rejectGetBody(request, cors);
  if (rejected) return rejected;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgread:", "ipsgread:", cors);
  if (limited) return limited;
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, { op: "read", callerId: ready.caller.ownerId });
  return mapRead(answer, cors);
}

async function postScore(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const score = normalizeScore(stripWagerKeys(parsed.value));
  if (score.error) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, {
    op: "score",
    callerId: ready.caller.ownerId,
    now: Date.now(),
    ...score.score,
  });
  return mapScore(answer, cors);
}

/**
 * POST /v1/shared-games/:gameId/pairs
 *   { pickedBy, pairs: [{ fromId, toId }, { fromId, toId }], rev, at }
 *   → { pairPick }
 *
 * 2v2 only: exactly two pairs, four distinct member ids, unique from and to,
 * fromId !== toId. pickedBy is null or the caller's own member id (never
 * the display name "You", never someone else's id). Caller must be on the
 * game. Last-writer-wins: higher rev, then later at, then lexicographic
 * pickedBy (null as ""). The answer is always the winning stored pick,
 * including when the incoming write loses. Shape matches ShotTraxx PR #984
 * (9447d695) sharedPairPickWriteWire / parseStoredPairPick, with the 2v2
 * membership checks above. The app at that head always posts pickedBy as
 * sharedOwnerId() (recordPairPick / flushPairPickQueue) or does not post
 * a drawn-null write.
 */
async function postPairs(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = normalizePairPick(stripWagerKeys(parsed.value));
  if (body.error) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const memberIds = access.members.players.map((player) => player.playerId);
  if (!pairPickMembersOk(body.pick, memberIds)) return reply(400, { error: "invalid_body" }, cors);
  if (body.pick.pickedBy != null && body.pick.pickedBy !== ready.caller.ownerId) {
    return reply(400, { error: "invalid_body" }, cors);
  }
  const answer = await gameCall(env, gameId, {
    op: "pairs",
    callerId: ready.caller.ownerId,
    ...body.pick,
  });
  return mapPairs(answer, cors);
}

/**
 * Side games (SG-2). Their own reply path: wagerReply does not run stripWagerKeys, because
 * the config legitimately carries wager keys. Only players on the game can read or write.
 *
 *   GET  /v1/shared-games/:id/side-games
 *     → { configVersion, config, organizerId, players: [{ playerId, optedIn, confirmedVersion, updatedAt }] }
 *       or 404 { error: "no_side_games" } when no config is stored.
 *   POST /v1/shared-games/:id/side-games/config   (organizer only)
 *     { config, baseVersion, clientWriteId } → the same body
 *   POST /v1/shared-games/:id/side-games/me
 *     { optedIn?, confirmVersion?, playerId?, clientWriteId } → the same body
 */
function wagerReply(status, body, cors) {
  return friendJson(status, body, cors);
}

async function readSideGames(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const rejected = await rejectGetBody(request, cors);
  if (rejected) return rejected;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgside:", "ipsgside:", cors);
  if (limited) return limited;
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, { op: "sideRead", callerId: ready.caller.ownerId });
  return mapSide(answer, cors);
}

async function postSideConfig(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, SIDE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = normalizeSideConfig(parsed.value);
  if (body.error) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, {
    op: "sideConfig",
    callerId: ready.caller.ownerId,
    now: Date.now(),
    ...body.write,
  });
  return mapSide(answer, cors);
}

async function postSideMe(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, SIDE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = normalizeSideMe(parsed.value);
  if (body.error) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, {
    op: "sideMe",
    callerId: ready.caller.ownerId,
    now: Date.now(),
    ...body.write,
  });
  return mapSide(answer, cors);
}

/**
 * Manual press (Side Games Phase 2). Presses are the one exception to the hole-1 lock.
 *
 *   POST /v1/shared-games/:id/side-games/presses
 *     { segment, startHole, clientWriteId, holeCount?, startHoleOfRound?, strokeIndexes? }
 *     → 200 the same body as GET .../side-games
 *   The organizer or a player on a side down in that segment may add one press per segment
 *   (Front 9, Back 9, Overall 18). The press is appended to the stored presses, so presses
 *   from different phones never replace each other. configVersion does not change and
 *   confirms stay. Base terms are never written here.
 */
async function postSidePress(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, SIDE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = normalizeSidePress(parsed.value, ID_RE);
  if (body.error) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, {
    op: "sidePress",
    callerId: ready.caller.ownerId,
    now: Date.now(),
    ...body.write,
  });
  return mapSide(answer, cors);
}

/**
 * Wolf picks (side games, ShotTraxx mockups 42, 43 and 44). One pick per hole of a wolf game, made on the
 * organizer's phone or the phone of that hole's wolf. Members only, with the same key, block and access
 * checks as the card. Only these routes return picks. The caller is always the authenticated member; the
 * body never says who is asking.
 *
 *   GET  /v1/shared-games/:id/side-games/wolf-picks
 *     → 200 { order: [4 ids] | null, round: { firstHole, holeCount, startHole, strokes } | null, picks: [...] }
 *   PUT  /v1/shared-games/:id/side-games/wolf-picks/order   (organizer only)
 *     { order: [4 ids], firstHole: 1 | 10, holeCount: 9 | 18, startHole?, strokes: { [playerId]: int[] } }
 *     → the same body as GET. The tee order, which must be a permutation of the game's four members (else
 *     409 wolf_order_mismatch), the round it rotates over, and each player's handicap strokes on each hole
 *     (strokes[playerId][hole - firstHole], an integer from -2 to 4; one array of holeCount per player in the
 *     order; a wrong shape is 400). The organizer may set them again until the first pick is stored; after
 *     that a different order, round or strokes is 409 wolf_order_locked and the same body is 200. Undoing
 *     the only pick unlocks them again. Anyone else is 403.
 *   POST /v1/shared-games/:id/side-games/wolf-picks
 *     pick:  { hole, wolfId, kind: "partner" | "lone" | "beforeTee", partnerId?, teed, order? } → the same body
 *     undo:  { clear: true, hole, wolfId, kind, partnerId? } (the pick being undone) → the same body
 *     The server works out the hole's wolf from the stored order exactly as planWolf does (tee order in play
 *     order from startHole, wrapping). Holes 17 and 18 of an 18-hole round go to the player alone in last
 *     place on wolf points so far (planWolf), worked out here from the stored scores, picks and strokes; no
 *     single last place falls back to the tee order. Only that wolf or the organizer may pick: anyone else
 *     is 403, and a wolfId that is not the derived wolf is 409 wrong_wolf. Undo takes the same caller rule
 *     (the organizer or the wolf derived now, not the wolf stored with the pick), so a score edit that hands
 *     17 or 18 to a new last place lets that player undo the old pick and pick again; the old wolf is 403.
 *     409 wolf_order_unset (no tee order yet), wolf_order_mismatch (an order sent with the pick is not the
 *     stored one), wolf_pick_taken (another pick holds the hole), hole_scored (the hole already has a
 *     standing score), each with the stored body; 409 not_wolf.
 *
 * The first pick for a hole wins; the same pick again is 200 with nothing changed. An undo clears the
 * hole only while it has no standing score and only the pick it names; with no pick there it is 200.
 */
async function readWolfPicks(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const rejected = await rejectGetBody(request, cors);
  if (rejected) return rejected;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwolf:", "ipsgwolf:", cors);
  if (limited) return limited;
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, { op: "wolfRead", callerId: ready.caller.ownerId });
  return mapWolf(answer, cors);
}

async function putWolfOrder(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = normalizeWolfOrder(parsed.value);
  if (body.error) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, { op: "wolfOrder", callerId: ready.caller.ownerId, now: Date.now(), ...body.write });
  return mapWolf(answer, cors);
}

async function postWolfPick(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = normalizeWolfPick(parsed.value);
  if (body.error) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, {
    op: body.clear ? "wolfClear" : "wolfPick",
    callerId: ready.caller.ownerId,
    now: Date.now(),
    ...(body.clear ?? body.pick),
  });
  return mapWolf(answer, cors);
}

const WOLF_CONFLICTS = new Set(["wolf_pick_taken", "wolf_order_mismatch", "wolf_order_locked", "wolf_order_unset", "wrong_wolf", "hole_scored"]);

function mapWolf(answer, cors) {
  if (answer.ok) return reply(200, answer.wolf, cors);
  if (WOLF_CONFLICTS.has(answer.error)) return reply(409, { error: answer.error, ...answer.wolf }, cors);
  if (answer.error === "not_wolf") return reply(409, { error: "not_wolf" }, cors);
  if (answer.error === "forbidden") return reply(403, { error: "forbidden" }, cors);
  if (answer.error === "invalid_body") return reply(400, { error: "invalid_body" }, cors);
  if (answer.error === "not_found") return reply(404, { error: "not_found" }, cors);
  return reply(503, { error: "unavailable" }, cors);
}

const WOLF_STROKES_MIN = -2;
const WOLF_STROKES_MAX = 4;
const WOLF_MAX_STROKES = 20;
export const WOLF_PICK_KINDS = Object.freeze(["partner", "lone", "beforeTee"]);

function wolfPickShapeOk(hole, wolfId, kind, partnerId) {
  if (!Number.isInteger(hole) || hole < 1 || hole > HOLE_MAX) return false;
  if (typeof wolfId !== "string" || !ID_RE.test(wolfId) || !WOLF_PICK_KINDS.includes(kind)) return false;
  if (kind === "partner") return typeof partnerId === "string" && ID_RE.test(partnerId) && partnerId !== wolfId;
  return partnerId === null;
}

/**
 * A pick: { order, hole, wolfId, kind, partnerId?, teed } and nothing else. order is four distinct ids and
 * names the wolf and partner; a partner pick comes after the first tee shot, Blind lone wolf (beforeTee)
 * before it, and a lone pick has no partner. An undo: { clear: true, hole, wolfId, kind, partnerId? }.
 */
export function normalizeWolfPick(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid_body" };
  const partnerId = body.partnerId ?? null;
  if (body.clear !== undefined) {
    if (body.clear !== true || unknownFields(body, ["clear", "hole", "wolfId", "kind", "partnerId"])) return { error: "invalid_body" };
    if (!wolfPickShapeOk(body.hole, body.wolfId, body.kind, partnerId)) return { error: "invalid_body" };
    return { clear: { hole: body.hole, wolfId: body.wolfId, kind: body.kind, partnerId } };
  }
  if (unknownFields(body, ["order", "hole", "wolfId", "kind", "partnerId", "teed"])) return { error: "invalid_body" };
  const { order = null, hole, wolfId, kind, teed } = body;
  if (order !== null && !wolfOrderShapeOk(order)) return { error: "invalid_body" };
  if (!wolfPickShapeOk(hole, wolfId, kind, partnerId) || typeof teed !== "boolean") return { error: "invalid_body" };
  if (kind === "partner" && !teed) return { error: "invalid_body" };
  if (kind === "beforeTee" && teed) return { error: "invalid_body" };
  return { pick: { order: order === null ? null : [...order], hole, wolfId, kind, partnerId, teed } };
}

/** Four distinct ids. Whether they are the game's four players is the Durable Object's call (409). */
function wolfOrderShapeOk(order) {
  return (
    Array.isArray(order) &&
    order.length === SHARED_WOLF_PLAYERS &&
    order.every((id) => typeof id === "string" && ID_RE.test(id)) &&
    new Set(order).size === order.length
  );
}

/**
 * The tee order write: { order, firstHole, holeCount, startHole?, strokes } and nothing else. strokes has one
 * array of holeCount integers (-2 to 4) per player in the order: that player's handicap strokes on each
 * hole, in round order from firstHole. firstHole and
 * holeCount name the round the wolf rotates over (18 holes from 1, or 9 from 1 or from 10), startHole is where
 * play begins (default firstHole), the same three facts planWolf takes.
 */
export function normalizeWolfOrder(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid_body" };
  if (unknownFields(body, ["order", "firstHole", "holeCount", "startHole", "strokes"])) return { error: "invalid_body" };
  const { order, firstHole, holeCount } = body;
  if (!wolfOrderShapeOk(order)) return { error: "invalid_body" };
  if (holeCount !== 9 && holeCount !== 18) return { error: "invalid_body" };
  if (firstHole !== 1 && !(firstHole === 10 && holeCount === 9)) return { error: "invalid_body" };
  const startHole = body.startHole ?? firstHole;
  if (!Number.isInteger(startHole) || startHole < firstHole || startHole > firstHole + holeCount - 1) return { error: "invalid_body" };
  const given = body.strokes;
  if (!given || typeof given !== "object" || Array.isArray(given)) return { error: "invalid_body" };
  const keys = Object.keys(given);
  if (keys.length !== order.length || !keys.every((id) => order.includes(id))) return { error: "invalid_body" };
  const strokes = {};
  for (const id of order) {
    const row = given[id];
    if (!Array.isArray(row) || row.length !== holeCount) return { error: "invalid_body" };
    if (!row.every((n) => Number.isInteger(n) && n >= WOLF_STROKES_MIN && n <= WOLF_STROKES_MAX)) return { error: "invalid_body" };
    strokes[id] = [...row];
  }
  return { write: { order: [...order], firstHole, holeCount, startHole, strokes } };
}

/** planWolf's tee wolf: the player at (position in play order) mod 4, play order running from startHole and wrapping. */
export function wolfTeeWolf(order, { firstHole, holeCount, startHole }, hole) {
  const index = (hole - startHole + holeCount) % holeCount;
  return order[index % SHARED_WOLF_PLAYERS];
}

/** True where planWolf hands the hole to the player alone in last place instead (17 and 18 of an 18-hole round). */
export function wolfLastPlaceHole({ holeCount }, hole) {
  return holeCount === 18 && (hole === 17 || hole === 18);
}

function wolfPostedScore(scoreOf, playerId, hole) {
  const score = scoreOf(playerId, hole);
  return Number.isInteger(score) && score >= 1 && score <= WOLF_MAX_STROKES ? score : null;
}

/**
 * Wolf points a pick awards (planWolf's wolfAward, src/domain/sharedFormats.ts). Net is the posted score less the
 * player's strokes on the hole. A partner hole: the better ball of the wolf side against the better ball of
 * the other two, 1 point each to the winning side, a tie nothing. A lone wolf: 2 points (3 before the tee shots)
 * if the wolf beats the best of the field, 1 point each to the three others if the best of the field beats the
 * wolf, a tie nothing. A missing score, or a partner who is not one of the other three, awards nothing (null).
 */
function wolfAward(order, hole, wolfId, pick, netOf) {
  if (!order.includes(wolfId)) return null;
  const others = order.filter((id) => id !== wolfId);
  const awarded = new Map(order.map((id) => [id, 0]));
  if (pick.kind === "partner") {
    if (!others.includes(pick.partnerId)) return null;
    const opposition = others.filter((id) => id !== pick.partnerId);
    const wolfSide = [netOf(wolfId, hole), netOf(pick.partnerId, hole)];
    const otherSide = opposition.map((id) => netOf(id, hole));
    if (wolfSide.some((n) => n == null) || otherSide.some((n) => n == null)) return null;
    const best = Math.min(...wolfSide);
    const bestOther = Math.min(...otherSide);
    if (best < bestOther) {
      awarded.set(wolfId, 1);
      awarded.set(pick.partnerId, 1);
    } else if (bestOther < best) {
      for (const id of opposition) awarded.set(id, 1);
    }
    return awarded;
  }
  const wolfNet = netOf(wolfId, hole);
  const field = others.map((id) => netOf(id, hole));
  if (wolfNet == null || field.some((n) => n == null)) return null;
  const bestField = Math.min(...field);
  if (wolfNet < bestField) awarded.set(wolfId, pick.kind === "beforeTee" ? 3 : 2);
  else if (bestField < wolfNet) for (const id of others) awarded.set(id, 1);
  return awarded;
}

/**
 * The wolf of a hole, as planWolf derives it (src/domain/sharedFormats.ts, planWolf): the tee order in play order
 * from startHole, wrapping; except holes 17 and 18 of an 18-hole round, which go to the one player strictly
 * behind on wolf points over the holes played before it in play order (their stored picks, scores and
 * strokes). When that is a tie, or nothing is scored yet, it stays the tee wolf. planWolf scores a pick with
 * the hole's derived wolf, not the wolf stored with the pick, and so does this. The strokes count only when
 * the game is scored net. scoreOf(playerId, hole) is the standing score or null.
 */
export function wolfForHole({ order, round, picks, net, scoreOf }, target) {
  const { firstHole, holeCount, startHole, strokes } = round;
  const totals = new Map(order.map((id) => [id, 0]));
  const netOf = (id, hole) => {
    const gross = wolfPostedScore(scoreOf, id, hole);
    if (gross == null) return null;
    return gross - (net ? (strokes[id] ?? [])[hole - firstHole] ?? 0 : 0);
  };
  for (let index = 0; index < holeCount; index += 1) {
    const hole = firstHole + ((startHole - firstHole + index) % holeCount);
    let wolf = order[index % SHARED_WOLF_PLAYERS];
    if (holeCount === 18 && (hole === 17 || hole === 18)) {
      const low = Math.min(...order.map((id) => totals.get(id)));
      const last = order.filter((id) => totals.get(id) === low);
      if (last.length === 1) wolf = last[0];
    }
    if (hole === target) return wolf;
    const pick = picks.find((row) => row.hole === hole);
    const award = pick ? wolfAward(order, hole, wolf, pick, netOf) : null;
    if (award) for (const [id, points] of award) totals.set(id, totals.get(id) + points);
  }
  return null;
}

function mapSide(answer, cors) {
  if (answer.ok) return wagerReply(200, answer.side, cors);
  if (answer.error === "no_side_games") return reply(404, { error: "no_side_games" }, cors);
  if (answer.error === "stale_version") {
    return reply(409, { error: "stale_version", configVersion: answer.configVersion }, cors);
  }
  if (answer.error === "locked_after_hole_1" || answer.error === "not_opted_in") {
    return reply(409, { error: answer.error }, cors);
  }
  if (answer.error === "forbidden") return reply(403, { error: "forbidden" }, cors);
  if (answer.error === "invalid_body") return reply(400, { error: "invalid_body" }, cors);
  if (answer.error === "not_found") return reply(404, { error: "not_found" }, cors);
  if (SIDE_PRESS_REFUSALS.has(answer.error)) return reply(409, { error: answer.error }, cors);
  return reply(503, { error: "unavailable" }, cors);
}

const SIDE_PRESS_REFUSALS = new Set([
  "presses_off",
  "unsupported",
  "invalid_segment",
  "press_cap",
  "no_holes_scored",
  "segment_finished",
  "next_hole_scored",
  "start_hole_mismatch",
  "nobody_down",
]);

/** A plain JSON object, bounded in size, depth, width and string length. Returns a clean copy or null. */
export function cleanSideConfig(value) {
  let nodes = 0;
  const walk = (node, depth) => {
    nodes += 1;
    if (nodes > SIDE_CONFIG_MAX_NODES || depth > SIDE_CONFIG_MAX_DEPTH) return undefined;
    if (node === null || typeof node === "boolean") return node;
    if (typeof node === "number") return Number.isFinite(node) ? node : undefined;
    if (typeof node === "string") return node.length <= SIDE_CONFIG_MAX_STRING ? node : undefined;
    if (Array.isArray(node)) {
      if (node.length > SIDE_CONFIG_MAX_ARRAY) return undefined;
      const out = [];
      for (const item of node) {
        const clean = walk(item, depth + 1);
        if (clean === undefined) return undefined;
        out.push(clean);
      }
      return out;
    }
    if (typeof node === "object") {
      const keys = Object.keys(node);
      if (keys.length > SIDE_CONFIG_MAX_KEYS) return undefined;
      const out = {};
      for (const key of keys) {
        if (!SIDE_KEY_RE.test(key) || SIDE_BAD_KEYS.has(key)) return undefined;
        const clean = walk(node[key], depth + 1);
        if (clean === undefined) return undefined;
        out[key] = clean;
      }
      return out;
    }
    return undefined;
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const clean = walk(value, 1);
  if (clean === undefined) return null;
  if (JSON.stringify(clean).length > SIDE_CONFIG_MAX_CHARS) return null;
  return clean;
}

function sideVersion(value) {
  return Number.isInteger(value) && value >= 0 && value <= SIDE_VERSION_MAX;
}

export function normalizeSideConfig(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid_body" };
  if (unknownFields(body, ["config", "baseVersion", "clientWriteId"])) return { error: "invalid_body" };
  if (typeof body.clientWriteId !== "string" || !ID_RE.test(body.clientWriteId)) return { error: "invalid_body" };
  if (!Object.hasOwn(body, "baseVersion")) return { error: "invalid_body" };
  if (body.baseVersion !== null && !sideVersion(body.baseVersion)) return { error: "invalid_body" };
  const config = cleanSideConfig(body.config);
  if (!config) return { error: "invalid_body" };
  return { write: { config, baseVersion: body.baseVersion, clientWriteId: body.clientWriteId } };
}

/** Participation spans: [{ fromHole, throughHole|null }], at most 18, holes 1..18. */
function readSpans(raw) {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return parsePlaySpans(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function parsePlaySpans(raw) {
  if (!Array.isArray(raw) || raw.length > 18) return null;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const keys = Object.keys(item);
    if (keys.some((k) => k !== "fromHole" && k !== "throughHole")) return null;
    if (!Number.isInteger(item.fromHole) || item.fromHole < 1 || item.fromHole > HOLE_MAX) return null;
    if (item.throughHole !== null && (!Number.isInteger(item.throughHole) || item.throughHole < 1 || item.throughHole > HOLE_MAX)) return null;
    out.push({ fromHole: item.fromHole, throughHole: item.throughHole });
  }
  return out;
}

export function normalizeSideMe(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid_body" };
  if (unknownFields(body, ["optedIn", "confirmVersion", "playerId", "leftAfterHole", "playSpans", "clientWriteId"])) {
    return { error: "invalid_body" };
  }
  if (typeof body.clientWriteId !== "string" || !ID_RE.test(body.clientWriteId)) return { error: "invalid_body" };
  const hasOpt = body.optedIn !== undefined;
  const hasConfirm = body.confirmVersion !== undefined;
  const hasLeft = body.leftAfterHole !== undefined;
  if (!hasOpt && !hasConfirm) return { error: "invalid_body" };
  if (hasOpt && typeof body.optedIn !== "boolean") return { error: "invalid_body" };
  if (hasConfirm && !(Number.isInteger(body.confirmVersion) && body.confirmVersion >= 1 && body.confirmVersion <= SIDE_VERSION_MAX)) {
    return { error: "invalid_body" };
  }
  if (hasLeft && body.leftAfterHole !== null && !(Number.isInteger(body.leftAfterHole) && body.leftAfterHole >= 1 && body.leftAfterHole <= HOLE_MAX)) {
    return { error: "invalid_body" };
  }
  // A non-null leave point only accompanies an opt-out (never an opt-in or confirm).
  if (hasLeft && body.leftAfterHole !== null && (body.optedIn !== false || hasConfirm)) {
    return { error: "invalid_body" };
  }
  let playSpans;
  if (body.playSpans !== undefined) {
    playSpans = parsePlaySpans(body.playSpans);
    if (!playSpans) return { error: "invalid_body" };
  }
  if (body.playerId !== undefined && (typeof body.playerId !== "string" || !ID_RE.test(body.playerId))) {
    return { error: "invalid_body" };
  }
  return {
    write: {
      optedIn: hasOpt ? body.optedIn : null,
      confirmVersion: hasConfirm ? body.confirmVersion : null,
      leftAfterHole: hasLeft ? body.leftAfterHole : undefined,
      playSpans,
      playerId: body.playerId ?? null,
      clientWriteId: body.clientWriteId,
    },
  };
}

function mapPairs(answer, cors) {
  if (answer.ok) return reply(200, { pairPick: answer.pairPick }, cors);
  if (answer.error === "forbidden") return reply(403, { error: "forbidden" }, cors);
  if (answer.error === "invalid_body") return reply(400, { error: "invalid_body" }, cors);
  if (answer.error === "not_found") return reply(404, { error: "not_found" }, cors);
  return reply(503, { error: "unavailable" }, cors);
}

/** Higher rev wins, then later `at`, then lexicographic picker id (null as ""). */
export function preferPairPick(local, remote) {
  if (!local) return remote;
  if (!remote) return local;
  if (remote.rev !== local.rev) return remote.rev > local.rev ? remote : local;
  if (remote.at !== local.at) return remote.at > local.at ? remote : local;
  const remoteBy = remote.pickedBy ?? "";
  const localBy = local.pickedBy ?? "";
  return remoteBy > localBy ? remote : local;
}

export function normalizePairPick(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid_body" };
  if (unknownFields(body, ["pickedBy", "pairs", "rev", "at"])) return { error: "invalid_body" };
  if (body.pickedBy != null && (typeof body.pickedBy !== "string" || !ID_RE.test(body.pickedBy) || body.pickedBy === "You")) {
    return { error: "invalid_body" };
  }
  if (!Array.isArray(body.pairs) || body.pairs.length !== 2) return { error: "invalid_body" };
  if (!Number.isInteger(body.rev) || body.rev < 0 || body.rev > 1_000_000) return { error: "invalid_body" };
  if (typeof body.at !== "number" || !Number.isFinite(body.at) || body.at < 0) return { error: "invalid_body" };
  const pairs = [];
  const seenFrom = new Set();
  const seenTo = new Set();
  const seen = new Set();
  for (const item of body.pairs) {
    if (!item || typeof item !== "object" || Array.isArray(item) || unknownFields(item, ["fromId", "toId"])) {
      return { error: "invalid_body" };
    }
    if (typeof item.fromId !== "string" || !ID_RE.test(item.fromId)) return { error: "invalid_body" };
    if (typeof item.toId !== "string" || !ID_RE.test(item.toId)) return { error: "invalid_body" };
    if (item.fromId === item.toId) return { error: "invalid_body" };
    if (seenFrom.has(item.fromId) || seenTo.has(item.toId)) return { error: "invalid_body" };
    seenFrom.add(item.fromId);
    seenTo.add(item.toId);
    seen.add(item.fromId);
    seen.add(item.toId);
    pairs.push({ fromId: item.fromId, toId: item.toId });
  }
  if (seen.size !== 4) return { error: "invalid_body" };
  return {
    pick: {
      pickedBy: body.pickedBy == null ? null : body.pickedBy,
      pairs,
      rev: body.rev,
      at: body.at,
    },
  };
}

/** pickedBy (when set) and every fromId/toId must be on the game roster. */
export function pairPickMembersOk(pick, memberIds) {
  const members = new Set(memberIds);
  if (pick.pickedBy != null && !members.has(pick.pickedBy)) return false;
  for (const row of pick.pairs) {
    if (!members.has(row.fromId) || !members.has(row.toId)) return false;
  }
  return true;
}

/**
 * POST /v1/shared-games/:gameId/invites (organizer only)
 *   { invitees: [{ playerId, friendId, team }], push: { title, body? }, courseId?, courseName? }
 *   → { invites: [{ playerId, status: "sent" | "joined" }] }
 * Optional courseId (string, max 128) and courseName (string, max 200) are
 * stored on the game when it does not already have them, and on the invitee's
 * list row. Empty or omitted leaves the game as it was.
 * An invitee's playerId is their friend ownerId (the Worker's player identity).
 * They must be the organizer's accepted friend both ways and not blocked either
 * way with anyone on the card. Pending invites count toward the caps. A friend
 * newly invited gets the push once, as the APNs alert through Expo, with data
 * { kind: "shared_game_invite", gameId }.
 */
async function postInvites(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = normalizeInvites(stripWagerKeys(parsed.value));
  if (body.error === "cap") return reply(409, { error: "cap" }, cors);
  if (body.error) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  if (access.members.organizerId !== ready.caller.ownerId) return reply(403, { error: "forbidden" }, cors);
  const roster = access.members.players.map((player) => player.playerId);
  for (const invitee of body.invitees) {
    if (invitee.friendId === ready.caller.ownerId) return reply(400, { error: "invalid_body" }, cors);
    const friends =
      (await areFriends(ready.boards, ready.caller.ownerId, invitee.friendId)) &&
      (await areFriends(ready.boards, invitee.friendId, ready.caller.ownerId));
    if (!friends) return reply(403, { error: "forbidden" }, cors);
    if (await callerBlocked(ready.boards, invitee.friendId, roster)) return reply(409, { error: "blocked" }, cors);
  }
  const answer = await gameCall(env, gameId, {
    op: "invite",
    callerId: ready.caller.ownerId,
    now: Date.now(),
    invitees: body.invitees,
    courseId: body.courseId,
    courseName: body.courseName,
  });
  if (!answer.ok) return mapScore(answer, cors);
  await indexInvites(ready.boards, gameId, ready.caller.ownerId, answer.newlySent, body.push, {
    courseId: answer.courseId || body.courseId,
    courseName: answer.courseName || body.courseName,
  });
  await sendInvitePushes(env, ready.boards, gameId, answer.newlySent, body.push);
  return reply(200, { invites: answer.invites }, cors);
}

/**
 * POST /v1/shared-games/:gameId/join  { playerId, joinedHole } → { game }
 * Only the invited friend, as themselves. joinedHole is null (from the start)
 * or 1–18 for a mid-round joiner. Joining again returns the game.
 */
async function postJoin(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = stripWagerKeys(parsed.value);
  if (!body || typeof body !== "object" || Array.isArray(body) || unknownFields(body, ["playerId", "joinedHole"])) {
    return reply(400, { error: "invalid_body" }, cors);
  }
  if (typeof body.playerId !== "string" || !ID_RE.test(body.playerId)) return reply(400, { error: "invalid_body" }, cors);
  const joinedHole = body.joinedHole == null ? null : body.joinedHole;
  if (joinedHole !== null && (!Number.isInteger(joinedHole) || joinedHole < 1 || joinedHole > HOLE_MAX)) {
    return reply(400, { error: "invalid_body" }, cors);
  }
  if (body.playerId !== ready.caller.ownerId) return reply(403, { error: "forbidden" }, cors);
  const members = await gameCall(env, gameId, { op: "members" });
  if (!members.ok) return reply(404, { error: "not_found" }, cors);
  const roster = members.players.map((player) => player.playerId);
  if (await callerBlocked(ready.boards, ready.caller.ownerId, roster)) return reply(409, { error: "blocked" }, cors);
  const answer = await gameCall(env, gameId, { op: "join", callerId: ready.caller.ownerId, joinedHole });
  if (answer.ok) {
    await unindexInvite(ready.boards, ready.caller.ownerId, gameId);
    return reply(200, { game: answer.game }, cors);
  }
  return mapScore(answer, cors);
}

/** POST /v1/shared-games/:gameId/decline  { playerId } → { ok: true }. Only the invited friend, before joining. */
async function postDecline(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = stripWagerKeys(parsed.value);
  if (!body || typeof body !== "object" || Array.isArray(body) || unknownFields(body, ["playerId"])) {
    return reply(400, { error: "invalid_body" }, cors);
  }
  if (typeof body.playerId !== "string" || !ID_RE.test(body.playerId)) return reply(400, { error: "invalid_body" }, cors);
  if (body.playerId !== ready.caller.ownerId) return reply(403, { error: "forbidden" }, cors);
  const answer = await gameCall(env, gameId, { op: "decline", callerId: ready.caller.ownerId });
  if (answer.ok) {
    await unindexInvite(ready.boards, ready.caller.ownerId, gameId);
    return reply(200, { ok: true }, cors);
  }
  return mapScore(answer, cors);
}

/**
 * POST /v1/shared-games/:gameId/teams/:n  { name } → { team: { number, name } }
 * Any player on team n renames it; anyone else is 403. 1–20 code points after a
 * trim, no control characters, and not caught by the team-name filter.
 */
async function postTeamName(request, env, cors, gameId, team) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = stripWagerKeys(parsed.value);
  if (!body || typeof body !== "object" || Array.isArray(body) || unknownFields(body, ["name"])) {
    return reply(400, { error: "invalid_body" }, cors);
  }
  const name = cleanTeamName(body.name);
  if (!name || teamNameHitsBlocklist(name)) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, { op: "rename", callerId: ready.caller.ownerId, team, name });
  if (answer.ok) return reply(200, { team: answer.team }, cors);
  return mapScore(answer, cors);
}

/**
 * POST /v1/shared-games/:gameId/suggestions
 *   { suggestionId, playerId, hole, strokes, rev } → { suggestion: { id, status: "open" } }
 * Another player suggests a fix to a player's standing score. Not for a guest
 * (the host keeps it) and not for your own score. rev is the cell's current
 * rev; a stale one is 409 stale_rev with the standing cell. The standing score
 * does not change until that player accepts.
 */
async function postSuggestion(request, env, cors, gameId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = stripWagerKeys(parsed.value);
  if (!body || typeof body !== "object" || Array.isArray(body)) return reply(400, { error: "invalid_body" }, cors);
  if (unknownFields(body, ["suggestionId", "playerId", "hole", "strokes", "rev"])) return reply(400, { error: "invalid_body" }, cors);
  if (typeof body.suggestionId !== "string" || !ID_RE.test(body.suggestionId)) return reply(400, { error: "invalid_body" }, cors);
  if (typeof body.playerId !== "string" || !ID_RE.test(body.playerId)) return reply(400, { error: "invalid_body" }, cors);
  if (!Number.isInteger(body.hole) || body.hole < 1 || body.hole > HOLE_MAX) return reply(400, { error: "invalid_body" }, cors);
  if (!Number.isInteger(body.strokes) || body.strokes < STROKE_MIN || body.strokes > STROKE_MAX) {
    return reply(400, { error: "invalid_body" }, cors);
  }
  if (!Number.isInteger(body.rev) || body.rev < 1 || body.rev > 1_000_000) return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, {
    op: "suggest",
    callerId: ready.caller.ownerId,
    now: Date.now(),
    suggestionId: body.suggestionId,
    playerId: body.playerId,
    hole: body.hole,
    strokes: body.strokes,
    rev: body.rev,
  });
  if (answer.ok) return reply(200, { suggestion: answer.suggestion }, cors);
  return mapScore(answer, cors);
}

/**
 * POST /v1/shared-games/:gameId/suggestions/:id  { action: "accept" | "keep" }
 *   → { suggestion: { id, status: "accepted" | "kept" } }
 * Only the player the suggestion is for. Accept writes it as their own score if
 * the cell is still at the rev it was made against (else 409 stale_rev with the
 * cell). Keep closes it and leaves the score as it is.
 */
async function postSuggestionAction(request, env, cors, gameId, suggestionId) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = stripWagerKeys(parsed.value);
  if (!body || typeof body !== "object" || Array.isArray(body) || unknownFields(body, ["action"])) {
    return reply(400, { error: "invalid_body" }, cors);
  }
  if (body.action !== "accept" && body.action !== "keep") return reply(400, { error: "invalid_body" }, cors);
  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const answer = await gameCall(env, gameId, {
    op: "resolve",
    callerId: ready.caller.ownerId,
    now: Date.now(),
    suggestionId,
    action: body.action,
  });
  if (answer.ok) return reply(200, { suggestion: answer.suggestion }, cors);
  return mapScore(answer, cors);
}

/**
 * GET /v1/shared-games/invites → { invites: [{ gameId, hostName, format, course, courseId?, courseName?, invitedAt }] }
 * The caller's invites still waiting on them, newest first, so an invitee whose
 * push never arrived (or was cleared) still sees the Join row. Each one is
 * checked against its game: still "sent" to the caller's ownerId, the caller
 * not already on the card, and no block either way with anyone on it. Same
 * auth and read limit as GET /v1/shared-games/:gameId. hostName and course
 * come from the invite push text when it had them (course only for the
 * Scramble body), else the host's own Friends name and null. courseId and
 * courseName come from the game (or the invite body, stored on the list row)
 * and are omitted when absent, so older clients that never sent them keep
 * the same shape. The read limit is the card read limit in its own bucket,
 * so it never eats a live card's reads.
 */
async function listMyInvites(request, env, cors) {
  const ready = await readyCaller(request, env, cors);
  if (ready.response) return ready.response;
  const rejected = await rejectGetBody(request, cors);
  if (rejected) return rejected;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysginv:", "ipsginv:", cors);
  if (limited) return limited;
  const me = ready.caller.ownerId;
  const prefix = `${friendKvKey("sginv", me)}:`;
  const rows = [];
  for (const name of await listKeysByPrefix(ready.boards, prefix)) {
    const gameId = name.slice(prefix.length);
    if (!ID_RE.test(gameId)) continue;
    const stored = parseIndexRow(await friendGet(ready.boards, name));
    if (stored) rows.push({ gameId, ...stored });
  }
  rows.sort((a, b) => b.at - a.at);
  const invites = [];
  for (const row of rows) {
    if (invites.length >= SHARED_INVITE_LIST_MAX) break;
    const answer = await gameCall(env, row.gameId, { op: "pending", callerId: me });
    if (!answer.ok) {
      // The game is gone, or the Durable Object is busy: only a missing game drops the row.
      if (answer.error === "not_found") await unindexInvite(ready.boards, me, row.gameId);
      continue;
    }
    if (!answer.pending) {
      await unindexInvite(ready.boards, me, row.gameId);
      continue;
    }
    if (await callerBlocked(ready.boards, me, answer.playerIds)) continue;
    let hostName = row.hostName;
    if (!hostName) hostName = readInviteName(await friendGet(ready.boards, friendKvKey("ownname", answer.organizerId)));
    const item = {
      gameId: row.gameId,
      hostName: hostName || null,
      format: answer.format,
      course: row.course,
      invitedAt: answer.invitedAt,
    };
    attachCourse(item, answer.courseId || row.courseId, answer.courseName || row.courseName);
    invites.push(item);
  }
  return reply(200, { invites }, cors);
}

function parseIndexRow(raw) {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || !Number.isFinite(value.at)) return null;
    return {
      at: value.at,
      hostName: typeof value.hostName === "string" && value.hostName ? value.hostName : null,
      course: typeof value.course === "string" && value.course ? value.course : null,
      courseId: typeof value.courseId === "string" && value.courseId ? value.courseId : null,
      courseName: typeof value.courseName === "string" && value.courseName ? value.courseName : null,
    };
  } catch {
    return null;
  }
}

/** Host name and course as the push showed them: the approved title, and the Scramble body when sent. */
function inviteTextFromPush(push) {
  const title = INVITE_TITLE_RE.exec(push && typeof push.title === "string" ? push.title.trim() : "");
  const hostName = title ? title[1].trim() : "";
  const body = INVITE_SCRAMBLE_BODY_RE.exec(push && typeof push.body === "string" ? push.body : "");
  const course = body ? body[1].trim() : "";
  return {
    hostName: hostName && [...hostName].length <= 64 ? hostName : null,
    course: course && [...course].length <= 120 ? course : null,
  };
}

/** Best effort, after the invites are stored: one row per invitee, read by GET /v1/shared-games/invites. */
async function indexInvites(boards, gameId, organizerId, friendIds, push, course = {}) {
  if (!Array.isArray(friendIds) || friendIds.length === 0) return;
  const text = inviteTextFromPush(push);
  const value = JSON.stringify(
    attachCourse(
      { at: Date.now(), organizerId, hostName: text.hostName, course: text.course },
      course.courseId,
      course.courseName,
    ),
  );
  for (const friendId of friendIds) {
    try {
      await friendPut(boards, `${friendKvKey("sginv", friendId)}:${gameId}`, value, {
        expirationTtl: SHARED_INVITE_LIST_TTL_SECONDS,
      });
    } catch {
      // Best effort: the invite itself is stored in the game.
    }
  }
}

async function unindexInvite(boards, friendId, gameId) {
  try {
    await friendDelete(boards, `${friendKvKey("sginv", friendId)}:${gameId}`);
  } catch {
    // Best effort: the list checks each game anyway.
  }
}

function normalizeInvites(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid_body" };
  if (unknownFields(body, ["invitees", "push", "courseId", "courseName"])) return { error: "invalid_body" };
  if (!Array.isArray(body.invitees) || body.invitees.length < 1 || body.invitees.length > SHARED_MAX_PLAYERS) {
    return { error: "invalid_body" };
  }
  const invitees = [];
  const seen = new Set();
  let overTeams = false;
  for (const row of body.invitees) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return { error: "invalid_body" };
    if (unknownFields(row, ["playerId", "friendId", "team"])) return { error: "invalid_body" };
    if (typeof row.playerId !== "string" || !ID_RE.test(row.playerId)) return { error: "invalid_body" };
    if (typeof row.friendId !== "string" || !ID_RE.test(row.friendId)) return { error: "invalid_body" };
    // The Worker's player identity: an invited friend plays as their own ownerId.
    if (row.playerId !== row.friendId || seen.has(row.playerId)) return { error: "invalid_body" };
    seen.add(row.playerId);
    if (typeof row.team !== "number" || !Number.isInteger(row.team) || row.team < 1) return { error: "invalid_body" };
    if (row.team > SHARED_MAX_TEAMS) overTeams = true;
    invitees.push({ playerId: row.playerId, friendId: row.friendId, team: row.team });
  }
  const push = body.push;
  if (!push || typeof push !== "object" || Array.isArray(push) || unknownFields(push, ["title", "body"])) {
    return { error: "invalid_body" };
  }
  if (typeof push.title !== "string" || push.title.trim().length < 1 || push.title.length > PUSH_TITLE_MAX) {
    return { error: "invalid_body" };
  }
  if (push.body != null && (typeof push.body !== "string" || push.body.trim().length < 1 || push.body.length > PUSH_BODY_MAX)) {
    return { error: "invalid_body" };
  }
  if (overTeams) return { error: "cap" };
  const course = normalizeCourseFields(body);
  if (course.error) return course;
  return {
    invitees,
    push: { title: push.title, ...(push.body != null ? { body: push.body } : {}) },
    courseId: course.courseId,
    courseName: course.courseName,
  };
}

/** Best effort, after the invites are stored. A friend with no push token has notifications off. */
async function sendInvitePushes(env, boards, gameId, friendIds, push) {
  if (!Array.isArray(friendIds) || friendIds.length === 0) return;
  const messages = [];
  for (const friendId of friendIds) {
    const token = await friendGet(boards, friendKvKey("push", friendId));
    if (typeof token !== "string" || !PUSH_TOKEN_RE.test(token)) continue;
    messages.push({
      to: token,
      title: push.title,
      ...(push.body ? { body: push.body } : {}),
      sound: "default",
      data: { kind: SHARED_INVITE_PUSH_KIND, gameId },
    });
  }
  if (messages.length === 0) return;
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (env && typeof env.EXPO_ACCESS_TOKEN === "string" && env.EXPO_ACCESS_TOKEN.length > 0) {
    headers.Authorization = `Bearer ${env.EXPO_ACCESS_TOKEN}`;
  }
  try {
    await fetch(EXPO_PUSH_URL, { method: "POST", headers, body: JSON.stringify(stripWagerKeys(messages)) });
  } catch {
    // Best effort: the invites are already stored.
  }
}

async function storeNewGame(ready, env, cors, game) {
  let gameId = game.gameId;
  const clientId = typeof gameId === "string";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (!gameId) gameId = randomOwnerId();
    const answer = await gameCall(env, gameId, {
      op: "create",
      now: Date.now(),
      game: { ...game, gameId },
    });
    if (answer.ok) return reply(200, { game: answer.game }, cors);
    if (answer.error === "cap" || answer.error === "wolf") return reply(409, { error: answer.error }, cors);
    if (answer.error === "exists") {
      const current = await gameCall(env, gameId, { op: "read", callerId: ready.caller.ownerId });
      if (current.ok && current.game.organizerId === ready.caller.ownerId && sameRoster(current.game, game)) {
        return reply(200, { game: current.game }, cors);
      }
      if (clientId && current.ok && current.game.organizerId === ready.caller.ownerId) {
        return reply(409, { error: "refused" }, cors);
      }
      if (clientId) return reply(404, { error: "not_found" }, cors);
      gameId = null;
      continue;
    }
    return reply(503, { error: "unavailable" }, cors);
  }
  return reply(503, { error: "unavailable" }, cors);
}

function mapRead(answer, cors) {
  if (answer.ok) {
    const body = { game: answer.game, scores: answer.scores };
    if (answer.pairPick) body.pairPick = answer.pairPick;
    return reply(200, body, cors);
  }
  if (answer.error === "forbidden") return reply(403, { error: "forbidden" }, cors);
  if (answer.error === "not_found") return reply(404, { error: "not_found" }, cors);
  return reply(503, { error: "unavailable" }, cors);
}

function mapScore(answer, cors) {
  if (answer.ok) return reply(200, { cell: answer.cell }, cors);
  if (answer.error === "stale_rev") return reply(409, { error: "stale_rev", cell: answer.cell }, cors);
  if (answer.error === "blocked" || answer.error === "cap" || answer.error === "wolf" || answer.error === "refused") {
    return reply(409, { error: answer.error }, cors);
  }
  if (answer.error === "forbidden") return reply(403, { error: "forbidden" }, cors);
  if (answer.error === "invalid_body") return reply(400, { error: "invalid_body" }, cors);
  if (answer.error === "not_found") return reply(404, { error: "not_found" }, cors);
  return reply(503, { error: "unavailable" }, cors);
}

async function readyCaller(request, env, cors) {
  const friendKey = readFriendKey(request);
  if (!friendKey) return { response: reply(401, { error: "key_required" }, cors) };
  const boards = boardsBinding(env);
  if (!boards || !guessNamespace(env) || !sharedNamespace(env)) {
    return { response: reply(503, { error: "unavailable" }, cors) };
  }
  const caller = await loadCaller(boards, friendKey);
  if (!caller) return { response: reply(401, { error: "key_required" }, cors) };
  return { boards, caller, friendKey };
}

/** Game exists and the caller is on its list, and is not blocked either way with anyone else on it. */
async function accessGame(ready, env, cors, gameId) {
  const members = await gameCall(env, gameId, { op: "members" });
  if (!members.ok) return { response: reply(404, { error: "not_found" }, cors) };
  const ids = members.players.map((player) => player.playerId);
  if (!ids.includes(ready.caller.ownerId)) return { response: reply(403, { error: "forbidden" }, cors) };
  if (await callerBlocked(ready.boards, ready.caller.ownerId, ids)) {
    return { response: reply(409, { error: "blocked" }, cors) };
  }
  return { members };
}

async function callerBlocked(boards, callerId, playerIds) {
  for (const playerId of playerIds) {
    if (await blockedEitherWay(boards, callerId, playerId)) return true;
  }
  return false;
}

async function rosterHasBlock(boards, playerIds) {
  for (let i = 0; i < playerIds.length; i += 1) {
    for (let j = i + 1; j < playerIds.length; j += 1) {
      if (await blockedEitherWay(boards, playerIds[i], playerIds[j])) return true;
    }
  }
  return false;
}

async function blockedEitherWay(boards, left, right) {
  if (left === right) return false;
  return (await hasBlock(boards, left, right)) || (await hasBlock(boards, right, left));
}

function sharedNamespace(env) {
  const ns = env && env.SHARED_GAMES;
  if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") return null;
  return ns;
}

async function gameCall(env, gameId, op) {
  const ns = sharedNamespace(env);
  if (!ns) return { ok: false, error: "unavailable" };
  try {
    const stub = ns.get(ns.idFromName(`shared:${gameId}`));
    const res = await stub.fetch("https://shared-game.internal/game", {
      method: "POST",
      body: JSON.stringify(op),
    });
    const body = await res.json();
    return body && typeof body === "object" ? body : { ok: false, error: "unavailable" };
  } catch {
    return { ok: false, error: "unavailable" };
  }
}

function normalizeCreate(body, organizerId) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid_body" };
  if (unknownFields(body, ["gameId", "format", "scoring", "options", "teams", "players", "courseId", "courseName"])) {
    return { error: "invalid_body" };
  }
  let gameId = null;
  if (body.gameId != null) {
    if (typeof body.gameId !== "string" || !ID_RE.test(body.gameId)) return { error: "invalid_body" };
    gameId = body.gameId;
  }
  if (!SHARED_FORMATS.includes(body.format)) return { error: "invalid_body" };
  if (body.scoring !== "gross" && body.scoring !== "net") return { error: "invalid_body" };
  const options = normalizeOptions(body.format, body.options == null ? {} : body.options);
  if (options.error) return options;
  const teams = normalizeTeams(body.teams == null ? [] : body.teams);
  if (teams.error) return teams;
  const players = normalizePlayers(body.players, organizerId);
  if (players.error) return players;
  const linked = linkTeams(teams.teams, players.players);
  if (linked.error) return linked;
  const cap = rosterCap(body.format, linked.teams, linked.players);
  if (cap) return { error: cap };
  const course = normalizeCourseFields(body);
  if (course.error) return course;
  return {
    game: {
      gameId,
      organizerId,
      format: body.format,
      scoring: body.scoring,
      options: options.options,
      teams: linked.teams,
      players: linked.players,
      courseId: course.courseId,
      courseName: course.courseName,
    },
  };
}

/** Optional courseId / courseName: trim, cap length, reject a non-string, treat empty as absent. */
function normalizeCourseFields(body) {
  const courseId = normalizeOptionalCourseText(body.courseId, COURSE_ID_MAX);
  if (courseId.error) return courseId;
  const courseName = normalizeOptionalCourseText(body.courseName, COURSE_NAME_MAX);
  if (courseName.error) return courseName;
  return { courseId: courseId.value, courseName: courseName.value };
}

function normalizeOptionalCourseText(value, max) {
  if (value == null) return { value: null };
  if (typeof value !== "string") return { error: "invalid_body" };
  const text = value.trim();
  if (text.length === 0) return { value: null };
  if (text.length > max) return { error: "invalid_body" };
  if (/[\u0000-\u001F\u007F]/.test(text)) return { error: "invalid_body" };
  return { value: text };
}

function attachCourse(target, courseId, courseName) {
  if (courseId) target.courseId = courseId;
  if (courseName) target.courseName = courseName;
  return target;
}

function normalizeOptions(format, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "invalid_body" };
  if (format === "bestBall") {
    if (unknownFields(raw, ["balls", "matchPlay"])) return { error: "invalid_body" };
    const balls = raw.balls == null ? 1 : raw.balls;
    const matchPlay = raw.matchPlay == null ? false : raw.matchPlay;
    if (balls !== 1 && balls !== 2) return { error: "invalid_body" };
    if (typeof matchPlay !== "boolean") return { error: "invalid_body" };
    return { options: { balls, matchPlay } };
  }
  if (unknownFields(raw, [])) return { error: "invalid_body" };
  return { options: {} };
}

function normalizeTeams(raw) {
  if (!Array.isArray(raw)) return { error: "invalid_body" };
  const teams = [];
  const seen = new Set();
  for (const team of raw) {
    if (!team || typeof team !== "object" || Array.isArray(team)) return { error: "invalid_body" };
    if (unknownFields(team, ["number", "name", "memberIds"])) return { error: "invalid_body" };
    if (typeof team.number !== "number" || !Number.isInteger(team.number) || team.number < 1) {
      return { error: "invalid_body" };
    }
    if (seen.has(team.number)) return { error: "invalid_body" };
    seen.add(team.number);
    const name = cleanTeamName(team.name);
    if (!name) return { error: "invalid_body" };
    if (!Array.isArray(team.memberIds) || team.memberIds.length < 1) return { error: "invalid_body" };
    const memberIds = [];
    const members = new Set();
    for (const id of team.memberIds) {
      if (typeof id !== "string" || !ID_RE.test(id) || members.has(id)) return { error: "invalid_body" };
      members.add(id);
      memberIds.push(id);
    }
    memberIds.sort();
    teams.push({ number: team.number, name, memberIds });
  }
  teams.sort((a, b) => a.number - b.number);
  return { teams };
}

function normalizePlayers(raw, organizerId) {
  if (!Array.isArray(raw) || raw.length < 1) return { error: "invalid_body" };
  const players = [];
  const seen = new Set();
  let organizer = false;
  for (const player of raw) {
    if (!player || typeof player !== "object" || Array.isArray(player)) return { error: "invalid_body" };
    if (unknownFields(player, ["playerId", "installId", "guest", "team", "name"])) return { error: "invalid_body" };
    if (typeof player.playerId !== "string" || !ID_RE.test(player.playerId) || seen.has(player.playerId)) {
      return { error: "invalid_body" };
    }
    seen.add(player.playerId);
    if (typeof player.guest !== "boolean") return { error: "invalid_body" };
    let installId = null;
    if (player.installId != null) {
      if (typeof player.installId !== "string" || !ID_RE.test(player.installId)) return { error: "invalid_body" };
      installId = player.installId;
    } else if (!player.guest) {
      return { error: "invalid_body" };
    }
    let team = null;
    if (player.team != null) {
      if (typeof player.team !== "number" || !Number.isInteger(player.team) || player.team < 1) {
        return { error: "invalid_body" };
      }
      team = player.team;
    }
    let name = null;
    if (player.name != null) {
      name = cleanPlayerName(player.name);
      if (!name) return { error: "invalid_body" };
    }
    if (player.playerId === organizerId) {
      if (player.guest) return { error: "invalid_body" };
      organizer = true;
    }
    players.push({ playerId: player.playerId, installId, guest: player.guest, team, name });
  }
  if (!organizer) return { error: "invalid_body" };
  players.sort((a, b) => (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0));
  return { players };
}

function linkTeams(teams, players) {
  const byId = new Map(players.map((player) => [player.playerId, player]));
  const teamOf = new Map();
  for (const team of teams) {
    for (const id of team.memberIds) {
      if (!byId.has(id) || teamOf.has(id)) return { error: "invalid_body" };
      teamOf.set(id, team.number);
    }
  }
  for (const player of players) {
    const listed = teamOf.has(player.playerId) ? teamOf.get(player.playerId) : null;
    if (player.team == null) player.team = listed;
    else if (player.team !== listed) return { error: "invalid_body" };
  }
  return { teams, players };
}

function rosterCap(format, teams, players) {
  if (players.length > SHARED_MAX_PLAYERS) return "cap";
  if (teams.length > SHARED_MAX_TEAMS) return "cap";
  for (const team of teams) {
    if (team.number > SHARED_MAX_TEAMS || team.memberIds.length > SHARED_MAX_PER_TEAM) return "cap";
  }
  if (format === "wolf" && players.length !== SHARED_WOLF_PLAYERS) return "wolf";
  return null;
}

function normalizeScore(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid_body" };
  if (unknownFields(body, ["playerId", "hole", "strokes", "rev", "clientWriteId"])) return { error: "invalid_body" };
  if (typeof body.playerId !== "string" || !ID_RE.test(body.playerId)) return { error: "invalid_body" };
  if (typeof body.clientWriteId !== "string" || !ID_RE.test(body.clientWriteId)) return { error: "invalid_body" };
  if (!Number.isInteger(body.hole) || body.hole < 1 || body.hole > HOLE_MAX) return { error: "invalid_body" };
  if (!Number.isInteger(body.strokes) || body.strokes < STROKE_MIN || body.strokes > STROKE_MAX) {
    return { error: "invalid_body" };
  }
  if (!Number.isInteger(body.rev) || body.rev < 0 || body.rev > 1_000_000) return { error: "invalid_body" };
  return {
    score: {
      playerId: body.playerId,
      hole: body.hole,
      strokes: body.strokes,
      rev: body.rev,
      clientWriteId: body.clientWriteId,
    },
  };
}

function cleanTeamName(raw) {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (name.length < 1 || [...name].length > SHARED_TEAM_NAME_MAX) return null;
  if (/[\u0000-\u001F\u007F]/.test(name)) return null;
  return name;
}

function cleanPlayerName(raw) {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/\s+/g, " ").trim();
  return readInviteName(name);
}

function sameRoster(stored, desired) {
  return JSON.stringify(canonical(stored)) === JSON.stringify(canonical(desired));
}

function canonical(game) {
  return {
    format: game.format,
    scoring: game.scoring,
    options: game.options,
    organizerId: game.organizerId,
    teams: game.teams.map((team) => ({
      number: team.number,
      name: team.name,
      memberIds: [...team.memberIds].sort(),
    })),
    players: game.players
      .map((player) => ({
        playerId: player.playerId,
        installId: player.installId ?? null,
        guest: player.guest,
        team: player.team ?? null,
        name: player.name ?? null,
      }))
      .sort((a, b) => (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0)),
  };
}

async function rejectGetBody(request, cors) {
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, true);
  if (parsed.error) return bodyError(parsed, cors);
  if (!parsed.empty) return reply(400, { error: "invalid_body" }, cors);
  return null;
}

function bodyError(parsed, cors) {
  if (parsed.status === 413) return reply(413, { error: "payload_too_large" }, cors);
  return reply(400, { error: "invalid_body" }, cors);
}

function reply(status, body, cors, extra) {
  return friendJson(status, stripWagerKeys(body), cors, extra);
}

function gameJson(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** One SQLite Durable Object per shared game. Score writes are one synchronous transaction. */
export class SharedGame {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.#ready = ctx.blockConcurrencyWhile(async () => {
      this.#ensure();
    });
  }

  #ready;

  async fetch(request) {
    await this.#ready;
    if (request.method !== "POST") return gameJson({ ok: false, error: "method_not_allowed" });
    let body;
    try {
      body = await request.json();
    } catch {
      return gameJson({ ok: false, error: "invalid_body" });
    }
    const op = body && body.op;
    try {
      if (op === "create") return gameJson(this.ctx.storage.transactionSync(() => this.#create(body)));
      if (op === "members") return gameJson(this.#members());
      if (op === "pending") return gameJson(this.#pending(body));
      if (op === "read") return gameJson(this.#read(body));
      if (op === "score") return gameJson(this.ctx.storage.transactionSync(() => this.#score(body)));
      if (op === "invite") return gameJson(this.ctx.storage.transactionSync(() => this.#invite(body)));
      if (op === "join") return gameJson(this.ctx.storage.transactionSync(() => this.#join(body)));
      if (op === "decline") return gameJson(this.ctx.storage.transactionSync(() => this.#decline(body)));
      if (op === "rename") return gameJson(this.ctx.storage.transactionSync(() => this.#rename(body)));
      if (op === "suggest") return gameJson(this.ctx.storage.transactionSync(() => this.#suggest(body)));
      if (op === "resolve") return gameJson(this.ctx.storage.transactionSync(() => this.#resolve(body)));
      if (op === "pairs") return gameJson(this.ctx.storage.transactionSync(() => this.#pairs(body)));
      if (op === "sideRead") return gameJson(this.#sideRead(body));
      if (op === "sideConfig") return gameJson(this.ctx.storage.transactionSync(() => this.#sideConfig(body)));
      if (op === "sideMe") return gameJson(this.ctx.storage.transactionSync(() => this.#sideMe(body)));
      if (op === "sidePress") return gameJson(this.ctx.storage.transactionSync(() => this.#sidePress(body)));
      if (op === "wolfRead") return gameJson(this.#wolfRead(body));
      if (op === "wolfOrder") return gameJson(this.ctx.storage.transactionSync(() => this.#wolfSetOrder(body)));
      if (op === "wolfPick") return gameJson(this.ctx.storage.transactionSync(() => this.#wolfPick(body)));
      if (op === "wolfClear") return gameJson(this.ctx.storage.transactionSync(() => this.#wolfClear(body)));
    } catch {
      return gameJson({ ok: false, error: "unavailable" });
    }
    return gameJson({ ok: false, error: "invalid_body" });
  }

  #ensure() {
    for (const statement of GAME_SCHEMA) this.ctx.storage.sql.exec(statement);
    this.#ensureCourseColumns();
    this.#ensureSideGameColumns();
  }

  /** Existing games were created without left_after_hole on side_game_player; add it once, nullable. */
  #ensureSideGameColumns() {
    try {
      this.#run("ALTER TABLE side_game_player ADD COLUMN left_after_hole INTEGER");
    } catch {
      // Already present: new games get the column from GAME_SCHEMA.
    }
    try {
      this.#run("ALTER TABLE side_game_player ADD COLUMN play_spans TEXT");
    } catch {
      // Already present.
    }
  }

  /** Existing games were created without course columns; add them once, nullable. */
  #ensureCourseColumns() {
    for (const column of ["course_id", "course_name"]) {
      try {
        this.#run(`ALTER TABLE game ADD COLUMN ${column} TEXT`);
      } catch {
        // Already present: new games get the columns from GAME_SCHEMA.
      }
    }
  }

  #sql(query, ...bindings) {
    return this.ctx.storage.sql.exec(query, ...bindings).toArray();
  }

  #run(query, ...bindings) {
    this.ctx.storage.sql.exec(query, ...bindings);
  }

  #gameRow() {
    const rows = this.#sql("SELECT * FROM game WHERE id = 1");
    return rows.length === 1 ? rows[0] : null;
  }

  #player(playerId) {
    const rows = this.#sql("SELECT * FROM player WHERE player_id = ?", playerId);
    return rows.length === 1 ? rows[0] : null;
  }

  #isPlayer(playerId) {
    return !!this.#player(playerId);
  }

  #history(playerId, hole) {
    return this.#sql(
      "SELECT rev, strokes, entered_by, source, client_write_id, at FROM score_history WHERE player_id = ? AND hole = ? ORDER BY rev",
      playerId,
      hole,
    );
  }

  #create({ game, now }) {
    if (this.#gameRow()) return { ok: false, error: "exists" };
    const cap = rosterCap(game.format, game.teams, game.players);
    if (cap) return { ok: false, error: cap };
    this.#run(
      `INSERT INTO game (id, game_id, organizer_id, format, scoring, options_json, created_at, course_id, course_name)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      game.gameId,
      game.organizerId,
      game.format,
      game.scoring,
      JSON.stringify(game.options ?? {}),
      now,
      game.courseId || null,
      game.courseName || null,
    );
    for (const team of game.teams) {
      this.#run("INSERT INTO team (number, name) VALUES (?, ?)", team.number, team.name);
    }
    for (const player of game.players) {
      this.#run(
        "INSERT INTO player (player_id, install_id, guest, team, name) VALUES (?, ?, ?, ?, ?)",
        player.playerId,
        player.installId,
        player.guest ? 1 : 0,
        player.team,
        player.name,
      );
    }
    return { ok: true, game: this.#publicGame(this.#gameRow()) };
  }

  #members() {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    const players = this.#sql("SELECT player_id, guest FROM player ORDER BY player_id").map((player) => ({
      playerId: player.player_id,
      guest: Number(player.guest) === 1,
    }));
    return { ok: true, organizerId: row.organizer_id, players };
  }

  /** Is there an invite still waiting on this caller? Never returns scores. */
  #pending({ callerId }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    const playerIds = this.#sql("SELECT player_id FROM player ORDER BY player_id").map((player) => player.player_id);
    const invite = this.#sql("SELECT status, at FROM invite WHERE player_id = ? AND friend_id = ?", callerId, callerId);
    const pending = invite.length === 1 && invite[0].status === "sent" && !playerIds.includes(callerId);
    return {
      ok: true,
      pending,
      format: row.format,
      organizerId: row.organizer_id,
      playerIds,
      invitedAt: pending ? Number(invite[0].at) : null,
      courseId: row.course_id || null,
      courseName: row.course_name || null,
    };
  }

  #read({ callerId }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    const pairPick = this.#pairPick();
    return { ok: true, game: this.#publicGame(row), scores: this.#scores(), ...(pairPick ? { pairPick } : {}) };
  }

  #pairPick() {
    const rows = this.#sql("SELECT picked_by, pairs_json, rev, at FROM pair_pick WHERE id = 1");
    if (rows.length !== 1) return null;
    let pairs;
    try {
      pairs = JSON.parse(rows[0].pairs_json);
    } catch {
      return null;
    }
    if (!Array.isArray(pairs)) return null;
    return {
      pickedBy: rows[0].picked_by ?? null,
      pairs,
      rev: Number(rows[0].rev),
      at: Number(rows[0].at),
    };
  }

  #storePairPick(pick) {
    this.#run(
      `INSERT OR REPLACE INTO pair_pick (id, picked_by, pairs_json, rev, at)
       VALUES (1, ?, ?, ?, ?)`,
      pick.pickedBy,
      JSON.stringify(pick.pairs),
      pick.rev,
      pick.at,
    );
  }

  /** The same lock as the app: true once a standing score is posted (an own or host entry, not a bare suggestion). */
  #hole1Scored() {
    return this.#sql("SELECT 1 AS n FROM score_history WHERE source IN ('own', 'host') LIMIT 1").length > 0;
  }

  #sideBody(row) {
    const config = this.#sql("SELECT config_json, version FROM side_game_config WHERE id = 1");
    if (config.length !== 1) return null;
    let parsed;
    try {
      parsed = JSON.parse(config[0].config_json);
    } catch {
      return null;
    }
    const players = this.#sql(
      "SELECT player_id, opted_in, confirmed_version, left_after_hole, play_spans, updated_at FROM side_game_player ORDER BY player_id",
    ).map((player) => {
      const leftAfterHole = player.left_after_hole == null ? null : Number(player.left_after_hole);
      const playSpans = readSpans(player.play_spans);
      return {
        playerId: player.player_id,
        optedIn: Number(player.opted_in) === 1,
        confirmedVersion: player.confirmed_version == null ? null : Number(player.confirmed_version),
        ...(leftAfterHole != null ? { leftAfterHole } : {}),
        ...(playSpans && playSpans.length > 0 ? { playSpans } : {}),
        updatedAt: Number(player.updated_at),
      };
    });
    return { configVersion: Number(config[0].version), config: parsed, organizerId: row.organizer_id, players };
  }

  #sideCurrentVersion() {
    const rows = this.#sql("SELECT version FROM side_game_config WHERE id = 1");
    return rows.length === 1 ? Number(rows[0].version) : 0;
  }

  #sideRead({ callerId }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    const side = this.#sideBody(row);
    return side ? { ok: true, side } : { ok: false, error: "no_side_games" };
  }

  #sideSeen(callerId, clientWriteId) {
    return this.#sql("SELECT 1 AS n FROM side_game_write WHERE caller_id = ? AND client_write_id = ?", callerId, clientWriteId).length > 0;
  }

  #sideRemember(callerId, clientWriteId) {
    this.#run("INSERT INTO side_game_write (caller_id, client_write_id) VALUES (?, ?)", callerId, clientWriteId);
  }

  /**
   * Organizer only, and only before any score is posted. baseVersion must equal the stored version
   * (null when nothing is stored). A write bumps the version and clears every confirm; opt-ins stay.
   * A repeated clientWriteId from the same caller answers with the standing state and changes nothing.
   */
  #sideConfig({ callerId, config, baseVersion, clientWriteId, now }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    if (row.organizer_id !== callerId) return { ok: false, error: "forbidden" };
    if (this.#sideSeen(callerId, clientWriteId)) return { ok: true, side: this.#sideBody(row) };
    if (this.#hole1Scored()) return { ok: false, error: "locked_after_hole_1" };
    const current = this.#sideCurrentVersion();
    if ((baseVersion ?? 0) !== current) return { ok: false, error: "stale_version", configVersion: current };
    this.#run(
      `INSERT OR REPLACE INTO side_game_config (id, config_json, version, updated_at) VALUES (1, ?, ?, ?)`,
      JSON.stringify(config),
      current + 1,
      now,
    );
    this.#run("UPDATE side_game_player SET confirmed_version = NULL, updated_at = ? WHERE confirmed_version IS NOT NULL", now);
    this.#sideRemember(callerId, clientWriteId);
    return { ok: true, side: this.#sideBody(row) };
  }

  /** Standing scores per hole, keyed by player id, from each cell's standing entry. */
  #standingScores() {
    const byHole = new Map();
    for (const cell of this.#scores()) {
      if (!byHole.has(cell.hole)) byHole.set(cell.hole, { hole: cell.hole, scores: {} });
      byHole.get(cell.hole).scores[cell.playerId] = cell.strokes;
    }
    return [...byHole.values()];
  }

  /**
   * Append one manual press. Allowed after hole 1 (presses are the exception to the lock).
   * The caller must be a player on the game, and the organizer or a player on a side down in
   * that segment, judged from the standing scores and the stored config. A press already
   * stored for the same (segment, startHole) is a replay: 200 with the standing state.
   * Another press on a segment that already has one is 409 press_cap. The append keeps every
   * stored press, leaves configVersion and confirms alone, and never touches base terms.
   */
  #sidePress({ callerId, segment, startHole, clientWriteId, holeCount, startHoleOfRound, strokeIndexes, now }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    const stored = this.#sql("SELECT config_json, version FROM side_game_config WHERE id = 1");
    if (stored.length !== 1) return { ok: false, error: "no_side_games" };
    let config;
    try {
      config = JSON.parse(stored[0].config_json);
    } catch {
      return { ok: false, error: "no_side_games" };
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) return { ok: false, error: "no_side_games" };
    const presses = storedPresses(config);
    if (presses.some((press) => press.segment === segment && press.startHole === startHole)) {
      return { ok: true, side: this.#sideBody(row) };
    }
    if (this.#sideSeen(callerId, clientWriteId)) return { ok: true, side: this.#sideBody(row) };
    if (presses.some((press) => press.segment === segment)) return { ok: false, error: "press_cap" };
    const version = Number(stored[0].version);
    const sidePlayers = this.#sql("SELECT player_id, opted_in, confirmed_version, left_after_hole, play_spans FROM side_game_player").map((player) => ({
      playerId: player.player_id,
      optedIn: Number(player.opted_in) === 1,
      confirmedVersion: player.confirmed_version == null ? null : Number(player.confirmed_version),
      leftAfterHole: player.left_after_hole == null ? null : Number(player.left_after_hole),
      playSpans: readSpans(player.play_spans),
    }));
    sidePlayers.configVersion = version;
    sidePlayers.organizerId = row.organizer_id;
    const verdict = evaluateManualPress({
      config,
      players: sidePlayers,
      format: row.format,
      scores: this.#standingScores(),
      callerId,
      segment,
      startHole,
      holeCount: holeCount ?? null,
      roundStartHole: startHoleOfRound ?? null,
      strokeIndexes: strokeIndexes ?? null,
    });
    if (!verdict.ok) return { ok: false, error: verdict.reason === "not_authorized" ? "forbidden" : verdict.reason };
    const kept = Array.isArray(config.presses) ? config.presses : [];
    const next = { ...config, presses: [...kept, verdict.press] };
    this.#run("UPDATE side_game_config SET config_json = ?, updated_at = ? WHERE id = 1", JSON.stringify(next), now);
    this.#sideRemember(callerId, clientWriteId);
    return { ok: true, side: this.#sideBody(row) };
  }

  /**
   * The mid-round join hole for targetId, from the side-game config's roster when present,
   * falling back to the game's joined_hole table. Null means the player started from hole 1.
   */
  #sideJoinedHole(targetId) {
    const stored = this.#sql("SELECT config_json FROM side_game_config WHERE id = 1");
    if (stored.length === 1) {
      try {
        const config = JSON.parse(stored[0].config_json);
        if (config && Array.isArray(config.roster)) {
          const entry = config.roster.find((p) => p && p.playerId === targetId);
          if (entry) {
            const h = entry.joinedHole;
            return Number.isInteger(h) && h >= 1 && h <= HOLE_MAX ? h : null;
          }
        }
      } catch {
        // Fall through to joined_hole table.
      }
    }
    const rows = this.#sql("SELECT hole FROM joined_hole WHERE player_id = ?", targetId);
    if (rows.length === 1 && rows[0].hole != null) {
      const h = Number(rows[0].hole);
      return Number.isInteger(h) && h >= 1 && h <= HOLE_MAX ? h : null;
    }
    return null;
  }

  /** True when targetId already has at least one standing score posted on the shared card. */
  #playerHasScore(targetId) {
    return this.#scores().some((cell) => cell.playerId === targetId && cell.strokes != null);
  }

  /**
   * The caller's own opt-in, leave point, and confirm, or the organizer's for a guest.
   * Before hole 1 is scored: opt-in is last write wins, opting out clears confirm, confirm names the
   * current config version.
   * After hole 1 is scored:
   * - Wolf, the organizer, and original players (no joinedHole) are locked (409 locked_after_hole_1).
   * - A mid-round joiner (non-organizer with joinedHole 1..18) may opt in and confirm the current
   *   version until their own first score (and not if they already left with a leave point or were
   *   already unconfirmed at hole 1).
   * - A mid-round joiner may leave at any point (optedIn: false, optional leftAfterHole 1..18).
   *   Once they leave with leftAfterHole set, their finished holes stand and rejoining is refused.
   */
  #sideMe({ callerId, optedIn, confirmVersion, leftAfterHole, playSpans, playerId, clientWriteId, now }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    const targetId = playerId ?? callerId;
    if (targetId !== callerId) {
      const target = this.#player(targetId);
      if (row.organizer_id !== callerId || !target || Number(target.guest) !== 1) return { ok: false, error: "forbidden" };
    }
    if (this.#sideSeen(callerId, clientWriteId)) {
      const seen = this.#sideBody(row);
      return seen ? { ok: true, side: seen } : { ok: false, error: "no_side_games" };
    }
    const current = this.#sideCurrentVersion();
    if (current === 0) return { ok: false, error: "no_side_games" };
    const stored = this.#sql(
      "SELECT opted_in, confirmed_version, left_after_hole, play_spans FROM side_game_player WHERE player_id = ?",
      targetId,
    );
    let opted = stored.length === 1 ? Number(stored[0].opted_in) === 1 : false;
    let confirmed = stored.length === 1 && stored[0].confirmed_version != null ? Number(stored[0].confirmed_version) : null;
    let leftHole = stored.length === 1 && stored[0].left_after_hole != null ? Number(stored[0].left_after_hole) : null;
    let spans = stored.length === 1 ? readSpans(stored[0].play_spans) : null;
    const wasOut = !opted && (leftHole != null || (spans != null && spans.length > 0 && spans[spans.length - 1].throughHole != null));

    const hole1 = this.#hole1Scored();
    const rejoin = hole1 && optedIn === true && wasOut;
    if (hole1) {
      const isMidRoundJoiner = targetId !== row.organizer_id && this.#sideJoinedHole(targetId) != null;
      if (row.format === "wolf" || !isMidRoundJoiner) {
        return { ok: false, error: "locked_after_hole_1" };
      }
      // A joiner who left after scoring may rejoin (Brian, Dec 30, 2026, 1:18 PM CT).
      // A confirm on its own is still refused while they are out.
      if (wasOut && !rejoin && optedIn !== false) {
        return { ok: false, error: "locked_after_hole_1" };
      }
      if (!rejoin && (optedIn === true || confirmVersion != null)) {
        // Unconfirmed from before hole 1, or already posted a score of their own: cannot opt in / confirm.
        if ((opted && confirmed == null) || this.#playerHasScore(targetId)) {
          return { ok: false, error: "locked_after_hole_1" };
        }
      }
    }

    if (confirmVersion != null && !rejoin && confirmVersion !== current) {
      return { ok: false, error: "stale_version", configVersion: current };
    }
    if (optedIn != null) {
      opted = optedIn;
      if (!opted) {
        confirmed = null;
        leftHole = hole1 && leftAfterHole !== undefined ? leftAfterHole : null;
        if (playSpans !== undefined) spans = playSpans;
        else if (leftHole != null) {
          const joined = this.#sideJoinedHole(targetId) ?? 1;
          const prior = spans && spans.length > 0 ? spans.map((span) => ({ ...span })) : [];
          const openIndex = prior.findIndex((span) => span.throughHole == null);
          if (openIndex >= 0) prior[openIndex] = { ...prior[openIndex], throughHole: leftHole };
          else if (prior.length === 0) prior.push({ fromHole: joined, throughHole: leftHole });
          spans = prior;
        }
      } else if (rejoin) {
        // A rejoin after finished holes must carry the new open span. Without it the
        // stored spans would stay closed and later holes would not count.
        if (playSpans === undefined || playSpans.length < 2 || playSpans[playSpans.length - 1].throughHole != null) {
          return { ok: false, error: "invalid_body" };
        }
        leftHole = null;
        confirmed = current;
        spans = playSpans;
      } else {
        leftHole = null;
        if (playSpans !== undefined) spans = playSpans;
      }
    }
    if (confirmVersion != null && !rejoin) {
      if (!opted) return { ok: false, error: "not_opted_in" };
      confirmed = confirmVersion;
    }
    this.#run(
      `INSERT OR REPLACE INTO side_game_player (player_id, opted_in, confirmed_version, left_after_hole, play_spans, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      targetId,
      opted ? 1 : 0,
      confirmed,
      leftHole,
      spans && spans.length > 0 ? JSON.stringify(spans) : null,
      now,
    );
    this.#sideRemember(callerId, clientWriteId);
    return { ok: true, side: this.#sideBody(row) };
  }

  #wolfBody() {
    const stored = this.#sql("SELECT order_json, first_hole, hole_count, start_hole, strokes_json FROM wolf_order WHERE id = 1");
    let order = null;
    let round = null;
    if (stored.length === 1) {
      try {
        order = JSON.parse(stored[0].order_json);
        round = {
          firstHole: Number(stored[0].first_hole),
          holeCount: Number(stored[0].hole_count),
          startHole: Number(stored[0].start_hole),
          strokes: JSON.parse(stored[0].strokes_json),
        };
      } catch {
        order = null;
        round = null;
      }
    }
    const picks = this.#sql("SELECT * FROM wolf_pick ORDER BY hole").map((row) => ({
      hole: Number(row.hole),
      wolfId: row.wolf_id,
      kind: row.kind,
      partnerId: row.partner_id ?? null,
      teed: Number(row.teed) === 1,
      pickedBy: row.picked_by,
      at: Number(row.at),
    }));
    return { order, round, picks };
  }

  #wolfGame(callerId) {
    const row = this.#gameRow();
    if (!row) return { error: "not_found" };
    if (!this.#isPlayer(callerId)) return { error: "forbidden" };
    if (row.format !== "wolf") return { error: "not_wolf" };
    return { row };
  }

  /** The standing score of a player on a hole, as the card shows it (own beats host; a guest's is the host's), or null. */
  #wolfScoreOf() {
    const guests = new Set(this.#sql("SELECT player_id FROM player WHERE guest = 1").map((row) => row.player_id));
    const entries = new Map();
    for (const row of this.#sql("SELECT player_id, hole, rev, strokes, source FROM score_history ORDER BY rev")) {
      const key = row.player_id + "\n" + row.hole;
      if (!entries.has(key)) entries.set(key, []);
      entries.get(key).push({ rev: Number(row.rev), strokes: Number(row.strokes), source: row.source });
    }
    const standing = new Map();
    for (const [key, list] of entries) {
      const id = key.slice(0, key.indexOf("\n"));
      standing.set(key, projectStanding(guests.has(id), list).strokes);
    }
    return (playerId, hole) => standing.get(playerId + "\n" + hole) ?? null;
  }

  #wolfHoleScored(hole) {
    return this.#sql("SELECT 1 AS n FROM score_history WHERE hole = ? AND source IN ('own', 'host') LIMIT 1", hole).length > 0;
  }

  #wolfRead({ callerId }) {
    const game = this.#wolfGame(callerId);
    if (game.error) return { ok: false, error: game.error };
    return { ok: true, wolf: this.#wolfBody() };
  }

  /**
   * The tee order (mockup 44) with the round and each player's handicap strokes. Organizer only; the order
   * must be a permutation of the game's four players. The organizer may set them again until the first pick
   * is stored, then they are locked: the same body is a safe repeat, another one is wolf_order_locked.
   * Undoing the only pick unlocks them again.
   */
  #wolfSetOrder({ callerId, order, firstHole, holeCount, startHole, strokes, now }) {
    const game = this.#wolfGame(callerId);
    if (game.error) return { ok: false, error: game.error };
    if (callerId !== game.row.organizer_id) return { ok: false, error: "forbidden" };
    const body = this.#wolfBody();
    const memberIds = this.#sql("SELECT player_id FROM player").map((player) => player.player_id);
    if (memberIds.length !== SHARED_WOLF_PLAYERS || !memberIds.every((id) => order.includes(id))) {
      return { ok: false, error: "wolf_order_mismatch", wolf: body };
    }
    const same =
      body.order && JSON.stringify(body.order) === JSON.stringify(order) &&
      body.round.firstHole === firstHole && body.round.holeCount === holeCount && body.round.startHole === startHole &&
      JSON.stringify(body.round.strokes) === JSON.stringify(strokes);
    if (same) return { ok: true, wolf: body };
    if (body.picks.length > 0) return { ok: false, error: "wolf_order_locked", wolf: body };
    this.#run(
      "INSERT OR REPLACE INTO wolf_order (id, order_json, first_hole, hole_count, start_hole, strokes_json, at) VALUES (1, ?, ?, ?, ?, ?, ?)",
      JSON.stringify(order),
      firstHole,
      holeCount,
      startHole,
      JSON.stringify(strokes),
      now,
    );
    return { ok: true, wolf: this.#wolfBody() };
  }

  /**
   * The wolf of a hole right now: the tee wolf, or on 17 and 18 of an 18-hole round the player alone in last
   * place on the stored scores. A score edit on an earlier hole can change the 17 and 18 answer, so this is
   * worked out on every pick and every undo rather than read back from the pick that is stored.
   */
  #wolfDerived(game, body, hole) {
    return wolfLastPlaceHole(body.round, hole)
      ? wolfForHole({ order: body.order, round: body.round, picks: body.picks, net: game.row.scoring === "net", scoreOf: this.#wolfScoreOf() }, hole)
      : wolfTeeWolf(body.order, body.round, hole);
  }

  /**
   * The first pick for a hole wins: a different pick is wolf_pick_taken, the same one is a safe repeat.
   * No pick lands before the organizer has set the tee order. The hole's wolf is worked out here from the
   * stored order, round, strokes, picks and scores (planWolf's rule, including last place on 17 and 18 of 18);
   * the caller must be that wolf or the organizer, whatever the body says, and the body's wolfId must match
   * it. A hole with a standing score (own or host) takes no pick.
   */
  #wolfPick({ callerId, order, hole, wolfId, kind, partnerId, teed, now }) {
    const game = this.#wolfGame(callerId);
    if (game.error) return { ok: false, error: game.error };
    const body = this.#wolfBody();
    if (!body.order) return { ok: false, error: "wolf_order_unset", wolf: body };
    if (order && JSON.stringify(body.order) !== JSON.stringify(order)) {
      return { ok: false, error: "wolf_order_mismatch", wolf: body };
    }
    const { firstHole, holeCount } = body.round;
    if (hole < firstHole || hole > firstHole + holeCount - 1) return { ok: false, error: "invalid_body" };
    if (!body.order.includes(wolfId) || (partnerId !== null && !body.order.includes(partnerId))) {
      return { ok: false, error: "invalid_body" };
    }
    const organizer = callerId === game.row.organizer_id;
    const expected = this.#wolfDerived(game, body, hole);
    if (!organizer && callerId !== expected) return { ok: false, error: "forbidden" };
    if (wolfId !== expected) return { ok: false, error: "wrong_wolf", wolf: body };
    const held = body.picks.find((pick) => pick.hole === hole);
    if (held) {
      const same = held.wolfId === wolfId && held.kind === kind && held.partnerId === (partnerId ?? null);
      return same ? { ok: true, wolf: body } : { ok: false, error: "wolf_pick_taken", wolf: body };
    }
    if (this.#wolfHoleScored(hole)) return { ok: false, error: "hole_scored", wolf: body };
    this.#run(
      "INSERT INTO wolf_pick (hole, wolf_id, kind, partner_id, teed, picked_by, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      hole,
      wolfId,
      kind,
      partnerId ?? null,
      teed ? 1 : 0,
      callerId,
      now,
    );
    return { ok: true, wolf: this.#wolfBody() };
  }

  /**
   * Undo (mockup 43): clears the hole's pick while the hole has no standing score. Only the organizer or
   * the hole's wolf as derived now (the same rule as a pick), and only the pick the caller saw: another pick
   * there is wolf_pick_taken. On holes 17 and 18 a score edit on an earlier hole can hand the hole to a new
   * wolf; that wolf may then undo the previous wolf's pick, who may no longer. Nothing there is a safe
   * repeat. The tee order stays.
   */
  #wolfClear({ callerId, hole, wolfId, kind, partnerId }) {
    const game = this.#wolfGame(callerId);
    if (game.error) return { ok: false, error: game.error };
    const body = this.#wolfBody();
    const held = body.picks.find((pick) => pick.hole === hole);
    if (!held) return { ok: true, wolf: body };
    if (callerId !== game.row.organizer_id && callerId !== this.#wolfDerived(game, body, hole)) {
      return { ok: false, error: "forbidden" };
    }
    if (held.wolfId !== wolfId || held.kind !== kind || held.partnerId !== (partnerId ?? null)) {
      return { ok: false, error: "wolf_pick_taken", wolf: body };
    }
    if (this.#wolfHoleScored(hole)) return { ok: false, error: "hole_scored", wolf: body };
    this.#run("DELETE FROM wolf_pick WHERE hole = ?", hole);
    return { ok: true, wolf: this.#wolfBody() };
  }

  #pairs({ callerId, pickedBy, pairs, rev, at }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    const incoming = { pickedBy: pickedBy ?? null, pairs, rev, at };
    const memberIds = this.#sql("SELECT player_id FROM player").map((player) => player.player_id);
    if (!pairPickMembersOk(incoming, memberIds)) return { ok: false, error: "invalid_body" };
    const stored = this.#pairPick();
    const winner = preferPairPick(stored, incoming);
    if (winner === incoming) this.#storePairPick(incoming);
    return { ok: true, pairPick: winner };
  }

  #score({ callerId, playerId, hole, strokes, rev, clientWriteId, now }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    const target = this.#player(playerId);
    if (!target) return { ok: false, error: "refused" };
    const prior = this.#sql("SELECT player_id, hole FROM write_id WHERE client_write_id = ?", clientWriteId);
    if (prior.length === 1) return { ok: true, cell: this.#cell(prior[0].player_id, Number(prior[0].hole)) };
    const entries = this.#history(playerId, hole);
    const current = entries.length ? Number(entries[entries.length - 1].rev) : 0;
    if (rev !== current) return { ok: false, error: "stale_rev", cell: this.#cell(playerId, hole) };
    const source = classifySource(callerId, row.organizer_id, target);
    const next = current + 1;
    this.#run(
      `INSERT INTO score_history (player_id, hole, rev, strokes, entered_by, source, client_write_id, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      playerId,
      hole,
      next,
      strokes,
      callerId,
      source,
      clientWriteId,
      now,
    );
    this.#run("INSERT INTO write_id (client_write_id, player_id, hole) VALUES (?, ?, ?)", clientWriteId, playerId, hole);
    return { ok: true, cell: this.#cell(playerId, hole) };
  }

  /** Seats taken: players plus invites still waiting, overall and per team. */
  #seats() {
    const players = this.#sql("SELECT player_id, team FROM player");
    const pending = this.#sql("SELECT player_id, team FROM invite WHERE status = 'sent'").filter(
      (row) => !players.some((player) => player.player_id === row.player_id),
    );
    const perTeam = new Map();
    for (const row of [...players, ...pending]) {
      if (row.team == null) continue;
      const team = Number(row.team);
      perTeam.set(team, (perTeam.get(team) ?? 0) + 1);
    }
    return { total: players.length + pending.length, perTeam };
  }

  #invite({ callerId, now, invitees, courseId, courseName }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    if (row.organizer_id !== callerId) return { ok: false, error: "forbidden" };
    const seats = this.#seats();
    const fresh = [];
    const invites = [];
    for (const invitee of invitees) {
      if (this.#isPlayer(invitee.playerId)) {
        invites.push({ playerId: invitee.playerId, status: "joined" });
        continue;
      }
      const prior = this.#sql("SELECT status FROM invite WHERE player_id = ?", invitee.playerId);
      if (prior.length === 1) {
        invites.push({ playerId: invitee.playerId, status: prior[0].status === "joined" ? "joined" : "sent" });
        continue;
      }
      fresh.push(invitee);
      invites.push({ playerId: invitee.playerId, status: "sent" });
    }
    let total = seats.total;
    const perTeam = new Map(seats.perTeam);
    for (const invitee of fresh) {
      total += 1;
      perTeam.set(invitee.team, (perTeam.get(invitee.team) ?? 0) + 1);
    }
    if (total > SHARED_MAX_PLAYERS) return { ok: false, error: "cap" };
    if (row.format === "wolf" && total > SHARED_WOLF_PLAYERS) return { ok: false, error: "cap" };
    for (const count of perTeam.values()) if (count > SHARED_MAX_PER_TEAM) return { ok: false, error: "cap" };
    for (const invitee of fresh) {
      this.#run(
        "INSERT INTO invite (player_id, friend_id, team, status, at) VALUES (?, ?, ?, 'sent', ?)",
        invitee.playerId,
        invitee.friendId,
        invitee.team,
        now,
      );
    }
    this.#fillCourse(courseId, courseName);
    const stored = this.#gameRow();
    return {
      ok: true,
      invites,
      newlySent: fresh.map((invitee) => invitee.friendId),
      courseId: stored.course_id || null,
      courseName: stored.course_name || null,
    };
  }

  /** Fill course fields the game does not already have. Does not overwrite. */
  #fillCourse(courseId, courseName) {
    if (!courseId && !courseName) return;
    const row = this.#gameRow();
    const nextId = row.course_id || courseId || null;
    const nextName = row.course_name || courseName || null;
    if (nextId === (row.course_id || null) && nextName === (row.course_name || null)) return;
    this.#run("UPDATE game SET course_id = ?, course_name = ? WHERE id = 1", nextId, nextName);
  }

  #join({ callerId, joinedHole }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (this.#isPlayer(callerId)) return { ok: true, game: this.#publicGame(row) };
    const invite = this.#sql("SELECT team, status FROM invite WHERE player_id = ? AND friend_id = ?", callerId, callerId);
    if (invite.length !== 1 || invite[0].status !== "sent") return { ok: false, error: "forbidden" };
    const team = Number(invite[0].team);
    const players = this.#sql("SELECT team FROM player");
    if (players.length + 1 > SHARED_MAX_PLAYERS) return { ok: false, error: "cap" };
    if (players.filter((player) => Number(player.team) === team).length + 1 > SHARED_MAX_PER_TEAM) {
      return { ok: false, error: "cap" };
    }
    // installId is the friend's ownerId: the app reads every non-guest with an install id.
    this.#run(
      "INSERT INTO player (player_id, install_id, guest, team, name) VALUES (?, ?, 0, ?, NULL)",
      callerId,
      callerId,
      team,
    );
    this.#run("INSERT OR REPLACE INTO joined_hole (player_id, hole) VALUES (?, ?)", callerId, joinedHole);
    this.#run("UPDATE invite SET status = 'joined' WHERE player_id = ?", callerId);
    return { ok: true, game: this.#publicGame(this.#gameRow()) };
  }

  #decline({ callerId }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (this.#isPlayer(callerId)) return { ok: false, error: "refused" };
    const invite = this.#sql("SELECT status FROM invite WHERE player_id = ? AND friend_id = ?", callerId, callerId);
    if (invite.length !== 1) return { ok: false, error: "forbidden" };
    this.#run("DELETE FROM invite WHERE player_id = ?", callerId);
    return { ok: true };
  }

  #rename({ callerId, team, name }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    const caller = this.#player(callerId);
    if (!caller) return { ok: false, error: "forbidden" };
    if (caller.team == null || Number(caller.team) !== team) return { ok: false, error: "forbidden" };
    this.#run("INSERT INTO team (number, name) VALUES (?, ?) ON CONFLICT(number) DO UPDATE SET name = excluded.name", team, name);
    return { ok: true, team: { number: team, name } };
  }

  #suggest({ callerId, suggestionId, playerId, hole, strokes, rev, now }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    const prior = this.#sql("SELECT player_id, hole, strokes, suggested_by, status FROM suggestion WHERE id = ?", suggestionId);
    if (prior.length === 1) {
      const same =
        prior[0].player_id === playerId &&
        Number(prior[0].hole) === hole &&
        Number(prior[0].strokes) === strokes &&
        prior[0].suggested_by === callerId;
      return same ? { ok: true, suggestion: { id: suggestionId, status: prior[0].status } } : { ok: false, error: "refused" };
    }
    const target = this.#player(playerId);
    // The host keeps a guest's score, and your own score is not a suggestion.
    if (!target || Number(target.guest) === 1 || playerId === callerId) return { ok: false, error: "refused" };
    const cell = this.#cell(playerId, hole);
    if (cell.strokes == null) return { ok: false, error: "refused" };
    if (rev !== cell.rev) return { ok: false, error: "stale_rev", cell };
    this.#run(
      `INSERT INTO suggestion (id, player_id, hole, strokes, suggested_by, against_rev, status, at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?)`,
      suggestionId,
      playerId,
      hole,
      strokes,
      callerId,
      cell.rev,
      now,
    );
    return { ok: true, suggestion: { id: suggestionId, status: "open" } };
  }

  #resolve({ callerId, suggestionId, action, now }) {
    const row = this.#gameRow();
    if (!row) return { ok: false, error: "not_found" };
    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    const found = this.#sql("SELECT player_id, hole, strokes, against_rev, status FROM suggestion WHERE id = ?", suggestionId);
    if (found.length !== 1) return { ok: false, error: "not_found" };
    const suggestion = found[0];
    if (suggestion.player_id !== callerId) return { ok: false, error: "forbidden" };
    if (suggestion.status !== "open") return { ok: false, error: "refused" };
    const hole = Number(suggestion.hole);
    if (action === "keep") {
      this.#run("UPDATE suggestion SET status = 'kept' WHERE id = ?", suggestionId);
      return { ok: true, suggestion: { id: suggestionId, status: "kept" } };
    }
    const entries = this.#history(callerId, hole);
    const current = entries.length ? Number(entries[entries.length - 1].rev) : 0;
    if (current !== Number(suggestion.against_rev)) return { ok: false, error: "stale_rev", cell: this.#cell(callerId, hole) };
    const writeId = `sug:${suggestionId}`;
    this.#run(
      `INSERT INTO score_history (player_id, hole, rev, strokes, entered_by, source, client_write_id, at)
       VALUES (?, ?, ?, ?, ?, 'own', ?, ?)`,
      callerId,
      hole,
      current + 1,
      Number(suggestion.strokes),
      callerId,
      writeId,
      now,
    );
    this.#run("INSERT INTO write_id (client_write_id, player_id, hole) VALUES (?, ?, ?)", writeId, callerId, hole);
    this.#run("UPDATE suggestion SET status = 'accepted' WHERE id = ?", suggestionId);
    return { ok: true, suggestion: { id: suggestionId, status: "accepted" } };
  }

  #scores() {
    const pairs = this.#sql("SELECT DISTINCT player_id, hole FROM score_history ORDER BY player_id, hole");
    return pairs.map((pair) => this.#cell(pair.player_id, Number(pair.hole)));
  }

  #cell(playerId, hole) {
    const target = this.#player(playerId);
    const entries = this.#history(playerId, hole).map((entry) => ({
      rev: Number(entry.rev),
      strokes: Number(entry.strokes),
      enteredBy: entry.entered_by,
      source: entry.source,
      clientWriteId: entry.client_write_id,
      at: Number(entry.at),
    }));
    const standing = projectStanding(target ? Number(target.guest) === 1 : false, entries);
    return {
      playerId,
      hole,
      strokes: standing.strokes,
      rev: standing.rev,
      enteredBy: standing.enteredBy,
      source: standing.source,
      conflict: standing.conflict,
      history: entries,
    };
  }

  #publicGame(row) {
    const teams = this.#sql("SELECT number, name FROM team ORDER BY number").map((team) => ({
      number: Number(team.number),
      name: team.name,
      memberIds: this.#sql("SELECT player_id FROM player WHERE team = ? ORDER BY player_id", Number(team.number)).map(
        (player) => player.player_id,
      ),
    }));
    const players = this.#sql("SELECT player_id, install_id, guest, team, name FROM player ORDER BY player_id").map(
      (player) => ({
        playerId: player.player_id,
        installId: player.install_id ?? null,
        guest: Number(player.guest) === 1,
        team: player.team == null ? null : Number(player.team),
        name: player.name ?? null,
      }),
    );
    let options = {};
    try {
      const parsed = JSON.parse(row.options_json);
      options = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      options = {};
    }
    const game = {
      gameId: row.game_id,
      organizerId: row.organizer_id,
      format: row.format,
      scoring: row.scoring,
      options: stripWagerKeys(options),
      teams,
      players,
    };
    attachCourse(game, row.course_id, row.course_name);
    return game;
  }
}

function classifySource(callerId, organizerId, target) {
  const guest = Number(target.guest) === 1;
  if (guest) return callerId === organizerId ? "host" : "suggestion";
  if (callerId === target.player_id) return "own";
  if (callerId === organizerId) return "host";
  return "suggestion";
}
