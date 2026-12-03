// snapshot.mjs — undo by putting the game's memory back (undo.mjs, session.mjs).
//
// At every command boundary the game is parked in parse() waiting for the
// first key of a command, and the parked JS stack (main → moveloop →
// moveloop_core → rhack(0) → parse → [get_count] → readchar → getchar) holds
// nothing that depends on the game: its locals are fresh or constant there.
// So a boundary's game is entirely its memory, and putting the memory back
// under whatever boundary stack is parked now continues exactly as the old
// one would have. Two things change the stack's shape, and a restore is only
// made between boundaries that agree on them (`sig`): number_pad (parse reads
// a key itself instead of through get_count), and in_doagain (parse called
// from #repeat), whose boundaries are not kept at all.
//
// The memory is:
//   - the C objects: every buffer (js/cptr.js), reached from the module
//     bindings and from the pointer registry (every pointer ever stored in C
//     memory is an entry there), kept as versions: a copy taken at each
//     boundary where its bytes changed (big buffers go by 4 KB page). cptr.js
//     lists the buffers stored into since the last boundary (__dirty), so only
//     those are compared. Address-taken scalars (boxes), the ISAAC64 context
//     and the few C arrays held as JS arrays are compared every time.
//   - the module bindings themselves (file statics rebound to new objects or
//     values), read and written through each module's resetify hooks
//     (__captureState/__resetState) without disturbing their pristine snapshot;
//   - js/cptr.js's numbering: registry length and buffer-id counter;
//   - JS state outside C: the harness's files (vfs), the extension host.
//
// A version goes once no kept boundary needs it. A buffer C has let go keeps
// its last copy (cheap: the registry keeps the buffer itself alive anyway).

const PAGE = 4096;

/**
 * The undo points of one engine. session.mjs opens it in _attach() (before
 * main() runs), calls capture(j) at each boundary reached by play
 * (GameSession.boundary), and nearest() + restore() to go back
 * (GameSession.restoreBoundary).
 */
export class Snapshots {
    /** @param {object} graph the session's graph view (harness graphView + vfs), still pristine */
    static async open(graph, host) {
        const barrel = await graph.load('__reset.js');
        const mods = await Promise.all(barrel.statefulModules().map((n) => graph.load(n)));
        return new Snapshots(graph, host, mods, barrel.S);
    }

