// Who saw / heard what, and what a team remembers about its enemies.
// Mirrors cs2bot/brain/knowledge.py + constants.py exactly (tests/brain_parity.mjs checks both).
// No dependencies; works in browsers and Node.
//
//   seen(obs, tgt, los, smokes)          -> boolean (los = loadLOS(...) from ../los.js); isBlind(p), BLIND
//   computeSeenPairs(world, los, smokes) -> [[observer_pid, target_pid], ...]
//   footstepSounds(world, weapons)       -> [{ pid, x, y, z, kind: 'step' }]
//   shotSound(player)                    -> { pid, x, y, z, kind: 'shot' }  (call when a player fires a gun)
//   new TeamMemory(side).update(world, seenPairs, sounds, hurts); memory.snapshot(); memory.view(pid); memory.knownHp(e, pid)

export const K = Object.freeze({
  fov_tan_h: 4 / 3,            // tan(53.13 deg): 106.26 deg horizontal FOV at 16:9
  fov_tan_v: 3 / 4,            // tan(36.87 deg)
  eye_stand: 64,
  eye_duck: 46,
  body_z_stand: [64, 40, 12],
  body_z_duck: [46, 30, 12],
  duck_threshold: 0.5,
  smoke_radius: 144,
  smoke_max_s: 22.5,
  step_radius: 1100,
  walk_frac: 0.52,
  step_default_max_speed: 250,
  grounded_vz: 1.0,
  shot_radius: 3000,
  shot_radius_suppressed: 1000,
  suppressed_ids: [60, 61],
  shot_categories: ['pistol', 'smg', 'rifle', 'sniper', 'shotgun', 'mg'],
  sources: ['none', 'seen', 'heard'],
  call_delay_s: 0.8125,        // callout delay (s), measured: cs2bot/stats/build_comms.py -> web/data/stats/comms.json
  spawn_centroid: { T: [-756.0, -791.1, 111.0], CT: [257.3, 2415.2, -120.5] },
});

// Flash blindness (cs2bot/brain/constants.py BLIND_*; the simulator's rule, docs/SIM.md "Grenades"): an observer sees
// nobody while his remaining blind time is more than see_frac of that flash's total and the flash lasted at least min_s.
// Not in K: the shipped model.json constants predate the rule (knowledge_version 1, docs/BRAIN.md).
export const BLIND = Object.freeze({ see_frac: 0.3, min_s: 1.2, knowledge_version: 2 });

// p.flash = remaining blind seconds; p.flash_total (CONTRACTS world) or p.flashTotal (simulator) = that flash's total
export function isBlind(p) {
  const f = +p.flash || 0, tot = +(p.flash_total ?? p.flashTotal ?? 0) || 0;
  return f > 0 && tot >= BLIND.min_s && f > BLIND.see_frac * tot;
}

const DEG = Math.PI / 180;

// Pinhole camera frustum test (pitch > 0 looks down), same formula as knowledge.in_frustum.
export function inFrustum(ex, ey, ez, yawDeg, pitchDeg, px, py, pz) {
  const yaw = yawDeg * DEG, pit = pitchDeg * DEG;
  const dx = px - ex, dy = py - ey, dz = pz - ez;
  const cp = Math.cos(pit), sp = Math.sin(pit), cy = Math.cos(yaw), sy = Math.sin(yaw);
  const fw = dx * cp * cy + dy * cp * sy - dz * sp;
  const rt = dx * sy - dy * cy;
  const up = dx * sp * cy + dy * sp * sy + dz * cp;
  return fw > 0 && Math.abs(rt) <= K.fov_tan_h * fw && Math.abs(up) <= K.fov_tan_v * fw;
}

// True if segment a->b passes within smoke_radius of any smoke centre. smokes: [{x,y,z}] or [[x,y,z]].
export function smokeBlocked(ax, ay, az, bx, by, bz, smokes) {
  if (!smokes || smokes.length === 0) return false;
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const L2 = Math.max(abx * abx + aby * aby + abz * abz, 1e-12);
  const r2 = K.smoke_radius * K.smoke_radius;
  for (const s of smokes) {
    const sx = Array.isArray(s) ? s[0] : s.x, sy = Array.isArray(s) ? s[1] : s.y, sz = Array.isArray(s) ? s[2] : s.z;
    let t = ((sx - ax) * abx + (sy - ay) * aby + (sz - az) * abz) / L2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const qx = ax + t * abx - sx, qy = ay + t * aby - sy, qz = az + t * abz - sz;
    if (qx * qx + qy * qy + qz * qz < r2) return true;
  }
  return false;
}

