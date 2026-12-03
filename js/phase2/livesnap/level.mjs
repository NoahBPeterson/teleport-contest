// level.mjs — a level document (phase2/state/FIELDS.md 8): identity, map
// columns and hero memory, rooms, doors, level flags, hero track, arrival and
// special-level state. Its entities and ordering come from entities.mjs.
//
// A level document is always written from the live level structures in C
// globals (svl.level, svr.rooms, svd.doors, ...). The hero's level is live
// already; each other generated level is read from its level file into those
// structures first (withLevelLoaded, called by export.mjs addInactiveLevels)
// and the game put back exactly afterwards.
//
// Import goes the other way (restoreLevel, saveLevelFile): each inactive level
// is built in the live structures and saved to its level file as leaving it
// would, then the hero's level is built last.

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['dungeon', 'cmd', 'track', 'worm', 'drawing', 'files', 'save', 'restore', 'vision'];

const COLNO = 80, ROWNO = 21;

/** The hero's level as a ledger number: ledger_no(&u.uz). */
export function currentLedger({ cs }) {
    return cs.c.dungeon.ledger_no(cs.at(cs.decl.u, cs.FLD.you_uz));
}

/** Everything of a level document but format/partId/schemaVersion/ruleset, entities and ordering. */
export function levelDocument(ctx, ledger) {
    const { cs } = ctx;
    const { decl: { u, svl, svm, svr, svd, svu, svn, gd, gn, gm, sve }, FLD } = cs;
    const levelId = `level:${ledger}`;
    const level = cs.at(svl, FLD.instance_globals_saved_l_level);
    // Main rooms are svr.rooms[0..nroom-1]; subrooms follow at rooms[MAXNROFROOMS+1] (gs.subrooms).
    const rooms = roomRecords(cs, svr, cs.i32(svn, FLD.instance_globals_saved_n_nroom), cs.i32(gn, FLD.instance_globals_n_nsubroom));
    return {
        levelId,
        identity: levelAddress(cs, levelId, cs.at(u, FLD.you_uz)),
        // The current level is active now: svm.moves.
        lastActiveMove: cs.int64(svm, FLD.instance_globals_saved_m_moves),
        // gm.max_regions, the region table's allocated capacity.
        regionAllocationCapacity: cs.i32(gm, FLD.instance_globals_m_max_regions),
        flags: levelFlags(cs, cs.at(level, FLD.dlevel_t_flags)),
        arrival: {
            upDestination: destination(cs, svu),
            downDestination: destination(cs, cs.at(svd, FLD.instance_globals_saved_d_dndest)),
        },
        map: mapRecord(cs, level, svl),
        // svd.doors[0..gd.doorindex-1]
        doors: coords(cs, cs.ptr(svd, FLD.instance_globals_saved_d_doors), cs.i32(gd)),
        rooms: Object.fromEntries(rooms.map((r) => [r.id, r])),
        roomOrder: rooms.map((r) => r.id),
        exclusions: exclusionZones(cs, cs.ptr(sve)),
        // the trail is the hero's on the current level; NetHack keeps none for another level
        heroTrack: ledger === (ctx.currentLedger ?? currentLedger(ctx)) ? heroTrack(cs) : { capacity: 100, count: 0, nextIndex: 0, slots: Array.from({ length: 100 }, () => [0, 0]) },
        waterLevel: waterLevel(cs),
        // NetHack 5.0 special levels keep no level-local script state.
        specialState: { kind: 'none', data: {} },
        extensions: {},
    };
}

/** LevelAddress of the d_level at p: dungeons[dnum].dname, depth(), ledger_no(). */
function levelAddress(cs, levelId, p) {
    const dungeon = cs.elem(cs.decl.svd, cs.i16(p), cs.FLD.sizeof_dungeon);
    return { levelId, dungeon: cs.cstr(dungeon), depth: cs.c.dungeon.depth(p), ledger: cs.c.dungeon.ledger_no(p) };
}

// struct levelflags bitfields in declaration order, from byte 2 bit 0 on (rm.h).
const LEVEL_FLAG_BITS = ['hasShop', 'hasVault', 'hasZoo', 'hasCourt', 'hasMorgue', 'hasBeehive', 'hasBarracks',
    'hasTemple', 'hasSwamp', 'noTeleport', 'hardFloor', 'noMagicMapping', 'heroMemory', 'shortSightedMonsters',
    'graveyard', 'sokobanRules', 'maze', 'cavernous', 'arboreal', 'hasTown', 'wizardBones', 'corridorMaze',
    'randomMonsterGeneration', 'deathDrops', 'noAutoSearch', 'fumaroles', 'stormy'];

/** LevelFlags from a struct levelflags; false booleans are left out (their default). */
function levelFlags(cs, p) {
    const flags = {
        fountainCount: cs.u8(p), // nfountains
        sinkCount: cs.u8(p, cs.FLD.levelflags_nsinks),
        temperature: cs.i8(p, cs.FLD.levelflags_temperature),
        stasisUntilMove: cs.int64(p, cs.FLD.levelflags_stasis_until),
    };
    LEVEL_FLAG_BITS.forEach((name, i) => { if (cs.bit(p, 2 + (i >> 3), i & 7)) flags[name] = true; });
    return flags;
}

/** A Rectangle from four coordxy fields at byte offsets lx, ly, hx, hy. */
function rectangle(cs, p, lx, ly, hx, hy) {
    return { lowX: cs.i16(p, lx), lowY: cs.i16(p, ly), highX: cs.i16(p, hx), highY: cs.i16(p, hy) };
}

/** ArrivalDestination of a dest_area (svu.updest / svd.dndest): lx..hy and the nlx..nhy exclusion. */
function destination(cs, p) {
    const F = cs.FLD;
    return {
        area: rectangle(cs, p, 0, F.dest_area_ly, F.dest_area_hx, F.dest_area_hy),
        exclusionArea: rectangle(cs, p, F.dest_area_nlx, F.dest_area_nly, F.dest_area_nhx, F.dest_area_nhy),
    };
}

/** The first n entries of a C coord array as [x, y] pairs. */
function coords(cs, p, n) {
    return Array.from({ length: n }, (_, i) => {
        const c = cs.elem(p, i, cs.FLD.sizeof_coord);
        return [cs.i16(c), cs.i16(c, cs.FLD.coord_y)];
    });
}

