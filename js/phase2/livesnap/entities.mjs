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
import { objectRecord, objectId } from './objects.mjs';
import { monsterRecord, monsterId } from './monsters.mjs';

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['dungeon', 'cmd', 'drawing', 'worm'];

// C constants (obj.h, hack.h, global.h, timeout.c, engrave.h) not exported by nhconst.js.
const OBJ_FLOOR = 1, OBJ_CONTAINED = 2, OBJ_MINVENT = 4, OBJ_BURIED = 6, OBJ_FREE = 0;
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

/** A struct trap; ttyp/tseen/once/madeby_u are bits 0-4/5/6/7 of one byte. */
function trapRecord(cs, t) {
    const F = cs.FLD, NHC = cs.NHC, bits = cs.u8(t, F.trap_ttyp), ttyp = bits & 31;
    const dst = cs.at(t, F.trap_dst);
    // defsyms[trap_to_defsym(ttyp)].explanation, the C trap name; the remembered
    // trapped door/chest are distinct keys, and NO_TRAP has no defsym.
    const name = cs.strField(cs.elem(cs.c.drawing.defsyms, NHC.S_arrow_trap + ttyp - 1, F.sizeof_symdef), F.symdef_explanation);
    const rec = {
        id: trapId(cs, t), position: coordAt(cs, t, F.trap_tx),
        type: ttyp ? (ttyp >= NHC.TRAPPED_DOOR ? `${name} memory` : name) : 'none',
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

/** Create a C struct for every object and monster of every part, register them in
 *  ctx.refs, then fill them (objects.restoreObject, monsters.restoreMonster). */
export function createEntities(ctx) {}
/** Link a level part's monsters, objects, traps, engravings, ... into the live level. */
export function placeLevelEntities(ctx, part) {}
/** Link the global part's entities: inventory, migrating, timers, light sources, ... */
export function placeGlobalEntities(ctx) {}
