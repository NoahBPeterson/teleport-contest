// dungeon.mjs — the global document's dungeon (FIELDS.md 11.1), knowledge
// (11.2), progress (11.3), static overlays (11.4), script state (11.5) and
// tutorial state (11.6).
//
// Sources: dungeon.c's svd.dungeons / svb.branches / svs.sp_levchn /
// svd.dungeon_topology / svm.mapseenchn and svl.level_info; o_init.c's
// objects[] and svd.disco; artifact.c's artiexist[] and artidisco[];
// svm.mvitals, svq.quest_status, svk.killer, rumors.c's oracle list.

import { objectKey, materialKey } from './objects.mjs';
import { monsterKey } from './monsters.mjs';
import { heroRecord, restoreHero } from './hero.mjs';

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['dungeon', 'artifact', 'lapi', 'nhlua', 'questpgr'];

/** Amask2align() of an AM_* mask (align.h), as enum alignment; also MSA_* 1..3 (mapseen msalign). */
const ALIGNMENTS = ['unaligned', 'chaotic', 'neutral', 'lawful', 'lawful'];
/** branch->type BR_STAIR .. BR_PORTAL (dungeon.h). */
const BRANCH_TYPES = ['stairs', 'no endpoint A', 'no endpoint B', 'portal'];
/** nhlib.lua's `align` entries, as enum alignment. */
const LUA_ALIGNMENTS = { law: 'lawful', neutral: 'neutral', chaos: 'chaotic' };
/** level_info[].flags bits (dungeon.h). */
const VISITED = 1, LFILE_EXISTS = 4;
/** levelAnchors member -> svd.dungeon_topology's d_<name>_level. */
const ANCHORS = {
    oracle: 'oracle', medusa: 'medusa', castle: 'stronghold', valley: 'valley', sanctum: 'sanctum',
    waterPlane: 'water', firePlane: 'fire', airPlane: 'air', earthPlane: 'earth', astralPlane: 'astral',
    questHome: 'qstart', questLocate: 'qlocate', questGoal: 'nemesis', minesEnd: 'mineend', sokobanEnd: 'sokoend',
    asmodeus: 'asmodeus', baalzebub: 'baalzebub', bigRoom: 'bigroom', fakeWizardPortal: 'portal', juiblex: 'juiblex',
    knox: 'knox', orcus: 'orcus', rogueLevel: 'rogue', wizardTower1: 'wiz1', wizardTower2: 'wiz2', wizardTower3: 'wiz3',
};
/** struct mapseen_feat's 2-bit counts, in bitfield order (dungeon.h). */
const FEATURES = ['fountains', 'sinks', 'altars', 'thrones', 'graves', 'trees', 'water', 'lava', 'ice', 'shops', 'temples'];
/** struct mapseen_flags' bits, in bitfield order (dungeon.h). */
const LEVEL_FLAGS = ['notReachable', 'forgotten', 'knownBones', 'oracle', 'sokobanSolved', 'bigRoom', 'castle',
    'castleTuneKnown', 'valley', 'sanctum', 'ludios', 'rogueLevel', 'questSummons', 'questing', 'vibratingSquare'];
/** Shop room types SHOPBASE .. CANDLESHOP (mkroom.h) as enum roomType. */
const SHOP_TYPES = ['shop base', ...['armor', 'scroll', 'potion', 'weapon', 'food', 'ring', 'wand', 'tool', 'book',
    'health food', 'candle'].map((s) => `${s} shop`)];
/** struct q_score's one-bit flags: bit number in the bitfield word (quest.h). */
const QUEST_FLAGS = {
    firstHomeReached: 0, metLeader: 1, leaderAngry: 5, questAssigned: 6, leaderKilled: 7, firstLocateReached: 8,
    metIntermediary: 9, finalQuestAssigned: 10, metNemesis: 14, nemesisKilled: 15, fightingNemesis: 16,
    cheatingDetected: 17, touchedArtifact: 18, offeredArtifact: 19, receivedThanks: 20, leaderDead: 27,
};
/** q_score ldrgend/nemgend/godgend: 0 male, 1 female, 2 neuter. */
const GENDERS = ['male', 'female', 'neuter'];
/** struct arti_info's bits, in bitfield order (artifact.h). */
const ARTIFACT_FLAGS = ['exists', 'found', 'gift', 'wish', 'named', 'viaDip', 'levelDefined', 'bones', 'randomlyGenerated'];
/** kinfo.format KILLED_BY_AN, KILLED_BY, NO_KILLER_PREFIX (hack.h). */
const KILLER_FORMATS = ['killed by an', 'killed by', 'no prefix'];
/** The properties delayed_killer() is called with (SICK, STONED, SLIMED, POLYMORPH), as enum property. */
const killerProperties = (NHC) => ({ [NHC.SICK]: 'fatal sickness', [NHC.STONED]: 'petrification', [NHC.SLIMED]: 'sliming', [NHC.POLYMORPH]: 'polymorph' });
/** The registered Lua hooks (FIELDS.md 11.5): ScriptCallbacks member, nhcb_name[] entry (decl.c), enum key,
 *  and the nhlib.lua function the tutorial registers for it with nh.callback(). */
const CALLBACKS = [['commandBefore', 'cmd_before', 'tutorial command filter', 'tutorial_cmd_before'],
    ['levelEnter', 'level_enter', 'tutorial enter', 'tutorial_enter'],
    ['levelLeave', 'level_leave', 'tutorial leave', 'tutorial_leave'], ['endTurn', 'end_turn', 'tutorial turn', 'tutorial_turn']];
/** File offsets of the oracles file's entries (dat/oracles, written by makedefs): entry 0 is the scornful one. */
const ORACLE_OFFSETS = [0xca, 0x268, 0x332, 0x3bf, 0x4fa, 0x5f8, 0x6af, 0x791, 0x85d, 0x99b, 0xa68, 0xb6c, 0xc7c,
    0xd9b, 0xe9c, 0xf96, 0x1076, 0x127e, 0x141f, 0x1623, 0x170a];
/** mapseen msrooms[] slots, (MAXNROFROOMS + 1) * 2 like svr.rooms[]. */
const ROOM_SLOTS = 82;

/** svd.dungeons[dnum]. */
const dungeonAt = (cs, dnum) => cs.elem(cs.decl.svd, dnum, cs.FLD.sizeof_dungeon);
/** "level:<ledger>" of the d_level at p. */
const levelId = (cs, p) => `level:${cs.c.dungeon.ledger_no(p)}`;
/** A one-character C id (boneid), or "" for '\0'. */
const charKey = (c) => (c ? String.fromCharCode(c) : '');
/** d_flags (dungeon.h): town, hellish, maze_like, rogue_like bits 0-3, align bits 4-6, unconnected bit 7. */
const dFlags = (f) => ({ hellish: !!(f & 2), mazeLike: !!(f & 4), rogueLike: !!(f & 8), unconnected: !!(f & 0x80) });

