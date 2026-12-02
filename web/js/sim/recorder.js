// Round recorder and multi-round aggregator for the scorecard (docs/SIM.md "Runner output").
// The definitions mirror the pro measurements (docs/STATS.md, docs/BRAIN.md) so the numbers are comparable:
// positions every 0.5 s on the 64x64 heatmap grid by phase, kills/deaths, reaction = appearance (>= 0.5 s
// unseen) -> first shot at that enemy within 1.5 s (pre-fires excluded), time to aim (< 5 deg yaw error),
// trigger pulls (gap > 1.5 cycle times breaks a pull; tap 1 / burst 2-4 / spray 5+), counter-strafe (speed at
// the shot < 34% of max), hit rate per shot, first arrival per place, declared intents (8 Hz) and intents
// labelled with the pro label rules of docs/BRAIN.md applied to the simulated trajectories (2 Hz).
//
//   const rec = attachRecorder(world)          // before the first step
//   ... run the round ...
//   const r = rec.finish()                     // compact round record
//   const agg = new Aggregator(ctx); agg.add(r); agg.summary()

import { R2D, wrap180, aimPoint } from './geom.js';
import { smokeBlocked } from '../brain/knowledge.js';

const DIST_BINS = [0, 500, 1000, 1500, 2000, 3000];
const binOf = (d) => { for (let i = 0; i + 1 < DIST_BINS.length; i++) if (d < DIST_BINS[i + 1]) return i; return DIST_BINS.length - 2; };
const LABEL_EVERY = 8;       // 8 Hz frames for the intent labels
const LABEL_SAMPLE = 4;      // label every 4th frame (2 Hz)
const H = 16;                // 2 s window at 8 Hz

