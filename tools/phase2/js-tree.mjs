#!/usr/bin/env node
// js-tree.mjs — build nethack-c/js-tree: the C source the transpiler reads.
//
// It is the kit's reference tree (nethack-c/recorder, without its build
// products) plus our patches in nethack-c/js-patches/, applied in name order.
// The reference tree itself is never patched: it records the C sessions we
// compare against. See tools/c2js/c-root.mjs.
//
//   node tools/phase2/js-tree.mjs
//
// Then re-dump the ASTs of the files the patches touch and rebuild
// (memory: c2js-regen-procedure).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REF = 'nethack-c/recorder/';
const TREE = 'nethack-c/js-tree/';
const PATCHES = 'nethack-c/js-patches';
const LUA_548 = 'nethack-c/recorder-phase1-5.0.0/lib/lua-5.4.8/src';

// rsync keeps the reference's mtimes, so unpatched files keep their cached ASTs.
execFileSync('rsync', ['-a', '--delete', '--exclude', 'install/', '--exclude', '*.o', '--exclude', '*.a',
    '--exclude', 'nethack', '--exclude', 'recover', REF, TREE], { stdio: 'inherit' });

// Lua stays at Phase I's 5.4.8 (the reference moved to 5.5.1): the transpiled
// Lua modules then keep their Phase I bytes. 005-lua-5.4.8.patch adapts nhlua.c.
// After switching Lua versions, re-dump the Lua ASTs with --force: rsync keeps
// the old mtimes, so the AST cache would not notice.
execFileSync('rsync', ['-a', '--delete', '--exclude', '*.o', '--exclude', '*.a',
    `${LUA_548}/`, `${TREE}nhlua/lua/src/`], { stdio: 'inherit' });

const touched = new Set();
for (const name of fs.readdirSync(PATCHES).filter((f) => f.endsWith('.patch')).sort()) {
    const patch = path.join(PATCHES, name);
    execFileSync('patch', ['-p1', '-s', '-d', TREE, '-i', path.resolve(patch)], { stdio: 'inherit' });
    for (const m of fs.readFileSync(patch, 'utf8').matchAll(/^\+\+\+ b\/(\S+)/gm)) touched.add(m[1]);
    console.log(`applied ${name}`);
}
console.log(`patched files: ${[...touched].join(' ') || '(none)'}`);
