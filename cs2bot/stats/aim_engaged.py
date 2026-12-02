"""The engaged part of the pros' aim, measured from the 64 Hz view angles (called by build_aim.py, written to aim.json).

1. tracking_noise: the crosshair's micro-motion while tracking (deviations from the run mean in tracking runs) is fitted
   with a second-order process x'' = -2 zeta omega x' - omega^2 x + white noise (the view moves smoothly: its speed is
   correlated over 2-3 ticks, which a first-order Ornstein-Uhlenbeck process cannot show). Fitted on the train matches
   by matching the expected statistics of mean-removed runs of the measured lengths (analytic), checked on val + test.
2. trigger: when the trigger is pulled (first shot of an engagement; later pulls) as a hazard of the crosshair error in
   units at the target, the view speed, the own speed and the distance (trigger_hazard below).
3. flick_shots: shots fired while the view moves fast (the sub-tick moment between two recorded ticks).
4. pulls: how long a trigger pull lasts, the release after the target's death or loss of sight, the counter-strafe
   timing and the strafes between pulls.

Pure numpy helpers here; tests in tests/test_aim_engaged.py.
"""
from __future__ import annotations

import numpy as np

TPS = 64.0


# ------------------------------------------------------------------ 1. tracking noise (second-order process)
def acf_second_order(tau, omega, zeta):
    """Autocorrelation of the stationary process x'' + 2 zeta omega x' + omega^2 x = white noise at lag tau (s)."""
    tau = np.abs(np.asarray(tau, dtype=float))
    if abs(zeta - 1.0) < 1e-6:
        return np.exp(-omega * tau) * (1 + omega * tau)
    if zeta > 1:
        s = np.sqrt(zeta * zeta - 1)
        l1, l2 = omega * (zeta + s), omega * (zeta - s)          # l1 > l2 > 0
        return (l1 * np.exp(-l2 * tau) - l2 * np.exp(-l1 * tau)) / (l1 - l2)
    wd = omega * np.sqrt(1 - zeta * zeta)
    return np.exp(-zeta * omega * tau) * (np.cos(wd * tau) + zeta * omega / wd * np.sin(wd * tau))


def run_stats_expected(lengths, acf, max_lag=12, vel_lags=5):
    """Expected pooled statistics of mean-removed runs of a stationary unit-variance process sampled at 64 Hz.

    lengths: run lengths (ticks); acf(k): autocorrelation at lag k ticks. Returns (sd_x, sd_v, acf_x[1..max_lag],
    acf_v[1..vel_lags]) pooled as in `run_stats` (ratios of sums over runs; v = 64 x the tick difference, mean-removed).
    """
    lengths = np.asarray(lengths, dtype=int)
    Ls, counts = np.unique(lengths, return_counts=True)
    sxx = 0.0
    nx = 0
    num = np.zeros(max_lag)
    den = np.zeros(max_lag)
    svv = 0.0
    nv = 0
    vnum = np.zeros(vel_lags)
    vden = np.zeros(vel_lags)
    for L, c in zip(Ls, counts):
        k = np.arange(L)
        Cm = acf(np.abs(k[:, None] - k[None, :]))
        M = np.eye(L) - 1.0 / L
        Cx = M @ Cm @ M
        sxx += c * np.trace(Cx)
        nx += c * L
        for lag in range(1, max_lag + 1):
            if L > lag:
                num[lag - 1] += c * np.trace(Cx, offset=lag)
                den[lag - 1] += c * np.trace(Cx[:L - lag, :L - lag])
        D = (np.eye(L)[1:] - np.eye(L)[:-1]) * TPS
        Mv = np.eye(L - 1) - 1.0 / (L - 1)
        Cv = Mv @ D @ Cm @ D.T @ Mv
        svv += c * np.trace(Cv)
        nv += c * (L - 1)
        for lag in range(1, vel_lags + 1):
            if L - 1 > lag:
                vnum[lag - 1] += c * np.trace(Cv, offset=lag)
                vden[lag - 1] += c * np.trace(Cv[:L - 1 - lag, :L - 1 - lag])
    return np.sqrt(sxx / nx), np.sqrt(svv / nv), num / np.maximum(den, 1e-12), vnum / np.maximum(vden, 1e-12)


def run_stats(xs, max_lag=12, vel_lags=5):
    """The same statistics measured on a list of runs (1-D arrays, degrees)."""
    px = [x - x.mean() for x in xs]
    sdx = np.sqrt(sum(np.dot(x, x) for x in px) / sum(len(x) for x in px))
    vel = [np.diff(x) * TPS for x in xs]
    pv = [v - v.mean() for v in vel]
    sdv = np.sqrt(sum(np.dot(v, v) for v in pv) / sum(len(v) for v in pv))
    acx = np.array([sum(np.dot(x[:len(x) - k], x[k:]) for x in px if len(x) > k) /
                    max(1e-12, sum(np.dot(x[:len(x) - k], x[:len(x) - k]) for x in px if len(x) > k)) for k in range(1, max_lag + 1)])
    acv = np.array([sum(np.dot(v[:len(v) - k], v[k:]) for v in pv if len(v) > k) /
                    max(1e-12, sum(np.dot(v[:len(v) - k], v[:len(v) - k]) for v in pv if len(v) > k)) for k in range(1, vel_lags + 1)])
    return sdx, sdv, acx, acv


def discretize_second_order(omega, zeta, dt=1 / TPS):
    """Exact transition matrix Phi and noise covariance Q of the unit-variance process over dt (Van Loan)."""
    from scipy.linalg import expm
    A = np.array([[0.0, 1.0], [-omega * omega, -2 * zeta * omega]])
    q2 = 4 * zeta * omega ** 3                    # white-noise intensity giving a stationary variance of 1
    M = np.zeros((4, 4))
    M[:2, :2] = -A
    M[:2, 2:] = np.diag([0.0, q2])
    M[2:, 2:] = A.T
    E = expm(M * dt)
    Phi = E[2:, 2:].T
    Q = Phi @ E[:2, 2:]
    return Phi, (Q + Q.T) / 2


def simulate_second_order(lengths, omega, zeta, rng, burn=64):
    """Unit-variance sample paths of the given lengths (exact discretization at 64 Hz)."""
    Phi, Q = discretize_second_order(omega, zeta)
    Lc = np.linalg.cholesky(Q + 1e-15 * np.eye(2))
    lengths = np.asarray(lengths, dtype=int)
    N, Lmax = len(lengths), int(lengths.max()) + burn
    X = np.stack([rng.normal(size=N), rng.normal(size=N) * omega], 1)
    out = np.empty((N, Lmax))
    for i in range(Lmax):
        X = X @ Phi.T + rng.normal(size=(N, 2)) @ Lc.T
        out[:, i] = X[:, 0]
    return [out[j, burn:burn + lengths[j]] for j in range(N)]


def yaw_reversals(series, dps=20.0, gap=16):
    """Reversals per second of a 64 Hz angle series: sign changes of its speed >= dps within `gap` ticks
    (recorder.js / build_behaviour.py definition). Returns (count, seconds)."""
    n = 0
    T = 0.0
    for x in series:
        w = np.diff(x) * TPS
        last, sg = -10 ** 9, 0
        for i, v in enumerate(w):
            if abs(v) >= dps:
                s = 1 if v > 0 else -1
                if i - last <= gap and s != sg:
                    n += 1
                last, sg = i, s
        T += len(x) / TPS
    return n, T


DIST_BANDS = ((0, 300), (300, 600), (600, 1000), (1000, 1500), (1500, 2200), (2200, 5000))


