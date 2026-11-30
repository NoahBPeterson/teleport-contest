// monsters.mjs — the Monster record (phase2/state/FIELDS.md 6) and monster keys.
//
// entities.mjs decides which monsters a document holds and asks this module
// for each record.

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = [];

/** "monster:<m_id>" */
export function monsterId(cs, mon) { return `monster:${cs.u32(mon, cs.FLD.monst_m_id)}`; }

/** The ruleset key (enum `monster`) of monster index pm. */
export function monsterKey(cs, pm) { return cs.monsterName(pm); }

/** The Monster record of a struct monst. */
export function monsterRecord(ctx, mon) { return { id: monsterId(ctx.cs, mon) }; }
