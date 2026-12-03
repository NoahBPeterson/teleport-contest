# Phase II changes: a reader's guide

This guide explains how this port implements Phase II (`phase2/README.md`):
**Undo/redo** (`phase2/UNDO.md`), **Livesnap** portable saves
(`phase2/state/FIELDS.md`) and the **Extension API**
(`phase2/extensions/API.md`), plus the smaller changes they need. Every
section names the files and functions that do the work. The diff against the
Phase I checkpoint (`748bd548`) covers:

| Path | What it is | Read it? |
|---|---|---|
| `phase2-adapter.mjs` | The judge's entry point (28 lines). | Yes |
| `js/phase2/` | All Phase II logic: session, undo, Livesnap, extensions. About 480 KB, hand-written. | Yes: this guide maps it |
| `js/boot/` | Small hooks in the harness and engine that Phase II needs (section 6). | Skim |
| `js/cptr.js` | A write barrier on every C memory store, used by undo (section 3.4). | Skim |
| `js/yield-rt.js` | 4 lines: an engine yield that waits on a promise (section 5.6). | Skim |
| `js/data-nethackdir/` | NetHack 5.0.1 game-data line edits (section 6). | Skim |
| `js/generated-y/` | **Generated** JavaScript transpiled from C. About 590 KB of the diff. | No: see section 1.2 |

## Contents

1. Architecture: from the adapter to the C engine
2. Observations, keys and the session loop
3. Undo and redo
4. Livesnap
5. Extensions
6. Smaller Phase II changes
7. Where to look for X

---

## 1. Architecture

### 1.1 Call path

```
phase2-adapter.mjs  createSession / importLivesnap
  -> js/phase2/session.mjs  GameSession.launch / GameSession.resume
       -> js/boot/main-thread-engine.mjs  MainThreadEngine (start, step, stop)
            -> js/boot/harness-y.mjs  runBootGame: libc, files, clock, ext_* defaults
                 -> js/generated-y/unixmain.js  main(): NetHack itself
            <- onGraph(graph): the session gets a view of the C state
```

- **`phase2-adapter.mjs`** exports `createSession(config, context)` and
  `importLivesnap(record, config, context)`. Each calls the matching static
  method of `GameSession` and wraps the session in `judgeFacing()`, which
  exposes only `step`, `exportLivesnap` and `close`.
- **`GameSession`** (`js/phase2/session.mjs`) is one game. Its constructor
  removes the `mods` option from the rc (`mods-option.mjs takeModsOption`),
  lists extension modules (`ext/loader.mjs listModules`) and creates the undo
  history (`undo.mjs UndoHistory`). `_startEngine()` boots a
  `MainThreadEngine` with the config's seed, datetime, `tzOffset`, rc,
  `$HOME` (the directory of `configfile_path`, default
  `/home/rodney/.nethackrc`), `unix_username` and storage.
- **`MainThreadEngine`** runs the **yieldable build** (`js/generated-y`) on
  the calling thread. In that build every C function that can reach a key
  read is a generator, so when `getchar()` wants a key the whole C call stack
  suspends and the engine returns control. `engine.step(key)` resumes it with
  one byte. No worker or blocking is involved.
