// global-core.mjs — the global document's core sections (phase2/state/FIELDS.md):
// identity (4.2), time (4.3), RNG (4.4), player identity (4.5), gameplay flags
// (4.6), scheduler (10.3), command context (12.1) and history (12.2).
//
// Each function takes the export context {cs, session} (cs: a CState,
// c-state.mjs) and returns that section's record.
//
// Some upstream state lives in C function-static or file-static variables,
// which the transpiled modules keep as unexported module bindings that no
// export can read (wish_history, align_shift()'s cache, the Cleaver
// direction, ...); those fields are written with their neutral values.

import { isaac64_init } from '../../isaac64.js';
import { monsterKey } from './monsters.mjs';
import { objectKey } from './objects.mjs';
import { currentLedger } from './level.mjs';

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['dungeon', 'cmd', 'botl', 'role', 'wintty', 'topl'];

/** A struct field's byte offset; nhfield.js leaves out fields at offset 0. */
const at = (cs, name) => cs.FLD[name] ?? 0;
/** A C `coord` (two coordxy) at byte offset off of p, as [x, y]. */
const coordAt = (cs, p, off) => [cs.i16(p, off), cs.i16(p, off + 2)];
/** The 8 little-endian bytes of the launch seed, as init_isaac64() (rnd.c) seeds a stream. */
const seedBytes = (seed) => Array.from({ length: 8 }, (_, i) => Number((BigInt(seed) >> BigInt(8 * i)) & 255n));
/** "<kind>:<id>" for a nonzero C id, else null. */
const idOrNull = (kind, n) => (n ? `${kind}:${n}` : null);
/** The burden key of an encumbrance level: enc_stat[] (botl.c) lowercased, "" being unencumbered. */
const burdenKey = (cs, n) => cs.strField(cs.c.botl.enc_stat, 8 * n).toLowerCase() || 'unencumbered';

// ---- 4.2 identity, 4.3 time ---------------------------------------------------

export function identityState({ cs, session }) {
    const { decl, FLD } = cs;
    const nextEntity = String(cs.u32(decl.svc, at(cs, 'context_info_ident'))); // svc.context.ident
    // add_branch()'s branch_id is file-static: it equals the length of svb.branches
    const branches = [...cs.chain(cs.ptr(decl.svb, 0), 0)].length;
    return {
        gameId: `game:${session.config.seed}-${session.config.datetime}`,
        nextEntity,
        nextTimer: cs.int64(decl.svt, FLD.instance_globals_saved_t_timer_id),
        nextLightSource: nextEntity, // every 5.0 light belongs to an object, a monster or the hero
        nextDungeonBranch: String(branches),
        heroSequence: cs.int64(decl.gh, FLD.instance_globals_h_hero_seq),
    };
}

export function timeState({ cs }) {
    const moves = cs.int64(cs.decl.svm, cs.FLD.instance_globals_saved_m_moves);
    return {
        moves,
        turnSequence: moves,
        elapsedSimulationSeconds: '0', // the Phase II clock is pinned
        // ubirthday: the birth time_t, already UTC
        birthDatetime: new Date(Number(cs.decl.ubirthday.v) * 1000).toISOString().replace('.000', ''),
        realTimeSeconds: '0',
    };
}

// ---- 4.4 RNG --------------------------------------------------------------------

/** RngStream of an isaac64.js context {a, b, c, n, m[256], r[256]}. */
function rngStream(ctx) {
    const hex = (w) => w.toString(16).padStart(16, '0');
    return {
        algorithm: 'isaac64', algorithmVersion: 1, wordEncoding: 'u64-lower-hex-16',
        accumulator: hex(ctx.a), lastResult: hex(ctx.b), counter: hex(ctx.c), remaining: ctx.n,
        memory: ctx.m.map(hex), results: ctx.r.map(hex),
    };
}

/**
 * rnd.c's rnglist[] (core, then display) is module-private, but init_isaac64()
 * stores each stream's context as a pointer, so the contexts sit in cptr's
 * pointer registry, which fromAddr() reads by id (2^40 + index): the first two
 * ISAAC64 contexts there are core and display, made by init_random(rn2) and
 * init_random(rn2_on_display_rng) (options.c) and never replaced
 * (reseed_random() is a no-op without a strong seed).
 */
export function rngState({ cs, session }) {
    const found = [];
    for (let i = 0; found.length < 2; i++) {
        const v = cs.cptr.fromAddr(2n ** 40n + BigInt(i));
        if (typeof v === 'bigint') throw new Error('livesnap: ISAAC64 streams not found');
        if (v?.m?.length === 256 && v.r) found.push(v);
    }
    return {
        core: rngStream(found[0]),
        display: rngStream(found[1]),
        lua: rngStream(isaac64_init(seedBytes(session.config.seed))), // reserved: fresh, never drawn from
    };
}

// ---- 4.5 player -----------------------------------------------------------------

