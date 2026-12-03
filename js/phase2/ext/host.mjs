// host.mjs — the extension host of one running engine
// (phase2/extensions/API.md; the C side is include/extmod.h).
//
// The patched C calls three globals, which a host binds on globalThis:
//   ext_hook(ev, a, b, p, s)  an event that may run module code; a generator,
//                             so module code can print, prompt and wait
//   ext_ask(q, a, b, p)       a synchronous query; never runs module code
//   ext_text(q, a, s)         a string for C to show, or null
// (js/boot/harness-y.mjs binds inert defaults, used when no module is configured.)
//
// Where it fits: session.mjs _attach() makes one host per engine (launch,
// import, and the fresh engine of undo's replay fallback). The host then
// answers C's calls for the whole game: the selector (selector.mjs), loading
// at newgame() (load), the replaced branch (dungeonReady, build), the
// section 3 event hooks (event, dispatch), and drawing (mapGlyph).
//
// Undo: an undo restored from an undo point puts the host's own state back
// with snapshot()/restore() (js/phase2/snapshot.mjs). A replay instead gets a
// fresh host; everything a host knows comes from the config and the keys
// played, so replaying the keys rebuilds the same host state, module state
// included. The imported module code is shared (loader.mjs importModule),
// never its state.

import { importModule, checkDefinition, refuse } from './loader.mjs';
import * as Y from '../../yield-rt.js';
import { awaitPromise, runModule } from './bridge.mjs';
import { runSelector } from './selector.mjs';
import { replacedDungeonLua } from './dungeon.mjs';
import { buildTypes, COLORS } from './content.mjs';
import { builderApi } from './des.mjs';
import { worldOf, runtimeOps, landTransfer } from './ops.mjs';

// attack_monster kinds (API.md): buzz() rays by abs(type) % 10, and the bhitm()
// beams whose object names differ from their kind
const RAYS = ['magic-missile', 'fire', 'cold', 'sleep', 'death', 'lightning', 'poison-gas', 'acid'];
const BEAMS = { 'force bolt': 'striking', 'slow monster': 'slow', 'speed monster': 'speed', 'undead turning': 'turn-undead',
    'turn undead': 'turn-undead', 'make invisible': 'invisibility', 'wizard lock': 'locking', knock: 'opening',
    'extra healing': 'healing', 'full healing': 'healing' };

/**
 * Events a module may listen to, and how a listener's answer ends the loop
 * (API.md §3; dispatch() applies it): 'false' first false stops (cmd_before
 * also at "handled"), 'true' first true (or "used_up") stops, 'string' first
 * non-empty string stops, 'all' every listener runs and answers are ignored.
 */
const EVENTS = {
    cmd_before: 'false', hero_step: 'false', hero_kick: 'false', hero_climb: 'false', pick_lock: 'false',
    monster_action: 'false', monster_attack_hero: 'false', attack_monster: 'false', hero_attack_monster: 'false',
    monster_lifesave: 'true', chat: 'true', object_used: 'true',
    door_message: 'string',
    hero_bump: 'all', pickup: 'all', monster_killed: 'all', level_leave: 'all', level_travel: 'all', end_turn: 'all',
};

/** The host side of the extension API for one engine (see the header). */
export class ExtensionHost {
    /**
     * @param {object} graph  the engine's module graph (js/boot/harness.mjs graphView + setBootFile)
     * @param {{modules: object[], enabled: boolean[]}} listing  loader.mjs listModules()
     */
    constructor(graph, listing) {
        this.graph = graph;
        graph.extHost = this; // Livesnap names module types through it (livesnap/c-state.mjs)
        this.modules = listing.modules;
        this.enabled = [...listing.enabled]; // the selection; the selector may change it
        this.loaded = [];                    // enabled modules, once imported: {listing, ns, state, definition}
        this.branch = null;                  // the loaded definition that replaces Sokoban, if any
        this.listeners = Object.fromEntries(Object.keys(EVENTS).map((e) => [e, []]));
        this.types = { objects: new Map(), monsters: new Map(), artifacts: new Map(), likeOtyp: [], likePm: [], byIndex: new Map() }; // content.mjs
        this.transfer = null;                // a pending api.transfer: {at, level}, landed by EXT_LANDING (ops.mjs)
        this.doorLine = null;                // door_message: the next door line's {x, y, action, command}; then its rewording
        this.skipAfter = null;               // monster_action: the monster whose "before" replaced its turn
        this.descriptions = new Map();       // ledger -> Map "x,y" -> map description (des.mjs)
        this.cmods = null;                   // the transpiled modules the host calls, once loaded
        this.world = null;                   // ops.mjs worldOf(): views of the C state
        this.reflections = reflectionOverlays(this);
        this.framePaint = null;              // permute.mjs: landmarks of the slide frame being drawn
        const g = globalThis;
        g.ext_hook = this.hook.bind(this);
        g.ext_ask = this.ask.bind(this);
        g.ext_text = this.text.bind(this);
    }

