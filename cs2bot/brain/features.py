"""Feature computation for one team's perspective at a decision step (mirrors web/js/brain/features.js).

Inputs are the CONTRACTS `world` (own players only: the enemies' true state is never read) and the team's
memory snapshot (knowledge.TeamMemory.snapshot()). Tokens:
  own   [5, F_OWN]  one per player of the team (sorted by pid), dead players included (alive flag); his nearest
                    known enemy comes from HIS view (his own perception + the team's calls, knowledge.snapshot_view)
  enemy [5, F_EN]   one per enemy (sorted by pid), from the team's called knowledge only (incl. known damage)
  glob  [F_G]       round / bomb / count features
Each block is computed in float64 and stored as float32. `build()` is the one vectorised implementation;
`from_world()` (used by the parity fixture and the scenario probes) wraps a single sample around it, and
the dataset builder feeds it arrays taken from the recorded rounds.
"""
from __future__ import annotations

import math

import numpy as np

from . import constants as C
from .knowledge import snapshot_view

FOURIER = 4 * len(C.FOURIER_FREQS)
OWN_NAMES = (["x", "y", "z", "vx", "vy", "vz", "sin_yaw", "cos_yaw", "pitch", "hp", "armor", "helmet"]
             + [f"w_{c}" for c in C.WEAPON_CATEGORIES]
             + ["w_damage", "w_max_speed", "w_cycle", "has_bomb", "has_defuser", "flash", "ducking", "walking",
                "scoped", "alive", "n_seen", "near_enemy_dist", "near_enemy_sin", "near_enemy_cos", "bomb_dist",
                "bomb_known", "near_enemy_hp"]
             + [f"pos_{k}" for k in range(FOURIER)])
EN_NAMES = (["x", "y", "z", "dt", "log_dt", "src_none", "src_seen", "src_heard", "dead", "seen_now", "hp"]
            + [f"pos_{k}" for k in range(FOURIER)])
G_NAMES = (["t", "side_T"] + [f"bomb_{s}" for s in C.BOMB_STATES]
           + ["site_A", "site_B", "since_plant", "bomb_x", "bomb_y", "bomb_known", "own_alive", "enemies_alive",
              "own_hp", "own_primary", "enemies_seen", "enemies_recent", "time_left"])
F_OWN, F_EN, F_G = len(OWN_NAMES), len(EN_NAMES), len(G_NAMES)
PRIMARY = ("smg", "rifle", "sniper", "shotgun", "mg")


def weapon_table() -> dict:
    """id -> (category index, damage, max_speed, cycle_time); exported to model.json for the JS side."""
    out = {}
    for k, v in C.weapons().items():
        out[int(k)] = (C.WEAPON_CATEGORIES.index(v["category"]) if v["category"] in C.WEAPON_CATEGORIES
                       else C.WEAPON_CATEGORIES.index("other"),
                       float(v.get("damage") or 0.0), float(v.get("max_speed") or C.STEP_DEFAULT_MAX_SPEED),
                       float(v.get("cycle_time") or 0.0))
    return out


_WT = None


def _wt():
    global _WT
    if _WT is None:
        _WT = weapon_table()
    return _WT


def _weapon_arrays(wid: np.ndarray):
    wt = _wt()
    other = C.WEAPON_CATEGORIES.index("other")
    flat = np.asarray(wid).ravel()
    cat = np.array([wt[int(w)][0] if int(w) in wt else other for w in flat], dtype=np.int64)
    dmg = np.array([wt[int(w)][1] if int(w) in wt else 0.0 for w in flat])
    spd = np.array([wt[int(w)][2] if int(w) in wt else C.STEP_DEFAULT_MAX_SPEED for w in flat])
    cyc = np.array([wt[int(w)][3] if int(w) in wt else 0.0 for w in flat])
    sh = np.shape(wid)
    return cat.reshape(sh), dmg.reshape(sh), spd.reshape(sh), cyc.reshape(sh)