export function playerIdentity({ cs, session }) {
    const { decl, FLD } = cs;
    const { genders, aligns } = cs.c.role;
    const str = (p, name) => cs.cstr(p, at(cs, name));
    const flag = (name) => cs.i32(decl.flags, FLD[name]);
    const genderKey = (i) => cs.strField(cs.elem(genders, i, FLD.sizeof_Gender), 0); // genders[i].adj
    const polyd = cs.i32(decl.u, FLD.you_umonnum) !== cs.i32(decl.u, FLD.you_umonster); // Upolyd
    const pet = { d: 'little dog', c: 'kitten', h: 'pony' }[String.fromCharCode(cs.u8(decl.gp, FLD.instance_globals_p_preferred_pet))];
    return {
        name: str(decl.svp, 'instance_globals_saved_p_plname'),
        // gu.urole.name.m lowercased ("Valkyrie"), gu.urace.noun ("human")
        role: cs.strField(cs.at(decl.gu, FLD.instance_globals_u_urole), 0).toLowerCase(),
        race: cs.strField(cs.at(decl.gu, FLD.instance_globals_u_urace), 0),
        // Ugender: the human form's gender (u.mfemale holds it while polymorphed)
        gender: genderKey(polyd ? cs.bit(decl.u, FLD.you_mfemale, 3) : cs.u8(decl.flags, FLD.flag_female)),
        initialGender: genderKey(flag('flag_initgend')),
        alignment: cs.strField(cs.elem(aligns, flag('flag_initalign'), FLD.sizeof_Align), 8), // aligns[].adj
        characterCode: str(decl.svp, 'instance_globals_saved_p_pl_character'),
        preferredPet: pet ?? null, // gp.preferred_pet: 'd', 'c', 'h', or 'n' / '\0' for none
        dogName: str(decl.gd, 'instance_globals_d_dogname'),
        catName: str(decl.gc, 'instance_globals_c_catname'),
        horseName: str(decl.gh, 'instance_globals_h_horsename'),
        fruitName: str(decl.svp, 'instance_globals_saved_p_pl_fruit'),
        gameSeed: String(session.config.seed),
    };
}

// ---- 4.6 gameplay flags -----------------------------------------------------------

/**
 * Boolean GameplayFlags read straight from `struct flag` (flag.h) members.
 * timedDelay (flags.nap) stays false: the reference ruleset is built without
 * TIMED_DELAY (optlist.h), where timed_delay has no storage.
 */
const FLAG_BOOLEANS = {
    acoustics: 'acoustics', autoDig: 'autodig', autoQuiver: 'autoquiver', autoOpen: 'autoopen',
    beginner: 'beginner', mailEnabled: 'biff', bonesEnabled: 'bones', confirmTameAttack: 'confirm',
    debugMode: 'debug', exploreMode: 'explore', helpEnabled: 'help', tipsEnabled: 'tips',
    tutorialEnabled: 'tutorial', ignoreInterrupts: 'ignintr', insuranceCheckpoint: 'ins_chkpt',
    constantInventoryLetters: 'invlet_constant', mentionDecor: 'mention_decor', mentionWalls: 'mention_walls',
    pickup: 'pickup', pickupStolen: 'pickup_stolen', pickupThrown: 'pickup_thrown',
    pushOldWeapon: 'pushweapon', quickFarsight: 'quick_farsight', restOnSpace: 'rest_on_space',
    safePet: 'safe_dog', safeWait: 'safe_wait', armorStatus: 'armorstatus', darkRoom: 'dark_room',
    goldUsesUnknownClass: 'goldX', implicitUncursed: 'implicit_uncursed', litCorridor: 'lit_corridor',
    showOwnScores: 'end_own', showExperience: 'showexp', showScore: 'showscore', showVersion: 'showvers',
    silentBell: 'silent', sortInventory: 'sortpack', sparkleEffects: 'sparkle', standoutMore: 'standout',
    terrainStatus: 'terrainstatus', showTime: 'time', tombstone: 'tombstone', verboseCombat: 'verbose',
    weaponStatus: 'weaponstatus', showHeroAsRace: 'showrace', travelCommandEnabled: 'travelcmd',
    fruitCreated: 'made_fruit',
};
/** Boolean GameplayFlags from `struct instance_flags` (iflags) members. */
const IFLAG_BOOLEANS = {
    commandAssistance: 'cmdassist', fireAssist: 'fireassist', autoDescribe: 'autodescribe',
    statusUpdates: 'status_updates', combineMetaEscape: 'altmeta', eightBitInput: 'wc_eight_bit_input',
    extendedCommandMenu: 'extmenu', inventorySelectionMenus: 'force_invmenu', locationCommandMenu: 'herecmd_menu',
    queryMenus: 'query_menu', popupDialogs: 'wc_popup_dialog', showDamageMessages: 'showdamage',
    showPriceQuotes: 'pricequotes',
};
/** Boolean GameplayFlags from `struct accessibility_data` (a11y) members. */
const A11Y_BOOLEANS = {
    accessibleMessages: 'accessiblemsg', announceMonsterSpots: 'mon_notices',
    announceMonsterMovement: 'mon_movement', announceMapChanges: 'glyph_updates',
};
/** flags.end_disclose characters (decl.c disclosure_options "iavgco" order) as DisclosurePolicy values. */
const DISCLOSURE = { '-': 'never', '+': 'always', y: 'prompt yes', n: 'prompt no', '#': 'always choose order', '?': 'prompt choose order' };
/** plinemsg_type.msgtype (MSGTYP_NORMAL, NOREP, NOSHOW, STOP) as MessageRule actions. */
const MSGTYPE_ACTIONS = ['show', 'suppress repeats', 'hide', 'stop for acknowledgement'];

