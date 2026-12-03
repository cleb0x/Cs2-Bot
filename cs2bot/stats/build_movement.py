"""How pros drive the CS movement physics: speed and stance choices from what the team knows, stops,
holds, repositioning, peeks and path geometry (docs/SIM.md "Movement").

    python -m cs2bot.stats.build_movement            # web/data/stats/movement.json (about 2 min cached, 8 min fresh)
    python -m cs2bot.stats.build_movement --limit 3  # a few matches per split (smoke run)

Inputs: the 40 annotated matches (cs2bot.data.load.list_matches(), splits by match). Mechanism parameters
(everything web/js/sim/gait.js draws from) are FITTED ON TRAIN and reported on val/test: the walk logit and its
habit (`gait`), the hold shuffle and duck (`hold.fit`), the stop shares (`stops.fit`), the post-kill knots
(`post_kill.3s.fit`), the corner clearance knots and line (`path.corners`), the peek library (`peeks.library`).
Descriptive pro distributions (the validation targets) pool all 40 matches, with per-split values (`by_split`).

Every sample is a player alive in the live window (freeze end to round_end) at the 16 Hz knowledge steps of
cs2bot.brain.knowledge (tick i = 4 k). What a player knows is his TEAM's memory (seen by any teammate, heard
footsteps / shots, last known position, spawn centroid when nothing is known yet): exactly the TeamMemory of
web/js/brain/knowledge.js that the bots read, so the fitted thresholds apply to the simulator unchanged.

Path geometry (path-length ratio against the nav shortest path, clearance at the shortest path's corners) is
computed by tools/movement_geometry.mjs with the simulator's own NavMesh code (web/js/sim/nav.js), on the
same windows for pros (exported here) and bots (web/js/sim/movestats.js), so both sides use one definition.

Per-match samples are cached in <processed>/stats/movement/ (cs2bot/paths.py; --no-cache recomputes).
"""
from __future__ import annotations

import argparse
import json
import math
import subprocess
import time
from pathlib import Path

import numpy as np
import polars as pl

from cs2bot.attribution import ATTRIBUTION
from cs2bot.brain import constants as BC
from cs2bot.brain import knowledge as K
from cs2bot.brain import rounddata as RD
from cs2bot.data import load as L

from .common import OUT_DIR, PROC, ROOT, WEAPONS, CATS, quantiles

CACHE = PROC / "movement"
VERSION = 2   # v2: the per-tick keys of the team players only (v1 lost 0312516b8d rounds 3-18 to a phantom player)
STEP = BC.TICK_RATE // BC.KNOWLEDGE_HZ          # 4 ticks = 16 Hz
HZ = BC.KNOWLEDGE_HZ
KEY_COLS = ["forward", "back", "left", "right", "jump"]
STILL_SPEED = 10.0       # u/s: below this a player stands still
MOVE_SPEED = 30.0        # u/s: above this a player moves (the plant / defuse "still" rule of the game is < 30 too)


# ----------------------------------------------------------------------------- extraction (one match)

def _round_keys(mid: str, rounds: list) -> dict:
    """forward/back/left/right/jump [n, 10] per round, aligned exactly like rounddata.load_match."""
    df = L.load_ticks(mid, columns=KEY_COLS, drop_missing=True)
    out = {}
    for rd in rounds:
        # only the round's 10 team players (a phantom entity such as player_id 10 of 0312516b8d, rounds 3-18, has
        # non-null rows and made every one of those rounds fail the shape check)
        sub = df.filter((pl.col("round_idx") == rd.round_idx) & (pl.col("tick") >= rd.start_tick)
                        & pl.col("player_id").is_in([int(p) for p in rd.pids])).sort(["tick", "player_id"])
        n = rd.n
        if sub.height != n * 10:
            continue
        out[rd.round_idx] = {c: sub[c].fill_null(False).to_numpy().astype(bool).reshape(n, 10) for c in KEY_COLS}
    return out


def _hurt_times(mid: str) -> dict:
    ev = L.load_events(mid)
    h = ev[ev.event == "player_hurt"]
    out = {}
    for r in h.itertuples():
        out.setdefault(int(r.round_idx), []).append((int(r.tick), int(r.player_id), _int(r.attacker_id)))
    return out


def _int(v) -> int:
    try:
        return -1 if v is None or v != v else int(v)
    except TypeError:          # pandas NA
        return -1


def _kills(mid: str) -> dict:
    ev = L.load_events(mid)
    d = ev[ev.event == "player_death"]
    out = {}
    for r in d.itertuples():
        out.setdefault(int(r.round_idx), []).append((int(r.tick), int(r.player_id), _int(r.attacker_id)))
    return out


def extract_match(mid: str, split: str, threads: int = 2) -> dict:
    """16 Hz samples of every alive player in the live window, with his team's knowledge."""
    rounds = RD.load_match(mid)
    keys = _round_keys(mid, rounds)
    hurts = _hurt_times(mid)
    kills = _kills(mid)
    cols = {k: [] for k in ("rnd", "k", "j", "side", "t", "x", "y", "z", "vx", "vy", "yaw", "maxsp", "cat", "walk", "duck",
                            "keys", "grounded", "fire", "hp", "bomb", "planted", "losE", "seesE", "seenByE", "teamSees",
                            "hurtAge", "killAge", "ed", "ea", "es", "edead", "ex", "ey", "tleft", "scoped", "nmate", "nen")}
    rinfo = []
    for rd in rounds:
        if rd.round_idx not in keys:
            continue
        kn = K.round_knowledge(rd, threads=threads)
        a = rd.a
        kb = keys[rd.round_idx]
        idx = kn["idx"]
        live = idx <= (rd.end_tick - rd.start_tick)
        idx = idx[live]
        Kn = len(idx)
        if Kn < 16:
            continue
        mems = {s: K.round_memory(rd, kn, s) for s in ("T", "CT")}
        tt = idx / BC.TICK_RATE
        # time since the player last took damage / last got a kill (s); 99 = never
        hurt_age = np.full((Kn, 10), 99.0)
        kill_age = np.full((Kn, 10), 99.0)
        pid_index = {int(p): i for i, p in enumerate(rd.pids)}
        ticks = rd.start_tick + idx
        for (tk, v, at) in hurts.get(rd.round_idx, []):
            if v in pid_index:
                j = pid_index[v]
                m = ticks >= tk
                hurt_age[m, j] = np.minimum(hurt_age[m, j], (ticks[m] - tk) / BC.TICK_RATE)
        for (tk, v, at) in kills.get(rd.round_idx, []):
            if at in pid_index and v in pid_index and rd.team[pid_index[at]] != rd.team[pid_index[v]]:
                j = pid_index[at]
                m = ticks >= tk
                kill_age[m, j] = np.minimum(kill_age[m, j], (ticks[m] - tk) / BC.TICK_RATE)
        wid = a["active_weapon_id"][idx]
        cat = WEAPONS.cats_of(wid)
        sc = a["is_scoped"][idx].astype(bool)
        maxsp = np.where(sc, WEAPONS.max_speed_alt[np.clip(wid, 0, 1023)], WEAPONS.max_speed[np.clip(wid, 0, 1023)])
        keybits = (kb["forward"][idx].astype(np.int8) | (kb["back"][idx].astype(np.int8) << 1) |
                   (kb["left"][idx].astype(np.int8) << 2) | (kb["right"][idx].astype(np.int8) << 3) |
                   (kb["jump"][idx].astype(np.int8) << 4))
        planted = np.isin(rd.bomb_state[idx], [BC.BOMB_STATES.index(s) for s in ("planted", "defused", "exploded")])
        # time left: round clock before the plant, bomb clock after
        if rd.plant is not None:
            pt = (rd.plant["tick"] - rd.start_tick) / BC.TICK_RATE
            tleft = np.where(planted, pt + BC.C4_SECONDS - tt, BC.ROUND_SECONDS - tt)
        else:
            tleft = BC.ROUND_SECONDS - tt
        alive = kn["alive"][live]
        seen = kn["seen"][live]          # [K, obs, tgt]
        los = kn["los"][live]
        for s_i, side in enumerate(("T", "CT")):
            mem = mems[side]
            own_j, en_j = mem["own_j"], mem["enemy_j"]
            for o in own_j:
                al = alive[:, o]
                if not al.any():
                    continue
                kk = np.nonzero(al)[0]
                ii = idx[kk]
                px, py, pz = a["pos_x"][ii, o], a["pos_y"][ii, o], a["pos_z"][ii, o]
                ep = mem["pos"][kk]                               # [n,5,3]
                ed = np.hypot(ep[..., 0] - px[:, None], ep[..., 1] - py[:, None])
                ea = mem["tnow"][kk][:, None] - mem["t"][kk]
                cols["rnd"].append(np.full(len(kk), rd.round_idx, np.int16))
                cols["k"].append(kk.astype(np.int32))
                cols["j"].append(np.full(len(kk), o, np.int8))
                cols["side"].append(np.full(len(kk), s_i, np.int8))
                cols["t"].append(tt[kk].astype(np.float32))
                cols["x"].append(px.astype(np.float32)); cols["y"].append(py.astype(np.float32)); cols["z"].append(pz.astype(np.float32))
                cols["vx"].append(a["vel_x"][ii, o].astype(np.float32)); cols["vy"].append(a["vel_y"][ii, o].astype(np.float32))
                cols["yaw"].append(a["yaw"][ii, o].astype(np.float32))
                cols["maxsp"].append(maxsp[kk, o].astype(np.float32)); cols["cat"].append(cat[kk, o].astype(np.int8))
                cols["walk"].append(a["walk"][ii, o].astype(bool)); cols["duck"].append(a["ducking"][ii, o].astype(bool))
                cols["keys"].append(keybits[kk, o]); cols["grounded"].append(a["grounded"][ii, o].astype(bool))
                cols["fire"].append(a["fire"][ii, o].astype(bool)); cols["hp"].append(a["health"][ii, o].astype(np.int16))
                cols["bomb"].append(a["has_bomb"][ii, o].astype(bool)); cols["planted"].append(planted[kk])
                cols["scoped"].append(sc[kk, o])
                cols["losE"].append(los[kk, o][:, en_j].any(1) & alive[kk][:, en_j].any(1))
                cols["seesE"].append(seen[kk, o][:, en_j].any(1))
                cols["seenByE"].append(seen[kk][:, en_j, o].any(1))
                cols["teamSees"].append(mem["seen_by"][kk].any(2).any(1))
                cols["hurtAge"].append(hurt_age[kk, o].astype(np.float32)); cols["killAge"].append(kill_age[kk, o].astype(np.float32))
                cols["ed"].append(ed.astype(np.float32)); cols["ea"].append(ea.astype(np.float32))
                cols["es"].append(mem["source"][kk].astype(np.int8)); cols["edead"].append(mem["dead"][kk])
                cols["ex"].append(ep[..., 0].astype(np.float32)); cols["ey"].append(ep[..., 1].astype(np.float32))
                cols["tleft"].append(tleft[kk].astype(np.float32))
                cols["nmate"].append(alive[kk][:, own_j].sum(1).astype(np.int8))
                cols["nen"].append(alive[kk][:, en_j].sum(1).astype(np.int8))
        rinfo.append((rd.round_idx, rd.start_tick, rd.end_tick, rd.plant["tick"] - rd.start_tick if rd.plant else -1))
    if not cols["rnd"]:
        return {}
    out = {k: np.concatenate(v) for k, v in cols.items()}
    out["rinfo"] = np.array(rinfo, dtype=np.int64)
    out["split"] = np.array(split)
    return out


