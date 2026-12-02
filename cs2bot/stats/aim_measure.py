"""Pure helpers for the aim-mechanism measurement (numpy only), unit-tested in tests/test_aim_stats.py.

Conventions (CS2): yaw in degrees, 0 = +x, counter-clockwise; pitch in degrees, positive looks DOWN.
An angular error vector is (h, v) in degrees: h = horizontal error (view yaw minus target yaw, scaled by
cos(target pitch) so it is a true angle), v = vertical error (view pitch minus target pitch; positive means
the crosshair is BELOW the target). Time is in ticks (64 per second) unless a name says otherwise.
"""
from __future__ import annotations

import numpy as np

TPS = 64.0


def wrap(a):
    return (np.asarray(a, dtype=float) + 180.0) % 360.0 - 180.0


def angles_to(ex, ey, ez, tx, ty, tz):
    """(yaw, pitch) in CS2 degrees of the direction eye -> target."""
    dx, dy, dz = np.asarray(tx) - ex, np.asarray(ty) - ey, np.asarray(tz) - ez
    yaw = np.degrees(np.arctan2(dy, dx))
    pitch = -np.degrees(np.arctan2(dz, np.hypot(dx, dy)))
    return yaw, pitch


def error_hv(yaw, pitch, tyaw, tpitch):
    """Angular error (h, v) of the view (yaw, pitch) relative to the target direction (tyaw, tpitch)."""
    h = wrap(np.asarray(yaw) - tyaw) * np.cos(np.radians(tpitch))
    v = np.asarray(pitch, dtype=float) - tpitch
    return h, v


def view_velocity(yaw, pitch):
    """Angular velocity of the view in deg/s per tick (backward difference; first entry 0), as (wh, wv)."""
    yaw, pitch = np.asarray(yaw, dtype=float), np.asarray(pitch, dtype=float)
    wh = np.zeros(len(yaw))
    wv = np.zeros(len(yaw))
    if len(yaw) > 1:
        wh[1:] = wrap(np.diff(yaw)) * np.cos(np.radians(pitch[1:])) * TPS
        wv[1:] = np.diff(pitch) * TPS
    return wh, wv


def toward_speed(wh, wv, eh, ev):
    """Component of the view velocity toward the target (deg/s): -(w . e / |e|). Positive = closing the error."""
    n = np.hypot(eh, ev)
    n = np.where(n < 1e-6, 1e-6, n)
    return -(wh * eh + wv * ev) / n


V_ON = 60.0      # deg/s: a submovement has started when the speed toward the target exceeds this for 2 ticks
V_LOW = 20.0     # deg/s: its onset is traced back to where the speed toward the target first exceeded this


def find_submovement(s, start, v_on=V_ON, v_low=V_LOW, stop=None):
    """First submovement toward the target at index >= start in the toward-speed series s.

    Returns (onset, peak, end) indices or None. onset: traced back from the first 2-tick run above v_on to the
    first index above v_low; peak: max of s before the end; end: first index after the peak where s falls to
    <= 20% of the peak or reaches a local minimum (a new submovement or a stop).
    """
    s = np.asarray(s, dtype=float)
    n = len(s) if stop is None else min(len(s), stop)
    k = start
    while k + 1 < n:
        if s[k] > v_on and s[k + 1] > v_on:
            break
        k += 1
    else:
        return None
    if k + 1 >= n:
        return None
    on = k
    while on - 1 >= start and s[on - 1] > v_low:
        on -= 1
    # end of the primary submovement
    pk = k
    j = k + 1
    while j < n:
        if s[j] > s[pk]:
            pk = j
        if j > pk and (s[j] <= 0.2 * s[pk] or (j + 1 < n and s[j] <= s[j + 1] and s[j] < 0.6 * s[pk])):
            break
        j += 1
    end = min(j, n - 1)
    return on, pk, end


def endpoint_error(eh0, ev0, eh1, ev1):
    """Endpoint error of a movement that started with error (eh0, ev0) and ended with (eh1, ev1).

    Returns (amplitude, gain, along, perp): along = component of the end error along the start error direction
    (positive = undershoot, still on the start side; negative = overshoot), perp = signed perpendicular component,
    gain = 1 - along / amplitude (1 = exact, > 1 overshoot).
    """
    A = np.hypot(eh0, ev0)
    A = np.where(A < 1e-6, 1e-6, A)
    ux, uy = eh0 / A, ev0 / A
    along = eh1 * ux + ev1 * uy
    perp = -eh1 * uy + ev1 * ux
    return A, 1 - along / A, along, perp


def fit_log_law(A, D, c=1.0):
    """Least-squares fit D = a + b * log2(1 + A / c). Returns (a, b, r2)."""
    A, D = np.asarray(A, dtype=float), np.asarray(D, dtype=float)
    x = np.log2(1 + A / c)
    X = np.stack([np.ones_like(x), x], 1)
    coef, *_ = np.linalg.lstsq(X, D, rcond=None)
    pred = X @ coef
    ss = ((D - D.mean()) ** 2).sum()
    r2 = 1 - ((D - pred) ** 2).sum() / ss if ss > 0 else 0.0
    return float(coef[0]), float(coef[1]), float(r2)


def fit_power_law(A, V):
    """Least-squares fit log V = log k + p log A. Returns (k, p, r2 in log space)."""
    A, V = np.asarray(A, dtype=float), np.asarray(V, dtype=float)
    ok = (A > 0) & (V > 0)
    x, y = np.log(A[ok]), np.log(V[ok])
    X = np.stack([np.ones_like(x), x], 1)
    coef, *_ = np.linalg.lstsq(X, y, rcond=None)
    pred = X @ coef
    ss = ((y - y.mean()) ** 2).sum()
    r2 = 1 - ((y - pred) ** 2).sum() / ss if ss > 0 else 0.0
    return float(np.exp(coef[0])), float(coef[1]), float(r2)


def fit_linear(x, y):
    """y = a + b x by least squares. Returns (a, b, r2)."""
    x, y = np.asarray(x, dtype=float), np.asarray(y, dtype=float)
    X = np.stack([np.ones_like(x), x], 1)
    coef, *_ = np.linalg.lstsq(X, y, rcond=None)
    pred = X @ coef
    ss = ((y - y.mean()) ** 2).sum()
    r2 = 1 - ((y - pred) ** 2).sum() / ss if ss > 0 else 0.0
    return float(coef[0]), float(coef[1]), float(r2)


def ou_fit(x, dt=1 / TPS):
    """Fit an Ornstein-Uhlenbeck process to a series: (sd, tau_s) from its variance and lag-1 autocorrelation."""
    x = np.asarray(x, dtype=float)
    x = x - x.mean()
    if len(x) < 4 or x.std() < 1e-9:
        return 0.0, 0.0
    r1 = float(np.dot(x[:-1], x[1:]) / np.dot(x, x))
    r1 = min(max(r1, 1e-3), 0.999)
    return float(x.std()), float(-dt / np.log(r1))


def robust_sd(x):
    """1.4826 x median absolute deviation (a Gaussian sd that ignores outliers)."""
    x = np.asarray(x, dtype=float)
    x = x[np.isfinite(x)]
    if not len(x):
        return None
    return float(1.4826 * np.median(np.abs(x - np.median(x))))
