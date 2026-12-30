/**
 * Manual Side Games presses on the shared card (Side Games Phase 2).
 *
 * Presses are the one exception to the hole-1 lock: a manual press may be added after
 * hole 1 by the organizer or a player on a side that is down in that segment, while the
 * base terms stay locked. This module is a pure port of the phone's callManualPress
 * (ShotTraxx src/domain/sideGames.ts) so the Worker can check a press against its own
 * standing scores, the stored side-game config, opt-ins and confirms.
 *
 *   POST /v1/shared-games/:id/side-games/presses
 *     { segment, startHole, clientWriteId, holeCount?, startHoleOfRound?, strokeIndexes? }
 *     -> 200 the side-game state (same body as GET .../side-games)
 */

export const PRESS_SEGMENTS = Object.freeze(["front", "back", "overall"]);
const PRESS_MODES = new Set(["off", "manual", "auto2Down"]);
const AUTO_PRESS_DEFICIT = 2;
const MAX_HANDICAP = 54;
const MAX_STROKES = 25; // STROKE_MAX on this Worker
const PRESS_ID_RE = /^[A-Za-z0-9:_-]{1,64}$/;

const isHole = (n) => Number.isInteger(n) && n >= 1 && n <= 18;
const posted = (v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_STROKES ? v : null);
const joinedMidRound = (p) => Number.isInteger(p.joinedHole) && p.joinedHole >= 1;
const hasLeftAfterHole = (p) => Number.isInteger(p.leftAfterHole) && p.leftAfterHole >= 1 && p.leftAfterHole <= 18;
const playRank = (hole, startHole) => (hole >= startHole ? hole - startHole : hole + 100);

function spansOf(player) {
  if (Array.isArray(player.playSpans) && player.playSpans.length > 0) return player.playSpans;
  if (!player.optedIn && hasLeftAfterHole(player)) return [{ fromHole: player.joinedHole ?? 1, throughHole: player.leftAfterHole }];
  return null;
}

function spanCovers(span, hole, startHole) {
  const rank = playRank(hole, startHole);
  if (rank < playRank(span.fromHole, startHole)) return false;
  if (span.throughHole != null && rank > playRank(span.throughHole, startHole)) return false;
  return true;
}

function currentlyOut(player) {
  if (player.optedIn) return false;
  if (hasLeftAfterHole(player)) return true;
  const spans = player.playSpans;
  return Array.isArray(spans) && spans.length > 0 && spans[spans.length - 1].throughHole != null;
}

function inWager(player) {
  return (player.optedIn && player.confirmed) || hasLeftAfterHole(player) || currentlyOut(player);
}

function playsHole(player, hole, startHole) {
  // joinersPlaySideGames() is true in the app: mid-round joiners play from their join through their leave point.
  if (!inWager(player)) return false;
  if (joinedMidRound(player) && playRank(hole, startHole) < playRank(player.joinedHole, startHole)) return false;
  const spans = spansOf(player);
  if (spans && !spans.some((span) => spanCovers(span, hole, startHole))) return false;
  return true;
}

function roundHoles(holeCount, present) {
  if (holeCount > 9) return Array.from({ length: 18 }, (_, i) => i + 1);
  const first = present.some((hole) => hole >= 10) ? 10 : 1;
  return Array.from({ length: 9 }, (_, i) => i + first);
}

function segmentHoles(segment, holeCount, ordered) {
  if (holeCount <= 9) {
    if (segment === "overall") return null;
    const holes = ordered.filter((hole) => (segment === "front" ? hole <= 9 : hole >= 10));
    return holes.length > 0 ? holes : null;
  }
  const holes =
    segment === "front" ? ordered.filter((hole) => hole <= 9) : segment === "back" ? ordered.filter((hole) => hole >= 10) : ordered.slice();
  return holes.length > 0 ? holes : null;
}

function sideLabel(side) {
  return side.teamNo == null ? side.memberIds[0] ?? "" : `team:${side.teamNo}`;
}

function membersOnHoles(players, memberIds, holes, startHole) {
  return memberIds.filter((id) => {
    const player = players.find((p) => p.playerId === id);
    return player != null && holes.some((hole) => playsHole(player, hole, startHole));
  });
}

function sidesFor(whosPlaying, players) {
  if (whosPlaying === "perPlayer") return players.map((p) => ({ teamNo: null, memberIds: [p.playerId] }));
  const grouped = new Map();
  for (const p of players) {
    const members = grouped.get(p.teamNo) ?? [];
    members.push(p.playerId);
    grouped.set(p.teamNo, members);
  }
  return [...grouped.entries()].map(([teamNo, memberIds]) => ({ teamNo, memberIds }));
}