def norm_xyz(x, y, z):
    b = C.bounds()
    xn = 2.0 * (np.asarray(x, dtype=np.float64) - b["xmin"]) / (b["xmax"] - b["xmin"]) - 1.0
    yn = 2.0 * (np.asarray(y, dtype=np.float64) - b["ymin"]) / (b["ymax"] - b["ymin"]) - 1.0
    zn = 2.0 * (np.asarray(z, dtype=np.float64) - b["zmin"]) / (b["zmax"] - b["zmin"]) - 1.0
    return xn, yn, zn


def fourier(xn, yn) -> np.ndarray:
    parts = []
    for f in C.FOURIER_FREQS:
        parts += [np.sin(math.pi * f * xn), np.cos(math.pi * f * xn), np.sin(math.pi * f * yn), np.cos(math.pi * f * yn)]
    return np.stack(parts, -1)


def team_bomb_view(state: np.ndarray, side_T: np.ndarray):
    """What the team knows about the bomb: T always knows; CT only once it is planted.
    Returns (visible state index, position known)."""
    st = np.asarray(state)
    known_all = np.isin(st, [C.BOMB_STATES.index(s) for s in ("planted", "defused", "exploded")])
    t_only = np.isin(st, [C.BOMB_STATES.index(s) for s in ("carried", "dropped")])
    known = known_all | (t_only & np.asarray(side_T, bool))
    vis = np.where(known, st, C.BOMB_STATES.index("none"))
    return vis, known