export function gameplayFlags({ cs }) {
    const { decl, FLD } = cs;
    const { flags, iflags, a11y } = decl;
    const out = {};
    const bools = (p, prefix, table) => {
        for (const [wire, member] of Object.entries(table)) out[wire] = cs.u8(p, at(cs, prefix + member)) !== 0;
    };
    bools(flags, 'flag_', FLAG_BOOLEANS);
    bools(iflags, 'instance_flags_', IFLAG_BOOLEANS);
    bools(a11y, 'accessibility_data_', A11Y_BOOLEANS);
    out.pickupDropped = !cs.u8(flags, FLD.flag_nopick_dropped); // option dropped_nopick, inverted
    const u32 = (name) => cs.u32(flags, FLD[name]);
    const i32 = (name) => cs.i32(flags, FLD[name]);
    const chr = (p, off) => String.fromCharCode(cs.u8(p, off));
    /** A NUL-terminated char[] of object class numbers as objectClass keys (class n is key n-1). */
    const classList = (off) => [...cs.cstr(flags, off)].map((c) => CLASS_KEYS[c.charCodeAt(0) - 1]);
    const alert = Number(cs.i64(flags, FLD.flag_suppress_alert)); // FEATURE_NOTICE_VER(major, minor, patch)
    const disclose = cs.cstr(flags, FLD.flag_end_disclose);
    const numPad = cs.u8(iflags, FLD.instance_flags_num_pad), numPadMode = cs.u8(iflags, FLD.instance_flags_num_pad_mode);
    Object.assign(out, {
        paranoidConfirmations: String(u32('flag_paranoia_bits')),
        versionComponents: String(u32('flag_versinfo')),
        autoUnlockActions: String(u32('flag_autounlock')),
        pileLimit: i32('flag_pile_limit'),
        scoreListTop: i32('flag_end_top'),
        scoreListAround: i32('flag_end_around'),
        messageHistoryLimit: cs.u32(iflags, FLD.instance_flags_msg_history),
        pickupBurden: burdenKey(cs, i32('flag_pickup_burden')),
        vanquishedSort: ['traditional monster level', 'monster difficulty', 'alphabetical with uniques separate',
            'alphabetical with uniques intermixed', 'monster class high-to-low', 'monster class low-to-high',
            'count high-to-low', 'count low-to-high'][cs.u8(flags, FLD.flag_vanq_sortmode)],
        // flags.pantheon: index of the role whose gods the hero has
        selectedPantheon: cs.strField(cs.elem(cs.c.role.roles, i32('flag_pantheon'), FLD.sizeof_Role), 0).toLowerCase(),
        suppressAlertsBefore: alert ? `${alert >>> 24}.${(alert >> 16) & 255}.${(alert >> 8) & 255}` : '',
        discoverySort: ['discovery order', 'loot order', 'alphabetical within class',
            'alphabetical across classes']['osca'.indexOf(chr(flags, FLD.flag_discosort))],
        lootSort: ['none', 'loot', 'full']['nlf'.indexOf(chr(flags, FLD.flag_sortloot))],
        inventoryClassOrder: classList(FLD.flag_inv_order),
        pickupClasses: classList(FLD.flag_pickup_types),
        menuStyle: ['traditional', 'combination', 'full', 'partial'][cs.u8(flags, FLD.flag_menu_style)],
        lootLetterStyle: cs.u8(flags, FLD.flag_lootabc) ? 'a/b/c' : 'object/inventory/both',
        runDisplayMode: ['teleport', 'run', 'walk', 'crawl'][i32('flag_runmode')],
        disclosurePolicy: Object.fromEntries(['inventory', 'attributes', 'vanquished', 'genocided', 'conduct', 'overview']
            .map((k, i) => [k, DISCLOSURE[disclose[i]] ?? 'prompt no'])),
        // number_pad: iflags.num_pad, and num_pad_mode bits 1 (y/z swap, or PC compatibility) and 2 (phone)
        directionKeyLayout: ['vi', 'vi with y-z swap', 'numeric keypad', 'numeric keypad with pc compatibility',
            'phone keypad', 'phone keypad with pc compatibility'][numPad * 2 + numPadMode],
        menuInvertBehavior: ['toggle every row', 'skip protected rows when selecting',
            'never toggle protected rows'][cs.i32(iflags, FLD.instance_flags_menuinvertmode)],
        previousMessageDisplay: ['single message', 'combination', 'full history',
            'reversed history']['scfr'.indexOf(chr(iflags, FLD.instance_flags_prevmsg_window))],
        // ga.apelist, newest rule first as add_autopickup_exception() links them: the test order
        autopickupExceptions: [...cs.chain(cs.ptr(decl.ga, FLD.instance_globals_a_apelist), FLD.autopickup_exception_next)]
            .map((ape) => ({
                pattern: cs.strField(ape, FLD.autopickup_exception_pattern),
                action: cs.u8(ape, FLD.autopickup_exception_grab) ? 'always pick up' : 'never pick up',
            })),
        // gp.plinemsg_types, first match wins
        messageRules: [...cs.chain(cs.ptr(decl.gp, FLD.instance_globals_p_plinemsg_types), FLD.plinemsg_type_next)]
            .map((r) => ({ pattern: cs.strField(r, FLD.plinemsg_type_pattern), action: MSGTYPE_ACTIONS[cs.i16(r, 0)] })),
        commandBindings: commandBindings(cs),
        // AUTOCOMPLETE deviations would need extcmdlist's compile-time flags, which the game overwrites in place
        commandAutocompletions: [],
    });
    return out;
}

