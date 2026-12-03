// Human-like execution of a brain's commands (docs/SIM.md "Body"): steering along nav paths, crosshair
// placement, reaction to appearing enemies, flicks and tracking, trigger discipline, counter-strafing, peeks.
// Brains write `body.cmd`; the world calls `body.update(dt)` every tick and reads `body.out`.
//
// cmd = { intent, goal: {x,y,z}|null, mode: 'run'|'walk'|'crouch', look: {yaw,pitch}|{at:{x,y,z}}|null,
//         dir: {deg, mode}|null (direct movement, learned brain), action: null|'plant'|'defuse',
//         peek: { spot:{x,y,z}, cover:{x,y,z}, kind:'wide'|'jiggle', threat:{x,y,z}, hold:s } | null,
//         holdFire: bool, scope: bool }
// out = { wx, wy, mode, fire: pid|null, use: null|'plant'|'defuse', reload, scope, duck }

import { aimError, aimPoint, wrap180 } from './geom.js';
import { quantileFn } from './rng.js';
import { AimController } from './aim.js';
import { HEAD_Z, CROUCH_DROP, rayPlayers, inaccuracy, weaponMode } from './ballistics.js';
import { inDefuseRange } from './world.js';

const D2R = Math.PI / 180, R2D = 180 / Math.PI, DT = 1 / 64;
const wrap = wrap180;
const AIMED_DEG = 5;              // 'already aimed' / time-to-aim threshold (combat.json time_to_aim_ms)
// crosshair-placement spring (rad/s, critically damped): a 30 deg change of angle is within 5 deg after ~0.22 s
export const PLACE_OMEGA = 15;

// Grenade reactions (docs/SIM.md "Grenade reactions"): the mechanism a player goes through, with every parameter
// measured from the 64 Hz pro data by cs2bot/stats/build_behaviour.py (web/data/stats/behaviour.json,
// flash.mechanism / dodge.mechanism / flash.*_deg|_s knots). A flash is perceived by sight of the projectile or by
// the thrower's call; after a reaction delay (lognormal, fitted with the pops that came first as censoring) the player
// turns away if the blind time he would get with his current view exceeds his tolerance (logistic, fitted jointly);
// early perceivers start the turn the measured lead before the pop; the turn ends the measured angle away from the
// pop point and he turns back the measured delay after it. The thrower knows when his flash pops: no perception
// delay; he turns the measured thrower lead before the pop if the blind time exceeds his own tolerance (logistic fitted
// on pro throwers, flash.thrower). Nobody turns for a pop that would not blind him at all (no line of sight). The same
// delay structure drives a step away from a molotov / HE landing within reach. DEFAULT_REACTIONS mirrors
// behaviour.json (tests/sim_engine.mjs checks it); the world context's `behaviour` (that file) is used when loaded.
export const DEFAULT_REACTIONS = {
  flash: {
    reaction_s: { median: 0.5538, sigma: 1.4479 }, tolerance_blind_s: { a: 3.2264, s: 0.6223 },
    lead_before_pop_s: { p2: 0.1875, p10: 0.2812, p25: 0.3906, p50: 0.5156, p75: 0.7344, p90: 1.0156, p98: 1.5156 },
    theta_after_turn_deg: { p2: 71.2643, p10: 89.7585, p25: 106.7628, p50: 125.4975, p75: 145.2463, p90: 169.4306, p98: 179.7559 },
    turn_back_after_pop_s: { p2: 0, p10: 0, p25: 0.0312, p50: 0.1562, p75: 0.2812, p90: 0.6406, p98: 1.4387 },
    thrower: {
      tolerance_blind_s: { a: 1.3321, s: 2.2429 },
      lead_before_pop_s: { p2: 0.1875, p10: 0.2969, p25: 0.4531, p50: 0.7344, p75: 1.25, p90: 1.5469, p98: 1.625 },
    },
  },
  dodge: { reaction_s: { median: 1.4289, sigma: 1.3631 } },
};
const KN = [[0, 'p2'], [0.1, 'p10'], [0.25, 'p25'], [0.5, 'p50'], [0.75, 'p75'], [0.9, 'p90'], [1, 'p98']];
// reaction model from behaviour.json (or the defaults): lognormal / logistic draws and quantile functions
export function makeReactionModel(B) {
  const F = (B && B.flash && B.flash.mechanism) ? {
    reaction_s: B.flash.mechanism.reaction_s, tolerance_blind_s: B.flash.mechanism.tolerance_blind_s, lead_before_pop_s: B.flash.mechanism.lead_before_pop_s,
    theta_after_turn_deg: B.flash.theta_after_turn_deg, turn_back_after_pop_s: B.flash.turn_back_after_pop_s,
    thrower: B.flash.thrower ? { tolerance_blind_s: B.flash.thrower.tolerance_blind_s, lead_before_pop_s: B.flash.thrower.lead_before_pop_s } : DEFAULT_REACTIONS.flash.thrower,
  } : DEFAULT_REACTIONS.flash;
  const D = (B && B.dodge && B.dodge.mechanism) ? { reaction_s: B.dodge.mechanism.reaction_s } : DEFAULT_REACTIONS.dodge;
  const qf = (q) => quantileFn(KN.map(([u, k]) => [u, q[k]]));
  const logn = (r) => (rng) => r.median * Math.exp(r.sigma * rng.normal(0, 1));
  const logis = (L) => (u) => L.a + L.s * Math.log(Math.max(1e-9, u) / Math.max(1e-9, 1 - u));   // inverse logistic CDF
  return {
    flash: {
      rt: logn(F.reaction_s), tol: logis(F.tolerance_blind_s),
      lead: qf(F.lead_before_pop_s), theta: qf(F.theta_after_turn_deg), back: qf(F.turn_back_after_pop_s),
      selfTol: logis(F.thrower.tolerance_blind_s), selfLead: qf(F.thrower.lead_before_pop_s),
    },
    dodge: { rt: logn(D.reaction_s) },
  };
}
// reach of a molotov / HE for the step away: the fire radius + 40 u, the HE damage radius x 0.7 (as the measurement)
const DODGE_REACH = { he: 250, molotov: { T: 246, CT: 210 } };

export const CORNER_REACH = 8;    // u: a corner of a gait-shaped path counts as reached this close (else 22; docs/SIM.md "Movement")
export const RT_MECH_S = 0.04;   // s, mean simulated mechanical delay (calibration: the realized reaction given aimed / flick matches combat.json)

