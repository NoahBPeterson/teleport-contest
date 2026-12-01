// ops.mjs — the runtime api a module's callbacks use
// (phase2/extensions/API.md §1 "Semantic Entity Views", §5 "Runtime
// Queries and Effects").
//
// Views are plain copies read from C memory; nothing of the engine crosses
// into module code. Queries run at once (the engine is paused inside a hook,
// so its memory is still). Effects that run C code return promises: they are
// queued as jobs on the engine's stack (bridge.mjs cjob), so a --More-- or a
// prompt inside one waits for keys like any native one.

import { cjob } from './bridge.mjs';
import { permuteRectangles } from './permute.mjs';

const CLASS_SYMBOLS = ']' + ')[="(%!?+/$*`0_.'; // def_oc_syms[oclass].sym
const OBJ_FLOOR = 1;                          // obj.h obj->where
const COLNO = 80, ROWNO = 21;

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
        objView(o) {
            const otyp = cptr.ldI16o(o, FLD.obj_otyp), row = cptr.add(c.objects.objects, otyp * FLD.sizeof_objclass);
            const id = str(cptr.ldPtro(c.objects.obj_descr, cptr.ldI16o(row, 0) * FLD.sizeof_objdescr));
            const oextra = cptr.ldPtro(o, FLD.obj_oextra), bits = cptr.add(o, FLD.obj_olocked);
            return {
                oid: cptr.ldI32o(o, FLD.obj_o_id) >>> 0, id,
                type: otyp >= NHC.NUM_OBJECTS ? typeName(otyp, 'objects', id) : id,
                quantity: cptr.ldI32o(o, FLD.obj_quan),
                class: CLASS_SYMBOLS[cptr.ld1so(o, FLD.obj_oclass)] ?? '',
                material: str(cptr.ldPtro(d.materialnm, cptr.ldBits(cptr.add(row, FLD.objclass_oc_material), 3, 5, 0) * 8)),
                called: oextra ? str(cptr.ldPtro(oextra, 0)) : null,  // oextra->oname
                eroded: cptr.ldBits(cptr.add(o, FLD.obj_oeroded), 0, 2, 0),
                artifact: null,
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
 */
export function runtimeOps(host) {
    const w = () => host.world;
    const job = (fn) => cjob(fn);
    return {
        hero: (oid) => w().heroView(oid),
        moves: () => Number(w().cptr.ldI64o(w().d.svm, w().FLD.instance_globals_saved_m_moves)),
        displayRn2: (n) => w().c.rnd.rn2_on_display_rng(n),
        // (every living monster; the canspotmon filter comes with plan P4)
        monsters: () => w().monsters().filter(w().live).map(w().monView),
        monsterAt: (x, y) => { const m = w().onMap(x, y) ? w().c.display.ext_m_at(x, y) : null; return m ? w().monView(m) : null; },
        monster: {
            current: (mid) => { const m = w().monByMid(mid); return m ? w().monView(m) : null; },
        },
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
        /** teleds(x, y) (API.md "api.teleport"); the no-argument form comes with plan P4. */
        teleport: (...at) => job(function* () {
            const { NHC, c } = w();
            if (!at.length) throw new TypeError('api.teleport(): not supported yet');
            const [x, y] = at;
            w().need(x, y, 'api.teleport');
            if (!w().test(NHC.EXT_T_ACCESSIBLE, x, y) || c.display.ext_m_at(x, y)) return false;
            yield* c.teleport.teleds(x, y, 0);
            return true;
        }),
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
        },
    };
}

/** remove_monster(x, y): level.monsters[x][y] = 0 */
function removeMonster(w, x, y) {
    const { cptr, FLD, d } = w;
    cptr.stPtro(cptr.add(d.svl, FLD.instance_globals_saved_l_level), FLD.dlevel_t_monsters + (x * ROWNO + y) * 8, null);
}

