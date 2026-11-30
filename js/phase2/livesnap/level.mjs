// level.mjs — a level document (phase2/state/FIELDS.md 8): identity, map
// columns and hero memory, rooms, doors, level flags, hero track, arrival and
// special-level state. Its entities and ordering come from entities.mjs.

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = ['dungeon'];

/** The hero's level as a ledger number: ledger_no(&u.uz). */
export function currentLedger({ cs }) {
    return cs.c.dungeon.ledger_no(cs.at(cs.decl.u, cs.FLD.you_uz));
}

/** Everything of a level document but format/partId/schemaVersion/ruleset, entities and ordering. */
export function levelDocument(ctx, ledger) { return { levelId: `level:${ledger}`, roomOrder: [] }; }
