// ops.mjs — the runtime api a module's callbacks use
// (phase2/extensions/API.md §1 "Semantic Entity Views", §5 "Runtime
// Queries and Effects").
//
// Views are plain copies read from C memory; nothing of the engine crosses
// into module code. Queries run at once (the engine is paused inside a hook,
// so its memory is still). Effects that run C code return promises: they are
// queued as jobs on the engine's stack (bridge.mjs cjob), so a --More-- or a
// prompt inside one waits for keys like any native one.

import * as Y from '../../yield-rt.js';
import { cjob } from './bridge.mjs';
import { permuteRectangles } from './permute.mjs';
import { objectOps, findObject } from './ops-objects.mjs';
import { monsterOps } from './ops-monsters.mjs';

const CLASS_SYMBOLS = ' ]' + ')[="(%!?+/$*`0_.'; // def_oc_syms[oclass].sym (ILLOBJ_CLASS is 1)
const OBJ_FLOOR = 1;                          // obj.h obj->where
const COLNO = 80, ROWNO = 21;
const D_ISOPEN = 2, D_CLOSED = 4, D_LOCKED = 8; // rm.h doormask
const W_NONDIGGABLE = 0x08, W_NONPASSWALL = 0x10, SVALL = 0xff; // rm.h
const RLOC_NOMSG = 4, NHW_MENU = 4;           // hack.h, wintype.h

