// selector.mjs — the Game extensions selector page
// (phase2/extensions/API.md "Module identity and loading": "The selector is
// a page of its own").
//
// `?` at "Who are you?" or "Shall I pick ...?" (role.c, wintty.c call
// ext_hook(EXT_SELECTOR)) opens it. We clear the screen, show an NHW_MENU
// (PICK_ANY) listing every configured module, apply the choice, and then put
// the terminal back exactly as it was: the screen cells and the cursor. It
// spends no turn and draws no random number.

import * as Y from '../../yield-rt.js';
import { onePerBranch } from './loader.mjs';

/**
 * Run the selector; changes host.enabled on Enter, nothing on Escape.
 * @param {import('./host.mjs').ExtensionHost} host
 */
export function* runSelector(host) {
    const { cptr, FLD } = host.graph;
    const { termcap, wintty, windows, nhprop, display, NHM } = yield* host.c();
    // Snapshot the terminal: the screen cells and the cursor.
    const screenBytes = 24 * FLD.sizeof_nomux_cell_x80;
    const screen = cptr.alloc(screenBytes);
    cptr.memcpy(screen, termcap.nomux_buf, screenBytes);
    const tty = wintty.ttyDisplay;
    const cursor = [FLD.DisplayDesc_curx, FLD.DisplayDesc_cury].map((at) => [at, cptr.ldI16o(tty, at)]);

    yield* termcap.term_clear_screen();
    const win = yield* Y.icall(nhprop.create_nhwindow()(NHM.NHW_MENU));
    yield* Y.icall(nhprop.start_menu()(win, NHM.MENU_BEHAVE_STANDARD));
    const item = function* (index, text, selected) {
        const id = cptr.alloc(8); // anything: a_int = index + 1, or zero for a text row
        if (index >= 0) cptr.stI32(id, index + 1);
        yield* windows.add_menu(win, display.nul_glyphinfo.v, id, index >= 0 && index < 26 ? 97 + index : 0, 0,
            NHM.ATR_NONE, NHM.NO_COLOR, cptr.lit(text),
            selected ? NHM.MENU_ITEMFLAGS_SELECTED : NHM.MENU_ITEMFLAGS_NONE);
    };
    yield* item(-1, 'Selected extensions are enabled for this game.');
    yield* item(-1, '');
    for (const [i, m] of host.modules.entries()) {
        yield* item(i, m.name, host.enabled[i]);
        if (m.description) yield* item(-1, '    ' + m.description);
    }
    yield* Y.icall(nhprop.end_menu()(win, cptr.lit('Enable which game extensions?')));
    const picks = cptr.box(null);
    const n = yield* windows.select_menu(win, NHM.PICK_ANY, picks);
    if (n >= 0) {
        // menu_item[n]: { anything item; long count; }
        const chosen = Array.from({ length: n }, (_, k) => cptr.ldI32o(picks.v, k, FLD.sizeof_menu_item) - 1);
        const on = host.modules.map((_, i) => chosen.includes(i));
        // Newly chosen modules win their branch, then install order.
        const newly = [...on.keys()].filter((i) => on[i] && !host.enabled[i]);
        host.enabled = onePerBranch(host.modules, on, [...newly, ...on.keys()]);
    }
    yield* Y.icall(nhprop.destroy_nhwindow()(win));

    // Put the terminal back as it was when `?` was typed.
    cptr.memcpy(termcap.nomux_buf, screen, screenBytes);
    for (const [at, v] of cursor) cptr.stI16o(tty, at, v);
    return 1;
}