def load_match(mid: str, split: str, use_cache: bool = True) -> dict:
    CACHE.mkdir(parents=True, exist_ok=True)
    f = CACHE / f"{mid}.npz"
    if use_cache and f.exists():
        d = dict(np.load(f, allow_pickle=False))
        if int(d.get("version", -1)) == VERSION:
            return d
    t0 = time.time()
    d = extract_match(mid, split)
    if not d:
        return {}
    d["version"] = np.array(VERSION)
    np.savez_compressed(f, **d)
    print(f"  {mid} [{split}] {len(d['rnd'])} samples, {time.time() - t0:.1f} s", flush=True)
    return d


# ----------------------------------------------------------------------------- pooling and derived features

def pool(match_list, use_cache: bool = True) -> dict:
    """All samples of the given (match_id, split) pairs, sorted by life (match, round, player) and step, with the
    derived knowledge features of the gait model (see `gait_features`)."""
    parts = []
    for mi, (mid, split) in enumerate(match_list):
        d = load_match(mid, split, use_cache)
        if not d:
            continue
        d.pop("rinfo", None); d.pop("version", None)
        sp = str(d.pop("split"))
        d["mid"] = np.full(len(d["rnd"]), mi, np.int16)
        d["spl"] = np.full(len(d["rnd"]), ("train", "val", "test").index(sp), np.int8)
        parts.append(d)
    D = {k: np.concatenate([p[k] for p in parts]) for k in parts[0]}
    life = (D["mid"].astype(np.int64) * 1000 + D["rnd"]) * 16 + D["j"]
    order = np.lexsort((D["k"], life))
    D = {k: v[order] for k, v in D.items()}
    D["life"] = life[order]
    D["spd"] = np.hypot(D["vx"], D["vy"])
    D["brk"] = np.r_[True, (D["life"][1:] != D["life"][:-1]) | (np.diff(D["k"]) != 1)]
    D["team"] = (D["mid"].astype(np.int64) * 1000 + D["rnd"]) * 2 + D["side"]
    return D


def audible_distance(ed, ea, edead, v):
    """d_eff: the closest any living enemy could be, from the team memory: distance to his last known position
    (spawn centroid at t = 0 when nothing is known) minus v x the age of that information, floored at 0."""
    return np.min(np.where(edead, np.inf, np.maximum(0.0, ed - v * ea)), axis=1)


def team_step_features(D, de):
    """Per sample: team contact age (s since any teammate last saw an enemy, capped at 30) and how far the player
    is behind his team's front (his d_eff minus the smallest d_eff of a living teammate at that step)."""
    teams, tinv = np.unique(D["team"], return_inverse=True)
    G, Kmax = len(teams), int(D["k"].max()) + 1
    sees = np.zeros((G, Kmax), bool)
    np.logical_or.at(sees, (tinv, D["k"]), D["teamSees"])
    last = np.where(sees, np.arange(Kmax)[None, :], -10 ** 6)
    last = np.maximum.accumulate(last, axis=1)
    tca = np.minimum(30.0, (D["k"] - last[tinv, D["k"]]) / HZ)
    front = np.full((G, Kmax), np.inf)
    np.minimum.at(front, (tinv, D["k"]), de)
    with np.errstate(invalid="ignore"):
        behind = de - front[tinv, D["k"]]
    return tca.astype(np.float32), np.where(np.isfinite(behind), behind, 0).astype(np.float32)


def runs(flag, brk):
    """(start, length) of runs of True in `flag` that do not cross a life boundary."""
    st = flag & (brk | ~np.r_[False, flag[:-1]])
    starts = np.flatnonzero(st)
    seg = np.cumsum(st)
    seg = np.where(flag, seg, 0)
    lens = np.bincount(seg, minlength=len(starts) + 1)[1:]
    return starts, lens


def wish_cos(D):
    """cos of the angle between the key wish direction (forward/back/left/right relative to the view yaw) and the
    velocity; nan without keys or speed."""
    k = D["keys"].astype(np.int16)
    f = (k & 1).astype(float) - ((k >> 1) & 1)
    r = ((k >> 3) & 1).astype(float) - ((k >> 2) & 1)
    y = np.radians(D["yaw"].astype(float))
    wx = f * np.cos(y) + r * np.sin(y)
    wy = f * np.sin(y) - r * np.cos(y)
    wl = np.hypot(wx, wy)
    s = np.maximum(D["spd"], 1e-6)
    c = (wx * D["vx"] + wy * D["vy"]) / (np.maximum(wl, 1e-9) * s)
    return np.where((wl > 0) & (D["spd"] > 5), c, np.nan)


def life_shift(a, brk, lag, fill):
    """a[i + lag] within the same life (fill where the shift crosses a life boundary or the array end)."""
    n = len(a)
    life_id = np.cumsum(brk)
    out = np.full(n, fill, dtype=np.result_type(a, type(fill)))
    if lag > 0:
        ok = np.zeros(n, bool); ok[:n - lag] = life_id[lag:] == life_id[:n - lag]
        out[:n - lag][ok[:n - lag]] = a[lag:][ok[:n - lag]]
    elif lag < 0:
        L = -lag
        ok = np.zeros(n, bool); ok[L:] = life_id[L:] == life_id[:n - L]
        out[L:][ok[L:]] = a[:n - L][ok[L:]]
    else:
        out[:] = a
    return out


# ----------------------------------------------------------------------------- analyses

SPEED_BINS = [0, 0.05, 0.2, 0.4, 0.6, 0.8, 0.95, 10]      # fractions of the active weapon's max speed
V_APPROACH = (0, 50, 100, 150, 200, 250)                   # candidate enemy approach speeds (u/s) for d_eff
R_CAND = (750, 1000, 1100, 1250, 1500, 1750, 2000, 2500)   # candidate audible-threat radii (u)
DE_BINS = [0, 250, 500, 750, 1000, 1250, 1500, 2000, 2500, 3000, 1e9]
GAIT_FEATURES = ["bias", "d_eff_km", "d_eff_over_R_km", "team_contact_age_10s", "own_contact", "time_pressure", "sniper", "advantage_2"]
CONTACT_HURT_S = 3.0      # calm (hold, crouch, walk-curve definitions): no enemy seen now and no damage within this many s
# the walk model's feature windows, chosen by the train likelihood over this grid (fit_gait): own contact = an enemy
# seen now or damage within `hurt` s; time pressure = max(0, late - time left) / late; team contact age capped at `cap` s
GAIT_WINDOW_GRID = dict(hurt=(2.0, 3.0, 5.0), late=(20.0, 30.0, 45.0), cap=(5.0, 10.0, 20.0))


def r3(v):
    return None if v is None or not np.isfinite(v) else round(float(v), 3)


def mode_of(D):
    """0 still, 1 walk, 2 run, 3 crouch, -1 in between (10-30 u/s, not crouched)."""
    spd = D["spd"]
    m = np.full(len(spd), -1, np.int8)
    m[spd < STILL_SPEED] = 0
    mv = spd > MOVE_SPEED
    m[mv & D["duck"]] = 3
    m[mv & ~D["duck"] & D["walk"]] = 1
    m[mv & ~D["duck"] & ~D["walk"]] = 2
    return m


