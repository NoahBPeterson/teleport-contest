# Phase II extension host: implementation plan

Repo root: `/Users/noahpeterson/Documents/Projects/teleport-contest-research/original-contest-to-fork`. I made no edits.

**Line numbers.** I checked 7 anchors (cmd.c:467, hack.c:2843, do.c:1314, allmain.c:559, mon.c:2852, monmove.c:690, apply.c:4235). The C line numbers in API.md match `nethack-c/js-tree/src` exactly. The one exception is `insight.c` after line 2228, which `001-undo-conduct.patch` shifts by +7. So every spec citation `file.c:N` below is also a js-tree location.

## 0. Design decisions

1. **Run real C on real table rows.** Add Quendor's types as real rows in `objects[]`, `obj_descr[]`, `mons[]` and `artilist[]`, using spare capacity reserved by a small C patch. Level building calls the real transpiled `lspo_*` functions through a Lua-table marshaller.
   - The reference must have done the same. Spec details like "a type `like` a golem gets `golemhp()` 0", "a `like` "novel" type is not `SPE_NOVEL`" and "random box contents follow otyp" only fall out if C code sees the module otyp.
   - Re-implementing those rules in JS would never match RNG.
2. **The C side only declares and calls.** All `ext_*` functions are defined in JS and bound on `globalThis`, the way `getchar`/`fopen` are. The transpiler emits an undeclared extern as a bare global call (`tools/c2js/emit.mjs:5844`). Three entry points:
   - `int ext_hook(int ev, long a, long b, genericptr_t p, const char *s)`: may run module code. Seeded as blocking, so every site is `yield*`.
   - `long ext_ask(int q, long a, long b, genericptr_t p)`: a pure synchronous query. It never runs module code or yields.
   - `const char *ext_text(int q, long a)`: returns strings such as the "Extensions:" line, display names and notices.
   - Event/query codes are a C `enum`, so JS reads them as `NHC.EXT_*` (readable, no magic numbers).
3. **Bridge async callbacks with a yield protocol.** The engine may yield `{ nhYield: 'await', promise }`; `Y.trampoline` awaits it and resumes. Section 2.3 gives the detail.
4. **Keep host state per engine, import modules once per session.** Each fresh engine (launch, every undo `restoreBoundary` replay, import) creates a new `ExtensionHost` and re-runs `install(api)`. Replaying keys therefore reproduces module state, and undo needs nothing module-specific. Module namespaces are imported once per session and cached by file digest, so replays do not re-import and leak memory.
5. **No C state for the extension.** ES module bindings cannot be assigned from outside, so counters such as "number of object types incl. modules" come from `ext_ask(EXT_NOBJ)` instead of C globals. This avoids struct-layout churn, except `mvitals[]` (section 4).

## 1. What Quendor actually uses

Quendor makes 64 distinct operations and listens to 19 events. Counts are call sites across `phase2/extensions/quendor/**`.

### 1.1 Static declarations (`index.mjs`)

**`content.objects`** (`like` templates in brackets):
- `jeweled_egg` [large box]: `weight`, `cost`, `material:'gold'`, `invokable`, `holds:false`
- `folded_raft` [sack]: `material:'plastic'`
- `visitor_guide` and `leaflet` [novel]
- `trophy_case` and `mailbox` [large box]: `weight:5000`, `fixed:"…"`

**`content.monsters`**, using `level`/`speed`/`ac`/`magic_resistance`/`alignment`/`weight`/`nutrition`/`attacks` (types `claw`, `bite`, `weapon`) plus the fields listed:
- `grue` [gremlin]: `killer`, `color:'black'`
- `canary` [chickatrice]: `flying`, `breathless`, `no_corpse`, `diet:'none'`, `sound:'silent'`, `color:'orange'`, `resistances`, `attacks:[]`
- `dread_pirate` [rogue]: `color:'black'`
- `stone_guardian` [stone giant]: `no_corpse`, `diet`, 8 `resistances`, `attacks:[]`
- `company_mason` [gnome]

**`content.artifacts`**: `egg_artifact`, with `object`, `name`, `cost` and `identified:true`.

**`definition`**: `id`, `displayName`, `rulesName`, `conducts` (1: `xyzzy_used`), `nativeRole:'sokoban'`, `direction:'up'`, and 5 levels. The per-level fields used are `id`, `displayName`, `completionState`, `floatState` (quarry, flood-dam-3), `waterNames` (one with an `area`), `stashState` (white-house) and `reflectionState` (colossal-cave, white-house).

**`notices`**: 2 entries (`levels/notices.mjs`). There is no `levels` export, so Quendor replaces no native special level.

### 1.2 Events and their listeners (registration order matters)

| event | registered in |
|---|---|
| `cmd_before` | mirror.mjs:774, raft.mjs:242, quarry.mjs:308, reservoir.mjs:772 |
| `hero_step` | mirror:778, raft:243, quarry:309, reservoir:765, white_house:571, sliding_maze:313 |
| `hero_bump` | mirror:779, reservoir:768 |
| `hero_kick` | mirror:787, quarry:312 |
| `hero_climb` | quarry:313 |
| `end_turn` (12) | mirror:780-782, quarry:310, reservoir:769, sliding_maze:314, thief:1340, egg:431, white_house:573-576 |
| `level_leave` | mirror:783, thief:1338, egg:433, white_house:567 |
| `level_travel` | raft:244, quarry:311, reservoir:771, thief:1339, egg:432, white_house:570 |
| `object_used` | guide:86 (`read`), egg:429 (`apply`/`invoke`/`broken`), reservoir:770 (`apply`/`dip`), white_house:566 (`apply` of a mirror, `loot`) |
| `pick_lock` | egg:430 |
| `pickup` | thief:1341 |
| `monster_action` | thief:1335, egg:434, reservoir:767 |
| `monster_attack_hero` | thief:1337, reservoir:766 |
| `attack_monster` | thief:1336 |
| `hero_attack_monster` | mirror:786 |
| `monster_killed` | thief:1342, egg:435 |
| `monster_lifesave` | mirror:788, thief:1343 |
| `chat` | index.mjs:189 |
| `door_message` | white_house:572 |

`door_message` rewrites every door line about the east window (52,10): open, close, kick, lock and monster lines. So all ~40 door sites can affect Quendor screens, not just `#open`.

### 1.3 Operations (call-site count, then files)

**State and core**
- `state.get`/`set` (556): everywhere.
- `hero()` (127): egg_identity, raft, mirror, thief, reservoir, white_house, quarry, egg, sliding_maze. Fields read include `x`, `y`, `level`, `place`, `zone`, `amulet`, `dungeon`, `inventory`, `carries`.
- `pline` (124).
- `rn2` (≈60): includes builders in boards_1_3 and maze_logic.
- `moves` (27).
- `displayRn2` (5): mirror.
- `yn` (6): raft, mirror, reservoir, white_house.
- `passage` (2): guide.

