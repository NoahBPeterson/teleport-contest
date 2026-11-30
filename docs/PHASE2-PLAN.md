# Phase II plan (started 2026-11-30)

Kit: `upstream/phase2` @ 65d5469, merged on branch `phase2`. Our Phase I checkpoint:
`748bd548d025462855f717185cad12cb8ab421e5` (FINALISTS.md). Deadline: 2027-01-01 00:00 UTC
(Dec 31, 6pm CST). Judge every 8 h; readability weekly (provisional 25/50 until measured).

## Score

`total = correctness(0-100) × (DeltaEfficiency(0-50) + DiffReadability(0-50)) / 100`

- Correctness: Base 25 · Extension/Quendor 25 · Livesnap 25 (12.5 export, 12.5 import) ·
  Undo 25 (10 branch parity, 5 probes, 10 performance).
- Delta Efficiency: added bytes B of normalized diff (comments stripped, deletions free) in
  `package.json` `phase2.sources` + `phase2-adapter.mjs`. Full 50 up to 256 KiB, then
  `50·(262144/B)^¼` (1 MiB → 35.4, 4 MiB → 25).
- Diff Readability: Claude Haiku, ~half a cent per question, reads/searches the diff and answers
  questions about how Livesnap, Undo and Extension changes work. Comments helped us by ~6 pts in
  Phase I's codebase test.

## Architecture decisions (proposed)

1. **Engine = yield build.** `session.step(key)` must stop after each key, and worker threads
   are banned, so the adapter wraps `js/boot/main-thread-engine.mjs` (already has start/step/stop)
   over `js/generated-y`. Whatever runtime the adapter does not need is deleted (deletions are
   free) and left out of `sources`.
2. **Base = re-transpile f08b2abe** via the c2js regen procedure. C churn is modest (≈6.1k
   inserted lines over 381 files); main risk is struct-offset churn from new fields in
   `decl.h` instance globals and `monst.h`. Measure the real diff with `phase2/score-diff.mjs`
   before committing to it.
3. **Extension hooks = a C patch** (`ext_*` stubs at ~19 hook sites + ~40 door_message sites),
   retranspiled, with a hand-written JS host in its own module. Module callbacks are `async`
   and may read keys, so they run inside the yield engine.
4. **Undo = arena snapshots** of the C memory model (cptr arenas + JS-side state + module state)
   per command boundary, ideally dirty-page/copy-on-write to meet the 10 ms restore and 2×
   reference capture budgets; cached screens returned directly (`rng: []`).
5. **Livesnap = hand-written semantic serializer** over the C structs (FIELDS.md is 3,200 lines).
   Off-level levels live as `savelev` files in the VFS and must be decoded/encoded via the
   transpiled getlev/savelev.
6. **Readability:** all hand-written Phase II code in small, named modules (e.g.
   `js/phase2/{adapter,undo,livesnap,extensions}/`) with plain comments; generated churn kept
   separate and mechanical.

## Order of work

1. Commit kit merge. Build Phase II recorder (done: `nethack-c/recorder`; Phase I build kept at
   `nethack-c/recorder-phase1-5.0.0/`). Our Phase I recorder patches moved to
   `nethack-c/patches-local/` (009 state-dump, 010 mktime DST pin, 011 portal ledger) — re-port
   only if needed.
2. Minimal `phase2-adapter.mjs` + `phase2.sources` → `node phase2/run-example.mjs` loads; first
   push so the judge has a non-failed revision.
3. Re-transpile f08b2abe; re-record our corpus with the new recorder; Base parity grind.
4. Undo (cheap-ish, 25 pts). 5. Livesnap import then export. 6. Extension host + Quendor.
7. REFLECTION.md (human-voiced; Pangram penalty).

## Spec indexes

- `phase2/extensions/API.md`: loading 40-246 (selector 193, `#version` 92), mods option 323,
  api.state 392, content 553-839, definition 841-995, Sokoban replacement 998-1126, hooks
  1128-1516, des/selection 1518, core ops 1622-1879, map ops 1881-2061 (permuteRectangles
  frames 1998), monster ops 2063, PRNG 2144.
- `phase2/state/FIELDS.md`: §0 record/comparison/IDs 44-139, manifest 194, GlobalDocument 397
  (module extensions 424), RNG 477, GameplayFlags 567, Hero 824, Monster 1015, Object 1213,
  Level 1418, traps etc. 1647, global entities 1913, dungeon/knowledge/progress/overlays
  2007-2399, commandContext/history 2401-2875, Presentation 2969.
