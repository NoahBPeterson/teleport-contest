// undo.mjs — undo and redo of player moves (phase2/UNDO.md).
//
// History is a list of command boundaries: the moments the game waits in
// parse() for the first key of a command (observation phase 'command').
// boundaries[0] is the first command prompt of the game; boundary i+1 is
// reached by playing move i+1 from boundary i. A move is every key typed
// between two boundaries (a command with its prompts, menus and --More--s,
// plus any count typed before it).
//
// Each boundary keeps:
//   ops  what was fed to the game to get there from the previous boundary:
//        key codes, plus UNDO_MARK where the undo conduct went up (below)
//   obs  the observation the game showed there, so undo and redo can return
//        the screen exactly as it was, with no PRNG calls or animation frames
//
// This module decides what each key means (an undo request, a redo request,
// or an ordinary key for the game) and keeps the books. Putting the game back
// at a boundary is the job of the game object it drives: it is told of each
// boundary reached by play (boundary(i)) and puts the game back at one with
// restoreBoundary(i), from an undo point or by replaying ops (session.mjs).

/** Marks where a move raised the undo conduct (conduct.reserved1) before its first key. */
export const UNDO_MARK = -1;

const ESC = 0x1b, LF = 0x0a;

/** `#undo`, `#undo 87`, `#redo`... as shown on the extended-command prompt,
 *  or null. `n` is null for the bare form. */
function historyCommand(text) {
    const m = /^(undo|redo)(?: +([0-9]+))? *$/.exec(text);
    if (!m) return null;
    return { redo: m[1] === 'redo', n: m[2] === undefined ? null : Number(m[2]) };
}

/** The text on the extended-command prompt ("# " then the line, autocompletion
 *  included), or null when the top line is not that prompt. */
function extendedCommandText(obs) {
    const { cells, cursor } = obs.screen;
    if (cursor.row !== 0 || cells[0][0].ch !== '#') return null;
    const row = cells[0].map((c) => c.ch).join('');
    // Trailing spaces typed by the player are only visible as the cursor's column.
    const end = Math.max(row.trimEnd().length, cursor.col);
    return row.slice(2, end);
}

/** The undo history of one session: boundaries, the current point and the move being typed. */
export class UndoHistory {
    /**
     * @param {object} game  the session's game: send(code) -> observation,
     *   boundary(i), restoreBoundary(i), undoEnabled(), undoKey(),
     *   numberPad(), raiseUndoConduct()
     * @param {number} limit  moves kept behind the current point (config.historyLimit)
     */
    constructor(game, limit = 100) {
        this.game = game;
        this.limit = limit;
        this.startOps = [];      // keys typed before the first command prompt
        this.boundaries = [];    // [{ops, obs}], empty until the first command prompt
        this.cur = -1;           // the boundary the game is at (or was, mid-move)
        this.oldest = 0;         // boundaries before this one are no longer kept
        this.ops = [];           // the move being typed: ops since boundary `cur`
        this.typed = '';         // its keys as text, to recognise counts and `#`
        this.lastObs = null;
    }

    /** The game's first observation (from launch or import). */
    begin(obs) {
        this.lastObs = obs;
        if (obs.phase === 'command') this._newBoundary(obs);
        return obs;
    }

    /** One key from the player. */
    async key(code) {
        const obs = await this._key(code);
        this.lastObs = obs;
        return obs;
    }