export function attachRecorder(world, opts = {}) {
  const w = world;
  const S = w.ctx.spots;
  const rec = {
    pos: { T: new Map(), CT: new Map() },          // key `${phase}` -> Map(cell -> count)
    kills: [], shots: [], pulls: [], reactions: [], aims: [], aimShots: [], hurts: [], firstArrival: { T: {}, CT: {} },
    declared: {}, frames: [], firstDamage: new Map(), duels: [],
  };
  const lastFire = new Map();        // shooter pid -> { t, cycle, run }
  const pendingApp = [];             // { o, e, t, aimed, done }
  const phase = () => (w.bomb.state === 'planted' || w.bomb.state === 'defused' || w.bomb.state === 'exploded') && w.bomb.planted_t != null && w.t >= w.bomb.planted_t ? 'post'
    : w.t < 20 ? '0_20' : w.t < 45 ? '20_45' : w.t < 75 ? '45_75' : '75_plus';
  const bump = (m, k, c) => { let g = m.get(k); if (!g) { g = new Map(); m.set(k, g); } g.set(c, (g.get(c) || 0) + 1); };

  const closePull = (pid) => {
    const r = lastFire.get(pid);
    if (r && r.run.n > 0) rec.pulls.push({ cat: r.run.cat, n: r.run.n, dist: r.run.dist });
    lastFire.delete(pid);
  };

  const stuck = new Map();            // pid -> ticks pressing a direction without moving
  rec.stuck = { episodes: 0, seconds: 0, where: [] };
  const hook = (wd) => {
    const t = wd.t;
    // movement robustness: alive, wish input held, speed < 20 u/s for more than 3 s counts as stuck
    for (const p of wd.players) {
      if (!p.alive) { stuck.delete(p.pid); continue; }
      const o = wd.bodies.get(p.pid)?.out;
      const pressing = o && (o.wx || o.wy) && !p.planting && !p.defusing;
      if (pressing && Math.hypot(p.vx, p.vy) < 20) {
        const n = (stuck.get(p.pid) || 0) + 1;
        stuck.set(p.pid, n);
        if (n === 192) { rec.stuck.episodes++; rec.stuck.where.push([Math.round(p.x), Math.round(p.y), Math.round(t)]); }
        if (n > 192) rec.stuck.seconds += 1 / 64;
      } else stuck.delete(p.pid);
    }
    // positions every 0.5 s
    if (wd.tick % 32 === 0) {
      const ph = phase();
      for (const p of wd.players) if (p.alive) { const c = S.cellOf(p.x, p.y); if (c >= 0) bump(rec.pos[p.team], ph, c); }
    }
    // first arrival per place
    if (wd.tick % 8 === 0) {
      for (const p of wd.players) {
        if (!p.alive) continue;
        const pl = wd.nav.areas[p.ai].place;
        if (pl && rec.firstArrival[p.team][pl] == null) rec.firstArrival[p.team][pl] = Math.round(t * 100) / 100;
      }
    }
    // time to aim for pending appearances
    for (const a of pendingApp) {
      if (a.done) continue;
      const o = wd.byPid.get(a.o), e = wd.byPid.get(a.e);
      if (!o.alive || !e.alive || t - a.t > 1.5) { a.done = true; continue; }
      if (a.tAim == null) {
        const [x, y] = aimPoint(e);
        const err = Math.abs(wrap180(Math.atan2(y - o.y, x - o.x) * R2D - o.yaw));
        if (err < 5) a.tAim = t - a.t;
      }
    }
    // declared intents (8 Hz) and frames for labels
    if (wd.tick % LABEL_EVERY === 0) {
      for (const b of wd.brainList) {
        for (const pid of b.pids) {
          const p = wd.byPid.get(pid);
          if (!p.alive) continue;
          const d = b.debug(pid);
          if (d && d.intent) rec.declared[d.intent] = (rec.declared[d.intent] || 0) + 1;
        }
      }
      if (opts.labels !== false) {
        const fr = { t, pl: [] };
        const T = wd.players.filter((p) => p.alive && p.team === 'T'), C = wd.players.filter((p) => p.alive && p.team === 'CT');
        const frameIdx = rec.frames.length;
        // line of sight to any living enemy (true positions, FOV ignored, smoke-aware) only on frames that can
        // be the start or the inside of a labelled window
        const needLos = true;
        const los = new Map();
        if (needLos) {
          for (const a of T) for (const c of C) {
            const v = wd.los(a.x, a.y, a.z + 64, c.x, c.y, c.z + 64, true);
            if (v) { los.set(a.pid, true); los.set(c.pid, true); }
          }
        }
        for (const p of wd.players) {
          fr.pl.push({ pid: p.pid, team: p.team, alive: p.alive, x: Math.round(p.x), y: Math.round(p.y), los: !!los.get(p.pid),
            planting: !!p.planting, defusing: !!p.defusing });
        }
        fr.bomb = wd.bomb.state === 'planted' ? [wd.bomb.x, wd.bomb.y] : null;
        rec.frames.push(fr);
        void frameIdx;
      }
    }
  };
  hook.onAppear = (wd, o, e) => {
    const op = wd.byPid.get(o), ep = wd.byPid.get(e);
    const [x, y] = aimPoint(ep);
    const err = Math.abs(wrap180(Math.atan2(y - op.y, x - op.x) * R2D - op.yaw));
    const lf = lastFire.get(o);
    const prefire = !!(lf && wd.t - lf.t < 0.25);
    pendingApp.push({ o, e, team: op.team, t: wd.t, aimed: err < 5, tAim: err < 5 ? 0 : null, prefire, shot: null, dist: Math.hypot(ep.x - op.x, ep.y - op.y), oMoving: wd.speed(op) > 0.34 * wd.maxSpeed(op) });
  };
  hook.onShot = (wd, s) => {
    const p = wd.byPid.get(s.shooter);
    const w0 = wd.cb.weapon(p.weapon_id);
    const cat = w0 ? w0.category : 'other';
    const cyc = w0 ? w0.cycle_time : 0.1;
    // trigger pulls
    const lf = lastFire.get(s.shooter);
    if (lf && (wd.t - lf.t > 1.5 * lf.cycle + 1e-6 || lf.run.cat !== cat)) closePull(s.shooter);
    let r = lastFire.get(s.shooter);
    if (!r) { r = { t: wd.t, cycle: cyc, run: { cat, n: 0, dist: null } }; lastFire.set(s.shooter, r); }
    r.t = wd.t; r.cycle = cyc; r.run.n++;
    if (r.run.dist == null && s.target != null && s.dist != null) r.run.dist = s.dist;
    // per-shot record (only shots at a target)
    if (s.target != null && s.dist != null) {
      const maxSp = wd.maxSpeed(p);
      // hit table population as combat.json: the target within a 10 deg cone of the crosshair (to his feet + 48)
      rec.shots.push([cat, s.cone == null || s.cone <= 10 ? binOf(s.dist) : -1, s.moving ? 1 : 0, s.hit ? 1 : 0, s.speed < 0.34 * maxSp ? 1 : 0]);
      // reaction: first shot at an enemy after his appearance
      let first = 0, aimed = 0;
      for (const a of pendingApp) {
        if (a.o === s.shooter && a.e === s.target && a.shot == null && !a.prefire && wd.t - a.t <= 1.5) { a.shot = wd.t - a.t; first = 1; aimed = a.aimed ? 1 : 0; }
      }
      // crosshair at the shot (the pro definitions of aim.json shots / aim_point): error to the head centre (deg),
      // crosshair height above the target's feet, whether the bullet hit an enemy and which hitgroup
      if (s.errHead != null) rec.aimShots.push([cat, Math.round(s.errHead * 1000) / 1000, first, aimed, Math.round(s.aimH * 10) / 10, s.tduck, s.hit ? 1 : 0, s.hit ? s.hitgroup : null, Math.round(s.dist), Math.round(s.errH * 1000) / 1000, s.shotIndex || 1, s.cone != null && s.cone <= 10 ? 1 : 0]);
    } else rec.shots.push([cat, -1, 0, 0, wd.speed(p) < 0.34 * wd.maxSpeed(p) ? 1 : 0]);
  };
  w.hooks.push(hook);
  const off = w.on((ev) => {
    if (ev.type === 'hurt' && ev.attacker != null && ev.hitgroup && ev.hitgroup !== 'generic') {
      const a = w.byPid.get(ev.attacker), v = w.byPid.get(ev.pid);
      const wd = w.cb.weapon(ev.weapon);
      if (a && v && a.team !== v.team && wd) rec.hurts.push([wd.category, ev.hitgroup]);
    }
    if (ev.type === 'kill' && ev.attacker != null) {
      // time to kill: first shot of the engagement -> the kill, within the 1.5 s appearance window (aim.json ttk)
      for (const a of pendingApp) if (a.o === ev.attacker && a.e === ev.pid && a.shot != null && a.ttk == null && w.t - a.t <= 1.5 + 1e-9) a.ttk = w.t - a.t - a.shot;
    }
    if (ev.type === 'hurt' && ev.attacker != null) {
      const a = w.byPid.get(ev.attacker), v = w.byPid.get(ev.pid);
      if (a && v && a.team !== v.team) {
        const key = Math.min(a.pid, v.pid) * 64 + Math.max(a.pid, v.pid);
        if (!rec.firstDamage.has(key)) {
          rec.firstDamage.set(key, { t: w.t, a: a.pid, v: v.pid, aMoving: w.speed(a) > 0.34 * w.maxSpeed(a), vMoving: w.speed(v) > 0.34 * w.maxSpeed(v),
            aHp: a.hp, vHp: v.hp + ev.dmg, dist: Math.hypot(a.x - v.x, a.y - v.y) });
        }
      }
    }
    if (ev.type === 'kill') {
      const v = w.byPid.get(ev.pid), a = ev.attacker != null ? w.byPid.get(ev.attacker) : null;
      rec.kills.push({ t: ev.t, vteam: v.team, vx: Math.round(v.x), vy: Math.round(v.y), ax: a ? Math.round(a.x) : null, ay: a ? Math.round(a.y) : null,
        ateam: a ? a.team : null, weapon: ev.weapon, hs: ev.hs, dist: a ? Math.round(Math.hypot(a.x - v.x, a.y - v.y)) : null, a: a ? a.pid : null, v: v.pid });
      if (a && a.team !== v.team) {
        const key = Math.min(a.pid, v.pid) * 64 + Math.max(a.pid, v.pid);
        const fd = rec.firstDamage.get(key);
        if (fd && !fd.resolved && w.t - fd.t <= 4) {
          fd.resolved = true;
          rec.duels.push({ winnerFirst: fd.a === a.pid, aMoving: fd.aMoving, vMoving: fd.vMoving, winner: a.pid, first: fd.a, dist: fd.dist, firstTeam: w.byPid.get(fd.a).team, winnerTeam: a.team });
        }
      }
    }
  });

  return {
    rec,
    finish() {
      off();
      for (const pid of [...lastFire.keys()]) closePull(pid);
      const plant = w.events.find((e) => e.type === 'plant');
      const out = {
        seed: w.seed, winner: w.winner, reason: w.reason, duration: Math.round(((w.endT ?? w.t) - w.t0) * 1000) / 1000,
        plant_site: plant ? plant.site : null, plant_t: plant ? plant.t : null,
        kills: rec.kills, shots: rec.shots, pulls: rec.pulls,
        reactions: pendingApp.map((a) => ({ team: a.team, aimed: a.aimed, prefire: a.prefire, shot: a.shot, tAim: a.tAim, dist: Math.round(a.dist), moving: a.oMoving, ttk: a.ttk ?? null })),
        aimShots: rec.aimShots, hurts: rec.hurts,
        pos: { T: mapToObj(rec.pos.T), CT: mapToObj(rec.pos.CT) },
        firstArrival: rec.firstArrival, declared: rec.declared, duels: rec.duels, stuck: rec.stuck,
        labels: opts.labels !== false ? labelIntents(rec.frames, w.events) : null,
        util: utilityRecord(w),
      };
      return out;
    },
  };
}