/** objectClass keys by class number - 1 (WEAPON_CLASS 2 ..); class 1 is ILLOBJ_CLASS. */
const CLASS_KEYS = ['strange object', 'weapon', 'armor', 'ring', 'amulet', 'tool', 'food', 'potion', 'scroll',
    'spellbook', 'wand', 'coin', 'gem', 'rock', 'iron ball', 'chain', 'venom'];

/** key2txt() (cmd.c) without visctrl()'s rotating buffers: <space>, ^X, M-x ... */
function keyText(c) {
    const named = { 32: '<space>', 27: '<esc>', 10: '<enter>', 127: '<del>' }[c];
    if (named) return named;
    const meta = c & 0x80 ? 'M-' : '';
    c &= 0x7f;
    return meta + (c < 32 ? `^${String.fromCharCode(c | 64)}` : c === 127 ? '^?' : String.fromCharCode(c));
}

/**
 * The non-default key bindings, as get_changed_key_binds() (cmd.c) lists them
 * for BIND= lines: user bindings of a command to another key than its own,
 * then each command's own key that is no longer bound ("nothing").
 */
function commandBindings(cs) {
    const F = cs.FLD;
    const out = [];
    const bound = new Set();
    for (const b of cs.chain(cs.ptr(cs.decl.gc, F.instance_globals_c_Cmd + F.cmd_cmdbinds), F.Cmd_bind_next)) {
        const key = cs.u8(b, 0), cmd = cs.ptr(b, F.Cmd_bind_cmd);
        bound.add(key);
        if (cs.u8(b, F.Cmd_bind_userbind) && cmd && cs.u8(cmd, 0) !== key) {
            const takesParam = cs.u32(cmd, F.ext_func_tab_flags) & 0x4000; // CMD_PARAM
            const param = takesParam ? `(${cs.strField(b, F.Cmd_bind_param)})` : '';
            out.push({ key: keyText(key), command: cs.strField(cmd, F.ext_func_tab_ef_txt) + param });
        }
    }
    for (let i = 0; ; i++) {
        const ec = cs.elem(cs.c.cmd.extcmdlist, i, F.sizeof_ext_func_tab);
        if (!cs.ptr(ec, F.ext_func_tab_ef_txt)) break;
        const key = cs.u8(ec, 0);
        if (key && !bound.has(key)) out.push({ key: keyText(key), command: 'nothing' });
    }
    return out;
}

// ---- 10.3 scheduler -----------------------------------------------------------------

/** The timer queue gt.timer_base in firing order; only the current level's batch is in memory. */
export function scheduler({ cs }) {
    const F = cs.FLD;
    return {
        timerQueue: [...cs.chain(cs.ptr(cs.decl.gt, F.instance_globals_t_timer_base), 0)]
            .map((t) => `timer:${cs.i64(t, F.timer_element_tid)}`),
        extensions: {},
    };
}

// ---- 12.1 command context ----------------------------------------------------------

/** OBJ_* (obj.h) values of obj->where used to find which part owns an object. */
const OBJ_CONTAINED = 2, OBJ_INVENT = 3, OBJ_MIGRATING = 5, OBJ_ONBILL = 7;

/**
 * An entity $ref to an object: the hero's inventory, migrating and bill
 * objects (and their contents) are global, the rest belong to the current level.
 */
