"""Build web/data/stats/combat.json (see docs/STATS.md for the methods).

    python -m cs2bot.stats.build_combat [--extra] [--limit N] [--no-cache]

Per match the raw samples are extracted into $CS2_PROCESSED/ (default $CS2BOT_DATA/processed/)stats/combat/<match>.pkl and
then aggregated. Matches without visibility.parquet (the 'extra' ones) skip the visibility-based parts.
"""
from __future__ import annotations

import argparse
import json
import os
import pickle
import time

import numpy as np
import polars as pl

from cs2bot.attribution import ATTRIBUTION
from cs2bot.data import load as L
from . import common as C
from . import measure as Ms
from .common import CATS, GUN_CATS, WEAPONS, TPS, MS_PER_TICK

CONE_DEG = 10.0
EYE_Z, CHEST_Z = 64.0, 48.0
BINS = [0, 500, 1000, 1500, 2000, 3000]
MOVE_FRAC = 0.34
REACT_WINDOW = int(1.5 * TPS)
GAP_FRAMES = 16          # 0.5 s at 32 Hz
PREFIRE_TICKS = 16
AIM_DEG = 5.0
STEADY_TICKS = 48
DUEL_WINDOW = 4 * TPS
# The state the shot selection reads. The victim of a killing shot is already dead in the state of the shot's tick (and
# often no longer marked visible on that frame: in one checked match 47 of 121 victims were, 98 on the frame before), so
# the selection reads who is alive and visible on the tick before the shot (STATE_BEFORE_SHOT = True; build_aim.py reads
# the shot tick through the default of pick_targets for its own cache).
STATE_BEFORE_SHOT = True
# cache versions: v2 round ids on every sample (reference groups), begin-plant / begin-defuse events, the time to aim stops
# at a death; v3 the tick-before selection; v4 both; v5 the hit flags join a hurt to a shot by the weapon id the shot's
# hurts carry (measure.hurt_weapon_id: the M4A1-S, USP-S, MP5-SD and R8 hurts carry the M4A4, P2000, MP7 and Deagle ids)
CACHE_VERSION = 5
CACHE_DIR = "combat_v5"


def load_vis(match_id, M):
    """Dense visibility: F[tick] frame exists, K[tick,pov] camera known, V[tick,pov,enemy] enemy visible."""
    p = L._p(match_id, "visibility")
    if not os.path.exists(p):
        return None
    v = pl.read_parquet(p, columns=["round_idx", "pov_idx", "tick", "camera_known", "players"])
    v = v.filter(pl.col("round_idx").is_in(M.rounds.round_idx.to_list()) & (pl.col("tick") < M.T) & (pl.col("pov_idx") < 10))
    F = np.zeros(M.T, dtype=bool)
    K = np.zeros((M.T, 10), dtype=bool)
    t = v["tick"].to_numpy()
    F[t] = True
    K[t, v["pov_idx"].to_numpy()] = v["camera_known"].fill_null(False).to_numpy()
    en = (v.select(["pov_idx", "tick", "players"]).explode("players").drop_nulls("players")
          .select(["pov_idx", "tick", pl.col("players").struct.field("player_id").alias("e"),
                   pl.col("players").struct.field("relation").alias("rel"),
                   pl.col("players").struct.field("visible").alias("vis")])
          .filter((pl.col("rel") == "enemy") & pl.col("vis") & (pl.col("e") >= 0) & (pl.col("e") < 10)))
    V = np.zeros((M.T, 10, 10), dtype=bool)
    V[en["tick"].to_numpy(), en["pov_idx"].to_numpy(), en["e"].to_numpy()] = True
    return F, K, V


def active_max_speed(wid, scoped):
    wid = np.clip(wid.astype(np.int64), 0, 1023)
    return np.where(scoped, WEAPONS.max_speed_alt[wid], WEAPONS.max_speed[wid])


def vis_frame(F, tick):
    """The visibility frame (32 Hz, every other tick) of a tick: the tick itself or the one before; -1 if neither."""
    return np.where(F[tick], tick, np.where(F[np.maximum(tick - 1, 0)], tick - 1, -1))


def pick_targets(M, V, F, att, tick, state_before=False):
    """For each shot: visible+alive enemy closest to the crosshair (3-D angle). Returns (has_target, dist, enemy, ang).

    state_before=False: alive and visible in the state of the shot's tick (build_aim.py's cache v2 selection of its
    'tgt' / 'tdist' fields). state_before=True: alive and visible on the tick before the shot, so the victim of a killing
    shot, dead in the state of the shot tick, is still the target (combat.json, STATE_BEFORE_SHOT). Positions and the
    view are those of the shot tick in both cases."""
    a = M.a
    ts = np.maximum(tick - 1, 0) if state_before else tick
    ft = vis_frame(F, ts)
    vis = np.zeros((len(tick), 10), dtype=bool)
    okf = ft >= 0
    vis[okf] = V[ft[okf], att[okf], :]
    side = M.team[tick, att][:, None]
    enemy = (M.team[tick] != side) & (M.team[tick] >= 0) & a["player_alive"][ts] & vis
    ax, ay, az = a["pos_x"][tick, att], a["pos_y"][tick, att], a["pos_z"][tick, att]
    dx = a["pos_x"][tick] - ax[:, None]
    dy = a["pos_y"][tick] - ay[:, None]
    dz = (a["pos_z"][tick] + CHEST_Z) - (az[:, None] + EYE_Z)
    ang = Ms.view_angle(a["yaw"][tick, att][:, None], a["pitch"][tick, att][:, None], dx, dy, dz)
    ang = np.where(enemy, ang, np.inf)
    best = ang.argmin(1)
    bang = ang[np.arange(len(tick)), best]
    dist = np.sqrt(dx ** 2 + dy ** 2 + (a["pos_z"][tick] - az[:, None]) ** 2)[np.arange(len(tick)), best]
    return bang <= CONE_DEG, dist, best, bang


