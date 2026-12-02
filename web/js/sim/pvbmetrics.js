// Pros vs bots comparison metrics (docs/PROS_VS_BOTS.md "Comparison"). Pure ES module, no DOM.
//
//   const rf = recordingFrames(rec, los)          // 8 Hz frames of the real round (positions, places, LOS, plant / defuse)
//   labelAt(frames, i, pid, plants, defuses)       // docs/BRAIN.md intent label of the 2 s window starting at frame i
//   windowMetrics({ rec, rf, pvb, tEnd })          // per bot: bot vs the real pro he replaced ('ghost')
//   otherProMetrics({ rec, rf, other, orf, t0, t0o, tEnd, side, pairs })   // baseline: real pros of another round
//
// Frames: { t, bomb: [x, y] | null, pl: [{ pid, team, alive, x, y, z, yaw, los, planting, defusing, place }] } at 8 Hz.
// The label rules are those of docs/BRAIN.md (and recorder.js labelIntents), applied per player and window:
// plant, defuse, peek (no LOS now, LOS later, moves >= 24 u, ends < 250 u from the start), push / fall_back (nearest living
// enemy <= 1200 u, >= 150 u closer / farther and >= half of the net move), rotate (net >= 320 u), else hold.

import { sampleTrack } from './recorded.js';
import { smokeBlocked } from '../brain/knowledge.js';

export const FRAME_HZ = 8;
export const H = 16;                   // label window: 16 frames = 2 s
export const INTENTS = ['hold', 'peek', 'push', 'fall_back', 'rotate', 'plant', 'defuse'];
export const HORIZONS = [2, 5, 10, 15];
const DIST_AT = [0, ...HORIZONS];      // distances are also taken at the hand-over (+0 s: the start offset)
const SMOKE_S = 22.06;

const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

// Smokes of the real round: [{ x, y, z, t0, t1 }] (detonation to the matching smoke_end within 80 u, else 22.06 s).
export function recordedSmokes(rec) {
  const starts = rec.events.filter((e) => e.type === 'smoke' && e.x != null), ends = rec.events.filter((e) => e.type === 'smoke_end' && e.x != null);
  const used = new Set();
  return starts.map((s) => {
    let best = -1, bd = Infinity;
    ends.forEach((e, i) => { if (used.has(i) || e.t < s.t) return; const d = Math.hypot(e.x - s.x, e.y - s.y); if (d < 80 && e.t - s.t < bd) { bd = e.t - s.t; best = i; } });
    if (best >= 0) used.add(best);
    return { x: s.x, y: s.y, z: s.z, t0: s.t, t1: best >= 0 ? ends[best].t : s.t + SMOKE_S };
  });
}

// 8 Hz frames of the real round from t = 0 to the round end, with smoke-aware eye-to-eye LOS to any living enemy.
export function recordingFrames(rec, los, places = null) {
  const smokes = recordedSmokes(rec);
  const plants = rec.events.filter((e) => e.type === 'plant'), defuses = rec.events.filter((e) => e.type === 'defuse');
  const frames = [];
  const nf = Math.floor(rec.roundEndT * FRAME_HZ) + 1;
  let bomb = null;
  for (let i = 0; i < nf; i++) {
    const t = i / FRAME_HZ;
    const sm = smokes.filter((s) => t >= s.t0 && t < s.t1);
    const pl = [];
    for (const [pid, tr] of rec.tracks) {
      const alive = t < rec.deathT.get(pid);
      const s = sampleTrack(tr, Math.min(t, rec.deathT.get(pid)), rec.hz);
      pl.push({ pid, team: tr.team, alive, x: Math.round(s.x), y: Math.round(s.y), z: Math.round(s.z), yaw: Math.round(s.yaw), los: false,
        planting: plants.some((e) => e.pid === pid && t >= e.t - 3.125 && t <= e.t),
        defusing: defuses.some((e) => e.pid === pid && t >= e.t - 10 && t <= e.t && Math.hypot(s.x - e.x, s.y - e.y) < 120),
        place: rec.places[s.place] || '' });
    }
    const T = pl.filter((p) => p.alive && p.team === 'T'), C = pl.filter((p) => p.alive && p.team === 'CT');
    for (const a of T) for (const c of C) {
      if (a.los && c.los) continue;
      if (sm.length && smokeBlocked(a.x, a.y, a.z + 64, c.x, c.y, c.z + 64, sm)) continue;
      if (los.visible(a.x, a.y, a.z + 64, c.x, c.y, c.z + 64)) { a.los = true; c.los = true; }
    }
    const p = plants.find((e) => e.t <= t);
    bomb = p ? [p.x, p.y] : null;
    frames.push({ t, bomb, pl });
  }
  void places;
  return frames;
}

