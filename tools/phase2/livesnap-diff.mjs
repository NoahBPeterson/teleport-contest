// livesnap-diff.mjs — export a Livesnap at the kit example's checkpoint and
// list every path where it differs from the reference record, after the
// judge's canonicalization (phase2/run-example.mjs canonicalPortable).
//
//   node tools/phase2/livesnap-diff.mjs [base|quendor] [--max N] [--path prefix] [--show]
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
const libPath = path.resolve('work/run-example-lib.mjs');
await writeFile(libPath, src);
const kit = await import(pathToFileURL(libPath).href);

const readJson = async (rel) => JSON.parse(await readFile(path.join(KIT, rel), 'utf8'));
const example = await readJson('example/session.json');
const schema = await readJson('state/livesnap.schema.json');
const registry = await readJson('state/nethack-5.0.0.json');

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
await writeFile(`work/livesnap-${which}.json`, JSON.stringify(mine, null, 1));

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
