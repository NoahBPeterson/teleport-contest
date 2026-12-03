// session.mjs — one Phase II game: launch, step a key, observe, close.
//
// The judge drives a game one key at a time (phase2/README.md, "Launch config
// and observation"). Our transpiled NetHack can pause mid-command because the
// yieldable build (js/generated-y) suspends the whole C call stack whenever
// getchar() wants a key; js/boot/main-thread-engine.mjs runs that build on the
// calling thread with no worker. This file wraps that engine and turns each
// pause into an observation: {phase, turn, screen, rng, animationFrames}.
//
// How it fits (js/PHASE2.md has the full map):
//   phase2-adapter.mjs -> GameSession.launch / resume
//   step(key) -> UndoHistory.key (undo.mjs) decides undo, redo or a game key;
//                a game key comes back here through send()
//   undo points: boundary() / restoreBoundary() with Snapshots (snapshot.mjs)
//   Livesnap: exportLivesnap() (livesnap/export.mjs); resume() boots a game
//             and overwrites it (livesnap/import.mjs, livesnap/modules.mjs)
//   extensions: a module listing (ext/loader.mjs) and, per engine, an
//               ExtensionHost (ext/host.mjs) made in _attach()

import { MainThreadEngine } from '../boot/main-thread-engine.mjs';
import { asRecorded, decodeFrame } from './screen.mjs';
import { takeModsOption } from './mods-option.mjs';
import { UndoHistory, UNDO_MARK } from './undo.mjs';
import { exportLivesnap } from './livesnap/export.mjs';
import { importConfig, bootRc, restoreRecord } from './livesnap/import.mjs';
import { recordModuleIds, restoreModuleRecords, withNativeBranchName } from './livesnap/modules.mjs';
import { listModules } from './ext/loader.mjs';
import { ExtensionHost } from './ext/host.mjs';
import { Snapshots } from './snapshot.mjs';

/** Where the judge's game keeps its options file unless config.configfile_path says otherwise. */
const DEFAULT_CONFIGFILE_PATH = '/home/rodney/.nethackrc';

const dirname = (p) => p.slice(0, Math.max(p.lastIndexOf('/'), 1));

/** One line of the engine's PRNG log: "rn2(10)=4", or the recorder's long form
 *  "17 rn2(10) = 4 @ dog_move(dogmove.c:1191)". */
const RNG_LOG_LINE = /^(?:\d+ )?(rn2|rnd|rn1|rnl|rne|rnz|d)\(([^)]*)\)\s*=\s*(-?\d+)/;

/** The log line as the judge spells it: "rn2(10)=4". Other lines (markers) are dropped. */
function canonicalRngCall(line) {
    const m = RNG_LOG_LINE.exec(line);
    return m ? `${m[1]}(${m[2].replace(/\s+/g, '')})=${m[3]}` : null;
}

/**
 * One Phase II game. The judge sees only step, exportLivesnap and close
 * (phase2-adapter.mjs judgeFacing); the methods under "the game, as undo.mjs
 * drives it" are the interface UndoHistory uses.
 */
export class GameSession {
    /**
     * Boot a new game and run it to its first key request.
     * @param {object} config  the judge's launch config (seed, datetime, tzOffset, nethackrc, ...)
     * @param {{storage?: object}} [context]
     */
    static async launch(config, context = {}) {
        const session = new GameSession(config, context.storage || null);
        const obs = await session._startEngine();
        return { session, observation: session.history.begin(obs) };
    }

    /**
     * Resume a Livesnap record (livesnap/import.mjs) in a fresh game.
     * @param {object} record  a mazes-phase2-session-3 record
     * @param {object} [config]  must agree with record.config; defaults to it
     */
    static async resume(record, config, context = {}) {
        const playConfig = importConfig(record, config);
        const session = new GameSession(playConfig, context.storage || null);
        session.importRecord = record;
        // The record's modules, and only they, are enabled (FIELDS.md 4.1.1).
        const ids = recordModuleIds(record);
        session.extensions.enabled = session.extensions.modules.map((m) => ids.includes(m.id));
        const obs = await session._startEngine();
        return { session, observation: session.history.begin(obs) };
    }

    /** Use launch() or resume(); the engine is booted by _startEngine(). */
    constructor(config, storage) {
        this.config = config;
        // `mods` is for the extension host, not NetHack (mods-option.mjs).
        const { rc, mods } = takeModsOption(config.nethackrc);
        this.rc = rc;
        this.mods = mods;           // module ids the rc's `mods` option enables, or null
        // Extension modules, listed (not yet imported) before character creation;
        // a broken module.json refuses the game here (ext/loader.mjs).
        this.extensions = listModules(config.jsModules, mods);
        this.host = null;           // the current engine's extension host (ext/host.mjs)
        this.storage = storage;
        this.storageGate = null;    // lets the current engine write to storage
        this.engine = null;
        this.snap = null;           // the current engine's undo points (snapshot.mjs)
        this.graph = null;          // view of the module graph this game runs in
        this.rngSeen = 0;           // how much of the PRNG log earlier observations returned
        this.countTyped = false;    // digits of a command count typed at the prompt
        this.lastPhase = null;
        this.importRecord = null;   // the record this game was resumed from, if any
        this.history = new UndoHistory(this, config.historyLimit ?? 100);
    }

