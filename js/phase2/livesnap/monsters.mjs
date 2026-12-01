// monsters.mjs — the Monster record (phase2/state/FIELDS.md 6) and monster keys.
//
// entities.mjs decides which monsters a document holds and asks this module
// for each record. A record names its objects only by ID (`inventory`, the
// `wielded` $ref and shopkeeper bill entries); entities.mjs writes those
// objects (objects.mjs objectRecord) into the same document.
//
// The record is a semantic view of `struct monst` (monst.h) and its
// `struct mextra` arms (mextra.h). Booleans are always written; the judge
// expands schema defaults before comparing, so an explicit false is harmless.

import { objectKey } from './objects.mjs';
import { terrainFlagState } from './entities.mjs';

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['dungeon', 'role', 'drawing', 'cmd', 'makemon', 'do_name', 'vault', 'priest', 'shknam',
    'minion', 'dog', 'bones'];

/** "monster:<m_id>" */
export function monsterId(cs, mon) { return `monster:${cs.u32(mon, cs.FLD.monst_m_id)}`; }

/**
 * The ruleset key (enum `monster`) of monster index pm: the name a male of the
 * species has (mons[pm].pmnames[MALE], "dwarf lord"), else its neutral name.
 * Two species share the male name "priest", and each lycanthrope has one entry
 * per form (M2_WERE in mflags2; the human form is an S_HUMAN `@`).
 */
export function monsterKey(cs, pm) {
    const { NHC, FLD } = cs;
    if (pm >= NHC.NUMMONS) return cs.moduleKey('monsters', pm);
    if (pm === NHC.PM_ALIGNED_CLERIC) return 'priest (aligned cleric)';
    if (pm === NHC.PM_CLERIC) return 'priest (player role)';
    const p = cs.permonst(pm);
    const name = cs.strField(p, 0) ?? cs.monsterName(pm);
    if (!(cs.u32(p, FLD.permonst_mflags2) & 0x4)) return name;
    return `${name} (${cs.i8(p, FLD.permonst_mlet) === NHC.S_HUMAN ? 'human' : 'animal'} form)`;
}

/** The ruleset key (enum `alignment`) of a C aligntyp: A_LAWFUL 1 .. A_CHAOTIC -1, A_NONE -128. */
export function alignmentKey(v) { return v === -128 ? 'unaligned' : ['chaotic', 'neutral', 'lawful'][v + 1]; }

/** LevelAddress (FIELDS.md 3.1) of the `d_level` {dnum, dlevel} at pointer lev. */
export function levelAddress(cs, lev) {
    const ledger = cs.c.dungeon.ledger_no(lev);
    return {
        levelId: `level:${ledger}`,
        dungeon: cs.cstr(cs.elem(cs.decl.svd, cs.i16(lev), cs.FLD.sizeof_dungeon)), // svd.dungeons[dnum].dname
        depth: cs.c.dungeon.depth(lev),
        ledger,
    };
}

/** "level:<ledger>" of the `d_level` at pointer lev. */
const levelId = (cs, lev) => `level:${cs.c.dungeon.ledger_no(lev)}`;

/** A C `coord` / pair of coordxy at byte offset off of p, as [x, y]. */
const coordAt = (cs, p, off) => [cs.i16(p, off), cs.i16(p, off + 2)];

// mstate bits (monst.h MON_*) and migflags' MIGR_LEFTOVERS (dungeon.h).
const MON_OFFMAP = 0x1, MON_DETACH = 0x2, MON_MIGRATING = 0x4, MON_LIMBO = 0x8;
const MON_BUBBLEMOVE = 0x10, MON_ENDGAME_FREE = 0x20, MON_ENDGAME_MIGR = 0x40;
const MON_OBLITERATE = 0x80, MON_STILL_ARRIVING = 0x100;
const MIGR_LEFTOVERS = 8192;
/** misc_worn_check's I_SPECIAL: "reassess gear later", not worn equipment (FIELDS.md 10.4). */
const I_SPECIAL = 0x20000000n;
/** The mstate transit bits (MonsterTransitState). */
const TRANSIT_BITS = { bubbleMoving: MON_BUBBLEMOVE, endgameFree: MON_ENDGAME_FREE,
    endgameMigrating: MON_ENDGAME_MIGR, obliterate: MON_OBLITERATE, stillArriving: MON_STILL_ARRIVING };
/** The mstate bits each placement sets (the inverse of placementOf). */
const PLACEMENT_BITS = { limbo: MON_LIMBO | MON_MIGRATING, migrating: MON_MIGRATING, deleted: MON_DETACH, detached: MON_OFFMAP };

// Enum keys indexed by their C value.
const SPEEDS = ['normal', 'slowed', 'fast']; // mspeed/permspeed: 0, MSLOW, MFAST
const WEAPON_CHECKS = ['no weapon wanted', 'need weapon', 'need ranged weapon', 'need melee weapon', // weapon_check: NO_WEAPON_WANTED ..
    'need pick-axe', 'need axe', 'need pick-axe or axe'];
const ARRIVALS = ['random location', 'approximate coordinates', 'exact coordinates', 'up stairs', // MIGR_RANDOM .. MIGR_WITH_HERO
    'down stairs', 'up ladder', 'down ladder', 'branch stairs', 'magic portal', 'with hero'];
