// objects.mjs — the Object record (phase2/state/FIELDS.md 7) and object keys.
//
// entities.mjs decides where each object belongs (inventory, floor, container,
// monster, ...) and asks this module for its record.

/** C modules these writers call into (cs.c.<name>). */
export const C_MODULES = [];

/** "object:<o_id>" */
export function objectId(cs, obj) { return `object:${cs.u32(obj, cs.FLD.obj_o_id)}`; }

/** The ruleset key (enum `object`) of object type otyp. */
export function objectKey(cs, otyp) { return cs.objectName(otyp); }

/** The Object record of a struct obj. */
export function objectRecord(ctx, obj) { return { id: objectId(ctx.cs, obj) }; }
