// ops-objects.mjs — the object operations of the runtime api
// (phase2/extensions/API.md §5 "Core & Inventory Operations":
// api.createObject, api.consume, api.setLock, api.markPrize, api.sendObject).
//
// Each one finds its object by o_id where the spec says it may be, then runs
// NetHack's own functions on it (mksobj, oname, hold_another_object, useup,
// add_to_migration, ...), so messages and random draws are the game's.

import { cjob } from './bridge.mjs';
import { findObjectType } from './content.mjs';

// obj.h obj->where; hack.h ONAME_*; dungeon.h MIGR_*; prop.h worn bits
const OBJ_FLOOR = 1, OBJ_CONTAINED = 2, OBJ_INVENT = 3, OBJ_MINVENT = 4, OBJ_BURIED = 6;
const ONAME_LEVEL_DEF = 0x20, ONAME_KNOW_ARTI = 0x100;
const MIGR_RANDOM = 0, MIGR_NOBREAK = 1024;
const W_WEAPONS = 0x100 | 0x200 | 0x400;          // W_WEP | W_SWAPWEP | W_QUIVER: useup unwields these
// The obj bitfield bytes (obj.h): byte 56 cursed, blessed; 57 known, dknown,
// bknown, rknown, cknown, lknown, tknown, nomerge; 58 ..., olocked, obroken, otrapped
const BIT = { cursed: [56, 0], blessed: [56, 1], known: [57, 0], dknown: [57, 1], rknown: [57, 3], lknown: [57, 5],
    nomerge: [57, 7], olocked: [58, 5], obroken: [58, 6], otrapped: [58, 7] };
// struct arti_info bits (artifact.h): exists, found, then one origin bit each
const ARTI_EXISTS = 1, ARTI_FOUND = 2;

/** Read or write one obj bitfield (BIT). */
export const objBit = (W, o, name, v) => {
    const [off, bit] = BIT[name], p = W.cptr.add(o, off);
    if (v === undefined) return W.cptr.ldBits(p, bit, 1, 0);
    W.cptr.stBits(p, bit, 1, 0, v ? 1 : 0);
};

/**
 * Object `oid` where an operation may look for it: in the hero's pack, on
 * the current level's floor, buried there, or in a monster's pack, each at
 * any depth inside containers. Null when it is in none of them.
 */
export function findObject(W, oid, { hero = true, floor = true, buried = false, monsters = false } = {}) {
    const { cptr, FLD, d } = W;
    const level = cptr.add(d.svl, FLD.instance_globals_saved_l_level);
    const hit = typeof oid === 'function' ? oid : (o) => (cptr.ldI32o(o, FLD.obj_o_id) >>> 0) === oid; // an oid or a test
    const search = (chain) => {
        for (let o = chain; o; o = cptr.ldPtro(o, 0)) {
            if (hit(o)) return o;
            const inner = search(cptr.ldPtro(o, FLD.obj_cobj));
            if (inner) return inner;
        }
        return null;
    };
    const chains = [];
    if (hero) chains.push(cptr.ldPtro(d.gi, FLD.instance_globals_i_invent));
    if (floor) chains.push(W.fobj());
    if (buried) chains.push(cptr.ldPtro(level, FLD.dlevel_t_buriedobjlist));
    if (monsters) for (const m of W.monsters()) if (W.live(m)) chains.push(cptr.ldPtro(m, FLD.monst_minvent));
    for (const chain of chains) { const o = search(chain); if (o) return o; }
    return null;
}

/** Where an object is: its obj->where, and the outermost container holding it (or itself). */
export function placeOf(W, o) {
    const { cptr, FLD } = W;
    const containers = [];
    let top = o;
    while (cptr.ld1uo(top, FLD.obj_where) === OBJ_CONTAINED) { top = cptr.ldPtro(top, 8); containers.push(top); } // ocontainer
    return { where: cptr.ld1uo(top, FLD.obj_where), top, containers };
}

/** After a change inside containers: their weights, innermost first, and the pack if carried. */
export function* reweigh(W, containers) {
    const { cptr, FLD, c } = W;
    for (const box of containers) cptr.stI32o(box, FLD.obj_owt, yield* c.mkobj.weight(box));
    const top = containers.at(-1);
    if (top && cptr.ld1uo(top, FLD.obj_where) === OBJ_INVENT) yield* c.invent.update_inventory();
}