def fit_tracking_noise(train, check, rng_seed=0):
    """Fit the second-order process to the train tracking runs; report the check (val + test) runs.

    train / check: lists of runs (distance_u, h_errors_deg, v_errors_deg). Both axes share the dynamics; the vertical
    sd is a measured fraction of the horizontal one. Step 1 fits (omega, zeta) on all train runs; step 2 refits omega
    per distance band with zeta fixed (the pros' tracking is faster up close: the speed / position sd ratio falls from
    21 at 0-300 u to 12 beyond 2,200 u). The loss matches the speed / position sd ratio (log, weight 10: the speed sd
    decides the reversals), the position autocorrelation at lags 1-10 and the speed autocorrelation at lags 1-4 of
    mean-removed runs (expected values, analytic). The stationary sd per band is the measured (mean-removed) sd over the
    mean-removed sd of the unit process at that band's run lengths.
    """
    from scipy.optimize import minimize, minimize_scalar

    def fit(runs, zeta=None):
        St = run_stats(runs)
        lens = np.array([len(x) for x in runs])

        def stats_for(w, z):
            return run_stats_expected(lens, lambda k: acf_second_order(k / TPS, w, z))

        def loss_wz(w, z):
            sdx, sdv, acx, acv = stats_for(w, z)
            return float(10 * np.log((sdv / sdx) / (St[1] / St[0])) ** 2 + ((acx[:10] - St[2][:10]) ** 2).sum() + ((acv[:4] - St[3][:4]) ** 2).sum())
        if zeta is None:
            best = None
            for w0 in (6.0, 12.0, 24.0):
                for z0 in (0.6, 1.0, 1.6):
                    r = minimize(lambda p: loss_wz(np.exp(p[0]), np.exp(p[1])), [np.log(w0), np.log(z0)], method="Nelder-Mead",
                                 options=dict(xatol=1e-4, fatol=1e-7, maxiter=400))
                    if best is None or r.fun < best.fun:
                        best = r
            w, z, L = float(np.exp(best.x[0])), float(np.exp(best.x[1])), float(best.fun)
        else:
            r = minimize_scalar(lambda lw: loss_wz(np.exp(lw), zeta), bounds=(np.log(2.0), np.log(60.0)), method="bounded")
            w, z, L = float(np.exp(r.x)), zeta, float(r.fun)
        return w, z, L, St, stats_for(w, z)

    r4 = lambda v: [round(float(x), 4) for x in v]
    rng = np.random.default_rng(rng_seed)
    allt = [x for _, h, v in train for x in (h, v)]
    w, z, L, St, E = fit(allt)
    Sht = run_stats([h for _, h, _ in train])
    Svt = run_stats([v for _, _, v in train])
    bands = []
    for lo, hi in DIST_BANDS:
        tr_b = [r for r in train if lo <= r[0] < hi]
        ck_b = [r for r in check if lo <= r[0] < hi]
        if len(tr_b) < 50:
            continue
        wb, _, Lb, Sb, Eb = fit([x for _, h, v in tr_b for x in (h, v)], zeta=z)
        Shb = run_stats([h for _, h, _ in tr_b])
        Svb = run_stats([v for _, _, v in tr_b])
        # sd_h/v_deg: the stationary sd the simulator uses = the measured within-run sd. The fitted process would need
        # sd / mean_removed_sd_of_unit_process (the *_unbounded values) to show the pros' within-run sd and speed in
        # short mean-removed runs: its slow drift is never corrected, while the pros' drifts end in corrective
        # submovements (the runs end there) and their total error while holding an aimed target stays at the
        # within-run level (docs/SIM.md "Aim": the unbounded level doubles the bots' engaged reversals and slows their
        # trigger; matching the speed with a faster omega instead gives 1.4 reversals per engaged second)
        row = dict(lo=lo, hi=hi, d_mean=round(float(np.mean([r[0] for r in tr_b])), 1), n_runs_train=len(tr_b), omega_rad_s=round(wb, 4),
                   mean_removed_sd_of_unit_process=round(float(Eb[0]), 4),
                   sd_h_deg=round(float(Shb[0]), 4), sd_v_deg=round(float(Svb[0]), 4),
                   sd_h_deg_unbounded=round(float(Shb[0] / Eb[0]), 4), sd_v_deg_unbounded=round(float(Svb[0] / Eb[0]), 4),
                   train_speed_to_pos_sd=dict(pro=round(float(Sb[1] / Sb[0]), 3), fitted=round(float(Eb[1] / Eb[0]), 3)))
        if len(ck_b) >= 20:
            # check: horizontal error reversals of the check runs against the fitted process at the same lengths,
            # scaled to the stationary sd of the train fit
            hs = [h for _, h, _ in ck_b]
            sim = simulate_second_order([len(x) for x in hs], wb, z, rng)
            sim1 = sim
            n_pro, T_pro = yaw_reversals(hs)
            n_sim, T_sim = yaw_reversals([x * row["sd_h_deg_unbounded"] for x in sim])
            n_sim1, T_sim1 = yaw_reversals([x * row["sd_h_deg"] for x in sim1])
            Sc = run_stats([x for _, h, v in ck_b for x in (h, v)])
            row["check"] = dict(n_runs=len(ck_b), h_sd_deg=dict(pro=round(float(run_stats(hs)[0]), 4), fitted_unbounded=round(float(row["sd_h_deg_unbounded"] * Eb[0]), 4),
                                                                simulator=round(float(row["sd_h_deg"] * Eb[0]), 4)),
                                h_speed_sd_deg_s=dict(pro=round(float(run_stats(hs)[1]), 3), simulator=round(float(run_stats([x * row["sd_h_deg"] for x in sim1])[1]), 3)),
                                speed_to_pos_sd_pro=round(float(Sc[1] / Sc[0]), 3),
                                h_reversals_per_s=dict(pro=round(n_pro / T_pro, 3), fitted_unbounded=round(n_sim / T_sim, 3), simulator=round(n_sim1 / T_sim1, 3)))
        bands.append(row)
    # the first-order model it replaces (OU, lag-1 autocorrelation of the train runs) on the check runs, for comparison
    hs = [h for _, h, _ in check]
    Sh = run_stats(hs)
    tau = -1 / TPS / np.log(min(max(St[2][0], 1e-3), 0.999))
    a = np.exp(-1 / TPS / tau)
    ou = []
    for Lr in [len(x) for x in hs]:
        y = np.empty(Lr + 64)
        v_ = rng.normal()
        for i in range(Lr + 64):
            v_ = v_ * a + rng.normal() * np.sqrt(1 - a * a)
            y[i] = v_
        ou.append(y[64:])
    Eo = run_stats(ou)
    n_ou, T_ou = yaw_reversals([x * Sh[0] / Eo[0] for x in ou])
    n_pro, T_pro = yaw_reversals(hs)
    allc = [x for _, h, v in check for x in (h, v)]
    Sc = run_stats(allc)
    Ec = run_stats_expected(np.array([len(x) for x in allc]), lambda k: acf_second_order(k / TPS, w, z))
    return dict(
        form="per axis x'' = -2 zeta omega x' - omega^2 x + white noise (deg); omega and the stationary sd per axis by distance (by_distance; "
             "the simulator's stationary sd is the measured within-run sd, sd_*_deg)",
        omega_rad_s=round(w, 4), zeta=round(z, 4), mean_removed_sd_of_unit_process=round(float(E[0]), 4), loss=round(L, 6),
        n_runs_train=len(train), n_runs_check=len(check),
        vertical_to_horizontal_sd=round(float(Svt[0] / Sht[0]), 4),
        by_distance=bands,
        train=dict(pro=dict(sd_deg=round(float(St[0]), 4), speed_sd_deg_s=round(float(St[1]), 3), acf_pos=r4(St[2][:10]), acf_speed=r4(St[3][:4])),
                   fitted=dict(speed_to_pos_sd=round(float(E[1] / E[0]), 3), acf_pos=r4(E[2][:10]), acf_speed=r4(E[3][:4]))),
        check=dict(pro=dict(sd_deg=round(float(Sc[0]), 4), speed_to_pos_sd=round(float(Sc[1] / Sc[0]), 3), acf_pos=r4(Sc[2][:10]),
                            acf_speed=r4(Sc[3][:4]), h_reversals_per_s=round(n_pro / T_pro, 3)),
                   fitted=dict(speed_to_pos_sd=round(float(Ec[1] / Ec[0]), 3), acf_pos=r4(Ec[2][:10]), acf_speed=r4(Ec[3][:4])),
                   first_order_ou=dict(tau_s=round(float(tau), 4), speed_to_pos_sd=round(float(Eo[1] / Eo[0]), 3), acf_speed=r4(Eo[3][:4]),
                                       h_reversals_per_s_simulated=round(n_ou / T_ou, 3))),
        note="tracking runs (>= 12 ticks, chest error < 4 deg, no submovement): h (to the chest) and v (to the head) errors, each run "
             "mean-removed; h reversals = sign changes of the horizontal error speed >= 20 deg/s within 16 ticks (the recorder's yaw-reversal "
             "rule on the error alone); fitted on the 30 train matches, checked on the 10 val + test matches",
    )


