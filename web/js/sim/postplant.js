// The post-plant, retake and defuse layer measured from pro rounds (docs/SIM.md "Post-plant, retake and defuse").
// Parameters: web/data/stats/postplant.json (cs2bot/stats/build_postplant.py; fitted on the 30 train matches, checked on
// val / test). The definitions are the measurement's, so that a bot fact and a pro fact mean the same:
//   left     the time to the explosion (w.timeLeft(); pros: 41.0 s after the plant event, the timer's server delay)
//   path     the nav area-graph distance from the bomb to the area under the player (ctplan.js distField)
//   holding  alive and every position of the last 2 s within 150 u of the current one (8 Hz, ctplan.js holdingHere)
//   view     what he knows of each enemy: his own perception at once, his team's calls after the measured delay
//
// T after the plant
//   - Positions: each T copies the track (holds with view and times since the plant) of one of the k pro Ts of the bomb's
//     site whose position at the plant was nearest (drawn uniformly; k chosen on val), until that pro's last departure.
//   - Leaving: the hazard per 0.25 s of his last departure (a T holding: time left, his distance, CTs he knows on and near
//     the bomb, numbers, HP); he then goes to the end of the departure of the pro whose departure started nearest.
//   - A CT known on the bomb (a defuse seen or heard, < 1.5 s, < 140 u) makes the bomb the goal (rulebrain.js stopDefuse).
// CT after the plant
//   - Save or retake: the measured team choice (retake.json, decide.js retakeSaveProb), its slack from the defuse need =
//     min over living CTs of path / the retakers' measured closing speed + defuse time (5 s with a kit, 10 s without).
//   - Staging: ctplan.js copies the staging of the nearest pro retaker (null: straight in).
//   - Going in: the hazard per 0.25 s that a CT holding an area >= 600 u from the bomb leaves it for the bomb.
//   - Who goes for the bomb: drawn from the conditional logit fitted on pros (path distance), when the first CT comes within
//     600 u of the bomb (or at the plant if one is there), and again when he dies; the others hold the spot the pro
//     retaker whose approach started nearest held after going in.
//   - The defuse start: the hazard per 0.25 s of a CT within 200 u of the bomb; a start is a tap with the measured share
//     (Ts alive or not) and then lasts a measured tap duration.
// Both: post-plant throws that are not at a located enemy (those are throws.js's reactive hazard): a hazard per kind,
// landing at the pro landing whose release point is nearest (within the lineup reach of utility.js).
// Savers (T before the plant, CT after it): the last position of one of the k pro savers whose position when they began to
// save was nearest (k by the train leave-one-match-out energy score).
//
// Knowledge: his view (memory.view), the scoreboard, his own team, the bomb as his team knows it (world.bombView), the
// clock. Pure module, deterministic (the brain's RNG).

import { distField } from './ctplan.js';

const STEP_S = 0.25;                 // the hazards are per 0.25 s (4 Hz samples)
const FROM_R = 700;                  // utility.js: a copied lineup needs the thrower near its release point
const sig = (x) => 1 / (1 + Math.exp(-x));
const dot = (w, x) => { let s = 0; for (let i = 0; i < w.length; i++) s += w[i] * x[i]; return s; };
const stepP = (h, dt) => 1 - Math.pow(1 - h, dt / STEP_S);

export function makePostplant(doc) {
  if (!doc || doc.kind !== 'postplant') return null;
  return { doc, v: doc.speed.v, hold: doc.hold, atBomb: doc.at_bomb, reach: doc.defuse.reach_u };
}

const near = (L, x, y, z) => {
  let best = null, bd = Infinity;
  for (const r of L || []) { const d = Math.hypot(r[0] - x, r[1] - y) + Math.abs(r[2] - z) * 2; if (d < bd) { bd = d; best = r; } }
  return best;
};

export class PostPlant {
  constructor(brain) {
    this.b = brain; this.w = brain.w; this.team = brain.team;
    this.M = brain.w.ctx.postplant;
    this._rng = null;              // forked at the first use (after the plant), so the rounds are unchanged before it
    this.hist = new Map();         // pid -> [t, x, y, ...] of the last 2 s (8 Hz)
    this.lastSight = new Map();    // pid -> t of his last own sighting of an enemy
    this.stats = { approach: [], defuse: [], taps: 0, leave: [], throws: 0 };
  }

  get rng() { return this._rng || (this._rng = this.b.rng.fork('postplant')); }

  _snap(x, y, z) {
    const q = this.w.nav.nearest(x, y, z, 300, { twoWay: true });
    return q ? { x: q.x, y: q.y, z: q.z, ai: q.ai } : null;
  }

