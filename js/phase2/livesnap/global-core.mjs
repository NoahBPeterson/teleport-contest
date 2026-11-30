// global-core.mjs — the global document's core sections (phase2/state/FIELDS.md):
// identity (4.2), time (4.3), RNG (4.4), player identity (4.5), gameplay flags
// (4.6), scheduler (10.3), command context (12.1) and history (12.2).
//
// Each function takes the export context {cs, session} (cs: a CState,
// c-state.mjs) and returns that section's record.

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = [];

export function identityState(ctx) { return {}; }
export function timeState(ctx) { return {}; }
export function rngState(ctx) { return {}; }
export function playerIdentity(ctx) { return {}; }
export function gameplayFlags(ctx) { return {}; }
export function scheduler(ctx) { return {}; }
export function commandContext(ctx) { return {}; }
export function historyState(ctx) { return {}; }
