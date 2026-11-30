// objects.mjs — the Object record (phase2/state/FIELDS.md 7) and object keys.
//
// entities.mjs decides which document holds each object and asks this module
// for its record. objectRecord(ctx, obj) writes a complete Object for any
// struct obj: its placement comes from the object's own `where` and owner
// pointers, and `contents` lists the ids of a container's cobj chain in chain
// order, so entities.mjs only has to emit those contained objects (with their
// own records, placement `contained`) in the same document. References to the
// owning container, monster or shopkeeper are written as same-document refs
// (`#/entities/...`); a leash's leashed monster is always on the current level.

import { monsterKey, monsterRecord } from './monsters.mjs';
import { currentLedger } from './level.mjs';

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['artifact', 'read'];

/** "object:<o_id>" */
export function objectId(cs, obj) { return `object:${cs.u32(obj, cs.FLD.obj_o_id)}`; }

/** Class words that xname() (objnam.c) puts before a type name ("ring of ..."), by oc_class:
 *  RING_CLASS, POTION_CLASS, SCROLL_CLASS, SPBOOK_CLASS, WAND_CLASS. */
const CLASS_WORDS = { 4: 'ring', 8: 'potion', 9: 'scroll', 10: 'spellbook', 11: 'wand' };

/**
 * The ruleset key of object type otyp: enum `object`, or enum
 * `objectAppearance` for the nameless scroll-label and wand-appearance slots
 * ("scroll appearance: FOOBIE BLETCH"). Built like xname(): rings, potions,
 * scrolls, spellbooks (but the novel) and wands get "<class> of <name>",
 * except the generic placeholders; SLIME_MOLD's C name "fruit" is its key
 * "slime mold".
 */
export function objectKey(cs, otyp) {
    const N = cs.NHC;
    const name = cs.objectName(otyp);
    const word = CLASS_WORDS[cs.i8(cs.objclass(otyp), cs.FLD.objclass_oc_class)];
    // a slot keeps its own description, obj_descr[otyp], whatever oc_descr_idx it was shuffled to
    if (!name) return `${word} appearance: ${cs.strField(cs.elem(cs.obj_descr, otyp, cs.FLD.sizeof_objdescr), cs.FLD.objdescr_oc_descr)}`;
    if (otyp === N.SLIME_MOLD) return 'slime mold';
    return word && otyp > N.LAST_GENERIC && otyp !== N.SPE_NOVEL ? `${word} of ${name}` : name;
}

/** The ruleset key (enum `material`) of material index mat: materialnm[mat] (decl.c). */
export function materialKey(cs, mat) { return cs.cstr(cs.ptr(cs.decl.materialnm, mat * 8)); }

/** obj->where (OBJ_FREE .. OBJ_DELETED, obj.h) as ObjectPlacement.kind; OBJ_LUAFREE is a freed object too. */
const PLACEMENTS = ['free', 'floor', 'contained', 'hero-inventory', 'monster-inventory', 'migrating', 'buried', 'shop-bill', 'deleted', 'deleted'];
/** obj->how_lost (LOST_NONE .. LOST_EXPLODING, obj.h) as enum objectLossReason. */
const LOSS_REASONS = ['none', 'other', 'dropped', 'stolen', 'destroyed'];
/** Migration destination codes MIGR_RANDOM .. MIGR_WITH_HERO (dungeon.h) as enum migrationArrival. */
const ARRIVALS = ['random location', 'approximate coordinates', 'exact coordinates', 'up stairs', 'down stairs',
    'up ladder', 'down ladder', 'branch stairs', 'magic portal', 'with hero'];
/** The M2_* trait bits (monflag.h) of a MIGR_TO_SPECIES object's migr_species mask, as enum migrationTrait in registry order. */
const MIGRATION_TRAITS = [['undead', 2], ['werecreature', 4], ['human', 8], ['elf', 16], ['dwarf', 32],
    ['gnome', 64], ['orc', 128], ['demon', 256], ['giant', 8192]];
