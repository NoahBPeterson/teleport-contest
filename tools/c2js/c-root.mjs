// c-root.mjs — which NetHack C source tree the transpiler reads.
//
// nethack-c/recorder is the kit's reference build (gitignored, built by
// nethack-c/build-recorder.sh); it must stay exactly the reference, since it
// records the sessions we compare against. Our own C changes for the JS port
// (Phase II hooks: extensions, undo conduct) are patches in nethack-c/js-patches/,
// applied to a copy of it, nethack-c/js-tree (tools/phase2/js-tree.mjs).
// The transpiler reads that copy when it exists; C2JS_C_ROOT overrides.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const JS_TREE = path.join(repoRoot, 'nethack-c/js-tree');

export const C_ROOT = process.env.C2JS_C_ROOT
    ? path.resolve(repoRoot, process.env.C2JS_C_ROOT)
    : (fs.existsSync(JS_TREE) ? JS_TREE : path.join(repoRoot, 'nethack-c/recorder'));