  // ------------------------------------------------------------------ shared (8 Hz team layer, from the round's start)
  // the hold history and the own sightings: kept before the plant too, so that holding() and the sighting input are
  // defined at the plant as in the pros' records (build_postplant.py online_hold runs over the whole round); no RNG
  track() {
    if (!this.M) return;
    const w = this.w, H0 = this.M.hold.window_s;
    for (const pid of this.b.pids) {
      const p = w.byPid.get(pid);
      if (!p || !p.alive) continue;
      let H = this.hist.get(pid);
      if (!H) this.hist.set(pid, H = []);
      H.push(w.t, p.x, p.y);
      while (H.length > 3 && H[0] < w.t - H0 - 1e-6) H.splice(0, 3);
      const s = w.sees.get(pid);
      if (s && s.size) this.lastSight.set(pid, w.t);
    }
  }

  // holding an area: his positions cover the last 2 s and all lie within the hold radius of where he is
  holding(p) {
    const H = this.hist.get(p.pid);
    if (!H || !H.length || H[0] > this.w.t - this.M.hold.window_s + 1e-6) return false;
    for (let i = 0; i < H.length; i += 3) if (Math.hypot(H[i + 1] - p.x, H[i + 2] - p.y) >= this.M.hold.radius_u) return false;
    return true;
  }

  _hurt(p, s) { const body = this.w.bodies.get(p.pid); return !!(body && body.hurtBy && this.w.t - body.hurtBy.t <= s); }
  _sight(p, s) { return this.w.t - (this.lastSight.get(p.pid) ?? -1e9) <= s; }

  // the enemies in p's view near the bomb: [count <= maxAge s old within r, freshest age within r, nearest (<= 5 s) to the
  // bomb, accounted for (<= 5 s)] (build_postplant.py ts_near_bomb)
  _near(p, bx, by, maxAge = 3, r = 1500) {
    const w = this.w, view = this.w.memory[this.team].view(p.pid);
    let n = 0, fa = Infinity, dn = Infinity, acc = 0;
    for (const e of view.values()) {
      if (e.dead || e.source === 'none') continue;
      const age = w.t - e.t, d = Math.hypot(e.x - bx, e.y - by);
      if (d < r) { fa = Math.min(fa, age); if (age <= maxAge) n++; }
      if (age <= 5) { acc++; dn = Math.min(dn, d); }
    }
    return [n, fa, dn, acc];
  }

  // ------------------------------------------------------------------ T after the plant
  initT(bomb) {
    const w = this.w, M = this.M, lib = M.doc.t_post.library[bomb.site] || [], k = M.doc.t_post.k;
    this.bomb = { x: bomb.x, y: bomb.y, z: bomb.z, site: bomb.site, t: bomb.planted_t ?? w.t };
    for (const pid of this.b.pids) {
      const p = w.byPid.get(pid);
      if (!p || !p.alive) continue;
      const m = this.b.mind(pid);
      const order = lib.map((e, i) => [Math.hypot(e.p0[0] - p.x, e.p0[1] - p.y) + Math.abs(e.p0[2] - p.z) * 2, i]).sort((a, c) => a[0] - c[0] || a[1] - c[1]);
      const pick = order.length ? lib[order[Math.floor(this.rng() * Math.min(k, order.length))][1]] : null;
      const st = [];
      for (const q of pick ? pick.st : []) {
        const s = this._snap(q[0], q[1], q[2]);
        if (s) st.push({ ...s, yaw: q[3], t0: q[4], t1: q[5] });
      }
      m.pp = { st, dep: null };
      m.dirty = true;
    }
  }

  tickT(dt) {
    const w = this.w, M = this.M, mem = w.memory[this.team], B = this.bomb;
    if (!B) return;
    const W = M.doc.t_leave.weights;
    const left = w.timeLeft(), nct = mem.enemiesAlive;
    const mine = this.b.pids.map((pid) => w.byPid.get(pid)).filter((p) => p && p.alive);
    for (const p of mine) {
      const m = this.b.mind(p.pid);
      if (!m.pp || m.pp.dep || !this.holding(p)) continue;
      const view = mem.view(p.pid);
      let onBomb = 0, nearN = 0;
      for (const e of view.values()) {
        if (e.dead || e.source === 'none') continue;
        const age = w.t - e.t, d = Math.hypot(e.x - B.x, e.y - B.y);
        if (age <= 1.5 && d < 140) onBomb = 1;
        if (age <= 3 && d < 1500) nearN++;
      }
      const x = [1, left / 10, left < 10 ? 1 : 0, left < 5 ? 1 : 0, Math.hypot(p.x - B.x, p.y - B.y) / 1000, onBomb, nearN, nct,
        mine.length, p.hp / 100, w.t - B.t < 5 ? 1 : 0];
      if (this.rng() < stepP(sig(dot(W, x)), dt)) {
        const e = near(M.doc.escapes.library[B.site], p.x, p.y, p.z);
        m.pp.dep = (e && this._snap(e[3], e[4], e[5])) || { x: p.x, y: p.y, z: p.z, ai: p.ai };
        m.pp.depT = w.t;
        m.dirty = true;
        this.stats.leave.push({ t: Math.round(w.t * 100) / 100, pid: p.pid, left: Math.round(left * 100) / 100 });
      }
    }
  }