def mode_shares(D, mask):
    m = mode_of(D)[mask]
    n = max(1, len(m))
    return {k: r3((m == i).sum() / n) for i, k in enumerate(("still", "walk", "run", "crouch"))} | {"n": int(len(m))}


def speed_hist(D, mask):
    f = (D["spd"] / np.maximum(D["maxsp"], 1.0))[mask]
    h, _ = np.histogram(f, bins=SPEED_BINS)
    return [r3(v) for v in h / max(1, h.sum())]


def gait_X(D, m, v, R, win):
    """Features of the walk mechanism (GAIT_FEATURES) for samples m; win = (hurt, late, cap) windows in s. Mirrored by
    web/js/sim/gait.js."""
    hurt, late, cap = win
    de = np.clip(audible_distance(D["ed"][m], D["ea"][m], D["edead"][m], v), 0, 3000) / 1000.0
    own = (D["seesE"][m] | (D["hurtAge"][m] < hurt)).astype(float)
    return np.stack([np.ones(m.sum()), de, np.maximum(0.0, de - R / 1000.0),
                     np.minimum(D["tca"][m], cap) / 10.0, own,
                     np.maximum(0.0, late - D["tleft"][m]) / late,
                     (D["cat"][m] == CATS.index("sniper")).astype(float),
                     np.clip(D["nmate"][m].astype(int) - D["nen"][m], -2, 2) / 2.0], 1)


def logit_fit(X, y, iters=30, l2=1e-3):
    w = np.zeros(X.shape[1])
    for _ in range(iters):
        p = 1 / (1 + np.exp(-X @ w))
        g = X.T @ (y - p) - l2 * w
        H = (X * (p * (1 - p))[:, None]).T @ X + l2 * np.eye(len(w))
        step = np.linalg.solve(H, g)
        w += step
        if np.abs(step).max() < 1e-7:
            break
    return w


def loglik(X, y, w):
    p = np.clip(1 / (1 + np.exp(-X @ w)), 1e-6, 1 - 1e-6)
    return float(np.mean(y * np.log(p) + (1 - y) * np.log(1 - p)))


def fit_gait(D):
    """Walk mechanism. A moving player walks (shift: no footsteps) while his stealth drive s = w . x exceeds his
    habit threshold for the current leg; thresholds follow the logistic distribution, so P(walk | x) = sigmoid(s)
    and w is a logistic fit on TRAIN (moving, grounded, not crouched). The approach speed v of d_eff and the radius
    R of the audible-threat hinge are chosen by the train likelihood of the one-feature step model walk ~ [d_eff < R]."""
    mov = (D["spd"] > MOVE_SPEED) & D["grounded"] & ~D["duck"]
    tr, ev = mov & (D["spl"] == 0), mov & (D["spl"] > 0)
    y = D["walk"].astype(float)
    grid = []
    for v in V_APPROACH:
        de = audible_distance(D["ed"][tr], D["ea"][tr], D["edead"][tr], v)
        yy = y[tr]
        for R in R_CAND:
            near = de < R
            p1, p0 = yy[near].mean(), yy[~near].mean()
            ll = (np.log(np.where(near, np.where(yy > 0, p1, 1 - p1), np.where(yy > 0, p0, 1 - p0)))).mean()
            grid.append((float(ll), v, R, float(p1), float(p0), float(near.mean())))
    grid.sort(reverse=True)
    _, v, R, p1, p0, share = grid[0]
    # the feature windows: the combination of the grid with the best train likelihood of the full model
    wgrid = []
    for hurt in GAIT_WINDOW_GRID["hurt"]:
        for late in GAIT_WINDOW_GRID["late"]:
            for cap in GAIT_WINDOW_GRID["cap"]:
                X = gait_X(D, tr, v, R, (hurt, late, cap))
                wgrid.append((loglik(X, y[tr], logit_fit(X, y[tr])), hurt, late, cap))
    wgrid.sort(reverse=True)
    win = wgrid[0][1:]
    Xtr, Xev = gait_X(D, tr, v, R, win), gait_X(D, ev, v, R, win)
    w = logit_fit(Xtr, y[tr])
    w_de = logit_fit(Xtr[:, :3], y[tr])
    pc = y[tr].mean()
    const = float(np.mean(y[ev] * np.log(pc) + (1 - y[ev]) * np.log(1 - pc)))
    p = 1 / (1 + np.exp(-Xev @ w))
    q = np.quantile(p, np.linspace(0, 1, 11))
    calib = [[r3(p[(p >= q[i]) & (p <= q[i + 1])].mean()), r3(y[ev][(p >= q[i]) & (p <= q[i + 1])].mean())] for i in range(10)]
    # walk share by d_eff (moving, no own contact): the validation curve, per split group
    de_all = audible_distance(D["ed"], D["ea"], D["edead"], v)
    own = D["seesE"] | (D["hurtAge"] < CONTACT_HURT_S)
    curve = {}
    for name, sm in (("all", mov), ("train", tr), ("val_test", ev)):
        m = sm & ~own
        b = np.digitize(de_all[m], DE_BINS) - 1
        curve[name] = [r3(y[m][b == i].mean()) if (b == i).sum() >= 200 else None for i in range(len(DE_BINS) - 1)]
    habit = habit_persistence(D, tr, Xtr, w, y)
    return dict(
        v_approach=v, hear_radius=R, features=GAIT_FEATURES, weights=[round(float(a), 4) for a in w], habit=habit,
        contact_hurt_s=win[0], late_s=win[1], team_contact_cap_s=win[2],
        window_grid=dict(candidates=GAIT_WINDOW_GRID, n=len(wgrid), note="train log-likelihood per sample of the full model; [ll, hurt, late, cap]",
                         top=[[round(g[0], 5), *g[1:]] for g in wgrid[:5]], worst=[round(wgrid[-1][0], 5), *wgrid[-1][1:]]),
        step_model=dict(p_walk_inside=r3(p1), p_walk_outside=r3(p0), share_inside=r3(share),
                        grid_top=[[round(g[0], 4), g[1], g[2]] for g in grid[:5]]),
        fit=dict(n_train=int(tr.sum()), n_val_test=int(ev.sum()), loglik_val_test=dict(
            model=round(loglik(Xev, y[ev], w), 4), d_eff_only=round(loglik(Xev[:, :3], y[ev], w_de), 4), constant=round(const, 4)),
            calibration_val_test=calib),
        walk_share_by_d_eff=dict(bins=DE_BINS[:-1], **curve),
        walk_share_moving=r3(y[mov].mean()),
    )


def habit_persistence(D, tr, Xtr, w, y):
    """How long a walk / run choice persists beyond what the situation explains. The choice is walk while the stealth
    drive s = w . x exceeds a habit threshold h with a logistic marginal; h follows a stationary process in time (a
    Gaussian copula: u = Phi(z), z an Ornstein-Uhlenbeck process with time constant tau). Measured on consecutive TRAIN
    moving samples (1/16 s apart, same life): the walk key switches with probability 2 (p - Phi2(q, q; rho)) per step,
    q = Phi^-1(p), p the fitted P(walk | x); rho (hence tau = -dt / ln rho) is solved so that this matches the
    observed switch rate (p binned in 40 quantile bins)."""
    from scipy.stats import multivariate_normal, norm
    idx = np.flatnonzero(tr)
    nxt = idx + 1
    ok = (nxt < len(D["k"])) & np.isin(nxt, idx)
    i0, i1 = idx[ok], nxt[ok]
    ok = ~D["brk"][i1]
    i0, i1 = i0[ok], i1[ok]
    pos = np.searchsorted(idx, i0)
    p = 1 / (1 + np.exp(-Xtr[pos] @ w))
    sw = float(np.mean(y[i0] != y[i1]))
    edges = np.unique(np.quantile(p, np.linspace(0, 1, 41)))
    b = np.clip(np.digitize(p, edges) - 1, 0, len(edges) - 2)
    pm = np.array([p[b == k].mean() for k in range(len(edges) - 1)])
    wt = np.array([(b == k).mean() for k in range(len(edges) - 1)])
    q = norm.ppf(np.clip(pm, 1e-6, 1 - 1e-6))

    def expected(rho):
        cov = [[1, rho], [rho, 1]]
        return float(np.sum(wt * 2 * (pm - np.array([multivariate_normal.cdf([qq, qq], mean=[0, 0], cov=cov) for qq in q]))))
    lo, hi = 0.0, 0.9999
    for _ in range(30):
        mid = (lo + hi) / 2
        if expected(mid) > sw:
            lo = mid
        else:
            hi = mid
    rho = (lo + hi) / 2
    dt = 1.0 / HZ
    return dict(switch_per_step=r3(sw), steps=int(len(i0)), rho_step=round(rho, 5), tau_s=round(float(-dt / np.log(rho)), 3),
                step_s=dt, note="walk while Phi(z) < sigmoid(w . x), z an OU process with time constant tau_s")


def episode_stats(D, mask_fn):
    st, ln = runs(mask_fn, D["brk"])
    keep = ln >= 4
    return quantiles(ln[keep] / HZ, nd=2) | {"n": int(keep.sum())}


