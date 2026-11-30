// entities.mjs — monsters (FIELDS.md 6), objects (7), the other level entities
// (9: traps, engravings, stairs, light sources, timers, long worms, regions,
// ...), the global entity collections and both documents' ordering records
// (8.4, 10.1, 10.2).
//
// Ownership (10.1, 10.4): the current level part holds the level's monster
// chain (fmon) and its floor and buried objects, each monster's inventory and
// every container's contents going with their holder. The global part holds
// what belongs to no level: the hero's inventory, migrating monsters and
// objects, followers in transit, shop-bill objects, every timer, and light
// sources whose target is global. A level part reads the live level (svl.level
// and the level-local chains); `ledger` names it.

import { currentLedger } from './level.mjs';
import { objectRecord, objectId, restoreObject } from './objects.mjs';
import { monsterRecord, monsterId, restoreMonster } from './monsters.mjs';

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['dungeon', 'cmd', 'drawing', 'worm', 'alloc'];

// C constants (obj.h, hack.h, global.h, timeout.c, engrave.h) not exported by nhconst.js.
const OBJ_FREE = 0, OBJ_FLOOR = 1, OBJ_CONTAINED = 2, OBJ_INVENT = 3, OBJ_MINVENT = 4, OBJ_MIGRATING = 5,
    OBJ_BURIED = 6, OBJ_ONBILL = 7;
const COLNO = 80, ROWNO = 21;
/** timeout_funcs[] order (timeout.c): func_index -> enum timer-action. */
const TIMER_ACTIONS = ['rot organic', 'rot corpse', 'revive monster', 'zombify monster', 'burn object',
    'hatch egg', 'transform figurine', 'shrink glob', 'melt ice'];
/** engr_type DUST..HEADSTONE (1..6, engrave.h) -> enum engraving type. */
const ENGRAVING_TYPES = ['dust', 'engraving', 'burn', 'mark', 'blood', 'headstone'];

// ---- chains and ownership ---------------------------------------------------

/** The list from `head` following the next pointer at offset 0 (nobj, nmon, ntrap, ...). */
const list = (cs, head) => [...cs.chain(head, 0)];
const levelId = (ctx) => `level:${currentLedger(ctx)}`;
const levelOf = (cs) => cs.at(cs.decl.svl, cs.FLD.instance_globals_saved_l_level);
const coordAt = (cs, p, off = 0) => [cs.i16(p, off), cs.i16(p, off + 2)];
const ref = (part, kind, id) => ({ $ref: `${part}#/entities/${kind}/${id}` });

/** Monsters in transit, owned by the global part: gm.migrating_mons, then gm.mydogs. */
function transitMonsters(cs) {
    const { gm } = cs.decl, F = cs.FLD;
    return { migrating: list(cs, cs.ptr(gm, F.instance_globals_m_migrating_mons)),
        following: list(cs, cs.ptr(gm, F.instance_globals_m_mydogs)) };
}

/** The part owning a monster: '' for global (in transit), else the current level's id. */
function monsterPart(ctx, mon) {
    const { cs } = ctx, t = transitMonsters(cs), id = monsterId(cs, mon);
    return [...t.migrating, ...t.following].some((m) => monsterId(cs, m) === id) ? '' : levelId(ctx);
}

/** The part owning an object: climb containers (ocontainer) and carriers (ocarry) to the top holder. */
function objectPart(ctx, obj) {
    const { cs } = ctx, F = cs.FLD;
    for (;;) {
        const where = cs.u8(obj, F.obj_where);
        if (where === OBJ_MINVENT) return monsterPart(ctx, cs.ptr(obj, F.obj_v));
        if (where !== OBJ_CONTAINED) return where === OBJ_FLOOR || where === OBJ_BURIED ? levelId(ctx) : '';
        obj = cs.ptr(obj, F.obj_v);
    }
}

/** Add the Object records of `objs` and, recursively, their contents (cobj chains) to `out`. */
function addObjects(ctx, objs, out) {
    for (const obj of objs) {
        out[objectId(ctx.cs, obj)] = objectRecord(ctx, obj);
        addObjects(ctx, list(ctx.cs, ctx.cs.ptr(obj, ctx.cs.FLD.obj_cobj)), out);
    }
    return out;
}

/** Monster records of `mons` into `monsters`, their inventories (minvent) and contents into `objects`. */
function addMonsters(ctx, mons, monsters, objects) {
    for (const mon of mons) {
        monsters[monsterId(ctx.cs, mon)] = monsterRecord(ctx, mon);
        addObjects(ctx, list(ctx.cs, ctx.cs.ptr(mon, ctx.cs.FLD.monst_minvent)), objects);
    }
}

// ---- light sources (9.4) ------------------------------------------------------

/** gl.light_base, head to tail, each as {part, id, record}; a light's part follows its target's. */
function lightSources(ctx) {
    const { cs } = ctx, F = cs.FLD;
    const hero = cs.at(cs.decl.gy, F.instance_globals_y_youmonst);
    return list(cs, cs.ptr(cs.decl.gl, F.instance_globals_l_light_base)).map((ls) => {
        const target = cs.ptr(ls, F.light_source_id), radius = cs.i16(ls, F.light_source_range);
        // id.a_monst == &youmonst: a polymorphed hero's own light, always global.
        if (target.buf === hero.buf && target.off === hero.off)
            return { part: '', id: 'light:hero', record: { id: 'light:hero', radius, heroAttached: true } };
        const isObject = cs.i16(ls, F.light_source_type) === cs.NHC.LS_OBJECT;
        const [kind, part, targetId] = isObject
            ? ['objects', objectPart(ctx, target), objectId(cs, target)]
            : ['monsters', monsterPart(ctx, target), monsterId(cs, target)];
        const id = `light:${targetId}`;
        return { part, id, record: { id, target: ref('', kind, targetId), radius } };
    });
}

const lightRegistry = (lights) => Object.fromEntries(lights.map((l) => [l.id, l.record]));

// ---- timers (9.5) ---------------------------------------------------------------