// Human timing model from combat.json (reaction_ms, time_to_aim_ms). Quantile knots are linear between the
// measured p10..p90; the tails go to 0.6 x p10 and to the 99th percentile of the measured samples.
export function makeHumanModel(combat) {
  const rm = combat.reaction_ms, ta = combat.time_to_aim_ms;
  const s = (rm.samples || []).slice().sort((a, b) => a - b);
  const tail = s.length ? s[Math.min(s.length - 1, Math.floor(0.99 * s.length))] : 1500;
  const knots = (q, hi) => [[0, 0.6 * q.p10], [0.1, q.p10], [0.25, q.p25], [0.5, q.p50], [0.75, q.p75], [0.9, q.p90], [1, Math.max(hi, q.p90)]];
  const rtAimed = quantileFn(knots(rm.quantiles_given_aimed_at_appearance || rm.quantiles, tail));
  const rtFlick = quantileFn(knots(rm.quantiles_given_flick_needed || rm.quantiles, tail));
  const tAim = quantileFn(knots(ta.quantiles_when_not_already_aimed, 1500));
  // The measured reaction includes the mechanical delays the body simulates on top of the drawn time (2-tick
  // perception, the last aim correction, the counter-strafe stop): the drawn decision time is the measured
  // distribution shifted by RT_MECH_S, floored at 0.6 x p10, so the realized reaction comes out like the measured one.
  const shift = (v, q) => Math.max(0.6 * q.p10, v - RT_MECH_S * 1000);
  const qa = rm.quantiles_given_aimed_at_appearance || rm.quantiles, qf = rm.quantiles_given_flick_needed || rm.quantiles;
  return {
    rtAimed: (u) => shift(rtAimed(u), qa) / 1000, rtFlick: (u) => shift(rtFlick(u), qf) / 1000, timeToAim: (u) => tAim(u) / 1000,
    shareAimed: ta.share_already_aimed_at_appearance,
  };
}

// Aim point on an engaged target: the measured crosshair height at the pros' first shots, relative to the head
// centre (aim.json aim_point, standing / crouched targets), on the target's vertical axis; `zOff` overrides the
// height above the feet (the exposed part of a covered target, Body._aimHeight).
export function aimPointOn(tg, model, zOff = null) {
  const duck = tg.duck != null ? tg.duck : (tg.ducking ? 1 : 0);
  if (zOff != null) return [tg.x, tg.y, tg.z + zOff];
  const off = model.aimOffsetStand + (model.aimOffsetCrouch - model.aimOffsetStand) * duck;
  return [tg.x, tg.y, tg.z + HEAD_Z - CROUCH_DROP * duck + off];
}

export class Body {
  constructor(world, p) {
    this.w = world; this.p = p;
    this.rng = world.rng.body.fork('body' + p.pid);
    this.hm = world.ctx.human;
    this.cmd = { intent: 'hold', goal: null, mode: 'run', look: null, dir: null, action: null, peek: null };
    this.out = { wx: 0, wy: 0, mode: 'run', fire: null, use: null, reload: false, scope: false };
    // path following
    this.path = null; this.pathAreas = null; this.pathIdx = 0; this.pathGoal = null; this.arrived = false; this.lastReplan = -1;
    this.progT = 0; this.progD = Infinity;
    // aim state: angular velocity per axis of the free crosshair; the engaged crosshair is the aim controller
    // (aim.js, measured from pro view angles)
    this.yv = 0; this.pv = 0;
    this.am = world.ctx.aimModel;
    this.aim = new AimController(this.am, this.rng.fork('aim'));
    this.aimPrev = null; this.aimZ = null; this.aimCheck = -1e9;
    // the trigger's inputs: the view at the start of the tick and the crosshair error to the aim point (units at the
    // target) on this and the previous tick
    this.prevView = null; this.errNow = null; this.errPrev = null; this.errTarget = null;
    // engagement
    this.react = new Map();          // enemy pid -> { appear, notice, ready, aimed }
    this.target = null; this.lost = null;
    // the trigger (docs/SIM.md "Body", trigger): pull = the trigger is down (bullets at the cycle time while it stays
    // down); shotPlan = a pull decided while moving, waiting for the measured stop-to-shot time; tail = the trigger
    // still down after the target died or went out of sight, until the measured release delay
    this.pull = null; this.shotPlan = null; this.tail = null; this.lastShotT = -1e9;
    this.strafe = null; this.strafeSide = 1; this.strafeEnd = -1e9;
    this.peekState = null;
    this.hurtBy = null;
    this.flashedAt = -1e9;
    this.nadePlans = [];             // perceived grenades in flight: reactions in progress
    this.avoidFlash = null; this.dodge = null; this.fastUntil = -1;
    this.fireEpoch = 0;
    this.log = { reactions: [] };
  }

  // ---------------------------------------------------------------- events from the world
  onAppear(e) {
    const w = this.w, p = this.p, tg = w.byPid.get(e);
    if (!tg) return;
    const [x, y, z] = aimPoint(tg);
    const yawErr = Math.abs(wrap(Math.atan2(y - p.y, x - p.x) * R2D - p.yaw));
    const u = this.rng();
    let r;
    if (yawErr < AIMED_DEG) {
      // already aimed: the pre-aimed adjustment starts after min(0.55 x the measured reaction given aimed, 0.16 s)
      const rt = this.hm.rtAimed(u);
      r = { appear: w.t, aimed: true, notice: w.t + Math.min(rt * 0.55, 0.16), amp: yawErr };
    } else {
      // a flick is needed: the crosshair starts moving after the measured onset delay (aim.json flick.joint_timing).
      // A crosshair already turning toward the enemy faster than the measured submovement threshold (60 deg/s, the
      // 'moving toward' case of aim.json) keeps going: no onset delay.
      const eh = wrap(p.yaw - Math.atan2(y - p.y, x - p.x) * R2D), ev = p.pitch + Math.atan2(z - w.eye(p), Math.hypot(x - p.x, y - p.y)) * R2D;
      const toward = -(this.yv * eh + this.pv * ev) / Math.max(1e-6, Math.hypot(eh, ev));
      if (toward > this.am.vOn) r = { appear: w.t, aimed: false, notice: w.t, amp: yawErr };
      else r = { appear: w.t, aimed: false, notice: w.t + this.am.timing(this.rng).onset, amp: yawErr };
    }
    // the trigger: ready to shoot the measured readiness time after the appearance (aim.json trigger, per case); from
    // then on the trigger hazard of the actual crosshair error decides the moment (_trigger)
    const wr = w.weapon(p);
    r.ready = w.t + this.am.readiness(r.aimed, this.rng, wr ? wr.category : null);
    this.react.set(e, r);
  }

  onHurt(attackerPid) { this.hurtBy = { pid: attackerPid, t: this.w.t }; }

  onFlash(dur) { this.flashedAt = this.w.t; this.flashDur = dur; }

