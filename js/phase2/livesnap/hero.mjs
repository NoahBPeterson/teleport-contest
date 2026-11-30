// hero.mjs — the global document's hero record (phase2/state/FIELDS.md 5.1,
// with the common records of section 3: alignment, attributes, properties).
// Nearly everything comes from `struct you u` (you.h); offsets are nhfield.js
// FLD constants, and bitfields are allocated from bit 0 up (as clang does).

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

// struct u_conduct (you.h): consecutive longs, in this order.
const CONDUCTS = ['animalFood', 'animalProduct', 'food', 'gnostic', 'weaponHits', 'kills',
    'literate', 'objectPolymorphs', 'selfPolymorphs', 'wishes', 'artifactWishes',
    'historicElbereth', 'sokobanCheats', 'petsObtained', 'reserved1', 'reserved2', 'reserved3', 'reserved4'];

// u.uhs values SATIATED..STARVED (eat.c).
const HUNGER = ['satiated', 'not hungry', 'hungry', 'weak', 'fainting', 'fainted', 'starved'];

// u.utraptype values TT_NONE..TT_BURIEDBALL (you.h).
const TRAP_KINDS = ['none', 'bear trap', 'pit', 'web', 'lava', 'embedded in floor', 'buried ball'];

/** aligntyp value (align.h: A_LAWFUL 1, A_NEUTRAL 0, A_CHAOTIC -1, A_NONE -128). */
const alignmentKey = (v) => ['chaotic', 'neutral', 'lawful'][v + 1] ?? 'unaligned';

/** A monster index as a key, or null for NON_PM and the other negative sentinels. */
const speciesOrNull = (cs, pm) => (pm >= 0 ? monsterKey(cs, pm) : null);

