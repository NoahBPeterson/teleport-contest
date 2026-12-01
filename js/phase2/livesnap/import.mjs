// import.mjs — Livesnap import: resume a game from a portable save record
// (phase2/state/FIELDS.md; the inverse of export.mjs).
//
// There is no way to build a NetHack game "from nothing", so import boots an
// ordinary game with the record's own config, stops it at its first command
// prompt, and then overwrites every piece of its state from the record:
//
//   1. boot     the record's config, plus options that make the boot reach the
//               command prompt with no keys (the character fully chosen, no
//               legacy text, no tutorial question); the record's own flags
//               replace those options again in step 2
//   2. core     gameplay flags, player identity, identity counters, time,
//               command context, history (global-core.mjs)
//   3. dungeon  dungeon layout, knowledge, progress, overlays (dungeon.mjs)
//   4. entities every object and monster of every part is created first, so
//               that references between them resolve (entities.mjs), then
//               filled in (objects.mjs, monsters.mjs)
//   5. levels   each level other than the hero's is built in the live level
//               structures and saved to its level file, as NetHack does when
//               the hero leaves a level; then the hero's level is built
//               (level.mjs, entities.mjs)
//   6. hero     the hero (hero.mjs)
//   7. screen   message window and the map as the player saw it
//               (presentation.mjs), then a full redraw
//   8. rng      last, so nothing above can disturb the random streams
//
// Section restorers share `ctx`: {cs, session, record, parts, refs}, where
// refs.objects / refs.monsters map record ids ("object:47") to the C structs
// created for them, and refs.ledger(levelId) gives a level's ledger number.

import { CState } from './c-state.mjs';
import * as core from './global-core.mjs';
import * as hero from './hero.mjs';
import * as entities from './entities.mjs';
import * as objects from './objects.mjs';
import * as monsters from './monsters.mjs';
import * as level from './level.mjs';
import * as dungeon from './dungeon.mjs';
import * as presentation from './presentation.mjs';

const SECTIONS = [core, hero, entities, objects, monsters, level, dungeon, presentation];

/** Launch-config keys a record stores (FIELDS.md section 0, `config`). */
const LAUNCH_KEYS = ['seed', 'datetime', 'tzOffset', 'nethackrc', 'unix_username', 'configfile_path'];

/**
 * The config an import plays with: the caller's, which must agree with the
 * record's (refuse otherwise), or the record's own.
 */
export function importConfig(record, config) {
    if (!record || record.format !== 'mazes-phase2-session-3' || record.game?.schemaVersion !== 1) {
        throw new Error('importLivesnap: not a mazes-phase2-session-3 record');
    }
    if (!config) return { ...record.config };
    for (const k of LAUNCH_KEYS) {
        const want = k === 'tzOffset' ? (record.config[k] ?? 0) : record.config[k];
        const got = k === 'tzOffset' ? (config[k] ?? 0) : config[k];
        if (want !== got) throw new Error(`importLivesnap: config.${k} differs from the record's`);
    }
    // Modules the record enabled must be configured, in order, with the same bytes.
    const enabled = record.config.jsModules ?? [];
    const configured = config.jsModules ?? [];
    // The record's modules must be configured, in the same order, with the same files.
    const sameFiles = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
    let last = -1;
    for (const m of enabled) {
        const i = configured.findIndex((x) => x.id === m.id), c = configured[i];
        if (!c || c.entry !== m.entry || !sameFiles(c.files ?? {}, m.files ?? {}) || i < last)
            throw new Error(`importLivesnap: module ${m.id} is not configured as the record has it`);
        last = i;
    }
    return config;
}

/** The rc the import boots with: the record's, then the options that make boot reach the prompt. */
export function bootRc(record) {
    const p = record.game.parts.global.player;
    const opts = ['!legacy', '!tutorial', `name:${p.name}`, `role:${p.role}`, `race:${p.race}`,
        `gender:${p.gender}`, `align:${p.alignment}`];
    // NetHack refuses a compound option given twice, so take these out of the
    // record's own OPTIONS lines first (a line left empty keeps its number).
    const ours = /^\s*!?(name|role|race|gender|align|legacy|tutorial)\b/i;
    const rc = record.config.nethackrc.split('\n').map((line) => {
        const m = /^(\s*OPTIONS\s*[=:]\s*)(.*)$/i.exec(line);
        if (!m) return line;
        const kept = m[2].split(',').filter((o) => !ours.test(o));
        return kept.length ? m[1] + kept.join(',') : '';
    }).join('\n');
    return `${rc}\nOPTIONS=${opts.join(',')}\n`;
}

/** The rc's `legacy` option: the last `legacy` / `!legacy` given, on by default. */
function rcLegacy(rc) {
    let on = true;
    for (const m of rc.matchAll(/^\s*OPTIONS\s*[=:](.*)$/gim)) {
        for (const o of m[1].split(',')) if (/^\s*!?legacy\s*$/i.test(o)) on = !o.trim().startsWith('!');
    }
    return on;
}

/**
 * Overwrite the booted game's state from the record (steps 2-8 above).
 * @param {import('../session.mjs').GameSession} session  booted, at its first command prompt
 */
export async function restoreRecord(session, record) {
    const cs = await CState.open(session.graph, [...new Set(['vision', ...SECTIONS.flatMap((m) => m.C_MODULES ?? [])])]);
    const parts = record.game.parts;
    const ctx = {
        cs, session, record, parts,
        refs: { objects: new Map(), monsters: new Map(), ledger: (levelId) => Number(levelId.split(':')[1]) },
    };
    const current = record.game.manifest.currentLevel;
    const levelIds = record.game.manifest.levels.map((l) => l.levelId);

    core.restoreCore(ctx);
    // The record does not carry `legacy`: it is the rc's (FIELDS.md 4.6), which
    // the boot overrode to skip the legacy text.
    cs.setI8(cs.decl.flags, cs.FLD.flag_legacy, rcLegacy(record.config.nethackrc) ? 1 : 0);
    dungeon.restoreDungeon(ctx);
    entities.createEntities(ctx);
    for (const id of levelIds) {
        if (id === current) continue;
        level.restoreLevel(ctx, parts[id]);
        entities.placeLevelEntities(ctx, parts[id]);
        await level.saveLevelFile(ctx, parts[id]);
    }
    level.restoreLevel(ctx, parts[current]);
    entities.placeLevelEntities(ctx, parts[current]);
    entities.placeGlobalEntities(ctx);
    hero.restoreHero(ctx);
    // What blocks sight (walls, doors, boulders) is cached per level; rebuild it
    // for the restored level and hero before anything is drawn.
    cs.run(cs.c.vision.vision_reset());
    await presentation.restorePresentation(ctx);
    core.restoreRng(ctx);
}