  // A grenade in flight was perceived (grenades.js _perceive): by sight of the projectile or, for a flash of the own
  // team, by the call. Draw the reaction from the measured distributions; nothing happens before the delay is over.
  onNadePerceived(g, how) {
    const w = this.w, R = this.reactions || (this.reactions = w.ctx.reactions || (w.ctx.reactions = makeReactionModel(w.ctx.behaviour)));
    if (g.kind === 'flash' && g.by === this.p.pid) {
      // his own flash: he knows when it pops, so no perception delay; the turn starts the thrower lead before the pop
      const F = R.flash;
      this.nadePlans.push({ g, how: 'own', kind: 'flash', t: Math.max(w.t, g.t_det - F.selfLead(this.rng())), tol: F.selfTol(this.rng()), theta: F.theta(this.rng()), back: F.back(this.rng()) });
    } else if (g.kind === 'flash') {
      const F = R.flash;
      const rt = F.rt(this.rng), lead = F.lead(this.rng());
      this.nadePlans.push({ g, how, kind: 'flash', t: Math.max(w.t + rt, g.t_det - lead), tol: F.tol(this.rng()), theta: F.theta(this.rng()), back: F.back(this.rng()) });
    } else if (how === 'sight' && (g.kind === 'he' || g.kind === 'molotov')) {
      this.nadePlans.push({ g, how, kind: 'dodge', t: w.t + R.dodge.rt(this.rng) });
    }
  }

  // reactions whose delay is over: a turn away from a flash that would blind him (more than his tolerance) or a step
  // away from a molotov / HE landing within reach; a player in a fight keeps fighting
  _nadeReactions() {
    if (!this.nadePlans.length) return;
    const w = this.w, p = this.p;
    for (const pl of this.nadePlans) {
      if (pl.done || w.t < pl.t) continue;
      const g = pl.g;
      if (w.t >= g.t_det) { pl.done = true; continue; }             // popped
      if (pl.kind === 'flash') {
        // from the reaction on until the pop: turn away once the view would give a blind above his tolerance (the
        // view he has now; _desiredAngles also keeps him from turning into it); a player in a fight keeps fighting
        if (this.target == null && this._flashWouldBlind(pl, p.yaw, p.pitch)) this._startAvoid(pl);
        continue;
      }
      // molotov / HE: one decision when the delay is over
      pl.done = true;
      if (this.target != null || p.planting || p.defusing || this.cmd.urgent) continue;
      const reach = g.kind === 'he' ? DODGE_REACH.he : DODGE_REACH.molotov[g.team];
      if (Math.hypot(p.x - g.x, p.y - g.y) > reach || Math.abs(p.z - g.z) > 150) continue;
      this.dodge = { x: g.x, y: g.y, reach: reach + 30, until: g.t_det + 0.3 };
    }
    this.nadePlans = this.nadePlans.filter((pl) => !pl.done);
  }

  // the blind time this flash would give with the view (yaw, pitch) is above the plan's tolerance (and above 0: a pop
  // without line of sight never makes him turn)
  _flashWouldBlind(pl, yaw, pitch) {
    const dur = this.w.nades.flashDuration(this.p, pl.g, yaw, pitch);
    return dur > 0 && dur >= pl.tol;
  }

  // turn so that the pop point ends `theta` deg off the view, on the nearer side (keep the view if already further);
  // hold it until the pop + the measured turn-back delay
  _startAvoid(pl) {
    const p = this.p, g = pl.g;
    const yawTo = Math.atan2(g.y - p.y, g.x - p.x) * R2D;
    const rel = wrap(p.yaw - yawTo);
    this.avoidFlash = { yaw: Math.abs(rel) >= pl.theta ? p.yaw : wrap(yawTo + (rel >= 0 ? 1 : -1) * pl.theta), until: g.t_det + pl.back, g, prev: p.yaw };
    pl.done = true;
  }

  shotIndexInPull() {
    this.lastShotT = this.w.t;
    if (!this.pull) return 1;
    this.pull.fired++;
    return this.pull.fired;
  }

  // ---------------------------------------------------------------- per tick
  update(dt) {
    const w = this.w, p = this.p, out = this.out;
    out.fire = null; out.fireView = null; out.use = null; out.reload = false; out.wx = 0; out.wy = 0; out.duck = false;
    this.prevView = { yaw: p.yaw, pitch: p.pitch };
    out.mode = this.cmd.mode || 'run';
    out.scope = !!this.cmd.scope;
    this._engagement();
    this._nadeReactions();
    // an enemy shows up while the grenade is still in hand: keep it and take the gun back
    const th = this.p.throwing;
    if (th && this.target != null && w.t < th.release - 0.15) w.nades.abortThrow(this.p);
    this._aim(dt);
    this._movement();
    if (w.ctx.gait) w.ctx.gait.drive(this);          // measured speed / stance control (gait.js, docs/SIM.md "Movement")
    // snipers move unscoped and scope when they stand (a scoped walk is too slow to beat friction: 52 u/s wish)
    if (out.scope && (out.wx || out.wy)) out.scope = false;
    this._trigger();
    this._weaponHousekeeping();
  }

  // pick the target among enemies this player currently sees (never anything else: no wallhack)
  _engagement() {
    const w = this.w, p = this.p;
    const vis = w.sees.get(p.pid) || new Set();
    if (this.target != null && !vis.has(this.target)) {
      // where he last saw him (the position at the last tick the target was in his sight, not where he is now)
      const tg = w.byPid.get(this.target), at = this.targetSeenAt;
      if (tg && tg.alive && at && at.pid === this.target) this.lost = { pid: this.target, x: at.x, y: at.y, z: at.z, t: w.t };
      else this.lost = null;
      this._releaseTail('lost');
      this.target = null; this.pull = null; this.shotPlan = null; this._endStrafe();
    }
    if (this.target != null) {
      const tg = w.byPid.get(this.target);
      if (!tg || !tg.alive) { this._releaseTail('kill'); this.target = null; this.pull = null; this.shotPlan = null; this.lost = null; this._endStrafe(); }
    }
    if (this.target == null && vis.size) {
      let best = null, bs = Infinity;
      const ex = p.x, ey = p.y, ez = w.eye(p);
      for (const e of vis) {
        let r = this.react.get(e);
        if (!r) { this.onAppear(e); r = this.react.get(e); }
        if (w.t < r.notice) continue;          // not perceived yet
        const tg = w.byPid.get(e);
        const [x, y, z] = aimPoint(tg);
        const s = aimError(p, ex, ey, ez, x, y, z) + Math.hypot(x - ex, y - ey) / 150;
        if (s < bs) { bs = s; best = e; }
      }
      if (best != null) {
        this.target = best; this.lost = null; this._endStrafe();
        const tg = w.byPid.get(best);
        // the aim controller plans the primary flick from the crosshair's offset to the aim point (aim.js), on the
        // exposed part of the target
        this.aimZ = this._aimHeight(tg); this.aimCheck = w.tick;
        const [ty, tp] = this._aimAngles(tg);
        const oh = wrap(p.yaw - ty) * Math.cos(tp * D2R), ov = p.pitch - tp;
        this.aim.engage(w.t, oh, ov, Math.hypot(tg.x - p.x, tg.y - p.y));
        this.aimPrev = ty;
      }
    }
    if (this.target != null) { const tg = w.byPid.get(this.target); this.targetSeenAt = { pid: this.target, x: tg.x, y: tg.y, z: tg.z }; }
  }