# ------------------------------------------------------------------ 2. the trigger: when the first shot is fired
D2R = np.pi / 180.0
TRIG_CATS = ("pistol", "smg", "rifle", "sniper")
# knots of the piecewise-linear log-hazard terms (the simulator interpolates the same way, clamped at the ends)
TRIG_KNOTS = dict(
    e=[0, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128, 256, 512],          # crosshair error to the aim point, units at the target
    v=[0, 15, 30, 60, 120, 250, 500, 1000],                          # view speed, deg/s
    d=[100, 400, 800, 1200, 1800, 2500],                             # distance, units
)
# the terms of the first-shot hazard; the own speed is not one of them: a moving player stops before the shot after
# the measured stop-to-shot time (pulls_block), so the speed at the shot emerges from the counter-strafe
TRIG_FEATS = ("e", "v", "d")


def knot_index(x, knots):
    """Lower knot index and interpolation fraction of x (clamped to the knot range)."""
    k = np.asarray(knots, dtype=float)
    x = np.clip(np.asarray(x, dtype=float), k[0], k[-1])
    i = np.clip(np.searchsorted(k, x, side="right") - 1, 0, len(k) - 2)
    f = (x - k[i]) / (k[i + 1] - k[i])
    return i, f


def subtick_min(e0h, e0v, e1h, e1v):
    """Minimum |e(s)| for an error vector moving linearly from e0 (s = 0, previous tick) to e1 (s = 1, this tick), and
    the s of that minimum: the sub-tick moment at which the crosshair is closest to the aim point."""
    dh, dv = e1h - e0h, e1v - e0v
    L2 = dh * dh + dv * dv
    s = np.where(L2 > 1e-12, np.clip(-(e0h * dh + e0v * dv) / np.maximum(L2, 1e-12), 0, 1), 1.0)
    return np.hypot(e0h + s * dh, e0v + s * dv), s


def aim_point_error_units(g, off_stand, off_crouch):
    """Per-tick crosshair error to the aim point (head centre + the measured offset, by the target's duck amount) in
    units at the target: (h, v), v positive = crosshair above the aim point."""
    from . import aim_measure as A
    ehh, evh = A.error_hv(g["yaw"], g["pitch"], g["hy"], g["hp"])
    dist = np.maximum(g["dist"].astype(float), 50.0)
    upd = dist * D2R
    off = off_stand + (off_crouch - off_stand) * np.clip(g["tduck"].astype(float), 0, 1)
    # crosshair height relative to the head = -evh (deg) x units per degree; aim point = head + off
    return ehh * upd, -evh * upd - off


def trigger_rows(ds, off_stand, off_crouch, max_speed, cats, pre=8, horizon=96):
    """Per appearance (not pre-fired, a gun out) the per-tick inputs of the trigger hazard for the ticks after the
    appearance, and the tick of the first shot. Returns a dict of padded arrays [N, horizon]."""
    from . import aim_measure as A
    rows = []
    for d in ds:
        for g in d["eng"]:
            if g["prefired"]:
                continue
            cat = cats[int(g["cat"])]
            if cat not in TRIG_CATS:
                continue
            ok = g["alive"].astype(bool)
            dead = np.flatnonzero(~ok[pre:])
            vis = g["vis"].astype(bool).copy()
            if len(dead):
                # the window runs to the tick of the first death inclusive: a killing shot is fired on the tick its
                # victim dies (the state marks him dead on that tick); the target counts as seen as on the tick before
                kd = pre + int(dead[0])
                if kd <= pre:
                    continue
                vis[kd] = vis[kd - 1]
                K = min(kd - pre, horizon)
            else:
                K = min(len(ok) - pre - 1, horizon)
            if K < 4:
                continue
            sh = np.flatnonzero(g["shot"][pre:pre + K + 1] > 0)
            J = int(sh[0]) if len(sh) else -1                 # tick of the first shot after the appearance (1..K)
            if J == 0 or (J > 0 and not vis[pre + J]):
                continue                                       # a shot on the appearance tick or at an unseen target
            uh, uv = aim_point_error_units(g, off_stand, off_crouch)
            emin, s_ = subtick_min(uh[pre:pre + K], uv[pre:pre + K], uh[pre + 1:pre + K + 1], uv[pre + 1:pre + K + 1])
            wh, wv = A.view_velocity(g["yaw"], g["pitch"])
            vs = np.hypot(wh, wv)[pre + 1:pre + K + 1]
            ehh, evh = A.error_hv(g["yaw"], g["pitch"], g["hy"], g["hp"])
            yaw_err0 = abs(float(A.wrap(g["yaw"][pre] - g["cy"][pre])))
            rows.append(dict(
                split=d["split"], aimed=yaw_err0 < 5.0, cat=TRIG_CATS.index(cat), K=K, J=J,
                e=emin, s_at=s_, v=vs, spd=(g["spd"][pre + 1:pre + K + 1] / max_speed(int(g["wid"]))).astype(float),
                d=g["dist"][pre + 1:pre + K + 1].astype(float), vis=vis[pre + 1:pre + K + 1],
                head_err=np.hypot(ehh, evh)[pre + 1:pre + K + 1], e_tick=np.hypot(uh, uv)[pre + 1:pre + K + 1]))
    N = len(rows)
    out = dict(N=N, horizon=horizon)
    for k in ("e", "s_at", "v", "spd", "d", "head_err", "e_tick"):
        a = np.zeros((N, horizon), dtype=np.float64)
        for i, r in enumerate(rows):
            a[i, :r["K"]] = r[k]
        out[k] = a
    vis = np.zeros((N, horizon), dtype=bool)
    for i, r in enumerate(rows):
        vis[i, :r["K"]] = r["vis"]
    out["vis"] = vis
    for k in ("aimed", "cat", "K", "J"):
        out[k] = np.array([r[k] for r in rows])
    out["split"] = np.array([r["split"] for r in rows])
    return out


def _trigger_torch_inputs(T, idx):
    import torch
    feats = {}
    for f in TRIG_FEATS:
        x = T[{"e": "e", "v": "v", "s": "spd", "d": "d"}[f]][idx]
        i, fr = knot_index(x, TRIG_KNOTS[f])
        feats[f] = (torch.as_tensor(i, dtype=torch.long), torch.as_tensor(fr, dtype=torch.float64))
    return feats


def trigger_log_hazard(params, feats, cat):
    """log hazard (per s) per tick: intercept by weapon category + piecewise-linear terms (torch)."""
    import torch
    out = params["b"][cat][:, None].expand(-1, feats["e"][0].shape[1]).clone()
    for f, (i, fr) in feats.items():
        beta = params[f]
        out = out + beta[i] * (1 - fr) + beta[i + 1] * fr
    return out