// Intent label (docs/BRAIN.md) of player pid for the window starting at frames[i] (frames at 8 Hz).
export function labelAt(frames, i, pid, plants = [], defuses = []) {
  const n = frames.length;
  const f0 = frames[i];
  if (!f0) return null;
  const p = f0.pl.find((z) => z.pid === pid);
  if (!p || !p.alive) return null;
  const j = Math.min(n - 1, i + H);
  const traj = [];
  let last = p;
  for (let k = i; k <= j; k++) { const q = frames[k].pl.find((z) => z.pid === pid); if (q && q.alive) last = q; traj.push(last); }
  const t0 = f0.t;
  if (p.team === 'T') {
    if (plants.some((e) => e.pid === pid && e.t >= t0 && e.t <= t0 + 4)) return 'plant';
    let k = 0; for (let m = i; m <= Math.min(n - 1, i + 8); m++) { const q = frames[m].pl.find((z) => z.pid === pid); if (q && q.planting) k++; }
    if (k >= 4) return 'plant';
  }
  if (p.team === 'CT' && f0.bomb) {
    if (defuses.some((e) => e.pid === pid && e.t >= t0 && e.t <= t0 + 2)) return 'defuse';
    if (Math.hypot(p.x - f0.bomb[0], p.y - f0.bomb[1]) < 120) {
      let k = 0; for (let m = i; m <= Math.min(n - 1, i + 8); m++) { const q = frames[m].pl.find((z) => z.pid === pid); if (q && q.defusing) k++; }
      if (k >= 4) return 'defuse';
    }
  }
  const end = traj[traj.length - 1];
  const net = Math.hypot(end.x - p.x, end.y - p.y);
  if (!p.los) {
    let later = false, maxd = 0;
    for (let k = 1; k < traj.length; k++) { if (traj[k].los && traj[k].alive !== false) later = true; maxd = Math.max(maxd, Math.hypot(traj[k].x - p.x, traj[k].y - p.y)); }
    if (later && maxd >= 24 && net < 250) return 'peek';
  }
  let ne = null, nd = Infinity;
  for (const e of f0.pl) { if (!e.alive || e.team === p.team) continue; const d = Math.hypot(e.x - p.x, e.y - p.y); if (d < nd) { nd = d; ne = e; } }
  if (ne && nd <= 1200) {
    const gain = nd - Math.hypot(end.x - ne.x, end.y - ne.y);
    if (gain >= 150 && gain >= 0.5 * net) return 'push';
    if (-gain >= 150 && -gain >= 0.5 * net) return 'fall_back';
  }
  if (net >= 320) return 'rotate';
  return 'hold';
}

const frameAt = (frames, t) => {
  if (!frames.length) return -1;
  const i = Math.round((t - frames[0].t) * FRAME_HZ);
  return i >= 0 && i < frames.length ? i : -1;
};

// Real fights of the round after t0: kills and hurts involving the given side's players.
function realFirstKill(rec, side, t0, t1) {
  const team = (pid) => (pid == null ? null : rec.tracks.get(pid) ? rec.tracks.get(pid).team : null);
  return rec.events.find((e) => e.type === 'kill' && e.t > t0 + 1e-6 && e.t <= t1 + 1e-6 && (team(e.pid) === side || team(e.attacker) === side)) || null;
}

