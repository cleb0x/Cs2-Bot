// Enemy-position belief for the rule brain (debug / thoughts panel), on the 64x64 heatmap grid of
// docs/CONTRACTS.md (sums to 1, same layout as the learned brain's enemy_belief).
// Built only from the team memory: each living enemy with information is a Gaussian around his last known
// position whose radius grows with the age of the information (80 u + 180 u per second, capped at 900 u),
// weighted by the measured position prior of his side for the current phase (heatmaps *_pos_*); an enemy
// without information is spread over that prior. Cells without any nav area get zero mass.

export function makeBelief(spots, nav) {
  const N = spots.NX, CELL_U = spots.CP * 4.4;
  // walkable mask: cells whose centre or corners touch the nav mesh
  const mask = new Float32Array(N * N);
  for (let c = 0; c < N * N; c++) {
    const [x, y] = spots.cellCenter(c);
    let ok = nav.findArea(x, y) >= 0;
    for (const [dx, dy] of [[-25, -25], [25, -25], [-25, 25], [25, 25]]) if (!ok && nav.findArea(x + dx, y + dy) >= 0) ok = true;
    mask[c] = ok ? 1 : 0;
  }
  const phaseKey = (side, t, planted) => `${side}_pos_${planted ? 'post' : t < 20 ? '0_20' : t < 45 ? '20_45' : t < 75 ? '45_75' : '75_plus'}`;

  return function belief(world, team) {
    const mem = world.memory[team];
    const enemySide = team === 'T' ? 'CT' : 'T';
    const prior = spots.maps[phaseKey(enemySide, world.t, world.bombView(team).state === 'planted')];
    const pv = new Float32Array(N * N);
    let ps = 0;
    for (let c = 0; c < N * N; c++) { pv[c] = ((prior ? prior.values[c] : 1) + 0.02) * mask[c]; ps += pv[c]; }
    const out = new Float32Array(N * N);
    const alive = [...mem.enemies.values()].filter((e) => !e.dead);
    if (!alive.length) return out;
    const share = 1 / alive.length;
    for (const e of alive) {
      if (e.source === 'none') { for (let c = 0; c < N * N; c++) out[c] += share * pv[c] / ps; continue; }
      const age = Math.max(0, world.t - e.t);
      const sig = Math.min(900, 80 + 180 * age) / CELL_U;
      const c0 = spots.cellOf(e.x, e.y);
      if (c0 < 0) continue;
      const ci = Math.floor(c0 / N), cj = c0 % N;
      const R = Math.ceil(3 * sig);
      const tmp = [];
      let s = 0;
      for (let i = Math.max(0, ci - R); i <= Math.min(N - 1, ci + R); i++) {
        for (let j = Math.max(0, cj - R); j <= Math.min(N - 1, cj + R); j++) {
          const c = i * N + j;
          const g = Math.exp(-((i - ci) ** 2 + (j - cj) ** 2) / (2 * sig * sig)) * (age < 0.5 ? mask[c] + 0.001 : pv[c]);
          if (g > 0) { tmp.push(c, g); s += g; }
        }
      }
      if (s <= 0) continue;
      for (let k = 0; k < tmp.length; k += 2) out[tmp[k]] += share * tmp[k + 1] / s;
    }
    return out;
  };
}
