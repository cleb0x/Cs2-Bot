// Crosshair dynamics toward an engaged target (docs/SIM.md "Aim"). Every parameter is measured from the pros'
// 64 Hz view angles by cs2bot/stats/build_aim.py (web/data/stats/aim.json); nothing here is a hit probability.
//
//   const model = makeAimModel(aimJson)          // once per context
//   const ac = new AimController(model, rng)     // per player
//   ac.engage(t, offset, aimedAlready)            // new target: plan the primary flick (offset = crosshair - aim point, deg)
//   const o = ac.update(t, dt, targetAngVel)      // per tick: the crosshair offset { h, v } (deg) from the aim point
//   ac.busy(t)                                    // a submovement is in progress
//   ac.shift(t, dh, dv)                           // the aim point moved by (dh, dv) deg: re-aim with a correction
//   ac.flickEnd                                   // time the primary flick ends (speed < 20% of its peak, as measured)
//
// The mechanism (each step measured on 20,552 pro appearances in the 40 annotated matches):
//  1. reaction: the crosshair starts moving toward the enemy after the measured onset delay (body.js draws it);
//  1b. already aimed (offset <= 5 deg): one small adjustment toward the aim point with the measured pre-aimed gain and
//     scatter (aim.json aimed_adjust, scatter in units at the target);
//  2. primary flick: a minimum-jerk submovement whose duration follows the measured law in the amplitude, whose
//     endpoint falls short or long of the target by the measured gain scatter and to the side by the measured
//     perpendicular scatter (both growing with the amplitude);
//  3. corrections: after the measured gap, if the error left is above the player's correction threshold (drawn from
//     the measured share of flicks corrected by the error left), a corrective submovement with the measured gain;
//  4. tracking: between submovements the crosshair keeps its residual offset from the aim point, plus an
//     Ornstein-Uhlenbeck noise (measured sd and time constant) and a lag behind the target's angular velocity;
//  5. recoil: the eye is pulled against the aim punch by the measured compensation gains (vertical, horizontal);
//  6. the aim point is the measured aim height on the target, or the part of him that is exposed (body.js): when it
//     moves, shift() keeps the crosshair in place and a corrective submovement follows.

const D2R = Math.PI / 180;
const mj = (s) => (s <= 0 ? 0 : s >= 1 ? 1 : s * s * s * (10 + s * (-15 + 6 * s)));
// min-jerk: fraction of the movement time at which the speed rises above 10% / falls below 20% of its peak; the
// measured onset and end use the same thresholds (20 deg/s and 20% of the peak), so measured durations map to these
export const MJ_ON = 0.09, MJ_END = 0.871;

// piecewise-linear quantile function through the measured p10..p90 (tails to 0.6 p10 and p90 + (p90 - p75))
function qfn(q, lo = null, hi = null) {
  const k = [[0, lo ?? (q.p10 >= 0 ? 0.6 * q.p10 : q.p10 - (q.p25 - q.p10))], [0.1, q.p10], [0.25, q.p25], [0.5, q.p50], [0.75, q.p75], [0.9, q.p90], [1, hi ?? q.p90 + (q.p90 - q.p75)]];
  return (u) => {
    for (let i = 1; i < k.length; i++) if (u <= k[i][0]) return k[i - 1][1] + (k[i][1] - k[i - 1][1]) * (u - k[i - 1][0]) / (k[i][0] - k[i - 1][0]);
    return k[k.length - 1][1];
  };
}
// linear interpolation in log amplitude over a table [{ A, ... }]
function tableAt(rows, A, key) {
  if (A <= rows[0].A) return rows[0][key];
  for (let i = 1; i < rows.length; i++) {
    if (A <= rows[i].A) {
      const f = (Math.log(A) - Math.log(rows[i - 1].A)) / (Math.log(rows[i].A) - Math.log(rows[i - 1].A));
      return rows[i - 1][key] + (rows[i][key] - rows[i - 1][key]) * f;
    }
  }
  return rows[rows.length - 1][key];
}

