"""What the pro did next. Labels may use privileged (true, future) information; inputs may not.

Decision steps are every DECISION_STRIDE = 8 ticks (8 Hz) from the live start (t = 0) to round_end.
For a player alive at decision tick i:

move   (49 classes) displacement over the next MOVE_HORIZON = 16 ticks (0.25 s). Average horizontal speed
       < MOVE_STOP_SPEED (40 u/s) -> stop (48). Otherwise class = dir * 3 + mode, dir = 16 absolute world
       directions (bin k centred on k * 22.5 deg, 0 = +x/east, 90 = +y/north), mode = crouch if the mean
       duck_amount over the horizon >= 0.5, else walk if the walk key is held >= half the horizon, else run.
       Masked (-1) if the player is dead at i + 16.
look   (32 bins) absolute view yaw at i + LOOK_HORIZON (32 ticks = 0.5 s), bin k centred on k * 11.25 deg.
intent over the next INTENT_WINDOW = 128 ticks (2 s); positions after a death are frozen at the death spot.
       First matching rule wins:
       plant    T player whose own bomb_planted event comes within 4 s, or who holds fire with the C4 out
                for >= half of the next second.
       defuse   CT player within 120 u (2D) of the planted bomb holding use for >= half of the next second,
                or whose own bomb_defused event comes within 2 s.
       peek     no clear line of sight to any living enemy now (true positions, FOV ignored, smoke aware),
                some clear line of sight later in the window, the player moved >= 24 u away from his
                spot, and he ends the window < 250 u from it (gain sight of an angle, then stop/return).
       push     the nearest living enemy (true position at i) is < 1200 u away and the player gets
                >= 150 u closer to that enemy position by the end of the window, the gain being at least
                half of his net displacement (mostly towards the enemy, not sideways).
       fall_back same, but >= 150 u further away (mostly away from the enemy).
       rotate   net displacement over the window >= 320 u (sustained relocation, any direction).
       hold     everything else (stays within a small area).
survive alive at i + 320 ticks (5 s; clipped at the last tick in states, so post-round deaths count).
win    the team won the round (masked if the round has no winner).
grid   true positions of the living enemies, as cells of a 32 x 32 grid in radar pixel space.
"""
from __future__ import annotations

import numpy as np

from . import constants as C


def move_class(dxy: np.ndarray, duck_frac: np.ndarray, walk_frac: np.ndarray, horizon_ticks: int) -> np.ndarray:
    """dxy [..., 2] displacement over the horizon -> movement class (int64)."""
    speed = np.hypot(dxy[..., 0], dxy[..., 1]) / (horizon_ticks / C.TICK_RATE)
    ang = np.degrees(np.arctan2(dxy[..., 1], dxy[..., 0]))
    d = C.yaw_bin(ang, C.N_MOVE_DIRS)
    mode = np.where(duck_frac >= 0.5, 2, np.where(walk_frac >= 0.5, 1, 0))
    return np.where(speed < C.MOVE_STOP_SPEED, C.MOVE_STOP, d * 3 + mode).astype(np.int64)


