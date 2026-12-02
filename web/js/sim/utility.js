// Grenade use of the rule brain (docs/SIM.md "Rule brain: utility"). Frequencies, landing spots, release places
// and timings come from the measured pro lineups (web/data/stats/utility.json `lineups`); every decision reads only
// what the team knows (own players, team memory, the bomb as the team sees it, fires the team knows of).
//
// - Default utility (round start, both sides): each lineup whose throws are mostly in the first 45 s is planned
//   with P = its full-buy rate x its early share (e.g. CT incendiary upper tunnel, CT HE mid doors, T flash
//   Long doors); at the drawn time the closest teammate who has the grenade and stands near the measured release
//   point (<= 700 u), or has a direct line to the landing point (<= 1300 u), throws it; else it is dropped.
// - T execute: lineups landing within 1400 u of the target site (molotovs on the usual CT spots, flashes, HE),
//   planned with P = full-buy rate / 0.5 (the share of rounds that go to a site), thrown in the last 6 s before
//   the arrival on site (molotovs and HE first, flashes last). Without a flash lineup, the first player in front
//   pops a flash 380 u ahead on his path. Execute smokes stay in rulebrain.js.
// - Reactive (pre-plant, both sides): an enemy the team knows about (seen or heard < 2.5 s ago) near a measured
//   molotov / HE lineup of the side (landing within 500 u of him), or within a direct throw (300-1300 u, line of
//   sight to him): a player in range throws it (molotov first, then HE) with a calibrated chance per check, with
//   cooldowns per lineup (10 s), per enemy (6 s) and per team (4 s).
// - Post-plant T: a CT known near the bomb (< 450 u, < 1.5 s) or a defuse heard: the closest T with a molotov
//   (then an HE) within 1600 u throws it on the bomb, unless a T fire already burns there.
// - Retake CT: when the retake goes, each CT with a flash flashes within 2 s: at a T the team knows near the bomb,
//   else a measured CT flash lineup near the bomb, else 380 u ahead on his path; a fire on the bomb is smoked out.
// - Budget: per round at most round(pro full-buy mean + 0.3) grenades of each kind (utility.json usage.full_buy).

import { quantileFn } from './rng.js';

const KINDS = ['molotov', 'he', 'flash', 'smoke'];
const FROM_R = 700, DIRECT_R = 1300;
const REACT_P = 0.08;          // chance per 8 Hz check that a player in range throws at a known enemy (calibration)
const REACT_TEAM_COOL = 4;     // s between two reactive throws of a team
const REACT_SCALE = { T: { he: 0.05, molotov: 0.5 }, CT: { he: 0.5, molotov: 1 } };

export class UtilityPlanner {
  constructor(brain) {
    this.b = brain; this.w = brain.w; this.team = brain.team;
    this.rng = brain.rng.fork('utility');
    const U = this.w.ctx.utility;
    this.lineups = U && U.lineups ? U.lineups.filter((l) => l.side === this.team && KINDS.includes(l.kind)) : [];
    this.planned = [];          // { L, t, until, kind, why }
    // per-round budget per kind: the measured full-buy mean rounded up from +0.3 (utility.json usage.full_buy), so
    // a team does not throw more of a kind than pros do on average (T molotov 3, T HE 1, CT HE 3, ...)
    const use = U && U.usage ? U.usage.full_buy[this.team] : null;
    this.cap = {};
    for (const k of ['smoke', 'flash', 'he', 'molotov']) this.cap[k] = use && use[k] ? Math.round(use[k].per_round + 0.3) : 99;
    this.count = {};
    this.cool = new Map();      // lineup id / key -> t of the last throw
    this.lastThrow = new Map(); // pid -> t
    this.retakeFlash = false;
    this.execPlanned = false;
    this.stats = { thrown: 0 };
  }