/** DungeonState (FIELDS.md 11.1): dungeons, branches, special levels, generated levels and anchors. */
export function dungeonState({ cs }) {
    const { FLD, decl: { svd, svb, svs, svn, svl, svm, svi } } = cs;
    const dungeonCount = cs.i32(svn, 0); // svn.n_dgns
    const topology = cs.at(svd, FLD.instance_globals_saved_d_dungeon_topology);
    const levelInfo = (ledger) => cs.u8(svl, FLD.instance_globals_saved_l_level_info + ledger);
    const mapseen = new Map([...cs.chain(cs.ptr(svm, 0), 0)].map((m) => [levelId(cs, cs.at(m, FLD.mapseen_lev)), m]));

    const names = [], dungeons = {}, generatedLevels = {};
    for (let dnum = 0; dnum < dungeonCount; dnum++) {
        const d = dungeonAt(cs, dnum), name = cs.cstr(d), flags = cs.u8(d, FLD.dungeon_flags);
        const ledgerStart = cs.i32(d, FLD.dungeon_ledger_start), depthStart = cs.i32(d, FLD.dungeon_depth_start);
        const levelCount = cs.i16(d, FLD.dungeon_num_dunlevs);
        names.push(name);
        dungeons[name] = {
            displayName: name,
            prototype: cs.cstr(d, FLD.dungeon_proto),
            bonesKey: charKey(cs.u8(d, FLD.dungeon_boneid)),
            fillLevel: cs.cstr(d, FLD.dungeon_fill_lvl),
            themedRooms: cs.cstr(d, FLD.dungeon_themerms),
            entryLevelNumber: cs.i16(d, FLD.dungeon_entry_lev),
            reachedLevelNumber: cs.i16(d, FLD.dungeon_dunlev_ureached),
            levelCount, ledgerStart, depthStart,
            alignment: ALIGNMENTS[(flags >> 4) & 7],
            ...dFlags(flags),
            themedRoomsAlignmentOrder: themedRoomsAlignmentOrder(cs, dnum),
        };
        // a level is generated once it has a level file, a mapseen record or the VISITED bit
        for (let dlevel = 1; dlevel <= levelCount; dlevel++) {
            const ledger = ledgerStart + dlevel, id = `level:${ledger}`, info = levelInfo(ledger);
            if (!(info & (VISITED | LFILE_EXISTS)) && !mapseen.has(id)) continue;
            generatedLevels[id] = {
                level: id,
                address: { levelId: id, dungeon: name, depth: depthStart + dlevel - 1, ledger },
                visited: !!(info & VISITED),
                partExists: !!(info & LFILE_EXISTS),
                annotation: mapseen.has(id) ? cs.strField(mapseen.get(id), FLD.mapseen_custom) : null,
            };
        }
    }

    // svb.branches, in chain order; the unplaced Fort Ludios entrance has end1.dnum == n_dgns
    const branches = {};
    for (const b of cs.chain(cs.ptr(svb, 0), 0)) {
        const id = `branch:${cs.i32(b, FLD.branch_id)}`;
        const end = (off) => (cs.i16(b, off) === dungeonCount ? { kind: 'unplaced' } : { kind: 'level', level: levelId(cs, cs.at(b, off)) });
        branches[id] = {
            id, endpointA: end(FLD.branch_end1), endpointB: end(FLD.branch_end2),
            type: BRANCH_TYPES[cs.i32(b, FLD.branch_type)],
            endOrientation: cs.u8(b, FLD.branch_end1_up) ? 'endpoint A upward' : 'endpoint B upward',
        };
    }

    // svs.sp_levchn, numbered from 1 in chain order
    const specialLevels = {};
    for (const s of cs.chain(cs.ptr(svs, FLD.instance_globals_saved_s_sp_levchn), 0)) {
        const f = cs.u8(s, FLD.s_level_flags);
        specialLevels[`special:${Object.keys(specialLevels).length + 1}`] = {
            key: cs.cstr(s, FLD.s_level_proto),
            level: levelId(cs, cs.at(s, FLD.s_level_dlevel)),
            bonesKey: charKey(cs.u8(s, FLD.s_level_boneid)),
            variantCount: cs.u8(s, FLD.s_level_rndlevs),
            alignment: ALIGNMENTS[(f >> 4) & 7],
            flags: { town: !!(f & 1), ...dFlags(f) },
        };
    }

    // dungeon_topology's d_level anchors; an unassigned one is {0, 0} (Lassigned())
    const levelAnchors = {};
    for (const [anchor, name] of Object.entries(ANCHORS)) {
        const lev = cs.at(topology, FLD[`dgn_topology_d_${name}_level`] ?? 0);
        levelAnchors[anchor] = cs.i16(lev) || cs.i16(lev, 2) ? levelId(cs, lev) : null;
    }
    const dungeonOf = (name) => names[cs.i16(topology, FLD[`dgn_topology_d_${name}_dnum`])];
    const invX = cs.i16(svi, 0), invY = cs.i16(svi, 2); // svi.inv_pos

    return {
        dungeons, branches, branchOrder: Object.keys(branches),
        specialLevels, specialLevelOrder: Object.keys(specialLevels),
        generatedLevels,
        mainDungeon: names[0],
        minesDungeon: dungeonOf('mines'), questDungeon: dungeonOf('quest'), sokobanDungeon: dungeonOf('sokoban'),
        tutorialDungeon: dungeonOf('tutorial'), towerDungeon: dungeonOf('tower'),
        levelAnchors,
        // movebubbles()'s `static boolean up` (mkmaze.c) is out of reach; it is FALSE until the hero meets the
        // Plane of Water or Air bubbles
        planeBubbleTraversal: 'reverse',
        invocationPosition: invX || invY ? [invX, invY] : null,
    };
}

/**
 * The shuffled `align` table nhlib.lua leaves in a dungeon's themed-room Lua
 * state (gl.luathemes[dnum], kept by makerooms()), or null while that state is
 * not loaded. Reading it pushes and pops the Lua stack only.
 */
function themedRoomsAlignmentOrder(cs, dnum) {
    const L = cs.ptr(cs.decl.gl, cs.FLD.instance_globals_l_luathemes + 8 * dnum);
    if (!L) return null;
    const lua = cs.c.lapi, run = (gen) => gen.next().value; // generators that never suspend here
    run(lua.lua_getglobal(L, cs.cptr.lit('align')));
    const order = [1n, 2n, 3n].map((i) => {
        run(lua.lua_rawgeti(L, -1, i));
        const name = cs.cstr(run(lua.lua_tolstring(L, -1, null)));
        run(lua.lua_settop(L, -2));
        return LUA_ALIGNMENTS[name];
    });
    run(lua.lua_settop(L, -2));
    return order;
}

