// hero.mjs — the global document's hero record (phase2/state/FIELDS.md 5.1,
// with the common records of section 3: alignment, attributes, properties),
// written by heroRecord (export) and read back into C by restoreHero (import).
// Nearly everything comes from `struct you u` (you.h); offsets are nhfield.js
// FLD constants, and bitfields are allocated from bit 0 up (as clang does).
// Plain scalar fields are listed once in heroFields(), which both directions use.

import { monsterKey, monsterId } from './monsters.mjs';
import { objectKey, objectId } from './objects.mjs';
import * as levelModule from './level.mjs';

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['dungeon', 'weapon'];

// Ruleset property keys, indexed by C property number - 1 (prop.h FIRE_RES..LIFESAVED).
const PROPERTIES = ('fire resistance,cold resistance,sleep resistance,disintegration resistance,'
    + 'shock resistance,poison resistance,acid resistance,stoning resistance,drain resistance,'
    + 'sickness resistance,invulnerability,magic resistance,stunned,confusion,blindness,deafness,'
    + 'fatal sickness,petrification,strangulation,vomiting,slippery fingers,sliming,hallucination,'
    + 'hallucination resistance,fumbling,wounded legs,sleepiness,voracious hunger,see invisible,'
    + 'telepathy,warning,warning of monster type,warning of undead,automatic searching,clairvoyance,'
    + 'infravision,monster detection,light-induced blindness resistance,adornment,invisibility,'
    + 'displacement,stealth,aggravate monster,conflict,jumping,teleportation,teleport control,'
    + 'levitation,flying,water walking,swimming,magical breathing,pass through walls,slow digestion,'
    + 'half spell damage,half physical damage,hit point regeneration,energy regeneration,protection,'
    + 'protection from shape changers,polymorph,polymorph control,unchanging,speed,reflection,'
    + 'free action,fixed abilities,life saving').split(',');

// Ruleset achievement keys for `enum achievements` (you.h) 1..22; 23..30 are
// the rank achievements ACH_RNK1..ACH_RNK8 and 31 is ACH_TUNE.
const ACHIEVEMENTS = ['acquired the Bell of Opening', 'entered Gehennom',
    'acquired the Candelabrum of Invocation', 'acquired the Book of the Dead',
    'performed the invocation', 'acquired the Amulet of Yendor', 'entered the end game',
    'entered the Astral Plane', 'ascended', "acquired the Mines' End prize",
    'acquired the Sokoban prize', 'killed Medusa', 'always blind', 'never wore armor',
    'entered the Gnomish Mines', 'reached Minetown', 'entered a shop', 'entered a temple',
    'consulted the Oracle', 'read a novel passage', 'entered Sokoban', 'entered the Big Room'];

// struct attribs a[A_STR..A_CHA] (attrib.h).
const ATTRIBUTES = ['strength', 'intelligence', 'wisdom', 'dexterity', 'constitution', 'charisma'];

// AttributeValue members and the struct attribs of u that holds each.
const ATTRIBUTE_PARTS = { current: 'acurr', maximum: 'amax', bonus: 'abon', exercise: 'aexe', temporary: 'atemp', temporaryTimeout: 'atime' };

// struct u_conduct (you.h): consecutive longs, in this order.
const CONDUCTS = ['animalFood', 'animalProduct', 'food', 'gnostic', 'weaponHits', 'kills',
    'literate', 'objectPolymorphs', 'selfPolymorphs', 'wishes', 'artifactWishes',
    'historicElbereth', 'sokobanCheats', 'petsObtained', 'reserved1', 'reserved2', 'reserved3', 'reserved4'];

// RoomMembership lists and the u.urooms-style char[5] each comes from.
const ROOM_LISTS = { currentRooms: 'urooms', previousRooms: 'urooms0', enteredRooms: 'uentered', currentShops: 'ushops',
    previousShops: 'ushops0', enteredShops: 'ushops_entered', leftShops: 'ushops_left' };

// HeroEquipment slots: the worn-object pointer (decl.c) and the owornmask bit (prop.h W_*) of each.
const EQUIPMENT = { primaryWeapon: ['uwep', 0x100], secondaryWeapon: ['uswapwep', 0x400], quiver: ['uquiver', 0x200],
    armor: ['uarm', 0x1], cloak: ['uarmc', 0x2], helmet: ['uarmh', 0x4], shield: ['uarms', 0x8], gloves: ['uarmg', 0x10],
    boots: ['uarmf', 0x20], shirt: ['uarmu', 0x40], amulet: ['uamul', 0x10000], leftRing: ['uleft', 0x20000],
    rightRing: ['uright', 0x40000], facewear: ['ublindf', 0x80000], skin: ['uskin', 0] };