def crouch_hold(D):
    """Crouching at a hold: a still player (< 10 u/s) out of a fight (no enemy seen, not hurt in 3 s, not firing).
    Onset: time from the start of a still stretch (>= 1 s long) to the first crouched sample; the survival curve
    gives the per-hold onset draw of the bots."""
    still = D["spd"] < STILL_SPEED
    calm = still & ~D["seesE"] & (D["hurtAge"] >= CONTACT_HURT_S) & ~D["fire"]
    st, ln = runs(calm, D["brk"])
    keep = ln >= HZ
    onset = []
    for s, L_ in zip(st[keep], ln[keep]):
        d = D["duck"][s:s + L_]
        onset.append(np.argmax(d) / HZ if d.any() else np.inf)
    onset = np.array(onset)
    ts = [0, 0.25, 0.5, 1, 2, 3, 4, 6, 8, 12, 16, 24]
    surv = [[t, r3(np.mean(onset <= t))] for t in ts]
    # share of calm still time crouched, by the time already held
    idx = np.arange(len(calm))
    start = np.maximum.accumulate(np.where(calm & (D["brk"] | ~np.r_[False, calm[:-1]]), idx, 0))
    el = (idx - start) / HZ
    bins = [0, 0.5, 1, 2, 4, 8, 16, 1e9]
    b = np.digitize(el[calm], bins) - 1
    share = [r3(D["duck"][calm][b == i].mean()) for i in range(len(bins) - 1)]
    return dict(n_holds=int(keep.sum()), crouched_by=surv, share_by_held_s=dict(bins=bins[:-1], values=share),
                share_calm_still=r3(D["duck"][calm].mean()), share_still=r3(D["duck"][still].mean()),
                share_moving=r3(D["duck"][D["spd"] > MOVE_SPEED].mean()))


def stops(D, R, v):
    """Stops out of a fight: a still stretch (>= 0.25 s) reached from >= 0.6 x max speed within 0.75 s, no shot
    within 0.5 s. Counter-strafe = a key wish pointing against the velocity (cos < -0.5) during the deceleration.
    The top-level shares pool the 40 matches (descriptive, the validation targets); `fit` = the same on TRAIN (the
    shares the bots draw from, gait.js); `by_split` = train / val / test."""
    frac = D["spd"] / np.maximum(D["maxsp"], 1.0)
    st, ln = runs(D["spd"] < STILL_SPEED, D["brk"])
    cosw = wish_cos(D)
    de = audible_distance(D["ed"], D["ea"], D["edead"], v)
    cs, dur, near, spl = [], [], [], []
    for s in st[ln >= 4]:
        if D["brk"][s]:
            continue
        d = None
        for b in range(1, 13):
            i = s - b
            if i < 0 or D["brk"][i + 1]:
                break
            if frac[i] >= 0.6:
                d = i
                break
        if d is None or D["fire"][max(0, d - 8):s + 8].any():
            continue
        seg = cosw[d:s]
        cs.append(bool(np.isfinite(seg).any() and np.nanmin(seg) < -0.5)); dur.append((s - d) / HZ); near.append(de[s] < R)
        spl.append(int(D["spl"][s]))
    cs, dur, near, spl = map(np.array, (cs, dur, near, spl))

    def shares(m):
        return dict(n=int(m.sum()), counter_strafe_share=r3(cs[m].mean()), counter_strafe_share_near=r3(cs[m & near].mean()),
                    counter_strafe_share_far=r3(cs[m & ~near].mean()))
    allm = np.ones(len(cs), bool)
    return shares(allm) | dict(duration_s=quantiles(dur, nd=3), duration_s_counter=quantiles(dur[cs], nd=3),
                               duration_s_release=quantiles(dur[~cs], nd=3),
                               fit=shares(spl == 0) | {"split": "train"},
                               by_split={nm: shares(spl == k) for k, nm in enumerate(("train", "val", "test"))})


def accel_profiles(D):
    """Starts from standing still: speed / max speed at +0 .. +8 samples (16 Hz) after a movement key is pressed from
    standstill (< 5 u/s, no key before) and held for 0.5 s in one stance (run, walk, crouch): the acceleration the
    movement physics (movement.js, Source friction / accelerate) must reproduce. Medians."""
    brk, spd = D["brk"], D["spd"]
    press = (D["keys"].astype(np.int16) & 15) != 0
    ok = (life_shift(spd, brk, -1, 99.0) < 5) & ~life_shift(press.astype(np.int8), brk, -1, 1).astype(bool) & press & D["grounded"]
    for L_ in range(1, 9):
        ok &= life_shift(press.astype(np.int8), brk, L_, 0).astype(bool)
    frac = spd / np.maximum(D["maxsp"], 1.0)
    out = {}
    for nm, stance in (("run", ~D["duck"] & ~D["walk"]), ("walk", ~D["duck"] & D["walk"]), ("crouch", D["duck"])):
        m = ok.copy()
        for L_ in range(0, 9):
            m &= life_shift(stance.astype(np.int8), brk, L_, 0).astype(bool)
        i = np.flatnonzero(m)
        out[nm] = dict(n=int(len(i)), t_s=[round(L_ / HZ, 4) for L_ in range(9)],
                       speed_frac_p50=[r3(np.median(life_shift(frac, brk, L_, np.nan)[i])) for L_ in range(9)])
    return out


def post_kill(D):
    """Repositioning after a kill: killer moving < 60 u/s at the kill, enemies left; displacement 1-4 s later
    (alive), against the same quantity for calm near-still samples (no kill in 5 s, no enemy seen). The 3 s block
    pools the 40 matches (descriptive, the validation targets); its `fit` = the knots the bots draw from (gait.js
    afterKill), on TRAIN; `by_split` = train / val / test."""
    spd, brk, x, y = D["spd"], D["brk"], D["x"], D["y"]
    ka = D["killAge"]
    prev = life_shift(ka, brk, -1, 99.0)
    kill = (ka < 1.0 / HZ + 1e-3) & (prev > ka + 0.01)
    tr = D["spl"] == 0
    out = {}
    for lag_s in (1, 2, 3, 4):
        lag = lag_s * HZ
        disp = np.hypot(life_shift(x, brk, lag, np.nan) - x, life_shift(y, brk, lag, np.nan) - y)
        m = kill & (spd < 60) & (D["nen"] > 0) & np.isfinite(disp)
        base = (ka > 5) & (spd < 60) & (D["nen"] > 0) & np.isfinite(disp) & ~D["seesE"]
        out[f"{lag_s}s"] = dict(n=int(m.sum()), disp=quantiles(disp[m], nd=0), share_over_150=r3(np.mean(disp[m] > 150)),
                                baseline_disp_p50=r3(np.median(disp[base])), baseline_share_over_150=r3(np.mean(disp[base] > 150)))
        if lag_s == 3:
            # where to: the direction of the 3 s displacement relative to the killer's view at the kill (he is looking at
            # the victim: 0 = toward the victim, 180 = straight back), |angle| for moves > 40 u
            dx, dy = life_shift(x, brk, lag, np.nan) - x, life_shift(y, brk, lag, np.nan) - y
            yaw = np.radians(D["yaw"].astype(float))
            ang = np.degrees(np.abs(np.angle(np.exp(1j * (np.arctan2(dy, dx) - yaw)))))

            def dir_shares(g):
                gm = g & (disp > 40)
                return {"toward_lt60": r3(np.mean(ang[gm] < 60)), "side_60_120": r3(np.mean((ang[gm] >= 60) & (ang[gm] < 120))),
                        "back_ge120": r3(np.mean(ang[gm] >= 120))}

            def block(mm):
                """knots and shares of one population (all groups and by side / bomb state: an entry fragger pushes on, a
                holder takes another angle; the bots draw from their own group)"""
                grp = {}
                for side, si in (("T", 0), ("CT", 1)):
                    for ph, pm in (("pre", ~D["planted"]), ("post", D["planted"])):
                        g = mm & (D["side"] == si) & pm
                        grp[f"{side}_{ph}"] = dict(n=int(g.sum()), disp=quantiles(disp[g], nd=0), share_over_150=r3(np.mean(disp[g] > 150)),
                                                   dir_shares=dir_shares(g), disp_knots=knots(disp[g]), dir_knots=knots(ang[g & (disp > 40)]))
                return dict(n=int(mm.sum()), disp_knots=knots(disp[mm]), dir_knots=knots(ang[mm & (disp > 40)]), by_group=grp)
            mm = m & (disp > 40)
            pooled = block(m)
            out["3s"]["dir_abs_deg"] = quantiles(ang[mm], nd=0) | {"n": int(mm.sum())}
            out["3s"]["dir_knots"] = pooled["dir_knots"]
            out["3s"]["disp_knots"] = pooled["disp_knots"]
            out["3s"]["dir_shares"] = dir_shares(m)
            out["3s"]["by_group"] = pooled["by_group"]
            out["3s"]["fit"] = block(m & tr) | {"split": "train"}
            out["3s"]["by_split"] = {nm: dict(n=int((m & (D["spl"] == k)).sum()), disp_p50=r3(np.median(disp[m & (D["spl"] == k)])),
                                              share_over_150=r3(np.mean(disp[m & (D["spl"] == k)] > 150)), dir_shares=dir_shares(m & (D["spl"] == k)))
                                     for k, nm in enumerate(("train", "val", "test"))}
    return out