**Map**
- `getmap` (23): map_read, raft, mirror, thief, reservoir, white_house, quarry.
- `setDescription` (21): raft, reservoir, white_house.
- `setStructure` (11): mirror, thief, reservoir, white_house, quarry.
- `reveal` (9): reservoir, quarry, sliding_maze.
- `canSee` (7) and `isLit` (6): mirror, thief, reservoir.
- `permuteRectangles` (3): mirror, sliding_maze.
- `reflect`/`unreflect` (5): mirror, white_house.
- `setTerrain` (2): reservoir.

**Objects**
- `objects_at` (18).
- `consume` (6): reservoir, quarry, egg.
- `createObject` (5): raft, quarry, egg.
- `setLock` (4): thief, quarry, egg.
- `moveObject` (4): mirror, white_house.
- `markPrize` (3): thief.
- `sendObject` (2): thief.

**Hero movement**
- `teleport` (11): with and without arguments.
- `transfer` (5): reservoir, white_house, egg, sliding_maze.
- `hurtle` (2): mirror.

**Monsters**
- `monsterAt` (16), `shove` (16), `step` (10), `monsters` (2).
- `monster.current` (19), `remove` (9), `create` (7), `transfer` (6), `take` (3), `inventory` (3), `anger` (3), `stow` (2), `flee` (2), `name` (1). Mostly thief, egg, white_house.

**Builders** (almost all through `levels/host.mjs`, plus `level_init` in boards_1_3/sliding_maze and a runtime `des.trap` at quarry.mjs:294)
- `des.level_init`, `level_flags`, `map`, `region` (both forms), `selection.area`, `non_diggable`, `non_passwall`, `stair`, `ladder`, `levregion` (`type:'branch'`), `door`, `terrain`, `trap` (`x,y` and `coord`, `seen`), `feature`, `object`, `monster`, `engraving`, `map_description`, `teleport_region` (with `exclude`, `dir`), `exclusion` (`type:'monster-generation'`).
- `object` spec keys: `id` (native and module), `class`, `buc`, `montype`, `locked`, `trapped`, `name`, and `contents` as an async callback or an array.
- `monster` spec keys: `id`, `peaceful`, `asleep`, `group:false`, and `inventory` as an async callback or an array.

**Not used by Quendor** (do last or stub with a clear "not supported" error):
- added unconnected branches, `levels` replacement builders, `replaces` other than sokoban;
- `des.altar`/`gold`/`room`/`mazewalk` and other des ops (they come free through the marshaller anyway);
- several `attack_monster`/`hero_attack_monster` magic sites: implement melee and projectile first.

## 2. Architecture

### 2.1 New hand-written files under `js/phase2/ext/` (inside the `js/phase2` source root)

| file | role | est. lines |
|---|---|---|
| `loader.mjs` | Validates `config.jsModules` and `module.json`; builds the import graph as data: URLs; resolves the enabled set (`mods`, `defaultEnabled`, `replaces` conflicts); validates definition, content and notices | 220 |
| `host.mjs` | `ExtensionHost` per engine: modules, listener lists, per-module state maps, `dispatch(event, payload)` with the four stop rules, and the `api` object factory. Binds `globalThis.ext_hook`, `ext_ask` and `ext_text` | 260 |
| `bridge.mjs` | Promise/generator bridge (`runModule`, `cjob`), about 60 lines plus comments | 70 |
| `c.mjs` | Typed C readers and writers through `graph.load()`, `FLD`, `cptr`: levl cell, obj/monst views (`ObjectView`/`MonsterView`), hero record, `m_at`, `cansee`, object chains | 250 |
| `content.mjs` | Builds the objects, monsters and artifact rows, the `like`/name lookups and validation | 260 |
| `des.mjs` | `api.des.*` / `api.selection.area` by marshalling specs into a host-owned `lua_State` and calling `lspo_*`; translates module ids; handles `contents`/`inventory` callbacks | 220 |
| `dungeon.mjs` | `dungeon.lua` Sokoban rewrite; level-id/place mapping; sokoend fix | 90 |
| `selector.mjs` | Selector page and screen save/restore | 110 |
| `ops-map.mjs` | `map.*` including `permuteRectangles` (about 250 of these lines), plus map descriptions and reflections | 520 |
| `ops-world.mjs` | `pline`/`yn`/`passage`, `teleport`/`transfer`/`hurtle`, `createObject`/`consume`/`setLock`/`moveObject`/`sendObject`/`markPrize`, `objects_at`, `monsters` | 420 |
| `ops-monster.mjs` | `api.monster.*`, `step`, `shove`, `monsterAt` | 260 |
| `livesnap/modules.mjs` | `modules.v1` and `map-descriptions.v1` export, and module restore on import | 150 |

That is about 2,800 lines in total, roughly 80–90 KB after comments are stripped. Comments are free, so use them generously for the readability judge. Point each piece at its API.md section.

Changes to existing files:
- **`js/yield-rt.js`**: in `trampoline`, add `if (r.value?.nhYield === 'await') { send = await r.value.promise; continue; }`, and allow the same in `ResidentEngine._runTo` if that path is used. About 6 lines.
- **`js/boot/harness-y.mjs`**:
  - `opts.ext` (the host factory), bound on `g`. When no host exists, bind inert defaults: `g.ext_hook = function*(){return 0}`, `g.ext_ask = () => 0`, `g.ext_text = () => null`.
  - `setBootFile(path, bytes)` on the bootFiles layer (`realRead` checks overlay → bootFiles → vendored), so `dungeon.lua` can be replaced.
  - About 20 lines.
- **`session.mjs`**: pass `config.jsModules`, `this.mods` and the session's module cache into the engine; expose the host to export. About 25 lines.
- **`phase2-adapter.mjs`**: no change until import is implemented.

`js/lua-js/bridge.mjs` is not in the shipped `sources` and targets the sync build. Use it as the worked reference for Lua marshalling (`lua_createtable`/`lua_setfield`/`lua_pushcclosure`), but write a compact copy against `../../generated-y/lapi.js`.

### 2.2 The C patch (`nethack-c/js-patches/002-extensions.patch`, optionally split by topic)

1. **New header** `include/extmod.h`, included from `hack.h`. It declares the three externs, `enum ext_event { EXT_LOAD, EXT_SELECTOR, EXT_DUNGEON_READY, EXT_BUILD, EXT_CMD_BEFORE, EXT_HERO_STEP, … }`, `enum ext_query { EXT_NOBJ, EXT_NMONS, EXT_IS_BOX, EXT_FIXED, EXT_FLOAT_AT, … }`, and the spares `EXT_MAX_OBJ 32`, `EXT_MAX_PM 32`, `EXT_MAX_ARTI 8`.
2. **Table capacity** (generated churn is mostly a few `cptr.alloc(N * …)` constants):
   - `objects.c`: `objects[NUM_OBJECTS+1+EXT_MAX_OBJ]` and `obj_descr[…]`. The `memcpy` must use `sizeof obj_init` / `sizeof obj_descr_init`; otherwise it over-reads in JS.
   - `objclass.h:187-188` externs: matching sizes.
   - `monst.c:70-75` (`mons`) and `permonst.h:82`: the same, with the memcpy using `sizeof mons_init`. `makemon.c:1844` calls `monst_globals_init()` again; with the memcpy limited to the init size, module rows survive.
   - `artifact.c`: drop `static` from `artilist` (`artilist.h:49`), `artiexist` (artifact.c:70) and `artidisco` (:73), so they become exports for JS, and add `+EXT_MAX_ARTI`. Artifact loops use a terminator (`a->otyp`), so a module artifact written into the terminator slot, with a zero row after it, is visited by `nartifact_exist`, `artifact_name`, etc., as the spec wants.
   - `decl.h:1178`: `mvitals[NUMMONS+EXT_MAX_PM]`. This is the only struct-layout change. It shifts later `instance_globals_saved_m` offsets in `nhfield.js`, which is acceptable; c-state/livesnap use `FLD` names. Needed because `mvitals[mndx]` with `mndx ≥ NUMMONS` would otherwise write into neighbouring `svm` fields. `disco[NUM_OBJECTS]` needs no change, since module types are `oc_name_known` and never discovered.