export function makeAimModel(aim) {
  if (!aim || !aim.flick) throw new Error('aim: web/data/stats/aim.json is missing or has no flick block');
  const fl = aim.flick, mjl = fl.min_jerk_duration_law, cor = aim.corrections, ou = aim.tracking_ou;
  const rows = fl.endpoint_table.filter((r) => r.A <= 80);
  // correction threshold distribution: P(threshold <= e) = measured share of flicks corrected with error e left
  const trig = cor.trigger_by_end_error.map((b) => [(b.lo + b.hi) / 2, b.share_corrected]);
  const ap = aim.aim_point;
  const adj = aim.aimed_adjust.by_amplitude;
  return {
    raw: aim,
    onsetDelay: qfn(aim.reaction_delay_s.given_shot_within_1_5s, 0.05),
    // minimum-jerk duration of a submovement of amplitude A (deg), with the measured log scatter
    duration: (A, rng) => Math.max(0.04, (mjl.a + mjl.b * Math.log2(1 + A)) * Math.exp(rng.normal(0, mjl.log_sd))),
    // endpoint of a primary flick: gain along the movement and perpendicular scatter. The measured scatter includes
    // the tracking noise present at the flick's end (the controller adds it separately), so it is removed in
    // quadrature: motor sd = sqrt(measured^2 - ou_sd^2)
    endpoint: (A, rng, ouSd = 0) => {
      const along = Math.sqrt(Math.max(0, (tableAt(rows, A, 'gain_sd') * A) ** 2 - ouSd * ouSd));
      const perp = Math.sqrt(Math.max(0, tableAt(rows, A, 'perp_sd_deg') ** 2 - ouSd * ouSd));
      return { gain: rng.normal(tableAt(rows, A, 'gain_mean'), along / Math.max(A, 1e-6)), perp: rng.normal(0, perp) };
    },
    // pre-aimed adjustment (crosshair within aimedDeg of the aim point at the appearance): gain along the start offset
    // and scatter along / across it, measured in units at the target (aim.json aimed_adjust; about constant in units
    // across distances), converted to degrees at the target's distance d; the tracking noise at the shot is removed
    // in quadrature as for the flick endpoints
    adjust: (A, d, rng, ouSdDeg = 0) => {
      const upd = Math.max(d, 50) * D2R;                      // units per degree at the target
      const ou = ouSdDeg * upd;
      const along = Math.sqrt(Math.max(0, tableAt(adj, Math.max(A, adj[0].A), 'along_sd_units') ** 2 - ou * ou)) / upd;
      const perp = Math.sqrt(Math.max(0, tableAt(adj, Math.max(A, adj[0].A), 'perp_sd_units') ** 2 - ou * ou)) / upd;
      return { gain: tableAt(adj, Math.max(A, adj[0].A), 'gain_p50') + rng.normal(0, along) / Math.max(A, 0.05), perp: rng.normal(0, perp) };
    },
    // joint (onset delay, first shot after the flick end) of one pro flick engagement with a shot
    timing: (rng) => { const sm = fl.joint_timing.samples; const x = sm[Math.floor(rng() * sm.length)]; return { onset: x[0], post: x[1] }; },
    corrGap: qfn(cor.gap_after_flick_s, 0),
    corrGain: (rng) => rng.normal(cor.gain_mean, cor.gain_robust_sd),
    // threshold drawn from the measured trigger curve; with the rest of the mass the player does not correct
    corrThreshold: (rng) => {
      const u = rng();
      if (u <= trig[0][1]) return trig[0][0] * u / Math.max(1e-6, trig[0][1]);
      for (let i = 1; i < trig.length; i++) {
        if (u <= trig[i][1] && trig[i][1] > trig[i - 1][1]) return trig[i - 1][0] + (trig[i][0] - trig[i - 1][0]) * (u - trig[i - 1][1]) / (trig[i][1] - trig[i - 1][1]);
      }
      return Infinity;
    },
    postFlickShot: qfn(fl.first_shot_after_flick_end_s),
    // OU sd (deg per axis) at the target's distance: interpolated over the measured distance bands
    ouSdAt: (d) => {
      const rows = ou.by_distance;
      if (!rows || !rows.length) return ou.sd_deg;
      if (d <= rows[0].d_mean) return rows[0].sd_deg;
      for (let i = 1; i < rows.length; i++) if (d <= rows[i].d_mean) { const f = (d - rows[i - 1].d_mean) / (rows[i].d_mean - rows[i - 1].d_mean); return rows[i - 1].sd_deg + (rows[i].sd_deg - rows[i - 1].sd_deg) * f; }
      return rows[rows.length - 1].sd_deg;
    },
    ouSd: ou.sd_deg, ouTau: ou.tau_s,
    lagTau: aim.tracking.lag_law.tau_s,
    // aim point: crosshair height relative to the head centre at the first shot, standing / crouched target
    aimOffsetStand: (ap.offset_units_standing_target || ap.offset_units).p50,
    aimOffsetCrouch: (ap.offset_units_crouched_target || ap.offset_units).p50,
    compV: aim.ballistics ? aim.ballistics.recoil_compensation.vertical.slope : 0.88,
    compH: aim.ballistics ? Math.max(0, aim.ballistics.recoil_compensation.horizontal.slope) : 0,
    aimedDeg: 5,
    vOn: 60,          // deg/s toward the target: a submovement is under way (aim.json notes.submovement)
  };
}

