// presentation.mjs — the presentation document (FIELDS.md, PresentationDocument):
// display options, glyphs drawn on the map, the message window and the terminal.
//
// None of it is compared across games, but a reload must reproduce it and the
// screen: wintty.c's ttyDisplay and message window, display.c's gg.gbuf (what
// the map window drew) and botl.c's stored status time.

import * as level from './level.mjs';
import { monsterKey } from './monsters.mjs';

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['wintty', 'display', 'botl', 'topl', 'termcap', 'hack'];

/** ttyDisplay->toplin TOPLINE_EMPTY / TOPLINE_NEED_MORE (wintty.h). */
const TOPLINE_EMPTY = 0, TOPLINE_NEED_MORE = 1, TOPLINE_NON_EMPTY = 2;
/** The engulfing box's squares S_sw_tl .. S_sw_br (defsym.h), as the swallow symbol names. */
const SWALLOW_SYMBOLS = ['top left', 'top center', 'top right', 'middle left', 'middle right', 'bottom left',
    'bottom center', 'bottom right'].map((s) => `swallow ${s}`);
const COLNO = 80, ROWNO = 21;

/** Text attributes ATR_NONE .. ATR_INVERSE (wintype.h) by value. */
const ATTRIBUTES = { 0: 'none', 1: 'bold', 2: 'dim', 3: 'italic', 4: 'underline', 5: 'blink', 7: 'inverse' };
/**
 * The presentation options iflags keeps (flag.h): [record field, iflags field, byte size, C value -> name,
 * schema default]. Without a value table, a 1-byte field is a boolean and a wider one a number; without a
 * default, the default is C value 0 (false).
 */
const OPTIONS = {
    mapWindow: [
        ['highlightPets', 'wc_hilite_pet', 1], ['highlightObjectPiles', 'hilite_pile', 1],
        ['useLocationMenus', 'getloc_usemenu', 1], ['skipSimilarTerrain', 'getloc_moveskip', 1],
        ['coordinateDisplay', 'getpos_coords', 4, { 110: 'none', 109: 'map', 99: 'compass', 102: 'full compass', 115: 'screen' }, 'none'], // GPCOORDS_* 'n' 'm' 'c' 'f' 's'
        ['locationFilter', 'getloc_filter', 4, ['none', 'view', 'area']], // GFILTER_*
        ['petHighlightAttribute', 'wc2_petattr', 4, ATTRIBUTES, 'inverse'],
    ],
    displayOptions: [
        ['useColor', 'wc_color', 1, null, true], ['useInverse', 'wc_inverse', 1, null, true],
        ['customColors', 'customcolors', 1, null, true], ['customSymbols', 'customsymbols', 1, null, true],
        ['hitPointBar', 'wc2_hitpointbar', 1],
        ['statusLines', 'wc2_statuslines', 4, { 2: 'two', 3: 'three' }, 'two'], ['statusHighlightTurns', 'hilite_delta', 8],
        ['persistentInventory', 'perm_invent', 1],
        ['persistentInventoryMode', 'perminv_mode', 1, { 0: 'none', 1: 'all except gold', 2: 'full including gold',
            5: 'all except gold with unused letters', 6: 'full including gold with unused letters', 8: 'items in use' }],
        ['menuObjectSymbols', 'menuobjsyms', 4, ['none', 'headers', 'entries', 'headers and entries', 'entries without headers', 'headers or entries'],
            'entries without headers'],
        ['menuOverlay', 'menu_overlay', 1, null, true], ['useMenuColor', 'use_menu_color', 1], ['topScoresWindow', 'toptenwin', 1],
    ],
};

/** One OPTIONS group read from iflags. */
function readOptions(cs, group) {
    return Object.fromEntries(OPTIONS[group].map(([name, field, size, values]) => {
        const off = cs.FLD[`instance_flags_${field}`], { iflags } = cs.decl;
        const v = size === 1 ? cs.u8(iflags, off) : size === 4 ? cs.i32(iflags, off) : Number(cs.i64(iflags, off));
        return [name, values ? values[v] : size === 1 ? !!v : v];
    }));
}

/** One OPTIONS group written back to iflags; an option the record leaves out takes its schema default. */
function writeOptions(cs, group, record = {}) {
    for (const [name, field, size, values, dflt] of OPTIONS[group]) {
        const off = cs.FLD[`instance_flags_${field}`], { iflags } = cs.decl, value = record[name] ?? dflt;
        const v = value === undefined ? 0 : values ? Number(Object.keys(values).find((k) => values[k] === value)) : Number(value);
        if (size === 1) cs.setI8(iflags, off, v);
        else if (size === 4) cs.setI32(iflags, off, v);
        else cs.setI64(iflags, off, v);
    }
}