function damageSums(events, pid, t0, t1, team) {
  let dealt = 0, taken = 0;
  for (const e of events) {
    if (e.type !== 'hurt' || e.t < t0 - 1e-6 || e.t > t1 + 1e-6 || e.rec) continue;
    if (e.attacker === pid && team(e.pid) !== team(pid)) dealt += e.dmg || 0;
    if (e.pid === pid) taken += e.dmg || 0;
  }
  return { dealt, taken };
}

// Metrics of one situation window: the bots of pvb.botSide against the real pros they replaced.
// tEnd: end of the window (first kill involving the bot side, or the horizon).
export function windowMetrics({ rec, rf, pvb, tEnd }) {
  const w = pvb.world, side = pvb.botSide, t0 = pvb.t0;
  const plantsSim = w.events.filter((e) => e.type === 'plant'), defusesSim = w.events.filter((e) => e.type === 'defuse');
  const plantsRec = rec.events.filter((e) => e.type === 'plant'), defusesRec = rec.events.filter((e) => e.type === 'defuse');
  const sf = pvb.frames;
  const simTeam = (pid) => (pid == null ? null : w.byPid.get(pid) ? w.byPid.get(pid).team : null);
  const recTeam = (pid) => (pid == null ? null : rec.tracks.get(pid) ? rec.tracks.get(pid).team : null);
  const bots = w.players.filter((p) => p.team === side && sf[0] && sf[0].pl.find((q) => q.pid === p.pid && q.alive));
  // first kill involving the bot side (sim) and involving the replaced side after t0 (real), within the window / horizon
  const simKill = w.events.find((e) => e.type === 'kill' && !e.rec && e.t > t0 + 1e-6 && e.t <= tEnd + 1e-6 && (simTeam(e.pid) === side || simTeam(e.attacker) === side)) || null;
  const realKill = realFirstKill(rec, side, t0, Math.min(rec.roundEndT, t0 + (pvb.horizon ?? 15)));
  const out = { t0, tEnd, dur: tEnd - t0, side, start: pvb.startKey, bots: [] };
  const kSummary = (e, team) => (e ? { t: Math.round((e.t - t0) * 100) / 100, victim: e.pid, attacker: e.attacker ?? null,
    side_won: team(e.attacker) === side && team(e.pid) !== side ? 'bot_side' : team(e.pid) === side ? 'other_side' : 'none' } : null);
  out.first_kill = { sim: kSummary(simKill, simTeam), real: kSummary(realKill, recTeam) };
  if (simKill && realKill) {
    out.first_kill.same_pair = simKill.pid === realKill.pid && (simKill.attacker ?? -1) === (realKill.attacker ?? -1);
    const sp = new Set([simKill.pid, simKill.attacker]), rp = new Set([realKill.pid, realKill.attacker]);
    out.first_kill.same_players = [...sp].every((x) => rp.has(x)) && sp.size === rp.size;
  }
  for (const p of bots) {
    const pid = p.pid;
    const b = { pid, dist: {}, place_same: 0, place_n: 0, yaw_diff: [], labels: [], alive_end: null, ghost_alive_end: null };
    for (const h of DIST_AT) {
      const t = t0 + h;
      if (t > tEnd + 1e-6) continue;
      const i = frameAt(sf, t), gi = frameAt(rf, t);
      if (i < 0 || gi < 0) continue;
      const q = sf[i].pl.find((z) => z.pid === pid), g = rf[gi].pl.find((z) => z.pid === pid);
      if (q && g) b.dist[h] = Math.round(Math.hypot(q.x - g.x, q.y - g.y));
    }
    for (let i = 0; i < sf.length; i++) {
      const t = sf[i].t;
      if (t > tEnd + 1e-6) break;
      const gi = frameAt(rf, t);
      if (gi < 0) continue;
      const q = sf[i].pl.find((z) => z.pid === pid), g = rf[gi].pl.find((z) => z.pid === pid);
      if (!q || !g || !q.alive || !g.alive) continue;
      if (q.place && g.place) { b.place_n++; if (q.place === g.place) b.place_same++; }
      b.yaw_diff.push(Math.abs(wrap180(q.yaw - g.yaw)));
      // labels at 2 Hz for windows that end inside the window
      if (i % 4 === 0 && t + 2 <= tEnd + 1e-6) {
        const lb = labelAt(sf, i, pid, plantsSim, defusesSim), lg = labelAt(rf, gi, pid, plantsRec, defusesRec);
        if (lb && lg) b.labels.push([lb, lg]);
      }
    }
    b.alive_end = p.alive || (w.events.find((e) => e.type === 'kill' && e.pid === pid && !e.rec) || { t: Infinity }).t > tEnd + 1e-6;
    b.ghost_alive_end = rec.deathT.get(pid) > tEnd + 1e-6;
    b.dmg = damageSums(w.events, pid, t0, tEnd, simTeam);
    b.ghost_dmg = damageSums(rec.events, pid, t0, tEnd, recTeam);
    out.bots.push(b);
  }
  return out;
}

