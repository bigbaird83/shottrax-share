// Mutants for the 2v2 pair-pick write. Each must make the targeted tests fail.
// Restores the file after every case.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const file = join(root, "shared-games.js");
const orig = readFileSync(file, "utf8");

const ACCESS_BLOCK = `  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const memberIds = access.members.players.map((player) => player.playerId);
  if (!pairPickMembersOk(body.pick, memberIds)) return reply(400, { error: "invalid_body" }, cors);
  if (body.pick.pickedBy != null && body.pick.pickedBy !== ready.caller.ownerId) {
    return reply(400, { error: "invalid_body" }, cors);
  }
  const answer = await gameCall(env, gameId, {
    op: "pairs",`;

const mutants = [
  {
    name: "LWW always takes incoming",
    apply(src) {
      const next = src.replace(
        /export function preferPairPick\(local, remote\) \{\n(?:.*\n)*?\}/,
        `export function preferPairPick(local, remote) {\n  return remote ?? local;\n}`,
      );
      if (next === src) throw new Error("LWW mutant did not apply");
      return next;
    },
  },
  {
    name: "LWW always keeps stored",
    apply(src) {
      const next = src.replace(
        /export function preferPairPick\(local, remote\) \{\n(?:.*\n)*?\}/,
        `export function preferPairPick(local, remote) {\n  return local ?? remote;\n}`,
      );
      if (next === src) throw new Error("LWW keep mutant did not apply");
      return next;
    },
  },
  {
    name: "membership checks removed (HTTP accessGame and DO #isPlayer / pairPickMembersOk)",
    apply(src) {
      let next = src.replace(
        ACCESS_BLOCK,
        `  const members = await gameCall(env, gameId, { op: "members" });
  if (!members.ok) return reply(404, { error: "not_found" }, cors);
  const answer = await gameCall(env, gameId, {
    op: "pairs",`,
      );
      if (next === src) throw new Error("postPairs membership mutant did not apply");
      const before = next;
      next = next.replace(
        `    if (!this.#isPlayer(callerId)) return { ok: false, error: "forbidden" };
    const incoming = { pickedBy: pickedBy ?? null, pairs, rev, at };
    const memberIds = this.#sql("SELECT player_id FROM player").map((player) => player.player_id);
    if (!pairPickMembersOk(incoming, memberIds)) return { ok: false, error: "invalid_body" };
    const stored = this.#pairPick();`,
        `    const incoming = { pickedBy: pickedBy ?? null, pairs, rev, at };
    const stored = this.#pairPick();`,
      );
      if (next === before) throw new Error("#pairs membership mutant did not apply");
      return next;
    },
  },
  {
    name: "accessGame swapped for a members-only check (drops blocked 409)",
    apply(src) {
      const next = src.replace(
        ACCESS_BLOCK,
        `  const members = await gameCall(env, gameId, { op: "members" });
  if (!members.ok) return reply(404, { error: "not_found" }, cors);
  const memberIds = members.players.map((player) => player.playerId);
  if (!memberIds.includes(ready.caller.ownerId)) return reply(403, { error: "forbidden" }, cors);
  if (!pairPickMembersOk(body.pick, memberIds)) return reply(400, { error: "invalid_body" }, cors);
  if (body.pick.pickedBy != null && body.pick.pickedBy !== ready.caller.ownerId) {
    return reply(400, { error: "invalid_body" }, cors);
  }
  const answer = await gameCall(env, gameId, {
    op: "pairs",`,
      );
      if (next === src) throw new Error("members-only access mutant did not apply");
      return next;
    },
  },
  {
    name: "2-pair check becomes length < 2",
    apply(src) {
      const next = src.replace(
        "if (!Array.isArray(body.pairs) || body.pairs.length !== 2) return { error: \"invalid_body\" };",
        "if (!Array.isArray(body.pairs) || body.pairs.length < 2) return { error: \"invalid_body\" };",
      );
      if (next === src) throw new Error("length < 2 mutant did not apply");
      return next;
    },
  },
  {
    name: "2-pair check becomes a 1..8 range",
    apply(src) {
      const next = src.replace(
        "if (!Array.isArray(body.pairs) || body.pairs.length !== 2) return { error: \"invalid_body\" };",
        "if (!Array.isArray(body.pairs) || body.pairs.length < 1 || body.pairs.length > 8) return { error: \"invalid_body\" };",
      );
      if (next === src) throw new Error("1..8 range mutant did not apply");
      return next;
    },
  },
  {
    name: "seen.size !== 4 check deleted",
    apply(src) {
      const next = src.replace("  if (seen.size !== 4) return { error: \"invalid_body\" };\n", "");
      if (next === src) throw new Error("seen.size mutant did not apply");
      return next;
    },
  },
  {
    name: "consumeReadLimit dropped on postPairs",
    apply(src) {
      const next = src.replace(
        `  if (ready.response) return ready.response;
  const limited = await consumeReadLimit(request, env, ready.friendKey, "keysgwrite:", "ipsgwrite:", cors);
  if (limited) return limited;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = normalizePairPick(stripWagerKeys(parsed.value));`,
        `  if (ready.response) return ready.response;
  const parsed = await readJsonObject(request, CREATE_BODY_LIMIT, false);
  if (parsed.error) return bodyError(parsed, cors);
  const body = normalizePairPick(stripWagerKeys(parsed.value));`,
      );
      if (next === src) throw new Error("rate-limit mutant did not apply");
      return next;
    },
  },
  {
    name: "pair-item unknownFields check dropped",
    apply(src) {
      const next = src.replace(
        `    if (!item || typeof item !== "object" || Array.isArray(item) || unknownFields(item, ["fromId", "toId"])) {
      return { error: "invalid_body" };
    }`,
        `    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { error: "invalid_body" };
    }`,
      );
      if (next === src) throw new Error("pair-item unknownFields mutant did not apply");
      return next;
    },
  },
  {
    name: "rev upper bound 1_000_000 dropped",
    apply(src) {
      const next = src.replace(
        "if (!Number.isInteger(body.rev) || body.rev < 0 || body.rev > 1_000_000) return { error: \"invalid_body\" };",
        "if (!Number.isInteger(body.rev) || body.rev < 0) return { error: \"invalid_body\" };",
      );
      if (next === src) throw new Error("rev bound mutant did not apply");
      return next;
    },
  },
  {
    name: "pickedBy may be any member, not only the caller",
    apply(src) {
      const next = src.replace(
        `  if (body.pick.pickedBy != null && body.pick.pickedBy !== ready.caller.ownerId) {
    return reply(400, { error: "invalid_body" }, cors);
  }\n`,
        "",
      );
      if (next === src) throw new Error("pickedBy-caller mutant did not apply");
      return next;
    },
  },
];

let failed = 0;
for (const mutant of mutants) {
  try {
    writeFileSync(file, mutant.apply(orig));
    let passed = false;
    let output = "";
    try {
      output = execFileSync("npx", ["vitest", "run", "shared-games-pairs.test.js"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      passed = true;
    } catch (err) {
      output = `${err.stdout ?? ""}${err.stderr ?? ""}`;
      passed = false;
    }
    if (passed) {
      console.error(`MUTANT SURVIVED: ${mutant.name}`);
      console.error(output);
      failed += 1;
    } else {
      console.log(`killed: ${mutant.name}`);
    }
  } finally {
    writeFileSync(file, orig);
  }
}

if (failed) {
  process.exit(1);
}
console.log(`killed ${mutants.length}/${mutants.length} pair-pick mutants`);
