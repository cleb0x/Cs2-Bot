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
//  2. primary flick: a minimum-jerk submovement whose duration follows the measured law in the amplitude and whose
//     endpoint is one of the measured pro flicks of about the same amplitude (gain along the movement and the
//     perpendicular error, relative to the aim point: aim.json flick.endpoint_samples, train); that endpoint has the
//     tracking noise of the moment in it, so the flick carries none and the noise process starts again from it;
//  3. corrections: after the measured gap, if the error left is above the player's correction threshold (drawn from
//     the measured share of flicks corrected by the error left), a corrective submovement with the measured gain;
//  4. tracking: between submovements the crosshair keeps its residual offset from the aim point, plus a smooth
//     second-order noise (x'' = -2 zeta omega x' - omega^2 x + white noise: the measured time structure of the pros'
//     tracking error, whose speed stays correlated over 2-3 ticks; sd by distance, vertical / horizontal ratio, all
//     from aim.json tracking_noise / tracking_ou) and a lag behind the target's angular velocity;
//  5. recoil: the eye is pulled against the aim punch by the measured compensation gains (vertical: the slope with
//     the bullet of the pull as the instrument, on the medians per bullet; horizontal: none, as measured);
//  6. the aim point is the measured aim height on the target, or the part of him that is exposed (body.js): when it
//     moves, shift() keeps the crosshair in place and a corrective submovement follows.
//  7. the trigger (model fields readiness, triggerRate, repullRate, continueProb, releaseDelay, stopPlan, strafeRate,
//     strafeDuration, pullMoment; aim.json trigger / repull / pulls, cs2bot/stats/aim_engaged.py): body.js pulls the
//     trigger by the measured hazard of the crosshair error, keeps it down bullet by bullet and releases it as the
//     pros do. These are timing mechanisms; where a bullet goes is the crosshair's (ballistics.js).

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
// piecewise-linear term at x over knots (clamped at the ends), as cs2bot/stats/aim_engaged.py knot_index
export function knotAt(knots, coef, x) {
  const n = knots.length;
  if (x <= knots[0]) return coef[0];
  if (x >= knots[n - 1]) return coef[n - 1];
  let i = 0;
  while (i + 2 < n && x >= knots[i + 1]) i++;
  const f = (x - knots[i]) / (knots[i + 1] - knots[i]);
  return coef[i] * (1 - f) + coef[i + 1] * f;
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

// Exact one-step transition of the unit-variance process x'' = -2 z w x' - w^2 x + noise over dt: Phi = expm(A dt)
// (Taylor series; |A dt| < 1 at 64 Hz) and the Cholesky factor of the step noise Q = S - Phi S Phi^T, where
// S = diag(1, w^2) is the stationary covariance of (x, x').
export function secondOrderStep(w, z, dt) {
  const A = [[0, 1], [-w * w, -2 * z * w]];
  let P = [[1, 0], [0, 1]], T = [[1, 0], [0, 1]];
  for (let k = 1; k <= 24; k++) {
    T = [[(T[0][0] * A[0][0] + T[0][1] * A[1][0]) * dt / k, (T[0][0] * A[0][1] + T[0][1] * A[1][1]) * dt / k],
         [(T[1][0] * A[0][0] + T[1][1] * A[1][0]) * dt / k, (T[1][0] * A[0][1] + T[1][1] * A[1][1]) * dt / k]];
    P = [[P[0][0] + T[0][0], P[0][1] + T[0][1]], [P[1][0] + T[1][0], P[1][1] + T[1][1]]];
  }
  const s0 = 1, s1 = w * w;
  const q00 = s0 - (P[0][0] * P[0][0] * s0 + P[0][1] * P[0][1] * s1);
  const q01 = -(P[0][0] * P[1][0] * s0 + P[0][1] * P[1][1] * s1);
  const q11 = s1 - (P[1][0] * P[1][0] * s0 + P[1][1] * P[1][1] * s1);
  const l00 = Math.sqrt(Math.max(q00, 0)), l10 = l00 > 0 ? q01 / l00 : 0, l11 = Math.sqrt(Math.max(q11 - l10 * l10, 0));
  return { P, L: [[l00, 0], [l10, l11]] };
}

export function makeAimModel(aim) {
  if (!aim || !aim.flick) throw new Error('aim: web/data/stats/aim.json is missing or has no flick block');
  if (!aim.tracking_noise) throw new Error('aim: aim.json has no tracking_noise block (python -m cs2bot.stats.build_aim)');
  const fl = aim.flick, mjl = fl.min_jerk_duration_law, cor = aim.corrections, ou = aim.tracking_ou, tn = aim.tracking_noise;
  // the noise by distance (aim.json tracking_noise.by_distance): omega and the stationary sd per axis, linear in the
  // distance between the bands' mean distances
  const nb = tn.by_distance;
  const noiseAt = (d) => {
    let i = 0;
    while (i + 1 < nb.length && d > nb[i + 1].d_mean) i++;
    const a = nb[i], b = nb[Math.min(i + 1, nb.length - 1)];
    const f = b === a ? 0 : Math.max(0, Math.min(1, (d - a.d_mean) / (b.d_mean - a.d_mean)));
    return { w: a.omega_rad_s + (b.omega_rad_s - a.omega_rad_s) * f, sh: a.sd_h_deg + (b.sd_h_deg - a.sd_h_deg) * f, sv: a.sd_v_deg + (b.sd_v_deg - a.sd_v_deg) * f };
  };
  const steps = new Map();
  const tz = aim.trigger || null, rp = aim.repull || null, pulls = aim.pulls || null, pc = pulls ? pulls.continuation : null;
  // piecewise-linear quantile function through the measured p2..p98
  const q7 = (q) => { const k = [[0, q.p2], [0.1, q.p10], [0.25, q.p25], [0.5, q.p50], [0.75, q.p75], [0.9, q.p90], [1, q.p98]]; return (u) => { for (let i = 1; i < k.length; i++) if (u <= k[i][0]) return k[i - 1][1] + (k[i][1] - k[i - 1][1]) * (u - k[i - 1][0]) / (k[i][0] - k[i - 1][0]); return k[k.length - 1][1]; }; };
  const fs = aim.ballistics && aim.ballistics.flick_shots;
  const jm = fs && /closest_approach_jitter_(\d+)ms/.exec(fs.best || '');
  const jitterMs = fs && fs.best === 'closest_approach' ? 0 : jm ? +jm[1] : null;
  // measured tracking sd (deg, mean-removed runs, h and v pooled) at the target's distance, interpolated over the
  // measured distance bands
  const ouSdAt = (d) => {
    const rows = ou.by_distance;
    if (!rows || !rows.length) return ou.sd_deg;
    if (d <= rows[0].d_mean) return rows[0].sd_deg;
    for (let i = 1; i < rows.length; i++) if (d <= rows[i].d_mean) { const f = (d - rows[i - 1].d_mean) / (rows[i].d_mean - rows[i - 1].d_mean); return rows[i - 1].sd_deg + (rows[i].sd_deg - rows[i - 1].sd_deg) * f; }
    return rows[rows.length - 1].sd_deg;
  };
  const rows = fl.endpoint_table.filter((r) => r.A <= 80);
  // measured flick endpoints (sorted by amplitude): the controller draws one of the EPK nearest in amplitude
  const eps = fl.endpoint_samples && fl.endpoint_samples.rows && fl.endpoint_samples.rows.length >= 50 ? fl.endpoint_samples.rows : null;
  const EPK = 200;
  // correction threshold distribution: P(threshold <= e) = measured share of flicks corrected with error e left
  // (among the flicks followed by a shot when measured: the body always means to shoot its target)
  const trig = (cor.trigger_by_end_error_given_shot || cor.trigger_by_end_error).map((b) => [(b.lo + b.hi) / 2, b.share_corrected]);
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
      if (eps) {
        // one of the measured pro flicks nearest in amplitude (aim.json flick.endpoint_samples: the joint gain and
        // perpendicular error at the end, relative to the aim point). The measured endpoint has the tracking noise of
        // that moment in it, so the flick carries no noise of its own and the noise process starts again from the
        // endpoint (update: quiet movement)
        let lo = 0, hi = eps.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (eps[mid][0] < A) lo = mid + 1; else hi = mid; }
        const a = Math.max(0, Math.min(eps.length - EPK, lo - (EPK >> 1)));
        const [, g, pp] = eps[a + Math.floor(rng() * Math.min(EPK, eps.length))];
        return { gain: g, perp: pp, quiet: true };
      }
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
    ouSdAt,
    // the tracking noise at distance d: omega (rad/s) and the stationary sd per axis (deg); noiseSdAt(d) is the pooled
    // stationary sd (removed in quadrature from the measured endpoint scatter)
    noiseAt,
    noiseSdAt: (d) => { const n = noiseAt(d); return Math.sqrt((n.sh * n.sh + n.sv * n.sv) / 2); },
    // one-step transition of the unit process with omega w at dt (cached per 0.05 rad/s)
    step: (w, dt) => {
      const k = Math.round(w * 20) + ':' + dt;
      let st = steps.get(k);
      if (!st) { st = secondOrderStep(Math.round(w * 20) / 20, tn.zeta, dt); steps.set(k, st); }
      return st;
    },
    lagTau: aim.tracking.lag_law.tau_s,
    // the trigger (aim.json trigger, cs2bot/stats/aim_engaged.py): a readiness time after the appearance, then a pull
    // hazard of the crosshair error (units at the target), the view speed, the own speed and the distance
    readiness: tz ? (aimed, rng, cat) => { const R = tz.readiness_lognormal, r = cat === 'sniper' && R.sniper ? R.sniper : aimed ? R.aimed : R.flick; return Math.exp(rng.normal(r.mu, r.sigma)); } : null,
    triggerRate: tz ? (cat, e, v, s, d) => {
      const ci = tz.categories.indexOf(cat), inp = { e, v, s, d };
      let x = tz.coef.b[ci < 0 ? tz.categories.indexOf('rifle') : ci];
      for (const k of Object.keys(tz.knots)) x += knotAt(tz.knots[k], tz.coef[k], inp[k]);
      return Math.exp(x);
    } : null,
    // re-pulls (aim.json repull): the hazard of the next pull after a release, by the time since the last shot
    repullRate: rp ? (cat, e, v, d, tau) => {
      const ci = rp.categories.indexOf(cat);
      const k = rp.knots, c = rp.coef;
      return Math.exp(c.b[ci < 0 ? rp.categories.indexOf('rifle') : ci] + knotAt(k.e, c.e, e) + knotAt(k.v, c.v, v) + knotAt(k.d, c.d, d) + knotAt(k.tau, c.tau, tau));
    } : null,
    // the trigger stays down for the next bullet (aim.json pulls.continuation): eb = where this bullet goes without the
    // spread (error to the aim point, units at the target), ia = its inaccuracy at the target (units), d = distance
    continueProb: pc ? (cat, eb, ia, d, n) => {
      const ci = pc.categories.indexOf(cat), inp = { eb, ia, d, k: n };
      let x = pc.coef.b[ci < 0 ? pc.categories.indexOf('rifle') : ci];
      for (const k of Object.keys(pc.knots)) x += knotAt(pc.knots[k], pc.coef[k], inp[k]);
      return 1 / (1 + Math.exp(-x));
    } : null,
    // the trigger release after the target's death ('kill') or loss of sight ('lost'), s (measured quantiles, train)
    releaseDelay: pulls ? (cat, kind, u) => {
      const b = (kind === 'kill' ? pulls.release_after_kill_s : pulls.release_after_loss_of_sight_s)[cat === 'pistol' || cat === 'smg' ? cat : 'rifle'];
      return b && b.train ? q7(b.train)(u) : 0;
    } : null,
    // a moving player's stop before the shot (aim.json pulls.stop_to_shot): no stop with the measured share, else the
    // measured time from the stop input to the shot
    stopPlan: pulls ? (cat, rng) => {
      const b = pulls.stop_to_shot.by_category[cat === 'pistol' || cat === 'smg' ? cat : 'rifle'];
      const tr = b && b.train;
      if (!tr) return { stop: true, delay: 0.06 };
      if (rng() < tr.share_no_stop) return { stop: false, delay: 0 };
      return { stop: true, delay: q7(tr.stop_to_shot_s)(rng()) };
    } : null,
    // strafes between pulls (aim.json pulls.strafes_between_pulls): starts per second and how long the key is held
    strafeRate: pulls ? (cat) => { const b = pulls.strafes_between_pulls.by_category[cat === 'pistol' || cat === 'smg' ? cat : 'rifle']; return b && b.train ? b.train.per_s : 0; } : null,
    strafeDuration: pulls ? (cat, u) => { const b = pulls.strafes_between_pulls.by_category[cat === 'pistol' || cat === 'smg' ? cat : 'rifle']; return b && b.train && b.train.duration_s ? q7(b.train.duration_s)(u) : 0.1; } : null,
    // moment of a pull within its tick (0 = the previous tick's view, 1 = this tick's): the closest approach to the
    // aim point plus the measured click-timing jitter (aim.json ballistics.flick_shots, the best-scoring variant of
    // the replay), reflected into the tick; uniform when the replay prefers no timing
    pullMoment: (sStar, rng) => {
      if (jitterMs == null) return rng();
      let u = Math.abs(sStar + rng.normal(0, jitterMs / 1000 * 64)) % 2;
      return u > 1 ? 2 - u : u;
    },
    // aim point: crosshair height relative to the head centre at the first shot, standing / crouched target
    aimOffsetStand: (ap.offset_units_standing_target || ap.offset_units).p50,
    aimOffsetCrouch: (ap.offset_units_crouched_target || ap.offset_units).p50,
    // the eye pulled down against the vertical kick: the slope with the bullet of the pull as the instrument, on the
    // medians per bullet (train; the least-squares slope 0.92 is attenuated by the error of the reconstructed kick;
    // tools/aim_ballistics.mjs)
    compV: aim.ballistics ? (aim.ballistics.recoil_compensation.vertical_iv_median || aim.ballistics.recoil_compensation.vertical).slope : 0.88,
    compH: aim.ballistics ? Math.max(0, aim.ballistics.recoil_compensation.horizontal.slope) : 0,
    aimedDeg: 5,
    vOn: 60,          // deg/s toward the target: a submovement is under way (aim.json notes.submovement)
  };
}