/** Every timer on gt.timer_base: all timers are global records (10.4). */
function timers(ctx) {
    const { cs } = ctx, F = cs.FLD, out = {};
    for (const t of list(cs, cs.ptr(cs.decl.gt, F.instance_globals_t_timer_base))) {
        const id = `timer:${cs.i64(t, F.timer_element_tid)}`;
        const level = cs.i16(t, F.timer_element_kind) === cs.NHC.TIMER_LEVEL;
        // A level timer's arg.a_long packs its square as (x << 16) | y (timeout.c melt_ice_away);
        // an object timer's arg.a_obj is its object.
        const arg = level ? cs.i32(t, F.timer_element_arg) : cs.ptr(t, F.timer_element_arg);
        out[id] = {
            id, deadline: cs.int64(t, F.timer_element_timeout), kind: level ? 'level' : 'object',
            action: TIMER_ACTIONS[cs.i16(t, F.timer_element_func_index)],
            target: level ? { level: levelId(ctx), position: [(arg >>> 16) & 0xffff, arg & 0xffff] }
                : ref(objectPart(ctx, arg), 'objects', objectId(cs, arg)),
        };
    }
    return out;
}

// ---- global part (10.1, 10.2) -------------------------------------------------------

/** global.entities: entities that belong to no level. */
export function globalEntities(ctx) {
    const { cs } = ctx, F = cs.FLD, { gi, gm, gb, gg, uball, uchain } = cs.decl;
    const t = transitMonsters(cs), monsters = {}, objects = {};
    addMonsters(ctx, [...t.migrating, ...t.following], monsters, objects);
    addObjects(ctx, [
        ...list(cs, cs.ptr(gi, F.instance_globals_i_invent)),
        ...list(cs, cs.ptr(gm, F.instance_globals_m_migrating_objs)),
        ...list(cs, cs.ptr(gb, F.instance_globals_b_billobjs)),
        // the tutorial's sequestered inventory (gmst_invent, 11.6)
        ...list(cs, cs.ptr(gg, F.instance_globals_g_gmst_invent)),
        // a loose ball or chain (unplacebc() while swallowed, ...) is a free global object
        ...[uball.v, uchain.v].filter((o) => o && cs.u8(o, F.obj_where) === OBJ_FREE),
    ], objects);
    const lights = lightSources(ctx).filter((l) => !l.part);
    return { monsters, objects, timers: timers(ctx), lightSources: lightRegistry(lights) };
}

/** global.ordering */
export function globalOrdering(ctx) {
    const { cs } = ctx, F = cs.FLD, { gm, gb } = cs.decl, t = transitMonsters(cs);
    const ids = (objs) => objs.map((o) => objectId(cs, o));
    return {
        migratingMonsters: t.migrating.map((m) => monsterId(cs, m)),
        migratingObjects: ids(list(cs, cs.ptr(gm, F.instance_globals_m_migrating_objs))),
        billObjects: ids(list(cs, cs.ptr(gb, F.instance_globals_b_billobjs))),
        followersInTransit: t.following.map((m) => monsterId(cs, m)),
        // the live light_base chain is the current batch: level lights by scoped ref
        lightSources: lightSources(ctx).map((l) => ref(l.part, 'lightSources', l.id)),
    };
}

// ---- level part (8.4, 9) ----------------------------------------------------------------

/** A level document's entities. */
export function levelEntities(ctx, ledger) {
    const { cs } = ctx, F = cs.FLD, lev = levelOf(cs), monsters = {}, objects = {};
    const fmon = list(cs, cs.ptr(lev, F.dlevel_t_monlist));
    addMonsters(ctx, fmon, monsters, objects);
    addObjects(ctx, [...list(cs, cs.ptr(lev, F.dlevel_t_objlist)), ...list(cs, cs.ptr(lev, F.dlevel_t_buriedobjlist))], objects);
    const part = `level:${ledger}`;
    return {
        monsters, objects,
        traps: byId(list(cs, cs.ptr(cs.decl.gf, 0)).map((t) => trapRecord(cs, t))),
        engravings: byId(list(cs, cs.decl.head_engr.v).map((e) => engravingRecord(cs, e))),
        stairs: byId(stairways(cs).map((s) => stairRecord(cs, s))),
        regions: byId(regions(ctx)),
        lightSources: lightRegistry(lightSources(ctx).filter((l) => l.part === part)),
        worms: byId(worms(ctx, fmon)),
        cemetery: list(cs, cs.ptr(lev, F.dlevel_t_bonesinfo)).map((c) => ({
            who: cs.cstr(c, F.cemetery_who), deathReason: cs.cstr(c, F.cemetery_how),
            deathDatetime: cs.cstr(c, F.cemetery_when), position: coordAt(cs, c, F.cemetery_frpx),
            known: !!cs.u8(c, F.cemetery_bonesknown),
        })),
        // pending shop repairs (damagelist): the saved terrain and rm.flags of the damaged square
        shopDamage: list(cs, cs.ptr(lev, F.dlevel_t_damagelist)).map((d) => ({
            createdMove: cs.int64(d, F.damage_when), repairCost: cs.int64(d, F.damage_cost),
            position: coordAt(cs, d, F.damage_place),
            originalTerrain: terrainFlagState(cs, cs.i8(d, F.damage_typ), cs.u8(d, F.damage_flags)),
        })),
    };
}

/** A level document's ordering. */
export function levelOrdering(ctx, ledger) {
    const { cs } = ctx, F = cs.FLD, lev = levelOf(cs), part = `level:${ledger}`;
    const ids = (head, id) => list(cs, head).map((p) => id(cs, p));
    const piles = [];
    // gl.level.objects[x][y] stacks (nexthere = obj.v), row-major
    for (let y = 0; y < ROWNO; y++) for (let x = 0; x < COLNO; x++) {
        const top = cs.ptr(lev, F.dlevel_t_objects + (x * ROWNO + y) * 8);
        if (top) piles.push({ at: [x, y], objects: [...cs.chain(top, F.obj_v)].map((o) => objectId(cs, o)) });
    }
    const fmon = list(cs, cs.ptr(lev, F.dlevel_t_monlist));
    return {
        monsters: fmon.map((m) => monsterId(cs, m)),
        floorObjects: ids(cs.ptr(lev, F.dlevel_t_objlist), objectId),
        buriedObjects: ids(cs.ptr(lev, F.dlevel_t_buriedobjlist), objectId),
        piles,
        traps: ids(cs.ptr(cs.decl.gf, 0), trapId),
        engravings: ids(cs.decl.head_engr.v, (cs, e) => `engraving:${coordAt(cs, e, F.engr_engr_x).join(':')}`),
        stairs: stairways(cs).map((s) => `stair:${coordAt(cs, s).join(':')}`),
        regions: regions(ctx).map((r) => r.id),
        lightSources: lightSources(ctx).filter((l) => l.part === part).map((l) => l.id),
        worms: worms(ctx, fmon).map((w) => w.id),
    };
}

