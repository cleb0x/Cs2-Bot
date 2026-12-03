// Grenades other than smokes (smokes stay in world.js): flashbang, HE, molotov (T) / incendiary (CT).
// Every rule comes from the game files (weapons.json = weapons.vdata, CS2 convars) or is measured from the pro
// data (web/data/stats/utility.json, cs2bot/stats/build_utility.py); the few proxies are listed in docs/SIM.md.
//
//   const G = new Grenades(world)          // world.nades; world.step() calls G.step() after the smokes
//   world.throwGrenade(p, kind, target)    // kind 'flash' | 'he' | 'molotov'; target { x, y, z } (detonation point)
//   G.knownFires(team)                     // fires this team can know about (seen in LOS, heard, or own)
//   G.isBlind(p)                           // the player cannot see (flash amount >= 0.7)
//   G.renderState()                        // { molotovs, flashes, projectiles } in the shapes render.js draws
//
// Flash: duration = a x band(view angle) x (1 - distance / R) for a visible flash, the median fit of 2,099 pro
//   player_blind events (a 5.355 s, R 3000 u, bands cos >= 0.6 / 0.3 / 0 / below: 1, 0.7, 0.4, 0.2; 60% of the
//   events match it within 2%); LOS from the flash to the eye (static geometry and smokes), else to the chest
//   (partial: x 0.15, the measured mode of the reduced events), else no effect. Teammates and the thrower too.
// HE: raw = 99 x exp(-d^2 / (2 (350/3)^2)) (weapons.vdata damage 99, range 350; Gaussian radius falloff as the
//   C4), d to the body centre, needs LOS from the explosion; armor takes 40% (armor_ratio 1.2 x 0.5 = 60% to
//   health; measured 39.8%), legs/head do not matter. Teammates x 0.85 (ff_damage_reduction_grenade).
// Flight: a ballistic arc (gravity 320 u/s^2) from the thrower's eye to the detonation point in the measured flight
//   time; players perceive it by sight (frustum + LOS + smokes) or, for a flash, by the thrower's call (own team).
// Fire: lifetime 7 s molotov / 5.5 s incendiary (inferno_flame_lifetime[_incendiary]; measured 7.02 / 5.50 s),
//   damage every 0.2 s (inferno_damage_timer) ramping 1, 2, ... 8 (= inferno_damage 40 / s; measured ramp), armor
//   ignored (measured: 0 armor damage in 2,233 burn hurts), radius = measured p90 hurt distance (T 206, CT 170 u),
//   80% of it at the start growing to 100% in 1.5 s; a smoke detonating within 125 u of the origin puts it out
//   after 0.28 s (measured: 79% put out within 100 u, 50% at 100-150 u, 3% beyond); a molotov landing in a smoke
//   goes out at once.

import { inFrustum, isBlind, BLIND } from '../brain/knowledge.js';

export const NADE_ID = { flash: 43, he: 44, smoke: 45, molotov: 46, incendiary: 48 };
export const GRENADE_LIMITS = { total: 4, flash: 2, he: 1, smoke: 1, molotov: 1 };   // gamemode_competitive.cfg

const EYE = 64, EYE_DUCK = 46;
const D2R = Math.PI / 180;
export const THROW_PREP = 0.5;        // s with the grenade out before the release (proxy, docs/SIM.md)
// the blind rule is the knowledge model's (brain/knowledge.js isBlind, mirrored in cs2bot/brain/knowledge.py): can see
// again when the remaining blind time < 30% of the total (flash amount < 0.7); a flash shorter than 1.2 s never blinds
// fully (proxy)
export const BLIND_SEE = BLIND.see_frac;
export const BLIND_MIN_S = BLIND.min_s;
export const G_NADE = 320;            // u/s^2: grenade gravity, 0.4 x sv_gravity 800 (CS grenade projectiles)

