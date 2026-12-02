// Line-of-sight raycaster over the awpy collision mesh (geometry.bin), BVH + Moller-Trumbore.
// Works in browsers and Node (>= 18). Static geometry only; smokes are handled by the caller.
//
//   const los = await loadLOS('assets/de_dust2/geometry.bin');             // browser
//   const los = await loadLOS(null, { buffer: arrayBuffer });             // Node / tests
//   los.visible(ax, ay, az, bx, by, bz)   -> true if no triangle blocks the segment A->B
//   los.intersect(ax, ay, az, bx, by, bz) -> distance (world units) from A to the first hit, or -1
//
// geometry.bin layout: magic 'AWMH', u32 version, u32 n_verts, u32 n_tris, f32 xyz * n_verts, u32 * 3 * n_tris.

const LEAF_SIZE = 4;
const EPS = 1e-9;

export function parseMesh(buf) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'AWMH') throw new Error('geometry.bin: bad magic ' + magic);
  const nVerts = dv.getUint32(8, true);
  const nTris = dv.getUint32(12, true);
  const vOff = 16;
  const iOff = vOff + nVerts * 12;
  if (buf.byteLength < iOff + nTris * 12) throw new Error('geometry.bin: truncated');
  // slice() copies, so alignment of the source offset does not matter
  const verts = new Float32Array(buf.slice(vOff, vOff + nVerts * 12));
  const idx = new Uint32Array(buf.slice(iOff, iOff + nTris * 12));
  return { nVerts, nTris, verts, idx };
}

function build(mesh) {
  const { nTris, verts, idx } = mesh;
  // per-triangle bounds and centroids
  const tmin = new Float32Array(nTris * 3), tmax = new Float32Array(nTris * 3), cen = new Float32Array(nTris * 3);
  for (let t = 0; t < nTris; t++) {
    for (let k = 0; k < 3; k++) {
      const a = verts[idx[t * 3] * 3 + k], b = verts[idx[t * 3 + 1] * 3 + k], c = verts[idx[t * 3 + 2] * 3 + k];
      const lo = Math.min(a, b, c), hi = Math.max(a, b, c);
      tmin[t * 3 + k] = lo; tmax[t * 3 + k] = hi; cen[t * 3 + k] = (lo + hi) * 0.5;
    }
  }
  const order = new Uint32Array(nTris);
  for (let i = 0; i < nTris; i++) order[i] = i;

  const maxNodes = Math.max(1, 2 * Math.ceil(nTris / (LEAF_SIZE / 2)));
  const bounds = new Float32Array(maxNodes * 6);
  const left = new Int32Array(maxNodes);   // internal: index of left child (always self+1); leaf: first tri slot
  const right = new Int32Array(maxNodes);  // internal: right child index; leaf: -1
  const count = new Int32Array(maxNodes);  // leaf: tri count; internal: 0
  let nNodes = 0;

  // quickselect: partition order[lo..hi) so that order[k] is the k-th smallest by cen[.*3+axis]
  function select(lo, hi, k, axis) {
    let l = lo, r = hi - 1;
    while (l < r) {
      const pivot = cen[order[(l + r) >> 1] * 3 + axis];
      let i = l, j = r;
      while (i <= j) {
        while (cen[order[i] * 3 + axis] < pivot) i++;
        while (cen[order[j] * 3 + axis] > pivot) j--;
        if (i <= j) { const tmp = order[i]; order[i] = order[j]; order[j] = tmp; i++; j--; }
      }
      if (k <= j) r = j; else if (k >= i) l = i; else return;
    }
  }

  // explicit stack to avoid recursion depth issues: [node, lo, hi]
  const stack = [];
  const root = nNodes++;
  stack.push(root, 0, nTris);
  while (stack.length) {
    const hi = stack.pop(), lo = stack.pop(), node = stack.pop();
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
    for (let i = lo; i < hi; i++) {
      const t = order[i] * 3;
      if (tmin[t] < x0) x0 = tmin[t]; if (tmax[t] > x1) x1 = tmax[t];
      if (tmin[t + 1] < y0) y0 = tmin[t + 1]; if (tmax[t + 1] > y1) y1 = tmax[t + 1];
      if (tmin[t + 2] < z0) z0 = tmin[t + 2]; if (tmax[t + 2] > z1) z1 = tmax[t + 2];
      if (cen[t] < cx0) cx0 = cen[t]; if (cen[t] > cx1) cx1 = cen[t];
      if (cen[t + 1] < cy0) cy0 = cen[t + 1]; if (cen[t + 1] > cy1) cy1 = cen[t + 1];
      if (cen[t + 2] < cz0) cz0 = cen[t + 2]; if (cen[t + 2] > cz1) cz1 = cen[t + 2];
    }
    const b = node * 6;
    bounds[b] = x0; bounds[b + 1] = y0; bounds[b + 2] = z0; bounds[b + 3] = x1; bounds[b + 4] = y1; bounds[b + 5] = z1;
    const n = hi - lo;
    const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
    const maxExt = Math.max(ex, ey, ez);
    if (n <= LEAF_SIZE || maxExt <= 0) {
      left[node] = lo; count[node] = n; right[node] = -1;
      continue;
    }
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const mid = (lo + hi) >> 1;
    select(lo, hi, mid, axis);
    const l = nNodes++, r = nNodes++;
    left[node] = l; right[node] = r; count[node] = 0;
    stack.push(r, mid, hi);
    stack.push(l, lo, mid);
  }

  // packed triangles in leaf order: v0, e1 = v1 - v0, e2 = v2 - v0 (9 floats)
  const tri = new Float64Array(nTris * 9);
  for (let s = 0; s < nTris; s++) {
    const t = order[s];
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const o = s * 9;
    tri[o] = verts[a]; tri[o + 1] = verts[a + 1]; tri[o + 2] = verts[a + 2];
    tri[o + 3] = verts[b] - verts[a]; tri[o + 4] = verts[b + 1] - verts[a + 1]; tri[o + 5] = verts[b + 2] - verts[a + 2];
    tri[o + 6] = verts[c] - verts[a]; tri[o + 7] = verts[c + 1] - verts[a + 1]; tri[o + 8] = verts[c + 2] - verts[a + 2];
  }
  return { bounds: bounds.slice(0, nNodes * 6), left: left.slice(0, nNodes), right: right.slice(0, nNodes), count: count.slice(0, nNodes), tri, nNodes };
}

