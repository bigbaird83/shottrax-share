// Mutants for the 2v2 pair-pick write: LWW compare and membership checks.
// Each mutant must make the targeted tests fail. Restores the file after every case.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const file = join(root, "shared-games.js");
const orig = readFileSync(file, "utf8");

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
        `  const access = await accessGame(ready, env, cors, gameId);
  if (access.response) return access.response;
  const memberIds = access.members.players.map((player) => player.playerId);
  if (!pairPickMembersOk(body.pick, memberIds)) return reply(400, { error: "invalid_body" }, cors);
  const answer = await gameCall(env, gameId, {
    op: "pairs",`,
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
