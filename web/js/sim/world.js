// World state and the deterministic 64 Hz tick (docs/SIM.md "World").
//
//   const w = new World(ctx, scenario, { seed })   // ctx from index.js (assets + helpers)
//   w.step()                                        // one tick; brains and bodies are attached by index.js
//   w.players, w.bomb, w.smokes, w.t, w.over, w.winner, w.reason, w.events (replay vocabulary)
//
// Tick order: smokes -> grenades (throws, flashes, HE, fires) -> perception (seen pairs every `perceptionEvery` ticks, sounds, team memories) ->
// brains -> bodies (aim, steering, trigger) -> movement -> actions (reload, switch, plant / defuse state) -> the tick's
// shots in the order of their sub-tick moment -> plant / defuse completion, bomb pickup -> bomb clock -> round end.
// Everything random draws from seeded streams; apart from the shots, players are processed in pid order.
//
// Hooks for other drivers (used by recorded.js, Pros vs bots; all optional, unset = normal play):
//   p.driver = { move(p), act(p) }   replaces the movement and action steps of that player (e.g. a recorded pro)
//   w.endRule(w)                     replaces the round-end check (_checkEnd); call w._end(winner, reason) to end
//   w.damageFilter(victim, attacker, weaponId) -> false drops that damage

import { TeamMemory, computeSeenPairs, footstepSounds, shotSound, smokeBlocked, isShotWeapon, K as KN } from '../brain/knowledge.js';
import { makeRng } from './rng.js';
import { aimError, aimPoint, wrap180 } from './geom.js';
import { Grenades, GRENADE_LIMITS } from './grenades.js';
import { GunState, traceShot, weaponMode, HEAD_Z, CROUCH_DROP } from './ballistics.js';

export const TICK_HZ = 64;
export const DT = 1 / TICK_HZ;
export const DEFUSE_RANGE = 62;       // units (2-D) from the bomb: the sharp upper edge of 98 pro defuses (max 62.0 u, p50 59.7; stats/bomb_checks.json)
export const DEFUSE_DZ = 64;          // |z| to the bomb (pro defuses: |dz| <= 55.7 u, bomb_checks.json); unverified proxy for the vertical limit
export const PICKUP_RANGE = 48;       // units (2-D) to pick up a dropped bomb
export const SMOKE_DURATION = 22.06;  // s, smokegrenade_detonate -> expired in the dataset (docs/BRAIN.md)
export const DEPLOY_S = 0.5;          // s from a weapon switch to the first shot (no game-file source; proxy)
export const APPEAR_GAP_TICKS = 32;   // an enemy 'appears' after >= 0.5 s unseen (same as the pro reaction stat)
export const FF_BULLETS = 0.33;       // ff_damage_reduction_bullets (gamemode_competitive.cfg; mp_friendlyfire 1)
const EYE = 64, EYE_DUCK = 46;

// Can player p start (or keep) a defuse of the planted bomb b from where he stands? The one range rule shared by the
// world, the body (body.js _atActionSpot) and the learned-brain adapter (docs/SIM.md "World and round").
export function inDefuseRange(p, b) {
  return (p.x - b.x) ** 2 + (p.y - b.y) ** 2 <= DEFUSE_RANGE ** 2 && Math.abs(p.z - b.z) < DEFUSE_DZ;
}

export function roundRules(constants, combat) {
  const r = constants.round || {}, b = combat.bomb || {};
  const v = (o, d) => (o && o.value != null ? o.value : d);
  return {
    roundTime: v(r.round_seconds, 115),                  // mp_roundtime_defuse 1.92 min
    c4Timer: v(r.mp_c4timer, 40),                        // mp_c4timer (the data shows 41.0 s plant -> explosion)
    plantTime: b.plant_s ? b.plant_s.p50 : 3.125,        // measured 3.125 s (200 ticks)
    defuseKit: b.defuse_kit_s ? Math.round(b.defuse_kit_s.p50 * 10) / 10 : 5.0,      // 5.016 -> 5.0
    defuseNoKit: b.defuse_nokit_s ? Math.round(b.defuse_nokit_s.p50 * 10) / 10 : 10.0, // 10.016 -> 10.0
  };
}