3. **Name-search limits** (`i < NUM_OBJECTS` → `i < ext_ask(EXT_NOBJ,…)`; `NUMMONS` the same way):
   - `sp_lev.c` `find_objtype`, around 3488+40;
   - `mondata.c` `name_to_mon`, through `find_montype`;
   - `objnam.c` `rnd_otyp_by_namedesc` (3504/3523, keeping `validobjs[]` big enough) and `safe_typename` (317).
   - Random generation, shuffles and genocide loops stay at `NUM_OBJECTS`/`NUMMONS`/`SPECIAL_PM`, so module types are never random. Base behaviour is unchanged when `ext_ask` returns the native counts.
4. **Glyph mapping**: module types draw with their `like` glyph.
   - `display.h:197` `what_mon`: `… : ((mon) < NUMMONS ? (mon) : (int) ext_ask(EXT_LIKE_PM, mon, 0, 0))`. 12 expansions.
   - `display.h:943` `normal_obj_to_glyph` and `:638` `objnum_to_glyph`: the same with `EXT_LIKE_OBJ`.
5. **Box macros** in `obj.h:337-338`: `Is_box`/`Is_container` gain `|| ((o)->otyp >= NUM_OBJECTS && ext_ask(EXT_IS_BOX, (o)->otyp, 0, 0))`. There are about 65 expansions, roughly 3 KB of churn; it is required because `#loot` of the trophy case and the egg are boxes.
6. **Hook sites** (section 5) and **semantic query sites** (section 4.3).

**Yieldify seed.** In `tools/c2js/callgraph.mjs`, add `{ id: 'GLOBAL#ext_hook', why: 'extension callbacks may print/prompt' }` to `BLOCKING_SEEDS`. Then:
1. Run `node tools/c2js/color-census.mjs` before and after.
2. Require that the coloured set grows by zero, or near zero, functions. Almost every hook host is already a generator: I checked `newsym`, `docrt`, `teleds`, `makemon`, `lspo_*`, `mksobj` and `pooleffects`, and `domove`/`dochug`/`vpline` print, so they are coloured too. `map_glyphinfo`, `set_wall_state` and `set_malign` are sync; they get only `ext_ask`.
3. Treat any newly coloured function as a red flag. It means churn, so move that site to `ext_ask`.

Regenerate following the procedure in `tools/phase2/js-tree.mjs` (re-dump ASTs, build, yieldify). Then run the whole Base corpus to prove Base parity is unchanged.

### 2.3 The async bridge (`bridge.mjs`)

```js
// One frame per active ext_hook (frames nest: a job may itself reach another hook).
export function* runModule(start) {                    // used inside g.ext_hook
  const f = { jobs: [], done: false, wake: null };
  frames.push(f);
  const p = Promise.resolve().then(start).then(v => { f.done = true; f.value = v; f.wake?.(); },
                                               e => { f.done = true; f.error = e; f.wake?.(); });
  try {
    for (;;) {
      const job = f.jobs.shift();
      if (job) { try { job.resolve(yield* job.run()); } catch (e) { job.reject(e); } continue; }
      if (f.done) { if (f.error) throw f.error; return f.value; }
      yield { nhYield: 'await', promise: new Promise(r => { f.wake = r; }) };
    }
  } finally { frames.pop(); }
}
// Every Promise-returning api op: queue a C generator to run on the engine's stack.
export const cjob = (run) => new Promise((resolve, reject) => {
  const f = frames.at(-1); f.jobs.push({ run, resolve, reject }); f.wake?.(); });
```

- Synchronous api ops (`state`, `hero`, `getmap`, `isLit`, `monsterAt`, `objects_at`, `rn2`, `moves`) run immediately. The engine is suspended at a well-defined point inside `ext_hook`, so reading or writing C memory is safe then.
- A C function needed synchronously but transpiled as a generator is run with `Y.drive(fn)` (yield-rt.js), which throws if it ever parks.
- `await api.pline(t)` becomes `cjob(() => pline(lit('%s'), lit(t)))`. If `pline` shows `--More--`, its `KEY_REQUEST` propagates through `runModule` to the session as usual, so the observation says `phase: 'prompt'`.
- Fast path: `g.ext_hook` checks `host.listeners[event].length === 0` and returns the native default without creating a frame. Base games never enter the bridge.

## 3. Module loading and selection

### Startup order
1. `GameSession` constructor: `takeModsOption` (already exists).
2. **Listing.** Parse each `files['module.json']` and validate it exactly per API.md 58-117:
   - exact field set and ranges;
   - `id`/`entry` equal the record's; file paths match `/^[A-Za-z0-9._\/-]+\.mjs$/` with no `..`;
   - `replaces` is one of the 8 names, but only `sokoban` is supported; any other value refuses the module and names the branch.
   - A failure refuses before character creation: `createSession` throws with the module and rule named. No JS is imported here.
3. **Enabled set** (deterministic, before any RNG):
   - Start from `mods ?? defaultEnabled`. An unknown id is a config error (`mods: no extension named 'foo'`; phase 6 shows it with the option errors), skipped silently at first.
   - Among modules that replace the same branch, the first listed wins.
   - The selection is stored in the host and changed only by the selector.
4. **Selector `?`.**
   - `role.c` loop, around 2259-2270: `if (pick4u == '?' && ext_hook(EXT_SELECTOR, 0, 0, 0, 0)) continue;` placed before the validation test. When modules are configured, `'?'` must not fall through. When none are, JS returns 0 and native behaviour is untouched.
   - `wintty.c` `tty_askname`, around line 682 (the `tty_nhgetch` loop): `if (c == '?' && !ct && ext_hook(EXT_SELECTOR, …)) continue;`. This must not count against `tryct`; a `continue` of the inner while loop does that.
   - JS (`selector.mjs`), each step:
     1. Snapshot `nomux_buf` (termcap.c:731, a C `nomux_cell[24][80]` exported from `termcap.js`) and the tty cursor/top-line state.
     2. `term_clear_screen()`.
     3. Create an `NHW_MENU` (`PICK_ANY`): two header rows (`"Selected extensions are enabled for this game."`, `""`), then each module with accelerator `'a'+i`, preselected when enabled, text `name`, and a description line `"    "+description` when it is non-empty.
     4. `select_menu` with the prompt `"Enable which game extensions?"`.
     5. On accept, apply the "newly toggled-on wins" branch rule.
     6. Restore the byte snapshot of `nomux_buf` and the cursor exactly.
   - Reference: screen 12 of `phase2/example/session.json` is the selector. The screen after `\n` (screen 13) shows the restored prompt with cursor (0,61). Compare against both.