def build(o: dict, e: dict, g: dict):
    """Vectorised features.

    o: own arrays [N,5]: present x y z vx vy vz yaw pitch hp armor helmet weapon_id alive has_bomb has_defuser
       flash ducking walking scoped n_seen; and [N,5(own),5(enemy)] his view of each enemy: ev_x ev_y ev_hp
    e: enemy memory arrays [N,5]: present x y z t_info source dead seen_now hp (known HP, called damage)
    g: [N] arrays: t side_T bomb_state bomb_x bomb_y bomb_z site (0 none, 1 A, 2 B) planted_t enemies_alive
    Returns own [N,5,F_OWN], enemy [N,5,F_EN], glob [N,F_G] float32 (absent slots are all zeros).
    """
    f64 = lambda v: np.asarray(v, dtype=np.float64)
    N = np.shape(o["x"])[0]
    t = f64(g["t"])
    side_T = f64(g["side_T"])
    # ---- bomb as known by the team
    bvis, bknown = team_bomb_view(g["bomb_state"], g["side_T"])
    bxn, byn, _ = norm_xyz(g["bomb_x"], g["bomb_y"], g["bomb_z"])
    planted_like = np.isin(bvis, [C.BOMB_STATES.index(s) for s in ("planted", "defused", "exploded")])
    planted_t = np.where(planted_like, f64(np.nan_to_num(np.asarray(g["planted_t"], dtype=np.float64))), 0.0)
    since = np.where(planted_like, np.clip((t - planted_t) / C.C4_SECONDS, 0.0, 1.5), 0.0)
    # ---- own
    opres = np.asarray(o["present"], bool)
    xn, yn, zn = norm_xyz(o["x"], o["y"], o["z"])
    yaw = np.radians(f64(o["yaw"]))
    cat, dmg, spd, cyc = _weapon_arrays(o["weapon_id"])
    # nearest known-alive enemy per own player, in HIS view (own perception + calls)
    epres = np.asarray(e["present"], bool)
    edead = np.asarray(e["dead"], bool)
    dx = f64(o["ev_x"]) - f64(o["x"])[:, :, None]
    dy = f64(o["ev_y"]) - f64(o["y"])[:, :, None]
    dist = np.hypot(dx, dy)
    cand = (epres & ~edead)[:, None, :]
    dist_m = np.where(cand, dist, np.inf)
    jn = np.argmin(dist_m, axis=-1)
    dn = np.take_along_axis(dist_m, jn[..., None], -1)[..., 0]
    has_near = np.isfinite(dn)
    ang = np.arctan2(np.take_along_axis(dy, jn[..., None], -1)[..., 0], np.take_along_axis(dx, jn[..., None], -1)[..., 0]) - yaw
    bdist = np.hypot(f64(g["bomb_x"])[:, None] - f64(o["x"]), f64(g["bomb_y"])[:, None] - f64(o["y"]))
    own = np.zeros((N, 5, F_OWN))
    cols = [xn, yn, zn,
            np.clip(f64(o["vx"]) / C.VEL_SCALE, -2, 2), np.clip(f64(o["vy"]) / C.VEL_SCALE, -2, 2),
            np.clip(f64(o["vz"]) / C.VEL_SCALE, -2, 2),
            np.sin(yaw), np.cos(yaw), f64(o["pitch"]) / 90.0,
            f64(o["hp"]) / 100.0, f64(o["armor"]) / 100.0, f64(o["helmet"])]
    for k, c in enumerate(cols):
        own[..., k] = c
    own[..., 12:22] = np.eye(len(C.WEAPON_CATEGORIES))[cat]
    rest = [np.clip(dmg / 100.0, 0, 2), spd / C.VEL_SCALE, np.minimum(cyc, 2.0) / 2.0,
            f64(o["has_bomb"]), f64(o["has_defuser"]), np.minimum(np.maximum(f64(o["flash"]), 0.0), C.FLASH_CAP) / C.FLASH_CAP,
            f64(o["ducking"]), f64(o["walking"]), f64(o["scoped"]), f64(o["alive"]),
            f64(o["n_seen"]) / 5.0,
            np.where(has_near, np.minimum(np.where(has_near, dn, 0.0) / C.DIST_SCALE, 1.0), 1.0),
            np.where(has_near, np.sin(ang), 0.0), np.where(has_near, np.cos(ang), 0.0),
            np.where(bknown[:, None], np.minimum(bdist / C.DIST_SCALE, 1.0), 1.0),
            np.broadcast_to(bknown[:, None].astype(np.float64), (N, 5)),
            np.where(has_near, np.take_along_axis(f64(o["ev_hp"]), jn[..., None], -1)[..., 0] / 100.0, 1.0)]
    for k, c in enumerate(rest):
        own[..., 22 + k] = c
    own[..., 22 + len(rest):] = fourier(xn, yn)
    own = np.where(opres[..., None], own, 0.0)
    # ---- enemies
    exn, eyn, ezn = norm_xyz(e["x"], e["y"], e["z"])
    dt = np.clip(t[:, None] - f64(e["t_info"]), 0.0, C.INFO_CAP_S)
    src = np.asarray(e["source"], dtype=np.int64)
    en = np.zeros((N, 5, F_EN))
    for k, c in enumerate([exn, eyn, ezn, dt / C.INFO_CAP_S, np.log1p(dt) / math.log1p(C.INFO_CAP_S)]):
        en[..., k] = c
    en[..., 5:8] = np.eye(3)[src]
    en[..., 8] = edead
    en[..., 9] = f64(e["seen_now"])
    en[..., 10] = f64(e["hp"]) / 100.0
    en[..., 11:] = fourier(exn, eyn)
    en = np.where(epres[..., None], en, 0.0)
    # ---- global
    oal = opres & np.asarray(o["alive"], bool)
    primary = np.isin(cat, [C.WEAPON_CATEGORIES.index(c) for c in PRIMARY]) & oal
    eal = epres & ~edead
    left = np.where(planted_like & (bvis == C.BOMB_STATES.index("planted")),
                    np.clip((C.C4_SECONDS - (t - planted_t)) / C.C4_SECONDS, 0.0, 1.0),
                    np.clip((C.ROUND_SECONDS - t) / C.ROUND_SECONDS, 0.0, 1.0))
    site = np.asarray(g["site"], dtype=np.int64)
    gl = np.zeros((N, F_G))
    gl[:, 0] = np.clip(t / C.ROUND_SECONDS, 0.0, 2.0)
    gl[:, 1] = side_T
    gl[:, 2:8] = np.eye(len(C.BOMB_STATES))[bvis]
    gl[:, 8] = planted_like & (site == 1)
    gl[:, 9] = planted_like & (site == 2)
    gl[:, 10] = since
    gl[:, 11] = np.where(bknown, bxn, 0.0)
    gl[:, 12] = np.where(bknown, byn, 0.0)
    gl[:, 13] = bknown
    gl[:, 14] = oal.sum(1) / 5.0
    gl[:, 15] = f64(g["enemies_alive"]) / 5.0
    gl[:, 16] = np.where(oal, f64(o["hp"]), 0.0).sum(1) / 500.0
    gl[:, 17] = primary.sum(1) / 5.0
    gl[:, 18] = (np.asarray(e["seen_now"], bool) & eal).sum(1) / 5.0
    gl[:, 19] = ((dt < 5.0) & (src > 0) & eal).sum(1) / 5.0
    gl[:, 20] = left
    return own.astype(np.float32), en.astype(np.float32), gl.astype(np.float32)