export class World {
  constructor(ctx, scenario, opts = {}) {
    this.ctx = ctx;
    this.nav = ctx.nav;
    this.cb = ctx.cb;
    this.mv = ctx.mv;
    this.rules = roundRules(ctx.constants, ctx.combat);
    if (scenario.round_time != null) this.rules.roundTime = scenario.round_time;
    this.seed = opts.seed ?? scenario.seed ?? 1;
    const root = makeRng(this.seed);
    this.rng = {
      setup: root.fork('setup'), combat: root.fork('combat'), body: root.fork('body'),
      T: root.fork('brainT'), CT: root.fork('brainCT'), misc: root.fork('misc'),
    };
    this.rng.order = root.fork('order');   // tie-break of shots at the same moment within a tick (and recorded drivers)
    this.perceptionEvery = opts.perceptionEvery ?? 2;
    this.tick = 0;
    this.t0 = scenario.t ?? 0;
    this.t = this.t0;
    this.scenario = scenario;
    this.events = [];
    this.fx = [];                 // short-lived render effects (tracers, kill lines)
    this.listeners = [];
    this.over = false; this.winner = null; this.reason = null; this.endT = null;
    this.smokes = [];
    this.pendingSmokes = [];
    this.players = [];
    this.sees = new Map();        // pid -> Set(enemy pids) this player sees (latest perception)
    this.lastSeen = new Map();    // obs*1024+tgt -> tick last seen
    this.heard = new Map();       // listener pid -> Map(source pid -> t)
    this.enemyWeapon = { T: new Map(), CT: new Map() };   // team -> enemy pid -> weapon seen
    this.pendingSounds = [];
    this.seenPairs = [];
    this.pullMoving = {};         // per weapon category: running share of trigger pulls started while moving
    this.bodies = new Map();
    this.guns = new Map();        // pid -> GunState (accuracy penalty, recoil index, aim punch; ballistics.js)
    this.brainList = [];        // brain instances (index.js); each controls some pids of one team
    this.hooks = [];              // per-tick observers (recorder)
    this._initPlayers(scenario);
    this._initBomb(scenario);
    this._initSmokes(scenario);
    this.nades = new Grenades(this);
    this.memory = { T: new TeamMemory('T'), CT: new TeamMemory('CT') };
    this._hurtIdx = 0;
    this._seedKnowledge(scenario);
  }

  // ------------------------------------------------------------------ setup
  _initPlayers(sc) {
    const map = this.ctx.map, rng = this.rng.setup;
    const freeSpawns = { T: rng.shuffle(map.spawns.T.slice()), CT: rng.shuffle(map.spawns.CT.slice()) };
    const specs = sc.players.slice().sort((a, b) => a.pid - b.pid);
    for (const s of specs) {
      let x = s.x, y = s.y, z = s.z;
      if (s.spawn === 'random' || x == null) {
        const sp = freeSpawns[s.team].shift() || map.spawns[s.team][0];
        [x, y, z] = sp;
      }
      const q = this.nav.nearest(x, y, z ?? null, 300);
      if (!q) throw new Error(`scenario: player ${s.pid} at (${x}, ${y}) is not near the nav mesh`);
      const w = this.cb.weapon(s.weapon_id);
      const sec = s.secondary_id != null ? this.cb.weapon(s.secondary_id) : null;
      const ammo = {};
      if (w) ammo[s.weapon_id] = { clip: s.clip ?? w.clip, reserve: s.reserve ?? w.reserve };
      if (sec) ammo[s.secondary_id] = { clip: sec.clip, reserve: sec.reserve };
      const yaw = s.yaw ?? (s.team === 'T' ? 90 : -90);
      this.players.push({
        pid: s.pid, team: s.team, name: s.name || `${s.team}${s.pid}`,
        x: q.x, y: q.y, z: q.z, ai: q.ai, vx: 0, vy: 0, vz: 0, yaw, pitch: 0,
        hp: s.hp ?? 100, armor: s.armor ?? 0, helmet: !!s.helmet, alive: (s.hp ?? 100) > 0 && s.alive !== false,
        weapon_id: s.weapon_id, primary_id: s.weapon_id, secondary_id: s.secondary_id ?? null, ammo,
        knife_id: s.knife_id ?? (s.team === 'T' ? 59 : 42),
        has_bomb: !!s.has_bomb, has_defuser: !!s.has_defuser,
        flash: 0, ducking: false, walking: false, scoped: false, grounded: true,
        reloading: false, reload_end: 0, next_fire: 0, firing: false,
        utility: parseUtility(s.utility),
        flashTotal: 0, throwing: null, burn: null,
        brain: s.brain || null, role: s.role || null,
        planting: 0, defusing: 0, plant_start: null, defuse_start: null,
        stats: { kills: 0, deaths: 0, dmg: 0, shots: 0, hits: 0, hs: 0 },
      });
    }
    this.byPid = new Map(this.players.map((p) => [p.pid, p]));
  }