    /**
     * What the host knows that C does not, at an undo point (js/phase2/snapshot.mjs);
     * restore() puts it back. Module state is JSON text, so a copy of the map is a copy.
     */
    snapshot() {
        return {
            states: this.loaded.map((m) => new Map(m.state)),
            descriptions: this.shareDescriptions(),
            transfer: this.transfer, doorLine: this.doorLine, skipAfter: this.skipAfter, travelFrom: this.travelFrom,
            framePaint: this.framePaint && new Map(this.framePaint), reflections: this.reflections.save(),
        };
    }

    /** Put back what snapshot() saved (undo restoring an undo point). */
    restore(s) {
        this.loaded.forEach((m, i) => { m.state = new Map(s.states[i]); });
        this.descriptions = new Map(s.descriptions);
        ({ transfer: this.transfer, doorLine: this.doorLine, skipAfter: this.skipAfter, travelFrom: this.travelFrom } = s);
        this.framePaint = s.framePaint && new Map(s.framePaint);
        this.reflections.load(s.reflections);
    }

    /** The transpiled modules the host calls into, loaded once. */
    *c() {
        if (!this.cmods) {
            const names = ['termcap', 'wintty', 'windows', 'nhprop', 'display', 'nhmacro', 'objects', 'monst', 'decl',
                'mondata', 'lapi', 'lauxlib', 'dungeon', 'rnd', 'teleport', 'dothrow', 'mkobj', 'cmd', 'pline', 'attrib',
                'stairs', 'trap', 'vision', 'mkmaze', 'steed', 'artifact', 'invent', 'do_name', 'shk', 'makemon', 'dog',
                'mon', 'steal', 'monmove', 'do', 'nhmacrofn', 'dig', 'hack', 'objnam'];
            const mods = yield* awaitPromise(Promise.all(names.map((n) => this.graph.load(`${n}.js`))));
            this.cmods = Object.fromEntries(names.map((n, i) => [n, mods[i]]));
            this.cmods.NHM = this.cmods.nhmacro;
            this.world = worldOf(this);
        }
        return this.cmods;
    }

    /** ext_hook: C reached an extension event. Returns 0 for "NetHack goes on natively". */
    *hook(ev, a, b, p, s) {
        const { NHC } = this.graph;
        switch (ev) {
        case NHC.EXT_SELECTOR: return yield* runSelector(this);
        case NHC.EXT_LOAD: yield* this.load(); return 0;
        case NHC.EXT_DUNGEON_READY: this.dungeonReady(); return 0;
        case NHC.EXT_BUILD: return yield* this.build(p, this.graph.cptr.cstr(s));
        }
        return yield* this.event(ev, a, b, p, s);
    }

