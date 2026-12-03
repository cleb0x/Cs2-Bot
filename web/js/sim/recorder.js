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
import { smokeBlocked, inFrustum } from '../brain/knowledge.js';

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

  const beh = opts.behaviour === false ? null : behaviourTracker(w);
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
    if (beh) beh.tick(wd);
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
      // afterEnd: emitted once the round is over. The C4 blast is applied after _end('T', 'bomb_exploded') in the same
      // tick, as in the game where the blast damage lands 2-61 ticks after round_end; the pro deaths per round count only
      // deaths up to the round_end tick, so these are reported apart (c4_deaths_per_round)
      rec.kills.push({ t: ev.t, vteam: v.team, vx: Math.round(v.x), vy: Math.round(v.y), ax: a ? Math.round(a.x) : null, ay: a ? Math.round(a.y) : null,
        ateam: a ? a.team : null, weapon: ev.weapon, hs: ev.hs, dist: a ? Math.round(Math.hypot(a.x - v.x, a.y - v.y)) : null, a: a ? a.pid : null, v: v.pid,
        afterEnd: !!w.over });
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
        behaviour: beh ? beh.finish(w) : null,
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
// opts.every: label every k-th frame instead; opts.out: an array that also receives { pid, t, label } per label.
export function labelIntents(frames, events, opts = {}) {
  const counts = { hold: 0, peek: 0, push: 0, fall_back: 0, rotate: 0, plant: 0, defuse: 0 };
  const plants = events.filter((e) => e.type === 'plant'), defuses = events.filter((e) => e.type === 'defuse');
  const n = frames.length;
  const every = opts.every || LABEL_SAMPLE;
  for (let i = 0; i + 1 < n; i += every) {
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
      if (opts.out) opts.out.push({ pid, t: t0, label });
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
    // the deaths of the live round (freeze end to the round end), the pro definition; the kills emitted after the end
    // (the C4 blast) are counted apart in c4_deaths_per_round
    const R = this.rounds.map((r) => (r.kills.some((k) => k.afterEnd) ? { ...r, kills: r.kills.filter((k) => !k.afterEnd), killsAfterEnd: r.kills.filter((k) => k.afterEnd) } : r));
    const n = R.length;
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
    const c4 = { T: 0, CT: 0 };
    for (const r of R) for (const k of r.killsAfterEnd || []) if (k.weapon === 49 && c4[k.vteam] != null) c4[k.vteam]++;
    out.c4_deaths_per_round = { T: r3(c4.T / n), CT: r3(c4.CT / n), note: 'deaths by the C4 blast (after the round end)' };
    // [team-decisions] trades: a death whose killer is killed by a teammate of the victim within 5 s (the definition of
    // cs2bot/stats/build_comms.py pro_trades; opposite-team kills only)
    const tr = { T: [0, 0], CT: [0, 0] };
    for (const r of R) for (const k of r.kills) {
      if (k.a == null || k.ateam === k.vteam || !tr[k.vteam]) continue;
      tr[k.vteam][0]++;
      if (r.kills.some((q) => q.v === k.a && q.t > k.t && q.t - k.t <= 5 && q.ateam === k.vteam)) tr[k.vteam][1]++;
    }
    out.trades = { window_s: 5, T: { deaths: tr.T[0], traded: tr.T[1], rate: tr.T[0] ? r3(tr.T[1] / tr.T[0]) : null },
      CT: { deaths: tr.CT[0], traded: tr.CT[1], rate: tr.CT[0] ? r3(tr.CT[1] / tr.CT[0]) : null } };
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
    // time to aim: the appearances without a prefire, as combat.json (build_combat.py: m_t = not prefired)
    const flick = notPre.filter((a) => !a.aimed && a.tAim != null && a.tAim > 0);
    out.reaction_ms = {
      ...quants(fired.map((a) => a.shot), 1000),
      given_aimed: quants(fired.filter((a) => a.aimed).map((a) => a.shot), 1000),
      given_flick: quants(fired.filter((a) => !a.aimed).map((a) => a.shot), 1000),
      n_appearances: re.length, share_prefired: r3(re.filter((a) => a.prefire).length / Math.max(1, re.length)),
      share_fired_within_1_5s_given_not_prefired: r3(fired.length / Math.max(1, notPre.length)),
      samples: fired.slice(0, 500).map((a) => Math.round(a.shot * 1000)),
    };
    out.time_to_aim_ms = {
      share_already_aimed_at_appearance: r3(notPre.filter((a) => a.aimed).length / Math.max(1, notPre.length)),
      quantiles_when_not_already_aimed: quants(flick.map((a) => a.tAim), 1000),
      share_not_aimed_within_1_5s: r3(notPre.filter((a) => !a.aimed && a.tAim == null).length / Math.max(1, notPre.length)),
      n: notPre.length,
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
        // value: combat.json hit_prob_by_bullet, the same population: a visible enemy within 10 deg of the crosshair)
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
        self_blinded_per_flash: { T: r3(bl.filter((b) => b[0] === 'T' && b[1] === 2).length / Math.max(1, nFl('T'))), CT: r3(bl.filter((b) => b[0] === 'CT' && b[1] === 2).length / Math.max(1, nFl('CT'))) },
        enemy_blind_s: quants(bl.filter((b) => b[1] === 0).map((b) => b[2])),
        team_blind_s: quants(bl.filter((b) => b[1] === 1).map((b) => b[2])),
        he_enemy_damage_per_round: { T: r3(U.reduce((a, u) => a + u.dmg.he.T, 0) / U.length), CT: r3(U.reduce((a, u) => a + u.dmg.he.CT, 0) / U.length) },
        fire_enemy_damage_per_round: { T: r3(U.reduce((a, u) => a + u.dmg.fire.T, 0) / U.length), CT: r3(U.reduce((a, u) => a + u.dmg.fire.CT, 0) / U.length) },
      };
    }
    // movement, view and grenade reactions at 64 Hz (the definitions of web/data/stats/behaviour.json)
    if (R.some((r) => r.behaviour)) out.behaviour = summarizeBehaviour(R.map((r) => r.behaviour));
    return out;
  }
}

