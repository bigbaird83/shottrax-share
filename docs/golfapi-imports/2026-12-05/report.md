# GOLFAPI_KV import dry run (NO KV WRITE)

Snapshot only: refresh existing keys immediately before a separately approved write. KV bulk put is not conditional; concurrent writes could otherwise be overwritten. Undo also needs review for later writers. Name searches remain paid; this only stocks course/coordinates copies.

Generated: 2026-12-06T05:15:43.429Z
Raw dir: /workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/stage
Existing keys: file /workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/existing-golfapi-keys.txt (7908 keys)
Allowlist: /workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/allowlist.json (457 ids)
Reject list: /workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/rejects.json (112 ids, plus ALWAYS_REJECT)

## Mode: server-cache

Signal verdicts import-ready, partial, trim-to-9 and fill-missing (stored raw, not trimmed); Oct 28 checks not applied; greens without tees allowed. "unusable" anywhere is a reject. validate-2km accepted-partial is included only when Signal's row is partial; Greenbriar MI is hard-excluded.

- written, fill-missing: 49 (valid 49)
- written, import-ready: 200 (valid 200)
- written, partial: 90 (valid 90)
- written, trim-to-9: 118 (valid 118)
- no-tee courses included (greens, no tee): 13
- fill-missing written: 49
- fill-missing Signal rows seen: 208
- validate-2km accepted-partial included (Signal partial row, not Greenbriar): 31

## validate-2km accepted-partial included

- 0121124399621455
- 0121209911806810
- 0121215611148662
- 0121285115537448
- 0121336947322633275
- 012141520639693141790
- 012141520677940075124
- 012141520677970198724
- 012141520757559942353
- 012141520763878399884
- 012141520764497887237
- 012141520920058893811
- 012141520931489880333
- 012141520948935695582
- 012141520949022596747
- 012141520949168317491
- 012141520955858445740
- 012141520959960419078
- 012141520978452171176
- 012141520985194062171
- 012141520987332666973
- 012141520987588084653
- 012141520993162152581
- 012141521050876300876
- 012141521061378495620
- 0121415210707742712
- 012141521148992298598
- 012141521156360858518
- 012141521165227060730
- 012141521188145247651
- 0121786999871510893

## Counts

- IDs scanned: 470
- IDs with a course body: 470
- IDs with a coordinates body: 470
- Both bodies present: 470
- Valid: 457
- IDs with at least one key to write: 457
- Duplicates across folders (id+kind): 0

## Skipped by reason

- rejected: 13

## Rejected by Signal Lab verdict kind

- validate_2km: 13

## Failed Oct 28 checks (first failing hole)

- none

## Keys to write

- golfapi:permanent:course: 457
- golfapi:permanent:coordinates: 457
- golfapi:us: 457
- total: 1371
- bulk file bytes: 9288795
- largest value: 31746 bytes (golfapi:permanent:coordinates:0121096316737626)
- values over the 25 MiB KV limit: 0

## Commands (NOT RUN; each needs Brian's OK)

Write:

```
npx wrangler kv bulk put --binding GOLFAPI_KV --remote /workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/bulk.json
```

Undo candidate (deletes the 1371 planned new keys; verify no later writes first):

```
npx wrangler kv bulk delete --binding GOLFAPI_KV --remote /workspace/golfapi-pulls/kv-import-dec5-dryrun-20261205-2315/bulk.delete-keys.json
```