function playerScore(row, playerId, strokeMap) {
  if (!row || !row.scores) return null;
  const gross = posted(row.scores[playerId]);
  if (gross == null) return null;
  const dots = strokeMap?.get(playerId)?.get(row.hole) ?? 0;
  return gross - dots;
}

function teamHoleScore(row, teamNo, memberIds, strokeMap) {
  if (row && row.teamScores && Object.prototype.hasOwnProperty.call(row.teamScores, teamNo)) return posted(row.teamScores[teamNo]);
  let best = null;
  for (const id of memberIds) {
    const score = playerScore(row, id, strokeMap);
    if (score == null) return null; // live: a member with no posted score holds the hole
    if (best == null || score < best) best = score;
  }
  return best;
}

function sideScore(row, side, strokeMap) {
  if (side.teamNo == null) return playerScore(row, side.memberIds[0] ?? "", strokeMap);
  return teamHoleScore(row, side.teamNo, side.memberIds, strokeMap);
}

function hasPostedScore(row) {
  if (!row) return false;
  return [...Object.values(row.scores ?? {}), ...Object.values(row.teamScores ?? {})].some((v) => posted(v) != null);
}

// ---- Net strokes (port of sideGamesPhase2.ts + handicap.ts strokesReceived) ----

function effectiveHandicap(handicap) {
  if (typeof handicap !== "number" || !Number.isFinite(handicap)) return 0;
  return Math.max(-MAX_HANDICAP, Math.min(Math.round(handicap), MAX_HANDICAP));
}

function strokesReceived(holes, courseHcp) {
  const out = new Map();
  for (const hole of holes) out.set(hole.number, 0);
  if (courseHcp == null || courseHcp <= 0 || holes.length === 0) return out;
  const ranked = [...holes].sort((a, b) => {
    const sa = a.strokeIndex ?? Number.MAX_SAFE_INTEGER;
    const sb = b.strokeIndex ?? Number.MAX_SAFE_INTEGER;
    return sa - sb || a.number - b.number;
  });
  const base = Math.floor(courseHcp / holes.length);
  const extra = courseHcp % holes.length;
  ranked.forEach((hole, rank) => out.set(hole.number, base + (rank < extra ? 1 : 0)));
  return out;
}

export function sideGameStrokesByHole(holes, players, holeCount) {
  const out = new Map();
  if (players.length === 0) return out;
  const hcps = players.map((p) => effectiveHandicap(p.handicap));
  const low = Math.min(...hcps);
  const count = holeCount ?? (holes.length > 9 ? 18 : Math.max(holes.length, 9));
  players.forEach((player, i) => {
    const diff = hcps[i] - low;
    const forRound = Math.max(0, Math.round(diff));
    const strokesForRound = count === 9 ? Math.round(forRound / 2) : forRound;
    if (strokesForRound <= 0 || holes.length === 0) {
      out.set(player.playerId, new Map(holes.map((h) => [h.number, 0])));
    } else {
      out.set(player.playerId, strokesReceived(holes, strokesForRound));
    }
  });
  return out;
}

function pressesSupported(pays, format) {
  if (format === "wolf") return false;
  if (pays === "per9") return true;
  if (format === "matchPlay" && pays === "perRound") return true;
  return false;
}

/** Stored presses, parsed like the phone's parseSideGamePressList (bad rows and a 2nd press per segment dropped). */
export function storedPresses(config) {
  const raw = config && Array.isArray(config.presses) ? config.presses : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (typeof item.id !== "string" || !PRESS_SEGMENTS.includes(item.segment)) continue;
    if (!isHole(item.startHole) || !isHole(item.endHole)) continue;
    if (seen.has(item.segment)) continue;
    seen.add(item.segment);
    out.push(item);
  }
  return out;
}

/**
 * Check a manual press { segment, startHole } by callerId.
 * Returns { ok: true, press } or { ok: false, reason }.
 * reasons: presses_off, unsupported, invalid_segment, press_cap, no_holes_scored,
 *          start_hole_mismatch, segment_finished, nobody_down, not_authorized.
 */