/** A disco[] array (svd.disco or the tutorial's saved copy): discovered types, grouped by class
 *  (bases[]), 0 for an empty slot. */
function discoveries(cs, disco) {
    const out = [];
    for (let i = 0; i < cs.NHC.NUM_OBJECTS; i++) {
        const otyp = cs.i16(disco, 2 * i);
        if (otyp) out.push(objectKey(cs, otyp));
    }
    return out;
}

/** An mvitals[] array's MV_KNOWS_EGG flags; unrecognized species are left out (their default is false). */
function eggKnowledge(cs, mvitals) {
    const out = {};
    for (let pm = 0; pm < cs.NHC.NUMMONS; pm++) if (cs.u8(mvitals, 4 * pm + cs.FLD.mvitals_mvflags) & 0x08) out[monsterKey(cs, pm)] = true;
    return out;
}

/** An mvitals[] array (svm.mvitals or the tutorial's saved copy) as MonsterVitality records. */
function monsterVitality(cs, mvitals) {
    const { FLD } = cs, out = {};
    for (let pm = 0; pm < cs.numMonsters; pm++) {
        const mv = cs.elem(mvitals, pm, 4), flags = cs.u8(mv, FLD.mvitals_mvflags);
        out[monsterKey(cs, pm)] = {
            born: cs.u8(mv, 0), died: cs.u8(mv, FLD.mvitals_died),
            genocided: !!(flags & 0x02), extinct: !!(flags & 0x01), // G_GENOD, G_EXTINCT
            seenClose: !!cs.bit(mv, FLD.mvitals_seen_close, 0), photographed: !!cs.bit(mv, FLD.mvitals_photographed, 1),
        };
    }
    return out;
}

/** KnowledgeState (11.2): object type knowledge and discoveries, level overview (mapseen), egg knowledge. */
export function knowledgeState({ cs }) {
    const { FLD, NHC, decl: { svd, svm } } = cs;
    const objectTypeKnowledge = {};
    for (let otyp = 0; otyp < cs.numObjects; otyp++) {
        if (!cs.objectName(otyp)) continue; // an appearance-only slot is not an object type
        const oc = cs.objclass(otyp);
        // oc_{sell,buy}_{min,max}seen; never-seen is the reversed sentinel min ~0UL > max 0 (shk.c)
        const seen = (minOff, maxOff) => {
            const min = BigInt.asUintN(64, cs.i64(oc, minOff)), max = BigInt.asUintN(64, cs.i64(oc, maxOff));
            return min > max ? [null, null] : [String(min), String(max)];
        };
        const [sellPriceMinimumSeen, sellPriceMaximumSeen] = seen(FLD.objclass_oc_sell_minseen, FLD.objclass_oc_sell_maxseen);
        const [buyPriceMinimumSeen, buyPriceMaximumSeen] = seen(FLD.objclass_oc_buy_minseen, FLD.objclass_oc_buy_maxseen);
        objectTypeKnowledge[objectKey(cs, otyp)] = {
            nameKnown: !!cs.bit(oc, FLD.objclass_oc_name_known, 0),
            encountered: !!cs.bit(oc, FLD.objclass_oc_encountered, 3),
            userName: cs.strField(oc, FLD.objclass_oc_uname),
            sellPriceMinimumSeen, sellPriceMaximumSeen, buyPriceMinimumSeen, buyPriceMaximumSeen,
        };
    }

    // svm.mapseenchn: the dungeon overview's per-level memory
    const levelOverview = {};
    for (const m of cs.chain(cs.ptr(svm, 0), 0)) {
        const id = levelId(cs, cs.at(m, FLD.mapseen_lev));
        const feat = cs.u32(m, FLD.mapseen_feat), flags = cs.u16(m, FLD.mapseen_flags);
        const altar = (feat >> 22) & 3, shop = (feat >> 24) & 31, branch = cs.ptr(m, FLD.mapseen_br);
        const rooms = [];
        for (let i = 0; i < ROOM_SLOTS; i++) {
            const r = cs.u8(m, FLD.mapseen_msrooms + 4 * i); // msrooms[i]: seen bit 0, untended bit 1
            if (r & 3) rooms.push({ room: `room:${i}`, seen: !!(r & 1), untended: !!(r & 2) });
        }
        levelOverview[id] = {
            level: id,
            features: {
                ...Object.fromEntries(FEATURES.map((name, i) => [name, (feat >> (2 * i)) & 3])),
                altarAlignment: altar ? ALIGNMENTS[altar] : null,
                // feat.shoptype: 0 none or mixed, SHOPBASE - 1 a shop without its shopkeeper, else the room type
                shopType: !shop ? null : shop < NHC.SHOPBASE ? 'untended' : SHOP_TYPES[shop - NHC.SHOPBASE],
            },
            flags: Object.fromEntries(LEVEL_FLAGS.map((name, i) => [name, !!((flags >> i) & 1)])),
            customName: cs.strField(m, FLD.mapseen_custom),
            rooms,
            finalRestingPlaces: [...cs.chain(cs.ptr(m, FLD.mapseen_final_resting_place), 0)].map((c) => ({
                who: cs.cstr(c, FLD.cemetery_who), deathReason: cs.cstr(c, FLD.cemetery_how),
                deathDatetime: cs.cstr(c, FLD.cemetery_when),
                position: [cs.i16(c, FLD.cemetery_frpx), cs.i16(c, FLD.cemetery_frpy)],
                known: !!cs.u8(c, FLD.cemetery_bonesknown),
            })),
            knownBranch: branch ? `branch:${cs.i32(branch, FLD.branch_id)}` : null,
        };
    }

    const mvitals = cs.at(svm, FLD.instance_globals_saved_m_mvitals);
    return {
        objectDiscoveries: discoveries(cs, cs.at(svd, FLD.instance_globals_saved_d_disco)),
        objectTypeKnowledge, levelOverview, eggKnowledge: eggKnowledge(cs, mvitals), extensions: {},
    };
}

/**
 * artifact.c's file-static artiexist[] and artidisco[]. The transpiled module
 * exports them only through its reset hook, which hands each saved binding to
 * a restorer and stores what it returns; an identity restorer reads the live
 * buffers. The hook also rebinds two scalars to their startup values,
 * touch_blasted (FALSE; reset by every touch_artifact() before it is read) and
 * retouch_equipment()'s recursion depth (0 outside the call), so the game is
 * unchanged at a command boundary.
 */
function artifactTables(cs) {
    const live = [], keep = (saved) => (live.push(saved.v), saved.v), artifact = cs.c.artifact;
    try {
        artifact.__resetState(keep);
    } catch {
        // A game graph that is never reset has no snapshot: take one of the live bindings first.
        artifact.__captureState((v) => ({ v }));
        artifact.__resetState(keep);
    }
    return { artiexist: live[1], artidisco: live[2] };
}

