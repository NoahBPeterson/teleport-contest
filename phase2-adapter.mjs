// phase2-adapter.mjs — the judge's entry point (phase2/README.md).
//
// createSession() starts a game; importLivesnap() resumes a saved one. Both
// return { session, observation }, and session.step(key) returns the next
// observation. The game itself lives in js/phase2/session.mjs.

import { GameSession } from './js/phase2/session.mjs';

/** Start a new game from a launch config. */
export async function createSession(config, context = {}) {
    const { session, observation } = await GameSession.launch(config, context);
    return { session: judgeFacing(session), observation };
}

/** Resume a Livesnap record (js/phase2/livesnap/import.mjs). */
export async function importLivesnap(record, config, context = {}) {
    const { session, observation } = await GameSession.resume(record, config, context);
    return { session: judgeFacing(session), observation };
}

/** The methods the judge may call, and nothing else. */
function judgeFacing(session) {
    return {
        step: (key) => session.step(key),
        exportLivesnap: () => session.exportLivesnap(),
        close: () => session.close(),
    };
}