    /** Boot a fresh engine for this game's config; resolves with its first observation. */
    async _startEngine() {
        // The engine writes its files (saves, bones, level files) to storage when
        // its game ends. An engine thrown away by undo must not, so each engine
        // writes through a gate that is shut when it is discarded.
        const gate = { open: true };
        this.storageGate = gate;
        const real = this.storage;
        const storage = real && {
            getItem: (k) => real.getItem(k),
            setItem: (k, v) => { if (gate.open) real.setItem(k, v); },
            removeItem: (k) => { if (gate.open) real.removeItem(k); },
            key: (i) => real.key(i),
            get length() { return real.length; },
        };
        this.engine = new MainThreadEngine({
            seed: this.config.seed,
            datetime: this.config.datetime,
            tzOffset: this.config.tzOffset ?? 0,
            // A resumed game boots from the record's rc made to reach the prompt (import.mjs).
            nethackrc: this.importRecord ? takeModsOption(bootRc(this.importRecord)).rc : this.rc,
            // The rc file lives at configfile_path (shown in option errors and help).
            home: dirname(this.config.configfile_path ?? DEFAULT_CONFIGFILE_PATH),
            unixUser: this.config.unix_username,
            storage,
            onGraph: (graph) => this._attach(graph),
        });
        this.countTyped = false;
        const first = await this.engine.start();
        if (!this.importRecord) return this._observe(first);
        // Resume: dismiss whatever the boot showed (--More-- after the welcome),
        // overwrite the booted game with the record, then show it.
        for (let i = 0; i < 8 && this._phase() !== 'command'; i++) await this.engine.step(0x1b);
        if (this._phase() !== 'command') throw new Error('importLivesnap: the boot did not reach a command prompt');
        restoreModuleRecords(this, this.importRecord); // module state and map descriptions (livesnap/modules.mjs)
        // the record keeps the replaced branch under its native name
        await withNativeBranchName(this, () => restoreRecord(this, this.importRecord));
        const obs = this._observe(this.engine.takeFrame());
        return { ...obs, rng: [], animationFrames: [] };
    }

    /** Called by the harness with a view of the game's module graph (js/boot/harness.mjs
     *  graphView: decl, getRngLog, NHC, FLD, cptr), before main() runs. */
    async _attach(graph) {
        this.graph = graph;
        // Each engine gets its own host; with no module configured the harness's
        // inert ext_* defaults stay and the game is ordinary NetHack.
        this.host = this.extensions.modules.length ? new ExtensionHost(graph, this.extensions) : null;
        this.rngSeen = graph.getRngLog().length;
        // opened while the graph is still pristine (snapshot.mjs needs that)
        this.snap = this.history.limit > 0 ? await Snapshots.open(graph, this.host) : (graph.cptr.__watch(), null);
    }

    /** Deliver one key and observe the result. A key is a string of one or more
     *  UTF-16 units, each sent as one byte, as the recorder sends them. */
    async step(key) {
        const codes = typeof key === 'number' ? [key] : [...key].flatMap((ch) => ch.split('')).map((u) => u.charCodeAt(0));
        let obs = null;
        const rng = [], animationFrames = [];
        for (let code of codes) {
            // The reference games ran on a tty whose line discipline turns Enter
            // (CR) into LF before NetHack reads it (ICRNL); so does the recorder.
            if (code === 13) code = 10;
            obs = await this.history.key(code & 0xff);
            rng.push(...obs.rng);
            animationFrames.push(...obs.animationFrames);
        }
        return { ...obs, rng, animationFrames };
    }

    /** The game as a Livesnap record (livesnap/export.mjs); only at a command boundary. */
    async exportLivesnap() {
        if (this.history.lastObs?.phase !== 'command') throw new Error('exportLivesnap: not at a command boundary');
        return exportLivesnap(this);
    }

    /** End the game: the engine is answered with EOF so its C stack unwinds (MainThreadEngine.stop). */
    async close() {
        if (this.engine) await this.engine.stop();
        this.engine = null;
        this.graph = null;
    }

    // ---- the game, as undo.mjs drives it -----------------------------------

    /** Send one key code to the game. */
    async send(code) {
        // A count is digits typed at the command prompt (after `n` when the
        // number pad is on). Until its command arrives the game is still in
        // parse(), but the observation must say 'prompt', not 'command'.
        const atPrompt = this.lastPhase === 'command' || this.countTyped;
        const isDigit = code >= 0x30 && code <= 0x39;
        this.countTyped = atPrompt && (this.numberPad() ? (code === 0x6e || (this.countTyped && isDigit)) : isDigit);
        return this._observe(await this.engine.step(code));
    }

    /** Command boundary j was reached by play: keep it as an undo point. */
    boundary(j) { this.snap?.capture(j, this.history.oldest); }