export function createLOS(buf) {
  const t0 = (typeof performance !== 'undefined' ? performance : Date).now();
  const mesh = parseMesh(buf);
  const { bounds, left, right, count, tri, nNodes } = build(mesh);
  const buildMs = (typeof performance !== 'undefined' ? performance : Date).now() - t0;
  const stack = new Int32Array(128);

  // Closest hit parameter t in (0, 1] along A->B, or Infinity. With anyHit, returns the first t found.
  function trace(ax, ay, az, bx, by, bz, anyHit) {
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    const ix = dx !== 0 ? 1 / dx : Infinity, iy = dy !== 0 ? 1 / dy : Infinity, iz = dz !== 0 ? 1 / dz : Infinity;
    let best = 1;
    let found = false;
    let sp = 0;
    stack[sp++] = 0;
    while (sp > 0) {
      const node = stack[--sp];
      // slab test against current best
      const b6 = node * 6;
      let tn, tf, tmin = 0, tmax = best;
      if (dx !== 0) {
        let t1 = (bounds[b6] - ax) * ix, t2 = (bounds[b6 + 3] - ax) * ix;
        if (t1 > t2) { const s = t1; t1 = t2; t2 = s; }
        if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2;
      } else if (ax < bounds[b6] || ax > bounds[b6 + 3]) continue;
      if (dy !== 0) {
        let t1 = (bounds[b6 + 1] - ay) * iy, t2 = (bounds[b6 + 4] - ay) * iy;
        if (t1 > t2) { const s = t1; t1 = t2; t2 = s; }
        if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2;
      } else if (ay < bounds[b6 + 1] || ay > bounds[b6 + 4]) continue;
      if (dz !== 0) {
        let t1 = (bounds[b6 + 2] - az) * iz, t2 = (bounds[b6 + 5] - az) * iz;
        if (t1 > t2) { const s = t1; t1 = t2; t2 = s; }
        if (t1 > tmin) tmin = t1; if (t2 < tmax) tmax = t2;
      } else if (az < bounds[b6 + 2] || az > bounds[b6 + 5]) continue;
      if (tmin > tmax) continue;

      const c = count[node];
      if (c === 0) {
        stack[sp++] = right[node];
        stack[sp++] = left[node];
        continue;
      }
      const first = left[node];
      for (let s = first; s < first + c; s++) {
        const o = s * 9;
        const e1x = tri[o + 3], e1y = tri[o + 4], e1z = tri[o + 5];
        const e2x = tri[o + 6], e2y = tri[o + 7], e2z = tri[o + 8];
        // p = d x e2
        const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (det > -EPS && det < EPS) continue; // parallel
        const inv = 1 / det;
        const sx = ax - tri[o], sy = ay - tri[o + 1], sz = az - tri[o + 2];
        const u = (sx * px + sy * py + sz * pz) * inv;
        if (u < 0 || u > 1) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const v = (dx * qx + dy * qy + dz * qz) * inv;
        if (v < 0 || u + v > 1) continue;
        const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
        if (t > 0 && t < best) {
          best = t; found = true;
          if (anyHit) return t;
        }
      }
    }
    return found ? best : Infinity;
  }

  return {
    triCount: mesh.nTris,
    nodeCount: nNodes,
    buildMs,
    visible(ax, ay, az, bx, by, bz) { return trace(ax, ay, az, bx, by, bz, true) === Infinity; },
    intersect(ax, ay, az, bx, by, bz) {
      const t = trace(ax, ay, az, bx, by, bz, false);
      return t === Infinity ? -1 : t * Math.hypot(bx - ax, by - ay, bz - az);
    },
  };
}

// loadLOS(url, { buffer }) : pass `buffer` (ArrayBuffer / Node Buffer) to skip fetching.
export async function loadLOS(url, opts = {}) {
  let buf = opts.buffer;
  if (!buf) {
    const res = await (opts.fetch || fetch)(url);
    if (!res.ok) throw new Error(`loadLOS: ${url} -> HTTP ${res.status}`);
    buf = await res.arrayBuffer();
  } else if (ArrayBuffer.isView(buf)) {
    buf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  return createLOS(buf);
}