// grenades of one round: thrown per side and kind (detonations, like utility.json), flash victims, grenade damage
function utilityRecord(w) {
  const team = (pid) => (w.byPid.get(pid) || {}).team;
  const thrown = { T: { smoke: 0, flash: 0, he: 0, molotov: 0 }, CT: { smoke: 0, flash: 0, he: 0, molotov: 0 } };
  const kind = { smoke: 'smoke', flash: 'flash', he: 'he', molotov: 'molotov' };
  for (const e of w.events) if (kind[e.type] && team(e.pid)) thrown[team(e.pid)][kind[e.type]]++;
  const L = w.nades ? w.nades.log : { blinds: [], damage: [] };
  const blinds = L.blinds.map((b) => [b.team, b.vteam === b.team ? (b.victim === b.thrower ? 2 : 1) : 0, Math.round(b.dur * 100) / 100]);
  const dmg = { he: { T: 0, CT: 0 }, fire: { T: 0, CT: 0 } };
  for (const d of L.damage) if (d.vteam !== d.team) dmg[d.kind][d.team] += d.dmg;
  return { thrown, blinds, dmg };
}

function mapToObj(m) { const o = {}; for (const [k, g] of m) o[k] = [...g.entries()]; return o; }

// Pro intent label rules (docs/BRAIN.md "Labels") on 8 Hz frames; every LABEL_SAMPLE-th frame is labelled.
export function labelIntents(frames, events) {
  const counts = { hold: 0, peek: 0, push: 0, fall_back: 0, rotate: 0, plant: 0, defuse: 0 };
  const plants = events.filter((e) => e.type === 'plant'), defuses = events.filter((e) => e.type === 'defuse');
  const n = frames.length;
  for (let i = 0; i + 1 < n; i += LABEL_SAMPLE) {
    const f0 = frames[i];
    const j = Math.min(n - 1, i + H);
    for (const p of f0.pl) {
      if (!p.alive) continue;
      const pid = p.pid;
      // trajectory over the window, frozen at death
      const traj = [];
      let last = p;
      for (let k = i; k <= j; k++) { const q = frames[k].pl.find((z) => z.pid === pid); if (q && q.alive) last = q; traj.push(last); }
      let label = null;
      const t0 = f0.t;
      if (p.team === 'T') {
        if (plants.some((e) => e.pid === pid && e.t >= t0 && e.t <= t0 + 4)) label = 'plant';
        else {
          let k = 0; for (let m = i; m <= Math.min(n - 1, i + 8); m++) { const q = frames[m].pl.find((z) => z.pid === pid); if (q && q.planting) k++; }
          if (k >= 4) label = 'plant';
        }
      }
      if (!label && p.team === 'CT' && f0.bomb) {
        if (defuses.some((e) => e.pid === pid && e.t >= t0 && e.t <= t0 + 2)) label = 'defuse';
        else if (Math.hypot(p.x - f0.bomb[0], p.y - f0.bomb[1]) < 120) {
          let k = 0; for (let m = i; m <= Math.min(n - 1, i + 8); m++) { const q = frames[m].pl.find((z) => z.pid === pid); if (q && q.defusing) k++; }
          if (k >= 4) label = 'defuse';
        }
      }
      const end = traj[traj.length - 1];
      const net = Math.hypot(end.x - p.x, end.y - p.y);
      if (!label && !p.los) {
        let later = false, maxd = 0;
        for (let k = 1; k < traj.length; k++) { if (traj[k].los && traj[k].alive !== false) later = true; maxd = Math.max(maxd, Math.hypot(traj[k].x - p.x, traj[k].y - p.y)); }
        if (later && maxd >= 24 && net < 250) label = 'peek';
      }
      if (!label) {
        let ne = null, nd = Infinity;
        for (const e of f0.pl) { if (!e.alive || e.team === p.team) continue; const d = Math.hypot(e.x - p.x, e.y - p.y); if (d < nd) { nd = d; ne = e; } }
        if (ne && nd <= 1200) {
          const dEnd = Math.hypot(end.x - ne.x, end.y - ne.y);
          const gain = nd - dEnd;
          if (gain >= 150 && gain >= 0.5 * net) label = 'push';
          else if (-gain >= 150 && -gain >= 0.5 * net) label = 'fall_back';
        }
      }
      if (!label && net >= 320) label = 'rotate';
      if (!label) label = 'hold';
      counts[label]++;
    }
  }
  return counts;
}

