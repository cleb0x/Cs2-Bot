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
        row = dict(lo=lo, hi=hi, d_mean=round(float(np.mean([r[0] for r in tr_b])), 1), n_runs_train=len(tr_b), omega_rad_s=round(wb, 4),
                   mean_removed_sd_of_unit_process=round(float(Eb[0]), 4),
                   sd_h_deg=round(float(Shb[0] / Eb[0]), 4), sd_v_deg=round(float(Svb[0] / Eb[0]), 4),
                   train_speed_to_pos_sd=dict(pro=round(float(Sb[1] / Sb[0]), 3), fitted=round(float(Eb[1] / Eb[0]), 3)))
        if len(ck_b) >= 20:
            # check: horizontal error reversals of the check runs against the fitted process at the same lengths,
            # scaled to the stationary sd of the train fit
            hs = [h for _, h, _ in ck_b]
            sim = simulate_second_order([len(x) for x in hs], wb, z, rng)
            n_pro, T_pro = yaw_reversals(hs)
            n_sim, T_sim = yaw_reversals([x * row["sd_h_deg"] for x in sim])
            Sc = run_stats([x for _, h, v in ck_b for x in (h, v)])
            row["check"] = dict(n_runs=len(ck_b), h_sd_deg=dict(pro=round(float(run_stats(hs)[0]), 4), fitted=round(float(row["sd_h_deg"] * Eb[0]), 4)),
                                speed_to_pos_sd_pro=round(float(Sc[1] / Sc[0]), 3),
                                h_reversals_per_s=dict(pro=round(n_pro / T_pro, 3), fitted=round(n_sim / T_sim, 3)))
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
        form="per axis x'' = -2 zeta omega x' - omega^2 x + white noise (deg); omega and the stationary sd per axis by distance (by_distance)",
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