  _initBomb(sc) {
    const b = sc.bomb || {};
    const carrier = this.players.find((p) => p.has_bomb && p.alive);
    if (b.state === 'planted') {
      const q = this.nav.nearest(b.x, b.y, b.z ?? null, 200);
      this.bomb = {
        state: 'planted', x: q.x, y: q.y, z: q.z, site: b.site || this.ctx.spots.plantSite(q.x, q.y, q.z) || 'A',
        planted_t: b.planted_t ?? this.t0, carrier: null, defuser: null,
      };
      for (const p of this.players) p.has_bomb = false;
    } else if (b.state === 'dropped') {
      const q = this.nav.nearest(b.x, b.y, b.z ?? null, 200);
      this.bomb = { state: 'dropped', x: q.x, y: q.y, z: q.z, site: null, planted_t: null, carrier: null, defuser: null };
      for (const p of this.players) p.has_bomb = false;
    } else if (carrier || b.state === 'carried') {
      let c = carrier;
      if (!c) {
        const ts = this.players.filter((p) => p.team === 'T' && p.alive);
        if (b.carrier != null) c = this.byPid.get(b.carrier);
        if (!c && ts.length) c = ts[this.rng.setup.int(ts.length)];
      }
      if (c) {
        for (const p of this.players) p.has_bomb = p === c;
        this.bomb = { state: 'carried', x: c.x, y: c.y, z: c.z, site: null, planted_t: null, carrier: c.pid, defuser: null };
      } else this.bomb = { state: 'none', x: null, y: null, z: null, site: null, planted_t: null, carrier: null, defuser: null };
    } else {
      this.bomb = { state: 'none', x: null, y: null, z: null, site: null, planted_t: null, carrier: null, defuser: null };
      for (const p of this.players) p.has_bomb = false;
    }
  }

  _initSmokes(sc) {
    for (const s of sc.smokes || []) {
      this.smokes.push({ x: s.x, y: s.y, z: s.z ?? 0, t_end: this.t0 + (s.t_left ?? SMOKE_DURATION), by: s.by ?? null, team: s.team ?? null });
    }
  }

  // scenario.knowledge = { T: [{ pid, x, y, z, age, source }], CT: [...] }: what a team knows at t0
  _seedKnowledge(sc) {
    const k = sc.knowledge || {};
    for (const team of ['T', 'CT']) {
      const mem = this.memory[team];
      mem.update(this, [], []);           // creates entries (spawn prior) for all enemies
      for (const e of k[team] || []) {
        const ent = mem.enemies.get(e.pid);
        if (!ent) continue;
        ent.x = e.x; ent.y = e.y; ent.z = e.z ?? ent.z; ent.t = this.t0 - (e.age ?? 0); ent.source = e.source || 'heard';
      }
    }
  }

  // ------------------------------------------------------------------ helpers
  on(fn) { this.listeners.push(fn); return () => { this.listeners = this.listeners.filter((f) => f !== fn); }; }
  emit(ev) {
    ev.t = Math.round(this.t * 1000) / 1000; ev.tick = this.tick; ev.f = Math.round(this.t * 16 * 100) / 100;
    this.events.push(ev);
    for (const f of this.listeners) f(ev);
  }
  alive(team) { return this.players.filter((p) => p.alive && (!team || p.team === team)); }
  enemyTeam(team) { return team === 'T' ? 'CT' : 'T'; }
  eye(p) { return p.z + (p.ducking ? EYE_DUCK : EYE); }
  speed(p) { return Math.hypot(p.vx, p.vy); }
  weapon(p) { return this.cb.weapon(p.weapon_id); }
  maxSpeed(p) { const w = this.weapon(p); return w ? (p.scoped && w.max_speed_alt ? w.max_speed_alt : w.max_speed) : 250; }
  timeLeft() {
    if (this.bomb.state === 'planted') return this.bomb.planted_t + this.rules.c4Timer - this.t;
    return this.rules.roundTime - this.t;
  }
  activeSmokes() { return this.smokes; }
  smokeCentres() { return this.smokes.map((s) => ({ x: s.x, y: s.y, z: s.z })); }
  los(ax, ay, az, bx, by, bz, withSmoke = true) {
    if (withSmoke && this.smokes.length && smokeBlocked(ax, ay, az, bx, by, bz, this.smokes)) return false;
    return this.ctx.los.visible(ax, ay, az, bx, by, bz);
  }
  playerSees(o, e) { const s = this.sees.get(o); return !!s && s.has(e); }
  // what a team can know about the bomb (T always; CT once planted, docs/BRAIN.md)
  bombView(team) {
    const b = this.bomb;
    if (team === 'T' || b.state === 'planted' || b.state === 'defused' || b.state === 'exploded') return b;
    return { state: 'none', x: null, y: null, z: null, site: null, planted_t: null };
  }
  // [team-decisions] what the team knows of an enemy's HP: 100 minus the damage it dealt that has been called
  // (pass viewer = an own pid to add the damage he dealt himself and has not called yet)
  knownEnemyHp(team, pid, viewer = null) { return this.memory[team].knownHp(pid, viewer); }