// seen(observer, target): both alive; the observer is not flash-blinded (isBlind); no eye->body-point segment touches
// a smoke; some body point is in the frustum with a clear static line of sight. `los.visible(ax,ay,az,bx,by,bz)`
// (web/js/los.js).
export function seen(obs, tgt, los, smokes) {
  if (!obs.alive || !tgt.alive) return false;
  if (isBlind(obs)) return false;
  const ex = obs.x, ey = obs.y, ez = obs.z + (obs.ducking ? K.eye_duck : K.eye_stand);
  const offs = tgt.ducking ? K.body_z_duck : K.body_z_stand;
  if (smokes && smokes.length) {
    for (const oz of offs) if (smokeBlocked(ex, ey, ez, tgt.x, tgt.y, tgt.z + oz, smokes)) return false;
  }
  for (const oz of offs) {
    const pz = tgt.z + oz;
    if (!inFrustum(ex, ey, ez, obs.yaw, obs.pitch, tgt.x, tgt.y, pz)) continue;
    if (los.visible(ex, ey, ez, tgt.x, tgt.y, pz)) return true;
  }
  return false;
}

export function computeSeenPairs(world, los, smokes) {
  const out = [];
  for (const o of world.players) for (const e of world.players) {
    if (o.team !== e.team && seen(o, e, los, smokes)) out.push([o.pid, e.pid]);
  }
  return out;
}

export function maxSpeed(weaponId, weapons) {
  const w = weapons ? weapons[String(weaponId)] : null;
  return w && w.max_speed ? w.max_speed : K.step_default_max_speed;
}

export function isGrounded(p) {
  if (p.grounded !== undefined && p.grounded !== null) return !!p.grounded;
  return Math.abs(p.vz || 0) < K.grounded_vz;
}

export function makesFootsteps(p, weapons) {
  return !!p.alive && isGrounded(p) && Math.hypot(p.vx, p.vy) > K.walk_frac * maxSpeed(p.weapon_id, weapons);
}

export function footstepSounds(world, weapons) {
  return world.players.filter((p) => makesFootsteps(p, weapons)).map((p) => ({ pid: p.pid, x: p.x, y: p.y, z: p.z, kind: 'step' }));
}

export function isShotWeapon(weaponId, weapons) {
  const w = weapons ? weapons[String(weaponId)] : null;
  return !!w && K.shot_categories.includes(w.category);
}

export function shotSound(p) {
  return { pid: p.pid, x: p.x, y: p.y, z: p.z, kind: 'shot' };
}

export function soundRadius(sound, shooter) {
  if (sound.kind === 'shot') {
    return shooter && K.suppressed_ids.includes(Number(shooter.weapon_id)) ? K.shot_radius_suppressed : K.shot_radius;
  }
  return K.step_radius;
}

// What one team knows about its enemies (same rules as knowledge.TeamMemory in Python, docs/BRAIN.md):
//   direct  per own player: what HE saw or heard himself, known to him at once;
//   called  the team's shared knowledge: an observation of any teammate reaches the team K.call_delay_s later (the
//           measured callout delay). `enemies` holds this layer, plus the kill-feed `dead` flag and `seen_by` (the own
//           players who see the enemy now, i.e. their direct sight).
// view(pid) merges both for one player (newer information wins, direct on a tie). Damage the team dealt is known to
// the shooter at once and to the team after the same delay (knownHp). The enemy alive count is the scoreboard.
export class TeamMemory {
  constructor(side, callDelay = null) {
    this.side = side;
    this.delay = callDelay == null ? K.call_delay_s : Number(callDelay);
    this.enemies = new Map();   // pid -> { pid, x, y, z, t, source, dead, seen_by: [], dmg }
    this.direct = new Map();    // own pid -> Map(enemy pid -> { x, y, z, t, source })
    this.pending = [];          // observations not yet called, in time order
    this.dmgPending = [];       // damage not yet called { t, obs, pid, dmg }
    this.enemiesAlive = 0;
    this.t = null;
    // the last time any teammate saw an enemy (seen_by holds only who sees him NOW): the team contact age of the
    // gait (web/js/sim/gait.js; build_movement.team_step_features computes the same per step). Not in the snapshot.
    this.lastSeenT = -Infinity;
  }