    /**
     * Decide what one key is, in this order: a key before history begins or
     * after the game ends (the game's); ^Z after an optional count (undo);
     * Enter on `#undo [N]` / `#redo [N]` (undo, redo, or with the option off
     * a no-op); otherwise a key for the game, which may first start a new
     * branch, and may end the move (_moveEnded).
     */
    async _key(code) {
        const game = this.game;
        // Before history begins (startup prompts) and after the game ends, keys
        // are only the game's.
        if (this.cur < 0) {
            this.startOps.push(code);
            const obs = await game.send(code);
            if (obs.phase === 'command') this._newBoundary(obs);
            return obs;
        }
        if (this.lastObs.phase === 'terminal') return game.send(code);

        // ^Z (or ^Y when number_pad:-1 swaps y and z), alone or after a count.
        if (code === game.undoKey() && game.undoEnabled()) {
            const count = this._countPrefix();
            if (count !== null && count !== 0) return this.undo(count);
        }

        // Enter on `#undo [N]` or `#redo [N]` at the extended-command prompt.
        const ext = this.typed.startsWith('#') ? extendedCommandText(this.lastObs) : null;
        if (code === LF && ext !== null) {
            const request = historyCommand(ext);
            if (request && game.undoEnabled()) {
                const n = request.n ?? 1;
                if (n >= 1) return request.redo ? this.redo(n) : this.undo(n);
            } else if (request && request.n === null) {
                // With the undo option off a bare #undo/#redo is not a move:
                // back to the screen from before `#`.
                return this.goTo(this.cur);
            }
        }

        // An ordinary key. The first committed key of a move typed while undone
        // moves wait to be redone starts a new branch: the waiting moves are
        // dropped and the undo conduct goes up, before the key is played.
        // Count digits and the text of an extended command are not committed
        // yet: they may still turn out to be `87^Z`, `#undo` or a cancel.
        const deferred = this._isCountKey(code)
            || (this.typed.startsWith('#') && !(code === LF && ext))
            || (this.typed === '' && code === 0x23 /* # */);
        if (!deferred && this.cur < this.boundaries.length - 1 && !this.ops.includes(UNDO_MARK)) {
            this.boundaries.length = this.cur + 1;
            game.raiseUndoConduct();
            this.ops.push(UNDO_MARK);
        }

        const cancelling = this.typed.startsWith('#') && ext === '' && (code === ESC || code === LF);
        this.ops.push(code);
        this.typed += String.fromCharCode(code);
        const obs = await game.send(code);
        if (obs.phase === 'command') return this._moveEnded(obs, cancelling);
        return obs;
    }

    /** Take back `n` moves (as many as are kept). */
    undo(n) { return this.goTo(Math.max(this.oldest, this.cur - n)); }

    /** Play `n` undone moves again (as many as are waiting). */
    redo(n) { return this.goTo(Math.min(this.boundaries.length - 1, this.cur + n)); }

    /** Put the game at boundary `target` and show it as it was first shown. */
    async goTo(target) {
        const b = this.boundaries[target];
        if (target !== this.cur || this.ops.length) {
            await this.game.restoreBoundary(target);
        }
        this.cur = target;
        this.ops = [];
        this.typed = '';
        return { ...b.obs, rng: [], animationFrames: [] };
    }

    /**
     * Record the boundary just reached by play. `oldest` moves up so that
     * exactly `limit` moves (config.historyLimit) stay behind it; the game
     * keeps an undo point there (session.mjs boundary).
     */
    _newBoundary(obs) {
        this.boundaries.push({ ops: this.ops, obs });
        this.cur = this.boundaries.length - 1;
        this.oldest = Math.max(this.oldest, this.cur - this.limit);
        this.ops = [];
        this.typed = '';
        this.game.boundary(this.cur);
    }

    /** The game is back at its command prompt after the keys of this move. */
    _moveEnded(obs, cancelling) {
        if (!cancelling) {
            this.boundaries.length = this.cur + 1;
            this._newBoundary(obs);
            return obs;
        }
        // The extended-command prompt was cancelled (Esc, or Enter on an empty
        // line): not a move. With moves waiting to be redone, the screen goes
        // back to how it was before `#`. Otherwise the keys join the previous
        // move and this screen becomes that boundary's.
        if (this.cur < this.boundaries.length - 1) return this.goTo(this.cur);
        const b = this.boundaries[this.cur];
        if (this.cur === 0) this.startOps.push(...this.ops);
        else b.ops.push(...this.ops);
        b.obs = obs;
        this.ops = [];
        this.typed = '';
        this.game.boundary(this.cur); // the game moved on from the undo point taken there
        return obs;
    }

    /** The count typed so far at this boundary, as a number of moves to undo:
     *  `` -> 1, `87` -> 87, `n` -> 1 and `n87` -> 87 with the number pad on;
     *  null when what was typed is not a count. */
    _countPrefix() {
        const typed = this.typed;
        if (typed === '') return 1;
        const m = (this.game.numberPad() ? /^n([0-9]*)$/ : /^([0-9]+)$/).exec(typed);
        if (!m) return null;
        return m[1] === '' ? 1 : Number(m[1]);
    }

    /** Whether `code` extends a count at the start of the move (digits; `n` first with the number pad). */
    _isCountKey(code) {
        const isDigit = code >= 0x30 && code <= 0x39;
        if (this.game.numberPad()) return (this.typed === '' && code === 0x6e) || (/^n[0-9]*$/.test(this.typed) && isDigit);
        return /^[0-9]*$/.test(this.typed) && isDigit;
    }
}