const byId = (records) => Object.fromEntries(records.map((r) => [r.id, r]));

// ---- traps (9.1) ---------------------------------------------------------------------

const trapId = (cs, t) => `trap:${coordAt(cs, t, cs.FLD.trap_tx).join(':')}`;

/** The enum trap key of ttyp: defsyms[trap_to_defsym(ttyp)].explanation, the C trap name; the
 *  remembered trapped door/chest are distinct keys, and NO_TRAP has no defsym. */
function trapKey(cs, ttyp) {
    const name = cs.strField(cs.elem(cs.c.drawing.defsyms, cs.NHC.S_arrow_trap + ttyp - 1, cs.FLD.sizeof_symdef), cs.FLD.symdef_explanation);
    return ttyp ? (ttyp >= cs.NHC.TRAPPED_DOOR ? `${name} memory` : name) : 'none';
}

/** A struct trap; ttyp/tseen/once/madeby_u are bits 0-4/5/6/7 of one byte. */
function trapRecord(cs, t) {
    const F = cs.FLD, NHC = cs.NHC, bits = cs.u8(t, F.trap_ttyp), ttyp = bits & 31;
    const dst = cs.at(t, F.trap_dst);
    const rec = {
        id: trapId(cs, t), position: coordAt(cs, t, F.trap_tx), type: trapKey(cs, ttyp),
        // dst is {-1,-1} until a hole, trap door or portal fixes its destination (maketrap)
        destinationLevel: cs.i16(dst, F.d_level_dlevel) === -1 ? null : `level:${cs.c.dungeon.ledger_no(dst)}`,
        seen: !!(bits & 32), triggeredOnce: !!(bits & 64), madeByHero: !!(bits & 128),
    };
    // the launch / vlaunchinfo union, by trap type
    const launch = coordAt(cs, t, F.trap_launch);
    if (ttyp === NHC.TELEP_TRAP && launch[0] >= 0) rec.destinationPosition = launch;
    if (ttyp === NHC.ROLLING_BOULDER_TRAP) {
        rec.launchPosition = launch;
        rec.secondaryLaunchPosition = coordAt(cs, t, F.trap_vl);
    }
    if (ttyp === NHC.PIT || ttyp === NHC.SPIKED_PIT) rec.adjacentPitMask = cs.u8(t, F.trap_vl);
    if (ttyp === NHC.SQKY_BOARD) rec.noteIndex = cs.i16(t, F.trap_vl);
    return rec;
}

// ---- engravings (9.2) and stairs (9.3) -------------------------------------------------

/** A struct engr. Its three texts live after the struct (engr_text_space, 64 bytes in), one
 *  engr_szeach slot each; wiping advances the actual text pointer past erased leading spaces. */
function engravingRecord(cs, e) {
    const F = cs.FLD, flags = cs.u8(e, F.engr_guardobjects), size = cs.u32(e, F.engr_engr_szeach);
    const text = (i) => cs.strField(e, F.engr_engr_txt + 8 * i);
    const rec = {
        id: `engraving:${coordAt(cs, e, F.engr_engr_x).join(':')}`, position: coordAt(cs, e, F.engr_engr_x),
        type: ENGRAVING_TYPES[cs.u8(e, F.engr_engr_type) - 1], completionMove: cs.int64(e, F.engr_engr_time),
        actualText: text(0), rememberedText: text(1), pristineText: text(2),
        // guardobjects, nowipeout, eread, erevealed: bits 0-3
        guardsObjects: !!(flags & 1), wipeproof: !!(flags & 2), read: !!(flags & 4), revealed: !!(flags & 8),
    };
    const actual = cs.cstr(e, 64), remembered = cs.cstr(e, 64 + size);
    if (actual !== rec.actualText) rec.recoverableText = actual;
    if (remembered !== rec.rememberedText) rec.recoverableRememberedText = remembered;
    return rec;
}

/** The gs.stairs chain (linked through stairway.next). */
const stairways = (cs) => [...cs.chain(cs.ptr(cs.decl.gs, cs.FLD.instance_globals_s_stairs), cs.FLD.stairway_next)];

/** A struct stairway. */
function stairRecord(cs, s) {
    const F = cs.FLD;
    return {
        id: `stair:${coordAt(cs, s).join(':')}`, position: coordAt(cs, s),
        up: !!cs.u8(s, F.stairway_up), ladder: !!cs.u8(s, F.stairway_isladder),
        destinationLevel: `level:${cs.c.dungeon.ledger_no(cs.at(s, F.stairway_tolev))}`,
        traversedByHero: !!cs.u8(s, F.stairway_u_traversed),
    };
}

// ---- regions (9.7) ----------------------------------------------------------------------

/** gr.regions[0 .. svn.n_regions-1]: every 5.0 region is a gas cloud whose arg.a_int is its damage. */
function regions(ctx) {
    const { cs } = ctx, F = cs.FLD, table = cs.ptr(cs.decl.gr, F.instance_globals_r_regions);
    const moves = cs.i64(cs.decl.svm, F.instance_globals_saved_m_moves);
    return Array.from({ length: cs.i32(cs.decl.svn, F.instance_globals_saved_n_n_regions) }, (_, i) => {
        const r = cs.ptr(table, i * 8), damage = cs.i32(r, F.NhRegion_arg);
        const rects = cs.ptr(r, F.NhRegion_rects), ttl = cs.i64(r, F.NhRegion_ttl);
        const monsters = cs.ptr(r, F.NhRegion_monsters), playerFlags = cs.u32(r, F.NhRegion_player_flags);
        const m = cs.u32(r, F.NhRegion_attach_2_m);
        return {
            id: `region:${i + 1}`, kind: 'gas cloud',
            rectangles: Array.from({ length: cs.i16(r, F.NhRegion_nrects) }, (_, k) => {
                const [lowX, lowY, highX, highY] = [0, 2, 4, 6].map((o) => cs.i16(rects, k * F.sizeof_NhRect + o));
                return { lowX, highX, lowY, highY };
            }),
            attachment: cs.u8(r, F.NhRegion_attach_2_u) ? { kind: 'hero' }
                : m ? { kind: 'monster', monster: ref('', 'monsters', `monster:${m}`) } : { kind: 'none' },
            enterMessage: cs.strField(r, F.NhRegion_enter_msg), leaveMessage: cs.strField(r, F.NhRegion_leave_msg),
            // ttl -1 is forever (region.c)
            expirationMove: ttl === -1n ? null : String(moves + ttl),
            heroInside: !!(playerFlags & 1), blamedOnHero: !(playerFlags & 2), // REG_HERO_INSIDE, REG_NOT_HEROS
            monstersInside: Array.from({ length: cs.i16(r, F.NhRegion_n_monst) }, (_, k) => `monster:${cs.u32(monsters, 4 * k)}`),
            monsterRosterCapacity: cs.i16(r, F.NhRegion_max_monst),
            visible: !!cs.u8(r, F.NhRegion_visible), displaySymbol: damage ? 'poison cloud' : 'cloud', damage,
        };
    });
}

