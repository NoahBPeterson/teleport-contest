// loader.mjs — list, select and import extension modules
// (phase2/extensions/API.md "Module identity and loading", "Several modules
// for one branch", "The `mods` option", "export const definition").
//
// Listing reads only each module's module.json and runs none of its code; it
// happens before character creation, and any broken rule refuses the game
// (the error names the module and the rule). Import happens later, at
// newgame(), for the enabled modules only (host.mjs).

/** The native branches a module may replace (API.md "Replaceable branches"); this host supports Sokoban only. */
const BRANCHES = ['sokoban', 'mines', 'quest', 'ludios', 'gehennom', 'vlad', 'planes', 'tutorial'];
const SUPPORTED_BRANCHES = ['sokoban'];

const MODULE_ID = /^[a-z][a-z0-9_-]{1,31}$/;
/** A module-tree path: letters, digits, . _ - /, ending .mjs, not absolute, no `..` component. */
const TREE_PATH = /^(?!\/)(?!(?:.*\/)?\.\.(?:\/|$))[A-Za-z0-9._/-]+\.mjs$/;
const printable = (s, min, max) => typeof s === 'string' && s.length >= min && s.length <= max && /^[ -~]*$/.test(s);
const sameKeys = (o, required, optional = []) => o && typeof o === 'object' && !Array.isArray(o)
    && required.every((k) => k in o) && Object.keys(o).every((k) => required.includes(k) || optional.includes(k));

/** The error that refuses a module (and so the game): it names the module and the broken rule. */
export const refuse = (id, rule) => new TypeError(`extension module '${id}': ${rule}`);

/**
 * Check one config.jsModules record and its module.json.
 * @returns {{id, version, name, description, defaultEnabled, replaces, record}}
 */
function listModule(record, index) {
    const id = record?.id ?? `#${index + 1}`;
    if (!sameKeys(record, ['id', 'entry', 'files'])) throw refuse(id, 'a jsModules record has exactly the fields id, entry and files');
    const { files } = record;
    if (!files || typeof files !== 'object') throw refuse(id, 'files must be an object');
    for (const [path, text] of Object.entries(files)) {
        if (path !== 'module.json' && !TREE_PATH.test(path)) throw refuse(id, `bad module-tree path '${path}'`);
        if (typeof text !== 'string') throw refuse(id, `file '${path}' is not text`);
    }
    if (typeof files['module.json'] !== 'string') throw refuse(id, 'module.json is missing');
    let json;
    try { json = JSON.parse(files['module.json']); } catch { throw refuse(id, 'module.json is not JSON'); }
    if (!sameKeys(json, ['id', 'version', 'name', 'description', 'defaultEnabled', 'entry'], ['replaces', 'adds']))
        throw refuse(id, 'module.json has a missing or extra field');
    if (!MODULE_ID.test(json.id) || json.id !== record.id) throw refuse(id, 'module.json id must match /^[a-z][a-z0-9_-]{1,31}$/ and the record id');
    if (!Number.isSafeInteger(json.version) || json.version < 1) throw refuse(id, 'version must be a positive integer');
    if (!printable(json.name, 1, 60)) throw refuse(id, 'name must be 1 to 60 printable ASCII characters');
    if (!printable(json.description, 0, 160)) throw refuse(id, 'description must be 0 to 160 printable ASCII characters');
    if (typeof json.defaultEnabled !== 'boolean') throw refuse(id, 'defaultEnabled must be true or false');
    if (!TREE_PATH.test(json.entry) || json.entry !== record.entry || typeof files[json.entry] !== 'string')
        throw refuse(id, 'entry must be a module-tree path equal to the record entry and present in files');
    if ('replaces' in json && !BRANCHES.includes(json.replaces)) throw refuse(id, `replaces names no replaceable branch ('${json.replaces}')`);
    if ('replaces' in json && !SUPPORTED_BRANCHES.includes(json.replaces)) throw refuse(id, `this host cannot replace the branch '${json.replaces}'`);
    if ('adds' in json) throw refuse(id, 'this host does not support added branches (adds)');
    return { ...json, replaces: json.replaces ?? null, record };
}

/**
 * The listing and the initial selection, before character creation.
 * @param {object[]} [jsModules]  config.jsModules
 * @param {string[]|null} mods  the rc's `mods` ids (mods-option.mjs), or null
 * @returns {{modules: object[], enabled: boolean[]}}
 */
export function listModules(jsModules = [], mods = null) {
    const modules = jsModules.map(listModule);
    modules.forEach((m, i) => { if (modules.findIndex((o) => o.id === m.id) !== i) throw refuse(m.id, 'configured twice'); });
    // `mods` is the whole selection; an id no module has is skipped (an option error, API.md "Errors").
    const listed = mods ? mods.map((id) => modules.findIndex((m) => m.id === id)).filter((i) => i >= 0) : [];
    const enabled = modules.map((m, i) => (mods ? listed.includes(i) : m.defaultEnabled));
    return { modules, enabled: onePerBranch(modules, enabled, [...listed, ...modules.keys()]) };
}

/**
 * At most one enabled module replaces each branch: the first in `priority`
 * (indices) keeps it. The `mods` list, the selector's newly chosen modules and
 * then install order decide that priority (API.md "Several modules for one branch").
 */
export function onePerBranch(modules, enabled, priority) {
    const on = [...enabled], taken = new Set();
    for (const i of new Set(priority)) {
        const branch = modules[i].replaces;
        if (!on[i] || !branch) continue;
        if (taken.has(branch)) on[i] = false;
        else taken.add(branch);
    }
    return on;
}