  // ------------------------------------------------------------------ planning
  initRound() {
    const w = this.w, rng = this.rng;
    if (!this.lineups.length) return;
    for (const L of this.lineups) {
      const early = (L.phase['0_20'] || 0) + (L.phase['20_45'] || 0);
      if (early < 0.6 || !(L.t && L.t.p50 != null)) continue;
      if (this.team === 'T' && this._nearSite(L) && (L.phase['0_20'] || 0) < 0.5) continue;   // execute utility
      if (this.team === 'CT' && L.kind === 'flash') continue;   // CT flashes go with the info plays and retakes
      const p = Math.min(0.95, (L.per_round_full_buy ?? L.per_round) * early);
      if (rng() >= p) continue;
      const q = L.t;
      const tq = quantileFn([[0, Math.max(0, q.p10 - 2)], [0.1, q.p10], [0.25, q.p25], [0.5, q.p50], [0.75, q.p75], [0.9, q.p90]])(rng() * Math.min(0.9, early));
      if (tq < w.t) continue;
      this.planned.push({ L, kind: L.kind, t: tq, until: tq + 5, why: 'default' });
    }
  }

  // T: execute utility for the target site, planned once when the execute phase starts
  planExecute(site, arrive) {
    if (this.execPlanned) return;
    this.execPlanned = true;
    const rng = this.rng, c = this.b.S.siteCenter[site];
    if (!c) return;
    for (const L of this.lineups) {
      if (L.kind === 'smoke' || (L.phase.post || 0) > 0.5 || Math.hypot(L.x - c.x, L.y - c.y) > 1400) continue;
      if ((L.phase['0_20'] || 0) >= 0.5) continue;
      const p = Math.min(0.9, (L.per_round_full_buy ?? L.per_round) / 0.5);
      if (rng() >= p) continue;
      const t = L.kind === 'flash' ? arrive - 2 + rng() * 2.5 : arrive - 6 + rng() * 3;
      this.planned.push({ L, kind: L.kind, t: Math.max(this.w.t, t), until: Math.max(this.w.t, t) + 4, why: 'execute' });
    }
    this.popFlashAt = arrive - 1.5 + rng();
  }

  _nearSite(L) {
    const S = this.b.S;
    return ['A', 'B'].some((s) => S.siteCenter[s] && Math.hypot(L.x - S.siteCenter[s].x, L.y - S.siteCenter[s].y) < 1400);
  }

  // ------------------------------------------------------------------ 8 Hz
  tick() {
    const w = this.w, b = this.b;
    if (!w.nades) return;
    const bomb = w.bombView(this.team);
    const planted = bomb.state === 'planted';
    // planned lineups whose time has come
    for (let i = 0; i < this.planned.length; i++) {
      const P = this.planned[i];
      if (P.why === 'retake' || w.t < P.t) continue;          // retake flashes are handled in _retake
      if (w.t > P.until || planted) { this.planned.splice(i--, 1); continue; }
      const p = this._thrower(P.kind, P.L);
      if (p && this._throw(p, P.kind, P.L, P.why)) this.planned.splice(i--, 1);
    }
    if (this.team === 'T' && !planted && b.plan.phase === 'execute' && this.popFlashAt != null && w.t >= this.popFlashAt) {
      this.popFlashAt = null;
      if (!this.planned.some((q) => q.kind === 'flash' && q.why === 'execute')) this._popFlash(b.S.siteCenter[b.plan.site]);
    }
    if (!planted) this._reactive();
    else if (this.team === 'T') this._postPlant(bomb);
    else this._retake(bomb);
  }

  // ------------------------------------------------------------------ helpers
  _free(p) {
    const w = this.w;
    if (!p || !p.alive || p.throwing || p.planting || p.defusing) return false;
    if ((w.sees.get(p.pid) || new Set()).size) return false;
    const body = w.bodies.get(p.pid);
    if (body && (body.target != null || (body.hurtBy && w.t - body.hurtBy.t < 1.5))) return false;
    if (w.nades.isBlind(p)) return false;
    return w.t - (this.lastThrow.get(p.pid) ?? -1e9) > 2;
  }

  _mates() { return this.b.pids.map((pid) => this.w.byPid.get(pid)).filter((p) => p && p.alive); }