/** The C state a host's ops read, with views of its entities. */
export function worldOf(host) {
    const { cptr, FLD, NHC } = host.graph;
    const c = host.cmods, d = c.decl;
    const level = cptr.add(d.svl, FLD.instance_globals_saved_l_level);
    const str = (p) => (p ? cptr.cstr(p) : null);
    const onMap = (x, y) => Number.isInteger(x) && Number.isInteger(y) && x >= 1 && x < COLNO && y >= 0 && y < ROWNO;
    const need = (x, y, what) => { if (!onMap(x, y)) throw new TypeError(`${what}: (${x}, ${y}) is off the map`); };
    const typeName = (idx, table, native) => {
        for (const [id, t] of host.types[table]) if (t.index === idx) return id;
        return native;
    };
    const w = {
        cptr, FLD, NHC, c, d, onMap, need,
        /** levl[x][y] */
        rm: (x, y) => cptr.add(level, (x * ROWNO + y) * FLD.sizeof_rm),
        objectsAt: (x, y) => cptr.ldPtro(level, FLD.dlevel_t_objects + (x * ROWNO + y) * 8),
        heroAt: () => [cptr.ldI16o(d.u, 0), cptr.ldI16o(d.u, FLD.you_uy)],
        test: (which, x = 0, y = 0) => c.display.ext_test(which, x, y) !== 0,
        /** fmon (svl.level.monlist), in order; fobj is svl.level.objlist */
        monsters() { const out = []; for (let m = cptr.ldPtro(level, FLD.dlevel_t_monlist); m; m = cptr.ldPtro(m, 0)) out.push(m); return out; },
        fobj: () => cptr.ldPtro(level, FLD.dlevel_t_objlist),
        live: (m) => m && cptr.ldI32o(m, FLD.monst_mhp) > 0,
        monByMid(mid) { return w.monsters().find((m) => w.live(m) && (cptr.ldI32o(m, FLD.monst_m_id) >>> 0) === mid) ?? null; },
        monView(m) {
            const data = cptr.ldPtro(m, FLD.monst_data), idx = cptr.ldI32o(data, FLD.permonst_pmidx);
            const name = str(cptr.ldPtro(data, NHC.MALE * 8)) ?? str(cptr.ldPtro(data, NHC.NEUTRAL * 8));
            const mextra = cptr.ldPtro(m, FLD.monst_mextra);
            return {
                mid: cptr.ldI32o(m, FLD.monst_m_id) >>> 0, name,
                type: idx >= NHC.NUMMONS ? typeName(idx, 'monsters', name) : name,
                called: mextra ? str(cptr.ldPtro(mextra, 0)) : null,  // mextra->mgivenname
                x: cptr.ldI16o(m, FLD.monst_mx), y: cptr.ldI16o(m, FLD.monst_my),
                peaceful: cptr.ldBits(cptr.add(m, FLD.monst_mpeaceful), 1, 1, 0) !== 0,
                tame: cptr.ld1so(m, FLD.monst_mtame) !== 0,
            };
        },
        objByOid(oid, chain) { for (let o = chain; o; o = cptr.ldPtro(o, 0)) if ((cptr.ldI32o(o, FLD.obj_o_id) >>> 0) === oid) return o; return null; },
        /** An object type's name (obj_descr[oc_name_idx].oc_name). */
        otypName: (otyp) => str(cptr.ldPtro(c.objects.obj_descr, cptr.ldI16o(cptr.add(c.objects.objects, otyp * FLD.sizeof_objclass), 0) * FLD.sizeof_objdescr)),
        /** Does the level hold a module monster or object (anywhere, any depth)? bones.c can_make_bones */
        holdsModuleType: () => w.monsters().some((m) => w.live(m) && cptr.ldI32o(cptr.ldPtro(m, FLD.monst_data), FLD.permonst_pmidx) >= NHC.NUMMONS)
            || !!findObject(w, (o) => cptr.ldI16o(o, FLD.obj_otyp) >= NHC.NUM_OBJECTS, { buried: true, monsters: true }),
        objView(o) {
            const otyp = cptr.ldI16o(o, FLD.obj_otyp), row = cptr.add(c.objects.objects, otyp * FLD.sizeof_objclass);
            const id = w.otypName(otyp);
            const oextra = cptr.ldPtro(o, FLD.obj_oextra), bits = cptr.add(o, FLD.obj_olocked);
            return {
                oid: cptr.ldI32o(o, FLD.obj_o_id) >>> 0, id,
                type: otyp >= NHC.NUM_OBJECTS ? typeName(otyp, 'objects', id) : id,
                quantity: cptr.ldI32o(o, FLD.obj_quan),
                class: CLASS_SYMBOLS[cptr.ld1so(o, FLD.obj_oclass)] ?? '',
                material: str(cptr.ldPtro(d.materialnm, cptr.ldBits(cptr.add(row, FLD.objclass_oc_material), 3, 5, 0) * 8)),
                called: oextra ? str(cptr.ldPtro(oextra, 0)) : null,  // oextra->oname
                eroded: cptr.ldBits(cptr.add(o, FLD.obj_oeroded), 0, 2, 0),
                artifact: host.types.byIndex.get(`artifacts:${cptr.ld1so(o, FLD.obj_oartifact)}`)?.spec.id ?? null, // module artifacts only
                locked: cptr.ldBits(bits, 5, 1, 0) !== 0,
                broken: cptr.ldBits(bits, 6, 1, 0) !== 0,
            };
        },
        /** The extension level id of a d_level, or null. */
        levelId(dnum, dlevel) {
            const b = host.branch;
            if (!b || dnum !== cptr.ldI16o(d.svd, FLD.instance_globals_saved_d_dungeon_topology + FLD.dgn_topology_d_sokoban_dnum)) return null;
            return b.levels[b.levels.length - dlevel]?.id ?? null;
        },
        /** levl[x][y].typ */
        typ: (x, y) => cptr.ld1so(w.rm(x, y), FLD.rm_typ),
        /** The branch's dnum (the replaced Sokoban's). */
        branchDnum: () => cptr.ldI16o(d.svd, FLD.instance_globals_saved_d_dungeon_topology + FLD.dgn_topology_d_sokoban_dnum),
        /**
         * The {dnum, dlevel} a module names: one of its branch's level ids,
         * or a place "dungeon:<dnum>:<dlevel>" (API.md "api.transfer").
         */
        dLevel(where, what) {
            const b = host.branch, i = b?.levels.findIndex((lv) => lv.id === where) ?? -1;
            if (i >= 0) return { dnum: w.branchDnum(), dlevel: b.levels.length - i };
            const m = /^dungeon:(\d+):(\d+)$/.exec(typeof where === 'string' ? where : '');
            if (m) {
                const dnum = Number(m[1]), dlevel = Number(m[2]);
                const ndgns = cptr.ldI32(d.svn);  // svn.n_dgns
                const lev = cptr.alloc(FLD.sizeof_d_level);
                cptr.stI16o(lev, 0, dnum);
                if (dnum < ndgns && dlevel >= 1 && dlevel <= c.dungeon.dunlevs_in_dungeon(lev)) return { dnum, dlevel };
            }
            throw new TypeError(`${what}: no level '${where}'`);
        },
        /** A C d_level for {dnum, dlevel}. */
        cLevel({ dnum, dlevel }) {
            const lev = cptr.alloc(FLD.sizeof_d_level);
            cptr.stI16o(lev, 0, dnum);
            cptr.stI16o(lev, FLD.d_level_dlevel, dlevel);
            return lev;
        },
        heroView(oid) {
            const u = d.u, [x, y] = w.heroAt(), dnum = cptr.ldI16o(u, FLD.you_uz), dlevel = cptr.ldI16o(u, FLD.you_uz + FLD.d_level_dlevel);
            const invent = [];
            for (let o = cptr.ldPtro(d.gi, FLD.instance_globals_i_invent); o; o = cptr.ldPtro(o, 0))
                invent.push({ ...w.objView(o), lit: cptr.ldBits(cptr.add(o, FLD.obj_lamplit), 7, 1, 0) !== 0 });
            const view = {
                x, y, blind: w.test(NHC.EXT_T_BLIND), hallucinating: w.test(NHC.EXT_T_HALLU),
                dex: c.attrib.acurr(NHC.A_DEX), cha: c.attrib.acurr(NHC.A_CHA),
                female: cptr.ld1uo(d.flags, FLD.flag_female) !== 0,
                role: str(cptr.ldPtro(d.gu, FLD.instance_globals_u_urole)),
                inventory: invent,
                amulet: cptr.ldBits(cptr.add(u, FLD.you_uhave), 0, 1, 0) !== 0,
                dungeon: cptr.cstr(cptr.add(d.svd, dnum * FLD.sizeof_dungeon)),
                level: w.levelId(dnum, dlevel), place: `dungeon:${dnum}:${dlevel}`, zone: null,
            };
            if (oid !== undefined && oid !== null) {
                const carried = (chain) => { for (let o = chain; o; o = cptr.ldPtro(o, 0)) if ((cptr.ldI32o(o, FLD.obj_o_id) >>> 0) === oid || carried(cptr.ldPtro(o, FLD.obj_cobj))) return true; return false; };
                view.carries = carried(cptr.ldPtro(d.gi, FLD.instance_globals_i_invent));
            }
            return view;
        },
        /** The getmap record of (x, y) (nhlua.c nhl_getmap). */
        getmap(x, y) {
            need(x, y, 'api.map.getmap');
            const rm = w.rm(x, y), typ = cptr.ld1so(rm, FLD.rm_typ), b = (off, shift, width) => cptr.ldBits(cptr.add(rm, off), shift, width, 0);
            const flagsBits = b(FLD.rm_flags, 0, 5), flags = {};
            if (typ === NHC.DOOR) Object.assign(flags, {
                nodoor: flagsBits === 0, broken: (flagsBits & 1) !== 0, isopen: (flagsBits & 2) !== 0,
                closed: (flagsBits & 4) !== 0, locked: (flagsBits & 8) !== 0, trapped: (flagsBits & 16) !== 0,
            });
            if (typ === NHC.STAIRS || typ === NHC.LADDER) {
                const s = c.stairs.stairway_at(x, y);
                if (s) flags.up = cptr.ld1uo(s, FLD.stairway_up) !== 0;
            }
            return {
                glyph: cptr.ldI32o(rm, 0), typ, typ_name: str(c.cmd.levltyp_to_name(typ)), mapchr: mapchr(NHC, typ),
                seenv: cptr.ld1uo(rm, FLD.rm_seenv), horizontal: b(FLD.rm_horizontal, 5, 1) !== 0,
                lit: b(FLD.rm_lit, 6, 1) !== 0, waslit: b(FLD.rm_waslit, 7, 1) !== 0,
                roomno: b(FLD.rm_roomno, 0, 6), edge: b(FLD.rm_edge, 6, 1) !== 0, candig: b(FLD.rm_candig, 7, 1) !== 0,
                has_trap: !!c.trap.t_at(x, y), flags,
            };
        },
    };
    return w;
}