/** eshk.shoptype - SHOPBASE: a general store ("shop base"), then ARMORSHOP .. CANDLESHOP (mkroom.h). */
const SHOP_TYPES = ['shop base', ...['armor', 'scroll', 'potion', 'weapon', 'food', 'ring', 'wand', 'tool', 'book',
    'health food', 'candle'].map((w) => `${w} shop`)];
/** An altar mimic's alignment mask in mcorpsenm (AM_NONE 0, AM_CHAOTIC 1, AM_NEUTRAL 2, AM_LAWFUL 4). */
const ALTAR_MASKS = { unaligned: 0, chaotic: 1, neutral: 2, lawful: 4 };

/** MonsterStatuses: [field, struct monst bitfield, its bit in the byte FLD gives] (monst.h, bits from 0 up). */
const STATUS_BITS = [
    ['female', 'female', 0], ['invisible', 'minvis', 1], ['invisibilityBlocked', 'invis_blkd', 2],
    ['intrinsicallyInvisible', 'perminvis', 3], ['cancelled', 'mcan', 4], ['buried', 'mburied', 5],
    ['undetected', 'mundetected', 6], ['canSee', 'mcansee', 7], ['revived', 'mrevived', 4], ['cloned', 'mcloned', 5],
    ['vengeful', 'mavenge', 6], ['fleeing', 'mflee', 7], ['sleeping', 'msleeping', 7], ['stunned', 'mstun', 7],
    ['canMove', 'mcanmove', 7], ['confused', 'mconf', 0], ['peaceful', 'mpeaceful', 1], ['trapped', 'mtrapped', 2],
    ['leashed', 'mleashed', 3], ['shopkeeper', 'isshk', 4], ['minion', 'isminion', 5], ['vaultGuard', 'isgd', 6],
    ['priest', 'ispriest', 7], ['wizard', 'iswiz', 0], ['temporarilyLit', 'mtemplit', 6], ['everSeen', 'meverseen', 7],
    ['currentlySpotted', 'mspotted', 0], ['wandExperienced', 'mwandexp', 1], ['generatedWithLevel', 'mgenmklev', 2],
];

/** Bones role key: roles[i].name.m lowercased ("Valkyrie" -> "valkyrie"); race key: races[i].noun. */
const roleKey = (cs, i) => cs.strField(cs.elem(cs.c.role.roles, i, cs.FLD.sizeof_Role), 0).toLowerCase();
const raceKey = (cs, i) => cs.strField(cs.elem(cs.c.role.races, i, cs.FLD.sizeof_Race), 0);

/**
 * Placement (FIELDS.md 6.1) from mstate: limbo (MON_LIMBO|MON_MIGRATING),
 * migrating, deleted (m_detach()'d, awaiting dmonsfree), detached (taken off
 * the map, MON_OFFMAP), following (on gm.mydogs, travelling with the hero) or floor.
 */
function placementOf(cs, mon, mstate) {
    if (mstate & MON_LIMBO) return 'limbo';
    if (mstate & MON_MIGRATING) return 'migrating';
    if (mstate & MON_DETACH) return 'deleted';
    if (mstate & MON_OFFMAP) return 'detached';
    const dogs = cs.ptr(cs.decl.gm, cs.FLD.instance_globals_m_mydogs);
    for (const m of cs.chain(dogs, 0)) if (cs.cptr.eq(m, mon)) return 'following';
    return 'floor';
}