// ---------------------------------------------------------------- aggregation over rounds
const PHASES = ['0_20', '20_45', '45_75', '75_plus', 'post'];
const CATS = ['pistol', 'smg', 'rifle', 'sniper'];
const q = (arr, p) => { if (!arr.length) return null; const s = arr.slice().sort((a, b) => a - b); const x = (s.length - 1) * p, i = Math.floor(x); return s[i] + (s[Math.min(s.length - 1, i + 1)] - s[i]) * (x - i); };
const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const quants = (arr, scale = 1) => (arr.length ? { p10: r3(q(arr, 0.1) * scale), p25: r3(q(arr, 0.25) * scale), p50: r3(q(arr, 0.5) * scale), p75: r3(q(arr, 0.75) * scale), p90: r3(q(arr, 0.9) * scale), n: arr.length } : { n: 0 });

export class Aggregator {
  constructor(ctx) { this.ctx = ctx; this.rounds = []; }
  add(r) { this.rounds.push(r); }

  // heatmap in the format of web/data/stats/heatmaps.json (Gaussian sigma 1 cell, divided by the max)
  _heat(counts) {
    const N = this.ctx.spots.NX;
    const raw = new Float64Array(N * N);
    let n = 0;
    for (const [c, k] of counts) { raw[c] += k; n += k; }
    const ker = [-2, -1, 0, 1, 2].map((d) => Math.exp(-(d * d) / 2));
    const tmp = new Float64Array(N * N), out = new Float64Array(N * N);
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) { let s = 0; for (let d = -2; d <= 2; d++) { const jj = j + d; if (jj >= 0 && jj < N) s += raw[i * N + jj] * ker[d + 2]; } tmp[i * N + j] = s; }
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) { let s = 0; for (let d = -2; d <= 2; d++) { const ii = i + d; if (ii >= 0 && ii < N) s += tmp[ii * N + j] * ker[d + 2]; } out[i * N + j] = s; }
    let mx = 0; for (const v of out) if (v > mx) mx = v;
    return { n, values: Array.from(out, (v) => (mx > 0 ? Math.round((v / mx) * 1e4) / 1e4 : 0)) };
  }

  summary(meta = {}) {
    const R = this.rounds, n = R.length;
    const out = { version: 1, kind: 'cs2bot-sim-summary', ...meta, rounds: n };
    // outcomes
    const reasons = {}, wins = { T: 0, CT: 0 }, sites = { A: 0, B: 0 };
    const durs = [], plantT = [];
    for (const r of R) {
      reasons[r.reason] = (reasons[r.reason] || 0) + 1;
      if (r.winner) wins[r.winner]++;
      if (r.plant_site) { sites[r.plant_site]++; plantT.push(r.plant_t); }
      durs.push(r.duration);
    }
    const nPlant = sites.A + sites.B;
    out.outcomes = {
      t_win: r3(wins.T / n), ct_win: r3(wins.CT / n), reasons: Object.fromEntries(Object.entries(reasons).map(([k, v]) => [k, r3(v / n)])),
      plant_rate: r3(nPlant / n), site_split: { A: nPlant ? r3(sites.A / nPlant) : null, B: nPlant ? r3(sites.B / nPlant) : null },
      duration: { mean: r3(durs.reduce((a, b) => a + b, 0) / n), ...quants(durs) }, plant_t: quants(plantT),
      kills_per_round: r3(R.reduce((a, r) => a + r.kills.length, 0) / n),
    };
    const dpr = { pre_plant: { T: 0, CT: 0 }, post_plant: { T: 0, CT: 0 } };
    for (const r of R) for (const k of r.kills) dpr[r.plant_t != null && k.t >= r.plant_t ? 'post_plant' : 'pre_plant'][k.vteam]++;
    for (const ph of ['pre_plant', 'post_plant']) for (const s of ['T', 'CT']) dpr[ph][s] = r3(dpr[ph][s] / n);
    out.deaths_per_round = dpr;
    out.rounds_list = R.map((r) => ({ seed: r.seed, winner: r.winner, reason: r.reason, duration: r.duration, plant_site: r.plant_site, plant_t: r.plant_t, kills: r.kills.length }));
    // heatmaps: positions by phase and side, kills / deaths
    const maps = [];
    for (const side of ['T', 'CT']) {
      for (const ph of PHASES) {
        const m = new Map();
        for (const r of R) for (const [c, k] of r.pos[side][ph] || []) m.set(c, (m.get(c) || 0) + k);
        maps.push({ key: `${side}_pos_${ph}`, group: 'Positions', label: `sim ${side} positions, ${ph.replace('_', '-')} s`, ...this._heat(m) });
      }
    }
    const S = this.ctx.spots;
    for (const side of ['T', 'CT']) {
      const kd = new Map(), dd = new Map();
      for (const r of R) for (const k of r.kills) {
        if (k.vteam === side) { const c = S.cellOf(k.vx, k.vy); if (c >= 0) dd.set(c, (dd.get(c) || 0) + 1); }
        if (k.ateam === side && k.ax != null && k.ateam !== k.vteam) { const c = S.cellOf(k.ax, k.ay); if (c >= 0) kd.set(c, (kd.get(c) || 0) + 1); }
      }
      maps.push({ key: `${side}_deaths`, group: 'Deaths', label: `sim ${side} deaths`, ...this._heat(dd) });
      maps.push({ key: `${side}_kills`, group: 'Kills', label: `sim ${side} kills`, ...this._heat(kd) });
    }
    out.heatmaps = { grid: { nx: S.NX, ny: S.NY, cell_px: S.CP }, maps };
    // movement robustness
    out.stuck = { episodes: R.reduce((a, r) => a + (r.stuck ? r.stuck.episodes : 0), 0), seconds: r3(R.reduce((a, r) => a + (r.stuck ? r.stuck.seconds : 0), 0)),
      where: R.flatMap((r, i) => (r.stuck ? r.stuck.where.map((q) => [i, ...q]) : [])).slice(0, 50), note: 'alive, direction pressed, < 20 u/s for > 3 s' };
    // raw kill list (positions for the scorecard)
    out.kills = R.flatMap((r, i) => r.kills.map((k) => [i, r3(k.t), k.vteam, k.vx, k.vy, k.ax, k.ay, k.weapon, k.hs ? 1 : 0, k.dist]));
    out.kills_columns = ['round', 't', 'victim_team', 'vx', 'vy', 'ax', 'ay', 'weapon', 'hs', 'dist'];
    // engagement distances
    const kdist = R.flatMap((r) => r.kills.filter((k) => k.dist != null && k.ateam !== k.vteam).map((k) => k.dist));
    const ddist = R.flatMap((r) => r.duels.map((d) => d.dist));
    const hist = (arr) => { const c = new Array(DIST_BINS.length - 1).fill(0); for (const d of arr) c[binOf(d)]++; return c; };
    out.engagement_dist = { bins: DIST_BINS, kills: { ...quants(kdist), hist: hist(kdist) }, first_damage: { ...quants(ddist), hist: hist(ddist) } };
    // reactions
    const re = R.flatMap((r) => r.reactions);
    const fired = re.filter((a) => !a.prefire && a.shot != null);
    const notPre = re.filter((a) => !a.prefire);
    const flick = re.filter((a) => !a.aimed && a.tAim != null && a.tAim > 0);
    out.reaction_ms = {
      ...quants(fired.map((a) => a.shot), 1000),
      given_aimed: quants(fired.filter((a) => a.aimed).map((a) => a.shot), 1000),
      given_flick: quants(fired.filter((a) => !a.aimed).map((a) => a.shot), 1000),
      n_appearances: re.length, share_prefired: r3(re.filter((a) => a.prefire).length / Math.max(1, re.length)),
      share_fired_within_1_5s_given_not_prefired: r3(fired.length / Math.max(1, notPre.length)),
      samples: fired.slice(0, 500).map((a) => Math.round(a.shot * 1000)),
    };
    out.time_to_aim_ms = {
      share_already_aimed_at_appearance: r3(re.filter((a) => a.aimed).length / Math.max(1, re.length)),
      quantiles_when_not_already_aimed: quants(flick.map((a) => a.tAim), 1000),
      share_not_aimed_within_1_5s: r3(re.filter((a) => !a.aimed && a.tAim == null).length / Math.max(1, re.filter((a) => !a.aimed).length)),
    };
    // aim: crosshair error and aim height at the shots, hitgroups of bullet hurts, time to kill (aim.json definitions)
    const as = R.flatMap((r) => r.aimShots || []);
    if (as.length) {
      const fs = as.filter((x) => x[2] === 1);
      // aim height only where the crosshair is horizontally on the body (|h| < 16 u at the target), as aim.json
      const onBody = (x) => x[9] != null && Math.abs(x[9]) * x[8] / 57.3 < 16;
      const hgs = R.flatMap((r) => r.hurts || []);
      const hurtShares = {};
      for (const c of CATS) {
        const z = hgs.filter((h) => h[0] === c);
        if (z.length < 20) continue;
        const cnt = {};
        for (const h of z) cnt[h[1]] = (cnt[h[1]] || 0) + 1;
        hurtShares[c] = { n: z.length, ...Object.fromEntries(Object.entries(cnt).map(([k, v]) => [k, r3(v / z.length)])) };
      }
      const ttk = re.filter((a) => a.ttk != null).map((a) => a.ttk);
      out.aim = {
        head_error_deg_first_shot: quants(fs.map((x) => x[1])),
        head_error_deg_first_shot_given_aimed: quants(fs.filter((x) => x[3] === 1).map((x) => x[1])),
        head_error_deg_first_shot_given_flick: quants(fs.filter((x) => x[3] === 0).map((x) => x[1])),
        head_error_deg_later_shots: quants(as.filter((x) => x[2] === 0).map((x) => x[1])),
        head_error_deg_first_shot_hits: quants(fs.filter((x) => x[6] === 1).map((x) => x[1])),
        aim_height_first_shot_standing_target: quants(fs.filter((x) => !x[5] && onBody(x)).map((x) => x[4])),
        aim_height_first_shot_crouched_target: quants(fs.filter((x) => x[5] && onBody(x)).map((x) => x[4])),
        head_error_deg_first_shot_by_distance: [[0, 500], [500, 1000], [1000, 1500], [1500, 2000], [2000, 3000]].map(([lo, hi]) => {
          const z = fs.filter((x) => x[8] >= lo && x[8] < hi);
          return { lo, hi, ...quants(z.map((x) => x[1])), hit_rate: z.length ? r3(z.filter((x) => x[6] === 1).length / z.length) : null };
        }),
        // rifle hit rate by shot index within the trigger pull, shots with the target in the 10 deg cone (the pro
        // value is the 'actual' of aim.json ballistics.calibration.by_shot_index)
        rifle_hit_rate_by_shot_index: [[1, 1], [2, 2], [3, 4], [5, 7], [8, 12], [13, 99]].map(([lo, hi]) => {
          const z = as.filter((x) => x[0] === 'rifle' && x[11] === 1 && x[10] >= lo && x[10] <= hi);
          return { shots: `${lo}-${hi}`, n: z.length, hit_rate: z.length ? r3(z.filter((x) => x[6] === 1).length / z.length) : null };
        }),
        hurt_hitgroups: hurtShares,
        ttk_s: quants(ttk),
        n_shots: as.length, n_first: fs.length,
      };
    }
    // shots: hit rate by category / moving / bin, counter-strafe
    const shots = R.flatMap((r) => r.shots);
    out.hit_prob = {};
    out.counter_strafe = { by_category: {} };
    for (const c of CATS) {
      const sc = shots.filter((s) => s[0] === c && s[1] >= 0);
      if (!sc.length) continue;
      const tab = (mv) => DIST_BINS.slice(0, -1).map((_, b) => { const z = sc.filter((s) => s[1] === b && s[2] === mv); return z.length >= 20 ? r3(z.filter((s) => s[3]).length / z.length) : null; });
      const nTab = (mv) => DIST_BINS.slice(0, -1).map((_, b) => sc.filter((s) => s[1] === b && s[2] === mv).length);
      out.hit_prob[c] = { bins: DIST_BINS, standing: tab(0), moving: tab(1), n_standing: nTab(0), n_moving: nTab(1), overall: r3(sc.filter((s) => s[3]).length / sc.length) };
      const all = shots.filter((s) => s[0] === c);
      out.counter_strafe.by_category[c] = { n: all.length, share_under_34pct_max_speed: r3(all.filter((s) => s[4]).length / all.length) };
    }
    const gun = shots.filter((s) => s[0] === 'rifle' || s[0] === 'pistol');
    out.counter_strafe.share_under_34pct_max_speed = r3(gun.filter((s) => s[4]).length / Math.max(1, gun.length));
    // shots per kill
    const nKills = R.reduce((a, r) => a + r.kills.filter((k) => k.ateam && k.ateam !== k.vteam).length, 0);
    out.shots_per_kill = r3(shots.length / Math.max(1, nKills));
    out.hs_rate = {};
    for (const c of CATS) {
      const ids = Object.entries(this.ctx.weapons).filter(([, w]) => w.category === c).map(([id]) => Number(id));
      const ks = R.flatMap((r) => r.kills.filter((k) => ids.includes(k.weapon) && k.ateam !== k.vteam));
      if (ks.length) out.hs_rate[c] = { rate: r3(ks.filter((k) => k.hs).length / ks.length), kills: ks.length };
    }
    // trigger discipline
    const pulls = R.flatMap((r) => r.pulls);
    out.burst = {};
    for (const c of CATS) {
      const pc = pulls.filter((p) => p.cat === c);
      if (!pc.length) continue;
      const cls = (p) => (p.n === 1 ? 'tap' : p.n <= 4 ? 'burst' : 'spray');
      const binned = DIST_BINS.slice(0, -1).map((_, b) => pc.filter((p) => p.dist != null && binOf(p.dist) === b));
      const share = (arr, k) => (arr.length >= 20 ? r3(arr.filter((p) => cls(p) === k).length / arr.length) : null);
      out.burst[c] = {
        bins: DIST_BINS, tap: binned.map((a) => share(a, 'tap')), burst: binned.map((a) => share(a, 'burst')), spray: binned.map((a) => share(a, 'spray')), n: binned.map((a) => a.length),
        overall: { n_runs: pc.length, tap: r3(pc.filter((p) => cls(p) === 'tap').length / pc.length), burst: r3(pc.filter((p) => cls(p) === 'burst').length / pc.length),
          spray: r3(pc.filter((p) => cls(p) === 'spray').length / pc.length), mean_shots_per_run: r3(pc.reduce((a, p) => a + p.n, 0) / pc.length) },
      };
    }
    // duels: first damage -> kill within 4 s, motion of the two at the first damage
    const duels = R.flatMap((r) => r.duels);
    const mot = { me_still__opp_moving: [0, 0], me_moving__opp_still: [0, 0], me_still__opp_still: [0, 0], me_moving__opp_moving: [0, 0] };
    for (const d of duels) {
      const aWon = d.winner === d.first;
      const pairs = [[d.aMoving, d.vMoving, aWon], [d.vMoving, d.aMoving, !aWon]];
      for (const [m1, m2, won] of pairs) { const k = `me_${m1 ? 'moving' : 'still'}__opp_${m2 ? 'moving' : 'still'}`; mot[k][0] += won ? 1 : 0; mot[k][1]++; }
    }
    out.duels = { n_engagements: duels.length, p_win_if_dealt_first_damage: r3(duels.filter((d) => d.winner === d.first).length / Math.max(1, duels.length)),
      by_motion: Object.fromEntries(Object.entries(mot).map(([k, [wn, nn]]) => [k, { p_win: nn ? r3(wn / nn) : null, n: nn }])) };
    // first arrival per place
    out.times = {};
    for (const side of ['T', 'CT']) {
      const places = new Set(R.flatMap((r) => Object.keys(r.firstArrival[side])));
      out.times[side] = {};
      for (const pl of [...places].sort()) {
        const ts = R.map((r) => r.firstArrival[side][pl]).filter((v) => v != null);
        out.times[side][pl] = { p25: r3(q(ts, 0.25)), p50: r3(q(ts, 0.5)), p75: r3(q(ts, 0.75)), n_rounds: ts.length, reach_share: r3(ts.length / n) };
      }
    }
    // intents
    const sumObj = (arr) => { const o = {}; for (const a of arr) for (const k in a || {}) o[k] = (o[k] || 0) + a[k]; return o; };
    const norm = (o) => { const s = Object.values(o).reduce((a, b) => a + b, 0); return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, r3(v / Math.max(1, s))])); };
    const dec = sumObj(R.map((r) => r.declared));
    const lab = sumObj(R.map((r) => r.labels));
    out.intents = { declared: norm(dec), declared_n: Object.values(dec).reduce((a, b) => a + b, 0), labelled: norm(lab), labelled_n: Object.values(lab).reduce((a, b) => a + b, 0) };
    // grenades (same definitions as utility.json)
    const U = R.filter((r) => r.util).map((r) => r.util);
    if (U.length) {
      const per = { T: {}, CT: {} };
      for (const s of ['T', 'CT']) for (const k of ['smoke', 'flash', 'he', 'molotov']) per[s][k] = r3(U.reduce((a, u) => a + u.thrown[s][k], 0) / U.length);
      const bl = U.flatMap((u) => u.blinds);
      const nFl = (s) => U.reduce((a, u) => a + u.thrown[s].flash, 0);
      out.utility = {
        per_round: per,
        enemies_blinded_per_flash: { T: r3(bl.filter((b) => b[0] === 'T' && b[1] === 0).length / Math.max(1, nFl('T'))), CT: r3(bl.filter((b) => b[0] === 'CT' && b[1] === 0).length / Math.max(1, nFl('CT'))) },
        teammates_blinded_per_flash: { T: r3(bl.filter((b) => b[0] === 'T' && b[1] === 1).length / Math.max(1, nFl('T'))), CT: r3(bl.filter((b) => b[0] === 'CT' && b[1] === 1).length / Math.max(1, nFl('CT'))) },
        enemy_blind_s: quants(bl.filter((b) => b[1] === 0).map((b) => b[2])),
        team_blind_s: quants(bl.filter((b) => b[1] === 1).map((b) => b[2])),
        he_enemy_damage_per_round: { T: r3(U.reduce((a, u) => a + u.dmg.he.T, 0) / U.length), CT: r3(U.reduce((a, u) => a + u.dmg.he.CT, 0) / U.length) },
        fire_enemy_damage_per_round: { T: r3(U.reduce((a, u) => a + u.dmg.fire.T, 0) / U.length), CT: r3(U.reduce((a, u) => a + u.dmg.fire.CT, 0) / U.length) },
      };
    }
    return out;
  }
}