function objectRef(cs, obj, ledger) {
    if (!obj) return null;
    const F = cs.FLD;
    let top = obj, where;
    while ((where = cs.u8(top, F.obj_where)) === OBJ_CONTAINED) top = cs.ptr(top, F.obj_v); // ocontainer
    const global = where === OBJ_INVENT || where === OBJ_MIGRATING || where === OBJ_ONBILL;
    return { $ref: `${global ? '' : `level:${ledger}`}#/entities/objects/object:${cs.u32(obj, F.obj_o_id)}` };
}

/** context.warntype masks (M2_* bits) as migrationTrait keys, in bit order. */
const WARN_TRAITS = [[2, 'undead'], [4, 'werecreature'], [8, 'human'], [16, 'elf'], [32, 'dwarf'],
    [64, 'gnome'], [128, 'orc'], [256, 'demon'], [8192, 'giant']];

export function commandContext(ctx) {
    const { cs } = ctx;
    const { decl, FLD: F } = cs;
    const ledger = currentLedger(ctx);
    const c = decl.svc; // svc.context, struct context_info (context.h)
    const sub = (name) => cs.at(c, F[name]);
    const ref = (p) => objectRef(cs, p, ledger);
    const int64 = (p, name) => cs.int64(p, at(cs, name));
    const bool = (p, name) => cs.u8(p, at(cs, name)) !== 0;
    const traits = (mask) => WARN_TRAITS.filter(([bit]) => mask & bit).map(([, key]) => key);

    const dig = sub('context_info_digging');
    const digLevel = cs.at(dig, F.dig_info_level);
    const victual = sub('context_info_victual');
    const engr = sub('context_info_engraving');
    const nextc = cs.ptr(engr, F.engrave_info_nextc); // points into engraving.text
    const tin = sub('context_info_tin');
    const book = sub('context_info_spbook');
    const takeoff = sub('context_info_takeoff');
    const warn = sub('context_info_warntype');
    const species = cs.ptr(warn, F.warntype_info_species);
    const hitmon = cs.ptr(sub('context_info_polearm'), 0);
    const split = sub('context_info_objsplit');
    const tribute = sub('context_info_tribute');
    const novel = sub('context_info_novel');
    const achieve = sub('context_info_achieveo');
    const prize = (oidOff, otypOff) => {
        const oid = cs.u32(achieve, oidOff);
        return [idOrNull('object', oid), oid ? objectKey(cs, cs.i16(achieve, otypOff)) : null];
    };
    const [minesPrize, minesPrizeType] = prize(0, F.achievement_tracking_mines_prize_otyp);
    const [sokobanPrize, sokobanPrizeType] = prize(F.achievement_tracking_soko_prize_oid, F.achievement_tracking_soko_prize_otyp);
    const [castlePrize, castlePrizeType] = prize(8, 16); // castle_prize_old, castle_prize_otyp (unused upstream)
    const lifelist = sub('context_info_lifelist');
    const petType = cs.i32(c, F.context_info_startingpet_typ);
    const travelcc = coordAt(cs, decl.iflags, F.instance_flags_travelcc);

    return {
        wizardCount: cs.i32(c, F.context_info_no_of_wizards),
        runMode: { 0: 'none', 1: 'run past interest', 2: 'rush straight', 3: 'rush to interest', 8: 'automatic travel' }[cs.u32(c, F.context_info_run)],
        startingPet: idOrNull('monster', cs.u32(c, F.context_info_startingpet_mid)),
        startingPetSpecies: petType >= 0 ? monsterKey(cs, petType) : null,
        currentFruit: idOrNull('fruit', cs.i32(c, F.context_info_current_fruit)),
        mysteriousForceCounter: cs.i32(c, F.context_info_mysteryforce),
        randomizedEscapeIntroducer: cs.i32(c, F.context_info_rndencode),
        warningLevel: cs.i32(c, F.context_info_warnlevel),
        nextAttributeCheckMove: int64(c, 'context_info_next_attrib_check'),
        nextClairvoyanceMove: int64(c, 'context_info_seer_turn'),
        lastSnickersneeMove: int64(c, 'context_info_snickersnee_turn'),
        lastStethoscopeMove: int64(c, 'context_info_stethoscope_seq'),
        makeObjectTrapWarningCount: 0, // mktrap()'s mktrap_err is function-static
        tipsShown: int64(c, 'context_info_tips'),
        jingle: cs.cstr(c, F.context_info_jingle),
        travel: bool(c, 'context_info_travel'),
        firstTravelStep: bool(c, 'context_info_travel1'),
        forceFight: bool(c, 'context_info_forcefight'),
        suppressPickup: bool(c, 'context_info_nopick'),
        madeAmulet: bool(c, 'context_info_made_amulet'),
        monstersMoving: bool(c, 'context_info_mon_moving'),
        heroMovesThisCycle: true, // context.move, always set when rhack() reads a command
        movementInProgress: bool(c, 'context_info_mv'),
        objectBypassesPresent: bool(c, 'context_info_bypasses'),
        doorOpenedThisMonsterTurn: bool(c, 'context_info_door_opened'),
        resumeWish: bool(c, 'context_info_resume_wish'),
        lockAttempt: lockAttempt(cs, ref),
        digging: {
            effort: cs.i32(dig, 0),
            // a zeroed d_level or {0, -1}: no remembered level
            level: cs.i8(digLevel, F.d_level_dlevel) > 0 ? `level:${cs.c.dungeon.ledger_no(digLevel)}` : null,
            position: coordAt(cs, dig, F.dig_info_pos),
            lastDigMove: int64(dig, 'dig_info_lastdigtime'),
            down: bool(dig, 'dig_info_down'),
            chewing: bool(dig, 'dig_info_chew'),
            warned: bool(dig, 'dig_info_warned'),
            quiet: bool(dig, 'dig_info_quiet'),
        },
        tin: {
            object: ref(cs.ptr(tin, 0)),
            usedTurns: cs.i32(tin, F.tin_info_usedtime),
            requiredTurns: cs.i32(tin, F.tin_info_reqtime),
        },
        spellbook: { object: ref(cs.ptr(book, 0)), remainingDelay: cs.i8(book, F.book_info_delay) },
        takeoff: {
            remainingMask: int64(takeoff, 'takeoff_info_mask'),
            currentMask: int64(takeoff, 'takeoff_info_what'),
            remainingDelay: cs.i32(takeoff, F.takeoff_info_delay),
            cancelledPuttingOn: bool(takeoff, 'takeoff_info_cancelled_don'),
            verb: cs.cstr(takeoff, F.takeoff_info_disrobing),
        },
        meal: {
            object: ref(cs.ptr(victual, 0)),
            usedTurns: cs.i32(victual, F.victual_info_usedtime),
            requiredTurns: cs.i32(victual, F.victual_info_reqtime),
            nutritionPerTurnCode: cs.i32(victual, F.victual_info_nmod),
            // bitfields canchoke, fullwarn, eating, doreset: bits 0..3 of one byte
            couldChoke: cs.bit(victual, F.victual_info_canchoke, 0) === 1,
            fullWarningGiven: cs.bit(victual, F.victual_info_fullwarn, 1) === 1,
            eating: cs.bit(victual, F.victual_info_eating, 2) === 1,
            resetAtTurnEnd: cs.bit(victual, F.victual_info_doreset, 3) === 1,
        },
        engraving: {
            text: cs.cstr(engr, 0),
            nextCharacterIndex: nextc ? nextc.off - engr.off : 0,
            stylus: ref(cs.ptr(engr, F.engrave_info_stylus)),
            // engrave.h DUST 1 .. HEADSTONE 6, 0 when not engraving
            type: ['none', 'dust', 'engraving', 'burn', 'mark', 'blood', 'headstone'][cs.i8(engr, F.engrave_info_type)],
            position: coordAt(cs, engr, F.engrave_info_pos),
            actionCount: cs.i32(engr, F.engrave_info_actionct),
        },
        warningTarget: {
            objectTraits: traits(Number(cs.i64(warn, 0))),
            polymorphedTraits: traits(Number(cs.i64(warn, F.warntype_info_polyd))),
            species: species ? monsterKey(cs, (species.off - cs.mons.off) / F.sizeof_permonst) : null,
        },
        polearm: {
            lastTarget: hitmon && { $ref: `level:${ledger}#/entities/monsters/monster:${cs.u32(hitmon, F.monst_m_id)}` },
        },
        splitObjects: {
            parent: idOrNull('object', cs.u32(split, 0)),
            child: idOrNull('object', cs.u32(split, F.obj_split_child_oid)),
        },
        tribute: {
            enabled: bool(tribute, 'tribute_info_enabled'),
            bookStocked: cs.bit(tribute, F.tribute_info_bookstock, 0) === 1,
            deathNoticed: cs.bit(tribute, F.tribute_info_Deathnotice, 1) === 1,
        },
        novel: {
            object: idOrNull('object', cs.u32(novel, 0)),
            passageCount: cs.i32(novel, F.novel_tracking_count),
            passageIndices: Array.from({ length: cs.i32(novel, F.novel_tracking_count) },
                (_, i) => cs.i8(novel, F.novel_tracking_pasg + i)),
        },
        achievementTracking: {
            minesPrize, sokobanPrize, castlePrize, minesPrizeType, sokobanPrizeType, castlePrizeType,
            minetownReached: bool(achieve, 'achievement_tracking_minetn_reached'),
        },
        lifeLists: { seenUpClose: int64(lifelist, 'lifelists_total_seen_upclose'), photographed: int64(lifelist, 'lifelists_total_photographed') },
        repeatCommand: repeatCommand(cs),
        lastPushedBoulder: idOrNull('object', cs.u32(decl.gb, F.instance_globals_b_bldrpush_oid)),
        lastBoulderPushMessageMove: cs.int64(decl.gb, F.instance_globals_b_bldrpushtime),
        lastMonsterCombatNoiseMove: cs.int64(decl.gn, F.instance_globals_n_noisetime),
        lastMonsterCombatNoiseWasFar: cs.u8(decl.gf, F.instance_globals_f_far_noise) !== 0,
        lastWarningWailMove: cs.int64(decl.gw, F.instance_globals_w_wailmsg),
        lastShopkeeperFollowMessageMove: cs.int64(decl.gf, F.instance_globals_f_followmsg),
        lastHitPosition: coordAt(cs, decl.gb, F.instance_globals_b_bhitpos),
        lastMonsterCorpseDestroyed: cs.u8(decl.gd, F.instance_globals_d_disintegested) !== 0,
        // function-static in newuhs() (eat.c), pick_pick() (shk.c) and align_shift() (makemon.c)
        savedMealHungerCategory: null,
        lastShopkeeperPickComplaintMove: '0',
        monsterAlignmentCacheMove: '0',
        monsterAlignmentCacheSpecialLevel: null,
        deferredDecorPending: cs.u8(decl.iflags, F.instance_flags_defer_decor) !== 0,
        lastReportedBurden: burdenKey(cs, cs.i32(decl.go, F.instance_globals_o_oldcap)),
        inventoryLetterCursor: cs.i32(decl.gl, F.instance_globals_l_lastinvnr),
        rememberedTravelTarget: travelcc[0] ? travelcc : null, // iflags.travelcc, {0, 0} when cleared
        unsafeWaitWarningCount: cs.i32(decl.gd, F.instance_globals_d_did_nothing_flag),
        unsafeSearchWarningCount: cs.i32(decl.ga, F.instance_globals_a_already_found_flag),
        extensions: {},
    };
}