/** The special-level map character of a levl typ (sp_lev.c's map letters). */
function mapchr(NHC, typ) {
    const table = { STONE: ' ', VWALL: '|', SDOOR: 'S', SCORR: 'H', POOL: 'P', MOAT: '}', DOOR: '+', CORR: '#',
        ROOM: '.', FOUNTAIN: '{', TREE: 'T', IRONBARS: 'F', LAVAPOOL: 'L', ICE: 'I', WATER: 'W', AIR: 'A', CLOUD: 'C',
        THRONE: '\\', SINK: 'K', ALTAR: '_', GRAVE: '|', STAIRS: '.', LADDER: '.' };
    for (const [name, ch] of Object.entries(table)) if (NHC[name] === typ) return ch;
    if (typ > NHC.STONE && typ < NHC.DBWALL + 1) return '-'; // horizontal, corner, T, cross and drawbridge walls
    return 'x';
}

/**
 * The runtime operations of one module's api (merged into host.api(mod)).
 * @param {import('./host.mjs').ExtensionHost} host
 * @param {object} mod  the calling module (its own types and branch)
 */
export function runtimeOps(host, mod) {
    const w = () => host.world;
    const job = (fn) => cjob(fn);
    return {
        hero: (oid) => w().heroView(oid),
        moves: () => Number(w().cptr.ldI64o(w().d.svm, w().FLD.instance_globals_saved_m_moves)),
        displayRn2: (n) => w().c.rnd.rn2_on_display_rng(n),
        /** Every living monster the hero can spot (canspotmon), in fmon order. */
        monsters() {
            const { cptr, FLD, NHC, c } = w();
            return w().monsters().filter((m) => {
                const x = cptr.ldI16o(m, FLD.monst_mx), y = cptr.ldI16o(m, FLD.monst_my), at = c.display.ext_m_at(x, y);
                return w().live(m) && at && cptr.eq(at, m) && w().test(NHC.EXT_T_SPOTMON, x, y); // canspotmon (display.c ext_test)
            }).map(w().monView);
        },
        monsterAt: (x, y) => { const m = w().onMap(x, y) ? w().c.display.ext_m_at(x, y) : null; return m ? w().monView(m) : null; },
        monster: monsterOps(host, mod),
        ...objectOps(host, mod),
        objects_at(x, y) {
            const { cptr, FLD } = w();
            if (!w().onMap(x, y)) return [];
            const out = [];
            for (let o = w().objectsAt(x, y); o; o = cptr.ldPtro(o, 8)) out.unshift(w().objView(o)); // nexthere; oldest first
            return out;
        },
        pline: (text) => job(function* () { const { cptr } = w(); yield* w().c.pline.pline(cptr.lit('%s'), cptr.lit(String(text))); }),
        yn: (question) => job(function* () {
            const { cptr } = w();
            const r = yield* w().c.cmd.yn_function(cptr.lit(String(question)), cptr.lit('yn'), 110, 0);
            return r === 121 ? 'y' : 'n';
        }),
        /** One step of monster mid toward (x, y), the nearest improving neighbour (API.md "api.step"). */
        step: (mid, x, y) => job(function* () {
            const { cptr, FLD, NHC, c } = w();
            const m = w().monByMid(mid);
            if (!m || cptr.ldBits(cptr.add(m, FLD.monst_wormno), 1, 5, 0) || cptr.ldBits(cptr.add(m, FLD.monst_mtrapped), 2, 1, 0)) return false;
            const mx = cptr.ldI16o(m, FLD.monst_mx), my = cptr.ldI16o(m, FLD.monst_my);
            const isDoor = (px, py) => cptr.ld1so(w().rm(px, py), FLD.rm_typ) === NHC.DOOR;
            let best = (mx - x) ** 2 + (my - y) ** 2, to = null;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                const nx = mx + dx, ny = my + dy;
                if ((!dx && !dy) || !w().onMap(nx, ny)) continue;
                if (!(yield* c.teleport.goodpos(nx, ny, m, 0))) continue;
                if (dx && dy && (isDoor(mx, my) || isDoor(nx, ny))) continue;
                const dist = (nx - x) ** 2 + (ny - y) ** 2;
                if (dist < best) { best = dist; to = [nx, ny]; }
            }
            if (!to) return false;
            removeMonster(w(), mx, my);
            yield* c.steed.place_monster(m, to[0], to[1]);
            yield* c.display.newsym(mx, my);
            yield* c.display.newsym(to[0], to[1]);
            return true;
        }),
        /** rloc_to(monster, x, y) (API.md "api.shove"). */
        shove: (mid, x, y) => job(function* () {
            const { cptr, FLD, c } = w();
            const m = w().monByMid(mid);
            if (!m || !w().onMap(x, y) || cptr.ldBits(cptr.add(m, FLD.monst_wormno), 1, 5, 0) || cptr.ldBits(cptr.add(m, FLD.monst_mtrapped), 2, 1, 0)) return false;
            const [hx, hy] = w().heroAt();
            if ((x === hx && y === hy) || (x === cptr.ldI16o(m, FLD.monst_mx) && y === cptr.ldI16o(m, FLD.monst_my))) return false;
            if (!(yield* c.teleport.goodpos(x, y, m, 0))) return false;
            yield* c.teleport.rloc_to(m, x, y);
            return true;
        }),
        /** A floor stack to open ground (API.md "api.moveObject"). */
        moveObject: (oid, x, y) => job(function* () {
            const { cptr, FLD, NHC, c } = w();
            if (!w().onMap(x, y) || !w().test(NHC.EXT_T_ACCESSIBLE, x, y)) return false;
            const o = w().objByOid(oid, w().fobj());
            if (!o || cptr.ld1uo(o, FLD.obj_where) !== OBJ_FLOOR || cptr.ldI16o(o, FLD.obj_otyp) === NHC.BOULDER) return false;
            const ox = cptr.ldI16o(o, FLD.obj_ox), oy = cptr.ldI16o(o, FLD.obj_oy);
            yield* c.mkobj.obj_extract_self(o);
            yield* c.mkobj.place_object(o, x, y);
            yield* c.display.newsym(ox, oy);
            yield* c.display.newsym(x, y);
            return true;
        }),
        /**
         * teleds(x, y) (API.md "api.teleport"); with no square, where
         * u_on_rndspot(1) lands an arrival from below.
         */
        teleport: (...at) => job(function* () {
            const { c } = w();
            if (!at.length) {
                const spot = yield* arrivalSpot(w());
                if (spot) yield* c.teleport.teleds(spot[0], spot[1], 0);
                return !!spot;
            }
            const [x, y] = at;
            w().need(x, y, 'api.teleport');
            if (!canLand(host, x, y)) return false;
            yield* c.teleport.teleds(x, y, 0);
            return true;
        }),
        /**
         * Move the hero to another level at the end of the command
         * (schedule_goto); `at` is applied on landing (landTransfer)
         * (API.md "api.transfer").
         */
        transfer(where, message, at) {
            const W = w(), { cptr, FLD, d } = W;
            const dest = W.dLevel(where, 'api.transfer');
            if (typeof message !== 'string') throw new TypeError('api.transfer: the message must be a string');
            if (at !== undefined && !(Array.isArray(at) && at.length === 2 && at.every(Number.isInteger) && W.onMap(...at)))
                throw new TypeError('api.transfer: bad landing square');
            if (dest.dnum === cptr.ldI16o(d.u, FLD.you_uz) && dest.dlevel === cptr.ldI16o(d.u, FLD.you_uz + FLD.d_level_dlevel))
                throw new TypeError('api.transfer: the hero is already there');
            return job(function* () {
                if (host.transfer) return false; // one pending transfer per command
                yield* W.c.do.schedule_goto(W.cLevel(dest), 0, null, message ? cptr.lit(message) : null);
                host.transfer = { at: at ?? null, level: W.levelId(dest.dnum, dest.dlevel) };
                return true;
            });
        },
        /** A lore text in a text window, as a novel passage is shown (API.md "api.passage"). */
        passage(text) {
            if (typeof text !== 'string' || text.length > 65536 || /[^\n -~]/.test(text)) throw new TypeError('api.passage: bad text');
            return job(function* () {
                const { cptr, c: { nhprop } } = w();
                const win = yield* Y.icall(nhprop.create_nhwindow()(NHW_MENU));
                for (const line of passageLines(text)) yield* Y.icall(nhprop.putstr()(win, 0, cptr.lit(line)));
                yield* Y.icall(nhprop.display_nhwindow()(win, 0));
                yield* Y.icall(nhprop.destroy_nhwindow()(win));
            });
        },
        hurtle: (dx, dy, distance) => job(function* () { yield* w().c.dothrow.hurtle(dx, dy, distance, 0); }),
        map: {
            getmap: (x, y) => w().getmap(x, y),
            canSee: (x, y) => job(function* () {
                const { cptr, FLD, NHC, c, d } = w();
                w().need(x, y, 'api.map.canSee');
                if (cptr.ldI32o(d.gv, FLD.instance_globals_v_vision_full_recalc)) yield* c.vision.vision_recalc(0);
                return w().test(NHC.EXT_T_CANSEE, x, y);
            }),
            isLit: (x, y) => { w().need(x, y, 'api.map.isLit'); return w().test(w().NHC.EXT_T_LIT, x, y); },
            reflect: (sx, sy, tx, ty) => job(() => host.reflections.reflect(sx, sy, tx, ty)),
            unreflect: (tx, ty) => job(() => host.reflections.unreflect(tx, ty)),
            permuteRectangles: (rects, order, options) => job(() => permuteRectangles(host, rects, order, options)),
            reveal: (x1, y1, x2, y2) => job(() => reveal(w(), x1, y1, x2, y2)),
            setDescription: (x, y, text, color, glyph) => job(() => setDescription(host, x, y, text, color, glyph)),
            setStructure: (x, y, kind) => job(() => setStructure(host, x, y, kind)),
            setTerrain: (x, y, kind) => job(() => setTerrain(w(), x, y, kind)),
        },
    };
}