export class AimController {
  constructor(model, rng) {
    this.m = model; this.rng = rng;
    this.oh = 0; this.ov = 0;               // OU noise (deg)
    this.rh = 0; this.rv = 0;               // residual offset from the aim point (deg)
    this.mv = null;                          // active submovement
    this.flickEnd = -Infinity;
    this.dist = 800;
    this.nextCheck = Infinity; this.thr = Infinity;
    this.log = null;                         // optional { flicks: [] } for tests
  }

  _plan(t, h, v, primary) {
    const A = Math.hypot(h, v);
    const m = this.m, rng = this.rng;
    let gain, perp;
    if (primary === 'adjust') ({ gain, perp } = m.adjust(A, this.dist, rng, m.ouSdAt(this.dist)));
    else if (primary) ({ gain, perp } = m.endpoint(A, rng, m.ouSdAt(this.dist)));
    else { gain = m.corrGain(rng); perp = 0; }
    const ux = A > 1e-6 ? h / A : 1, uy = A > 1e-6 ? v / A : 0;
    // end offset: (1 - gain) of the start offset along it, plus the perpendicular scatter
    const th = h * (1 - gain) - uy * perp, tv = v * (1 - gain) + ux * perp;
    const D = m.duration(A, rng);
    // the measured onset is where the speed passes 20 deg/s (about 10% of the peak): start the curve MJ_ON earlier
    const t0 = t - MJ_ON * D;
    this.mv = { t0, D, h0: h, v0: v, h1: th, v1: tv };
    if (this.log) this.log.push({ t, A, gain, perp, D, primary });
    return t0 + MJ_END * D;
  }

  // a new target: offset = crosshair minus aim point (deg; h horizontal, v vertical, positive = below).
  // Returns the time the primary flick ends (t when no flick is needed).
  engage(t, h, v, dist = 800) {
    this.dist = dist;
    this.rh = h; this.rv = v; this.mv = null;
    this.thr = this.m.corrThreshold(this.rng);
    if (Math.hypot(h, v) <= this.m.aimedDeg) {
      // already aimed: one small adjustment toward the aim point with the measured pre-aimed gain and scatter; the
      // engagement counts as aimed (no flick), so the first shot keeps the measured reaction given aimed
      this._plan(t, h, v, 'adjust');
      this.flickEnd = t;
      this.nextCheck = Infinity;
      return t;
    }
    const end = this._plan(t, h, v, true);
    this.flickEnd = end;
    this.nextCheck = Infinity;
    return end;
  }

  busy(t) { return !!this.mv && t < this.mv.t0 + this.mv.D * MJ_END; }

  // the aim point moved by (dh, dv) deg (e.g. to the part of the target that is exposed): the crosshair stays where
  // it is, so its offset from the new aim point grows by the same amount; a corrective submovement with the measured
  // correction gain follows after the measured gap
  shift(t, dh, dv) {
    this.rh += dh; this.rv += dv;
    if (this.mv) { this.mv.h0 += dh; this.mv.h1 += dh; this.mv.v0 += dv; this.mv.v1 += dv; }
    else this._plan(t + this.m.corrGap(this.rng()), this.rh, this.rv, false);
  }

  // advance one tick; omegaH = the target's horizontal angular velocity seen by the player (deg/s), dist = his
  // distance (u)
  update(t, dt, omegaH = 0, dist = 800) {
    const m = this.m;
    this.dist = dist;
    // OU noise of the hold / tracking phases (sd measured by distance)
    const a = Math.exp(-dt / m.ouTau), sd = m.ouSdAt(dist) * Math.sqrt(1 - a * a);
    this.oh = this.oh * a + this.rng.normal(0, sd);
    this.ov = this.ov * a + this.rng.normal(0, sd);
    let h = this.rh, v = this.rv;
    if (this.mv) {
      const mv = this.mv, s = (t - mv.t0) / mv.D;
      const k = mj(s);
      h = mv.h0 + (mv.h1 - mv.h0) * k; v = mv.v0 + (mv.v1 - mv.v0) * k;
      if (s >= 1) {
        this.rh = mv.h1; this.rv = mv.v1; this.mv = null;
        this.nextCheck = t + m.corrGap(this.rng());
      }
      // the noise builds up only once the movement is over (submovements carry their own endpoint scatter)
      const f = Math.max(0, Math.min(1, s));
      return { h: h + this.oh * f - m.lagTau * omegaH * f, v: v + this.ov * f };
    }
    if (t >= this.nextCheck) {
      if (Math.hypot(this.rh, this.rv) > this.thr) this._plan(t, this.rh, this.rv, false);
      else this.nextCheck = Infinity;
    }
    return { h: h + this.oh - m.lagTau * omegaH, v: v + this.ov };
  }
}