/**
 * LockAttemptContext from gx.xlock (lock.c): picktyp is the tool's otyp while
 * picking a lock, and is_blade (1) or blunt (0) while forcing one.
 */
function lockAttempt(cs, ref) {
    const F = cs.FLD;
    const x = cs.at(cs.decl.gx, F.instance_globals_x_xlock);
    const door = cs.ptr(x, 0), box = cs.ptr(x, F.xlock_s_box), usedTurns = cs.i32(x, F.xlock_s_usedtime);
    if (!door && !box && !usedTurns) return null;
    const picktyp = cs.i32(x, F.xlock_s_picktyp);
    const tools = { [cs.NHC.SKELETON_KEY]: 'skeleton key', [cs.NHC.LOCK_PICK]: 'lock pick', [cs.NHC.CREDIT_CARD]: 'credit card' };
    // the door is a pointer into svl.level.locations[x][y]
    const cell = door && (door.off - cs.at(cs.decl.svl, F.instance_globals_saved_l_level).off) / F.sizeof_rm;
    return {
        usedTurns,
        successChance: cs.i32(x, F.xlock_s_chance),
        method: tools[picktyp] ? { kind: 'picking', tool: tools[picktyp] } : { kind: 'forcing', force: picktyp ? 'blade' : 'blunt' },
        magicKey: cs.u8(x, F.xlock_s_magic_key) !== 0,
        box: ref(box),
        door: door && [Math.floor(cell / 21), cell % 21], // locations[COLNO][ROWNO = 21]
    };
}

