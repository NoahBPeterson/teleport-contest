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

/** Resume a Livesnap record. Not implemented yet: refuse rather than guess. */
export async function importLivesnap(record, config, context = {}) {
    throw new Error('importLivesnap: Livesnap import is not implemented yet');
}

/** The methods the judge may call, and nothing else. */
function judgeFacing(session) {
    return {
        step: (key) => session.step(key),
        exportLivesnap: async () => { throw new Error('exportLivesnap: not implemented yet'); },
        close: () => session.close(),
    };
}