  _entry(p, t) {
    let e = this.enemies.get(p.pid);
    if (!e) {
      const s = K.spawn_centroid[p.team];
      e = { pid: p.pid, x: s[0], y: s[1], z: s[2], t, source: 'none', dead: false, seen_by: [], dmg: 0 };
      this.enemies.set(p.pid, e);
    }
    return e;
  }

  _setDirect(o, ep, obs) {
    let d = this.direct.get(o);
    if (!d) { d = new Map(); this.direct.set(o, d); }
    d.set(ep, obs);
  }

  // hurts: [{ attacker, victim, dmg }] health damage dealt since the last update (dmg capped at the victim's HP)
  update(world, seenPairs = [], sounds = [], hurts = []) {
    const t = world.t;
    this.t = t;
    const byId = new Map(world.players.map((p) => [p.pid, p]));
    const own = new Set(world.players.filter((p) => p.team === this.side).map((p) => p.pid));
    for (const p of world.players) {
      if (p.team !== this.side) {
        const e = this._entry(p, t);
        e.dead = !p.alive;
        e.seen_by = [];
      }
    }
    const teamObs = new Map();
    for (const [o, tg] of seenPairs) {
      const po = byId.get(o), pt = byId.get(tg);
      if (!po || !pt || !own.has(o) || own.has(tg) || !po.alive || !pt.alive) continue;
      const e = this.enemies.get(tg);
      e.seen_by.push(o);
      const obs = { x: pt.x, y: pt.y, z: pt.z, t, source: 'seen' };
      this._setDirect(o, tg, { ...obs });
      teamObs.set(tg, obs);
      this.lastSeenT = t;
    }
    const listeners = world.players.filter((p) => p.team === this.side && p.alive);
    for (const s of sounds) {
      const src = byId.get(s.pid);
      if (!src || own.has(s.pid) || !src.alive) continue;
      const e = this.enemies.get(s.pid);
      const r = soundRadius(s, src), r2 = r * r;
      let heard = false;
      for (const q of listeners) {
        const dx = q.x - s.x, dy = q.y - s.y, dz = q.z - s.z;
        if (dx * dx + dy * dy + dz * dz <= r2) {
          heard = true;
          if (!e.seen_by.includes(q.pid)) this._setDirect(q.pid, s.pid, { x: s.x, y: s.y, z: s.z, t, source: 'heard' });
        }
      }
      if (heard && !e.seen_by.length) teamObs.set(s.pid, { x: s.x, y: s.y, z: s.z, t, source: 'heard' });
    }
    for (const pid of [...teamObs.keys()].sort((a, b) => a - b)) this.pending.push({ ...teamObs.get(pid), pid });
    for (const h of hurts || []) {
      if (own.has(h.attacker) && this.enemies.has(h.victim) && !own.has(h.victim) && h.dmg > 0) {
        this.dmgPending.push({ t, obs: h.attacker, pid: h.victim, dmg: Number(h.dmg) });
      }
    }
    // calls arrive after the delay (records are in time order)
    const lim = t - this.delay + 1e-6;
    let n = 0;
    while (n < this.pending.length && this.pending[n].t <= lim) {
      const r = this.pending[n], e = this.enemies.get(r.pid);
      e.x = r.x; e.y = r.y; e.z = r.z; e.t = r.t; e.source = r.source;
      n++;
    }
    if (n) this.pending.splice(0, n);
    n = 0;
    while (n < this.dmgPending.length && this.dmgPending[n].t <= lim) {
      const r = this.dmgPending[n];
      this.enemies.get(r.pid).dmg += r.dmg;
      n++;
    }
    if (n) this.dmgPending.splice(0, n);
    let c = 0;
    for (const p of world.players) if (p.team !== this.side && p.alive) c++;
    this.enemiesAlive = c;
    return this;
  }