// ---- long worms (9.6) -------------------------------------------------------------------

/** worm.c's file statics [wheads, wtails, wgrowtime]. worm.js keeps them private and hands
 *  them out only to its reset hook __captureState(S), so borrow it with an S that records
 *  each array and returns, as the reset snapshot, the all-zero arrays the game starts with. */
function wormStatics(cs) {
    const arrays = [];
    cs.c.worm.__captureState((v) => (arrays.push(v), { t: 2, v, b: new Uint8Array(v.buf.length) }));
    return arrays;
}

/** One record per fmon monster with a wormno, ascending: its segments from wtails[n] along
 *  nseg (the last is the helper under the head) and its growth deadline wgrowtime[n]. */
function worms(ctx, fmon) {
    const { cs } = ctx, F = cs.FLD, [, tails, growth] = wormStatics(cs);
    // wormno: bits 1-5 of its byte
    return fmon.map((mon) => [(cs.u8(mon, F.monst_wormno) >> 1) & 31, mon]).filter(([n]) => n)
        .sort((a, b) => a[0] - b[0]).map(([n, mon]) => ({
            id: `worm:${n}`, monster: ref('', 'monsters', monsterId(cs, mon)),
            segments: list(cs, cs.ptr(tails, 8 * n)).map((s) => coordAt(cs, s, F.wseg_wx)),
            nextGrowthMove: cs.int64(growth, 8 * n),
        }));
}

// ---- TerrainFlagState (9.8) ----------------------------------------------------------------

/** A terrain type (rm.typ) and its five rm.flags bits as a TerrainFlagState: the bits the terrain
 *  names become semantic fields (rm.h doormask, wall_info, altarmask, ...), the rest residue. */
export function terrainFlagState(cs, typ, flags) {
    const NHC = cs.NHC, out = { terrain: cs.cstr(cs.c.cmd.levltyp_to_name(typ)) };
    const bit = (b) => !!(flags & b);
    let named = 31;
    if (typ >= NHC.VWALL && typ <= NHC.DBWALL || typ === NHC.SDOOR) out.wallMode = flags & 7; // WM_MASK
    if (typ <= NHC.DBWALL || typ === NHC.TREE || typ === NHC.IRONBARS) {
        out.wallNonDiggable = bit(8); out.wallNonPassable = bit(16); // W_NONDIGGABLE, W_NONPASSWALL
        if (typ === NHC.STONE || typ === NHC.IRONBARS) named = 24;
    }
    switch (typ) {
    case NHC.SDOOR: out.doorState = bit(8) ? 'locked' : null; // fall through: the same D_TRAPPED bit
    case NHC.DOOR: out.doorTrapped = bit(16); // D_NODOOR, D_BROKEN, D_ISOPEN, D_CLOSED, D_LOCKED
        if (typ === NHC.DOOR) out.doorState = ['doorway', 'broken', 'open', 'closed', 'locked'][32 - Math.clz32(flags & 15)];
        break;
    case NHC.TREE: out.treeLooted = bit(1); out.treeSwarmReleased = bit(2); named = 27; break;
    case NHC.DRAWBRIDGE_UP: case NHC.DRAWBRIDGE_DOWN: // DB_DIR and DB_UNDER
        out.drawbridgeDirection = ['north', 'south', 'east', 'west'][flags & 3];
        out.drawbridgeSubstrate = { 0: 'moat', 4: 'lava', 8: 'ice', 16: 'floor' }[flags & 28];
        break;
    case NHC.ALTAR: // AM_MASK, AM_SHRINE, AM_SANCTUM
        out.altarAlignment = { 0: 'unaligned', 1: 'chaotic', 2: 'neutral', 4: 'lawful' }[flags & 7];
        out.altarShrine = bit(8); out.altarSanctum = bit(16);
        break;
    case NHC.SINK: out.sinkLootedPudding = bit(1); out.sinkLootedDishwasher = bit(2); out.sinkLootedRing = bit(4); named = 7; break;
    case NHC.FOUNTAIN: out.fountainLooted = bit(1); out.fountainWarned = bit(2); named = 3; break;
    case NHC.LADDER: out.ladderDirection = [null, 'up', 'down'][flags & 3]; named = 3; break;
    case NHC.ICE: out.iceOrigin = bit(8) ? 'pool' : bit(16) ? 'moat' : null; named = 24; break;
    case NHC.THRONE: out.throneLooted = bit(1); named = 1; break;
    case NHC.GRAVE: out.graveEmpty = bit(1); named = 1; break;
    default: if (!(typ <= NHC.DBWALL || typ === NHC.IRONBARS)) named = 0;
    }
    out.terrainTransitionResidue = flags & ~named & 31;
    return out;
}

// ---- import (import.mjs) -------------------------------------------------------
//
// Structs are allocated with C's alloc() (zeroed, no random numbers) at the sizes
// generated code allocates them with. Chains are linked in the record's orders;
// what a level part links is exactly what savelev() saves of the live level.

/** C alloc(n): fresh zeroed storage. */
const calloc = (cs, n) => cs.run(cs.c.alloc.alloc(n));
/** The part a scoped ref points into ('' for the referring part) and the entity id it names. */
const refPart = (r) => r.$ref.split('#')[0];
const refId = (r) => r.$ref.split('/').pop();
const num = (id) => Number(id.split(':').pop());

