// Small shared geometry helpers (no imports).

export const D2R = Math.PI / 180;
export const R2D = 180 / Math.PI;
export const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

// Aim point on a target (upper chest / neck). The same point is used for aiming, for the aim-error test of
// a shot and for the shot's line-of-sight check.
export function aimPoint(tg) { return [tg.x, tg.y, tg.z + (tg.ducking ? 36 : 52)]; }

// Angle (deg) between p's view direction (yaw, pitch; pitch > 0 looks down) and the direction eye -> (x, y, z).
export function aimError(p, ex, ey, ez, x, y, z) {
  const yaw = p.yaw * D2R, pit = p.pitch * D2R;
  const fx = Math.cos(pit) * Math.cos(yaw), fy = Math.cos(pit) * Math.sin(yaw), fz = -Math.sin(pit);
  const dx = x - ex, dy = y - ey, dz = z - ez, L = Math.hypot(dx, dy, dz) || 1;
  const c = (fx * dx + fy * dy + fz * dz) / L;
  return Math.acos(Math.max(-1, Math.min(1, c))) * R2D;
}

export const yawTo = (ax, ay, bx, by) => Math.atan2(by - ay, bx - ax) * R2D;
export const dist2 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