HOLD_WIN = 2 * HZ          # +-2 s
HOLD_LOCAL_U = 150.0       # holding an area: every position within +-2 s is within this of the current one
# quantile knots for the bots' draws: finer in the tail and without the maximum (a single outlier would add its
# interpolated segment to the mean); knot_mean() reports the mean the knots imply next to the data's mean
KNOT_QS = tuple(range(0, 96, 5)) + (96, 97, 98, 99, 99.5, 99.8, 99.9)


def knots(x):
    v = np.percentile(np.asarray(x, float), KNOT_QS)
    return [[q, r3(a)] for q, a in zip(KNOT_QS, v)]


def knot_mean(kn):
    """Mean of draws from the piecewise-linear inverse CDF of the knots (clamped at the last knot)."""
    q = np.array([a for a, _ in kn]) / 100
    v = np.array([b for _, b in kn], float)
    seg = np.sum((q[1:] - q[:-1]) * (v[1:] + v[:-1]) / 2)
    return r3(seg + (1 - q[-1]) * v[-1] + q[0] * v[0])


def hold_local(D):
    """True where the player holds an area: all his positions within +-2 s (16 Hz, every 4th sample, same life)
    lie within HOLD_LOCAL_U of the current one. Same rule as web/js/sim/movestats.js (holdLocal)."""
    x, y, brk = D["x"], D["y"], D["brk"]
    mx = np.zeros(len(x), np.float32)
    for lag in range(-HOLD_WIN, HOLD_WIN + 1, 4):
        if lag == 0:
            continue
        d = np.hypot(life_shift(x, brk, lag, np.nan) - x, life_shift(y, brk, lag, np.nan) - y)
        mx = np.maximum(mx, np.where(np.isfinite(d), d, 0.0))
    return mx < HOLD_LOCAL_U


def key_dir(D):
    """(forward, right) key axes in {-1, 0, 1} from the real inputs."""
    k = D["keys"].astype(np.int16)
    return (k & 1) - ((k >> 1) & 1), ((k >> 3) & 1) - ((k >> 2) & 1)


def hold_shuffle(D):
    """Re-positioning while holding an area ('shuffle'): calm (no enemy seen, not hurt in 3 s, not firing), grounded
    samples that are `hold_local`. Pros press movement keys in short taps with short gaps between them. Per weapon
    group (sniper / other), from the key inputs: share of the time a movement key is pressed, durations of presses and
    gaps (16 Hz episodes, quantile knots for the bots' draws), the key direction relative to the view (strafe only,
    diagonal, forward only, back only), the walk key during presses, the share of lateral presses that reverse the
    previous lateral press (gap < 2 s), and the distance from the 4 s mean position (the radius of the held area).
    Validation (speed based, same rule as the bot recorder): mode shares and still episodes in this time.
    The top level pools the 40 matches (descriptive, the validation targets); `fit` = the same block on TRAIN (what
    the bots draw from, gait.js); `by_split` = the main quantities on train / val / test."""
    calm = hold_local(D) & ~D["seesE"] & (D["hurtAge"] >= CONTACT_HURT_S) & ~D["fire"] & D["grounded"]
    f_, r_ = key_dir(D)
    press = (f_ != 0) | (r_ != 0)
    sn = D["cat"] == CATS.index("sniper")
    # distance from the 4 s mean position (all samples; the radius of the held area is its quantiles where holding)
    x, y, brk = D["x"], D["y"], D["brk"]
    sx, sy, n = np.zeros(len(x)), np.zeros(len(x)), np.zeros(len(x))
    for lag in range(-HOLD_WIN, HOLD_WIN + 1, 2):
        xs, ys = life_shift(x, brk, lag, np.nan), life_shift(y, brk, lag, np.nan)
        ok = np.isfinite(xs)
        sx += np.where(ok, xs, 0); sy += np.where(ok, ys, 0); n += ok
    dc = np.hypot(x - sx / n, y - sy / n)
    out = _hold_block(D, calm, np.ones(len(x), bool), f_, r_, press, sn, dc)
    out["fit"] = _hold_block(D, calm & (D["spl"] == 0), D["spl"] == 0, f_, r_, press, sn, dc) | {"split": "train"}
    out["by_split"] = {}
    for k, nm in enumerate(("train", "val", "test")):
        sp = D["spl"] == k
        b = _hold_block(D, calm & sp, sp, f_, r_, press, sn, dc)
        out["by_split"][nm] = dict(share_of_alive_time=b["share_of_alive_time"], press_share=b["all"]["press_share"],
                                   press_share_other=b["other"]["press_share"], press_mean_other=b["other"]["press_mean"],
                                   gap_mean_other=b["other"]["gap_mean"], lateral_reverse_share=b["all"]["lateral_reverse_share"],
                                   radius_p90=b["radius_u"]["p90"], duck_rate_per_s=b["duck"]["rate_per_s"], duck_share=b["duck"]["share"],
                                   duck_mean_s=b["duck"]["duck_s"]["mean"])
    out["by_split_press_share"] = {nm: v["press_share"] for nm, v in out["by_split"].items()}
    return out


def _hold_block(D, loc, base, f_, r_, press, sn, dc):
    """The hold measures of `hold_shuffle` on the holding samples `loc` (a subset of `base`, the population)."""
    brk = D["brk"]
    life_id = np.cumsum(brk)
    out = {}
    for name, g in (("sniper", sn), ("other", ~sn), ("all", np.ones(len(sn), bool))):
        sel = loc & g
        st_p, ln_p = runs(sel & press, brk)
        st_g, ln_g = runs(sel & ~press, brk)
        m = sel & press
        lat = np.array([np.sign(r_[a:a + n]).sum() for a, n in zip(st_p, ln_p)])
        prev_end = np.r_[-10 ** 9, st_p[:-1] + ln_p[:-1]]
        same = np.r_[False, life_id[st_p[1:]] == life_id[st_p[:-1]]] & (st_p - prev_end < 2 * HZ)
        prev_lat = np.r_[0, lat[:-1]]
        rv = same & (lat != 0) & (prev_lat != 0)
        out[name] = dict(
            n=int(sel.sum()), press_share=r3(press[sel].mean()),
            press_s=quantiles(ln_p / HZ, nd=3) | {"n": int(len(ln_p))}, gap_s=quantiles(ln_g / HZ, nd=3) | {"n": int(len(ln_g))},
            press_knots=knots(ln_p / HZ), press_mean=r3((ln_p / HZ).mean()), press_knot_mean=knot_mean(knots(ln_p / HZ)),
            gap_knots=knots(ln_g / HZ), gap_mean=r3((ln_g / HZ).mean()), gap_knot_mean=knot_mean(knots(ln_g / HZ)),
            dir_shares=dict(strafe=r3(np.mean((f_[m] == 0) & (r_[m] != 0))), diagonal=r3(np.mean((f_[m] != 0) & (r_[m] != 0))),
                            forward=r3(np.mean((f_[m] == 1) & (r_[m] == 0))), back=r3(np.mean((f_[m] == -1) & (r_[m] == 0)))),
            walk_share_press=r3(D["walk"][m].mean()), duck_share=r3(D["duck"][sel].mean()),
            lateral_reverse_share=r3(np.mean(np.sign(lat[rv]) != np.sign(prev_lat[rv]))), n_lateral_pairs=int(rv.sum()),
            modes=mode_shares(D, sel), still_s=quantiles(runs(sel & (D["spd"] < STILL_SPEED), brk)[1] / HZ, nd=3))
    out["radius_u"] = quantiles(dc[loc], nd=1)
    # ducking while holding: a standing holder starts to duck at a constant rate (duck episodes in the held area per
    # second of standing hold time; an episode the player brings into the hold counts too) and stays down for a
    # duration drawn from those episodes (cut by the end of the hold); the duck share follows as
    # rate x E[duration] / (1 + rate x E[duration])
    dk = loc & D["duck"]
    st_d, ln_d = runs(dk, brk)
    began = ~brk[st_d] & loc[np.maximum(st_d - 1, 0)]
    stand_s = (loc & ~D["duck"]).sum() / HZ
    rate = len(st_d) / max(stand_s, 1e-9)
    ed = float((ln_d / HZ).mean())
    out["duck"] = dict(rate_per_s=r3(rate), share_began_standing=r3(began.mean()), duck_s=quantiles(ln_d / HZ, nd=3) | {"n": int(len(ln_d)), "mean": r3(ed)},
                       duck_knots=knots(ln_d / HZ), duck_knot_mean=knot_mean(knots(ln_d / HZ)),
                       share=r3(D["duck"][loc].mean()), share_model=r3(rate * ed / (1 + rate * ed)),
                       share_still=r3(D["duck"][loc & (D["spd"] < STILL_SPEED)].mean()))
    out["share_of_alive_time"] = r3(loc.sum() / max(1, base.sum()))
    return out


LIB_MAX = 5000
PEEK_FEATURES = ["dist_known", "info_age", "sniper", "hp", "advantage", "side_T", "planted"]
PEEK_COLS = ["speed_frac", "walk", "crouch", "jump", "overshoot_u", "back", "dwell_s"]