/** Link `structs` through the next pointer at `nextOff`; returns the head (or null). */
function linkChain(cs, structs, nextOff = 0) {
    structs.forEach((p, i) => cs.setPtr(p, nextOff, structs[i + 1] ?? null));
    return structs[0] ?? null;
}

/** Link the objects `ids` through nobj, each with `where` (obj.h OBJ_*) and `holder` in obj.v
 *  (ocontainer / ocarry) when it has one; returns the head. */
function linkObjects(ctx, ids = [], where, holder) {
    const { cs } = ctx, objs = ids.map((id) => ctx.refs.objects.get(id));
    for (const o of objs) {
        cs.setI8(o, cs.FLD.obj_where, where);
        if (holder) cs.setPtr(o, cs.FLD.obj_v, holder);
    }
    return linkChain(cs, objs);
}

/** Copy a JS string of byte chars into C memory at p + off, NUL-terminated. */
function putStr(cs, p, off, s) {
    for (let i = 0; i < s.length; i++) cs.setI8(p, off + i, s.charCodeAt(i));
    cs.setI8(p, off + s.length, 0);
}
/** A fresh C copy of a string, or NULL for null. */
function newStr(cs, s) {
    if (s == null) return null;
    const p = calloc(cs, s.length + 1);
    putStr(cs, p, 0, s);
    return p;
}

/** Store a level id as a d_level {dnum, dlevel} at p (ledger_to_dnum / ledger_to_dlev). */
function setLevel(cs, p, levelId) {
    const ledger = num(levelId), d = cs.c.dungeon;
    cs.setI16(p, 0, cs.run(d.ledger_to_dnum(ledger)));
    cs.setI16(p, cs.FLD.d_level_dlevel, cs.run(d.ledger_to_dlev(ledger)));
}

/** Empty the live level's entity chains and grids (savelev() frees the rest of a saved level). */
function clearLevel(cs) {
    const F = cs.FLD, lev = levelOf(cs);
    for (const off of [F.dlevel_t_objlist, F.dlevel_t_buriedobjlist, F.dlevel_t_monlist, F.dlevel_t_damagelist, F.dlevel_t_bonesinfo])
        cs.setPtr(lev, off, null);
    for (let i = 0; i < COLNO * ROWNO; i++) {
        cs.setPtr(lev, F.dlevel_t_objects + 8 * i, null);
        cs.setPtr(lev, F.dlevel_t_monsters + 8 * i, null);
    }
    cs.setPtr(cs.decl.gf, 0, null); // ftrap
    cs.decl.head_engr.v = null;
    cs.setPtr(cs.decl.gs, F.instance_globals_s_stairs, null);
    cs.setI32(cs.decl.svn, F.instance_globals_saved_n_n_regions, 0);
    for (const a of wormStatics(cs)) a.buf.fill(0);
}

/** A part's entities / ordering with every collection a canonical record elides as its default. */
const entitiesOf = (part) => ({ objects: {}, monsters: {}, traps: {}, engravings: {}, stairs: {}, regions: {},
    lightSources: {}, worms: {}, timers: {}, cemetery: [], shopDamage: [], ...part.entities });
const orderingOf = (part) => ({ monsters: [], floorObjects: [], buriedObjects: [], piles: [], traps: [], engravings: [],
    stairs: [], regions: [], lightSources: [], worms: [], migratingMonsters: [], migratingObjects: [], billObjects: [],
    followersInTransit: [], ...part.ordering });

/** A grid cell of svl.level.objects / .monsters: [x][y] of ROWNO pointers per column. */
const cell = (base, [x, y]) => base + 8 * (x * ROWNO + y);

/** Discard the booted game's entities, then create a struct for every object and monster of
 *  every part, register it in ctx.refs, link contents and inventories, and fill each from its
 *  record (objects.restoreObject, monsters.restoreMonster; extras are theirs to allocate). */
export function createEntities(ctx) {
    const { cs, refs } = ctx, F = cs.FLD, d = cs.decl;
    clearLevel(cs);
    for (const [g, off] of [[d.gi, F.instance_globals_i_invent], [d.gm, F.instance_globals_m_migrating_mons],
        [d.gm, F.instance_globals_m_migrating_objs], [d.gm, F.instance_globals_m_mydogs], [d.gb, F.instance_globals_b_billobjs],
        [d.gg, F.instance_globals_g_gmst_invent], [d.gt, F.instance_globals_t_timer_base], [d.gl, F.instance_globals_l_light_base]])
        cs.setPtr(g, off, null);
    const parts = Object.values(ctx.parts).filter((p) => p.partId !== 'presentation').map(entitiesOf);
    for (const E of parts) {
        for (const id in E.objects) refs.objects.set(id, calloc(cs, F.sizeof_obj));
        for (const id in E.monsters) refs.monsters.set(id, calloc(cs, F.sizeof_monst));
    }
    for (const E of parts) {
        for (const [id, r] of Object.entries(E.objects)) {
            const obj = refs.objects.get(id);
            cs.setI32(obj, F.obj_o_id, num(id));
            cs.setPtr(obj, F.obj_cobj, linkObjects(ctx, r.contents, OBJ_CONTAINED, obj));
        }
        for (const [id, r] of Object.entries(E.monsters)) {
            const mon = refs.monsters.get(id);
            cs.setI32(mon, F.monst_m_id, num(id));
            cs.setPtr(mon, F.monst_minvent, linkObjects(ctx, r.inventory, OBJ_MINVENT, mon));
        }
    }
    for (const E of parts) {
        for (const [id, r] of Object.entries(E.objects)) restoreObject(ctx, refs.objects.get(id), r);
        for (const [id, r] of Object.entries(E.monsters)) restoreMonster(ctx, refs.monsters.get(id), r);
    }
}

/** The part owning a timer: a level timer's level, else its object ref's part ('' = global). */
const timerOwner = (t) => (t.kind === 'level' ? t.target.level : refPart(t.target));