export function evaluateManualPress({ config, players: sidePlayers, format, scores, callerId, segment, startHole, holeCount, roundStartHole, strokeIndexes }) {
  const pressMode = config.pressMode ?? "off";
  if (!PRESS_MODES.has(pressMode) || pressMode === "off") return { ok: false, reason: "presses_off" };
  const bets = Array.isArray(config.bets) ? config.bets : [];
  const bet = bets.find((b) => b && pressesSupported(b.pays, format)) ?? bets[0] ?? null;
  const pays = bet ? bet.pays : config.pays;
  if (!pressesSupported(pays, format)) return { ok: false, reason: "unsupported" };
  if (!PRESS_SEGMENTS.includes(segment)) return { ok: false, reason: "invalid_segment" };

  const byHole = new Map();
  for (const row of scores) if (isHole(row.hole)) byHole.set(row.hole, row);
  const present = [...byHole.keys()];
  const count = holeCount ?? (present.some((h) => h > 9) || present.length > 9 ? 18 : 9);
  const roundStart = roundStartHole ?? 1;
  const ordered = roundHoles(count, present).sort((a, b) => playRank(a, roundStart) - playRank(b, roundStart) || a - b);
  const wholeRound = pays === "perRound";
  if (wholeRound && segment !== "overall") return { ok: false, reason: "invalid_segment" };
  const numbers = wholeRound ? ordered.slice() : segmentHoles(segment, count, ordered);
  if (!numbers || numbers.length < 2) return { ok: false, reason: "invalid_segment" };

  const existing = storedPresses(config);
  if (existing.some((p) => p.segment === segment)) return { ok: false, reason: "press_cap" };

  const roster = Array.isArray(config.roster) ? config.roster : [];
  const players = roster
    .map((r) => {
      const row = sidePlayers.find((p) => p.playerId === r.playerId);
      const optedIn = row ? row.optedIn : false;
      const confirmed = optedIn && row != null && row.confirmedVersion != null && row.confirmedVersion === sidePlayers.configVersion;
      const leftAfterHole = row && row.leftAfterHole != null ? row.leftAfterHole : null;
      const playSpans = row && Array.isArray(row.playSpans) ? row.playSpans : null;
      return { playerId: r.playerId, teamNo: r.teamNo, joinedHole: r.joinedHole ?? null, leftAfterHole, playSpans, handicap: r.handicap ?? null, optedIn, confirmed };
    })
    .filter((p) => inWager(p));

  const caller = players.find((p) => p.playerId === callerId);
  if (caller && currentlyOut(caller)) return { ok: false, reason: "not_authorized" };

  const baseSides = sidesFor(config.whosPlaying, players);
  const field = baseSides
    .map((side) => ({ ...side, memberIds: membersOnHoles(players, side.memberIds, numbers, roundStart) }))
    .filter((side) => side.memberIds.length > 0);
  if (field.length < 2) return { ok: false, reason: "nobody_down" };

  const scoring = config.scoring ?? "gross";
  const strokeMap =
    scoring === "net"
      ? sideGameStrokesByHole(
          ordered.map((number) => ({ number, strokeIndex: strokeIndexes?.[number] ?? null })),
          players.map((p) => ({ playerId: p.playerId, handicap: p.handicap })),
          count,
        )
      : null;

  // Walk the segment's scored prefix (stops at the first held hole), as callManualPress does.
  const wins = {};
  for (const side of field) wins[sideLabel(side)] = 0;
  let scoredCount = 0;
  let autoFired = false;
  for (let i = 0; i < numbers.length; i += 1) {
    const hole = numbers[i];
    const row = byHole.get(hole);
    const here = field
      .map((side) => {
        const memberIds = membersOnHoles(players, side.memberIds, [hole], roundStart);
        return { side: { ...side, memberIds }, score: memberIds.length > 0 ? sideScore(row, { ...side, memberIds }, strokeMap) : null, plays: memberIds.length > 0 };
      })
      .filter((entry) => entry.plays);
    if (here.length < 2) {
      scoredCount += 1;
      continue;
    }
    if (here.some((entry) => entry.score == null)) break;
    const best = Math.min(...here.map((entry) => entry.score));
    const winners = here.filter((entry) => entry.score === best);
    if (winners.length === 1) {
      const label = sideLabel(winners[0].side);
      wins[label] = (wins[label] ?? 0) + 1;
    }
    scoredCount += 1;
    if (pressMode === "auto2Down" && i < numbers.length - 1) {
      const topNow = Math.max(0, ...Object.values(wins));
      if (field.some((side) => topNow - (wins[sideLabel(side)] ?? 0) >= AUTO_PRESS_DEFICIT)) autoFired = true;
    }
  }

  if (scoredCount === 0) return { ok: false, reason: "no_holes_scored" };
  const nextHole = scoredCount < numbers.length ? numbers[scoredCount] : null;
  const namedIdx = numbers.indexOf(startHole);
  if (namedIdx < 1) return { ok: false, reason: "start_hole_mismatch" };
  let at;
  if (namedIdx === scoredCount) {
    if (scoredCount >= numbers.length) return { ok: false, reason: "segment_finished" };
    // On time: the named hole is the next hole of the scored prefix, and it must have no score yet.
    if (hasPostedScore(byHole.get(nextHole))) return { ok: false, reason: "next_hole_scored" };
    at = { wins, autoFired };
  } else if (namedIdx < scoredCount) {
    // Late push: holes after the named start are scored now. Judge the standing before the named start.
    at = winsBefore(numbers, namedIdx, field, byHole, players, roundStart, strokeMap, pressMode);
  } else {
    return { ok: false, reason: "start_hole_mismatch" };
  }
  if (at.autoFired) return { ok: false, reason: "press_cap" };

  // Only sides that still have an active member on the remaining holes can press or lead.
  const activeField = field.filter((side) =>
    side.memberIds.some((id) => {
      const p = players.find((c) => c.playerId === id);
      return p != null && !currentlyOut(p);
    }),
  );
  if (activeField.length < 2) return { ok: false, reason: "nobody_down" };
  const top = Math.max(0, ...activeField.map((side) => at.wins[sideLabel(side)] ?? 0));
  const downSides = activeField.filter((side) => top - (at.wins[sideLabel(side)] ?? 0) >= 1);
  if (downSides.length === 0) return { ok: false, reason: "nobody_down" };
  const isOrganizer = callerId === sidePlayers.organizerId;
  const isDownPlayer = downSides.some((side) => side.memberIds.includes(callerId));
  if (!isOrganizer && !isDownPlayer) return { ok: false, reason: "not_authorized" };

  const leaders = activeField.filter((side) => (at.wins[sideLabel(side)] ?? 0) === top && top > 0);
  return {
    ok: true,
    press: {
      id: `manual:${segment}:${startHole}`,
      segment,
      startHole,
      endHole: numbers[numbers.length - 1],
      source: "manual",
      calledBy: callerId,
      triggeredAfterHole: numbers[namedIdx - 1],
      leaderAtTrigger: leaders.length === 1 ? sideLabel(leaders[0]) : null,
    },
  };
}

