// reload-check.mjs — Livesnap import against straight play.
//
//   node tools/phase2/reload-check.mjs <recorded.session.json> [--at K ...] [--follow N] [--diff /json/prefix]
//
// --diff lists every re-export difference under the prefix (e.g. /game/parts/global/hero).
// --elide imports the record with every schema default left out, as the judge's
// reference records come (canonical JSON).
//
// For each --at K (default: 3 points spread over the game): play segment 0 to
// the first command boundary at or after key K, export, close, import the
// record into a fresh session, and check:
//   1. the import returns phase 'command', rng [] and the screen the exporting
//      game showed;
//   2. exporting again at once gives the same record (semantic comparison);
//   3. the next --follow keys (default 60) give the same screens and PRNG
//      calls as straight play.

import { readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { createSession, importLivesnap } from '../../phase2-adapter.mjs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// Default elision needs the kit's schema walker; load a library copy of run-example.mjs.
const elide = process.argv.includes('--elide') ? await (async () => {
    const KIT = path.resolve('phase2');
    let src = await readFile(path.join(KIT, 'run-example.mjs'), 'utf8');
    src = src.replace("const HERE = new URL('./', import.meta.url);", `const HERE = new URL(${JSON.stringify(pathToFileURL(KIT + '/').href)});`)
        .replace(/await main\(\)\.catch[\s\S]*$/, '') + '\nexport { pickSchemaBranch };\n';
    const lib = path.resolve(`work/run-example-lib-${process.pid}.mjs`);
    await writeFile(lib, src);
    const kit = await import(pathToFileURL(lib).href);
    await (await import('node:fs/promises')).unlink(lib);
    const schema = JSON.parse(await readFile(path.join(KIT, 'state/livesnap.schema.json'), 'utf8'));
    const strip = (v, node) => {
        const sch = kit.pickSchemaBranch(v, node, schema);
        if (Array.isArray(v)) { if (sch?.items) v.forEach((x) => strip(x, sch.items)); return; }
        if (!v || typeof v !== 'object') return;
        const props = sch?.properties ?? {};
        for (const [k, x] of Object.entries(v)) {
            const c = props[k] ?? (typeof sch?.additionalProperties === 'object' ? sch.additionalProperties : null);
            if (props[k]?.['x-livesnap-default'] === true && isDeepStrictEqual(x, props[k].default)) delete v[k];
            else if (c) strip(x, c);
        }
    };
    return (record) => { const r = structuredClone(record); strip(r.game, schema.$defs.bundle); return r; };
})() : (r) => structuredClone(r);

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a));
const ats = args.flatMap((a, i) => (args[i - 1] === '--at' ? [Number(a)] : []));
const follow = Number(args[args.indexOf('--follow') + 1]) || 60;
const diffPrefix = args.includes('--diff') ? args[args.indexOf('--diff') + 1] : null;
const rec = JSON.parse(await readFile(file, 'utf8'));
const seg = rec.segments[0];
const config = { seed: seg.seed, datetime: seg.datetime, tzOffset: seg.tzOffset ?? 0, nethackrc: seg.nethackrc };
if (seg.configfile_path) config.configfile_path = seg.configfile_path;
const keys = (seg.moves || '').split('');
const memoryStorage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } }; };
const screenKey = (o) => JSON.stringify([o.screen.cells, o.screen.cursor]);
// The judge's comparison drops process-local fields; enough of them for a self-check.
const portable = (r) => {
    const g = structuredClone(r.game);
    for (const f of ['gameId', 'generation', 'producer', 'integrity', 'meta', 'presentation']) delete g.manifest[f];
    delete g.manifest.checkpoint?.inputSequence; delete g.manifest.checkpoint?.turnSequence;
    delete g.parts.global?.identity?.gameId; delete g.parts.global?.time?.turnSequence;
    return { config: r.config, settings: r.settings, game: g };
};
function firstDiff(a, b, p = '') {
    if (isDeepStrictEqual(a, b)) return null;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return `${p}: ${JSON.stringify(a)?.slice(0, 80)} vs ${JSON.stringify(b)?.slice(0, 80)}`;
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = firstDiff(a[k], b[k], `${p}/${k}`); if (d) return d; }
    return null;
}

// Straight play, every observation.
const straight = [];
{
    const { session, observation } = await createSession(config, { storage: memoryStorage() });
    straight.push(observation);
    for (const k of keys) straight.push(await session.step(k));
    await session.close();
}
const points = ats.length ? ats : [0.25, 0.5, 0.75].map((f) => Math.floor(keys.length * f));
let failures = 0;
for (const at of points) {
    let k = at;
    while (k < keys.length && straight[k].phase !== 'command') k++;
    if (k >= keys.length) { console.log(`  at ${at}: no command boundary`); continue; }
    const label = `key ${k} (turn ${straight[k].turn})`;
    const storage = memoryStorage();
    const { session } = await createSession(config, { storage });
    for (let i = 0; i < k; i++) await session.step(keys[i]);
    const exported = await session.exportLivesnap();
    await session.close();
    let imported;
    try { imported = await importLivesnap(elide(exported), { ...exported.config }, { storage: memoryStorage() }); }
    catch (e) { failures++; console.log(`  FAIL ${label}: import threw ${e.stack?.split('\n').slice(0, 3).join(' | ')}`); continue; }
    const { session: s2, observation: o } = imported;
    const problems = [];
    if (o.phase !== 'command' || o.rng.length) problems.push(`import observation phase ${o.phase}, rng ${o.rng.length}`);
    if (screenKey(o) !== screenKey(straight[k])) problems.push('import screen differs');
    const again = await s2.exportLivesnap();
    const d = firstDiff(portable(again), portable(exported));
    if (d) problems.push(`re-export differs at ${d}`);
    if (diffPrefix) {
        const all = [];
        (function walk(a, b, p) {
            if (all.length > 60 || isDeepStrictEqual(a, b)) return;
            if (!a || !b || typeof a !== 'object' || typeof b !== 'object') { if (p.startsWith(diffPrefix) || diffPrefix.startsWith(p)) all.push(`${p}: got ${JSON.stringify(a)?.slice(0, 90)} want ${JSON.stringify(b)?.slice(0, 90)}`); return; }
            for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[key], b[key], `${p}/${key}`);
        })(portable(again), portable(exported), '');
        console.log(all.filter((l) => l.startsWith(diffPrefix)).map((l) => `    ${l}`).join('\n') || `    (no differences under ${diffPrefix})`);
    }
    for (let i = k; i < Math.min(keys.length, k + follow); i++) {
        const oo = await s2.step(keys[i]);
        const want = straight[i + 1];
        if (screenKey(oo) !== screenKey(want)) { problems.push(`screen differs after key ${i} (${i - k} keys in)`); break; }
        if (!isDeepStrictEqual(oo.rng, want.rng)) { problems.push(`rng differs after key ${i} (${i - k} keys in): ${oo.rng[0]} vs ${want.rng[0]}`); break; }
    }
    await s2.close();
    if (problems.length) { failures++; console.log(`  FAIL ${label}: ${problems.join('; ')}`); await writeFile(`work/reload-${process.pid}-${k}.json`, JSON.stringify(exported)); }
    else console.log(`  ok ${label}`);
}
console.log(`${failures ? 'FAIL' : 'PASS'} ${file}`);
process.exit(failures ? 1 : 0);
