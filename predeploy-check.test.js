import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkReservedPrefixes } from "./scripts/predeploy-check.mjs";

const ROOT = resolve(import.meta.dirname);
const SOURCE = readFileSync(join(ROOT, "live-shottrax-share.js"), "utf8");
const LINE = 'var RESERVED_BOARD_PREFIXES = ["osm:", "gq:", "gapi:", "gqueue:", "gca:", "cr:", "fr:", "lg:"];';

function run(file) {
  const args = [join(ROOT, "scripts/predeploy-check.mjs")];
  if (file) args.push(file);
  return spawnSync(process.execPath, args, { encoding: "utf8" });
}

describe("predeploy reserved-prefix check", () => {
  it("passes on the repo source and npm runs it before deploy", () => {
    expect(SOURCE).toContain(LINE);
    expect(checkReservedPrefixes(SOURCE)).toEqual([]);
    const result = run();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("predeploy check ok");
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.scripts.predeploy).toBe("node scripts/predeploy-check.mjs");
    expect(pkg.scripts.deploy).toBe("wrangler deploy");
  });

  for (const missing of ["fr:", "lg:"]) {
    it(`fails when "${missing}" is not reserved`, () => {
      const mutated = SOURCE.replace(LINE, LINE.replace(`"${missing}", `, "").replace(`, "${missing}"`, ""));
      expect(mutated).not.toBe(SOURCE);
      expect(checkReservedPrefixes(mutated).join("\n")).toContain(`missing "${missing}"`);
      const dir = mkdtempSync(join(tmpdir(), "predeploy-"));
      try {
        const file = join(dir, "live-shottrax-share.js");
        writeFileSync(file, mutated);
        const result = run(file);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`missing "${missing}"`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("fails when the reserved list or the board rejection is gone", () => {
    expect(checkReservedPrefixes(SOURCE.replace(LINE, "")).join("\n")).toContain("expected one RESERVED_BOARD_PREFIXES");
    const unguarded = SOURCE.replace(
      'return new Response("bad key", { status: 400, headers: cors });\n    }\n    const isPaint',
      'return new Response("bad key", { status: 404, headers: cors });\n    }\n    const isPaint',
    );
    expect(unguarded).not.toBe(SOURCE);
    expect(checkReservedPrefixes(unguarded).join("\n")).toContain("no longer rejects reserved keys");
  });
});