// u.utraptype values TT_NONE..TT_BURIEDBALL (you.h).
const TRAP_KINDS = ['none', 'bear trap', 'pit', 'web', 'lava', 'embedded in floor', 'buried ball'];

// youmonst.m_ap_type & M_AP_TYPMASK: M_AP_NOTHING, M_AP_FURNITURE, M_AP_OBJECT, M_AP_MONSTER (monst.h).
const APPEARANCE_KINDS = ['self', 'map feature', 'object', 'monster'];

/** aligntyp value (align.h: A_LAWFUL 1, A_NEUTRAL 0, A_CHAOTIC -1, A_NONE -128) and back. */
const alignmentKey = (v) => ['chaotic', 'neutral', 'lawful'][v + 1] ?? 'unaligned';
const alignmentValue = (key) => (key === 'unaligned' ? -128 : ['chaotic', 'neutral', 'lawful'].indexOf(key) - 1);

/** A monster index as a key, or null for NON_PM and the other negative sentinels. */
const speciesOrNull = (cs, pm) => (pm >= 0 ? monsterKey(cs, pm) : null);
/** The index i < n whose key is `key` (inverse of a key function), or -1 (NON_PM for null). */
const indexOfKey = (n, keyOf, key) => { for (let i = 0; i < n; i++) if (keyOf(i) === key) return i; return -1; };

/**
 * Hero fields held in one scalar of `u`: [record path, byte offset, kind, bit,
 * names]. Kinds: i8/u8/i16/i32 (number), i32s (int written as a decimal
 * string), i64 (C long as a number), int64 (C long as a decimal string), bool
 * (a boolean byte), flag (one bit at `bit`), bits (two bits from `bit`). With
 * `names`, the stored number is an index into it.
 */
