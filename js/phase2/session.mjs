// session.mjs — one Phase II game: launch, step a key, observe, close.
//
// The judge drives a game one key at a time (phase2/README.md, "Launch config
// and observation"). Our transpiled NetHack can pause mid-command because the
// yieldable build (js/generated-y) suspends the whole C call stack whenever
// getchar() wants a key; js/boot/main-thread-engine.mjs runs that build on the
// calling thread with no worker. This file wraps that engine and turns each
// pause into an observation: {phase, turn, screen, rng, animationFrames}.

import { MainThreadEngine } from '../boot/main-thread-engine.mjs';
import { asRecorded, decodeFrame } from './screen.mjs';
import { takeModsOption } from './mods-option.mjs';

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

export class GameSession {
    /**
     * Boot a new game and run it to its first key request.
     * @param {object} config  the judge's launch config (seed, datetime, tzOffset, nethackrc, ...)
     * @param {{storage?: object}} [context]
     */
    static async launch(config, context = {}) {
        const session = new GameSession(config);
        // `mods` is for the extension host, not NetHack (mods-option.mjs).
        const { rc, mods } = takeModsOption(config.nethackrc);
        session.mods = mods;
        const engine = new MainThreadEngine({
            seed: config.seed,
            datetime: config.datetime,
            tzOffset: config.tzOffset ?? 0,
            nethackrc: rc,
            // The rc file lives at configfile_path (shown in option errors and help).
            home: dirname(config.configfile_path ?? DEFAULT_CONFIGFILE_PATH),
            unixUser: config.unix_username,
            storage: context.storage || null,
            onGraph: (graph) => session._attach(graph),
        });
        session.engine = engine;
        const frame = await engine.start();
        return { session, observation: session._observe(frame) };
    }

    constructor(config) {
        this.config = config;
        this.engine = null;
        this.mods = null;           // module ids the rc's `mods` option enables, or null
        this.graph = null;          // view of the module graph this game runs in
        this.rngSeen = 0;           // how much of the PRNG log earlier observations returned
        this.countTyped = false;    // digits of a command count typed at the prompt
        this.lastPhase = null;
    }

    /** Called by the harness with a view of the game's module graph (js/boot/harness.mjs
     *  graphView: decl, getRngLog, NHC, FLD, cptr), before main() runs. */
    _attach(graph) {
        this.graph = graph;
        this.rngSeen = graph.getRngLog().length;
    }

    /** Deliver one key (a one-character string or a code) and observe the result. */
    async step(key) {
        let code = typeof key === 'number' ? key : key.charCodeAt(0);
        // The reference games ran on a tty whose line discipline turns Enter
        // (CR) into LF before NetHack reads it (ICRNL); so does the recorder.
        if (code === 13) code = 10;
        // A count is digits typed at the command prompt (after `n` when the
        // number pad is on). Until its command arrives the game is still in
        // parse(), but the observation must say 'prompt', not 'command'.
        const atPrompt = this.lastPhase === 'command' || this.countTyped;
        const isDigit = code >= 0x30 && code <= 0x39;
        const numberPad = this._numberPad();
        this.countTyped = atPrompt && (numberPad ? (code === 0x6e || (this.countTyped && isDigit)) : isDigit);
        const frame = await this.engine.step(code);
        return this._observe(frame);
    }

    async close() {
        if (this.engine) await this.engine.stop();
        this.engine = null;
        this.graph = null;
    }

    // ---- reading the game's state ----------------------------------------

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

    _numberPad() {
        if (!this.graph) return false;
        const { cptr, FLD, decl: { iflags } } = this.graph;
        return cptr.ld1uo(iflags, FLD.instance_flags_num_pad) !== 0;
    }

    _moves() {
        if (!this.graph) return 0;
        const { cptr, FLD, decl: { svm } } = this.graph;
        return Number(cptr.ldI64o(svm, FLD.instance_globals_saved_m_moves));
    }

    _newRngCalls() {
        if (!this.graph) return [];
        const log = this.graph.getRngLog();
        const calls = [];
        for (let i = this.rngSeen; i < log.length; i++) {
            const call = canonicalRngCall(log[i]);
            if (call) calls.push(call);
        }
        this.rngSeen = log.length;
        return calls;
    }
}