/** remove_monster(x, y): level.monsters[x][y] = 0 */
function removeMonster(w, x, y) {
    const { cptr, FLD, d } = w;
    cptr.stPtro(cptr.add(d.svl, FLD.instance_globals_saved_l_level), FLD.dlevel_t_monsters + (x * ROWNO + y) * 8, null);
}


/**
 * Whether the hero may land on (x, y): monster-free, and open ground
 * (ACCESSIBLE) or the level's floatState square (API.md "api.teleport").
 */
function canLand(host, x, y) {
    const W = host.world;
    return !W.c.display.ext_m_at(x, y) && (W.test(W.NHC.EXT_T_ACCESSIBLE, x, y) || host.floatAt(x, y));
}

/**
 * The square u_on_rndspot(1) gives an arrival from below, without placing
 * the hero: mkmaze.c place_lregion() over the level's updest region with
 * put_lregion_here()'s tests (bad_location, exclusion zones, a monster),
 * 200 random tries, then a column-major scan; a single-square region acts
 * as the scan does ("oneshot"). Null after "Couldn't place lregion".
 */
function* arrivalSpot(W) {
    const { cptr, FLD, NHC, c, d } = W;
    const r = (f) => cptr.ldI16o(d.svu, f);           // svu.updest, a dest_area
    let [lx, ly, hx, hy] = [0, FLD.dest_area_ly, FLD.dest_area_hx, FLD.dest_area_hy].map(r);
    const nl = [FLD.dest_area_nlx, FLD.dest_area_nly, FLD.dest_area_nhx, FLD.dest_area_nhy].map(r);
    if (!lx) [lx, ly, hx, hy] = [1, 0, COLNO - 1, ROWNO - 1];
    lx = Math.max(lx, 1); hx = Math.min(hx, COLNO - 1); ly = Math.max(ly, 0); hy = Math.min(hy, ROWNO - 1);
    const bad = (x, y) => c.mkmaze.bad_location(x, y, ...nl) || c.mkmaze.is_exclusion_zone(NHC.LR_UPTELE, x, y);
    const here = function* (x, y, oneshot) {
        if (bad(x, y)) {
            if (!oneshot) return false;
            const t = c.trap.t_at(x, y);
            if (t && !c.nhmacrofn.undestroyable_trap(cptr.ldBits(cptr.add(t, FLD.trap_ttyp), 0, 5, 0))) {
                const m = c.display.ext_m_at(x, y);
                if (m) cptr.stBits(cptr.add(m, FLD.monst_mtrapped), 2, 1, 0, 0);
                yield* c.trap.deltrap(t);
            }
            if (bad(x, y)) return false;
        }
        const m = c.display.ext_m_at(x, y);
        if (m) {
            if (!oneshot) return false;
            if (!(yield* c.teleport.rloc(m, RLOC_NOMSG))) yield* c.mon.m_into_limbo(m);
        }
        return true;
    };
    const oneshot = lx === hx && ly === hy;
    for (let i = 0; i < 200; i++) {
        const x = c.rnd.rn2(hx - lx + 1) + lx, y = c.rnd.rn2(hy - ly + 1) + ly;
        if (yield* here(x, y, oneshot)) return [x, y];
    }
    for (let x = lx; x <= hx; x++) for (let y = ly; y <= hy; y++) if (yield* here(x, y, true)) return [x, y];
    yield* c.pline.impossible(cptr.lit('Couldn\'t place lregion type %d!'), NHC.LR_UPTELE);
    return null;
}