// Flight: a ballistic arc from the thrower's eye at the release to the detonation point, with the flight time of the
// grenade (the same reconstruction as the pro measurement, cs2bot/stats/build_behaviour.py; bounces are not
// simulated). Position at time t of a grenade in flight g = { p0, t_rel, T, x, y, z }.
export function nadePos(g, t) {
  const T = Math.max(1 / 64, g.T), tau = Math.max(0, Math.min(T, t - g.t_rel)), p0 = g.p0;
  const vx = (g.x - p0[0]) / T, vy = (g.y - p0[1]) / T, vz = (g.z - p0[2] + 0.5 * G_NADE * T * T) / T;
  return [p0[0] + vx * tau, p0[1] + vy * tau, p0[2] + vz * tau - 0.5 * G_NADE * tau * tau];
}

export function grenadeRules(weapons, utility) {
  const U = utility || {};
  const he = weapons['44'] || { damage: 99, range: 350, armor_ratio: 1.2 };
  const ff = (U.flash && U.flash.fit) || {};
  const mol = U.molotov || {};
  const dh = mol.dist_of_hurt_by_side || {};
  const fl = U.flight_s || {};
  return {
    flash: {
      a: ff.a ?? 5.355, R: ff.R ?? 3000, bandLo: (ff.band_lo || [0.6, 0.3, 0.0, -1]).slice(0, 3), factor: ff.band_factor || [1, 0.7, 0.4, 0.2],
      partial: 0.15, fuse: fl.flash && fl.flash.p50 ? fl.flash.p50 : 1.6, minDur: 0.1,
    },
    he: { damage: he.damage, radius: he.range, sigma: he.range / 3, toHealth: he.armor_ratio * 0.5, fuse: fl.he && fl.he.p50 ? fl.he.p50 : 1.6 },
    fire: {
      life: { T: 7.0, CT: 5.5 }, tick: 0.2, rampMax: 8,
      radius: { T: dh.T && dh.T.p90 ? dh.T.p90 : 206, CT: dh.CT && dh.CT.p90 ? dh.CT.p90 : 170 },
      grow: 1.5, start: 0.8, zTol: 90,
      extR: 125, extDelay: 0.28,
      // landing time: fitted to the measured median (1.67 s at the median throw distance of 1,015 u), at most
      // molotov_throw_detonate_time (2 s)
      flight: (d) => Math.min(2.0, 0.7 + d / 1050),
    },
    ff: 0.85,
    hearFire: 1100, seeFire: 3000,
  };
}

export class Grenades {
  constructor(world) {
    this.w = world;
    this.R = grenadeRules(world.ctx.weapons, world.ctx.utility);
    this.pending = [];       // { kind, x, y, z, t_det, by, team }
    this.fires = [];         // { id, x, y, z, team, by, t0, t_end, rFull, known: { T, CT }, areas: Set, ext }
    this.pops = [];          // flash pops for drawing { x, y, z, t }
    this.recent = [];        // recent detonations with the teams that perceived them (heardNades)
    this.epoch = { T: 0, CT: 0 };   // bumps when a team learns of a new fire (bodies re-plan their paths)
    this.nextId = 1;
    this.log = { thrown: [], blinds: [], damage: [] };   // for the recorder
  }

  // ------------------------------------------------------------------ throwing
  // Start a throw: the grenade is out for THROW_PREP s (no shooting), then it flies to `target`. Returns true if
  // the throw started. kind 'molotov' is the molotov for T and the incendiary for CT.
  throwGrenade(p, kind, target, why = null) {
    const w = this.w;
    if (!p.alive || p.throwing || !(p.utility[kind] > 0) || !target) return false;
    p.utility[kind]--;
    const id = kind === 'molotov' ? (p.team === 'CT' ? NADE_ID.incendiary : NADE_ID.molotov) : NADE_ID[kind];
    p.throwing = { kind, id, target: { x: target.x, y: target.y, z: target.z }, t0: w.t, release: w.t + THROW_PREP, prev: p.weapon_id, why };
    p.weapon_id = id; p.reloading = false; p.scoped = false;
    w.pendingSounds.push({ pid: p.pid, x: p.x, y: p.y, z: p.z, kind: 'throw' });
    return true;
  }

  // abort a throw that has not been released (the grenade stays in the inventory)
  abortThrow(p) {
    const th = p.throwing;
    if (!th) return;
    p.utility[th.kind]++;
    this._restoreWeapon(p, th);
  }

  _restoreWeapon(p, th) {
    p.throwing = null;
    p.weapon_id = th.prev;
    p.next_fire = Math.max(p.next_fire, this.w.t + 0.5);   // DEPLOY_S (world.js), proxy
  }