  // 100 minus the damage the team dealt to the enemy that this viewer knows of (min 1)
  knownHp(enemyPid, viewer = null) {
    const e = this.enemies.get(enemyPid);
    let dmg = e ? e.dmg : 0;
    if (viewer != null) for (const r of this.dmgPending) if (r.pid === enemyPid && r.obs === viewer) dmg += r.dmg;
    return Math.max(1, 100 - dmg);
  }

  // what player `pid` knows about each enemy: Map(enemy pid -> { pid, x, y, z, t, source, dead, seen_now, via, hp })
  view(pid) {
    const d = this.direct.get(pid);
    const out = new Map();
    for (const [ep, e] of this.enemies) {
      const q = d ? d.get(ep) : undefined;
      const useD = q !== undefined && q.t >= e.t;
      const src = useD ? q : e;
      out.set(ep, { pid: ep, x: src.x, y: src.y, z: src.z, t: src.t, source: src.source, dead: e.dead,
        seen_now: e.seen_by.includes(pid), via: useD ? 'self' : 'team', hp: this.knownHp(ep, pid) });
    }
    return out;
  }

  snapshot() {
    const enemies = [...this.enemies.values()].sort((a, b) => a.pid - b.pid)
      .map((e) => ({ ...e, seen_by: [...e.seen_by].sort((a, b) => a - b) }));
    const direct = [];
    for (const o of [...this.direct.keys()].sort((a, b) => a - b)) {
      const d = this.direct.get(o);
      for (const ep of [...d.keys()].sort((a, b) => a - b)) { const q = d.get(ep); direct.push({ obs: o, pid: ep, x: q.x, y: q.y, z: q.z, t: q.t, source: q.source }); }
    }
    const pend = new Map();
    for (const r of this.dmgPending) { const k = r.obs * 1024 + r.pid; pend.set(k, (pend.get(k) || 0) + r.dmg); }
    const dmg_pending = [...pend.keys()].sort((a, b) => a - b).map((k) => ({ obs: Math.floor(k / 1024), pid: k % 1024, dmg: pend.get(k) }));
    return { side: this.side, t: this.t, enemies_alive: this.enemiesAlive, call_delay: this.delay, enemies, direct, dmg_pending };
  }

  // calls still in flight are not part of a snapshot (own pending damage is)
  static fromSnapshot(snap) {
    const m = new TeamMemory(snap.side, snap.call_delay ?? null);
    m.t = snap.t ?? null;
    m.enemiesAlive = snap.enemies_alive;
    for (const e of snap.enemies) m.enemies.set(e.pid, { ...e, seen_by: [...e.seen_by], dmg: Number(e.dmg || 0) });
    for (const q of snap.direct || []) m._setDirect(q.obs, q.pid, { x: q.x, y: q.y, z: q.z, t: q.t, source: q.source });
    for (const r of snap.dmg_pending || []) m.dmgPending.push({ t: m.t, obs: r.obs, pid: r.pid, dmg: Number(r.dmg) });
    return m;
  }
}

// view(pid) computed from a snapshot (features use this): Map(enemy pid -> view entry)
export function snapshotView(snap, pid) {
  const d = new Map((snap.direct || []).filter((q) => q.obs === pid).map((q) => [q.pid, q]));
  const pend = new Map((snap.dmg_pending || []).filter((r) => r.obs === pid).map((r) => [r.pid, r.dmg]));
  const out = new Map();
  for (const e of snap.enemies) {
    const q = d.get(e.pid);
    const useD = q !== undefined && q.t >= e.t;
    const src = useD ? q : e;
    const dmg = Number(e.dmg || 0) + Number(pend.get(e.pid) || 0);
    out.set(e.pid, { pid: e.pid, x: src.x, y: src.y, z: src.z, t: src.t, source: src.source, dead: e.dead,
      seen_now: e.seen_by.includes(pid), via: useD ? 'self' : 'team', hp: Math.max(1, 100 - dmg) });
  }
  return out;
}