/** ProgressState (11.3): quest status, artifacts, remaining oracles, monster vitality (mvitals), castle tune, killers. */
export function progressState({ cs }) {
    const { FLD, NHC, decl: { svq, svm, svo, go, svt, svk } } = cs;
    const q = cs.u32(svq, 0), bits = (at, width) => (q >>> at) & ((1 << width) - 1); // svq.quest_status bitfields
    const leader = cs.u32(svq, FLD.q_score_leader_m_id);
    const quest = {
        ...Object.fromEntries(Object.entries(QUEST_FLAGS).map(([name, at]) => [name, !!bits(at, 1)])),
        readinessRejections: bits(2, 3), // not_ready
        goalVisits: bits(11, 3), // made_goal
        leaderGender: GENDERS[bits(21, 2)], nemesisGender: GENDERS[bits(23, 2)], deityGender: GENDERS[bits(25, 2)],
        leader: leader ? `monster:${leader}` : null,
    };

    const { artiexist, artidisco } = artifactTables(cs);
    const artifacts = {}, artifactDiscoveryOrder = [];
    for (let a = 1; a <= cs.numArtifacts; a++) {
        const flags = cs.u16(artiexist, 4 * a);
        artifacts[cs.artifactKey(a)] = Object.fromEntries(ARTIFACT_FLAGS.map((name, i) => [name, !!((flags >> i) & 1)]));
        const found = cs.i16(artidisco, 2 * (a - 1)); // artidisco[]: discovery order, 0 after the last
        if (found) artifactDiscoveryOrder.push(cs.artifactKey(found));
    }

    // svo.oracle_loc[0 .. oracle_cnt): file offsets, loaded on the first consultation (go.oracle_flg > 0)
    const remainingOracles = [];
    if (cs.i32(go, FLD.instance_globals_o_oracle_flg) > 0) {
        const loc = cs.ptr(svo, FLD.instance_globals_saved_o_oracle_loc);
        for (let i = 0; i < cs.u32(svo, 0); i++) {
            const n = ORACLE_OFFSETS.indexOf(Number(cs.i64(loc, 8 * i)));
            remainingOracles.push(n ? `oracle ${n}` : 'scornful oracle');
        }
    }

    // svk.killer: the immediate attribution, then its `next` chain of delayed ones (newest first)
    const killerName = (k) => cs.cstr(k, FLD.kinfo_name);
    const killerFormat = (k) => KILLER_FORMATS[cs.i32(k, FLD.kinfo_format)];
    return {
        quest, artifacts, artifactDiscoveryOrder, remainingOracles,
        monsterVitality: monsterVitality(cs, cs.at(svm, FLD.instance_globals_saved_m_mvitals)),
        castleTune: cs.cstr(svt, 0), // svt.tune
        immediateKiller: killerName(svk) ? { format: killerFormat(svk), name: killerName(svk) } : null,
        delayedKillers: [...cs.chain(cs.ptr(svk, 0), 0)].map((k) => ({
            property: killerProperties(NHC)[cs.i32(k, FLD.kinfo_id)], format: killerFormat(k), name: killerName(k),
        })),
        extensions: {},
    };
}

/** StaticOverlays (11.4): fruits, and the object and appearance definitions as this game has them (shuffles, colors). */
export function staticOverlays({ cs }) {
    const { FLD, NHC, decl: { gf, c_obj_colors } } = cs;
    const fruits = [...cs.chain(cs.ptr(gf, FLD.instance_globals_f_ffruit), FLD.fruit_nextf)]
        .map((f) => ({ id: `fruit:${cs.i32(f, FLD.fruit_fid)}`, name: cs.cstr(f) }));

    const objectDefinitions = {}, appearanceDefinitions = {};
    for (let otyp = 0; otyp < cs.numObjects; otyp++) {
        const oc = cs.objclass(otyp), color = cs.u8(oc, FLD.objclass_oc_color);
        const describedBy = cs.i16(oc, FLD.objclass_oc_descr_idx); // repointed by the appearance shuffles
        const overlay = {
            unidentifiedDescription: cs.objectDescription(otyp),
            color: color === 8 ? 'no color' : cs.cstr(cs.ptr(c_obj_colors, 8 * color)), // NO_COLOR; c_obj_colors[]
            material: materialKey(cs, cs.u8(oc, FLD.objclass_oc_material) >> 3),
            tough: !!cs.bit(oc, FLD.objclass_oc_tough, 1),
            descriptionSource: describedBy === otyp ? null : objectKey(cs, describedBy),
        };
        if (!cs.objectName(otyp)) appearanceDefinitions[objectKey(cs, otyp)] = overlay;
        else objectDefinitions[objectKey(cs, otyp)] = { ...overlay, generationProbability: cs.i16(oc, FLD.objclass_oc_prob), directionBehavior: directionBehavior(cs, oc) };
    }
    return { fruits, objectDefinitions, appearanceDefinitions, extensions: {} };
}

/** Zap styles 0, NODIR, IMMEDIATE, RAY of oc_dir (objclass.h) for wands and spellbooks. */
const ZAP_STYLES = ['not applicable', 'non-directional', 'immediate', 'ray'];
/** Strike modes PIERCE, SLASH, WHACK: the bits of oc_dir for weapon-like objects. */
const STRIKE_MODES = ['piercing', 'slashing', 'whacking'];

/** How oc_dir is read for an objclass: 'zap' for wands and spellbooks; 'strike' for weapons,
 *  weapon-tools (a tool with an oc_skill, is_weptool()), iron balls and chains; else null. */
function directionKind(cs, oc) {
    const { NHC, FLD } = cs, cls = cs.i8(oc, FLD.objclass_oc_class);
    if (cls === NHC.WAND_CLASS || cls === NHC.SPBOOK_CLASS) return 'zap';
    const strikes = [NHC.WEAPON_CLASS, NHC.BALL_CLASS, NHC.CHAIN_CLASS].includes(cls)
        || (cls === NHC.TOOL_CLASS && cs.i8(oc, FLD.objclass_oc_subtyp) !== 0);
    return strikes ? 'strike' : null;
}

/** oc_dir read by class (FIELDS.md 11.4); every other class is 'none'. */
function directionBehavior(cs, oc) {
    const kind = directionKind(cs, oc), dir = cs.u8(oc, cs.FLD.objclass_oc_dir) & 7;
    if (kind === 'zap') return ZAP_STYLES[dir];
    const modes = STRIKE_MODES.filter((_, i) => kind && (dir >> i) & 1);
    return !modes.length ? 'none' : modes.length < 3 ? modes.join(' and ') : 'piercing, slashing, and whacking';
}