  // ------------------------------------------------------------------ the tick
  step() {
    if (this.over) return false;
    this.tick++;
    this.t = this.t0 + this.tick * DT;
    for (const p of this.players) p.firing = false;
    this._smokes();
    this.nades.step();
    this._perception();
    for (const b of this.brainList) b.tick(this, b.team);
    const living = this.players.filter((p) => p.alive);
    for (const p of living) { const b = this.bodies.get(p.pid); if (b) b.update(DT); }
    for (const p of living) { if (p.driver) p.driver.move(p); else this._move(p); }
    for (const p of living) this._gunStep(p);
    // actions: reloads, switches and the plant / defuse state in pid order; then the shots of this tick in the order of
    // their moment within the tick (CS2 sub-tick: the body gives each shot its moment, body.js _subtickView), so a
    // player hit by an earlier shot that kills him does not fire; then plant / defuse completions and bomb pickups
    const shots = [];
    for (const p of living) {
      if (!p.alive) continue;
      if (p.driver) shots.push({ p, s: this.rng.order(), k: 0, drv: true });     // a recorded player's tick: moment unknown
      else { const sh = this._act(p); if (sh) shots.push(sh); }
    }
    if (shots.length > 1) { for (const sh of shots) sh.k = this.rng.order(); shots.sort((a, b) => a.s - b.s || a.k - b.k); }
    for (const sh of shots) {
      if (!sh.p.alive) continue;
      if (sh.drv) sh.p.driver.act(sh.p); else this.fire(sh.p, sh.target);
    }
    for (const p of living) if (p.alive && !p.driver) this._actEnd(p);
    this._bombClock();
    if (this.endRule) this.endRule(this); else this._checkEnd();
    for (const h of this.hooks) h(this);
    // drop old render effects
    if (this.fx.length && (this.tick & 15) === 0) this.fx = this.fx.filter((e) => this.t - e.t < e.ttl);
    return !this.over;
  }

  _smokes() {
    for (let i = this.pendingSmokes.length - 1; i >= 0; i--) {
      const s = this.pendingSmokes[i];
      if (this.t >= s.t_pop) {
        this.pendingSmokes.splice(i, 1);
        const sm = { x: s.x, y: s.y, z: s.z, t_end: this.t + SMOKE_DURATION, by: s.by, team: s.team };
        this.smokes.push(sm);
        this.emit({ type: 'smoke', pid: s.by, x: Math.round(s.x), y: Math.round(s.y), z: Math.round(s.z) });
        this.nades.onSmoke(sm);
      }
    }
    for (let i = this.smokes.length - 1; i >= 0; i--) {
      if (this.t >= this.smokes[i].t_end) {
        const s = this.smokes[i];
        this.smokes.splice(i, 1);
        this.emit({ type: 'smoke_end', pid: s.by, x: Math.round(s.x), y: Math.round(s.y), z: Math.round(s.z) });
      }
    }
  }

  // A thrown smoke lands at (x, y, z) after a flight time (distance / 750 u/s + 0.8 s fuse), docs/SIM.md.
  throwSmoke(p, x, y, z) {
    if (!p.alive || !(p.utility.smoke > 0)) return false;
    p.utility.smoke--;
    const d = Math.hypot(x - p.x, y - p.y);
    this.pendingSmokes.push({ x, y, z, t_pop: this.t + d / 750 + 0.8, by: p.pid, team: p.team });
    return true;
  }

  // Flash, HE or molotov/incendiary (grenades.js): the grenade is out for 0.5 s, then flies to `target`.
  throwGrenade(p, kind, target, why = null) { return kind === 'smoke' ? this.throwSmoke(p, target.x, target.y, target.z) : this.nades.throwGrenade(p, kind, target, why); }

  _perception() {
    const K = this.ctx.knowledge;
    if (this.tick % this.perceptionEvery === 0 || this.tick === 1) {
      // the knowledge model's rule, also for a flash-blinded observer, who sees nobody (knowledge.js seen / isBlind, the
      // same rule as the training knowledge, cs2bot/brain/knowledge.py)
      this.seenPairs = computeSeenPairs(this, this.ctx.los, this.smokes.length ? this.smokes : null);
      const sees = new Map();
      for (const p of this.players) sees.set(p.pid, new Set());
      for (const [o, e] of this.seenPairs) {
        sees.get(o).add(e);
        const key = o * 1024 + e;
        const last = this.lastSeen.get(key);
        if (last === undefined || this.tick - last > APPEAR_GAP_TICKS) {
          const b = this.bodies.get(o);
          if (b) b.onAppear(e);
          for (const h of this.hooks) if (h.onAppear) h.onAppear(this, o, e);
        }
        this.lastSeen.set(key, this.tick);
        const op = this.byPid.get(o), ep = this.byPid.get(e);
        this.enemyWeapon[op.team].set(e, ep.weapon_id);
      }
      // keep 'seen' alive between perception ticks for pairs still visible
      this.sees = sees;
    } else {
      for (const [o, e] of this.seenPairs) this.lastSeen.set(o * 1024 + e, this.tick);
    }
    const sounds = footstepSounds(this, this.ctx.weapons).concat(this.pendingSounds);
    this.pendingSounds = [];
    this.lastSounds = sounds;
    // per-listener 'heard' bookkeeping for the debug view
    if (sounds.length) {
      for (const s of sounds) {
        const src = this.byPid.get(s.pid);
        if (!src || !src.alive) continue;
        const r = s.kind === 'shot' ? (KN.suppressed_ids.includes(Number(src.weapon_id)) ? KN.shot_radius_suppressed : KN.shot_radius) : KN.step_radius;
        for (const q of this.players) {
          if (!q.alive || q.team === src.team) continue;
          if ((q.x - s.x) ** 2 + (q.y - s.y) ** 2 + (q.z - s.z) ** 2 <= r * r) {
            if (!this.heard.has(q.pid)) this.heard.set(q.pid, new Map());
            this.heard.get(q.pid).set(s.pid, this.t);
          }
        }
      }
    }
    // [team-decisions] damage dealt since the last update: the shooter knows it at once, his team after the call
    // delay (knowledge.js TeamMemory, docs/BRAIN.md)
    const hurts = [];
    for (; this._hurtIdx < this.events.length; this._hurtIdx++) {
      const ev = this.events[this._hurtIdx];
      if (ev.type === 'hurt' && ev.attacker != null) hurts.push({ attacker: ev.attacker, victim: ev.pid, dmg: ev.dmg });
    }
    this.memory.T.update(this, this.seenPairs, sounds, hurts);
    this.memory.CT.update(this, this.seenPairs, sounds, hurts);
  }