PEEK_HOLD_MAX_S = 6.0       # window of the peek hold (longer holds are recorded as 6 s: right-censored)


def peek_hold(D, i, hold_r):
    """Time a peeker stays out (hold_s, s) for the exposures i: from his stop at the peek (the first sample from the
    exposure on with speed < 30 u/s while he still sees an enemy) to his next move (more than hold_r from where he
    stopped: the p90 radius of a holding pro around his 4 s mean position, hold.radius_u) or the loss of sight or the
    end of his life, whichever comes first; 0 if he lost sight before stopping; at most PEEK_HOLD_MAX_S (censored)."""
    n, W = len(D["spd"]), int(PEEK_HOLD_MAX_S * HZ)
    life, los, spd, x, y = D["life"], D["losE"], D["spd"], D["x"], D["y"]
    m = len(i)
    stop = np.full(m, -1)
    lost = np.zeros(m, bool)
    for k in range(W + 1):
        j = np.minimum(i + k, n - 1)
        ok = (i + k < n) & (life[j] == life[i])
        und = (stop < 0) & ~lost
        lost |= und & (~ok | ~los[j])
        st = und & ok & los[j] & (spd[j] < MOVE_SPEED)
        stop = np.where(st, k, stop)
    has = stop >= 0
    s0 = i + np.maximum(stop, 0)
    sx, sy = x[np.minimum(s0, n - 1)], y[np.minimum(s0, n - 1)]
    end = np.full(m, -1)
    for k in range(1, W + 1):
        j = np.minimum(s0 + k, n - 1)
        ok = (s0 + k < n) & (life[j] == life[i])
        und = has & (end < 0)
        e = und & (~ok | ~los[j] | (np.hypot(x[j] - sx, y[j] - sy) > hold_r))
        end = np.where(e, k, end)
    end = np.where(has & (end < 0), W, end)
    return np.where(has, end / HZ, 0.0)


def peeks(D, hold_r=None):
    """Exposures: a player gains line of sight (eye to any enemy body point, true positions, FOV ignored, smoke
    aware: the pro 'peek' label's LOS) after >= 0.5 s without, while moving (> 30 u/s at or 0.25 s before).
    Profile: speed / max speed, walk, crouch, jump (key or airborne +-0.25 s), overshoot = displacement along the
    approach direction 0.5 s later, back = LOS lost again within 0.75 s while moving back, dwell = time to that loss.
    Type (first match): jump, crouch, jiggle (back), wide (>= 0.7 x max and >= 40 u past), slow (< 0.6 x max), stop.
    hold_s (library column after `type`, and `hold_s` by type): peek_hold, how long he stayed out at the peek."""
    brk, n = D["brk"], len(D["spd"])
    los = D["losE"]
    prevno = np.ones(n, bool)
    for lag in range(1, 9):
        prevno &= ~life_shift(los.astype(np.int8), brk, -lag, 1).astype(bool)
    mvb = np.zeros(n, bool)
    for lag in range(0, 5):
        mvb |= life_shift(D["spd"], brk, -lag, 0.0) > MOVE_SPEED
    ev = np.flatnonzero(los & prevno & mvb)
    x, y = D["x"], D["y"]
    x4, y4 = life_shift(x, brk, -4, np.nan), life_shift(y, brk, -4, np.nan)
    dx, dy = x - x4, y - y4
    L_ = np.maximum(np.hypot(dx, dy), 1e-6)
    over = (life_shift(x, brk, 8, np.nan) - x) * dx / L_ + (life_shift(y, brk, 8, np.nan) - y) * dy / L_
    lost = np.full(n, 99, np.int16)
    for lag in range(1, 25):
        l_ = life_shift(los.astype(np.int8), brk, lag, 1).astype(bool)
        lost = np.where((lost == 99) & ~l_, lag, lost)
    jumpk = (((D["keys"] >> 4) & 1).astype(bool) | ~D["grounded"]).astype(np.int8)
    jmp = np.zeros(n, bool)
    for lag in range(-4, 5):
        jmp |= life_shift(jumpk, brk, lag, 0).astype(bool)
    i = ev
    f = (D["spd"] / np.maximum(D["maxsp"], 1.0))[i]
    o8 = over[i]
    back = (lost[i] <= 12) & (o8 < 0)
    jp, dk, wk = jmp[i], D["duck"][i], D["walk"][i]
    typ = np.where(jp, 0, np.where(dk, 1, np.where(back, 2, np.where((f >= 0.7) & (o8 > 40), 3, np.where(f < 0.6, 4, 5)))))
    names = ["jump", "crouch", "jiggle", "wide", "slow", "stop"]
    known = ~D["edead"][i] & (D["es"][i] > 0)
    dkn = np.where(known, D["ed"][i], np.inf)
    jn = np.argmin(dkn, axis=1)
    dist_known = np.min(dkn, axis=1)
    age = D["ea"][i][np.arange(len(i)), jn]
    ok = np.isfinite(dist_known) & np.isfinite(o8)
    feats = np.stack([dist_known, age, (D["cat"][i] == CATS.index("sniper")).astype(float), D["hp"][i].astype(float),
                      D["nmate"][i].astype(float) - D["nen"][i], (D["side"][i] == 0).astype(float), D["planted"][i].astype(float)], 1)
    prof = np.stack([f, wk, dk, jp, o8, back, np.where(back, lost[i] / HZ, 0.0)], 1)
    hold = peek_hold(D, i, hold_r) if hold_r is not None else None
    mix = {nm: r3(np.mean(typ == k)) for k, nm in enumerate(names)}
    by_type = {nm: dict(n=int((typ == k).sum()), speed_frac=quantiles(f[typ == k], nd=2), overshoot_u=quantiles(o8[typ == k], nd=0))
               for k, nm in enumerate(names)}
    sel = ok & (D["spl"][i] == 0)                # the library the bots copy from: TRAIN only (seeded subsample)
    cand = np.flatnonzero(sel)
    if len(cand) > LIB_MAX:
        keep = np.zeros(len(sel), bool)
        keep[np.random.default_rng(0).choice(cand, LIB_MAX, replace=False)] = True
        sel = keep
    lib = np.concatenate([feats[sel], prof[sel], typ[sel][:, None]] + ([hold[sel][:, None]] if hold is not None else []), 1)
    lib_rows = [[round(float(v), 2) for v in r] for r in lib]
    # what situation leads to each type: the mix by own weapon, HP, distance to the known enemy, numbers (pooled)
    groups = {"sniper": feats[:, 2] > 0, "rifle_or_other": feats[:, 2] == 0, "hp_le_50": feats[:, 3] <= 50, "hp_gt_50": feats[:, 3] > 50,
              "known_lt_600": dist_known < 600, "known_600_1200": (dist_known >= 600) & (dist_known < 1200), "known_ge_1200": dist_known >= 1200,
              "no_known_enemy": ~np.isfinite(dist_known), "outnumbered": feats[:, 4] < 0, "even": feats[:, 4] == 0, "advantage": feats[:, 4] > 0}
    by_situ = {g: {nm: r3(np.mean(typ[m] == k)) for k, nm in enumerate(names)} | {"n": int(m.sum())} for g, m in groups.items()}
    return dict(n=int(len(i)), type_mix=mix, by_type=by_type, type_mix_by_situation=by_situ, speed_frac=quantiles(f, nd=2), overshoot_u=quantiles(o8, nd=0),
                share_back=r3(back.mean()), share_walk=r3(wk.mean()), share_crouch=r3(dk.mean()), share_jump=r3(jp.mean()),
                type_mix_by_split={s: {nm: r3(np.mean(typ[D["spl"][i] == si] == k)) for k, nm in enumerate(names)}
                                   for si, s in enumerate(("train", "val", "test"))},
                library=dict(features=PEEK_FEATURES, profile=PEEK_COLS + ["type"] + (["hold_s"] if hold is not None else []), types=names, rows=lib_rows),
                **(dict(hold_s=dict(definition=peek_hold.__doc__.split(":", 1)[1].strip(), hold_r_u=hold_r, censored_at_s=PEEK_HOLD_MAX_S,
                                    by_type={nm: quantiles(hold[typ == k], nd=2) | {"n": int((typ == k).sum()), "share_censored": r3(np.mean(hold[typ == k] >= PEEK_HOLD_MAX_S - 1e-6))}
                                             for k, nm in enumerate(names)},
                                    by_type_split={s: {nm: quantiles(hold[(typ == k) & (D["spl"][i] == si)], nd=2) for k, nm in enumerate(names)}
                                                   for si, s in enumerate(("train", "val", "test"))},
                                    library_train=quantiles(hold[sel], nd=2)))
                   if hold is not None else {}))


def path_windows(D):
    """Moving windows exactly as web/js/sim/movestats.js pathWindows: 48 samples, >= 90% faster than 60 u/s, net
    >= 300 u, points every 2nd sample; returns [W, 25, 4] (x, y, z, d_eff) and the split of each window."""
    WL, out, spl = 48, [], []
    lid = np.cumsum(D["brk"])
    starts = np.flatnonzero(D["brk"])
    ends = np.r_[starts[1:], len(lid)]
    de = D["de"]
    for a, b in zip(starts, ends):
        s = a
        while s + WL <= b:
            fast = (D["spd"][s:s + WL] > 60).sum()
            dxy = math.hypot(D["x"][s + WL - 1] - D["x"][s], D["y"][s + WL - 1] - D["y"][s])
            if fast >= 0.9 * WL and dxy >= 300:
                ii = np.r_[np.arange(s, s + WL, 2), s + WL - 1]
                out.append(np.stack([D["x"][ii], D["y"][ii], D["z"][ii], np.minimum(de[ii], 1e9)], 1))
                spl.append(D["spl"][s])
                s += WL
            else:
                s += 8
    return np.array(out, np.float32), np.array(spl, np.int8)