  _eye(p) { return p.z + (p.ducking ? 46 : 64); }

  // a direct throw at (x, y, z): line of sight from the eye to the point (the grenade flies over it)
  _direct(p, x, y, z, maxD = DIRECT_R) {
    const d = Math.hypot(x - p.x, y - p.y);
    return d <= maxD && this.w.los(p.x, p.y, this._eye(p), x, y, z + 40, false);
  }

  // closest free teammate with the grenade near the lineup's release point, or with a direct throw
  _thrower(kind, L) {
    let best = null, bd = Infinity;
    for (const p of this._mates()) {
      if (!(p.utility[kind] > 0) || !this._free(p)) continue;
      const f = L.from;
      const dFrom = f ? Math.hypot(p.x - f.x, p.y - f.y) + (Math.abs(p.z - f.z) > 150 ? 500 : 0) : Infinity;
      let d = dFrom <= FROM_R ? dFrom : Infinity;
      if (d === Infinity && this._direct(p, L.x, L.y, L.z)) d = FROM_R + Math.hypot(p.x - L.x, p.y - L.y) * 0.2;
      if (d < bd) { bd = d; best = p; }
    }
    return best;
  }

  // landing scatter: a lineup lands with its measured spread (median radial distance -> Rayleigh sigma), a direct
  // throw with 60 u + 6% of the distance
  _throw(p, kind, L, why) {
    const w = this.w, rng = this.rng;
    if ((this.count[kind] || 0) >= this.cap[kind]) return false;
    const sd = L.spread != null ? Math.max(15, L.spread / 1.1774) : 60 + 0.06 * Math.hypot(L.x - p.x, L.y - p.y);
    const tx = L.x + rng.normal(0, sd), ty = L.y + rng.normal(0, sd);
    if (!w.throwGrenade(p, kind, { x: tx, y: ty, z: L.z }, why)) return false;
    this.count[kind] = (this.count[kind] || 0) + 1;
    this.lastThrow.set(p.pid, w.t);
    if (L.id) this.cool.set(L.id, w.t);
    this.stats.thrown++;
    const m = this.b.mind(p.pid);
    m.lastNade = { kind, why, t: w.t, at: L.id || null };
    return true;
  }

  // pop flash: 380 u ahead on the thrower's path, 180 u up, needs a line of sight
  _popFlash(toward) {
    const w = this.w;
    if (!toward) return false;
    const cands = this._mates().filter((p) => p.utility.flash > 0 && this._free(p))
      .sort((a, c) => Math.hypot(a.x - toward.x, a.y - toward.y) - Math.hypot(c.x - toward.x, c.y - toward.y));
    for (const p of cands.slice(0, 2)) {
      const body = w.bodies.get(p.pid);
      let q = null;
      if (body && body.path && body.pathIdx < body.path.length) q = body._lookAhead(380);
      if (!q) { const d = Math.hypot(toward.x - p.x, toward.y - p.y) || 1; q = [p.x + (toward.x - p.x) / d * 380, p.y + (toward.y - p.y) / d * 380, p.z]; }
      const z = (q[2] ?? p.z) + 180;
      if (!w.los(p.x, p.y, this._eye(p), q[0], q[1], z, false)) continue;
      if (this._throw(p, 'flash', { x: q[0], y: q[1], z, id: null }, 'pop')) return true;
    }
    return false;
  }

  // enemies the team knows about (memory), fresh
  _fresh(maxAge) {
    const w = this.w, out = [];
    for (const e of w.memory[this.team].enemies.values()) {
      if (e.dead || e.source === 'none' || w.t - e.t > maxAge) continue;
      out.push(e);
    }
    return out;
  }

  // chance per check of a reactive throw, scaled per side and kind so that the grenades thrown per round come close
  // to the measured full-buy usage (utility.json usage.full_buy; docs/SIM.md "calibration")
  _reactP(kind) { return REACT_P * ((REACT_SCALE[this.team] || {})[kind] ?? 1); }