// pro grenade numbers (utility.json) in the layout of the summary's `utility` block
export function utilityReference(U, g = 'full_buy') {
  const per = { T: {}, CT: {} };
  for (const s of ['T', 'CT']) for (const k of ['smoke', 'flash', 'he', 'molotov']) per[s][k] = U.usage[g][s][k].per_round;
  // blinded per flash: player_blind exists in 6 of the 40 matches, so the rates of those matches (flash.per_flash, PR #14)
  const pf = U.flash.per_flash ? (U.flash.per_flash[g] || U.flash.per_flash.all) : U.flash;
  return {
    group: g, per_round: per,
    enemies_blinded_per_flash: pf.enemies_blinded_per_flash, teammates_blinded_per_flash: pf.teammates_blinded_per_flash,
    enemy_blind_s: { p50: { T: (pf.enemy_blind_s || U.flash.enemy_blind_s).T.p50, CT: (pf.enemy_blind_s || U.flash.enemy_blind_s).CT.p50 } },
    team_blind_s: pf.team_blind_s || U.flash.team_blind_s,
    he_enemy_damage_per_round: U.he.enemy_damage_per_round[g], fire_enemy_damage_per_round: U.molotov.enemy_damage_per_round[g],
  };
}

// Pro reference numbers printed next to the simulated ones (docs/SIM.md "Runner output"). Every block comes from the
// pro rounds of the scenario's reference group ('full_buy', 'other' or 'all'; one definition in every builder:
// cs2bot/stats/common.py full_buy_flags): round outcomes, deaths and trades from data/sim/pro_reference.json
// (tools/sim_pro_reference.py), body and combat numbers from combat.json `groups`, the grenade numbers from utility.json,
// the movement / view numbers from behaviour.json `groups`. `groups_used` says which group each block really is: aim.json
// and the intent label frequencies (docs/BRAIN.md) exist only over all rounds.
// Pro aim numbers (aim.json, cs2bot/stats/build_aim.py) with the same definitions as the summary's `aim` block.
export function aimReference(aim, combat = null) {
  if (!aim || !aim.shots) return null;
  const sh = aim.shots, cal = aim.ballistics && aim.ballistics.calibration;
  return {
    source: 'aim.json (40 annotated matches; every first shot of an appearance window, all rounds)', group: 'all',
    head_error_deg_first_shot: sh.head_error_deg_first_shot, head_error_deg_first_shot_given_aimed: sh.head_error_deg_first_shot_given_aimed,
    head_error_deg_first_shot_given_flick: sh.head_error_deg_first_shot_given_flick, head_error_deg_later_shots: sh.head_error_deg_later_shots,
    head_error_deg_first_shot_hits: sh.head_error_deg_first_shot_hits, aim_height_first_shot_standing_target: sh.aim_height_first_shot_standing_target,
    aim_height_first_shot_crouched_target: sh.aim_height_first_shot_crouched_target,
    head_error_deg_first_shot_by_distance: sh.head_error_deg_first_shot_by_distance || null,
    // the bots' population (a visible enemy within 10 deg of the crosshair, combat.json); the ballistic replay's
    // population (every shot with an enemy within 10 deg of the view, visible or not) hits half as often
    rifle_hit_rate_by_shot_index: combat && combat.hit_prob_by_bullet ? combat.hit_prob_by_bullet.rifle.map((r) => ({ shots: r.shots, n: r.n, hit_rate: r.hit }))
      : cal ? cal.by_shot_index.map((r) => ({ shots: r.shots, n: r.n, hit_rate: r.actual })) : null,
    ttk_s: aim.ttk_s || null, shots_per_kill: aim.shots_per_kill || null,
  };
}

export function proReference(combat, proRef, group = 'all', utility = null, behaviour = null, aim = null) {
  const g = proRef && proRef.groups ? (proRef.groups[group] || proRef.groups.all) : null;
  const gName = g ? (proRef.groups[group] ? group : 'all') : null;
  // combat.json: the top level is every valid round (what the simulator reads), `groups` the same blocks per group
  const cg = group !== 'all' && combat.groups && combat.groups[group] ? combat.groups[group] : combat;
  const cName = cg === combat ? 'all' : group;
  const uName = utility ? (group === 'full_buy' ? 'full_buy' : 'all') : null;
  const bName = behaviour ? (group !== 'all' && behaviour.groups && behaviour.groups[group] ? group : 'all') : null;
  return {
    source: 'data/sim/pro_reference.json (group ' + (gName || 'n/a') + '), combat.json (group ' + cName + '), docs/BRAIN.md label distribution (all rounds)',
    group: g ? group : null,
    groups_used: { outcomes: gName, deaths_per_round: gName, trades: gName, combat: cName, utility: uName, behaviour: bName, aim: aim ? 'all' : null, intents_labelled: 'all' },
    outcomes: g ? { rounds: g.rounds, t_win: g.t_win, reasons: g.reasons, plant_rate: g.plant_rate, site_split: g.site_split,
      duration: g.duration, plant_t: g.plant_t, plant_after_90s: g.plant_after_90s ?? null,
      note: 'live time, no tactical pauses: rounds without a plant end by 115 s; share > 120 s (rounds with a plant): ' + g.share_over_120s } : null,
    deaths_per_round: g && g.deaths_per_round ? { ...g.deaths_per_round, note: 'deaths from freeze end to the round_end tick (tools/sim_pro_reference.py)' } : null,
    c4_deaths_per_round: g && g.c4_deaths_per_round ? g.c4_deaths_per_round : null,
    trades: g && g.trades ? g.trades : null,
    reaction_ms: cg.reaction_ms.quantiles, reaction_given_aimed: cg.reaction_ms.quantiles_given_aimed_at_appearance,
    reaction_given_flick: cg.reaction_ms.quantiles_given_flick_needed,
    share_already_aimed: cg.time_to_aim_ms.share_already_aimed_at_appearance, time_to_aim_ms: cg.time_to_aim_ms.quantiles_when_not_already_aimed,
    share_not_aimed_within_1_5s: cg.time_to_aim_ms.share_not_aimed_within_1_5s,
    share_fired_within_1_5s: cg.reaction_ms.share_fired_within_1_5s_given_not_prefired,
    hs_rate: cg.hs_rate, counter_strafe: cg.counter_strafe.share_under_34pct_max_speed,
    counter_strafe_by_category: Object.fromEntries(Object.entries(cg.counter_strafe.by_category).map(([k, v]) => [k, v.share_under_34pct_max_speed])),
    hit_prob_rifle: cg.hit_prob.rifle, burst_rifle: cg.burst.rifle, burst_rifle_overall: cg.burst.rifle.overall, duels_by_motion: cg.duels.by_motion,
    times: cg.times,
    // docs/BRAIN.md label distribution of all 40 matches (4,212,245 player-decisions, after the loader fixes; the
    // earlier 0.688 / 0.047 / ... were the 10-match smoke subset). No full-buy version exists (groups_used: 'all').
    intents_labelled: { hold: 0.690, peek: 0.045, push: 0.045, fall_back: 0.033, rotate: 0.183, plant: 0.0034, defuse: 0.0015 },
    utility: utility ? utilityReference(utility, uName) : null,
    behaviour: behaviour ? behaviourReference(behaviour, bName) : null,
    // hitgroup of bullet hurts: head share of all hurts per category (combat.json hs_detail)
    hurt_head_share: Object.fromEntries(Object.entries(cg.hs_detail || {}).filter(([, v]) => v.hitgroup_head_share_of_hurts != null).map(([k, v]) => [k, v.hitgroup_head_share_of_hurts])),
    // aim.json exists only over all rounds (groups_used.aim = 'all'), so the bullet curve is the all-rounds block too
    aim: aimReference(aim, combat),
  };
}