def geometry(D, R, tmp: Path):
    W, spl = path_windows(D)
    tmp.mkdir(parents=True, exist_ok=True)
    fin, fout = tmp / "windows.f32", tmp / "geometry.json"
    W.astype("<f4").tofile(fin)
    subprocess.run(["node", str(ROOT / "tools" / "movement_geometry.mjs"), str(fin), str(fout)], check=True)
    g = json.loads(fout.read_text())
    ratio = np.array([np.nan if v is None else v for v in g["ratio"]], float)
    C = np.array(g["corners"], float).reshape(-1, 4)
    wi = C[:, 0].astype(int)
    de_c = W[wi, C[:, 3].astype(int), 3]
    danger = de_c < R
    clear = C[:, 1]
    turn = C[:, 2]
    tb = [15, 45, 90, 180]
    line = corner_line(C, np.array([np.nan if v is None else v for v in g["walked"]], float), spl, tb)
    out = dict(n_windows=int(len(W)), ratio=quantiles(ratio, nd=3) | {"mean": r3(np.nanmean(ratio)), "n": int(np.isfinite(ratio).sum())},
               ratio_by_split={s: quantiles(ratio[spl == k], nd=3) for k, s in enumerate(("train", "val", "test"))},
               corners=dict(n=int(len(C)), all=quantiles(clear, nd=1), danger=quantiles(clear[danger], nd=1) | {"n": int(danger.sum())},
                            safe=quantiles(clear[~danger], nd=1) | {"n": int((~danger).sum())},
                            by_turn={f"{tb[k]}-{tb[k + 1]}": quantiles(clear[(turn >= tb[k]) & (turn < tb[k + 1])], nd=1) for k in range(3)},
                            train_danger=quantiles(clear[danger & (spl[wi] == 0)], nd=1),
                            train_safe=quantiles(clear[~danger & (spl[wi] == 0)], nd=1),
                            quantile_knots=[[q, r3(np.percentile(clear[spl[wi] == 0], q))] for q in (0, 5, 10, 25, 50, 75, 90, 95, 100)],
                            quantile_knots_danger=[[q, r3(np.percentile(clear[danger & (spl[wi] == 0)], q))] for q in (0, 5, 10, 25, 50, 75, 90, 95, 100)],
                            quantile_knots_safe=[[q, r3(np.percentile(clear[~danger & (spl[wi] == 0)], q))] for q in (0, 5, 10, 25, 50, 75, 90, 95, 100)],
                            # the bots draw per corner from these (train, by the turn of the corner)
                            turn_edges=tb,
                            quantile_knots_by_turn=[[[q, r3(np.percentile(clear[(spl[wi] == 0) & (turn >= tb[k]) & (turn < tb[k + 1])], q))]
                                                     for q in (0, 5, 10, 25, 50, 75, 90, 95, 100)] for k in range(3)],
                            line=line))
    return out


LINE_BINS = [0, 25, 50, 100, 200, 400, 800]


def corner_line(C, walked, spl, tb):
    """A pro takes one line through a series of corners: the clearance quantiles (u, within the corner's turn bin, train)
    of consecutive corners of a window are correlated, more so the closer they are along the walk. Normal scores
    z = Phi^-1(u); per bin of the walked distance between the two corners' closest points (index gap x walked / 24),
    the Pearson correlation of z; fitted rho(ds) = s (a + (1 - a) exp(-ds / L)) (least squares over the bins, weighted
    by the pair counts): s < 1 is the part of each corner's clearance that is its own (a nugget), a the part shared by
    the whole line, L the distance over which the rest decorrelates. The bots draw z along their path with exactly
    this correlation (gait.js shapePath)."""
    from scipy.stats import norm
    wi = C[:, 0].astype(int)
    tr = spl[wi] == 0
    u = np.full(len(C), np.nan)
    for k in range(3):
        m = tr & (C[:, 2] >= tb[k]) & (C[:, 2] < tb[k + 1])
        r = np.argsort(np.argsort(C[m, 1], kind="stable"), kind="stable")
        u[m] = (r + 0.5) / max(1, m.sum())
    z = norm.ppf(u)
    same = (wi[1:] == wi[:-1]) & np.isfinite(z[1:]) & np.isfinite(z[:-1])
    ds = np.abs(C[1:, 3] - C[:-1, 3]) * walked[wi[1:]] / 24.0
    bins, rho, cnt, mid = [], [], [], []
    for lo, hi in zip(LINE_BINS[:-1], LINE_BINS[1:]):
        m = same & (ds >= lo) & (ds < hi)
        if m.sum() < 200:
            continue
        bins.append([lo, hi]); rho.append(float(np.corrcoef(z[:-1][m], z[1:][m])[0, 1])); cnt.append(int(m.sum()))
        mid.append(float(np.median(ds[m])))
    rho, cnt, mid = np.array(rho), np.array(cnt), np.array(mid)
    best = None
    for s_ in np.linspace(0.5, 1.0, 51):
        for a in np.linspace(0, 0.9, 46):
            for L_ in np.arange(10, 801, 10):
                e = float(np.sum(cnt * (s_ * (a + (1 - a) * np.exp(-mid / L_)) - rho) ** 2))
                if best is None or e < best[0]:
                    best = (e, s_, a, L_)
    _, s_, a, L_ = best
    return dict(s=r3(s_), a=r3(a), L_u=float(L_), bins=bins, ds_median=[round(float(v), 1) for v in mid], rho=[r3(v) for v in rho],
                n_pairs=cnt.tolist(), fit=[r3(s_ * (a + (1 - a) * np.exp(-v / L_))) for v in mid])


def first_contacts(match_list) -> dict:
    """First contact of each round = the first player_hurt between the two sides (live window). Per side and
    callout (last_place_name of that side's player in the hurt: attacker or victim): share of rounds and the
    median time since freeze end."""
    f = CACHE / "first_contact.json"
    key = "v2:" + ",".join(m for m, _ in match_list)   # v2: the valid rounds of common.valid_rounds (n_missing_live)
    if f.exists():
        c = json.loads(f.read_text())
        if c.get("key") == key:
            return c["rows"]
    rows = []
    for mid, split in match_list:
        rd = L.rounds(mid)
        ev = L.load_events(mid)
        h = ev[ev.event == "player_hurt"]
        pl_ = L.load_ticks(mid, columns=["last_place_name"]).select(["tick", "player_id", "last_place_name"]).to_pandas()
        place = {(int(t), int(p)): s for t, p, s in zip(pl_.tick, pl_.player_id, pl_.last_place_name)}
        for r in rd.itertuples():
            if r.n_missing_live > 0 or r.end_tick <= r.start_tick:   # common.valid_rounds
                continue
            hh = h[(h.round_idx == r.round_idx) & (h.tick >= r.start_tick) & (h.tick <= r.end_tick)].sort_values("tick")
            for e in hh.itertuples():
                a, v = _int(e.attacker_id), _int(e.player_id)
                if a not in r.teams or v not in r.teams or r.teams[a] == r.teams[v]:
                    continue
                t = (int(e.tick) - r.start_tick) / BC.TICK_RATE
                for pid in (a, v):
                    rows.append([split, r.teams[pid], place.get((int(e.tick), pid)) or "", round(t, 3), f"{mid}:{r.round_idx}"])
                break
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps({"key": key, "rows": rows}))
    return rows


def first_contact_table(rows) -> dict:
    out = {}
    nr = len({r[4] for r in rows})
    for side in ("T", "CT"):
        rs = [r for r in rows if r[1] == side]
        by = {}
        for r in rs:
            by.setdefault(r[2], []).append(r[3])
        out[side] = {pl_: dict(p50=r3(np.median(ts)), p25=r3(np.percentile(ts, 25)), p75=r3(np.percentile(ts, 75)),
                               n_rounds=len(ts), share=r3(len(ts) / max(1, nr)))
                     for pl_, ts in sorted(by.items()) if pl_}
    out["all"] = quantiles([r[3] for r in rows if r[1] == "T"], nd=2) | {"n_rounds": nr}
    return out


PHASES = [("0_20", 0, 20), ("20_45", 20, 45), ("45_75", 45, 75), ("75_plus", 75, 1e9)]


