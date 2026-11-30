// dungeon.mjs — the global document's dungeon (FIELDS.md 11.1), knowledge
// (11.2), progress (11.3), static overlays (11.4), script state (11.5) and
// tutorial state (11.6).

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = [];

export function dungeonState(ctx) { return {}; }
export function knowledgeState(ctx) { return {}; }
export function progressState(ctx) { return {}; }
export function staticOverlays(ctx) { return {}; }
export function scriptState(ctx) { return {}; }
/** The tutorial record, or null when the game has none. */
export function tutorialState(ctx) { return null; }