function heroFields(F) {
    const ev = F.you_uevent; // struct u_event bitfields, three bytes
    return [
        ['direction.dx', F.you_dx, 'i32'], ['direction.dy', F.you_dy, 'i32'], ['direction.dz', F.you_dz, 'i32'],
        ['moved', F.you_umoved, 'bool'],
        ['corridorTurnBias', F.you_last_str_turn, 'i32'],
        ['movementPoints', F.you_umovement, 'i16'],
        ['experience.currentLevel', F.you_ulevel, 'i32'],
        ['experience.highestRecoverableLevel', F.you_ulevelmax, 'i32'],
        ['experience.highestLevelEver', F.you_ulevelpeak, 'i32'],
        ['experience.experiencePoints', F.you_uexp, 'int64'],
        ['experience.scoreExperience', F.you_urexp, 'int64'],
        ['health.current', F.you_uhp, 'i32'], ['health.maximum', F.you_uhpmax, 'i32'], ['health.peakMaximum', F.you_uhppeak, 'i32'],
        ['energy.current', F.you_uen, 'i32'], ['energy.maximum', F.you_uenmax, 'i32'], ['energy.peakMaximum', F.you_uenpeak, 'i32'],
        ['polymorph.currentHp', F.you_mh, 'i32'], ['polymorph.maximumHp', F.you_mhmax, 'i32'],
        ['polymorph.remainingTurns', F.you_mtimedone, 'i32'],
        ['polymorph.savedHumanGender', F.you_mfemale, 'flag', 3, ['male', 'female']],
        ...ATTRIBUTES.flatMap((name, i) => [
            ...Object.entries(ATTRIBUTE_PARTS).map(([part, c]) => [`attributes.${name}.${part}`, F[`you_${c}`] + i, 'i8']),
            [`polymorph.savedHumanCurrentAttributes.${name}`, F.you_macurr + i, 'i8'],
            [`polymorph.savedHumanMaximumAttributes.${name}`, F.you_mamax + i, 'i8'],
        ]),
        ['visionRanges.night', F.you_nv_range, 'i32'], ['visionRanges.xray', F.you_xray_range, 'i32'],
        ['visionRanges.unblindTelepathy', F.you_unblind_telepat_range, 'i32'],
        ['hunger.nutrition', F.you_uhunger, 'i32'],
        // u.uhs: SATIATED..STARVED (eat.c)
        ['hunger.category', F.you_uhs, 'i32', 0, ['satiated', 'not hungry', 'hungry', 'weak', 'fainting', 'fainted', 'starved']],
        ['alignment.record', F.you_ualign + F.align_record, 'i32'], ['alignment.abuse', F.you_ualign + F.align_abuse, 'i32'],
        ['luck.base', F.you_uluck, 'i8'], ['luck.carriedBonus', F.you_moreluck, 'i8'],
        ['combatBonuses.toHit', F.you_uhitinc, 'i8'], ['combatBonuses.damage', F.you_udaminc, 'i8'],
        ['combatBonuses.armorClass', F.you_uac, 'i8'], ['combatBonuses.spellProtection', F.you_uspellprot, 'u8'],
        ['combatBonuses.spellProtectionRemaining', F.you_usptime, 'u8'], // moves until uspellprot--
        ['combatBonuses.spellProtectionInterval', F.you_uspmtime, 'u8'], // moves between decrements
        ['prayer.godAnger', F.you_ugangr, 'i32'], ['prayer.artifactGifts', F.you_ugifts, 'i32'],
        ['prayer.blessing', F.you_ublessed, 'i32'], ['prayer.blessingCooldown', F.you_ublesscnt, 'i32'],
        ['prayer.demigodTurns', F.you_udg_cnt, 'i32'],
        ['trap.remainingTurns', F.you_utrap, 'i32'],
        ['swallowing.swallowedTurns', F.you_uswldtim, 'i32'],
        ['riding.gallopTurns', F.you_ugallop, 'i64'], ['riding.totalRidingTurns', F.you_urideturns, 'i32s'],
        ['punishment.feltMask', F.you_bc_felt, 'i32'],
        ['skills.slots', F.you_weapon_slots, 'i32'], ['skills.advances', F.you_skills_advanced, 'i32'],
        ['skills.twoWeaponing', F.you_twoweap, 'bool'],
        ...CONDUCTS.map((name, i) => [`conduct.${name}`, F.you_uconduct + 8 * i, 'i64']),
        // struct u_roleplay: five booleans, then two longs
        ...['blind', 'nudist', 'deaf', 'pauper', 'rerollEnabled'].map((name, i) => [`roleplay.${name}`, F.you_uroleplay + i, 'bool']),
        ['roleplay.bonesFilesLoaded', F.you_uroleplay + F.u_roleplay_numbones, 'i64'],
        ['roleplay.rerollsUsed', F.you_uroleplay + F.u_roleplay_numrerolls, 'i64'],
        ...['minorOracle', 'majorOracle', 'readTribute', 'questCalled', 'questExpelled', 'questCompleted']
            .map((name, i) => [`events.${name}`, ev, 'flag', i]),
        ['events.castleTuneKnowledge', ev, 'bits', 6],
        ...['openedCastleDrawbridge', 'invoked', 'enteredGehennom'].map((name, i) => [`events.${name}`, ev + 1, 'flag', i]),
        ['events.handOfElbereth', ev + 1, 'bits', 3],
        ...['demigod', 'vibratingSquare', 'ascended'].map((name, i) => [`events.${name}`, ev + 1, 'flag', i + 5]),
        ['events.amuletWish', ev + 2, 'flag', 0],
        // struct u_have bitfields: amulet, bell, book, menorah, questart
        ...['amulet', 'bell', 'book', 'candelabrum', 'questArtifact'].map((name, i) => [`possessions.${name}`, F.you_uhave, 'flag', i]),
        ['mortality', F.you_umortality, 'i32'],
        ['moneyAtStart', F.you_umoney0, 'int64'],
        ['vaultTurns', F.you_uinvault, 'i32'],
        ['sleepStartMove', F.you_usleep, 'int64'],
        ['confuseMonsterCharges', F.you_umconf, 'i32'],
        ['creamBlindnessTurns', F.you_ucreamed, 'i32'],
        ['lastCleansedMove', F.you_ucleansed, 'int64'],
        // the byte of bitfields uswallow, uinwater, uundetected, mfemale, uinvulnerable, uburied, uedibility, uhandedness
        ['swallowing.active', F.you_uswallow, 'flag', 0],
        ['inWater', F.you_uinwater, 'flag', 1],
        ['undetected', F.you_uundetected, 'flag', 2],
        ['prayer.invulnerable', F.you_uinvulnerable, 'flag', 4],
        ['buried', F.you_uburied, 'flag', 5],
        ['canSenseUnsafeFood', F.you_uedibility, 'flag', 6],
        ['handedness', F.you_uhandedness, 'flag', 7, ['right-handed', 'left-handed']],
    ];
}