def extract_shots(M, V, F):
    a = M.a
    fe = M.ev("weapon_fire")
    fe = fe[fe.player_id.notna() & (fe.player_id < 10)].copy()
    tick = fe.tick.to_numpy().astype(np.int64)
    att = fe.player_id.to_numpy().astype(np.int64)
    wid = fe.weapon_id.fillna(0).to_numpy().astype(np.int64)
    # the shooter alive in the state the selection reads (a shooter killed later in the same tick still fired)
    keep = WEAPONS.is_gun[np.clip(wid, 0, 1023)] & a["player_alive"][np.maximum(tick - 1, 0) if STATE_BEFORE_SHOT else tick, att] & (tick >= 2)
    tick, att, wid = tick[keep], att[keep], wid[keep]
    o = np.lexsort((tick, att))
    tick, att, wid = tick[o], att[o], wid[o]
    cat = WEAPONS.cats_of(wid)
    spd = np.hypot(a["vel_x"][tick, att], a["vel_y"][tick, att])
    scoped = a["is_scoped"][tick, att]
    msp = active_max_speed(wid, scoped)
    # hits
    hu = M.ev("player_hurt")
    hu = hu[hu.attacker_id.notna() & (hu.attacker_id < 10)]
    hs = M.side_of(hu.player_id.astype(int), hu.tick)
    ha = M.side_of(hu.attacker_id.astype(int), hu.tick)
    hu = hu[(hs >= 0) & (ha >= 0) & (hs != ha)]
    hit = Ms.hit_flags(att, tick, hu.attacker_id.astype(int).to_numpy(), hu.tick.to_numpy(), 4,
                       wid, hu.weapon_id.fillna(0).astype(int).to_numpy())
    # offset diagnostic
    cyc = WEAPONS.cycle[np.clip(wid, 0, 1023)] * TPS
    rid, rlen = Ms.shot_runs(att, tick, wid, cyc, 1.5)
    ri = M.rnd[tick]
    rnd = np.where(ri >= 0, M.rounds.round_idx.to_numpy()[np.maximum(ri, 0)], -1) if len(tick) else np.zeros(0, np.int64)
    out = dict(tick=tick, att=att, wid=wid, cat=cat, speed=spd, msp=msp, hit=hit, rid=rid, rlen=rlen, rnd=rnd)
    if V is not None:
        ht, dist, en, ang = pick_targets(M, V, F, att, tick, state_before=STATE_BEFORE_SHOT)
        out.update(has_target=ht, dist=dist, target=en, ang=ang)
        # which hits fall outside the population (no visible target in cone)
    return out


def extract_reactions(M, V, F, K, shots):
    a = M.a
    out = {k: [] for k in ("react_ms", "prefired", "tta_ms", "aimed0", "dist", "cat", "fired", "rnd")}
    fire_by = {}
    for p in range(10):
        s = shots["tick"][shots["att"] == p]
        fire_by[p] = np.sort(s)
    for _, r in M.rounds.iterrows():
        s0, e0 = int(r.start_tick), int(r.end_tick)
        fr = np.flatnonzero(F[s0:e0 + 1]) + s0
        if len(fr) < 40:
            continue
        for p in range(10):
            sd = M.team[s0, p]
            if sd < 0:
                continue
            known = K[fr, p]
            alive_p = a["player_alive"][fr, p]
            for e in range(10):
                if M.team[s0, e] == sd or M.team[s0, e] < 0:
                    continue
                vis = V[fr, p, e]
                if not vis.any():
                    continue
                for i in Ms.appearances(vis, known, GAP_FRAMES):
                    t = int(fr[i])
                    if not (alive_p[i] and a["player_alive"][t, e]):
                        continue
                    ft = fire_by[p]
                    prefired = Ms.any_in(ft, t - PREFIRE_TICKS, t)
                    f = Ms.first_after(ft, t, REACT_WINDOW)
                    react = np.nan
                    if f is not None:
                        # the enemy visible at the shot: in the frame of the tick before it (STATE_BEFORE_SHOT; a first
                        # shot that kills often has its victim no longer marked visible on the frame of the kill)
                        fv = int(vis_frame(F, np.array([f - 1 if STATE_BEFORE_SHOT else f]))[0])
                        if fv >= 0 and V[fv, p, e]:
                            react = (f - t) * MS_PER_TICK
                    ks = np.arange(t, min(t + REACT_WINDOW, e0) + 1)
                    # the scan ends when either player dies (the bots' recorder stops there too, recorder.js)
                    dead = np.flatnonzero(~(a["player_alive"][ks, p] & a["player_alive"][ks, e]))
                    if len(dead):
                        ks = ks[:dead[0]]
                    err = Ms.yaw_error(a["yaw"][ks, p], a["pos_x"][ks, p], a["pos_y"][ks, p], a["pos_x"][ks, e], a["pos_y"][ks, e])
                    k, aimed0 = Ms.time_to_aim(err, AIM_DEG)
                    out["react_ms"].append(react)
                    out["prefired"].append(prefired)
                    out["tta_ms"].append(np.nan if k is None else k * MS_PER_TICK)
                    out["aimed0"].append(aimed0)
                    out["dist"].append(float(np.hypot(a["pos_x"][t, e] - a["pos_x"][t, p], a["pos_y"][t, e] - a["pos_y"][t, p])))
                    out["cat"].append(int(WEAPONS.cats_of(a["active_weapon_id"][t, p])))
                    out["fired"].append(f is not None)
                    out["rnd"].append(int(r.round_idx))
    dt = {"prefired": bool, "aimed0": bool, "fired": bool}
    return {k: np.array(v, dtype=dt.get(k, float)) for k, v in out.items()}


def extract_kills(M):
    de = M.ev("player_death")
    de = de[de.attacker_id.notna() & (de.attacker_id < 10) & (de.player_id < 10)]
    s_v = M.side_of(de.player_id.astype(int), de.tick)
    s_a = M.side_of(de.attacker_id.astype(int), de.tick)
    de = de[(s_v >= 0) & (s_a >= 0) & (s_v != s_a)]
    cat = WEAPONS.cats_of(de.weapon_id.fillna(0).astype(int).to_numpy())
    hu = M.ev("player_hurt")
    hu = hu[hu.attacker_id.notna() & (hu.attacker_id < 10)]
    s_v = M.side_of(hu.player_id.astype(int), hu.tick)
    s_a = M.side_of(hu.attacker_id.astype(int), hu.tick)
    hu = hu[(s_v >= 0) & (s_a >= 0) & (s_v != s_a)]
    hcat = WEAPONS.cats_of(hu.weapon_id.fillna(0).astype(int).to_numpy())
    return dict(kill_cat=cat, kill_hs=de.headshot.fillna(False).to_numpy().astype(bool), kill_rnd=de.round_idx.to_numpy().astype(np.int64),
                hurt_cat=hcat, hurt_head=(hu.hitgroup == "head").to_numpy(), hurt_rnd=hu.round_idx.to_numpy().astype(np.int64))