  // the brain's view target, unless it would look into a flash the player knows is about to pop (a due flash plan):
  // then he turns away from it instead (_startAvoid)
  _desiredAngles() {
    const d = this._desiredAngles0();
    if (d.engage || d.fast || this.p.throwing || !this.nadePlans.length) return d;
    const w = this.w;
    for (const pl of this.nadePlans) {
      if (pl.kind !== 'flash' || pl.done || w.t < pl.t || w.t >= pl.g.t_det) continue;
      if (this._flashWouldBlind(pl, d.ang[0], d.ang[1])) { this._startAvoid(pl); return { ang: [this.avoidFlash.yaw, 0], engage: false, fast: true }; }
    }
    return d;
  }

  _desiredAngles0() {
    const w = this.w, p = this.p, ez = w.eye(p);
    const angTo = (x, y, z) => [Math.atan2(y - p.y, x - p.x) * R2D, -Math.atan2(z - ez, Math.hypot(x - p.x, y - p.y)) * R2D];
    if (p.throwing) { const g = p.throwing.target; return { ang: angTo(g.x, g.y, g.z), engage: false }; }
    if (this.avoidFlash) {
      // the turn away and, right after the pop + the measured delay, the turn back (a flick, as fast as the turn away)
      if (this.target == null && w.t < this.avoidFlash.until) return { ang: [this.avoidFlash.yaw, 0], engage: false, fast: true };
      this.restYaw = this.avoidFlash.prev;   // without another look target he returns to the view he had
      this.avoidFlash = null; this.fastUntil = w.t + 0.3;
    }
    if (this.target != null) {
      const tg = w.byPid.get(this.target);
      const [x, y, z] = aimPoint(tg);
      return { ang: angTo(x, y, z), engage: true };
    }
    if (this.lost && w.t - this.lost.t < 1.0) return { ang: angTo(this.lost.x, this.lost.y, this.lost.z + 56), engage: false };
    // turn toward a hit from an unseen attacker if the team knows where the shot came from (shot sound)
    if (this.hurtBy && w.t - this.hurtBy.t < 1.2 && this.hurtBy.pid != null) {
      const e = w.memory[p.team].view(p.pid).get(this.hurtBy.pid);   // [team-decisions] his own knowledge
      if (e && w.t - e.t < 1.5) return { ang: angTo(e.x, e.y, e.z + 56), engage: false };
    }
    const lk = this.cmd.look;
    if (lk || (this.path && this.pathIdx < this.path.length)) this.restYaw = null;
    if (lk && lk.at) {
      // tapping the keys while holding an area (gait.js shuffle), the view stays on the line from the hold spot: no
      // re-aim for the parallax of a few units (docs/SIM.md "Movement")
      const o = this.gait && this.gait.sh ? this.gait.sh.goal : null;
      if (o) return { ang: [Math.atan2(lk.at.y - o.y, lk.at.x - o.x) * R2D, -Math.atan2((lk.at.z ?? p.z) + 56 - ez, Math.hypot(lk.at.x - o.x, lk.at.y - o.y)) * R2D], engage: false };
      return { ang: angTo(lk.at.x, lk.at.y, (lk.at.z ?? p.z) + 56), engage: false };
    }
    if (lk && lk.yaw != null) return { ang: [lk.yaw, lk.pitch ?? 0], engage: false };
    // default: look along the path, ~300 u ahead
    if (this.path && this.pathIdx < this.path.length) {
      const q = this._lookAhead(300);
      if (q) return { ang: angTo(q[0], q[1], q[2] + 56), engage: false };
    }
    return { ang: [this.restYaw ?? p.yaw, 0], engage: false };
  }

  // angles (yaw, pitch) from this player's eye to the aim point on a target
  _aimAngles(tg) {
    const p = this.p, ez = this.w.eye(p);
    const [x, y, z] = aimPointOn(tg, this.am, this.aimZ);
    return [Math.atan2(y - p.y, x - p.x) * R2D, -Math.atan2(z - ez, Math.hypot(x - p.x, y - p.y)) * R2D];
  }

  // Height of the aim point above the target's feet: the measured aim height when that point is in line of sight
  // (null), else the head centre or the chest centre, whichever is exposed (a player aims at what he can see; the
  // map mesh decides, smokes ignored). Checked when the target is picked and every 8 ticks.
  _aimHeight(tg) {
    const w = this.w, p = this.p, ez = w.eye(p);
    const duck = tg.ducking ? 1 : 0;
    const [x, y, z] = aimPointOn(tg, this.am);
    if (w.los(p.x, p.y, ez, x, y, z)) return null;
    for (const zz of [HEAD_Z - CROUCH_DROP * duck, 48 - CROUCH_DROP * duck]) if (w.los(p.x, p.y, ez, tg.x, tg.y, tg.z + zz)) return zz;
    return null;
  }

  // engaged crosshair: aim point + the controller's offset (flicks, corrections, tracking noise and lag) - the
  // measured recoil compensation x the bullet punch (the eye is pulled against the recoil)
  _aimEngaged(dt) {
    const w = this.w, p = this.p;
    const tg = w.byPid.get(this.target);
    if (w.tick - this.aimCheck >= 8) {
      // the exposed part changed (the target stepped out of / behind cover): re-aim with a corrective submovement
      this.aimCheck = w.tick;
      const z0 = this.aimZ, z1 = this._aimHeight(tg);
      if (z1 !== z0) {
        const [y0, p0] = this._aimAngles(tg);
        this.aimZ = z1;
        const [y1, p1] = this._aimAngles(tg);
        this.aim.shift(w.t, wrap(y0 - y1) * Math.cos(p1 * D2R), p0 - p1);
        if (this.aimPrev != null) this.aimPrev += wrap(y1 - y0);
      }
    }
    const [ty, tp] = this._aimAngles(tg);
    const om = this.aimPrev == null ? 0 : wrap(ty - this.aimPrev) / dt;
    this.aimPrev = ty;
    const o = this.aim.update(w.t, dt, om, Math.hypot(tg.x - p.x, tg.y - p.y));
    const g = w.guns ? w.guns.get(p.pid) : null;
    const bp = g ? g.bulletPunch() : { pitch: 0, yaw: 0 };
    const c = Math.max(0.2, Math.cos(tp * D2R));
    p.yaw = wrap(ty + o.h / c - this.am.compH * bp.yaw);
    p.pitch = Math.max(-89, Math.min(89, tp + o.v - this.am.compV * bp.pitch));
    this.yv = 0; this.pv = 0;
    // the crosshair error to the aim point in units at the target (the trigger hazard's input, as measured)
    const upd = Math.max(Math.hypot(tg.x - p.x, tg.y - p.y), 50) * D2R;
    this.errPrev = this.errTarget === this.target ? this.errNow : null;
    this.errNow = { h: wrap(p.yaw - ty) * Math.cos(tp * D2R) * upd, v: (p.pitch - tp) * upd };
    this.errTarget = this.target;
  }