def validation_group(D, R, v, hold_r, match_list, group: str, tmp: Path) -> dict:
    """The validation targets that the scorecard compares (web/js/sim/movestats.js movementReference) on the samples of
    one reference group's rounds (common.full_buy_flags). The fits the bots draw from stay those of every round."""
    from . import common as SC
    keep = []
    for mi, (mid, _) in enumerate(match_list):
        keep += [mi * 1000 + ri for ri, fb in SC.full_buy_flags(mid).items() if SC.in_group(group, fb)]
    m = np.isin(D["mid"].astype(np.int64) * 1000 + D["rnd"], np.array(keep, np.int64))
    n = len(m)
    S = {k: (a[m] if isinstance(a, np.ndarray) and a.ndim and a.shape[0] == n else a) for k, a in D.items()}
    allm = np.ones(int(m.sum()), bool)
    mo = mode_of(S)
    mov = (S["spd"] > MOVE_SPEED) & S["grounded"] & ~S["duck"]
    y = S["walk"].astype(float)
    mm = mov & ~(S["seesE"] | (S["hurtAge"] < CONTACT_HURT_S))
    b = np.digitize(S["de"][mm], DE_BINS) - 1
    hs = hold_shuffle(S)
    pk = peeks(S, hold_r=hold_r)
    geo = geometry(S, R, tmp / group)
    names = {f"{mid}:{ri}" for mi, (mid, _) in enumerate(match_list) for ri, fb in SC.full_buy_flags(mid).items() if SC.in_group(group, fb)}
    fc = first_contact_table([r for r in first_contacts(match_list) if r[4] in names])
    return dict(
        rounds=int(len(np.unique(S["mid"].astype(np.int64) * 1000 + S["rnd"]))), samples=int(m.sum()),
        modes={"all": mode_shares(S, allm), "T": mode_shares(S, S["side"] == 0), "CT": mode_shares(S, S["side"] == 1)},
        speed_hist={"bins": SPEED_BINS[:-1], "all": speed_hist(S, allm)},
        gait=dict(walk_share_by_d_eff=dict(bins=DE_BINS[:-1], all=[r3(y[mm][b == i].mean()) if (b == i).sum() >= 200 else None for i in range(len(DE_BINS) - 1)]),
                  walk_share_moving=r3(y[mov].mean())),
        episodes=dict(walk_s=episode_stats(S, mo == 1), run_s=episode_stats(S, mo == 2), still_s=episode_stats(S, mo == 0), hold_s=episode_stats(S, S["spd"] < 20)),
        crouch_hold=crouch_hold(S), stops={k: x for k, x in stops(S, R, v).items() if k not in ("fit", "by_split")},
        post_kill={"3s": {k: x for k, x in post_kill(S)["3s"].items() if k != "fit"}},
        hold={k: hs[k] for k in ("share_of_alive_time", "all", "radius_u", "duck") if k in hs},
        peeks={k: pk[k] for k in ("n", "type_mix", "speed_frac", "overshoot_u") if k in pk},
        path=dict(ratio=geo["ratio"], corners={k: geo["corners"][k] for k in ("n", "all", "danger", "safe")}),
        first_contact=fc,
    )


def build(match_list, use_cache=True, tmp: Path | None = None) -> dict:
    t0 = time.time()
    D = pool(match_list, use_cache)
    print(f"pooled {len(D['k'])} samples from {len(match_list)} matches ({time.time() - t0:.0f} s)", flush=True)
    gait = fit_gait_with_team(D)
    v, R = gait["v_approach"], gait["hear_radius"]
    D["de"] = audible_distance(D["ed"], D["ea"], D["edead"], v)
    alive_all = np.ones(len(D["k"]), bool)
    modes = {"all": mode_shares(D, alive_all)}
    for s, name in ((0, "T"), (1, "CT")):
        modes[name] = mode_shares(D, D["side"] == s)
        for ph, lo, hi in PHASES:
            modes[f"{name}_{ph}"] = mode_shares(D, (D["side"] == s) & ~D["planted"] & (D["t"] >= lo) & (D["t"] < hi))
        modes[f"{name}_post"] = mode_shares(D, (D["side"] == s) & D["planted"])
    for si, sp in enumerate(("train", "val", "test")):
        modes[f"split_{sp}"] = mode_shares(D, D["spl"] == si)
    sh = {"bins": SPEED_BINS[:-1], "all": speed_hist(D, alive_all), "T": speed_hist(D, D["side"] == 0), "CT": speed_hist(D, D["side"] == 1)}
    m = mode_of(D)
    episodes = dict(walk_s=episode_stats(D, m == 1), run_s=episode_stats(D, m == 2), still_s=episode_stats(D, m == 0),
                    hold_s=episode_stats(D, D["spd"] < 20))
    print(f"modes, gait ({time.time() - t0:.0f} s)", flush=True)
    ch = crouch_hold(D)
    stp = stops(D, R, v)
    pk_ = post_kill(D)
    hs = hold_shuffle(D)
    acc = accel_profiles(D)
    print(f"crouch, stops, post-kill, hold shuffle ({time.time() - t0:.0f} s)", flush=True)
    pk = peeks(D, hold_r=hs["fit"]["radius_u"]["p90"])
    print(f"peeks {pk['n']} ({time.time() - t0:.0f} s)", flush=True)
    geo = geometry(D, R, tmp or (CACHE / "tmp"))
    print(f"geometry {geo['n_windows']} windows ({time.time() - t0:.0f} s)", flush=True)
    fc = first_contact_table(first_contacts(match_list))
    nrounds = len(np.unique(D["mid"].astype(np.int64) * 1000 + D["rnd"]))
    groups = {"full_buy": validation_group(D, R, v, hs["fit"]["radius_u"]["p90"], match_list, "full_buy", tmp or (CACHE / "tmp"))}
    print(f"full-buy validation group ({time.time() - t0:.0f} s)", flush=True)
    return dict(
        version=VERSION, source="cs2bot/stats/build_movement.py on the 40 annotated matches (train/val/test pooled unless a block says otherwise; what the bots draw from is fitted on train: gait, hold.fit, stops.fit, post_kill.3s.fit, path.corners knots and line, peeks.library)",
        rounds=nrounds, samples=int(len(D["k"])), sample_hz=HZ,
        definitions=dict(still_speed=STILL_SPEED, moving_speed=MOVE_SPEED, speed_bins=SPEED_BINS[:-1],
                         modes="still < 10 u/s; moving > 30 u/s: crouch (ducking), walk (walk key), run; 10-30 u/s uncounted"),
        modes=modes, speed_hist=sh, episodes=episodes, gait=gait, crouch_hold=ch, stops=stp, post_kill=pk_, hold=hs, accel=acc,
        peeks=pk, path=geo, first_contact=fc, groups=groups,
        notes=dict(
            groups="groups.full_buy: the validation targets (the blocks movestats.js movementReference reads) on the full-buy rounds only "
                   "(both teams at least 4 players with armor and a rifle or sniper 1 s after freeze end, common.full_buy_flags); every fit "
                   "the bots draw from is the one above (all rounds).",
            gait="d_eff = min over living enemies of max(0, distance to the team-memory position - v x info age); the team memory is "
                 "web/js/brain/knowledge.js TeamMemory (seen by any teammate, heard, spawn centroid at t = 0). P(walk) = sigmoid(w . x) "
                 "fitted on train moving samples; bots walk while Phi(z) < sigmoid(w . x), z an Ornstein-Uhlenbeck habit process (gait.habit).",
            hold="holding an area: positions within 150 u over +-2 s, calm, grounded; presses / gaps of the WASD keys (16 Hz episodes); "
                 "the bots draw press and gap durations and the key direction per press from these (gait.js).",
            crouch_hold="calm still stretches (no enemy seen, not hurt in 3 s, not firing) of >= 1 s; crouched_by = share of holds crouched by t s.",
            path="3 s moving windows; ratio = walked / nav shortest path; corner clearance = closest approach of the walked line to each funnel "
                 "corner (turn >= 15 deg) of the shortest path, same route only (ratio <= 1.6); danger = d_eff < hear_radius at the closest point.",
            peeks="exposure = LOS gained after >= 0.5 s without, while moving; library = train exposures with a known enemy (features, profile, type).",
            first_contact="first player_hurt between the sides per round; the place of each side's player in it.",
        ),
    )


def fit_gait_with_team(D):
    """fit_gait needs the team features, which depend on v: fit v / R with the step model first."""
    mov = (D["spd"] > MOVE_SPEED) & D["grounded"] & ~D["duck"] & (D["spl"] == 0)
    y = D["walk"].astype(float)[mov]
    best = None
    for v in V_APPROACH:
        de = audible_distance(D["ed"][mov], D["ea"][mov], D["edead"][mov], v)
        for R in R_CAND:
            near = de < R
            p1, p0 = y[near].mean(), y[~near].mean()
            ll = np.log(np.where(near, np.where(y > 0, p1, 1 - p1), np.where(y > 0, p0, 1 - p0))).mean()
            if best is None or ll > best[0]:
                best = (ll, v, R)
    de = audible_distance(D["ed"], D["ea"], D["edead"], best[1])
    D["tca"], D["behind"] = team_step_features(D, de)
    return fit_gait(D)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--limit", type=int, default=None, help="at most this many matches per split")
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--out", default=str(OUT_DIR / "movement.json"))
    args = ap.parse_args(argv)
    lm = L.list_matches()
    ml = []
    for sp in ("train", "val", "test"):
        ids = lm[lm.split == sp].match_id.tolist()
        ml += [(m, sp) for m in (ids[:args.limit] if args.limit else ids)]
    out = build(ml, use_cache=not args.no_cache)
    out.update(ATTRIBUTION)
    Path(args.out).write_text(json.dumps(out, separators=(",", ":")))
    print(f"wrote {args.out} ({Path(args.out).stat().st_size / 1e6:.2f} MB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