def _readiness_pmf(mu, sig, horizon):
    """P(R in tick r) for r = 0..horizon-1 and P(R >= horizon / 64) of a lognormal readiness time (torch)."""
    import torch
    r = torch.arange(horizon + 1, dtype=torch.float64)
    lr = torch.log(torch.clamp(r / TPS, min=1e-9))
    z = (lr - mu) / sig
    cdf = 0.5 * (1 + torch.erf(z / np.sqrt(2)))
    cdf = torch.where(r == 0, torch.zeros_like(cdf), cdf)
    return cdf[1:] - cdf[:-1], 1 - cdf[-1]


def trigger_nll(params, T, idx, feats):
    """Negative log-likelihood of the first shot of every appearance (a shot at tick J, or none within the window),
    with the readiness summed out in log space and a share pi of appearances in which the player means to shoot:
      P(first shot at J) = pi (1 - exp(-lam_J)) sum_{r < J} p(r) exp(-(C_{J-1} - C_r))
      P(no shot by K)    = (1 - pi) + pi (1 - sum_{r < K} p(r) (1 - exp(-(C_K - C_r))))
    where lam_j is the per-tick hazard, C_j its cumulative sum and p(r) the readiness pmf (tick r: the hazard acts
    from tick r + 1 on). The simulated body always means to shoot its target: it uses the model given intent."""
    import torch
    H = T["horizon"]
    cat = torch.as_tensor(T["cat"][idx], dtype=torch.long)
    lam = torch.exp(trigger_log_hazard(params, feats, cat)) / TPS
    vis = torch.as_tensor(T["vis"][idx])
    K = torch.as_tensor(T["K"][idx], dtype=torch.long)
    J = torch.as_tensor(T["J"][idx], dtype=torch.long)
    shot = J > 0
    J = torch.where(shot, J, torch.ones_like(J))
    log_pi = torch.nn.functional.logsigmoid(params["pi"][0])
    log_1mpi = torch.nn.functional.logsigmoid(-params["pi"][0])
    jj = torch.arange(1, H + 1)[None, :]
    lam = torch.where(vis & (jj <= K[:, None]), lam, torch.zeros_like(lam))
    C0 = torch.cat([torch.zeros_like(lam[:, :1]), torch.cumsum(lam, 1)], 1)     # C0[:, j] = sum_{i <= j}, j = 0..H
    aimed = torch.as_tensor(T["aimed"][idx])
    sniper = cat == TRIG_CATS.index("sniper")
    rr = torch.arange(H)[None, :]
    nll = 0.0
    for case, (mu, ls) in (("aimed", params["R_aimed"]), ("flick", params["R_flick"]), ("sniper", params["R_sniper"])):
        m = sniper if case == "sniper" else (aimed & ~sniper) if case == "aimed" else (~aimed & ~sniper)
        if not bool(m.any()):
            continue
        p, _ = _readiness_pmf(mu, torch.exp(ls), H)
        logp = torch.log(torch.clamp(p, min=1e-300))[None, :]
        Cm, Jm, Km, lamm, sm = C0[m], J[m], K[m], lam[m], shot[m]
        Cr = Cm[:, :H]                                                              # C_r, r = 0..H-1
        CJ1 = Cm.gather(1, (Jm - 1)[:, None])
        CK = Cm.gather(1, Km[:, None])
        neg = torch.tensor(-1e300, dtype=torch.float64)
        aJ = torch.where(rr < Jm[:, None], logp - (CJ1 - Cr), neg)
        lamJ = lamm.gather(1, (Jm - 1)[:, None])[:, 0]
        log_pJ = torch.log(-torch.expm1(-torch.clamp(lamJ, min=1e-300))) + torch.logsumexp(aJ, 1)
        x = torch.clamp(CK - Cr, min=1e-300)
        aK = torch.where(rr < Km[:, None], logp + torch.log(-torch.expm1(-x)), neg)
        log_pK = torch.logsumexp(aK, 1)
        log_none = torch.logaddexp(log_1mpi.expand_as(log_pK), log_pi + torch.log(torch.clamp(-torch.expm1(log_pK), min=1e-300)))
        nll = nll - torch.where(sm, log_pi + log_pJ, log_none).sum()
    return nll


def fit_trigger_hazard(T, iters=300, ridge=0.5):
    """Maximum-likelihood fit of the trigger model on the train engagements with a first shot (L-BFGS, torch)."""
    import torch
    torch.manual_seed(0)
    torch.set_num_threads(2)
    idx = np.flatnonzero(T["split"] == "train")
    feats = _trigger_torch_inputs(T, idx)
    P = dict(b=torch.zeros(len(TRIG_CATS), dtype=torch.float64), R_aimed=torch.tensor([np.log(0.2), np.log(0.6)], dtype=torch.float64),
             R_flick=torch.tensor([np.log(0.3), np.log(0.6)], dtype=torch.float64),
             R_sniper=torch.tensor([np.log(0.4), np.log(0.6)], dtype=torch.float64))
    for f in TRIG_FEATS:
        P[f] = torch.zeros(len(TRIG_KNOTS[f]), dtype=torch.float64)
    P["b"] += np.log(5.0)
    P["pi"] = torch.tensor([0.5], dtype=torch.float64)
    for v in P.values():
        v.requires_grad_(True)
    opt = torch.optim.LBFGS(list(P.values()), lr=1, max_iter=iters, line_search_fn="strong_wolfe", tolerance_grad=1e-7, tolerance_change=1e-10)

    def closure():
        opt.zero_grad()
        # smoothness penalty on the second differences of the piecewise-linear terms; the terms' mean is anchored at 0
        pen = 0.0
        for f in TRIG_FEATS:
            b = P[f]
            pen = pen + ridge * ((b[2:] - 2 * b[1:-1] + b[:-2]) ** 2).sum() + 10.0 * b.mean() ** 2
        pen = pen + 0.01 * ((P["b"] - np.log(5.0)) ** 2).sum()
        loss = trigger_nll(P, T, idx, feats) + pen
        loss.backward()
        return loss
    opt.step(closure)
    with torch.no_grad():
        nll_train = float(trigger_nll(P, T, idx, feats))
    return {k: v.detach().numpy().copy() for k, v in P.items()}, nll_train, len(idx)


def trigger_hazard_np(par, cat, e, v, s, d):
    """Hazard per second (numpy) for arrays of inputs (s is unused unless "s" is a fitted term)."""
    out = par["b"][cat] + 0.0
    for f, x in (("e", e), ("v", v), ("s", s), ("d", d)):
        if f not in par:
            continue
        i, fr = knot_index(x, TRIG_KNOTS[f])
        out = out + par[f][i] * (1 - fr) + par[f][i + 1] * fr
    return np.exp(out)


def simulate_trigger(par, T, idx, rng, reps=4):
    """Draw first shots on the recorded crosshair trajectories with the fitted model. Returns per draw
    (engagement index, tick J or -1)."""
    from math import erf
    H = T["horizon"]
    out = []
    lam = trigger_hazard_np(par, T["cat"][idx][:, None], T["e"][idx], T["v"][idx], T["spd"][idx], T["d"][idx]) / TPS
    jj = np.arange(1, H + 1)[None, :]
    lam = np.where(T["vis"][idx] & (jj <= T["K"][idx][:, None]), lam, 0.0)
    pfire = 1 - np.exp(-lam)
    for rep in range(reps):
        for n, i in enumerate(idx):
            mu, ls = par["R_sniper"] if T["cat"][i] == TRIG_CATS.index("sniper") else par["R_aimed"] if T["aimed"][i] else par["R_flick"]
            R = float(np.exp(rng.normal(mu, np.exp(ls))))
            r0 = int(np.floor(R * TPS))
            J = -1
            if r0 < T["K"][i]:
                u = rng.random(H)
                hit = np.flatnonzero(u[r0:T["K"][i]] < pfire[n, r0:T["K"][i]])
                if len(hit):
                    J = r0 + int(hit[0]) + 1
            out.append((i, J))
    return out


