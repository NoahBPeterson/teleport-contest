// compare-example.mjs — replay new-game segments of a phase2 case through our
// adapter and report screen/RNG parity per observation against its reference.
//
//   node tools/phase2/compare-example.mjs [case.json] [--segment N] [--show K]
//
// Load segments resume their record (phase2/example/<record>) through
// importLivesnap. Every segment up to --segment N runs, so the reference
// cursor stays aligned, but only segment N (0-based) is scored and shown.
// --show K prints the first K differing screens side by side; --keys K plays
// only K keys of the scored segment; --rng-obs K lists one observation's PRNG
// calls beside the reference's.

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createSession, importLivesnap } from '../../phase2-adapter.mjs';

const args = process.argv.slice(2);
const casePath = args.find((a, i) => !a.startsWith('--') && !(args[i - 1] || '').startsWith('--')) || 'phase2/example/session.json';
const opt = (name, d) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : d; };
const onlySeg = opt('--segment', -1);
const show = opt('--show', 1);
const rngObs = opt('--rng-obs', -1);   // print our and the reference PRNG calls of this observation
const keyLimit = opt('--keys', Infinity); // play only this many keys of the scored segment

const kase = JSON.parse(await readFile(casePath, 'utf8'));
const ref = kase.reference;

async function loadModules(cfg) {
    if (!cfg.jsModules) return cfg;
    const mods = [];
    for (const m of cfg.jsModules) {
        if (m.files) { mods.push(m); continue; } // a record's config already holds the files
        const dir = join('phase2', m.source);
        const files = {};
        const walk = async (d, rel) => {
            for (const e of await readdir(d, { withFileTypes: true })) {
                const r = rel ? `${rel}/${e.name}` : e.name;
                if (e.isDirectory()) await walk(join(d, e.name), r);
                else if (r.endsWith('.mjs') || r === 'module.json') files[r] = await readFile(join(d, e.name), 'utf8');
            }
        };
        await walk(dir, '');
        mods.push({ id: m.id, entry: m.entry, files });
    }
    return { ...cfg, jsModules: mods };
}

const rowText = (cells) => cells.map((c) => c.ch).join('').replace(/\s+$/, '');
function screenDiff(a, b) {
    const rows = [];
    for (let r = 0; r < 24; r++) {
        for (let c = 0; c < 80; c++) {
            const x = a.cells[r][c], y = b.cells[r][c];
            if (x.ch !== y.ch || x.color !== y.color || x.attr !== y.attr) { rows.push(r); break; }
        }
    }
    const cur = a.cursor.row !== b.cursor.row || a.cursor.col !== b.cursor.col;
    return { rows, cur };
}

let si = 0, ri = 0, shown = 0;
let matched = 0, total = 0, rngOk = 0, rngTotal = 0, firstRngDiff = null;
for (const [segIdx, seg] of kase.segments.entries()) {
    // Each observation consumes [...animationFrames, screen] reference screens.
    // Load segments are not replayed; skip their screens by observation count.
    if (onlySeg >= 0 && segIdx > onlySeg) break;
    const scored = onlySeg < 0 || segIdx === onlySeg;
    const record = seg.load && JSON.parse(await readFile(join('phase2/example', seg.load.record), 'utf8'));
    const cfg = await loadModules(seg.config ?? record.config);
    const store = new Map();
    const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k), key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; } };
    const { session, observation } = record ? await importLivesnap(record, cfg, { storage }) : await createSession(cfg, { storage });
    const observations = [observation];
    for (const k of seg.keys.slice(0, scored ? keyLimit : undefined)) observations.push(await session.step(k));
    await session.close();
    for (const [oi, obs] of observations.entries()) {
        for (const scr of [...obs.animationFrames, obs.screen]) {
            const want = ref.screens[si++];
            if (!scored) continue;
            total++;
            const d = screenDiff(scr, want);
            if (!d.rows.length && !d.cur) { matched++; continue; }
            if (shown++ < show) {
                console.log(`\n--- seg ${segIdx} obs ${oi} (key ${JSON.stringify(seg.keys[oi - 1])}) phase=${obs.phase} turn=${obs.turn}: rows ${d.rows.join(',')}${d.cur ? ` cursor ours=${JSON.stringify(scr.cursor)} want=${JSON.stringify(want.cursor)}` : ''}`);
                for (const r of d.rows.slice(0, 6)) console.log(`  ours ${String(r).padStart(2)}|${rowText(scr.cells[r])}\n  want ${String(r).padStart(2)}|${rowText(want.cells[r])}`);
            }
        }
        if (scored && oi === rngObs) {
            console.log(`\n--- rng of seg ${segIdx} obs ${oi}: ours | want (from call ${ri})`);
            for (let k = 0; k < obs.rng.length + 10; k++) console.log(`  ${String(k).padStart(4)} ${(obs.rng[k] ?? '').padEnd(24)} ${ref.rng[ri + k] ?? ''}`);
        }
        for (const call of obs.rng) {
            if (!scored) { ri++; continue; }
            rngTotal++;
            if (call === ref.rng[ri++]) rngOk++;
            else firstRngDiff ??= `seg ${segIdx} obs ${oi} (key ${JSON.stringify(seg.keys[oi - 1])}): call ${ri - 1} ours ${call} want ${ref.rng[ri - 1]}`;
        }
    }
}
console.log(`\nscreens ${matched}/${total} match; rng ${rngOk}/${rngTotal} positionally equal${firstRngDiff ? `; first rng difference at ${firstRngDiff}` : ''}`);