    /**
     * The section 3 events: build the payload, run the listeners (dispatch),
     * and turn the deciding answer into the code C expects (extmod.h).
     */
    *event(ev, a, b, p, s) {
        const { NHC, cptr, FLD } = this.graph, w = this.world;
        if (!w) return 0;
        const step = () => { const [x, y] = w.heroAt(); return { from: { x, y }, to: { x: a, y: b }, level: w.heroView().level }; };
        switch (ev) {
        case NHC.EXT_CMD_BEFORE: {
            const r = yield* this.dispatch('cmd_before', cptr.cstr(s));
            return r === false ? 1 : r === 'handled' ? 2 : 0;
        }
        case NHC.EXT_HERO_STEP: {
            if (!this.listeners.hero_step.length) return 0;
            const move = step();
            if ((yield* this.dispatch('hero_step', move)) === false) return 1;
            const [x, y] = w.heroAt();
            return x !== move.from.x || y !== move.from.y ? 2 : 0;
        }
        case NHC.EXT_HERO_BUMP: yield* this.dispatch('hero_bump', step()); return 0;
        case NHC.EXT_HERO_KICK: return (yield* this.dispatch('hero_kick', step())) === false ? 1 : 0;
        case NHC.EXT_END_TURN:
            if (!this.listeners.end_turn.length) return 0;
            yield* this.dispatch('end_turn', { timeSpent: a !== 0 });
            yield* this.cmods.display.flush_screen(1); // C has no such flush, having no listeners
            return 0;
        case NHC.EXT_LEVEL_LEAVE:
            // the level the hero leaves: level_travel's `from` (u.uz0 is already the new one there)
            this.travelFrom = { dnum: cptr.ldI16o(w.d.u, FLD.you_uz), dlevel: cptr.ldI16o(w.d.u, FLD.you_uz + FLD.d_level_dlevel) };
            yield* this.dispatch('level_leave', undefined);
            this.reflections.clear(); // transient overlays end with the level
            return 0;
        case NHC.EXT_LEVEL_TRAVEL: {
            const u = w.d.u, at = (off) => ({ dnum: cptr.ldI16o(u, off), dlevel: cptr.ldI16o(u, off + FLD.d_level_dlevel) });
            const [x, y] = w.heroAt();
            yield* this.dispatch('level_travel', { from: this.travelFrom ?? at(FLD.you_uz0), to: { ...at(FLD.you_uz), x, y }, new_level: a !== 0 });
            return 0;
        }
        case NHC.EXT_LIFESAVE: return (yield* this.dispatch('monster_lifesave', w.monView(p))) === true ? 1 : 0;
        case NHC.EXT_CHAT: return (yield* this.dispatch('chat', w.monView(p))) === true ? 1 : 0;
        case NHC.EXT_HERO_ATTACK: { // a = 1: attack_monster only; b: the beam's otyp or the ray's kind
            const owned = cptr.ldI32o(cptr.ldPtro(p, FLD.monst_data), FLD.permonst_pmidx) >= NHC.NUMMONS;
            if (a && !owned) return 0;
            let kind = cptr.cstr(s);
            if (kind === 'ray') kind = RAYS[b];
            else if (kind === 'bhitm') kind = w.otypName(b), kind = BEAMS[kind] ?? kind.replaceAll(' ', '-');
            if (kind !== 'melee' && kind !== 'projectile') kind = `magic:${kind}`;
            const target = { ...w.monView(p), kind };
            if (owned && (yield* this.dispatch('attack_monster', target)) === false) return 1;
            return !a && (yield* this.dispatch('hero_attack_monster', target)) === false ? 1 : 0;
        }
        case NHC.EXT_OBJECT_USED: {
            const how = cptr.cstr(s);
            const r = yield* this.dispatch('object_used', { ...w.objView(p), how }, how === 'loot' || how === 'broken');
            return r === true ? 1 : r === 'used_up' ? 2 : 0;
        }
        case NHC.EXT_HERO_CLIMB: {
            const [x, y] = w.heroAt();
            return (yield* this.dispatch('hero_climb', { at: { x, y }, level: w.heroView().level })) === false ? 1 : 0;
        }
        case NHC.EXT_LANDING: yield* landTransfer(this); return 0;
        case NHC.EXT_PICK_LOCK: {
            const tool = s ? w.objView(s) : null; // s carries the tool's obj pointer (lock.c ext_pick_lock)
            const event = p ? { tool, target: 'box', x: a, y: b, object: w.objView(p) } : { tool, target: 'door', x: a, y: b };
            return (yield* this.dispatch('pick_lock', event)) === false ? 1 : 0;
        }
        case NHC.EXT_PICKUP: yield* this.dispatch('pickup', { ...w.objView(p), quantity: a }); return 0;
        case NHC.EXT_MON_ACTION: {
            if (!this.listeners.monster_action.length) return 0;
            if (a === 1 && this.skipAfter && cptr.eq(this.skipAfter, p)) return 0; // its "before" took the turn: no "after"
            const r = yield* this.dispatch('monster_action', { ...w.monView(p), phase: a ? 'after' : 'before' });
            this.skipAfter = !a && r === false ? p : null;
            return !a && r === false ? 1 : 0;
        }
        case NHC.EXT_MON_ATTACK_HERO:
            return (yield* this.dispatch('monster_attack_hero', { ...w.monView(p), slot: a })) === false ? 1 : 0;
        case NHC.EXT_MON_KILLED: yield* this.dispatch('monster_killed', { ...w.monView(p), how: cptr.cstr(s) }); return 0;
        case NHC.EXT_DOOR_MESSAGE: {
            const ctx = this.doorLine;
            this.doorLine = null; // one line per door context
            const r = yield* this.dispatch('door_message', { x: ctx.x, y: ctx.y, level: w.heroView().level,
                action: ctx.action, command: ctx.command, message: cptr.cstr(s) });
            if (r === undefined) return 0;
            this.doorLine = { text: r };
            return 1;
        }
        }
        return 0;
    }