- **`onGraph`**: before `main()` runs, the harness calls the session's
  `_attach(graph)` with a *graph view* (`harness-y.mjs graphView`):
  `decl` (C globals: `u`, `flags`, `iflags`, `svl`, ...), `getRngLog`, `NHC`
  (C constants), `FLD` (struct field byte offsets), `cptr` (the memory
  runtime), `load(file)` (any other generated module of this same graph),
  `setBootFile(name, text)` and `vfs` (the game's virtual files).
  `_attach` creates the extension host (if any module is configured) and the
  undo snapshots (`snapshot.mjs Snapshots.open`).

Each game gets its own module graph (`js/boot/reset-realm.mjs`: in Node a
forked copy of the generated modules, reset between games), so Phase II code
must always reach C state through `graph`, never through a plain `import` of a
generated module, which would see another copy.

| Subsystem | Entry from `GameSession` | Files |
|---|---|---|
| Observation | `_observe()`, `_phase()`, `_newRngCalls()` | `session.mjs`, `screen.mjs` |
| Undo/redo | `step()` -> `history.key()`; `boundary()`, `restoreBoundary()` | `undo.mjs`, `snapshot.mjs`, `js/cptr.js` |
| Livesnap export | `exportLivesnap()` | `livesnap/export.mjs` and section modules |
| Livesnap import | `GameSession.resume()` -> `_startEngine()` | `livesnap/import.mjs`, `livesnap/modules.mjs` |
| Extensions | `this.extensions` (listing), `this.host` (per engine) | `ext/*.mjs`, `mods-option.mjs` |

### 1.2 `js/generated-y`: generated code, skip it

`js/generated-y/*.js` is NetHack's C source transpiled to JavaScript by this
repository's transpiler (`tools/c2js`, not part of the scored sources). Nobody
edits these files by hand. Its diff is large because the C changed:

- **The C reference changed.** Phase II's reference is NetHack commit
  `f08b2abe3` of davidbau/NetHack (5.0.1: 1,197 upstream commits plus 45
  curated fixes, `phase2/BUGFIXES.md`), with Lua 5.5.1. The whole tree was
  re-transpiled from it.
- **Four port patches** in `nethack-c/js-patches/` are applied to a copy of
  the reference (`nethack-c/js-tree`, built by `tools/phase2/js-tree.mjs`);
  the transpiler reads that copy. `tools/phase2/regen.mjs` rebuilds
  everything: re-dump ASTs, build the yieldable tree, run `resetify` (which
  appends the `__captureState`/`__resetState` hooks that undo uses, section
  3.4).
- **The bundle is gone.** The checkpoint had `js/generated-y/__bundle.js`, the
  whole tree in one module. Phase II deletes it and imports the per-file
  modules (`unixmain.js`, `rnd.js`, `__reset.js`), so the modules Phase II
  code loads by name through `graph.load()` are the same instances the game
  runs. (Deletions cost nothing in the size score; the ~590 KB is added
  lines in the regenerated modules: mostly upstream's Lua 5.4.8 -> 5.5.1
  upgrade in `l*.js`, then NetHack 5.0.1's own C changes and our patches'
  hooks, plus line-number references that shifted with them.)

The four patches:

| Patch | C files | What and why |
|---|---|---|
| `001-undo-conduct.patch` | `src/insight.c` | `show_conduct()` prints *"You have used undo N times."* when `u.uconduct.reserved1` is nonzero, just before the achievements (UNDO.md "Undo conduct"). The JS undo code raises `reserved1`; C only reports it. |
| `002-message-moves.patch` | `win/tty/topl.c`, `win/tty/getline.c` | Adds `toplines_move` (the move on which `update_topl()` started the current top line, `-1` for prompts and `putmsghistory()`) and `msg_moves[]` (the same per message-history slot). Livesnap's `MessageEntry.move` needs it and tty keeps no such field (`livesnap/global-core.mjs historyState`). |
| `003-extensions.patch` | `include/extmod.h` (new) and about 45 `src/`, `include/`, `win/tty/` files | The C side of the Extension API: the `ext_hook`/`ext_ask`/`ext_text` calls at each event site, spare table rows for module types, and small generalizations (section 5.2). |
| `004-linux-dev-urandom.patch` | `include/unixconf.h` | Uses `/dev/urandom` as `DEV_RANDOM` on every host, so `#version` reads *"strong PRNG seed from /dev/urandom"* like the judge's Linux-built reference. |

`#undo`, `#redo` and the `undo` option are already in the reference C
(`cmd.c doundo()`/`doredo()` do nothing there; `optlist.h` defines `undo`).
The JS session intercepts them before C runs them (section 3.2).

Note: the generated files still start with a Phase I banner saying the
synchronous build in `js/generated/` is the one the judge runs. For Phase II
that is out of date: the session runs `js/generated-y`.

---

## 2. Observations, keys and the session loop

`GameSession.step(key)` (`session.mjs`):

1. Splits the key string into UTF-16 units, each sent as one byte. CR (13)
   becomes LF (10), as the recorder's tty does (ICRNL).
2. Hands each byte to `history.key(code)` (`undo.mjs`), which decides whether
   it is an undo/redo request or a key for the game (section 3.2). A game key
   goes through `GameSession.send()` to `engine.step()`.
3. Merges the per-byte `rng` and `animationFrames` into one observation.

The observation (`_observe()`):

| Field | Source |
|---|---|
| `phase` | `_phase()`: `'terminal'` when the engine has exited; `'command'` when `program_state.input_state === commandInp` and `iflags.in_parse` (C is in `parse()` waiting for a command's first key) and no count digits are pending; otherwise `'prompt'`. |
| `turn` | `svm.moves`. |
| `screen` | The engine's frame text, through `screen.mjs asRecorded()` then `decodeFrame()` into a 24x80 grid of `{ch, color, attr}` and the cursor. |
| `rng` | New lines of the C PRNG log since the last observation (`rngSeen`), canonicalized by `canonicalRngCall()` to `rn2(10)=4`; marker lines are dropped. After the game ends, `engine.finalRngLog` keeps the last calls. |
| `animationFrames` | The frames captured at each `delay_output()` during the key. |

`countTyped` tracks digits (or `n` + digits with `number_pad`) typed at the
command prompt: C is still in `parse()`, but the spec says the phase is then
`'prompt'`.

**Storage gate.** `_startEngine()` wraps `context.storage` so writes pass only
while `storageGate.open`. When undo throws an engine away (replay fallback),
its gate is closed first, so a discarded engine never writes saves, bones or
the scoreboard.

`close()` stops the engine (it is answered with EOF so its C stack unwinds)
and drops the graph.

---

## 3. Undo and redo

Files: `js/phase2/undo.mjs` (the rules), `js/phase2/session.mjs` (driving the
game), `js/phase2/snapshot.mjs` (undo points), `js/cptr.js` (write barrier).

### 3.1 Boundaries and moves

- A **boundary** is a top-level command boundary: observation phase
  `'command'`. `UndoHistory.boundaries[i]` is `{ops, obs}`:
  - `ops`: what was fed to the game to get from boundary `i-1` to `i`: key
    codes, plus `UNDO_MARK` (`-1`) where the undo conduct was raised;
  - `obs`: the observation shown there, returned verbatim by undo and redo
    (with `rng: []`, `animationFrames: []`).
- A **move** is all keys between two boundaries: one command with its
  prompts, menus and `--More--`s, plus any count typed first.
- History begins at the first command prompt (`UndoHistory.begin()`). Keys
  typed before it (character creation) are kept in `startOps`.
- `cur` is the boundary the game is at; `ops`/`typed` hold the move being
  typed; `oldest` is the oldest boundary that can still be reached.
- **`historyLimit`**: `config.historyLimit ?? 100` is passed to
  `UndoHistory` as `limit`. `_newBoundary()` sets
  `oldest = max(oldest, cur - limit)`, so exactly `limit` moves stay behind
  the current point. `undo(n)` stops at `oldest`; `redo(n)` stops at the last
  boundary. `historyLimit` is never written to a Livesnap record.
- An import starts a fresh history at the restored boundary (`begin()` on the
  import's observation), so it cannot be undone past the load point.

### 3.2 How each key is decided (`UndoHistory._key`)

In this order:

1. **Before history / after the game.** Before the first boundary, keys go to
   `startOps` and the game. In phase `'terminal'` every key goes to the game.
2. **`^Z`.** If the code equals `game.undoKey()` (`^Z`, or `^Y` when
   `number_pad:-1` sets `gc.Cmd.swap_yz`) and the `undo` option is on
   (`undoEnabled()` reads `iflags.undo`), `_countPrefix()` parses what was
   typed in this move: nothing -> 1, digits -> that number, with number pad
   `n` -> 1 and `n87` -> 87. A count of `0`, or anything that is not a count
   (e.g. after `F`), falls through: `^Z` is then an ordinary key (NetHack's
   suspend command, *"Suspend command not available."*).
3. **`#undo [N]` / `#redo [N]`.** On Enter, if the move started with `#`,
   `extendedCommandText()` reads the extended-command prompt from the top row
   of the last screen (the cursor column keeps typed trailing spaces), and
   `historyCommand()` matches `^(undo|redo)( +digits)? *$`. With undo on and
   `N >= 1`, it undoes or redoes `N` moves. With undo off, a bare
   `#undo`/`#redo` is not a move: `goTo(cur)` restores the screen from before
   `#`. A counted form with undo off, or `#undo 0`, falls through to C, which
   reports an unknown extended command. Because the text is matched only on
   Enter, autocompletion and the extended-command parser stay upstream's
   (`#u` still completes to `#untrap`).
4. **Ordinary key.** Count digits, `#`, and the text of an extended command
   are *deferred*: they may still become `87^Z`, `#undo` or a cancel. The first
   non-deferred key of a move made while undone moves wait (`cur` is not the
   last boundary) **branches**: the redo tail is dropped
   (`boundaries.length = cur + 1`), the undo conduct is raised
   (`game.raiseUndoConduct()`: `u.uconduct.reserved1 += 1`, no time, no PRNG),
   and `UNDO_MARK` is recorded in `ops` before the key. Then the key goes to
   the game.
5. **Move end.** When the game reaches phase `'command'`, `_moveEnded()`:
   - normally drops any redo tail and records a new boundary;
   - **cancel** (Esc or Enter on an empty `#` prompt, `cancelling`): not a
     move. With moves waiting to be redone, `goTo(cur)` puts back the screen
     from before `#` and keeps the redo tail. Otherwise the keys join the
     previous move (`startOps` at boundary 0), the settled screen becomes that
     boundary's `obs`, and the undo point there is retaken.

**Undo conduct across undo/redo.** Undoing a move that raised the conduct
restores memory from before it, so the count goes back down. Redo replays the
move's `ops` including its `UNDO_MARK` (`session._replay` calls
`raiseUndoConduct()` for it), so redo never changes the count by itself. The
`#conduct` line comes from patch 001.

### 3.3 Restoring a boundary (`GameSession.restoreBoundary`)

`UndoHistory.goTo(target)` calls `game.restoreBoundary(target)` unless the
game is already there with no keys typed. Then:

1. **Park.** `_parkAtCommand()` brings the suspended C stack back to a fresh
   `parse()` if keys of an unfinished move moved it (a count, the `#undo ...`
   line): it sends Esc up to 16 times until phase is `'command'`. What those
   keys did does not matter; the memory is about to be replaced. It records
   the parked stack's signature (`snap.parked = snap.sig()`). It returns false
   if the game ended.
2. **Nearest undo point.** `snap.nearest(target, oldest)` finds the latest
   kept boundary `<= target` whose signature matches the parked one, and
   `snap.restore(from)` puts that boundary's memory back.
3. **Replay forward** (redo, or an undo point before the target):
   `_replay(boundaries[j].ops)` for each boundary after `from`, retaking undo
   points with `boundary(j)`.
4. **Fallback.** If no undo point fits (no snapshots, game ended, signature
   mismatch), the storage gate is closed, the engine stopped, a fresh one
   booted, and `startOps` plus every move's `ops` from boundary 0 replayed.
   The game is deterministic in its config and keys, so both paths are exact.
   (`boundaries[]` keeps every boundary's `ops` and `obs` since the first
   prompt; only undo points older than `oldest` are dropped.)
5. `rngSeen` is moved to the end of the PRNG log (replayed calls were already
   reported) and the phase is set to `'command'`.

### 3.4 Undo points (`snapshot.mjs Snapshots`)

**Why memory alone is enough.** At every boundary the game is parked in
`parse()`, and the suspended JS stack (`main -> moveloop -> moveloop_core ->
rhack(0) -> parse -> [get_count] -> readchar -> getchar`) holds nothing that
depends on the game. So a boundary's game is entirely its memory: putting the
memory back under whatever boundary stack is parked now continues exactly as
the original would.

**Stack signature (`sig()`).** Two things change the parked stack's shape, so
a restore happens only between boundaries with the same signature:
`number_pad` (`gc.Cmd.num_pad`: `parse()` reads the key itself instead of
through `get_count`) and `gi.in_doagain` (inside `#repeat`; such boundaries
get `sig() === null` and keep no undo point).

**What an undo point holds** (`capture(j, oldest)`, called from
`GameSession.boundary(j)`):

| State | How it is kept |
|---|---|
| C memory (every `Uint8Array` buffer reachable from module bindings and from cptr's pointer registry) | **Versioned buffers**: per 4 KB page, a list of `{boundary, copy}` versions. A new version is taken only when the page's bytes changed. |
| Address-taken scalars (boxes), C arrays held as JS arrays, JS objects standing for C ones (the ISAAC64 contexts, FILEs) | Same versioning, compared at every capture (no store hook for these). |
| Module bindings (file-static variables rebound to new values) | Read and written through each generated module's resetify hooks `__captureState(S)` / `__resetState(P)`, without disturbing the pristine reset snapshot those hooks normally serve. Modules whose `__resetState` never rebinds (`fixed`) are skipped. |
| cptr numbering | Registry length and the buffer-id counter (`cptr.__idMark()`, `__idRollback()`). |
| Files | `graph.vfs.save()` / `load()` (harness): the overlay file map and open descriptors. File contents are never changed in place, so a save shares them. |
| Extension host | `host.snapshot()` / `restore()`: module state, map descriptions, pending transfer and door-message context, reflection overlays (section 5.8). |

**Dirty tracking (`js/cptr.js`).** Every store into C memory goes through
cptr's store functions (`st1`, `stI32o`, `memcpy`, `strcpy`, ...) or calls
`cptr.__mark` itself (harness `memset`, `fread`). Each checks
`b.__u === __clean`: a buffer the snapshots watch is tagged with the current
tag, and its first store after an undo point marks it (`__u = -tag`) and
pushes it on `cptr.__dirty`. `capture()` compares only the pages of dirty
buffers, plus newly reachable buffers (`_see()` on new registry entries and
changed bindings). Untagged buffers cost one comparison per store.
`cptr.__watch()` starts a new tag per game.

**Restore (`restore(t)`).** Collects the pages versioned after `t` (`log`)
plus dirty pages since the last capture, drops their later versions, and
copies the last kept version back (a buffer with no version at or before `t`
did not exist yet and is forgotten). Then boxes, arrays and objects, module
bindings (`__resetState`), registry length, id counter, vfs and host state.
Cost is proportional to what changed since `t`, which keeps a counted `^Z`
within the 10 ms target.

**Memory.** `_push()` drops versions no kept boundary needs (older than
`oldest`, keeping the one in force at `oldest`), and `capture()` nulls the
per-boundary `meta`/`log` entry that falls out of the window. Pages that
never change keep one copy.

---

## 4. Livesnap

Files: `js/phase2/livesnap/*`. Spec: `phase2/state/FIELDS.md`. A record is a
`mazes-phase2-session-3` envelope (`config`, `settings.historyEnabled`) around
a `nethack-livesnap-bundle-1` bundle: a `manifest` and `parts` (one `global`
part, one part per level `level:<ledger>`, and `presentation`).

### 4.1 Reading C state (`c-state.mjs CState`)

`CState.open(graph, modules)` loads the named generated modules (`cs.c.<name>`
for pure lookups such as `dungeon.ledger_no`) and wraps the graph view:

- typed loads/stores at `(struct pointer, FLD offset)`: `i8`..`i64`,
  `int64` (decimal string), `ptr`, `bit`, `setI8`..`setPtr`;
- `cstr`, `strField`, `chain(head, nextOff)` for C linked lists;
- `run(result)`: finishes a generator-colored C call that must not wait for a
  key (throws if it does);
- table helpers (`permonst`, `objclass`, names) and module-type keys:
  `numObjects`/`numMonsters` include module types; `moduleKey()` gives
  `mod:<id>`; `artifactKey()`/`artifactIndex()` cover module artifacts.

Each section module exports `C_MODULES`, the generated modules it calls into;
`export.mjs` and `import.mjs` open a `CState` with their union.

### 4.2 Export flow (`export.mjs exportLivesnap`)

`GameSession.exportLivesnap()` requires the last observation to be a
`'command'` boundary. Then:

1. `modules.mjs withNativeBranchName()` temporarily renames a replaced branch
   back to `Sokoban` (records keep the native name, FIELDS.md 4.1.1).
2. `exportGame()` builds the current level part (`levelDocument` +
   `entities.levelEntities`/`levelOrdering`), then the global part section by
   section, then `addInactiveLevels()`: for every other level with a level
   file (`level.mjs savedLedgers`: `level_info` `LFILE_EXISTS`),
   `level.mjs withLevelLoaded()` reads it into the live structures with
   `getlev()`, writes its part, merges its timers, light sources and bill
   objects into the global lists, and puts every global back exactly.
3. Tutorial state (if any), the presentation part, the manifest
   (`generation` = `history.cur + 1`; `checkpoint.moves`/`inputSequence`/
   `turnSequence` = `svm.moves`) and `recordConfig()` (launch keys only;
   `tzOffset` 0 if omitted; never `historyLimit`).
4. `modules.mjs addModuleRecords()` adds module data (section 4.6).

### 4.3 Section modules and their C sources

| Module | Record sections (FIELDS.md) | Main C state |
|---|---|---|
| `global-core.mjs` | identity 4.2, time 4.3, RNG 4.4, player 4.5, gameplay flags 4.6, scheduler 10.3, command context 12.1, history 12.2 | `svc.context`, `svt.timer_id`, `gh.hero_seq`, `svm.moves`, `ubirthday`; ISAAC64 core/display contexts (found in cptr's pointer registry, `rngContexts()`); `flags`, `iflags`, `a11y`; `gt.timer_base`; `gg.gamelog`; tty message history plus patch 002's `msg_moves`/`toplines_move` |
| `hero.mjs` | hero 5.1 (with attributes, properties, conducts) | `struct you u`, `u.uconduct` (incl. `reserved1`, the undo count), inventory slots |
| `entities.mjs` | entity collections and ordering 8.4, 10.1, 10.2; traps, engravings, stairs, light sources, timers, worms, regions 9 | `fmon`, level object/buried chains, `gi.invent`, `gm.migrating_mons`/`mydogs`/`migrating_objs`, `gb.billobjs`, `gl.light_base`, `gt.timer_base`, worm.c statics |
| `objects.mjs` | Object 7.1, object type keys | `struct obj`, `objects[]`, `obj_descr[]` |
| `monsters.mjs` | Monster 6.1, species keys | `struct monst` and `struct mextra` |
| `level.mjs` | level document 8 (map columns and memory, rooms, doors, flags, track, water) | `svl.level`, `svr.rooms`, `svd.doors`, track.c statics, `svb.bbubbles` |
| `dungeon.mjs` | dungeon 11.1, knowledge 11.2, progress 11.3, static overlays 11.4, script state 11.5, tutorial 11.6 | `svd.dungeons`, `svb.branches`, `svs.sp_levchn`, `dungeon_topology`, `svm.mapseenchn`, `svl.level_info`, `objects[]`/`svd.disco`, artifact.c tables, `svm.mvitals`, `svq.quest_status` |
| `presentation.mjs` | presentation document | `ttyDisplay`, the message window, `gg.gbuf` (drawn glyphs), botl's status time, display options in `iflags` |

**Ownership** (FIELDS.md 10.1, 10.4; `entities.mjs`): a level part holds its
monster chain, floor and buried objects, each monster's inventory and every
container's contents. The global part holds the hero's inventory, migrating
monsters and objects, followers in transit, shop-bill objects, every timer,
and light sources with a global target. Cross-part references are `$ref`s
`level:N#/entities/<kind>/<id>`.

**Canonical default elision.** FIELDS.md section 1 lets canonical JSON omit
schema defaults (`false`, `null`, `[]`, `{}`). The writers follow the
reference where it elides (e.g. `level.mjs`: a map column is written only when
some cell differs from `COLUMN_DEFAULTS`; false level flags are left out;
`dungeon.mjs`: unknown egg species omitted). Every reader on the import side
assumes elision: absent fields read as their defaults (`?? default`
throughout; `entities.mjs entitiesOf`/`orderingOf` fill missing collections).

### 4.4 Import flow (`import.mjs`, `session.mjs resume`)

There is no way to build a NetHack game from nothing, so import boots an
ordinary game and overwrites it:

1. **Check.** `importConfig()` rejects a record that is not
   `mazes-phase2-session-3`, whose launch keys differ from the caller's
   config, or whose modules are not configured in the same order with the same
   bytes (it throws before any game owns input). `historyLimit` is ignored.
2. **Enable modules.** `GameSession.resume()` enables exactly the record's
   modules (`modules.mjs recordModuleIds`), so their types and branch exist
   in the booted game.
3. **Boot to the prompt.** `bootRc()` boots with the record's rc plus
   `!legacy,!tutorial,name:..,role:..,race:..,gender:..,align:..` (removed
   first from the rc's own `OPTIONS` lines, since NetHack refuses a compound
   option given twice). `_startEngine()` sends Esc (at most 8) until phase is
   `'command'`.
4. **Module records.** `restoreModuleRecords()` replaces each module's state
   and the map descriptions (before the C state, so the final redraw already
   draws the saved descriptions).
5. **C state** (`restoreRecord()`, under `withNativeBranchName`), in this
   order:
   1. `global-core restoreCore`: flags, player, identity counters, time,
      command context, history; then `flags.legacy` from the rc (the boot
      forced it off);
   2. `dungeon restoreDungeon`: layout, knowledge, progress, overlays;
   3. `entities createEntities`: every object and monster of every part is
      created first and registered in `ctx.refs`, so references between them
      resolve, then filled (`restoreObject`, `restoreMonster`);
   4. each **inactive level**: `level restoreLevel` (with `svm.moves` set to
      its `lastActiveMove`), `placeLevelEntities`, then `saveLevelFile`
      (`savelev()` writes its level file and clears the live level, as when
      the hero leaves it);
   5. the **current level**, then `placeGlobalEntities`;
   6. `hero restoreHero`;
   7. `vision_reset()`: vision's blocking tables are cached per level and
      depend on the restored map (walls, doors, boulders) and on the hero's
      position, so they are rebuilt only after level and hero are in place
      and before anything is drawn;
   8. `presentation restorePresentation`: options, an empty message window,
      `docrt()` (keeping the record's map memory), status time, drawn glyphs,
      message window, cursor;
   9. `global-core restoreRng` last, so nothing above can disturb the random
      streams (it writes the ISAAC64 contexts in place; it also links command
      context references to entities created since step 1).
6. The import observation is the redrawn screen (`engine.takeFrame()`) with
   `rng: []` and `animationFrames: []`.

### 4.5 What is not portable

Some upstream state lives in C function-static or file-static variables that
the generated modules keep private. Those fields are written with neutral
values and not restored: `wish_history` (rebuilt from the game log instead),
`align_shift()`'s cache, `newuhs()`/`pick_pick()` statics, `mktrap_err`,
`movebubbles()`'s direction (`planeBubbleTraversal`), mkmaze.c's
`hero_bubble` (`heroSteeringBubble: null`), `nhcore_call_available[]` and
`add_branch()`'s `branch_id` (derived from `svb.branches`). The `lua` RNG
stream is reserved: a fresh ISAAC64 seeded from the config, never drawn.
Themed-room state the booted game lacks cannot be created without drawing
`nhlib.lua`'s shuffle numbers and is left for the next level
(`dungeon.mjs restoreThemedRooms`). Two file-static groups *are* reached, via
the resetify hook: track.c's trail and worm.c's tables (`level.mjs
moduleStatics`, `entities.mjs wormStatics`).

### 4.6 Module data in records (`modules.mjs`)

- `config.jsModules`: the enabled modules' `{id, entry, files}`, verbatim;
  absent when no module is enabled.
- Global extension **`ai.mazesofmenace.phase2.modules.v1`**: `modules`
  (`{id, version, namespace}`), `moduleState` (each module's `api.state`
  map, parsed from its JSON text, including the host's `__host_enabled`),
  `objectTypes`/`monsterTypes` (`{key: "mod:<id>", like: <native key>}`) and
  `artifactTypes`.
- Level extension **`ai.mazesofmenace.phase2.map-descriptions.v1`** on each
  level part with descriptions, sorted row-major.
- `manifest.requirements`: the extension keys present, sorted.
- On import, `restoreModuleRecords()` refuses a record whose module
  ids/versions/namespaces differ from the loaded ones or whose state
  `schema_version` does not match.

---

## 5. Extensions

Files: `js/phase2/ext/*`, `js/phase2/mods-option.mjs`. Spec:
`phase2/extensions/API.md`. This host supports replacing the Sokoban branch
(as Quendor does); other branches and added branches are refused.

### 5.1 Loading and the `mods` option

1. **`mods` option** (`mods-option.mjs takeModsOption`): removed from the rc
   before NetHack reads it (C would report an unknown option); line numbers
   are kept. `mods:a+b` -> `['a','b']`, `mods:none` -> `[]`, unset/`!mods`
   -> `null` (use each module's `defaultEnabled`).
2. **Listing** (`loader.mjs listModules`, in the `GameSession` constructor):
   validates each `config.jsModules` record and its `module.json` without
   running module code; any broken rule refuses the game. `onePerBranch()`
   keeps at most one enabled module per replaced branch (priority: `mods`
   order, then install order).
3. **Selector** (`selector.mjs runSelector`): `?` at "Who are you?" or
   "Shall I pick...?" (C: `role.c`, `wintty.c` call
   `ext_hook(EXT_SELECTOR)`) shows a PICK_ANY menu of modules, applies the
   choice (newly chosen modules win their branch), then restores the
   terminal cells and cursor. No turn, no RNG.
4. **Import** (`host.mjs load`, at `newgame()` via `EXT_LOAD`): for each
   enabled module in config order, `loader.mjs importModule()` turns its
   files into `data:` URLs (relative imports rewritten, nothing outside the
   tree), `checkDefinition()` validates `definition`, notices are checked,
   `__host_enabled` is set, and `install(api)` runs. Then
   `content.mjs buildTypes()` writes the module types, and a replacement
   branch's `dungeon.lua` is served via `graph.setBootFile()`
   (`ext/dungeon.mjs replacedDungeonLua`).
5. **Dungeon ready** (`EXT_DUNGEON_READY`, after `init_dungeons()`):
   `dungeonReady()` renames the branch to its `displayName` and points
   `sokoend_level` at its top level.

### 5.2 The C side (`include/extmod.h`, patch 003)

Three functions, declared in C and defined in JS. The harness binds inert
defaults (`ext_hook` 0, `ext_ask` 0, `ext_text` NULL), so a game with no
module is unchanged; `ExtensionHost`'s constructor rebinds them on
`globalThis` to its own methods.

| Function | Use | JS |
|---|---|---|
| `ext_hook(ev, a, b, p, s)` | An event that may run module code (may print, prompt, read keys). Returns 0 for "native", else an event-specific answer. | `ExtensionHost.hook()`, a generator |
| `ext_ask(q, a, b, p)` | A synchronous query; never runs module code. | `ExtensionHost.ask()` |
| `ext_text(q, a, s)` | A string for C to show, or NULL. | `ExtensionHost.text()` |

Other parts of patch 003:

- **Module table rows.** `objects[]`/`obj_descr[]` get `EXT_MAX_OBJ` (32)
  spare rows after `NUM_OBJECTS`, `mons[]`/`svm.mvitals[]` `EXT_MAX_PM` (32)
  after `NUMMONS`, artifacts `EXT_MAX_ARTI` (8) via `ext_artifact_table()`.
  Name searches use `EXT_NUM_OBJECTS`/`EXT_NUMMONS`; random generation,
  shuffles and genocide stay at the native counts, so module types never
  appear at random.
- **Glyphs.** A module type has no glyph of its own: `glyph_pm()` and
  `glyph_otyp()` (display.c) draw it as its `like` type.
- **Boxes.** `oc_extbox` (aliases `oc_spare1`) makes a module type pass
  `Is_box()`/`Is_container()`.
- **Hook sites**, e.g. `EXT_CMD_BEFORE` in `can_do_extcmd()` (1 veto, 2
  handled: one turn, the function is skipped via `ext_handled`),
  `EXT_HERO_STEP`/`EXT_HERO_BUMP` in `domove_core()`, `EXT_END_TURN` in
  `moveloop_core()`, `EXT_BUILD` in `load_lua()`, `EXT_VERSION_LINE` in
  `doextversion()`, `DOORMSG()` around door messages.
- **Generalized names**: `level_label()` (a module level's displayName),
  `soko_noun()` ("Quendor walls resist your ability."), `soko_solved()`
  (`completionState`).
- `ext_test()` exposes NetHack's own macros (`cansee`, lit, `Blind`,
  `Hallucination`, `ACCESSIBLE`, `canspotmon`) to the host.

### 5.3 Event dispatch (`host.mjs event`, `dispatch`)

`event()` turns a C event into a payload, runs `dispatch()`, and maps the
deciding answer to the C return code. `dispatch(event, payload)` runs the
listeners of enabled modules in config order, each module's in
`api.on` registration order, each with its own `structuredClone` of the
payload, until the event's stop rule (`EVENTS`, API.md section 3):

| Rule | Events |
|---|---|
| first `false` stops (`cmd_before` also stops at `"handled"`) | `cmd_before`, `hero_step`, `hero_kick`, `hero_climb`, `pick_lock`, `monster_action`, `monster_attack_hero`, `attack_monster`, `hero_attack_monster` |
| first `true` stops (`"used_up"` too) | `monster_lifesave`, `chat`, `object_used` (apply, dip, invoke, read) |
| first non-empty string stops | `door_message` |
| every listener runs | `hero_bump`, `pickup`, `monster_killed`, `level_leave`, `level_travel`, `end_turn`, and `object_used` for `loot`/`broken` (`observe` argument) |

A listener that throws is logged and skipped. A game exit inside a listener
(`__bootExit`) is rethrown.

### 5.4 The api a module gets (`host.api(mod)`)

| Surface | File | Notes |
|---|---|---|
| `api.on`, `api.state.get/set`, `api.rn2` | `host.mjs` | State is stored as JSON text (`savableJson()`), so every `get` is a fresh deep clone and snapshots are cheap. `rn2` is NetHack's own. |
| Queries: `hero`, `moves`, `monsters`, `monsterAt`, `objects_at`, `map.getmap/isLit`, `displayRn2` | `ops.mjs runtimeOps`, `worldOf` | Views are plain JS copies read from C memory; no engine pointer reaches module code. |
| Effects: `pline`, `yn`, `step`, `shove`, `moveObject`, `teleport`, `transfer`, `passage`, `hurtle`, `map.canSee/reflect/unreflect/permuteRectangles/reveal/setDescription/setStructure/setTerrain` | `ops.mjs`, `permute.mjs` | Return promises; each runs as a queued C job on the engine's stack (5.6). |
| `createObject`, `consume`, `setLock`, `markPrize`, `sendObject` | `ops-objects.mjs objectOps` | NetHack's own `mksobj`, `useup`, `add_to_migration`, ... |
| `monster.current/name/create/remove/inventory/stow/take/anger/flee/transfer` | `ops-monsters.mjs monsterOps` | Only the calling module's own monster types. |
| `des.*`, `selection.area` (level builders only) | `des.mjs builderApi` | Section 5.5. |

### 5.5 Level building

- **Layout** (`ext/dungeon.mjs`): `replacedDungeonLua()` rewrites the
  Sokoban dungeon table in `dungeon.lua` to the module's levels (entry level
  first, at the bottom), so `init_dungeons()` lays out the dungeon and draws
  its random numbers as NetHack does.
- **Builders** (`des.mjs`): `load_lua(name)` calls `ext_hook(EXT_BUILD)` with
  the level's `lua_State`, already made by `nhl_init()`. If `name` is a
  module level's, `host.build()` runs its `build(api)`; each `api.des.X(spec)`
  pushes `spec` as a Lua table and calls the same `des.X` C binding through
  `lua_pcall`, so coordinates and random draws are NetHack's. Module ids are
  passed by type name, which the C name searches find in the module rows.
  `contents`/`inventory` callbacks become Lua C closures that run the module
  function to completion. `des.map_description` stores a description in the
  host's per-level table (not in C).
- **Permuting rectangles** (`permute.mjs permuteRectangles`): validates the
  rectangles and order, takes images of what each moving rectangle shows,
  draws the slide (one `delay_output()` frame per step, weights per API.md),
  then moves terrain, objects, monsters, hero, traps, doors, exclusion zones
  and map descriptions at once (`commit()`), re-joins walls and redraws.

### 5.6 The async bridge (`bridge.mjs`, `js/yield-rt.js`)

The engine is a stack of C generators; module code is async JS.
`runModule(start)` runs module code to completion *on the engine's stack*:
while waiting, the engine yields `{nhYield: 'await', promise}`, which
`yield-rt.js trampoline` awaits before resuming. Module effects that run C
call `cjob(run)`: the job is queued on the innermost running frame and run
there with `yield*`, so a `--More--` or prompt inside it waits for keys like
any native prompt. Sync calls that cannot wait use `Y.drive`.

### 5.7 Map descriptions and reflections

- **Descriptions** (`host.descriptions`: ledger -> `"x,y"` -> description).
  `map_glyphinfo()` asks `ext_ask(EXT_MAP_GLYPH)`; `host.mapGlyph()` draws
  the description's glyph/color only while the square shows its own
  background (`landmarkAt()`), and farlook gets the text via
  `ext_text(EXT_MAP_TEXT)`.
- **Reflections** (`reflectionOverlays()`, `api.map.reflect`): a target
  square shows what stands at its source (hero, monster, top object).
  Transient: cleared on `level_leave`, never in map memory. `flush_screen()`
  asks `EXT_FLUSH` for targets whose source changed (`nextStale()`) and
  redraws them.
- Module monsters with a declared `color` are recolored in
  `monsterColor()`.

### 5.8 Module state: saving and undo

- **Livesnap**: section 4.6.
- **Undo**: `ExtensionHost.snapshot()` copies each module's state map (JSON
  strings, so a map copy is a full copy), shares the description maps until
  one changes (`shareDescriptions()`, `levelDescriptions()`), and saves
  `transfer`, `doorLine`, `skipAfter`, `travelFrom`, `framePaint` and the
  reflection overlays. `restore()` puts them back. When undo falls back to a
  replay, a fresh engine gets a fresh host, and replaying the same keys
  rebuilds the same host state. The imported module code is shared between
  hosts (same `data:` URLs give the cached module); its state never is.

---

## 6. Smaller Phase II changes

- **Recorder-faithful screens** (`screen.mjs`). `asRecorded()` reproduces
  the recorder's compression (trailing spaces dropped, runs of 5+ spaces
  turned into `ESC[nC`), which loses highlight attributes on those cells; the
  reference screens carry that loss, so ours must too. `decodeFrame()`
  decodes SGR colors/attributes, cursor jumps and DEC line-drawing (SO/SI)
  into the observation grid.
- **5.0.1 game data** (`js/data-nethackdir/phase2-update.mjs`, generated by
  `tools/phase2/data-update.mjs`). Instead of re-vendoring every changed data
  file (about 2 MB of base64), it lists per-file line edits
  `[firstLine, deleted, inserted[]]` against the Phase I data;
  `index.mjs readVendored()` applies them (`applyLineEdits()`, last edit
  first) and `statVendored()` reports the edited size. Lines that are Lua
  comments in both versions are skipped; `sysconf`'s `GREPPATH` is dropped.
- **Boot** (`js/boot`):
  - `harness-y.mjs`/`harness.mjs runBootGame`: `tzOffset` (a fixed,
    DST-free zone; `fixedZoneFields()`), `home` (`$HOME` = directory of
    `configfile_path`), `unixUser` (`USER`/`LOGNAME`), `onGraph` with
    `graphView()`, `setBootFile()` and `vfs`; inert `ext_*` defaults;
    `cptr.__mark` before the `memset` (`memsetAny`) and `fread` stores; a stream opened with `+`
    gets its own copy of the file bytes (undo's vfs saves share them).
  - `main-thread-engine.mjs`: passes the new options through; `takeFrame()`
    (the import's redrawn screen); `finalRngLog` (the last key's PRNG calls
    after the graph is released).
  - `preload.mjs`, `reset-realm.mjs`: point at `unixmain.js`/`__reset.js`
    instead of the deleted bundle.
- **`js/yield-rt.js`**: the `nhYield: 'await'` case in `trampoline` (5.6).

---

## 7. Where to look for X

| Question | Look at |
|---|---|
| What the judge calls | `phase2-adapter.mjs` |
| How a key becomes an observation | `session.mjs step`, `send`, `_observe`, `_phase` |
| When `phase` is `'command'` vs `'prompt'` | `session.mjs _phase`, `countTyped` in `send` |
| How the `rng` list is built | `session.mjs _newRngCalls`, `canonicalRngCall` |
| Whether `^Z` undoes, and how many | `undo.mjs _key`, `_countPrefix`, `session.mjs undoKey`, `undoEnabled` |
| How `#undo N` / `#redo N` are recognized | `undo.mjs extendedCommandText`, `historyCommand` |
| Cancelled `#` prompt | `undo.mjs _moveEnded` (`cancelling`) |
| Branching and the undo conduct | `undo.mjs _key` (`UNDO_MARK`), `session.mjs raiseUndoConduct`, `_replay`, patch 001 |
| `historyLimit` | `session.mjs` constructor, `undo.mjs _newBoundary` (`oldest`) |
| How a boundary is restored | `session.mjs restoreBoundary`, `_parkAtCommand`; `snapshot.mjs nearest`, `restore` |
| What an undo point stores | `snapshot.mjs capture`, `_see`, `meta` |
| Dirty-page tracking | `js/cptr.js __watch`, `__mark`, `__dirty`; `snapshot.mjs capture` |
| Replay fallback | `session.mjs restoreBoundary` (`from < 0` branch) |
| Livesnap record assembly | `livesnap/export.mjs exportGame` |
| Inactive levels in an export | `livesnap/export.mjs addInactiveLevels`, `level.mjs withLevelLoaded`, `savedLedgers` |
| Import order | `livesnap/import.mjs restoreRecord` |
| Import refusal | `livesnap/import.mjs importConfig`, `modules.mjs restoreModuleRecords` |
| RNG state in a record | `livesnap/global-core.mjs rngContexts`, `rngState`, `restoreRng` |
| Message `move` numbers | patch 002, `global-core.mjs historyState` |
| Module records in a save | `livesnap/modules.mjs addModuleRecords`, `restoreModuleRecords` |
| Module listing and refusal | `ext/loader.mjs listModule`, `checkDefinition` |
| Which modules are enabled | `mods-option.mjs`, `ext/loader.mjs listModules`, `onePerBranch`, `ext/selector.mjs` |
| The C hook declarations | `include/extmod.h` in `nethack-c/js-patches/003-extensions.patch` |
| Listener order and stop rules | `ext/host.mjs EVENTS`, `dispatch` |
| Module object/monster types | `ext/content.mjs buildTypes` |
| Running async module code in the engine | `ext/bridge.mjs runModule`, `cjob`; `js/yield-rt.js` |
| Level building | `ext/des.mjs builderApi`, `ext/dungeon.mjs`, `host.mjs build` |
| Mirror Box slide | `ext/permute.mjs` |
| Module state under undo | `ext/host.mjs snapshot`, `restore` |
| `Extensions: Quendor 5` on `#version` | `host.mjs text` (`EXT_VERSION_LINE`) |
