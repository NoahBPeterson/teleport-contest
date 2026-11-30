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

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['dungeon', 'artifact', 'lapi'];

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

export function knowledgeState({ cs }) {
    const { FLD, NHC, decl: { svd, svm } } = cs;
    // svd.disco: discovered types, grouped by class (bases[]), 0 for an empty slot
    const objectDiscoveries = [];
    for (let i = 0; i < NHC.NUM_OBJECTS; i++) {
        const otyp = cs.i16(svd, FLD.instance_globals_saved_d_disco + 2 * i);
        if (otyp) objectDiscoveries.push(objectKey(cs, otyp));
    }

    const objectTypeKnowledge = {};
    for (let otyp = 0; otyp < NHC.NUM_OBJECTS; otyp++) {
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

    // mvitals[].mvflags & MV_KNOWS_EGG; unrecognized species are left out (their default is false)
    const eggKnowledge = {};
    for (let pm = 0; pm < NHC.NUMMONS; pm++) {
        if (cs.u8(svm, FLD.instance_globals_saved_m_mvitals + 4 * pm + FLD.mvitals_mvflags) & 0x08) eggKnowledge[monsterKey(cs, pm)] = true;
    }
    return { objectDiscoveries, objectTypeKnowledge, levelOverview, eggKnowledge, extensions: {} };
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
    const live = [];
    cs.c.artifact.__resetState((saved) => (live.push(saved.v), saved.v));
    return { artiexist: live[1], artidisco: live[2] };
}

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
    for (let a = 1; a <= NHC.NROFARTIFACTS; a++) {
        const flags = cs.u16(artiexist, 4 * a);
        artifacts[cs.cstr(cs.c.artifact.artiname(a))] = Object.fromEntries(ARTIFACT_FLAGS.map((name, i) => [name, !!((flags >> i) & 1)]));
        const found = cs.i16(artidisco, 2 * (a - 1)); // artidisco[]: discovery order, 0 after the last
        if (found) artifactDiscoveryOrder.push(cs.cstr(cs.c.artifact.artiname(found)));
    }

    const monsterVitality = {};
    for (let pm = 0; pm < NHC.NUMMONS; pm++) {
        const mv = cs.at(svm, FLD.instance_globals_saved_m_mvitals + 4 * pm), flags = cs.u8(mv, FLD.mvitals_mvflags);
        monsterVitality[monsterKey(cs, pm)] = {
            born: cs.u8(mv, 0), died: cs.u8(mv, FLD.mvitals_died),
            genocided: !!(flags & 0x02), extinct: !!(flags & 0x01), // G_GENOD, G_EXTINCT
            seenClose: !!cs.bit(mv, FLD.mvitals_seen_close, 0), photographed: !!cs.bit(mv, FLD.mvitals_photographed, 1),
        };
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
    const KILLER_PROPERTIES = { [NHC.SICK]: 'fatal sickness', [NHC.STONED]: 'petrification', [NHC.SLIMED]: 'sliming', [NHC.POLYMORPH]: 'polymorph' };
    return {
        quest, artifacts, artifactDiscoveryOrder, monsterVitality, remainingOracles,
        castleTune: cs.cstr(svt, 0), // svt.tune
        immediateKiller: killerName(svk) ? { format: killerFormat(svk), name: killerName(svk) } : null,
        delayedKillers: [...cs.chain(cs.ptr(svk, 0), 0)].map((k) => ({
            property: KILLER_PROPERTIES[cs.i32(k, FLD.kinfo_id)], format: killerFormat(k), name: killerName(k),
        })),
        extensions: {},
    };
}

export function staticOverlays({ cs }) {
    const { FLD, NHC, decl: { gf, c_obj_colors } } = cs;
    const fruits = [...cs.chain(cs.ptr(gf, FLD.instance_globals_f_ffruit), FLD.fruit_nextf)]
        .map((f) => ({ id: `fruit:${cs.i32(f, FLD.fruit_fid)}`, name: cs.cstr(f) }));

    const objectDefinitions = {}, appearanceDefinitions = {};
    for (let otyp = 0; otyp < NHC.NUM_OBJECTS; otyp++) {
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

/** oc_dir read by class (FIELDS.md 11.4): zap style for wands and spellbooks, strike mask for weapon-like objects. */
function directionBehavior(cs, oc) {
    const { NHC, FLD } = cs;
    const cls = cs.i8(oc, FLD.objclass_oc_class), dir = cs.u8(oc, FLD.objclass_oc_dir) & 7;
    if (cls === NHC.WAND_CLASS || cls === NHC.SPBOOK_CLASS) return ['not applicable', 'non-directional', 'immediate', 'ray'][dir];
    // weapons, weapon-tools (a tool with an oc_skill, is_weptool()), iron balls and chains
    const strikes = [NHC.WEAPON_CLASS, NHC.BALL_CLASS, NHC.CHAIN_CLASS].includes(cls)
        || (cls === NHC.TOOL_CLASS && cs.i8(oc, FLD.objclass_oc_subtyp) !== 0);
    const modes = ['piercing', 'slashing', 'whacking'].filter((_, i) => strikes && (dir >> i) & 1); // PIERCE, SLASH, WHACK
    return !modes.length ? 'none' : modes.length < 3 ? modes.join(' and ') : 'piercing, slashing, and whacking';
}

export function scriptState({ cs }) {
    const { FLD, decl: { nhcb_counts, flags, u, svq, svd } } = cs;
    // nhcb_counts[NHCB_*]: how many Lua callbacks are registered for each hook (only the tutorial's exist)
    const handler = (i, name) => (cs.i32(nhcb_counts, 4 * i) > 0 ? [name] : []);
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
            callbacks: {
                commandBefore: handler(0, 'tutorial command filter'), levelEnter: handler(1, 'tutorial enter'),
                levelLeave: handler(2, 'tutorial leave'), endTurn: handler(3, 'tutorial turn'),
            },
            tutorialTransitionAvailable: !leftTutorial,
            questTextLoaded,
        },
    };
}

/**
 * The tutorial record, or null when the game has none. Not written yet: the
 * hunger-warning entry lives in a Lua upvalue, and the suspension needs a Hero
 * record of the saved gg.gmst_ubak, so a game inside the tutorial is not covered.
 */
export function tutorialState(ctx) { return null; }

// ---- import (import.mjs) -------------------------------------------------------

/** Restore dungeon layout, knowledge, progress, overlays, script and tutorial state. */
export function restoreDungeon(ctx) {}