// pro movement / view / grenade-reaction numbers (behaviour.json, the valid rounds of the 40 matches; `groups.full_buy`
// the full-buy rounds) in the layout of the summary's `behaviour` block (the per-sample lists are left out)
export function behaviourReference(B, group = 'all') {
  const strip = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !k.endsWith('_samples')));
  const G = group !== 'all' && B.groups && B.groups[group] ? B.groups[group] : B;
  return { source: 'data/stats/behaviour.json' + (G === B ? '' : ' (groups.' + group + ')'), group: G === B ? 'all' : group, motion: G.motion, flash: strip(G.flash),
    dodge: G.dodge ? Object.fromEntries(Object.entries(G.dodge).map(([k, v]) => [k, strip(v)])) : null };
}

// ---------------------------------------------------------------- movement, view and grenade reactions (64 Hz)
// The same definitions as cs2bot/stats/build_behaviour.py (the pro numbers in web/data/stats/behaviour.json),
// computed from the simulated trajectories. calm = alive, not blind, no enemy seen within +-1 s, no own shot within
// +-1 s, not hurt in the last 1 s. Grenade flights are reconstructed like the pro ones: a ballistic arc from the
// thrower's eye at the release to the detonation point with the real flight time (grenade gravity 320 u/s^2).
export const BEH = {
  G_NADE: 320, YAW_REV_DPS: 20, YAW_REV_GAP: 16, MOVE_REV_DEG: 135, BIG_TURN_DEG: 60, BIG_TURN_TICKS: 32, WALL_U: 150,
  REACH: { he: 250, molotov: { T: 246, CT: 210 } }, FLASH_D: 2000,
  CAUSES: ['enemy_seen', 'enemy_heard', 'hurt', 'grenade', 'teammate_death', 'own_action', 'path_corner', 'round_start', 'none'],
};
// yaw speed histogram edges (deg/s): 0, then 120 log-spaced edges 0.5 .. 3000 (numpy geomspace)
export const YAW_BINS = [0, ...Array.from({ length: 120 }, (_, i) => 0.5 * Math.pow(3000 / 0.5, i / 119))];
const wrapD = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

// ballistic arc through p0 at tau = 0 and det at tau = T: position at tau
export function arcAt(p0, det, T, tau) {
  const t = Math.max(0, Math.min(T, tau)), g = BEH.G_NADE;
  const v = [(det[0] - p0[0]) / T, (det[1] - p0[1]) / T, (det[2] - p0[2] + 0.5 * g * T * T) / T];
  return [p0[0] + v[0] * t, p0[1] + v[1] * t, p0[2] + v[2] * t - 0.5 * g * t * t];
}