// enum level_region_types (dungeon.h), LR_DOWNSTAIR first.
const ZONE_TYPES = ['down stair', 'up stair', 'portal', 'branch', 'teleport', 'up teleport', 'down teleport', 'monster generation'];

/** The exclusion_zones chain, in chain order. */
function exclusionZones(cs, head) {
    const F = cs.FLD;
    return [...cs.chain(head, F.exclusion_zone_next)].map((z) => ({
        type: ZONE_TYPES[cs.u16(z)], // zonetype
        rectangle: rectangle(cs, z, F.exclusion_zone_lx, F.exclusion_zone_ly, F.exclusion_zone_hx, F.exclusion_zone_hy),
    }));
}

// Room type keys by rtype (mkroom.h OROOM..CANDLESHOP); from ARMORSHOP on each is "<kind> shop".
const ROOM_TYPES = ('ordinary room|themed room|court|swamp|vault|beehive|morgue|barracks|zoo|Delphi|temple|'
    + 'leprechaun hall|cockatrice nest|anthole|shop base|armor|scroll|potion|weapon|food|ring|wand|tool|book|'
    + 'health food|candle').split('|').map((k, i) => (i > 14 ? `${k} shop` : k));

/** Room records in roomOrder: nroom main rooms of `rooms`, then nsub subrooms from rooms[MAXNROFROOMS+1]. */
function roomRecords(cs, rooms, nroom, nsub) {
    const F = cs.FLD, size = F.sizeof_mkroom;
    // A room's id is its index in rooms[], which a subroom pointer gives by its offset.
    const roomId = (p) => `room:${(p.off - rooms.off) / size}`;
    const first = 41; // MAXNROFROOMS + 1
    const indices = [...Array(nroom).keys(), ...Array.from({ length: nsub }, (_, j) => first + j)];
    return indices.map((i) => {
        const r = cs.elem(rooms, i, size);
        const needfill = cs.i8(r, F.mkroom_needfill);
        const resident = cs.ptr(r, F.mkroom_resident);
        const room = {
            id: `room:${i}`,
            bounds: rectangle(cs, r, 0, F.mkroom_ly, F.mkroom_hx, F.mkroom_hy),
            type: ROOM_TYPES[cs.i8(r, F.mkroom_rtype)],
            originalType: ROOM_TYPES[cs.i8(r, F.mkroom_orig_rtype)],
            lit: cs.i8(r, F.mkroom_rlit) !== 0,
            needsFilling: needfill !== 0,
            needsJoining: cs.u8(r, F.mkroom_needjoining) !== 0,
            firstDoorIndex: cs.i32(r, F.mkroom_fdoor),
            doorCount: cs.i8(r, F.mkroom_doorct),
            irregular: cs.u8(r, F.mkroom_irregular) !== 0,
            roomNumberIndex: cs.i8(r, F.mkroom_roomnoidx),
            subrooms: Array.from({ length: cs.i8(r, F.mkroom_nsubrooms) }, (_, k) => roomId(cs.ptr(r, F.mkroom_sbrooms + 8 * k))),
            resident: resident ? { $ref: `#/entities/monsters/monster:${cs.u32(resident, F.monst_m_id)}` } : null,
        };
        if (needfill === 2) room.fillingMode = 'level flags only'; // FILL_LVFLAGS
        return room;
    });
}

// ---- the map ---------------------------------------------------------------

// Column defaults other than null/false (FIELDS.md 8.2); a column is written
// only when some cell differs from its default, as the reference does.
const COLUMN_DEFAULTS = { terrain: 'stone', terrainTransitionResidue: 0, seenDirections: 0, lastSeenTerrain: 'stone', rememberedGlyph: { kind: 'unexplored' } };
const DOOR_STATES = ['doorway', 'broken', 'open', 'closed', 'locked']; // D_NODOOR, D_BROKEN, D_ISOPEN, D_CLOSED, D_LOCKED
const ALTAR_ALIGNMENTS = ['unaligned', 'chaotic', 'neutral', , 'lawful']; // altarmask & AM_MASK: AM_NONE, AM_CHAOTIC, AM_NEUTRAL, AM_LAWFUL
const DRAWBRIDGE_SUBSTRATES = { 0: 'moat', 4: 'lava', 8: 'ice', 16: 'floor' }; // drawbridgemask & DB_UNDER