    /**
     * Run an event's listeners: enabled modules in config order, each in
     * registration order, each with its own copy of the payload, until the
     * event's stop rule (EVENTS) is met. Returns the deciding answer.
     */
    *dispatch(event, payload, observe = false) {
        const rule = observe ? 'all' : EVENTS[event];
        for (const { mod, callback } of this.listeners[event]) {
            let r;
            try {
                r = yield* runModule(() => callback(structuredClone(payload)));
            } catch (e) {
                if (e?.__bootExit !== undefined) throw e;
                console.error(`extension module '${mod.listing.id}': ${event} listener failed:`, e);
                continue;
            }
            if (rule === 'false' && (r === false || (event === 'cmd_before' && r === 'handled'))) return r;
            if (rule === 'true' && (r === true || r === 'used_up')) return r;
            if (rule === 'string' && typeof r === 'string' && r) return r;
        }
        return undefined;
    }

    /** ext_ask: a synchronous answer for C; 0 means "native". */
    ask(q, a, b, p) {
        const { NHC } = this.graph, t = this.types;
        switch (q) {
        case NHC.EXT_NOBJ: return t.objects.size;
        case NHC.EXT_NMONS: return t.monsters.size;
        case NHC.EXT_LIKE_OTYP: return t.likeOtyp[a - NHC.NUM_OBJECTS] ?? a;
        case NHC.EXT_LIKE_PM: return t.likePm[a - NHC.NUMMONS] ?? a;
        case NHC.EXT_MAP_GLYPH: return this.mapGlyph(a, b, p);
        case NHC.EXT_FLUSH: return this.reflections.nextStale(a);
        case NHC.EXT_NARTI: return t.artifacts.size;
        case NHC.EXT_FLOAT_AT: return this.floatAt(a, b) ? 1 : 0;
        case NHC.EXT_NO_HOLD: return t.byIndex.get(`objects:${a}`)?.spec.holds === false ? 1 : 0;
        case NHC.EXT_NOVEL: return t.byIndex.get(`objects:${a}`)?.like === NHC.SPE_NOVEL ? 1 : 0;
        case NHC.EXT_INVOKABLE: return t.byIndex.get(`objects:${a}`)?.spec.invokable === true ? 1 : 0;
        case NHC.EXT_ARTI_KNOWN: return t.byIndex.get(`artifacts:${a}`)?.spec.identified === true ? 1 : 0;
        case NHC.EXT_SOLVED: { // API.md "level.completionState": the entry level is the bottom one
            const lvs = this.branch?.levels, lv = lvs?.[lvs.length - a];
            return lv ? (this.branchState(lv.completionState) === true ? 2 : 1) : 0;
        }
        case NHC.EXT_NO_BONES: return this.world?.holdsModuleType() ? 1 : 0; // API.md "no bones"
        case NHC.EXT_DOOR_CTX: { // DOORMSG (extmod.h): set, end, or "is a door line pending?"
            if (p) {
                const [action, command] = this.graph.cptr.cstr(p).split('/');
                this.doorLine = this.listeners.door_message.length ? { x: a, y: b, action, command } : null;
            } else if (a === -1) this.doorLine = null;
            return this.doorLine?.action ? 1 : 0;
        }
        default: return 0;
        }
    }