/** The Monster record of a struct monst. */
export function monsterRecord(ctx, mon) {
    const { cs } = ctx;
    const F = cs.FLD;
    const id = monsterId(cs, mon);
    /** An n-bit unsigned bitfield at bit `shift` of byte `off`. */
    const bits = (off, shift, n) => (cs.u8(mon, off) >> shift) & ((1 << n) - 1);
    const mstate = Number(cs.i64(mon, F.monst_mstate));
    const placement = placementOf(cs, mon, mstate);
    const inTransit = placement === 'migrating' || placement === 'limbo';
    const mx = cs.i16(mon, F.monst_mx), my = cs.i16(mon, F.monst_my);
    const cham = cs.i16(mon, F.monst_cham);
    const worn = BigInt.asUintN(64, cs.i64(mon, F.monst_misc_worn_check));
    const wielded = cs.ptr(mon, F.monst_mw);
    const wormno = bits(F.monst_wormno, 1, 5);

    const rec = {
        id,
        species: monsterKey(cs, cs.i16(mon, F.monst_mnum)),
        originalShapechangerSpecies: cham >= 0 ? monsterKey(cs, cham) : null, // cham, NON_PM when none
        placement,
        position: placement === 'floor' || mx || my ? [mx, my] : null,
        // mux/muy hold the destination level while in transit (migrate_to_level)
        believedHeroPosition: inTransit ? [0, 0] : coordAt(cs, mon, F.monst_mux),
        // mtrack[0..2] hold the arrival data while in transit
        track: inTransit ? [] : [0, 1, 2, 3].map((i) => coordAt(cs, mon, F.monst_mtrack + 4 * i)),
        goal: coordAt(cs, mon, F.monst_mgoal),
        hitPoints: cs.i32(mon, F.monst_mhp),
        maximumHitPoints: cs.i32(mon, F.monst_mhpmax),
        level: cs.u8(mon, F.monst_m_lev),
        alignmentValue: cs.i8(mon, F.monst_malign),
        movement: cs.i16(mon, F.monst_movement),
        speed: SPEEDS[bits(F.monst_mspeed, 0, 2)],
        intrinsicSpeed: SPEEDS[bits(F.monst_permspeed, 2, 2)],
        lastMove: cs.int64(mon, F.monst_mlstmv),
        specialCooldown: cs.i32(mon, F.monst_mspec_used),
        eatingTurns: cs.i32(mon, F.monst_meating),
        tameness: cs.i8(mon, F.monst_mtame),
        fleeTurns: bits(F.monst_mfleetim, 0, 7),
        blindTurns: bits(F.monst_mblinded, 0, 7),
        frozenTurns: bits(F.monst_mfrozen, 0, 7),
        strategy: BigInt.asUintN(64, cs.i64(mon, F.monst_mstrategy)).toString(), // unsigned long
        trapKnowledge: cs.int64(mon, F.monst_mtrapseen),
        transitState: Object.fromEntries(Object.entries(TRANSIT_BITS).map(([k, b]) => [k, !!(mstate & b)])),
        speciesLeftovers: !!(Number(cs.i64(mon, F.monst_migflags)) & MIGR_LEFTOVERS),
        intrinsicResistances: String(cs.u16(mon, F.monst_mintrinsics)),
        extrinsicResistances: String(cs.u16(mon, F.monst_mextrinsics)),
        observedHeroResistances: cs.int64(mon, F.monst_seen_resistance),
        statuses: Object.fromEntries(STATUS_BITS.map(([k, f, n]) => [k, cs.bit(mon, F[`monst_${f}`], n) === 1])),
        appearance: appearance(cs, mon),
        // minvent chain (obj.nobj at offset 0)
        inventory: [...cs.chain(cs.ptr(mon, F.monst_minvent), 0)].map((o) => `object:${cs.u32(o, F.obj_o_id)}`),
        wielded: wielded ? { $ref: `#/entities/objects/object:${cs.u32(wielded, F.obj_o_id)}` } : null,
        wornMask: (worn & ~I_SPECIAL).toString(),
        gearRecheckPending: (worn & I_SPECIAL) !== 0n,
        weaponPreference: WEAPON_CHECKS[cs.i16(mon, F.monst_weapon_check)],
        // wormno: the level's worm number on the map, the tail's segment count in transit
        wormState: !wormno ? { kind: 'none' }
            : inTransit || placement === 'following' ? { kind: 'detached segments', segmentCount: wormno }
                : { kind: 'level worm', wormId: `worm:${wormno}` },
        extra: monsterExtra(ctx, mon, id),
    };
    if (inTransit) {
        // migrate_to_level(): mux/muy = destination {dnum, dlevel}, mtrack[0] = {MIGR_xxx, flags},
        // mtrack[1] = preferred spot, mtrack[2] = origin {dnum, dlevel}
        const track = F.monst_mtrack;
        const flags = cs.i16(mon, track + 2);
        Object.assign(rec, {
            destinationLevel: levelId(cs, cs.at(mon, F.monst_mux)),
            arrivalMode: ARRIVALS[cs.i16(mon, track)],
            preferredPosition: coordAt(cs, mon, track + 4),
            originLevel: levelAddress(cs, cs.at(mon, track + 8)),
            arrivingFromDeeperLevel: !!(flags & 1), // destination is shallower ("1 => up")
            originWasWizardTower: !!(flags & 2),
        });
    }
    // mstate bits the typed fields above do not express (MON_PARKED, terrain fallout,
    // MON_OFFMAP left on a migrating monster): keep the whole native word
    const named = MON_LIMBO | MON_MIGRATING | MON_DETACH | MON_BUBBLEMOVE | MON_ENDGAME_FREE
        | MON_ENDGAME_MIGR | MON_OBLITERATE | MON_STILL_ARRIVING | (placement === 'detached' ? MON_OFFMAP : 0);
    // (restoreMonster rebuilds the same word from placement and transitState when this is absent)
    if (mstate & ~named) rec.unmodeledState = { mstate };
    return rec;
}

/** MonsterAppearance (FIELDS.md 6.1) from m_ap_type, mappearance and mextra.mcorpsenm. */
function appearance(cs, mon) {
    const { FLD: F, NHC } = cs;
    const apType = cs.u8(mon, F.monst_m_ap_type);
    const value = cs.u32(mon, F.monst_mappearance);
    const descriptionKnown = !!(apType & 0x8); // M_AP_F_DKNOWN
    const mextra = cs.ptr(mon, F.monst_mextra);
    const corpsenm = mextra ? cs.i32(mextra, F.mextra_mcorpsenm) : NHC.NON_PM;
    switch (apType & 0x7) { // M_AP_TYPMASK
    case NHC.M_AP_FURNITURE: {
        const rec = { kind: 'map feature', value: mapSymbolKey(cs, value), descriptionKnown };
        if (value === NHC.S_altar) rec.altarAlignment = Object.keys(ALTAR_MASKS).find((k) => ALTAR_MASKS[k] === (corpsenm & 7));
        return rec;
    }
    case NHC.M_AP_OBJECT: {
        const rec = { kind: 'object', value: objectKey(cs, value), descriptionKnown };
        // mcorpsenm: the species of a mimicked corpse/statue/figurine/egg/tin, the fruit id of a slime mold
        if ([NHC.CORPSE, NHC.STATUE, NHC.FIGURINE, NHC.EGG, NHC.TIN].includes(value)) {
            rec.objectSpecies = corpsenm >= 0 ? monsterKey(cs, corpsenm) : null;
        } else if (value === NHC.SLIME_MOLD) rec.fruit = `fruit:${corpsenm}`;
        return rec;
    }
    case NHC.M_AP_MONSTER: return { kind: 'monster', value: monsterKey(cs, value), descriptionKnown };
    default: return { kind: 'self', value: null, descriptionKnown };
    }
}