5. **Import** at `EXT_LOAD`, a hook added at the top of `newgame()` (allmain.c ~795). That is after `player_selection()` (unixmain.c:290/316) and before `init_objects()`/`init_dungeons()`.
   - For each enabled module in `config.jsModules` order:
     1. Build data: URLs bottom-up. Rewrite each static `from './x.mjs'` and dynamic `import('./x')` specifier to the dependency's `data:text/javascript;base64,…` URL. Detect cycles and refuse; Quendor's graph is a DAG.
     2. `await import(entryUrl)`, cached per session by a digest of the files.
     3. Register `content` (validate now), then `definition` (validate the field sets in API.md 848-857), then `levels`, then `install(api)` (synchronous; set `__host_enabled: true` in its state first), then `notices`.
   - After all modules are installed, build the types (section 4). Then, if a `definition` exists, rewrite `dungeon.lua` (section 6.1).
   - None of this draws RNG. Restore-by-import runs the same path, then replaces state.
6. **`#version`.** In `version.c` `doextversion`, after the banner `putstr` lines: `if ((t = ext_text(EXT_VERSION_LINE, 0)) != 0) putstr(win, 0, t);`. JS returns `"Extensions: " + enabled.map(m => `${m.name} ${m.version}`).join(', ')`, or null when none are enabled. Reference screen 26 shows it below the wrapped banner.
7. **Later polish:**
   - notices in the `?` help menu (`pager.c:2858`, between the license and support entries, using `ext_text(EXT_NOTICE_TITLE, i)` and a display path like `dispfile_license`);
   - the `mods` reported value in `#saveoptions` and option queries;
   - `mods` error text in the option-error report.

## 4. Content registration

### 4.1 Building rows (`content.mjs`, after every `install`)
- **Indexes.** Module objects go at `NUM_OBJECTS(481)+k` across all enabled modules in order; monsters at `NUMMONS(383)+k`; artifacts at `NROFARTIFACTS+1+k`, with a zero terminator row after the last one.

**Object row.** Copy the `like` row's bytes (`cptr.memcpy` of `sizeof_objclass`), then override:
- `oc_name_idx = oc_descr_idx = own index`. Write `obj_descr[idx].oc_name` as a pointer to `cptr.lit(name)` and `oc_descr = NULL`.
- `oc_uname = NULL`, `oc_name_known = 1`, `oc_encountered = 1`, `oc_prob = 0`, `oc_unique = 0`.
- `oc_weight`, `oc_cost`, `oc_material` (from the `materialnm` index). A wand-like type gets `oc_dir = NODIR`.
- `like` resolution is by exact `OBJ_NAME`, with `"novel"` meaning `SPE_NOVEL`. Refuse unique monsters, spellbooks (except the novel), coins, iron ball, chain and venom, as API.md 720-722 lists.

**Monster row.** Copy the `like` row, then override:
- `pmnames[*] = name`, `pmidx = own index`;
- level/move/AC/MR/alignment/cwt/cnutrit;
- `geno = (proto.geno & ~G_GENO) | G_NOGEN`, with `G_NOCORPSE` set or cleared by `no_corpse`;
- `mattk[6]` from `attacks` (padded with `AT_NONE`);
- `mresists`;
- `mflags1` edits for `flying`, `breathless` and `diet`;
- `msound`, and `mcolor` (`use_darkgray` for black is handled at draw time);
- `difficulty = mstrength(row)`, by calling exported `mstrength` from `mondata.js`. Check the spec's expected values: grue 10, canary 7, stranger 18, Guardian 50, mason 12.
- Initialize `svm.mvitals[idx].mvflags = geno & G_NOCORPSE`.

**Artifact row.** `otyp`, `name`, `spfx = SPFX_NOGEN|SPFX_RESTR`, `alignment = A_NONE`, role/race `NON_PM`, `cost`.

**JS side tables.** Keep `likeOtyp[]`, `likePm[]`, `isBox[]`, `holds[]`, `fixed[]`, `killer[]`, `invokable[]`, `ownerModule[]` and `idByIndex[]` in JS, answered through `ext_ask`.

The C2JS_RESET realm reset restores generated buffers between games, which clears module rows. The host rebuilds them on each load.

### 4.2 What iterates these tables (must stay Base-identical)
These loops are left at the native bounds, so module types never enter random choice:
- `o_init.c` shuffles and `bases[]` (loops to `NUM_OBJECTS`);
- `mkobj` random selection by `oc_prob` (0 anyway);
- `makemon.c` `rndmonst`/`mongen_order` (to `SPECIAL_PM`/`NUMMONS`);
- genocide and `insight.c` vitals lists (`NUMMONS`);
- `artifact.c` `mk_artifact` (skips `SPFX_NOGEN`).

Only the name searches in 2.2.3 are extended.

With no module enabled, `ext_ask(EXT_NOBJ)` returns 481. All changes are then dead, apart from the larger zeroed buffers and the shifted `svm` offsets. Prove it with the Base corpus plus `tools/phase2/c-vs-js.mjs`.

### 4.3 Semantic query sites (synchronous `ext_ask`; one or two lines of C each)

**Fixtures and box rules**
- `fixed`:
  - `pickup.c` `lift_object`, at the Sokoban-boulder refusal: print the line and return -1.
  - `mon.c` `can_carry`, after `notake`: return 0.
  - `mon.c` `meatobj`: skip it, like the Sokoban prizes.
  - `pickup.c` `autopick_testobj`, after the `in_use` test: return no.
- `holds:false`:
  - `pickup.c` `in_container`, at "can't fit";
  - `tipcontainer_gettarget`;
  - `objnam.c` `doname`, at the `cknown` "empty " prefix.
- Module box `#apply` with no handler: in `apply.c`, use `use_container(obj, TRUE)` rather than "Sorry, I don't know how to use that."

**Naming and identification**
- `objnam.c:882` `xname` and `read.c:565`: a novel-like type uses novel naming.
- `do_name.c:372` `oname` and `objnam.c:333` `obj_is_pname`: `identified` artifacts.
- `lock.c` `forcelock`: `destroyit = FALSE` for a module-artifact box.
- `end.c` `done_in_by`: `killer`.

**Map and display**
- `bones.c` `can_make_bones`: no bones on a level holding a module type.
- floatState support square:
  - `hack.c` `pooleffects`;
  - `domove`, at the swim check around hack.c:2851;
  - `dothrow.c` `hurtle_step`.
  - JS answers from `api.state.get(level.floatState)` on the current level.