def _q5(x, nd=3):
    x = np.asarray(x, dtype=float)
    x = x[np.isfinite(x)]
    if not len(x):
        return None
    return {f"p{q}": round(float(v), nd) for q, v in zip((10, 25, 50, 75, 90), np.percentile(x, (10, 25, 50, 75, 90)))} | {"n": int(len(x))}


def trigger_block(T, seed=5):
    """Fit the trigger model on train and check it on val + test: the aim.json `trigger` block."""
    par, nll, n = fit_trigger_hazard(T)
    rng = np.random.default_rng(seed)
    checks = {}
    for name, sp in (("train", ("train",)), ("val_test", ("val", "test"))):
        idx = np.flatnonzero(np.isin(T["split"], sp) & (T["J"] > 0))
        sim = simulate_trigger(par, T, idx, rng, reps=4)
        si = np.array([s[0] for s in sim])
        sJ = np.array([s[1] for s in sim])
        ok = sJ > 0
        c = dict(n_engagements=int(len(idx)), model_share_firing_within_window=round(float(ok.mean()), 4))
        for case, cm in (("all", None), ("aimed", True), ("flick", False)):
            ia = idx if cm is None else idx[T["aimed"][idx] == cm]
            sm = ok if cm is None else ok & (T["aimed"][si] == cm)
            tr = np.flatnonzero((T["split"] == "train") & (T["J"] > 0) & ((T["aimed"] == cm) if cm is not None else True))
            bJ = rng.choice(T["J"][tr], len(ia))
            bm = bJ <= T["K"][ia]
            c[case] = dict(
                head_error_deg_first_shot=dict(pro=_q5(T["head_err"][ia, T["J"][ia] - 1]), model=_q5(T["head_err"][si[sm], sJ[sm] - 1]),
                                               time_only=_q5(T["head_err"][ia[bm], bJ[bm] - 1])),
                first_shot_s=dict(pro=_q5(T["J"][ia] / TPS), model=_q5(sJ[sm] / TPS)),
                share_view_over_250dps=dict(pro=round(float(np.mean(T["v"][ia, T["J"][ia] - 1] > 250)), 4), model=round(float(np.mean(T["v"][si[sm], sJ[sm] - 1] > 250)), 4)),
                share_under_34pct_speed=dict(pro=round(float(np.mean(T["spd"][ia, T["J"][ia] - 1] < 0.34)), 4), model=round(float(np.mean(T["spd"][si[sm], sJ[sm] - 1] < 0.34)), 4)),
            )
        rows = []
        for lo, hi in ((0, 500), (500, 1000), (1000, 1500), (1500, 2000), (2000, 3000)):
            da = T["d"][idx, T["J"][idx] - 1]
            ia = idx[(da >= lo) & (da < hi)]
            ds_ = T["d"][si, np.maximum(sJ, 1) - 1]
            sm = ok & (ds_ >= lo) & (ds_ < hi)
            if len(ia) >= 20:
                rows.append(dict(lo=lo, hi=hi, n=int(len(ia)), head_error_p50_pro=round(float(np.median(T["head_err"][ia, T["J"][ia] - 1])), 3),
                                 head_error_p50_model=round(float(np.median(T["head_err"][si[sm], sJ[sm] - 1])), 3)))
        c["by_distance"] = rows
        checks[name] = c
    r4 = lambda v: [round(float(x), 4) for x in np.atleast_1d(v)]
    return dict(
        form="first shot of an engagement: a readiness time R after the appearance (lognormal per case: aimed = yaw error < 5 deg at the "
             "appearance, else flick; snipers their own), then per tick P(pull) = 1 - exp(-lambda / 64), log lambda (per s) = b[weapon category] + piecewise-linear "
             "terms (knots, clamped) in e = the sub-tick minimum crosshair error to the aim point between the previous and this tick (units at the "
             "target), v = view speed (deg/s), d = distance (u); lambda = 0 while the target is not seen. The time of the decision is the "
             "time of the shot for a player below 34% of his max speed; a moving player stops first (pulls.stop_to_shot)",
        knots={k: list(TRIG_KNOTS[k]) for k in TRIG_FEATS}, categories=list(TRIG_CATS),
        coef=dict(b=r4(par["b"]), **{k: r4(par[k]) for k in TRIG_FEATS}),
        readiness_lognormal=dict(aimed=dict(mu=round(float(par["R_aimed"][0]), 4), sigma=round(float(np.exp(par["R_aimed"][1])), 4),
                                            median_s=round(float(np.exp(par["R_aimed"][0])), 4)),
                                 flick=dict(mu=round(float(par["R_flick"][0]), 4), sigma=round(float(np.exp(par["R_flick"][1])), 4),
                                            median_s=round(float(np.exp(par["R_flick"][0])), 4)),
                                 sniper=dict(mu=round(float(par["R_sniper"][0]), 4), sigma=round(float(np.exp(par["R_sniper"][1])), 4),
                                             median_s=round(float(np.exp(par["R_sniper"][0])), 4))),
        fit=dict(n_train_engagements=n, nll_per_engagement=round(nll / max(1, n), 4),
                 share_meaning_to_shoot=round(float(1 / (1 + np.exp(-par["pi"][0]))), 4),
                 method="maximum likelihood of the first-shot tick or no shot within 1.5 s of every appearance (readiness summed out, a "
                        "fitted share of appearances in which the player means to shoot), L-BFGS with a second-difference smoothness "
                        "penalty; appearances not pre-fired, a gun out, the window cut after the first death (inclusive)"),
        check=checks,
        note="time_only = the same engagements with the first-shot tick drawn from the train distribution of the case, ignoring the crosshair "
             "(what a trigger at a measured time wherever the crosshair is gives)",
    )


# ------------------------------------------------------------------ 4. pulls, release, counter-strafe and strafes
def wish_along_velocity(keys, yaw, vx, vy):
    """Component of the movement-key wish direction along the current horizontal velocity (+1 = pushing the way the
    player moves, -1 = counter-strafing, 0 = no key / across). keys bits: 1 forward, 2 back, 4 left, 8 right."""
    f = ((keys & 1) > 0).astype(float) - ((keys & 2) > 0).astype(float)
    l_ = ((keys & 4) > 0).astype(float) - ((keys & 8) > 0).astype(float)
    y = np.radians(yaw.astype(float))
    wx = f * np.cos(y) - l_ * np.sin(y)
    wy = f * np.sin(y) + l_ * np.cos(y)
    wn = np.hypot(wx, wy)
    sp = np.hypot(vx, vy)
    ok = (wn > 0) & (sp > 1)
    return np.where(ok, (wx * vx + wy * vy) / np.maximum(wn * sp, 1e-9), 0.0)