/**
 * The ruleset key (enum `mapSymbol`) of a defsyms[] index: its description
 * (defsyms[i].explanation), except where the ruleset uses the tile name
 * (defsym.h PCHAR2) instead; only the symbols a monster can mimic are listed
 * (makemon.c set_mimic_sym(), dogmove.c qm[]).
 */
function mapSymbolKey(cs, sym) {
    const { NHC } = cs;
    const tileNames = {
        [NHC.S_vwall]: 'vertical wall', [NHC.S_hwall]: 'horizontal wall',
        [NHC.S_vcdoor]: 'vertical closed door', [NHC.S_hcdoor]: 'horizontal closed door',
        [NHC.S_upstair]: 'up stairs', [NHC.S_dnstair]: 'down stairs', [NHC.S_throne]: 'throne',
    };
    return tileNames[sym] ?? cs.strField(cs.elem(cs.c.drawing.defsyms, sym, cs.FLD.sizeof_symdef), cs.FLD.symdef_explanation);
}

/** MonsterExtra (FIELDS.md 6.1): the mextra arms, each null when absent. */
function monsterExtra(ctx, mon, parentMonster) {
    const { cs } = ctx;
    const F = cs.FLD;
    const mextra = cs.ptr(mon, F.monst_mextra);
    const arm = (off, write) => {
        const p = mextra && cs.ptr(mextra, off);
        return p ? { parentMonster, ...write(p) } : null;
    };
    return {
        givenName: mextra && cs.strField(mextra, 0), // mgivenname
        vaultGuard: arm(F.mextra_egd, (p) => {
            const fcend = cs.i32(p, F.egd_fcend);
            return {
                restoreCursor: cs.i32(p, F.egd_fcbeg),
                constructedLength: fcend,
                vaultRoom: `room:${cs.i32(p, F.egd_vroom)}`,
                goal: coordAt(cs, p, F.egd_gdx),
                previousPosition: coordAt(cs, p, F.egd_ogx),
                homeLevel: levelId(cs, cs.at(p, F.egd_gdlevel)),
                warningCount: cs.i8(p, F.egd_warncnt),
                dropGoldDemandCount: cs.i8(p, F.egd_dropgoldcnt),
                released: cs.bit(p, F.egd_gddone, 0) === 1,
                witnessFlags: String((cs.u8(p, F.egd_witness) >> 1) & 3),
                // fakecorr[0 .. fcend-1]: {fx, fy, ftyp, flags} of each cell the guard's corridor replaced
                fakeCorridor: Array.from({ length: fcend }, (_, i) => {
                    const c = cs.elem(cs.at(p, F.egd_fakecorr), i, F.sizeof_fakecorridor);
                    return {
                        position: coordAt(cs, c, 0),
                        state: terrainFlagState(cs, cs.i8(c, F.fakecorridor_ftyp), cs.u8(c, F.fakecorridor_flags)),
                    };
                }),
            };
        }),
        priest: arm(F.mextra_epri, (p) => ({
            shrineAlignment: alignmentKey(cs.i8(p, F.epri_shralign)),
            shrineRoom: `room:${cs.i8(p, F.epri_shroom)}`,
            shrinePosition: coordAt(cs, p, F.epri_shrpos),
            shrineLevel: levelId(cs, cs.at(p, F.epri_shrlevel)),
            cheapskateCount: cs.u32(p, F.epri_cheapskate_count),
            lastIntoneMove: cs.int64(p, F.epri_intone_time),
            lastEnterMove: cs.int64(p, F.epri_enter_time),
            lastHostileMove: cs.int64(p, F.epri_hostile_time),
            lastPeacefulMove: cs.int64(p, F.epri_peaceful_time),
        })),
        shopkeeper: arm(F.mextra_eshk, (p) => {
            return {
                robbed: cs.int64(p, F.eshk_robbed),
                credit: cs.int64(p, F.eshk_credit),
                debit: cs.int64(p, F.eshk_debit),
                loan: cs.int64(p, F.eshk_loan),
                shopType: SHOP_TYPES[cs.i32(p, F.eshk_shoptype) - cs.NHC.SHOPBASE],
                shopRoom: `room:${cs.i8(p, F.eshk_shoproom)}`,
                following: cs.u8(p, F.eshk_following) !== 0,
                surcharge: cs.u8(p, F.eshk_surcharge) !== 0,
                dismissKops: cs.u8(p, F.eshk_dismiss_kops) !== 0,
                homePosition: coordAt(cs, p, F.eshk_shk),
                doorPosition: coordAt(cs, p, F.eshk_shd),
                shopLevel: levelId(cs, cs.at(p, F.eshk_shoplevel)),
                // bill[0 .. billct-1]: {bo_id, useup, price, bquan}
                bill: Array.from({ length: cs.i32(p, F.eshk_billct) }, (_, i) => {
                    const b = cs.elem(cs.at(p, F.eshk_bill), i, 24); // sizeof(struct bill_x)
                    return {
                        objectId: `object:${cs.u32(b, 0)}`,
                        usedUp: cs.u8(b, F.bill_x_useup) !== 0,
                        unitPrice: cs.int64(b, F.bill_x_price),
                        usedQuantity: cs.int64(b, F.bill_x_bquan),
                    };
                }),
                // bill_p == (struct bill_x *) -1000: hero entered while the shopkeeper was away
                occupancyRecheckPending: cs.cptr.eq(cs.ptr(p, F.eshk_bill_p), -1000),
                breakSequence: Number(cs.i64(p, F.eshk_break_seq)),
                sequenceWasPeaceful: cs.u8(p, F.eshk_seq_peaceful) !== 0,
                visitCount: cs.i32(p, F.eshk_visitct),
                customerName: cs.cstr(p, F.eshk_customer),
                shopkeeperName: cs.cstr(p, F.eshk_shknam),
            };
        }),
        minion: arm(F.mextra_emin, (p) => ({
            alignment: alignmentKey(cs.i8(p, F.emin_min_align)),
            renegade: cs.u8(p, F.emin_renegade) !== 0,
        })),
        pet: arm(F.mextra_edog, (p) => ({
            lastDropMove: cs.int64(p, F.edog_droptime),
            lastDropDistance: cs.u32(p, F.edog_dropdist),
            apport: cs.i32(p, F.edog_apport),
            lastWhistleMove: cs.int64(p, F.edog_whistletime),
            hungryAtMove: cs.int64(p, F.edog_hungrytime),
            previousGoal: coordAt(cs, p, F.edog_ogoal),
            abuse: cs.i32(p, F.edog_abuse),
            revivals: cs.i32(p, F.edog_revivals),
            maximumHpPenalty: cs.i32(p, F.edog_mhpmax_penalty),
            heroTriedToKill: cs.bit(p, F.edog_killed_by_u, 0) === 1,
        })),
        bones: arm(F.mextra_ebones, (p) => {
            const align = cs.at(p, F.ebones_oldalign);
            return {
                role: roleKey(cs, cs.u8(p, F.ebones_role)),
                race: raceKey(cs, cs.u8(p, F.ebones_race)),
                oldAlignment: {
                    type: alignmentKey(cs.i8(align, 0)),
                    record: cs.i32(align, F.align_record),
                    abuse: cs.u32(align, F.align_abuse),
                },
                experienceLevelAtDeath: cs.u8(p, F.ebones_deathlevel),
                luck: cs.i8(p, F.ebones_luck),
                species: monsterKey(cs, cs.i16(p, F.ebones_mnum)),
                female: cs.bit(p, F.ebones_female, 0) === 1,
                demigod: cs.bit(p, F.ebones_demigod, 1) === 1,
                crowned: cs.bit(p, F.ebones_crowned, 2) === 1,
            };
        }),
    };
}