    /** mods: the generated modules with resetify hooks (__reset.js statefulModules); S: its snapshot helper. */
    constructor(graph, host, mods, S) {
        this.graph = graph;
        this.host = host;
        this.cptr = graph.cptr;
        this.reg = graph.cptr.__registry;
        this.dirty = graph.cptr.__dirty;
        this.tag = graph.cptr.__watch();   // a watched buffer's __u (js/cptr.js __mark)
        this.mods = mods;
        // Each module's pristine snapshot (what resetting the graph puts back),
        // taken now, while the graph is pristine; handed back on every use of
        // the hooks, so the slot keeps it.
        this.pristine = mods.map((m) => { const a = []; m.__captureState((v) => { const s = S(v); a.push(s); return s; }); return a; });
        // modules with no rebindable binding: their values never change
        this.fixed = mods.map((m) => !/= P\(/.test(String(m.__resetState)));
        this.vals = null;        // the bindings at the last capture, per module
        this.bufs = new Map();   // ArrayBuffer -> pages [{b, vi, vv, ab}]: a view, boundaries, copies
        this.log = [];           // per boundary: the pages that got a version there
        this.recs = new Map();   // box | JS array | JS object -> {box|arr|obj, vi, vv}
        this.scanned = 0;        // registry entries already looked at
        this.meta = [];          // per boundary: {vals, sig, regLen, ids, vfs, host}, or null
        this.oldest = 0;
        this.parked = null;      // sig() of the boundary whose stack is parked now
    }

    /** The parked stack's shape at a boundary (see the header); null: not restorable. */
    sig() {
        const { cptr, FLD, decl: { gc, gi } } = this.graph;
        if (cptr.ldI32(gi)) return null;   // gi.in_doagain: inside #repeat
        return cptr.ld1uo(gc, FLD.instance_globals_c_Cmd + FLD.cmd_num_pad);
    }

    /**
     * Start keeping whatever `v` is (a buffer, pointer, box, or array of
     * those), first seen at boundary j. `deep`: a module binding's first
     * capture, whose JS arrays are walked as rows/pointers rather than kept
     * as versioned arrays themselves.
     */
    _see(v, j, deep) {
        if (v === null || typeof v !== 'object') return;
        if (ArrayBuffer.isView(v)) {
            if (v.__u !== -this.tag) v.__u = this.tag;   // watch its stores
            const ab = v.buffer;
            if (this.bufs.has(ab)) return;
            const pages = [];
            for (let o = 0; o < ab.byteLength; o += PAGE) {
                const b = o === 0 && v.byteLength === ab.byteLength && v instanceof Uint8Array ? v
                    : new Uint8Array(ab, o, Math.min(PAGE, ab.byteLength - o));
                pages.push({ b, vi: [j], vv: [b.slice()], ab });
            }
            this.bufs.set(ab, pages);
            this.log[j].push(...pages);
        } else if (v.isBox) {
            if (!this.recs.has(v)) this.recs.set(v, { box: v, vi: [j], vv: [v.v] });
            this._see(v.v, j, false);
        } else if (Array.isArray(v)) {
            if (v.buf !== undefined) this._see(v.buf, j, false);
            // a C array held as JS elements: rows of a 2-D table, or pointers
            if (deep) for (const x of v) this._see(x, j, true);
            else if (!this.recs.has(v) && !isProxy(v)) {
                this.recs.set(v, { arr: v, vi: [j], vv: [v.slice()] });
                for (const x of v) this._see(x, j, false);
            }
        } else if (v.buf !== undefined) this._see(v.buf, j, false);
        // a JS object standing for a C one: the ISAAC64 context (js/isaac64.js), a FILE
        else if (v.intBits === undefined && !this.recs.has(v)) this.recs.set(v, { obj: v, vi: [j], vv: [copyObj(v)] });
    }

    /** Record boundary j (the game is parked at it, as reached by play). */
    capture(j, oldest) {
        const sig = this.parked = this.sig();
        this.meta.length = j; // (j is the last boundary kept: a restore dropped later ones)
        this.meta[oldest - 1] &&= null;
        this.log[oldest - 1] &&= null;
        this.log[j] ??= [];
        this.oldest = oldest;
        // bindings: read through the hooks; the slot keeps its pristine entries
        const prev = this.vals;
        this.vals = this.mods.map((m, i) => {
            const p = prev?.[i];
            if (p && this.fixed[i]) return p;
            const pr = this.pristine[i], a = [];
            m.__captureState((v) => { a.push(v); return pr[a.length - 1]; });
            if (p && same(a, p)) return p;
            for (let k = 0; k < a.length; k++) if (!p || a[k] !== p[k]) this._see(a[k], j, !p);
            return a;
        });
        const reg = this.reg;
        for (let i = this.scanned; i < reg.length; i++) this._see(reg[i], j, false);
        this.scanned = reg.length;
        // the buffers stored into since the last boundary
        for (const v of this.dirty) {
            v.__u = this.tag;
            const pages = this.bufs.get(v.buffer);
            if (pages) for (const r of pages) if (!sameBytes(r.b, last(r))) { this._push(r, j, r.b.slice()); this.log[j].push(r); }
        }
        this.dirty.length = 0;
        // boxes, JS objects and arrays, which have no store to watch
        for (const r of this.recs.values()) {
            if (r.box) {
                const v = r.box.v;
                if (v !== last(r)) { this._push(r, j, v); this._see(v, j, false); }
            } else if (r.obj) {
                const c = last(r);
                for (const k in c) {
                    const v = r.obj[k], w = c[k];
                    if (Array.isArray(w) ? !same(v, w) : v !== w) { this._push(r, j, copyObj(r.obj)); break; }
                }
            } else if (!same(r.arr, last(r))) {
                this._push(r, j, r.arr.slice());
                for (const x of r.arr) this._see(x, j, false);
            }
        }
        this.meta[j] = sig === null ? null : {
            vals: this.vals, sig, regLen: reg.length, ids: this.cptr.__idMark(),
            vfs: this.graph.vfs.save(this.meta[j - 1]?.vfs), host: this.host?.snapshot(),
        };
    }

    /** Add version v at boundary j (replacing one taken there), dropping those no kept boundary needs. */
    _push(r, j, v) {
        const n = r.vi.length;
        if (r.vi[n - 1] === j) r.vv[n - 1] = v;
        else { r.vi.push(j); r.vv.push(v); }
        let k = 0;
        while (k + 1 < r.vi.length && r.vi[k + 1] <= this.oldest) k++;
        if (k) { r.vi.splice(0, k); r.vv.splice(0, k); }
    }

    /** The latest kept boundary at or before t whose game can be put back under the parked stack. */
    nearest(t, oldest) {
        for (; t >= oldest; t--) if (this.meta[t]?.sig === this.parked) return t;
        return -1;
    }

    /**
     * Put the game back at boundary t (meta[t] set, same sig as the parked
     * stack). The pages to put back are those versioned after t (the log)
     * and those stored into since the last boundary.
     */
    restore(t) {
        const m = this.meta[t], pages = new Set();
        for (const v of this.dirty) { v.__u = this.tag; for (const r of this.bufs.get(v.buffer) ?? []) pages.add(r); }
        this.dirty.length = 0;
        for (const list of this.log.splice(t + 1)) for (const r of list) pages.add(r);
        this.meta.length = t + 1;
        for (const r of pages) {
            if (drop(r, t) < 0) this.bufs.delete(r.ab); // C did not have it yet
            else if (!sameBytes(r.b, last(r))) r.b.set(last(r));
        }
        for (const r of this.recs.values()) {
            if (drop(r, t) < 0) { this.recs.delete(r.box ?? r.arr ?? r.obj); continue; }
            const v = last(r);
            if (r.box) r.box.v = v;
            else if (r.obj) for (const k in v) { if (Array.isArray(v[k])) copyInto(r.obj[k], v[k]); else r.obj[k] = v[k]; }
            else copyInto(r.arr, v);
        }
        // bindings: rebound through the hooks (refilled-only bindings ignore the answer)
        this.mods.forEach((mod, i) => { const a = m.vals[i]; let k = 0; mod.__resetState(() => a[k++]); });
        this.vals = m.vals;
        this.reg.length = m.regLen;
        this.scanned = Math.min(this.scanned, m.regLen);
        this.cptr.__idRollback(m.ids);
        this.graph.vfs.load(m.vfs);
        this.host?.restore(m.host);
    }
}

const last = (r) => r.vv[r.vv.length - 1];
const copyObj = (o) => { const c = {}; for (const k in o) c[k] = Array.isArray(o[k]) ? o[k].slice() : o[k]; return c; };
const copyInto = (a, b) => { a.length = b.length; for (let i = 0; i < b.length; i++) a[i] = b[i]; };

/** Drop versions after boundary t; how many went, or -1 if none is left. */
function drop(r, t) {
    let n = r.vi.length;
    while (n > 0 && r.vi[n - 1] > t) n--;
    if (n === 0) return -1;
    const gone = r.vi.length - n;
    r.vi.length = n; r.vv.length = n;
    return gone;
}

/** Same bytes; four at a time where there are many. */
function sameBytes(a, b) {
    let i = 0;
    if (a.length > 64) {
        const n = a.length >> 2, x = new Int32Array(a.buffer, a.byteOffset, n), y = new Int32Array(b.buffer, b.byteOffset, n);
        for (; i < n; i++) if (x[i] !== y[i]) return false;
        i <<= 2;
    }
    for (; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

/** Same length and elements (JS values). */
function same(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

/** cptr.byteView's box views are Proxies over an empty array; their bytes live in the box. */
const isProxy = (a) => a.length === 8 && !Object.hasOwn(a, 0) && a[0] !== undefined;
