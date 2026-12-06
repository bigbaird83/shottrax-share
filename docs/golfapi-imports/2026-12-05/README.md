# GOLFAPI_KV import, Dec 5, 2026 national pulls (dry run, NO KV write)

Brian, Dec 5 10:58 PM CT (via ShotTraxx Lead): "Let's get the new ones added to the app." This approval covers the GOLFAPI_KV bulk put **after** Signal Lab PASSes this PR's head. It does not cover a Worker deploy, an app build or golfapi credit spend. This PR adds docs only (no script or Worker change). Nothing was written to KV and no golfapi call was made.

Process is the Nov 17 one: `scripts/import-lists.mjs --mode server-cache` rules, then `scripts/import-raw-pulls.mjs --mode server-cache`, capped to the 16 Dec 5 raw folders (`raw/national/{ST}`). Signal Lab's roll-up is `national/batch-dec5-review.md`; the eligible list is `import-eligible-2026-12-05.txt` in this folder, sha256 `ab8093a2b9020ea1dc9c52064f05be3a53a5ac0edc21bd98309031bd7fc644c1` (verified against the box file).

## Result
**457 courses, 1,371 keys** (457 course + 457 coordinates + 457 `golfapi:us`), 9,288,795 bytes. The bulk ID set equals the 457 eligible IDs exactly (set diff empty both ways). 3 keys per ID, 0 overlap with the 7,908 existing `golfapi:` keys, largest value 31,746 bytes (limit 25 MiB), undo list equals the bulk keys 1:1. 13 courses have greens but no tee data (allowed in server-cache mode).

By verdict: import-ready 200, fill-missing 49, trim-to-9 118 (stored raw, not trimmed), partial 90.

| State | raw IDs on disk | to write | keys | import-ready | fill-missing | trim-to-9 | partial | excluded |
|---|---|---|---|---|---|---|---|---|
| DE | 11 | 11 | 33 | 6 | 0 | 2 | 3 | 0 |
| SD | 13 | 13 | 39 | 4 | 0 | 7 | 2 | 0 |
| ND | 12 | 12 | 36 | 6 | 0 | 6 | 0 | 0 |
| DC | 1 | 1 | 3 | 1 | 0 | 0 | 0 | 0 |
| WY | 4 | 3 | 9 | 0 | 1 | 2 | 0 | 1 |
| NJ | 75 | 74 | 222 | 42 | 8 | 12 | 12 | 1 |
| AZ | 95 | 93 | 279 | 48 | 11 | 14 | 20 | 2 |
| MA | 13 | 13 | 39 | 0 | 4 | 5 | 4 | 0 |
| NY | 149 | 146 | 438 | 67 | 11 | 39 | 29 | 3 |
| CT | 7 | 7 | 21 | 1 | 3 | 0 | 3 | 0 |
| UT | 25 | 23 | 69 | 9 | 3 | 8 | 3 | 2 |
| NV | 18 | 16 | 48 | 7 | 2 | 4 | 3 | 2 |
| NH | 11 | 10 | 30 | 1 | 2 | 3 | 4 | 1 |
| RI | 3 | 3 | 9 | 0 | 0 | 2 | 1 | 0 |
| VT | 5 | 5 | 15 | 0 | 2 | 1 | 2 | 0 |
| ID | 28 | 27 | 81 | 8 | 2 | 13 | 4 | 1 |
| **Total** | 470 | 457 | 1371 | 200 | 49 | 118 | 90 | 13 |