// pro grenade numbers (utility.json) in the layout of the summary's `utility` block
export function utilityReference(U, g = 'full_buy') {
  const per = { T: {}, CT: {} };
  for (const s of ['T', 'CT']) for (const k of ['smoke', 'flash', 'he', 'molotov']) per[s][k] = U.usage[g][s][k].per_round;
  return {
    group: g, per_round: per,
    enemies_blinded_per_flash: U.flash.enemies_blinded_per_flash, teammates_blinded_per_flash: U.flash.teammates_blinded_per_flash,
    enemy_blind_s: { p50: { T: U.flash.enemy_blind_s.T.p50, CT: U.flash.enemy_blind_s.CT.p50 } }, team_blind_s: U.flash.team_blind_s,
    he_enemy_damage_per_round: U.he.enemy_damage_per_round[g], fire_enemy_damage_per_round: U.molotov.enemy_damage_per_round[g],
  };
}

// Pro reference numbers printed next to the simulated ones (docs/SIM.md "Runner output"). Round outcomes come
// from data/sim/pro_reference.json (tools/sim_pro_reference.py; group 'full_buy', 'other' or 'all'); body and
// combat numbers from combat.json; intent label frequencies from docs/BRAIN.md.
// Pro aim numbers (aim.json, cs2bot/stats/build_aim.py) with the same definitions as the summary's `aim` block.
export function aimReference(aim) {
  if (!aim || !aim.shots) return null;
  const sh = aim.shots, cal = aim.ballistics && aim.ballistics.calibration;
  return {
    source: 'aim.json (40 annotated matches; every first shot of an appearance window, all rounds)',
    head_error_deg_first_shot: sh.head_error_deg_first_shot, head_error_deg_first_shot_given_aimed: sh.head_error_deg_first_shot_given_aimed,
    head_error_deg_first_shot_given_flick: sh.head_error_deg_first_shot_given_flick, head_error_deg_later_shots: sh.head_error_deg_later_shots,
    head_error_deg_first_shot_hits: sh.head_error_deg_first_shot_hits, aim_height_first_shot_standing_target: sh.aim_height_first_shot_standing_target,
    aim_height_first_shot_crouched_target: sh.aim_height_first_shot_crouched_target,
    head_error_deg_first_shot_by_distance: sh.head_error_deg_first_shot_by_distance || null,
    rifle_hit_rate_by_shot_index: cal ? cal.by_shot_index.map((r) => ({ shots: r.shots, n: r.n, hit_rate: r.actual })) : null,
    ttk_s: aim.ttk_s || null, shots_per_kill: aim.shots_per_kill || null,
  };
}

