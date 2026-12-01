// des.mjs — level builders: `api.des.*` and `api.selection.area`
// (phase2/extensions/API.md §4 "Level Construction", §2 "The first visit to
// a level").
//
// A module level's build(api) runs where its .lua script would: load_lua()
// calls ext_hook(EXT_BUILD) with the level's lua_State, which nhl_init() has
// already made (nhlib.lua's two shuffle draws included) and which holds the
// `des` and `selection` tables of C bindings. Each api.des.X(spec) does what
// the Lua line `des.X(spec)` does: it pushes the spec as a Lua table and calls
// the same registered C function (lspo_X in sp_lev.c) through lua_pcall, so
// arguments, coordinates and random numbers are NetHack's own. Module type
// ids ("quendor:stone_guardian") are passed by their type's name, which the
// C name searches find among the module rows (content.mjs).

import * as Y from '../../yield-rt.js';
import { cjob, runModule } from './bridge.mjs';

const LUA_REGISTRYINDEX = -(0x3fffffff + 1000); // Lua 5.5 lua.h: -(INT_MAX/2 + 1000)
const DES_OPS = ['door', 'engraving', 'exclusion', 'feature', 'ladder', 'level_flags', 'level_init', 'levregion',
    'map', 'monster', 'non_diggable', 'non_passwall', 'object', 'region', 'stair', 'teleport_region', 'terrain', 'trap'];

/** An opaque selection: the Lua userdata, kept in the registry. */
class Selection { constructor(ref) { this.ref = ref; } }

/**
 * The api a level builder receives: the module's own api plus des/selection
 * bound to the level's lua_State.
 * @param {object} host  ExtensionHost
 * @param {object} api   the module's api (state, rn2, ...)
 * @param {object} L     the lua_State of the level being made
 */
export function builderApi(host, mod, api, L) {
    const { cptr, FLD } = host.graph;
    const { lapi, lauxlib, decl, dungeon } = host.cmods;

    /** Push a JS value as the Lua value a .lua script would have written (a function: for `op`'s callback). */
    function* push(v, op) {
        if (v === null || v === undefined) return yield* lapi.lua_pushnil(L);
        if (v instanceof Selection) return yield* lapi.lua_rawgeti(L, LUA_REGISTRYINDEX, BigInt(v.ref));
        switch (typeof v) {
        case 'boolean': return yield* lapi.lua_pushboolean(L, v ? 1 : 0);
        case 'number': return Number.isInteger(v) ? yield* lapi.lua_pushinteger(L, BigInt(v)) : yield* lapi.lua_pushnumber(L, v);
        case 'string': return yield* lapi.lua_pushstring(L, cptr.lit(v));
        case 'function': return yield* lapi.lua_pushcclosure(L, callback(v, op), 0);
        }
        if (Array.isArray(v)) {
            yield* lapi.lua_createtable(L, v.length, 0);
            for (const [i, x] of v.entries()) { yield* push(x, op); yield* lapi.lua_rawseti(L, -2, BigInt(i + 1)); }
            return;
        }
        const keys = Object.keys(v);
        yield* lapi.lua_createtable(L, 0, keys.length);
        for (const k of keys) { yield* push(v[k], op); yield* lapi.lua_setfield(L, -2, cptr.lit(k)); }
    }

    /**
     * A `contents` / `inventory` callback as a Lua C function: Lua calls it
     * with the new object (a monster's inventory function gets no argument:
     * the new monster heads fmon), and the module's (async) function runs
     * to completion there, so its coordinate-less des.object calls go into
     * that container or monster as in Lua.
     */
    const callback = (fn, op) => function* () {
        yield* runModule(() => fn(op === 'monster' ? host.world.monView(host.world.monsters()[0]) : objectView(1)));
        return 0;
    };

    /** The ObjectView of the obj userdata at stack index i. */
    function objectView(i) {
        const lo = lapi.lua_touserdata(L, i);        // struct _lua_obj { int state; struct obj *obj; }
        const obj = lo && cptr.ldPtro(lo, 8);
        return obj ? host.world.objView(obj) : null;
    }

    /** Module ids become their type's name, which NetHack's own lookups find. */
    const native = (id, table) => (typeof id === 'string' && id.includes(':') ? host.types[table].get(id)?.name ?? id : id);
    const translate = (op, spec) => (spec?.constructor === Object
        ? { ...spec, ...('id' in spec && { id: native(spec.id, op === 'monster' ? 'monsters' : 'objects') }),
            ...('montype' in spec && { montype: native(spec.montype, 'monsters') }) }
        : spec);

    /** `table.name(...args)` through lua_pcall; returns the Lua result's view. */
    function* call(table, name, args) {
        const top = lapi.lua_gettop(L);
        yield* lapi.lua_getglobal(L, cptr.lit(table));
        yield* lapi.lua_getfield(L, -1, cptr.lit(name));
        const lastMonster = host.world.monsters()[0];
        for (const a of args) yield* push(a, name);
        const status = yield* lapi.lua_pcallk(L, args.length, 1, 0, 0n, null);
        try {
            if (status !== 0) {
                const msg = yield* lapi.lua_tolstring(L, -1, null);
                throw new TypeError(`api.${table}.${name}: ${msg ? cptr.cstr(msg) : 'error'}`);
            }
            if (table === 'selection') return new Selection(yield* lauxlib.luaL_ref(L, LUA_REGISTRYINDEX));
            if (name === 'monster') { // the monster it made heads fmon (API.md "api.des.monster" returns its view)
                const m = host.world.monsters()[0];
                return m && !(lastMonster && cptr.eq(m, lastMonster)) ? host.world.monView(m) : null;
            }
            return name === 'object' ? objectView(-1) : undefined;
        } finally {
            yield* lapi.lua_settop(L, top);
        }
    }

    // Each des op is queued C work: it runs on the engine's stack, in the
    // order the builder awaits them (bridge.mjs cjob).
    const des = Object.fromEntries(DES_OPS.map((op) => [op, (...args) => cjob(() => call('des', op, args.map((a) => translate(op, a))))]));

    /**
     * A persistent terrain description, origin-relative like every des
     * coordinate (API.md "api.des.map_description"); drawn and farlooked
     * from the host's table of the level, which the level's map never holds.
     */
    des.map_description = (spec) => cjob(function* () {
        const { x, y, text, glyph, color } = spec;
        if (typeof text !== 'string' || !text || text.length > 160 || /[\0\r\n]/.test(text)) throw new TypeError('api.des.map_description: bad text');
        const ax = x + cptr.ldI16o(decl.gx, FLD.instance_globals_x_xstart), ay = y + cptr.ldI16o(decl.gy, FLD.instance_globals_y_ystart);
        const level = host.levelDescriptions(dungeon.ledger_no(cptr.add(decl.u, FLD.you_uz)));
        if (level.has(`${ax},${ay}`)) throw new TypeError(`api.des.map_description: (${x}, ${y}) already has one`);
        level.set(`${ax},${ay}`, host.description({ text, glyph, color }));
    });

    // selection.area returns at once (Quendor passes it straight to des.region):
    // the C call cannot wait for a key, so it runs synchronously here.
    const selection = { area: (...args) => Y.drive(() => call('selection', 'area', args))() };

    return { ...api, des, selection };
}
