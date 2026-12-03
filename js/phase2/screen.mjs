// screen.mjs — turn the engine's terminal frame into a Phase II `screen`.
//
// The engine paints each frame in the same wire format as the recorder's
// sessions: rows separated by '\n', SGR escapes for color and attributes,
// ESC[nC to skip blank columns, and SO/SI around DEC line-drawing characters.
// Phase II wants a closed 24×80 grid of {ch, color, attr} plus the cursor.
// session.mjs _observe() runs every frame through asRecorded() and then
// decodeFrame(), for the observation's `screen` and each animation frame.

const ROWS = 24;
const COLS = 80;

// VT100 special graphics (shifted in with SO) as Unicode, as the judge decodes
// DECgraphics.
const DEC_GRAPHICS = {
    '`': '◆', a: '▒', f: '°', g: '±', j: '┘', k: '┐',
    l: '┌', m: '└', n: '┼', o: '⎺', p: '⎻', q: '─',
    r: '⎼', s: '⎽', t: '├', u: '┤', v: '┴', w: '┬',
    x: '│', y: '≤', z: '≥', '{': 'π', '|': '≠', '}': '£',
    '~': '·',
};

// attr bits in an observation
const INVERSE = 1, BOLD = 2, UNDERLINE = 4;

/** Apply one SGR parameter list to the current pen. */
function applySgr(params, pen) {
    for (const tok of (params === '' ? '0' : params).split(';')) {
        const n = Number(tok || 0);
        if (n === 0) { pen.color = 'default'; pen.attr = 0; }
        else if (n === 1) pen.attr |= BOLD;
        else if (n === 4) pen.attr |= UNDERLINE;
        else if (n === 7) pen.attr |= INVERSE;
        else if (n === 22) pen.attr &= ~BOLD;
        else if (n === 24) pen.attr &= ~UNDERLINE;
        else if (n === 27) pen.attr &= ~INVERSE;
        else if (n === 39) pen.color = 'default';
        else if (n >= 30 && n <= 37) pen.color = n - 30;
        else if (n >= 90 && n <= 97) pen.color = n - 90 + 8;
    }
}

/**
 * Our engine's frame as the C recorder would have written it.
 *
 * The recorder (scripts/record-session.mjs, compressAnsiLine) drops trailing
 * spaces and writes every run of 5 or more spaces as a cursor jump (ESC[nC),
 * so those cells come out plain even inside highlighted text such as an
 * inverse menu heading. The reference screens carry that loss, so ours must too.
 */
export function asRecorded(text) {
    return (text || '').split('\n')
        .map((line) => line.replace(/ +$/, '').replace(/ {5,}/g, (run) => `\x1b[${run.length}C`))
        .join('\n');
}

/**
 * Decode one frame.
 * @param {string} text  the frame in session wire format
 * @param {number} cx    cursor column
 * @param {number} cy    cursor row
 * @returns {{cells: {ch: string, color: (string|number), attr: number}[][],
 *            cursor: {row: number, col: number, visible: true}}}
 */
export function decodeFrame(text, cx, cy) {
    const cells = [];
    for (let r = 0; r < ROWS; r++) {
        const row = [];
        for (let c = 0; c < COLS; c++) row.push({ ch: ' ', color: 'default', attr: 0 });
        cells.push(row);
    }
    const pen = { color: 'default', attr: 0 };
    let row = 0, col = 0, dec = false;
    for (let i = 0; i < (text || '').length; i++) {
        const ch = text[i];
        if (ch === '\n') { row++; col = 0; continue; }
        if (ch === '\x0e') { dec = true; continue; }
        if (ch === '\x0f') { dec = false; continue; }
        if (ch === '\x1b' && text[i + 1] === '[') {
            let j = i + 2;
            while (j < text.length && /[0-9;?]/.test(text[j])) j++;
            const params = text.slice(i + 2, j);
            if (text[j] === 'C') col += Number(params) || 1;
            else if (text[j] === 'm') applySgr(params, pen);
            i = j;
            continue;
        }
        if (row < ROWS && col < COLS) {
            cells[row][col] = { ch: dec ? (DEC_GRAPHICS[ch] ?? ch) : ch, color: pen.color, attr: pen.attr };
        }
        col++;
    }
    return { cells, cursor: { row: cy, col: cx, visible: true } };
}