/** Corpse/statue/figurine gender, spe & CORPSTAT_GENDER (CORPSTAT_RANDOM .. CORPSTAT_NEUTER, hack.h), as enum gender. */
const GENDERS = ['unspecified', 'female', 'male', 'neuter'];
/** Tin varieties: tintxts[] (eat.c) as enum tinPreparation. */
const TIN_PREPARATIONS = ['rotten', 'homemade', 'soup', 'french fried', 'pickled', 'boiled', 'smoked', 'dried',
    'deep fried', 'szechuan', 'broiled', 'stir fried', 'sauteed', 'candied', 'pureed'];

/** The Object record of a struct obj. */
export function objectRecord(ctx, obj) {
    const { cs } = ctx;
    const F = cs.FLD, N = cs.NHC;
    const otyp = cs.i16(obj, F.obj_otyp);
    const flag = (off, bit) => cs.bit(obj, off, bit) === 1;
    const where = cs.u8(obj, F.obj_where);
    const migrating = where === 5; // OBJ_MIGRATING
    // a migrating object's owornmask holds its MIGR_* destination code
    const migration = migrating ? Number(cs.i64(obj, F.obj_owornmask)) : 0;
    const unmodeled = {};

    // lock, trap and broken bits only mean something for the types the registry names
    // (conditionSemantics): boxes, poisonable weapons (<= BEC_DE_CORBIN), the boulder, the unicorn horn
    const box = otyp === N.LARGE_BOX || otyp === N.CHEST;
    const hazardTypes = box || otyp === N.BOULDER
        || (cs.i8(obj, F.obj_oclass) === N.WEAPON_CLASS && otyp <= N.BEC_DE_CORBIN);
    const meaningful = (name, bit, applies) => {
        const set = flag(F[`obj_${name}`], bit);
        if (set && !applies) unmodeled[name] = 1;
        return set && applies;
    };
    const recharged = (cs.u8(obj, F.obj_recharged) >> 4) & 7;
    const condition = {
        primaryDamage: cs.u8(obj, F.obj_oeroded) & 3,
        secondaryDamage: (cs.u8(obj, F.obj_oeroded2) >> 2) & 3,
        damageProof: flag(F.obj_oerodeproof, 4),
        rechargeCount: recharged,
        onIce: otyp === N.CORPSE && recharged !== 0,
        locked: meaningful('olocked', 5, box),
        broken: meaningful('obroken', 6, box || otyp === N.UNICORN_HORN),
        hazardActive: meaningful('otrapped', 7, hazardTypes),
    };
    if (flag(F.obj_bypass, 3)) unmodeled.bypass = 1;

    // oextra: oname, omonst, omid (a glob's billing weight, else a historical monster id)
    const oextra = cs.ptr(obj, F.obj_oextra);
    const givenName = oextra && cs.strField(oextra, 0);
    const omonst = oextra && cs.ptr(oextra, F.oextra_omonst);
    const omid = oextra ? cs.u32(oextra, F.oextra_omid) : 0;
    const globby = flag(F.obj_globby, 0);
    const ghostly = flag(F.obj_ghostly, 5);
    const artifact = cs.i8(obj, F.obj_oartifact);

    const contents = [...cs.chain(cs.ptr(obj, F.obj_cobj), 0)].map((o) => objectId(cs, o));
    const extensions = {};
    const corpsenm = cs.i32(obj, F.obj_corpsenm);
    if (otyp === N.SADDLE && !migrating && corpsenm !== N.NON_PM) {
        extensions['org.nethack.saddle-carrier-history'] = { formerCarrier: `monster:${corpsenm}` };
    }

    return {
        id: objectId(cs, obj),
        type: objectKey(cs, otyp),
        placement: placement(ctx, obj, where, migration),
        position: where === 1 || where === 6 ? [cs.i16(obj, F.obj_ox), cs.i16(obj, F.obj_oy)] : null,
        quantity: cs.int64(obj, F.obj_quan),
        weight: cs.u32(obj, F.obj_owt),
        inventoryLetter: cs.u8(obj, F.obj_invlet) ? String.fromCharCode(cs.u8(obj, F.obj_invlet)) : '',
        artifact: artifact ? cs.cstr(cs.c.artifact.artiname(artifact)) : null,
        age: cs.int64(obj, F.obj_age),
        wornMask: migrating ? '0' : cs.int64(obj, F.obj_owornmask),
        propertiesMask: '0',
        nutritionRemaining: cs.u32(obj, F.obj_oeaten),
        timersAttached: cs.i16(obj, F.obj_timed),
        condition,
        blessed: flag(F.obj_blessed, 1),
        cursed: flag(F.obj_cursed, 0),
        knownExact: flag(F.obj_known, 0),
        knownDescription: flag(F.obj_dknown, 1),
        knownBuc: flag(F.obj_bknown, 2),
        knownErosionProof: flag(F.obj_rknown, 3),
        knownContents: flag(F.obj_cknown, 4),
        knownLock: flag(F.obj_lknown, 5),
        knownTrap: flag(F.obj_tknown, 6),
        unpaid: flag(F.obj_unpaid, 2),
        noCharge: flag(F.obj_no_charge, 3),
        lit: flag(F.obj_lamplit, 7),
        greased: flag(F.obj_greased, 1),
        globby,
        pickedUpPreviously: flag(F.obj_pickup_prev, 4),
        ghostly,
        lossReason: LOSS_REASONS[cs.u8(obj, F.obj_how_lost) & 7],
        nameSource: givenName === null ? 'none' : artifact ? 'artifact' : ghostly ? 'bones' : 'player',
        contents,
        ...typeState(ctx, obj, otyp, corpsenm, unmodeled),
        extra: {
            givenName,
            attachedMonster: omonst ? monsterRecord(ctx, omonst) : null,
            associatedIdentity: omid && !globby ? `monster:${omid}` : null,
            billingWeight: omid && globby ? omid : null,
        },
        extensions,
        unmodeledState: unmodeled,
    };
}

