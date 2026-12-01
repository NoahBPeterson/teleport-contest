// layout-hint.mjs — keep a regenerated module's NAMES and LINE BREAKS close to
// a baseline revision's copy of the same module.
//
// Nothing here changes what a module does. The emitter has free choices that
// carry no meaning — the name a string-literal constant gets when two literals
// slug the same way, and where a filled list of identifiers (an import list,
// the field-offset bindings, a reset capture) breaks its lines — and left to
// itself it makes them in a way that depends on everything before: one new
// literal renumbers every later `__s_x__N`, and one new import name reflows
// every later line of its list. A diff against the baseline then shows the
// whole block as changed when one name was added.
//
// So each of those choices consults the baseline's text of the module (read
// with `git show BASE:<dir>/<module>.js`) and makes the choice the baseline
// made wherever it still applies: a literal the baseline had keeps the
// baseline's name, and a list keeps the baseline's line breaks with new items
// slotted in beside their sorted neighbours (a line that would overflow the
// column budget is split, only that line).
//
//   C2JS_LAYOUT_BASE=<rev>   the baseline (default: the Phase I checkpoint)
//   C2JS_LAYOUT_HINT=0       off: the emitter's own choices, as before

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const LAYOUT_HINT_ON = process.env.C2JS_LAYOUT_HINT !== '0';
const BASE = process.env.C2JS_LAYOUT_BASE || '748bd548d025462855f717185cad12cb8ab421e5';

const textCache = new Map();
function baseText(rel) {
  if (textCache.has(rel)) return textCache.get(rel);
  let t = null;
  try {
    t = execFileSync('git', ['show', `${BASE}:${rel}`], { cwd: repoRoot, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch { t = null; }
  textCache.set(rel, t);
  return t;
}

/**
 * The baseline text of generated module `file` (`cmd.js`). `dirs` is the order
 * to look in: the yieldable build is the shipped one, so it is preferred, and
 * the two builds share their import lists, field preamble and string table.
 */
export function baselineModule(file, dirs = ['js/generated-y', 'js/generated']) {
  if (!LAYOUT_HINT_ON) return null;
  for (const d of dirs) {
    const t = baseText(`${d}/${file}`);
    if (t !== null) return t;
  }
  return null;
}

const splitItems = (line) => line.trim().replace(/[,;]$/, '').split(', ').map((s) => s.trim()).filter(Boolean);

/** `import {...} from 'spec';` → Map(spec → item lines, or one line when unwrapped) */
export function importLayouts(text) {
  const out = new Map();
  if (!text) return out;
  for (const m of text.matchAll(/^import \{([^}]*)\} from '([^']+)';$/gm)) {
    const body = m[1];
    if (!body.includes('\n')) { out.set(m[2], { wrapped: false, lines: [splitItems(body)] }); continue; }
    out.set(m[2], { wrapped: true, lines: body.split('\n').map(splitItems).filter((l) => l.length) });
  }
  return out;
}

/** the field-offset preamble's item lines (`$x = FLD.x` items) */
export function fieldLayout(text, prefix = '$') {
  if (!text) return null;
  const at = text.search(new RegExp(`^const \\${prefix}[A-Za-z_]\\w* = `, 'm'));
  if (at < 0) return null;
  const end = text.indexOf(';\n', at);
  if (end < 0) return null;
  return text.slice(at + 'const '.length, end + 1).split('\n').map(splitItems).filter((l) => l.length);
}

/** literal text (JS spelling, quotes included) → the baseline's constant name */
export function stringNameMap(text) {
  const out = new Map();
  if (!text) return out;
  for (const m of text.matchAll(/^const (__s_\w+) = cptr\.lit\((.*)\);$/gm)) out.set(m[2], m[1]);
  return out;
}

/** the reset capture's `S(x)` item lines */
export function captureLayout(text) {
  if (!text) return null;
  const m = text.match(/^ {4}__c2js_rs = \[\n([\s\S]*?)\n {4}\];$/m);
  if (m) return m[1].split('\n').map(splitItems).filter((l) => l.length);
  const one = text.match(/__c2js_rs = \[([^\]\n]*)\]; \}$/m);
  return one ? [splitItems(one[1])] : null;
}

/**
 * Fill `items` (already in their final order) into lines the way
 * jsfmt.fillItems does — `indent` spaces, `sep` after every item but the last,
 * at most `cols` wide — but keeping `oldLines`' breaks, so that as many of the
 * old lines as possible come out byte-identical:
 *
 *   - an item the old layout had stays on its old line;
 *   - an old line that changes anyway (an item left it, one landed inside it,
 *     or it gained or lost the list's last place) takes new neighbours too,
 *     while they fit;
 *   - any other new item goes on a line of its own (filled with the new items
 *     beside it), so the unchanged lines around it stay unchanged;
 *   - a line that comes out too wide is split greedily, alone.
 *
 * Returns the lines as strings, like fillItems; `fill` is fillItems itself,
 * passed in to keep this module free of a jsfmt import cycle.
 */