export class AimController {
  constructor(model, rng) {
    this.m = model; this.rng = rng;
    this.oh = 0; this.ov = 0;               // tracking noise (deg)
    this.nz = [0, 0, 0, 0];                  // unit noise state per axis: x_h, x_h', x_v, x_v'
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
    let gain, perp, quiet = false;
    if (primary === 'adjust') ({ gain, perp } = m.adjust(A, this.dist, rng, m.noiseSdAt(this.dist)));
    else if (primary) ({ gain, perp, quiet = false } = m.endpoint(A, rng, m.noiseSdAt(this.dist)));
    else { gain = m.corrGain(rng); perp = 0; }
    const ux = A > 1e-6 ? h / A : 1, uy = A > 1e-6 ? v / A : 0;
    // end offset: (1 - gain) of the start offset along it, plus the perpendicular scatter
    const th = h * (1 - gain) - uy * perp, tv = v * (1 - gain) + ux * perp;
    const D = m.duration(A, rng);
    // the measured onset is where the speed passes 20 deg/s (about 10% of the peak): start the curve MJ_ON earlier
    const t0 = t - MJ_ON * D;
    this.mv = { t0, D, h0: h, v0: v, h1: th, v1: tv, quiet };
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
    // smooth tracking noise of the hold / tracking phases: the unit second-order process (exact step), scaled by the
    // stationary sd at the target's distance per axis
    const nz = m.noiseAt(dist);
    const { P, L } = m.step(nz.w, dt), z = this.nz;
    for (let a = 0; a < 4; a += 2) {
      const n0 = this.rng.normal(0, 1), n1 = this.rng.normal(0, 1);
      const x = P[0][0] * z[a] + P[0][1] * z[a + 1] + L[0][0] * n0;
      const v = P[1][0] * z[a] + P[1][1] * z[a + 1] + L[1][0] * n0 + L[1][1] * n1;
      z[a] = x; z[a + 1] = v;
    }
    this.oh = z[0] * nz.sh; this.ov = z[2] * nz.sv;
    let h = this.rh, v = this.rv;
    if (this.mv) {
      const mv = this.mv, s = (t - mv.t0) / mv.D;
      const k = mj(s);
      h = mv.h0 + (mv.h1 - mv.h0) * k; v = mv.v0 + (mv.v1 - mv.v0) * k;
      if (s >= 1) {
        this.rh = mv.h1; this.rv = mv.v1; this.mv = null;
        this.nextCheck = t + m.corrGap(this.rng());
        this.recheck = t + 1.0;
        // a measured endpoint has the noise of that moment in it: the noise process starts again from it
        if (mv.quiet) for (let a = 0; a < 4; a++) z[a] = 0;
      }
      // the noise builds up only once the movement is over (submovements carry their own endpoint scatter); none
      // during a flick to a measured endpoint (quiet)
      const f = Math.max(0, Math.min(1, s)), fn = mv.quiet ? 0 : f;
      return { h: h + this.oh * fn - m.lagTau * omegaH * f, v: v + this.ov * fn };
    }
    if (t >= this.nextCheck) {
      if (Math.hypot(this.rh, this.rv) > this.thr) this._plan(t, this.rh, this.rv, false);
      else {
        // not corrected within the measured window (1 s after the movement): the next second is another window
        // with a threshold drawn again from the same measured curve (the body keeps its target)
        this.nextCheck = this.recheck ?? Infinity; this.recheck = this.nextCheck + 1.0;
        this.thr = m.corrThreshold(this.rng);
      }
    }
    return { h: h + this.oh - m.lagTau * omegaH, v: v + this.ov };
  }
}
