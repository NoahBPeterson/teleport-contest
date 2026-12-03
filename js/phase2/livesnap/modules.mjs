// modules.mjs — extension modules in a Livesnap record
// (phase2/state/FIELDS.md 4.1.1 "Phase II global extensions";
// phase2/extensions/API.md §1 "Persistent State").
//
// Export: the enabled modules' sources go in config.jsModules; their state,
// identities and added types in the global extension
// ai.mazesofmenace.phase2.modules.v1; each level's map descriptions in the
// level extension ai.mazesofmenace.phase2.map-descriptions.v1. The replaced
// branch is saved under its native name, Sokoban.
//
// Import: the booted game enables exactly the record's modules (session.mjs),
// so their types and branch exist before the C state is read; then each
// module's state and the levels' map descriptions replace what loading made.

const MODULES = 'ai.mazesofmenace.phase2.modules.v1';
const DESCRIPTIONS = 'ai.mazesofmenace.phase2.map-descriptions.v1';

/**
 * Run fn() with the replaced branch under its native name, as a record
 * keeps it ("Replacing Sokoban": the dungeon keeps the name Sokoban).
 */
export async function withNativeBranchName(session, fn) {
    const host = session.host;
    if (!host?.branch) return fn();
    host.renameBranch('Sokoban');
    try { return await fn(); } finally { host.renameBranch(host.branch.displayName); }
}

/** Add the module records to an exported record (no-op without enabled modules);
 *  keys: {object(otyp), monster(pm)} giving ruleset keys. */
export function addModuleRecords(session, record, keys) {
    const host = session.host, loaded = host?.loaded ?? [];
    if (!loaded.length) return record;
    const { parts, manifest } = record.game;
    record.config.jsModules = loaded.map(({ listing: { record: r } }) => ({ id: r.id, entry: r.entry, files: r.files }));
    // `like` is the ruleset key of the native prototype (keys: the section writers' objectKey / monsterKey)
    const t = host.types, likeKey = (table, i) => (table === 'objects' ? keys.object(t.likeOtyp[i]) : keys.monster(t.likePm[i]));
    parts.global.extensions[MODULES] = {
        modules: loaded.map(({ listing, ns }) => ({ id: listing.id, version: listing.version, namespace: ns.content?.namespace ?? null })),
        moduleState: Object.fromEntries(loaded.map((m) => [m.listing.id,
            Object.fromEntries([...m.state].map(([k, v]) => [k, JSON.parse(v)]))])),
        objectTypes: [...t.objects.keys()].map((id, i) => ({ key: `mod:${id}`, like: likeKey('objects', i) })),
        monsterTypes: [...t.monsters.keys()].map((id, i) => ({ key: `mod:${id}`, like: likeKey('monsters', i) })),
        artifactTypes: loaded.flatMap(({ ns }) => (ns.content?.artifacts ?? []).map((a) => ({ key: `mod:${a.id}` }))),
    };
    // (progress.artifacts holds the module artifacts too: livesnap/dungeon.mjs, by c-state artifactKey)
    let anyDescriptions = false;
    for (const [id, part] of Object.entries(parts)) {
        const ledger = /^level:(\d+)$/.exec(id)?.[1];
        const level = ledger && host.descriptions.get(Number(ledger));
        if (!level?.size) continue;
        const descriptions = [...level].map(([key, d]) => {
            const [x, y] = key.split(',').map(Number);
            return { position: [x, y], text: d.text, ...(d.glyph !== undefined && { glyph: d.glyph }), ...(d.color !== undefined && { color: d.color }) };
        }).sort((a, b) => a.position[1] - b.position[1] || a.position[0] - b.position[0]);
        part.extensions = { ...part.extensions, [DESCRIPTIONS]: { descriptions } };
        anyDescriptions = true;
    }
    manifest.requirements = [...new Set([...manifest.requirements, ...(anyDescriptions ? [DESCRIPTIONS] : []), MODULES])].sort();
    return record;
}

/** The ids of the modules a record enables (none for an ordinary record). */
export const recordModuleIds = (record) => (record.config?.jsModules ?? []).map((m) => m.id);

/**
 * Import: each module's state is the saved entry, wholesale, and the levels'
 * map descriptions are the saved ones. session.mjs calls this once the boot
 * has loaded the modules and before the C state is restored (import.mjs),
 * so the redraw at the end of the import already draws the saved
 * descriptions. Refuses a record whose module identities or state versions
 * differ from the loaded modules'.
 */
export function restoreModuleRecords(session, record) {
    const host = session.host, ext = record.game.parts.global.extensions?.[MODULES];
    if (!host || !ext) return;
    const ids = (ext.modules ?? []).map((m) => `${m.id}@${m.version}/${m.namespace}`);
    const ours = host.loaded.map(({ listing, ns }) => `${listing.id}@${listing.version}/${ns.content?.namespace ?? null}`);
    if (ids.join() !== ours.join()) throw new TypeError(`importLivesnap: the record's modules (${ids}) are not the configured ones (${ours})`);
    for (const m of host.loaded) {
        const saved = ext.moduleState?.[m.listing.id];
        if (!saved) throw new TypeError(`importLivesnap: no saved state for module '${m.listing.id}'`);
        if ('schema_version' in saved && saved.schema_version !== m.listing.version)
            throw new TypeError(`importLivesnap: module '${m.listing.id}' state is schema_version ${saved.schema_version}, the module is version ${m.listing.version}`);
        m.state = new Map(Object.entries(saved).map(([k, v]) => [k, JSON.stringify(v)]));
    }
    host.descriptions.clear();
    for (const [id, part] of Object.entries(record.game.parts)) {
        const list = part.extensions?.[DESCRIPTIONS]?.descriptions;
        if (!list) continue;
        const level = host.levelDescriptions(Number(id.slice('level:'.length)));
        for (const { position: [x, y], text, glyph, color } of list) level.set(`${x},${y}`, host.description({ text, glyph, color }));
    }
}