/** Map of a dlevel_t's locations[][] plus the hero's lastseentyp[][] (both [x][y]). */
function mapRecord(cs, level, lastSeen) {
    const K = cs.NHC, F = cs.FLD;
    const terrainKey = (typ) => cs.cstr(cs.c.cmd.levltyp_to_name(typ)); // levltyp[] names are the terrain keys
    const columns = {}, memory = {};
    // Store a non-default value v of column `name` for cell i.
    const put = (into, name, i, v) => {
        (into[name] ??= Array(COLNO * ROWNO).fill(COLUMN_DEFAULTS[name] ?? (v === true ? false : null)))[i] = v;
    };
    for (let y = 0; y < ROWNO; y++) for (let x = 0; x < COLNO; x++) {
        const i = y * COLNO + x, set = (name, v) => put(columns, name, i, v);
        const rm = cs.elem(level, x * ROWNO + y, F.sizeof_rm);
        const typ = cs.i8(rm, F.rm_typ), f = cs.u8(rm, F.rm_flags) & 31;
        const horizontal = cs.bit(rm, F.rm_horizontal, 5), candig = cs.bit(rm, F.rm_candig, 7);
        const wall = typ >= K.VWALL && typ <= K.DBWALL;
        if (typ !== K.STONE) set('terrain', terrainKey(typ));
        // rm.flags: each terrain names some of its five bits; the rest are transition residue.
        let named = 0;
        if (wall || typ === K.SDOOR) { set('wallMode', f & 7); named = 7; } // WM_MASK
        if (wall || typ === K.STONE || typ === K.TREE || typ === K.IRONBARS) {
            if (f & 8) set('wallNonDiggable', true); // W_NONDIGGABLE
            if (f & 16) set('wallNonPassable', true); // W_NONPASSWALL
            named |= 24;
        }
        switch (typ) {
            case K.SDOOR: case K.DOOR: // doormask: D_LOCKED (a secret door is otherwise closed), D_TRAPPED
                if (typ === K.DOOR) set('doorState', DOOR_STATES[32 - Math.clz32(f & 15)]);
                else if (f & 8) set('doorState', 'locked');
                if (f & 16) set('doorTrapped', true);
                named = 31;
                break;
            case K.TREE: // TREE_LOOTED, TREE_SWARM
                if (f & 1) set('treeLooted', true);
                if (f & 2) set('treeSwarmReleased', true);
                named |= 3;
                break;
            case K.SINK: // S_LPUDDING, S_LDWASHER, S_LRING
                if (f & 1) set('sinkLootedPudding', true);
                if (f & 2) set('sinkLootedDishwasher', true);
                if (f & 4) set('sinkLootedRing', true);
                named = 7;
                break;
            case K.FOUNTAIN: // F_LOOTED, F_WARNED; rm.blessedftn is the horizontal bit
                if (f & 1) set('fountainLooted', true);
                if (f & 2) set('fountainWarned', true);
                if (horizontal) set('fountainBlessed', true);
                named = 3;
                break;
            case K.LADDER: // LA_UP, LA_DOWN
                if (f & 3) set('ladderDirection', f & 1 ? 'up' : 'down');
                named = 3;
                break;
            case K.ICE: // icedpool: ICED_POOL, ICED_MOAT
                if (f & 24) set('iceOrigin', f & 8 ? 'pool' : 'moat');
                named = 24;
                break;
            case K.THRONE: // T_LOOTED
                if (f & 1) set('throneLooted', true);
                named = 1;
                break;
            case K.GRAVE: // emptygrave; rm.disturbed is the horizontal bit
                if (f & 1) set('graveEmpty', true);
                if (horizontal) set('graveDisturbed', true);
                named = 1;
                break;
            case K.ALTAR: // altarmask: AM_MASK alignment, AM_SHRINE, AM_SANCTUM
                set('altarAlignment', ALTAR_ALIGNMENTS[f & 7] ?? null);
                if (f & 8) set('altarShrine', true);
                if (f & 16) set('altarSanctum', true);
                named = 31;
                break;
            case K.DRAWBRIDGE_UP: case K.DRAWBRIDGE_DOWN: // drawbridgemask: DB_DIR, DB_UNDER
                set('drawbridgeDirection', ['north', 'south', 'east', 'west'][f & 3]);
                set('drawbridgeSubstrate', DRAWBRIDGE_SUBSTRATES[f & 28] ?? null);
                named = 31;
        }
        if (f & ~named) set('terrainTransitionResidue', f & ~named);
        // rm.horizontal: the orientation of walls, doors, bars and drawbridges; a leftover hint elsewhere.
        if (wall || [K.SDOOR, K.DOOR, K.IRONBARS, K.DRAWBRIDGE_UP, K.DRAWBRIDGE_DOWN].includes(typ)) {
            set('orientation', horizontal ? 'horizontal' : 'vertical');
        } else if (horizontal && typ !== K.FOUNTAIN && typ !== K.GRAVE) set('orientation', 'horizontal');
        // rm.candig: the arboreal flag on a secret door, the dig-down exception elsewhere.
        if (candig) set(typ === K.SDOOR ? 'arborealSecretDoor' : 'digDownAllowed', true);
        if (cs.bit(rm, F.rm_lit, 6)) set('lit', true);
        if (cs.bit(rm, F.rm_waslit, 7)) set('wasLit', true);
        if (cs.u8(rm, F.rm_seenv)) set('seenDirections', cs.u8(rm, F.rm_seenv));
        // rm.roomno: NO_ROOM, SHARED, SHARED_PLUS, or a rooms[] index + ROOMOFFSET.
        const roomno = cs.u8(rm, F.rm_roomno) & 63;
        if (roomno > 2) set('room', `room:${roomno - 3}`);
        else if (roomno) set('roomMembershipSearch', roomno === 1 ? 'diagonal neighbors' : 'all neighbors');
        if (cs.bit(rm, F.rm_edge, 6)) set('roomEdge', true);
        // Hero memory: rm.glyph and lastseentyp[x][y].
        const glyph = cs.i32(rm);
        if (glyph !== K.GLYPH_UNEXPLORED_OFF) put(memory, 'rememberedGlyph', i, rememberedGlyph(cs, glyph));
        const seen = cs.i8(lastSeen, x * ROWNO + y);
        if (seen !== K.STONE) put(memory, 'lastSeenTerrain', i, terrainKey(seen));
    }
    return { width: COLNO, height: ROWNO, cellOrder: 'row-major-yx', columns, memory };
}

// ---- remembered glyphs ------------------------------------------------------

// defsyms[] symbol keys for S_stone..S_water (the PCHAR2 tile names; S_stone's is "solid stone").
const MAP_SYMBOLS = ('solid stone|vertical wall|horizontal wall|top left corner wall|top right corner wall|'
    + 'bottom left corner wall|bottom right corner wall|cross wall|tuwall|tdwall|tlwall|trwall|no door|'
    + 'vertical open door|horizontal open door|vertical closed door|horizontal closed door|iron bars|tree|'
    + 'floor of a room|dark part of a room|engraving in a room|dark corridor|lit corridor|engraving in a corridor|'
    + 'up stairs|down stairs|up ladder|down ladder|branch staircase up|branch staircase down|branch ladder up|'
    + 'branch ladder down|altar|grave|throne|sink|fountain|pool|ice|molten lava|wall of lava|'
    + 'vertical open drawbridge|horizontal open drawbridge|vertical closed drawbridge|horizontal closed drawbridge|'
    + 'air|cloud|water').split('|');
// Wall glyph sets in GLYPH_CMAP_MAIN_OFF..GLYPH_CMAP_SOKO_OFF order.
const WALL_SETS = ['main', 'Mines', 'Gehennom', 'Fort Ludios', 'Sokoban'];
// enum altar_types order; altar_other (a Sanctum altar) has no alignment.
const GLYPH_ALTARS = ['unaligned', 'chaotic', 'neutral', 'lawful'];
// Object class keys by oc_class (ILLOBJ_CLASS..VENOM_CLASS).
const OBJECT_CLASSES = 'strange object|weapon|armor|ring|amulet|tool|food|potion|scroll|spellbook|wand|coin|gem|rock|iron ball|chain|venom'.split('|');