def decode_move(cls: int) -> dict:
    if cls == C.MOVE_STOP:
        return dict(dir_deg=None, mode="stop")
    return dict(dir_deg=(cls // 3) * 360.0 / C.N_MOVE_DIRS, mode=C.MOVE_MODES[cls % 3])


def radar_cell(x, y, n: int = C.GRID_N) -> np.ndarray:
    pos_x, pos_y, scale = C.radar_xform()
    px = (np.asarray(x) - pos_x) / scale
    py = (pos_y - np.asarray(y)) / scale
    cell = 1024.0 / n
    cx = np.clip(np.floor(px / cell), 0, n - 1).astype(np.int64)
    cy = np.clip(np.floor(py / cell), 0, n - 1).astype(np.int64)
    return cy * n + cx


def _window_mean(x: np.ndarray, starts: np.ndarray, length: int) -> np.ndarray:
    """mean of x[s+1 : s+1+length] (clipped to the array) for each start s; x [n, P]."""
    n = x.shape[0]
    cs = np.concatenate([np.zeros((1,) + x.shape[1:]), np.cumsum(x, axis=0, dtype=np.float64)])
    lo = np.clip(starts + 1, 0, n)
    hi = np.clip(starts + 1 + length, 0, n)
    cnt = np.maximum(hi - lo, 1)[:, None]
    return (cs[hi] - cs[lo]) / cnt


def decision_indices(rd) -> np.ndarray:
    return np.arange(0, rd.end_tick - rd.start_tick + 1, C.DECISION_STRIDE)


def round_labels(rd, kn: dict, di: np.ndarray | None = None) -> dict:
    a = rd.a
    n = rd.n
    di = decision_indices(rd) if di is None else di
    D = len(di)
    alive = a["player_alive"]
    P = np.stack([a["pos_x"], a["pos_y"], a["pos_z"]], -1)
    # freeze positions after death at the death spot
    Pf = P.copy()
    for j in range(10):
        dead = ~alive[:, j]
        if dead.any():
            last = np.where(alive[:, j], np.arange(n), -1)
            last = np.maximum.accumulate(last)
            ok = last >= 0
            Pf[ok, j] = P[last[ok], j]
    duck = a["duck_amount"].astype(np.float64)
    walk = a["walk"].astype(np.float64)
    alive_now = alive[di]

    # ---- movement (next 0.25 s) and the 'repeat current movement' baseline (previous 0.25 s)
    h = C.MOVE_HORIZON
    i2 = np.clip(di + h, 0, n - 1)
    move = move_class((P[i2] - P[di])[..., :2], _window_mean(duck, di, h), _window_mean(walk, di, h), h)
    move = np.where(alive_now & alive[i2], move, -1)
    i0 = np.clip(di - h, 0, n - 1)
    prev = move_class((P[di] - P[i0])[..., :2], _window_mean(duck, i0, h), _window_mean(walk, i0, h), h)
    prev = np.where(di[:, None] >= h, prev, C.MOVE_STOP)
    # ---- look
    i3 = np.clip(di + C.LOOK_HORIZON, 0, n - 1)
    look = np.where(alive_now & alive[i3], C.yaw_bin(a["yaw"][i3]), -1)
    look_now = C.yaw_bin(a["yaw"][di])
    # ---- survive
    i5 = np.clip(di + C.SURVIVE_HORIZON, 0, n - 1)
    survive = np.where(alive_now, alive[i5].astype(np.int64), -1)

    # ---- intent
    W = C.INTENT_WINDOW
    iw = np.clip(di + W, 0, n - 1)
    team = rd.team
    enemy = team[:, None] != team[None, :]
    p0 = Pf[di][..., :2]                                     # [D,10,2]
    p1 = Pf[iw][..., :2]
    net = np.linalg.norm(p1 - p0, axis=-1)
    # max excursion over the window
    maxexc = np.zeros((D, 10))
    for s in range(1, W + 1, 4):
        ii = np.clip(di + s, 0, n - 1)
        maxexc = np.maximum(maxexc, np.linalg.norm(Pf[ii][..., :2] - p0, axis=-1))
    maxexc = np.maximum(maxexc, net)
    # nearest living enemy at i (true)
    dmat = np.linalg.norm(p0[:, :, None, :] - p0[:, None, :, :], axis=-1)       # [D,10,10]
    valid = enemy[None] & alive_now[:, None, :]
    dmat_m = np.where(valid, dmat, np.inf)
    near = np.argmin(dmat_m, axis=-1)                                           # [D,10]
    d0 = np.take_along_axis(dmat_m, near[..., None], -1)[..., 0]
    qe = np.take_along_axis(p0[:, None, :, :].repeat(10, 1), near[..., None, None].repeat(2, -1), 2)[:, :, 0]
    d1 = np.linalg.norm(p1 - qe, axis=-1)
    toward = np.where(np.isfinite(d0), d0 - d1, 0.0)
    # line of sight now / later (knowledge steps every 4 ticks)
    kstep = C.TICK_RATE // C.KNOWLEDGE_HZ
    los_any = (kn["los"] & enemy[None]).any(-1)                                # [K,10]
    K = los_any.shape[0]
    k0 = di // kstep
    los0 = los_any[np.clip(k0, 0, K - 1)]
    later = np.zeros((D, 10), dtype=bool)
    for s in range(1, W // kstep + 1):
        later |= los_any[np.clip(k0 + s, 0, K - 1)]
    gained = ~los0 & later
    # plant / defuse
    ticks = rd.start_tick + di
    hold_len = C.TICK_RATE
    c4fire = (a["active_weapon_id"] == C.C4_ID) & a["fire"]
    c4frac = _window_mean(c4fire.astype(np.float64), di, hold_len)
    usefrac = _window_mean(a["use"].astype(np.float64), di, hold_len)
    is_T = (team == "T")[None, :]
    plant = is_T & (c4frac >= C.ACTION_HOLD_FRAC)
    if rd.plant is not None:
        j = int(np.nonzero(rd.pids == rd.plant["pid"])[0][0]) if (rd.pids == rd.plant["pid"]).any() else None
        if j is not None:
            dt = rd.plant["tick"] - ticks
            plant[:, j] |= (dt > 0) & (dt <= C.PLANT_LOOKAHEAD)
    planted = rd.bomb_state[di] == C.BOMB_STATES.index("planted")
    bd = np.linalg.norm(p0 - rd.bomb_pos[di][:, None, :2], axis=-1)
    defuse = (~is_T) & planted[:, None] & (bd <= C.DEFUSE_RADIUS) & (usefrac >= C.ACTION_HOLD_FRAC)
    if rd.defuse_pid is not None and rd.bomb_end is not None and (rd.pids == rd.defuse_pid).any():
        j = int(np.nonzero(rd.pids == rd.defuse_pid)[0][0])
        dt = rd.bomb_end[1] - ticks
        defuse[:, j] |= (dt > 0) & (dt <= 2 * C.TICK_RATE)
    engaged = d0 < C.ENGAGE_RADIUS
    peek = gained & (maxexc >= C.PEEK_MIN_EXCURSION) & (net < C.PEEK_MAX_NET)
    push = engaged & (toward >= C.ADVANCE_MIN) & (toward >= C.ADVANCE_SHARE * net)
    fall = engaged & (toward <= -C.ADVANCE_MIN) & (-toward >= C.ADVANCE_SHARE * net)
    rot = net >= C.ROTATE_MIN_NET
    I = {n_: i_ for i_, n_ in enumerate(C.INTENTS)}
    intent = np.full((D, 10), I["hold"], dtype=np.int64)
    for name, m in (("rotate", rot), ("fall_back", fall), ("push", push), ("peek", peek), ("defuse", defuse), ("plant", plant)):
        intent = np.where(m, I[name], intent)       # applied in reverse priority, last wins
    intent = np.where(alive_now, intent, -1)

    # ---- team labels
    win = {s: (-1 if rd.winner is None else int(rd.winner == s)) for s in ("T", "CT")}
    cells = radar_cell(P[di][..., 0], P[di][..., 1])                           # [D,10]
    cells = np.where(alive_now, cells, -1)
    return dict(di=di, move=move, move_prev=prev, look=look, look_now=look_now, survive=survive, intent=intent,
                win=win, cells=cells,
                diag=dict(net=net, maxexc=maxexc, toward=toward, d0=d0, gained=gained, los0=los0, near=near))