// Baselines with real pros of another round, from the same start moment, compared with this round's real players.
// Without `pairs` ('another pro'): the same side's players of the other round, paired with this round's players by nearest
// position at the start (greedy, one to one). With `pairs` ([[pid, other pid], ...], 'nearest-spot pro'): those pairs.
export function otherProMetrics({ rec, rf, other, orf, t0, t0o, tEnd, side, pids, pairs: given }) {
  const plantsA = rec.events.filter((e) => e.type === 'plant'), defA = rec.events.filter((e) => e.type === 'defuse');
  const plantsB = other.events.filter((e) => e.type === 'plant'), defB = other.events.filter((e) => e.type === 'defuse');
  const gi0 = frameAt(rf, t0), oi0 = frameAt(orf, t0o);
  if (gi0 < 0 || oi0 < 0) return null;
  const mine = rf[gi0].pl.filter((p) => p.team === side && p.alive && (!pids || pids.includes(p.pid)));
  const theirs = orf[oi0].pl.filter((p) => p.team === side && p.alive);
  const pairs = given ? given.filter(([a, b]) => mine.some((p) => p.pid === a) && theirs.some((p) => p.pid === b)) : [];
  if (!given) {
    const used = new Set(), usedA = new Set(), cand = [];
    for (const a of mine) for (const b of theirs) cand.push([Math.hypot(a.x - b.x, a.y - b.y), a.pid, b.pid]);
    cand.sort((x, y) => x[0] - y[0]);
    for (const [, a, b] of cand) { if (usedA.has(a) || used.has(b)) continue; usedA.add(a); used.add(b); pairs.push([a, b]); }
  }
  const out = { bots: [] };
  for (const [pid, opid] of pairs) {
    const b = { pid, other: opid, dist: {}, place_same: 0, place_n: 0, yaw_diff: [], labels: [], alive_end: null, ghost_alive_end: null };
    for (const h of DIST_AT) {
      if (t0 + h > tEnd + 1e-6) continue;
      const gi = frameAt(rf, t0 + h), oi = frameAt(orf, t0o + h);
      if (gi < 0 || oi < 0) continue;
      const g = rf[gi].pl.find((z) => z.pid === pid), o = orf[oi].pl.find((z) => z.pid === opid);
      b.dist[h] = Math.round(Math.hypot(g.x - o.x, g.y - o.y));
    }
    for (let k = 0; t0 + k / FRAME_HZ <= tEnd + 1e-6; k++) {
      const gi = gi0 + k, oi = oi0 + k;
      if (gi >= rf.length || oi >= orf.length) break;
      const g = rf[gi].pl.find((z) => z.pid === pid), o = orf[oi].pl.find((z) => z.pid === opid);
      if (!g.alive || !o.alive) continue;
      if (g.place && o.place) { b.place_n++; if (g.place === o.place) b.place_same++; }
      b.yaw_diff.push(Math.abs(wrap180(g.yaw - o.yaw)));
      if (k % 4 === 0 && t0 + k / FRAME_HZ + 2 <= tEnd + 1e-6) {
        const lo = labelAt(orf, oi, opid, plantsB, defB), lg = labelAt(rf, gi, pid, plantsA, defA);
        if (lo && lg) b.labels.push([lo, lg]);
      }
    }
    b.alive_end = other.deathT.get(opid) > t0o + (tEnd - t0) + 1e-6;
    b.ghost_alive_end = rec.deathT.get(pid) > tEnd + 1e-6;
    out.bots.push(b);
  }
  return out;
}