/** The timers kept by `keep(owner)`, as C timer_elements in scheduler.timerQueue order. */
function timerChain(ctx, keep) {
    const { cs } = ctx, F = cs.FLD, all = entitiesOf(ctx.parts.global).timers;
    return linkChain(cs, (ctx.parts.global.scheduler?.timerQueue ?? []).map((id) => all[id]).filter((t) => keep(timerOwner(t))).map((t) => {
        const fe = calloc(cs, 48);
        cs.setI64(fe, F.timer_element_timeout, t.deadline);
        cs.setI64(fe, F.timer_element_tid, num(t.id));
        cs.setI16(fe, F.timer_element_kind, t.kind === 'level' ? cs.NHC.TIMER_LEVEL : cs.NHC.TIMER_OBJECT);
        cs.setI16(fe, F.timer_element_func_index, TIMER_ACTIONS.indexOf(t.action));
        // arg: a level timer's square packed as (x << 16) | y, an object timer's object
        if (t.kind === 'level') cs.setI64(fe, F.timer_element_arg, (t.target.position[0] << 16) | t.target.position[1]);
        else cs.setPtr(fe, F.timer_element_arg, ctx.refs.objects.get(refId(t.target)));
        return fe;
    }));
}

/** C light sources for `refs` (scoped refs into the parts' lightSources registries), in order. */
function lightChain(ctx, lightRefs) {
    const { cs } = ctx, F = cs.FLD;
    return linkChain(cs, lightRefs.map((r) => {
        const l = entitiesOf(ctx.parts[refPart(r)] ?? ctx.parts.global).lightSources[refId(r)];
        const ls = calloc(cs, 32), isObject = l.target?.$ref.includes('/objects/');
        cs.setI16(ls, F.light_source_range, l.radius);
        cs.setI16(ls, F.light_source_type, isObject ? cs.NHC.LS_OBJECT : cs.NHC.LS_MONSTER);
        // id: the target struct (&youmonst for the hero); x, y are recomputed by do_light_sources()
        cs.setPtr(ls, F.light_source_id, l.heroAttached ? cs.at(cs.decl.gy, F.instance_globals_y_youmonst)
            : ctx.refs[isObject ? 'objects' : 'monsters'].get(refId(l.target)));
        return ls;
    }));
}

/** Global bill objects whose shopkeeper is owned by part `levelId`, in billObjects order. */
const billsOf = (ctx, levelId) => orderingOf(ctx.parts.global).billObjects
    .filter((id) => refPart(entitiesOf(ctx.parts.global).objects[id].placement.shopkeeper) === levelId);

/** Link a level part's entities into the live level, in its orderings (8.4). An inactive level
 *  also gets its timers, light sources and bill objects, which savelev() saves with it; the
 *  current level's join the global batch in placeGlobalEntities. */
export function placeLevelEntities(ctx, part) {
    const { cs, refs } = ctx, F = cs.FLD, lev = levelOf(cs), E = entitiesOf(part), O = orderingOf(part);
    const mon = (id) => refs.monsters.get(id);
    clearLevel(cs);
    // monsters: fmon in processing order; floor monsters but the steed also on the monster grid
    cs.setPtr(lev, F.dlevel_t_monlist, linkChain(cs, O.monsters.map(mon)));
    const steed = ctx.parts.global.hero.riding?.steed;
    let deleted = 0;
    for (const id of O.monsters) {
        const r = E.monsters[id];
        if (r.placement === 'floor' && r.position && id !== (steed && refId(steed)))
            cs.setPtr(lev, cell(F.dlevel_t_monsters, r.position), mon(id));
        if (r.placement === 'deleted') deleted++;
    }
    // dmonsfree() expects iflags.purge_monsters to count the dead fmon nodes
    cs.setI32(cs.decl.iflags, F.instance_flags_purge_monsters, deleted);
    // objects: floor and buried chains (nobj), then each pile top-down through nexthere (obj.v)
    cs.setPtr(lev, F.dlevel_t_objlist, linkObjects(ctx, O.floorObjects, OBJ_FLOOR));
    cs.setPtr(lev, F.dlevel_t_buriedobjlist, linkObjects(ctx, O.buriedObjects, OBJ_BURIED));
    for (const pile of O.piles) {
        const objs = (pile.objects ?? []).map((id) => refs.objects.get(id));
        cs.setPtr(lev, cell(F.dlevel_t_objects, pile.at), linkChain(cs, objs, F.obj_v));
    }
    cs.setPtr(cs.decl.gf, 0, linkChain(cs, O.traps.map((id) => trapStruct(cs, E.traps[id]))));
    cs.decl.head_engr.v = linkChain(cs, O.engravings.map((id) => engravingStruct(cs, E.engravings[id])));
    cs.setPtr(cs.decl.gs, F.instance_globals_s_stairs,
        linkChain(cs, O.stairs.map((id) => stairStruct(cs, E.stairs[id])), F.stairway_next));
    placeRegions(ctx, part);
    placeWorms(ctx, part);
    cs.setPtr(lev, F.dlevel_t_bonesinfo, linkChain(cs, E.cemetery.map((c) => {
        const p = calloc(cs, 184);
        putStr(cs, p, F.cemetery_who, c.who);
        putStr(cs, p, F.cemetery_how, c.deathReason);
        putStr(cs, p, F.cemetery_when, c.deathDatetime);
        cs.setI16(p, F.cemetery_frpx, c.position[0]);
        cs.setI16(p, F.cemetery_frpy, c.position[1]);
        cs.setI8(p, F.cemetery_bonesknown, +!!c.known);
        return p;
    })));
    cs.setPtr(lev, F.dlevel_t_damagelist, linkChain(cs, E.shopDamage.map((s) => {
        const p = calloc(cs, 32), [typ, flags] = terrainFlags(cs, s.originalTerrain);
        cs.setI64(p, F.damage_when, s.createdMove);
        cs.setI64(p, F.damage_cost, s.repairCost);
        cs.setI16(p, F.damage_place, s.position[0]);
        cs.setI16(p, F.damage_place + 2, s.position[1]);
        cs.setI8(p, F.damage_typ, typ);
        cs.setI8(p, F.damage_flags, flags);
        return p;
    })));
    if (part.levelId === ctx.record.game.manifest.currentLevel) return;
    const { gt, gl, gb } = cs.decl;
    cs.setPtr(gt, F.instance_globals_t_timer_base, timerChain(ctx, (owner) => owner === part.levelId));
    cs.setPtr(gl, F.instance_globals_l_light_base, lightChain(ctx, O.lightSources.map((id) => ({ $ref: `${part.levelId}#/entities/lightSources/${id}` }))));
    cs.setPtr(gb, F.instance_globals_b_billobjs, linkObjects(ctx, billsOf(ctx, part.levelId), OBJ_ONBILL));
}