    /**
     * A level's floatState (API.md "level.floatState"): the integer square
     * api.state.get(floatState) holds on the hero's level supports the hero.
     */
    floatAt(x, y) {
        const level = this.branch && this.world && this.branch.levels.find((lv) => lv.id === this.world.heroView().level);
        const [fx, fy] = (level?.floatState && this.branchState(level.floatState)) || [];
        return Number.isInteger(fx) && Number.isInteger(fy) && fx === x && fy === y && this.world.onMap(fx, fy);
    }

    /** The replacement branch's module state value `key` (parsed), or undefined. */
    branchState(key) {
        const m = this.loaded.find((l) => l.definition === this.branch);
        return m?.state.has(key) ? JSON.parse(m.state.get(key)) : undefined;
    }

    /** ext_text: a string for C, or null. */
    text(q, a, s) {
        const { NHC, cptr } = this.graph;
        if (q === NHC.EXT_VERSION_LINE && this.loaded.length) // API.md "In the game"
            return cptr.lit('Extensions: ' + this.loaded.map((m) => `${m.listing.name} ${m.listing.version}`).join(', '));
        if (q === NHC.EXT_LEVEL_NAME && this.branch) { // API.md "level.displayName"
            const id = cptr.cstr(s);
            const name = this.branch.levels.find((lv) => lv.id === id)?.displayName;
            return name ? cptr.lit(name) : null;
        }
        if (q === NHC.EXT_MAP_TEXT) { // farlook of a described square (API.md "api.des.map_description")
            const d = this.descriptionAt(a >> 8, a & 0xff);
            return d ? cptr.lit(d.text) : null;
        }
        const named = (text) => (typeof text === 'string' ? cptr.lit(text) : null);
        switch (q) {
        case NHC.EXT_FIXED_TEXT: return named(this.types.byIndex.get(`objects:${a}`)?.spec.fixed); // API.md "fixed"
        case NHC.EXT_KILLER: return named(this.types.byIndex.get(`monsters:${a}`)?.spec.killer);   // API.md "killer"
        case NHC.EXT_WATER_NAME: { // API.md "level.waterNames"
            const x = a >> 8, y = a & 0xff, level = this.branch?.levels.find((lv) => lv.id === this.world?.heroView().level);
            return named(level?.waterNames?.find(({ area: r }) => !r || (x >= r[0] && y >= r[1] && x <= r[2] && y <= r[3]))?.name);
        }
        case NHC.EXT_DOOR_TEXT: { const text = this.doorLine?.text; this.doorLine = null; return named(text); }
        case NHC.EXT_RULES_NAME: return named(this.branch?.rulesName); // API.md "definition.rulesName"
        case NHC.EXT_CONDUCT: { // API.md "definition.conducts": "" once broken
            const k = this.branch?.conducts?.[a];
            return k ? cptr.lit(this.branchState(k.state) === true ? '' : k.text) : null;
        }
        case NHC.EXT_NOTICE: { // API.md "export const notices": a title (a < 0), else a text line
            const all = this.loaded.flatMap((m) => m.ns.notices ?? []);
            return named(a < 0 ? all[-a - 1]?.title : all[a >> 12]?.text.replace(/\n$/, '').split('\n')[a & 4095]);
        }
        }
        return null;
    }

    /**
     * EXT_LOAD, at newgame(): the selection is final. Import each enabled
     * module in config order, register its declarations and run its
     * install(api) (API.md "Loading"). Draws no random number.
     */
    *load() {
        for (const [i, listing] of this.modules.entries()) {
            if (!this.enabled[i]) continue;
            const ns = yield* awaitPromise(importModule(listing.record));
            if (typeof ns.install !== 'function') throw refuse(listing.id, 'the entry file must export install(api)');
            const mod = { listing, ns, state: new Map(), definition: null };
            if (ns.definition !== undefined) mod.definition = checkDefinition(listing, ns.definition);
            // API.md "export const notices": printable ASCII, a 1-60 character title, text lines of at most 79
            if (ns.notices !== undefined && !(Array.isArray(ns.notices) && ns.notices.every((n) => /^[ -~]{1,60}$/.test(n?.title)
                && typeof n.text === 'string' && n.text.split('\n').every((l) => /^[ -~]{0,79}$/.test(l)))))
                throw refuse(listing.id, 'notices must be [{ title, text }] of printable ASCII (titles 1-60, lines up to 79 characters)');
            mod.state.set('__host_enabled', 'true'); // the host's own key in every saved entry
            this.loaded.push(mod);
            ns.install(this.api(mod));
        }
        // The types, once every module is installed (API.md "Where types go").
        this.types = buildTypes(this.graph, yield* this.c(), this.loaded);
        // A replacement branch changes the dungeon layout before it is made.
        this.branch = this.loaded.find((m) => m.definition)?.definition ?? null;
        if (this.branch) this.graph.setBootFile('dungeon.lua', replacedDungeonLua(this.branch));
    }