  _aim(dt) {
    const w = this.w, p = this.p;
    // the view target first (it runs the grenade-reaction state of the behaviour model), then the engaged crosshair
    // (aim.js) or the free crosshair spring
    const d = this._desiredAngles();
    if (this.target != null && !p.throwing) { this._aimEngaged(dt); return; }
    this.aimPrev = null;
    const { ang, engage } = d;
    const fast = d.fast || w.t < this.fastUntil;
    let [ty, tp] = ang;
    // critically damped spring: fast turns (omega 22), crosshair placement (PLACE_OMEGA) otherwise
    const om = engage || fast ? 22 : PLACE_OMEGA;
    const maxRate = engage || fast ? 900 : 540;
    const ey = wrap(ty - p.yaw), ep = tp - p.pitch;
    this.yv += (om * om * ey - 2 * om * this.yv) * dt;
    this.pv += (om * om * ep - 2 * om * this.pv) * dt;
    this.yv = Math.max(-maxRate, Math.min(maxRate, this.yv));
    this.pv = Math.max(-maxRate, Math.min(maxRate, this.pv));
    p.yaw = wrap(p.yaw + this.yv * dt);
    p.pitch = Math.max(-89, Math.min(89, p.pitch + this.pv * dt));
  }

  // ---------------------------------------------------------------- movement
  setGoal(goal) {
    const g = this.pathGoal;
    if (!goal) { this.path = null; this.pathAreas = null; this.pathGoal = null; this.arrived = false; return; }
    if (g && (g.x - goal.x) ** 2 + (g.y - goal.y) ** 2 < 32 * 32 && Math.abs((g.z ?? 0) - (goal.z ?? 0)) < 60 && this.path) return;
    this._plan(goal);
  }

  _plan(goal) {
    const w = this.w, p = this.p;
    // fires the team knows about cost 12x per area crossed: paths go around them when there is a way
    const G = w.nades;
    this.fireEpoch = G.epoch[p.team];
    let opts;
    const fires = G.knownFires(p.team);
    if (fires && fires.length) {
      const blocked = new Set();
      for (const f of fires) for (const a of f.areas) blocked.add(a);
      opts = { cost: (ai) => (blocked.has(ai) ? 12 : 1) };
    }
    let path = w.nav.findPath({ x: p.x, y: p.y, z: p.z, ai: p.ai }, goal, opts);
    if (path && w.ctx.gait) path = w.ctx.gait.shapePath(this, path);   // measured corner clearance (gait.js)
    this.pathGoal = { x: goal.x, y: goal.y, z: goal.z };
    this.lastReplan = w.t;
    this.progT = w.t; this.progD = Infinity;
    if (!path) { this.path = null; this.pathAreas = null; this.arrived = false; return; }
    this.path = path.pts; this.pathIdx = 1; this.arrived = false; this.pathLen = path.length;
    this.pathShaped = !!path.shaped;       // corners placed by the gait (its measured line, no extra corner blend)
    this.pathAreas = new Set(path.areas);
  }

  remainingPath() {
    if (!this.path) return 0;
    const p = this.p;
    let d = 0, x = p.x, y = p.y;
    for (let i = this.pathIdx; i < this.path.length; i++) { d += Math.hypot(this.path[i][0] - x, this.path[i][1] - y); x = this.path[i][0]; y = this.path[i][1]; }
    return d;
  }

  _lookAhead(dist) {
    const p = this.p;
    let x = p.x, y = p.y, left = dist;
    for (let i = this.pathIdx; i < this.path.length; i++) {
      const q = this.path[i], L = Math.hypot(q[0] - x, q[1] - y);
      if (L >= left) { const f = left / L; return [x + (q[0] - x) * f, y + (q[1] - y) * f, q[2]]; }
      left -= L; x = q[0]; y = q[1];
    }
    const last = this.path[this.path.length - 1];
    if (Math.hypot(last[0] - p.x, last[1] - p.y) < 40) return null;
    return last;
  }

  // wish direction toward the path (with a gentle corner blend), or null when arrived
  _steer(stopDist = 8) {
    const w = this.w, p = this.p;
    if (!this.path) return null;
    if (this.pathIdx >= this.path.length) { this.arrived = true; return null; }
    while (this.pathIdx < this.path.length - 1) {
      const q = this.path[this.pathIdx];
      const dq = Math.hypot(q[0] - p.x, q[1] - p.y);
      // a corner is passed within CORNER_REACH, or once the player is beyond the line through it across the incoming
      // leg (so a corner the gait pushed out is really swung round, docs/SIM.md "Movement")
      const pr = this.path[this.pathIdx - 1];
      const passed = this.pathShaped && pr && dq < 60 && (p.x - q[0]) * (q[0] - pr[0]) + (p.y - q[1]) * (q[1] - pr[1]) > 0;
      if (dq < (this.pathShaped ? CORNER_REACH : 22) || passed) this.pathIdx++;
      else break;
    }
    const q = this.path[this.pathIdx];
    const last = this.pathIdx >= this.path.length - 1;
    const dx = q[0] - p.x, dy = q[1] - p.y, d = Math.hypot(dx, dy);
    if (last) {
      // stop: release keys once friction alone stops us at the goal (v^2 / (2 * decel), decel ~ friction * v)
      const sp = w.speed(p);
      const brake = sp * sp / (2 * Math.max(80, sp) * w.mv.friction) + 2;
      if (d <= Math.max(stopDist, brake)) { this.arrived = d <= stopDist + 24; return null; }
    }
    // progress watchdog: replan if we have not got closer to the next corner for 1.5 s
    if (d < this.progD - 4) { this.progD = d; this.progT = w.t; }
    else if (w.t - this.progT > 1.5 && this.pathGoal) { this._plan(this.pathGoal); return null; }
    let wx = dx / d, wy = dy / d;
    if (!last && d < 70 && !this.pathShaped) {
      const n = this.path[this.pathIdx + 1];
      const nx = n[0] - q[0], ny = n[1] - q[1], nl = Math.hypot(nx, ny) || 1;
      const k = (1 - d / 70) * 0.6;
      wx += nx / nl * k; wy += ny / nl * k;
    }
    this.arrived = false;
    return [wx, wy];
  }