/** ObjectPlacement: the owner or location obj->where names (FIELDS.md 7.1). */
function placement(ctx, obj, where, migration) {
    const { cs } = ctx;
    const F = cs.FLD;
    const kind = PLACEMENTS[where];
    const owner = () => cs.ptr(obj, F.obj_v); // the vptrs union: ocontainer or ocarry
    switch (kind) {
        case 'floor': case 'buried':
            return { kind, level: `level:${currentLedger(ctx)}` };
        case 'contained':
            return { kind, container: { $ref: `#/entities/objects/${objectId(cs, owner())}` } };
        case 'monster-inventory':
            return { kind, monster: monsterRef(cs, owner()) };
        case 'shop-bill':
            return { kind, shopkeeper: monsterRef(cs, billingShopkeeper(cs, cs.u32(obj, F.obj_o_id))) };
        case 'migrating': {
            // ox/oy hold the destination dnum/dlevel (zero for loot that migrates to a species)
            const traits = migration & 4096 ? cs.i32(obj, F.obj_corpsenm) : 0; // MIGR_TO_SPECIES
            return {
                kind,
                destination: cs.i16(obj, F.obj_oy) ? levelAddress(cs, cs.i16(obj, F.obj_ox), cs.i16(obj, F.obj_oy)) : null,
                migrationOrigin: levelAddress(cs, cs.i16(obj, F.obj_omigr_from_dnum), cs.i16(obj, F.obj_omigr_from_dlevel)),
                arrival: ARRIVALS[migration & 0x3ff],
                doNotBreak: (migration & 1024) !== 0, // MIGR_NOBREAK
                doNotScatter: (migration & 2048) !== 0, // MIGR_NOSCATTER
                toSpecies: (migration & 4096) !== 0,
                leftovers: (migration & 8192) !== 0, // MIGR_LEFTOVERS
                migrationTraits: MIGRATION_TRAITS.filter(([, bit]) => traits & bit).map(([key]) => key),
            };
        }
        default:
            return { kind };
    }
}