def extract_speeds(M):
    """Steady-state horizontal speeds by movement mode and weapon."""
    a = M.a
    res = {"run": [], "walk": [], "crouch": []}
    wl = {"run": [], "walk": [], "crouch": []}
    nblocked = {"run": 0, "walk": 0, "crouch": 0}
    for _, r in M.rounds.iterrows():
        s0, e0 = int(r.start_tick), int(r.end_tick) + 1
        sl = slice(s0, e0)
        for p in range(10):
            if M.team[s0, p] < 0:
                continue
            f, b, l, rt = (a[k][sl, p] for k in ("forward", "back", "left", "right"))
            walk, duck = a["walk"][sl, p], a["duck"][sl, p]
            move = (f ^ b) | (l ^ rt)
            code = f.astype(np.int16) + 2 * b + 4 * l + 8 * rt + 16 * walk + 32 * duck + 64 * a["is_scoped"][sl, p]
            st = Ms.steady_mask(code, STEADY_TICKS)
            base = st & move & a["player_alive"][sl, p] & a["grounded"][sl, p] & (np.abs(a["vel_z"][sl, p]) < 1) \
                & ~a["is_scoped"][sl, p] & (a["health"][sl, p] > 0)
            da = a["duck_amount"][sl, p]
            spd = np.hypot(a["vel_x"][sl, p], a["vel_y"][sl, p])
            wid = a["active_weapon_id"][sl, p]
            blocked = spd < 5.0  # key held but not moving (against a wall / spawn); counted separately
            for mode, m in (("run", base & ~walk & ~duck & (da < 0.05)), ("walk", base & walk & ~duck & (da < 0.05)),
                            ("crouch", base & duck & (da > 0.95) & ~walk)):
                nblocked[mode] += int((m & blocked).sum())
                m = m & ~blocked
                res[mode].append(spd[m].astype(np.float32))
                wl[mode].append(wid[m])
    out = {}
    for mode in res:
        out[mode] = (np.concatenate(res[mode]) if res[mode] else np.zeros(0, np.float32),
                     np.concatenate(wl[mode]) if wl[mode] else np.zeros(0, np.int16), nblocked[mode])
    return out


def extract_bomb(M):
    """Plant and defuse durations. Where the match logs bomb_beginplant / bomb_begindefuse (6 of the 40 matches), the
    duration is begin -> completion of the same player in the same round (exact); everywhere the last uninterrupted
    button hold counted back from the completion is also computed (the fallback, and its check against the events).
    The counting rule of each hold is the one that matches the begin events: the plant's fire run includes the
    bomb_planted tick (the fire press starts one tick after bomb_beginplant), the defuse's use run ends the tick before
    bomb_defused."""
    a = M.a
    ev = M.events
    spd = np.hypot(a["vel_x"], a["vel_y"])
    still = (spd < 30)
    begin_p = ev[ev.event == "bomb_beginplant"]
    begin_d = ev[ev.event == "bomb_begindefuse"]
    plant, defuse, expl = [], [], []

    def from_event(b, ri, p, t):
        b = b[(b.round_idx == ri) & (b.player_id == p) & (b.tick <= t)]
        return (t - int(b.tick.max())) / TPS if len(b) else None

    for _, e in ev[ev.event == "bomb_planted"].iterrows():
        p, t, ri = int(e.player_id), int(e.tick), int(e.round_idx)
        # CS2 plants by holding the fire button with the C4 out (the `use` key is not involved)
        f = a["fire"][:, p] & still[:, p]
        n = Ms.run_back(f, t) or Ms.run_back(f, t - 1)
        plant.append((n / TPS, ri, from_event(begin_p, ri, p, t)))
    for _, e in ev[ev.event == "bomb_defused"].iterrows():
        p, t, ri = int(e.player_id), int(e.tick), int(e.round_idx)
        n = Ms.run_back(a["use"][:, p] & still[:, p], t - 1)
        kit = bool(a["has_defuser"][max(t - 1, 0), p])
        defuse.append((n / TPS, kit, ri, from_event(begin_d, ri, p, t)))
    for _, r in M.rounds.iterrows():
        if r.plant_tick == r.plant_tick and r.bomb_end == "exploded" and r.bomb_end_tick:
            expl.append((r.bomb_end_tick - r.plant_tick) / TPS)
    return dict(plant=plant, defuse=defuse, explode=expl, has_begin_events=bool(len(begin_p) or len(begin_d)))


def extract_times(M):
    """First arrival time (s since freeze end) per side/place per round: {(side, place): [(round_idx, t), ...]}."""
    a = M.a
    out = {}
    names = M.place_names
    for _, r in M.rounds.iterrows():
        s0, e0 = int(r.start_tick), int(r.end_tick) + 1
        pl_ = a["place"][s0:e0]
        alive = a["player_alive"][s0:e0]
        for si, s in enumerate(("T", "CT")):
            sel = alive & (M.team[s0:e0] == si)
            codes = np.unique(pl_[sel])
            for c in codes:
                if c < 0 or names[c] == "":
                    continue
                any_ = ((pl_ == c) & sel).any(1)
                out.setdefault((s, names[c]), []).append((int(r.round_idx), float(np.argmax(any_)) / TPS))
    return out


def extract_duels(M):
    a = M.a
    hu = M.ev("player_hurt")
    hu = hu[hu.attacker_id.notna() & (hu.attacker_id < 10) & (hu.player_id < 10)]
    hu = hu[WEAPONS.cats_of(hu.weapon_id.fillna(0).astype(int).to_numpy()) < CATS.index("grenade")]  # guns + knife
    sv = M.side_of(hu.player_id.astype(int), hu.tick)
    sa = M.side_of(hu.attacker_id.astype(int), hu.tick)
    hu = hu[(sv >= 0) & (sa >= 0) & (sv != sa)].sort_values("tick")
    de = M.ev("player_death")
    de = de[de.player_id < 10]
    seen = set()
    rows = []
    for _, h in hu.iterrows():
        x, y = int(h.attacker_id), int(h.player_id)
        key = (int(h.round_idx), min(x, y), max(x, y))
        if key in seen:
            continue
        seen.add(key)
        t = int(h.tick)
        d = de[(de.round_idx == h.round_idx) & (de.tick >= t) & (de.tick <= t + DUEL_WINDOW) & de.player_id.isin([x, y])]
        if not len(d):
            continue
        d = d.iloc[0]
        if d.attacker_id != d.attacker_id or int(d.attacker_id) not in (x, y) or int(d.attacker_id) == int(d.player_id):
            continue
        winner = int(d.attacker_id)
        for me, opp in ((x, y), (y, x)):
            tt = t - 1
            wid_me, wid_op = int(a["active_weapon_id"][tt, me]), int(a["active_weapon_id"][tt, opp])
            sp_me, sp_op = np.hypot(a["vel_x"][tt, me], a["vel_y"][tt, me]), np.hypot(a["vel_x"][tt, opp], a["vel_y"][tt, opp])
            rows.append((int(a["health"][tt, me]), int(a["health"][tt, opp]),
                         int(WEAPONS.cats_of(wid_me)), int(WEAPONS.cats_of(wid_op)),
                         bool(sp_me > MOVE_FRAC * active_max_speed(np.array(wid_me), a["is_scoped"][tt, me])),
                         bool(sp_op > MOVE_FRAC * active_max_speed(np.array(wid_op), a["is_scoped"][tt, opp])),
                         me == x, me == winner, t, int(h.round_idx)))
    return np.array(rows, dtype=float).reshape(-1, 10)


