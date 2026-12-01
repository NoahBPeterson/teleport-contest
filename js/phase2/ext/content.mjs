// content.mjs — the object and monster types extension modules add
// (phase2/extensions/API.md "export const content", "Types made `like` a
// native one").
//
// A module type is a real row of NetHack's own tables, so every C rule that
// reads the tables treats it as the game would: objects[] and obj_descr[]
// from NUM_OBJECTS, mons[] from NUMMONS, in the spare rows the C patch
// reserves (objclass.h EXT_MAX_OBJ, permonst.h EXT_MAX_PM). Each row starts
// as a byte copy of its `like` row; the module's fields then override it.
// Random generation, shuffles and genocide stop at the native counts, so a
// module type never appears at random. Draws no random number.
//
// Artifacts (content.artifacts) follow NetHack's own in artilist[]
// (artifact.c ext_artifact_table, EXT_MAX_ARTI spare rows).

import { refuse } from './loader.mjs';

const MAX_OBJ = 32, MAX_PM = 32, MAX_ARTI = 8; // EXT_MAX_OBJ, EXT_MAX_PM, EXT_MAX_ARTI in the C patch
const SPFX_NOGEN = 1n, SPFX_RESTR = 2n, A_NONE = -128, NO_COLOR = 8; // artifact.h, align.h, color.h

// #defines the C tables use (monflag.h, monattk.h, color.h)
const G_NOCORPSE = 0x10, G_GENO = 0x20, G_NOGEN = 0x200;
const M1_FLY = 0x1, M1_BREATHLESS = 0x400, M1_DIETS = 0xe0000000;
const DIET = { none: 0, carnivore: 0x20000000, herbivore: 0x40000000, omnivore: 0x60000000, metal: 0x80000000 };
const RESIST = { fire: 0x1, cold: 0x2, sleep: 0x4, disintegration: 0x8, shock: 0x10, poison: 0x20, acid: 0x40, stone: 0x80 };
const ATTACK = { claw: 1, bite: 2, kick: 3, butt: 4, touch: 5, sting: 6, hug: 7, spit: 10, breath: 12, gaze: 15, tentacle: 16, weapon: 254 };
const DAMAGE = {
    physical: 0, magic_missile: 1, fire: 2, cold: 3, sleep: 4, shock: 6, poison: 7, acid: 8, blind: 11, stun: 12,
    slow: 13, paralyze: 14, drain_life: 15, drain_energy: 16, wound_legs: 17, stick: 19, rust: 24, confuse: 25,
    drain_dexterity: 30, drain_constitution: 31, disease: 33, decay: 34, hallucinate: 36, corrode: 42,
};
const SOUND = ['silent', 'bark', 'mew', 'roar', 'growl', 'squeak', 'squawk', 'chirp', 'hiss', 'buzz', 'grunt', 'neigh', 'moo', 'wail'];
/** NetHack's color option names (CLR_*); also what map_description's `color` takes. */
export const COLORS = {
    black: 0, red: 1, green: 2, brown: 3, blue: 4, magenta: 5, purple: 5, cyan: 6, gray: 7, grey: 7, orange: 9,
    'bright green': 10, yellow: 11, 'bright blue': 12, 'bright magenta': 13, 'bright cyan': 14, white: 15,
};

/** The default name of a type: its id after the colon, `_` read as a space. */
const nameOf = (spec) => spec.name ?? spec.id.slice(spec.id.indexOf(':') + 1).replaceAll('_', ' ');

/**
 * Build every loaded module's types into the C tables, objects first, then
 * monsters (API.md "Where types go").
 * @returns {{objects: Map, monsters: Map, artifacts: Map, likeOtyp: number[], likePm: number[]}}
 *   objects/monsters/artifacts map a module id to {index, name, spec, owner};
 *   byIndex the same entries by their table index
 */