// ---- import (import.mjs) -------------------------------------------------------

// Records may omit schema defaults (absent booleans are false, absent nullable
// fields null, absent arrays empty), so every optional field is read with a default.

/** Reverse key tables, built once per game: kind -> Map(key -> C index). */
const reverseTables = new WeakMap();
function keyIndex(cs, kind, count, keyOf, key) {
    let tables = reverseTables.get(cs);
    if (!tables) reverseTables.set(cs, tables = {});
    tables[kind] ??= new Map(Array.from({ length: count }, (_, i) => [keyOf(cs, i), i]));
    return tables[kind].get(key);
}

/** mons[] index of a monster key (inverse of monsterKey). */
export const monsterIndex = (cs, key) => keyIndex(cs, 'monster', cs.numMonsters, monsterKey, key);
/** objects[] index of an object key (inverse of objects.mjs objectKey). */
export const objectIndex = (cs, key) => keyIndex(cs, 'object', cs.numObjects, objectKey, key);
/** C aligntyp of an alignment key (inverse of alignmentKey). */
export const alignmentValue = (key) => ({ lawful: 1, neutral: 0, chaotic: -1, unaligned: -128 })[key];
/**
 * The value of a C call. The yieldable build makes any function that might
 * wait for a key a generator; the allocators and lookups called here never
 * wait, so running it to completion is the plain call.
 */
function finish(r) {
    if (typeof r?.next !== 'function') return r;
    let step;
    while (!(step = r.next()).done);
    return step.value;
}

/** The number at the end of an id ("monster:46" -> 46, "level:3" -> 3). */
const idNumber = (id) => Number(id.slice(id.lastIndexOf(':') + 1));

/** Write "level:<ledger>" as the `d_level` {dnum, dlevel} at pointer lev (ledger_to_dnum/dlev). */
export function setLevel(cs, lev, levelId) {
    const ledger = idNumber(levelId);
    cs.setI16(lev, 0, finish(cs.c.dungeon.ledger_to_dnum(ledger)));
    cs.setI16(lev, 2, finish(cs.c.dungeon.ledger_to_dlev(ledger)));
}

/**
 * [rm.typ, rm.flags] of a TerrainFlagState (inverse of entities.mjs
 * terrainFlagState): the terrain whose levltyp[] name is `terrain`, and the
 * 5-bit flags value that projects back to the same state.
 */
