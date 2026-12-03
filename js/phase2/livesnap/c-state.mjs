// c-state.mjs — reading (and writing) NetHack's C state from JavaScript.
//
// The transpiled game keeps C memory in byte buffers (js/cptr.js): a pointer
// is {buf, off}, a struct field lives at a fixed byte offset from its struct's
// pointer, and the offsets are the FLD constants of nhfield.js (`FLD.monst_mhp`
// is the offset of `mhp` in `struct monst`). C's globals are module exports:
// most of NetHack's live in the instance_globals structs of decl.js (gm, gl,
// svl, ...), the static tables in monst.js (mons) and objects.js (objects,
// obj_descr).
//
// Each game runs in a module graph of its own (js/boot/reset-realm.mjs: in
// Node a forked copy of the generated modules, js/cptr.js included, reset
// between games), so everything here is reached through the graph view the
// harness hands the session (harness-y.mjs graphView), never through a plain
// import, which would see another copy.
//
// Livesnap export (export.mjs and its section writers) reads through a CState;
// Livesnap import writes through one.

/** Typed access to one game's C memory and tables (see the header). */
export class CState {
    /**
     * @param {object} graph  harness graphView: {decl, cptr, FLD, NHC, load}
     * @param {string[]} [modules]  other C modules to make available as cs.c.<name>
     *   (e.g. 'dungeon' for dungeon.c's functions: cs.c.dungeon.ledger_no(...))
     */
    static async open(graph, modules = []) {
        const names = [...new Set(['monst', 'objects', ...modules])];
        const loaded = await Promise.all(names.map((n) => graph.load(`${n}.js`)));
        const c = Object.fromEntries(names.map((n, i) => [n, loaded[i]]));
        return new CState(graph, c);
    }

    constructor(graph, c) {
        this.graph = graph;
        this.cptr = graph.cptr;
        this.FLD = graph.FLD;
        this.NHC = graph.NHC;
        this.decl = graph.decl;
        // C modules by file name. Calling their functions is fine for pure
        // lookups (ledger_no, depth, ...); never call one that draws a random
        // number, prints, or changes the game.
        this.c = c;
        this.mons = c.monst.mons;
        this.objects = c.objects.objects;
        this.obj_descr = c.objects.obj_descr;
        // Extension module types follow the native ones (js/phase2/ext/content.mjs);
        // a record names them by `mod:<content id>` (FIELDS.md 4.1.1 "Added types").
        const types = graph.extHost?.types;
        this.numObjects = this.NHC.NUM_OBJECTS + (types?.objects.size ?? 0);
        this.numMonsters = this.NHC.NUMMONS + (types?.monsters.size ?? 0);
        /** The native type a module object type is like (its record shape); a native type itself. */
        this.baseType = (otyp) => (otyp >= this.NHC.NUM_OBJECTS ? types.likeOtyp[otyp - this.NHC.NUM_OBJECTS] : otyp);
        this.moduleKey = (table, index) => {
            for (const [id, t] of types?.[table] ?? []) if (t.index === index) return `mod:${id}`;
            return null;
        };
        // Module artifacts follow NetHack's in artilist[] (content.mjs); a record keys them `mod:<id>`.
        this.numArtifacts = this.NHC.NROFARTIFACTS + (types?.artifacts.size ?? 0);
        /** An artifact's record key: its name, or `mod:<id>` for a module's. */
        this.artifactKey = (a) => this.moduleKey('artifacts', a) ?? this.cstr(c.artifact.artiname(a));
        /** artilist[] index of an artifact key (artifactKey reversed); 0 if none. */
        this.artifactIndex = (key) => {
            for (let a = 1; a <= this.numArtifacts; a++) if (this.artifactKey(a) === key) return a;
            return 0;
        };
    }

    // ---- scalars: (struct pointer, field offset) ----------------------------