  _move(p) {
    const b = this.bodies.get(p.pid);
    const o = b ? b.out : null;
    let wx = 0, wy = 0, mode = 'run';
    if (o) { wx = o.wx; wy = o.wy; mode = o.mode || 'run'; }
    if (p.planting || p.defusing) { wx = 0; wy = 0; }
    p.ducking = mode === 'crouch' || !!(o && o.duck);
    p.walking = mode === 'walk';
    const ws = this.mv.wishSpeed(this.weapon(p), mode, p.scoped);
    let [vx, vy] = this.mv.step(p.vx, p.vy, wx, wy, ws, DT);
    const nx = p.x + vx * DT, ny = p.y + vy * DT;
    if (vx !== 0 || vy !== 0) {
      const allow = b && !b.cmd.dir ? b.pathAreas : null;
      if (allow && !allow.has(p.ai)) { const alt = this.nav.findAreaIn(allow, p.x, p.y, p.z); if (alt >= 0) p.ai = alt; }
      const r = this.nav.move(p.ai, p.x, p.y, nx, ny, p.z, allow);
      if (r.blocked) { vx = (r.x - p.x) / DT; vy = (r.y - p.y) / DT; }
      p.ai = r.ai; p.x = r.x; p.y = r.y;
      const z = r.z;
      p.vz = (z - p.z) / DT;
      p.z = z;
    } else p.vz = 0;
    p.vx = vx; p.vy = vy;
    p.grounded = true;
  }

  // weapon accuracy state and aim punch of a player, advanced once per tick (CS rules, ballistics.js)
  gun(p) { let g = this.guns.get(p.pid); if (!g) { g = new GunState(); this.guns.set(p.pid, g); } return g; }
  _gunStep(p) {
    const w = this.weapon(p);
    const gunW = w && this.cb.isGun(p.weapon_id) ? w : null;
    this.gun(p).step(DT, gunW, p.weapon_id, gunW ? weaponMode(gunW, p.weapon_id, p.scoped) : 0, p.ducking);
  }

  _act(p) {
    const b = this.bodies.get(p.pid);
    const o = b ? b.out : null;
    // reload
    if (p.reloading && this.t >= p.reload_end) {
      p.reloading = false;
      const a = p.ammo[p.weapon_id], w = this.weapon(p);
      if (a && w) { const need = w.clip - a.clip, take = Math.min(need, a.reserve); a.clip += take; a.reserve -= take; }
    }
    if (o && o.reload && !p.reloading) this.startReload(p);
    if (o && o.switchTo != null && o.switchTo !== p.weapon_id && (p.ammo[o.switchTo] || o.switchTo === p.knife_id)) {
      // weapon switch; a gun needs DEPLOY_S before its first shot (unverified proxy, docs/SIM.md)
      p.weapon_id = o.switchTo; p.reloading = false; p.next_fire = Math.max(p.next_fire, this.t + DEPLOY_S); p.scoped = false;
    }
    if (o) {
      const w = this.weapon(p);
      p.scoped = !!(o.scope && w && w.max_speed_alt && w.max_speed_alt < w.max_speed);
    }
    // plant / defuse (started, kept or stopped; completed in _actEnd after the shots)
    this._plantDefuse(p, o);
    // the shot of this tick, if any, at its moment within the tick (resolved in World.step)
    if (o && o.fire != null && !p.planting && !p.defusing) return { p, target: o.fire, s: o.fireView && o.fireView.s != null ? o.fireView.s : 1, k: 0 };
    return null;
  }