/** The RememberedGlyph record of a C glyph number (display.h layout); NO_GLYPH (-1) is unexplored. */
export function rememberedGlyph(cs, g) {
    const K = cs.NHC, N = K.NUMMONS;
    const terrain = (s) => ({ kind: 'terrain', symbol: MAP_SYMBOLS[s] });
    const monster = (off, presentation) => ({
        kind: 'monster', species: monsterKey(cs, (g - off) % N), gender: g - off < N ? 'male' : 'female', presentation,
    });
    // Object-like glyphs share one layout: objects, then bodies, then male and female statues.
    const object = (i, pileTop = false) => ({ kind: 'object', detail: objectGlyph(cs, i), pileTop });
    if (g < 0 || g >= K.GLYPH_UNEXPLORED_OFF) return { kind: g === K.GLYPH_NOTHING_OFF ? 'nothing' : 'unexplored' };
    if (g >= K.GLYPH_PILETOP_OFF) return object(g - K.GLYPH_PILETOP_OFF, true);
    if (g >= K.GLYPH_STATUE_OFF) return object(g - K.GLYPH_STATUE_OFF + K.NUM_OBJECTS + N);
    if (g >= K.GLYPH_WARNING_OFF) return { kind: 'warning', level: g - K.GLYPH_WARNING_OFF };
    // Zaps, swallowing and explosions are transient and never remembered.
    if (g >= K.GLYPH_ZAP_OFF) return { kind: 'unexplored' };
    if (g >= K.GLYPH_CMAP_B_OFF) {
        const s = g - K.GLYPH_CMAP_B_OFF + K.S_grave;
        return s >= K.S_arrow_trap ? { kind: 'trap', trap: trapKey(cs, s - K.S_arrow_trap + 1) } : terrain(s);
    }
    if (g >= K.GLYPH_ALTAR_OFF) return { ...terrain(K.S_altar), altarAlignment: GLYPH_ALTARS[g - K.GLYPH_ALTAR_OFF] ?? null };
    if (g >= K.GLYPH_CMAP_A_OFF) return terrain(g - K.GLYPH_CMAP_A_OFF + K.S_ndoor);
    if (g >= K.GLYPH_CMAP_MAIN_OFF) {
        const i = g - K.GLYPH_CMAP_MAIN_OFF, walls = K.S_trwall - K.S_vwall + 1;
        return { ...terrain(K.S_vwall + (i % walls)), wallSet: WALL_SETS[Math.floor(i / walls)] };
    }
    if (g >= K.GLYPH_CMAP_OFF) return terrain(K.S_stone);
    if (g >= K.GLYPH_OBJ_OFF) return object(g - K.GLYPH_OBJ_OFF);
    if (g >= K.GLYPH_RIDDEN_OFF) return monster(K.GLYPH_RIDDEN_OFF, 'ridden');
    if (g >= K.GLYPH_BODY_OFF) return object(g - K.GLYPH_BODY_OFF + K.NUM_OBJECTS);
    if (g >= K.GLYPH_DETECT_OFF) return monster(K.GLYPH_DETECT_OFF, 'detected');
    if (g === K.GLYPH_INVIS_OFF) return { kind: 'invisible monster' };
    if (g >= K.GLYPH_PET_OFF) return monster(K.GLYPH_PET_OFF, 'pet');
    return monster(K.GLYPH_MON_OFF, 'normal');
}

/** RememberedObjectGlyph for index i of the objects / bodies / male statues / female statues layout. */
function objectGlyph(cs, i) {
    const K = cs.NHC, N = K.NUMMONS;
    if (i >= K.NUM_OBJECTS + N) {
        i -= K.NUM_OBJECTS + N;
        return { kind: 'statue', species: monsterKey(cs, i % N), gender: i < N ? 'male' : 'female' };
    }
    if (i >= K.NUM_OBJECTS) return { kind: 'corpse', species: monsterKey(cs, i - K.NUM_OBJECTS) };
    const objectClass = OBJECT_CLASSES[cs.u8(cs.objclass(i), cs.FLD.objclass_oc_class) - 1];
    // The generic objects after strange object stand for a class only (display.h glyph_is_normal_generic_obj).
    if (i > 0 && i < K.FIRST_OBJECT - 1) return { kind: 'object class', objectClass };
    // A row without a name is a spare appearance (extra scroll labels, wand appearances).
    if (!cs.objectName(i)) return { kind: 'appearance', appearance: `${objectClass} appearance: ${cs.objectDescription(i)}` };
    return { kind: 'object', object: objectKey(cs, i) };
}

/** Object key of otyp: OBJ_NAME, prefixed "<class> of" for rings, potions, scrolls, spellbooks and wands. */
export function objectKey(cs, otyp) {
    const K = cs.NHC, name = cs.objectName(otyp);
    const cls = cs.u8(cs.objclass(otyp), cs.FLD.objclass_oc_class);
    if (otyp === K.SLIME_MOLD) return 'slime mold'; // OBJ_NAME is the fruit placeholder "fruit"
    const prefixed = [K.RING_CLASS, K.POTION_CLASS, K.SCROLL_CLASS, K.SPBOOK_CLASS, K.WAND_CLASS].includes(cls) && otyp !== K.SPE_NOVEL;
    return prefixed ? `${OBJECT_CLASSES[cls - 1]} of ${name}` : name;
}

/** Monster key of mons[pm]: its male name (pmnames[MALE]) or else its neutral one, told apart where names repeat. */
export function monsterKey(cs, pm) {
    const K = cs.NHC, p = cs.permonst(pm);
    const name = cs.strField(p, 0) ?? cs.monsterName(pm);
    if (pm === K.PM_ALIGNED_CLERIC) return 'priest (aligned cleric)';
    if (pm === K.PM_CLERIC) return 'priest (player role)';
    // Lycanthropes have a human-form and an animal-form species of one name.
    if (name.startsWith('were')) return `${name} (${cs.i8(p, cs.FLD.permonst_mlet) === K.S_HUMAN ? 'human' : 'animal'} form)`;
    return name;
}

/** Trap key of trap type t: defsyms[trap_to_defsym(t)].explanation; the two remembered-only types add "memory". */
function trapKey(cs, t) {
    const K = cs.NHC, F = cs.FLD;
    const name = cs.strField(cs.elem(cs.c.drawing.defsyms, K.S_arrow_trap + t - 1, F.sizeof_symdef), F.symdef_explanation);
    return t >= K.TRAPPED_DOOR ? `${name} memory` : name;
}

// ---- hero track and water ------------------------------------------------------

/**
 * File statics of a C module that starts with them all zeroed (track.c,
 * worm.c): the generated module hands them out only to its reset hook
 * __captureState(S), so borrow it with an S that records each one and returns,
 * as the reset snapshot, the zeroed value the game starts with.
 */
