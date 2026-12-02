// CS ground movement at 64 Hz (Source / CS2 walk move: friction, then acceleration toward the wish speed).
//
//   const mv = makeMovement(constants, combat)          // reads sv_accelerate / sv_friction / sv_stopspeed
//   mv.wishSpeed(weapon, mode, scoped)                  // weapon max_speed (max_speed_alt scoped) x run/walk/crouch
//   mv.step(vx, vy, wishX, wishY, wishSpeed, dt)        // -> [vx, vy] after friction + acceleration
//
// Formulas (Source SDK CGameMovement::Friction / Accelerate, the ones CS2 inherits):
//   friction: speed = |v|; control = max(speed, sv_stopspeed); drop = control * sv_friction * dt;
//             v *= max(speed - drop, 0) / speed
//   accelerate: current = v . wishdir; add = wishspeed - current; if add > 0:
//             v += wishdir * min(add, sv_accelerate * dt * wishspeed)
// Mode factors are measured from pro data (combat.json speeds.ratio_of_weapon_max_speed): run 1.0, walk 0.52,
// crouch 0.34. Counter-strafing is not special-cased: it is simply a wish direction opposite to the velocity.

export const MODE_DEFAULT = { run: 1.0, walk: 0.52, crouch: 0.34 };

export function makeMovement(constants, combat) {
  const mv = constants && constants.movement ? constants.movement : {};
  const val = (k, d) => (mv[k] && mv[k].value != null ? mv[k].value : d);
  const accel = val('sv_accelerate', 5.5);
  const friction = val('sv_friction', 5.2);
  const stopspeed = val('sv_stopspeed', 80);
  const ratio = combat && combat.speeds && combat.speeds.ratio_of_weapon_max_speed;
  const modes = {
    run: ratio ? ratio.run.guns_median : MODE_DEFAULT.run,
    walk: ratio ? ratio.walk.guns_median : MODE_DEFAULT.walk,
    crouch: ratio ? ratio.crouch.guns_median : MODE_DEFAULT.crouch,
  };

  function wishSpeed(weapon, mode, scoped) {
    const base = weapon ? (scoped && weapon.max_speed_alt ? weapon.max_speed_alt : weapon.max_speed) : 250;
    return base * (modes[mode] ?? 1);
  }

  function step(vx, vy, wx, wy, ws, dt) {
    // friction (always on the ground)
    let sp = Math.hypot(vx, vy);
    if (sp > 0.1) {
      const control = sp < stopspeed ? stopspeed : sp;
      const drop = control * friction * dt;
      const ns = Math.max(sp - drop, 0);
      vx *= ns / sp; vy *= ns / sp;
    } else { vx = 0; vy = 0; }
    // acceleration
    const wl = Math.hypot(wx, wy);
    if (wl > 1e-9 && ws > 0) {
      wx /= wl; wy /= wl;
      const cur = vx * wx + vy * wy;
      const add = ws - cur;
      if (add > 0) {
        const a = Math.min(add, accel * dt * ws);
        vx += a * wx; vy += a * wy;
      }
    }
    return [vx, vy];
  }

  return { accel, friction, stopspeed, modes, wishSpeed, step };
}