  // the spot a T holds after the plant now: his departure's end, else the copied station of the time (null: none)
  station(m) {
    const P = m.pp;
    if (!P) return null;
    if (P.dep) return P.dep;
    if (!P.st.length || !this.bomb) return null;
    const tau = this.w.t - this.bomb.t;
    let k = 0;
    while (k + 1 < P.st.length && P.st[k + 1].t0 <= tau) k++;
    return P.st[k];
  }

  // the plan of a T after the plant (rulebrain.js _planT): the copied track, then the departure
  planT(p, m, info) {
    const w = this.w, B = this.bomb || { x: info.bomb.x, y: info.bomb.y, z: info.bomb.z, t: w.t };
    const P = m.pp;
    if (m.stopDefuse && !(P && P.dep)) return { intent: 'push', goal: { x: B.x, y: B.y, z: B.z }, mode: 'run' };
    if (P && P.dep) {
      const d = Math.hypot(p.x - P.dep.x, p.y - P.dep.y);
      if (d > 80) return { intent: 'rotate', goal: P.dep, mode: 'run' };
      return { intent: 'hold', goal: P.dep, mode: 'walk' };
    }
    const spot = this.station(m) || (m.ppHere || (m.ppHere = { x: p.x, y: p.y, z: p.z, yaw: null }));
    const d = Math.hypot(p.x - spot.x, p.y - spot.y);
    if (d > 80) return { intent: 'rotate', goal: spot, mode: 'run' };
    return { intent: 'hold', goal: spot, holdYaw: spot.yaw, mode: 'walk' };
  }

  // ------------------------------------------------------------------ CT after the plant
  initCT(R) {
    R.field = distField(this.w.nav, [R.x, R.y, R.z]);
    R.going = new Map();          // pid -> t he went in (approach hazard, straight in, or within 600 u)
    R.entry = new Map();          // pid -> the spot he holds after going in (copied)
    R.defuser = null; R.chosen = false;
  }

  // path distance to the bomb; an area with no path falls back to the straight distance, as in the fit (build_postplant.py
  // prep: dP = d2 where the field is not finite)
  _path(R, p) { const d = R.field[p.ai]; return Number.isFinite(d) ? d : Math.hypot(p.x - R.x, p.y - R.y); }

  // the team's defuse need: the fastest CT's path / measured speed + his defuse time
  need(R, alive) {
    const w = this.w;
    let best = { time: Infinity, pid: null };
    for (const p of alive) {
      const t = this._path(R, p) / this.M.v + (p.has_defuser ? w.rules.defuseKit : w.rules.defuseNoKit);
      if (t < best.time) best = { time: t, pid: p.pid };
    }
    return best;
  }