export function fillItemsLike(items, indent, oldLines, cols, sep, fill) {
  if (!oldLines || !oldLines.length || !items.length) return fill(items, indent, cols, sep);
  const lineOf = new Map();
  oldLines.forEach((l, i) => l.forEach((it) => { if (!lineOf.has(it)) lineOf.set(it, i); }));
  const known = items.map((it) => (lineOf.has(it) ? lineOf.get(it) : -1));
  // monotone: an old item now out of the old order joins the running line
  let run = 0;
  for (let i = 0; i < known.length; i++) {
    if (known[i] < 0) continue;
    if (known[i] < run) known[i] = run;
    run = known[i];
  }
  const nextKnown = new Array(items.length + 1).fill(-1);
  for (let i = items.length - 1; i >= 0; i--) nextKnown[i] = known[i] >= 0 ? i : nextKnown[i + 1];
  // which old lines cannot come out unchanged
  const survivors = new Map();
  known.forEach((li, i) => { if (li >= 0) { if (!survivors.has(li)) survivors.set(li, []); survivors.get(li).push(items[i]); } });
  const dirty = new Set();
  for (const [li, its] of survivors) {
    const old = oldLines[li];
    if (its.length !== old.length || its.some((it, k) => it !== old[k])) dirty.add(li);
  }
  let lastKnownIdx = -1;
  for (let i = 0; i < items.length; i++) if (known[i] >= 0) lastKnownIdx = i;
  if (lastKnownIdx < 0) return fill(items, indent, cols, sep);
  const lastLine = known[lastKnownIdx];
  // the list's last line carries no separator: a change of last place is a change
  if (lastLine !== oldLines.length - 1 || lastKnownIdx !== items.length - 1) dirty.add(lastLine);
  let prevKnownLine = -1;
  for (let i = 0; i < items.length; i++) {
    if (known[i] >= 0) { prevKnownLine = known[i]; continue; }
    const n = nextKnown[i];
    if (prevKnownLine >= 0 && n >= 0 && known[n] === prevKnownLine) dirty.add(prevKnownLine); // lands inside
  }

  const width = (its) => indent + its.reduce((w, it) => w + it.length + sep.length + 1, 0) - 1;
  const groups = []; // { old: line index | null, items }
  const byOld = new Map();
  let cur = null;
  const open = (old) => { cur = { old, items: [] }; groups.push(cur); if (old !== null) byOld.set(old, cur); return cur; };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (known[i] >= 0) {
      if (!(cur && cur.old === known[i])) { const g = byOld.get(known[i]); if (g && g === groups[groups.length - 1]) cur = g; else open(known[i]); }
      cur.items.push(it);
      continue;
    }
    const n = nextKnown[i];
    const inside = cur && cur.old !== null && n >= 0 && known[n] === cur.old;
    if (inside) { cur.items.push(it); continue; }
    const joinable = cur && (cur.old === null || dirty.has(cur.old));
    if (joinable && width([...cur.items, it]) <= cols) { cur.items.push(it); continue; }
    // the run of new items from here to the next old item, ahead of a dirty line
    if (n >= 0 && dirty.has(known[n]) && !byOld.has(known[n])) {
      const runItems = items.slice(i, n);
      if (width([...runItems, ...survivors.get(known[n])]) <= cols) { open(known[n]); cur.items.push(it); continue; }
    }
    if (!(cur && cur.old === null)) open(null);
    cur.items.push(it);
  }

  const out = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const its = groups[gi].items;
    if (!its.length) continue;
    const isLast = gi === groups.length - 1;
    const pieces = its.map((it, k) => it + (isLast && k === its.length - 1 ? '' : sep));
    const line = pieces.join(' ');
    if (indent + line.length <= cols || its.length === 1) { out.push(' '.repeat(indent) + line); continue; }
    // too wide: split this line alone, greedily
    let c = '';
    for (const pc of pieces) {
      if (c && indent + c.length + 1 + pc.length > cols) { out.push(' '.repeat(indent) + c); c = pc; }
      else c = c ? `${c} ${pc}` : pc;
    }
    if (c) out.push(' '.repeat(indent) + c);
  }
  // the order is the list's meaning (a reset capture is positional): assert it
  if (out.join(' ').split(/\s+/).filter(Boolean).join(' ') !== items.map((it, k) => it + (k === items.length - 1 ? '' : sep)).join(' ').split(/\s+/).join(' ')) {
    throw new Error('layout-hint: fillItemsLike changed the order of a list');
  }
  return out;
}


