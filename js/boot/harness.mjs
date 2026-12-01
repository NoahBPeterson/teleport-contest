// harness.mjs — reusable boot harness for the transpiled NetHack (js/generated/*).
//
// Runs the generated sys/unix/unixmain.c main() under a libc/tty shim layer,
// driven by a replay descriptor ({seed, datetime, nethackrc, moves, storage}):
//   - VFS: a pure in-memory filesystem. The read-only base layer is the
//     NetHack playground vendored as JS modules (../../data/nethackdir),
//     writes land in an overlay that persists across segments via
//     input.storage (Web-Storage-shaped handle from the judge). Nothing here
//     touches the real filesystem — the judge runs us under `node
//     --permission` (no fs writes, reads confined to the fork tree) and the
//     same code has to work in a browser.
//   - env table: getenv → TERM, NETHACK_FIXED_DATETIME, NETHACK_SEED, ...
//   - unix/libc syscalls not in the corpus: users, signals, tty ioctls.
//   - keyboard input queue: generated tty_nhgetch reads from here.
//   - screen capture: nomux markers (\x1b]7777;...) parsed from stdout.
//
// Each segment boots a FRESH copy of the transpiled module graph, so
// per-segment C state never leaks across segments of a session — see
// js/boot/isolation.mjs for how that fork is arranged.
//
// Used by js/jsmain.js (contest runSegment) and js/boot/boot.mjs (CLI).

// The vendored playground. Relative specifier so this resolves the same way
// from Node and from a browser module graph; it lives outside js/ on purpose
// (baked game data is not hand-written port code — see tools/vendor-data.mjs).
import { DIRS as VENDORED_DIRS, FILE_NAMES as VENDORED_FILE_NAMES, readVendored, statVendored } from '../data-nethackdir/index.mjs';
import { ereCompile, regErrorText, REG_BADPAT, REG_NOMATCH } from './posix-ere.mjs';
import { scanfCore, strtoCore, strtodCore } from '../libc/scanf.js';
import { installExtraLibc } from '../libc/extra.js';

// Mount point of the playground inside the VFS. nh_getenv() rejects values
// longer than 128 chars, and the C code copies this into fixed-size buffers,
// so keep it short. This is a purely virtual path — it never reaches a real
// filesystem — but it is kept byte-identical to the path the pre-VFS harness
// symlinked into /tmp so that any C string built from it is unchanged.
const HACKDIR = '/tmp/c2js-nethackdir';
// Likewise virtual $HOME. Purely virtual — it never reaches a real
// filesystem — but its TEXT is observable: option_help() ('O' then '?')
// prints "Set options as OPTIONS=<options> in %s" with get_configfile(),
// i.e. $HOME/.nethackrc, and the tty text window puts an over-long path on
// its own line truncated to 79 columns. seed2200 step 158 records
//   /Users/davidbau/git/mazesofmenace/teleport/maud/test/comparison/c-harness/resul
// so $HOME in the recorder was that directory (visible prefix only; the
// recording cuts it at 79 chars). Reproducing the recorder's $HOME is the
// same kind of environment pinning as the fixed datetime/timezone: nothing
// here touches the host. Keep it >= 79 chars so the truncation still lands
// in the same place, and keep the basename ".nethackrc" so
// nh_basename(get_configfile()) — shown in the 'O' menu — is unchanged.
// Tail beyond the recording's 79-column truncation corroborated against
// Alex Serrano (serteal)'s fork, which pins the identical string:
// github.com/serteal/teleport-contest tools/c2js/host/nhjs_tty_api.c:21
// (NHJS_RC_PATH, commit 1d90456) — derived independently here, cited per
// project attribution policy.
const VHOME = '/Users/davidbau/git/mazesofmenace/teleport/maud/test/comparison/c-harness/results';

// Sessions recorded by our own scripts/record-session.mjs ran under a temp
// $HOME and say so in a trailing rc comment; show that path on those. Official
// sessions have no such line and keep VHOME.
function recorderHomeOf(nethackrc) {
  const m = /^# recorder-home: (\/.*)$/m.exec(nethackrc || '');
  return m ? m[1] : VHOME;
}

let __segCounter = 0;

// Byte<->string helpers. atob/btoa rather than node:Buffer: the whole point of
// the VFS rework is that this file has no Node-only dependencies left.
// Node/browser-neutral accessors for the two host bits this file still wants.
const ENV_C2JS_NOMUX = (typeof process !== 'undefined' && process.env) ? process.env.C2JS_NOMUX : '';
const traceOut = (typeof process !== 'undefined' && process.stderr)
  ? (s) => process.stderr.write(s)
  : (s) => console.error(s);