/** Read one heroFields() entry from struct p. */
function readField(cs, p, [, off, kind, bit, names]) {
    const v = kind === 'flag' ? cs.bit(p, off, bit)
        : kind === 'bits' ? (cs.u8(p, off) >> bit) & 3
            : kind === 'bool' ? !!cs.u8(p, off)
                : kind === 'i32s' ? String(cs.i32(p, off))
                    : kind === 'i64' ? Number(cs.i64(p, off))
                        : kind === 'int64' ? cs.int64(p, off) : cs[kind](p, off);
    return names ? names[v] : kind === 'flag' ? !!v : v;
}

/** Write one heroFields() entry of struct p. */
function writeField(cs, p, [, off, kind, bit, names], value) {
    const v = names ? names.indexOf(value) : value;
    if (kind === 'flag' || kind === 'bits') {
        const mask = (kind === 'flag' ? 1 : 3) << bit;
        cs.setI8(p, off, (cs.u8(p, off) & ~mask) | ((+v << bit) & mask));
    } else if (kind === 'i64' || kind === 'int64') cs.setI64(p, off, v);
    else if (kind === 'i16') cs.setI16(p, off, v);
    else if (kind === 'i32' || kind === 'i32s') cs.setI32(p, off, Number(v));
    else cs.setI8(p, off, +v);
}

const getPath = (o, path) => path.split('.').reduce((v, k) => v?.[k], o);
function setPath(o, path, v) {
    const keys = path.split('.');
    const last = keys.pop();
    keys.reduce((n, k) => (n[k] ??= {}), o)[last] = v;
}

/** The record key of skill index i: skill_name() (weapon.c), which says "martial arts" for some roles. */
const skillKey = (cs, skill) => (skill === 35 /* P_BARE_HANDED_COMBAT */ ? 'bare handed combat' : cs.cstr(cs.c.weapon.skill_name(skill)));

/** The achievement key of a u.uachieved entry; ranks are stored negated when attained as female
 *  (insight.c record_achievement). */
function achievement(a) {
    const n = Math.abs(a);
    const rank = n >= 23 && n <= 30;
    return {
        achievement: rank ? `attained rank ${n - 21}` : n === 31 ? 'discovered the castle tune' : ACHIEVEMENTS[n - 1],
        gender: rank ? (a < 0 ? 'female' : 'male') : null,
    };
}

/** u.bglyph/u.cglyph: 0 until the hero is first punished (the reference writes it as unexplored),
 *  NO_GLYPH (MAX_GLYPH) when unset; any other value is a remembered map glyph (level.mjs). */
const underGlyph = (cs, g) => (!g || g === cs.NHC.MAX_GLYPH ? { kind: 'unexplored' } : levelModule.rememberedGlyph(cs, g));

/**
 * The Hero record of the live hero, or with `saved` ({u, invent, spells}) of the hero the tutorial
 * suspended (gg.gmst_ubak, gmst_invent, gmst_spl_book; FIELDS.md 11.6): its level is the one it
 * was saved on, its equipment comes from the worn masks of its inventory (setnotworn() cleared the
 * slot pointers), and the facts nh.gamestate() does not keep take their neutral values.
 */