  _release(p) {
    const w = this.w, th = p.throwing, R = this.R;
    const d = Math.hypot(th.target.x - p.x, th.target.y - p.y);
    const flight = th.kind === 'molotov' ? R.fire.flight(d) : th.kind === 'flash' ? R.flash.fuse : R.he.fuse;
    const ez = p.z + (p.ducking ? EYE_DUCK : EYE);
    this.pending.push({ kind: th.kind, id: th.id, x: th.target.x, y: th.target.y, z: th.target.z, t_det: w.t + flight, by: p.pid, team: p.team, why: th.why,
      rx: p.x, ry: p.y, rz: p.z, t_rel: w.t, T: flight, p0: [p.x, p.y, ez], pos: [p.x, p.y, ez], seen: new Map() });
    this.log.thrown.push({ kind: th.kind, team: p.team, t: w.t, by: p.pid, why: th.why });
    this._restoreWeapon(p, th);
  }

  // ------------------------------------------------------------------ the tick
  step() {
    const w = this.w;
    for (const p of w.players) {
      if (p.throwing) {
        if (!p.alive) p.throwing = null;
        else if (w.t >= p.throwing.release - 1e-9) this._release(p);
      }
      if (p.flash > 0) p.flash = Math.max(0, p.flash - 1 / 64);
    }
    for (let i = 0; i < this.pending.length; i++) {
      const g = this.pending[i];
      if (w.t < g.t_det - 1e-9) { this._perceive(g); continue; }
      this.pending.splice(i--, 1);
      if (g.kind === 'flash') this._flash(g);
      else if (g.kind === 'he') this._he(g);
      else this._fireStart(g);
    }
    this._fires();
    if (this.pops.length) this.pops = this.pops.filter((f) => w.t - f.t < 0.5);
    if (this.fires.length && w.tick % 4 === 0) this._knowledge();
  }

  // Perception of a grenade in flight (docs/SIM.md "Grenade reactions"). A player perceives it
  //  - by sight: the projectile on its arc is inside his view frustum with a clear line of sight (static geometry and
  //    smokes) and he is not blind;
  //  - flashes only, the thrower's team: by the call at the release ('flash out'; measured: 85% of the teammates
  //    who never saw the projectile turned away, docs/SIM.md).
  // The body reacts after its own measured delay (Body.onNadePerceived); nothing is decided here.
  _perceive(g) {
    const w = this.w;
    const pt = g.pos = nadePos(g, w.t);
    for (const p of w.players) {
      if (!p.alive || g.seen.has(p.pid)) continue;
      let how = null;
      if (g.kind === 'flash' && p.team === g.team) how = 'call';
      else if (!this.isBlind(p)) {
        const ez = p.z + (p.ducking ? EYE_DUCK : EYE);
        if (inFrustum(p.x, p.y, ez, p.yaw, p.pitch, pt[0], pt[1], pt[2]) && w.los(p.x, p.y, ez, pt[0], pt[1], pt[2])) how = 'sight';
      }
      if (!how) continue;
      g.seen.set(p.pid, { t: w.t, how });
      const b = w.bodies.get(p.pid);
      if (b && b.onNadePerceived) b.onNadePerceived(g, how);
    }
  }

  // the blind time a flash popping at g would give player p with his current view, or with the view (yaw, pitch)
  // (the formula of _flash)
  flashDuration(p, g, yawDeg = p.yaw, pitchDeg = p.pitch) {
    const w = this.w, F = this.R.flash;
    const ez = p.z + (p.ducking ? EYE_DUCK : EYE);
    const dx = g.x - p.x, dy = g.y - p.y, dz = g.z - ez;
    const d = Math.hypot(dx, dy, dz);
    if (d >= F.R) return 0;
    const vis = w.los(g.x, g.y, g.z, p.x, p.y, ez) ? 1 : w.los(g.x, g.y, g.z, p.x, p.y, p.z + 40) ? F.partial : 0;
    if (!vis) return 0;
    const yaw = yawDeg * D2R, pit = pitchDeg * D2R;
    const dot = (Math.cos(pit) * Math.cos(yaw) * dx + Math.cos(pit) * Math.sin(yaw) * dy - Math.sin(pit) * dz) / Math.max(d, 1e-6);
    let k = F.factor.length - 1;
    for (let b = 0; b < F.bandLo.length; b++) if (dot >= F.bandLo[b]) { k = b; break; }
    return F.a * F.factor[k] * (1 - d / F.R) * vis;
  }