export function terrainFromState(cs, state) {
    const typ = keyIndex(cs, 'terrain', cs.NHC.MAX_TYPE, (c, t) => c.cstr(c.c.cmd.levltyp_to_name(t)), state.terrain);
    const facts = (st) => JSON.stringify(Object.entries(st).filter(([, v]) => v !== null && v !== false && v !== 0).sort());
    let flags = 0;
    while (flags < 31 && facts(terrainFlagState(cs, typ, flags)) !== facts(state)) flags++;
    return [typ, flags];
}

const setCoord = (cs, p, off, [x, y]) => { cs.setI16(p, off, x); cs.setI16(p, off + 2, y); };
const setInt64 = (cs, p, off, s) => cs.setI64(p, off, BigInt.asIntN(64, BigInt(s)));
/** Store v in the n-bit bitfield at bit `shift` of byte `off`. */
function setBits(cs, p, off, shift, n, v) {
    const mask = ((1 << n) - 1) << shift;
    cs.setI8(p, off, (cs.u8(p, off) & ~mask) | ((v << shift) & mask));
}
/** Copy a string's bytes, NUL-terminated, to p + off. */
function setString(cs, p, off, s) {
    for (let i = 0; i < s.length; i++) cs.setI8(p, off + i, s.charCodeAt(i));
    cs.setI8(p, off + s.length, 0);
}

/**
 * Fill a created struct monst from its Monster record. Sets every member,
 * including the minvent chain (minvent and each object's nobj, in record
 * order) and mw; the objects' own placement (where, ocarry) is objects.mjs's,
 * and linking the monster into fmon / migrating_mons / mydogs and onto the
 * map (level.monsters) is entities.mjs's. Draws no random numbers.
 */
export function restoreMonster(ctx, mon, r) {
    const { cs, refs } = ctx;
    const F = cs.FLD;
    const pm = monsterIndex(cs, r.species);
    const inTransit = r.placement === 'migrating' || r.placement === 'limbo';
    const bits = (off, shift, n, v) => setBits(cs, mon, off, shift, n, v);
    const i64 = (off, s) => setInt64(cs, mon, off, s);

    cs.setI32(mon, F.monst_m_id, idNumber(r.id));
    cs.setPtr(mon, F.monst_data, cs.permonst(pm)); // set_mon_data(): data = &mons[mnum]
    cs.setI16(mon, F.monst_mnum, pm);
    cs.setI16(mon, F.monst_cham, r.originalShapechangerSpecies ? monsterIndex(cs, r.originalShapechangerSpecies) : cs.NHC.NON_PM);
    cs.setI16(mon, F.monst_movement, r.movement);
    cs.setI8(mon, F.monst_m_lev, r.level);
    cs.setI8(mon, F.monst_malign, r.alignmentValue);
    setCoord(cs, mon, F.monst_mx, r.position ?? [0, 0]);
    setCoord(cs, mon, F.monst_mux, r.believedHeroPosition);
    for (let i = 0; i < 4; i++) setCoord(cs, mon, F.monst_mtrack + 4 * i, r.track?.[i] ?? [0, 0]);
    cs.setI32(mon, F.monst_mhp, r.hitPoints);
    cs.setI32(mon, F.monst_mhpmax, r.maximumHitPoints);
    cs.setI8(mon, F.monst_mtame, r.tameness);
    cs.setI16(mon, F.monst_mintrinsics, Number(r.intrinsicResistances));
    cs.setI16(mon, F.monst_mextrinsics, Number(r.extrinsicResistances));
    i64(F.monst_seen_resistance, r.observedHeroResistances);
    cs.setI32(mon, F.monst_mspec_used, r.specialCooldown);
    for (const [k, f, n] of STATUS_BITS) bits(F[`monst_${f}`], n, 1, r.statuses?.[k] ? 1 : 0);
    bits(F.monst_mspeed, 0, 2, SPEEDS.indexOf(r.speed));
    bits(F.monst_permspeed, 2, 2, SPEEDS.indexOf(r.intrinsicSpeed));
    bits(F.monst_mfleetim, 0, 7, r.fleeTurns);
    bits(F.monst_mblinded, 0, 7, r.blindTurns);
    bits(F.monst_mfrozen, 0, 7, r.frozenTurns);
    const worm = r.wormState;
    bits(F.monst_wormno, 1, 5, worm.kind === 'level worm' ? idNumber(worm.wormId) : worm.segmentCount ?? 0);
    i64(F.monst_mstrategy, r.strategy);
    setCoord(cs, mon, F.monst_mgoal, r.goal);
    i64(F.monst_mtrapseen, r.trapKnowledge);
    i64(F.monst_mlstmv, r.lastMove);
    let mstate = PLACEMENT_BITS[r.placement] ?? 0;
    for (const [k, b] of Object.entries(TRANSIT_BITS)) if (r.transitState?.[k]) mstate |= b;
    i64(F.monst_mstate, r.unmodeledState?.mstate ?? mstate);
    i64(F.monst_migflags, r.speciesLeftovers ? MIGR_LEFTOVERS : 0);
    const objs = (r.inventory ?? []).map((id) => refs.objects.get(id));
    cs.setPtr(mon, F.monst_minvent, objs[0] ?? null);
    objs.forEach((o, i) => cs.setPtr(o, 0, objs[i + 1] ?? null)); // obj.nobj
    cs.setPtr(mon, F.monst_mw, r.wielded ? refs.objects.get(r.wielded.$ref.split('/').pop()) : null);
    i64(F.monst_misc_worn_check, BigInt(r.wornMask) | (r.gearRecheckPending ? I_SPECIAL : 0n));
    cs.setI16(mon, F.monst_weapon_check, WEAPON_CHECKS.indexOf(r.weaponPreference));
    cs.setI32(mon, F.monst_meating, r.eatingTurns);
    restoreExtra(cs, mon, r.extra ?? {});
    restoreAppearance(cs, mon, r.appearance);
    if (inTransit) {
        // migrate_to_level()'s overloads: mux/muy = destination, mtrack[0] = {MIGR_xxx, 1 up | 2 from the
        // Wizard's Tower}, mtrack[1] = preferred spot, mtrack[2] = origin
        const track = F.monst_mtrack;
        setLevel(cs, cs.at(mon, F.monst_mux), r.destinationLevel);
        setCoord(cs, mon, track, [ARRIVALS.indexOf(r.arrivalMode), (r.arrivingFromDeeperLevel ? 1 : 0) | (r.originWasWizardTower ? 2 : 0)]);
        setCoord(cs, mon, track + 4, r.preferredPosition);
        setLevel(cs, cs.at(mon, track + 8), r.originLevel.levelId);
    }
}

