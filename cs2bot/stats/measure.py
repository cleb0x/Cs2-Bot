"""Pure measurement helpers (numpy only), unit-tested in tests/test_stats.py on tiny synthetic inputs.

Time units are ticks (64 per second) unless a name says otherwise.
"""
from __future__ import annotations

import numpy as np


def appearances(vis: np.ndarray, known: np.ndarray, gap: int = 16) -> np.ndarray:
    """Indices i where `vis` turns True after >= `gap` frames of not-visible.

    vis, known: boolean arrays on a regular frame grid (32 Hz -> gap=16 frames = 0.5 s). Frames with
    known == False inside the gap window invalidate the appearance (we cannot tell it was unseen).
    """
    vis = np.asarray(vis, dtype=bool)
    known = np.asarray(known, dtype=bool)
    n = len(vis)
    if n <= gap:
        return np.zeros(0, dtype=int)
    cv = np.concatenate([[0], np.cumsum(vis)])      # cv[k] = visible count in vis[:k]
    ck = np.concatenate([[0], np.cumsum(~known)])   # unknown count
    i = np.arange(gap, n)
    prev_vis = cv[i] - cv[i - gap]                  # vis[i-gap:i]
    prev_unknown = ck[i + 1] - ck[i - gap]          # known[i-gap:i+1]
    ok = vis[i] & (prev_vis == 0) & (prev_unknown == 0)
    return i[ok]


def first_after(sorted_ticks: np.ndarray, t0: int, window: int):
    """First element of sorted_ticks in (t0, t0 + window]; None if there is none."""
    j = np.searchsorted(sorted_ticks, t0, side="right")
    if j < len(sorted_ticks) and sorted_ticks[j] - t0 <= window:
        return int(sorted_ticks[j])
    return None


def any_in(sorted_ticks: np.ndarray, lo: int, hi: int) -> bool:
    """True if sorted_ticks has an element in (lo, hi]."""
    return int(np.searchsorted(sorted_ticks, hi, side="right") - np.searchsorted(sorted_ticks, lo, side="right")) > 0


def wrap_deg(a):
    return (np.asarray(a, dtype=float) + 180.0) % 360.0 - 180.0


def yaw_error(yaw, ax, ay, ex, ey):
    """Absolute horizontal angle (deg) between view yaw and the direction from (ax,ay) to (ex,ey)."""
    target = np.degrees(np.arctan2(np.asarray(ey) - ay, np.asarray(ex) - ax))
    return np.abs(wrap_deg(np.asarray(yaw) - target))


def time_to_aim(err_deg: np.ndarray, thr: float = 5.0):
    """(ticks until err < thr, already_aimed). err_deg[0] is the error at the appearance tick.

    Returns (0, True) if already on target, (k, False) for the first k with err < thr, (None, False) if never.
    """
    err = np.asarray(err_deg)
    if len(err) and err[0] < thr:
        return 0, True
    k = np.flatnonzero(err < thr)
    return (int(k[0]), False) if len(k) else (None, False)


def view_angle(yaw, pitch, dx, dy, dz):
    """3-D angle (deg) between the view direction (CS2: pitch > 0 looks down) and the vector (dx,dy,dz)."""
    yr, pr = np.radians(yaw), np.radians(pitch)
    vx, vy, vz = np.cos(pr) * np.cos(yr), np.cos(pr) * np.sin(yr), -np.sin(pr)
    n = np.sqrt(dx * dx + dy * dy + dz * dz) + 1e-9
    c = np.clip((vx * dx + vy * dy + vz * dz) / n, -1, 1)
    return np.degrees(np.arccos(c))


def hit_flags(f_att, f_tick, h_att, h_tick, window: int = 4, f_weapon=None, h_weapon=None) -> np.ndarray:
    """For every shot, True if a hurt event is attributed to it.

    A hurt (attacker a at tick h) is attributed to the latest shot of the same attacker with tick <= h,
    if h - tick <= window (and, when weapons are given, the weapon matches). Each hurt attributes to
    exactly one shot; several hurts (shotgun pellets) may attribute to the same shot.
    """
    f_att, f_tick = np.asarray(f_att, dtype=np.int64), np.asarray(f_tick, dtype=np.int64)
    big = 1 << 24
    order = np.argsort(f_att * big + f_tick, kind="stable")
    fk = (f_att * big + f_tick)[order]
    hit = np.zeros(len(f_att), dtype=bool)
    h_att, h_tick = np.asarray(h_att, dtype=np.int64), np.asarray(h_tick, dtype=np.int64)
    hk = h_att * big + h_tick
    idx = np.searchsorted(fk, hk, side="right") - 1
    ok = idx >= 0
    idx_c = np.where(ok, idx, 0)
    ok &= (fk[idx_c] // big == h_att) & ((hk - fk[idx_c]) <= window)
    if f_weapon is not None and h_weapon is not None:
        fw = np.asarray(f_weapon)[order]
        ok &= fw[idx_c] == np.asarray(h_weapon)
    hit[order[idx_c[ok]]] = True
    return hit


def shot_runs(att, tick, weapon, cycle_ticks, gap_factor: float = 1.5):
    """Group shots into trigger pulls. Inputs sorted by (att, tick).

    A run breaks when the attacker or weapon changes or the gap exceeds gap_factor * cycle_ticks.
    Returns (run_id per shot, length per run).
    """
    att, tick, weapon = map(np.asarray, (att, tick, weapon))
    n = len(att)
    if n == 0:
        return np.zeros(0, dtype=int), np.zeros(0, dtype=int)
    brk = np.ones(n, dtype=bool)
    gap = np.diff(tick)
    brk[1:] = (att[1:] != att[:-1]) | (weapon[1:] != weapon[:-1]) | (gap > gap_factor * np.asarray(cycle_ticks)[1:])
    rid = np.cumsum(brk) - 1
    return rid, np.bincount(rid)


def classify_run(n):
    """0 = tap (1 shot), 1 = burst (2-4), 2 = spray (5+)."""
    n = np.asarray(n)
    return np.where(n <= 1, 0, np.where(n <= 4, 1, 2))


def button_run_shots(run_ticks, cycle_ticks):
    """Shots implied by a held fire button of `run_ticks` ticks: 1 + floor(run/cycle), at least 1."""
    cyc = np.maximum(np.rint(np.asarray(cycle_ticks, dtype=float)), 1)
    return np.maximum(1, 1 + (np.asarray(run_ticks) // cyc)).astype(int)


def steady_mask(code: np.ndarray, min_len: int) -> np.ndarray:
    """True on ticks that are at least `min_len` ticks into a constant stretch of `code` (1-D)."""
    code = np.asarray(code)
    n = len(code)
    if n == 0:
        return np.zeros(0, dtype=bool)
    start = np.concatenate([[0], np.flatnonzero(np.diff(code) != 0) + 1])
    pos = np.arange(n) - np.repeat(start, np.diff(np.concatenate([start, [n]])))
    return pos >= min_len


def run_back(flag: np.ndarray, end: int) -> int:
    """Length of the run of True ending at index `end` (inclusive) in `flag`; 0 if flag[end] is False."""
    n = 0
    i = end
    while i >= 0 and flag[i]:
        n += 1
        i -= 1
    return n


def hp_bucket(hp):
    """0: 1-20, 1: 21-50, 2: 51-80, 3: 81-100."""
    return np.digitize(np.asarray(hp), [21, 51, 81])


def wilson(k, n, z=1.96):
    if n == 0:
        return (None, None)
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * np.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (float(c - h), float(c + h))
