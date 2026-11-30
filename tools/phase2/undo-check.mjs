// undo-check.mjs — check undo and redo against straight play (phase2/UNDO.md).
//
//   node tools/phase2/undo-check.mjs <session.json> [--trials N]
//
// Plays segment 0's keys straight through, noting every command boundary.
// Then, per trial, a fresh game plays to boundary i, undoes n moves (`n^Z`,
// or `#undo n`), and must show boundary i-n's screen with rng []; it then
// either replays the same keys forward or redoes (`#redo n`), and every later
// observation must equal straight play's (screen, cursor, PRNG calls).

import { readFile } from 'node:fs/promises';
import { createSession } from '../../phase2-adapter.mjs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const trials = Number(args[args.indexOf('--trials') + 1]) || 6;
const rec = JSON.parse(await readFile(file, 'utf8'));
const seg = rec.segments[0];
const config = { seed: seg.seed, datetime: seg.datetime, tzOffset: seg.tzOffset ?? 0, nethackrc: seg.nethackrc, configfile_path: seg.configfile_path };
const keys = (seg.moves || '').split('');

const screenKey = (o) => JSON.stringify([o.screen.cells, o.screen.cursor, o.turn]);
const memoryStorage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } }; };

// Straight play: obs[k] after k keys; boundaries = key counts where phase is 'command'.
const straight = [];
{
    const { session, observation } = await createSession(config, { storage: memoryStorage() });
    straight.push(observation);
    for (const k of keys) straight.push(await session.step(k));
    await session.close();
}
const boundaries = straight.map((o, i) => (o.phase === 'command' ? i : -1)).filter((i) => i >= 0);
console.log(`${file}: ${keys.length} keys, ${boundaries.length} boundaries`);

let failures = 0;
const fail = (msg) => { failures++; console.log(`  FAIL ${msg}`); };

async function sendAll(session, text) {
    let o;
    for (const k of text.split('')) o = await session.step(k);
    return o;
}

/** Play keys [from, to) and compare each observation with straight play. */
async function followStraight(session, from, to, label) {
    for (let k = from; k < to; k++) {
        const o = await session.step(keys[k]);
        const want = straight[k + 1];
        if (screenKey(o) !== screenKey(want)) return fail(`${label}: screen differs after key ${k}`);
        if (JSON.stringify(o.rng) !== JSON.stringify(want.rng)) return fail(`${label}: rng differs after key ${k} (${o.rng.length} vs ${want.rng.length})`);
    }
}

const end = boundaries.length - 1;
for (let t = 0; t < trials; t++) {
    const bi = Math.max(1, Math.round(((t + 1) * end) / (trials + 1)));
    const n = Math.min(bi, 1 + (t % 4) * 3);
    const useHash = t % 2 === 1;
    const label = `trial ${t}: boundary ${bi}, ${useHash ? `#undo ${n}` : `${n}^Z`}`;
    const t0 = performance.now();
    const { session } = await createSession(config, { storage: memoryStorage() });
    for (let k = 0; k < boundaries[bi]; k++) await session.step(keys[k]);
    const u = await sendAll(session, useHash ? `#undo ${n}\n` : `${n}\x1a`);
    const ms = performance.now() - t0;
    const target = straight[boundaries[bi - n]];
    if (screenKey(u) !== screenKey(target)) fail(`${label}: undo screen is not boundary ${bi - n}'s`);
    else if (u.rng.length || u.animationFrames.length) fail(`${label}: undo observation has rng/frames`);
    if (t % 3 === 2) {
        const r = await sendAll(session, `#redo ${n}\n`);
        if (screenKey(r) !== screenKey(straight[boundaries[bi]])) fail(`${label}: redo screen is not boundary ${bi}'s`);
        await followStraight(session, boundaries[bi], Math.min(keys.length, boundaries[bi] + 40), `${label} after redo`);
    } else {
        await followStraight(session, boundaries[bi - n], Math.min(keys.length, boundaries[bi] + 40), `${label} replay`);
    }
    await session.close();
    console.log(`  ${label}: done (${ms.toFixed(0)} ms to undo point)`);
}
console.log(failures ? `FAIL ${failures}` : 'PASS');
process.exit(failures ? 1 : 0);
