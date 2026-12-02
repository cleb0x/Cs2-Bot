// Who saw / heard what, and what a team remembers about its enemies.
// Mirrors cs2bot/brain/knowledge.py + constants.py exactly (tests/brain_parity.mjs checks both).
// No dependencies; works in browsers and Node.
//
//   seen(obs, tgt, los, smokes)          -> boolean (los = loadLOS(...) from ../los.js)
//   computeSeenPairs(world, los, smokes) -> [[observer_pid, target_pid], ...]
//   footstepSounds(world, weapons)       -> [{ pid, x, y, z, kind: 'step' }]
//   shotSound(player)                    -> { pid, x, y, z, kind: 'shot' }  (call when a player fires a gun)
//   new TeamMemory(side).update(world, seenPairs, sounds); memory.snapshot()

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
  spawn_centroid: { T: [-756.0, -791.1, 111.0], CT: [257.3, 2415.2, -120.5] },
});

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

// seen(observer, target): both alive; no eye->body-point segment touches a smoke; some body point is in
// the frustum with a clear static line of sight. `los.visible(ax,ay,az,bx,by,bz)` (web/js/los.js).
export function seen(obs, tgt, los, smokes) {
  if (!obs.alive || !tgt.alive) return false;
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

// Team-shared memory of the enemies (same update rule as knowledge.TeamMemory in Python).
export class TeamMemory {
  constructor(side) {
    this.side = side;
    this.enemies = new Map();   // pid -> { pid, x, y, z, t, source, dead, seen_by: [] }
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
      e = { pid: p.pid, x: s[0], y: s[1], z: s[2], t, source: 'none', dead: false, seen_by: [] };
      this.enemies.set(p.pid, e);
    }
    return e;
  }

  update(world, seenPairs = [], sounds = []) {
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
    for (const [o, tg] of seenPairs) {
      const po = byId.get(o), pt = byId.get(tg);
      if (!po || !pt || !own.has(o) || own.has(tg) || !po.alive || !pt.alive) continue;
      const e = this.enemies.get(tg);
      e.x = pt.x; e.y = pt.y; e.z = pt.z; e.t = t; e.source = 'seen';
      e.seen_by.push(o);
      this.lastSeenT = t;
    }
    const listeners = world.players.filter((p) => p.team === this.side && p.alive);
    for (const s of sounds) {
      const src = byId.get(s.pid);
      if (!src || own.has(s.pid) || !src.alive) continue;
      const e = this.enemies.get(s.pid);
      if (e.seen_by.length) continue;
      const r = soundRadius(s, src), r2 = r * r;
      let heard = false;
      for (const q of listeners) {
        const dx = q.x - s.x, dy = q.y - s.y, dz = q.z - s.z;
        if (dx * dx + dy * dy + dz * dz <= r2) { heard = true; break; }
      }
      if (heard) { e.x = s.x; e.y = s.y; e.z = s.z; e.t = t; e.source = 'heard'; }
    }
    let n = 0;
    for (const p of world.players) if (p.team !== this.side && p.alive) n++;
    this.enemiesAlive = n;
    return this;
  }

  snapshot() {
    const enemies = [...this.enemies.values()].sort((a, b) => a.pid - b.pid)
      .map((e) => ({ ...e, seen_by: [...e.seen_by].sort((a, b) => a - b) }));
    return { side: this.side, t: this.t, enemies_alive: this.enemiesAlive, enemies };
  }

  static fromSnapshot(snap) {
    const m = new TeamMemory(snap.side);
    m.t = snap.t ?? null;
    m.enemiesAlive = snap.enemies_alive;
    for (const e of snap.enemies) m.enemies.set(e.pid, { ...e, seen_by: [...e.seen_by] });
    return m;
  }
}