  // blind = cannot see: the flash amount is >= 0.7 (remaining > 30% of the total) and the flash was a full one
  // (total >= BLIND_MIN_S; shorter flashes, typically from behind, never reach full white)
  isBlind(p) { return isBlind(p); }

  // ------------------------------------------------------------------ flash
  _flash(g) {
    const w = this.w, F = this.R.flash;
    const blinded = [];
    for (const p of w.players) {
      if (!p.alive) continue;
      const dur = this.flashDuration(p, g);
      if (dur < F.minDur) continue;
      if (dur > p.flash) { p.flash = dur; p.flashTotal = dur; }
      blinded.push({ pid: p.pid, dur: Math.round(dur * 100) / 100 });
      this.log.blinds.push({ thrower: g.by, team: g.team, victim: p.pid, vteam: p.team, dur, t: w.t, why: g.why });
      const b = w.bodies.get(p.pid);
      if (b && b.onFlash) b.onFlash(dur);
    }
    this.pops.push({ x: g.x, y: g.y, z: g.z, t: w.t });
    this._heard('flash', g.team, g.x, g.y, g.z);
    w.emit({ type: 'flash', pid: g.by, x: Math.round(g.x), y: Math.round(g.y), z: Math.round(g.z), blinded });
    for (const b of w.brainList) if (b.onFlash) b.onFlash(w, g, blinded);
  }

  // ------------------------------------------------------------------ HE
  _he(g) {
    const w = this.w, H = this.R.he;
    const thrower = w.byPid.get(g.by);
    w.emit({ type: 'he', pid: g.by, x: Math.round(g.x), y: Math.round(g.y), z: Math.round(g.z) });
    this._heard('he', g.team, g.x, g.y, g.z);
    w.fx.push({ kind: 'burst', x: g.x, y: g.y, r: H.radius, t: w.t, ttl: 0.6 });
    for (const p of w.players) {
      if (!p.alive) continue;
      const cz = p.z + 36;
      const d = Math.hypot(p.x - g.x, p.y - g.y, cz - g.z);
      if (d >= H.radius) continue;
      if (!w.ctx.los.visible(g.x, g.y, g.z + 8, p.x, p.y, cz)) continue;
      let raw = H.damage * Math.exp(-(d * d) / (2 * H.sigma * H.sigma));
      if (p.team === g.team && p.pid !== g.by) raw *= this.R.ff;
      const dmg = heSplit(raw, p.armor, H.toHealth);
      if (dmg.health < 1 && dmg.armor < 1) continue;
      this.log.damage.push({ kind: 'he', team: g.team, vteam: p.team, dmg: Math.min(p.hp, dmg.health), t: w.t, why: g.why });
      w.applyDamage(p, thrower, NADE_ID.he, d, 'generic', dmg.health, dmg.armor);
    }
  }

  // ------------------------------------------------------------------ fire
  _fireStart(g) {
    const w = this.w, Fr = this.R.fire;
    const q = w.nav.nearest(g.x, g.y, g.z, 250) || { x: g.x, y: g.y, z: g.z };
    w.emit({ type: 'molotov', pid: g.by, x: Math.round(q.x), y: Math.round(q.y), z: Math.round(q.z) });
    this._heard('molotov', g.team, q.x, q.y, q.z);
    const f = {
      id: this.nextId++, x: q.x, y: q.y, z: q.z, team: g.team, by: g.by, weapon: g.id, t0: w.t,
      t_end: w.t + Fr.life[g.team], rFull: Fr.radius[g.team], known: { T: false, CT: false }, areas: null, ext: null, why: g.why,
    };
    // landing inside a smoke: the fire goes out at once (CS rule)
    if (w.smokes.some((s) => Math.hypot(s.x - f.x, s.y - f.y) < Fr.extR && Math.abs(s.z - f.z) < 150)) f.ext = w.t;
    f.areas = this._fireAreas(f);
    this.fires.push(f);
    this._learn(f, g.team);
    this._knowledgeOf(f);
  }

