// rerecord-corpus.mjs — re-record Phase I session files with the Phase II C
// recorder (nethack-c/recorder), one at a time, so tools/phase2/c-vs-js.mjs
// can compare our JS against the new C.
//
//   node tools/phase2/rerecord-corpus.mjs <outDir> <in.session.json>...
//
// Each segment gets an explicit tzOffset (240 = UTC-4, the zone Phase I's
// harness assumed) so C and JS agree on the clock without the old DST pin,
// the rc file gets a fixed path, and any `mods:` option is dropped (the C recorder does not know it).
// Recordings must stay sequential: parallel runs share one install.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

const [outDir, ...inputs] = process.argv.slice(2);
if (!outDir || !inputs.length) {
    console.error('usage: rerecord-corpus.mjs <outDir> <in.session.json>...');
    process.exit(2);
}
await mkdir(outDir, { recursive: true });
const RECORD = path.resolve('scripts/record-session.mjs');

let ok = 0, failed = 0;
for (const file of inputs) {
    const rec = JSON.parse(await readFile(file, 'utf8'));
    for (const seg of rec.segments || []) {
        if (!Number.isInteger(seg.tzOffset)) seg.tzOffset = 240;
        // A fixed home, so the rc path NetHack prints (`O` help, rc errors)
        // is the same for C and JS; /home is not writable on macOS.
        seg.configfile_path ??= '/tmp/rodney/.nethackrc';
        if (typeof seg.nethackrc === 'string') {
            seg.nethackrc = seg.nethackrc.split('\n').filter((l) => !/^\s*OPTIONS\s*=\s*mods:/i.test(l))
                .map((l) => l.replace(/(^|,)\s*mods:[^,]*/gi, '')).join('\n');
        }
    }
    const out = path.join(outDir, path.basename(file));
    const tmpIn = path.join(os.tmpdir(), `rerecord-${process.pid}.json`);
    await writeFile(tmpIn, JSON.stringify(rec));
    const r = spawnSync(process.execPath, [RECORD, tmpIn, out], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
    if (r.status === 0) ok++;
    else { failed++; console.log(`FAIL ${file}: ${(r.stderr || '').trim().split('\n').slice(-2).join(' | ')}`); }
}
console.log(`recorded ${ok}, failed ${failed}`);