function behaviourTracker(w) {
  const P = w.players, NP = P.length, idx = new Map(P.map((p, i) => [p.pid, i]));
  const A = { yaw: [], pitch: [], x: [], y: [], z: [], vx: [], vy: [], f: [] };   // per tick: Float32Array(NP) / Uint16Array(NP)
  const F = { alive: 1, blind: 2, seen: 4, fire: 8, heard: 16, hurt: 32, duck: 64, own: 128 };
  const nades = new Map();     // pending grenade object -> { kind, team, by, i0, p0, vis: Int32Array(NP) first visible tick, det, i1 }
  const done = [];
  const evs = { det: [], death: [] };   // det: [tick, x, y]; death: [tick, i, x, y, team]
  let hurtNow = new Set();
  const off = w.on((ev) => {
    if (ev.type === 'hurt' && idx.has(ev.pid)) hurtNow.add(idx.get(ev.pid));
    if ((ev.type === 'flash' || ev.type === 'he' || ev.type === 'molotov' || ev.type === 'smoke') && ev.x != null) evs.det.push([A.yaw.length, ev.x, ev.y]);
    if (ev.type === 'kill' && idx.has(ev.pid)) { const v = w.byPid.get(ev.pid); evs.death.push([A.yaw.length, idx.get(ev.pid), v.x, v.y, v.team]); }
  });
  const eyeOf = (p) => p.z + (p.ducking ? 46 : 64);
  return {
    tick(wd) {
      const i = A.yaw.length;
      const yaw = new Float32Array(NP), pit = new Float32Array(NP), x = new Float32Array(NP), y = new Float32Array(NP), z = new Float32Array(NP);
      const vx = new Float32Array(NP), vy = new Float32Array(NP), f = new Uint16Array(NP);
      for (let k = 0; k < NP; k++) {
        const p = P[k];
        yaw[k] = p.yaw; pit[k] = p.pitch; x[k] = p.x; y[k] = p.y; z[k] = p.z; vx[k] = p.vx; vy[k] = p.vy;
        let b = 0;
        if (p.alive) b |= F.alive;
        if (p.flash > 0) b |= F.blind;
        if ((wd.sees.get(p.pid) || []).size) b |= F.seen;
        if (p.firing) b |= F.fire;
        const h = wd.heard.get(p.pid);
        if (h) for (const t of h.values()) if (t === wd.t) { b |= F.heard; break; }
        if (hurtNow.has(k)) b |= F.hurt;
        if (p.ducking) b |= F.duck;
        f[k] = b;
      }
      hurtNow = new Set();
      A.yaw.push(yaw); A.pitch.push(pit); A.x.push(x); A.y.push(y); A.z.push(z); A.vx.push(vx); A.vy.push(vy); A.f.push(f);
      // grenades in flight (flash, HE, molotov): track from the release, projectile visibility per player
      const G = wd.nades;
      if (!G) return;
      const live = new Set(G.pending);
      for (const g of G.pending) {
        if (nades.has(g)) continue;
        const th = wd.byPid.get(g.by);
        const p0 = g.p0 ? g.p0.slice() : [g.rx, g.ry, g.rz + (th && th.ducking ? 46 : 64)];
        nades.set(g, { kind: g.kind, team: g.team, by: g.by, i0: i, p0, det: [g.x, g.y, g.z], T: Math.max(1 / 64, g.t_det - wd.t), vis: new Int32Array(NP).fill(-1) });
        const k = idx.get(g.by);
        if (k != null) for (let j = Math.max(0, i - 32); j <= i; j++) A.f[j][k] |= F.own;
      }
      for (const [g, n] of nades) {
        if (!live.has(g)) {
          n.i1 = i; nades.delete(g); done.push(n);
          // line of sight from each eye to the pop point at the detonation (smokes block)
          n.losPop = P.map((p) => p.alive && wd.los(p.x, p.y, eyeOf(p), n.det[0], n.det[1], n.det[2]));
          continue;
        }
        const pt = arcAt(n.p0, n.det, n.T, (i - n.i0) / 64);
        for (let k = 0; k < NP; k++) {
          const p = P[k];
          if (n.vis[k] >= 0 || !p.alive) continue;
          const ez = eyeOf(p);
          if (!inFrustum(p.x, p.y, ez, p.yaw, p.pitch, pt[0], pt[1], pt[2])) continue;
          if (wd.los(p.x, p.y, ez, pt[0], pt[1], pt[2])) n.vis[k] = i;
        }
      }
    },
    finish(wd) {
      off();
      // grenades still in flight when the round ends are left out
      return behaviourMetrics(wd, A, F, P, done, evs);
    },
  };
}