/** m_ap_type, mappearance and (through newmcorpsenm()) mextra.mcorpsenm from a MonsterAppearance. */
function restoreAppearance(cs, mon, ap) {
    const { FLD: F, NHC } = cs;
    let type = NHC.M_AP_NOTHING, value = 0, corpsenm;
    if (ap.kind === 'map feature') {
        type = NHC.M_AP_FURNITURE;
        value = keyIndex(cs, 'mapSymbol', NHC.MAXPCHARS, mapSymbolKey, ap.value);
        if (ap.altarAlignment) corpsenm = ALTAR_MASKS[ap.altarAlignment];
    } else if (ap.kind === 'object') {
        type = NHC.M_AP_OBJECT;
        value = objectIndex(cs, ap.value);
        if (ap.fruit) corpsenm = idNumber(ap.fruit);
        else if ([NHC.CORPSE, NHC.STATUE, NHC.FIGURINE, NHC.EGG, NHC.TIN].includes(value)) {
            corpsenm = ap.objectSpecies ? monsterIndex(cs, ap.objectSpecies) : NHC.NON_PM;
        }
    } else if (ap.kind === 'monster') {
        type = NHC.M_AP_MONSTER;
        value = monsterIndex(cs, ap.value);
    }
    cs.setI8(mon, F.monst_m_ap_type, type | (ap.descriptionKnown ? 0x8 : 0)); // M_AP_F_DKNOWN
    cs.setI32(mon, F.monst_mappearance, value);
    if (corpsenm !== undefined) {
        finish(cs.c.makemon.newmcorpsenm(mon));
        cs.setI32(cs.ptr(mon, F.monst_mextra), F.mextra_mcorpsenm, corpsenm);
    }
}

/**
 * mextra from a MonsterExtra: each present arm is allocated by its C
 * allocator (newegd(), neweshk(), ..., which also set parentmid from m_id)
 * and then filled; a monster with no arm and no mcorpsenm gets no mextra.
 */