/** artiexist[a] (artifact.c), a 16-bit word of arti_info bits. */
const artiExist = (W, a, v) => {
    const p = W.cptr.add(W.c.artifact.ext_artifact_table(1), a * W.FLD.sizeof_arti_info);
    if (v === undefined) return W.cptr.ldU16o(p, 0);
    W.cptr.stI16o(p, 0, v);
};

/** api.createObject's explicit fields on a new object: quantity, spe, buc (0 RNG). */
function applyFields(W, o, { quantity, spe, buc }) {
    const { cptr, FLD } = W;
    if (quantity !== undefined) cptr.stI64o(o, FLD.obj_quan, BigInt(quantity));
    if (spe !== undefined) cptr.st1o(o, FLD.obj_spe, spe);
    if (buc !== undefined) {
        objBit(W, o, 'blessed', buc === 'blessed');
        objBit(W, o, 'cursed', buc === 'cursed');
    }
}

/** The object operations of one module's api. */
export function objectOps(host, mod) {
    const w = () => host.world;
    const ownBox = (o) => {
        const t = host.types.byIndex.get(`objects:${w().cptr.ldI16o(o, w().FLD.obj_otyp)}`);
        return t?.owner === mod && t.isBox;
    };
    return {
        /**
         * mksobj(otyp, FALSE, FALSE) with explicit fields, made an artifact if
         * asked, then placed at (x, y) or given to the hero as a written scroll
         * is (API.md "api.createObject").
         */
        createObject(spec, x, y) {
            const W = w(), { cptr, FLD, NHC, c } = W;
            const type = host.types.objects.get(spec?.id);
            const otyp = type ? type.index : findObjectType(host.graph, c, spec?.id);
            if (otyp < 0 || otyp === undefined) throw new TypeError(`api.createObject: no object type '${spec?.id}'`);
            const arti = spec.artifact === undefined ? null : host.types.artifacts.get(spec.artifact);
            if (spec.artifact !== undefined && arti?.owner !== mod) throw new TypeError(`api.createObject: no artifact '${spec.artifact}'`);
            if (x !== undefined) W.need(x, y, 'api.createObject');
            return cjob(function* () {
                const o = yield* c.mkobj.mksobj(otyp, 0, 0);
                applyFields(W, o, spec);
                for (const b of ['olocked', 'obroken', 'otrapped']) objBit(W, o, b, 0); // a box is unlocked and untrapped
                if (arti) {
                    const bits = artiExist(W, arti.index);
                    const kept = (bits & ARTI_EXISTS) && !(bits >> 2); // exists, no origin: kept by api.consume
                    if ((bits & ARTI_EXISTS) && !kept) { yield* c.shk.obfree(o, null); return null; }
                    if (kept) artiExist(W, arti.index, 0);
                    yield* c.do_name.oname(o, cptr.lit(arti.spec.name), ONAME_LEVEL_DEF | ONAME_KNOW_ARTI);
                    for (const b of ['dknown', 'known', 'rknown']) objBit(W, o, b, 1);
                    yield* c.artifact.discover_artifact(arti.index);
                }
                cptr.stI32o(o, FLD.obj_owt, yield* c.mkobj.weight(o));
                if (x !== undefined) {
                    yield* c.mkobj.place_object(o, x, y);
                    yield* c.display.newsym(x, y);
                    return W.objView(o);
                }
                const held = yield* c.invent.hold_another_object(o, cptr.lit('Oops!  %s out of your grasp!'),
                    yield* c.objnam.The(yield* c.objnam.aobjnam(o, cptr.lit('slip'))), null);
                return held && cptr.ld1uo(held, FLD.obj_where) === OBJ_INVENT ? W.objView(held) : null;
            });
        },
        /**
         * Use up one of object oid: carried, in a container carried or on
         * the floor, or on the floor; a module artifact lives on, kept by its
         * module (API.md "api.consume").
         */
        consume: (oid) => cjob(function* () {
            const W = w(), { cptr, FLD, c } = W;
            const o = findObject(W, oid);
            if (!o) return false;
            const { where, containers } = placeOf(W, o);
            if (where === OBJ_INVENT && !containers.length && (Number(cptr.ldI64o(o, FLD.obj_owornmask)) & ~W_WEAPONS)) return false;
            const a = cptr.ld1so(o, FLD.obj_oartifact), kept = a > W.NHC.NROFARTIFACTS ? artiExist(W, a) & (ARTI_EXISTS | ARTI_FOUND) : 0;
            if (containers.length) {
                if (Number(cptr.ldI64o(o, FLD.obj_quan)) > 1) {
                    cptr.stI64o(o, FLD.obj_quan, cptr.ldI64o(o, FLD.obj_quan) - 1n);
                    cptr.stI32o(o, FLD.obj_owt, yield* c.mkobj.weight(o));
                } else {
                    yield* c.mkobj.obj_extract_self(o);
                    yield* c.shk.obfree(o, null);
                }
                yield* reweigh(W, containers);
            } else if (where === OBJ_INVENT) yield* c.invent.useup(o);
            else if (where === OBJ_FLOOR) {
                const [ox, oy] = [cptr.ldI16o(o, FLD.obj_ox), cptr.ldI16o(o, FLD.obj_oy)];
                yield* c.invent.useupf(o, 1n);
                yield* c.display.newsym(ox, oy);
            } else return false;
            if (kept) artiExist(W, a, kept); // exists and found, no origin
            return true;
        }),
        /** A module box's lock, wherever the box is (API.md "api.setLock"). */
        setLock(oid, lock, known) {
            if (!['locked', 'unlocked', 'broken'].includes(lock)) throw new TypeError(`api.setLock: no lock '${lock}'`);
            if (known !== undefined && known !== null && typeof known !== 'boolean') throw new TypeError('api.setLock: known must be a boolean');
            return cjob(function* () {
                const W = w(), { cptr, FLD, c } = W;
                const o = findObject(W, oid, { buried: true, monsters: true });
                if (!o || !ownBox(o)) return false;
                objBit(W, o, 'olocked', lock === 'locked');
                objBit(W, o, 'obroken', lock === 'broken');
                if (known != null) objBit(W, o, 'lknown', known);
                const { where, top } = placeOf(W, o);
                if (where === OBJ_INVENT) yield* c.invent.update_inventory();
                if (where === OBJ_FLOOR) yield* c.display.newsym(cptr.ldI16o(top, FLD.obj_ox), cptr.ldI16o(top, FLD.obj_oy));
                return true;
            });
        },
        /** The branch's prize, as Sokoban's bag or amulet (API.md "api.markPrize"). */
        markPrize(oid) {
            const W = w(), { cptr, FLD, NHC, d } = W;
            const achieveo = cptr.add(d.svc, FLD.context_info_achieveo);  // svc.context.achieveo
            if (!host.branch || mod.definition !== host.branch) return false;
            if (cptr.ldI32o(achieveo, FLD.achievement_tracking_soko_prize_oid)) return false;
            for (let i = 0; i < NHC.N_ACH; i++) if (cptr.ld1so(d.u, FLD.you_uachieved + i) === NHC.ACH_SOKO_PRIZE) return false;
            const o = findObject(W, oid, { buried: true, monsters: true });
            if (!o) return false;
            cptr.stI32o(achieveo, FLD.achievement_tracking_soko_prize_oid, oid);
            cptr.stI16o(achieveo, FLD.achievement_tracking_soko_prize_otyp, cptr.ldI16o(o, FLD.obj_otyp));
            objBit(W, o, 'nomerge', 1);
            return true;
        },
        /**
         * Send a floor object (or one inside a floor container) to another
         * level of the branch, as a trap door ships one (API.md "api.sendObject").
         */
        sendObject(oid, levelId) {
            const W = w(), { cptr, FLD, c } = W;
            if (!host.branch?.levels.some((lv) => lv.id === levelId)) throw new TypeError(`api.sendObject: no level '${levelId}'`);
            return cjob(function* () {
                const dest = W.dLevel(levelId, 'api.sendObject');
                if (levelId === W.heroView().level) return false;
                const o = findObject(W, oid, { hero: false });
                if (!o) return false;
                const { where, containers } = placeOf(W, o);
                if (where !== OBJ_FLOOR) return false;
                const [ox, oy] = [cptr.ldI16o(o, FLD.obj_ox), cptr.ldI16o(o, FLD.obj_oy)];
                yield* c.mkobj.obj_extract_self(o);
                yield* reweigh(W, containers);
                if (!containers.length) yield* c.display.newsym(ox, oy);
                yield* c.mkobj.add_to_migration(o);
                cptr.stI16o(o, FLD.obj_ox, dest.dnum);
                cptr.stI16o(o, FLD.obj_oy, dest.dlevel);
                cptr.stI64o(o, FLD.obj_owornmask, BigInt(MIGR_RANDOM | MIGR_NOBREAK));
                return true;
            });
        },
    };
}

export { OBJ_FLOOR, OBJ_INVENT, OBJ_MINVENT, OBJ_BURIED };