// Metrics of one round from the per-tick buffers (cs2bot/stats/build_behaviour.py motion_metrics / flash_records /
// nade_records, the same definitions)
function behaviourMetrics(w, A, F, P, nades, evs) {
  const n = A.yaw.length, NP = P.length, TPS = 64;
  const res = { alive_s: 0, calm_s: 0, still_s: 0, yaw_hist: new Array(YAW_BINS.length).fill(0), calm_ticks: 0, still_view: 0, yaw_rev: 0,
    ratios: [], move_rev: 0, move_s: 0, eng_s: 0, eng_yaw_rev: 0, eng_move_s: 0, eng_move_rev: 0, turns: Object.fromEntries(BEH.CAUSES.map((k) => [k, 0])), wall: [0, 0], wall_still: [0, 0], flash: [], nades: [] };
  if (n < 2) return res;
  const fl = (i, k, b) => (A.f[i][k] & b) !== 0;
  // dilated masks: engaged = seen or own shot within +-1 s, or hurt in the last 1 s
  const pre = (b) => { const c = []; for (let k = 0; k < NP; k++) { const a = new Int32Array(n + 1); for (let i = 0; i < n; i++) a[i + 1] = a[i] + (fl(i, k, b) ? 1 : 0); c.push(a); } return c; };
  const cs = { seen: pre(F.seen), fire: pre(F.fire), hurt: pre(F.hurt), heard: pre(F.heard), own: pre(F.own) };
  const any = (c, k, lo, hi) => { lo = Math.max(0, lo); hi = Math.min(n - 1, hi); return hi >= lo && c[k][hi + 1] - c[k][lo] > 0; };
  const sp = (i, k) => Math.hypot(A.vx[i][k], A.vy[i][k]);
  // grenades in view (any kind) per player, as tick ranges
  const nadeSeen = Array.from({ length: NP }, () => new Uint8Array(n));
  for (const g of nades) {
    for (let k = 0; k < NP; k++) {
      // visible ticks: recompute along the arc for the turn causes (first sighting is kept online)
      for (let i = g.i0; i <= g.i1 && i < n; i++) {
        if (!fl(i, k, F.alive)) continue;
        const pt = arcAt(g.p0, g.det, g.T, (i - g.i0) / TPS);
        const ez = A.z[i][k] + (fl(i, k, F.duck) ? 46 : 64);
        if (inFrustum(A.x[i][k], A.y[i][k], ez, A.yaw[i][k], A.pitch[i][k], pt[0], pt[1], pt[2]) && w.ctx.los.visible(A.x[i][k], A.y[i][k], ez, pt[0], pt[1], pt[2])) nadeSeen[k][i] = 1;
      }
    }
  }
  const nadeAny = (k, lo, hi) => { for (let i = Math.max(0, lo); i <= Math.min(n - 1, hi); i++) if (nadeSeen[k][i]) return true; return false; };
  for (let k = 0; k < NP; k++) {
    const calm = new Uint8Array(n), alive = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      alive[i] = fl(i, k, F.alive) ? 1 : 0;
      calm[i] = alive[i] && !fl(i, k, F.blind) && !any(cs.seen, k, i - TPS, i + TPS) && !any(cs.fire, k, i - TPS, i + TPS) && !any(cs.hurt, k, i - TPS, i) ? 1 : 0;
    }
    let na = 0; for (let i = 0; i < n; i++) na += alive[i];
    if (na < 2) continue;
    res.alive_s += na / TPS;
    for (let i = 0; i < n; i++) if (alive[i] && sp(i, k) < 10) res.still_s += 1 / TPS;
    // yaw speed on calm ticks, reversals
    let lastSig = -1e9, lastSign = 0;
    for (let i = 0; i + 1 < n; i++) {
      if (!(calm[i] && calm[i + 1])) continue;
      const wv = wrapD(A.yaw[i + 1][k] - A.yaw[i][k]) * TPS, aw = Math.abs(wv);
      res.calm_ticks++; res.calm_s += 1 / TPS;
      if (aw < 1) res.still_view++;
      let b = 0; while (b + 1 < YAW_BINS.length && aw >= YAW_BINS[b + 1]) b++;
      res.yaw_hist[b]++;
      if (aw >= BEH.YAW_REV_DPS) {
        const s = Math.sign(wv);
        if (i - lastSig <= BEH.YAW_REV_GAP && s !== lastSign) res.yaw_rev++;
        lastSig = i; lastSign = s;
      }
    }
    // 1 s calm windows while slow: path / net
    for (let s = 0; s + 64 < n; s += 64) {
      let ok = true; for (let i = s; i <= s + 64; i++) if (!calm[i]) { ok = false; break; }
      if (!ok) continue;
      let path = 0; for (let i = s; i < s + 64; i++) path += Math.hypot(A.x[i + 1][k] - A.x[i][k], A.y[i + 1][k] - A.y[i][k]);
      if (path >= 32 && path <= 130) res.ratios.push(path / Math.max(1, Math.hypot(A.x[s + 64][k] - A.x[s][k], A.y[s + 64][k] - A.y[s][k])));
    }
    // velocity reversals at 16 Hz on calm moving samples
    const k16 = []; for (let i = 0; i < n; i += 4) k16.push(i);
    const mv = k16.map((i) => calm[i] && sp(i, k) >= 40);
    res.move_s += mv.filter(Boolean).length / 16;
    let last = -99;
    for (let a = 0; a < k16.length; a++) {
      if (!mv[a]) continue;
      for (let b = Math.max(0, a - 4); b < a; b++) {
        if (!mv[b]) continue;
        const i = k16[a], j = k16[b];
        const c = (A.vx[i][k] * A.vx[j][k] + A.vy[i][k] * A.vy[j][k]) / (sp(i, k) * sp(j, k));
        if (c < Math.cos(BEH.MOVE_REV_DEG * Math.PI / 180)) { if (a - last > 3) res.move_rev++; last = a; break; }
      }
    }
    // the same reversal counts while engaged (alive, not blind, not calm: fights, peeks, ADAD)
    const eg = (i) => alive[i] && !fl(i, k, F.blind) && !calm[i];
    lastSig = -1e9; lastSign = 0;
    for (let i = 0; i + 1 < n; i++) {
      if (!(eg(i) && eg(i + 1))) continue;
      res.eng_s += 1 / TPS;
      const wv = wrapD(A.yaw[i + 1][k] - A.yaw[i][k]) * TPS;
      if (Math.abs(wv) >= BEH.YAW_REV_DPS) { const s = Math.sign(wv); if (i - lastSig <= BEH.YAW_REV_GAP && s !== lastSign) res.eng_yaw_rev++; lastSig = i; lastSign = s; }
    }
    const mvE = k16.map((i) => eg(i) && sp(i, k) >= 40);
    res.eng_move_s += mvE.filter(Boolean).length / 16;
    last = -99;
    for (let a = 0; a < k16.length; a++) {
      if (!mvE[a]) continue;
      for (let b = Math.max(0, a - 4); b < a; b++) {
        if (!mvE[b]) continue;
        const i = k16[a], j = k16[b];
        const c = (A.vx[i][k] * A.vx[j][k] + A.vy[i][k] * A.vy[j][k]) / (sp(i, k) * sp(j, k));
        if (c < Math.cos(BEH.MOVE_REV_DEG * Math.PI / 180)) { if (a - last > 3) res.eng_move_rev++; last = a; break; }
      }
    }
    // big turns (> 60 deg within 0.5 s) and their causes
    const BT = BEH.BIG_TURN_TICKS;
    let i = 0;
    while (i + BT < n) {
      const big = (j) => alive[j] && alive[j + BT] && Math.abs(wrapD(A.yaw[j + BT][k] - A.yaw[j][k])) > BEH.BIG_TURN_DEG;
      if (!big(i)) { i++; continue; }
      let j = i; while (j + 1 + BT < n && big(j + 1)) j++;
      const t0 = i, t1 = j + BT;
      res.turns[turnCause(w, A, F, P, k, t0, t1, n, cs, any, nadeAny, evs, sp)]++;
      i = j + 1;
    }
    // facing a wall within 150 u (8 Hz, alive, not blind)
    for (let i2 = 0; i2 < n; i2 += 8) {
      if (!alive[i2] || fl(i2, k, F.blind)) continue;
      const ez = A.z[i2][k] + (fl(i2, k, F.duck) ? 46 : 64), yr = A.yaw[i2][k] * Math.PI / 180;
      const wall = !w.ctx.los.visible(A.x[i2][k], A.y[i2][k], ez, A.x[i2][k] + Math.cos(yr) * BEH.WALL_U, A.y[i2][k] + Math.sin(yr) * BEH.WALL_U, ez);
      const still = sp(i2, k) < 10;
      res.wall[1]++; if (wall) res.wall[0]++;
      if (still) { res.wall_still[1]++; if (wall) res.wall_still[0]++; }
    }
  }
  res.flash = flashRecords(w, A, F, P, nades, cs, any);
  res.nades = nadeRecords(w, A, F, P, nades);
  return res;
}

