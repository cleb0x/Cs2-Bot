// Grenade use of the rule brain (docs/SIM.md "Rule brain: utility"). Frequencies, landing spots, release places
// and timings come from the measured pro lineups (web/data/stats/utility.json `lineups`); every decision reads only
// what the team knows (own players, team memory, the bomb as the team sees it, fires the team knows of).
//
// - Planned lineups [ct-plans, measured]: each lineup is drawn once per round with the share of pro rounds of the same
//   side buy class (T: and the plan's site) in which it was thrown not reactively, at a release time drawn from the
//   pro release times (T execute lineups: relative to the arrival on the site; throws.js drawLineups). At that time
//   the closest teammate who has the grenade and stands near the measured release point (<= 700 u), or has a direct
//   line to the landing point (<= 1300 u), throws it; else it is dropped. Without a flash lineup in the execute, the
//   first player in front pops a flash 380 u ahead on his path. Execute smokes stay in rulebrain.js.
// - Reactive [ct-plans, measured]: each free player holding a flash / HE / molotov throws at the enemy he would throw
//   at (the freshest one he located, 200-2500 u away) with the hazard fitted on pros (throws.js), before and after
//   the plant: a measured lineup landing near that enemy from where he stands, else a direct throw (line of sight);
//   flashes pop 70% of the way, 140 u up.
// - Retake CT: when the retake goes, each CT with a flash flashes within 2 s: at a T the team knows near the bomb,
//   else a measured CT flash lineup near the bomb, else 380 u ahead on his path; a fire on the bomb is smoked out.

import { makeThrowModel, reactiveTarget, reactiveP, teamClass, drawLineups, REACT_KINDS } from './throws.js';   // [ct-plans]
import { viewOf } from './ctplan.js';

const KINDS = ['molotov', 'he', 'flash', 'smoke'];
const FROM_R = 700, DIRECT_R = 1300;
const TICK_DT = 8 / 64;        // the planner runs in the rule brain's team layer at 8 Hz

export class UtilityPlanner {
  constructor(brain) {
    this.b = brain; this.w = brain.w; this.team = brain.team;
    this.rng = brain.rng.fork('utility');
    const U = this.w.ctx.utility;
    this.lineups = U && U.lineups ? U.lineups.filter((l) => l.side === this.team && KINDS.includes(l.kind)) : [];
    this.planned = [];          // { L, t, until, kind, why }
    this.execLineups = [];      // T lineups timed from the arrival on the site, scheduled by planExecute
    // [ct-plans] the measured throw choices (ctplans.json throws); no budget: the inventory limits the throws
    this.TM = this.w.ctx.throwModel || (this.w.ctx.throwModel = makeThrowModel(this.w.ctx.ctplans && this.w.ctx.ctplans.doc));
    this.count = {};
    this.cool = new Map();      // lineup id / key -> t of the last throw
    this.lastThrow = new Map(); // pid -> t
    this.retakeFlash = false;
    this.execPlanned = false;
    this.stats = { thrown: 0, reactive_def: {}, why: {} };
  }

  // ------------------------------------------------------------------ planning
  // [ct-plans] the round's planned lineups: drawn once with the measured share of pro rounds (side buy class, T: the plan's
  // site), at a measured release time (throws.js drawLineups)
  initRound() {
    const w = this.w;
    if (!this.lineups.length || !this.TM) return;
    // CT: the planned throws of the copied pro round, each by the bot who copies its thrower, at his release time, from
    // his release point (ctplans.json setups.library th; the CT set-up and its utility are one plan)
    const C = this.team === 'CT' && this.b.ct ? this.b.ct.copy : null;
    if (C && C.round.th) {
      const byId = new Map(this.lineups.map((L) => [L.id, L]));
      for (const th of C.round.th) {
        const [pro, kind, t, x, y, z, rx, ry, rz, lid] = th;
        if (t < w.t) continue;
        const L0 = lid ? byId.get(lid) : null;
        const L = { ...(L0 || { x, y, z, id: null, spread: null }), from: { x: rx, y: ry, z: rz } };
        this.planned.push({ L, kind, t, until: t + 5, why: 'default', pid: C.byPro.get(pro) ?? null });
      }
      return;
    }
    const cls = teamClass(this.TM, w, this.team);
    const site = this.team === 'T' && this.b.plan ? this.b.plan.site : null;
    this.cls = cls;
    for (const d of drawLineups(this.TM, this.lineups, this.team, cls, site, this.rng, w.t)) {
      if (d.rel != null) this.execLineups.push(d);
      else this.planned.push({ L: d.L, kind: d.L.kind, t: d.t, until: d.t + 5, why: 'default' });
    }
  }