export function moduleStatics(cs, module) {
    const out = [];
    cs.c[module].__captureState((v) => (out.push(v),
        v.isBox ? { t: 3, v, inner: { t: 0, v: 0 } } : { t: 2, v, b: new Uint8Array(v.buf.length) }));
    return out;
}

/** HeroTrack: track.c's utcnt, utpnt and utrack[UTSZ] ring. */
function heroTrack(cs) {
    const [count, next, ring] = moduleStatics(cs, 'track');
    return { capacity: 100, count: count.v, nextIndex: next.v, slots: coords(cs, ring, 100) };
}

/**
 * WaterLevelState on the Planes of Water and Air: svb.bbubbles chain and the
 * svx/svy bounds (gbxmin..gbymax are xmin+1..ymax-1). mkmaze.c's file-static
 * hero_bubble is out of reach, so heroSteeringBubble stays null.
 */
function waterLevel(cs) {
    const { decl: { u, svb, svd, svx, svy }, FLD: F } = cs;
    const topology = cs.at(svd, F.instance_globals_saved_d_dungeon_topology);
    const here = cs.at(u, F.you_uz);
    const air = cs.c.dungeon.on_level(here, cs.at(topology, F.dgn_topology_d_air_level));
    if (!air && !cs.c.dungeon.on_level(here, cs.at(topology, F.dgn_topology_d_water_level))) return null;
    const bubbles = [...cs.chain(cs.ptr(svb, F.instance_globals_saved_b_bbubbles), F.bubble_next)].map((b, n) => {
        const width = cs.u8(b, F.bubble_bm), height = cs.u8(b, F.bubble_bm + 1); // bm[0], bm[1]
        return {
            id: `bubble:${n + 1}`,
            origin: [cs.i16(b), cs.i16(b, F.bubble_y)],
            velocity: { dx: cs.i8(b, F.bubble_dx), dy: cs.i8(b, F.bubble_dy) },
            width, height,
            rows: Array.from({ length: height }, (_, j) => cs.u8(b, F.bubble_bm + 2 + j)), // bm[2..]
        };
    });
    return {
        kind: air ? 'air clouds' : 'water bubbles',
        bounds: {
            lowX: cs.i32(svx) + 1, highX: cs.i32(svx, F.instance_globals_saved_x_xmax) - 1,
            lowY: cs.i32(svy) + 1, highY: cs.i32(svy, F.instance_globals_saved_y_ymax) - 1,
        },
        bubbles: Object.fromEntries(bubbles.map((b) => [b.id, b])),
        order: bubbles.map((b) => b.id),
        heroSteeringBubble: null,
    };
}

// ---- import (import.mjs) -------------------------------------------------------

// NHFILE mode bits (sfprocs.h).
const WRITING = 2, FREEING = 4;

/**
 * savelev() the live level as ledger `ledger` in `mode`, the way goto_level()
 * does when the hero leaves it: WRITING|FREEING writes the level file and
 * clears the live structures, FREEING alone only clears them.
 */
function saveLive(cs, ledger, mode) {
    const nhfp = cs.run(cs.c.files.create_levelfile(ledger, cs.cptr.alloc(256)));
    if (!nhfp) throw new Error(`level import: cannot create level file ${ledger}`);
    cs.setI32(nhfp, cs.FLD.NHFILE_mode, mode);
    cs.run(cs.c.save.savelev(nhfp, ledger));
    cs.run(cs.c.files.close_nhfile(nhfp));
}

/** Build a level document's map, rooms, doors and flags in the live level structures. */
export function restoreLevel(ctx, part) {
    const { cs } = ctx, { decl: { u, svl, svr, svn, gn, gd, svd, svu, sve, gm, gr }, FLD: F } = cs;
    const ledger = part.identity.ledger, moves = F.instance_globals_saved_m_moves;
    // The level's address becomes u.uz, as when the hero is on it (savelev() and its clean-up read it).
    setHeroLevel(cs, ledger);
    // An inactive level is rebuilt and saved at the move it was left, its lastActiveMove, as when the hero
    // left it: savelev() stamps the file with svm.moves and stores pet and region times relative to it.
    if (part.levelId !== ctx.record.game.manifest.currentLevel) {
        ctx.liveMoves ??= cs.i64(cs.decl.svm, moves);
        cs.setI64(cs.decl.svm, moves, part.lastActiveMove);
    }
    // Free whatever level is live now (the boot game's, or the previous one), leaving no file behind;
    // svl.level_info[ledger].flags (VISITED, LFILE_EXISTS: the dungeon restorer's) are kept as they were.
    const info = cs.at(svl, F.instance_globals_saved_l_level_info + ledger), infoFlags = cs.u8(info);
    saveLive(cs, ledger, FREEING);
    cs.c.files.delete_levelfile(ledger);
    cs.setI8(info, 0, infoFlags);

    const level = cs.at(svl, F.instance_globals_saved_l_level);
    restoreMap(cs, part.map, level, svl);
    restoreFlags(cs, cs.at(level, F.dlevel_t_flags), part.flags);
    restoreRooms(ctx, svr, part);
    // svd.doors grows DOORINC (20) entries at a time; doorindex counts the used ones.
    const doors = part.doors ?? [], alloc = Math.ceil(doors.length / 20) * 20;
    const doorArray = alloc ? cs.cptr.alloc(alloc * F.sizeof_coord) : null;
    doors.forEach(([x, y], i) => setCoord(cs, cs.elem(doorArray, i, F.sizeof_coord), x, y));
    cs.setPtr(svd, F.instance_globals_saved_d_doors, doorArray);
    cs.setI32(svd, F.instance_globals_saved_d_doors_alloc, alloc);
    cs.setI32(gd, 0, doors.length); // gd.doorindex
    setDestination(cs, svu, part.arrival?.upDestination);
    setDestination(cs, cs.at(svd, F.instance_globals_saved_d_dndest), part.arrival?.downDestination);
    // sve.exclusion_zones, a chain of 24-byte struct exclusion_zone in record order.
    let next = null;
    for (const z of [...(part.exclusions ?? [])].reverse()) {
        const p = cs.cptr.alloc(F.exclusion_zone_next + 8);
        cs.setI16(p, 0, ZONE_TYPES.indexOf(z.type));
        setRectangle(cs, p, z.rectangle, F.exclusion_zone_lx, F.exclusion_zone_ly, F.exclusion_zone_hx, F.exclusion_zone_hy);
        cs.setPtr(p, F.exclusion_zone_next, next);
        next = p;
    }
    cs.setPtr(sve, 0, next);
    // gm.max_regions with an empty gr.regions table of that capacity, for the region restorer to fill.
    const capacity = part.regionAllocationCapacity ?? 0;
    cs.setI32(gm, F.instance_globals_m_max_regions, capacity);
    cs.setPtr(gr, F.instance_globals_r_regions, capacity ? cs.cptr.alloc(capacity * 8) : null);
    restoreTrack(cs, part.heroTrack);
    restoreWater(cs, part.waterLevel);
}

