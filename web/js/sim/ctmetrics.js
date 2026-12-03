// CT plan metrics of simulated rounds with the definitions of the pro measurement (cs2bot/stats/build_ctplans.py
// validation_block): held areas (stations: every position within +-2 s within 150 u, held >= 1 s), rotations (a CT
// leaves a station before the plant and reaches the farther site, path distance < r_at, within 25 s, or dies on the
// way after the distance fell by 1000 u without rising > 300 u), the time from the rotator's first information about a
// T on the target side, and reactive throws (a flash / HE / molotov landing within the kind's radius of an enemy the
// thrower located, information <= 5 s old; counted by utility.js). Used by tools/simulate.mjs (summary.ct_plans).

import { viewOf } from './ctplan.js';

const HZ = 4, EVERY = 16, HOLD_U = 150, HOLD_W = 2 * HZ;

export function attachCtMetrics(w) {
  const M = w.ctx.ctplans;
  if (!M) return null;
  const D = M.doc.rotation.definition;
  const S = [];            // samples: { t, pos: Float64Array(n*3), area: Int32Array(n), alive: Uint8Array(n) }
  const players = w.players.map((p) => ({ pid: p.pid, team: p.team }));
  const firstInfo = new Map();   // CT pid -> { A: t, B: t }
  let plantT = Infinity;
  const near = M.nearU;
  const sd = (site, x, y, z) => { const a = w.nav.findArea(x, y, z); return a >= 0 ? M.fields[site][a] : Infinity; };
  const hook = (world) => {
    if (world.tick % EVERY !== 0) return;
    const n = players.length;
    const pos = new Float64Array(n * 3), area = new Int32Array(n), alive = new Uint8Array(n);
    players.forEach((q, i) => {
      const p = world.byPid.get(q.pid);
      pos[i * 3] = p.x; pos[i * 3 + 1] = p.y; pos[i * 3 + 2] = p.z; area[i] = p.ai; alive[i] = p.alive ? 1 : 0;
    });
    S.push({ t: world.t, pos, area, alive });
    if (world.bomb.state === 'planted' && plantT === Infinity) plantT = world.bomb.planted_t;
    const mem = world.memory.CT;
    for (const q of players) {
      if (q.team !== 'CT') continue;
      const p = world.byPid.get(q.pid);
      if (!p.alive) continue;
      let f = firstInfo.get(q.pid);
      if (!f) { f = { A: null, B: null }; firstInfo.set(q.pid, f); }
      if (f.A != null && f.B != null) continue;
      for (const e of viewOf(mem, q.pid).values()) {
        if (e.dead || e.source === 'none') continue;
        const dA = sd('A', e.x, e.y, e.z), dB = sd('B', e.x, e.y, e.z);
        if (f.A == null && dA < dB && dA < near) f.A = world.t;
        if (f.B == null && dB < dA && dB < near) f.B = world.t;
      }
    }
  };
  w.hooks.push(hook);
  return {
    finish() {
      const out = { rotations: [] };
      const n = players.length, T = S.length;
      for (let i = 0; i < n; i++) {
        if (players[i].team !== 'CT') continue;
        const X = (s) => S[s].pos[i * 3], Y = (s) => S[s].pos[i * 3 + 1];
        const al = (s) => S[s].alive[i] === 1;
        const dist = (site, s) => (S[s].area[i] >= 0 ? M.fields[site][S[s].area[i]] : NaN);
        // hold-local flags
        const hold = new Uint8Array(T);
        for (let s = 0; s < T; s++) {
          if (!al(s)) continue;
          let ok = true;
          for (let l = -HOLD_W; l <= HOLD_W && ok; l++) {
            const u = s + l;
            if (l === 0 || u < 0 || u >= T) continue;
            if (!al(u) || Math.hypot(X(u) - X(s), Y(u) - Y(s)) >= HOLD_U) ok = false;
          }
          hold[s] = ok ? 1 : 0;
        }
        // stations
        const st = [];
        for (let s = 0; s < T;) {
          if (!hold[s]) { s++; continue; }
          let e = s; while (e < T && hold[e]) e++;
          if (e - s >= HZ) {
            const xs = [], ys = [];
            for (let u = s; u < e; u++) { xs.push(X(u)); ys.push(Y(u)); }
            const cx = median(xs), cy = median(ys);
            let s0 = s; while (s0 > 0 && al(s0 - 1) && Math.hypot(X(s0 - 1) - cx, Y(s0 - 1) - cy) < HOLD_U) s0--;
            let s1 = e; while (s1 < T && al(s1) && Math.hypot(X(s1) - cx, Y(s1) - cy) < HOLD_U) s1++;
            const prev = st[st.length - 1];
            if (prev && Math.hypot(prev.cx - cx, prev.cy - cy) < HOLD_U) prev.s1 = Math.max(prev.s1, s1);
            else st.push({ s0: prev ? Math.max(s0, prev.s1) : s0, s1, cx, cy });
          }
          s = e;
        }
        for (const q of st) {
          const s = q.s1;
          if (s >= T || S[s - 1].t >= plantT || !al(s - 1)) continue;
          const dA = dist('A', s - 1), dB = dist('B', s - 1);
          if (!(isFinite(dA) && isFinite(dB))) continue;
          const tgt = dA > dB ? 'A' : 'B';
          const d0 = dist(tgt, s - 1);
          let runMin = d0, rot = false;
          const end = Math.min(T, s + D.win_s * HZ);
          for (let u = s; u < end; u++) {
            if (!al(u)) { rot = d0 - runMin >= D.drop_u; break; }
            const d = dist(tgt, u);
            if (!isFinite(d)) continue;
            if (d < D.r_at) { rot = true; break; }
            if (d > runMin + 300) break;
            runMin = Math.min(runMin, d);
          }
          if (!rot) continue;
          const t0 = S[s - 1].t;
          const fi = firstInfo.get(players[i].pid);
          const f = fi ? fi[tgt] : null;
          out.rotations.push({ t: round2(t0), site: tgt, after_info: f != null && f <= t0 ? round2(t0 - f) : null });
        }
      }
      return out;
    },
  };
}