def pull_events(ds, cycle_of, max_speed, cats, pre=8):
    """From the appearance windows (cache v2): the trigger release after the target's death / loss of sight (fire
    button), the time from the stop input to the shot of pulls started while moving, the strafes between pulls, and
    the pull lengths. Lists of tuples, each with the match split first."""
    rel_kill, rel_lost, stop, strafes, pulls = [], [], [], [], []
    for d in ds:
        sp_ = d["split"]
        for g in d["eng"]:
            if g["prefired"] or "fire" not in g:
                continue
            cat = cats[int(g["cat"])]
            if cat not in TRIG_CATS:
                continue
            n = len(g["yaw"])
            cyc = cycle_of(int(g["wid"])) * TPS
            shot = g["shot"]
            fire = g["fire"].astype(bool)
            ok = g["alive"].astype(bool)
            vis = g["vis"].astype(bool)
            st = np.flatnonzero(shot[pre:] > 0) + pre
            # pulls: runs of shots with gaps <= 1.5 cycle times
            if len(st):
                br = np.flatnonzero(np.diff(st) > 1.5 * cyc + 1)
                starts = np.concatenate([[0], br + 1])
                ends = np.concatenate([br, [len(st) - 1]])
                for a0, b0 in zip(starts, ends):
                    pulls.append((sp_, cat, float(g["dist"][st[a0]]), int(b0 - a0 + 1), int(st[a0]), int(st[b0])))
            dead = np.flatnonzero(~ok[pre:])
            kd = pre + int(dead[0]) if len(dead) else None
            # release after the kill: the observer's bullet hurt the target on the tick it died
            if kd is not None and shot[kd] == 2 and kd + 1 < n:
                off = np.flatnonzero(~fire[kd:])
                if len(off):
                    k_rel = kd + int(off[0])
                    tail = int(((shot[kd + 1:k_rel + 1] > 0)).sum())
                    rel_kill.append((sp_, cat, (k_rel - kd) / TPS, tail, bool(fire[kd])))
            # release after the loss of sight while the trigger is down (target alive, both alive)
            lim = kd if kd is not None else n
            for k in range(pre + 1, lim):
                if vis[k - 1] and not vis[k] and fire[k - 1] and (shot[max(pre, k - int(1.5 * cyc) - 1):k] > 0).any():
                    off = np.flatnonzero(~fire[k:lim])
                    if len(off):
                        rel_lost.append((sp_, cat, int(off[0]) / TPS, int((shot[k:k + int(off[0]) + 1] > 0).sum())))
                    break
            # stop input -> shot for pull starts at which the player was moving in the 0.5 s before
            a_ = wish_along_velocity(g["keys"], g["yaw"], g["vx"], g["vy"])
            spd = np.hypot(g["vx"], g["vy"]) / max(1.0, max_speed(int(g["wid"])))
            if len(st):
                prev = -10 ** 9
                for k in st:
                    if k - prev > 1.5 * cyc + 1 and k - 32 >= 0:
                        w0 = np.arange(k - 32, k + 1)
                        if (spd[w0] > 0.34).any():
                            pushing = a_[w0] > 0.5
                            idx = np.flatnonzero(pushing)
                            if not len(idx):
                                pass
                            elif pushing[-1]:
                                stop.append((sp_, cat, None, float(spd[k]), float(g["dist"][k])))      # still pushing at the shot
                            else:
                                ks = int(w0[idx[-1]]) + 1                                         # first tick no longer pushing
                                stop.append((sp_, cat, (k - ks) / TPS, float(spd[k]), float(g["dist"][k])))
                    prev = k
            # strafes between pulls: a left / right key press while the target is seen, after the first shot, and no
            # shot in progress (more than 1.5 cycles since the last shot)
            if len(st):
                lr = ((g["keys"] & 12) > 0)
                lastshot = -10 ** 9
                t_between = 0.0
                presses = []
                for k in range(int(st[0]) + 1, lim):
                    if shot[k] > 0:
                        lastshot = k
                    between = k - lastshot > 1.5 * cyc + 1 and vis[k]
                    if between:
                        t_between += 1 / TPS
                        if lr[k] and not lr[k - 1]:
                            e_ = np.flatnonzero(~lr[k:lim])
                            presses.append(((int(e_[0]) if len(e_) else lim - k) / TPS, bool(len(e_))))
                strafes.append((sp_, cat, float(np.mean(g["dist"][pre:lim])), t_between, presses))
    return dict(rel_kill=rel_kill, rel_lost=rel_lost, stop=stop, strafes=strafes, pulls=pulls)


# ------------------------------------------------------------------ 4b. re-pulls: the next pull after a release
REPULL_TAU_KNOTS = [0.1, 0.15, 0.2, 0.3, 0.45, 0.7, 1.0, 1.4]       # time since the last shot of the previous pull, s


def repull_rows(ds, off_stand, off_crouch, cycle_of, cats, pre=8):
    """Per tick after a pull ends (more than 1.5 cycle times after its last shot) until the next pull starts (event)
    or the window ends (censored), while both are alive and the target is seen: the inputs of the re-pull hazard."""
    from . import aim_measure as A
    cols = {k: [] for k in ("split", "cat", "e", "v", "d", "tau", "y", "gap", "herr")}
    gid = 0
    for d in ds:
        for g in d["eng"]:
            if g["prefired"]:
                continue
            cat = cats[int(g["cat"])]
            if cat not in TRIG_CATS:
                continue
            n = len(g["yaw"])
            ok = g["alive"].astype(bool)
            dead = np.flatnonzero(~ok[pre:])
            lim = pre + int(dead[0]) if len(dead) else n
            vis = g["vis"].astype(bool)
            st = np.flatnonzero(g["shot"][pre:lim] > 0) + pre
            if not len(st):
                continue
            cyc = cycle_of(int(g["wid"])) * TPS
            br = np.flatnonzero(np.diff(st) > 1.5 * cyc + 1)
            ends = list(st[br]) + [st[-1]]
            nexts = list(st[br + 1]) + [None]
            uh, uv = aim_point_error_units(g, off_stand, off_crouch)
            wh, wv = A.view_velocity(g["yaw"], g["pitch"])
            vs = np.hypot(wh, wv)
            ehh, evh = A.error_hv(g["yaw"], g["pitch"], g["hy"], g["hp"])
            herr = np.hypot(ehh, evh)
            for k_end, k_next in zip(ends, nexts):
                stop = k_next if k_next is not None else lim - 1
                if k_next is not None and not vis[k_next]:
                    continue
                gid += 1
                for k in range(int(k_end) + int(1.5 * cyc) + 2, int(stop) + 1):
                    if not vis[k]:
                        continue
                    em, _ = subtick_min(uh[k - 1], uv[k - 1], uh[k], uv[k])
                    cols["split"].append(d["split"]); cols["cat"].append(TRIG_CATS.index(cat)); cols["e"].append(float(em))
                    cols["v"].append(float(vs[k])); cols["d"].append(float(g["dist"][k])); cols["tau"].append((k - k_end) / TPS)
                    cols["y"].append(int(k_next is not None and k == k_next)); cols["gap"].append(gid); cols["herr"].append(float(herr[k]))
    return {k: np.array(v) for k, v in cols.items()}


def fit_repull(Rr, ridge=0.5, iters=300):
    """Discrete-time hazard of the next pull (per tick 1 - exp(-lambda / 64)), log lambda = b[cat] + piecewise-linear
    terms in e, v, d and the time since the last shot; maximum likelihood on the train rows (L-BFGS, torch)."""
    import torch
    torch.manual_seed(0)
    torch.set_num_threads(2)
    m = Rr["split"] == "train"
    knots = dict(e=TRIG_KNOTS["e"], v=TRIG_KNOTS["v"], d=TRIG_KNOTS["d"], tau=REPULL_TAU_KNOTS)
    X = {}
    for f in knots:
        i, fr = knot_index(Rr[f][m], knots[f])
        X[f] = (torch.as_tensor(i), torch.as_tensor(fr))
    cat = torch.as_tensor(Rr["cat"][m])
    y = torch.as_tensor(Rr["y"][m], dtype=torch.float64)
    P = dict(b=torch.full((len(TRIG_CATS),), np.log(3.0), dtype=torch.float64))
    for f in knots:
        P[f] = torch.zeros(len(knots[f]), dtype=torch.float64)
    for v in P.values():
        v.requires_grad_(True)
    opt = torch.optim.LBFGS(list(P.values()), lr=1, max_iter=iters, line_search_fn="strong_wolfe", tolerance_grad=1e-7, tolerance_change=1e-10)

    def nll():
        x = P["b"][cat]
        for f, (i, fr) in X.items():
            x = x + P[f][i] * (1 - fr) + P[f][i + 1] * fr
        lam = torch.exp(x) / TPS
        return -(y * torch.log(-torch.expm1(-lam)) - (1 - y) * lam).sum()

    def closure():
        opt.zero_grad()
        pen = 0.01 * ((P["b"] - np.log(3.0)) ** 2).sum()
        for f in knots:
            b = P[f]
            pen = pen + ridge * ((b[2:] - 2 * b[1:-1] + b[:-2]) ** 2).sum() + 10.0 * b.mean() ** 2
        loss = nll() + pen
        loss.backward()
        return loss
    opt.step(closure)
    par = {k: v.detach().numpy().copy() for k, v in P.items()}
    return par, knots, float(nll().detach()), int(m.sum())


