#!/usr/bin/env node
// Predeploy check for the shottrax-share Worker. Run it right before a deploy:
//   npm run predeploy        (also runs first on `npm run deploy`)
// Exits non-zero when the public board route would not reserve the friend (fr:)
// and league (lg:) key prefixes, so a deploy cannot reopen those keys.
// Deploys come from bigbaird83/shottrax-share main and need Brian's OK.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REQUIRED_RESERVED_PREFIXES = ["fr:", "lg:"];
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** @returns {string[]} problems. Empty means the reserved prefixes are in place. */
export function checkReservedPrefixes(source) {
  const errors = [];
  const matches = [...source.matchAll(/^(?:var|let|const)\s+RESERVED_BOARD_PREFIXES\s*=\s*\[([^\]]*)\]/gm)];
  if (matches.length !== 1) {
    errors.push(`expected one RESERVED_BOARD_PREFIXES array in live-shottrax-share.js (found ${matches.length})`);
    return errors;
  }
  const prefixes = [...matches[0][1].matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);
  for (const required of REQUIRED_RESERVED_PREFIXES) {
    if (!prefixes.includes(required)) {
      errors.push(`RESERVED_BOARD_PREFIXES is missing "${required}" (has: ${prefixes.map((p) => `"${p}"`).join(", ")})`);
    }
  }
  if (!/isReservedBoardKey\(key\)\)\s*\{\s*\n\s*return new Response\("bad key", \{ status: 400/.test(source)) {
    errors.push("the public board route no longer rejects reserved keys with 400 bad key");
  }
  return errors;
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (invokedDirectly()) {
  const file = process.argv[2] ? resolve(process.argv[2]) : resolve(ROOT, "live-shottrax-share.js");
  const errors = checkReservedPrefixes(readFileSync(file, "utf8"));
  if (errors.length) {
    for (const error of errors) console.error(`predeploy check failed: ${error}`);
    process.exit(1);
  }
  console.log(`predeploy check ok: RESERVED_BOARD_PREFIXES reserves ${REQUIRED_RESERVED_PREFIXES.join(" and ")}`);
}