    i8(p, off = 0) { return this.cptr.ld1so(p, off); }
    u8(p, off = 0) { return this.cptr.ld1uo(p, off); }
    i16(p, off = 0) { return this.cptr.ldI16o(p, off); }
    u16(p, off = 0) { return this.cptr.ldU16o(p, off); }
    i32(p, off = 0) { return this.cptr.ldI32o(p, off); }
    u32(p, off = 0) { return this.cptr.ldI32o(p, off) >>> 0; }
    /** A C long / int64 as the BigInt it is. */
    i64(p, off = 0) { return this.cptr.ldI64o(p, off); }
    /** A C long as Livesnap's `int64`: a canonical decimal string. */
    int64(p, off = 0) { return this.cptr.ldI64o(p, off).toString(); }
    ptr(p, off = 0) { return this.cptr.ldPtro(p, off); }
    /** One bit of a C bitfield: (struct pointer, byte offset, bit number). */
    bit(p, off, n) { return (this.cptr.ld1uo(p, off) >> n) & 1; }

    setI8(p, off, v) { this.cptr.st1o(p, off, v); }
    setI16(p, off, v) { this.cptr.stI16o(p, off, v); }
    setI32(p, off, v) { this.cptr.stI32o(p, off, v); }
    setI64(p, off, v) { this.cptr.stI64o(p, off, BigInt(v)); }
    setPtr(p, off, v) { this.cptr.stPtro(p, off, v); }

    /** A pointer to the struct embedded at byte offset `off` of another. */
    at(p, off) { return this.cptr.add(p, off); }
    /** Element i of a C array of `size`-byte structs starting at p. */
    elem(p, i, size) { return this.cptr.add(p, i * size); }

    /** The NUL-terminated C string at p (+off), as a JS string of its bytes. */
    cstr(p, off = 0) {
        if (!p) return null;
        let s = '';
        for (let i = off; ; i++) {
            const c = this.cptr.ld1uo(p, i);
            if (!c) return s;
            s += String.fromCharCode(c);
        }
    }

    /** A `char *` field: the string it points to, or null for NULL. */
    strField(p, off) { return this.cstr(this.cptr.ldPtro(p, off)); }

    /** Walk a C linked list from `head`, following the pointer at `nextOff`. */
    *chain(head, nextOff) {
        for (let p = head; p; p = this.cptr.ldPtro(p, nextOff)) yield p;
    }

    /**
     * Finish a call into generated C. Functions that can reach a key read are
     * generators in the yieldable build; run one to completion here, which is
     * only right for calls that never actually wait for a key (a redraw, a
     * level save): one that does is an error.
     */
    run(result) {
        if (!result || typeof result.next !== 'function') return result;
        const r = result.next();
        if (!r.done) throw new Error('CState.run: the C call wanted a key');
        return r.value;
    }

    // ---- NetHack's tables -----------------------------------------------------

    /** mons[pm]: the struct permonst of monster index pm. */
    permonst(pm) { return this.elem(this.mons, pm, this.FLD.sizeof_permonst); }
    /** objects[otyp]: the struct objclass of object type otyp. */
    objclass(otyp) { return this.elem(this.objects, otyp, this.FLD.sizeof_objclass); }
    /** The neutral name of monster index pm (mons[pm].pmnames[NEUTRAL]). */
    monsterName(pm) { return this.strField(this.permonst(pm), 2 * 8); }
    /** OBJ_NAME(objects[otyp]): obj_descr[oc_name_idx].oc_name. */
    objectName(otyp) {
        const idx = this.i16(this.objclass(otyp), 0);
        return this.strField(this.elem(this.obj_descr, idx, this.FLD.sizeof_objdescr), 0);
    }
    /** OBJ_DESCR(objects[otyp]): obj_descr[oc_descr_idx].oc_descr. */
    objectDescription(otyp) {
        const idx = this.i16(this.objclass(otyp), this.FLD.objclass_oc_descr_idx);
        return this.strField(this.elem(this.obj_descr, idx, this.FLD.sizeof_objdescr), this.FLD.objdescr_oc_descr);
    }
}
