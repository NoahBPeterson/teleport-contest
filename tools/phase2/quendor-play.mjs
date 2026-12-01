// quendor-play.mjs — drive a Quendor game by keys, for smoke playthroughs of
// its levels (docs/EXTENSIONS-PLAN.md §11 "Smoke playthroughs").
//
//   node tools/phase2/quendor-play.mjs <keys-file.json | -k 'keys'> [--screens] [--state] [--reload]
//
// keys: a JSON array of entries, or a -k string (JSON escapes: "\n",
// "\u0016" for ^V). An entry is a string of keys, {"tp": [x, y]} (wizard
// ^T to that square, steering the cursor from the hero's), {"show": 1}
// (print the screen) or {"state": "key"} (print a module state value). Prints every
// extension-host error (console.error), the final screen, optionally the
// screen after each entry (--screens) and the module state (--state);
// --reload checks export -> import -> export idempotence at the end.

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createSession, importLivesnap } from '../../phase2-adapter.mjs';

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const kIdx = args.indexOf('-k');
const entries = kIdx >= 0 ? [JSON.parse(`"${args[kIdx + 1]}"`)] : JSON.parse(await readFile(args.find((a) => !a.startsWith('-')), 'utf8'));

const files = {};
const walk = async (d, rel) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(join(d, e.name), r);
        else if (r.endsWith('.mjs') || r === 'module.json') files[r] = await readFile(join(d, e.name), 'utf8');
    }
};
await walk('phase2/extensions/quendor', '');
const config = {
    seed: Number(process.env.SEED ?? 2026), datetime: '20260115120000', tzOffset: 0,
    nethackrc: 'OPTIONS=role:Valkyrie,race:human,gender:female\nOPTIONS=playmode:debug,!tutorial,!autopickup,!mail,pettype:none\nOPTIONS=suppress_alert:3.4.3\nOPTIONS=!tips\nOPTIONS=mods:quendor\n',
    jsModules: [{ id: 'quendor', entry: 'index.mjs', files }],
};
const errors = [];
const origError = console.error;
console.error = (...a) => { errors.push(a.map((x) => (x?.stack ?? String(x))).join(' ')); origError(...a); };
const memoryStorage = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i] ?? null, get length() { return m.size; } }; };
const text = (o) => o.screen.cells.map((r) => r.map((c) => c.ch).join('').replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');

const { session, observation } = await createSession(config, { storage: memoryStorage() });
let obs = observation;
/** Keys moving the getpos cursor from (fx, fy) to (tx, ty): HJKL by 8, hjkl by 1. */
const steer = (fx, fy, tx, ty) => {
    let keys = '';
    for (let d = tx - fx; d; d -= Math.sign(d) * Math.min(Math.abs(d), Math.abs(d) >= 8 ? 8 : 1)) keys += Math.abs(d) >= 8 ? (d > 0 ? 'L' : 'H') : (d > 0 ? 'l' : 'h');
    for (let d = ty - fy; d; d -= Math.sign(d) * Math.min(Math.abs(d), Math.abs(d) >= 8 ? 8 : 1)) keys += Math.abs(d) >= 8 ? (d > 0 ? 'J' : 'K') : (d > 0 ? 'j' : 'k');
    return keys;
};
const moduleState = async () => (await session.exportLivesnap()).game.parts.global.extensions['ai.mazesofmenace.phase2.modules.v1'].moduleState.quendor;
/** Send one key; a --More-- after it is dismissed, and every top line is logged. */
const press = async (k) => {
    obs = await session.step(k);
    for (let n = 0; n < 50; n++) {
        const top = obs.screen.cells.slice(0, 3).map((r) => r.map((c) => c.ch).join('').trimEnd()).filter(Boolean).join(' / ');
        if (top && top !== lastTop) console.log(`  msg: ${top}`);
        lastTop = top;
        if (/Die\? \[yn\]/.test(top)) { obs = await session.step('n'); continue; } // debug mode: live on
        if (!/--More--/.test(top)) break;
        obs = await session.step(' ');
    }
};
let lastTop = '';
for (const e of entries) {
    if (typeof e === 'string') for (const k of [...e]) await press(k);
    else if (e.tp) {
        if (obs.screen.cursor.row === 0) await press('\u0012'); // ^R: the cursor back on the hero
        const [hx, hy] = [obs.screen.cursor.col + 1, obs.screen.cursor.row - 1]; // at a command the cursor is on the hero (map column x is screen column x - 1)
        for (const k of ['\u0014', ...steer(hx, hy, ...e.tp), '.']) await press(k);
    } else if (e.state) console.log(`state ${e.state} = ${JSON.stringify((await moduleState())[e.state])}`);
    if (e.show || flag('--screens')) console.log(`--- after ${JSON.stringify(e)} phase=${obs.phase} turn=${obs.turn}\n${text(obs)}`);
}
console.log(`=== final phase=${obs.phase} turn=${obs.turn}\n${text(obs)}`);
const rec = obs.phase === "command" ? await session.exportLivesnap() : null;
if (!rec) { await session.close(); console.log(errors.length ? `ERRORS ${errors.length}` : "no host errors"); process.exit(0); }
if (flag('--state')) console.log(JSON.stringify(rec.game.parts.global.extensions['ai.mazesofmenace.phase2.modules.v1'].moduleState.quendor));
await session.close();
if (flag('--reload')) {
    const { session: s2 } = await importLivesnap(structuredClone(rec), { ...rec.config }, { storage: memoryStorage() });
    const again = await s2.exportLivesnap();
    await s2.close();
    const strip = (r) => { const g = structuredClone(r.game); for (const f of ['gameId', 'generation', 'producer', 'integrity', 'meta', 'presentation']) delete g.manifest[f];
        delete g.manifest.checkpoint?.inputSequence; delete g.manifest.checkpoint?.turnSequence; delete g.parts.global?.identity?.gameId; delete g.parts.global?.time?.turnSequence; return g; };
    const diff = (a, b, p = '') => { if (isDeepStrictEqual(a, b)) return null; if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return `${p}: ${JSON.stringify(a)?.slice(0, 100)} vs ${JSON.stringify(b)?.slice(0, 100)}`;
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = diff(a[k], b[k], `${p}/${k}`); if (d) return d; } return null; };
    const d = diff(strip(again), strip(rec));
    console.log(d ? `RELOAD DIFFERS ${d}` : 'reload ok');
}
console.log(errors.length ? `ERRORS ${errors.length}` : 'no host errors');