/** Wins over the segment holes before index end (a late press), and whether Auto (2 down) fired there. */
function winsBefore(numbers, end, field, byHole, players, roundStart, strokeMap, pressMode) {
  const wins = {};
  for (const side of field) wins[sideLabel(side)] = 0;
  let autoFired = false;
  for (let i = 0; i < end; i += 1) {
    const hole = numbers[i];
    const row = byHole.get(hole);
    const here = field
      .map((side) => {
        const memberIds = membersOnHoles(players, side.memberIds, [hole], roundStart);
        return { side: { ...side, memberIds }, score: memberIds.length > 0 ? sideScore(row, { ...side, memberIds }, strokeMap) : null, plays: memberIds.length > 0 };
      })
      .filter((entry) => entry.plays);
    if (here.length < 2) continue;
    if (here.some((entry) => entry.score == null)) continue;
    const best = Math.min(...here.map((entry) => entry.score));
    const winners = here.filter((entry) => entry.score === best);
    if (winners.length === 1) {
      const label = sideLabel(winners[0].side);
      wins[label] = (wins[label] ?? 0) + 1;
    }
    if (pressMode === "auto2Down" && i < numbers.length - 1) {
      const topNow = Math.max(0, ...Object.values(wins));
      if (field.some((side) => topNow - (wins[sideLabel(side)] ?? 0) >= AUTO_PRESS_DEFICIT)) autoFired = true;
    }
  }
  return { wins, autoFired };
}

/** Body of POST .../side-games/presses. */
export function normalizeSidePress(body, idRe) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "invalid_body" };
  const allowed = ["segment", "startHole", "clientWriteId", "holeCount", "startHoleOfRound", "strokeIndexes"];
  if (Object.keys(body).some((k) => !allowed.includes(k))) return { error: "invalid_body" };
  if (typeof body.clientWriteId !== "string" || !idRe.test(body.clientWriteId)) return { error: "invalid_body" };
  if (!PRESS_SEGMENTS.includes(body.segment)) return { error: "invalid_body" };
  if (!isHole(body.startHole)) return { error: "invalid_body" };
  const holeCount = body.holeCount ?? null;
  if (holeCount !== null && holeCount !== 9 && holeCount !== 18) return { error: "invalid_body" };
  const startHoleOfRound = body.startHoleOfRound ?? null;
  if (startHoleOfRound !== null && !isHole(startHoleOfRound)) return { error: "invalid_body" };
  let strokeIndexes = null;
  if (body.strokeIndexes !== undefined && body.strokeIndexes !== null) {
    const si = body.strokeIndexes;
    if (typeof si !== "object" || Array.isArray(si)) return { error: "invalid_body" };
    strokeIndexes = {};
    for (const [k, v] of Object.entries(si)) {
      if (!/^(?:[1-9]|1[0-8])$/.test(k)) return { error: "invalid_body" };
      if (v === null) continue;
      if (!Number.isInteger(v) || v < 1 || v > 18) return { error: "invalid_body" };
      strokeIndexes[Number(k)] = v;
    }
  }
  return { write: { segment: body.segment, startHole: body.startHole, clientWriteId: body.clientWriteId, holeCount, startHoleOfRound, strokeIndexes } };
}