const monsterRef = (cs, mon) => ({ $ref: `#/entities/monsters/monster:${cs.u32(mon, cs.FLD.monst_m_id)}` });

/** The shopkeeper on this level whose bill (ESHK(shk)->bill[]) has an entry for object o_id. */
function billingShopkeeper(cs, oid) {
    const F = cs.FLD;
    const fmon = cs.ptr(cs.decl.svl, F.instance_globals_saved_l_level + F.dlevel_t_monlist);
    for (const mon of cs.chain(fmon, 0)) {
        const mextra = cs.ptr(mon, F.monst_mextra);
        const eshk = mextra && cs.ptr(mextra, F.mextra_eshk);
        if (!eshk) continue;
        for (let i = 0; i < cs.i32(eshk, F.eshk_billct); i++) {
            // struct bill_x is 24 bytes, bo_id first
            if (cs.u32(cs.elem(cs.at(eshk, F.eshk_bill), i, 24), 0) === oid) return mon;
        }
    }
    return null;
}

/** LevelAddress of d_level {dnum, dlevel}: ledger_no() and depth() of dungeon.c, from svd.dungeons[dnum]. */
function levelAddress(cs, dnum, dlevel) {
    const F = cs.FLD;
    const dungeon = cs.elem(cs.decl.svd, dnum, F.sizeof_dungeon); // svd.dungeons[] is svd's first member
    const ledger = cs.i32(dungeon, F.dungeon_ledger_start) + dlevel;
    return {
        levelId: `level:${ledger}`,
        dungeon: cs.cstr(dungeon), // dname
        depth: cs.i32(dungeon, F.dungeon_depth_start) + dlevel - 1,
        ledger,
    };
}

/**
 * The type-conditioned direct fields (FIELDS.md 7.1, by the registry's
 * stateKind) of obj, read from spe, corpsenm (cn) and usecount. A value
 * outside its field's range is written as the range minimum and the raw value
 * goes to unmodeledState, as does a nonzero spe of a type whose state does
 * not use spe. (Loot migrating to a species reuses corpsenm as a trait mask,
 * but stolen_booty() in mkmaze.c never sends a type whose state reads it.)
 */
