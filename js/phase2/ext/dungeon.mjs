// dungeon.mjs — the dungeon layout of a game whose module replaces Sokoban
// (phase2/extensions/API.md "Replacing Sokoban during dungeon setup").
//
// NetHack's own init_dungeons() lays the dungeon out from dat/dungeon.lua;
// we hand it a dungeon.lua whose Sokoban entry is rewritten, so the layout
// and every random number it draws are NetHack's. Nothing else changes: the
// Dungeons of Doom keep their branch to "Sokoban" one level below the Oracle.

import { readVendored } from '../../data-nethackdir/index.mjs';

/** dungeon.lua with its Sokoban dungeon replaced by `definition`'s levels. */
export function replacedDungeonLua(definition) {
    const lua = new TextDecoder('latin1').decode(readVendored('dungeon.lua'));
    // The first `name = "Sokoban"` is the Dungeons of Doom's branch to it (kept); the last is the dungeon.
    const [start, end] = tableAround(lua, lua.lastIndexOf('name = "Sokoban"'));
    const n = definition.levels.length;
    // Entry level first (the bottom, base n); the top level is base 1.
    const levels = definition.levels.map((lv, i) => `         { name = "${lv.id}", base = ${n - i} },`);
    const entry = [
        '{',
        '      name = "Sokoban",', // the internal name stays; displayName is only shown
        `      base = ${n},`,
        '      alignment = "neutral",',
        '      flags = { "mazelike" },',
        '      entry = -1,',
        '      levels = {',
        ...levels,
        '      }',
        '   }',
    ].join('\n');
    return lua.slice(0, start) + entry + lua.slice(end);
}

/** [start, end) of the Lua table constructor `{ ... }` that encloses offset `at`. */
function tableAround(text, at) {
    let start = at, depth = 0;
    for (; start >= 0; start--) {
        if (text[start] === '}') depth++;
        else if (text[start] === '{' && depth-- === 0) break;
    }
    let end = start;
    for (depth = 0; end < text.length; end++) {
        if (text[end] === '{') depth++;
        else if (text[end] === '}' && --depth === 0) break;
    }
    return [start, end + 1];
}