/** ScriptState (11.5): Lua callback registrations, whether the tutorial transition is still available, whether quest text is loaded. */
export function scriptState({ cs }) {
    const { FLD, decl: { nhcb_counts, flags, u, svq, svd } } = cs;
    // nhcore_call_available[] (nhlua.c) is out of reach: the tutorial hooks are spent once the
    // hero has been in the tutorial dungeon and left it
    const topology = FLD.instance_globals_saved_d_dungeon_topology;
    const tutorial = cs.i16(svd, topology + FLD.dgn_topology_d_tutorial_dnum);
    const leftTutorial = cs.i16(dungeonAt(cs, tutorial), FLD.dungeon_dunlev_ureached) > 0 && cs.i16(u, FLD.you_uz) !== tutorial;
    // questpgr.c's static questlua is out of reach: it is loaded by the first com_pager(), which is the
    // `legacy` intro, the leader's call (u.uevent.qcalled) or the first quest-home message (first_start)
    const questTextLoaded = !!cs.u8(flags, FLD.flag_legacy) || !!cs.bit(u, FLD.you_uevent, 3) || !!(cs.u32(svq, 0) & 1);
    return {
        kind: 'upstream-5.0.0',
        data: {
            // nhcb_counts[NHCB_*]: how many Lua callbacks are registered for each hook (only the tutorial's exist)
            callbacks: Object.fromEntries(CALLBACKS.map(([name, , key], i) => [name, cs.i32(nhcb_counts, 4 * i) > 0 ? [key] : []])),
            tutorialTransitionAvailable: !leftTutorial,
            questTextLoaded,
        },
    };
}

/**
 * Call fn(L) with nhlib.lua's file-scope `tutorial_events` table on top of gl.luacore's stack: it is
 * an upvalue of the tutorial_turn() that state runs as the end-of-turn hook.
 */
function withTutorialEvents(cs, fn) {
    const L = cs.ptr(cs.decl.gl, cs.FLD.instance_globals_l_luacore), lua = cs.c.lapi;
    if (!L) return undefined;
    let result;
    cs.run(lua.lua_getglobal(L, cs.cptr.lit('tutorial_turn')));
    for (let n = 1, name; (name = cs.run(lua.lua_getupvalue(L, -1, n))); n++) {
        if (cs.cstr(name) === 'tutorial_events') result = fn(L);
        cs.run(lua.lua_settop(L, -2));
    }
    cs.run(lua.lua_settop(L, -2));
    return result;
}

/** The hunger warning, tutorial_events' only entry, has fired and been removed: the table is empty. */
function hungerWarningCompleted(cs) {
    const lua = cs.c.lapi;
    return !!withTutorialEvents(cs, (L) => {
        cs.run(lua.lua_pushnil(L));
        const more = cs.run(lua.lua_next(L, -2)); // pushes the first key and value, if any
        if (more) cs.run(lua.lua_settop(L, -3));
        return !more;
    });
}

/**
 * The tutorial record (FIELDS.md 11.6), or null for the neutral state (the default). While the
 * hero is in the tutorial, nh.gamestate() keeps the game it left in gg.gmst_* (nhlua.c).
 */
export function tutorialState(ctx) {
    const { cs } = ctx, { FLD, decl: { gg } } = cs;
    const completed = hungerWarningCompleted(cs), suspended = cs.u8(gg, FLD.instance_globals_g_gmst_stored);
    if (!completed && !suspended) return null;
    const mvitals = cs.ptr(gg, FLD.instance_globals_g_gmst_mvitals);
    return {
        hungerWarningCompleted: completed,
        suspension: suspended ? {
            moves: cs.int64(gg, FLD.instance_globals_g_gmst_moves),
            hero: heroRecord(ctx, {
                u: cs.ptr(gg, FLD.instance_globals_g_gmst_ubak), invent: cs.ptr(gg, FLD.instance_globals_g_gmst_invent),
                spells: cs.at(gg, FLD.instance_globals_g_gmst_spl_book),
            }),
            objectDiscoveries: discoveries(cs, cs.ptr(gg, FLD.instance_globals_g_gmst_disco)),
            monsterVitality: monsterVitality(cs, mvitals),
            eggKnowledge: eggKnowledge(cs, mvitals),
        } : null,
    };
}

// ---- import (import.mjs) -------------------------------------------------------
//
// The booted game already holds a dungeon built from the record's seed, but
// its layout can differ (a random character pick at the original start draws
// numbers before init_dungeons()), so every saved fact is written back. The
// records may be canonical, with schema defaults left out.

/** Restore dungeon layout, knowledge, progress, overlays, script and tutorial state. */
export function restoreDungeon(ctx) {
    const { cs, parts: { global: g } } = ctx;
    const keys = { objects: new Map(), monsters: new Map() }; // ruleset key -> otyp / pm
    for (let otyp = 0; otyp < cs.numObjects; otyp++) keys.objects.set(objectKey(cs, otyp), otyp);
    for (let pm = 0; pm < cs.numMonsters; pm++) keys.monsters.set(monsterKey(cs, pm), pm);
    restoreLayout(cs, g.dungeon, g.knowledge.levelOverview ?? {});
    restoreKnowledge(cs, keys, g.knowledge, g.staticOverlays);
    restoreProgress(cs, keys, g.progress, g.knowledge.eggKnowledge);
    // questpgr.c's cached quest-text Lua state: stinky_nemesis() loads it through com_pager_core()
    // asking for the text back instead of showing it (its mon argument is unused). Loading spends
    // nhlib.lua's two shuffle draws, which the RNG restore (last) overwrites.
    if (g.scriptState?.data?.questTextLoaded) cs.run(cs.c.questpgr.stinky_nemesis(null));
    restoreScript(cs, g.scriptState?.data?.callbacks ?? {});
    restoreTutorial(ctx, keys, g.tutorial);
    // Not restorable: the tutorial hooks' nhcore_call_available (a file static) and
    // planeBubbleTraversal (a function static).
}

/** Register the saved hooks as nh.callback() does: nhcb_counts[] and nhcore.lua's nh_callback_set(). */
function restoreScript(cs, callbacks) {
    const L = cs.ptr(cs.decl.gl, cs.FLD.instance_globals_l_luacore), lua = cs.c.lapi;
    CALLBACKS.forEach(([name, hook, , fn], i) => {
        const registered = (callbacks[name] ?? []).length;
        if (registered === (cs.i32(cs.decl.nhcb_counts, 4 * i) > 0 ? 1 : 0)) return;
        cs.setI32(cs.decl.nhcb_counts, 4 * i, registered);
        cs.run(lua.lua_getglobal(L, cs.cptr.lit(registered ? 'nh_callback_set' : 'nh_callback_rm')));
        cs.run(lua.lua_pushstring(L, cs.cptr.lit(hook)));
        cs.run(lua.lua_pushstring(L, cs.cptr.lit(fn)));
        cs.run(lua.lua_callk(L, 2, 0, 0n, null));
    });
}