/**
 * EXT_LANDING, in deferred_goto() after goto_level(): an api.transfer's
 * `at` square, or the nearest open one (enexto) (API.md "api.transfer").
 */
export function* landTransfer(host) {
    const pending = host.transfer, W = host.world;
    host.transfer = null;
    if (!pending?.at || !W) return;
    const { cptr, FLD, c, d } = W;
    let [x, y] = pending.at;
    if (!canLand(host, x, y)) {
        const cc = cptr.alloc(FLD.sizeof_coord);
        if (!(yield* c.teleport.enexto(cc, x, y, null))) {
            yield* c.pline.impossible(cptr.lit('extension hero transfer could not use its requested landing'));
            return;
        }
        [x, y] = [cptr.ldI16o(cc, 0), cptr.ldI16o(cc, 2)];
    }
    const [ox, oy] = W.heroAt();
    yield* c.dungeon.u_on_newpos(x, y);
    cptr.stI32o(d.gv, FLD.instance_globals_v_vision_full_recalc, 1);
    yield* c.display.newsym(ox, oy);
    yield* c.display.newsym(x, y);
}

/** api.passage's lines: one trailing newline dropped, then each broken at 76 (API.md "api.passage"). */
function passageLines(text) {
    const out = [];
    for (let line of text.replace(/\n$/, '').split('\n')) {
        while (line.length > 76) {
            const cut = line.lastIndexOf(' ', 76);
            if (cut < 0) { out.push(line.slice(0, 76)); line = line.slice(76); }
            else { out.push(line.slice(0, cut)); line = line.slice(cut + 1); }
        }
        out.push(line);
    }
    return out;
}

