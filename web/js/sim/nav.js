// Walkable space from web/assets/de_dust2/nav.json (CS2 nav mesh, 2,242 convex areas).
//
//   const nav = new NavMesh(navJson)
//   nav.findArea(x, y, z)            -> area index or -1 (uniform-grid lookup, z picks the level)
//   nav.heightAt(ai, x, y)           -> floor z inside area ai (corner interpolation)
//   nav.nearest(x, y, z, maxR)       -> { ai, x, y, z, d } closest walkable point (keep-on-nav projection)
//   nav.move(ai, x0, y0, x1, y1, z)  -> { ai, x, y, z, blocked } one movement step that never leaves the mesh
//   nav.findPath(a, b)               -> { pts: [[x,y,z]...], areas: [ai...], length } (A* + funnel), a/b = {x,y,z[,ai]}
//   nav.walkable(ai, x0, y0, x1, y1) -> straight segment stays on the mesh (step-wise)
//   nav.places, nav.areasOfPlace(name), nav.placeAt(x, y, z), nav.randomPoint(rng, filter)
//
// Areas are addressed by their index in nav.areas (0..n-1); `nav.areas[i].id` is the nav.json id.
// Connections are directed (drops are one-way). Climbing more than STEP_UP over a connection is a
// jump (allowed, but A* adds JUMP_COST). Pure module: no DOM, works in browsers and Node.

export const STEP_UP = 36;        // max rise between areas without a jump (portal heights are interpolated: stairs and
                                  // slopes give 20-36 u; with 36 u, 96% of the mesh area is reachable from the spawns)
export const JUMP_UP = 66;        // max rise over a connection (crouch-jump ~ 64)
const JUMP_COST = 800;            // extra path cost (units) for a connection that needs a jump
const GAP = 26;                   // max horizontal gap crossed between connected areas (ledges, small jumps)
const HOP_MAX = 200;              // max gap of a planned jump / drop along a path
const DROP_COST = 40;             // extra cost for a drop of more than 64 units
const CELL = 64;
const EDGE_EPS = 0.35;

