// export.mjs — Livesnap export: the running game as a portable save record
// (phase2/state/FIELDS.md, format `mazes-phase2-session-3`).
//
// A record is an envelope (the launch config and the undo setting) around a
// `nethack-livesnap-bundle-1` game bundle: a manifest plus parts. The parts
// are one global document (hero, dungeon, knowledge, RNG, ...), one document
// per generated level (map, rooms, monsters, objects, ...) and a presentation
// document (what the terminal shows).
//
// This file assembles the record; each section is written by its own module,
// reading the game's C state through a CState (c-state.mjs):
//   global-core.mjs  identity, time, RNG, player, flags, command context, history
//   hero.mjs         the hero
//   entities.mjs     which entities each document holds, traps, timers, light sources..., and their order
//   objects.mjs      one object's record; monsters.mjs one monster's record
//   level.mjs        a level document's map, rooms, doors and level flags
//   dungeon.mjs      dungeon layout, knowledge, progress, overlays, script state
//   presentation.mjs the presentation document

import { CState } from './c-state.mjs';
import * as core from './global-core.mjs';
import * as hero from './hero.mjs';
import * as entities from './entities.mjs';
import * as objects from './objects.mjs';
import * as monsters from './monsters.mjs';
import * as levelModule from './level.mjs';
import { levelDocument, currentLedger, savedLedgers, withLevelLoaded } from './level.mjs';
import * as dungeon from './dungeon.mjs';
import * as presentationModule from './presentation.mjs';
import { presentationDocument } from './presentation.mjs';
import { objectKey } from './objects.mjs';
import { monsterKey } from './monsters.mjs';
import { withNativeBranchName, addModuleRecords } from './modules.mjs';

/** Every section module; each lists the C modules it calls into as C_MODULES. */
const SECTIONS = [core, hero, entities, objects, monsters, levelModule, dungeon, presentationModule];

/** The ruleset every record names (FIELDS.md 2.2): the reference writes these three fields only. */
export const RULESET = { name: 'NetHack', variant: 'upstream', version: '5.0.0' };

const GLOBAL_FORMAT = 'nethack-livesnap-global-1';
const LEVEL_FORMAT = 'nethack-livesnap-level-1';
const PRESENTATION_FORMAT = 'nethack-livesnap-presentation-1';

/**
 * Export the game a session is playing. Only legal at a command boundary.
 * @param {import('../session.mjs').GameSession} session
 */
export async function exportLivesnap(session) {
    // Extension modules: the branch keeps its native name; their records are added last (modules.mjs).
    return withNativeBranchName(session, async () => {
        const { record, cs } = await exportGame(session);
        return addModuleRecords(session, record, { object: (i) => objectKey(cs, i), monster: (i) => monsterKey(cs, i) });
    });
}

