// host.mjs — the extension host of one running engine
// (phase2/extensions/API.md; the C side is include/extmod.h).
//
// The patched C calls three globals, which a host binds on globalThis:
//   ext_hook(ev, a, b, p, s)  an event that may run module code; a generator,
//                             so module code can print, prompt and wait
//   ext_ask(q, a, b, p)       a synchronous query; never runs module code
//   ext_text(q, a)            a string for C to show, or null
// (js/boot/harness.mjs binds inert defaults, used when no module is configured.)
//
// Each engine gets a fresh host: launch, every undo replay and every import.
// Everything a host knows comes from the config and the keys played, so
// replaying the keys rebuilds the same host state, module state included.
// The imported module code is shared (loader.mjs importModule), never its state.

import { importModule, checkDefinition, refuse } from './loader.mjs';
import { awaitPromise } from './bridge.mjs';
import { runSelector } from './selector.mjs';
import { replacedDungeonLua } from './dungeon.mjs';

/** Events a module may listen to, and how a listener's answer ends the loop (API.md §3). */
const EVENTS = {
    cmd_before: 'false', hero_step: 'false', hero_kick: 'false', hero_climb: 'false', pick_lock: 'false',
    monster_action: 'false', monster_attack_hero: 'false', attack_monster: 'false', hero_attack_monster: 'false',
    monster_lifesave: 'true', chat: 'true', object_used: 'true',
    door_message: 'string',
    hero_bump: 'all', pickup: 'all', monster_killed: 'all', level_leave: 'all', level_travel: 'all', end_turn: 'all',
};

export class ExtensionHost {
    /**
     * @param {object} graph  the engine's module graph (js/boot/harness.mjs graphView + setBootFile)
     * @param {{modules: object[], enabled: boolean[]}} listing  loader.mjs listModules()
     */
    constructor(graph, listing) {
        this.graph = graph;
        this.modules = listing.modules;
        this.enabled = [...listing.enabled]; // the selection; the selector may change it
        this.loaded = [];                    // enabled modules, once imported: {listing, ns, state, definition}
        this.branch = null;                  // the loaded definition that replaces Sokoban, if any
        this.listeners = Object.fromEntries(Object.keys(EVENTS).map((e) => [e, []]));
        this._c = null;
        const g = globalThis;
        g.ext_hook = this.hook.bind(this);
        g.ext_ask = () => 0;
        g.ext_text = this.text.bind(this);
    }

    /** The transpiled modules the host calls into, loaded once. */
    *c() {
        if (!this._c) {
            const names = ['termcap', 'wintty', 'windows', 'nhprop', 'display', 'nhmacro'];
            const mods = yield* awaitPromise(Promise.all(names.map((n) => this.graph.load(`${n}.js`))));
            this._c = Object.fromEntries(names.map((n, i) => [n, mods[i]]));
            this._c.NHM = this._c.nhmacro;
        }
        return this._c;
    }

    /** ext_hook: C reached an extension event. Returns 0 for "NetHack goes on natively". */
    *hook(ev, a, b, p, s) {
        const { NHC } = this.graph;
        switch (ev) {
        case NHC.EXT_SELECTOR: return yield* runSelector(this);
        case NHC.EXT_LOAD: yield* this.load(); return 0;
        case NHC.EXT_DUNGEON_READY: this.dungeonReady(); return 0;
        default: return 0; // EXT_BUILD: module level builders come with des.* (plan P2)
        }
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
            mod.state.set('__host_enabled', 'true'); // the host's own key in every saved entry
            this.loaded.push(mod);
            ns.install(this.api(mod));
        }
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
        const dnum = cptr.ldI16o(svd, topology + FLD.dgn_topology_d_sokoban_dnum);
        // svd.dungeons[dnum].dname: char[24], the first member of both structs
        cptr.writeStr(cptr.add(svd, dnum * FLD.sizeof_dungeon), this.branch.displayName.slice(0, 23));
        const end = topology + FLD.dgn_topology_d_sokoend_level;
        cptr.stI16o(svd, end, dnum);
        cptr.stI16o(svd, end + FLD.d_level_dlevel, 1); // the top level: base 1
    }

    /** The `api` object one module's install(api) receives. */
    api(mod) {
        const host = this;
        return {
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
