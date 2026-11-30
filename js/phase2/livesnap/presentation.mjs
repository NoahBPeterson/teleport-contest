// presentation.mjs — the presentation document (FIELDS.md, PresentationDocument):
// display options, glyphs drawn on the map, the message window and the terminal.
//
// None of it is compared across games, but a reload must reproduce it and the
// screen: wintty.c's ttyDisplay and message window, display.c's gg.gbuf (what
// the map window drew) and botl.c's stored status time.

import * as level from './level.mjs';
import { monsterKey } from './monsters.mjs';

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['wintty'];

/** ttyDisplay->toplin TOPLINE_EMPTY / TOPLINE_NEED_MORE (wintty.h). */
const TOPLINE_EMPTY = 0, TOPLINE_NEED_MORE = 1;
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
    const { FLD, NHC, decl: { gg, svl } } = cs;
    if (!level.rememberedGlyph) return null; // level.mjs's glyph decoder is not written yet
    const out = [];
    for (let y = 0; y < ROWNO; y++) {
        for (let x = 1; x < COLNO; x++) {
            const drawn = cs.i32(cs.elem(gg, y * COLNO + x, FLD.sizeof_gbuf_entry), FLD.gbuf_entry_glyphinfo);
            const remembered = cs.i32(cs.elem(cs.at(svl, FLD.instance_globals_saved_l_level), x * ROWNO + y, FLD.sizeof_rm));
            if (drawn === remembered) continue;
            // swallow_to_glyph(): GLYPH_SWALLOW_OFF + (monster << 3 | box square)
            const swallow = drawn - NHC.GLYPH_SWALLOW_OFF;
            const glyph = swallow >= 0 && swallow < NHC.NUMMONS << 3
                ? { kind: 'swallow', species: monsterKey(cs, swallow >> 3), symbol: SWALLOW_SYMBOLS[swallow & 7] }
                : level.rememberedGlyph(cs, drawn);
            out.push({ x, y, glyph });
        }
    }
    return out;
}

// ---- import (import.mjs) -------------------------------------------------------

/** Restore the message window and what the map shows, then redraw the whole screen. */
export async function restorePresentation(ctx) {}