export function buildTypes(graph, c, loaded) {
    const { cptr, FLD, NHC } = graph;
    const types = { objects: new Map(), monsters: new Map(), artifacts: new Map(), likeOtyp: [], likePm: [], byIndex: new Map() };
    const add = (table, entry) => { types[table].set(entry.spec.id, entry); types.byIndex.set(`${table}:${entry.index}`, entry); };
    const objRow = (i) => cptr.add(c.objects.objects, i * FLD.sizeof_objclass);
    const monRow = (i) => cptr.add(c.monst.mons, i * FLD.sizeof_permonst);
    const monName = (i) => { const p = cptr.ldPtro(monRow(i), NHC.NEUTRAL * 8); return p ? cptr.cstr(p) : ''; };
    const materials = Array.from({ length: 22 }, (_, i) => { const p = cptr.ldPtro(c.decl.materialnm, i * 8); return p ? cptr.cstr(p) : ''; });

    for (const mod of loaded) {
        const { content } = mod.ns, id = mod.listing.id;
        if (content === undefined) continue;
        const ns = content.namespace;
        const own = (spec) => {
            if (typeof spec?.id !== 'string' || !spec.id.startsWith(`${ns}:`)) throw refuse(id, `content id '${spec?.id}' must start with '${ns}:'`);
            return spec;
        };
        for (const spec of content.objects ?? []) {
            own(spec);
            const like = findObjectType(graph, c, spec.like);
            if (like < 0) throw refuse(id, `${spec.id}: no object type like '${spec.like}'`);
            const cls = cptr.ld1so(objRow(like), FLD.objclass_oc_class);
            if ((cls === NHC.SPBOOK_CLASS && like !== NHC.SPE_NOVEL) || cls === NHC.COIN_CLASS || cls === NHC.VENOM_CLASS
                || like === NHC.HEAVY_IRON_BALL || like === NHC.IRON_CHAIN) throw refuse(id, `${spec.id}: cannot be like '${spec.like}'`);
            const isBox = like === NHC.LARGE_BOX || like === NHC.CHEST;
            if (spec.holds === false && !isBox) throw refuse(id, `${spec.id}: holds:false needs a box`);
            const idx = NHC.NUM_OBJECTS + types.objects.size;
            if (types.objects.size >= MAX_OBJ) throw refuse(id, 'too many object types');
            const row = objRow(idx), name = nameOf(spec);
            cptr.memcpy(row, objRow(like), FLD.sizeof_objclass);
            cptr.stI16o(row, 0, idx);                                  // oc_name_idx
            cptr.stI16o(row, FLD.objclass_oc_descr_idx, idx);
            cptr.stPtro(row, FLD.objclass_oc_uname, null);
            const flags = cptr.add(row, FLD.objclass_oc_name_known);  // the first bitfield byte
            cptr.stBits(flags, 0, 1, 0, 1);                            // oc_name_known
            cptr.stBits(flags, 3, 1, 0, 1);                            // oc_encountered
            cptr.stBits(flags, 6, 1, 0, 0);                            // oc_unique
            cptr.stBits(cptr.add(row, FLD.objclass_oc_spare1), 2, 6, 0, isBox ? 1 : 0); // oc_extbox: Is_box()
            cptr.stI16o(row, FLD.objclass_oc_prob, 0);
            if (spec.weight !== undefined) cptr.stI32o(row, FLD.objclass_oc_weight, spec.weight);
            if (spec.cost !== undefined) cptr.stI16o(row, FLD.objclass_oc_cost, spec.cost);
            if (spec.material !== undefined) {
                const m = materials.indexOf(spec.material);
                if (m < 1) throw refuse(id, `${spec.id}: no material '${spec.material}'`);
                cptr.stBits(cptr.add(row, FLD.objclass_oc_material), 3, 5, 0, m);
            }
            if (cls === NHC.WAND_CLASS) cptr.stBits(cptr.add(row, FLD.objclass_oc_dir), 0, 3, 0, 1); // NODIR
            const descr = cptr.add(c.objects.obj_descr, idx * FLD.sizeof_objdescr);
            cptr.stPtro(descr, 0, cptr.lit(name));                     // oc_name
            cptr.stPtro(descr, FLD.objdescr_oc_descr, null);
            types.likeOtyp.push(like);
            add('objects', { index: idx, name, spec, isBox, like, owner: mod });
        }
        for (const spec of content.monsters ?? []) {
            own(spec);
            let like = -1;
            for (let i = 0; i < NHC.NUMMONS && like < 0; i++) if (monName(i) === spec.like) like = i;
            if (like < 0) throw refuse(id, `${spec.id}: no monster type like '${spec.like}'`);
            const proto = monRow(like);
            if (cptr.ldU16o(proto, FLD.permonst_geno) & 0x1000) throw refuse(id, `${spec.id}: cannot be like a unique monster`); // G_UNIQ
            if (types.monsters.size >= MAX_PM) throw refuse(id, 'too many monster types');
            const idx = NHC.NUMMONS + types.monsters.size, row = monRow(idx), name = nameOf(spec);
            cptr.memcpy(row, proto, FLD.sizeof_permonst);
            for (const g of [NHC.MALE, NHC.FEMALE]) cptr.stPtro(row, g * 8, null);
            cptr.stPtro(row, NHC.NEUTRAL * 8, cptr.lit(name));         // pmnames: one name for every gender
            cptr.stI32o(row, FLD.permonst_pmidx, idx);
            const byte = (field, key) => { if (spec[key] !== undefined) cptr.st1o(row, FLD[field], spec[key]); };
            byte('permonst_mlevel', 'level');
            byte('permonst_mmove', 'speed');
            byte('permonst_ac', 'ac');
            byte('permonst_mr', 'magic_resistance');
            byte('permonst_maligntyp', 'alignment');
            if (spec.weight !== undefined) cptr.stI32o(row, FLD.permonst_cwt, spec.weight);
            if (spec.nutrition !== undefined) cptr.stI16o(row, FLD.permonst_cnutrit, spec.nutrition);
            let geno = (cptr.ldU16o(row, FLD.permonst_geno) & ~G_GENO) | G_NOGEN;
            if (spec.no_corpse !== undefined) geno = spec.no_corpse ? geno | G_NOCORPSE : geno & ~G_NOCORPSE;
            cptr.stI16o(row, FLD.permonst_geno, geno);
            if (spec.attacks !== undefined) {
                if (!Array.isArray(spec.attacks) || spec.attacks.length > 6) throw refuse(id, `${spec.id}: at most six attacks`);
                for (let k = 0; k < 6; k++) {
                    const a = spec.attacks[k], at = FLD.permonst_mattk + k * FLD.sizeof_attack;
                    const type = a ? ATTACK[a.type] : 0, damage = a ? DAMAGE[a.damage ?? 'physical'] : 0;
                    if (type === undefined || damage === undefined) throw refuse(id, `${spec.id}: bad attack`);
                    [type, damage, a?.dice ?? 0, a?.sides ?? 0].forEach((v, i) => cptr.st1o(row, at + i, v));
                }
            }
            if (spec.resistances !== undefined)
                cptr.st1o(row, FLD.permonst_mresists, spec.resistances.reduce((m, r) => {
                    if (!RESIST[r]) throw refuse(id, `${spec.id}: no resistance '${r}'`);
                    return m | RESIST[r];
                }, 0));
            let f1 = cptr.ldI32o(row, FLD.permonst_mflags1) >>> 0;     // the low half of an unsigned long
            if (spec.flying !== undefined) f1 = spec.flying ? f1 | M1_FLY : f1 & ~M1_FLY;
            if (spec.breathless !== undefined) f1 = spec.breathless ? f1 | M1_BREATHLESS : f1 & ~M1_BREATHLESS;
            if (spec.diet !== undefined) {
                if (!(spec.diet in DIET)) throw refuse(id, `${spec.id}: no diet '${spec.diet}'`);
                f1 = (f1 & ~M1_DIETS) | DIET[spec.diet];
            }
            cptr.stI32o(row, FLD.permonst_mflags1, f1 | 0);
            if (spec.sound !== undefined) {
                if (!SOUND.includes(spec.sound)) throw refuse(id, `${spec.id}: no sound '${spec.sound}'`);
                cptr.st1o(row, FLD.permonst_msound, SOUND.indexOf(spec.sound));
            }
            if (spec.color !== undefined) {
                if (!(spec.color in COLORS)) throw refuse(id, `${spec.id}: no color '${spec.color}'`);
                cptr.st1o(row, FLD.permonst_mcolor, COLORS[spec.color]);
            }
            cptr.st1o(row, FLD.permonst_difficulty, c.mondata.mstrength(row));
            // mvitals[idx].mvflags = geno & G_NOCORPSE, as newgame() does for native types
            cptr.st1o(c.decl.svm, FLD.instance_globals_saved_m_mvitals + idx * FLD.sizeof_mvitals + FLD.mvitals_mvflags, geno & G_NOCORPSE);
            types.likePm.push(like);
            add('monsters', { index: idx, name, spec, owner: mod });
        }
        // Artifacts (API.md "content.artifacts"): written over artilist's
        // terminator; the zero row after the last ends the list again.
        for (const spec of content.artifacts ?? []) {
            own(spec);
            const object = types.objects.get(spec.object);
            if (object?.owner !== mod) throw refuse(id, `${spec.id}: object '${spec.object}' is not one of its types`);
            if (types.artifacts.size >= MAX_ARTI) throw refuse(id, 'too many artifacts');
            const idx = NHC.NROFARTIFACTS + 1 + types.artifacts.size;
            const row = cptr.add(c.artifact.ext_artifact_table(0), idx * FLD.sizeof_artifact);
            cptr.stI16o(row, 0, object.index);                          // otyp
            cptr.stPtro(row, FLD.artifact_name, cptr.lit(spec.name));
            cptr.stU64o(row, FLD.artifact_spfx, SPFX_NOGEN | SPFX_RESTR);
            cptr.st1o(row, FLD.artifact_alignment, A_NONE);
            cptr.stI16o(row, FLD.artifact_role, NHC.NON_PM);
            cptr.stI16o(row, FLD.artifact_race, NHC.NON_PM);
            cptr.stI64o(row, FLD.artifact_cost, BigInt(spec.cost ?? cptr.ldI16o(objRow(object.index), FLD.objclass_oc_cost)));
            cptr.st1o(row, FLD.artifact_acolor, NO_COLOR);
            add('artifacts', { index: idx, name: spec.name, spec, owner: mod });
        }
    }
    return types;

}

/**
 * A native object type by the name the game prints: "large box", "novel",
 * "wand of striking"; -1 if none (API.md "What `like` names").
 */
export function findObjectType(graph, c, name) {
    const { cptr, FLD, NHC } = graph;
    const row = (i) => cptr.add(c.objects.objects, i * FLD.sizeof_objclass);
    // obj_descr[i].oc_name (types are built before init_objects() sets oc_name_idx)
    const objName = (i) => { const p = cptr.ldPtr(cptr.add(c.objects.obj_descr, i * FLD.sizeof_objdescr)); return p ? cptr.cstr(p) : ''; };
    const m = /^(potion|scroll|wand|ring|spellbook|amulet) of (.+)$/.exec(name ?? '');
    const cls = m && NHC[`${m[1] === 'spellbook' ? 'SPBOOK' : m[1].toUpperCase()}_CLASS`];
    for (let i = 1; i < NHC.NUM_OBJECTS; i++) {
        const n = objName(i);
        if (m ? n === m[2] && cptr.ld1so(row(i), FLD.objclass_oc_class) === cls : n === name) return i;
    }
    return -1;
}
