#!/usr/bin/env node
// regen.mjs — turn C edits in nethack-c/js-tree into a js-patch and rebuild
// the transpiled engine (memory: c2js-regen-procedure).
//
//   node tools/phase2/regen.mjs [--patch 003-extensions.patch] [--add include/new.h ...] [--no-build]
//
// 1. --patch NAME: edit the C in nethack-c/js-tree first. The patch is
//    rewritten from those edits: for every file it already touches (and each
//    --add file), the diff of the js-tree file against the reference tree
//    (nethack-c/recorder) with only the earlier patches applied. Then the
//    tree is rebuilt from the patches (tools/phase2/js-tree.mjs), which
//    reproduces the edits.
// 2. Every NetHack C file's AST is re-dumped (a header change reaches all of
//    them), with __DATE__/__TIME__ pinned so date.c does not churn.
// 3. The yieldable build, resetify of both trees, isaac64.js restored.
//
// Run it alone: it is one heavy process at a time.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const adds = args.flatMap((a, i) => (a === '--add' ? [args[i + 1]] : []));
const REF = 'nethack-c/recorder', TREE = 'nethack-c/js-tree', PATCHES = 'nethack-c/js-patches';
const run = (cmd, argv, o = {}) => execFileSync(cmd, argv, { stdio: 'inherit', ...o });

const patchName = opt('--patch');
if (patchName) {
    const patchPath = path.join(PATCHES, patchName);
    const old = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : '';
    const files = [...new Set([...[...old.matchAll(/^\+\+\+ b\/(\S+)/gm)].map((m) => m[1]), ...adds])];
    // The base: the reference tree with the patches before this one applied.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'regen-base-'));
    for (const f of files) {
        if (!fs.existsSync(path.join(REF, f))) continue;
        fs.mkdirSync(path.dirname(path.join(base, f)), { recursive: true });
        fs.copyFileSync(path.join(REF, f), path.join(base, f));
    }
    // Earlier patches that touch one of our files apply to the base too (their
    // hunks for files not copied here are rejected, harmlessly).
    for (const p of fs.readdirSync(PATCHES).filter((n) => n.endsWith('.patch') && n < patchName).sort()) {
        const text = fs.readFileSync(path.join(PATCHES, p), 'utf8');
        if (files.some((f) => text.includes(`+++ b/${f}`)))
            spawnSync('patch', ['-p1', '-s', '-f', '-d', base, '-i', path.resolve(PATCHES, p)], { stdio: 'ignore' });
    }
    // The tree has the later patches applied too: diff against a copy with
    // those that touch our files reversed, so this patch keeps only its own.
    const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'regen-mine-'));
    for (const f of files) {
        fs.mkdirSync(path.dirname(path.join(mine, f)), { recursive: true });
        fs.copyFileSync(path.join(TREE, f), path.join(mine, f));
    }
    for (const p of fs.readdirSync(PATCHES).filter((n) => n.endsWith('.patch') && n > patchName).sort().reverse()) {
        const text = fs.readFileSync(path.join(PATCHES, p), 'utf8');
        if (files.some((f) => text.includes(`+++ b/${f}`)))
            spawnSync('patch', ['-p1', '-s', '-R', '-f', '-d', mine, '-i', path.resolve(PATCHES, p)], { stdio: 'ignore' });
    }
    let out = '';
    for (const f of files) {
        const a = path.join(base, f), b = path.join(mine, f);
        out += spawnSync('diff', ['-u', '--label', `a/${f}`, '--label', `b/${f}`, fs.existsSync(a) ? a : '/dev/null', b],
            { encoding: 'utf8' }).stdout;
    }
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(mine, { recursive: true, force: true });
    fs.writeFileSync(patchPath, out);
    console.log(`regen: ${patchPath} rewritten (${files.length} files)`);
}

if (args.includes('--no-build')) process.exit(0);
run(process.execPath, ['tools/phase2/js-tree.mjs']);
const targets = execFileSync(process.execPath, ['-e',
    'import("./tools/c2js/symbols.mjs").then(m=>console.log(m.listTargets().map(t=>t.file).join("\\n")))'],
{ encoding: 'utf8' }).split('\n').filter((f) => f && !f.includes('/nhlua/lua/'));
const env = { ...process.env, SOURCE_DATE_EPOCH: '1796049092' }; // date.c's build date stays "Nov 30 2026 14:31:32"
for (const f of targets) execFileSync(process.execPath, ['tools/c2js/ast-dump.mjs', f, '--force'], { env, stdio: 'ignore' });
console.log(`regen: ${targets.length} ASTs dumped`);
run(process.execPath, ['--max-old-space-size=16384', 'tools/c2js/build.mjs', '--all', '--force'],
    { env: { ...env, C2JS_YIELD: '1', C2JS_BUNDLE: '0' }, stdio: ['ignore', 'ignore', 'inherit'] });
run(process.execPath, ['tools/c2js/resetify.mjs'], { stdio: 'ignore' });
run(process.execPath, ['tools/c2js/resetify.mjs', '--dir', 'js/generated-y'], { stdio: 'ignore' });
run('git', ['checkout', 'js/generated/isaac64.js', 'js/generated-y/isaac64.js']);
run('git', ['diff', '--stat', 'js/generated-y'], { stdio: ['ignore', 'inherit', 'inherit'] });