// ------------------------------------------------------ state-machine states --
//
// A function lowered to a `__pc` dispatch loop (goto, setjmp) numbers its
// states in emission order, so one state more near the top renumbers every
// later `case N:` and every `__pc = N` that jumps to it. State numbers are
// labels and nothing else — the entry state 0 and the exit state -1 are fixed,
// and every other number appears only as a `case`, a `__pc = N` or a setjmp
// table entry — so a renaming that is one-to-one leaves the function doing the
// same thing. stateMap() picks the renaming that gives each state the number
// the baseline gave the same state: states are matched by their bodies (the
// identifiers and literals of each, state numbers blanked) along a longest
// common subsequence, and a state the baseline lacks takes a number that no
// other state has.

/** top-level function name → its text (column-0 `function` to column-0 `}`) */
export function functionsOf(text) {
  const out = new Map();
  if (!text) return out;
  let name = null, buf = [];
  const close = () => { if (name && !out.has(name)) out.set(name, buf.join('\n')); name = null; buf = []; };
  for (const l of text.split('\n')) {
    const m = l.match(/^(?:export )?(?:async )?function\*? ?([A-Za-z_$][\w$]*)\s*\(/);
    if (m) { close(); name = m[1]; buf = [l]; continue; }
    if (name) { buf.push(l); if (l === '}') close(); }
  }
  close();
  return out;
}

// a jump (`__pc = N`) or a setjmp table entry (`__sjt.set(id, N); __sv = 0;`);
// the `case N:` heads are written by the emitter from the map directly
const STATE_REF = /(__pc = )(\d+)\b|(\), )(\d+)(\); __sv = 0;)/g;
const IGNORED = new Set(['yield', 'continue']);

/** a state body's identity: its words and numbers, state numbers blanked */
export function stateKey(text) {
  const t = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
    .replace(STATE_REF, (m, a, n, b, k, c) => (a ? `${a}#` : `${b}#${c}`))
    .replace(/\b(__(?:r|vb|sj|sv|e|sjl|so|cu|sw_?))\d+\b/g, '$1#')  // the emitter's own counters
    .replace(/\bY\.(?:icall|drive)\b/g, ' ');                        // yieldify's wrappers
  return (t.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\w$#.]+/g) || []).filter((w) => !IGNORED.has(w)).join(' ');
}

/** the baseline function's states, in case order: [{ num, key }] */
export function statesOf(fnText) {
  if (!fnText || !/\bswitch \(__pc\)/.test(fnText)) return null;
  const parts = fnText.split(/^ {8}case (\d+)\b[^\n]*: \{$/m);
  const out = [];
  for (let i = 1; i < parts.length; i += 2) {
    const body = parts[i + 1].split(/^ {8}\}$/m)[0];
    out.push({ num: Number(parts[i]), key: stateKey(body) });
  }
  return out;
}

/** new state number → the number to emit (identity where nothing better) */
export function stateMap(newStates, oldStates) {
  const map = new Map([[0, 0]]);
  if (!oldStates || !oldStates.length) return null;
  const A = newStates.filter((s) => s.num !== 0), B = oldStates.filter((s) => s.num !== 0);
  const n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    L[i][j] = A[i].key === B[j].key ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  }
  // the common subsequence, then the states between two of its anchors paired
  // in order (a state whose body changed keeps its place and its number)
  const pairs = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    if (A[i].key === B[j].key) { pairs.push([i, j]); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) i++;
    else j++;
  }
  pairs.push([n, m]);
  let pi = 0, pj = 0;
  for (const [ai, bj] of pairs) {
    for (let k = 0; pi + k < ai && pj + k < bj; k++) map.set(A[pi + k].num, B[pj + k].num);
    if (ai < n) map.set(A[ai].num, B[bj].num);
    pi = ai + 1; pj = bj + 1;
  }
  const taken = new Set(map.values());
  let next = Math.max(0, ...newStates.map((s) => s.num), ...oldStates.map((s) => s.num)) + 1;
  for (const s of A) {
    if (map.has(s.num)) continue;
    // an unmatched state keeps its own number when no matched state took it
    // and the baseline did not use it for something else
    const own = !taken.has(s.num) && !B.some((b) => b.num === s.num) ? s.num : next++;
    map.set(s.num, own);
    taken.add(own);
  }
  if (new Set(map.values()).size !== map.size) throw new Error('layout-hint: state map is not one-to-one');
  return map;
}

/** rewrite the state numbers in one line of a state machine */
export function renumberStates(line, map) {
  return line.replace(STATE_REF, (m, a, n, b, k, c) => {
    if (a) return `${a}${map.has(Number(n)) ? map.get(Number(n)) : n}`;
    return `${b}${map.has(Number(k)) ? map.get(Number(k)) : k}${c}`;
  });
}