/**
 * The tutorial record: a fired hunger warning is removed from tutorial_events, and a suspended
 * game is put in gg.gmst_* as nh.gamestate() stores it (its inventory is linked by entities.mjs).
 */
function restoreTutorial(ctx, keys, tutorial) {
    const { cs } = ctx, { FLD, NHC, decl: { gg, u, svm } } = cs, lua = cs.c.lapi;
    if (tutorial?.hungerWarningCompleted) {
        withTutorialEvents(cs, (L) => {
            cs.run(lua.lua_pushnil(L));
            cs.run(lua.lua_rawseti(L, -2, 1n));
        });
    }
    const s = tutorial?.suspension;
    if (!s) return;
    const ubak = cs.cptr.dup(u, FLD.sizeof_you), disco = cs.cptr.malloc(2 * NHC.NUM_OBJECTS);
    const mvitals = cs.cptr.dup(cs.at(svm, FLD.instance_globals_saved_m_mvitals), 4 * NHC.NUMMONS);
    putDiscoveries(cs, keys, disco, s.objectDiscoveries);
    putVitality(cs, keys, mvitals, s.monsterVitality, s.eggKnowledge);
    restoreHero(ctx, { hero: s.hero, u: ubak, spells: cs.at(gg, FLD.instance_globals_g_gmst_spl_book) });
    cs.setPtr(gg, FLD.instance_globals_g_gmst_ubak, ubak);
    cs.setPtr(gg, FLD.instance_globals_g_gmst_disco, disco);
    cs.setPtr(gg, FLD.instance_globals_g_gmst_mvitals, mvitals);
    cs.setI64(gg, FLD.instance_globals_g_gmst_moves, s.moves);
    cs.setI8(gg, FLD.instance_globals_g_gmst_stored, 1);
}

/** Copy a JS string into the char array at p + off. */
const putStr = (cs, p, off, s) => cs.cptr.strcpy(cs.at(p, off), cs.cptr.lit(s));
/** A new C string (NetHack's dupstr()); null stays NULL. */
const newStr = (cs, s) => (s == null ? null : cs.cptr.lit(s));
/** Store `width` bits of v at bit `shift` of the byte at p + off. */
const putBits = (cs, p, off, shift, width, v) => cs.cptr.stBits(cs.at(p, off), shift, width, 0, Number(v));
/** Link freshly allocated C structs in order through the pointer at nextOff; returns the head. */
function linkChain(cs, nodes, nextOff) {
    nodes.forEach((n, i) => cs.setPtr(n, nextOff, nodes[i + 1] ?? null));
    return nodes[0] ?? null;
}
/** Point the d_level at p to "level:<ledger>" (ledger_to_dnum / ledger_to_dlev). */
function putLevel(cs, p, id) {
    const ledger = Number(id.split(':')[1]);
    cs.setI16(p, 0, cs.run(cs.c.dungeon.ledger_to_dnum(ledger)));
    cs.setI16(p, 2, cs.run(cs.c.dungeon.ledger_to_dlev(ledger)));
}
/** d_flags from a record's booleans (bit layout as dFlags()). */
const packFlags = (f, alignment) => (f.town ? 1 : 0) | (f.hellish ? 2 : 0) | (f.mazeLike ? 4 : 0) | (f.rogueLike ? 8 : 0)
    | (ALIGNMENTS.indexOf(alignment) << 4) | (f.unconnected ? 0x80 : 0);