  // T: execute utility for the target site, planned once when the execute phase starts
  planExecute(site, arrive) {
    if (this.execPlanned) return;
    this.execPlanned = true;
    const rng = this.rng;
    // [ct-plans] the execute lineups drawn at the round start, timed from the arrival on the site
    for (const d of this.execLineups) {
      const t = Math.max(this.w.t, arrive + d.rel);
      this.planned.push({ L: d.L, kind: d.L.kind, t, until: t + 4, why: 'execute' });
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
      const p = this._thrower(P.kind, P.L, P.pid);
      if (p && this._throw(p, P.kind, P.L, P.why)) this.planned.splice(i--, 1);
    }
    if (this.team === 'T' && !planted && b.plan.phase === 'execute' && this.popFlashAt != null && w.t >= this.popFlashAt) {
      this.popFlashAt = null;
      if (!this.planned.some((q) => q.kind === 'flash' && q.why === 'execute')) this._popFlash(b.S.siteCenter[b.plan.site]);
    }
    this._reactive(TICK_DT);
    if (planted && this.team === 'CT') this._retake(bomb);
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

  // closest free teammate with the grenade near the lineup's release point, or with a direct throw; a planned throw of the
  // copied pro round goes to the bot who copies its thrower when he has the grenade
  _thrower(kind, L, pid = null) {
    let best = null, bd = Infinity;
    const own = pid != null ? this.w.byPid.get(pid) : null;
    const mates = own && own.alive && own.utility[kind] > 0 ? [own] : this._mates();
    for (const p of mates) {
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
    const sd = L.spread != null ? Math.max(15, L.spread / 1.1774) : 60 + 0.06 * Math.hypot(L.x - p.x, L.y - p.y);
    const tx = L.x + rng.normal(0, sd), ty = L.y + rng.normal(0, sd);
    if (!w.throwGrenade(p, kind, { x: tx, y: ty, z: L.z }, why)) return false;
    this.count[kind] = (this.count[kind] || 0) + 1;
    this.lastThrow.set(p.pid, w.t);
    if (L.id) this.cool.set(L.id, w.t);
    this.stats.thrown++;
    this.stats.why[kind + ':' + why] = (this.stats.why[kind + ':' + why] || 0) + 1;
    // [ct-plans] the pro definition of a reactive throw (validation): it lands within the kind's radius of an enemy the
    // thrower located (information <= 5 s old); counted per round for tools/simulate.mjs
    if (this.TM && this.TM.doc.radius[kind]) {
      const R = this.TM.doc.radius[kind].radius, A = this.TM.doc.info_age_s;
      for (const e of viewOf(w.memory[this.team], p.pid).values()) {
        if (e.dead || e.source === 'none' || w.t - e.t > A || Math.hypot(e.x - tx, e.y - ty) >= R) continue;
        this.stats.reactive_def[kind] = (this.stats.reactive_def[kind] || 0) + 1;
        break;
      }
    }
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

  // [ct-plans] reactive throws: the measured hazard of each free player holding the grenade, on the enemy he would throw
  // at (throws.js); thrown along a measured lineup landing within the kind's reactive radius of him from where the
  // player stands, else directly (line of sight, 300-1300 u); flashes pop 70% of the way, 140 u up (_flashAt)
  _reactive(dt) {
    const w = this.w, TM = this.TM;
    if (!TM || !w.nades) return;
    const mem = w.memory[this.team];
    const teamNades = w.nades.recent.filter((r) => r.team === this.team && w.t - r.t <= 10);
    for (const p of this._mates()) {
      const kinds = REACT_KINDS.filter((k) => p.utility[k] > 0);
      if (!kinds.length || !this._free(p)) continue;
      const R = reactiveTarget(TM, w, this.team, p, viewOf(mem, p.pid), this.lastThrow.get(p.pid) ?? -1e9, teamNades);
      if (!R) continue;
      for (const kind of kinds) {
        if (this.rng() >= reactiveP(TM, kind, R.x, dt)) continue;
        if (this._throwAt(p, kind, R.target)) break;
      }
    }
  }

  _throwAt(p, kind, e) {
    const w = this.w;
    if (kind === 'flash') return this._flashAt(p, e, 'reactive');
    const rad = this.TM.doc.radius[kind].radius;
    let best = null, bd = Infinity;
    for (const L of this.lineups) {
      if (L.kind !== kind || !L.from || Math.hypot(p.x - L.from.x, p.y - L.from.y) > FROM_R) continue;
      const d = Math.hypot(L.x - e.x, L.y - e.y);
      if (d < rad && d < bd) { bd = d; best = L; }
    }
    if (best) return this._throw(p, kind, best, 'reactive');
    const d = Math.hypot(e.x - p.x, e.y - p.y);
    if (d < 300 || !this._direct(p, e.x, e.y, e.z)) return false;
    return this._throw(p, kind, { x: e.x, y: e.y, z: kind === 'he' ? e.z + 20 : e.z, id: null }, 'reactive');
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

  // pop flash toward a known enemy: 70% (else 55%, 85%) of the way, 140 u up, line of sight from the pop to him
  _flashAt(p, e, why = 'retake') {
    const w = this.w, d = Math.hypot(e.x - p.x, e.y - p.y);
    if (d < 300 || d > 1600) return false;
    for (const f of [0.7, 0.55, 0.85]) {
      const x = p.x + (e.x - p.x) * f, y = p.y + (e.y - p.y) * f, z = p.z + (e.z - p.z) * f + 140;
      if (!w.los(x, y, z, e.x, e.y, e.z + 64, false)) continue;
      return this._throw(p, 'flash', { x, y, z, id: null, spread: 30 }, why);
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