    /**
     * Put the game back at command boundary `target`: put back the memory of
     * the nearest undo point at or before it (snapshot.mjs), then replay the
     * moves from there, if any (redo). When that cannot be done, rebuild the
     * game: a fresh engine replays every op from launch. Exact either way,
     * since the game is deterministic in its config and keys.
     */
    async restoreBoundary(target) {
        const h = this.history, snap = this.snap;
        let from = snap && await this._parkAtCommand() ? snap.nearest(target, h.oldest) : -1;
        if (from >= 0) snap.restore(from);
        else {
            this.storageGate.open = false;
            await this.engine.stop();
            await this._startEngine();
            await this._replay(h.startOps);
            from = -1;
        }
        for (let j = from + 1; j <= target; j++) {
            await this._replay(h.boundaries[j].ops);
            if (j >= h.oldest) this.boundary(j);
        }
        // The replay's PRNG calls and screens were seen when first played.
        this.rngSeen = this.graph.getRngLog().length;
        this.lastPhase = 'command';
        this.countTyped = false;
    }

    /** Feed a move's recorded ops to the game again; UNDO_MARK raises the undo conduct as it did then. */
    async _replay(ops) {
        for (const op of ops) {
            if (op === UNDO_MARK) this.raiseUndoConduct();
            else await this.engine.step(op);
        }
    }

    /**
     * Get the parked stack back to a fresh parse(), as at a boundary, from
     * wherever the keys of an unfinished move left it (a count, the `#undo`
     * line): Esc until the game reads a command. What those keys do to the
     * game does not matter, it is about to be put back. False if the game ended.
     */
    async _parkAtCommand() {
        const pending = this.history.ops.some((op) => op !== UNDO_MARK);
        if (!pending && this.lastPhase === 'command' && !this.countTyped && this.snap.parked !== null) return true;
        this.countTyped = false;
        for (let i = 0; i < 16 && !this.engine.exited; i++) {
            await this.engine.step(0x1b);
            if (this._phase() === 'command' && (this.snap.parked = this.snap.sig()) !== null) return true;
        }
        return false;
    }

    /** Whether the `undo` option is on (iflags.undo). */
    undoEnabled() {
        const { cptr, FLD, decl: { iflags } } = this.graph;
        return cptr.ld1uo(iflags, FLD.instance_flags_undo) !== 0;
    }

    /** ^Z, or ^Y when number_pad:-1 swaps y and z (gc.Cmd.swap_yz). */
    undoKey() {
        const { cptr, FLD, decl: { gc } } = this.graph;
        return cptr.ld1uo(gc, FLD.instance_globals_c_Cmd + FLD.cmd_swap_yz) ? 0x19 : 0x1a;
    }

    /** Whether number_pad is on (iflags.num_pad): counts are then typed after `n`. */
    numberPad() {
        if (!this.graph) return false;
        const { cptr, FLD, decl: { iflags } } = this.graph;
        return cptr.ld1uo(iflags, FLD.instance_flags_num_pad) !== 0;
    }

    /** u.uconduct.reserved1 += 1: the hero resumed play after undoing. */
    raiseUndoConduct() {
        const { cptr, FLD, decl: { u } } = this.graph;
        const at = FLD.you_uconduct + FLD.u_conduct_reserved1;
        cptr.stI64o(u, at, cptr.ldI64o(u, at) + 1n);
    }

    // ---- reading the game's state ----------------------------------------

    /** The observation for an engine frame {screen, cx, cy, anim}; consumes the new PRNG calls. */
    _observe(frame) {
        const phase = this._phase();
        this.lastPhase = phase;
        const animationFrames = (frame?.anim || []).map((f) => decodeFrame(asRecorded(f.screen), f.cx, f.cy));
        return {
            phase,
            turn: this._moves(),
            screen: decodeFrame(asRecorded(frame?.screen), frame?.cx ?? 0, frame?.cy ?? 0),
            rng: this._newRngCalls(),
            animationFrames,
        };
    }

    /** 'command' when parse() waits for the first key of a command; see step() for counts. */
    _phase() {
        if (!this.engine || this.engine.exited || !this.graph) return 'terminal';
        const { cptr, FLD, NHC, decl: { program_state, iflags } } = this.graph;
        const readingCommand = cptr.ldI32o(program_state, FLD.sinfo_input_state) === NHC.commandInp
            && cptr.ld1uo(iflags, FLD.instance_flags_in_parse) !== 0;
        return readingCommand && !this.countTyped ? 'command' : 'prompt';
    }

    /** The observation's `turn`: svm.moves. */
    _moves() {
        if (!this.graph) return 0;
        const { cptr, FLD, decl: { svm } } = this.graph;
        return Number(cptr.ldI64o(svm, FLD.instance_globals_saved_m_moves));
    }

    /** The PRNG calls logged since the last observation, in the judge's spelling. */
    _newRngCalls() {
        if (!this.graph) return [];
        // A game that just ended has given its graph back; the engine kept the log.
        const log = this.engine?.finalRngLog ?? this.graph.getRngLog();
        const calls = [];
        for (let i = this.rngSeen; i < log.length; i++) {
            const call = canonicalRngCall(log[i]);
            if (call) calls.push(call);
        }
        this.rngSeen = log.length;
        return calls;
    }
}