def repull_rate_np(par, knots, cat, **x):
    out = par["b"][cat] + 0.0
    for f in knots:
        i, fr = knot_index(x[f], knots[f])
        out = out + par[f][i] * (1 - fr) + par[f][i + 1] * fr
    return np.exp(out)


def repull_block(Rr, seed=6):
    par, knots, nll, n = fit_repull(Rr)
    rng = np.random.default_rng(seed)
    checks = {}
    for name, sp in (("train", ("train",)), ("val_test", ("val", "test"))):
        m = np.isin(Rr["split"], sp)
        lam = repull_rate_np(par, knots, Rr["cat"][m], e=Rr["e"][m], v=Rr["v"][m], d=Rr["d"][m], tau=Rr["tau"][m]) / TPS
        pf = 1 - np.exp(-lam)
        gap, y, tau, herr, cat = Rr["gap"][m], Rr["y"][m], Rr["tau"][m], Rr["herr"][m], Rr["cat"][m]
        starts = np.flatnonzero(np.r_[True, gap[1:] != gap[:-1]])
        stops = np.r_[starts[1:], len(gap)]
        act_t, act_e, sim_t, sim_e = [], [], [], []
        n_ev = 0
        for a0, b0 in zip(starts, stops):
            if cat[a0] != TRIG_CATS.index("rifle"):
                continue
            ev = np.flatnonzero(y[a0:b0])
            if len(ev):
                n_ev += 1
                act_t.append(tau[a0 + ev[0]]); act_e.append(herr[a0 + ev[0]])
                for _ in range(4):
                    hit = np.flatnonzero(rng.random(b0 - a0) < pf[a0:b0])
                    if len(hit):
                        sim_t.append(tau[a0 + hit[0]]); sim_e.append(herr[a0 + hit[0]])
        checks[name] = dict(rifle_gaps_with_a_next_pull=n_ev, time_since_last_shot_s=dict(pro=_q5(act_t), model=_q5(sim_t)),
                            head_error_deg_at_the_pull=dict(pro=_q5(act_e), model=_q5(sim_e)))
    r4 = lambda v: [round(float(x), 4) for x in np.atleast_1d(v)]
    return dict(
        form="after a pull ends: per tick P(next pull) = 1 - exp(-lambda / 64), log lambda (per s) = b[weapon category] + piecewise-linear "
             "terms in e (sub-tick minimum crosshair error to the aim point, units at the target), v (view speed, deg/s), d (distance, u) and "
             "tau (time since the last shot, s); from 1.5 cycle times after the last shot, while the target is seen",
        knots={k: list(v) for k, v in knots.items()}, categories=list(TRIG_CATS), coef={k: r4(v) for k, v in par.items()},
        fit=dict(n_train_ticks=n, nll_per_tick=round(nll / max(1, n), 5)), check=checks,
        note="check: the first simulated re-pull on the recorded ticks of rifle gaps that ended with a next pull (4 draws each), against the "
             "recorded one")


# ------------------------------------------------------------------ 4c. the pull: continuation, release, stop, strafes
CONT_KNOTS = dict(
    eb=[0, 4, 8, 12, 16, 24, 32, 48, 64, 128],          # where the bullet goes without spread (view + punch): error to the aim point, units
    ia=[0, 2, 4, 8, 16, 32, 64, 128],                    # inaccuracy (max spread radius) at the target, units
    d=[100, 400, 800, 1200, 1800, 2500],                 # distance, units
    k=[1, 2, 3, 5, 8, 13],                               # bullet of the pull (a spray, once going, tends to go on)
)
QK = (2, 10, 25, 50, 75, 90, 98)


def _qk(x, nd=4):
    x = np.asarray(x, dtype=float)
    x = x[np.isfinite(x)]
    if len(x) < 10:
        return None
    return {f"p{q}": round(float(v), nd) for q, v in zip(QK, np.percentile(x, QK))} | {"n": int(len(x))}


def continuation_rows(path, off_stand, off_crouch):
    """Rows of tools/aim_ballistics.mjs --pull-rows: the bullet's error without spread to the aim point and the inaccuracy
    in units at the target, the distance, the category and whether the next bullet followed."""
    import json
    doc = json.load(open(path))
    c = {k: i for i, k in enumerate(doc["columns"])}
    R = np.array([[r[c["split"]], TRIG_CATS.index(r[c["cat"]]) if r[c["cat"]] in TRIG_CATS else -1, r[c["bullet_h_err_head_deg"]],
                   r[c["bullet_v_err_head_deg"]], r[c["hdist"]], r[c["inacc_rad"]], r[c["target_crouched"]], r[c["bullet_of_pull"]],
                   r[c["next_bullet"]], r[c["killed_target"]]] for r in doc["rows"]], dtype=float)
    R = R[R[:, 1] >= 0]
    upd = np.maximum(R[:, 4], 50.0) * D2R
    off = np.where(R[:, 6] > 0, off_crouch, off_stand)
    eb = np.hypot(R[:, 2] * upd, -R[:, 3] * upd - off)
    split = np.array(["train", "val", "test"])[R[:, 0].astype(int)]
    return dict(split=split, cat=R[:, 1].astype(int), eb=eb, ia=R[:, 5] * R[:, 4], d=R[:, 4], idx=R[:, 7].astype(int), k=R[:, 7], y=R[:, 8].astype(int),
                killed=R[:, 9].astype(int))


def fit_continuation(Cr, ridge=0.5, iters=300):
    import torch
    torch.manual_seed(0)
    torch.set_num_threads(2)
    m = (Cr["split"] == "train") & (Cr["killed"] == 0)
    X = {f: tuple(torch.as_tensor(a) for a in knot_index(Cr[f][m], CONT_KNOTS[f])) for f in CONT_KNOTS}
    cat = torch.as_tensor(Cr["cat"][m])
    y = torch.as_tensor(Cr["y"][m], dtype=torch.float64)
    P = dict(b=torch.zeros(len(TRIG_CATS), dtype=torch.float64))
    for f in CONT_KNOTS:
        P[f] = torch.zeros(len(CONT_KNOTS[f]), dtype=torch.float64)
    for v in P.values():
        v.requires_grad_(True)
    opt = torch.optim.LBFGS(list(P.values()), lr=1, max_iter=iters, line_search_fn="strong_wolfe", tolerance_grad=1e-7, tolerance_change=1e-10)

    def nll():
        x = P["b"][cat]
        for f, (i, fr) in X.items():
            x = x + P[f][i] * (1 - fr) + P[f][i + 1] * fr
        return torch.nn.functional.binary_cross_entropy_with_logits(x, y, reduction="sum")

    def closure():
        opt.zero_grad()
        pen = 0.01 * (P["b"] ** 2).sum()
        for f in CONT_KNOTS:
            b = P[f]
            pen = pen + ridge * ((b[2:] - 2 * b[1:-1] + b[:-2]) ** 2).sum() + 10.0 * b.mean() ** 2
        loss = nll() + pen
        loss.backward()
        return loss
    opt.step(closure)
    return {k: v.detach().numpy().copy() for k, v in P.items()}, float(nll().detach()), int(m.sum())