/**
 * Save the live level to its level file and clear it, as leaving a level does,
 * then set svm.moves back to the game's current move (see restoreLevel()).
 */
export async function saveLevelFile(ctx, part) {
    saveLive(ctx.cs, part.identity.ledger, WRITING | FREEING);
    ctx.cs.setI64(ctx.cs.decl.svm, ctx.cs.FLD.instance_globals_saved_m_moves, ctx.liveMoves);
}

/** u.uz := the level of ledger number `ledger`. */
function setHeroLevel(cs, ledger) {
    const uz = cs.at(cs.decl.u, cs.FLD.you_uz);
    cs.setI16(uz, 0, cs.run(cs.c.dungeon.ledger_to_dnum(ledger)));
    cs.setI16(uz, cs.FLD.d_level_dlevel, cs.run(cs.c.dungeon.ledger_to_dlev(ledger)));
}

function setCoord(cs, p, x, y) { cs.setI16(p, 0, x); cs.setI16(p, cs.FLD.coord_y, y); }

function setRectangle(cs, p, r, lx, ly, hx, hy) {
    cs.setI16(p, lx, r?.lowX ?? 0); cs.setI16(p, ly, r?.lowY ?? 0);
    cs.setI16(p, hx, r?.highX ?? 0); cs.setI16(p, hy, r?.highY ?? 0);
}

/** A dest_area from an ArrivalDestination (null: all zero). */
function setDestination(cs, p, d) {
    const F = cs.FLD;
    setRectangle(cs, p, d?.area, 0, F.dest_area_ly, F.dest_area_hx, F.dest_area_hy);
    setRectangle(cs, p, d?.exclusionArea, F.dest_area_nlx, F.dest_area_nly, F.dest_area_nhx, F.dest_area_nhy);
}

/** struct levelflags from LevelFlags (the inverse of levelFlags()). */
function restoreFlags(cs, p, flags) {
    const F = cs.FLD;
    cs.setI8(p, 0, flags.fountainCount);
    cs.setI8(p, F.levelflags_nsinks, flags.sinkCount);
    cs.setI8(p, F.levelflags_temperature, flags.temperature);
    cs.setI64(p, F.levelflags_stasis_until, flags.stasisUntilMove);
    for (let byte = 0; byte < 4; byte++) {
        let bits = 0;
        for (let b = 0; b < 8; b++) if (flags[LEVEL_FLAG_BITS[8 * byte + b]]) bits |= 1 << b;
        cs.setI8(p, 2 + byte, bits);
    }
}

/** svr.rooms[] (main rooms, then subrooms from MAXNROFROOMS+1), svn.nroom and gn.nsubroom. */
function restoreRooms({ cs, refs }, rooms, part) {
    const { FLD: F, decl: { svn, gn } } = cs, size = F.sizeof_mkroom, first = 41; // MAXNROFROOMS + 1
    const room = (id) => cs.elem(rooms, Number(id.split(':')[1]), size);
    let nroom = 0, nsub = 0;
    for (const id of part.roomOrder ?? []) {
        const r = part.rooms[id], p = room(id);
        if (Number(id.split(':')[1]) < first) nroom++; else nsub++;
        setRectangle(cs, p, r.bounds, 0, F.mkroom_ly, F.mkroom_hx, F.mkroom_hy);
        cs.setI8(p, F.mkroom_rtype, ROOM_TYPES.indexOf(r.type));
        cs.setI8(p, F.mkroom_orig_rtype, ROOM_TYPES.indexOf(r.originalType));
        cs.setI8(p, F.mkroom_rlit, r.lit ? 1 : 0);
        cs.setI8(p, F.mkroom_needfill, r.fillingMode ? 2 : r.needsFilling ? 1 : 0); // FILL_LVFLAGS, FILL_NORMAL
        cs.setI8(p, F.mkroom_needjoining, r.needsJoining ? 1 : 0);
        cs.setI8(p, F.mkroom_doorct, r.doorCount);
        cs.setI32(p, F.mkroom_fdoor, r.firstDoorIndex);
        cs.setI8(p, F.mkroom_irregular, r.irregular ? 1 : 0);
        cs.setI8(p, F.mkroom_roomnoidx, r.roomNumberIndex);
        const subrooms = r.subrooms ?? [];
        cs.setI8(p, F.mkroom_nsubrooms, subrooms.length);
        subrooms.forEach((s, k) => cs.setPtr(p, F.mkroom_sbrooms + 8 * k, room(s)));
        const resident = r.resident?.$ref.split('/').pop();
        cs.setPtr(p, F.mkroom_resident, refs.monsters.get(resident) ?? null);
    }
    // hx == -1 ends each of the two arrays.
    cs.setI16(cs.elem(rooms, nroom, size), F.mkroom_hx, -1);
    cs.setI16(cs.elem(rooms, first + nsub, size), F.mkroom_hx, -1);
    cs.setI32(svn, F.instance_globals_saved_n_nroom, nroom);
    cs.setI32(gn, F.instance_globals_n_nsubroom, nsub);
}

// rm.flags bits of the boolean map columns, and of each enum column's values (rm.h).
const FLAG_BITS = {
    wallNonDiggable: 8, wallNonPassable: 16, doorTrapped: 16, sinkLootedPudding: 1, sinkLootedDishwasher: 2,
    sinkLootedRing: 4, treeLooted: 1, treeSwarmReleased: 2, throneLooted: 1, fountainLooted: 1, fountainWarned: 2,
    graveEmpty: 1, altarShrine: 8, altarSanctum: 16,
};
const FLAG_VALUES = {
    doorState: { broken: 1, open: 2, closed: 4, locked: 8 },
    drawbridgeDirection: { south: 1, east: 2, west: 3 },
    drawbridgeSubstrate: { lava: 4, ice: 8, floor: 16 },
    ladderDirection: { up: 1, down: 2 },
    iceOrigin: { pool: 8, moat: 16 },
    altarAlignment: { chaotic: 1, neutral: 2, lawful: 4 },
};