- `display.c` `map_glyphinfo`, one synchronous call: map-description override (only when the glyph equals `back_to_glyph(x,y)`, or darkroom over room), module monster `mcolor`, and the reflection overlay (also needed in the repaint path; see 7.2).
- `pager.c` `lookat`, for farlook descriptions, and `pager.c` `waterbody_name`, for `waterNames`.

## 5. Hook sites

Return convention: `ext_hook` returns 0 for "native continues", or an event-specific code.

| event | C site (js-tree = spec lines) | patch shape | priority |
|---|---|---|---|
| `cmd_before` | `cmd.c` `can_do_extcmd`, right after the `NHCB_CMD_BEFORE` block (467-477), before 479 | `switch (ext_hook(EXT_CMD_BEFORE,0,0,0,extcmd->ef_txt)) { case 1: return FALSE; /*veto*/ case 2: … "handled" }`. "handled" must skip the command function and return `ECMD_TIME`, and on the `#` path record `ext_tlist`. That needs a flag read by `rhack()` (cmd.c:3705) and `doextcmd()` (cmd.c:505); simplest is a static `ext_handled` set here and checked at both call sites. | P3 |
| `hero_step` | `hack.c` `domove_core`, after the `test_move` success at 2843, before 2851, skipped for displacer swap | `if (ext_hook(EXT_HERO_STEP,x,y,0,0)) { svc.context.move = 0; nomul(0); return; }` (veto). If the hero moved (`u.ux != from`), return without arrival. JS compares from/to. | P3 |
| `hero_bump` | `hack.c:2843`, inside the refused branch, before the `door_opened` test | `(void) ext_hook(EXT_HERO_BUMP,x,y,0,0);` | P3 |
| `hero_kick` | `dokick.c:1393`, after `maploc = &levl[x][y]` | `if (ext_hook(EXT_HERO_KICK,x,y,0,0)) return ECMD_TIME;` | P3 |
| `hero_climb` | `do.c:1313`, before `You_cant("go up here.")` | `if (ext_hook(EXT_HERO_CLIMB,…)) return ECMD_TIME;` | P4 |
| `monster_lifesave` | `mon.c` `lifesaved_monster`, the `lifesave == NULL` path (2857) | `else if (ext_hook(EXT_LIFESAVE,0,0,mtmp,0)) { mcanmove=1; mfrozen=0; mhpmax=max(…,10); mhp=mhpmax; }`. The caller must treat it as revived: mirror the amulet path's `return` value or flag so `mondead` stops. Check the `mondead` (3105) and `monstone` (3316) control flow. | P3 |
| `end_turn` | `allmain.c:559`, after the Lua `NHCB_END_TURN` block | `(void) ext_hook(EXT_END_TURN, svc.context.move, 0,0,0);`. JS runs listeners, then calls `flush_screen(1)` if any listener exists. | P3 |
| `level_leave` | `do.c` `goto_level`, after the `NHCB_LVL_LEAVE` callbacks (1604-1609) | hook, then JS clears reflection overlays | P3 |
| `level_travel` | `do.c:2014`, after `pickup(1)` when `!gameover` | `(void) ext_hook(EXT_LEVEL_TRAVEL, …)`. JS builds `from` (saved at `level_leave` / `goto_level` entry) and `to`. | P3 |
| transfer landing | `do.c` `deferred_goto`, after `goto_level`, before `dfr_post_msg` | `(void) ext_hook(EXT_TRANSFER_LANDING,…)`. JS applies the pending `at` (`u_on_newpos` or `enexto` fallback). | P4 |
| `object_used` `apply` | `apply.c:4235`, after `retouch_object`, before the wand test | 1 → `ECMD_TIME`; 2 (`used_up`) → `useup(obj)`, `ECMD_TIME` | P3 (mirror/egg) |
| `object_used` `invoke` | `artifact.c:2140`, top of `arti_invoke`, only for invokable module types | non-true → "Nothing happens.", turn spent | P4 |
| `object_used` `dip` | `potion.c:2285` | | P4 |
| `object_used` `read` | `read.c:609` (book, after the literate conduct); `read.c:2201` (scroll, after `exercise(A_WIS)`) | | P4 (guide) |
| `object_used` `loot` | `pickup.c:3240` (`use_container` return), `:4118`, `:3876` | observation only | P4 |
| `object_used` `broken` | `lock.c:172` (`breakchestlock`, after `lknown = 1`, non-destroying) | observation only | P4 |
| `pick_lock` | `lock.c:519` (box, before `ch`) and `lock.c:637` (door) | `if (ext_hook(EXT_PICK_LOCK,x,y,tool,box?"box":"door") ) return PICKLOCK_DID_NOTHING;`. The box object goes in the payload: pass the box pointer as `p`, the tool through a second call or an `ext_ask` stash. Not on resume. | P4 |
| `pickup` | `pickup.c:1890`, after `pickup_prinv` | quantity = the count picked | P4 |
| `monster_action` | `monmove.c:690` (top of `dochug`) and `monmove.c:214` (after `dochug` returns in `dochugw`) | before: `if (mod_pm(mtmp) && ext_hook(EXT_MON_ACTION,0,0,mtmp,0)) return 0;`. After: `if (!DEADMONSTER && !mon_offmap) ext_hook(…,1,…)`. Gate on `data->pmidx >= NUMMONS` in C to keep fast paths. | P4 |
| `monster_attack_hero` | `mhitu.c` `mattacku`, after the skips at 786-791, before `switch (mattk->aatyp)` at 793 | `if (module && ext_hook(EXT_MON_ATTACK_HERO,i+1,0,mtmp,0)) continue;`. If the listener killed the monster, return 1. | P4 |
| `monster_killed` | `mon.c:3740` (end of `xkilled`, "hero"); `mon.c:3428` (end of `monkilled`, "other") | observation only | P4 |
| `chat` | `sounds.c:1410`, before `return domonnoise(mtmp)` | `if (ext_hook(EXT_CHAT,0,0,mtmp,0)) return ECMD_TIME;` | P4 (needed early, since every module monster chats) |
| `attack_monster` + `hero_attack_monster` | melee `uhitm.c:515`; projectile `uhitm.c:826` (`hmon` top, thrown/kicked); `do.c:223`; `dothrow.c:2257`, `:2322`; `mthrowu.c:340`; `zap.c:160` (`bhitm`); `zap.c:4915-4918` (`buzzmonst`); `muse.c:1597`; `explode.c:497`; `read.c:1045`, `:1467`; `spell.c:1044` | One helper per site: `if (ext_hook(EXT_ATTACK, kind_code, 0, mon, magicname)) <refusal path>`. JS asks `attack_monster` (module-owned only), then `hero_attack_monster` where the spec says so. Each refusal path differs per API.md 1310: melee returns TRUE, projectile skips damage only, `bhitm` returns 0, a ray passes through. | melee/projectile P3; magic P6 |
| `door_message` | lock.c 81-141, 590-615, 857-925, 1021-1052, 1129-1265; `dokick.c:936-988`; `dig.c:524`, `:536`, `:1677`; `zap.c:3779`, `:5451-5522`; `monmove.c:58`, `:60`, `:1553`, `:1567`, `:1585`, `:1609`; `b_trapped` | See below | open/close/kick/monster P4; rest P6 |
| `EXT_BUILD` | `nhlua.c` `load_lua` (2556): `if (!(ext_ask(EXT_IS_LEVEL,0,0,(genericptr_t)name) ? ext_hook(EXT_BUILD,0,0,0,name) : nhl_loadlua(L,name)))` | After `nhl_init` (its two align `rn2` draws) and before `nhl_done`. Builder errors return FALSE (`give_up`). | P2 |
| `EXT_LOAD`, `EXT_DUNGEON_READY`, `EXT_SELECTOR` | `allmain.c` `newgame()` top; after `init_dungeons()` (allmain.c ~809); `role.c` / `wintty.c` (section 3) | | P1 |