function turnCause(w, A, F, P, k, t0, t1, n, cs, any, nadeAny, evs, sp) {
  const TPS = 64, lo = Math.max(0, t0 - 2 * TPS), hi = Math.min(n - 1, t1 + 16);
  if (any(cs.seen, k, lo, hi)) return 'enemy_seen';
  if (any(cs.heard, k, lo, hi)) return 'enemy_heard';
  if (any(cs.hurt, k, lo, hi)) return 'hurt';
  if (nadeAny(k, lo, hi)) return 'grenade';
  const x0 = A.x[t0][k], y0 = A.y[t0][k];
  for (const [t, x, y] of evs.det) if (t >= lo && t <= hi && Math.hypot(x - x0, y - y0) < 2000) return 'grenade';
  for (const [t, v, x, y, team] of evs.death) if (t >= t0 - 3 * TPS && t <= hi && v !== k && team === P[k].team && Math.hypot(x - x0, y - y0) < 2000) return 'teammate_death';
  if (any(cs.fire, k, lo, hi) || any(cs.own, k, lo, hi)) return 'own_action';
  const i = Math.max(0, t0 - 8), j = Math.min(n - 1, t1 + 8);
  if (sp(i, k) >= 80 && sp(j, k) >= 80) {
    const h0 = Math.atan2(A.vy[i][k], A.vx[i][k]) * 180 / Math.PI, h1 = Math.atan2(A.vy[j][k], A.vx[j][k]) * 180 / Math.PI;
    if (Math.abs(wrapD(h1 - h0)) > 45) return 'path_corner';
  }
  if (t0 < 3 * TPS) return 'round_start';
  return 'none';
}

const thetaAt = (A, k, i, px, py) => Math.abs(wrapD(A.yaw[i][k] - Math.atan2(py - A.y[i][k], px - A.x[i][k]) * 180 / Math.PI));

// the turn analysis of build_behaviour.py turn_analysis: theta per tick (deg away from the pop point), the pop index
// and the first index of the window; turned = theta at the pop minus its minimum in the window >= 60 deg; the onset
// is found by walking back from the half-way point of the rise while theta rises by >= 6 deg per 1/16 s; turn back =
// the first 1/16 s step of >= 6 deg back toward the pop point after the pop
export function turnAnalysis(theta, iPop, iLo) {
  if (iPop >= theta.length || iLo > iPop) return null;
  let iMin = iLo; for (let i = iLo; i <= iPop; i++) if (theta[i] < theta[iMin]) iMin = i;
  const out = { th_min: theta[iMin], th_pop: theta[iPop], turned: theta[iPop] - theta[iMin] >= BEH.BIG_TURN_DEG, onset: null, back: null };
  if (!out.turned) return out;
  let pk = theta[iMin]; for (let i = iMin; i <= iPop; i++) pk = Math.max(pk, theta[i]);
  const half = theta[iMin] + 0.5 * (pk - theta[iMin]);
  let on = iMin; while (on < iPop && theta[on] < half) on++;
  while (on > iMin && on + 3 < theta.length && theta[on + 3] - theta[on - 1] >= 6) on--;
  out.onset = on;
  const hi = Math.min(theta.length - 1, iPop + 20);
  let j = on; for (let i = on; i <= hi; i++) if (theta[i] > theta[j]) j = i;
  out.th_peak = theta[j]; out.amount = theta[j] - theta[on];
  const reach = theta[on] + 0.9 * (theta[j] - theta[on]);
  let kk = on; while (kk < j && theta[kk] < reach) kk++;
  out.dur90 = (kk - on) / 64;
  let ps = 0; for (let i = on; i < j; i++) ps = Math.max(ps, (theta[i + 1] - theta[i]) * 64);
  out.peak_speed = ps;
  for (let i = iPop; i + 4 < theta.length; i++) if (theta[i] - theta[i + 4] >= 6) { out.back = i; break; }
  return out;
}