/** levl[][] and lastseentyp[][] from a Map record (the inverse of mapRecord()). */
function restoreMap(cs, map, level, lastSeen) {
    const F = cs.FLD, T = keyTables(cs);
    for (let y = 0; y < ROWNO; y++) for (let x = 0; x < COLNO; x++) {
        const i = y * COLNO + x, rm = cs.elem(level, x * ROWNO + y, F.sizeof_rm);
        const col = (name) => map.columns[name]?.[i] ?? COLUMN_DEFAULTS[name] ?? null;
        let flags = col('terrainTransitionResidue') | col('wallMode');
        for (const name in FLAG_BITS) if (col(name)) flags |= FLAG_BITS[name];
        for (const name in FLAG_VALUES) flags |= FLAG_VALUES[name][col(name)] ?? 0;
        // rm.horizontal also holds a fountain's blessedftn and a grave's disturbed bit; rm.candig the arboreal_sdoor bit.
        const horizontal = col('orientation') === 'horizontal' || col('fountainBlessed') || col('graveDisturbed');
        // rm.roomno: a rooms[] index + ROOMOFFSET, SHARED (1), SHARED_PLUS (2) or NO_ROOM (0).
        const roomId = col('room');
        const roomno = roomId ? Number(roomId.split(':')[1]) + 3
            : ({ 'diagonal neighbors': 1, 'all neighbors': 2 })[col('roomMembershipSearch')] ?? 0;
        cs.setI32(rm, 0, glyphNumber(cs, map.memory.rememberedGlyph?.[i] ?? COLUMN_DEFAULTS.rememberedGlyph));
        cs.setI8(rm, F.rm_typ, T.terrain.get(col('terrain')));
        cs.setI8(rm, F.rm_seenv, col('seenDirections'));
        cs.setI8(rm, F.rm_flags, flags | horizontal << 5 | col('lit') << 6 | col('wasLit') << 7);
        cs.setI8(rm, F.rm_roomno, roomno | col('roomEdge') << 6 | (col('digDownAllowed') || col('arborealSecretDoor')) << 7);
        cs.setI8(lastSeen, x * ROWNO + y, T.terrain.get(map.memory.lastSeenTerrain?.[i] ?? 'stone'));
    }
}

/** track.c's utcnt, utpnt and utrack[] from a HeroTrack. */
function restoreTrack(cs, track) {
    const [count, next, ring] = moduleStatics(cs, 'track');
    count.v = track.count;
    next.v = track.nextIndex;
    track.slots.forEach(([x, y], i) => setCoord(cs, cs.elem(ring, i, cs.FLD.sizeof_coord), x, y));
}

/** svb.bbubbles..ge.ebubbles and the svx/svy bounds from a WaterLevelState (null: none). */
function restoreWater(cs, water) {
    const { decl: { svb, ge, svx, svy }, FLD: F } = cs;
    let prev = null;
    for (const id of water?.order ?? []) {
        const b = water.bubbles[id], p = cs.cptr.alloc(F.bubble_cons + 8); // struct bubble
        setCoord(cs, p, ...b.origin);
        cs.setI8(p, F.bubble_dx, b.velocity.dx);
        cs.setI8(p, F.bubble_dy, b.velocity.dy);
        [b.width, b.height, ...b.rows].forEach((v, j) => cs.setI8(p, F.bubble_bm + j, v)); // bm[0], bm[1], rows
        cs.setPtr(p, F.bubble_prev, prev);
        if (prev) cs.setPtr(prev, F.bubble_next, p); else cs.setPtr(svb, F.instance_globals_saved_b_bbubbles, p);
        prev = p;
    }
    cs.setPtr(ge, F.instance_globals_e_ebubbles, prev);
    if (!water) return;
    // The record's bounds are gbxmin..gbymax: xmin+1..xmax-1 and ymin+1..ymax-1.
    cs.setI32(svx, 0, water.bounds.lowX - 1);
    cs.setI32(svx, F.instance_globals_saved_x_xmax, water.bounds.highX + 1);
    cs.setI32(svy, 0, water.bounds.lowY - 1);
    cs.setI32(svy, F.instance_globals_saved_y_ymax, water.bounds.highY + 1);
}

/** Maps from record keys back to C numbers, built once per CState. */
const tablesByState = new WeakMap();
function keyTables(cs) {
    const K = cs.NHC;
    const index = (n, key) => new Map(Array.from({ length: n }, (_, i) => [key(i), i]));
    if (!tablesByState.has(cs)) tablesByState.set(cs, {
        terrain: index(K.MAX_TYPE, (typ) => cs.cstr(cs.c.cmd.levltyp_to_name(typ))),
        symbol: index(MAP_SYMBOLS.length, (s) => MAP_SYMBOLS[s]),
        monster: index(K.NUMMONS, (pm) => monsterKey(cs, pm)),
        trap: index(K.TRAPPED_CHEST + 1, (t) => t && trapKey(cs, t)),
        // Object glyph details by kind and key: "object:dagger", "object class:weapon", ...
        object: index(K.NUM_OBJECTS, (otyp) => detailKey(objectGlyph(cs, otyp))),
    });
    return tablesByState.get(cs);
}
const detailKey = (d) => `${d.kind}:${d.object ?? d.appearance ?? d.objectClass}`;