  _movement() {
    const w = this.w, p = this.p, out = this.out, cmd = this.cmd;
    let wish = null;
    if (cmd.action === 'plant' || cmd.action === 'defuse') {
      const busy = cmd.action === 'plant' ? p.planting : p.defusing;
      if (busy || this._atActionSpot()) {
        out.use = cmd.action; wish = this._counterStrafe(0);
        wish = this._fireAvoid(wish);
        this._setWish(wish); return;
      }
    }
    if (cmd.peek && !cmd.peek.done) wish = this._peek();
    else if (cmd.dir) {
      const r = cmd.dir.deg * D2R;
      wish = cmd.dir.deg == null ? null : [Math.cos(r), Math.sin(r)];
      out.mode = cmd.dir.mode || out.mode;
    } else if (cmd.goal) {
      if (this.path && this.pathGoal && this.fireEpoch !== w.nades.epoch[p.team]) this._plan(this.pathGoal);
      this.setGoal(w.ctx.gait ? w.ctx.gait.goalFor(this) : cmd.goal);   // a post-kill re-position may replace it (gait.js)
      wish = this._steer(cmd.stopDist ?? 8);
    }
    wish = this._fireAvoid(wish);
    if (this.dodge) {
      // step straight away from the landing point until out of reach (or 0.3 s after the landing)
      const dx = p.x - this.dodge.x, dy = p.y - this.dodge.y, L = Math.hypot(dx, dy) || 1;
      if (w.t > this.dodge.until || L > this.dodge.reach || this.target != null) this.dodge = null;
      else { wish = [dx / L, dy / L]; this.out.mode = 'run'; }
    }
    // the trigger layer may override: a counter-strafe while a decided shot waits for the stop (shotPlan) and while the
    // trigger is down (unless the pull started without a stop), strafes between pulls
    if (this.target != null && (this.shotPlan || (this.pull && !this.pull.moving))) {
      wish = this._counterStrafe(0);
    } else if (this.target != null && !this.pull && this._wantsStrafe()) {
      wish = this._strafe();
    } else if (!wish) {
      wish = this._counterStrafe(0);
    }
    this._setWish(wish);
  }

  _setWish(wish) { if (wish) { this.out.wx = wish[0]; this.out.wy = wish[1]; } }

  // the closest straight-line walkable way out of a fire (16 directions), preferring the current direction of travel
  _fireExit(f, wish) {
    const w = this.w, p = this.p, G = w.nades;
    if (this.exit && this.exit.fire === f.id && w.t < this.exit.until && Math.hypot(this.exit.x - p.x, this.exit.y - p.y) > 12) return this.exit;
    const r = G.fireRadius(f) + 30;
    let best = null, bs = Infinity;
    for (let k = 0; k < 16; k++) {
      const a = k * Math.PI / 8, cx = Math.cos(a), cy = Math.sin(a);
      for (const L of [60, 120, 200, 300, 420]) {
        const x = p.x + cx * L, y = p.y + cy * L;
        if ((x - f.x) ** 2 + (y - f.y) ** 2 < r * r) continue;
        const wk = w.nav.walkable(p.ai, p.x, p.y, x, y);
        if (!wk.ok) break;
        const s = L - (wish ? 60 * (cx * wish[0] + cy * wish[1]) : 0);
        if (s < bs) { bs = s; best = { x: wk.x, y: wk.y, fire: f.id, until: w.t + 0.6 }; }
        break;
      }
    }
    this.exit = best;
    return best;
  }

  // Known fires (team knowledge): step out of one, and wait in front of one that lies on the path ahead,
  // unless the brain marks the move as urgent (clock) or a defuse is in its last second.
  _fireAvoid(wish) {
    const w = this.w, p = this.p, G = w.nades;
    const fires = G.knownFires(p.team);
    if (!fires.length || this.cmd.urgent) return wish;
    for (const f of fires) {
      if (!G.inFire(f, p.x, p.y, p.z, 10)) continue;
      if (p.defusing && w.t - p.defuse_start > p.defuse_needed - 1) return wish;
      this.out.use = null; this.out.mode = 'run';
      this.waitingFire = f.id;
      const e = this._fireExit(f, wish);
      return e ? [(e.x - p.x) / (Math.hypot(e.x - p.x, e.y - p.y) || 1), (e.y - p.y) / (Math.hypot(e.x - p.x, e.y - p.y) || 1)] : wish;
    }
    if (this.path && this.pathIdx < this.path.length) {
      const q = this._lookAhead(110) || this.path[this.path.length - 1];
      for (const f of fires) {
        if (G.inFire(f, q[0], q[1], q[2] ?? p.z, 28)) { this.waitingFire = f.id; return this._counterStrafe(0); }
      }
    }
    this.waitingFire = null;
    return wish;
  }

  // input that brings speed below `thr` fast: press against the velocity, then release
  _counterStrafe(thr) {
    const p = this.p, sp = Math.hypot(p.vx, p.vy);
    if (sp <= Math.max(thr, 0.5) || sp < 25) return null;
    return [-p.vx / sp, -p.vy / sp];
  }

  _atActionSpot() {
    const w = this.w, p = this.p;
    if (this.cmd.action === 'plant') return p.has_bomb && !!w.ctx.spots.plantSite(p.x, p.y, p.z) && (!this.path || this.arrived || this.remainingPath() < 24);
    const b = w.bomb;
    return b.state === 'planted' && inDefuseRange(p, b);     // the world's defuse range (one rule, world.js)
  }

  // Strafes between pulls: a strafe starts at the measured rate per second of between-pull time after the first pull
  // at this target (aim.json pulls.strafes_between_pulls, all pro engagements) and lasts the measured key-hold time;
  // across the line of fire, the other way when the previous strafe ended less than 0.5 s ago (A-D-A-D); not while
  // planting, defusing or on an urgent move
  _wantsStrafe() {
    const w = this.w, p = this.p;
    if (this.cmd.action || this.cmd.urgent || p.planting || p.defusing) return false;
    if (this.strafe && w.t < this.strafe.until) return true;
    this._endStrafe();
    const r = this.react.get(this.target), wpn = w.weapon(p);
    if (!r || !r.pulls || !wpn || this.shotPlan || this.tail) return false;
    const rate = this.am.strafeRate ? this.am.strafeRate(wpn.category) : 0;
    if (this.rng() >= 1 - Math.exp(-rate * DT)) return false;
    const tg = w.byPid.get(this.target);
    this.strafeSide = w.t - this.strafeEnd < 0.5 ? -this.strafeSide : (this.rng() < 0.5 ? 1 : -1);
    const ang = Math.atan2(tg.y - p.y, tg.x - p.x) + this.strafeSide * Math.PI / 2;
    this.strafe = { dx: Math.cos(ang), dy: Math.sin(ang), until: w.t + this.am.strafeDuration(wpn.category, this.rng()) };
    return true;
  }

  _strafe() { return this.strafe ? [this.strafe.dx, this.strafe.dy] : null; }

  // a strafe ends when its key-hold time is over (at that time) or when a pull, a decided shot or a target change
  // takes over (now); the end time sets the A-D-A-D alternation of the next strafe
  _endStrafe() { if (this.strafe) { this.strafeEnd = Math.min(this.w.t, this.strafe.until); this.strafe = null; } }