/** The presentation document of the live game (export); restorePresentation() is its inverse. */
export function presentationDocument({ cs, session }) {
    const { FLD, NHC, decl: { gs, gt, gb, gn, svm, flags } } = cs;
    const tty = cs.c.wintty.ttyDisplay;

    // The message window: rows 0 .. wins[WIN_MESSAGE]->cury of the screen while ttyDisplay->toplin is
    // not empty; gt.toplines is the line the next message moves into ^P history.
    const toplin = cs.i32(tty, FLD.DisplayDesc_toplin);
    const messages = cs.ptr(cs.c.wintty.wins, 8 * cs.decl.WIN_MESSAGE.v);
    const rows = session.history.lastObs.screen.cells.slice(0, Number(cs.i64(messages, FLD.WinDesc_cury)) + 1);
    const staged = cs.cstr(gt, FLD.instance_globals_t_toplines);

    // gs.symset[PRIMARYSET / ROGUESET].name: the symbol sets chosen by name (null for the default)
    const symset = (which) => cs.strField(cs.elem(cs.at(gs, FLD.instance_globals_s_symset), which, FLD.sizeof_symsetentry), FLD.symsetentry_name);

    // The status line's time: gb.blstats[gn.now_or_before_idx][BL_TIME], when the `time` option shows one behind moves
    const shownTime = cs.int64(cs.elem(gb, cs.i32(gn, 0) * NHC.MAXBLSTATS + NHC.BL_TIME, FLD.sizeof_istat_s), FLD.istat_s_a);
    const moves = cs.int64(svm, FLD.instance_globals_saved_m_moves);

    return {
        terminal: { columns: cs.i16(tty, FLD.DisplayDesc_cols), rows: cs.i16(tty, 0) },
        messageWindow: {
            currentMessages: toplin === TOPLINE_EMPTY ? [] : [rows.map((r) => r.map((c) => c.ch).join('').trimEnd()).join('\n')],
            requiresAcknowledgement: toplin === TOPLINE_NEED_MORE,
            stagedMessages: staged ? [staged] : [],
        },
        mapWindow: readOptions(cs, 'mapWindow'),
        displayOptions: { ...readOptions(cs, 'displayOptions'), primarySymbolSet: symset(NHC.PRIMARYSET), rogueSymbolSet: symset(NHC.ROGUESET) },
        drawnGlyphs: drawnGlyphs(cs),
        statusTimeShown: cs.u8(flags, FLD.flag_time) && shownTime !== moves ? shownTime : null,
    };
}

/**
 * Every map square (x 1..79, y 0..20, row-major) whose glyph in gg.gbuf, the
 * map window's buffer, differs from the hero's memory of it (levl[x][y].glyph).
 */
function drawnGlyphs(cs) {
    const { FLD, decl: { gg, svl } } = cs;
    const out = [];
    for (let y = 0; y < ROWNO; y++) {
        for (let x = 1; x < COLNO; x++) {
            const drawn = cs.i32(cs.elem(gg, y * COLNO + x, FLD.sizeof_gbuf_entry), FLD.gbuf_entry_glyphinfo);
            const remembered = cs.i32(cs.elem(cs.at(svl, FLD.instance_globals_saved_l_level), x * ROWNO + y, FLD.sizeof_rm));
            if (drawn !== remembered) out.push({ x, y, glyph: drawnGlyph(cs, drawn) });
        }
    }
    return out;
}

/** The DrawnGlyph record of a glyph number: an engulfing-box square, else a RememberedGlyph (level.mjs). */
function drawnGlyph(cs, g) {
    const swallow = g - cs.NHC.GLYPH_SWALLOW_OFF; // swallow_to_glyph(): GLYPH_SWALLOW_OFF + (monster << 3 | box square)
    return swallow >= 0 && swallow < cs.NHC.NUMMONS << 3
        ? { kind: 'swallow', species: monsterKey(cs, swallow >> 3), symbol: SWALLOW_SYMBOLS[swallow & 7] }
        : level.rememberedGlyph(cs, g);
}

// ---- import (import.mjs) -------------------------------------------------------

/** A glyph record as a comparable string: keys sorted, schema defaults (null, false) left out. */
const glyphKey = (g) => (typeof g !== 'object' ? JSON.stringify(g)
    : Object.keys(g).sort().filter((k) => g[k] != null && g[k] !== false).map((k) => `${k}:${glyphKey(g[k])}`).join());

/**
 * Restore the screen as the exporting game showed it (FIELDS.md, "Presentation
 * and the top line"): a full redraw, the status time, the drawn glyphs over the
 * remembered map, the message window and the cursor on the hero; then the
 * screen marker that the session reads as the import's screen.
 */