/** Link the global part: hero inventory (Hero.inventory order), migrating monsters and objects,
 *  followers in transit, the current level's bill objects, the tutorial's sequestered inventory,
 *  and the active batch of timers and light sources (global and current-level ones). */
export function placeGlobalEntities(ctx) {
    const { cs } = ctx, F = cs.FLD, d = cs.decl, g = ctx.parts.global, O = orderingOf(g);
    const current = ctx.record.game.manifest.currentLevel, active = (part) => !part || part === current;
    const mons = (ids) => linkChain(cs, ids.map((id) => ctx.refs.monsters.get(id)));
    cs.setPtr(d.gi, F.instance_globals_i_invent, linkObjects(ctx, g.hero.inventory, OBJ_INVENT));
    cs.setPtr(d.gm, F.instance_globals_m_migrating_objs, linkObjects(ctx, O.migratingObjects, OBJ_MIGRATING));
    cs.setPtr(d.gm, F.instance_globals_m_migrating_mons, mons(O.migratingMonsters));
    cs.setPtr(d.gm, F.instance_globals_m_mydogs, mons(O.followersInTransit));
    cs.setPtr(d.gb, F.instance_globals_b_billobjs, linkObjects(ctx, billsOf(ctx, current), OBJ_ONBILL));
    cs.setPtr(d.gg, F.instance_globals_g_gmst_invent, linkObjects(ctx, g.tutorial?.suspension?.hero.inventory, OBJ_FREE));
    cs.setPtr(d.gt, F.instance_globals_t_timer_base, timerChain(ctx, active));
    cs.setPtr(d.gl, F.instance_globals_l_light_base, lightChain(ctx, O.lightSources.filter((r) => active(refPart(r)))));
}

/** A struct trap from its record: launch is (-1,-1) unless the type uses it (maketrap). */
function trapStruct(cs, r) {
    const F = cs.FLD, t = calloc(cs, F.sizeof_trap);
    const ttyp = Array.from({ length: cs.NHC.TRAPNUM }, (_, i) => i).find((i) => trapKey(cs, i) === r.type);
    const setCoord = (off, [x, y]) => { cs.setI16(t, off, x); cs.setI16(t, off + 2, y); };
    setCoord(F.trap_tx, r.position);
    if (r.destinationLevel) setLevel(cs, cs.at(t, F.trap_dst), r.destinationLevel);
    else setCoord(F.trap_dst, [-1, -1]);
    setCoord(F.trap_launch, r.launchPosition ?? r.destinationPosition ?? [-1, -1]);
    if (r.secondaryLaunchPosition) setCoord(F.trap_vl, r.secondaryLaunchPosition);
    if (r.adjacentPitMask) cs.setI8(t, F.trap_vl, r.adjacentPitMask);
    if (r.noteIndex) cs.setI16(t, F.trap_vl, r.noteIndex);
    cs.setI8(t, F.trap_ttyp, ttyp | (r.seen && 32) | (r.triggeredOnce && 64) | (r.madeByHero && 128));
    return t;
}

/** A struct engr: three engr_szeach-sized text slots after the 64-byte struct; the actual and
 *  remembered pointers skip the recoverable prefix wiping has hidden. */
function engravingStruct(cs, r) {
    const F = cs.FLD, full = [r.recoverableText ?? r.actualText, r.recoverableRememberedText ?? r.rememberedText, r.pristineText];
    const size = Math.max(...full.map((s) => s.length)) + 1, e = calloc(cs, 64 + 3 * size);
    [r.actualText, r.rememberedText, r.pristineText].forEach((s, i) => {
        putStr(cs, e, 64 + i * size, full[i]);
        cs.setPtr(e, F.engr_engr_txt + 8 * i, cs.at(e, 64 + i * size + full[i].length - s.length));
    });
    cs.setI16(e, F.engr_engr_x, r.position[0]);
    cs.setI16(e, F.engr_engr_y, r.position[1]);
    cs.setI32(e, F.engr_engr_szeach, size);
    cs.setI32(e, F.engr_engr_alloc, 3 * size);
    cs.setI64(e, F.engr_engr_time, r.completionMove);
    cs.setI8(e, F.engr_engr_type, ENGRAVING_TYPES.indexOf(r.type) + 1);
    cs.setI8(e, F.engr_guardobjects, (r.guardsObjects && 1) | (r.wipeproof && 2) | (r.read && 4) | (r.revealed && 8));
    return e;
}

/** A struct stairway (24 bytes, stairway_add()). */
function stairStruct(cs, r) {
    const F = cs.FLD, s = calloc(cs, 24);
    cs.setI16(s, 0, r.position[0]);
    cs.setI16(s, 2, r.position[1]);
    setLevel(cs, cs.at(s, F.stairway_tolev), r.destinationLevel);
    cs.setI8(s, F.stairway_up, +!!r.up);
    cs.setI8(s, F.stairway_isladder, +!!r.ladder);
    cs.setI8(s, F.stairway_u_traversed, +!!r.traversedByHero);
    return s;
}