  // peek primitive: out to the spot (wide: run past the edge; jiggle: touch it and come back), hold, back
  _peek() {
    const w = this.w, p = this.p, pk = this.cmd.peek;
    if (!this.peekState || this.peekState.ref !== pk) this.peekState = { ref: pk, phase: 'out', t: w.t };
    const st = this.peekState;
    const at = (q, r) => Math.hypot(q.x - p.x, q.y - p.y) < r;
    if (st.phase === 'out') {
      this.setGoal(pk.spot);
      const wish = this._steer(6);
      if (at(pk.spot, 14) || this.target != null || w.t - st.t > 2.5) { st.phase = 'hold'; st.t = w.t; }
      this.out.mode = pk.mode || 'run';                // measured peek profile (gait.js peekPlan), else run
      if (pk.mode === 'crouch') this.out.duck = true;
      return wish;
    }
    if (st.phase === 'hold') {
      const hold = pk.kind === 'jiggle' ? (pk.dwell ?? 0.06) : (pk.hold ?? 0.9);
      if (this.target != null) st.t = Math.max(st.t, w.t - hold + 0.4);
      if (w.t - st.t > hold) { st.phase = pk.cover ? 'back' : 'done'; st.t = w.t; }
      return null;
    }
    if (st.phase === 'back') {
      this.setGoal(pk.cover);
      const wish = this._steer(6);
      if (at(pk.cover, 16) || w.t - st.t > 2.5) { st.phase = 'done'; }
      return wish;
    }
    pk.done = true;
    return null;
  }

  // ---------------------------------------------------------------- trigger discipline
  _trigger() {
    const w = this.w, p = this.p, out = this.out;
    if (p.throwing) return;
    const gunOk = () => w.cb.isGun(p.weapon_id) && !p.reloading && (p.ammo[p.weapon_id]?.clip ?? 0) > 0;
    if (this.target == null && this.tail && !this.cmd.holdFire && !p.planting && !p.defusing) {
      // the trigger stays down after the target died or went out of sight until the measured release delay
      if (w.t >= this.tail.until || !gunOk()) this.tail = null;
      else if (w.t + 1e-9 >= p.next_fire) { out.fire = -1; out.fireView = this._subtickView(this.rng()); }
      return;
    }
    if (this.target == null || this.cmd.holdFire || p.planting || p.defusing) { if (this.target == null) { this.pull = null; this.shotPlan = null; } return; }
    const r = this.react.get(this.target);
    if (!r || w.t < r.notice) return;
    const tg = w.byPid.get(this.target);
    const ex = p.x, ey = p.y, ez = w.eye(p);
    const dist = Math.hypot(tg.x - ex, tg.y - ey, tg.z + 48 - ez), hd = Math.hypot(tg.x - ex, tg.y - ey);
    const wpn = w.weapon(p);
    if (!wpn || !w.cb.isGun(p.weapon_id)) return;
    const cat = wpn.category;
    if (!gunOk()) { this.pull = null; this.shotPlan = null; return; }
    if (this.pull) {
      // the trigger is down: a bullet every cycle while it stays down (decided at each bullet, _bullet)
      if (w.t + 1e-9 >= p.next_fire) {
        if (!this.pull.cont) { this.pull = null; return; }
        if (!this._mateInLine(dist)) this._bullet(cat, hd, this._subtickView(this.rng()));
      }
      return;
    }
    if (this.shotPlan) {
      // decided while moving: the stop input went in, the shot follows after the measured stop-to-shot time
      if (w.t >= this.shotPlan.at && w.t + 1e-9 >= p.next_fire && !this._mateInLine(dist)) {
        this.shotPlan = null; this._endStrafe();
        this.pull = { fired: 0, t0: w.t, cont: true, moving: false };
        r.pulls = (r.pulls || 0) + 1;
        this._bullet(cat, hd, this._subtickView(this.rng()));
      }
      return;
    }
    // the trigger is up: the measured hazard of pulling it on this tick (aim.json trigger for the first pull at this
    // target once the readiness time has passed, aim.json repull for the next ones, by the time since the last shot)
    if (w.t + 1e-9 < p.next_fire || !this.errNow) return;
    let hz;
    if (!r.pulls) {
      if (w.t < r.ready) return;
      hz = this._pullHazard(cat, hd, null);
    } else {
      const tau = w.t - this.lastShotT;
      if (tau * 64 <= 1.5 * wpn.cycle_time * 64 + 1) return;
      hz = this._pullHazard(cat, hd, tau);
    }
    if (this.rng() >= hz.p || this._mateInLine(dist)) return;
    // decided: a moving player (above 34% of his max speed) stops first, with the measured stop-to-shot time, or
    // shoots without stopping (the measured share that still pushes the keys at the shot)
    if (w.speed(p) > 0.34 * w.maxSpeed(p) && this.am.stopPlan) {
      const sp = this.am.stopPlan(cat, this.rng);
      this._endStrafe();
      if (sp.stop && sp.delay > 0.5 * DT) { this.shotPlan = { at: w.t + sp.delay }; return; }
      this.pull = { fired: 0, t0: w.t, cont: true, moving: !sp.stop };
    } else { this._endStrafe(); this.pull = { fired: 0, t0: w.t, cont: true, moving: false }; }
    r.pulls = (r.pulls || 0) + 1;
    this._bullet(cat, hd, this._subtickView(this.am.pullMoment(hz.s, this.rng)));
  }

  // fire one bullet of the pull from the view fv (the shot's moment within the tick) and decide, as measured, whether
  // the trigger stays down for the next one: where this bullet goes without the spread (view + the bullet punch) and
  // its inaccuracy, both in units at the target (aim.json pulls.continuation); snipers fire one shot per pull
  _bullet(cat, hd, fv) {
    const w = this.w, p = this.p, out = this.out;
    out.fire = this.target; out.fireView = fv;
    const pl = this.pull;
    if (!pl) return;
    if (cat === 'sniper' || !this.am.continueProb) { pl.cont = false; return; }
    const g = w.gun(p), wpn = w.weapon(p), bp = g.bulletPunch();
    const mode = weaponMode(wpn, p.weapon_id, p.scoped);
    const motion = { speed: w.speed(p), walking: p.walking, grounded: true, ducking: p.ducking, scoped: p.scoped };
    const inacc = inaccuracy(wpn, mode, g.penalty(wpn, p.weapon_id, mode, p.ducking), motion);
    const tg = w.byPid.get(this.target);
    const [ty, tp] = this._aimAngles(tg);
    const v0 = fv || p;
    const upd = Math.max(hd, 50) * D2R;
    const eb = Math.hypot(wrap(v0.yaw + bp.yaw - ty) * Math.cos(tp * D2R) * upd, (v0.pitch + bp.pitch - tp) * upd);
    pl.cont = (p.ammo[p.weapon_id]?.clip ?? 0) > 1 && this.rng() < this.am.continueProb(cat, eb, inacc * hd, hd, pl.fired + 1);
  }