## Excluded (13 of the 470 IDs on disk)
- **Unusable, numCoordinates 0 (9):** NJ Woodlake CC `012141520953716086136`; AZ Concho Valley CC `012141520631924031459`, Palo Duro Creek GC `012141520636752398082`; NY Whispering Pines GC `012141520994691751335`, Watertown GC `012141520993796540156`; UT Cherokee Springs GC & RV Resort `011141521143895847416`, Frank Skul Memorial GC `011141521144536828291`; NV Toana Vista GC `012141520961266523360`; NH Waukewan GC `012141520941095067448`.
- **Rejected, wrong body (2):** WY Casper Municipal GC `012141521203213445642` (the body is Casper CC, already a complete pack course); NV Las Vegas Golf Center `012141520959044376116` (the body is Las Vegas CC, already a complete pack course). Both stay rejected.
- **Rejected by Signal beyond the first pass (2):** NY Drumlins East `012141520970559255184` is **held out** (0/18 greens within 150 m of the Drumlins East shape; all 18 sit inside Drumlins Country Club, so it is the wrong course for that row; Lead holds it pending a rematch); ID Coeur d'Alene GC `0121502402620445603` (6.4 km from the OSM point, the body is the bundled Coeur d'Alene Resort course).
- The `report.md` line "Rejected by Signal Lab verdict kind: validate_2km: 13" is the script's label for these 13 reject entries (it groups by source file); the reasons above are the real ones.

## Two explicit overrides (Lead's call, this import only)
Our first-pass `raw/national/NY/validate-2km.json` has a REJECTED row for each of these ids, from a wrong OSM match. Signal Lab cleared both (18/18 greens inside their own OSM shapes, pass on all checks), and both are in the 457:
- **Rock Hill Golf and Country Club** (NY, Manorville), `012141520984082859476`, import-ready. The REJECTED row was for "The Rock Golf Club" (12.7 km, wrong match).
- **Westchester Hills Golf Club** (NY, White Plains), `012141520994248841811`, import-ready. The REJECTED row was for "Westchester Country Club" (3.1 km, wrong match).

They are filed under their real course names, **not The Rock and Westchester CC**. How the override is done (`dec5-lists.mjs`, included here): the script builds the lists with the repo's own `findSignalFiles` and `buildLists`, but reads NY `validate-2km.json` through an in-memory temp copy with exactly those two REJECTED rows removed (it fails unless exactly 2 rows match). Signal's files and all raw files are untouched. It then asserts the allowlist equals the 457 eligible IDs with the same verdict labels, and that no other Dec 5 ID is allowed.

## Idaho
Only on-disk IDs that Signal cleared: 27 of the 28 pulled (Coeur d'Alene rejected). Signal counts 29 distinct ID IDs; Trail Creek (Sun Valley) has no body on disk because the 6:26 PM CT run hit a `TimeoutError` on its courses call, so it is not imported. ID has no first-pass `validate-2km.json`; Signal ran the same 2 km measure from the raw files (27 within 0.35 km).

## Files on the box (not in this PR: `bulk.json` holds raw golfapi bodies)
- Run folder: `/workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/`
- Dry run, exact bulk put file: `/workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/bulk.json` (sha256 `de3d5637d19788f0dc7e6e7397cc3562c37d92acb34f54c5bba318569f0175b9`)
- Undo delete-keys list: `/workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/bulk.delete-keys.json` (sha256 `52588bb4587969cb0d46e7c3971ccc1f6b36a061f4c2c9513d249b7cf41de9d0`; copy in this folder)
- Fresh key listing: `/workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/existing-keys.raw.json` (listed 2026-12-05 11:15 PM CT; 8,617 keys total, 7,908 `golfapi:`, the rest are `terrain:v1:*` and `gq`)
- Allowlist / rejects: `/workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/allowlist.json`, `/workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/rejects.json`

## Commands (NOT RUN; need Signal PASS on this head, then Brian's go as already given for the put)
Before the put: re-list keys (a bulk put is not conditional, so anything written since would be overwritten), confirm the bulk file's sha256 above, and confirm 0 overlap.

```
cd /workspace/wt-share-import-dec5   # any shottrax-share checkout containing wrangler.toml
npx wrangler kv bulk put --binding GOLFAPI_KV --remote /workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/bulk.json
```

Undo (deletes only the 1,371 keys new to KV; verify no later writer first):

```
npx wrangler kv bulk delete --binding GOLFAPI_KV --remote /workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/bulk.delete-keys.json
```