function restoreExtra(cs, mon, x) {
    const F = cs.FLD, c = cs.c;
    cs.setPtr(mon, F.monst_mextra, null);
    const arm = (rec, alloc, off, fill) => {
        if (!rec) return;
        finish(alloc(mon));
        fill(cs.ptr(cs.ptr(mon, F.monst_mextra), off), rec);
    };
    if (x.givenName != null) { // mgivenname: a NUL-terminated copy (new_mgivenname)
        finish(c.do_name.new_mgivenname(mon, x.givenName.length + 1));
        setString(cs, cs.ptr(cs.ptr(mon, F.monst_mextra), 0), 0, x.givenName);
    }
    arm(x.vaultGuard, c.vault.newegd, F.mextra_egd, (p, g) => {
        cs.setI32(p, F.egd_fcbeg, g.restoreCursor);
        cs.setI32(p, F.egd_fcend, g.constructedLength);
        cs.setI32(p, F.egd_vroom, idNumber(g.vaultRoom));
        setCoord(cs, p, F.egd_gdx, g.goal);
        setCoord(cs, p, F.egd_ogx, g.previousPosition);
        setLevel(cs, cs.at(p, F.egd_gdlevel), g.homeLevel);
        cs.setI8(p, F.egd_warncnt, g.warningCount);
        cs.setI8(p, F.egd_dropgoldcnt, g.dropGoldDemandCount);
        cs.setI8(p, F.egd_gddone, (g.released ? 1 : 0) | (Number(g.witnessFlags) << 1)); // gddone:1, witness:2
        (g.fakeCorridor ?? []).forEach((cell, i) => {
            const fc = cs.elem(cs.at(p, F.egd_fakecorr), i, F.sizeof_fakecorridor);
            const [typ, flags] = terrainFromState(cs, cell.state);
            setCoord(cs, fc, 0, cell.position);
            cs.setI8(fc, F.fakecorridor_ftyp, typ);
            cs.setI8(fc, F.fakecorridor_flags, flags);
        });
    });
    arm(x.priest, c.priest.newepri, F.mextra_epri, (p, e) => {
        cs.setI8(p, F.epri_shralign, alignmentValue(e.shrineAlignment));
        cs.setI8(p, F.epri_shroom, idNumber(e.shrineRoom));
        setCoord(cs, p, F.epri_shrpos, e.shrinePosition);
        setLevel(cs, cs.at(p, F.epri_shrlevel), e.shrineLevel);
        cs.setI32(p, F.epri_cheapskate_count, e.cheapskateCount);
        setInt64(cs, p, F.epri_intone_time, e.lastIntoneMove);
        setInt64(cs, p, F.epri_enter_time, e.lastEnterMove);
        setInt64(cs, p, F.epri_hostile_time, e.lastHostileMove);
        setInt64(cs, p, F.epri_peaceful_time, e.lastPeacefulMove);
    });
    arm(x.shopkeeper, c.shknam.neweshk, F.mextra_eshk, (p, e) => {
        setInt64(cs, p, F.eshk_robbed, e.robbed);
        setInt64(cs, p, F.eshk_credit, e.credit);
        setInt64(cs, p, F.eshk_debit, e.debit);
        setInt64(cs, p, F.eshk_loan, e.loan);
        cs.setI32(p, F.eshk_shoptype, cs.NHC.SHOPBASE + SHOP_TYPES.indexOf(e.shopType));
        cs.setI8(p, F.eshk_shoproom, idNumber(e.shopRoom));
        cs.setI8(p, F.eshk_following, e.following ? 1 : 0);
        cs.setI8(p, F.eshk_surcharge, e.surcharge ? 1 : 0);
        cs.setI8(p, F.eshk_dismiss_kops, e.dismissKops ? 1 : 0);
        setCoord(cs, p, F.eshk_shk, e.homePosition);
        setCoord(cs, p, F.eshk_shd, e.doorPosition);
        setLevel(cs, cs.at(p, F.eshk_shoplevel), e.shopLevel);
        const bill = e.bill ?? [];
        cs.setI32(p, F.eshk_billct, bill.length);
        bill.forEach((entry, i) => {
            const b = cs.elem(cs.at(p, F.eshk_bill), i, 24); // sizeof(struct bill_x)
            cs.setI32(b, 0, idNumber(entry.objectId)); // bo_id
            cs.setI8(b, F.bill_x_useup, entry.usedUp ? 1 : 0);
            setInt64(cs, b, F.bill_x_price, entry.unitPrice);
            setInt64(cs, b, F.bill_x_bquan, entry.usedQuantity);
        });
        // bill_p: &bill[0], or the (struct bill_x *) -1000 "recheck occupancy" sentinel
        cs.setPtr(p, F.eshk_bill_p, e.occupancyRecheckPending ? -1000 : cs.at(p, F.eshk_bill));
        cs.setI64(p, F.eshk_break_seq, e.breakSequence);
        cs.setI8(p, F.eshk_seq_peaceful, e.sequenceWasPeaceful ? 1 : 0);
        cs.setI32(p, F.eshk_visitct, e.visitCount);
        setString(cs, p, F.eshk_customer, e.customerName);
        setString(cs, p, F.eshk_shknam, e.shopkeeperName);
    });
    arm(x.minion, c.minion.newemin, F.mextra_emin, (p, e) => {
        cs.setI8(p, F.emin_min_align, alignmentValue(e.alignment));
        cs.setI8(p, F.emin_renegade, e.renegade ? 1 : 0);
    });
    arm(x.pet, c.dog.newedog, F.mextra_edog, (p, e) => {
        setInt64(cs, p, F.edog_droptime, e.lastDropMove);
        cs.setI32(p, F.edog_dropdist, e.lastDropDistance);
        cs.setI32(p, F.edog_apport, e.apport);
        setInt64(cs, p, F.edog_whistletime, e.lastWhistleMove);
        setInt64(cs, p, F.edog_hungrytime, e.hungryAtMove);
        setCoord(cs, p, F.edog_ogoal, e.previousGoal);
        cs.setI32(p, F.edog_abuse, e.abuse);
        cs.setI32(p, F.edog_revivals, e.revivals);
        cs.setI32(p, F.edog_mhpmax_penalty, e.maximumHpPenalty);
        cs.setI8(p, F.edog_killed_by_u, e.heroTriedToKill ? 1 : 0);
    });
    arm(x.bones, c.bones.newebones, F.mextra_ebones, (p, e) => {
        const align = cs.at(p, F.ebones_oldalign);
        cs.setI8(p, F.ebones_role, keyIndex(cs, 'role', 13, roleKey, e.role)); // NUM_ROLES
        cs.setI8(p, F.ebones_race, keyIndex(cs, 'race', 5, raceKey, e.race)); // NUM_RACES
        cs.setI8(align, 0, alignmentValue(e.oldAlignment.type));
        cs.setI32(align, F.align_record, e.oldAlignment.record);
        cs.setI32(align, F.align_abuse, e.oldAlignment.abuse);
        cs.setI8(p, F.ebones_deathlevel, e.experienceLevelAtDeath);
        cs.setI8(p, F.ebones_luck, e.luck);
        cs.setI16(p, F.ebones_mnum, monsterIndex(cs, e.species));
        cs.setI8(p, F.ebones_female, (e.female ? 1 : 0) | (e.demigod ? 2 : 0) | (e.crowned ? 4 : 0)); // bits 0, 1, 2
    });
}