def extract(match_id, split):
    M = C.Match(match_id, split)
    vis = load_vis(match_id, M)
    F, K, V = vis if vis else (None, None, None)
    shots = extract_shots(M, V, F)
    d = dict(match_id=match_id, split=split, n_rounds=len(M.rounds), has_vis=vis is not None, shots=shots, version=CACHE_VERSION,
             round_ids=[int(r) for r in M.rounds.round_idx], full_buy=C.full_buy_flags(match_id, M.rounds))
    if vis:
        d["react"] = extract_reactions(M, V, F, K, shots)
    d.update(extract_kills(M))
    d["speeds"] = extract_speeds(M)
    d["bomb"] = extract_bomb(M)
    d["times"] = extract_times(M)
    d["duels"] = extract_duels(M)
    # button runs vs event runs (diagnostic for the burst method choice), first 2000 button runs
    d["button_cmp"] = button_vs_events(M, shots)
    return d


def button_vs_events(M, shots):
    a = M.a
    res = []
    for _, r in M.rounds.iterrows():
        s0, e0 = int(r.start_tick), int(r.end_tick) + 1
        for p in range(10):
            fb = a["fire"][s0:e0, p] & a["player_alive"][s0:e0, p]
            st, en = C.find_runs(fb)
            for x, y in zip(st, en):
                t0, t1 = s0 + int(x), s0 + int(y)
                w = int(a["active_weapon_id"][t0, p])
                if not WEAPONS.is_gun[w]:
                    continue
                m = (shots["att"] == p) & (shots["tick"] >= t0) & (shots["tick"] < t1 + 2)
                res.append((int(WEAPONS.cats_of(w)), t1 - t0, int(m.sum()), float(WEAPONS.cycle[w] * TPS)))
    return np.array(res, dtype=float).reshape(-1, 4)


# ----------------------------------------------------------------------------------------------
# aggregation
# ----------------------------------------------------------------------------------------------
MIN_N = 20


def _q(x, nd=1):
    return C.quantiles(x, nd=nd)


def _cat(c):
    return CATS[int(c)]


def _bullet_index(rid):
    """Position of each shot in its trigger pull (1 = first bullet); shots are sorted by attacker and tick, so the
    shots of a pull are consecutive."""
    rid = np.asarray(rid)
    idx = np.ones(len(rid), dtype=np.int64)
    if len(rid) > 1:
        same = rid[1:] == rid[:-1]
        # run lengths of consecutive equal ids -> 1, 2, 3, ... within each run
        start = np.flatnonzero(np.concatenate([[True], ~same]))
        idx = np.arange(len(rid)) - np.repeat(start, np.diff(np.concatenate([start, [len(rid)]]))) + 1
    return idx