/**
 * api.map.reveal (API.md): premap_detect (detect.c) over a rectangle:
 * background and a boulder mapped, traps seen; then the squares in view
 * drawn again.
 */
function* reveal(W, x1, y1, x2, y2) {
    const { cptr, FLD, NHC, c, d } = W;
    W.need(x1, y1, 'api.map.reveal'); W.need(x2, y2, 'api.map.reveal');
    if (x1 > x2 || y1 > y2) throw new TypeError('api.map.reveal: empty rectangle');
    for (let x = x1; x <= x2; x++) for (let y = y1; y <= y2; y++) {
        const rm = W.rm(x, y), flags = cptr.add(rm, FLD.rm_flags); // flags: doormask or wall_info, 5 bits
        if (W.typ(x, y) === NHC.STONE && (cptr.ldBits(flags, 0, 5, 0) & (W_NONDIGGABLE | W_NONPASSWALL))) continue; // skip_premap_detect
        cptr.st1o(rm, FLD.rm_seenv, SVALL);
        if (!W.test(NHC.EXT_T_CANSEE, x, y)) cptr.stBits(cptr.add(rm, FLD.rm_waslit), 7, 1, 0, 1);
        if (W.typ(x, y) === NHC.SDOOR) cptr.stBits(flags, 0, 5, 0, 0);
        yield* c.display.map_background(x, y, 1);
        const boulder = c.invent.sobj_at(NHC.BOULDER, x, y);
        if (boulder) yield* c.display.map_object(boulder, 1);
    }
    for (let t = cptr.ldPtro(d.gf, 0); t; t = cptr.ldPtro(t, 0)) { // gf.ftrap, then ntrap
        const tx = cptr.ldI16o(t, FLD.trap_tx), ty = cptr.ldI16o(t, FLD.trap_ty);
        if (tx < x1 || tx > x2 || ty < y1 || ty > y2) continue;
        cptr.stBits(cptr.add(t, FLD.trap_tseen), 5, 1, 0, 1);
        yield* c.display.map_trap(t, 1);
    }
    const [hx, hy] = W.heroAt();
    for (let x = x1; x <= x2; x++) for (let y = y1; y <= y2; y++)
        if (W.test(NHC.EXT_T_CANSEE, x, y) || (x === hx && y === hy)) yield* c.display.newsym(x, y);
}