/** gr.regions: each gas cloud as create_region() + make_gas_cloud() build it (region.c). */
function placeRegions(ctx, part) {
    const { cs } = ctx, F = cs.FLD, NHC = cs.NHC, regions = orderingOf(part).regions.map((id) => entitiesOf(part).regions[id]);
    const capacity = Math.max(part.regionAllocationCapacity ?? 0, regions.length);
    const table = calloc(cs, 8 * capacity || 8);
    regions.forEach((r, i) => {
        const reg = calloc(cs, 96), rects = calloc(cs, 8 * r.rectangles.length);
        const box = [COLNO, ROWNO, 0, 0]; // lx, ly, hx, hy
        r.rectangles.forEach((q, k) => {
            [q.lowX, q.lowY, q.highX, q.highY].forEach((v, j) => cs.setI16(rects, 8 * k + 2 * j, v));
            box[0] = Math.min(box[0], q.lowX); box[1] = Math.min(box[1], q.lowY);
            box[2] = Math.max(box[2], q.highX); box[3] = Math.max(box[3], q.highY);
        });
        box.forEach((v, j) => cs.setI16(reg, 2 * j, v));
        cs.setPtr(reg, F.NhRegion_rects, rects);
        cs.setI16(reg, F.NhRegion_nrects, r.rectangles.length);
        cs.setI8(reg, F.NhRegion_attach_2_u, +(r.attachment.kind === 'hero'));
        cs.setI32(reg, F.NhRegion_attach_2_m, r.attachment.monster ? num(refId(r.attachment.monster)) : 0);
        cs.setPtr(reg, F.NhRegion_enter_msg, newStr(cs, r.enterMessage));
        cs.setPtr(reg, F.NhRegion_leave_msg, newStr(cs, r.leaveMessage));
        // ttl counts from the level's last active move; -1 is forever
        cs.setI64(reg, F.NhRegion_ttl, r.expirationMove == null ? -1 : BigInt(r.expirationMove) - BigInt(part.lastActiveMove));
        // callbacks: INSIDE_GAS_CLOUD 0, EXPIRE_GAS_CLOUD 1, the rest NO_CALLBACK
        for (const off of [F.NhRegion_can_enter_f, F.NhRegion_enter_f, F.NhRegion_can_leave_f, F.NhRegion_leave_f]) cs.setI16(reg, off, -1);
        cs.setI16(reg, F.NhRegion_expire_f, 1);
        // REG_HERO_INSIDE 1, REG_NOT_HEROS 2
        cs.setI32(reg, F.NhRegion_player_flags, (r.heroInside && 1) | (!r.blamedOnHero && 2));
        const inside = r.monstersInside ?? [], monsters = calloc(cs, 4 * (r.monsterRosterCapacity ?? inside.length) || 4);
        inside.forEach((id, k) => cs.setI32(monsters, 4 * k, num(id)));
        cs.setPtr(reg, F.NhRegion_monsters, monsters);
        cs.setI16(reg, F.NhRegion_n_monst, inside.length);
        cs.setI16(reg, F.NhRegion_max_monst, r.monsterRosterCapacity ?? inside.length);
        cs.setI8(reg, F.NhRegion_visible, +!!r.visible);
        // cmap_to_glyph(S_poisoncloud / S_cloud)
        cs.setI32(reg, F.NhRegion_glyph, r.damage ? NHC.S_poisoncloud - NHC.S_digbeam + NHC.GLYPH_CMAP_C_OFF
            : NHC.S_cloud - NHC.S_grave + NHC.GLYPH_CMAP_B_OFF);
        cs.setI32(reg, F.NhRegion_arg, r.damage);
        cs.setPtr(table, 8 * i, reg);
    });
    // An inactive level's capacity is the region count of its file (rest_regions() sets
    // max_regions to it, region.c:815, before dropping the regions whose ttl ran out): save
    // that many, the missing ones as zeroed ttl-0 regions the load drops again.
    const count = part.levelId === ctx.record.game.manifest.currentLevel ? regions.length : capacity;
    for (let i = regions.length; i < count; i++) cs.setPtr(table, 8 * i, calloc(cs, 96));
    cs.setPtr(cs.decl.gr, F.instance_globals_r_regions, table);
    cs.setI32(cs.decl.svn, F.instance_globals_saved_n_n_regions, count);
    cs.setI32(cs.decl.gm, F.instance_globals_m_max_regions, capacity);
}

/** Long worms: wtails[n] .. wheads[n] segment chains (16-byte wseg) and wgrowtime[n]; a placed
 *  worm's tail segments (all but the head helper) also occupy the monster grid (place_wsegs). */
function placeWorms(ctx, part) {
    const { cs } = ctx, F = cs.FLD, [heads, tails, growth] = wormStatics(cs), lev = levelOf(cs);
    const E = entitiesOf(part);
    for (const id of orderingOf(part).worms) {
        const w = E.worms[id], n = num(id), mon = ctx.refs.monsters.get(refId(w.monster));
        const segs = w.segments.map(([x, y]) => {
            const s = calloc(cs, 16);
            cs.setI16(s, F.wseg_wx, x);
            cs.setI16(s, F.wseg_wy, y);
            return s;
        });
        cs.setPtr(tails, 8 * n, linkChain(cs, segs));
        cs.setPtr(heads, 8 * n, segs.at(-1));
        cs.setI64(growth, 8 * n, w.nextGrowthMove);
        if (E.monsters[refId(w.monster)].placement === 'floor')
            for (const pos of w.segments.slice(0, -1)) cs.setPtr(lev, cell(F.dlevel_t_monsters, pos), mon);
    }
}

/** rm.flags bits of the TerrainFlagState fields (rm.h), and residue; inverse of terrainFlagState. */
const FLAG_BITS = { wallNonDiggable: 8, wallNonPassable: 16, doorTrapped: 16, treeLooted: 1, treeSwarmReleased: 2,
    sinkLootedPudding: 1, sinkLootedDishwasher: 2, sinkLootedRing: 4, throneLooted: 1, fountainLooted: 1,
    fountainWarned: 2, graveEmpty: 1, altarShrine: 8, altarSanctum: 16 };
const FLAG_VALUES = {
    doorState: { doorway: 0, broken: 1, open: 2, closed: 4, locked: 8 },
    drawbridgeDirection: { north: 0, south: 1, east: 2, west: 3 },
    drawbridgeSubstrate: { moat: 0, lava: 4, ice: 8, floor: 16 },
    altarAlignment: { unaligned: 0, chaotic: 1, neutral: 2, lawful: 4 },
    ladderDirection: { up: 1, down: 2 }, iceOrigin: { pool: 8, moat: 16 },
};

/** [rm.typ, rm.flags] of a TerrainFlagState. */
function terrainFlags(cs, s) {
    let flags = (s.wallMode ?? 0) | (s.terrainTransitionResidue ?? 0);
    for (const k in FLAG_BITS) if (s[k]) flags |= FLAG_BITS[k];
    for (const k in FLAG_VALUES) if (s[k] != null) flags |= FLAG_VALUES[k][s[k]];
    const typ = Array.from({ length: cs.NHC.MAX_TYPE }, (_, i) => i).find((i) => cs.cstr(cs.c.cmd.levltyp_to_name(i)) === s.terrain);
    return [typ, flags];
}