// Full round from the round start (drop-out rule): outcome, kills between the sides, where bots died vs where the real
// players they replaced died.
export function roundMetrics({ rec, pvb }) {
  const r = pvb.result();
  const w = pvb.world, side = pvb.botSide;
  const place = (x, y, z) => { const q = w.ctx.nav.nearest(x, y, z, 300); return q && w.ctx.nav.areas[q.ai] ? w.ctx.nav.areas[q.ai].place : ''; };
  const botDeaths = w.events.filter((e) => e.type === 'kill' && !e.rec && w.byPid.get(e.pid).team === side)
    .map((e) => ({ pid: e.pid, t: e.t, place: place(e.x, e.y, e.z), by: e.attacker != null ? w.byPid.get(e.attacker).team : null }));
  const realDeaths = rec.events.filter((e) => e.type === 'kill' && rec.tracks.get(e.pid) && rec.tracks.get(e.pid).team === side && e.t <= rec.roundEndT + 1e-6)
    .map((e) => ({ pid: e.pid, t: e.t, place: e.x != null ? place(e.x, e.y, e.z) : '' }));
  const realWinner = rec.winner;
  return { ...r, bot_deaths: botDeaths, real_deaths: realDeaths, real_side_won: realWinner === side,
    bot_dmg: w.events.filter((e) => e.type === 'hurt' && !e.rec && e.attacker != null && w.byPid.get(e.attacker).team === side && w.byPid.get(e.pid).team !== side).reduce((s, e) => s + (e.dmg || 0), 0),
    pro_dmg: w.events.filter((e) => e.type === 'hurt' && !e.rec && e.attacker != null && w.byPid.get(e.attacker).team !== side && w.byPid.get(e.pid).team === side).reduce((s, e) => s + (e.dmg || 0), 0) };
}

// Live per-bot readout for the UI: distance to the ghost now and labels over the last 2 s (bot and ghost).
export function liveBotInfo({ rec, rf, pvb, pid }) {
  const w = pvb.world, sf = pvb.frames;
  const p = w.byPid.get(pid);
  const g = pvb.ghost(pid, w.t);
  const out = { pid, alive: p.alive, ghost_alive: g ? g.alive : false, dist: g ? Math.round(Math.hypot(p.x - g.x, p.y - g.y)) : null,
    place: w.ctx.nav.areas[p.ai] ? w.ctx.nav.areas[p.ai].place : '', ghost_place: g ? g.place : '', bot_label: null, ghost_label: null,
    kills: p.stats.kills, deaths: p.alive ? 0 : 1 };
  const i = sf.length - 1 - H;
  if (i >= 0 && sf[i].t >= pvb.t0 - 1e-6) {
    out.bot_label = labelAt(sf, i, pid, w.events.filter((e) => e.type === 'plant'), w.events.filter((e) => e.type === 'defuse'));
    const gi = frameAt(rf, sf[i].t);
    if (gi >= 0) out.ghost_label = labelAt(rf, gi, pid, rec.events.filter((e) => e.type === 'plant'), rec.events.filter((e) => e.type === 'defuse'));
    out.label_t = sf[i].t;
  }
  return out;
}