function flashRecords(w, A, F, P, nades, cs, any) {
  const out = [], n = A.yaw.length, TPS = 64;
  const blinds = new Map();
  for (const e of w.events) if (e.type === 'flash') for (const b of e.blinded || []) blinds.set(`${e.tick}:${b.pid}`, b.dur);
  const tick0 = w.tick - (n - 1);
  for (const g of nades) {
    if (g.kind !== 'flash') continue;
    const td = g.i1, tr = g.i0, det = g.det;
    if (td >= n) continue;
    for (let k = 0; k < P.length; k++) {
      if (!(A.f[td][k] & F.alive)) continue;
      const p = P[k];
      const rel = p.pid === g.by ? 'self' : p.team === g.team ? 'team' : 'enemy';
      const ez = A.z[td][k] + ((A.f[td][k] & F.duck) ? 46 : 64);
      const d = Math.hypot(det[0] - A.x[td][k], det[1] - A.y[td][k], det[2] - ez);
      if (d > BEH.FLASH_D) continue;
      const los = g.losPop ? !!g.losPop[k] : w.ctx.los.visible(A.x[td][k], A.y[td][k], ez, det[0], det[1], det[2]);
      const first = g.vis[k] >= 0 ? g.vis[k] : null;
      const lo = Math.max(0, tr - 16), hi = Math.min(n - 1, td + 2 * TPS);
      let okAlive = true; for (let i = lo; i <= td; i++) if (!(A.f[i][k] & F.alive)) { okAlive = false; break; }
      if (!okAlive) continue;
      const theta = [];
      for (let i = lo; i <= hi; i++) { if (!(A.f[i][k] & F.alive)) break; theta.push(thetaAt(A, k, i, det[0], det[1])); }
      const ta1 = turnAnalysis(theta, td - lo, Math.max(0, td - TPS - lo)), ta = turnAnalysis(theta, td - lo, 0);
      if (!ta || !ta1) continue;
      const tRef = first ?? tr;
      const ezr = A.z[tRef][k] + ((A.f[tRef][k] & F.duck) ? 46 : 64);
      const fovRef = inFrustum(A.x[tRef][k], A.y[tRef][k], ezr, A.yaw[tRef][k], A.pitch[tRef][k], det[0], det[1], det[2]);
      const blind = blinds.get(`${td + tick0}:${p.pid}`) ?? 0;
      let engaged = false; for (let i = Math.max(0, tr - TPS); i <= td; i++) if (A.f[i][k] & F.seen) { engaged = true; break; }
      const rec = { rel, side: p.team, dist: Math.round(d), los, vis_s: first == null ? null : (td - first) / TPS, fov_ref: fovRef,
        engaged, blind, turned: ta1.turned, turned_full: ta.turned, th_min: ta.th_min, th_pop: ta.th_pop, th_ref: thetaAt(A, k, tRef, det[0], det[1]) };
      if (ta.onset != null) {
        const on = lo + ta.onset;
        Object.assign(rec, { onset_s: (td - on) / TPS, react_s: first == null ? null : (on - first) / TPS, amount: ta.amount, th_peak: ta.th_peak, dur90: ta.dur90, peak_speed: ta.peak_speed });
      }
      if (ta.back != null) rec.back_s = (lo + ta.back - td) / TPS;
      out.push(rec);
    }
  }
  return out;
}

function nadeRecords(w, A, F, P, nades) {
  const out = [], n = A.yaw.length, TPS = 64;
  for (const g of nades) {
    if (g.kind !== 'he' && g.kind !== 'molotov') continue;
    const td = g.i1, tr = g.i0, det = g.det;
    if (td >= n) continue;
    const reach = g.kind === 'he' ? BEH.REACH.he : BEH.REACH.molotov[g.team];
    for (let k = 0; k < P.length; k++) {
      if (!(A.f[tr][k] & F.alive) || !(A.f[td][k] & F.alive)) continue;
      if (Math.abs(A.z[tr][k] - det[2]) > 150) continue;
      const d0 = Math.hypot(A.x[tr][k] - det[0], A.y[tr][k] - det[1]);
      if (d0 > reach) continue;
      const p = P[k];
      const rel = p.pid === g.by ? 'self' : p.team === g.team ? 'team' : 'enemy';
      const first = g.vis[k] >= 0 ? g.vis[k] : null;
      const dd = []; for (let i = tr; i <= td; i++) dd.push(Math.hypot(A.x[i][k] - det[0], A.y[i][k] - det[1]));
      let on = null;
      for (let i = 0; i + 9 < dd.length; i++) { let ok = true; for (let j = i; j < i + 8; j++) if ((dd[j + 1] - dd[j]) * TPS < 100) { ok = false; break; } if (ok) { on = tr + i; break; } }
      out.push({ kind: g.kind, rel, d0: Math.round(d0), d_det: Math.round(dd[dd.length - 1]), reach, vis_s: first == null ? null : (td - first) / TPS,
        out: dd[dd.length - 1] > reach, onset_s: on == null ? null : (td - on) / TPS, react_s: on == null || first == null ? null : (on - first) / TPS,
        speed0: Math.round(Math.hypot(A.vx[tr][k], A.vy[tr][k])) });
    }
  }
  return out;
}

// Summary over rounds in the layout of web/data/stats/behaviour.json (motion, flash, dodge)
const VIS_BINS = [[null, null, 'never'], [0, 0.25, '0-0.25'], [0.25, 0.5, '0.25-0.5'], [0.5, 0.75, '0.5-0.75'], [0.75, 1, '0.75-1'], [1, 1.25, '1-1.25'], [1.25, 9, '1.25+']];
function bcurve(recs, key = 'vis_s', flag = 'turned_full') {
  return VIS_BINS.map(([lo, hi, bin]) => {
    const s = recs.filter((r) => (lo == null ? r[key] == null : r[key] != null && r[key] >= lo && r[key] < hi));
    return { bin, n: s.length, turned: s.length ? r4(s.filter((r) => r[flag]).length / s.length) : null };
  });
}
const r4 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1e4) / 1e4);
const pct = (arr, p) => { const s = arr.slice().sort((a, b) => a - b); const x = (s.length - 1) * p, i = Math.floor(x); return s[i] + (s[Math.min(s.length - 1, i + 1)] - s[i]) * (x - i); };
const bq = (arr) => { const a = arr.filter((v) => v != null && Number.isFinite(v)); if (!a.length) return { n: 0 };
  const o = {}; for (const p of [10, 25, 50, 75, 90]) o['p' + p] = Math.round(pct(a, p / 100) * 1000) / 1000; o.mean = Math.round(a.reduce((x, y) => x + y, 0) / a.length * 1000) / 1000; o.n = a.length; return o; };
