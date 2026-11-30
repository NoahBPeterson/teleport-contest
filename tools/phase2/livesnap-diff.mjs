// livesnap-diff.mjs — export a Livesnap at the kit example's checkpoint and
// list every path where it differs from the reference record, after the
// judge's canonicalization (phase2/run-example.mjs canonicalPortable).
//
//   node tools/phase2/livesnap-diff.mjs [base|quendor] [--max N] [--path prefix]
//   node tools/phase2/livesnap-diff.mjs --session <recorded.session.json> --at <key> [--print /json/pointer]
//
// The second form has no reference record: it plays a corpus game (segment 0)
// to the first command boundary at or after key index --at, exports, checks
// the record against the schema and prints the subtree at --print.
// Several copies may run at once (temp files are per process).
//
// The kit's runner is not a library, so this loads a copy of it with its
// main() call removed and its directory pinned, and exports what it needs.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { createSession } from '../../phase2-adapter.mjs';

const args = process.argv.slice(2);
const which = args.find((a) => !a.startsWith('--')) || 'base';
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const max = Number(opt('--max', 60));
const prefix = opt('--path', '');

const KIT = path.resolve('phase2');
let src = await readFile(path.join(KIT, 'run-example.mjs'), 'utf8');
src = src.replace("const HERE = new URL('./', import.meta.url);", `const HERE = new URL(${JSON.stringify(pathToFileURL(KIT + '/').href)});`)
    .replace(/await main\(\)\.catch[\s\S]*$/, '')
    + '\nexport { canonicalPortable, validateExportedSession };\n';
await mkdir('work', { recursive: true });
const libPath = path.resolve(`work/run-example-lib-${process.pid}.mjs`);
await writeFile(libPath, src);
const kit = await import(pathToFileURL(libPath).href);
await (await import('node:fs/promises')).unlink(libPath);

const readJson = async (rel) => JSON.parse(await readFile(path.join(KIT, rel), 'utf8'));
const example = await readJson('example/session.json');
const schema = await readJson('state/livesnap.schema.json');
const registry = await readJson('state/nethack-5.0.0.json');

const sessionFile = opt('--session', null);
if (sessionFile) {
    const rec = JSON.parse(await readFile(sessionFile, 'utf8'));
    const seg0 = rec.segments[0];
    const at = Number(opt('--at', 1e9));
    const config0 = { seed: seg0.seed, datetime: seg0.datetime, tzOffset: seg0.tzOffset ?? 0, nethackrc: seg0.nethackrc, configfile_path: seg0.configfile_path };
    const mem = new Map();
    const st = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k), key: (i) => [...mem.keys()][i] ?? null, get length() { return mem.size; } };
    let { session, observation: o } = await createSession(config0, { storage: st });
    const keys = (seg0.moves || '').split('');
    let k = 0;
    for (; k < keys.length && (k < at || o.phase !== 'command'); k++) o = await session.step(keys[k]);
    if (o.phase !== 'command') { console.log(`no command boundary at or after key ${at}`); process.exit(1); }
    const rec2 = await session.exportLivesnap();
    await session.close();
    console.log(`exported after ${k} keys, turn ${o.turn}`);
    await writeFile(`work/livesnap-session-${process.pid}.json`, JSON.stringify(rec2, null, 1));
    try { kit.validateExportedSession(rec2, schema, registry); console.log('schema: valid'); }
    catch (e) { console.log(`schema: INVALID ${e.message}`); }
    const pointer = opt('--print', null);
    if (pointer) {
        let v = rec2;
        for (const part of pointer.split('/').filter(Boolean)) v = v?.[part];
        console.log(JSON.stringify(v, null, 1));
    }
    process.exit(0);
}

// Play the segment that ends at the chosen checkpoint, then export.
const cp = example.checkpoints.find((c) => c.record.startsWith(which));
let boundary = 0, seg = null;
for (const s of example.segments) {
    if (boundary + s.keys.length >= cp.boundary && s.config) { seg = s; break; }
    boundary += s.keys.length + 1;
}
const config = { ...seg.config };
if (config.jsModules) {
    config.jsModules = await Promise.all(config.jsModules.map(async (m) => {
        const dir = path.join(KIT, m.source);
        const { readdir } = await import('node:fs/promises');
        const files = {};
        for (const f of await readdir(dir, { recursive: true })) if (/\.(mjs|json)$/.test(f)) files[f] = await readFile(path.join(dir, f), 'utf8');
        return { id: m.id, entry: m.entry, files };
    }));
}
const memory = new Map();
const storage = { getItem: (k) => memory.get(k) ?? null, setItem: (k, v) => memory.set(k, String(v)), removeItem: (k) => memory.delete(k), key: (i) => [...memory.keys()][i] ?? null, get length() { return memory.size; } };
const { session } = await createSession(config, { storage });
for (const k of seg.keys.slice(0, cp.boundary - boundary)) await session.step(k);
const mine = await session.exportLivesnap();
await session.close();
await writeFile(`work/livesnap-${which}-${process.pid}.json`, JSON.stringify(mine, null, 1));

try { kit.validateExportedSession(mine, schema, registry); console.log('schema: valid'); }
catch (e) { console.log(`schema: INVALID ${e.message}`); }

const want = kit.canonicalPortable(await readJson(`example/${cp.record}`), schema);
let got;
try { got = kit.canonicalPortable(mine, schema); } catch (e) { console.log(`canonicalize: ${e.message}`); got = {}; }

// Every differing leaf path, grouped: a missing subtree counts once.
const diffs = [];
(function walk(a, b, p) {
    if (diffs.length > 5000) return;
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    const isObj = (v) => v && typeof v === 'object';
    if (!isObj(a) || !isObj(b) || Array.isArray(a) !== Array.isArray(b)) { diffs.push([p, a, b]); return; }
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[k], b[k], `${p}/${k}`);
})(got, want, '');
const shown = diffs.filter(([p]) => p.startsWith(prefix));
const brief = (v) => { const s = JSON.stringify(v); return s === undefined ? '(missing)' : s.length > 120 ? s.slice(0, 117) + '...' : s; };
for (const [p, a, b] of shown.slice(0, max)) console.log(`${p}\n    got  ${brief(a)}\n    want ${brief(b)}`);
const bySection = {};
for (const [p] of diffs) { const k = p.split('/').slice(0, 5).join('/'); bySection[k] = (bySection[k] || 0) + 1; }
console.log(`\n${diffs.length} differing paths${diffs.length > 5000 ? '+' : ''}`);
for (const [k, n] of Object.entries(bySection).sort((x, y) => y[1] - x[1]).slice(0, 25)) console.log(`  ${String(n).padStart(5)} ${k}`);