**Door messages.** Add a macro in `extmod.h`:

```c
#define DOORMSG(x,y,act,cmd,stmt) do { ext_ask(EXT_DOOR_CTX,(x)*256+(y),0,(genericptr_t)(act "/" cmd)); stmt; ext_ask(EXT_DOOR_CTX,-1,0,0); } while (0)
```

Wrap each native print with it. Then add one hook in `pline.c` `vpline`, right after the message text is formatted and before history/MSGTYPE: when a door context is pending, `ext_hook(EXT_DOOR_MESSAGE, 0,0, buf, 0)` may overwrite `buf`, and the context is consumed. Advantages:
- `You()`, `You_hear()`, `pline_The` and `Norep` all funnel into `vpline`, so `message` is exactly the printed line, blind/deaf variants included.
- A line NetHack suppresses never reaches `vpline`, so it never reaches the hook.
- Each site changes by one line.

## 6. Sokoban replacement and level building

### 6.1 Dungeon setup (no C change for the layout itself)
- At `EXT_LOAD`, with `definition.nativeRole === 'sokoban'`:
  1. Read vendored `dungeon.lua` (`js/data-nethackdir`).
  2. Replace the top-level `{ name = "Sokoban", … }` dungeon block (dungeon.lua 218-246) using a brace-matched slice, not a regex over nested braces.
  3. Write the API.md 1014-1027 form: `base = n`, `alignment = "neutral"`, `flags = { "mazelike" }`, `entry = -1`, and levels in entry-first order with `base = n - i`.
  4. Leave the Dungeons-of-Doom branch entry (lines 20-25) untouched.
  5. Serve the result through `setBootFile(HACKDIR + '/dungeon.lua')`.
- NetHack's own `init_dungeons()` then draws exactly API.md 1042-1052: one extra `rn2(100)` and one extra `rn2(1)` for 5 levels.
- **Check:** in the example, call 234 must read `rn2(4)=0` with nine `rn2(1)`s before it. This is the first RNG checkpoint.
- **`EXT_DUNGEON_READY`**, a synchronous hook after `init_dungeons()`:
  - Set `sokoend_level` to the top level's `d_level`. `dungeon.c:751` maps only `"soko1"`, so `fixup_level_locations` will not find it otherwise.
  - Rename `dungeons[sokoban_dnum].dname` to `definition.displayName`. That covers most "Branch name in game text" sites with no C change (^X, death line, topten, overview branch line). `sokoban_dnum` is cached at dungeon.c:1200 before the rename, and no later code looks Sokoban up by name.
  - Livesnap export must still write `"Sokoban"` (FIELDS 4.1.1).
  - `api.hero().dungeon` for the branch: decide whether it reports the native or the display name. Quendor only compares `'Gehennom'` (egg.mjs:148), so it is low risk.
- **Level-id mapping**: `definition.levels[i]` ↔ dungeon level `n − i` of `sokoban_dnum`. `hero().level` is this id, or null off-branch. `place` is `dungeon:<dnum>:<dlevel>`.

### 6.2 First visit
- `makemaz` finds `proto = id` without an `rnd(2)` variant, because `nlevels` is unset. Then `load_special` → `load_lua` → `EXT_BUILD`.
- The JS builder runs under `runModule` with the builder api (`des`, `selection`, `rn2`, state, read-only hero/monsterAt/moves).
- `load_special` post-processing (`wallification`, `flip_level_rnd` (noflip), `fixup_special` with `place_lregion` rn1 pairs, `mineralize` kelp draws) is native and needs nothing.

### 6.3 `des.mjs`
- Create one host-owned `lua_State` per engine (`luaL_newstate` plus `l_register_des`/`l_selection_register`, as `js/lua-js/bridge.mjs` does), and never `nhl_init`, which draws RNG.
- For `api.des.X(spec)`:
  1. Push the spec as a Lua table with key order preserved. Module ids `ns:x` become the type's `oc_name` or `mname`, found through the extended name loops. Pass any 3-argument positional forms as positional args.
  2. Run `yield* lspo_X(L)` as a job.
  3. Catch `Longjmp` from `nhl_error` and rethrow as a `TypeError` naming the op.
  4. For `object`/`monster`, return the view of the created object/monster: the head of `fobj` or `fmon` (or of the container / monster inventory) right after the call.
- `contents`/`inventory` async callbacks: push a JS generator closure with `lua_pushcclosure`. Lua calls it through `precallC` (the `Y.icall` path), and it runs `yield* runModule(() => spec.contents(view))`. Nested coordinate-less `api.des.object` calls then go into the container or monster as in Lua.
- **Runtime `api.des.trap`** (quarry.mjs:294, outside build):
  1. `create_des_coder()`, then set origin (0,0) and size (COLNO, ROWNO).
  2. Save and restore the `level.flags` that `sp_level_coder_init` resets (`is_maze_lev`, `temperature`, `rndmongen`, `deathdrops`).
  3. Call `lspo_trap`, `newsym(x, y)`, free the coder and set `gc.coder = NULL`.
- `api.selection.area` uses `l_selection_fillrect` through the selection metatable. Simplest: call the registered `selection.area` C function and keep the userdata on the Lua stack/registry (`luaL_ref`) as the opaque handle.
- `api.des.map_description` stores into the host's per-level description map, keyed by ledger number and absolute x,y after adding the origin `gx.xstart`/`gy.ystart`.

## 7. Runtime operations