function restoreLayout(cs, d, overview) {
    const { FLD, decl: { svd, svb, svs, svn, svl, svm, svi } } = cs;
    const dungeonCount = cs.i32(svn, 0), names = [];
    const generated = d.generatedLevels ?? {};
    for (let dnum = 0; dnum < dungeonCount; dnum++) {
        const p = dungeonAt(cs, dnum), name = cs.cstr(p), rec = d.dungeons[name];
        names.push(name);
        putStr(cs, p, FLD.dungeon_proto, rec.prototype);
        putStr(cs, p, FLD.dungeon_fill_lvl, rec.fillLevel);
        putStr(cs, p, FLD.dungeon_themerms, rec.themedRooms);
        cs.setI8(p, FLD.dungeon_boneid, rec.bonesKey.charCodeAt(0) || 0);
        cs.setI8(p, FLD.dungeon_flags, packFlags(rec, rec.alignment));
        cs.setI16(p, FLD.dungeon_entry_lev, rec.entryLevelNumber);
        cs.setI16(p, FLD.dungeon_num_dunlevs, rec.levelCount);
        cs.setI16(p, FLD.dungeon_dunlev_ureached, rec.reachedLevelNumber);
        cs.setI32(p, FLD.dungeon_ledger_start, rec.ledgerStart);
        cs.setI32(p, FLD.dungeon_depth_start, rec.depthStart);
        restoreThemedRooms(cs, dnum, rec.themedRoomsAlignmentOrder ?? null);
        // level_info[]: VISITED and LFILE_EXISTS from the generated-level records
        for (let ledger = rec.ledgerStart + 1; ledger <= rec.ledgerStart + rec.levelCount; ledger++) {
            const at = FLD.instance_globals_saved_l_level_info + ledger, lev = generated[`level:${ledger}`];
            const info = cs.u8(svl, at) & ~(VISITED | LFILE_EXISTS);
            cs.setI8(svl, at, info | (lev?.visited ? VISITED : 0) | (lev?.partExists ? LFILE_EXISTS : 0));
        }
    }

    // svb.branches, rebuilt in branchOrder; an unplaced end gets the placeholder dnum n_dgns
    const branchNodes = new Map();
    for (const id of d.branchOrder ?? []) {
        const rec = d.branches[id], b = cs.cptr.malloc(FLD.branch_end1_up + 8);
        cs.setI32(b, FLD.branch_id, Number(id.split(':')[1]));
        cs.setI32(b, FLD.branch_type, BRANCH_TYPES.indexOf(rec.type));
        for (const [end, off] of [[rec.endpointA, FLD.branch_end1], [rec.endpointB, FLD.branch_end2]]) {
            if (end.kind === 'level') putLevel(cs, cs.at(b, off), end.level);
            else cs.setI16(b, off, dungeonCount);
        }
        cs.setI8(b, FLD.branch_end1_up, rec.endOrientation === 'endpoint A upward' ? 1 : 0);
        branchNodes.set(id, b);
    }
    cs.setPtr(svb, 0, linkChain(cs, [...branchNodes.values()], 0));

    // svs.sp_levchn, rebuilt in specialLevelOrder
    cs.setPtr(svs, FLD.instance_globals_saved_s_sp_levchn, linkChain(cs, (d.specialLevelOrder ?? []).map((id) => {
        const rec = d.specialLevels[id], s = cs.cptr.malloc(FLD.s_level_flags + 8);
        putLevel(cs, cs.at(s, FLD.s_level_dlevel), rec.level);
        putStr(cs, s, FLD.s_level_proto, rec.key);
        cs.setI8(s, FLD.s_level_boneid, rec.bonesKey.charCodeAt(0) || 0);
        cs.setI8(s, FLD.s_level_rndlevs, rec.variantCount);
        cs.setI8(s, FLD.s_level_flags, packFlags(rec.flags, rec.alignment));
        return s;
    }), 0));

    // svd.dungeon_topology: the anchors ({0, 0} when unassigned) and the named dungeons' numbers
    const topology = cs.at(svd, FLD.instance_globals_saved_d_dungeon_topology);
    for (const [anchor, name] of Object.entries(ANCHORS)) {
        const lev = cs.at(topology, FLD[`dgn_topology_d_${name}_level`] ?? 0), id = d.levelAnchors[anchor];
        if (id) putLevel(cs, lev, id);
        else cs.setI32(lev, 0, 0);
    }
    for (const [name, key] of [['mines', 'minesDungeon'], ['quest', 'questDungeon'], ['sokoban', 'sokobanDungeon'],
        ['tutorial', 'tutorialDungeon'], ['tower', 'towerDungeon']]) {
        cs.setI16(topology, FLD[`dgn_topology_d_${name}_dnum`], names.indexOf(d[key]));
    }
    const [invX, invY] = d.invocationPosition ?? [0, 0];
    cs.setI16(svi, 0, invX);
    cs.setI16(svi, 2, invY);

    // svm.mapseenchn, rebuilt in init_mapseen()'s order: by dungeon number, then level number
    const levelOf = (id) => { const p = cs.cptr.malloc(4); putLevel(cs, p, id); return [cs.i16(p), cs.i16(p, 2)]; };
    const memories = Object.values(overview).map((m) => [levelOf(m.level), m])
        .sort(([[d1, l1]], [[d2, l2]]) => d1 - d2 || l1 - l2);
    cs.setPtr(svm, 0, linkChain(cs, memories.map(([[dnum, dlevel], m]) => {
        const p = cs.cptr.malloc(FLD.mapseen_final_resting_place + 8), f = m.features;
        cs.setI16(p, FLD.mapseen_lev, dnum);
        cs.setI16(p, FLD.mapseen_lev + 2, dlevel);
        const shop = f.shopType == null ? 0 : f.shopType === 'untended' ? cs.NHC.SHOPBASE - 1 : cs.NHC.SHOPBASE + SHOP_TYPES.indexOf(f.shopType);
        const feat = FEATURES.reduce((v, name, i) => v | (f[name] << (2 * i)), 0)
            | ((f.altarAlignment ? ALIGNMENTS.indexOf(f.altarAlignment) : 0) << 22) | (shop << 24);
        cs.setI32(p, FLD.mapseen_feat, feat);
        cs.setI16(p, FLD.mapseen_flags, LEVEL_FLAGS.reduce((v, name, i) => v | ((m.flags[name] ? 1 : 0) << i), 0));
        cs.setPtr(p, FLD.mapseen_custom, newStr(cs, m.customName ?? null));
        cs.setI32(p, FLD.mapseen_custom_lth, m.customName?.length ?? 0);
        for (const r of m.rooms ?? []) {
            cs.setI8(p, FLD.mapseen_msrooms + 4 * Number(r.room.split(':')[1]), (r.seen ? 1 : 0) | (r.untended ? 2 : 0));
        }
        cs.setPtr(p, FLD.mapseen_br, m.knownBranch ? branchNodes.get(m.knownBranch) : null);
        cs.setPtr(p, FLD.mapseen_final_resting_place, linkChain(cs, (m.finalRestingPlaces ?? []).map((c) => {
            const e = cs.cptr.malloc(FLD.cemetery_bonesknown + 8);
            putStr(cs, e, FLD.cemetery_who, c.who);
            putStr(cs, e, FLD.cemetery_how, c.deathReason);
            putStr(cs, e, FLD.cemetery_when, c.deathDatetime);
            cs.setI16(e, FLD.cemetery_frpx, c.position[0]);
            cs.setI16(e, FLD.cemetery_frpy, c.position[1]);
            cs.setI8(e, FLD.cemetery_bonesknown, c.known ? 1 : 0);
            return e;
        }), 0));
        return p;
    }), 0));
}

/**
 * Make gl.luathemes[dnum] agree with the record: drop a state the record does
 * not have (nhl_done()), or write the saved order into its `align` table.
 * A state the record has but the booted game lacks cannot be made without
 * drawing nhlib.lua's shuffle numbers, so it is left for the next level.
 */
function restoreThemedRooms(cs, dnum, order) {
    const at = cs.FLD.instance_globals_l_luathemes + 8 * dnum, L = cs.ptr(cs.decl.gl, at), lua = cs.c.lapi;
    if (!L) return;
    if (!order) {
        cs.run(cs.c.nhlua.nhl_done(L));
        cs.setPtr(cs.decl.gl, at, null);
        return;
    }
    const luaNames = Object.fromEntries(Object.entries(LUA_ALIGNMENTS).map(([k, v]) => [v, k]));
    cs.run(lua.lua_getglobal(L, cs.cptr.lit('align')));
    order.forEach((alignment, i) => {
        cs.run(lua.lua_pushstring(L, cs.cptr.lit(luaNames[alignment])));
        cs.run(lua.lua_rawseti(L, -2, BigInt(i + 1)));
    });
    cs.run(lua.lua_settop(L, -2));
}

/** Fill a disco[] array: each discovery in its class's block, from bases[class] on (discover_object()). */
function putDiscoveries(cs, keys, disco, list = []) {
    const { FLD } = cs, used = {};
    for (let i = 0; i < cs.NHC.NUM_OBJECTS; i++) cs.setI16(disco, 2 * i, 0);
    for (const key of list) {
        const otyp = keys.objects.get(key), cls = cs.i8(cs.objclass(otyp), FLD.objclass_oc_class);
        const slot = cs.i32(cs.decl.svb, FLD.instance_globals_saved_b_bases + 4 * cls) + (used[cls] = (used[cls] ?? -1) + 1);
        cs.setI16(disco, 2 * slot, otyp);
    }
}

/**
 * Fill an mvitals[] array from MonsterVitality records and egg knowledge. G_KNOWN (0x04) is not
 * saved, so the booted value stays; nor is G_NOCORPSE (0x10), which the game copies from mons[].geno.
 */