/** gc.command_queue[CQ_REPEAT] (cmd.c): what the do-again command replays. */
function repeatCommand(cs) {
    const F = cs.FLD;
    return [...cs.chain(cs.ptr(cs.decl.gc, 8), F._cmd_queue_next)].map((q) => {
        switch (cs.i32(q, 0)) { // typ: CMDQ_KEY, CMDQ_EXTCMD, CMDQ_DIR, CMDQ_USER_INPUT, CMDQ_INT
        case 0: return { kind: 'key', character: String.fromCharCode(cs.u8(q, F._cmd_queue_key)) };
        case 1: return { kind: 'command', command: cs.strField(cs.ptr(q, F._cmd_queue_ec_entry), F.ext_func_tab_ef_txt) };
        case 2: return { kind: 'direction', direction: { dx: cs.i8(q, F._cmd_queue_dirx), dy: cs.i8(q, F._cmd_queue_diry), dz: cs.i8(q, F._cmd_queue_dirz) } };
        case 3: return { kind: 'user input' };
        default: return { kind: 'integer', value: cs.i32(q, F._cmd_queue_intval) };
        }
    });
}

// ---- 12.2 history -------------------------------------------------------------------

/** gamelog_line.flags bits (LL_WISH 1 .. LL_DEBUG 0x8000) as game-log-attribute keys, in bit order. */
const LOG_ATTRIBUTES = ['wish', 'achievement', 'unique monster', 'divine gift', 'life saving', 'conduct',
    'artifact', 'genocide', 'killed pet', 'alignment', 'ascension dump', 'game dump', 'minor achievement',
    'spoiler', 'dump only', 'debug'];