    /**
     * EXT_DUNGEON_READY, after init_dungeons(): the replaced branch is shown
     * by its displayName (API.md "Branch name in game text": ^X, #overview,
     * the death line, ...), and its top level is the one NetHack treats as
     * sokoend_level (dungeon.c finds that only by the name "soko1").
     */
    dungeonReady() {
        if (!this.branch) return;
        const { cptr, FLD, decl: { svd } } = this.graph;
        const topology = FLD.instance_globals_saved_d_dungeon_topology;
        const dnum = this.renameBranch(this.branch.displayName);
        const end = topology + FLD.dgn_topology_d_sokoend_level;
        cptr.stI16o(svd, end, dnum);
        cptr.stI16o(svd, end + FLD.d_level_dlevel, 1); // the top level: base 1
    }

    /**
     * EXT_BUILD from load_lua(file): when `file` is a module level's, run its
     * build(api) on the level's lua_State L (des.mjs) and answer 1, or 2 when
     * the builder fails (NetHack then gives up on the level as on a bad .lua).
     */
    *build(L, file) {
        const level = this.branch?.levels.find((lv) => `${lv.id}.lua` === file);
        if (!level) return 0;
        const mod = this.loaded.find((m) => m.definition === this.branch);
        try {
            yield* runModule(() => level.build(builderApi(this, mod, this.api(mod), L)));
            return 1;
        } catch (e) {
            console.error(`extension module '${mod.listing.id}': level '${level.id}' failed to build:`, e);
            return 2;
        }
    }

    /** Name the replaced branch (svd.dungeons[sokoban_dnum].dname, char[24]); returns its dnum. */
    renameBranch(name) {
        const { cptr, FLD, decl: { svd } } = this.graph;
        const dnum = cptr.ldI16o(svd, FLD.instance_globals_saved_d_dungeon_topology + FLD.dgn_topology_d_sokoban_dnum);
        cptr.writeStr(cptr.add(svd, dnum * FLD.sizeof_dungeon), name.slice(0, 23)); // dname: the first member of both structs
        return dnum;
    }

    /** The map descriptions of one level (by ledger number), to change. */
    levelDescriptions(ledger) {
        let level = this.descriptions.get(ledger);
        // an undo point may share it (shareDescriptions): change a copy
        if (!level || this.shared?.has(level)) this.descriptions.set(ledger, level = new Map(level));
        return level;
    }

    /** The levels' descriptions, shared with an undo point until one is changed. */
    shareDescriptions() {
        this.shared ??= new WeakSet();
        for (const level of this.descriptions.values()) this.shared.add(level);
        return new Map(this.descriptions);
    }

    /** A map description as drawn: the symbol index (or literal character) and color it shows. */
    description({ text, glyph, color }) {
        const { NHC } = this.graph;
        let symidx = -1, char = -1;
        if (typeof glyph === 'string' && /^S_\w+$/.test(glyph) && NHC[glyph] !== undefined) symidx = NHC[glyph]; // SYM_OFF_P is 0
        else if (typeof glyph === 'string' && /^[!-~]$/.test(glyph)) char = glyph.charCodeAt(0);
        else if (glyph !== undefined) throw new TypeError(`api.des.map_description: bad glyph '${glyph}'`);
        if (color !== undefined && !(color in COLORS)) throw new TypeError(`api.des.map_description: bad color '${color}'`);
        return { text, glyph, color, symidx, char, colorIndex: color === undefined ? -1 : COLORS[color] };
    }

    /**
     * The map description drawn at (x, y) for `glyph`: only while the glyph
     * is the square's own background (back_to_glyph, or a dark room over a
     * room) (API.md "api.des.map_description").
     */
    landmarkAt(x, y, glyph) {
        const { NHC } = this.graph, d = this.descriptionAt(x, y);
        if (!d) return null;
        const back = Y.drive(this.cmods.display.back_to_glyph)(x, y);
        const room = (cmap) => cmap - NHC.S_ndoor + NHC.GLYPH_CMAP_A_OFF; // cmap_a_to_glyph
        return glyph === back || (glyph === room(NHC.S_darkroom) && back === room(NHC.S_room)) ? d : null;
    }