  // after the shots of the tick: plant / defuse completion, bomb pickup, the carried bomb follows its carrier
  _actEnd(p) {
    this._plantDefuseDone(p);
    if (this.bomb.state === 'dropped' && p.team === 'T' &&
        (p.x - this.bomb.x) ** 2 + (p.y - this.bomb.y) ** 2 <= PICKUP_RANGE ** 2 && Math.abs(p.z - this.bomb.z) < 64) {
      p.has_bomb = true; this.bomb.state = 'carried'; this.bomb.carrier = p.pid;
      this.emit({ type: 'bomb_pickup', pid: p.pid, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) });
    }
    if (p.has_bomb) { this.bomb.x = p.x; this.bomb.y = p.y; this.bomb.z = p.z; }
  }

  startReload(p) {
    const a = p.ammo[p.weapon_id], w = this.weapon(p);
    if (!a || !w || a.reserve <= 0 || a.clip >= w.clip) return false;
    p.reloading = true; p.reload_end = this.t + this.cb.reloadTime(p.weapon_id);
    return true;
  }

  _plantDefuse(p, o) {
    const rules = this.rules;
    const still = this.speed(p) < 30;
    // plant: hold 'use' with the bomb inside a plant zone, standing still (speed < 30 like the measurement)
    if (o && o.use === 'plant' && p.has_bomb && this.bomb.state === 'carried' && still) {
      const site = this.ctx.spots.plantSite(p.x, p.y, p.z);
      if (site) {
        if (!p.planting) { p.planting = 1; p.plant_start = this.t; this.pendingSounds.push({ pid: p.pid, x: p.x, y: p.y, z: p.z, kind: 'plant' }); }
        p.plant_site = site;
        return;
      }
    }
    if (p.planting) { p.planting = 0; p.plant_start = null; }
    // defuse
    if (o && o.use === 'defuse' && p.team === 'CT' && this.bomb.state === 'planted' && still && inDefuseRange(p, this.bomb) &&
        (this.bomb.defuser == null || this.bomb.defuser === p.pid)) {
      if (!p.defusing) {
        p.defusing = 1; p.defuse_start = this.t; this.bomb.defuser = p.pid;
        p.defuse_needed = p.has_defuser ? rules.defuseKit : rules.defuseNoKit;
      }
      // the defuse is audible (step radius, docs/SIM.md): one sound per second
      if (((this.tick - Math.round(p.defuse_start * 64)) % 64) === 0) this.pendingSounds.push({ pid: p.pid, x: p.x, y: p.y, z: p.z, kind: 'defuse' });
      return;
    }
    if (p.defusing) { p.defusing = 0; p.defuse_start = null; if (this.bomb.defuser === p.pid) this.bomb.defuser = null; }
  }

  // a plant or defuse held long enough completes at the end of the tick, after the tick's shots (a planter or defuser
  // killed by one of them never completes)
  _plantDefuseDone(p) {
    if (p.planting && this.t - p.plant_start >= this.rules.plantTime - 1e-9) {
      const site = p.plant_site;
      p.planting = 0; p.has_bomb = false;
      Object.assign(this.bomb, { state: 'planted', x: p.x, y: p.y, z: p.z, site, planted_t: this.t, carrier: null });
      this.emit({ type: 'plant', pid: p.pid, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z), site });
    }
    if (p.defusing && this.bomb.state === 'planted' && this.t - p.defuse_start >= p.defuse_needed - 1e-9) {
      p.defusing = 0;
      this.bomb.state = 'defused'; this.bomb.defuser = null;
      this.emit({ type: 'defuse', pid: p.pid, x: Math.round(this.bomb.x), y: Math.round(this.bomb.y), z: Math.round(this.bomb.z), site: this.bomb.site });
      this._end('CT', 'bomb_defused');
    }
  }

  // Fire the active weapon at target pid (or null = no target). Returns true when a shot was fired.
  fire(p, targetPid) {
    const w = this.weapon(p);
    if (!w || !this.cb.isGun(p.weapon_id) || p.reloading || this.t + 1e-9 < p.next_fire) return false;
    const a = p.ammo[p.weapon_id];
    if (!a || a.clip <= 0) return false;
    a.clip--;
    p.next_fire = this.t + w.cycle_time;
    p.firing = true;
    p.stats.shots++;
    const body = this.bodies.get(p.pid);
    const shotIndex = body ? body.shotIndexInPull() : 1;
    if (isShotWeapon(p.weapon_id, this.ctx.weapons)) this.pendingSounds.push(shotSound(p));
    const tg = targetPid != null && targetPid >= 0 ? this.byPid.get(targetPid) : null;
    const ev = { type: 'fire', pid: p.pid, weapon: p.weapon_id, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) };
    this.emit(ev);
    // the bullet: eye along the crosshair + aim punch + CS spread, traced against hitboxes and the map (ballistics.js)
    const gun = this.gun(p);
    const mode = weaponMode(w, p.weapon_id, p.scoped);
    const eye = { x: p.x, y: p.y, z: this.eye(p) };
    const motion = { speed: this.speed(p), walking: p.walking, grounded: true, ducking: p.ducking, scoped: p.scoped };
    const pen = gun.penalty(w, p.weapon_id, mode, p.ducking);
    // the view at the shot's moment within the tick when the body gives one (sub-tick: body.js _trigger), else this
    // tick's view
    const fv = body && body.out && body.out.fireView;
    const o = { origin: eye, yaw: fv ? fv.yaw : p.yaw, pitch: fv ? fv.pitch : p.pitch, weaponId: p.weapon_id, weapon: w, motion, gun, rng: this.rng.combat,
      shooter: p.pid, players: this.players, los: this.ctx.los, wantWall: true };
    const res = traceShot(this, o);
    const punch = gun.bulletPunch();
    gun.fire(w, p.weapon_id, mode, p.ducking);
    const shot = { shooter: p.pid, target: tg ? tg.pid : null, hit: false, t: this.t, shotIndex, hitPid: res ? res.pid : null, hitgroup: res ? res.hitgroup : null,
      inacc: o.usedInaccuracy, punch: Math.hypot(punch.pitch, punch.yaw), penalty: pen, speed: this.speed(p), wall: !!(o.result && o.result.wall) };
    if (tg && tg.alive) {
      const ex = eye.x, ey = eye.y, ez = eye.z;
      const duck = tg.ducking ? 1 : 0;
      const hz = tg.z + HEAD_Z - CROUCH_DROP * duck;
      Object.assign(shot, {
        dist: Math.hypot(tg.x - p.x, tg.y - p.y, tg.z - p.z), moving: this.speed(p) > 0.34 * this.maxSpeed(p), cat: w.category,
        errHead: aimError(p, ex, ey, ez, tg.x, tg.y, hz),
        errH: wrap180(p.yaw - Math.atan2(tg.y - ey, tg.x - ex) * 180 / Math.PI),
        cone: aimError(p, ex, ey, ez, tg.x, tg.y, tg.z + 48),
        aimH: ez - Math.hypot(tg.x - ex, tg.y - ey) * Math.tan(p.pitch * Math.PI / 180) - tg.z, tduck: duck,
      });
    }
    if (res) {
      const v = this.byPid.get(res.pid);
      if (v && v.alive) {
        if (v.team !== p.team) shot.hit = true;
        if (v.team === p.team) {
          const d = this.cb.damage(p.weapon_id, res.dist, res.hitgroup, v.armor, v.helmet);
          this.applyDamage(v, p, p.weapon_id, res.dist, res.hitgroup, Math.floor(d.health * FF_BULLETS), Math.floor(d.armor * FF_BULLETS));
        } else this.applyDamage(v, p, p.weapon_id, res.dist, res.hitgroup);
      }
    }
    for (const h of this.hooks) if (h.onShot) h.onShot(this, shot);
    const end = o.result ? o.result.point : { x: p.x, y: p.y };
    const len = Math.hypot(end.x - p.x, end.y - p.y);
    this.fx.push({ kind: 'shot', x: p.x, y: p.y, yaw: Math.atan2(end.y - p.y, end.x - p.x) * 180 / Math.PI, len: Math.min(len, 2500), t: this.t, ttl: 0.12, team: p.team });
    return true;
  }

  applyDamage(victim, attacker, weaponId, dist, hitgroup, raw = null, rawArmor = 0) {
    if (this.damageFilter && this.damageFilter(victim, attacker, weaponId) === false) return;
    const d = raw != null ? { health: raw, armor: rawArmor } : this.cb.damage(weaponId, dist, hitgroup, victim.armor, victim.helmet);
    const dmg = Math.min(victim.hp, d.health);
    victim.hp -= dmg;
    victim.armor = Math.max(0, victim.armor - d.armor);
    const hs = hitgroup === 'head';
    if (attacker) {
      attacker.stats.hits++; attacker.stats.dmg += dmg; if (hs) attacker.stats.hs++;
    }
    this.emit({ type: 'hurt', pid: victim.pid, attacker: attacker ? attacker.pid : null, weapon: weaponId, dmg, hs, hitgroup,
      x: Math.round(victim.x), y: Math.round(victim.y), z: Math.round(victim.z) });
    const vb = this.bodies.get(victim.pid);
    if (vb) vb.onHurt(attacker ? attacker.pid : null, dmg);
    if (victim.hp <= 0) this.kill(victim, attacker, weaponId, hs);
  }

  kill(victim, attacker, weaponId, hs) {
    victim.alive = false; victim.hp = 0; victim.vx = 0; victim.vy = 0;
    victim.planting = 0; victim.defusing = 0; victim.reloading = false; victim.flash = 0;
    if (victim.throwing) { victim.weapon_id = victim.throwing.prev; victim.throwing = null; }
    if (this.bomb.defuser === victim.pid) this.bomb.defuser = null;
    victim.stats.deaths++;
    if (attacker && attacker.team !== victim.team) attacker.stats.kills++;
    this.emit({ type: 'kill', pid: victim.pid, attacker: attacker ? attacker.pid : null, weapon: weaponId, hs: !!hs,
      x: Math.round(victim.x), y: Math.round(victim.y), z: Math.round(victim.z) });
    this.fx.push({ kind: 'kill', ax: attacker ? attacker.x : victim.x, ay: attacker ? attacker.y : victim.y, vx: victim.x, vy: victim.y,
      t: this.t, ttl: 2.5, team: attacker ? attacker.team : victim.team, hs: !!hs });
    if (victim.has_bomb) {
      victim.has_bomb = false;
      Object.assign(this.bomb, { state: 'dropped', x: victim.x, y: victim.y, z: victim.z, carrier: null });
      this.emit({ type: 'bomb_drop', pid: victim.pid, x: Math.round(victim.x), y: Math.round(victim.y), z: Math.round(victim.z) });
    }
    for (const b of this.brainList) if (b.onKill) b.onKill(this, victim, attacker);
  }

  _bombClock() {
    const b = this.bomb;
    if (b.state === 'planted' && this.t >= b.planted_t + this.rules.c4Timer - 1e-9 && !this.over) {
      b.state = 'exploded';
      this.emit({ type: 'explode', x: Math.round(b.x), y: Math.round(b.y), z: Math.round(b.z), site: b.site });
      this.fx.push({ kind: 'burst', x: b.x, y: b.y, r: 1200, t: this.t, ttl: 1.5 });
      this._end('T', 'bomb_exploded');
      for (const p of this.players) {
        if (!p.alive) continue;
        const d = Math.hypot(p.x - b.x, p.y - b.y, p.z - b.z);
        const c4 = c4Blast(d, p.armor);
        if (c4.health >= 1) this.applyDamage(p, null, 49, d, 'generic', c4.health, c4.armor);
      }
    }
  }

  _checkEnd() {
    if (this.over) return;
    const tA = this.players.some((p) => p.alive && p.team === 'T');
    const cA = this.players.some((p) => p.alive && p.team === 'CT');
    if (!cA) return this._end('T', 'ct_killed');
    if (!tA && this.bomb.state !== 'planted') return this._end('CT', 't_killed');
    if (this.bomb.state !== 'planted' && this.t >= this.rules.roundTime - 1e-9) return this._end('CT', 'time_ran_out');
  }

  _end(winner, reason) {
    if (this.over) return;
    this.over = true; this.winner = winner; this.reason = reason; this.endT = this.t;
    this.emit({ type: 'round_end', winner, reason });
  }
}

