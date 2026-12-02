// Map knowledge derived from the measured heatmaps (web/data/stats/heatmaps.json) and the nav mesh:
// plant zones, hold spots with their measured view yaw, post-plant spots, utility landing spots.
//
//   const S = buildSpots({ nav, map, heatmaps })
//   S.cellOf(x, y) -> cell index on the 64x64 heatmap grid (or -1);  S.cellCenter(c) -> [x, y]
//   S.inPlantZone(site, x, y, z) -> bool;  S.plantSite(x, y, z) -> 'A' | 'B' | null
//   S.spots[key]  key in T_hold_pre, CT_hold_pre, T_hold_post, CT_hold_post, plant_A, plant_B, T_util_smoke ...
//                 each spot { x, y, z, ai, place, w, yaw, conc, cell }
//   S.sample(rng, key, filter, { sharpen, avoid, minDist }) -> spot (weighted by heatmap value ^ sharpen)
//   S.value(key, x, y) -> heatmap value at the cell of (x, y)

const PLANT_THRESHOLD = 0.12;    // plant zone: smoothed plant-spot density >= 12% of the site's maximum
const SPOT_MIN = 0.04;           // ignore cells below 4% of a map's maximum when sampling spots

export function buildSpots({ nav, map, heatmaps }) {
  const G = heatmaps.grid, NX = G.nx, NY = G.ny, CP = G.cell_px;
  const { pos_x, pos_y, scale } = map;
  const maps = {};
  for (const m of heatmaps.maps) maps[m.key] = m;

  const cellOf = (x, y) => {
    const j = Math.floor((x - pos_x) / scale / CP), i = Math.floor((pos_y - y) / scale / CP);
    return i < 0 || j < 0 || i >= NY || j >= NX ? -1 : i * NX + j;
  };
  const cellCenter = (c) => {
    const i = Math.floor(c / NX), j = c % NX;
    return [(j + 0.5) * CP * scale + pos_x, pos_y - (i + 0.5) * CP * scale];
  };
  const value = (key, x, y) => { const c = cellOf(x, y); const m = maps[key]; return c < 0 || !m ? 0 : m.values[c] || 0; };

  const polyContains = (poly, x, y) => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };

  // ---- plant zones: bombsite callout polygon (map.json) AND plant-spot density AND a BombsiteX nav area
  const plantSite = (x, y, z) => {
    for (const s of ['A', 'B']) {
      const site = map.bombsites[s];
      if (!site || !polyContains(site.poly, x, y)) continue;
      if (value('plant_' + s, x, y) < PLANT_THRESHOLD) continue;
      const ai = nav.findArea(x, y, z, 80);
      if (ai < 0 || nav.areas[ai].place !== 'Bombsite' + s) continue;
      return s;
    }
    return null;
  };
  const inPlantZone = (site, x, y, z) => plantSite(x, y, z) === site;

  // ---- spots: one nav point per heatmap cell above SPOT_MIN
  const spotCache = {};
  function spotsOf(key) {
    if (spotCache[key]) return spotCache[key];
    const m = maps[key];
    const out = [];
    if (m) {
      for (let c = 0; c < NX * NY; c++) {
        const v = m.values[c];
        if (!(v >= SPOT_MIN)) continue;
        const [cx, cy] = cellCenter(c);
        const q = nav.nearest(cx, cy, null, 40, { twoWay: true });
        if (!q) continue;
        // keep the spot inside its own cell (the nearest walkable point may be in a neighbour cell)
        if (cellOf(q.x, q.y) !== c && q.d > 30) continue;
        out.push({
          x: q.x, y: q.y, z: q.z, ai: q.ai, place: nav.areas[q.ai].place, w: v, cell: c,
          yaw: m.yaw ? m.yaw[c] : null, conc: m.yaw_concentration ? m.yaw_concentration[c] : null,
        });
      }
    }
    spotCache[key] = out;
    return out;
  }

  // weighted sample with optional filter, sharpening and spacing from already-taken spots
  function sample(rng, key, filter, opts = {}) {
    const sharpen = opts.sharpen ?? 1.5;
    const avoid = opts.avoid || [];
    const minD2 = (opts.minDist ?? 0) ** 2;
    const cand = spotsOf(key).filter((s) => (!filter || filter(s)) &&
      avoid.every((a) => (a.x - s.x) ** 2 + (a.y - s.y) ** 2 >= minD2));
    if (!cand.length) return null;
    const w = cand.map((s) => Math.pow(s.w, sharpen) * (opts.weight ? opts.weight(s) : 1));
    const k = rng.weighted(w);
    const s = cand[k];
    // jitter inside the cell, staying on the same area level
    if (opts.jitter !== false) {
      for (let tries = 0; tries < 4; tries++) {
        const jx = s.x + (rng() - 0.5) * 40, jy = s.y + (rng() - 0.5) * 40;
        const ai = nav.findArea(jx, jy, s.z, 30);
        if (ai >= 0 && nav.areas[ai].place === s.place && (!nav.reach2 || nav.reach2[ai])) return { ...s, x: jx, y: jy, z: nav.heightAt(ai, jx, jy), ai };
      }
    }
    return { ...s };
  }

  // plant spots inside the zone (for the bomb carrier)
  const plantSpots = {};
  for (const s of ['A', 'B']) plantSpots[s] = spotsOf('plant_' + s).filter((p) => plantSite(p.x, p.y, p.z) === s);

  // site centre = density-weighted mean of the plant spots
  const siteCenter = {};
  for (const s of ['A', 'B']) {
    let sx = 0, sy = 0, sz = 0, sw = 0;
    for (const p of plantSpots[s]) { sx += p.x * p.w; sy += p.y * p.w; sz += p.z * p.w; sw += p.w; }
    siteCenter[s] = sw > 0 ? { x: sx / sw, y: sy / sw, z: sz / sw } : null;
    if (siteCenter[s]) {
      const q = nav.nearest(siteCenter[s].x, siteCenter[s].y, siteCenter[s].z, 200, { twoWay: true });
      if (q) siteCenter[s] = { x: q.x, y: q.y, z: q.z, ai: q.ai };
    }
  }

  // Exposure of the spots of `key` to the strong spots (value >= 0.3) of `toKey`: sum of their values that are
  // in line of sight (eye to eye) within 2500 u. Computed once per pair of maps (cached), needs a LOS checker.
  const expCache = {};
  function exposure(key, toKey, los) {
    const ck = key + '>' + toKey;
    if (expCache[ck]) return expCache[ck];
    const strong = spotsOf(toKey).filter((s) => s.w >= 0.3);
    const m = new Map();
    for (const s of spotsOf(key)) {
      let e = 0;
      for (const t of strong) {
        if (Math.abs(t.x - s.x) > 2500 || Math.abs(t.y - s.y) > 2500) continue;
        if (los.visible(s.x, s.y, s.z + 64, t.x, t.y, t.z + 64)) e += t.w;
      }
      m.set(s.cell, e);
    }
    expCache[ck] = m;
    return m;
  }

  return {
    NX, NY, CP, cellOf, cellCenter, value, maps, plantSite, inPlantZone, spotsOf, sample, plantSpots, siteCenter, exposure,
    get spots() { return new Proxy({}, { get: (_, k) => spotsOf(k) }); },
    PLANT_THRESHOLD,
  };
}