  // nav areas within the full radius of a fire (path costs)
  _fireAreas(f) {
    const nav = this.w.nav, out = new Set(), r = f.rFull + 16;
    for (let y = f.y - r; y <= f.y + r + 63; y += 64) {
      for (let x = f.x - r; x <= f.x + r + 63; x += 64) {
        for (const ai of nav.cellAreas(Math.min(x, f.x + r), Math.min(y, f.y + r))) {
          if (out.has(ai)) continue;
          const a = nav.areas[ai];
          if (Math.abs(a.cz - f.z) > this.R.fire.zTol + 40) continue;
          const [, , d2] = nav.closestPoint(ai, f.x, f.y);
          if (d2 < r * r) out.add(ai);
        }
      }
    }
    return out;
  }

  fireRadius(f, t = this.w.t) {
    const Fr = this.R.fire;
    return f.rFull * (Fr.start + (1 - Fr.start) * Math.min(1, (t - f.t0) / Fr.grow));
  }

  inFire(f, x, y, z, pad = 0) {
    const r = this.fireRadius(f) + pad;
    return (x - f.x) ** 2 + (y - f.y) ** 2 < r * r && Math.abs(z - f.z) < this.R.fire.zTol;
  }

  // a smoke that pops on a fire puts it out (called by world._smokes)
  // Detonations as information: each team learns of a grenade it heard (flash / HE bang within 3000 u, the
  // gun-shot radius; smoke / molotov pop within 1100 u, the step radius) or saw (LOS from an eye to the point,
  // within 3000 u). The rule brain reads them through heardNades(team, since) (CT rotations on executes).
  _heard(kind, team, x, y, z) {
    const w = this.w;
    const R = kind === 'flash' || kind === 'he' ? 3000 : 1100;
    const rec = { kind, team, x, y, z, t: w.t, known: { T: false, CT: false } };
    rec.known[team] = true;
    const other = team === 'T' ? 'CT' : 'T';
    for (const p of w.players) {
      if (!p.alive || p.team !== other) continue;
      const d = Math.hypot(p.x - x, p.y - y, p.z - z);
      if (d <= R || (d <= 3000 && w.los(p.x, p.y, p.z + (p.ducking ? EYE_DUCK : EYE), x, y, z + 24))) { rec.known[other] = true; break; }
    }
    this.recent.push(rec);
    if (this.recent.length > 64) this.recent.shift();
  }

  heardNades(team, since) { return this.recent.filter((r) => r.known[team] && r.t >= since); }

  onSmoke(s) {
    this._heard('smoke', s.team, s.x, s.y, s.z);
    for (const f of this.fires) {
      if (f.ext == null && Math.hypot(s.x - f.x, s.y - f.y) < this.R.fire.extR && Math.abs(s.z - f.z) < 150) f.ext = this.w.t + this.R.fire.extDelay;
    }
  }

  _fires() {
    const w = this.w, Fr = this.R.fire;
    for (let i = 0; i < this.fires.length; i++) {
      const f = this.fires[i];
      if (w.t >= f.t_end - 1e-9 || (f.ext != null && w.t >= f.ext - 1e-9)) {
        this.fires.splice(i--, 1);
        w.emit({ type: 'molotov_end', pid: f.by, x: Math.round(f.x), y: Math.round(f.y), z: Math.round(f.z), extinguished: f.ext != null && w.t < f.t_end - 1e-9 });
        for (const team of ['T', 'CT']) if (f.known[team]) this.epoch[team]++;
      }
    }
    // burn: one damage tick every 0.2 s while inside a fire, ramping 1..8; outside the level decays by 1 per 0.2 s
    for (const p of w.players) {
      if (!p.alive) continue;
      let fire = null;
      for (const f of this.fires) if (this.inFire(f, p.x, p.y, p.z)) { fire = f; break; }
      if (!p.burn) p.burn = { lvl: 0, next: 0 };
      const B = p.burn;
      if (w.t + 1e-9 < B.next) continue;
      if (!fire) { if (B.lvl > 0) { B.lvl--; B.next = w.t + Fr.tick; } continue; }
      B.lvl = Math.min(Fr.rampMax, B.lvl + 1);
      B.next = w.t + Fr.tick;
      let dmg = B.lvl;
      if (p.team === fire.team && p.pid !== fire.by) dmg = Math.max(1, Math.round(dmg * this.R.ff));
      const attacker = w.byPid.get(fire.by);
      this.log.damage.push({ kind: 'fire', team: fire.team, vteam: p.team, dmg: Math.min(p.hp, dmg), t: w.t, why: fire.why });
      // a burning player knows where the fire is
      this._learn(fire, p.team);
      w.applyDamage(p, attacker, fire.weapon, Math.hypot(p.x - fire.x, p.y - fire.y), 'generic', dmg, 0);
    }
  }