OWN_FIELDS = ("x", "y", "z", "vx", "vy", "vz", "yaw", "pitch", "hp", "armor", "helmet", "weapon_id", "alive",
              "has_bomb", "has_defuser", "flash", "ducking", "walking", "scoped")


def arrays_from_world(world: dict, memory: dict, side: str):
    """CONTRACTS world + memory snapshot -> (o, e, g, own_pids, enemy_pids) with N = 1."""
    own = sorted([p for p in world["players"] if p["team"] == side], key=lambda p: p["pid"])[:C.MAX_PLAYERS]
    ens = sorted(memory["enemies"], key=lambda q: q["pid"])[:C.MAX_PLAYERS]
    o = {k: np.zeros((1, 5)) for k in OWN_FIELDS + ("present", "n_seen")}
    o["weapon_id"] = np.zeros((1, 5), dtype=np.int64)
    for k in ("ev_x", "ev_y", "ev_hp"):
        o[k] = np.zeros((1, 5, 5))
    for s, p in enumerate(own):
        o["present"][0, s] = 1
        for k in OWN_FIELDS:
            v = p.get(k, 0)
            o[k][0, s] = float(v) if v is not None else 0.0
        o["n_seen"][0, s] = sum(1 for q in ens if p["pid"] in q.get("seen_by", []))
        view = snapshot_view(memory, p["pid"])
        for q_, q in enumerate(ens):
            v = view[q["pid"]]
            o["ev_x"][0, s, q_], o["ev_y"][0, s, q_], o["ev_hp"][0, s, q_] = v["x"], v["y"], v["hp"]
    o["weapon_id"] = o["weapon_id"].astype(np.int64)
    e = {k: np.zeros((1, 5)) for k in ("present", "x", "y", "z", "t_info", "source", "dead", "seen_now", "hp")}
    e["source"] = np.zeros((1, 5), dtype=np.int64)
    for s, q in enumerate(ens):
        e["present"][0, s] = 1
        e["x"][0, s], e["y"][0, s], e["z"][0, s] = q["x"], q["y"], q["z"]
        e["t_info"][0, s] = q["t"]
        e["source"][0, s] = C.SOURCES.index(q["source"])
        e["dead"][0, s] = bool(q["dead"])
        e["seen_now"][0, s] = len(q.get("seen_by", [])) > 0
        e["hp"][0, s] = max(1.0, 100.0 - float(q.get("dmg", 0.0)))
    b = world.get("bomb") or {}
    st = b.get("state") or "none"
    g = dict(t=np.array([world["t"]], dtype=np.float64), side_T=np.array([1.0 if side == "T" else 0.0]),
             bomb_state=np.array([C.BOMB_STATES.index(st) if st in C.BOMB_STATES else 0]),
             bomb_x=np.array([float(b.get("x") or 0.0)]), bomb_y=np.array([float(b.get("y") or 0.0)]),
             bomb_z=np.array([float(b.get("z") or 0.0)]),
             site=np.array([{"A": 1, "B": 2}.get(b.get("site"), 0)]),
             planted_t=np.array([float(b["planted_t"]) if b.get("planted_t") is not None else 0.0]),
             enemies_alive=np.array([float(memory["enemies_alive"])]))
    return o, e, g, [p["pid"] for p in own], [q["pid"] for q in ens]


def from_world(world: dict, memory: dict, side: str) -> dict:
    o, e, g, opids, epids = arrays_from_world(world, memory, side)
    own, en, gl = build(o, e, g)
    return dict(own=own[0], enemy=en[0], glob=gl[0], own_mask=o["present"][0].astype(bool),
                enemy_mask=e["present"][0].astype(bool), own_pids=opids, enemy_pids=epids,
                own_alive=(o["alive"][0] > 0) & o["present"][0].astype(bool))