function putVitality(cs, keys, mvitals, vitality, eggs = {}) {
    const { FLD } = cs;
    for (const [key, v] of Object.entries(vitality)) {
        const mv = cs.elem(mvitals, keys.monsters.get(key), 4);
        cs.setI8(mv, 0, v.born);
        cs.setI8(mv, FLD.mvitals_died, v.died);
        cs.setI8(mv, FLD.mvitals_mvflags, (cs.u8(mv, FLD.mvitals_mvflags) & 0x14)
            | (v.extinct ? 0x01 : 0) | (v.genocided ? 0x02 : 0) | (eggs[key] ? 0x08 : 0)); // G_EXTINCT, G_GENOD, MV_KNOWS_EGG
        putBits(cs, mv, FLD.mvitals_seen_close, 0, 1, v.seenClose ? 1 : 0);
        putBits(cs, mv, FLD.mvitals_photographed, 1, 1, v.photographed ? 1 : 0);
    }
}

function restoreKnowledge(cs, keys, k, overlays) {
    const { FLD, NHC, decl: { svd, gf, c_obj_colors } } = cs;
    putDiscoveries(cs, keys, cs.at(svd, FLD.instance_globals_saved_d_disco), k.objectDiscoveries);

    const colors = [...Array(16).keys()].map((c) => (c === 8 ? 'no color' : cs.cstr(cs.ptr(c_obj_colors, 8 * c))));
    const materials = [...Array(22).keys()].map((m) => materialKey(cs, m)); // materialnm[]
    for (const [key, otyp] of keys.objects) {
        const oc = cs.objclass(otyp), def = overlays.objectDefinitions[key] ?? overlays.appearanceDefinitions?.[key];
        cs.setI16(oc, FLD.objclass_oc_descr_idx, def.descriptionSource ? keys.objects.get(def.descriptionSource) : otyp);
        cs.setI8(oc, FLD.objclass_oc_color, colors.indexOf(def.color));
        putBits(cs, oc, FLD.objclass_oc_material, 3, 5, materials.indexOf(def.material));
        putBits(cs, oc, FLD.objclass_oc_tough, 1, 1, def.tough ? 1 : 0);
        const known = k.objectTypeKnowledge[key];
        if (!known) continue; // an appearance-only slot
        cs.setI16(oc, FLD.objclass_oc_prob, def.generationProbability);
        const kind = directionKind(cs, oc), dir = def.directionBehavior;
        if (kind === 'zap') putBits(cs, oc, FLD.objclass_oc_dir, 0, 3, ZAP_STYLES.indexOf(dir));
        if (kind === 'strike') putBits(cs, oc, FLD.objclass_oc_dir, 0, 3, STRIKE_MODES.reduce((v, m, i) => v | (dir.includes(m) ? 1 << i : 0), 0));
        putBits(cs, oc, FLD.objclass_oc_name_known, 0, 1, known.nameKnown ? 1 : 0);
        putBits(cs, oc, FLD.objclass_oc_encountered, 3, 1, known.encountered ? 1 : 0);
        cs.setPtr(oc, FLD.objclass_oc_uname, newStr(cs, known.userName ?? null));
        // an unseen price range is the reversed sentinel min ~0UL, max 0 (shk.c)
        cs.setI64(oc, FLD.objclass_oc_sell_minseen, known.sellPriceMinimumSeen ?? -1);
        cs.setI64(oc, FLD.objclass_oc_sell_maxseen, known.sellPriceMaximumSeen ?? 0);
        cs.setI64(oc, FLD.objclass_oc_buy_minseen, known.buyPriceMinimumSeen ?? -1);
        cs.setI64(oc, FLD.objclass_oc_buy_maxseen, known.buyPriceMaximumSeen ?? 0);
    }

    // gf.ffruit, rebuilt in record order
    cs.setPtr(gf, FLD.instance_globals_f_ffruit, linkChain(cs, (overlays.fruits ?? []).map((f) => {
        const p = cs.cptr.malloc(FLD.sizeof_fruit);
        putStr(cs, p, 0, f.name);
        cs.setI32(p, FLD.fruit_fid, Number(f.id.split(':')[1]));
        return p;
    }), FLD.fruit_nextf));
}

function restoreProgress(cs, keys, p, eggs = {}) {
    const { FLD, NHC, decl: { svq, svm, svo, go, svt, svk } } = cs;
    const q = p.quest, gender = (g) => GENDERS.indexOf(g);
    let bits = Object.entries(QUEST_FLAGS).reduce((v, [name, at]) => v | ((q[name] ? 1 : 0) << at), 0);
    bits |= (q.readinessRejections << 2) | (q.goalVisits << 11)
        | (gender(q.leaderGender) << 21) | (gender(q.nemesisGender) << 23) | (gender(q.deityGender) << 25);
    cs.setI32(svq, 0, bits);
    cs.setI32(svq, FLD.q_score_leader_m_id, q.leader ? Number(q.leader.split(':')[1]) : 0);

    const { artiexist, artidisco } = artifactTables(cs);
    const artifactNumber = new Map();
    for (let a = 1; a <= cs.numArtifacts; a++) artifactNumber.set(cs.artifactKey(a), a);
    for (const [name, a] of artifactNumber) {
        const flags = p.artifacts[name] ?? {};
        cs.setI16(artiexist, 4 * a, ARTIFACT_FLAGS.reduce((v, f, i) => v | ((flags[f] ? 1 : 0) << i), 0));
        cs.setI16(artidisco, 2 * (a - 1), artifactNumber.get(p.artifactDiscoveryOrder?.[a - 1]) ?? 0);
    }

    putVitality(cs, keys, cs.at(svm, FLD.instance_globals_saved_m_mvitals), p.monsterVitality, eggs);

    // a loaded oracle list (an empty one is left as the boot has it: not yet loaded)
    const oracles = p.remainingOracles ?? [];
    if (oracles.length) {
        const loc = cs.cptr.malloc(8 * oracles.length);
        oracles.forEach((key, i) => cs.setI64(loc, 8 * i, ORACLE_OFFSETS[key === 'scornful oracle' ? 0 : Number(key.split(' ')[1])]));
        cs.setPtr(svo, FLD.instance_globals_saved_o_oracle_loc, loc);
        cs.setI32(svo, 0, oracles.length);
        cs.setI32(go, FLD.instance_globals_o_oracle_flg, 1);
    }
    putStr(cs, svt, 0, p.castleTune);

    // svk.killer and its chain of delayed killers
    const properties = Object.fromEntries(Object.entries(killerProperties(NHC)).map(([id, key]) => [key, Number(id)]));
    const putKiller = (k, rec) => {
        cs.setI32(k, FLD.kinfo_format, KILLER_FORMATS.indexOf(rec?.format ?? 'killed by an'));
        putStr(cs, k, FLD.kinfo_name, rec?.name ?? '');
    };
    putKiller(svk, p.immediateKiller);
    cs.setPtr(svk, 0, linkChain(cs, (p.delayedKillers ?? []).map((rec) => {
        const k = cs.cptr.malloc(FLD.kinfo_name + 256); // struct kinfo
        cs.setI32(k, FLD.kinfo_id, properties[rec.property]);
        putKiller(k, rec);
        return k;
    }), 0));
}
