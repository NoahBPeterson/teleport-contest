// c-vs-js.mjs — replay C-recorded sessions (scripts/record-session.mjs output,
// v5 segments) through phase2-adapter.mjs and compare every step's screen,
// cursor and PRNG calls with the recording.
//
//   node tools/phase2/c-vs-js.mjs <recorded.session.json>... [--show N] [--quiet]
//
// Each segment is one game: createSession(config) then step(key) per key.
// Exit code 1 when any session differs.

import { readFile } from 'node:fs/promises';
import { createSession } from '../../phase2-adapter.mjs';
import { decodeFrame } from '../../js/phase2/screen.mjs';

const args = process.argv.slice(2);
const files = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] || '').startsWith('--show'));
const showI = args.indexOf('--show');
const show = showI >= 0 ? Number(args[showI + 1]) : 2;
const quiet = args.includes('--quiet');

const rowText = (cells) => cells.map((c) => c.ch).join('').replace(/\s+$/, '');
const canon = (r) => r.replace(/\s*@.*$/, '').replace(/^\d+\s+/, '').replace(/\s+/g, '');

function memoryStorage() {
    const m = new Map();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } };
}

let anyBad = false;
for (const file of files) {
  try {
    const rec = JSON.parse(await readFile(file, 'utf8'));
    let steps = 0, screenOk = 0, rngOk = 0, firstRng = null, shown = 0;
    const storage = memoryStorage();
    for (const [si, seg] of rec.segments.entries()) {
        const config = { seed: seg.seed, datetime: seg.datetime, tzOffset: seg.tzOffset ?? 0, nethackrc: seg.nethackrc, configfile_path: seg.configfile_path, unix_username: seg.unix_username };
        let { session, observation } = await createSession(config, { storage });
        const keys = (seg.moves || '').split(''); // one key per UTF-16 unit, as the recorder sends them
        for (const [k, step] of seg.steps.entries()) {
            if (k > keys.length) break; // a recording with more steps than keys
            const obs = k === 0 ? observation : await session.step(keys[k - 1]);
            const cur = step.cursor || [0, 0, 1];
            const want = decodeFrame(step.screen, cur[0], cur[1]);
            steps++;
            const badRows = [];
            for (let r = 0; r < 24; r++) {
                if (obs.screen.cells[r].some((c, x) => { const w = want.cells[r][x]; return c.ch !== w.ch || c.color !== w.color || c.attr !== w.attr; })) badRows.push(r);
            }
            const curBad = obs.screen.cursor.row !== want.cursor.row || obs.screen.cursor.col !== want.cursor.col;
            if (!badRows.length && !curBad) screenOk++;
            const wantRng = (step.rng || []).map(canon).filter((x) => /^(rn2|rnd|rn1|rnl|rne|rnz|d)\(/.test(x));
            const rngSame = wantRng.length === obs.rng.length && wantRng.every((x, i) => x === obs.rng[i]);
            if (rngSame) rngOk++;
            else if (!firstRng) {
                const i = wantRng.findIndex((x, j) => x !== obs.rng[j]);
                firstRng = `seg ${si} step ${k} key ${JSON.stringify(keys[k - 1])}: call #${i} want ${wantRng[i]} got ${obs.rng[i]} (lens ${wantRng.length}/${obs.rng.length})`;
            }
            if ((badRows.length || curBad) && shown++ < show && !quiet) {
                console.log(`--- ${file} seg ${si} step ${k} key ${JSON.stringify(keys[k - 1])}: rows ${badRows.join(',')}${curBad ? ` cursor got ${obs.screen.cursor.row},${obs.screen.cursor.col} want ${want.cursor.row},${want.cursor.col}` : ''}`);
                for (const r of badRows.slice(0, 5)) {
                    console.log(`  got  ${String(r).padStart(2)}|${rowText(obs.screen.cells[r])}\n  want ${String(r).padStart(2)}|${rowText(want.cells[r])}`);
                    const x = obs.screen.cells[r].findIndex((c, i) => JSON.stringify(c) !== JSON.stringify(want.cells[r][i]));
                    console.log(`       col ${x}: got ${JSON.stringify(obs.screen.cells[r][x])} want ${JSON.stringify(want.cells[r][x])}`);
                }
            }
        }
        // Keys after the last recorded step (the C process exited on them,
        // e.g. the `y` that confirms a save) still have to reach our game.
        for (let k = seg.steps.length; k <= keys.length; k++) await session.step(keys[k - 1]);
        await session.close();
    }
    const ok = screenOk === steps && rngOk === steps;
    if (!ok) anyBad = true;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${file}: screens ${screenOk}/${steps}, rng ${rngOk}/${steps}${firstRng ? `; first rng diff ${firstRng}` : ''}`);
  } catch (e) {
    anyBad = true;
    console.log(`FAIL ${file}: ${e.stack || e}`);
  }
}
process.exit(anyBad ? 1 : 0);