  // The trigger hazard of this tick (aim.json trigger): the crosshair error is the minimum over the tick of the error
  // moving linearly from the previous tick's to this tick's (units at the target), as measured on the pros' 64 Hz
  // record; v = the view speed over the tick, d = horizontal distance, tau = time since the last shot (re-pulls; the
  // own speed is passed but is no term of the fitted hazard: a moving player stops first). Returns the chance to
  // pull on this tick, 1 - exp(-lambda dt), and the moment of the closest approach within the tick.
  _pullHazard(cat, d, tau) {
    const w = this.w, p = this.p, e1 = this.errNow, e0 = this.errPrev || e1;
    const dh = e1.h - e0.h, dv = e1.v - e0.v, L2 = dh * dh + dv * dv;
    const s = L2 > 1e-12 ? Math.max(0, Math.min(1, -(e0.h * dh + e0.v * dv) / L2)) : 1;
    const e = Math.hypot(e0.h + s * dh, e0.v + s * dv);
    const pv = this.prevView || p;
    const v = Math.hypot(wrap(p.yaw - pv.yaw) * Math.cos(p.pitch * D2R), p.pitch - pv.pitch) / DT;
    const lam = tau == null ? this.am.triggerRate(cat, e, v, w.speed(p) / w.maxSpeed(p), d) : this.am.repullRate(cat, e, v, d, tau);
    return { p: 1 - Math.exp(-lam * DT), s };
  }

  // the view at the moment s of this tick (0 = the previous tick's view, 1 = this tick's); s also orders the tick's
  // shots of all players (world.js step: CS2 resolves them by their sub-tick time)
  _subtickView(s) {
    const p = this.p, pv = this.prevView;
    if (!pv) return null;
    return { yaw: wrap(pv.yaw + s * wrap(p.yaw - pv.yaw)), pitch: pv.pitch + s * (p.pitch - pv.pitch), s };
  }

  // a living teammate on the line of sight from the eye along the view, closer than the target
  _mateInLine(dist) {
    const w = this.w, p = this.p;
    const yaw = p.yaw * D2R, pit = p.pitch * D2R;
    const dx = Math.cos(pit) * Math.cos(yaw), dy = Math.cos(pit) * Math.sin(yaw), dz = -Math.sin(pit);
    const mates = w.players.filter((q) => q.alive && q.team === p.team && q.pid !== p.pid && (q.x - p.x) ** 2 + (q.y - p.y) ** 2 < dist * dist);
    if (!mates.length) return false;
    return !!rayPlayers(mates, p.x, p.y, w.eye(p), dx, dy, dz, dist, p.pid);
  }

  // the trigger was down when the target died or went out of sight: it stays down until the measured release delay
  // (aim.json pulls.release_after_kill_s / release_after_loss_of_sight_s), bullets going on at the cycle time
  _releaseTail(kind) {
    const pl = this.pull, wpn = this.w.weapon(this.p);
    if (pl && pl.fired >= 1 && pl.cont && wpn && this.am.releaseDelay) this.tail = { until: this.w.t + this.am.releaseDelay(wpn.category, kind, this.rng()) };
  }

  _weaponHousekeeping() {
    const w = this.w, p = this.p, out = this.out;
    out.switchTo = null;
    if (p.throwing) return;
    // knife out while running a long way with no known enemy close (pros run with the knife: 250 u/s,
    // combat.json speeds.by_category.run.knife); the gun comes back on any sign of danger
    const wantKnife = this._wantKnife();
    if (p.weapon_id === p.knife_id) {
      if (!wantKnife) out.switchTo = this._gunToUse();
      return;
    }
    if (wantKnife && !p.reloading) { out.switchTo = p.knife_id; return; }
    const a = p.ammo[p.weapon_id];
    if (!a || p.reloading) return;
    const wpn = w.weapon(p);
    if (!wpn) return;
    if (a.clip === 0) {
      // empty: switch to the pistol in a fight, else reload
      if (this.target != null && p.secondary_id != null && p.weapon_id !== p.secondary_id && p.ammo[p.secondary_id] && p.ammo[p.secondary_id].clip > 0) out.switchTo = p.secondary_id;
      else if (a.reserve > 0) out.reload = true;
      else if (p.secondary_id != null && p.ammo[p.secondary_id]) out.switchTo = p.secondary_id;
      return;
    }
    // back to the primary after a pistol switch, once safe
    if (p.weapon_id !== p.primary_id && p.ammo[p.primary_id] && this.target == null && (!this.lost || w.t - this.lost.t > 1.5)) {
      if (p.ammo[p.primary_id].clip > 0 || p.ammo[p.primary_id].reserve > 0) out.switchTo = p.primary_id;
    }
    // tactical reload when nothing is visible for 2.5 s and the clip is below 40%
    if (this.target == null && a.clip < 0.4 * wpn.clip && a.reserve > 0 && (!this.lost || w.t - this.lost.t > 2.5) &&
        !(w.sees.get(p.pid) || new Set()).size && !this.cmd.noReload) out.reload = true;
  }

  _gunToUse() {
    const p = this.p;
    const ok = (id) => id != null && p.ammo[id] && (p.ammo[id].clip > 0 || p.ammo[id].reserve > 0);
    return ok(p.primary_id) ? p.primary_id : ok(p.secondary_id) ? p.secondary_id : p.primary_id;
  }

  _wantKnife() {
    const w = this.w, p = this.p, cmd = this.cmd;
    if (p.knife_id == null || this.cmd.noKnife) return false;
    if (this.target != null || (this.lost && w.t - this.lost.t < 3) || (this.hurtBy && w.t - this.hurtBy.t < 3)) return false;
    if ((w.sees.get(p.pid) || new Set()).size) return false;
    if (cmd.mode !== 'run' || cmd.action || cmd.peek || cmd.dir) return false;
    if (cmd.intent !== 'rotate' && cmd.intent !== 'fall_back') return false;
    if (!this.path || this.remainingPath() < 500) return false;
    // no enemy known within 1600 u in the last 6 s (team memory), and not inside the enemy's half of the map early
    for (const e of w.memory[p.team].view(p.pid).values()) {   // [team-decisions] his own knowledge (direct + calls)
      if (e.dead || e.source === 'none') continue;
      if (w.t - e.t < 6 && Math.hypot(e.x - p.x, e.y - p.y) < 1600) return false;
    }
    return true;
  }

  debug() {
    const p = this.p;
    return {
      target: this.target, aim: this.target != null && this.aim.busy(this.w.t) ? 'flick' : this.target != null ? 'track' : 'free',
      pull: this.pull ? { fired: this.pull.fired, down: this.pull.cont } : this.shotPlan ? { stopping: true } : null,
      path: this.path ? this.path.slice(Math.max(0, this.pathIdx - 1)).map((q) => [Math.round(q[0]), Math.round(q[1])]) : null,
      arrived: this.arrived, peek: this.peekState ? this.peekState.phase : null,
      speed: Math.round(Math.hypot(p.vx, p.vy)),
    };
  }
}

export { aimPoint };