    /**
     * A module monster whose type declares a `color` is drawn in it where it
     * stands (its glyph is its `like` type's): not on the hero's square or
     * while hallucinating (API.md "color").
     */
    monsterColor(x, y, info) {
        const { cptr, FLD, NHC } = this.graph, w = this.world;
        const glyph = cptr.ldI32o(info, 0);
        if (!this.types.monsters.size || glyph < NHC.GLYPH_MON_OFF || glyph >= NHC.GLYPH_BODY_OFF || glyph === NHC.GLYPH_INVIS_OFF) return;
        const m = w.c.display.ext_m_at(x, y), [hx, hy] = w.heroAt();
        if (!m || (x === hx && y === hy) || w.test(NHC.EXT_T_HALLU)) return;
        const idx = cptr.ldI32o(cptr.ldPtro(m, FLD.monst_data), FLD.permonst_pmidx);
        const color = [...this.types.monsters.values()].find((t) => t.index === idx)?.spec.color;
        if (color !== undefined) cptr.stI32o(info, FLD.glyph_info_gm + FLD.glyph_map_sym, COLORS[color]);
    }

    /** The map description at (x, y) on the hero's level, if any. */
    descriptionAt(x, y) {
        if (!this.descriptions.size) return null;
        const { cptr, FLD, decl: { u } } = this.graph;
        return this.descriptions.get(this.cmods.dungeon.ledger_no(cptr.add(u, FLD.you_uz)))?.get(`${x},${y}`) ?? null;
    }

    /**
     * EXT_MAP_GLYPH from map_glyphinfo(): draw a map description at (x, y)
     * while the glyph shown is the square's own background (back_to_glyph,
     * or a dark room over a room) (API.md "api.des.map_description").
     */
    mapGlyph(x, y, info) {
        const { cptr, FLD } = this.graph;
        if (this.reflections.paint(x, y, info)) return 1;
        this.monsterColor(x, y, info);
        // A slide frame paints each cell with the landmark of the image cell drawn there (permute.mjs).
        const d = this.framePaint?.has(`${x},${y}`) ? this.framePaint.get(`${x},${y}`) : this.landmarkAt(x, y, cptr.ldI32o(info, 0));
        if (!d) return 0;
        const sym = FLD.glyph_info_gm + FLD.glyph_map_sym;           // struct classic_representation { color, symidx }
        if (d.symidx >= 0) cptr.stI32o(info, sym + FLD.classic_representation_symidx, d.symidx);
        if (d.colorIndex >= 0) cptr.stI32o(info, sym, d.colorIndex);
        const ch = d.symidx >= 0 ? cptr.ld1uo(this.cmods.decl.gs, FLD.instance_globals_s_showsyms + d.symidx) : d.char;
        if (ch >= 0) cptr.stI32o(info, FLD.glyph_info_ttychar, ch);
        return 1;
    }

    /** The `api` object one module's install(api) receives. */
    api(mod) {
        const host = this;
        return {
            ...runtimeOps(host, mod),
            rn2: (n) => host.cmods.rnd.rn2(n),
            on(event, callback) {
                if (!(event in EVENTS) || typeof callback !== 'function') throw new TypeError(`api.on: no event '${event}'`);
                host.listeners[event].push({ mod, callback });
            },
            state: {
                // Stored as JSON text: every get is a fresh deep clone (API.md §1 "Persistent State").
                get: (key) => (mod.state.has(key) ? JSON.parse(mod.state.get(key)) : undefined),
                set: (key, value) => { mod.state.set(String(key), savableJson(value)); },
            },
        };
    }
}

/**
 * The JSON text api.state.set stores for `value` (API.md §1): undefined is
 * null; no JSON clone throws (TypeError: cycle, BigInt; SyntaxError: a bare
 * function or symbol); so does what a save cannot hold (TypeError).
 */
