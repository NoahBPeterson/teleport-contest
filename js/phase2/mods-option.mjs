// mods-option.mjs — the `mods` option of a .nethackrc (phase2/extensions/API.md,
// "The `mods` option").
//
// `mods` chooses which extension modules a game enables. It is not a NetHack
// option: the C option parser would report "Unknown option 'mods:none'". So
// the session takes it out of the rc before NetHack reads the file and hands
// the parsed list to the extension host instead.
//
// What is left for NetHack keeps every line in place (a line holding only
// `mods` becomes blank), so option errors still name the right line numbers.

/**
 * Split the `mods` option out of an rc file.
 * @param {string} rc  the .nethackrc text
 * @returns {{rc: string, mods: (string[]|null)}}  `mods` is the list of
 *   lower-cased module ids from the last `mods` option (`[]` for `mods:none`),
 *   or null when the rc never sets it or resets it (`!mods`, `mods:`).
 */
export function takeModsOption(rc) {
    let mods = null;
    const lines = (rc || '').split('\n').map((line) => {
        const m = /^(\s*OPTIONS\s*[=:]\s*)(.*)$/i.exec(line);
        if (!m) return line;
        // Options on one line are separated by commas; the mods list never holds one.
        const kept = m[2].split(',').filter((opt) => {
            const o = /^\s*(!?)mods\s*(?:[:=](.*))?$/i.exec(opt);
            if (!o) return true;
            mods = o[1] ? null : parseModsList(o[2] ?? '');
            return false;
        });
        return kept.length ? m[1] + kept.join(',') : '';
    });
    return { rc: lines.join('\n'), mods };
}

/** "quendor + my_module" -> ['quendor', 'my_module']; "none" -> []; "" -> null (the default). */
function parseModsList(value) {
    const ids = value.split(/[\s+]+/).filter(Boolean).map((id) => id.toLowerCase());
    if (!ids.length) return null;
    if (ids.length === 1 && ids[0] === 'none') return [];
    return [...new Set(ids)];
}