export async function restorePresentation({ cs, parts: { presentation: p } }) {
    const { FLD, decl: { gg, svl, svm } } = cs, { display, wintty } = cs.c;
    const messages = cs.ptr(wintty.wins, 8 * cs.decl.WIN_MESSAGE.v);
    // Options (the symbol sets come from the rc file, which an import must match)
    writeOptions(cs, 'mapWindow', p.mapWindow);
    writeOptions(cs, 'displayOptions', p.displayOptions);
    // An empty message window first: with a --More-- pending, docrt()'s cls() would wait for a key.
    cs.setI32(wintty.ttyDisplay, FLD.DisplayDesc_toplin, TOPLINE_EMPTY);
    // The glyph-to-symbol map, whose object colours follow the restored appearance shuffle
    display.reset_glyphmap(cs.NHC.gm_levelchange);
    // The status fields the restored flags enable (time, terrain, ...), and the terrain under the hero
    cs.run(cs.c.botl.status_initialize(1));
    cs.c.hack.classify_terrain();
    // docrt() also recomputes vision, which updates the hero's memory of every square in sight; the
    // record's memory is already in place (svl.lastseentyp, then svl.level.locations), so keep it as it was.
    const memoryBytes = FLD.instance_globals_saved_l_level + COLNO * ROWNO * FLD.sizeof_rm;
    const memory = cs.cptr.dup(svl, memoryBytes);
    cs.run(display.docrt());
    cs.cptr.memcpy(svl, memory, memoryBytes);

    // timebot() with moves set to the time the status line showed
    if (p.statusTimeShown != null) {
        const moves = cs.i64(svm, FLD.instance_globals_saved_m_moves);
        cs.setI64(svm, FLD.instance_globals_saved_m_moves, p.statusTimeShown);
        cs.run(cs.c.botl.timebot());
        cs.setI64(svm, FLD.instance_globals_saved_m_moves, moves);
    }

    // Each map square shows its drawnGlyphs entry, else its remembered glyph (levl[x][y].glyph).
    if (p.drawnGlyphs) {
        const wanted = new Map(p.drawnGlyphs.map((e) => [e.y * COLNO + e.x, glyphKey(e.glyph)]));
        let numbers = null; // glyph record -> glyph number, built on first need
        const glyphNumber = (key) => {
            if (!numbers) {
                // the first glyph of each record, after the two the decoder also gives for glyphs it has no record for
                numbers = new Map([[glyphKey({ kind: 'unexplored' }), cs.NHC.GLYPH_UNEXPLORED_OFF], [glyphKey({ kind: 'nothing' }), cs.NHC.GLYPH_NOTHING_OFF]]);
                for (let g = 0; g < cs.NHC.MAX_GLYPH; g++) {
                    const key = glyphKey(drawnGlyph(cs, g));
                    if (!numbers.has(key)) numbers.set(key, g);
                }
            }
            return numbers.get(key);
        };
        for (let y = 0; y < ROWNO; y++) {
            for (let x = 1; x < COLNO; x++) {
                const remembered = cs.i32(cs.elem(cs.at(svl, FLD.instance_globals_saved_l_level), x * ROWNO + y, FLD.sizeof_rm));
                const want = wanted.has(y * COLNO + x) ? glyphNumber(wanted.get(y * COLNO + x)) : remembered;
                if (cs.i32(cs.elem(gg, y * COLNO + x, FLD.sizeof_gbuf_entry), FLD.gbuf_entry_glyphinfo) !== want) cs.run(display.show_glyph(x, y, want));
            }
        }
    }
    cs.run(display.flush_screen(1));

    // The message window: each row painted from column 0 as addtopl() paints, cury left on the last row
    const text = p.messageWindow?.currentMessages?.join('\n');
    if (text) {
        text.split('\n').forEach((row, i) => {
            cs.setI64(messages, FLD.WinDesc_curx, 0);
            cs.setI64(messages, FLD.WinDesc_cury, i);
            cs.run(cs.c.topl.addtopl(cs.cptr.lit(row)));
        });
        cs.setI32(wintty.ttyDisplay, FLD.DisplayDesc_toplin, p.messageWindow.requiresAcknowledgement ? TOPLINE_NEED_MORE : TOPLINE_NON_EMPTY);
    } else {
        cs.setI64(messages, FLD.WinDesc_curx, 0);
        cs.setI64(messages, FLD.WinDesc_cury, 0);
    }
    cs.run(display.curs_on_u());
    cs.run(cs.c.termcap.nomux_capture_write_input_boundary());
}