function savableJson(value) {
    if (value === undefined) return 'null';
    const text = JSON.stringify(value);
    const check = (v, depth) => {
        if (depth > 252) throw new TypeError('api.state.set: nested deeper than a save allows');
        if (typeof v === 'string' && v.length > 1048576 && [...v].length > 1048576)
            throw new TypeError('api.state.set: a string longer than 1048576 code points');
        if (!v || typeof v !== 'object') return;
        for (const [k, x] of Object.entries(v)) {
            if (k === '__proto__' || (k === 'constructor' && x && typeof x === 'object' && Object.hasOwn(x, 'prototype')))
                throw new TypeError(`api.state.set: a save cannot hold a member named '${k}'`);
            check(k, depth);
            check(x, depth + 1);
        }
    };
    check(JSON.parse(text), 1);
    return text;
}

/**
 * api.map.reflect / unreflect overlays (API.md "reflect"): transient, per
 * level, never in map memory. Whenever a target square is drawn
 * (map_glyphinfo, EXT_MAP_GLYPH) it shows what stands at its source: the
 * hero, else a monster (seen or not), else the top floor object.
 */
function reflectionOverlays(host) {
    const targets = new Map(); // "x,y" -> [sx, sy]
    const painted = new Map(); // "x,y" -> the glyph last drawn there (null: none)
    let stale = [];            // targets left to redraw in this flush (nextStale)
    let painting = false;
    /** What the source shows: the hero, else a monster (seen or not), else the top floor object; or null. */
    const sourceGlyph = ([sx, sy]) => {
        const w = host.world, { cptr, FLD, NHC } = w, [hx, hy] = w.heroAt();
        const m = w.c.display.ext_m_at(sx, sy), o = w.objectsAt(sx, sy);
        if (hx === sx && hy === sy) return w.c.display.glyph_at(hx, hy);
        if (m) return w.c.display.glyph_pm(cptr.ldI32o(cptr.ldPtro(m, FLD.monst_data), FLD.permonst_pmidx))
            + (cptr.ldBits(cptr.add(m, FLD.monst_female), 0, 1, 0) ? NHC.GLYPH_MON_FEM_OFF : NHC.GLYPH_MON_MALE_OFF);
        return o ? NHC.GLYPH_OBJ_OFF + w.c.display.glyph_otyp(cptr.ldI16o(o, FLD.obj_otyp)) : null;
    };
    return {
        clear: () => { targets.clear(); painted.clear(); },
        save: () => [new Map(targets), new Map(painted)],
        load([t, p]) { targets.clear(); painted.clear(); t.forEach((v, k) => targets.set(k, v)); p.forEach((v, k) => painted.set(k, v)); },
        /**
         * flush_screen() redraws (newsym) each target whose source no longer
         * shows what was painted: the gbuf keeps the glyphinfo drawn at
         * show_glyph() time, so a flush alone would print the stale one.
         * a = 0 starts the round; returns x * 256 + y, or 0 when done.
         */
        nextStale(a) {
            if (!a) stale = [...targets].filter(([key, src]) => painted.get(key) !== sourceGlyph(src)).map(([key]) => key);
            const [x, y] = stale.shift()?.split(',').map(Number) ?? [];
            return x === undefined ? 0 : x * 256 + y;
        },
        /** Draw the target's overlay into glyph_info `info`; whether it has one. */
        paint(x, y, info) {
            const key = `${x},${y}`, src = targets.get(key);
            if (!src || painting) return false;
            const glyph = sourceGlyph(src);
            painted.set(key, glyph);
            if (glyph === null) return false;
            painting = true;
            try { host.world.c.display.map_glyphinfo(x, y, glyph, 0, info); } finally { painting = false; }
            return true;
        },
        *reflect(sx, sy, tx, ty) {
            const w = host.world;
            w.need(sx, sy, 'api.map.reflect'); w.need(tx, ty, 'api.map.reflect');
            targets.set(`${tx},${ty}`, [sx, sy]);
            yield* host.cmods.display.newsym_force(tx, ty); // painted at once
            const [hx, hy] = w.heroAt();
            return (hx === sx && hy === sy) || !!w.c.display.ext_m_at(sx, sy) || !!w.objectsAt(sx, sy);
        },
        *unreflect(tx, ty) {
            host.world.need(tx, ty, 'api.map.unreflect');
            targets.delete(`${tx},${ty}`);
            yield* host.cmods.display.newsym_force(tx, ty);
            return true;
        },
    };
}
