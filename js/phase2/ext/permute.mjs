// permute.mjs — api.map.permuteRectangles (phase2/extensions/API.md §5
// "Map Operations": permuteRectangles and "Drawing the frames").
//
// Equal-sized map rectangles trade places: rectangle i moves to where
// rectangle order[i] - 1 was. First the slide is drawn from images of what
// the screen showed (one animation frame each, 0 RNG, 0 turns); then the
// map data moves at once, the walls are re-joined and the screen redrawn.
//
// What moves: terrain, objects, monsters, the hero, traps, doors, exclusion
// zones and map descriptions. Not yet: rooms, stairs, engravings and ice
// timers (none lie in Quendor's Mirror Box groove),
// and the split_* refusals.

const COLNO = 80, ROWNO = 21;

/**
 * api.map.permuteRectangles(rects, order, options), run as a C job on the
 * engine's stack (ops.mjs). Steps: validate; take an image of each moving,
 * non-stone rectangle; draw the slide (drawFrames, one tty_delay_output()
 * frame per step); move the map data (commit); re-join walls, reset vision
 * and redraw. Returns { ok: true }; a bad argument throws a TypeError (the
 * api promise rejects with it).
 */
export function* permuteRectangles(host, rects, order, options = {}) {
    const w = host.world, { cptr, FLD, NHC, c, d } = w;
    // ---- validate
    if (!Array.isArray(rects) || !rects.length || !Array.isArray(order) || order.length !== rects.length)
        throw new TypeError('api.map.permuteRectangles: rectangles and order must be arrays of one length');
    for (const r of rects) {
        if (!r || Object.keys(r).sort().join() !== 'height,width,x,y' || ![r.x, r.y, r.width, r.height].every(Number.isInteger)
            || r.width < 1 || r.height < 1 || r.width !== rects[0].width || r.height !== rects[0].height
            || !w.onMap(r.x, r.y) || !w.onMap(r.x + r.width - 1, r.y + r.height - 1))
            throw new TypeError('api.map.permuteRectangles: bad rectangle');
    }
    if ([...order].sort((a, b) => a - b).some((v, i) => v !== i + 1)) throw new TypeError('api.map.permuteRectangles: order is not a permutation');
    const { width, height } = rects[0];
    const moves = rects.map((r, i) => ({ r, dx: rects[order[i] - 1].x - r.x, dy: rects[order[i] - 1].y - r.y }));
    const cells = (r, fn) => { for (let y = r.y; y < r.y + height; y++) for (let x = r.x; x < r.x + width; x++) fn(x, y); };
    const typ = (x, y) => cptr.ld1so(w.rm(x, y), FLD.rm_typ);

    // ---- the images: what each moving, non-stone rectangle shows now
    const glyphOf = (cmap) => (cmap === NHC.S_stone ? NHC.GLYPH_CMAP_STONE_OFF : cmap - NHC.S_ndoor + NHC.GLYPH_CMAP_A_OFF);
    const open = new Set([NHC.S_stone, NHC.S_room, NHC.S_darkroom, NHC.S_corr, NHC.S_litcorr].map(glyphOf));
    const [hx, hy] = w.heroAt();
    const images = [];
    for (const [i, m] of moves.entries()) {
        if (!m.dx && !m.dy) continue;
        let solid = true;
        cells(m.r, (x, y) => { if (typ(x, y) !== NHC.STONE) solid = false; });
        if (solid) continue;
        const img = { i, ...m, cells: [], hero: false };
        cells(m.r, (x, y) => {
            const glyph = c.display.glyph_at(x, y);
            img.cells.push({ x: x - m.r.x, y: y - m.r.y, glyph, landmark: host.landmarkAt(x, y, glyph) });
            if (x === hx && y === hy) img.hero = true;
        });
        img.openOnly = !img.hero && img.cells.every((cell) => open.has(cell.glyph));
        images.push(img);
    }

    if (images.length) {
        // Settle the message window as tty's display_nhwindow(WIN_MESSAGE, FALSE) does.
        yield* c.wintty.tty_display_nhwindow(d.WIN_MESSAGE.v, 0);
        yield* c.vision.vision_recalc(2);
        yield* drawFrames(host, images, options, { width, height, open, glyphOf });
    } else yield* c.vision.vision_recalc(2);

    commit(host, moves, { width, height });
    yield* c.mkmaze.fix_wall_spines(1, 0, COLNO - 1, ROWNO - 1);
    c.display.set_wall_state();
    yield* c.vision.vision_reset();
    yield* c.display.docrt();
    return { ok: true };
}