function typeState(ctx, obj, otyp, cn, unmodeled) {
    const { cs } = ctx;
    const F = cs.FLD, N = cs.NHC;
    const spe = cs.i8(obj, F.obj_spe);
    const usecount = cs.i32(obj, F.obj_usecount);
    const oclass = cs.i8(obj, F.obj_oclass);
    const objclass = cs.objclass(otyp);
    let speUsed = false;
    const speIn = (lo, hi) => {
        speUsed = true;
        if (spe >= lo && spe <= hi) return spe;
        unmodeled.spe = spe;
        return lo;
    };
    const species = () => (cn === N.NON_PM ? null : monsterKey(cs, cn));
    // usecount is the spellbook study count (spestudied), else wish scratch (wishedfor)
    if (usecount && oclass !== N.SPBOOK_CLASS) unmodeled.usecount = usecount;

    const state = (() => {
        switch (otyp) {
            case N.CORPSE: case N.FIGURINE:
                return { species: species(), gender: GENDERS[speIn(0, 3)] };
            case N.STATUE: {
                const s = speIn(0, 7); // CORPSTAT_GENDER | CORPSTAT_HISTORIC
                return { species: species(), gender: GENDERS[s & 3], historic: (s & 4) !== 0 };
            }
            case N.EGG: {
                const s = speIn(0, 2); // 1: laid by the hero, 2: upgraded with royal jelly
                return { species: species(), laidByHero: s === 1, royalJellyUpgraded: s === 2 };
            }
            case N.TIN: {
                // tin_details() (eat.c): spe 1 is spinach; else NON_PM is empty; else a monster,
                // whose preparation set_tin_variety() stores as spe -(variety + 1)
                speUsed = true;
                const tinContents = spe === 1 ? 'spinach' : cn === N.NON_PM ? 'empty' : 'monster';
                const preparation = tinContents === 'monster' && spe < 0 ? TIN_PREPARATIONS[-spe - 1] ?? null : null;
                if (spe && spe !== 1 && !preparation) unmodeled.spe = spe;
                return { tinContents, species: species(), preparation };
            }
            case N.SLIME_MOLD: return { fruit: `fruit:${speIn(-128, 127)}` }; // spe is the fruit's fid
            case N.CANDY_BAR: // spe indexes candy_wrappers[] (read.c), 1..12
                return { wrapper: speIn(1, 12) === spe ? cs.cstr(cs.c.read.candy_wrapper_text(obj)) : 'Apollo' };
            case N.TOWEL: return { wetness: speIn(0, 7) };
            case N.CANDELABRUM_OF_INVOCATION: return { attachedCandles: speIn(0, 7) };
            case N.MAGIC_LAMP: return { djinniPresent: speIn(0, 1) === 1 };
            case N.LARGE_BOX: case N.CHEST: // 1: Schroedinger's Box, 2: royal coffers
                return { specialContents: ['ordinary', "Schrodinger's cat", 'royal coffers'][speIn(0, 2)] };
            case N.LEASH: // leashmon: the leashed pet's m_id
                return { leashedMonster: cn > 0 ? { $ref: `level:${currentLedger(ctx)}#/entities/monsters/monster:${cn}` } : null };
            case N.SCR_SCARE_MONSTER: return { pickupState: ['untouched', 'picked up'][speIn(0, 1)] };
            case N.SCR_MAIL: return { provenance: ['normal', 'bones or wish', 'written'][speIn(0, 2)] };
            case N.BLINDING_VENOM: case N.ACID_VENOM: return { createdByHero: speIn(0, 1) === 1 };
            case N.TALLOW_CANDLE: case N.WAX_CANDLE: case N.BRASS_LANTERN: case N.OIL_LAMP:
                // spe 0 marks a light made from a special one (apply.c), mksobj() sets 1
                return { transformedFromSpecialLight: speIn(0, 1) === 0 };
            case N.ROCK: return { stackVariant: speIn(0, 7) }; // a fractured statue's leftover spe
            case N.SPE_NOVEL: return { novelIndex: cn, studyCount: usecount }; // novelidx
        }
        if (oclass === N.POTION_CLASS) {
            // fromsink: 1 for sink water; anything else but 0 is unmodeled
            if (cn !== 0 && cn !== 1) unmodeled.corpsenm = cn;
            return { fromSink: cn === 1 };
        }
        if (oclass === N.SPBOOK_CLASS) return { studyCount: usecount };
        const charged = cs.bit(objclass, F.objclass_oc_charged, 5) === 1;
        const weptool = oclass === N.TOOL_CLASS && cs.i8(objclass, F.objclass_oc_subtyp) !== N.P_NONE;
        if (oclass === N.WAND_CLASS || (oclass === N.TOOL_CLASS && charged && !weptool)) return { charges: speIn(-128, 127) };
        if (oclass === N.WEAPON_CLASS || oclass === N.ARMOR_CLASS || (oclass === N.RING_CLASS && charged) || weptool) {
            return { enchantment: speIn(-128, 127) };
        }
        return {};
    })();
    if (!speUsed && spe) unmodeled.spe = spe;
    return state;
}

// ---- import (import.mjs) -------------------------------------------------------

/** Fill a created struct obj from its Object record (references through ctx.refs). */
export function restoreObject(ctx, obj, record) {}