  // molotov / HE on known enemies: measured lineups landing near them, or a direct throw
  _reactive() {
    const w = this.w;
    if (w.t - (this.cool.get('react') ?? -1e9) < REACT_TEAM_COOL) return;
    const known = this._fresh(2.5);
    if (!known.length) return;
    for (const e of known) {
      if (w.t - (this.cool.get('enemy' + e.pid) ?? -1e9) < 6) continue;
      for (const kind of ['molotov', 'he']) {
        let done = false;
        for (const L of this.lineups) {
          if (L.kind !== kind || (L.phase.post || 0) > 0.5) continue;
          if (Math.hypot(L.x - e.x, L.y - e.y) > 500 || w.t - (this.cool.get(L.id) ?? -1e9) < 10) continue;
          const p = this._thrower(kind, L);
          if (p && this.rng() < this._reactP(kind) && this._throw(p, kind, L, 'reactive')) { done = true; break; }
        }
        if (!done) {
          // direct throw at the known position by a free player 300-1300 u away with a line of sight to it
          for (const p of this._mates()) {
            if (!(p.utility[kind] > 0) || !this._free(p)) continue;
            const d = Math.hypot(e.x - p.x, e.y - p.y);
            if (d < 300 || !this._direct(p, e.x, e.y, e.z)) continue;
            if (this.rng() < this._reactP(kind) && this._throw(p, kind, { x: e.x, y: e.y, z: kind === 'he' ? e.z + 20 : e.z, id: null }, 'reactive')) { done = true; break; }
          }
        }
        if (done) { this.cool.set('enemy' + e.pid, w.t); this.cool.set('react', w.t); return; }
      }
    }
  }

  _postPlant(bomb) {
    const w = this.w;
    const near = this._fresh(1.5).some((e) => Math.hypot(e.x - bomb.x, e.y - bomb.y) < 450);
    if (!near) return;
    if (w.nades.knownFires(this.team).some((f) => f.team === this.team && Math.hypot(f.x - bomb.x, f.y - bomb.y) < 150)) return;
    if (w.t - (this.cool.get('bomb') ?? -1e9) < 3) return;
    for (const kind of ['molotov', 'he']) {
      const cands = this._mates().filter((p) => p.utility[kind] > 0 && this._free(p))
        .map((p) => ({ p, d: Math.hypot(p.x - bomb.x, p.y - bomb.y) })).filter((o) => o.d <= 1600 && (o.d <= 900 || this._direct(o.p, bomb.x, bomb.y, bomb.z, 1600)))
        .sort((a, c) => a.d - c.d);
      if (cands.length && this._throw(cands[0].p, kind, { x: bomb.x, y: bomb.y, z: kind === 'he' ? bomb.z + 20 : bomb.z, id: null }, 'post')) { this.cool.set('bomb', w.t); return; }
    }
  }