export class NavMesh {
  constructor(json) {
    const src = json.areas;
    this.n = src.length;
    this.idToIdx = new Map();
    src.forEach((a, i) => this.idToIdx.set(a.id, i));
    this.areas = src.map((a, i) => {
      const n = a.poly.length;
      const xs = new Float64Array(n), ys = new Float64Array(n), zs = new Float64Array(n);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity, s = 0;
      for (let k = 0; k < n; k++) {
        xs[k] = a.poly[k][0]; ys[k] = a.poly[k][1]; zs[k] = a.poly[k][2];
        x0 = Math.min(x0, xs[k]); x1 = Math.max(x1, xs[k]); y0 = Math.min(y0, ys[k]); y1 = Math.max(y1, ys[k]);
        z0 = Math.min(z0, zs[k]); z1 = Math.max(z1, zs[k]);
      }
      for (let k = 0; k < n; k++) { const j = (k + 1) % n; s += xs[k] * ys[j] - xs[j] * ys[k]; }
      return {
        i, id: a.id, n, xs, ys, zs, cx: a.c[0], cy: a.c[1], cz: a.c[2], place: a.place || '',
        conn: a.conn.map((id) => this.idToIdx.get(id)).filter((v) => v !== undefined),
        x0, y0, x1, y1, zmin: z0, zmax: z1, area: Math.abs(s) / 2, ccw: s >= 0,
      };
    });
    // incoming connections (for reverse lookups)
    this.inc = this.areas.map(() => []);
    for (const a of this.areas) for (const b of a.conn) this.inc[b].push(a.i);
    // walk-accessible areas: entered from some neighbour without a jump (box tops are jump-only)
    this.walkIn = new Uint8Array(this.n);
    for (const a of this.areas) for (const b of a.conn) {
      const B = this.areas[b];
      if (B.zmin - a.zmax <= STEP_UP || B.cz - a.cz <= STEP_UP) this.walkIn[b] = 1;
    }
    // uniform grid over the xy bounds
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const a of this.areas) { x0 = Math.min(x0, a.x0); y0 = Math.min(y0, a.y0); x1 = Math.max(x1, a.x1); y1 = Math.max(y1, a.y1); }
    this.gx0 = x0 - 1; this.gy0 = y0 - 1;
    this.gnx = Math.ceil((x1 - x0 + 2) / CELL); this.gny = Math.ceil((y1 - y0 + 2) / CELL);
    this.bounds = { xmin: x0, xmax: x1, ymin: y0, ymax: y1 };
    const cells = Array.from({ length: this.gnx * this.gny }, () => []);
    for (const a of this.areas) {
      const i0 = this._cx(a.x0 - 1), i1 = this._cx(a.x1 + 1), j0 = this._cy(a.y0 - 1), j1 = this._cy(a.y1 + 1);
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) cells[j * this.gnx + i].push(a.i);
    }
    this.cells = cells.map((c) => Int32Array.from(c));
    this.portalCache = new Map();
    this.places = [...new Set(this.areas.map((a) => a.place).filter(Boolean))].sort();
    this._byPlace = new Map();
    for (const a of this.areas) {
      if (!this._byPlace.has(a.place)) this._byPlace.set(a.place, []);
      this._byPlace.get(a.place).push(a.i);
    }
    // A* scratch
    this._g = new Float64Array(this.n); this._f = new Float64Array(this.n);
    this._from = new Int32Array(this.n); this._ex = new Float64Array(this.n); this._ey = new Float64Array(this.n);
    this._stamp = new Int32Array(this.n); this._closed = new Int32Array(this.n); this._gen = 0;
  }

  // Areas reachable from the given points without jumping (rise <= limit, default STEP_UP; drops allowed).
  // Spots and goals are projected onto these areas only, so paths to them never need a jump.
  computeReach(points, limit = STEP_UP) {
    const bfs = (forward) => {
      const reach = new Uint8Array(this.n);
      const stack = [];
      for (const [x, y, z] of points) { const ai = this.findArea(x, y, z); if (ai >= 0 && !reach[ai]) { reach[ai] = 1; stack.push(ai); } }
      while (stack.length) {
        const u = stack.pop();
        const nb = forward ? this.areas[u].conn : this.inc[u];
        for (const v of nb) {
          if (reach[v]) continue;
          const p = forward ? this.portal(u, v) : this.portal(v, u);
          if (p.zb - p.za > limit) continue;
          reach[v] = 1; stack.push(v);
        }
      }
      return reach;
    };
    this.reach = bfs(true);
    const back = bfs(false);
    // two-way: reachable from the spawns and able to walk back (no drop-only ledges); used for spots
    this.reach2 = new Uint8Array(this.n);
    for (let i = 0; i < this.n; i++) this.reach2[i] = this.reach[i] && back[i] ? 1 : 0;
    return this.reach;
  }

  // area in `set` that contains (x, y) at about height z (used to re-anchor a mover on its planned path)
  findAreaIn(set, x, y, z, maxDz = 24) {
    const c = this.cellAreas(x, y);
    let best = -1, bd = maxDz;
    for (let k = 0; k < c.length; k++) {
      const ai = c[k];
      if (!set.has(ai) || !this.contains(ai, x, y)) continue;
      const dz = Math.abs(this.heightAt(ai, x, y) - z);
      if (dz <= bd) { bd = dz; best = ai; }
    }
    return best;
  }

  _cx(x) { return Math.max(0, Math.min(this.gnx - 1, Math.floor((x - this.gx0) / CELL))); }
  _cy(y) { return Math.max(0, Math.min(this.gny - 1, Math.floor((y - this.gy0) / CELL))); }
  cellAreas(x, y) { return this.cells[this._cy(y) * this.gnx + this._cx(x)]; }

  // ---------------------------------------------------------------- geometry
  contains(ai, x, y, eps = EDGE_EPS) {
    const a = this.areas[ai];
    if (x < a.x0 - eps || x > a.x1 + eps || y < a.y0 - eps || y > a.y1 + eps) return false;
    const { xs, ys, n } = a;
    const sgn = a.ccw ? 1 : -1;
    for (let k = 0; k < n; k++) {
      const j = k + 1 === n ? 0 : k + 1;
      const ex = xs[j] - xs[k], ey = ys[j] - ys[k];
      const L = Math.hypot(ex, ey);
      if (L < 1e-9) continue;
      // signed distance of the point to the left of the edge (inside for a CCW polygon)
      const d = sgn * (ex * (y - ys[k]) - ey * (x - xs[k])) / L;
      if (d < -eps) return false;
    }
    return true;
  }

  heightAt(ai, x, y) {
    const a = this.areas[ai];
    const { xs, ys, zs, n } = a;
    if (n < 3) return a.cz;
    // fan triangulation from vertex 0; pick the triangle with the largest min barycentric coordinate
    let best = -Infinity, bz = a.cz;
    for (let k = 1; k + 1 < n; k++) {
      const x0 = xs[0], y0 = ys[0], x1 = xs[k], y1 = ys[k], x2 = xs[k + 1], y2 = ys[k + 1];
      const det = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
      if (Math.abs(det) < 1e-9) continue;
      const l0 = ((y1 - y2) * (x - x2) + (x2 - x1) * (y - y2)) / det;
      const l1 = ((y2 - y0) * (x - x2) + (x0 - x2) * (y - y2)) / det;
      const l2 = 1 - l0 - l1;
      const m = Math.min(l0, l1, l2);
      if (m > best) { best = m; bz = l0 * zs[0] + l1 * zs[k] + l2 * zs[k + 1]; }
    }
    return bz;
  }

  // closest point of area ai to (x, y): [px, py, dist2]
  closestPoint(ai, x, y) {
    if (this.contains(ai, x, y, 0)) return [x, y, 0];
    const { xs, ys, n } = this.areas[ai];
    let bx = xs[0], by = ys[0], bd = Infinity;
    for (let k = 0; k < n; k++) {
      const j = k + 1 === n ? 0 : k + 1;
      const ex = xs[j] - xs[k], ey = ys[j] - ys[k];
      const L2 = ex * ex + ey * ey;
      let t = L2 > 1e-12 ? ((x - xs[k]) * ex + (y - ys[k]) * ey) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = xs[k] + t * ex, py = ys[k] + t * ey;
      const d = (px - x) ** 2 + (py - y) ** 2;
      if (d < bd) { bd = d; bx = px; by = py; }
    }
    // pull 0.25 u inside so the point is robustly contained
    const a = this.areas[ai];
    const dx = a.cx - bx, dy = a.cy - by, dl = Math.hypot(dx, dy);
    if (dl > 0.5) { bx += dx / dl * 0.25; by += dy / dl * 0.25; }
    return [bx, by, bd];
  }

  // Area containing (x, y) whose floor is closest to z (z undefined: the highest floor below +inf).
  findArea(x, y, z, maxDz = Infinity) {
    const c = this.cellAreas(x, y);
    let best = -1, bd = Infinity;
    for (let k = 0; k < c.length; k++) {
      const ai = c[k];
      if (!this.contains(ai, x, y)) continue;
      if (z === undefined || z === null) {
        const sc = (this.walkIn[ai] ? 1e7 : 0) + this.areas[ai].area;
        if (best < 0 || sc > bd) { best = ai; bd = sc; }
        continue;
      }
      const h = this.heightAt(ai, x, y);
      // prefer floors at or slightly below the feet
      const dz = h > z + 8 ? (h - z) * 2 : z - h;
      if (dz < bd) { bd = dz; best = ai; }
    }
    if (z === undefined || z === null) return best;
    if (best >= 0 && Math.abs(this.heightAt(best, x, y) - z) > maxDz) return -1;
    return best;
  }

  placeAt(x, y, z) {
    const ai = this.findArea(x, y, z);
    return ai >= 0 ? this.areas[ai].place : '';
  }

  // Closest walkable point (3-D aware: vertical distance counts double). Searches up to maxR units.
  nearest(x, y, z, maxR = 400, opts = {}) {
    const R = opts.twoWay ? this.reach2 : this.reach;
    const inside = this.findArea(x, y, z, z == null ? Infinity : 120);
    if (inside >= 0 && (!R || R[inside])) return { ai: inside, x, y, z: this.heightAt(inside, x, y), d: 0 };
    let best = null, bs = Infinity;
    const r = Math.ceil(maxR / CELL);
    const ci = this._cx(x), cj = this._cy(y);
    const seen = new Set();
    for (let j = Math.max(0, cj - r); j <= Math.min(this.gny - 1, cj + r); j++) {
      for (let i = Math.max(0, ci - r); i <= Math.min(this.gnx - 1, ci + r); i++) {
        for (const ai of this.cells[j * this.gnx + i]) {
          if (seen.has(ai)) continue; seen.add(ai);
          if (R && !R[ai]) continue;
          const [px, py, d2] = this.closestPoint(ai, x, y);
          if (d2 > maxR * maxR) continue;
          const pz = this.heightAt(ai, px, py);
          const dz = z == null ? (this.walkIn[ai] ? 0 : 200) : Math.abs(pz - z);
          const s = Math.sqrt(d2) + 2 * dz;
          if (s < bs) { bs = s; best = { ai, x: px, y: py, z: pz, d: Math.sqrt(d2) }; }
        }
      }
    }
    return best;
  }

  // ---------------------------------------------------------------- movement on the mesh
  // Can a player standing in area a at (x, y, z) enter area b at (x1, y1)? (conn a->b and rise limit)
  // Rises up to STEP_UP are walked; up to JUMP_UP only into areas listed in `allow` (the mover's planned path).
  _enterOK(ai, bi, z, x1, y1, allow) {
    const rise = this.heightAt(bi, x1, y1) - z;
    if (rise <= STEP_UP) return true;
    return rise <= JUMP_UP && !!allow && allow.has(bi);
  }

  // One movement step from (x0, y0) in area ai to (x1, y1). Never leaves the mesh: if the target is
  // outside every reachable area, the closest reachable point is used (this also slides along walls).
  move(ai, x0, y0, x1, y1, z, allow = null) {
    if (z === undefined) z = this.heightAt(ai, x0, y0);
    if (this.contains(ai, x1, y1)) return { ai, x: x1, y: y1, z: this.heightAt(ai, x1, y1), blocked: false };
    const A = this.areas[ai];
    // candidate areas containing the target: neighbours, then two hops; areas on the mover's planned path
    // (allow) win over others, then the smallest height change
    let best = -1, bs = Infinity;
    const consider = (from, bi) => {
      if (!this.contains(bi, x1, y1) || !this._enterOK(from, bi, z, x1, y1, allow)) return;
      const sc = Math.abs(this.heightAt(bi, x1, y1) - z) + (allow && !allow.has(bi) ? 1000 : 0);
      if (sc < bs) { bs = sc; best = bi; }
    };
    for (const bi of A.conn) consider(ai, bi);
    if (best < 0 || bs >= 1000) {
      for (const bi of A.conn) for (const ci of this.areas[bi].conn) if (ci !== ai) consider(bi, ci);
    }
    if (best >= 0 && bs < 1000) return { ai: best, x: x1, y: y1, z: this.heightAt(best, x1, y1), blocked: false };
    // vertex fans (many thin areas meeting in one point, e.g. door frames): any planned area on the same
    // level that contains the target, else a bounded same-level search up to 4 hops
    if (best < 0) {
      if (allow) {
        for (const ci of this.cellAreas(x1, y1)) {
          if (allow.has(ci) && this.contains(ci, x1, y1) && Math.abs(this.heightAt(ci, x1, y1) - z) <= STEP_UP) return { ai: ci, x: x1, y: y1, z: this.heightAt(ci, x1, y1), blocked: false };
        }
      }
      const seen = new Set([ai]); let frontier = [ai];
      for (let hop = 0; hop < 4 && frontier.length && seen.size < 64; hop++) {
        const next = [];
        for (const u of frontier) for (const v of this.areas[u].conn) {
          if (seen.has(v)) continue; seen.add(v);
          const B = this.areas[v];
          if (B.zmin - z > STEP_UP || z - B.zmax > STEP_UP) continue;
          if (this.contains(v, x1, y1) && Math.abs(this.heightAt(v, x1, y1) - z) <= STEP_UP) return { ai: v, x: x1, y: y1, z: this.heightAt(v, x1, y1), blocked: false };
          if (B.x0 - 40 <= x1 && x1 <= B.x1 + 40 && B.y0 - 40 <= y1 && y1 <= B.y1 + 40) next.push(v);
        }
        frontier = next;
      }
    }
    // an off-path area is entered only on the same level (no unplanned drops while following a path)
    const offPath = best >= 0 && bs - 1000 <= STEP_UP ? best : -1;
    // planned hop: a jump/drop connection (no shared edge) of the current area on the mover's path, taken when
    // the mover stands at the take-off point (within 24 u) and moves toward the landing point (gap <= HOP_MAX)
    if (allow) {
      const mx0 = x1 - x0, my0 = y1 - y0;
      // take-off areas: the current one and any planned area containing the mover (overlapping nav areas)
      const from = [ai];
      for (const ci of this.cellAreas(x0, y0)) if (ci !== ai && allow.has(ci) && this.contains(ci, x0, y0, 2) && Math.abs(this.heightAt(ci, x0, y0) - z) < 24) from.push(ci);
      for (const fi of from) {
        for (const bi of this.areas[fi].conn) {
          if (!allow.has(bi)) continue;
          const pt = this.portal(fi, bi);
          if (pt.shared) continue;
          const [tx, ty] = this.closestPoint(fi, pt.mx, pt.my);
          if ((tx - x0) ** 2 + (ty - y0) ** 2 > 24 * 24) continue;
          const [lx, ly] = this.closestPoint(bi, pt.mx, pt.my);
          if ((lx - x0) * mx0 + (ly - y0) * my0 <= 0) continue;
          if ((lx - x0) ** 2 + (ly - y0) ** 2 > HOP_MAX * HOP_MAX) continue;
          if (!this._enterOK(fi, bi, z, lx, ly, allow)) continue;
          return { ai: bi, x: lx, y: ly, z: this.heightAt(bi, lx, ly), blocked: false, hop: true };
        }
      }
    }
    // gap crossing: a connected area within GAP of the target point, in the direction of movement
    // (ledges, drops, small jumps between areas that do not share an edge)
    const mx = x1 - x0, my = y1 - y0;
    let gb = -1, gd = GAP * GAP, gx = 0, gy = 0;
    const gapTry = (from, bi) => {
      const [qx, qy, qd] = this.closestPoint(bi, x1, y1);
      if (qd > gd) return;
      if ((qx - x0) * mx + (qy - y0) * my <= 0) return;
      if (!this._enterOK(from, bi, z, qx, qy, allow)) return;
      if (allow && !allow.has(bi) && Math.abs(this.heightAt(bi, qx, qy) - z) > STEP_UP) return;   // no unplanned drops
      if (this.portal(from, bi).shared) return;          // shared edges are walked, not jumped
      gb = bi; gd = qd; gx = qx; gy = qy;
    };
    for (const bi of A.conn) gapTry(ai, bi);
    if (gb < 0 && allow) {
      for (const bi of A.conn) if (allow.has(bi) && this.contains(bi, x0, y0, 2)) for (const ci of this.areas[bi].conn) if (allow.has(ci)) gapTry(bi, ci);
    }
    if (gb >= 0 && (offPath < 0 || allow.has(gb))) return { ai: gb, x: gx, y: gy, z: this.heightAt(gb, gx, gy), blocked: false, gap: true };
    if (offPath >= 0) return { ai: offPath, x: x1, y: y1, z: this.heightAt(offPath, x1, y1), blocked: false };
    if (gb >= 0) return { ai: gb, x: gx, y: gy, z: this.heightAt(gb, gx, gy), blocked: false, gap: true };
    // projection onto the current area or a neighbour
    let [px, py, pd] = this.closestPoint(ai, x1, y1);
    let pa = ai;
    for (const bi of A.conn) {
      const [qx, qy, qd] = this.closestPoint(bi, x1, y1);
      if (qd + 1e-6 < pd && this._enterOK(ai, bi, z, qx, qy, allow)) {
        // only accept a neighbour point that is close to where we are (no jumping across gaps)
        if ((qx - x0) ** 2 + (qy - y0) ** 2 <= (Math.hypot(x1 - x0, y1 - y0) + 6) ** 2) { px = qx; py = qy; pd = qd; pa = bi; }
      }
    }
    return { ai: pa, x: px, y: py, z: this.heightAt(pa, px, py), blocked: true };
  }

  // Straight-line walkability (used for steering shortcuts and peek-spot search).
  walkable(ai, x0, y0, x1, y1, step = 12, allow = null) {
    const L = Math.hypot(x1 - x0, y1 - y0);
    const n = Math.max(1, Math.ceil(L / step));
    let a = ai, x = x0, y = y0, z = this.heightAt(ai, x0, y0);
    for (let k = 1; k <= n; k++) {
      const tx = x0 + (x1 - x0) * k / n, ty = y0 + (y1 - y0) * k / n;
      const r = this.move(a, x, y, tx, ty, z, allow);
      if (r.blocked && (r.x - tx) ** 2 + (r.y - ty) ** 2 > 1) return { ok: false, ai: r.ai, x: r.x, y: r.y, z: r.z };
      a = r.ai; x = r.x; y = r.y; z = r.z;
    }
    return { ok: true, ai: a, x, y, z };
  }

  // ---------------------------------------------------------------- portals and paths
  // Shared edge between a and b as { lx, ly, rx, ry } seen when walking from a into b
  // (left/right in standard orientation, y up). Falls back to the closest pair of points.
  portal(ai, bi) {
    const key = ai * 8192 + bi;
    let p = this.portalCache.get(key);
    if (p) return p;
    const A = this.areas[ai], B = this.areas[bi];
    let best = null, bl = 0.5;
    for (let k = 0; k < A.n; k++) {
      const j = (k + 1) % A.n;
      let ax = A.xs[k], ay = A.ys[k], bx = A.xs[j], by = A.ys[j];
      if (!A.ccw) { [ax, ay, bx, by] = [bx, by, ax, ay]; }
      const ex = bx - ax, ey = by - ay, L = Math.hypot(ex, ey);
      if (L < 1e-6) continue;
      const ux = ex / L, uy = ey / L;
      for (let m = 0; m < B.n; m++) {
        const q = (m + 1) % B.n;
        const cx = B.xs[m], cy = B.ys[m], dx = B.xs[q], dy = B.ys[q];
        const dc = Math.abs((cx - ax) * uy - (cy - ay) * ux), dd = Math.abs((dx - ax) * uy - (dy - ay) * ux);
        if (dc > 3 || dd > 3) continue;
        const tc = (cx - ax) * ux + (cy - ay) * uy, td = (dx - ax) * ux + (dy - ay) * uy;
        const s0 = Math.max(0, Math.min(tc, td)), s1 = Math.min(L, Math.max(tc, td));
        if (s1 - s0 > bl) {
          bl = s1 - s0;
          // leaving a CCW polygon through edge a->b: right = start (s0), left = end (s1)
          best = { rx: ax + ux * s0, ry: ay + uy * s0, lx: ax + ux * s1, ly: ay + uy * s1, shared: true };
        }
      }
    }
    if (!best) {
      // no shared edge (drop / jump / gap): closest points between the polygons
      let bd = Infinity, pa = null;
      for (let k = 0; k < A.n; k++) {
        const [x, y, d] = this.closestPoint(bi, A.xs[k], A.ys[k]);
        if (d < bd) { bd = d; pa = [A.xs[k], A.ys[k], x, y]; }
      }
      for (let k = 0; k < B.n; k++) {
        const [x, y, d] = this.closestPoint(ai, B.xs[k], B.ys[k]);
        if (d < bd) { bd = d; pa = [x, y, B.xs[k], B.ys[k]]; }
      }
      const mx = (pa[0] + pa[2]) / 2, my = (pa[1] + pa[3]) / 2;
      best = { rx: mx, ry: my, lx: mx, ly: my, shared: false };
    }
    best.mx = (best.lx + best.rx) / 2; best.my = (best.ly + best.ry) / 2;
    best.za = this.heightAt(ai, best.mx, best.my); best.zb = this.heightAt(bi, best.mx, best.my);
    best.len = Math.hypot(best.lx - best.rx, best.ly - best.ry);
    this.portalCache.set(key, best);
    return best;
  }

  // A* over areas (entry-point tracking: g accumulates distances between consecutive portal midpoints),
  // then the funnel algorithm through the portals. a, b: { x, y, z, ai? }.
  // opts.cost(ai) -> extra multiplier >= 1 for entering an area (e.g. avoid known enemies), opts.maxNodes.
  findPath(a, b, opts = {}) {
    const sa = a.ai ?? this.findArea(a.x, a.y, a.z);
    const sb = b.ai ?? this.findArea(b.x, b.y, b.z);
    let s0 = sa, g0 = sb, A = a, B = b;
    if (s0 < 0) { const q = this.nearest(a.x, a.y, a.z); if (!q) return null; s0 = q.ai; A = q; }
    if (g0 < 0 || (this.reach && !this.reach[g0])) { const q = this.nearest(b.x, b.y, b.z); if (!q) return null; g0 = q.ai; B = q; }
    const areas = this._astar(s0, A.x, A.y, g0, B.x, B.y, opts);
    if (!areas) return null;
    const pts = this._funnel(areas, A.x, A.y, B.x, B.y, opts.margin ?? 8);
    let length = 0;
    for (let i = 1; i < pts.length; i++) length += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    return { pts, areas, length, start: s0, goal: g0 };
  }

  _astar(s, sx, sy, g, gx, gy, opts) {
    if (s === g) return [s];
    const gen = ++this._gen;
    const G = this._g, F = this._f, from = this._from, ex = this._ex, ey = this._ey, st = this._stamp, cl = this._closed;
    const heap = [];
    const push = (i) => {
      heap.push(i); let k = heap.length - 1;
      while (k > 0) { const p = (k - 1) >> 1; if (F[heap[p]] <= F[i]) break; heap[k] = heap[p]; k = p; }
      heap[k] = i;
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        let k = 0; const n = heap.length;
        for (;;) {
          let c = 2 * k + 1; if (c >= n) break;
          if (c + 1 < n && F[heap[c + 1]] < F[heap[c]]) c++;
          if (F[heap[c]] >= F[last]) break;
          heap[k] = heap[c]; k = c;
        }
        heap[k] = last;
      }
      return top;
    };
    st[s] = gen; G[s] = 0; ex[s] = sx; ey[s] = sy; from[s] = -1; F[s] = Math.hypot(gx - sx, gy - sy);
    push(s);
    const costFn = opts.cost;
    const maxNodes = opts.maxNodes || 1e9;
    let expanded = 0;
    while (heap.length) {
      const u = pop();
      if (cl[u] === gen) continue;
      cl[u] = gen;
      if (u === g) break;
      if (++expanded > maxNodes) return null;
      const U = this.areas[u];
      for (const v of U.conn) {
        if (cl[v] === gen) continue;
        const p = this.portal(u, v);
        const rise = p.zb - p.za;
        if (rise > JUMP_UP) continue;
        let mx = p.mx, my = p.my;
        // move the crossing point toward the straight line between entry and goal (cheap 'portal snap')
        if (p.len > 1) {
          const t = segProject(p.rx, p.ry, p.lx, p.ly, ex[u], ey[u], gx, gy);
          mx = p.rx + (p.lx - p.rx) * t; my = p.ry + (p.ly - p.ry) * t;
        }
        let c = Math.hypot(mx - ex[u], my - ey[u]);
        if (rise > STEP_UP) c += JUMP_COST;
        else if (rise < -64) c += DROP_COST;
        if (costFn) c *= costFn(v);
        let ng = G[u] + c;
        if (v === g) ng += Math.hypot(gx - mx, gy - my);
        if (st[v] !== gen || ng < G[v]) {
          st[v] = gen; G[v] = ng; from[v] = u; ex[v] = mx; ey[v] = my;
          F[v] = ng + (v === g ? 0 : Math.hypot(gx - mx, gy - my));
          push(v);
        }
      }
    }
    if (st[g] !== gen) return null;
    const path = [];
    for (let v = g; v !== -1; v = from[v]) path.push(v);
    return path.reverse();
  }

  _funnel(areas, sx, sy, gx, gy, margin) {
    const portals = [[sx, sy, sx, sy]];   // [lx, ly, rx, ry]
    for (let i = 0; i + 1 < areas.length; i++) {
      const p = this.portal(areas[i], areas[i + 1]);
      let { lx, ly, rx, ry } = p;
      const L = p.len;
      if (L > 1e-6) {
        const m = Math.min(margin, L * 0.3);
        const ux = (lx - rx) / L, uy = (ly - ry) / L;
        lx -= ux * m; ly -= uy * m; rx += ux * m; ry += uy * m;
      }
      portals.push([lx, ly, rx, ry]);
    }
    portals.push([gx, gy, gx, gy]);
    const tri = (ax, ay, bx, by, cx, cy) => (cx - ax) * (by - ay) - (bx - ax) * (cy - ay);
    const out = [[sx, sy, 0]];
    let apx = sx, apy = sy, plx = sx, ply = sy, prx = sx, pry = sy;
    let apexI = 0, leftI = 0, rightI = 0;
    const idxOf = []; idxOf.push(0);
    for (let i = 1; i < portals.length; i++) {
      const [lx, ly, rx, ry] = portals[i];
      if (tri(apx, apy, prx, pry, rx, ry) <= 0) {
        if ((apx === prx && apy === pry) || tri(apx, apy, plx, ply, rx, ry) > 0) { prx = rx; pry = ry; rightI = i; }
        else {
          out.push([plx, ply, leftI]); apx = plx; apy = ply; apexI = leftI;
          plx = prx = apx; ply = pry = apy; leftI = rightI = apexI; i = apexI; continue;
        }
      }
      if (tri(apx, apy, plx, ply, lx, ly) >= 0) {
        if ((apx === plx && apy === ply) || tri(apx, apy, prx, pry, lx, ly) < 0) { plx = lx; ply = ly; leftI = i; }
        else {
          out.push([prx, pry, rightI]); apx = prx; apy = pry; apexI = rightI;
          plx = prx = apx; ply = pry = apy; leftI = rightI = apexI; i = apexI; continue;
        }
      }
    }
    out.push([gx, gy, portals.length - 1]);
    // z from the area that owns each corner (corner on portal i lies between areas[i-1] and areas[i])
    const pts = [];
    for (const [x, y, pi] of out) {
      const ai = areas[Math.min(areas.length - 1, Math.max(0, pi))];
      const last = pts[pts.length - 1];
      if (last && Math.abs(last[0] - x) < 0.5 && Math.abs(last[1] - y) < 0.5) continue;
      pts.push([x, y, this.heightAt(ai, x, y), ai]);
    }
    return pts;
  }

  // ---------------------------------------------------------------- places / sampling
  areasOfPlace(name) { return this._byPlace.get(name) || []; }

  randomPointInArea(ai, rng) {
    const a = this.areas[ai];
    const tris = [];
    let tot = 0;
    for (let k = 1; k + 1 < a.n; k++) {
      const ar = Math.abs((a.xs[k] - a.xs[0]) * (a.ys[k + 1] - a.ys[0]) - (a.xs[k + 1] - a.xs[0]) * (a.ys[k] - a.ys[0])) / 2;
      tris.push([k, ar]); tot += ar;
    }
    let u = rng() * tot, k = tris[tris.length - 1][0];
    for (const [kk, ar] of tris) { if (u < ar) { k = kk; break; } u -= ar; }
    let r1 = rng(), r2 = rng();
    if (r1 + r2 > 1) { r1 = 1 - r1; r2 = 1 - r2; }
    const x = a.xs[0] + r1 * (a.xs[k] - a.xs[0]) + r2 * (a.xs[k + 1] - a.xs[0]);
    const y = a.ys[0] + r1 * (a.ys[k] - a.ys[0]) + r2 * (a.ys[k + 1] - a.ys[0]);
    return { ai, x, y, z: this.heightAt(ai, x, y) };
  }

  // Random point on the mesh, area chosen by its 2-D area (filter(area) -> bool optional).
  randomPoint(rng, filter) {
    if (!this._cumArea) {
      this._cumArea = new Float64Array(this.n); let s = 0;
      for (let i = 0; i < this.n; i++) { s += this.areas[i].area; this._cumArea[i] = s; }
    }
    for (let tries = 0; tries < 1000; tries++) {
      const u = rng() * this._cumArea[this.n - 1];
      let lo = 0, hi = this.n - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (this._cumArea[m] < u) lo = m + 1; else hi = m; }
      if (filter && !filter(this.areas[lo])) continue;
      if (this.areas[lo].area < 1) continue;
      return this.randomPointInArea(lo, rng);
    }
    return null;
  }
}

// Parameter t in [0, 1] along segment p->q of the point where line a->b crosses it (clamped),
// or of the point closest to a when they do not cross.
function segProject(px, py, qx, qy, ax, ay, bx, by) {
  const rx = qx - px, ry = qy - py, sx = bx - ax, sy = by - ay;
  const den = rx * sy - ry * sx;
  let t;
  if (Math.abs(den) > 1e-9) t = ((ax - px) * sy - (ay - py) * sx) / den;
  else { const L2 = rx * rx + ry * ry; t = L2 > 0 ? ((ax - px) * rx + (ay - py) * ry) / L2 : 0.5; }
  return t < 0.05 ? 0.05 : t > 0.95 ? 0.95 : t;
}