  // ------------------------------------------------------------------ knowledge (no wallhack)
  // A team knows a fire it threw, a fire one of its players hears burning (within 1100 u, the step radius) or
  // has in line of sight (eye to 24 u above the origin, within 3000 u, smokes block), and a fire it stands in.
  _learn(f, team) { if (!f.known[team]) { f.known[team] = true; this.epoch[team]++; } }

  _knowledgeOf(f) {
    const w = this.w;
    for (const team of ['T', 'CT']) {
      if (f.known[team]) continue;
      for (const p of w.players) {
        if (!p.alive || p.team !== team) continue;
        if (fireNoticed(w, p, f, this.R)) { this._learn(f, team); break; }
      }
    }
  }

  _knowledge() { for (const f of this.fires) this._knowledgeOf(f); }

  knownFires(team) { return this.fires.filter((f) => f.known[team]); }

  // ------------------------------------------------------------------ output
  renderState() {
    const w = this.w;
    return {
      molotovs: this.fires.map((f) => ({ x: f.x, y: f.y, z: f.z, r: Math.round(this.fireRadius(f)), t_left: Math.max(0, Math.min(f.t_end, f.ext ?? Infinity) - w.t), team: f.team })),
      flashes: this.pops.map((f) => ({ x: f.x, y: f.y, z: f.z, r: 110, dur: 0.5, t_left: Math.max(0, 0.5 - (w.t - f.t)) })),
      // grenades in flight on their arcs: position now, kind, thrower's team, seconds to the detonation and the part of
      // the arc flown so far (`arc`: [[x, y], ...] from the release to now, 8 segments; render.js drawProjectile)
      projectiles: this.pending.map((g) => {
        const now = nadePos(g, w.t), arc = [];
        for (let i = 0; i <= 8; i++) { const q = nadePos(g, g.t_rel + (w.t - g.t_rel) * i / 8); arc.push([Math.round(q[0]), Math.round(q[1])]); }
        return { kind: g.kind, x: now[0], y: now[1], z: now[2], team: g.team, by: g.by, t_left: Math.max(0, g.t_det - w.t), arc };
      }),
    };
  }
}

// would player p notice fire f now (hearing or line of sight)? Shared with the no-wallhack test.
export function fireNoticed(w, p, f, R) {
  const d = Math.hypot(p.x - f.x, p.y - f.y, p.z - f.z);
  if (d <= R.hearFire) return true;
  if (d > R.seeFire) return false;
  return w.los(p.x, p.y, p.z + (p.ducking ? EYE_DUCK : EYE), f.x, f.y, f.z + 24);
}

// HE damage to health and armor: armor takes (1 - toHealth) of the raw damage while it lasts (measured 60/40
// split for armor_ratio 1.2); once the armor is gone the rest goes to health.
export function heSplit(raw, armor, toHealth = 0.6) {
  if (!(armor > 0)) return { health: Math.floor(raw), armor: 0 };
  let h = raw * toHealth, a = raw - h;
  if (a > armor) { a = armor; h = raw - armor; }
  return { health: Math.floor(h), armor: Math.floor(a) };
}

// fire damage of a player standing in a fire for n seconds from a cold start (ramp 1..8 every 0.2 s)
export function fireDamageOver(seconds, rampMax = 8, tick = 0.2) {
  let lvl = 0, dmg = 0;
  for (let t = 0; t < seconds - 1e-9; t += tick) { lvl = Math.min(rampMax, lvl + 1); dmg += lvl; }
  return dmg;
}