export function heroRecord(ctx, saved = null) {
    const { cs } = ctx;
    const { decl, FLD } = cs;
    const u = saved?.u ?? decl.u;
    const ledger = saved ? cs.c.dungeon.ledger_no(cs.at(u, FLD.you_uz)) : levelModule.currentLedger(ctx);
    const i32 = (off) => cs.i32(u, off);
    const xy = (off) => [cs.i16(u, off), cs.i16(u, off + 2)];
    /** A d_level of u as a level id: ledger_no() (dungeon.c). */
    const levelId = (off) => `level:${cs.c.dungeon.ledger_no(cs.at(u, off))}`;
    const objectRef = (obj) => (obj ? {
        // a floor object belongs to the current level's part, anything else to the global part
        $ref: `${cs.i8(obj, FLD.obj_where) === 1 /* OBJ_FLOOR */ ? `level:${ledger}` : ''}#/entities/objects/${objectId(cs, obj)}`,
    } : null);
    const monsterRef = (mon) => (mon ? { $ref: `level:${ledger}#/entities/monsters/${monsterId(cs, mon)}` } : null);

    const hero = {};
    for (const field of heroFields(FLD)) setPath(hero, field[0], readField(cs, u, field));

    const utotype = cs.u8(u, FLD.you_utotype);
    const youmonst = cs.at(decl.gy, FLD.instance_globals_y_youmonst);
    const apType = saved ? 0 : cs.u8(youmonst, FLD.monst_m_ap_type);
    const appearance = cs.i32(youmonst, FLD.monst_mappearance);
    const sickType = cs.u8(u, FLD.you_usick_type) & 3;
    const ball = saved ? null : decl.uball.v;
    const bcOrder = i32(FLD.you_bc_order);

    const spells = [];
    for (let i = 0; i < cs.NHC.MAXSPELL; i++) {
        const sp = cs.elem(saved?.spells ?? decl.svs, i, FLD.sizeof_spell); // svs.spl_book[i]: {sp_id, sp_lev, sp_know}
        const id = cs.i16(sp, 0);
        if (id) spells.push({ spell: objectKey(cs, id), level: cs.i16(sp, FLD.spell_sp_lev), knowledge: cs.i32(sp, FLD.spell_sp_know) });
    }
    const achievements = [];
    for (let i = 0, a; (a = cs.i8(u, FLD.you_uachieved + i)); i++) achievements.push(achievement(a));

    Object.assign(hero, {
        position: xy(0),
        previousPosition: xy(FLD.you_ux0),
        travelTarget: !saved && cs.i32(decl.svc, FLD.context_info_travel) ? xy(FLD.you_tx) : null,
        level: `level:${ledger}`,
        previousLevel: levelId(FLD.you_uz0),
        // u.utolev/u.utotype, set by schedule_goto() until deferred_goto() runs
        destinationLevel: utotype ? levelId(FLD.you_utolev) : null,
        destinationType: {
            mechanism: utotype & 1 ? 'stairs' : utotype & 2 ? 'falling' : utotype & 4 ? 'portal' : 'ordinary',
            removePortal: !!(utotype & 0x10),
            deferred: !!(utotype & 0x20),
        },
        cameFromLevel: cs.i16(u, FLD.you_ucamefrom + FLD.d_level_dlevel) ? levelId(FLD.you_ucamefrom) : null,
        properties: Object.fromEntries(PROPERTIES.map((name, i) => {
            const prop = cs.elem(cs.at(u, FLD.you_uprops), i + 1, FLD.sizeof_prop); // u.uprops[i + 1]
            return [name, { intrinsic: cs.int64(prop, FLD.prop_intrinsic), extrinsic: cs.int64(prop, 0), blocked: cs.int64(prop, FLD.prop_blocked) }];
        })),
        rooms: Object.fromEntries(Object.entries(ROOM_LISTS).map(([name, c]) =>
            // room numbers + ROOMOFFSET (3), up to the NUL
            [name, [...(cs.cstr(u, FLD[`you_${c}`]) ?? '').slice(0, 5)].map((ch) => `room:${ch.charCodeAt(0) - 3}`)])),
        inventory: [...cs.chain(saved ? saved.invent : cs.ptr(decl.gi, FLD.instance_globals_i_invent), 0 /* obj.nobj */)].map((obj) => objectId(cs, obj)),
        spells,
        achievements,
        graveAriseSpecies: speciesOrNull(cs, i32(FLD.you_ugrave_arise)),
        lycanthropeSpecies: speciesOrNull(cs, i32(FLD.you_ulycn)),
        // u.usick_type: SICK_VOMITABLE 1, SICK_NONVOMITABLE 2
        sicknessKinds: [...(sickType & 1 ? ['food poisoning'] : []), ...(sickType & 2 ? ['illness'] : [])],
        extensions: {},
    });
    Object.assign(hero.experience, {
        levelHpGains: Array.from({ length: 30 }, (_, i) => cs.i16(u, FLD.you_uhpinc + 2 * i)),
        levelEnergyGains: Array.from({ length: 30 }, (_, i) => cs.i16(u, FLD.you_ueninc + 2 * i)),
    });
    Object.assign(hero.polymorph, {
        baseSpecies: monsterKey(cs, i32(FLD.you_umonster)),
        currentSpecies: monsterKey(cs, i32(FLD.you_umonnum)),
        chameleonBaseSpecies: speciesOrNull(cs, cs.i16(u, FLD.you_mcham)),
        // youmonst.m_ap_type/mappearance: the hero mimics an object (eating a mimic) or a monster
        appearance: {
            kind: APPEARANCE_KINDS[apType & 7],
            value: (apType & 7) === 2 ? objectKey(cs, appearance) : (apType & 7) === 3 ? monsterKey(cs, appearance) : null,
            descriptionKnown: !!(apType & 8), // M_AP_F_DKNOWN
        },
    });
    Object.assign(hero.alignment, {
        type: alignmentKey(cs.i8(u, FLD.you_ualign)),
        baseOriginal: alignmentKey(cs.i8(u, FLD.you_ualignbase + 1)), // ualignbase[A_ORIGINAL]
        baseCurrent: alignmentKey(cs.i8(u, FLD.you_ualignbase)), // ualignbase[A_CURRENT]
    });
    hero.trap.kind = hero.trap.remainingTurns ? TRAP_KINDS[i32(FLD.you_utraptype)] : 'none';
    hero.swallowing.stuckTo = monsterRef(saved ? null : cs.ptr(u, FLD.you_ustuck));
    hero.riding.steed = monsterRef(saved ? null : cs.ptr(u, FLD.you_usteed));
    Object.assign(hero.punishment, {
        ball: objectRef(ball),
        chain: objectRef(saved ? null : decl.uchain.v),
        // u.bc_order (ball.c): BCPOS_CHAIN 1 = chain on top of ball, BCPOS_BALL 2 = ball on top
        displayOrder: ball && bcOrder ? (bcOrder === 1 ? ['ball', 'chain'] : ['chain', 'ball']) : [],
        ballUnderlyingGlyph: underGlyph(cs, i32(FLD.you_bglyph)),
        chainUnderlyingGlyph: underGlyph(cs, i32(FLD.you_cglyph)),
    });
    const worn = ([c, mask]) => (!saved ? decl[c].v
        : (mask && [...cs.chain(saved.invent, 0)].find((obj) => cs.i64(obj, FLD.obj_owornmask) & BigInt(mask))) || null);
    hero.equipment = Object.fromEntries(Object.entries(EQUIPMENT).map(([slot, c]) => [slot, objectRef(worn(c))]));
    hero.equipment.showBashingReminder = !saved && !!cs.u8(decl.gu, FLD.instance_globals_u_unweapon); // gu.unweapon
    Object.assign(hero.skills, {
        advancementHistory: Array.from({ length: hero.skills.advances }, (_, i) => skillKey(cs, cs.i16(u, FLD.you_skill_record + 2 * i))),
        // u.weapon_skills[P_NONE..P_RIDING]: struct skills {skill, max_skill, advance}
        skills: Object.fromEntries(Array.from({ length: cs.NHC.P_NUM_SKILLS }, (_, i) => {
            const s = cs.elem(cs.at(u, FLD.you_weapon_skills), i, FLD.sizeof_skills);
            return [skillKey(cs, i), { current: cs.i16(s, 0), maximum: cs.i16(s, FLD.skills_max_skill), advance: cs.u16(s, FLD.skills_advance) }];
        })),
    });
    return hero;
}