function histQuant(h) {
  const tot = h.reduce((a, b) => a + b, 0), out = {};
  for (const k of [50, 75, 90, 95, 99]) { let c = 0, i = 0; for (; i < h.length; i++) { c += h[i]; if (c >= tot * k / 100) break; } out['p' + k] = Math.round(YAW_BINS[Math.min(i, YAW_BINS.length - 1)] * 100) / 100; }
  return out;
}
export function summarizeBehaviour(recs) {
  recs = recs.filter(Boolean);
  if (!recs.length) return null;
  const sum = (k) => recs.reduce((a, r) => a + r[k], 0);
  const alive = sum('alive_s'), calm = sum('calm_s');
  const yh = new Array(YAW_BINS.length).fill(0); for (const r of recs) r.yaw_hist.forEach((v, i) => { yh[i] += v; });
  const turns = Object.fromEntries(BEH.CAUSES.map((c) => [c, recs.reduce((a, r) => a + r.turns[c], 0)]));
  const nT = Object.values(turns).reduce((a, b) => a + b, 0);
  const ratios = recs.flatMap((r) => r.ratios);
  const wall = [sum2(recs, 'wall', 0), sum2(recs, 'wall', 1)], wst = [sum2(recs, 'wall_still', 0), sum2(recs, 'wall_still', 1)];
  const motion = {
    alive_s: r4(alive), calm_s: r4(calm), still_share: r4(sum('still_s') / alive), yaw_speed_calm_dps: histQuant(yh),
    view_still_share_calm: r4(sum('still_view') / Math.max(1, sum('calm_ticks'))), yaw_reversals_per_s_calm: r4(sum('yaw_rev') / Math.max(1e-9, calm)),
    slow_path_over_net: { ...bq(ratios), share_over_2: r4(ratios.filter((v) => v > 2).length / Math.max(1, ratios.length)) },
    move_reversals_per_moving_s: r4(sum('move_rev') / Math.max(1e-9, sum('move_s'))), moving_s_calm: r4(sum('move_s')),
    engaged_s: r4(sum('eng_s')), yaw_reversals_per_s_engaged: r4(sum('eng_yaw_rev') / Math.max(1e-9, sum('eng_s'))),
    move_reversals_per_moving_s_engaged: r4(sum('eng_move_rev') / Math.max(1e-9, sum('eng_move_s'))),
    big_turns_per_min: r4(nT / (alive / 60)), unexplained_big_turns_per_min: r4(turns.none / (alive / 60)),
    big_turn_causes: Object.fromEntries(Object.entries(turns).map(([k, v]) => [k, r4(v / Math.max(1, nT))])), big_turns_n: nT,
    wall_150_share: r4(wall[0] / Math.max(1, wall[1])), wall_150_share_still: r4(wst[0] / Math.max(1, wst[1])), wall_samples: wall[1],
  };
  const fr = recs.flatMap((r) => r.flash).filter((r) => r.rel !== 'self');
  const sel = fr.filter((r) => r.los), crit = sel.filter((r) => r.fov_ref);
  const tw = crit.filter((r) => r.turned_full && r.amount != null);
  const share = (a, f) => (a.length ? r4(a.filter(f).length / a.length) : null);
  const flash = {
    records: fr.length, with_los: sel.length,
    turned_away_share: Object.fromEntries(['team', 'enemy'].map((rel) => { const s = sel.filter((r) => r.rel === rel); return [rel, { share: share(s, (r) => r.turned), n: s.length }]; })),
    turn_curve: { team: bcurve(crit.filter((r) => r.rel === 'team')), enemy: bcurve(crit.filter((r) => r.rel === 'enemy')), all: bcurve(crit) },
    turn_curve_not_engaged: { team: bcurve(crit.filter((r) => !r.engaged && r.rel === 'team')), enemy: bcurve(crit.filter((r) => !r.engaged && r.rel === 'enemy')) },
    turn_amount_deg: bq(tw.map((r) => r.amount)), theta_after_turn_deg: bq(tw.map((r) => r.th_peak)),
    turn_dur90_s: bq(tw.map((r) => r.dur90)), turn_peak_speed_dps: bq(tw.map((r) => r.peak_speed)),
    turn_back_after_pop_s: bq(tw.filter((r) => r.back_s != null).map((r) => r.back_s)), turn_back_share_within_2s: share(tw, (r) => r.back_s != null),
    turned_without_seeing: Object.fromEntries(['team', 'enemy'].map((rel) => { const s = crit.filter((r) => r.vis_s == null && r.rel === rel); return [rel, { share: share(s, (r) => r.turned_full), n: s.length }]; })),
    blind_s: { turned: bq(crit.filter((r) => r.turned_full && r.blind > 0).map((r) => r.blind)), not_turned: bq(crit.filter((r) => !r.turned_full && r.blind > 0).map((r) => r.blind)) },
    engaged_share: share(crit, (r) => r.engaged),
  };
  // the thrower and his own flash (LOS to the pop, not in a fight): flash.thrower of behaviour.json
  const own = recs.flatMap((r) => r.flash).filter((r) => r.rel === 'self' && r.los && !r.engaged);
  flash.thrower = { n: own.length, turned_share: share(own, (r) => r.turned_full),
    blind_s: { turned: bq(own.filter((r) => r.turned_full && r.blind > 0).map((r) => r.blind)), not_turned: bq(own.filter((r) => !r.turned_full && r.blind > 0).map((r) => r.blind)) } };
  const nr = recs.flatMap((r) => r.nades).filter((r) => r.rel !== 'self');
  const dodge = {};
  for (const kind of ['molotov', 'he']) {
    const s = nr.filter((r) => r.kind === kind);
    const mv = s.filter((r) => r.speed0 >= 100), st = s.filter((r) => r.speed0 < 100);
    dodge[kind] = { n: s.length, out_share_by_vis: bcurve(s, 'vis_s', 'out'),
      stepped_after_seeing_by_vis: bcurve(s.map((r) => ({ ...r, st: r.react_s != null && r.react_s >= 0 })), 'vis_s', 'st'),
      // moving (>= 100 u/s) when the grenade left the hand, and out of reach at the landing by that
      moving_share: share(s, (r) => r.speed0 >= 100), out_share: share(s, (r) => r.out),
      out_share_moving: share(mv, (r) => r.out), out_share_still: share(st, (r) => r.out) };
  }
  return { motion, flash, dodge };
}
const sum2 = (recs, k, i) => recs.reduce((a, r) => a + r[k][i], 0);