export function heroRecord(ctx) {
    const { cs } = ctx;
    const { decl, FLD } = cs;
    const u = decl.u;
    const ledger = levelModule.currentLedger(ctx);
    const i32 = (off) => cs.i32(u, off);
    const ubit = (off, n) => cs.bit(u, off, n);
    const xy = (off) => [cs.i16(u, off), cs.i16(u, off + 2)];
    /** A d_level of u as a level id: ledger_no() (dungeon.c). */
    const levelId = (off) => `level:${cs.c.dungeon.ledger_no(cs.at(u, off))}`;
    const objectRef = (obj) => (obj ? {
        // a floor object belongs to the current level's part, anything else to the global part
        $ref: `${cs.i8(obj, FLD.obj_where) === 1 /* OBJ_FLOOR */ ? `level:${ledger}` : ''}#/entities/objects/${objectId(cs, obj)}`,
    } : null);
    const monsterRef = (mon) => (mon ? { $ref: `level:${ledger}#/entities/monsters/${monsterId(cs, mon)}` } : null);
    /** A struct attribs as the six named values. */
    const attributeSet = (off) => Object.fromEntries(ATTRIBUTES.map((name, i) => [name, cs.i8(u, off + i)]));
    /** u.urooms-style string: room numbers + ROOMOFFSET (3) up to the NUL. */
    const roomList = (off) => [...(cs.cstr(u, off) ?? '').slice(0, 5)].map((ch) => `room:${ch.charCodeAt(0) - 3}`);

    const utotype = cs.u8(u, FLD.you_utotype);
    const youmonst = cs.at(decl.gy, FLD.instance_globals_y_youmonst);
    const apType = cs.u8(youmonst, FLD.monst_m_ap_type);
    const appearance = cs.i32(youmonst, FLD.monst_mappearance);
    const sickType = cs.u8(u, FLD.you_usick_type) & 3;
    const ball = decl.uball.v;
    const bcOrder = i32(FLD.you_bc_order);
    // u.bglyph/u.cglyph: 0 until the hero is first punished (the reference writes it as unexplored),
    // NO_GLYPH (MAX_GLYPH) when unset; any other value is a remembered map glyph, decoded by level.mjs
    const glyph = (g) => (!g || g === cs.NHC.MAX_GLYPH ? null : levelModule.rememberedGlyph?.(cs, g)) ?? { kind: 'unexplored' };
    const roleplay = cs.at(u, FLD.you_uroleplay);
    const skillsAdvanced = i32(FLD.you_skills_advanced);
    const skillKey = (skill) => (skill === 35 /* P_BARE_HANDED_COMBAT, "martial arts" for some roles */
        ? 'bare handed combat' : cs.cstr(cs.c.weapon.skill_name(skill)));

    const spells = [];
    for (let i = 0; i < cs.NHC.MAXSPELL; i++) {
        const sp = cs.elem(decl.svs, i, FLD.sizeof_spell); // svs.spl_book[i]: {sp_id, sp_lev, sp_know}
        const id = cs.i16(sp, 0);
        if (id) spells.push({ spell: objectKey(cs, id), level: cs.i16(sp, FLD.spell_sp_lev), knowledge: cs.i32(sp, FLD.spell_sp_know) });
    }

    const achievements = [];
    for (let i = 0, a; (a = cs.i8(u, FLD.you_uachieved + i)); i++) {
        const n = Math.abs(a); // ranks are stored negated when attained as female (insight.c record_achievement)
        const rank = n >= 23 && n <= 30;
        achievements.push({
            achievement: rank ? `attained rank ${n - 21}` : n === 31 ? 'discovered the castle tune' : ACHIEVEMENTS[n - 1],
            gender: rank ? (a < 0 ? 'female' : 'male') : null,
        });
    }

    const inventory = [];
    for (const obj of cs.chain(cs.ptr(decl.gi, FLD.instance_globals_i_invent), 0 /* obj.nobj */)) inventory.push(objectId(cs, obj));

    return {
        position: xy(0),
        previousPosition: xy(FLD.you_ux0),
        direction: { dx: i32(FLD.you_dx), dy: i32(FLD.you_dy), dz: i32(FLD.you_dz) },
        travelTarget: cs.i32(decl.svc, FLD.context_info_travel) ? xy(FLD.you_tx) : null,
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
        moved: !!cs.u8(u, FLD.you_umoved),
        corridorTurnBias: i32(FLD.you_last_str_turn),
        movementPoints: cs.i16(u, FLD.you_umovement),
        experience: {
            currentLevel: i32(FLD.you_ulevel),
            highestRecoverableLevel: i32(FLD.you_ulevelmax),
            highestLevelEver: i32(FLD.you_ulevelpeak),
            experiencePoints: cs.int64(u, FLD.you_uexp),
            scoreExperience: cs.int64(u, FLD.you_urexp),
            levelHpGains: Array.from({ length: 30 }, (_, i) => cs.i16(u, FLD.you_uhpinc + 2 * i)),
            levelEnergyGains: Array.from({ length: 30 }, (_, i) => cs.i16(u, FLD.you_ueninc + 2 * i)),
        },
        health: { current: i32(FLD.you_uhp), maximum: i32(FLD.you_uhpmax), peakMaximum: i32(FLD.you_uhppeak) },
        energy: { current: i32(FLD.you_uen), maximum: i32(FLD.you_uenmax), peakMaximum: i32(FLD.you_uenpeak) },
        polymorph: {
            baseSpecies: monsterKey(cs, i32(FLD.you_umonster)),
            currentSpecies: monsterKey(cs, i32(FLD.you_umonnum)),
            chameleonBaseSpecies: speciesOrNull(cs, cs.i16(u, FLD.you_mcham)),
            currentHp: i32(FLD.you_mh),
            maximumHp: i32(FLD.you_mhmax),
            remainingTurns: i32(FLD.you_mtimedone),
            savedHumanCurrentAttributes: attributeSet(FLD.you_macurr),
            savedHumanMaximumAttributes: attributeSet(FLD.you_mamax),
            savedHumanGender: ubit(FLD.you_mfemale, 3) ? 'female' : 'male',
            // youmonst.m_ap_type/mappearance: the hero mimics an object (eating a mimic) or a monster
            appearance: {
                kind: ['self', 'map feature', 'object', 'monster'][apType & 7],
                value: (apType & 7) === 2 ? objectKey(cs, appearance) : (apType & 7) === 3 ? monsterKey(cs, appearance) : null,
                descriptionKnown: !!(apType & 8), // M_AP_F_DKNOWN
            },
        },
        // u.acurr, u.amax, u.abon, u.aexe, u.atemp, u.atime: one schar per attribute
        attributes: Object.fromEntries(ATTRIBUTES.map((name, i) => [name, {
            current: cs.i8(u, FLD.you_acurr + i),
            maximum: cs.i8(u, FLD.you_amax + i),
            bonus: cs.i8(u, FLD.you_abon + i),
            exercise: cs.i8(u, FLD.you_aexe + i),
            temporary: cs.i8(u, FLD.you_atemp + i),
            temporaryTimeout: cs.i8(u, FLD.you_atime + i),
        }])),
        // u.uprops[1..LAST_PROP]: struct prop {extrinsic, blocked, intrinsic}
        properties: Object.fromEntries(PROPERTIES.map((name, i) => {
            const prop = cs.elem(cs.at(u, FLD.you_uprops), i + 1, FLD.sizeof_prop);
            return [name, { intrinsic: cs.int64(prop, FLD.prop_intrinsic), extrinsic: cs.int64(prop, 0), blocked: cs.int64(prop, FLD.prop_blocked) }];
        })),
        visionRanges: { night: i32(FLD.you_nv_range), xray: i32(FLD.you_xray_range), unblindTelepathy: i32(FLD.you_unblind_telepat_range) },
        hunger: { nutrition: i32(FLD.you_uhunger), category: HUNGER[i32(FLD.you_uhs)] },
        alignment: {
            type: alignmentKey(cs.i8(u, FLD.you_ualign)),
            record: i32(FLD.you_ualign + FLD.align_record),
            abuse: i32(FLD.you_ualign + FLD.align_abuse),
            baseOriginal: alignmentKey(cs.i8(u, FLD.you_ualignbase + 1)), // ualignbase[A_ORIGINAL]
            baseCurrent: alignmentKey(cs.i8(u, FLD.you_ualignbase)), // ualignbase[A_CURRENT]
        },
        luck: { base: cs.i8(u, FLD.you_uluck), carriedBonus: cs.i8(u, FLD.you_moreluck) },
        combatBonuses: {
            toHit: cs.i8(u, FLD.you_uhitinc),
            damage: cs.i8(u, FLD.you_udaminc),
            armorClass: cs.i8(u, FLD.you_uac),
            spellProtection: cs.u8(u, FLD.you_uspellprot),
            spellProtectionRemaining: cs.u8(u, FLD.you_usptime),
            spellProtectionInterval: cs.u8(u, FLD.you_uspmtime),
        },
        prayer: {
            godAnger: i32(FLD.you_ugangr),
            artifactGifts: i32(FLD.you_ugifts),
            blessing: i32(FLD.you_ublessed),
            blessingCooldown: i32(FLD.you_ublesscnt),
            invulnerable: !!ubit(FLD.you_uinvulnerable, 4),
            demigodTurns: i32(FLD.you_udg_cnt),
        },
        rooms: {
            currentRooms: roomList(FLD.you_urooms),
            previousRooms: roomList(FLD.you_urooms0),
            enteredRooms: roomList(FLD.you_uentered),
            currentShops: roomList(FLD.you_ushops),
            previousShops: roomList(FLD.you_ushops0),
            enteredShops: roomList(FLD.you_ushops_entered),
            leftShops: roomList(FLD.you_ushops_left),
        },
        trap: {
            kind: i32(FLD.you_utrap) ? TRAP_KINDS[i32(FLD.you_utraptype)] : 'none',
            remainingTurns: i32(FLD.you_utrap),
        },
        swallowing: {
            active: !!ubit(FLD.you_uswallow, 0),
            swallowedTurns: i32(FLD.you_uswldtim),
            stuckTo: monsterRef(cs.ptr(u, FLD.you_ustuck)),
        },
        riding: {
            steed: monsterRef(cs.ptr(u, FLD.you_usteed)),
            gallopTurns: Number(cs.i64(u, FLD.you_ugallop)),
            totalRidingTurns: String(i32(FLD.you_urideturns)),
        },
        punishment: {
            ball: objectRef(ball),
            chain: objectRef(decl.uchain.v),
            feltMask: i32(FLD.you_bc_felt),
            // u.bc_order (ball.c): BCPOS_CHAIN 1 = chain on top of ball, BCPOS_BALL 2 = ball on top
            displayOrder: ball && bcOrder ? (bcOrder === 1 ? ['ball', 'chain'] : ['chain', 'ball']) : [],
            ballUnderlyingGlyph: glyph(i32(FLD.you_bglyph)),
            chainUnderlyingGlyph: glyph(i32(FLD.you_cglyph)),
        },
        equipment: {
            primaryWeapon: objectRef(decl.uwep.v),
            secondaryWeapon: objectRef(decl.uswapwep.v),
            quiver: objectRef(decl.uquiver.v),
            armor: objectRef(decl.uarm.v),
            cloak: objectRef(decl.uarmc.v),
            helmet: objectRef(decl.uarmh.v),
            shield: objectRef(decl.uarms.v),
            gloves: objectRef(decl.uarmg.v),
            boots: objectRef(decl.uarmf.v),
            shirt: objectRef(decl.uarmu.v),
            amulet: objectRef(decl.uamul.v),
            leftRing: objectRef(decl.uleft.v),
            rightRing: objectRef(decl.uright.v),
            facewear: objectRef(decl.ublindf.v),
            skin: objectRef(decl.uskin.v),
            showBashingReminder: !!cs.u8(decl.gu, FLD.instance_globals_u_unweapon), // gu.unweapon
        },
        inventory,
        skills: {
            slots: i32(FLD.you_weapon_slots),
            advances: skillsAdvanced,
            advancementHistory: Array.from({ length: skillsAdvanced }, (_, i) => skillKey(cs.i16(u, FLD.you_skill_record + 2 * i))),
            // u.weapon_skills[P_NONE..P_RIDING]: struct skills {skill, max_skill, advance}
            skills: Object.fromEntries(Array.from({ length: cs.NHC.P_NUM_SKILLS }, (_, i) => {
                const s = cs.elem(cs.at(u, FLD.you_weapon_skills), i, FLD.sizeof_skills);
                return [skillKey(i), { current: cs.i16(s, 0), maximum: cs.i16(s, FLD.skills_max_skill), advance: cs.u16(s, FLD.skills_advance) }];
            })),
            twoWeaponing: !!cs.u8(u, FLD.you_twoweap),
        },
        spells,
        conduct: Object.fromEntries(CONDUCTS.map((name, i) => [name, Number(cs.i64(u, FLD.you_uconduct + 8 * i))])),
        roleplay: {
            blind: !!cs.u8(roleplay, 0),
            nudist: !!cs.u8(roleplay, FLD.u_roleplay_nudist),
            deaf: !!cs.u8(roleplay, FLD.u_roleplay_deaf),
            pauper: !!cs.u8(roleplay, FLD.u_roleplay_pauper),
            rerollEnabled: !!cs.u8(roleplay, FLD.u_roleplay_reroll),
            bonesFilesLoaded: Number(cs.i64(roleplay, FLD.u_roleplay_numbones)),
            rerollsUsed: Number(cs.i64(roleplay, FLD.u_roleplay_numrerolls)),
        },
        // u.uevent bitfields (you.h struct u_event), from bit 0 of its first byte
        events: {
            minorOracle: !!ubit(FLD.you_uevent, 0),
            majorOracle: !!ubit(FLD.you_uevent, 1),
            readTribute: !!ubit(FLD.you_uevent, 2),
            questCalled: !!ubit(FLD.you_uevent, 3),
            questExpelled: !!ubit(FLD.you_uevent, 4),
            questCompleted: !!ubit(FLD.you_uevent, 5),
            castleTuneKnowledge: cs.u8(u, FLD.you_uevent) >> 6,
            openedCastleDrawbridge: !!ubit(FLD.you_uevent + 1, 0),
            invoked: !!ubit(FLD.you_uevent + 1, 1),
            enteredGehennom: !!ubit(FLD.you_uevent + 1, 2),
            handOfElbereth: (cs.u8(u, FLD.you_uevent + 1) >> 3) & 3,
            demigod: !!ubit(FLD.you_uevent + 1, 5),
            vibratingSquare: !!ubit(FLD.you_uevent + 1, 6),
            ascended: !!ubit(FLD.you_uevent + 1, 7),
            amuletWish: !!ubit(FLD.you_uevent + 2, 0),
        },
        // u.uhave bitfields: amulet, bell, book, menorah, questart
        possessions: {
            amulet: !!ubit(FLD.you_uhave, 0),
            bell: !!ubit(FLD.you_uhave, 1),
            book: !!ubit(FLD.you_uhave, 2),
            candelabrum: !!ubit(FLD.you_uhave, 3),
            questArtifact: !!ubit(FLD.you_uhave, 4),
        },
        achievements,
        mortality: i32(FLD.you_umortality),
        graveAriseSpecies: speciesOrNull(cs, i32(FLD.you_ugrave_arise)),
        moneyAtStart: cs.int64(u, FLD.you_umoney0),
        vaultTurns: i32(FLD.you_uinvault),
        sleepStartMove: cs.int64(u, FLD.you_usleep),
        lycanthropeSpecies: speciesOrNull(cs, i32(FLD.you_ulycn)),
        // u.usick_type: SICK_VOMITABLE 1, SICK_NONVOMITABLE 2
        sicknessKinds: [...(sickType & 1 ? ['food poisoning'] : []), ...(sickType & 2 ? ['illness'] : [])],
        confuseMonsterCharges: i32(FLD.you_umconf),
        creamBlindnessTurns: i32(FLD.you_ucreamed),
        inWater: !!ubit(FLD.you_uinwater, 1),
        canSenseUnsafeFood: !!ubit(FLD.you_uedibility, 6),
        lastCleansedMove: cs.int64(u, FLD.you_ucleansed),
        buried: !!ubit(FLD.you_uburied, 5),
        undetected: !!ubit(FLD.you_uundetected, 2),
        handedness: ubit(FLD.you_uhandedness, 7) ? 'left-handed' : 'right-handed',
        extensions: {},
    };
}

// ---- import (import.mjs) -------------------------------------------------------

/** Restore the hero from ctx.parts.global.hero (objects already exist in ctx.refs). */
export function restoreHero(ctx) {}