  // 8 Hz: going in (approach hazard), who goes for the bomb, the defuse start (rulebrain.js _retakeGroup after the save choice)
  tickCT(R, alive, dt) {
    const w = this.w, M = this.M, mem = w.memory[this.team], D = M.doc;
    const left = w.timeLeft(), nt = mem.enemiesAlive;
    const need = this.need(R, alive);
    const slack = Math.max(-20, Math.min(40, left - need.time));
    const d2 = (p) => Math.hypot(p.x - R.x, p.y - R.y);
    for (const p of alive) {
      if (!R.going.has(p.pid) && (d2(p) < M.atBomb || (R.staging && R.staging.has(p.pid) && R.staging.get(p.pid) == null))) this._go(R, p);
    }
    if (!R.save) {
      const Wa = D.approach.weights;
      for (const p of alive) {
        if (R.going.has(p.pid) || !this.holding(p) || d2(p) < M.atBomb) continue;
        let mIn = 0, mHold = 0;
        for (const q of alive) { if (q === p) continue; if (d2(q) < M.atBomb) mIn++; else if (this.holding(q)) mHold++; }
        const [nf, fa, , acc] = this._near(p, R.x, R.y);
        const x = [1, left / 10, slack / 10, Math.min(slack, 0) / 10, p.has_defuser ? 1 : 0, alive.length, nt, nt === 0 ? 1 : 0,
          mIn, mHold, nf, Math.log1p(Math.min(fa, 20)), Math.max(0, nt - acc), this._path(R, p) / 1000,
          this._sight(p, 2) ? 1 : 0, this._hurt(p, 3) ? 1 : 0];
        if (this.rng() < stepP(sig(dot(Wa, x)), dt)) this._go(R, p);
      }
    }
    // who goes for the bomb: at the first CT within 600 u (or the plant), again when he dies
    if (R.defuser != null && !alive.some((p) => p.pid === R.defuser)) R.defuser = null;
    if (R.defuser == null && alive.some((p) => d2(p) < M.atBomb)) this._chooseDefuser(R, alive);
    // the defuse start of a CT next to the bomb
    const Wd = D.defuse.weights;
    for (const p of alive) {
      const m = this.b.mind(p.pid);
      if (m.defuse) {
        if (m.defuse.tap && w.t >= m.defuse.until) m.defuse = null;
        continue;
      }
      if (R.save && R.defuser !== p.pid) continue;
      if (alive.some((q) => q !== p && q.defusing)) continue;   // one defuser at a time (the world's rule; his own team)
      if (d2(p) > M.reach) continue;
      const own = p.has_defuser ? w.rules.defuseKit : w.rules.defuseNoKit;
      const sl = Math.max(-10, Math.min(40, left - own));
      let mIn = 0; for (const q of alive) if (q !== p && d2(q) < M.atBomb) mIn++;
      const [nf, fa, dn, acc] = this._near(p, R.x, R.y);
      const x = [1, left / 10, sl / 10, Math.min(sl, 0) / 10, p.has_defuser ? 1 : 0, alive.length, nt, nt === 0 ? 1 : 0, nf,
        Math.log1p(Math.min(fa, 20)), Math.min(dn, 3000) / 1000, Math.max(0, nt - acc), mIn, this._sight(p, 2) ? 1 : 0, this._hurt(p, 3) ? 1 : 0];
      if (this.rng() < stepP(sig(dot(Wd, x)), dt)) {
        const T = D.defuse.tap;
        const tap = this.rng() < sig(dot(T.weights, [1, nt === 0 ? 1 : 0, nf]));
        const dur = tap && T.duration_s.length ? T.duration_s[Math.floor(this.rng() * T.duration_s.length)] : 0;
        m.defuse = { t0: w.t, tap, until: w.t + dur + 0.25 };
        m.dirty = true;
        if (tap) this.stats.taps++;
        this.stats.defuse.push({ t: Math.round(w.t * 100) / 100, pid: p.pid, left: Math.round(left * 100) / 100, tap });
      }
    }
    R.needTime = need.time;
  }

  _go(R, p) {
    const w = this.w;
    R.going.set(p.pid, w.t);
    const e = near(this.M.doc.after_entry.library[R.site], p.x, p.y, p.z);
    R.entry.set(p.pid, e ? { ...(this._snap(e[3], e[4], e[5]) || { x: e[3], y: e[4], z: e[5] }), yaw: e[6] } : null);
    this.b.mind(p.pid).dirty = true;
    this.stats.approach.push({ t: Math.round(w.t * 100) / 100, pid: p.pid, d: Math.round(Math.hypot(p.x - R.x, p.y - R.y)) });
  }

  // the CT who goes for the bomb: conditional logit over the living CTs (postplant.json defuser)
  _chooseDefuser(R, alive) {
    const D = this.M.doc.defuser;
    const dmin = Math.min(...alive.map((p) => this._path(R, p)));
    const feat = { own_kit: (p) => (p.has_defuser ? 1 : 0), closest: (p) => (this._path(R, p) === dmin ? 1 : 0), path_km: (p) => this._path(R, p) / 1000 };
    const z = alive.map((p) => D.features.reduce((s, f, i) => s + D.weights[i] * feat[f](p), 0));
    const zm = Math.max(...z);
    const wts = z.map((v) => Math.exp(v - zm));
    R.defuser = alive[this.rng.weighted(wts)].pid;
    R.chosen = true;
    this.b.mind(R.defuser).dirty = true;
  }

