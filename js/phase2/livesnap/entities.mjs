// entities.mjs — monsters (FIELDS.md 6), objects (7), the other level entities
// (9: traps, engravings, stairs, light sources, timers, long worms, regions,
// ...), the global entity collections and both documents' ordering records
// (8.4, 10.1, 10.2).

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = [];

/** global.entities: entities that belong to no level (the hero's inventory, ...). */
export function globalEntities(ctx) { return {}; }
/** global.ordering */
export function globalOrdering(ctx) { return {}; }
/** A level document's entities. */
export function levelEntities(ctx, ledger) { return {}; }
/** A level document's ordering. */
export function levelOrdering(ctx, ledger) { return {}; }