// C4 blast damage at distance d (u) to a player with `armor` points (docs/SIM.md "World and round").
//  - raw = 500 x exp(-d^2 / (2 sigma^2)), sigma = 1750 / 3 (the CS:GO formula: damage 500, radius 3.5 x 500);
//  - armor: health takes 0.5 x raw when the player has any armor, and the armor itself is never reduced. Measured on the
//    pros (40 annotated matches, 137 explosions; cs2bot/stats/build_bomb_checks.py -> web/data/stats/bomb_checks.json):
//    all 206 C4 hurts have dmg_armor 0 and none of the 184 armored survivors lost armor, unlike guns (combat.js,
//    CCSPlayer::OnTakeDamage with its armor cap) and HE (armor takes 40%). So the gun rule with the cap does not apply
//    to the C4 in CS2. The 0.5 is the CS:GO armor ratio of the blast; the data cannot check it (8 unarmored survivors).
export function c4Blast(d, armor) {
  const raw = 500 * Math.exp(-(d * d) / (2 * (1750 / 3) ** 2));
  return { health: Math.floor(armor > 0 ? raw * 0.5 : raw), armor: 0 };
}

// Scenario utility { smoke, flash, he, molotov } (or a list of names; 'incendiary' = molotov), clamped to the
// competitive grenade limits: 4 in total, 2 flashes, 1 of each other kind (gamemode_competitive.cfg).
export function parseUtility(u) {
  const out = { smoke: 0, flash: 0, he: 0, molotov: 0 };
  if (Array.isArray(u)) for (const k of u) { const n = k === 'incendiary' ? 'molotov' : k; if (n in out) out[n]++; }
  else if (u && typeof u === 'object') for (const k of Object.keys(u)) { const n = k === 'incendiary' ? 'molotov' : k; if (n in out) out[n] += Math.max(0, Math.floor(+u[k] || 0)); }
  let total = 0;
  for (const k of ['smoke', 'flash', 'molotov', 'he']) {
    out[k] = Math.min(out[k], GRENADE_LIMITS[k], GRENADE_LIMITS.total - total);
    total += out[k];
  }
  return out;
}

export { aimError, aimPoint, wrap180 };