  // the plan of a CT after the plant who is not saving (rulebrain.js _planCT): staging, going in, the defuse
  planCT(p, m, info, R) {
    const bomb = { x: R.x, y: R.y, z: R.z };
    const dB = Math.hypot(p.x - R.x, p.y - R.y);
    if (m.defuse) return { intent: 'defuse', goal: bomb, action: 'defuse', mode: 'run', force: true };
    if (R.going.has(p.pid)) {
      if (R.defuser === p.pid) {
        if (dB > this.M.reach * 0.5) return { intent: 'push', goal: bomb, mode: 'run' };
        return { intent: 'hold', goal: { x: p.x, y: p.y, z: p.z }, look: null, mode: 'walk' };
      }
      const e = R.entry.get(p.pid);
      if (!e) return { intent: 'push', goal: bomb, mode: 'run', stopDist: this.M.reach };
      const d = Math.hypot(p.x - e.x, p.y - e.y);
      if (d > 80) return { intent: 'push', goal: e, mode: 'run' };
      return { intent: 'hold', goal: e, holdYaw: e.yaw, mode: 'walk' };
    }
    const s = R.staging ? R.staging.get(p.pid) : null;
    if (!s) return { intent: 'push', goal: bomb, mode: 'run' };
    if (Math.hypot(p.x - s.x, p.y - s.y) > 120) return { intent: 'rotate', goal: s, mode: 'run' };
    return { intent: 'hold', goal: s, look: bomb, mode: 'walk' };
  }

  // ------------------------------------------------------------------ throws after the plant (both teams; utility.js tick)
  throws(util, bomb, dt) {
    const w = this.w, T = this.M.doc.throws, side = this.team;
    if (!bomb || bomb.state !== 'planted' || !bomb.site) return;
    const mem = w.memory[side], left = w.timeLeft(), since = w.t - (bomb.planted_t ?? w.t);
    const mates = util._mates();
    let ctIn = 0;
    if (side === 'CT') ctIn = mates.some((q) => Math.hypot(q.x - bomb.x, q.y - bomb.y) < this.M.atBomb) ? 1 : 0;
    const nOwn = mates.length, nEn = mem.enemiesAlive;
    for (const p of mates) {
      if (!util._free(p)) continue;
      const view = mem.view(p.pid);
      let nearN = 0, ctInK = ctIn;
      for (const e of view.values()) {
        if (e.dead || e.source === 'none') continue;
        const age = w.t - e.t, d = Math.hypot(e.x - bomb.x, e.y - bomb.y);
        if (age <= 3 && d < 1500) nearN++;
        if (side === 'T' && age <= 3 && d < this.M.atBomb) ctInK = 1;
      }
      const dB = Math.hypot(p.x - bomb.x, p.y - bomb.y);
      const x = [1, side === 'T' ? 1 : 0, since / 10, left / 10, dB / 1000, dB < this.M.atBomb ? 1 : 0, ctInK, nearN,
        side === 'CT' ? nOwn : nEn, side === 'T' ? nOwn : nEn, w.t - (util.lastThrow.get(p.pid) ?? -1e9) <= 3 ? 1 : 0];
      for (const kind of ['smoke', 'flash', 'he', 'molotov']) {
        if (!(p.utility[kind] > 0)) continue;
        if (this.rng() >= stepP(sig(dot(T.kinds[kind].weights, x)), dt)) continue;
        const L = T.library[kind][side][bomb.site];
        const e = near(L, p.x, p.y, p.z);
        if (!e || Math.hypot(e[0] - p.x, e[1] - p.y) > FROM_R) continue;
        if (util._throw(p, kind, { x: e[3], y: e[4], z: e[5], id: null }, 'post')) { this.stats.throws++; break; }
      }
    }
  }

  // ------------------------------------------------------------------ savers: the end position of a near pro saver
  // one of the k pro savers whose position when they began to save was nearest to his position now, drawn uniformly
  // (k chosen by the train leave-one-match-out energy score, postplant.json t_save / ct_save)
  _saverSpot(L, k, p) {
    if (!L || !L.length) return null;
    const order = L.map((e, i) => [Math.hypot(e[0] - p.x, e[1] - p.y) + Math.abs(e[2] - p.z) * 2, i]).sort((a, c) => a[0] - c[0] || a[1] - c[1]);
    const e = L[order[Math.floor(this.rng() * Math.min(k, order.length))][1]];
    return this._snap(e[3], e[4], e[5]);
  }

  // a T saving before the plant (retake.json t_model)
  tSaveSpot(p) { return this._saverSpot(this.M.doc.t_save.library, this.M.doc.t_save.k, p); }

  // a CT saving after the plant (retake.json model, or his own fall back when the retake is lost)
  ctSaveSpot(p, site) { return this._saverSpot(this.M.doc.ct_save.library[site], this.M.doc.ct_save.k, p); }
}