// ---- import --------------------------------------------------------------

/** A static `from '…'`, side-effect `import '…'` or dynamic `import('…')` specifier. */
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\2/g;

/** Resolve a relative specifier against the importing file, inside the module tree. */
function resolveInTree(id, from, spec) {
    if (!/^\.\.?\//.test(spec)) throw refuse(id, `'${from}' imports '${spec}', outside the module tree`);
    const parts = from.split('/').slice(0, -1);
    for (const seg of spec.split('/')) {
        if (seg === '..') { if (!parts.length) throw refuse(id, `'${from}' imports '${spec}', outside the module tree`); parts.pop(); }
        else if (seg !== '.') parts.push(seg);
    }
    return parts.join('/');
}

/**
 * Import a module tree from its files, with no filesystem: each file becomes a
 * data: URL whose relative imports are rewritten to its dependencies' URLs,
 * built bottom-up (README "jsModules"). Identical text gives an identical URL,
 * so a replay (undo) gets the cached namespace instead of a second copy.
 * @returns {Promise<object>} the entry module's namespace
 */
export function importModule({ id, entry, files }) {
    const urls = new Map(), open = new Set();
    const urlOf = (path) => {
        if (urls.has(path)) return urls.get(path);
        if (typeof files[path] !== 'string') throw refuse(id, `imports '${path}', which is not among its files`);
        if (open.has(path)) throw refuse(id, `import cycle through '${path}'`);
        open.add(path);
        const text = files[path].replace(SPECIFIER, (_, head, q, spec) => head + q + urlOf(resolveInTree(id, path, spec)) + q);
        open.delete(path);
        // encodeURIComponent leaves ' as is; the URL goes inside a quoted specifier.
        const url = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(text).replace(/'/g, '%27');
        urls.set(path, url);
        return url;
    };
    try { return import(urlOf(entry)); } catch (e) { return Promise.reject(e); }
}

// ---- definition ------------------------------------------------------------

const LEVEL_ID = /^[a-z][a-z0-9-]{1,31}$/;
const STATE_KEY = /^[a-z][a-z0-9_]{1,31}$/;

/**
 * Validate a module's `definition` export when it is registered
 * (API.md "export const definition"); returns it.
 */
export function checkDefinition(listing, def) {
    const no = (rule) => { throw refuse(listing.id, `definition: ${rule}`); };
    if (!sameKeys(def, ['id', 'nativeRole', 'displayName', 'levels'], ['rulesName', 'conducts', 'direction'])) no('a missing or unknown field');
    if (!LEVEL_ID.test(def.id)) no('id must match /^[a-z][a-z0-9-]{1,31}$/');
    if (!BRANCHES.includes(def.nativeRole) || (listing.replaces && listing.replaces !== def.nativeRole)) no(`nativeRole '${def.nativeRole}' disagrees with module.json`);
    if (!SUPPORTED_BRANCHES.includes(def.nativeRole)) no(`this host cannot replace the branch '${def.nativeRole}'`);
    if (!printable(def.displayName, 1, 40)) no('displayName must be 1 to 40 printable characters');
    if ('rulesName' in def && !printable(def.rulesName, 1, 40)) no('rulesName must be 1 to 40 printable characters');
    if (def.direction !== 'up') no('a Sokoban replacement climbs "up"');
    if (!Array.isArray(def.levels) || def.levels.length < 1 || def.levels.length > 5) no('a Sokoban replacement has 1 to 5 levels');
    const conducts = def.conducts ?? [];
    if (!Array.isArray(conducts) || conducts.length > 4) no('at most four conducts');
    const states = new Set(), unique = (key, what) => { if (!STATE_KEY.test(key) || states.has(key)) no(`${what} '${key}' is invalid or repeated`); states.add(key); };
    for (const c of conducts) {
        if (!sameKeys(c, ['state', 'text']) || !printable(c.text, 1, 60)) no('a conduct is { state, text } with 1 to 60 characters of text');
        unique(c.state, 'conduct state');
    }
    const ids = new Set();
    for (const lv of def.levels) {
        if (!sameKeys(lv, ['id', 'completionState', 'build'], ['displayName', 'waterNames', 'stashState', 'floatState', 'reflectionState']))
            no('a level has a missing or unknown field');
        if (!LEVEL_ID.test(lv.id) || ids.has(lv.id)) no(`level id '${lv.id}' is invalid or repeated`);
        ids.add(lv.id);
        if ('displayName' in lv && !printable(lv.displayName, 1, 40)) no('a level displayName must be 1 to 40 printable characters');
        if (typeof lv.build !== 'function') no(`level '${lv.id}' has no build function`);
        for (const key of ['completionState', 'floatState', 'stashState', 'reflectionState']) if (key in lv) unique(lv[key], key);
        if ('waterNames' in lv && !(Array.isArray(lv.waterNames) && lv.waterNames.length && lv.waterNames.every((w) =>
            sameKeys(w, ['name'], ['area']) && /^[a-z][a-z ]{0,29}$/.test(w.name) && (!('area' in w) || validArea(w.area)))))
            no(`level '${lv.id}' has bad waterNames`);
    }
    return def;
}

/** [x1, y1, x2, y2], absolute map coordinates (COLNO 80, ROWNO 21). */
const validArea = (a) => Array.isArray(a) && a.length === 4 && a.every(Number.isInteger)
    && a[0] >= 0 && a[0] <= a[2] && a[2] < 80 && a[1] >= 0 && a[1] <= a[3] && a[3] < 21;
