// Grenades in flight for replays (pro and simulated, the same reconstruction for both): each flash, HE and molotov
// detonation event of a replay becomes a flight on the simulator's ballistic arc (sim/grenades.js nadePos) from the
// thrower's eye at the release to the detonation point. The replay format has no release event, so the release is the
// detonation minus the measured flight time (utility.json flight_s p50: flash 1.61 s, HE 1.62 s; molotov
// min(2, 0.7 + d / 1050) s, the simulator's fit; grenades.js grenadeRules) and the thrower's position comes from his
// track at that frame. This is the reconstruction of the pro measurement (cs2bot/stats/build_behaviour.py), which
// takes the release from grenade_thrown instead. Bounces are not reconstructed. Smokes are not drawn in flight.
//
//   const flights = await replayFlights(rep, sample)      // sample(track, frame) -> { x, y, z, flags }
//   state.projectiles = projectilesAt(flights, frame, rep.hz)   // render.js drawProjectile
import { nadePos, grenadeRules } from './sim/grenades.js';

let rulesP = null;
// flight times from data/stats/utility.json (measured), else the simulator's defaults
function flightRules() {
  if (!rulesP) {
    rulesP = fetch('data/stats/utility.json').then((r) => (r.ok ? r.json() : null)).catch(() => null)
      .then((u) => grenadeRules({}, u));
  }
  return rulesP;
}

const KINDS = { flash: 'flash', he: 'he', molotov: 'molotov' };

export async function replayFlights(rep, sample) {
  const R = await flightRules();
  const hz = rep.hz, out = [];
  for (const e of rep.events) {
    const kind = KINDS[e.type];
    if (!kind || e.pid == null || e.x == null) continue;
    const tr = rep.byPid ? rep.byPid.get(e.pid) : rep.tracks.find((t) => t.pid === e.pid);
    if (!tr) continue;
    let T = kind === 'flash' ? R.flash.fuse : kind === 'he' ? R.he.fuse : R.fire.flight(1015);
    let p = null;
    for (let it = 0; it < (kind === 'molotov' ? 3 : 1); it++) {
      p = sample(tr, Math.max(0, e.f - T * hz));
      if (kind === 'molotov') T = R.fire.flight(Math.hypot(e.x - p.x, e.y - p.y));
    }
    p = sample(tr, Math.max(0, e.f - T * hz));
    if (!p || !(p.flags & 1)) continue;                   // the thrower must be alive at the release
    const eye = p.z + (p.flags & 8 ? 46 : 64);
    out.push({ kind, team: tr.team, f0: e.f - T * hz, f1: e.f, g: { p0: [p.x, p.y, eye], t_rel: (e.f - T * hz) / hz, T, x: e.x, y: e.y, z: e.z ?? p.z } });
  }
  return out;
}

export function projectilesAt(flights, f, hz) {
  const out = [];
  for (const fl of flights) {
    if (f < fl.f0 || f >= fl.f1) continue;
    const t = f / hz, g = fl.g, now = nadePos(g, t), arc = [];
    for (let i = 0; i <= 8; i++) { const q = nadePos(g, g.t_rel + (t - g.t_rel) * i / 8); arc.push([Math.round(q[0]), Math.round(q[1])]); }
    out.push({ kind: fl.kind, team: fl.team, x: now[0], y: now[1], z: now[2], t_left: (fl.f1 - f) / hz, arc });
  }
  return out;
}