async function exportGame(session) {
    const cs = await CState.open(session.graph, [...new Set(SECTIONS.flatMap((m) => m.C_MODULES ?? []))]);
    const ctx = { cs, session };

    const ledger = currentLedger(ctx);
    ctx.currentLedger = ledger; // the hero's level, while inactive ones are loaded in turn
    const levelId = `level:${ledger}`;
    const levelPart = (n) => ({
        format: LEVEL_FORMAT, partId: `level:${n}`, schemaVersion: 1, ruleset: RULESET,
        ...levelDocument(ctx, n),
        entities: entities.levelEntities(ctx, n),
        ordering: entities.levelOrdering(ctx, n),
    });
    const level = levelPart(ledger);

    const global = {
        format: GLOBAL_FORMAT, partId: 'global', schemaVersion: 1, ruleset: RULESET,
        identity: core.identityState(ctx),
        time: core.timeState(ctx),
        rng: core.rngState(ctx),
        player: core.playerIdentity(ctx),
        gameplayFlags: core.gameplayFlags(ctx),
        hero: hero.heroRecord(ctx),
        entities: entities.globalEntities(ctx),
        ordering: entities.globalOrdering(ctx),
        scheduler: core.scheduler(ctx),
        dungeon: dungeon.dungeonState(ctx),
        knowledge: dungeon.knowledgeState(ctx),
        progress: dungeon.progressState(ctx),
        staticOverlays: dungeon.staticOverlays(ctx),
        scriptState: dungeon.scriptState(ctx),
        commandContext: core.commandContext(ctx),
        history: core.historyState(ctx),
        extensions: {},
    };
    const levels = { [levelId]: level };
    addInactiveLevels(ctx, global, levels, levelPart);
    const tutorial = dungeon.tutorialState(ctx);
    if (tutorial) global.tutorial = tutorial;

    const presentation = {
        format: PRESENTATION_FORMAT, partId: 'presentation', schemaVersion: 1,
        ...presentationDocument(ctx),
    };

    const moves = global.time.moves;
    const manifest = {
        format: 'nethack-livesnap-manifest-1',
        schemaVersion: 1,
        profile: 'continuous',
        ruleset: RULESET,
        gameId: global.identity.gameId,
        generation: String(session.history.cur + 1),
        checkpoint: {
            kind: 'top-level-command-boundary',
            moves,
            inputSequence: moves,
            turnSequence: moves,
        },
        currentLevel: levelId,
        global: { partId: 'global', format: GLOBAL_FORMAT },
        levels: Object.values(levels).map((l) => ({ levelId: l.levelId, part: { partId: l.levelId, format: LEVEL_FORMAT }, roomOrder: l.roomOrder })),
        presentation: { partId: 'presentation', format: PRESENTATION_FORMAT },
        requirements: [],
        extensions: {},
    };

    return { cs, record: {
        format: 'mazes-phase2-session-3',
        config: recordConfig(session.config),
        settings: { historyEnabled: session.undoEnabled() },
        game: {
            format: 'nethack-livesnap-bundle-1',
            schemaVersion: 1,
            manifest,
            parts: { global, ...levels, presentation },
        },
    } };
}

/**
 * Add a part for every inactive level that has a level file, read in turn
 * into the live level structures and put back (level.mjs withLevelLoaded),
 * and the global records that belong to it: its timers, and its batches of
 * the timer queue, the light-source order and the shop-bill objects, each
 * appended after the current level's in ascending ledger order (FIELDS.md 10.2, 10.3).
 */
function addInactiveLevels(ctx, global, levels, levelPart) {
    const { timers, objects } = global.entities, queue = global.scheduler.timerQueue, order = global.ordering;
    // The current level's own timers and light sources, flagged in list order.
    const local = {
        timers: queue.map((id) => timers[id].kind === 'level' || timers[id].target.$ref.startsWith('level:')),
        lights: order.lightSources.map((r) => r.$ref.startsWith('level:')),
    };
    for (const n of savedLedgers(ctx)) {
        withLevelLoaded(ctx, n, local, () => {
            const id = `level:${n}`, known = new Set(queue);
            levels[id] = levelPart(n);
            const more = entities.globalEntities(ctx), ordering = entities.globalOrdering(ctx);
            Object.assign(timers, more.timers);
            Object.assign(objects, more.objects);
            queue.push(...savedOrder(core.scheduler(ctx).timerQueue.filter((t) => !known.has(t)), (t) => timers[t].deadline));
            order.lightSources.push(...ordering.lightSources.filter((r) => r.$ref.startsWith(`${id}#`)));
            order.billObjects.push(...ordering.billObjects);
        });
    }
}

/**
 * A level's timers in its saved order: getlev() inserts each saved timer in
 * front of those with an equal deadline (timeout.c insert_timer()), so the
 * loaded order has every run of equal deadlines reversed.
 */
function savedOrder(ids, deadline) {
    const out = [];
    for (let i = 0, j; i < ids.length; i = j) {
        for (j = i; j < ids.length && deadline(ids[j]) === deadline(ids[i]); j++);
        out.push(...ids.slice(i, j).reverse());
    }
    return out;
}

/** The launch config as a record keeps it (FIELDS.md section 0, `config`). */
function recordConfig(config) {
    const out = {
        seed: config.seed,
        datetime: config.datetime,
        tzOffset: config.tzOffset ?? 0,
        nethackrc: config.nethackrc,
    };
    if (config.unix_username !== undefined) out.unix_username = config.unix_username;
    if (config.configfile_path !== undefined) out.configfile_path = config.configfile_path;
    // jsModules: only the enabled modules, and the key only when there is one
    // (added afterwards by modules.mjs addModuleRecords). historyLimit: never.
    return out;
}