  _retake(bomb) {
    const w = this.w, R = this.b.plan.retake;
    if (!R) return;
    // a fire on the bomb: smoke it out
    const fire = w.nades.knownFires(this.team).find((f) => Math.hypot(f.x - bomb.x, f.y - bomb.y) < f.rFull);
    if (fire && w.t - (this.cool.get('ext') ?? -1e9) > 4) {
      const cands = this._mates().filter((p) => p.utility.smoke > 0 && this._free(p) && Math.hypot(p.x - fire.x, p.y - fire.y) < 1600)
        .sort((a, c) => Math.hypot(a.x - fire.x, a.y - fire.y) - Math.hypot(c.x - fire.x, c.y - fire.y));
      if (cands.length && w.throwSmoke(cands[0], fire.x, fire.y, fire.z)) this.cool.set('ext', w.t);
    }
    if (!R.go || R.save) return;
    if (!this.retakeFlash) {
      this.retakeFlash = true;
      for (const p of this._mates()) {
        if (!(p.utility.flash > 0) || Math.hypot(p.x - bomb.x, p.y - bomb.y) > 2200) continue;
        this.planned.push({ L: null, kind: 'flash', t: w.t + this.rng() * 2, until: w.t + 6, why: 'retake', pid: p.pid });
      }
    }
    for (let i = 0; i < this.planned.length; i++) {
      const P = this.planned[i];
      if (P.why !== 'retake' || w.t < P.t) continue;
      if (w.t > P.until) { this.planned.splice(i--, 1); continue; }
      const p = w.byPid.get(P.pid);
      if (!this._free(p) || !(p.utility.flash > 0)) continue;
      let L = null;
      for (const q of this.lineups) {
        if (q.kind !== 'flash' || Math.hypot(q.x - bomb.x, q.y - bomb.y) > 1000) continue;
        if (q.from && Math.hypot(p.x - q.from.x, p.y - q.from.y) <= FROM_R) { L = q; break; }
      }
      // a T the team knows near the bomb (< 5 s, within 1500 u of it): flash him (pop 70% of the way, 140 u up,
      // with a line of sight to him); else a measured CT flash lineup near the bomb, else a pop flash ahead
      const known = this._fresh(5).filter((e) => Math.hypot(e.x - bomb.x, e.y - bomb.y) < 1500)
        .sort((a, c) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(c.x - p.x, c.y - p.y))[0];
      if ((known && this._flashAt(p, known)) || (L ? this._throw(p, 'flash', L, 'retake') : this._popFlashFor(p, bomb))) this.planned.splice(i--, 1);
    }
  }

  // CT info play: a measured CT flash lineup thrown from near here that lands within 1300 u of the forward spot,
  // else a pop flash 250 u past the spot (180 u up). Returns the time of the pop, or null.
  infoFlash(p, spot) {
    const w = this.w;
    if (!this._free(p) || !(p.utility.flash > 0)) return null;
    let best = null;
    for (const L of this.lineups) {
      if (L.kind !== 'flash' || !L.from || Math.hypot(p.x - L.from.x, p.y - L.from.y) > FROM_R) continue;
      if (Math.hypot(L.x - spot.x, L.y - spot.y) > 1300) continue;
      if (!best || (L.per_round_full_buy ?? L.per_round) > (best.per_round_full_buy ?? best.per_round)) best = L;
    }
    let ok;
    if (best) ok = this._throw(p, 'flash', best, 'info');
    else {
      const d = Math.hypot(spot.x - p.x, spot.y - p.y) || 1;
      ok = this._throw(p, 'flash', { x: spot.x + (spot.x - p.x) / d * 250, y: spot.y + (spot.y - p.y) / d * 250, z: spot.z + 180, id: null }, 'info');
    }
    if (!ok) return null;
    return w.t + 0.5 + w.nades.R.flash.fuse;
  }

  // pop flash toward a known enemy: 70% (else 55%, 85%) of the way, 140 u up, line of sight from the pop to him
  _flashAt(p, e) {
    const w = this.w, d = Math.hypot(e.x - p.x, e.y - p.y);
    if (d < 300 || d > 1600) return false;
    for (const f of [0.7, 0.55, 0.85]) {
      const x = p.x + (e.x - p.x) * f, y = p.y + (e.y - p.y) * f, z = p.z + (e.z - p.z) * f + 140;
      if (!w.los(x, y, z, e.x, e.y, e.z + 64, false)) continue;
      return this._throw(p, 'flash', { x, y, z, id: null, spread: 30 }, 'retake');
    }
    return false;
  }

  _popFlashFor(p, toward) {
    const w = this.w, body = w.bodies.get(p.pid);
    let q = body && body.path && body.pathIdx < body.path.length ? body._lookAhead(380) : null;
    if (!q) { const d = Math.hypot(toward.x - p.x, toward.y - p.y) || 1; q = [p.x + (toward.x - p.x) / d * Math.min(380, d), p.y + (toward.y - p.y) / d * Math.min(380, d), p.z]; }
    const z = (q[2] ?? p.z) + 180;
    if (!w.los(p.x, p.y, this._eye(p), q[0], q[1], z, false)) return false;
    return this._throw(p, 'flash', { x: q[0], y: q[1], z, id: null }, 'retake');
  }
}