/** api.map.setDescription (API.md): a map description changed in play, then drawn. */
function* setDescription(host, x, y, text, color, glyph) {
    const W = host.world;
    W.need(x, y, 'api.map.setDescription');
    const level = host.levelDescriptions(W.c.dungeon.ledger_no(W.cptr.add(W.d.u, W.FLD.you_uz)));
    const key = `${x},${y}`, old = level.get(key);
    if (text === null) {
        if (color != null || glyph != null) throw new TypeError('api.map.setDescription: clearing takes no color or glyph');
        if (!old) return false;
        level.delete(key);
    } else {
        if (typeof text !== 'string' || !text || text.length > 160 || /[\0\r\n]/.test(text)) throw new TypeError('api.map.setDescription: bad text');
        const d = host.description({ text, glyph: glyph ?? undefined, color: color ?? undefined });
        if (old && old.text === d.text && old.glyph === d.glyph && old.color === d.color) return false;
        level.set(key, d);
    }
    yield* W.c.display.newsym(x, y);
    return true;
}

/**
 * api.map.setStructure (API.md): a wall, bars or door built at (x, y),
 * never over the hero, a monster or an object (lock.c obstructed()).
 */
function* setStructure(host, x, y, kind) {
    const W = host.world, { cptr, FLD, NHC, c } = W;
    const KINDS = { 'vertical wall': [NHC.VWALL, 0], 'horizontal wall': [NHC.HWALL, 0], 'iron bars': [NHC.IRONBARS, 0],
        'secret door': [NHC.SDOOR, 0], 'closed door': [NHC.DOOR, D_CLOSED], 'locked door': [NHC.DOOR, D_LOCKED], 'open door': [NHC.DOOR, D_ISOPEN] };
    W.need(x, y, 'api.map.setStructure');
    if (!(kind in KINDS)) throw new TypeError(`api.map.setStructure: no kind '${kind}'`);
    const [typ, mask] = KINDS[kind], rm = W.rm(x, y), cur = W.typ(x, y), [hx, hy] = W.heroAt();
    const hero = hx === x && hy === y, mon = c.display.ext_m_at(x, y), objs = W.objectsAt(x, y);
    const doormask = () => cptr.ldBits(cptr.add(rm, FLD.rm_flags), 0, 5, 0);
    if (![NHC.STONE, NHC.VWALL, NHC.HWALL, NHC.SDOOR, NHC.DOOR, NHC.IRONBARS, NHC.ROOM, NHC.CORR, NHC.POOL, NHC.MOAT].includes(cur)) return false;
    if ((cur === NHC.POOL || cur === NHC.MOAT) && (hero || mon || objs || host.floatAt(x, y))) return false;
    if (cur === typ && doormask() === mask) return false;
    if (kind !== 'open door' && (hero || objs || (mon && !disguisedAsFurniture(W, mon)))) {
        if (mon && !objs && !hero && !W.test(NHC.EXT_T_SPOTMON, x, y)) yield* c.display.map_invisible(x, y);
        return false;
    }
    yield* c.mkmaze.set_levltyp(x, y, typ);
    cptr.stBits(cptr.add(rm, FLD.rm_flags), 0, 5, 0, mask);
    const wall = (px, py) => W.onMap(px, py) && W.typ(px, py) !== NHC.STONE && W.typ(px, py) <= NHC.DBWALL;
    const horizontal = typ === NHC.HWALL || ((typ === NHC.DOOR || typ === NHC.SDOOR)
        && (wall(x - 1, y) || wall(x + 1, y)) && !(wall(x, y - 1) && wall(x, y + 1)));
    cptr.stBits(cptr.add(rm, FLD.rm_horizontal), 5, 1, 0, horizontal ? 1 : 0);
    yield* c.vision.recalc_block_point(x, y);
    yield* c.vision.vision_recalc(0);  // a full recalculation
    yield* c.display.newsym(x, y);
    return true;
}