### 7.1 Operation notes
- Implement each op from its API.md paragraph. All the C callees I checked are exported, and all are generators except `set_wall_state`, `set_malign` and `map_glyphinfo`: `teleds`, `rloc_to`, `hurtle`, `mksobj`, `hold_another_object`, `useup(f)`, `obj_extract_self`, `place_object`, `newsym`, `makemon`, `tamedog`, `mongone`, `relobj`, `mpickobj`, `add_to_container`, `monflee`, `migrate_to_level`, `schedule_goto`, `enexto`, `place_lregion`, `u_on_rndspot`/`u_on_newpos`, `map_background`, `map_trap`, `liquid_flow`, `fix_wall_spines`, `vision_reset`, `docrt`, `recalc_block_point`, `set_levltyp`, `goodpos`, `oname`, `fully_identify_obj`, `discover_artifact`, `flush_screen`, `show_glyph`, `back_to_glyph`, `pooleffects`, `minliquid`, `add_to_migration`, `ship_object`, `yn_function`, `xname`, `doname`, `dochugw`.
- `obstructed` (lock.c) is static. Reimplement its two tests in JS or un-static it.
- `cansee`, `m_at` and `what_mon` are macros. Reimplement them in `c.mjs` from `viz_array` / `level.monsters`.
- `api.teleport()` with no arguments must reproduce the `place_lregion` loop, including the oneshot behaviour, per API.md 1821-1839. Prefer calling C `place_lregion` with the `updest` region rather than re-coding it.
- **`permuteRectangles`** (API.md 1998-2061) is the largest single piece and is on the example's critical path (box moves 7 columns in frames of 1, 1, 3, 1, 1):
  1. Snapshot the images.
  2. Settle the message window per `wintty.c:1876-1883`.
  3. `vision_recalc(2)`.
  4. Paint the frames, each frame calling `delay_output()` so the harness emits a `KIND=anim` frame.
  5. Move the data: terrain, rooms (`roomno`/`rooms[]` bounds), doors, stairs (`stairway` list), traps incl. `teledest`/`launch`, objects, monsters, hero, engravings, map descriptions, exclusion zones, ice timers.
  6. Run `fix_wall_spines` and `set_wall_state`, then `vision_reset()`, then `docrt()`.
- `api.transfer`: `schedule_goto(&newlevel, UTOTYPE_NONE, NULL, msg || NULL)` and remember `{dnum, dlevel, at}` in the host, consumed at `EXT_TRANSFER_LANDING`. A second transfer pending in the same command returns false.
- `api.passage`: `NHW_MENU` window, line-wrapping exactly as API.md 1665-1673, `display_nhwindow(win, FALSE)`.

### 7.2 Display state
- Map descriptions live per level in the host and are used through `map_glyphinfo`. Reflections live in the host too: on `level_leave` they are cleared, and on load/import they are rebuilt from `api.state.get(level.reflectionState)`.
- A reflection must also be repainted on every flush. If `map_glyphinfo` is not reached on flush for unchanged cells, add an `ext_ask(EXT_REFLECT_PAINT)` call in `display.c` `flush_screen` that `show_glyph`s the active targets.

## 8. Module state, undo and Livesnap

- **`api.state`.** A `Map` per module in the host. `get` returns `structuredClone` (or `JSON.parse(JSON.stringify())`) of the value. `set` follows API.md 393-405:
  - JSON-clone, with `undefined` stored as `null`;
  - throw for cycles/BigInt (`TypeError`) and for a bare function/symbol (`SyntaxError`);
  - throw for `__proto__` keys, a `constructor` member holding an object with its own `prototype`, depth over 252 below the module root, or strings over 1,048,576 code points.
  - The host sets `__host_enabled: true` before `install`.
- **Undo** needs no new mechanism:
  - `restoreBoundary` builds a fresh engine and replays ops from launch (`session.mjs`). The fresh host re-runs selection (replayed keys), import (cached), `install` and every hook, so state, map descriptions and reflections are reproduced exactly.
  - Requirement: the host must keep no state outside the engine instance, apart from the import cache. The import cache must hold no game state; Quendor keeps no mutable module-scope state (index.mjs:3-5).
  - Cost: undo replay now runs module code. Measure undo latency on a long Quendor session. If it becomes the bottleneck, the existing perf work (snapshots) applies unchanged, as long as snapshots include `host.state`, descriptions, pending transfer and overlays.
- **Livesnap export** (`js/phase2/livesnap/`, in progress). Add `livesnap/modules.mjs`:
  - Global extension `ai.mazesofmenace.phase2.modules.v1`:
    - `modules: [{id, version, namespace}]`;
    - `moduleState`: `{__host_enabled: true, ...map}` per module;
    - `objectTypes`/`monsterTypes`: `[{key: 'mod:'+id, like: <base ruleset key>}]`;
    - `artifactTypes`: `[{key}]`.
  - Add the extension name to `manifest.requirements`.
  - Wherever an otyp/mndx/artifact index ≥ the native count is written, write `mod:<id>` instead: object `type`, monster `species`, `progress.artifacts`, object `artifact`.
  - `staticOverlays.objectDefinitions` entries per FIELDS 4.1.1.
  - `knowledge.objectTypeKnowledge` starts `{encountered: true, nameKnown: true}`.
  - The dungeon keeps the name `Sokoban` with `levelCount = n`. Special levels are listed in reverse order, ledgers computed from the layout (example: `ledgerStart` 67, so white-house is `level:68` and colossal-cave is `level:72`).
  - Per-level `ai.mazesofmenace.phase2.map-descriptions.v1`: `{descriptions: [...]}`, sorted row-major.
  - Reference: `phase2/example/quendor.livesnap.json` (`.game.parts.global.extensions[...]` and `parts['level:72'].extensions[...]`). `record.config.jsModules` lists only enabled modules, with full `files`.
- **Livesnap import.** Validate the modules against `config.jsModules` (order, bytes, id, version, namespace), then:
  1. Load modules (content, definition, `install`).
  2. Replace each state map wholesale with the saved entry.
  3. Check `schema_version` against `version`; on mismatch throw a `TypeError` naming the module and both versions.
  4. Rebuild map descriptions, reflection overlays and the content rows before the C state import.

## 9. Phased order

### P0. Plumbing (~300 JS lines, ~2 KB generated churn)
- Header, enum, `ext_*` bindings, yieldify seed, trampoline await, bridge, empty host.
- **Gate:** the Base corpus is byte-identical and the colour census shows no new coloured functions. Do this first; everything else depends on it.

### P1. First Quendor screens (~450 lines)
- Loader and data-URL import, enabled set, selector + screen restore, `EXT_LOAD`, dungeon.lua rewrite, `EXT_DUNGEON_READY`, `#version` line.
- **Gates:**
  - Example segment 2 matches through the opening story and `#version` (reference screens 12–27).
  - RNG matches through the opening map, in particular call 234 (`rn2(4)=0`).