export function historyState({ cs }) {
    const { decl, FLD: F } = cs;
    const gameLog = [...cs.chain(cs.ptr(decl.gg, F.instance_globals_g_gamelog), F.gamelog_line_next)].map((g) => {
        const flags = Number(cs.i64(g, F.gamelog_line_flags));
        return {
            move: cs.int64(g, 0), // turn
            text: cs.strField(g, F.gamelog_line_text),
            attributes: LOG_ATTRIBUTES.filter((_, i) => flags & (1 << i)),
        };
    });
    // the tty message window's ring: rows slots of data[], maxrow the next write, maxcol the ^P cursor
    const win = cs.ptr(cs.c.wintty.wins, 8 * decl.WIN_MESSAGE.v);
    const rows = Number(cs.i64(win, F.WinDesc_rows));
    const next = Number(cs.i64(win, F.WinDesc_maxrow));
    const data = cs.ptr(win, F.WinDesc_data);
    const slot = (i) => cs.strField(data, 8 * ((next + i) % rows)) || '';
    // MessageEntry.move: the move update_topl() started the line on, kept by
    // our topl.c patch (js-patches/002) in toplines_move and, per history slot, msg_moves[]
    const { topl } = cs.c;
    const entry = (text, move) => (move >= 0 ? { text, move: String(move) } : { text });
    const slotMove = (i) => (topl.msg_moves ? cs.i64(topl.msg_moves, 8 * ((next + i) % rows)) : -1n);
    const messages = [];
    for (let i = 0; i < rows; i++) if (slot(i)) messages.push(entry(slot(i), slotMove(i)));
    const toplines = cs.cstr(decl.gt, F.instance_globals_t_toplines);
    const lastMsg = cs.i32(decl.iflags, F.instance_flags_last_msg);
    return {
        messages,
        pendingMessage: toplines ? entry(toplines, topl.toplines_move.v) : null, // an extern C long: a box
        messageRecallOffset: (next - Number(cs.i64(win, F.WinDesc_maxcol)) + rows) % rows,
        oldestAtNextWrite: !!slot(0),
        repeatSuppressionMessage: cs.cstr(decl.gp, F.instance_globals_p_prevmsg),
        // iflags.last_msg: PLNMSG_UNKNOWN 0 .. PLNMSG_enum 12
        lastMessageKind: ['none', 'one item here', 'tower of flame', 'caught in explosion', 'enveloped in gas',
            'object glows', 'object name only', 'okay do not die', 'back on ground', 'growl', 'hide under',
            'monster removes item', 'not a specific message'][lastMsg],
        lastHidingMonster: idOrNull('monster', cs.u32(decl.gl, F.instance_globals_l_last_hider)),
        versionInformationInitialized: cs.u8(decl.gl, F.instance_globals_l_lua_ver) !== 0, // get_lua_version() cache
        simpleOptionsHelpEnabled: cs.u8(decl.gs, F.instance_globals_s_simple_options_help) !== 0,
        warningArtifactVisibleMonsterCount: cs.i32(decl.gw, 0), // gw.warn_obj_cnt
        autoSelectHintWithoutConfirmationCount: cs.i32(decl.ga, F.instance_globals_a_A_first_hint),
        autoSelectHintWithConfirmationCount: cs.i32(decl.ga, F.instance_globals_a_A_second_hint),
        // iflags.prev_decor: levltyp[] (cmd.c) names the terrain kinds
        lastMentionedDecor: cs.strField(cs.c.cmd.levltyp, 8 * cs.i8(decl.iflags, F.instance_flags_prev_decor)),
        gameLog,
        wishHistory: wishHistory(cs, gameLog),
    };
}

/**
 * zap.c's wish_history ring is file-static; rebuild it from the wishes the
 * game log records ('wished for "<text>", got ...'), applying
 * wish_history_add()'s rules: only in wizard mode, no entry whose
 * case-insensitive prefix is already in the ring, at most 20 kept.
 * Wizkit and terrain wishes are not logged and so are missing.
 */
function wishHistory(cs, gameLog) {
    if (!cs.u8(cs.decl.flags, cs.FLD.flag_debug)) return [];
    const ring = [];
    for (const { text, attributes } of gameLog) {
        const m = attributes.includes('wish') && /(?:for|wish -) "(.*)", got "/.exec(text);
        if (m && !ring.some((w) => m[1].toLowerCase().startsWith(w.toLowerCase()))) ring.push(m[1]);
        if (ring.length > 20) ring.shift(); // MAX_WISH_HISTORY
    }
    return ring;
}

// ---- import (import.mjs) -------------------------------------------------------

/** Restore everything of global-core's sections but the RNG from ctx.parts.global. */
export function restoreCore(ctx) {}
/** Restore the core, display and lua random streams; import's last step. */
export function restoreRng(ctx) {}