/** A mimic disguised as furniture or an object does not obstruct a door (lock.c obstructed). */
function disguisedAsFurniture(W, mon) {
    const M_AP_FURNITURE = 1, M_AP_OBJECT = 2;
    const ap = W.cptr.ld1uo(mon, W.FLD.monst_m_ap_type);
    return ap === M_AP_FURNITURE || ap === M_AP_OBJECT;
}

/**
 * api.map.setTerrain (API.md): floor, pool or moat made of convertible
 * terrain, with NetHack's own water handling (liquid_flow, pooleffects,
 * minliquid), which may draw.
 */
function* setTerrain(W, x, y, kind) {
    const { cptr, FLD, NHC, c, d } = W;
    W.need(x, y, 'api.map.setTerrain');
    const typ = { floor: NHC.ROOM, pool: NHC.POOL, moat: NHC.MOAT }[kind];
    if (typ === undefined) throw new TypeError(`api.map.setTerrain: no kind '${kind}'`);
    const cur = W.typ(x, y);
    if (cur === typ || ![NHC.STONE, NHC.ROOM, NHC.CORR, NHC.POOL, NHC.MOAT, NHC.VWALL, NHC.HWALL].includes(cur)) return false;
    const rm = W.rm(x, y), [hx, hy] = W.heroAt(), mon = c.display.ext_m_at(x, y);
    yield* c.mkmaze.set_levltyp(x, y, typ);
    cptr.stBits(cptr.add(rm, FLD.rm_flags), 0, 5, 0, 0);
    cptr.stBits(cptr.add(rm, FLD.rm_horizontal), 5, 1, 0, 0);
    yield* c.vision.recalc_block_point(x, y);
    cptr.stI32o(d.gv, FLD.instance_globals_v_vision_full_recalc, 1);
    if (typ !== NHC.ROOM) yield* c.dig.liquid_flow(x, y, typ, null, null);
    else if (hx === x && hy === y) yield* c.hack.pooleffects(0);
    else if (mon) yield* c.mon.minliquid(mon);
    yield* c.vision.vision_recalc(0);
    yield* c.display.newsym(x, y);
    return true;
}