/** The C glyph number of a RememberedGlyph record (the inverse of rememberedGlyph()). */
export function glyphNumber(cs, g) {
    const K = cs.NHC, N = K.NUMMONS, T = keyTables(cs);
    const female = (r) => (r.gender === 'female' ? N : 0);
    switch (g.kind) {
        case 'nothing': return K.GLYPH_NOTHING_OFF;
        case 'invisible monster': return K.GLYPH_INVIS_OFF;
        case 'warning': return K.GLYPH_WARNING_OFF + g.level;
        case 'trap': return K.GLYPH_CMAP_B_OFF + K.S_arrow_trap - K.S_grave + T.trap.get(g.trap) - 1;
        case 'monster': {
            const base = { normal: K.GLYPH_MON_OFF, pet: K.GLYPH_PET_OFF, detected: K.GLYPH_DETECT_OFF, ridden: K.GLYPH_RIDDEN_OFF };
            return base[g.presentation] + T.monster.get(g.species) + female(g);
        }
        case 'object': {
            // Index into the objects / bodies / male statues / female statues layout.
            const d = g.detail, pm = T.monster.get(d.species);
            const i = d.kind === 'corpse' ? K.NUM_OBJECTS + pm
                : d.kind === 'statue' ? K.NUM_OBJECTS + N + pm + female(d) : T.object.get(detailKey(d));
            if (g.pileTop) return K.GLYPH_PILETOP_OFF + i;
            return i < K.NUM_OBJECTS ? K.GLYPH_OBJ_OFF + i
                : i < K.NUM_OBJECTS + N ? K.GLYPH_BODY_OFF + i - K.NUM_OBJECTS : K.GLYPH_STATUE_OFF + i - K.NUM_OBJECTS - N;
        }
        case 'terrain': {
            const s = T.symbol.get(g.symbol);
            if (s === K.S_stone) return K.GLYPH_CMAP_OFF;
            if (s <= K.S_trwall) {
                return K.GLYPH_CMAP_MAIN_OFF + (K.S_trwall - K.S_vwall + 1) * Math.max(0, WALL_SETS.indexOf(g.wallSet)) + s - K.S_vwall;
            }
            if (s === K.S_altar) {
                const a = GLYPH_ALTARS.indexOf(g.altarAlignment);
                return K.GLYPH_ALTAR_OFF + (a < 0 ? K.altar_other : a);
            }
            return s < K.S_altar ? K.GLYPH_CMAP_A_OFF + s - K.S_ndoor : K.GLYPH_CMAP_B_OFF + s - K.S_grave;
        }
    }
    return K.GLYPH_UNEXPLORED_OFF;
}

// ---- inactive levels (export.mjs) ---------------------------------------------------

/** Ledger numbers of the generated levels other than the hero's that have a level file (level_info LFILE_EXISTS). */
export function savedLedgers(ctx) {
    const { cs } = ctx, info = cs.at(cs.decl.svl, cs.FLD.instance_globals_saved_l_level_info);
    const here = currentLedger(ctx), last = cs.run(cs.c.dungeon.maxledgerno());
    return Array.from({ length: last }, (_, i) => i + 1).filter((l) => l !== here && cs.u8(info, l) & 4);
}

/**
 * Run `build` with the inactive level `ledger` read from its level file into
 * the live level structures by getlev(), as goto_level() does, then put the
 * game back exactly as it was: every decl.js global struct and box, and the
 * track.c and worm.c statics, are snapshotted first and copied back after.
 *
 * - Timers and light sources are one global list each; only the entries that
 *   are not the current level's (`local.timers` / `local.lights`, flags in
 *   list order) stay listed while the other level is in, as savelev() would
 *   leave them, and the lists are relinked as they were afterwards.
 * - getlev() runs twice. The first read only learns the level's saved
 *   timestamp (svo.omoves); the second runs with svm.moves set to it and
 *   program_state.restoring = REST_LEVELS, so no time passes for the level
 *   (no monster catch-up, no region ageing, pet times not shifted) and its
 *   lastActiveMove reads as that timestamp. Neither draws a random number
 *   (except mv_bubble()'s rn2(6) on an inactive Plane of Air).
 */
export function withLevelLoaded(ctx, ledger, local, build) {
    const { cs } = ctx, { decl: d, FLD: F } = cs;
    const saved = [...new Set([...Object.values(d), ...moduleStatics(cs, 'track'), ...moduleStatics(cs, 'worm')])]
        .flatMap((v) => (v?.isBox ? [[v, v.v]] : v?.buf instanceof Uint8Array ? [[v, v.buf.slice()]] : []));
    const chain = (g, off) => [cs.at(g, off), [...cs.chain(cs.ptr(g, off), 0)]];
    const lists = [[...chain(d.gt, F.instance_globals_t_timer_base), local.timers],
        [...chain(d.gl, F.instance_globals_l_light_base), local.lights]];
    const relink = (head, nodes) => {
        nodes.forEach((n, i) => cs.setPtr(n, 0, nodes[i + 1] ?? null)); // next, the first field of both
        cs.setPtr(head, 0, nodes[0] ?? null);
    };
    const putBack = () => {
        for (const [v, value] of saved) if (v.isBox) v.v = value; else v.buf.set(value);
        for (const [head, nodes] of lists) relink(head, nodes);
    };
    const load = (moves) => {
        for (const [head, nodes, isLocal] of lists) relink(head, nodes.filter((_, i) => !isLocal[i]));
        // getlev() prepends to these chains and replaces the rest.
        cs.setPtr(cs.at(d.svl, F.instance_globals_saved_l_level), F.dlevel_t_damagelist, null);
        cs.setPtr(d.sve, 0, null); // exclusion_zones
        cs.setPtr(d.svb, F.instance_globals_saved_b_bbubbles, null);
        cs.setPtr(d.ge, F.instance_globals_e_ebubbles, null);
        setHeroLevel(cs, ledger);
        cs.setI32(d.program_state, F.sinfo_restoring, cs.NHC.REST_LEVELS);
        if (moves !== undefined) cs.setI64(d.svm, F.instance_globals_saved_m_moves, moves);
        const nhfp = cs.run(cs.c.files.open_levelfile(ledger, cs.cptr.alloc(256)));
        if (!nhfp) throw new Error(`level export: cannot open level file ${ledger}`);
        cs.run(cs.c.restore.getlev(nhfp, 0, ledger));
        cs.run(cs.c.files.close_nhfile(nhfp));
        // restore_light_sources() prepends each saved light, reversing the level's saved order: turn it back.
        const [head, , isLocal] = lists[1], listed = [...cs.chain(cs.ptr(head, 0), 0)];
        const fresh = listed.length - isLocal.filter((l) => !l).length;
        relink(head, [...listed.slice(0, fresh).reverse(), ...listed.slice(fresh)]);
    };
    try {
        load();
        const timestamp = cs.i64(d.svo, F.instance_globals_saved_o_omoves);
        putBack();
        load(timestamp);
        return build();
    } finally {
        putBack();
        // Placing the other level's boulders etc. marked vision.c's blocking tables (block_point()),
        // which live outside decl.js: recompute each square from the current level, then put back
        // the decl.js globals that recomputing touches (vision_full_recalc).
        for (let x = 1; x < COLNO; x++) for (let y = 0; y < ROWNO; y++) cs.run(cs.c.vision.recalc_block_point(x, y));
        putBack();
    }
}