/** Interpolated displacement after frame k (API.md: round half up of |d| * P_k / T). */
function frameOffsets(images, options) {
    const weights = options.animationWeights;
    if (weights) {
        const T = weights.reduce((a, b) => a + b, 0);
        let P = 0;
        return weights.map((wk) => {
            P += wk;
            const at = (v) => Math.sign(v) * Math.floor((Math.abs(v) * P * 2 + T) / (2 * T));
            return images.map((img) => [at(img.dx), at(img.dy)]);
        });
    }
    const step = options.animationStep ?? 1;
    const n = Math.max(...images.map((img) => Math.ceil(Math.max(Math.abs(img.dx), Math.abs(img.dy)) / step)));
    return Array.from({ length: n }, (_, k) => images.map((img) => [img.dx, img.dy].map((v) => Math.sign(v) * Math.min(Math.abs(v), step * (k + 1)))));
}

/** Paint the slide, one animation frame per step (API.md "Drawing the frames"). */
function* drawFrames(host, images, options, { width, height, open, glyphOf }) {
    const { cptr, c, NHC } = host.world;
    const show = (x, y, cell) => { host.framePaint.set(`${x},${y}`, cell?.landmark ?? null); return c.display.show_glyph(x, y, cell ? cell.glyph : glyphOf(NHC.S_stone)); };
    // Inside the original footprints: the open ground that lands there, else blank stone.
    const footprint = new Map(), landing = new Map();
    for (const img of images) for (const cell of img.cells) {
        footprint.set(`${img.r.x + cell.x},${img.r.y + cell.y}`, true);
        if (open.has(cell.glyph)) landing.set(`${img.r.x + img.dx + cell.x},${img.r.y + img.dy + cell.y}`, cell);
    }
    let prev = images.map(() => [0, 0]);
    host.framePaint = new Map();
    try {
        for (const offsets of frameOffsets(images, options)) {
            // 1. clear the images at their previous places
            for (const [k, img] of images.entries()) for (const cell of img.cells) {
                const x = img.r.x + prev[k][0] + cell.x, y = img.r.y + prev[k][1] + cell.y, key = `${x},${y}`;
                if (footprint.has(key)) yield* show(x, y, landing.get(key) ?? null);
                else { host.framePaint.delete(key); yield* c.display.show_glyph(x, y, cptr.ldI32o(host.world.rm(x, y), 0)); }
            }
            // 2. open-ground images, at both ends, keep the groove visible
            for (const img of images) if (img.openOnly)
                for (const cell of img.cells) {
                    yield* show(img.r.x + cell.x, img.r.y + cell.y, cell);
                    yield* show(img.r.x + img.dx + cell.x, img.r.y + img.dy + cell.y, cell);
                }
            // 3. the rest where they are now: open ground first, then the rest; the hero's image last
            const rest = images.map((img, k) => [img, k]).filter(([img]) => !img.openOnly);
            rest.sort(([a], [b]) => a.hero - b.hero);
            for (const pass of [true, false])
                for (const [img, k] of rest) for (const cell of img.cells)
                    if (open.has(cell.glyph) === pass) yield* show(img.r.x + offsets[k][0] + cell.x, img.r.y + offsets[k][1] + cell.y, cell);
            yield* c.display.flush_screen(1); // the cursor stays on the hero
            yield* c.termcap.tty_delay_output();
            prev = offsets;
        }
    } finally {
        host.framePaint = null;
    }
}