// summary over rounds: rec = finish() results; throws = per-round utility.js stats.reactive_def
export function ctPlanSummary(recs, throws) {
  const n = recs.length;
  const starts = [], after = [];
  let rot = 0, any = 0;
  for (const r of recs) {
    rot += r.rotations.length;
    if (r.rotations.length) any++;
    for (const q of r.rotations) { starts.push(q.t); if (q.after_info != null) after.push(q.after_info); }
  }
  const per = { T: { flash: 0, he: 0, molotov: 0 }, CT: { flash: 0, he: 0, molotov: 0 } };
  for (const t of throws) for (const side of ['T', 'CT']) for (const k in per[side]) per[side][k] += ((t[side] || {})[k] || 0);
  for (const side of ['T', 'CT']) for (const k in per[side]) per[side][k] = round3(per[side][k] / Math.max(1, throws.length));
  return {
    rounds: n, rotations_per_round: round3(rot / Math.max(1, n)), rounds_with_rotation: round3(any / Math.max(1, n)),
    rotation_start_s: quantiles(starts), rotation_after_first_info_s: quantiles(after),
    share_rotations_without_info: round3(1 - after.length / Math.max(1, rot)),
    reactive_throws_per_round: per,
  };
}

function median(a) { const b = a.slice().sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; }
function round2(v) { return Math.round(v * 100) / 100; }
function round3(v) { return Math.round(v * 1000) / 1000; }
function quantiles(x) {
  if (!x.length) return { p10: null, p25: null, p50: null, p75: null, p90: null, n: 0 };
  const a = x.slice().sort((p, q) => p - q);
  const q = (f) => { const i = (a.length - 1) * f, lo = Math.floor(i), hi = Math.ceil(i); return round2(a[lo] + (a[hi] - a[lo]) * (i - lo)); };
  return { p10: q(0.1), p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9), n: a.length };
}