def aggregate(ds):
    rng = np.random.default_rng(0)
    out = {"version": 1}
    cat_of = lambda arr: np.array([CATS[int(c)] for c in arr])
    splits = sorted({d["split"] for d in ds})
    counts = {s: {"matches": 0, "rounds": 0, "shots": 0, "shots_with_target": 0, "hits_with_target": 0,
                  "appearances": 0, "reactions": 0} for s in splits}
    cat_all = lambda key: np.concatenate([d["shots"][key] for d in ds])
    S = {k: np.concatenate([d["shots"][k] for d in ds]) for k in ("tick", "wid", "cat", "speed", "msp", "hit", "rid")}
    vis_ds = [d for d in ds if d["has_vis"]]
    # ---- reaction
    R = {k: np.concatenate([d["react"][k] for d in vis_ds]) for k in vis_ds[0]["react"]} if vis_ds else None
    if R is not None:
        for k in ("prefired", "aimed0", "fired"):
            R[k] = R[k].astype(bool)
    if R is not None:
        react_ok = (~R["prefired"]) & np.isfinite(R["react_ms"])
        samples = R["react_ms"][react_ok]
        ds_samples = np.sort(rng.choice(samples, size=min(500, len(samples)), replace=False)) if len(samples) else samples
        by_split = {}
        for sp in splits:
            m = np.concatenate([np.full(len(d["react"]["react_ms"]), d["split"] == sp) for d in vis_ds])
            by_split[sp] = {"n": int((react_ok & m).sum()), **_q(R["react_ms"][react_ok & m])}
        notprefired = ~R["prefired"]
        aimed = R["aimed0"]
        tta = R["tta_ms"]
        out["reaction_ms"] = {
            "quantiles": {k: float(v) for k, v in _q(samples).items()},
            "n": int(len(samples)), "mean": round(float(samples.mean()), 1),
            "n_appearances": int(len(R["react_ms"])),
            "share_prefired": round(float(R["prefired"].mean()), 3),
            "share_fired_within_1_5s_given_not_prefired": round(float(react_ok.sum() / max(notprefired.sum(), 1)), 3),
            "by_split": by_split,
            "by_distance": {f"{lo}-{hi}": {"n": int((react_ok & (R["dist"] >= lo) & (R["dist"] < hi)).sum()),
                                           **_q(R["react_ms"][react_ok & (R["dist"] >= lo) & (R["dist"] < hi)])}
                            for lo, hi in zip(BINS[:-1], BINS[1:])},
            "samples": [round(float(x), 1) for x in ds_samples]}
        m_t = notprefired
        needs = m_t & ~aimed
        out["time_to_aim_ms"] = {
            "definition": "ticks from appearance until |yaw error| to the enemy < 5 deg, within 1.5 s",
            "n": int(m_t.sum()), "share_already_aimed_at_appearance": round(float(aimed[m_t].mean()), 3),
            "share_not_aimed_within_1_5s": round(float((needs & ~np.isfinite(tta)).sum() / max(m_t.sum(), 1)), 3),
            "quantiles_when_not_already_aimed": _q(tta[needs & np.isfinite(tta)]),
            "n_flicks": int((needs & np.isfinite(tta)).sum())}
        # reaction conditional on being already on target vs flicked
        out["reaction_ms"]["quantiles_given_aimed_at_appearance"] = _q(R["react_ms"][react_ok & aimed])
        out["reaction_ms"]["quantiles_given_flick_needed"] = _q(R["react_ms"][react_ok & ~aimed])
    # ---- hit probability
    ht = np.concatenate([d["shots"]["has_target"] for d in vis_ds]) if vis_ds else np.zeros(0, bool)
    dist = np.concatenate([d["shots"]["dist"] for d in vis_ds]) if vis_ds else np.zeros(0)
    SV = {k: np.concatenate([d["shots"][k] for d in vis_ds]) for k in ("cat", "speed", "msp", "hit", "rid", "wid")} if vis_ds else {}
    moving = SV["speed"] > MOVE_FRAC * SV["msp"] if vis_ds else None
    nb = len(BINS) - 1
    hp = {}
    for c in GUN_CATS:
        ci = CATS.index(c)
        e = {"bins": BINS}
        for mname, mm in (("standing", ~moving), ("moving", moving)) if vis_ds else ():
            probs, ns, ks = [], [], []
            for lo, hi in zip(BINS[:-1], BINS[1:]):
                m = ht & (SV["cat"] == ci) & mm & (dist >= lo) & (dist < hi)
                n, k = int(m.sum()), int(SV["hit"][m].sum())
                ns.append(n); ks.append(k)
                probs.append(round(k / n, 4) if n >= MIN_N else None)
            e[mname] = probs
            e[f"n_{mname}"] = ns
            e[f"hits_{mname}"] = ks
        m_all = ht & (SV["cat"] == ci) & (dist < BINS[-1])
        e["overall"] = round(float(SV["hit"][m_all].mean()), 4) if m_all.sum() >= MIN_N else None
        hp[c] = e
    out["hit_prob"] = hp
    # by bullet of the trigger pull (the same population: a visible enemy in the cone; bullet = position of the shot in
    # its event run, see 'burst'); the simulator's hit rate by bullet is compared with it (docs/SIM.md "Aim")
    if vis_ds:
        bidx = np.concatenate([_bullet_index(d["shots"]["rid"]) for d in vis_ds])
        hb = {}
        for c in ("rifle", "pistol"):
            ci = CATS.index(c)
            rows_ = []
            for lo, hi in ((1, 1), (2, 2), (3, 4), (5, 7), (8, 12), (13, 99)):
                m = ht & (SV["cat"] == ci) & (dist < BINS[-1]) & (bidx >= lo) & (bidx <= hi)
                if m.sum() < MIN_N:
                    continue
                rows_.append(dict(shots=f"{lo}-{hi}", n=int(m.sum()), hit=round(float(SV["hit"][m].mean()), 4),
                                  n_standing=int((m & ~moving).sum()), hit_standing=round(float(SV["hit"][m & ~moving].mean()), 4) if (m & ~moving).sum() >= MIN_N else None,
                                  share_moving=round(float(moving[m].mean()), 4)))
            hb[c] = rows_
        out["hit_prob_by_bullet"] = hb
    # ---- headshots
    kc = np.concatenate([d["kill_cat"] for d in ds]); kh = np.concatenate([d["kill_hs"] for d in ds])
    hc = np.concatenate([d["hurt_cat"] for d in ds]); hh = np.concatenate([d["hurt_head"] for d in ds])
    out["hs_rate"] = {c: (round(float(kh[kc == CATS.index(c)].mean()), 4) if (kc == CATS.index(c)).sum() >= MIN_N else None) for c in GUN_CATS}
    out["hs_detail"] = {c: {"kills": int((kc == CATS.index(c)).sum()),
                            "headshot_kills": int(kh[kc == CATS.index(c)].sum()),
                            "hurts": int((hc == CATS.index(c)).sum()),
                            "hitgroup_head_share_of_hurts": (round(float(hh[hc == CATS.index(c)].mean()), 4) if (hc == CATS.index(c)).sum() >= MIN_N else None)}
                        for c in GUN_CATS}
    # ---- burst (event runs). distance = distance to the target of the first shot of the run that has one
    brs = {}
    rl_all, rcat_all, rdist_all = [], [], []
    for d in ds:
        s = d["shots"]
        rid, rlen = s["rid"], s["rlen"]
        first = np.unique(rid, return_index=True)[1]
        rcat = s["cat"][first]
        rd = np.full(len(rlen), np.nan)
        if d["has_vis"]:
            idx = np.flatnonzero(s["has_target"])
            u, fi = np.unique(rid[idx], return_index=True)
            rd[u] = s["dist"][idx[fi]]
        rl_all.append(rlen); rcat_all.append(rcat); rdist_all.append(rd)
    rl, rcat, rdist = map(np.concatenate, (rl_all, rcat_all, rdist_all))
    rcls = Ms.classify_run(rl)
    for c in GUN_CATS:
        ci = CATS.index(c)
        e = {"bins": BINS, "tap": [], "burst": [], "spray": [], "n": []}
        for lo, hi in zip(BINS[:-1], BINS[1:]):
            m = (rcat == ci) & (rdist >= lo) & (rdist < hi)
            n = int(m.sum())
            e["n"].append(n)
            for j, name in enumerate(("tap", "burst", "spray")):
                e[name].append(round(float((rcls[m] == j).mean()), 4) if n >= MIN_N else None)
        mc = rcat == ci
        e["overall"] = {"n_runs": int(mc.sum()), **{name: round(float((rcls[mc] == j).mean()), 4) if mc.sum() else None
                                                    for j, name in enumerate(("tap", "burst", "spray"))},
                        "mean_shots_per_run": round(float(rl[mc].mean()), 2) if mc.sum() else None}
        brs[c] = e
    out["burst"] = brs
    bc = np.concatenate([d["button_cmp"] for d in ds])
    if len(bc):
        gun = np.isin(bc[:, 0], [CATS.index(c) for c in GUN_CATS])
        bc = bc[gun]
        est = Ms.button_run_shots(bc[:, 1], bc[:, 3])
        ev = bc[:, 2].astype(int)
        out["burst_method_check"] = {
            "button_runs": int(len(bc)),
            "share_button_runs_with_zero_shot_events": round(float((ev == 0).mean()), 3),
            "share_same_shot_count_when_events_exist": round(float((est == ev)[ev > 0].mean()), 3),
            "share_same_class_when_events_exist": round(float((Ms.classify_run(est) == Ms.classify_run(ev))[ev > 0].mean()), 3)}
    # ---- counter strafe
    cs_cats = [CATS.index("rifle"), CATS.index("pistol")]
    m = np.isin(S["cat"], cs_cats)
    slow = S["speed"] < MOVE_FRAC * S["msp"]
    cs = {"speed_at_shot_quantiles": _q(S["speed"][m]), "share_under_34pct_max_speed": round(float(slow[m].mean()), 4), "n": int(m.sum()),
          "share_standing_still_lt5": round(float((S["speed"][m] < 5).mean()), 4)}
    cs["by_category"] = {c: {"n": int((S["cat"] == CATS.index(c)).sum()),
                             "quantiles": _q(S["speed"][S["cat"] == CATS.index(c)]),
                             "share_under_34pct_max_speed": round(float(slow[S["cat"] == CATS.index(c)].mean()), 4)} for c in GUN_CATS
                         if (S["cat"] == CATS.index(c)).sum() >= MIN_N}
    if vis_ds:
        mt = ht & np.isin(SV["cat"], cs_cats)
        sl2 = SV["speed"] < MOVE_FRAC * SV["msp"]
        cs["at_target_shots"] = {"n": int(mt.sum()), "speed_quantiles": _q(SV["speed"][mt]),
                                 "share_under_34pct_max_speed": round(float(sl2[mt].mean()), 4)}
    out["counter_strafe"] = cs
    # ---- speeds
    spd = {}
    by_cat, by_w, ratio = {}, {}, {}
    for mode in ("run", "walk", "crouch"):
        v = np.concatenate([d["speeds"][mode][0] for d in ds]); w = np.concatenate([d["speeds"][mode][1] for d in ds])
        blocked = sum(d["speeds"][mode][2] for d in ds)
        cats = WEAPONS.cats_of(w)
        gun = np.isin(cats, [CATS.index(c) for c in GUN_CATS])
        r = v / WEAPONS.max_speed[np.clip(w.astype(int), 0, 1023)]
        rifle = cats == CATS.index("rifle")
        spd[mode] = round(float(np.median(v[rifle])), 1)
        ratio[mode] = {"all_weapons_median": round(float(np.median(r)), 3), "guns_median": round(float(np.median(r[gun])), 3),
                       "n": int(len(v)), "n_blocked_excluded": int(blocked)}
        by_cat[mode] = {CATS[c]: {"n": int((cats == c).sum()), **_q(v[cats == c])} for c in np.unique(cats) if (cats == c).sum() >= 100}
        by_w[mode] = {WEAPONS.name.get(int(x), str(x)): {"n": int((w == x).sum()), "median": round(float(np.median(v[w == x])), 1),
                                                           "max_speed": float(WEAPONS.max_speed[x])}
                      for x in np.unique(w) if (w == x).sum() >= 300 and not WEAPONS.name.get(int(x), "").startswith("knife")}
    spd["ratio_of_weapon_max_speed"] = ratio
    spd["by_category"] = by_cat
    spd["by_weapon"] = by_w
    out["speeds"] = spd
    # ---- bomb: begin -> completion events where the match logs them, else the button-hold estimate
    P = [x for d in ds for x in d["bomb"]["plant"]]
    DF = [x for d in ds for x in d["bomb"]["defuse"]]
    ex = np.array([x for d in ds for x in d["bomb"]["explode"]])
    pick = lambda hold, evs: evs if evs is not None else hold
    pl_ = np.array([pick(x[0], x[2]) for x in P]); pl_ev = np.array([x[2] is not None for x in P], bool)
    pl_ok = pl_ > 0.5
    df_s = np.array([pick(x[0], x[3]) for x in DF]); df_kit = np.array([x[1] for x in DF], bool)
    df_ev = np.array([x[3] is not None for x in DF], bool)
    df_ok = df_s > 0.5

    def hold_check(pairs):
        pairs = [(h, e) for h, e in pairs if e is not None]
        if not pairs:
            return None
        h, e = np.array(pairs).T
        return {"n": len(pairs), "share_within_1_tick": round(float((np.abs(h - e) <= 1 / TPS + 1e-9).mean()), 3),
                "median_abs_diff_s": round(float(np.median(np.abs(h - e))), 3), "event_quantiles": _q(e, 3), "hold_quantiles": _q(h, 3)}

    def bq(v, ev_mask):
        return {"n": int(len(v)), "n_begin_event": int(ev_mask.sum()), "n_hold_estimate": int((~ev_mask).sum()), **_q(v, 3)}

    out["bomb"] = {"plant_s": {**bq(pl_[pl_ok], pl_ev[pl_ok]), "n_event_total": int(len(pl_))},
                   "defuse_kit_s": bq(df_s[df_ok & df_kit], df_ev[df_ok & df_kit]),
                   "defuse_nokit_s": bq(df_s[df_ok & ~df_kit], df_ev[df_ok & ~df_kit]),
                   "plant_to_explosion_s": {"n": int(len(ex)), **_q(ex, 3)},
                   "hold_estimate_check": {"plant": hold_check([(x[0], x[2]) for x in P]),
                                           "defuse": hold_check([(x[0], x[3]) for x in DF])},
                   "matches_with_begin_events": int(sum(1 for d in ds if d["bomb"].get("has_begin_events")))}
    # ---- duels
    D = np.concatenate([d["duels"] for d in ds]) if ds else np.zeros((0, 10))
    gun_ids = [CATS.index(c) for c in GUN_CATS]
    duel = {"n_engagements": int(len(D) // 2), "n_rows_two_perspectives": int(len(D))}
    if len(D):
        hb_me, hb_op = Ms.hp_bucket(D[:, 0]), Ms.hp_bucket(D[:, 1])
        win = D[:, 7] > 0.5
        dh = {"buckets": ["1-20", "21-50", "51-80", "81-100"], "p_win": [[None] * 4 for _ in range(4)], "n": [[0] * 4 for _ in range(4)]}
        for i in range(4):
            for j in range(4):
                m = (hb_me == i) & (hb_op == j)
                dh["n"][i][j] = int(m.sum())
                if m.sum() >= MIN_N:
                    dh["p_win"][i][j] = round(float(win[m].mean()), 3)
        duel["by_hp"] = dh
        wm = {}
        for a_ in gun_ids:
            for b_ in gun_ids:
                m = (D[:, 2] == a_) & (D[:, 3] == b_)
                if m.sum() >= 40:
                    wm[f"{CATS[a_]}_vs_{CATS[b_]}"] = {"p_win": round(float(win[m].mean()), 3), "n": int(m.sum())}
        duel["by_weapon"] = wm
        mo = {}
        for a_ in (0, 1):
            for b_ in (0, 1):
                m = (D[:, 4] == a_) & (D[:, 5] == b_)
                mo[f"me_{'moving' if a_ else 'still'}__opp_{'moving' if b_ else 'still'}"] = {"p_win": round(float(win[m].mean()), 3) if m.sum() >= MIN_N else None, "n": int(m.sum())}
        duel["by_motion"] = mo
        duel["first_damage_dealt"] = {"p_win_if_I_dealt_first_damage": round(float(win[D[:, 6] > 0.5].mean()), 3),
                                      "p_win_if_I_received_first_damage": round(float(win[D[:, 6] < 0.5].mean()), 3)}
    out["duels"] = duel
    # ---- times
    tm = {"T": {}, "CT": {}}
    nr = {"T": 0, "CT": 0}
    acc = {}
    for d in ds:
        for (s, p), v in d["times"].items():
            acc.setdefault((s, p), []).extend(t for _, t in v)
    total_rounds = sum(d["n_rounds"] for d in ds)
    for (s, p), v in sorted(acc.items()):
        v = np.array(v)
        if not len(v):
            continue
        tm[s][p] = {"p25": round(float(np.percentile(v, 25)), 1), "p50": round(float(np.percentile(v, 50)), 1),
                    "p75": round(float(np.percentile(v, 75)), 1), "n_rounds": int(len(v)), "reach_share": round(len(v) / total_rounds, 3)}
    out["times"] = tm
    for d in ds:
        c = counts[d["split"]]
        c["matches"] += 1; c["rounds"] += d["n_rounds"]
        s = d["shots"]
        c["shots"] += len(s["tick"])
        if d["has_vis"]:
            c["shots_with_target"] += int(s["has_target"].sum())
            c["hits_with_target"] += int((s["hit"] & s["has_target"]).sum())
            r = d["react"]
            c["appearances"] += len(r["react_ms"])
            c["reactions"] += int(((~r["prefired"]) & np.isfinite(r["react_ms"])).sum())
    out["counts_by_split"] = counts
    out["hit_prob_population"] = {
        "shots": int(len(S["tick"])), "shots_with_target_in_cone": int(ht.sum()),
        "share_hit_given_target": round(float(SV["hit"][ht].mean()), 4) if vis_ds else None,
        "share_hit_given_no_target": round(float(SV["hit"][~ht].mean()), 4) if vis_ds else None,
        "hits_outside_population": int((SV["hit"] & ~ht).sum()) if vis_ds else None}
    return out


# ---- reference groups: the same blocks on the full-buy rounds and on the other rounds (common.full_buy_flags)
GROUP_KEYS = ("reaction_ms", "time_to_aim_ms", "hit_prob", "hit_prob_by_bullet", "hs_rate", "hs_detail", "burst", "counter_strafe",
              "duels", "times", "counts_by_split", "hit_prob_population")


def subset(d, keep: set):
    """The samples of one match restricted to the rounds in `keep` (round_idx values)."""
    ka = np.array(sorted(keep), dtype=np.int64)
    o = dict(d)
    s = d["shots"]
    m = np.isin(s["rnd"], ka)
    ns = {k: v[m] for k, v in s.items() if k != "rlen"}
    runs, inv = np.unique(s["rid"][m], return_inverse=True)   # trigger pulls never cross rounds
    ns["rid"], ns["rlen"] = inv.astype(s["rid"].dtype), s["rlen"][runs]
    o["shots"] = ns
    if "react" in d:
        mr = np.isin(d["react"]["rnd"], ka)
        o["react"] = {k: v[mr] for k, v in d["react"].items()}
    mk, mh = np.isin(d["kill_rnd"], ka), np.isin(d["hurt_rnd"], ka)
    for k in ("kill_cat", "kill_hs", "kill_rnd"):
        o[k] = d[k][mk]
    for k in ("hurt_cat", "hurt_head", "hurt_rnd"):
        o[k] = d[k][mh]
    o["duels"] = d["duels"][np.isin(d["duels"][:, 9].astype(np.int64), ka)]
    o["times"] = {k: [x for x in v if x[0] in keep] for k, v in d["times"].items()}
    o["n_rounds"] = sum(1 for r in d["round_ids"] if r in keep)
    return o


def grouped(ds):
    out = {}
    for g in ("full_buy", "other"):
        sub = [subset(d, {r for r, fb in d["full_buy"].items() if C.in_group(g, fb)}) for d in ds]
        a = aggregate(sub)
        a["reaction_ms"].pop("samples", None)
        out[g] = {"rounds": sum(x["n_rounds"] for x in sub), **{k: a[k] for k in GROUP_KEYS if k in a}}
    return out


NOTES = {
    "general": "The valid rounds of common.valid_rounds (no null row of the 10 team players from freeze end on, end_tick > start_tick: 803 rounds of the 40 annotated matches); t=0 is the round_freeze_end tick; 64 ticks/s; train/val/test pooled, see counts_by_split. The top-level blocks are over all valid rounds (what the simulator reads); 'groups' repeats the comparison blocks on the full-buy rounds (both teams at least 4 players with armor and a rifle or sniper 1 s after freeze end, common.full_buy_flags) and on the other rounds, so the scorecard compares a scenario with the pro rounds of the same buy.",
    "reaction_ms": "From visibility.parquet (32 Hz, pov_idx = player_id): an appearance is an enemy entry with visible=true after >= 16 frames (0.5 s) of not visible (absent or visible=false) with camera_known throughout, both players alive. Reaction = ticks (x15.625 ms) from the appearance frame to the POV player's first gun weapon_fire event within 1.5 s with the enemy visible in the frame at the shot. Appearances where the player already fired in the preceding 0.25 s are excluded (prefire, counted in share_prefired). Samples (<= 500) are a seeded random subset. Resolution is the 2-tick frame spacing; the quantiles are conditional on firing within 1.5 s (censoring).",
    "time_to_aim_ms": "Yaw error between the POV yaw and the direction to the enemy; time from appearance to first tick with error < 5 deg (0 if already aimed, reported as a share), within 1.5 s and before either player dies (the scan stops at a death, as the bots' recorder does). Shares and quantiles are over the appearances without a prefire. Only a yaw check, pitch ignored.",
    "hit_prob_by_bullet": "The hit_prob population (rifles, pistols; distance < 3000 u) by the bullet's position in its trigger pull (event runs as in 'burst'): hit rate overall and of standing shooters, and the share of moving shooters.",
    "hit_prob": "Population: gun shots (weapon_fire events of pistol/smg/rifle/sniper/shotgun/mg by alive players) that have a visible (visibility.parquet visible=true), alive enemy within a 10 degree 3-D cone of the crosshair (view dir from yaw/pitch, target = feet+48 from eye = feet+64); distance = 3-D distance to that enemy. A shot is a hit if a player_hurt by the same attacker on an enemy, carrying the weapon id of that shot's hurts (the shot's own id; the M4A1-S, USP-S, MP5-SD and R8 hurts carry the M4A4, P2000, MP7 and Deagle ids in the data, measure.HURT_WEAPON_ID, cache v5), occurs on the shot's tick or up to 4 ticks later and the shot is the attacker's latest shot at that time (in the data nearly all hurts are on the same tick). Moving = horizontal speed at the shot > 34% of the weapon's max_speed (max_speed_alt when scoped). Bins with < 20 shots are null. hits_outside_population in hit_prob_population counts hits without such a target (wallbangs, smoke, off-cone).",
    "hs_rate": "Headshot kills / kills with that weapon category (attacker and victim on opposite sides). hs_detail also gives the hitgroup=head share of player_hurt events.",
    "burst": "Trigger pulls from weapon_fire events: consecutive shots by the same attacker with the same weapon form a run unless the gap exceeds 1.5x the weapon cycle_time (weapons.json). tap = 1 shot, burst = 2-4, spray = 5+. Distance = 3-D distance to the visible enemy of the run's first shot that has one in the 10 degree cone (runs without such a target are not in the bins but are in 'overall'). The event method was chosen over the fire button because weapon_fire is an exact shot log, while button runs include clicks with an empty magazine, knife/grenade pulls, held buttons and the 64 Hz sampling of a semi-auto tap; see burst_method_check for how they differ. Note for semi-auto weapons (AWP, deagle) consecutive clicks within 1.5 cycle times count as a burst.",
    "counter_strafe": "Horizontal speed (sqrt(vel_x^2+vel_y^2)) in the state at the tick of each rifle/pistol weapon_fire event. share_under_34pct_max_speed = share of shots below 34% of the weapon max_speed (the accuracy threshold used in hit_prob).",
    "speeds": "Steady state = >= 48 ticks (0.75 s) into a stretch with constant key state (W/A/S/D, walk, duck, scoped), alive, grounded, |vel_z| < 1, not scoped, exactly one direction per axis held. run = no walk, no duck, duck_amount < 0.05; walk = walk held (shift), not ducking; crouch = duck held, duck_amount > 0.95, not walking. Samples with speed < 5 u/s (key held against a wall) are excluded and counted (n_blocked_excluded). Headline run/walk/crouch = median over rifles (mix of AK-47/Galil 215 and M4s 225, so see by_weapon and ratio_of_weapon_max_speed, which are the weapon-independent numbers).",
    "bomb": "bomb_beginplant / bomb_begindefuse are logged in 6 of the 40 matches: there the duration is the same player's latest begin event in the round -> bomb_planted / bomb_defused (n_begin_event). Elsewhere it is estimated from the last uninterrupted button hold up to the completion, with speed < 30 u/s (counting rule matched to the begin events: the plant's fire run includes the bomb_planted tick, the defuse's use run ends the tick before bomb_defused): the fire button with the C4 out for the plant, 'use' for the defuse (n_hold_estimate); hold_estimate_check compares the two where both exist. Kit from has_defuser the tick before. plant_to_explosion_s is bomb_planted -> bomb_exploded tick difference.",
    "duels": "Engagement = first player_hurt (guns/knife, opposite sides) between two players in a round, resolved by the first death of either within 4 s, counted only if the killer is the other duellist (else dropped). Each engagement contributes two rows (one per perspective), so P(win) pairs sum to 1. HP and weapon category are read at the tick before the first damage; moving = speed > 34% max_speed. first_damage_dealt is selection-biased (the player who lands first damage is by definition the one who shot first).",
    "times": "Per round and side, the first tick any alive player of that side has last_place_name == place, in seconds since freeze end. Quantiles over the rounds where the place was reached (n_rounds; reach_share = n_rounds / valid rounds).",
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--extra", action="store_true", help="also use the unannotated extra matches (off by default; visibility parts are skipped for them)")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--state-at-shot", action="store_true",
                    help="the former selection (alive and visible in the state of the shot tick; cache combat_v5_at) for comparison")
    ap.add_argument("--out", default=str(C.OUT_DIR / "combat.json"))
    args = ap.parse_args()
    global STATE_BEFORE_SHOT
    STATE_BEFORE_SHOT = not args.state_at_shot
    cache = C.PROC / (CACHE_DIR + ("_at" if args.state_at_shot else ""))
    cache.mkdir(parents=True, exist_ok=True)
    ms = C.matches(args.extra, args.limit)
    ds = []
    t0 = time.time()
    for k, row in ms.iterrows():
        cf = cache / f"{row.match_id}.pkl"
        d = pickle.load(open(cf, "rb")) if cf.exists() and not args.no_cache else None
        # a cache from another extraction version or another round population (loader change) is rebuilt
        if d is not None and (d.get("version") != CACHE_VERSION or d.get("round_ids") != [int(r) for r in C.valid_rounds(row.match_id).round_idx]):
            d = None
        if d is None:
            d = extract(row.match_id, row.split)
            pickle.dump(d, open(cf, "wb"))
        ds.append(d)
        print(f"[{k + 1}/{len(ms)}] {row.match_id} {row.split} shots={len(d['shots']['tick'])} {time.time() - t0:.0f}s", flush=True)
    out = aggregate(ds)
    out["groups"] = grouped(ds)
    out["notes"] = NOTES
    out.update(ATTRIBUTION)
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    print("wrote", args.out, os.path.getsize(args.out), "bytes", f"{time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