// The recorder runs `nethack -u <name>`, with the name it reads from the rc itself:
// the first name: in an OPTIONS line, or empty. That -u overrides whatever the game's
// own parse of the rc left in plname (a later name:, NAME=, a trailing role suffix).
// Same rules as parseNethackrcName() in scripts/record-session.mjs.
function recorderPlayerName(rc) {
  if (!rc) return '';
  for (const rawLine of rc.split('\n')) {
    const line = rawLine.trim();
    const upper = line.toUpperCase();
    if (!(upper.startsWith('OPTIONS=') || upper.startsWith('OPTIONS ='))) continue;
    for (const opt of line.slice(line.indexOf('=') + 1).split(',')) {
      const t = opt.trim();
      if (t.toLowerCase().startsWith('name:')) return t.slice('name:'.length).trim();
    }
  }
  return '';
}
function bytesOfString(s) {
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xFF;
  return u;
}
function b64ToBytes(s) {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i) & 0xFF;
  return u;
}
function bytesToB64(u) {
  let s = '';
  // Chunked: String.fromCharCode(...spread) blows the stack on big saves.
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * Boot one segment of the transpiled game. NOTE: the generated modules this
 * pulls in are per-module-graph state — calling runBootGame twice on the same
 * copy of this module replays into the previous segment's C globals. Callers
 * that need per-segment isolation must import this module through
 * js/boot/isolation.mjs's `?c2jsseg=N` tag (js/jsmain.js does).
 * @param {{seed: number|string, datetime: string, nethackrc: string,
 *          moves: string, storage?: object, trace?: boolean,
 *          stdoutSink?: (s: string) => void,
 *          waitForKey?: () => number, tzOffset?: number,
 *          onGraph?: (bundle: object) => void, home?: string,
 *          unixUser?: string}} opts
 *   tzOffset: Phase II clock zone, minutes to ADD to local time to get UTC
 *             (a fixed offset, no DST). Omitted: Phase I's America/New_York.
 *   home:     $HOME, the directory of the rc file the game names on screen.
 *   unixUser: USER/LOGNAME, which sysconf's WIZARDS/EXPLORERS/... lists see.
 *   onGraph:  called once with the generated bundle's exports before main()
 *             runs, so a driver (phase2-adapter.mjs) can read the RNG log and
 *             the C state of the very graph this game plays in.
 * @returns {Promise<{screens: string[], cursors: Array, animFramesByStep: Array,
 *          rngLog: string[], stdout: string, exitCode: number|null, error: Error|null}>}
 */
/** Where this harness's generated tree lives (yieldify rewrites it). */
const GRAPH_DIR = '../generated/';

/**
 * The C state a Phase II driver reads, from the same module graph the game
 * runs in: the globals hub (decl.js), the PRNG log (rnd.js), the enum and
 * struct-offset tables, and the memory runtime that addresses them.
 */
async function graphView(cptr) {
  const [decl, rnd, NHC, FLD] = await Promise.all(
    ['decl.js', 'rnd.js', 'nhconst.js', 'nhfield.js'].map((f) => import(GRAPH_DIR + f)));
  // load(): any other module of this game's graph (monst.js, objects.js, ...),
  // the same instances the game runs on; a forked graph's tag is carried along.
  const load = (file) => import(GRAPH_DIR + file);
  return { decl, getRngLog: rnd.getRngLog, NHC, FLD, cptr, load };
}

export async function runBootGame(opts) {
  const seed = String(opts.seed ?? 0);
  const datetime = String(opts.datetime || '20000110090000');
  const moves = opts.moves || '';
  const storage = opts.storage || null;
  const trace = !!opts.trace;
  const stdoutSink = opts.stdoutSink || null;
  // Interactive play only — see g.getchar below. null during scoring.
  const waitForKey = typeof opts.waitForKey === 'function' ? opts.waitForKey : null;
  const segId = ++__segCounter;

  // Phase II names the rc file's directory (config.configfile_path) instead.
  const tmpHome = opts.home ?? recorderHomeOf(opts.nethackrc);
  const ENV = {
    // The recorder ran under TERM=xterm-256color (upstream
    // docs/recording-environment.md). Nothing downstream reads the string
    // itself except three prefix tests that all miss for both this value and
    // the old 'ansi' — termcap.c's "5620" check and options.c's "AT" / "vt"
    // console probes — because tgetent() below is a stub that answers from a
    // fixed capability table rather than a terminfo database. Pinned anyway so
    // the environment matches the recording on paper as well as in effect; the
    // one capability that *is* observable, Co=256, is set in TERMCAP_NUM.
    TERM: 'xterm-256color',
    HOME: tmpHome,
    // Phase II config.unix_username: the account sysconf's lists check.
    ...(typeof opts.unixUser === 'string' ? { USER: opts.unixUser, LOGNAME: opts.unixUser } : {}),
    NETHACKDIR: HACKDIR,
    NETHACK_FIXED_DATETIME: datetime,
    NETHACK_RNGLOG: 'memory',
    NETHACK_SEED: seed,
    NOMUX_MARKERS: ENV_C2JS_NOMUX || '1',
    // The recorder ran with NETHACK_NO_DELAY=1 (tools/play-record.mjs,
    // scripts/record-session.mjs). In tty_delay_output that is the branch that
    // calls nomux_capture_write_screen() — i.e. it is what makes the
    // intermediate animation frames (zap beams, thrown objects, hurtle steps,
    // explosions) get emitted as KIND=anim markers at all. Without it we fell
    // through to the ospeed/`nh_CM` padding loop, which is a no-op here, so we
    // emitted zero anim frames and scored 0/1483 on the supplemental metric.
    NETHACK_NO_DELAY: '1',
    // Per-run overrides. Nothing in scoring sets these; they exist for the
    // differential oracle, which uses THEMERM / THEMERMFILL — NetHack's own
    // developer hook, read by nhl_get_debug_themerm_name() (nhlua.c:1147) in
    // wizard mode — to force one particular themed room or fill on every
    // level, so that a themeroom the reservoir sampling picks once in a
    // thousand can be compared in a real game. See NOTES-lua-port.md §15.
    ...(opts.env || {}),
  };

  // ---------------- VFS: vendored base + write overlay ----------------------
  //
  // Three layers, highest first:
  //   overlay   writes made by the game (save/level/bones files, record,
  //             logfile, ...). Persisted across segments via `storage`.
  //   bootFiles per-boot injected files ($HOME/.nethackrc). Not persisted —
  //             the judge hands us the rc text on every segment anyway, and
  //             keeping it out of the overlay keeps `storage` to game state.
  //   vendored  the read-only playground baked into data/nethackdir.
  //
  // unlink() removes only from the overlay, exactly as the pre-VFS harness did
  // (it could never delete the real install dir either), so a vendored file
  // stays visible after the game unlinks it. getlock()/eraseoldlocks() depend
  // on that: the stale alock.* left behind by the C recorder must stay readable.

  let currentDir = '/';
  const resolveP = (p) => (p.startsWith('/') ? p : (currentDir === '/' ? '/' + p : currentDir + '/' + p));

  const HACKDIR_PREFIX = HACKDIR + '/';
  const vendoredName = (p) => (p.startsWith(HACKDIR_PREFIX) ? p.slice(HACKDIR_PREFIX.length) : null);
  const VFS_DIRS = new Set(['/', '/tmp', HACKDIR, tmpHome, ...VENDORED_DIRS.map((d) => HACKDIR_PREFIX + d)]);

  const bootFiles = new Map();
  if (opts.nethackrc) bootFiles.set(tmpHome + '/.nethackrc', new TextEncoder().encode(opts.nethackrc)); // written as UTF-8 by the recorder

  // Lua->JS script ports (roadmap 1.10). Bound below, after the transpiled
  // module graph has been imported — js/lua-js/bridge.mjs pulls in lapi/sp_lev/
  // nhlsel/nhlobj, and importing those ahead of unixmain.js would reorder the
  // generated graph's cyclic module initialisation. Null until then, and null
  // for good when no script is ported, in which case every path below is the
  // pre-1.10 path byte for byte. See js/lua-js/registry.mjs.
  let luaPort = null;

  const overlay = new Map();
  if (storage) {
    try {
      const raw = storage.getItem('c2js-overlay');
      if (raw) for (const [k, b64] of Object.entries(JSON.parse(raw))) overlay.set(k, b64ToBytes(b64));
    } catch {}
  }
  const persistOverlay = () => {
    if (!storage) return;
    try {
      const o = {};
      for (const [k, v] of overlay) o[k] = bytesToB64(v);
      storage.setItem('c2js-overlay', JSON.stringify(o));
    } catch {}
  };
  const realRead = (p) => {
    p = resolveP(p);
    if (overlay.has(p)) return overlay.get(p);
    if (bootFiles.has(p)) return bootFiles.get(p).slice();
    const v = vendoredName(p);
    // .slice(): callers may mutate what they get back (ungetc pushes a byte
    // into fd.data), and the vendored decode cache is shared.
    if (v !== null) { const b = readVendored(v); if (b) return b.slice(); }
    return null;
  };
  const realStat = (p) => {
    p = resolveP(p);
    if (overlay.has(p)) return { exists: true, size: overlay.get(p).length, isDir: false, isFile: true, mtime: 0 };
    if (bootFiles.has(p)) return { exists: true, size: bootFiles.get(p).length, isDir: false, isFile: true, mtime: 0 };
    const v = vendoredName(p);
    if (v !== null) {
      const st = statVendored(v);
      if (st) return { exists: true, size: st.size, isDir: false, isFile: true, mtime: st.mtime };
    }
    if (VFS_DIRS.has(p)) return { exists: true, size: 0, isDir: true, isFile: false, mtime: 0 };
    return { exists: false, size: 0, isDir: false, isFile: false, mtime: 0 };
  };
  const realWrite = (p, bytes) => { overlay.set(resolveP(p), bytes); };

  let nextFd = 100;
  const fds = new Map();
  // errno: C code branches on it after failed syscalls (getlock's open()
  // takes goto gotlock only when errno == ENOENT). Darwin ENOENT = 2.
  const setErrno = (n) => {
    g.__errnoBuf[0] = n & 255; g.__errnoBuf[1] = (n >> 8) & 255;
    g.__errnoBuf[2] = (n >> 16) & 255; g.__errnoBuf[3] = (n >> 24) & 255;
  };
  function openFd(p, mode) {
    // One buffer per open file: reads and writes share `data` (capacity) and `len`.
    const m = mode.replace('b', '');
    const creating = m[0] === 'w' || m[0] === 'a';
    if (creating) {
      const rp = resolveP(p), dir = rp.slice(0, Math.max(rp.lastIndexOf('/'), 1));
      if (!VFS_DIRS.has(dir)) { setErrno(2); return -1; }
    }
    const old = m[0] === 'w' ? null : realRead(p);
    if (!old && m[0] === 'r') { setErrno(2); return -1; }
    const fd = nextFd++;
    // a stream that may write in place gets its own copy: the overlay's bytes are shared (vfs below)
    const data = old ? (m.includes('+') ? old.slice() : old) : new Uint8Array(0);
    const f = { path: p, data, len: data.length, pos: m[0] === 'a' ? data.length : 0, readable: m[0] === 'r' || m.includes('+'), write: m[0] !== 'r' || m.includes('+'), append: m[0] === 'a', dirty: m[0] === 'w' };
    fds.set(fd, f);
    if (m[0] === 'w') realWrite(p, new Uint8Array(0));
    return fd;
  }
  /** Make room to write n bytes at the file position (past the end leaves zeros); returns the offset. */
  function fdRoom(f, n) {
    const at = f.append ? f.len : f.pos, end = at + n;
    if (end > f.data.length) {
      const grown = new Uint8Array(Math.max(end, f.data.length * 2, 64));
      grown.set(f.data.subarray(0, f.len));
      f.data = grown;
    }
    if (at > f.len) f.data.fill(0, f.len, at);
    if (end > f.len) f.len = end;
    f.pos = end;
    f.dirty = true;
    return at;
  }
  function fdFlush(fd) {
    const f = fds.get(fd);
    // Only a stream that changed the file rewrites it: files.c check_recordfile()
    // opens `record` O_RDWR just to prove it exists, and that must leave it alone.
    if (!f || !f.write || !f.dirty) return;
    realWrite(f.path, f.data.slice(0, f.len));
    f.dirty = false;
  }

  // ---------------- output collection + shims ----------------

  const stdoutChunks = [];
  // Interactive play streams frames out through the sink as they happen and
  // never looks at the accumulated buffer, so don't grow one: a long game is
  // thousands of 2 KB screens.
  const out = (s) => { if (!waitForKey && !opts.residentKey) stdoutChunks.push(s); if (stdoutSink) stdoutSink(s); };
  const err = (s) => { if (trace) traceOut(s); };

  const inputQueue = [];
  // The canonical sessions were captured under tmux, whose pty line discipline
  // maps incoming CR to LF (ICRNL) before the game reads it. The recorder's
  // pipe feed replicates that (record-session.mjs); so must we.
  // Each UTF-16 code unit of the moves string is one key, sent as its low
  // byte, as record-session.mjs does (Buffer.from(moves[i], 'latin1')). Keys
  // up to U+00FF are unchanged; an emoji is two keys.
  for (let i = 0; i < moves.length; i++) {
    const c = moves.charCodeAt(i);
    inputQueue.push(c === 13 ? 10 : c & 0xff);
  }

  const g = globalThis;
  const cptr = await import('../cptr.js');
  let __traceN = 0;
  function __trace(...a) { if (trace && ++__traceN <= 400) traceOut('[trace] ' + a.map(String).join(' ') + '\n'); }

  g.getenv = (name) => { __trace('getenv', name && name.buf ? cptr.cstr(name) : name);
    name = typeof name === 'string' ? name : cptr.cstr(name);
    if (name in ENV) return cptr.lit(ENV[name]);
    if (name === 'NETHACK_RNGLOG') return cptr.lit('memory');
    return null;
  };
  g.setenv = (name, val, overwrite) => { ENV[cptr.cstr(name)] = cptr.cstr(val); return 0; };
  g.unsetenv = (name) => { delete ENV[cptr.cstr(name)]; return 0; };

  g.exit = (code) => { __trace('exit', code); throw { __bootExit: code }; };
  g.__builtin_expect = (v, e) => v;
  g.__builtin_object_size = (p, t) => -1n;
  g.__builtin_huge_val = () => Infinity;
  function memsetAny(dst, val, n) {
    if (dst && dst.isBox) {
      if (val === 0) { dst.v = typeof dst.v === 'bigint' ? 0n : 0; return dst; }
      const view = cptr.byteView(dst);
      for (let i = 0; i < n; i++) view.buf[i] = val & 0xFF;
      return dst;
    }
    if (dst && Array.isArray(dst.buf)) {
      const B = dst.buf;
      const nested = B.length === 0 || Array.isArray(B[0]) || B[0] instanceof Uint8Array;
      if (!nested) { for (let i = 0; i < n; i++) B[dst.off + i] = val & 0xFF; return dst; }
      let off = dst.off, remaining = n, idx = 0;
      while (remaining > 0 && idx < B.length) {
        const row = B[idx++];
        const rowLen = Array.isArray(row) ? row.reduce((s, r) => s + r.length, 0) : row.length;
        if (off >= rowLen) { off -= rowLen; continue; }
        const k = Math.min(remaining, rowLen - off);
        memsetAny({ buf: row, off }, val, k);
        remaining -= k; off = 0;
      }
      return dst;
    }
    if (dst.buf) cptr.__mark(dst.buf); // before span's fresh view (cptr.js __dirty)
    dst = cptr.span(dst, n); // subarray views: widen when span crosses the view end
    for (let i = 0; i < n; i++) cptr.st1(cptr.add(dst, i), val);
    return dst;
  }
  g.__builtin___memset_chk = (dst, val, len, max) => memsetAny(dst, val, Number(len));
  g.__builtin___strncpy_chk = (dst, src, n, max) => {
    n = Number(n);
    let i = 0;
    for (; i < n; i++) { const c = cptr.ld1u(cptr.add(src, i)); cptr.st1(cptr.add(dst, i), c); if (c === 0) { i++; break; } }
    for (; i < n; i++) cptr.st1(cptr.add(dst, i), 0);
    return dst;
  };
  g.__builtin___strncat_chk = (dst, src, n, max) => {
    n = Number(n);
    const d = Number(cptr.strlen(dst));
    let i = 0;
    for (; i < n; i++) { const c = cptr.ld1u(cptr.add(src, i)); cptr.st1(cptr.add(dst, d + i), c); if (c === 0) return dst; }
    cptr.st1(cptr.add(dst, d + n), 0);
    return dst;
  };
  g.__assert_rtn = (fn, file, line, expr) => { throw new Error(`assert failed: ${cptr.cstr(expr)} @ ${cptr.cstr(file)}:${line} (${cptr.cstr(fn)})`); };
  // abort() ends the C process (SIGABRT). NetHack reaches it from panic()
  // after "Oops...", wait_synch() and the error save -- e.g. a monster
  // entering a wished "magic portal to nowhere" (trap->dst unset) panics in
  // ledger_to_dnum(), in C as in the port. The recorder just stops capturing
  // when the process dies, so end the game like exit() does (status 134 =
  // 128 + SIGABRT) instead of throwing an Error: the scorer zeroes a whole
  // session on an exception.
  g.abort = () => { __trace('abort'); throw { __bootExit: 134 }; };
  g.backtrace = (buf, size) => 0;
  g.backtrace_symbols = (buf, size) => null;
  g.backtrace_symbols_fd = (buf, size, fd) => {};
  g.getpid = () => 4242;
  // dosuspend (^Z) calls kill(getpid(), SIGTSTP) then redraws on resume. A
  // recorded live session CAN contain ^Z (the recorder survives job control
  // under the player's shell); the replay must take the same path: no-op the
  // signal, so suspend falls straight through to the resume/redraw code —
  // observably identical to what the recording captured. Found by Noah
  // pressing ^Z mid-game with the live mirror attached.
  g.kill = (pid, sig) => 0;
  g.raise = (sig) => 0;
  // POSIX regex for nhregex (sys/share/posixregex.c): the user patterns
  // behind msgtype, autopickup exceptions and menucolors.  See
  // js/boot/posix-ere.mjs for why `new RegExp(pattern)` is not a stand-in
  // for regcomp(3) here — the game shows the player regerror()'s wording
  // verbatim when a pattern is bad, and the two languages disagree about
  // which patterns *are* bad.
  const __regexps = new Map();
  g.regcomp = (preg, pat, flags) => {
    __regexps.delete(preg.buf);
    const r = ereCompile(cptr.cstr(pat));
    if (r.err) return r.err;
    // 's' (dotAll): POSIX '.' matches newline unless REG_NEWLINE is given,
    // and nhregex never gives it.
    try { __regexps.set(preg.buf, new RegExp(r.src, 's')); }
    catch { return REG_BADPAT; }   // unreachable: ereCompile builds the src
    return 0;
  };
  g.regexec = (preg, str, nmatch, pmatch, eflags) => {
    const re = __regexps.get(preg.buf);
    return re && re.test(cptr.cstr(str)) ? 0 : REG_NOMATCH;
  };
  g.regerror = (code, preg, errbuf, size) => {
    const s = regErrorText(Number(code));
    const room = Number(size);
    if (errbuf && room > 0) cptr.writeStr(errbuf, s.slice(0, room - 1));
    return BigInt(s.length + 1);   // size_t: bytes needed, including the NUL
  };
  g.regfree = (preg) => { __regexps.delete(preg.buf); };
  g.__errnoBuf = new Uint8Array(4);
  g.__error = () => cptr.decay(g.__errnoBuf);
  g.perror = (s) => {
    const e = g.__errnoBuf[0] | (g.__errnoBuf[1] << 8) | (g.__errnoBuf[2] << 16) | (g.__errnoBuf[3] << 24);
    err(`${s ? cptr.cstr(s) : ''}: error ${e}\n`);
  };
  g.atoi = (p) => Number(BigInt.asIntN(32, strtoCore(cptr.cstr(p), 10, true).value));
  g.realloc = (p, n) => {
    n = Number(n);
    if (p === null) return cptr.malloc(n);
    const nb = cptr.malloc(n);
    nb.buf.set(p.buf.slice(p.off, p.off + Math.min(n, p.buf.length - p.off)), 0);
    return nb;
  };
  g.isspace = (c) => (c === 32 || (c >= 9 && c <= 13)) ? 1 : 0;
  g.isdigit = (c) => (c >= 48 && c <= 57) ? 1 : 0;
  g.isalpha = (c) => ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) ? 1 : 0;
  g.isalnum = (c) => (g.isalpha(c) || g.isdigit(c)) ? 1 : 0;
  g.islower = (c) => (c >= 97 && c <= 122) ? 1 : 0;
  g.isprint = (c) => (c >= 32 && c <= 126) ? 1 : 0;
  g.ispunct = (c) => (g.isprint(c) && !g.isalnum(c) && c !== 32) ? 1 : 0;
  g.iscntrl = (c) => (c >= 0 && (c < 32 || c === 127)) ? 1 : 0;
  g.toupper = (c) => (c >= 97 && c <= 122) ? c - 32 : c;
  g.strcmp = (a, b) => cptr.bytesCmp(a, b, Infinity, false);
  g.strcasecmp = (a, b) => cptr.bytesCmp(a, b, Infinity, true);
  g.strncasecmp = (a, b, n) => cptr.bytesCmp(a, b, Number(n), true);
  g.memchr = (p, c, n) => { c = Number(c) & 0xFF; for (let i = 0; i < Number(n); i++) { if (p.buf[p.off + i] === c) return cptr.add(p, i); } return null; };
  g.memcmp = (a, b, n) => { n = Number(n); for (let i = 0; i < n; i++) { const d = (a.buf[a.off + i] ?? 0) - (b.buf[b.off + i] ?? 0); if (d) return d; } return 0; };
  g.memmove = (dst, src, n) => cptr.memcpy(dst, src, n);
  g.strspn = (s, accept) => { const a = cptr.cstr(accept); const t = cptr.cstr(s); let i = 0; while (i < t.length && a.includes(t[i])) i++; return BigInt(i); };
  g.strcspn = (s, reject) => { const r = cptr.cstr(reject); const t = cptr.cstr(s); let i = 0; while (i < t.length && !r.includes(t[i])) i++; return BigInt(i); };
  g.strpbrk = (s, accept) => { const a = cptr.cstr(accept); const t = cptr.cstr(s); for (let i = 0; i < t.length; i++) if (a.includes(t[i])) return cptr.add(s, i); return null; };
  g.memset = (dst, val, n) => memsetAny(dst, val, Number(n));
  g.atol = (p) => strtoCore(cptr.cstr(p), 10, true).value;
  const strto = (p, endptr, base, signed) => {
    const { value, end, errno } = strtoCore(cptr.cstr(p), Number(base), signed);
    if (errno) setErrno(errno);
    if (endptr && endptr !== null) cptr.stPtr(endptr, cptr.add(p, end));
    return value;
  };
  g.strtoul = (p, endptr, base) => strto(p, endptr, base, false);
  g.strtol = (p, endptr, base) => strto(p, endptr, base, true);
  installExtraLibc(g);
  g.sscanf = (str, fmt, ...args) => scanfCore(cptr.cstr(str), cptr.cstr(fmt), args).assigned;
  g.fscanf = (f, fmt, ...args) => {
    const fd = fds.get(f.__fd);
    if (!fd || !fd.readable || fd.pos >= fd.len) return -1; // EOF before any conversion
    let s = '';
    for (let i = fd.pos; i < fd.len; i++) s += String.fromCharCode(fd.data[i]);
    const { assigned, consumed } = scanfCore(s, cptr.cstr(fmt), args);
    fd.pos += consumed;
    return assigned;
  };
  g.atof = (p) => strtodCore(cptr.cstr(p)).value;
  // libm (Lua VM float paths): IEEE-double ops map 1:1 onto JS Math
  g.floor = Math.floor;
  g.ceil = Math.ceil;
  g.fabs = Math.abs;
  g.sqrt = Math.sqrt;
  // C99: 1 to anything, and -1 to an infinity, are 1. JS says NaN.
  g.pow = (x, y) => (x === 1 || (x === -1 && Math.abs(y) === Infinity) ? 1 : Math.pow(x, y));
  g.fmod = (a, b) => a % b;
  g.abs = (x) => Math.abs(Number(x)) | 0;
  g.labs = (x) => BigInt(Math.abs(Number(x)));
  g.getuid = () => 501;
  g.geteuid = () => 501;
  g.getgid = () => 20;
  g.umask = (m) => 0o22;

  function makePasswd(p) {
    const b = cptr.alloc(72);
    cptr.stPtr(b, cptr.lit(p.pw_name));
    cptr.stPtr(cptr.add(b, 8), cptr.lit(p.pw_passwd));
    cptr.stI32(cptr.add(b, 16), p.pw_uid);
    cptr.stI32(cptr.add(b, 20), p.pw_gid);
    cptr.stPtr(cptr.add(b, 32), cptr.lit(''));
    cptr.stPtr(cptr.add(b, 40), cptr.lit(p.pw_gecos));
    cptr.stPtr(cptr.add(b, 48), cptr.lit(p.pw_dir));
    cptr.stPtr(cptr.add(b, 56), cptr.lit(p.pw_shell));
    return b;
  }
  g.getpwuid = (uid) => makePasswd({ pw_name: '', pw_passwd: 'x', pw_uid: 501, pw_gid: 20, pw_gecos: '', pw_dir: tmpHome, pw_shell: '/bin/sh' });
  g.getpwnam = (name) => null;
  // NULL like the recorder's environment: the official sessions were recorded
  // under a GENERICUSERS account, so plname is cleared and askname() reads the
  // player name from the session's own keystrokes. With USER/LOGNAME unset and
  // getlogin() NULL, whoami() leaves plname empty and the same path runs.
  g.getlogin = () => null;

  g.signal = (sig, handler) => { __trace('signal', sig); return null; };
  g.sigaction = (sig, act, oact) => 0;
  g.sigemptyset = (set) => 0;
  g.sigfillset = (set) => 0;
  g.sigaddset = (set, sig) => 0;
  g.sigdelset = (set, sig) => 0;
  g.sigprocmask = (how, set, oset) => 0;
  g.sigsuspend = (set) => 0;
  g.CC_MD4_Init = (ctx) => 1;
  g.CC_MD4_Update = (ctx, data, len) => 1;
  g.CC_MD4_Final = (digest, ctx) => { for (let i = 0; i < 16; i++) cptr.st1(cptr.add(digest, i), 0); return 1; };
  g.setsignal = () => {};
  g.error = (fmt, ...args) => {
    const s = cptr.sprintfCore(fmt, args);
    err(s + '\n');
    throw { __bootExit: 1 };
  };
  g.sethanguphandler = (fn) => {};
  // unixtty.c: nonesuch = fpathconf(0, _PC_VDISABLE) — 255 on Darwin
  g.fpathconf = (fd, name) => 255n;
  g.chdir = (p) => { currentDir = resolveP(cptr.cstr(p)); __trace('chdir', currentDir); return 0; };
  g.open = (p, flags, mode) => { __trace('open', cptr.cstr(p), flags);
    const acc = Number(flags) & 3;
    const creat = (Number(flags) & 0x200) !== 0;
    if (creat && !realRead(cptr.cstr(p))) {
      const fd0 = openFd(cptr.cstr(p), 'w');
      if (fd0 < 0) return fd0;
      fds.delete(fd0);
    }
    const m = acc === 0 ? 'r' : acc === 2 ? 'r+' : 'w';
    return openFd(cptr.cstr(p), m);
  };
  g.creat = (p, mode) => { const fd = openFd(cptr.cstr(p), 'w'); return fd; };
  g.read = (fd, buf, n) => {
    if (buf && buf.isBox) {
      const tmp = cptr.alloc(Number(n));
      const r = g.read(fd, tmp, n);
      if (r > 0) {
        if (Number(n) <= 4) { let v = 0; for (let i = Number(n) - 1; i >= 0; i--) v = (v << 8) | cptr.ld1u(cptr.add(tmp, i)); buf.v = v; }
        else { let v = 0n; for (let i = Math.min(Number(n), 8) - 1; i >= 0; i--) v = (v << 8n) | BigInt(cptr.ld1u(cptr.add(tmp, i))); buf.v = v; }
      }
      return r;
    }
    if (Number(fd) === 0) { // stdin: same queue + end-of-run semantics as getchar
      const c = g.getchar();
      cptr.st1(buf, c);
      return 1;
    }
    const f = fds.get(fd);
    if (!f || !f.readable) { setErrno(9); return -1; }
    const avail = Math.min(Number(n), f.len - f.pos);
    if (avail <= 0) return 0;
    for (let i = 0; i < avail; i++) cptr.st1(cptr.add(buf, i), f.data[f.pos + i]);
    f.pos += avail;
    return avail;
  };
  g.write = (fd, buf, n) => {
    if (buf && buf.isBox) {
      const tmp = cptr.alloc(Number(n));
      if (typeof buf.v === 'bigint') { let x = buf.v; for (let i = 0; i < Number(n); i++) { cptr.st1(cptr.add(tmp, i), Number(x & 0xFFn)); x >>= 8n; } }
      else { let x = Number(buf.v); for (let i = 0; i < Number(n); i++) { cptr.st1(cptr.add(tmp, i), x & 0xFF); x >>>= 8; } }
      return g.write(fd, tmp, n);
    }
    n = Number(n);
    if (fd === 1 || fd === 2) {
      let s = '';
      for (let i = 0; i < n; i++) s += String.fromCharCode(cptr.ld1u(cptr.add(buf, i)));
      if (fd === 1) out(s); else err(s);
      return n;
    }
    const f = fds.get(fd);
    if (!f || !f.write) { setErrno(9); return -1; }
    const at = fdRoom(f, n);
    for (let i = 0; i < n; i++) f.data[at + i] = cptr.ld1u(cptr.add(buf, i));
    return n;
  };
  g.close = (fd) => { fdFlush(fd); fds.delete(fd); return 0; };
  // the template's XXXXXX become a name no open file has
  g.mkstemp = (t) => {
    const name = cptr.cstr(t), base = name.slice(0, -6);
    for (let i = 0; ; i++) {
      const p = `${base}${String(i).padStart(6, '0')}`;
      if (realRead(p)) continue;
      cptr.writeStr(t, p);
      return openFd(p, 'w');
    }
  };
  g.lseek = (fd, off, whence) => {
    const f = fds.get(fd);
    if (!f) return -1;
    const to = (whence === 0 ? 0 : whence === 1 ? f.pos : f.len) + Number(off);
    if (to < 0) { setErrno(22); return -1n; }
    f.pos = to;
    return BigInt(to);
  };
  g.getcwd = (buf, size) => { if (buf && buf.buf !== undefined) { cptr.writeStr(buf, HACKDIR); return buf; } return cptr.lit(HACKDIR); };
  g.access = (p, mode) => { if (realStat(cptr.cstr(p)).exists) return 0; setErrno(2); return -1; };
  g.stat = (p, sb) => {
    const st = realStat(cptr.cstr(p));
    if (!st.exists) { setErrno(2); return -1; }
    if (sb && sb.buf !== undefined) {
      cptr.stU64(cptr.add(sb, 96), BigInt(st.mtime));
      cptr.stU64(cptr.add(sb, 40), BigInt(st.size));
      cptr.stI32(cptr.add(sb, 4), 0o100644);
    }
    return 0;
  };
  g.lstat = g.stat;
  g.fstat = (fd, sb) => { const f = fds.get(fd); if (!f) return -1; cptr.stU64(cptr.add(sb, 40), BigInt(f.len)); cptr.stI32(cptr.add(sb, 4), 0o100644); return 0; };
  g.chmod = (p, mode) => 0;
  // fork/exec save-file compression (files.c docompress_file): the recorder's
  // C forks /usr/bin/compress with stdio redirected onto the files; success is
  // silent and the parent unlinks the source. We emulate the parent path only:
  // fork "succeeds", wait() reports child exit 0, and the success-path unlink
  // becomes the rename the compressor pair would have produced — identity
  // "compression" (.Z bytes == original), read back only by the same
  // uncompress emulation. No screen output, matching a successful C compress.
  let __compressPending = false;
  g.fork = () => 42;
  g.wait = (statusp) => { if (statusp) cptr.stI32(statusp, 0); __compressPending = true; return 42n; };
  g.unlink = (p) => {
    const path = resolveP(cptr.cstr(p));
    if (__compressPending) {
      __compressPending = false;
      const data = overlay.get(path) ?? realRead(cptr.cstr(p));
      if (data) {
        const dst = path.endsWith('.Z') ? path.slice(0, -2) : path + '.Z';
        overlay.set(dst, data);
      }
    }
    // vendored and boot files stay visible after an unlink (see the VFS note above)
    const known = overlay.delete(path) || overlay.delete(cptr.cstr(p)) || realStat(cptr.cstr(p)).exists; // legacy unresolved-key writes
    if (!known) { setErrno(2); return -1; }
    return 0;
  };
  g.mkdir = (p, mode) => { VFS_DIRS.add(resolveP(cptr.cstr(p))); return 0; };
  g.link = (a, b) => 0;
  g.remove = (p) => g.unlink(p);
  g.rename = (a, b) => { const d = realRead(cptr.cstr(a)); if (!d) { setErrno(2); return -1; } realWrite(cptr.cstr(b), d); overlay.delete(resolveP(cptr.cstr(a))); return 0; };
  g.rmdir = (p) => 0;
  // Directories over the VFS. files.c get_saved_games() lists save/ for the
  // restore menu, reached whenever a saved game exists and no name is set.
  // Entries are a snapshot taken at opendir, sorted; struct dirent is Darwin's
  // 64-bit-inode layout (d_ino 0, d_seekoff 8, d_reclen 16, d_namlen 18,
  // d_type 20, d_name 21; 1048 bytes), reused by each readdir as in C.
  const DIRENT_SIZE = 1048, DT_DIR = 4, DT_REG = 8;
  function dirEntries(p) {
    const parts = [];
    for (const s of resolveP(p).split('/')) {
      if (s === '..') parts.pop(); else if (s && s !== '.') parts.push(s);
    }
    const base = '/' + parts.join('/');
    if (!VFS_DIRS.has(base)) { setErrno(realStat(base).exists ? 20 : 2); return null; }
    const pre = base === '/' ? '/' : base + '/';
    const names = new Set(['.', '..']);
    const add = (k) => {
      if (!k.startsWith(pre)) return;
      const r = k.slice(pre.length);
      if (r && !r.includes('/')) names.add(r);
    };
    for (const k of overlay.keys()) add(k);
    for (const k of bootFiles.keys()) add(k);
    for (const k of VFS_DIRS) add(k);
    for (const k of VENDORED_FILE_NAMES) add(HACKDIR_PREFIX + k);
    return [...names].sort().map((name) => ({
      name, type: name === '.' || name === '..' || VFS_DIRS.has(pre + name) ? DT_DIR : DT_REG,
    }));
  }
  g.opendir = (p) => {
    const entries = dirEntries(cptr.cstr(p));
    return entries && { entries, at: 0, ent: { buf: new Uint8Array(DIRENT_SIZE), off: 0 } };
  };
  g.readdir = (d) => {
    if (d.at >= d.entries.length) return null;
    const { name, type } = d.entries[d.at++], b = d.ent.buf;
    const bytes = bytesOfString(name);
    b.fill(0);
    new DataView(b.buffer).setBigUint64(0, BigInt(d.at + 1), true);
    new DataView(b.buffer).setBigUint64(8, BigInt(d.at), true);
    new DataView(b.buffer).setUint16(16, DIRENT_SIZE, true);
    new DataView(b.buffer).setUint16(18, bytes.length, true);
    b[20] = type;
    b.set(bytes.subarray(0, DIRENT_SIZE - 22), 21);
    return d.ent;
  };
  g.closedir = (d) => 0;
  g.rewinddir = (d) => { d.at = 0; };
  g.telldir = (d) => BigInt(d.at);
  g.seekdir = (d, at) => { d.at = Number(at); };
  g.flock = (fd, op) => 0;
  g.fcntl = (fd, cmd, arg) => 0;
  g.ioctl = (fd, req, argp) => {
    if (argp && argp.buf !== undefined) {
      cptr.stI16(cptr.add(argp, 0), 24);
      cptr.stI16(cptr.add(argp, 2), 80);
    }
    return 0;
  };
  g.isatty = (fd) => 1;
  g.tcdrain = (fd) => 0;
  g.tcgetattr = (fd, t) => 0;
  g.tcsetattr = (fd, act, t) => 0;
  g.cfgetispeed = () => 13;
  g.cfgetospeed = () => 13;

  // Timezone the recording was made in, as a fixed offset from UTC.
  //
  // NETHACK_FIXED_DATETIME is a *wall-clock* string; calendar.c turns it
  // into a time_t with mktime(), i.e. through the recording machine's
  // timezone, and it copies tm_isdst from the real clock at record time,
  // so one constant offset applies to every session regardless of the
  // simulated date. Interpreting the string in the *host's* local zone
  // instead (what this used to do) makes the port's output depend on
  // where it runs: the absolute value of ubirthday feeds shknam.c's
  //     nseed = (int)((long) ubirthday / 257L);
  //     name_wanted += ledger_no() + (nseed % 13) - (nseed % 5);
  // which picks the shopkeeper's name out of shkarmors[] &c. Recorded
  // seed0002 names the armor shopkeeper "Ermenak" (index 9); a host in
  // US Central produced "Kadirli" (index 11), and -04:00 is the offset
  // that reproduces the recording. Wall-clock-only consumers (night(),
  // yyyymmddhhmmss(), phase_of_the_moon()) round-trip unchanged because
  // localtime()/mktime() below use the same constant.
  // Phase II gives every game its own fixed zone (config.tzOffset, minutes to
  // add to local time to get UTC); the recorder runs it as a DST-free zone.
  const FIXED_TZ_MIN = Number.isInteger(opts.tzOffset) ? opts.tzOffset : null;
  const REC_UTC_OFFSET_SEC = FIXED_TZ_MIN === null ? -4 * 3600 : -FIXED_TZ_MIN * 60;

  g.time = (tloc) => { __trace('time');
    const t = BigInt(Math.floor(Date.UTC(
      Number(datetime.slice(0, 4)), Number(datetime.slice(4, 6)) - 1, Number(datetime.slice(6, 8)),
      Number(datetime.slice(8, 10)), Number(datetime.slice(10, 12)), Number(datetime.slice(12, 14))
    ) / 1000) - REC_UTC_OFFSET_SEC);
    if (tloc && tloc.isBox) tloc.v = t;
    else if (tloc && tloc.buf !== undefined) cptr.stU64(tloc, t);
    return t;
  };
  // localtime(), unlike mktime() above, is NOT a constant offset. The recorder
  // ran with TZ=America/New_York (docs/recording-environment.md upstream), so
  // localtime() applies that zone's real rules to the time_t: EDT (-04:00) in
  // summer, EST (-05:00) in winter. Reusing REC_UTC_OFFSET_SEC here — what this
  // used to do — hands back a wall clock one hour late for every session whose
  // *simulated* datetime falls outside DST, even though the time_t itself is
  // right. That is visible in three separate places:
  //   tm_hour  night() is `hour < 6 || hour > 21` and midnight() is `hour == 0`
  //            (calendar.c), so an off-by-one hour flips "It is nighttime." on
  //            the ^X attributes screen and the midnight undead bonus.
  //   tm_yday  phase_of_the_moon() is
  //              ((((tm_yday + epact) * 6) + 11) % 177) / 22) & 7
  //            so when the -05:00 correction rolls the date back a day (any
  //            datetime in the 00:00..00:59 hour), the moon phase changes and
  //            the game opens with a different "Be careful!  New moon tonight."
  //            / "You are lucky!  Full moon tonight." pline — a --More-- that
  //            shifts every following keystroke.
  //   tm_wday/tm_mday  friday_13th() is `tm_wday == 5 && tm_mday == 13`, and
  //            yyyymmdd() feeds the tombstone/record-file date.
  // Verified against the patched C recorder: probe sessions at 20261120220000
  // and 20261225060000 (night() flip) and 20260101003000 (date rollback) all
  // diverged with the fixed offset and match with the zone rules.
  const REC_TZ = 'America/New_York';
  // Both the formatter and the decoded fields hang off globalThis rather than
  // this closure. Constructing an Intl.DateTimeFormat costs ~18 ms (it faults
  // in ICU's zone tables) and js/boot/isolation.mjs re-instantiates this whole
  // module graph per segment, so a closure-local one is paid per segment and
  // shows up in the scored startup number. The zone is a fixed constant, so a
  // process-wide cache is sound; and getlt() re-parses the same pinned datetime
  // on every call (night(), midnight(), phase_of_the_moon(), friday_13th(),
  // getyear() all route through it), so memoising by time_t matters too.
  const __ltG = (globalThis.__c2jsLocaltime ||= { fmt: null, cache: new Map() });
  function ltFields(sec) {
    if (FIXED_TZ_MIN !== null) return fixedZoneFields(sec);
    let f = __ltG.cache.get(sec);
    if (f) return f;
    __ltG.fmt ||= new Intl.DateTimeFormat('en-US', {
      timeZone: REC_TZ, hourCycle: 'h23', era: 'short',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    const parts = __ltG.fmt.formatToParts(new Date(sec * 1000));
    const o = {};
    for (const p of parts) if (p.type !== 'literal') o[p.type] = p.value;
    let year = Number(o.year);
    if (o.era === 'BC') year = 1 - year;  // 1 BC is astronomical year 0
    const mon = Number(o.month) - 1, mday = Number(o.day);
    const hour = Number(o.hour) % 24, min = Number(o.minute), s = Number(o.second);
    // Date.UTC maps a two-digit year into 1900..1999, which none of these are
    // (America/New_York time_t values land in 1883..9999), but be explicit.
    const utc = (y, m, d, hh = 0, mm = 0, ss = 0) => {
      const ms = Date.UTC(y, m, d, hh, mm, ss);
      return (y >= 0 && y <= 99) ? new Date(ms).setUTCFullYear(y) : ms;
    };
    const localMs = utc(year, mon, mday, hour, min, s);
    const dayMs = utc(year, mon, mday);
    const janMs = utc(year, 0, 1);
    const offsetSec = Math.round(localMs / 1000) - sec;
    f = {
      sec: s, min, hour, mday, mon, year: year - 1900,
      wday: ((Math.floor(dayMs / 86400000) % 7) + 11) % 7,  // 1970-01-01 was a Thursday (4)
      yday: Math.round((dayMs - janMs) / 86400000),
      // EST is -05:00, EDT -04:00; anything else (pre-1883 LMT) is standard time.
      isdst: offsetSec === -4 * 3600 ? 1 : 0,
    };
    __ltG.cache.set(sec, f);
    return f;
  }
  // Phase II: local time is UTC shifted by the fixed offset; never DST. The
  // zone abbreviation is the POSIX numeric form the recorder's Etc/GMT zone
  // reports ("-05", "+0530").
  function fixedZoneFields(sec) {
    const gmtoff = -FIXED_TZ_MIN * 60;
    const a = Math.abs(gmtoff), hh = String(Math.floor(a / 3600)).padStart(2, '0');
    const mm = Math.floor(a / 60) % 60;
    const name = (gmtoff < 0 ? '-' : '+') + hh + (mm ? String(mm).padStart(2, '0') : '');
    return { ...utcFields(sec + gmtoff), gmtoff, zone: cptr.lit(name) };
  }
  g.localtime = (tp) => makeTm(ltFields(Number(cptr.ldI64(tp))), __tmStatic);
  g.localtime_r = (tp, out) => makeTm(ltFields(Number(cptr.ldI64(tp))), out);
  const __tmStatic = { buf: new Uint8Array(56), off: 0 }; // sizeof(struct tm); one shared buffer, as in C
  const __zoneEST = cptr.lit('EST'), __zoneEDT = cptr.lit('EDT'), __zoneUTC = cptr.lit('UTC');
  function makeTm(t, p) {
    const ints = [t.sec, t.min, t.hour, t.mday, t.mon, t.year, t.wday, t.yday, t.isdst];
    ints.forEach((v, i) => cptr.stI32(cptr.add(p, i * 4), v));
    cptr.stI64(cptr.add(p, 40), BigInt(t.gmtoff ?? (t.isdst ? -4 * 3600 : -5 * 3600)));
    cptr.stPtr(cptr.add(p, 48), t.zone ?? (t.isdst ? __zoneEDT : __zoneEST));
    return p;
  }
  const utcFields = (sec) => {
    const d = new Date(sec * 1000), y = d.getUTCFullYear();
    return { sec: d.getUTCSeconds(), min: d.getUTCMinutes(), hour: d.getUTCHours(), mday: d.getUTCDate(), mon: d.getUTCMonth(), year: y - 1900, wday: d.getUTCDay(), yday: Math.floor((Date.UTC(y, d.getUTCMonth(), d.getUTCDate()) - Date.UTC(y, 0, 1)) / 86400000), isdst: 0, gmtoff: 0, zone: __zoneUTC };
  };
  g.gmtime_r = (tp, out) => makeTm(utcFields(Number(cptr.ldI64(tp))), out);
  g.gmtime = (tp) => makeTm(utcFields(Number(cptr.ldI64(tp))), __tmStatic);
  g.mktime = (tm) => {
    const rd = (o) => cptr.ldI32(cptr.add(tm, o));
    const ms = Date.UTC(rd(20) + 1900, rd(16), rd(12), rd(8), rd(4), rd(0));
    return BigInt(Math.floor(ms / 1000) - REC_UTC_OFFSET_SEC);
  };
  g.difftime = (a, b) => Number(a) - Number(b);
  g.clock = () => 0;
  g.sleep = (s) => 0;
  g.usleep = (us) => 0;

  g.fopen = (p, mode) => {
    p = cptr.cstr(p); mode = cptr.cstr(mode); __trace('fopen', p, mode);
    if (mode[0] !== 'r') { const fd = openFd(p, mode); return fd < 0 ? null : { __fd: fd }; }
    const fd = openFd(p, mode);
    if (fd < 0) return null;
    // A ported .lua script: hand nhl_loadlua a same-length comment stub (so its
    // alloc(buflen+2) is unchanged) and remember to run the port at fclose.
    const ported = luaPort && luaPort.scriptFor(vendoredName(resolveP(p)));
    if (ported) {
      const f = fds.get(fd);
      const stub = luaPort.onOpen(ported, f.data);
      if (stub) { f.data = stub; f.len = stub.length; f.pos = 0; }
      f.luaPort = ported;
    }
    return { __fd: fd };
  };
  g.freopen = (p, mode, f) => g.fopen(p, mode);
  g.fdopen = (fd, mode) => fds.has(fd) ? { __fd: fd } : null;
  g.fclose = (f) => {
    if (f && f.__fd !== undefined) {
      const fd = fds.get(f.__fd);
      fdFlush(f.__fd);
      fds.delete(f.__fd);
      // nhl_loadlua has finished reading; the stub it holds is an empty chunk.
      // Run the JS port here, where the real chunk's body would have run.
      if (fd && fd.luaPort) luaPort.onClose(fd.luaPort);
    }
    return 0;
  };
  g.fread = (ptr, size, nmemb, f) => {
    const fd = fds.get(f.__fd);
    if (!fd || !fd.readable) return 0n;
    const want = Number(size) * Number(nmemb);
    const avail = Math.min(want, fd.len - fd.pos);
    if (avail <= 0) return 0n;
    if (ptr.isBox) {
      const tmp = cptr.alloc(avail);
      tmp.buf.set(fd.data.slice(fd.pos, fd.pos + avail), 0);
      fd.pos += avail;
      if (avail <= 4) { let v = 0; for (let i = avail - 1; i >= 0; i--) v = (v << 8) | tmp.buf[i]; ptr.v = v; }
      else { let v = 0n; for (let i = Math.min(avail, 8) - 1; i >= 0; i--) v = (v << 8n) | BigInt(tmp.buf[i]); ptr.v = v; }
      return BigInt(Math.floor(avail / Number(size)));
    }
    cptr.__mark(ptr.buf); // a store undo must see (cptr.js __dirty)
    ptr.buf.set(fd.data.slice(fd.pos, fd.pos + avail), ptr.off);
    fd.pos += avail;
    return BigInt(Math.floor(avail / Number(size)));
  };
  g.fwrite = (ptr, size, nmemb, f) => {
    const n = Number(size) * Number(nmemb);
    if (f === g.stdout || f === g.__stdout || f === g.__stdoutp) {
      let s = '';
      for (let i = 0; i < n; i++) s += String.fromCharCode(ptr.buf[ptr.off + i]);
      out(s);
      return BigInt(nmemb);
    }
    if (f === g.stderr || f === g.__stderrp) {
      let s = '';
      for (let i = 0; i < n; i++) s += String.fromCharCode(ptr.buf[ptr.off + i]);
      err(s);
      return BigInt(nmemb);
    }
    const fd = fds.get(f.__fd);
    if (!fd || !fd.write) return 0n;
    const at = fdRoom(fd, n);
    if (ptr.isBox) {
      if (typeof ptr.v === 'bigint') { let x = ptr.v; for (let i = 0; i < n; i++) { fd.data[at + i] = Number(x & 0xFFn); x >>= 8n; } }
      else { let x = Number(ptr.v); for (let i = 0; i < n; i++) { fd.data[at + i] = x & 0xFF; x >>>= 8; } }
      return BigInt(nmemb);
    }
    for (let i = 0; i < n; i++) fd.data[at + i] = ptr.buf[ptr.off + i];
    return BigInt(nmemb);
  };
  g.fseek = (f, off, whence) => { const fd = fds.get(f.__fd); if (!fd) return -1; const to = (whence === 0 ? 0 : whence === 1 ? fd.pos : fd.len) + Number(off); if (to < 0) { setErrno(22); return -1; } fd.pos = to; return 0; };
  g.ftell = (f) => { const fd = fds.get(f.__fd); return fd ? BigInt(fd.pos) : -1n; };
  g.rewind = (f) => { const fd = fds.get(f.__fd); if (fd) fd.pos = 0; };
  g.fgets = (buf, n, f) => {
    const fd = fds.get(f.__fd);
    if (!fd || !fd.readable || fd.pos >= fd.len) return null;
    let line = '', nl = false;
    while (fd.pos < fd.len && line.length < Number(n) - 1) {
      const ch = fd.data[fd.pos++];
      line += String.fromCharCode(ch);
      if (ch === 10) { nl = true; break; }
    }
    // stopped by the end of the file, not by a newline or a full buffer
    if (!nl && line.length < Number(n) - 1) fd.eof = true;
    cptr.writeStr(buf, line);
    return buf;
  };
  g.fputs = (s, f) => { const str = cptr.cstr(s); for (const ch of str) g.fputc(ch.charCodeAt(0), f); return str.length; };
  g.fputc = (c, f) => {
    c &= 0xFF;
    if (f === g.stdout || f === g.__stdout) { out(String.fromCharCode(c)); return c; }
    if (f === g.stderr || f === g.__stderrp) { err(String.fromCharCode(c)); return c; }
    const fd = fds.get(f.__fd);
    if (!fd || !fd.write) return -1;
    const at = fdRoom(fd, 1); // first: it can replace fd.data
    fd.data[at] = c;
    return c;
  };
  g.putchar = (c) => g.fputc(c, g.__stdout);
  g.puts = (s) => { out(cptr.cstr(s) + '\n'); return 0; };
  g.fflush = (f) => { if (f && f.__fd !== undefined) fdFlush(f.__fd); return 0; };
  g.setbuf = (f, buf) => {};
  g.setvbuf = (f, buf, mode, size) => 0;
  // gettty/settty/setftty now come transpiled from sys/share/unixtty.c
  // (patched: seeds erase_char/kill_char/intr_char and computes
  // iflags.cbreak/echo from the zeroed no-tty termios, like the recorder)
  g.fgetc = (f) => { const fd = fds.get(f.__fd); if (!fd || !fd.readable || fd.pos >= fd.len) return -1; return fd.data[fd.pos++]; };
  g.getc = g.fgetc;
  g.putc = (c, f) => g.fputc(c, f);
  // a read that hits the end sets the stream's EOF flag, and a seek clears it
  const noteEof = (name, hit) => { const f0 = g[name]; g[name] = (...a) => { const r = f0(...a); const f = a[a.length - 1]; if (hit(r, a)) { const fd = fds.get(f && f.__fd); if (fd) fd.eof = true; } return r; }; };
  noteEof('fgets', (r) => r === null);
  noteEof('fgetc', (r) => r === -1);
  noteEof('getc', (r) => r === -1);
  noteEof('fread', (r, a) => Number(r) < Number(a[2]));
  for (const name of ['fseek', 'rewind']) { const f0 = g[name]; g[name] = (f, ...a) => { const fd = fds.get(f && f.__fd); if (fd) fd.eof = false; return f0(f, ...a); }; }
  g.feof = (f) => (fds.get(f && f.__fd)?.eof ? 1 : 0);
  g.ferror = () => 0;
  g.clearerr = (f) => { const fd = fds.get(f && f.__fd); if (fd) fd.eof = false; };
  g.ungetc = (c, f) => { const fd = fds.get(f.__fd); if (fd && fd.pos > 0) { fd.pos--; fd.data[fd.pos] = c & 0xFF; } return c; };
  Error.stackTraceLimit = 50;
  g.getchar = () => {
    // The recorder kills the C process right after the final input marker
    // (it is blocked in this read). An empty queue means that point: end the
    // run now — returning EOF here would play ESC keypresses the recording
    // never saw, emitting spurious markers and RNG draws.
    //
    // ...unless we are being played rather than replayed. `opts.waitForKey` is
    // the interactive input source (js/boot/engine-worker.mjs): a *blocking*
    // call that parks this thread until a human presses a key. It is only ever
    // set when the harness runs inside the engine worker; the judge's replay
    // path never passes it, so the branch below is dead code during scoring and
    // the byte-for-byte behaviour of a scored segment is unchanged.
    if (!inputQueue.length) {
      if (waitForKey) {
        const c = waitForKey();
        if (typeof c === 'number' && c >= 0) return c;
      }
      throw new Error('input exhausted');
    }
    // Sampling point for the Lua-port differential oracle: the first key read
    // after a ported script ran is also the first moment the freshly generated
    // level is quiescent, and it happens at the same place whether the script
    // came from the interpreter or from its JS port. Inert unless armed.
    if (luaPort) luaPort.tick();
    return inputQueue.shift();
  };
  // Phase II extension host (include/extmod.h). These defaults answer
  // "native" (no module enabled); a Phase II session replaces them from
  // onGraph with its own host's (js/phase2/ext/host.mjs).
  g.ext_hook = () => 0;
  g.ext_ask = () => 0;
  g.ext_text = () => null;
  g.vfprintf = (f, fmt, ap) => { const s = cptr.sprintfCore(fmt, ap && ap.args ? ap.args.slice(ap.i) : []); g.fputs(cptr.lit(s), f); return s.length; };
  g.vprintf = (fmt, ap) => g.vfprintf(g.__stdout, fmt, ap);
  g.fprintf = (f, fmt, ...args) => { const s = cptr.sprintfCore(fmt, args); g.fputs(cptr.lit(s), f); return s.length; };
  g.__stdout = { __stdout: true };
  g.__stdoutp = g.__stdout;
  g.__stderrp = { __stderr: true };
  g.__stdinp = { __stdin: true };
  g.fileno = (f) => f && f.__stdin ? 0 : f === g.stdout || f === g.__stdout ? 1 : f === g.stderr || f === g.__stderrp ? 2 : f && f.__fd !== undefined ? f.__fd : -1;
  g.stdout = g.__stdout;
  g.stderr = g.__stderrp;

  g.setupterm = (term, fd, err2) => 0;
  g.tigetstr = (cap) => null;
  g.tigetnum = (cap) => -2;
  g.tigetflag = (cap) => 0;
  g.tputs = (str, affcnt, putc) => { const s = cptr.cstr(str); for (const ch of s) putc(ch.charCodeAt(0)); return 0; };
  g.tgoto = (cm, col, line) => cptr.lit('');
  // ospeed: extern short defined by libtermcap/ncurses in the recorder link;
  // gettty writes speednum(cfgetospeed(zeroed termios)) = 0 with no tty
  g.ospeed = cptr.box(0);
  const TERMCAP_STR = {
    le: '\x08', ho: '\x1b[H', nd: '\x1b[C', up: '\x1b[A', xd: '\x1b[B', do: '\x1b[B',
    ce: '\x1b[K', cd: '\x1b[J', cl: '\x1b[H\x1b[J', cm: '\x1b[%i%d;%dH',
    so: '\x1b[7m', se: '\x1b[m', us: '\x1b[4m', ue: '\x1b[m', ZH: '\x1b[3m', ZR: '\x1b[23m',
    md: '\x1b[1m', mr: '\x1b[7m', mb: '\x1b[5m', mh: '\x1b[2m', me: '\x1b[m',
    ti: '', te: '', ks: '', ke: '', eA: '', Ic: '', vi: '', ve: '', vs: '',
    as: '\x0e', ae: '\x0f', AF: '\x1b[3%dm', Sf: '\x1b[3%dm', AB: '\x1b[4%dm',
  };
  // "Co" (max colors) has to report a 256-color terminal, the way the
  // recorder's terminal did. termcap.c stores it in iflags.colorcount, and
  // wintty.c only honors a glyph's symset custom color when
  //     (wincap2 & WC2_EXTRACOLORS) && gm.customcolor && colorcount >= 256
  // With Co=8 that branch never ran, so the per-branch wall colors the
  // DECgraphics symset defines — "G_vwall_sokoban: /blue",
  // "G_vwall_mines: /brown", the red Gehennom walls — silently fell back to
  // wallcolors[], which is CLR_GRAY for every branch. Every Sokoban/Mines/
  // Gehennom map cell then rendered uncolored against the recording.
  const TERMCAP_NUM = { co: 80, li: 24, sg: -1, ug: -1, Co: 256, pa: 64, NC: 0 };
  const TERMCAP_FLG = { am: 1, bs: 0, os: 0, ul: 0 };
  g.tgetent = (bp, name) => 1;
  g.tgetstr = (cap, area) => {
    const s = TERMCAP_STR[cptr.cstr(cap)];
    if (s === undefined) return null;
    const p = area && area.isBox ? area.v : area ? cptr.ldPtr(area) : null;
    if (!p) return cptr.lit(s);
    cptr.writeStr(p, s);
    const np = cptr.add(p, s.length + 1);
    if (area.isBox) area.v = np; else cptr.stPtr(area, np);
    return p;
  };
  g.tgetnum = (cap) => TERMCAP_NUM[cptr.cstr(cap)] ?? -1;
  g.tgetflag = (cap) => TERMCAP_FLG[cptr.cstr(cap)] ?? 0;
  g.tparm = (fmt, ...args) => {
    const s = cptr.cstr(fmt);
    const p = args.map((a) => Number(a) | 0);
    const stack = [];
    let out = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== '%') { out += s[i]; continue; }
      const c = s[++i];
      if (c === '%') out += '%';
      else if (c === 'p') stack.push(p[Number(s[++i]) - 1] | 0);
      else if (c === 'd') out += String(stack.pop() | 0);
      else if (c === 'i') { p[0] = (p[0] | 0) + 1; p[1] = (p[1] | 0) + 1; }
      else if (c === 'c') out += String.fromCharCode(stack.pop() & 0xFF);
      else if (c === '+') { const b = stack.pop(), a = stack.pop(); stack.push(a + b); }
      else if (c === '-') { const b = stack.pop(), a = stack.pop(); stack.push(a - b); }
      else if (c === "'") { stack.push(s.charCodeAt(i + 1)); i += 2; }
    }
    return cptr.lit(out);
  };

  // ---------------------------------------------------------------------------

  cptr.setFdHooks({ read: (fd, buf, n) => g.read(fd, buf, n), write: (fd, buf, n) => g.write(fd, buf, n) });

  let exitCode = null;
  let error = null;
  let rngLog = [];
  try {
    const um = await import('../generated/unixmain.js');
    // setBootFile: the extension host serves a rewritten dat file (dungeon.lua).
    const setBootFile = (name, text) => bootFiles.set(HACKDIR_PREFIX + name, new TextEncoder().encode(text));
    // vfs: the files with the game, saved at an undo point and put back with it
    // (js/phase2/snapshot.mjs). File contents are never changed in place, so a
    // save shares them, and reuses the previous save's list when nothing changed.
    const vfs = {
      save(prev) {
        let files = [...overlay];
        if (prev && prev.files.length === files.length && files.every(([k, v], i) => prev.files[i][0] === k && prev.files[i][1] === v)) files = prev.files;
        return { files, fds: [...fds].map(([k, f]) => [k, { ...f, data: f.data.slice() }]), nextFd, currentDir, z: __compressPending };
      },
      load(s) {
        overlay.clear();
        for (const [k, v] of s.files) overlay.set(k, v);
        fds.clear();
        for (const [k, f] of s.fds) fds.set(k, { ...f, data: f.data.slice() });
        ({ nextFd, currentDir, z: __compressPending } = s);
      },
    };
    if (opts.onGraph) await opts.onGraph({ ...(await graphView(cptr)), setBootFile, vfs });
    // After unixmain.js, so the generated graph's cyclic init order is the one
    // it has always had; before main(), so the first level generated already
    // sees the ports. A registry with nothing in it leaves luaPort inert.
    try {
      const reg = await import('../lua-js/registry.mjs');
      if (reg.active()) luaPort = reg;
    } catch (e) { __trace('lua-port: registry unavailable', String(e)); }
    __trace('boot: calling main()');
    const argvBuf = new Uint8Array(32);
    const argv = cptr.decay(argvBuf);
    cptr.stPtr(argv, cptr.lit('nethack'));
    cptr.stPtr(cptr.add(argv, 8), cptr.lit('-u'));
    cptr.stPtr(cptr.add(argv, 16), cptr.lit(String.fromCharCode(...new TextEncoder().encode(recorderPlayerName(opts.nethackrc)))));
    um.main(3, argv);
  } catch (e) {
    if (e && e.__bootExit !== undefined) exitCode = e.__bootExit;
    else if (e && /input exhausted/.test(String(e.message || e))) exitCode = null; // moves consumed mid-wait: normal segment end
    else error = e;
  }
  try {
    const rnd = await import('../generated/rnd.js');
    if (rnd.getRngLog) rngLog = rnd.getRngLog();
  } catch {}
  persistOverlay();

  // ---- parse nomux markers from stdout ----
  // Screen-string canonicalization: the recorded C screens are stored in a
  // canonical wire form where any run of 5 or more spaces on a line is a
  // cursor-forward escape (ESC[<n>C) rather than literal spaces — verified
  // over the whole corpus: 271521 recorded lines, zero contain a run of 5
  // literal spaces, while 4-space runs are common. Cursor-forward leaves
  // those cells untouched, so they decode as blank with DEFAULT attributes.
  // Our screen string comes straight out of the transpiled shadow-buffer
  // serializer (nomux_capture_screen), which writes literal spaces carrying
  // whatever SGR span was active. Whenever an attribute span covers padding
  // — an inverse menu heading ("Name<17 spaces>Level Category"), a bold
  // topten line — those padding cells decode as inverse/bold spaces and
  // mismatch the recording. Applying the recorder's own collapse rule puts
  // both sides in the same canonical form.
  const canonicalizeScreen = (s) => s.replace(/ {5,}/g, (m) => `\x1b[${m.length}C`);
  // The recorder decodes each marker's payload bytes as UTF-8 (Buffer#toString),
  // so a name like "Zoë" written by C as two bytes is one character there. Our
  // stdout holds one character per byte; decode runs of such bytes the same way.
  // Characters above U+00FF were never bytes and are left alone.
  const utf8Payload = new TextDecoder('utf-8');
  const decodeByteRuns = (s) => s.replace(/[\x80-\xff]+/g, (run) => {
    const b = new Uint8Array(run.length);
    for (let k = 0; k < run.length; k++) b[k] = run.charCodeAt(k);
    return utf8Payload.decode(b);
  });
  const stdout = stdoutChunks.join('');
  const frames = [];
  {
    let i = 0;
    while (i < stdout.length) {
      const m = stdout.indexOf('\x1b]7777;', i);
      if (m < 0) break;
      const end = stdout.indexOf('\x07', m);
      if (end < 0) break;
      const kv = Object.fromEntries(stdout.slice(m + 7, end).split(';').map((p) => p.split('=')));
      const len = Number(kv.LEN);
      frames.push({
        kind: kv.KIND, seq: Number(kv.SEQ), anim: Number(kv.ANIM),
        cx: Number(kv.CX), cy: Number(kv.CY),
        screen: canonicalizeScreen(decodeByteRuns(stdout.slice(end + 1, end + 1 + len))),
      });
      i = end + 1 + len;
    }
  }
  const inputFrames = frames.filter((f) => f.kind === 'input');
  const screens = inputFrames.map((f) => f.screen);
  const cursors = inputFrames.map((f) => [f.cx, f.cy, 1]);
  // animation frames grouped per step (frames between input boundaries)
  const animFramesByStep = [];
  {
    let pending = [];
    for (const f of frames) {
      if (f.kind === 'anim') pending.push({ screen: f.screen, cursor: [f.cx, f.cy, 1] });
      else { animFramesByStep.push(pending); pending = []; }
    }
  }

  const luaLoads = luaPort ? luaPort.closeTrace() : [];
  // What still reached the Lua parser with its real bytes. See
  // js/lua-js/registry.mjs's sourceCensus().
  const luaSource = luaPort ? luaPort.sourceCensus() : null;
  return { screens, cursors, animFramesByStep, rngLog, stdout, exitCode, error, luaLoads, luaSource };
}
