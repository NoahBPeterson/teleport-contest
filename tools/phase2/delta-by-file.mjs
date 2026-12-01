// delta-by-file.mjs — the judge's Delta Efficiency bytes, per file and per
// directory (comment-stripped, whitespace-normalized added bytes, as
// phase2/score-diff.mjs counts them in total).
//
//   node tools/phase2/delta-by-file.mjs [BASELINE=748bd548] [--top N]

import { execFileSync } from 'node:child_process';
import { computeFileNormalizedDelta } from '../../phase2/diff/code-delta.mjs';

const args = process.argv.slice(2);
const base = args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a)) || '748bd548d025462855f717185cad12cb8ab421e5';
const top = Number(args[args.indexOf('--top') + 1]) || 40;
const git = (...a) => execFileSync('git', a, { maxBuffer: 1 << 30 });
const sources = [...JSON.parse(git('show', 'HEAD:package.json')).phase2.sources, 'phase2-adapter.mjs'];
const changed = git('diff', '--name-only', base, 'HEAD', '--', ...sources).toString().split('\n').filter(Boolean);
const blob = (rev, p) => { try { return git('show', `${rev}:${p}`); } catch { return null; } };

const rows = [];
for (const p of changed) {
    const d = computeFileNormalizedDelta({ path: p, beforeBytes: blob(base, p), afterBytes: blob('HEAD', p) });
    if (d.addedNormalizedBytes) rows.push([p, d.addedNormalizedBytes]);
}
rows.sort((a, b) => b[1] - a[1]);
const total = rows.reduce((s, r) => s + r[1], 0);
const byDir = {};
for (const [p, n] of rows) { const d = p.split('/').slice(0, p.startsWith('js/phase2') ? 3 : 2).join('/'); byDir[d] = (byDir[d] || 0) + n; }
console.log(`total ${total}`);
for (const [d, n] of Object.entries(byDir).sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(8)}  ${d}/`);
console.log('');
for (const [p, n] of rows.slice(0, top)) console.log(`${String(n).padStart(8)}  ${p}`);