def continuation_p_np(par, cat, **x):
    out = par["b"][cat] + 0.0
    for f in CONT_KNOTS:
        i, fr = knot_index(x[f], CONT_KNOTS[f])
        out = out + par[f][i] * (1 - fr) + par[f][i + 1] * fr
    return 1 / (1 + np.exp(-out))


def pulls_block(ds, Cr, cycle_of, max_speed, cats):
    """The pull: continuation per bullet (fitted), the release after the target's death / loss of sight, the stop
    input before the shot of a moving player, the strafes between pulls (all measured on train, checked on val + test),
    and the pros' pull lengths by distance (the validation target of the emergent tap / burst / spray mix)."""
    E = pull_events(ds, cycle_of, max_speed, cats)
    par, nll, n = fit_continuation(Cr)
    out = dict(continuation=dict(
        form="after each bullet the trigger stays down for the next one with P = logistic(b[weapon category] + piecewise-linear terms in "
             "eb = where that bullet went without the spread (view + bullet punch), error to the aim point in units at the target, ia = its "
             "inaccuracy (max spread radius) in units at the target, d = distance, k = bullet of the pull); bullets that killed the target "
             "are left out (the release after a kill is its own delay)",
        knots={k: list(v) for k, v in CONT_KNOTS.items()}, categories=list(TRIG_CATS), coef={k: [round(float(x), 4) for x in v] for k, v in par.items()},
        fit=dict(n_train_bullets=n, nll_per_bullet=round(nll / max(1, n), 5),
                 source="tools/aim_ballistics.mjs --pull-rows (the replay's weapon-state reconstruction of every pro gun shot with an enemy within 10 deg)")))
    chk = {}
    for name, sp in (("train", ("train",)), ("val_test", ("val", "test"))):
        m = np.isin(Cr["split"], sp) & (Cr["killed"] == 0)
        p = continuation_p_np(par, Cr["cat"][m], eb=Cr["eb"][m], ia=Cr["ia"][m], d=Cr["d"][m], k=Cr["k"][m])
        y, cat, d, idx = Cr["y"][m], Cr["cat"][m], Cr["d"][m], Cr["idx"][m]
        rows = []
        for lo, hi in ((0, 500), (500, 1000), (1000, 1500), (1500, 2000), (2000, 3000)):
            mm = (cat == TRIG_CATS.index("rifle")) & (d >= lo) & (d < hi)
            if mm.sum() >= 30:
                rows.append(dict(lo=lo, hi=hi, n=int(mm.sum()), pro=round(float(y[mm].mean()), 4), model=round(float(p[mm].mean()), 4)))
        rows_i = []
        for k0, k1 in ((1, 1), (2, 2), (3, 4), (5, 7), (8, 12), (13, 60)):
            mm = (cat == TRIG_CATS.index("rifle")) & (idx >= k0) & (idx <= k1)
            if mm.sum() >= 30:
                rows_i.append(dict(bullets=f"{k0}-{k1}", n=int(mm.sum()), pro=round(float(y[mm].mean()), 4), model=round(float(p[mm].mean()), 4)))
        rel = []
        for lo, hi in ((0, 0.2), (0.2, 0.4), (0.4, 0.6), (0.6, 0.8), (0.8, 1.01)):
            mm = (p >= lo) & (p < hi)
            if mm.sum() >= 30:
                rel.append(dict(p_lo=lo, p_hi=hi, n=int(mm.sum()), pro=round(float(y[mm].mean()), 4), model=round(float(p[mm].mean()), 4)))
        chk[name] = dict(rifle_by_distance=rows, rifle_by_bullet_of_pull=rows_i, reliability=rel)
    out["continuation"]["check"] = chk
    by = lambda lst, sp, cat: [r for r in lst if r[0] in sp and r[1] == cat]
    out["release_after_kill_s"] = {c: dict(train=_qk([r[2] for r in by(E["rel_kill"], ("train",), c)]), val_test=_qk([r[2] for r in by(E["rel_kill"], ("val", "test"), c)]),
                                           tail_bullets_mean=round(float(np.mean([r[3] for r in by(E["rel_kill"], ("train", "val", "test"), c)] or [0])), 3))
                                   for c in ("pistol", "smg", "rifle")}
    out["release_after_loss_of_sight_s"] = {c: dict(train=_qk([r[2] for r in by(E["rel_lost"], ("train",), c)]), val_test=_qk([r[2] for r in by(E["rel_lost"], ("val", "test"), c)]),
                                                    tail_bullets_mean=round(float(np.mean([r[3] for r in by(E["rel_lost"], ("train", "val", "test"), c)] or [0])), 3))
                                            for c in ("pistol", "smg", "rifle")}
    st = {}
    for c in ("pistol", "smg", "rifle"):
        row = {}
        for name, sp in (("train", ("train",)), ("val_test", ("val", "test"))):
            z = by(E["stop"], sp, c)
            if not z:
                continue
            row[name] = dict(n=len(z), share_no_stop=round(float(np.mean([r[2] is None for r in z])), 4),
                             stop_to_shot_s=_qk([r[2] for r in z if r[2] is not None]), speed_frac_at_shot=_qk([r[3] for r in z]))
        st[c] = row
    out["stop_to_shot"] = dict(note="pull starts with the player above 34% of his max speed in the 0.5 s before: share still pushing the movement "
                                    "keys the way he moves at the shot (no stop), else the time from the stop input (the keys stop pushing that "
                                    "way: release or counter-strafe) to the shot", by_category=st)
    sf = {}
    for c in ("pistol", "smg", "rifle"):
        row = {}
        for name, sp in (("train", ("train",)), ("val_test", ("val", "test"))):
            z = by(E["strafes"], sp, c)
            T = sum(r[3] for r in z)
            P_ = [p for r in z for p in r[4]]
            row[name] = dict(seconds_between_pulls=round(T, 1), strafes=len(P_), per_s=round(len(P_) / max(T, 1e-9), 4),
                             duration_s=_qk([p[0] for p in P_ if p[1]]))
        row["per_s_by_distance"] = []
        for lo, hi in ((0, 500), (500, 1000), (1000, 1500), (1500, 5000)):
            z = [r for r in E["strafes"] if r[1] == c and lo <= r[2] < hi]
            T = sum(r[3] for r in z)
            row["per_s_by_distance"].append(dict(lo=lo, hi=hi, per_s=round(sum(len(r[4]) for r in z) / max(T, 1e-9), 4), seconds=round(T, 1)))
        sf[c] = row
    out["strafes_between_pulls"] = dict(note="a left / right key press while the target is seen, after the first shot, more than 1.5 cycle times "
                                             "after the last shot (between pulls); rate per second of that time and how long the key is held",
                                        by_category=sf)
    pr = {}
    for c in ("pistol", "smg", "rifle"):
        rows = []
        for lo, hi in ((0, 500), (500, 1000), (1000, 1500), (1500, 2000), (2000, 3000)):
            z = np.array([r[3] for r in E["pulls"] if r[1] == c and lo <= r[2] < hi])
            if len(z) >= 20:
                rows.append(dict(lo=lo, hi=hi, n=int(len(z)), tap=round(float(np.mean(z == 1)), 4), burst=round(float(np.mean((z >= 2) & (z <= 4))), 4),
                                 spray=round(float(np.mean(z >= 5)), 4), mean_shots=round(float(z.mean()), 3)))
        pr[c] = rows
    out["pulls_by_distance"] = dict(note="runs of shots with gaps <= 1.5 cycle times inside the appearance windows (1.5 s; pulls cut by the window "
                                         "end count as they are)", by_category=pr)
    return out