### P2. Content and the first level (~700 lines, plus C table patches and the glyph and Is_box macros)
- `content.mjs`, `des.mjs`, `EXT_BUILD`, map-description drawing and farlook, module monster colours, `mvitals`.
- **Gates:**
  - `^V` level teleport (keys `\u0016 ? \n` in the example) builds colossal-cave with matching RNG (nhlib `rn2(3)`, `rn2(2)`, then the builder's `rn2(4)` and shuffle draws, `place_lregion` pairs, kelp) and matching screens: groove drawn with `S_corr`, levers `^`, Guardians as `H`.

### P3. Mirror Box gameplay (~900 lines)
- Hooks: `cmd_before`, `hero_step`, `hero_bump`, `hero_kick`, `end_turn` (+ `flush_screen`), `level_leave`/`level_travel`, `monster_lifesave`, `hero_attack_monster` melee/projectile, `chat`, `object_used` apply.
- Ops: `pline`, `yn`, `getmap`, `setStructure`, `canSee`, `isLit`, `objects_at`, `monsterAt`, `monster.current`, `shove`, `step`, `teleport`, `hurtle`, `moveObject`, `reflect`/`unreflect`, `displayRn2`, `permuteRectangles`.
- **Gate:** the whole of example segment 2, including the 5 lever animation frames, `^Z` undo and `#redo`.

### P4. Levels 2–5, thief and egg (~900 lines, ~4 KB churn)
- Ops: `setTerrain`, `reveal`, `setDescription`, `transfer` (+ landing hook), `createObject`, `consume`, `setLock`, `markPrize`, `sendObject`, `passage`, all `api.monster.*`.
- Hooks: `hero_climb`, `pick_lock`, `pickup`, `monster_action`, `monster_attack_hero`, `attack_monster` (melee/projectile), `monster_killed`, remaining `object_used` hows, `door_message` (vpline hook + open/close/kick/monster sites).
- Semantics: floatState, `fixed`/`holds`, novel naming, artifact identification, `killer`, `waterNames`.

### P5. Livesnap (~250 lines)
- Export, then import (needed for the 12.5 import points, and for example segment 3, which starts from `quendor.livesnap.json`).

### P6. Polish (~300 lines, ~3 KB churn)
- Remaining door and magic attack sites.
- Branch-name text the dname rename misses (`ACH_SOKO`/livelog strings, the passwall refusal "The Quendor walls resist", "completed 2nd Quendor level").
- `rulesName` and `conducts` in `insight.c` `show_conduct`; `#overview` completion; `stashState` in `do.c` `cant_go_back` / `end.c` `really_done`.
- Notices in help; wish/`^G` by name; `mods` error and reported value; `can_make_bones`.

### Size budget
Roughly 3,800 hand-written lines (about 90–110 KB after comment stripping) plus about 15–25 KB of generated churn. Delta Efficiency starts falling past 256 KB *total*, so keep the extension well under ~130 KB. Keep api ops thin by calling C, not re-implementing it.

## 10. Riskiest unknowns

1. **Display and farlook of module types.** The `like`-glyph mapping makes the remembered glyph decode, via `glyph_to_obj`, to the prototype otyp. `pager.c` `object_from_map` can then fail `sobj_at(proto)` and describe a fake "large box" rather than "trophy case". What the reference does is not in the spec; likely add `ext_ask` in `object_from_map` to match any module type whose `like` equals the glyph's otyp. Also check corpses of a module monster (grue has a corpse): `corpse_to_glyph` uses `corpsenm` ≥ NUMMONS, so map it through `what_mon` or `EXT_LIKE_PM`.
2. **`permuteRectangles` paint semantics** (landmarks, open-ground ordering, `--More--` settling): the example's 5 frames are the only oracle.
3. **Selector screen restore**, and whether `?` is echoed. Screens 12 and 13 decide this.
4. **`lspo_*` with a host-owned `lua_State`.** Check `nhl_error` longjmp handling, `contents`/`inventory` closures re-entering through `precallC` in the yieldable build, and `lspo_region`'s room creation (`irregular`).
5. **"handled" plumbing for `cmd_before`** (`ext_tlist` recording, `ECMD_TIME` without running the function) and **`monster_lifesave` revival control flow** inside `mondead`/`monstone`.
6. **`mvitals` growth shifts `svm` offsets.** Livesnap c-state and any hard-coded offsets must use `FLD`. Grep `js/phase2` for numeric offsets.
7. **Microtask determinism** in the bridge. A module calling several Promise ops without awaiting relies on job FIFO order; the queue handles it, but test it.
8. **Undo latency.** Undo now replays module code from launch for Quendor games.

## 11. Testing

- **`node tools/phase2/compare-example.mjs --segment 2 --show 5`** is the primary oracle (keys and reference screens/RNG for selector, `#version`, level teleport, lever pull with animation, undo/redo). It stops at the load segment. Extend it to run segment 3 via `importLivesnap` once P5 lands.
- **Base regression** after every C regeneration: the full `sessions/` corpus plus `tools/phase2/c-vs-js.mjs`, and `tools/phase2/undo-check.mjs`.
- **Getting a real C reference for level building (no module C reference exists):**
  1. Have `des.mjs` log every `des.*`/`rn2` call with its marshalled args.
  2. Emit that log as a `.lua` file per level.
  3. Build the C recorder (`nethack-c/build-recorder.sh`) with the rewritten `dungeon.lua` and those generated `.lua` files.
  4. Use stub objects/monsters for module ids, or test only native-id levels and parts.
  5. Record with `scripts/record-session.mjs`. This checks dungeon RNG, `lspo_*` semantics, `fixup_special`, mineralize and screens of fresh levels against real C. Module-type rows and hooks still cannot be checked this way.
- **Spec-derived unit checks** of each op's RNG contract against API.md:
  - `api.teleport()` draws only `rn1` pairs;
  - `step`, `moveObject`, `setLock`, `state` and `permute` draw 0;
  - `createObject` uses `mksobj(…, FALSE, FALSE)`;
  - `monster.create` returns null with 0 RNG when blocked;
  - `mstrength` values grue 10, canary 7, stranger 18, Guardian 50, mason 12.
- **Smoke playthroughs.** Script walks through each Quendor level, using the solution data in `levels/boards.mjs` and `halls.mjs`, asserting no exceptions, sane module state transitions (e.g. `mirror_complete`), and export→import→export idempotence (`tools/phase2/livesnap-diff.mjs`).
- **Livesnap shape check.** Compare an exported `modules.v1` against `phase2/example/quendor.livesnap.json` at the same boundary (boundary 77 in `checkpoints`) with `tools/phase2/livesnap-diff.mjs`.

### Critical files for implementation
- /Users/noahpeterson/Documents/Projects/teleport-contest-research/original-contest-to-fork/phase2/extensions/API.md
- /Users/noahpeterson/Documents/Projects/teleport-contest-research/original-contest-to-fork/js/boot/harness-y.mjs (globalThis `ext_*` binding, bootFiles `dungeon.lua` override, trampoline call)
- /Users/noahpeterson/Documents/Projects/teleport-contest-research/original-contest-to-fork/js/yield-rt.js (await-yield protocol) and /Users/noahpeterson/Documents/Projects/teleport-contest-research/original-contest-to-fork/tools/c2js/callgraph.mjs (`BLOCKING_SEEDS` for `ext_hook`)
- /Users/noahpeterson/Documents/Projects/teleport-contest-research/original-contest-to-fork/nethack-c/js-tree/src/sp_lev.c, src/nhlua.c (`load_lua` 2556), src/hack.c, src/cmd.c, src/allmain.c, src/objects.c, src/monst.c, src/artifact.c, include/display.h, include/obj.h, include/decl.h (sites for the new `nethack-c/js-patches/002-extensions.patch`)
- /Users/noahpeterson/Documents/Projects/teleport-contest-research/original-contest-to-fork/js/phase2/session.mjs (engine/host wiring, `restoreBoundary`) and /Users/noahpeterson/Documents/Projects/teleport-contest-research/original-contest-to-fork/js/lua-js/bridge.mjs (reference for Lua-table marshalling to `lspo_*`)