/** Move the map data of every rectangle to its destination, all at once. */
function commit(host, moves, { width, height }) {
    const w = host.world, { cptr, FLD, d } = w;
    const level = cptr.add(d.svl, FLD.instance_globals_saved_l_level);
    const grid = (off, x, y) => off + (x * ROWNO + y) * 8;
    const dest = (x, y) => {
        for (const m of moves) if (x >= m.r.x && x < m.r.x + width && y >= m.r.y && y < m.r.y + height) return [x + m.dx, y + m.dy];
        return null;
    };
    // terrain and the object and monster grids, read first, then written
    const saved = [];
    for (const m of moves) for (let y = m.r.y; y < m.r.y + height; y++) for (let x = m.r.x; x < m.r.x + width; x++) {
        const rm = new Uint8Array(FLD.sizeof_rm);
        for (let b = 0; b < FLD.sizeof_rm; b++) rm[b] = cptr.ld1uo(w.rm(x, y), b);
        saved.push({ to: [x + m.dx, y + m.dy], rm,
            objs: cptr.ldPtro(level, grid(FLD.dlevel_t_objects, x, y)), mon: cptr.ldPtro(level, grid(FLD.dlevel_t_monsters, x, y)) });
    }
    for (const s of saved) {
        const [x, y] = s.to;
        s.rm.forEach((v, b) => cptr.st1o(w.rm(x, y), b, v));
        cptr.stPtro(level, grid(FLD.dlevel_t_objects, x, y), s.objs);
        cptr.stPtro(level, grid(FLD.dlevel_t_monsters, x, y), s.mon);
        for (let o = s.objs; o; o = cptr.ldPtro(o, 8)) { cptr.stI16o(o, FLD.obj_ox, x); cptr.stI16o(o, FLD.obj_oy, y); }
        if (s.mon) { cptr.stI16o(s.mon, FLD.monst_mx, x); cptr.stI16o(s.mon, FLD.monst_my, y); }
    }
    // the hero
    const [hx, hy] = w.heroAt(), heroTo = dest(hx, hy);
    if (heroTo) {
        // carried along: the previous square moves too (u.ux0, u.uy0); the trail stays
        for (const off of [0, FLD.you_ux0]) cptr.stI16o(d.u, off, heroTo[0]);
        for (const off of [FLD.you_uy, FLD.you_uy0]) cptr.stI16o(d.u, off, heroTo[1]);
    }
    // traps (gf.ftrap) and doors (svd.doors[0 .. gd.doorindex))
    for (let t = cptr.ldPtro(d.gf, 0); t; t = cptr.ldPtro(t, 0)) {
        const to = dest(cptr.ldI16o(t, FLD.trap_tx), cptr.ldI16o(t, FLD.trap_ty));
        if (to) { cptr.stI16o(t, FLD.trap_tx, to[0]); cptr.stI16o(t, FLD.trap_ty, to[1]); }
    }
    const doors = cptr.ldPtro(d.svd, FLD.instance_globals_saved_d_doors);
    for (let i = 0; doors && i < cptr.ldI32o(d.gd, 0); i++) {
        const at = i * FLD.sizeof_coord, to = dest(cptr.ld1uo(doors, at), cptr.ld1uo(doors, at + 1)); // coord { xint8 x, y }
        if (to) { cptr.st1o(doors, at, to[0]); cptr.st1o(doors, at + 1, to[1]); }
    }
    // exclusion zones (sve.exclusion_zones): each zone's squares go where they move, saved as
    // one zone per row run, the zones in chain order, rows top to bottom
    const zones = [];
    for (let z = cptr.ldPtro(d.sve, 0); z; z = cptr.ldPtro(z, FLD.exclusion_zone_next)) {
        const [lx, ly, hx, hy] = ['lx', 'ly', 'hx', 'hy'].map((k) => cptr.ldI16o(z, FLD[`exclusion_zone_${k}`]));
        const rows = new Map();
        for (let y = ly; y <= hy; y++) for (let x = lx; x <= hx; x++) {
            const [tx, ty] = dest(x, y) ?? [x, y];
            if (!rows.has(ty)) rows.set(ty, []);
            rows.get(ty).push(tx);
        }
        for (const y of [...rows.keys()].sort((a, b) => a - b)) {
            const xs = rows.get(y).sort((a, b) => a - b);
            for (let i = 0; i < xs.length;) {
                let j = i;
                while (j + 1 < xs.length && xs[j + 1] === xs[j] + 1) j++;
                zones.push([cptr.ldI16o(z, 0), xs[i], y, xs[j], y]);
                i = j + 1;
            }
        }
    }
    let next = null;
    for (const [type, lx, ly, hx, hy] of zones.reverse()) {
        const z = cptr.alloc(FLD.exclusion_zone_next + 8);
        cptr.stI16o(z, 0, type);
        [lx, ly, hx, hy].forEach((v, i) => cptr.stI16o(z, FLD[`exclusion_zone_${['lx', 'ly', 'hx', 'hy'][i]}`], v));
        cptr.stPtro(z, FLD.exclusion_zone_next, next);
        next = z;
    }
    cptr.stPtro(d.sve, 0, next);
    // map descriptions of this level
    const ledger = w.c.dungeon.ledger_no(cptr.add(d.u, FLD.you_uz));
    const descs = host.descriptions.get(ledger);
    if (descs) {
        const moved = [...descs].map(([key, v]) => { const [x, y] = key.split(',').map(Number); const to = dest(x, y); return [to ? `${to[0]},${to[1]}` : key, v]; });
        host.descriptions.set(ledger, new Map(moved));
    }
}
