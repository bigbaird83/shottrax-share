#!/usr/bin/env node
/**
 * Dec 5, 2026 lists for import-raw-pulls.mjs. Same rules as `import-lists.mjs --mode server-cache`
 * (it calls the repo's own findSignalFiles + buildLists), plus ONE explicit, visible override:
 *
 *   Lead's call (Dec 5, 2026): Rock Hill G&CC (NY, 012141520984082859476) and Westchester Hills GC
 *   (NY, 012141520994248841811) are cleared by Signal Lab (18/18 greens inside their own OSM shapes), but
 *   raw/national/NY/validate-2km.json also holds a REJECTED row for each id from a WRONG OSM match
 *   ("The Rock Golf Club", "Westchester Country Club"). For this import only, those two REJECTED rows are
 *   dropped from an IN-MEMORY COPY of NY/validate-2km.json. Neither Signal's files nor any raw file is edited.
 *
 * The allowlist written is exactly import-eligible-2026-12-05.txt (asserted, with verdict labels).
 * Usage: node dec5-lists.mjs <repo> <outdir>
 */
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const [repo, out] = process.argv.slice(2);
const { findSignalFiles, buildLists } = await import(pathToFileURL(join(repo, 'scripts/import-lists.mjs')).href);
const ROOT = '/workspace/golfapi-pulls';
const NY_V2KM = `${ROOT}/raw/national/NY/validate-2km.json`;
const OVERRIDES = {
  '012141520984082859476': { course: 'Rock Hill Golf and Country Club (NY)', wrongRow: 'The Rock Golf Club' },
  '012141520994248841811': { course: 'Westchester Hills Golf Club (NY)', wrongRow: 'Westchester Country Club' },
};
const eligible = new Map(readFileSync(`${ROOT}/national/import-eligible-2026-12-05.txt`, 'utf8').trim().split('\n').map((l) => { const [id, st, v] = l.split('\t'); return [id, { st, v }]; }));

const files = findSignalFiles(ROOT);
// Filtered in-memory copy of NY validate-2km (exactly the two wrong-match REJECTED rows removed).
const rows = JSON.parse(readFileSync(NY_V2KM, 'utf8'));
const dropped = rows.filter((r) => OVERRIDES[r.id] && r.name === OVERRIDES[r.id].wrongRow && String(r.result).startsWith('REJECTED'));
if (dropped.length !== 2) throw new Error(`expected to drop exactly 2 REJECTED rows, found ${dropped.length}`);
const tmp = mkdtempSync(join(tmpdir(), 'dec5-ny-v2km-'));
const filtered = join(tmp, 'validate-2km.json');
writeFileSync(filtered, JSON.stringify(rows.filter((r) => !dropped.includes(r))));
const v2 = files.validate2km.map((f) => (resolve(f) === NY_V2KM ? filtered : f));
if (!v2.includes(filtered)) throw new Error('NY validate-2km.json not found under signal root');

const lists = buildLists({ markdown: files.markdown, validate2km: v2, root: ROOT, mode: 'server-cache' });
const VERDICT = { 'import-ready': 'import-ready', 'fill-missing': 'fill-missing', 'trim-to-9': 'trim-to-9', partial: 'partial' };
// Assert: script's allowlist (with the override) covers all 457 with identical verdict labels, and nothing else of Dec 5 is allowed.
const dec5Ids = new Set(JSON.parse(readFileSync(`${out}/dec5-raw-ids.json`, 'utf8')));
const problems = [];
for (const [id, { v }] of eligible) {
  const rowsFor = lists.allow[id];
  if (!rowsFor) { problems.push(`not allowed by script: ${id} (${v})`); continue; }
  const got = lists.allow[id] && (await import(pathToFileURL(join(repo, 'scripts/import-lists.mjs')).href)).verdictFor(rowsFor);
  if (got !== v) problems.push(`verdict mismatch ${id}: signal-file ${v} vs script ${got}`);
}
for (const id of Object.keys(lists.allow)) if (dec5Ids.has(id) && !eligible.has(id)) problems.push(`allowed but not in eligible list: ${id}`);
const allowOnly = Object.fromEntries(Object.entries(lists.allow).filter(([id]) => eligible.has(id)));
const generatedAt = new Date().toISOString();
const meta = { generatedAt, root: ROOT, mode: 'server-cache', sources: lists.sources, overrides: Object.fromEntries(Object.entries(OVERRIDES).map(([id, o]) => [id, { ...o, note: 'Lead override, Dec 5 2026: wrong-OSM-match validate-2km REJECTED row dropped from an in-memory copy for this import only; Signal Lab cleared the id (18/18 greens)' }])) };
writeFileSync(`${out}/allowlist.json`, JSON.stringify({ ...meta, kind: 'allowlist', allowAlsoRejected: lists.allowAlsoRejected, acceptedPartialIncluded: lists.acceptedPartialIncluded, ids: allowOnly }, null, 2));
writeFileSync(`${out}/rejects.json`, JSON.stringify({ ...meta, kind: 'rejects', fillMissing: lists.fillMissing, acceptedPartialIncluded: lists.acceptedPartialIncluded, ids: lists.reject }, null, 2));
const overrideRejectsRemaining = Object.keys(OVERRIDES).filter((id) => lists.reject[id]);
console.log(`allowlist ${Object.keys(allowOnly).length} (eligible ${eligible.size}); override ids still rejected: ${overrideRejectsRemaining.length}; problems: ${problems.length}`);
if (overrideRejectsRemaining.length) problems.push(`override ids still rejected: ${overrideRejectsRemaining}`);
if (Object.keys(allowOnly).length !== eligible.size) problems.push('allowlist size != eligible size');
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
