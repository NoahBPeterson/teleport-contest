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
        displayOptions: { primarySymbolSet: symset(NHC.PRIMARYSET), rogueSymbolSet: symset(NHC.ROGUESET) },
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
    // An empty message window first: with a --More-- pending, docrt()'s cls() would wait for a key.
    cs.setI32(wintty.ttyDisplay, FLD.DisplayDesc_toplin, TOPLINE_EMPTY);
    // The status fields the restored flags enable (time, terrain, ...), and the terrain under the hero
    cs.run(cs.c.botl.status_initialize(1));
    cs.c.hack.classify_terrain();
    cs.run(display.docrt());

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
            numbers ??= new Map([...Array(cs.NHC.MAX_GLYPH).keys()].reverse().map((g) => [glyphKey(drawnGlyph(cs, g)), g]));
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