// ---- import (import.mjs) -------------------------------------------------------

/** Restore the hero from ctx.parts.global.hero (objects already exist in ctx.refs). A canonical
 *  record leaves out every schema default (false, null, [], {}), so absent fields read as those. */
/**
 * Restore the hero from ctx.parts.global.hero (objects already exist in ctx.refs), or with `saved`
 * ({hero, u, spells}) only the struct you and spell book of the tutorial's suspended hero (heroRecord).
 */
export function restoreHero(ctx, saved = null) {
    const { cs, refs } = ctx;
    const { decl, FLD, NHC } = cs;
    const u = saved?.u ?? decl.u;
    const hero = saved?.hero ?? ctx.parts.global.hero;
    const set32 = (off, v) => cs.setI32(u, off, v);
    const setXY = (off, [x, y]) => { cs.setI16(u, off, x); cs.setI16(u, off + 2, y); };
    /** A level id into the d_level of u at off: ledger_to_dnum()/ledger_to_dlev() (dungeon.c); null is {0, 0}. */
    const setLevel = (off, levelId) => {
        const ledger = levelId ? refs.ledger(levelId) : 0;
        cs.setI16(u, off, ledger && cs.run(cs.c.dungeon.ledger_to_dnum(ledger)));
        cs.setI16(u, off + FLD.d_level_dlevel, ledger && cs.run(cs.c.dungeon.ledger_to_dlev(ledger)));
    };
    const target = (map, ref) => (ref ? map.get(ref.$ref.split('/').pop()) : null);
    const species = (key) => (key == null ? NHC.NON_PM : indexOfKey(cs.numMonsters, (pm) => monsterKey(cs, pm), key));
    const otyp = (key) => indexOfKey(cs.numObjects, (o) => objectKey(cs, o), key);

    for (const field of heroFields(FLD)) writeField(cs, u, field, getPath(hero, field[0]) ?? 0);

    setXY(0, hero.position);
    setXY(FLD.you_ux0, hero.previousPosition);
    if (hero.travelTarget) setXY(FLD.you_tx, hero.travelTarget);
    setLevel(FLD.you_uz, hero.level);
    setLevel(FLD.you_uz0, hero.previousLevel);
    setLevel(FLD.you_utolev, hero.destinationLevel ?? hero.level);
    setLevel(FLD.you_ucamefrom, hero.cameFromLevel);
    const t = hero.destinationType;
    cs.setI8(u, FLD.you_utotype, { stairs: 1, falling: 2, portal: 4 }[t.mechanism] | (t.removePortal && 0x10) | (t.deferred && 0x20));
    hero.experience.levelHpGains.forEach((v, i) => cs.setI16(u, FLD.you_uhpinc + 2 * i, v));
    hero.experience.levelEnergyGains.forEach((v, i) => cs.setI16(u, FLD.you_ueninc + 2 * i, v));

    // the hero as a monster: restgamestate() (restore.c) and set_uasmon() (polyself.c), without their side effects
    const poly = hero.polymorph;
    const umonnum = species(poly.currentSpecies);
    set32(FLD.you_umonster, species(poly.baseSpecies));
    set32(FLD.you_umonnum, umonnum);
    cs.setI16(u, FLD.you_mcham, species(poly.chameleonBaseSpecies));
    cs.setI64(u, FLD.you_uspare1, 0); // the disguise's save/restore copy, cleared as restgamestate() does
    if (!saved) {
        const youmonst = cs.at(decl.gy, FLD.instance_globals_y_youmonst);
        cs.setPtr(youmonst, FLD.monst_data, cs.permonst(umonnum));
        cs.setI16(youmonst, FLD.monst_mnum, umonnum);
        cs.setI32(youmonst, FLD.monst_m_id, 1);
        cs.setI16(youmonst, FLD.monst_cham, species(poly.chameleonBaseSpecies));
        const kind = APPEARANCE_KINDS.indexOf(poly.appearance.kind);
        cs.setI8(youmonst, FLD.monst_m_ap_type, kind | (poly.appearance.descriptionKnown && 8));
        cs.setI32(youmonst, FLD.monst_mappearance, kind === 2 ? otyp(poly.appearance.value) : kind === 3 ? species(poly.appearance.value) : 0);
    }

    PROPERTIES.forEach((name, i) => {
        const prop = cs.elem(cs.at(u, FLD.you_uprops), i + 1, FLD.sizeof_prop);
        const p = hero.properties[name];
        cs.setI64(prop, FLD.prop_intrinsic, p.intrinsic);
        cs.setI64(prop, 0, p.extrinsic);
        cs.setI64(prop, FLD.prop_blocked, p.blocked);
    });
    cs.setI8(u, FLD.you_ualign, alignmentValue(hero.alignment.type));
    cs.setI8(u, FLD.you_ualignbase + 1, alignmentValue(hero.alignment.baseOriginal));
    cs.setI8(u, FLD.you_ualignbase, alignmentValue(hero.alignment.baseCurrent));
    set32(FLD.you_utraptype, TRAP_KINDS.indexOf(hero.trap.kind));
    const sick = hero.sicknessKinds ?? [];
    cs.setI8(u, FLD.you_usick_type, sick.includes('food poisoning') | (sick.includes('illness') << 1));
    set32(FLD.you_ugrave_arise, species(hero.graveAriseSpecies));
    set32(FLD.you_ulycn, species(hero.lycanthropeSpecies));
    for (const [name, c] of Object.entries(ROOM_LISTS)) {
        const rooms = hero.rooms[name] ?? [];
        for (let i = 0; i < 5; i++) cs.setI8(u, FLD[`you_${c}`] + i, i < rooms.length ? Number(rooms[i].split(':')[1]) + 3 : 0);
    }

    // (u.ustuck_mid/u.usteed_mid are only used while saving a game)
    cs.setPtr(u, FLD.you_ustuck, target(refs.monsters, hero.swallowing.stuckTo));
    cs.setPtr(u, FLD.you_usteed, target(refs.monsters, hero.riding.steed));

    // ball and chain; their under-glyphs are found by searching level.mjs's glyph decoding
    const pun = hero.punishment;
    if (!saved) {
        decl.uball.v = target(refs.objects, pun.ball);
        decl.uchain.v = target(refs.objects, pun.chain);
    }
    const glyphValue = (rec) => {
        const want = JSON.stringify(rec);
        if (rec.kind === 'unexplored') return 0;
        for (let g = 1; g < NHC.MAX_GLYPH; g++) if (JSON.stringify(levelModule.rememberedGlyph(cs, g)) === want) return g;
        return 0;
    };
    set32(FLD.you_bglyph, glyphValue(pun.ballUnderlyingGlyph));
    set32(FLD.you_cglyph, glyphValue(pun.chainUnderlyingGlyph));
    // BCPOS_DIFFER 0, BCPOS_CHAIN 1 (chain on top), BCPOS_BALL 2 (ball on top)
    const order = pun.displayOrder ?? [];
    set32(FLD.you_bc_order, order.length && (order[1] === 'chain' ? 1 : 2));

    // worn-object pointers; each object's owornmask comes from its own record (objects.mjs)
    if (!saved) {
        for (const [slot, [c]] of Object.entries(EQUIPMENT)) decl[c].v = target(refs.objects, hero.equipment[slot]);
        cs.setI8(decl.gu, FLD.instance_globals_u_unweapon, +!!hero.equipment.showBashingReminder);
    }

    // (the invent chain itself is linked in Hero.inventory order by entities.placeGlobalEntities)

    // skills: u.skill_record and u.weapon_skills
    const skillIndex = (key) => indexOfKey(NHC.P_NUM_SKILLS, (i) => skillKey(cs, i), key);
    for (let i = 0; i < (FLD.you_weapon_skills - FLD.you_skill_record) / 2; i++) { // P_SKILL_LIMIT entries
        const key = hero.skills.advancementHistory?.[i];
        cs.setI16(u, FLD.you_skill_record + 2 * i, key ? skillIndex(key) : 0);
    }
    for (const [key, s] of Object.entries(hero.skills.skills)) {
        const p = cs.elem(cs.at(u, FLD.you_weapon_skills), skillIndex(key), FLD.sizeof_skills);
        cs.setI16(p, 0, s.current);
        cs.setI16(p, FLD.skills_max_skill, s.maximum);
        cs.setI16(p, FLD.skills_advance, s.advance);
    }
    // svs.spl_book[]: learned spells first, the rest NO_SPELL
    for (let i = 0; i <= NHC.MAXSPELL; i++) {
        const sp = cs.elem(saved?.spells ?? decl.svs, i, FLD.sizeof_spell);
        const s = hero.spells[i];
        cs.setI16(sp, 0, s ? otyp(s.spell) : 0);
        cs.setI16(sp, FLD.spell_sp_lev, s?.level ?? 0);
        cs.setI32(sp, FLD.spell_sp_know, s?.knowledge ?? 0);
    }
    // u.uachieved[]: achievement numbers in order, ranks negated for female, then zeros
    for (let i = 0; i < NHC.N_ACH; i++) {
        const a = hero.achievements?.[i];
        const n = a && indexOfKey(32, (k) => achievement(k).achievement, a.achievement);
        cs.setI8(u, FLD.you_uachieved + i, a ? (a.gender === 'female' ? -n : n) : 0);
    }
}