export function proReference(combat, proRef, group = 'all', utility = null, aim = null) {
  const g = proRef && proRef.groups ? (proRef.groups[group] || proRef.groups.all) : null;
  return {
    source: 'data/sim/pro_reference.json (group ' + (g ? group : 'n/a') + '), combat.json, docs/BRAIN.md label distribution',
    group: g ? group : null,
    outcomes: g ? { rounds: g.rounds, t_win: g.t_win, reasons: g.reasons, plant_rate: g.plant_rate, site_split: g.site_split,
      duration: g.duration, plant_t: g.plant_t, note: 'live time includes tactical pauses (share > 120 s: ' + g.share_over_120s + ')' } : null,
    deaths_per_round: group === 'full_buy' ? { total: 6.69, pre_plant: { T: 3.02, CT: 2.42 }, post_plant: { T: 0.55, CT: 0.70 }, note: 'full-buy rounds, measured with the same round filter (docs/SIM.md)' } : null,
    reaction_ms: combat.reaction_ms.quantiles, reaction_given_aimed: combat.reaction_ms.quantiles_given_aimed_at_appearance,
    reaction_given_flick: combat.reaction_ms.quantiles_given_flick_needed,
    share_already_aimed: combat.time_to_aim_ms.share_already_aimed_at_appearance, time_to_aim_ms: combat.time_to_aim_ms.quantiles_when_not_already_aimed,
    share_fired_within_1_5s: combat.reaction_ms.share_fired_within_1_5s_given_not_prefired,
    hs_rate: combat.hs_rate, counter_strafe: combat.counter_strafe.share_under_34pct_max_speed,
    counter_strafe_by_category: Object.fromEntries(Object.entries(combat.counter_strafe.by_category).map(([k, v]) => [k, v.share_under_34pct_max_speed])),
    hit_prob_rifle: combat.hit_prob.rifle, burst_rifle_overall: combat.burst.rifle.overall, duels_by_motion: combat.duels.by_motion,
    times: combat.times,
    intents_labelled: { hold: 0.688, peek: 0.047, push: 0.046, fall_back: 0.033, rotate: 0.182, plant: 0.0033, defuse: 0.0012 },
    utility: utility ? utilityReference(utility, group === 'full_buy' ? 'full_buy' : 'all') : null,
    // hitgroup of bullet hurts: head share of all hurts per category (combat.json hs_detail)
    hurt_head_share: Object.fromEntries(Object.entries(combat.hs_detail || {}).filter(([, v]) => v.hitgroup_head_share_of_hurts != null).map(([k, v]) => [k, v.hitgroup_head_share_of_hurts])),
    aim: aimReference(aim),
  };
}
