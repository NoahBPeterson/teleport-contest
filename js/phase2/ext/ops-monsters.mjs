// ops-monsters.mjs — api.monster.*, the operations on a module's own actors
// (phase2/extensions/API.md §5 "Monster Operations").
//
// An actor is a live monster of one of the calling module's types on the
// hero's level (transfer also reaches one already migrating). Each
// operation runs NetHack's own functions (makemon, tamedog, mongone, relobj,
// mpickobj, monflee, migrate_to_level, ...), so its random draws and
// messages are the game's.

import { cjob } from './bridge.mjs';
import { findObjectType } from './content.mjs';
import { findObject, placeOf, reweigh, objBit, OBJ_FLOOR, OBJ_INVENT } from './ops-objects.mjs';

// hack.h makemon() and goodpos() flags; dungeon.h MIGR_EXACT_XY
const NO_MINVENT = 0x1, MM_ANGRY = 0x20, MM_NOMSG = 0x20000, GP_AVOID_MONPOS = 0x1000000;
const MIGR_EXACT_XY = 2;

/**
 * api.monster for module `mod` (merged into host.api(mod) by ops.mjs
 * runtimeOps). Queries return views at once; effects return promises run as
 * C jobs on the engine's stack (bridge.mjs cjob).
 */
export function monsterOps(host, mod) {
    const w = () => host.world;
    /** The monster type of `id` if the calling module declared it. */
    const ownType = (id) => { const t = host.types.monsters.get(id); return t?.owner === mod ? t : null; };
    const owned = (m) => host.types.byIndex.get(`monsters:${w().cptr.ldI32o(w().cptr.ldPtro(m, w().FLD.monst_data), w().FLD.permonst_pmidx)}`)?.owner === mod;
    /** The calling module's live actor `mid` on the hero's level, or null. */
    const actor = (mid) => { const m = w().monByMid(mid); return m && owned(m) ? m : null; };
    /** An inventory spec's object, made as api.createObject makes one (mksobj(otyp, FALSE, FALSE), 0 extra RNG). */
    const otypOf = (spec) => {
        const t = host.types.objects.get(spec?.id);
        const otyp = t ? t.index : findObjectType(host.graph, w().c, spec?.id);
        if (otyp < 0) throw new TypeError(`api.monster.create: no object type '${spec?.id}'`);
        return otyp;
    };
    const job = (fn) => cjob(fn);
    return {
        /** current(mid): the actor's view with hit points. */
        current(mid) {
            const W = w(), m = actor(mid);
            return m ? { ...W.monView(m), hp: W.cptr.ldI32o(m, W.FLD.monst_mhp), max_hp: W.cptr.ldI32o(m, W.FLD.monst_mhpmax) } : null;
        },
        /** name(mid, text): christen_monst, then its square redrawn. */
        name: (mid, text) => job(function* () {
            const W = w(), m = actor(mid);
            if (!m || typeof text !== 'string' || !text) return false;
            yield* W.c.do_name.christen_monst(m, W.cptr.lit(text));
            yield* W.c.display.newsym(W.cptr.ldI16o(m, W.FLD.monst_mx), W.cptr.ldI16o(m, W.FLD.monst_my));
            return true;
        }),
        /**
         * create({id, peaceful, tame, inventory}, x, y): goodpos first (a
         * blocked square: null, 0 RNG), then makemon with no gear, taming,
         * and the inventory (API.md "create").
         */
        create(spec, x, y) {
            const W = w(), { cptr, FLD, c } = W, type = ownType(spec?.id);
            if (!type) throw new TypeError(`api.monster.create: '${spec?.id}' is not one of the module's monster types`);
            W.need(x, y, 'api.monster.create');
            const items = (spec.inventory ?? []).map((item) => ({ ...item, otyp: otypOf(item) }));
            return job(function* () {
                const data = cptr.add(c.monst.mons, type.index * FLD.sizeof_permonst);
                const probe = cptr.alloc(FLD.sizeof_monst);   // goodpos() reads only its type and place
                cptr.stPtro(probe, FLD.monst_data, data);
                if (!(yield* c.teleport.goodpos(x, y, probe, GP_AVOID_MONPOS))) return null;
                const m = yield* c.makemon.makemon(data, x, y, NO_MINVENT | MM_NOMSG | (spec.peaceful === false ? MM_ANGRY : 0));
                if (!m) return null;
                if (spec.tame === true) {
                    if (!(yield* c.dog.tamedog(m, null, 0))) { yield* c.mon.mongone(m); return null; }
                } else if (spec.peaceful === true) {
                    cptr.stBits(cptr.add(m, FLD.monst_mpeaceful), 1, 1, 0, 1);
                    c.makemon.set_malign(m);
                }
                for (const item of items) {
                    const o = yield* c.mkobj.mksobj(item.otyp, 0, 0);
                    if (item.quantity !== undefined) cptr.stI64o(o, FLD.obj_quan, BigInt(item.quantity));
                    if (item.spe !== undefined) cptr.st1o(o, FLD.obj_spe, item.spe);
                    if (item.buc !== undefined) { objBit(W, o, 'blessed', item.buc === 'blessed'); objBit(W, o, 'cursed', item.buc === 'cursed'); }
                    cptr.stI32o(o, FLD.obj_owt, yield* c.mkobj.weight(o));
                    yield* c.steal.mpickobj(m, o);
                }
                return W.monView(m);
            });
        },
        /** remove(mid, drop): mongone, after relobj when drop is true. */
        remove: (mid, drop) => job(function* () {
            const W = w(), m = actor(mid);
            if (!m) return false;
            if (drop === true) yield* W.c.steal.relobj(m, 1, 0);
            yield* W.c.mon.mongone(m);
            return true;
        }),
        /** inventory(mid): its top-level items in minvent order. */
        inventory(mid) {
            const W = w(), m = actor(mid), out = [];
            for (let o = m ? W.cptr.ldPtro(m, W.FLD.monst_minvent) : null; o; o = W.cptr.ldPtro(o, 0)) out.push(W.objView(o));
            return out;
        },
        /** stow(mid, oid, containerOid): one pack item into a pack container (add_to_container). */
        stow: (mid, oid, containerOid) => job(function* () {
            const W = w(), { cptr, FLD, NHC, c } = W, m = actor(mid);
            if (!m || oid === containerOid) return false;
            const pack = [];
            for (let o = cptr.ldPtro(m, FLD.monst_minvent); o; o = cptr.ldPtro(o, 0)) pack.push(o);
            const id = (o) => cptr.ldI32o(o, FLD.obj_o_id) >>> 0;
            const item = pack.find((o) => id(o) === oid), box = pack.find((o) => id(o) === containerOid);
            if (!item || !box) return false;
            const otyp = cptr.ldI16o(box, FLD.obj_otyp), boxType = host.types.byIndex.get(`objects:${otyp}`);
            const container = (otyp >= NHC.LARGE_BOX && otyp <= NHC.BAG_OF_TRICKS) || boxType?.isBox; // Is_container
            if (!container || otyp === NHC.BAG_OF_TRICKS
                || boxType?.spec.holds === false || cptr.ldI64o(item, FLD.obj_owornmask)) return false;
            yield* c.mkobj.obj_extract_self(item);
            yield* c.mkobj.add_to_container(box, item);
            cptr.stI32o(box, FLD.obj_owt, yield* c.mkobj.weight(box));
            yield* c.display.newsym(cptr.ldI16o(m, FLD.monst_mx), cptr.ldI16o(m, FLD.monst_my));
            return true;
        }),
        /** take(mid, oid): from the hero (or her containers) or this level's floor (or its containers) into its pack. */
        take: (mid, oid) => job(function* () {
            const W = w(), { cptr, FLD, c } = W, m = actor(mid);
            const o = m && findObject(W, oid);
            if (!o || cptr.ldI64o(o, FLD.obj_owornmask)) return false;
            const { where, containers } = placeOf(W, o);
            if (where === OBJ_INVENT && !containers.length) yield* c.invent.freeinv(o);
            else if (where === OBJ_INVENT || where === OBJ_FLOOR) {
                const [ox, oy] = [cptr.ldI16o(o, FLD.obj_ox), cptr.ldI16o(o, FLD.obj_oy)];
                yield* c.mkobj.obj_extract_self(o);
                if (containers.length) yield* reweigh(W, containers);
                else yield* c.display.newsym(ox, oy);
            } else return false;
            yield* c.steal.mpickobj(m, o);
            return true;
        }),
        /** anger(mid): a peaceful, untame actor turns hostile (set_malign), silently. */
        anger: (mid) => job(function* () {
            const W = w(), { cptr, FLD } = W, m = actor(mid);
            if (!m || cptr.ld1so(m, FLD.monst_mtame) || !cptr.ldBits(cptr.add(m, FLD.monst_mpeaceful), 1, 1, 0)) return false;
            cptr.stBits(cptr.add(m, FLD.monst_mpeaceful), 1, 1, 0, 0);
            W.c.makemon.set_malign(m);
            return true;
        }),
        /** flee(mid, turns): monflee(mon, turns, TRUE, FALSE). */
        flee: (mid, turns) => job(function* () {
            const m = actor(mid);
            if (!m || !Number.isInteger(turns) || turns < 1 || turns > 127) return false;
            yield* w().c.monmove.monflee(m, turns, 1, 0);
            return true;
        }),
        /**
         * transfer(mid, levelId, x, y): off this level by native migration
         * to exactly (x, y) there; one already migrating is redirected.
         */
        transfer: (mid, where, x, y) => job(function* () {
            const W = w(), { cptr, FLD, c, d } = W;
            const dest = W.dLevel(where, 'api.monster.transfer');
            if (!W.onMap(x, y)) return false;
            const m = actor(mid);
            if (m) {
                const cc = cptr.alloc(FLD.sizeof_coord);
                cptr.stI16o(cc, 0, x); cptr.stI16o(cc, 2, y);
                yield* c.dog.migrate_to_level(m, c.dungeon.ledger_no(W.cLevel(dest)), MIGR_EXACT_XY, cc);
                return true;
            }
            for (let mm = cptr.ldPtro(d.gm, FLD.instance_globals_m_migrating_mons); mm; mm = cptr.ldPtro(mm, 0)) {
                if ((cptr.ldI32o(mm, FLD.monst_m_id) >>> 0) !== mid || !owned(mm)) continue;
                // migrate_to_level's overloads: mux/muy the level, mtrack[1] the square, mtrack[0].x the mode
                cptr.stI16o(mm, FLD.monst_mux, dest.dnum);
                cptr.stI16o(mm, FLD.monst_muy, dest.dlevel);
                cptr.stI16o(mm, FLD.monst_mtrack + 4, x);
                cptr.stI16o(mm, FLD.monst_mtrack + 6, y);
                cptr.stI16o(mm, FLD.monst_mtrack, MIGR_EXACT_XY);
                return true;
            }
            return false;
        }),
    };
}
