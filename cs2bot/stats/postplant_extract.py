"""Per-round extraction for the post-plant measurement (cs2bot/stats/build_postplant.py).

The 4 Hz per-round records of the CT plan layer (cs2bot/stats/ctplans_extract.py: positions, HP, kits, grenades, each
player's knowledge of every enemy with the measured callout delay, deaths, throws, perceived grenades) are cut to the
rounds with a plant, from 2 s before the plant to the round end, and extended with what the 4 Hz records do not
have: the defuse attempts at 64 Hz.

Defuse attempt (the data has `bomb_begindefuse` events in only a few matches, docs/SIM.md "Post-plant"): a CT holds
`use` while alive within USE_R (2-D) and USE_Z of the planted bomb; consecutive ticks form one attempt (gaps of up to
GAP ticks are bridged). It is completed when `bomb_defused` by him falls inside it (or up to DONE ticks after it). The kit is
`has_defuser` at its first tick. The same rule measured the defuse times of combat.json (5.016 / 10.016 s).
"""
from __future__ import annotations

import pickle

import numpy as np
import polars as pl

from cs2bot.data import load as L

from . import common as SC
from . import ctplans_extract as E

CACHE = SC.PROC / "postplant"
VERSION = 2
PRE_S = 2.0                 # keep 2 s before the plant (the holding history of the online hold rule)
USE_R, USE_Z = 100.0, 80.0  # u: use held this close to the bomb (the game's use range is about 62-75 u; a margin for the
                            # 64 Hz position at the press)
GAP = 2                     # ticks bridged inside one attempt
DONE = 8                    # ticks: bomb_defused by him between its first and DONE ticks after its last use tick completes it


def _attempts(mid: str, rdf, rounds) -> dict:
    """{round_idx: [dict(j, t0, t1, done, kit, d0)]} in seconds from the freeze end."""
    want = {r["round_idx"]: r for r in rounds if r["plant"]}
    if not want:
        return {}
    ev = L.load_events(mid)
    tk = L.load_ticks(mid, columns=["pos_x", "pos_y", "pos_z", "use", "player_alive", "has_defuser"])
    tk = tk.filter(pl.col("round_idx").is_in(list(want)))
    st = dict(zip(rdf.round_idx, rdf.start_tick))
    out = {}
    for ri, r in want.items():
        s0 = int(st[ri])
        p = r["plant"]
        tp = s0 + int(round(p["t"] * 64))
        e = ev[(ev.round_idx == ri) & (ev.event == "bomb_defused")]
        t_def = int(e.tick.iloc[0]) if len(e) else None
        pid_def = int(e.player_id.iloc[0]) if len(e) else None
        sub = tk.filter((pl.col("round_idx") == ri) & (pl.col("tick") >= tp)).to_pandas()
        res = []
        pidx = {int(q): i for i, q in enumerate(r["pids"])}
        for pid, g in sub.groupby("player_id"):
            j = pidx.get(int(pid))
            if j is None or r["team"][j] != "CT":
                continue
            g = g.sort_values("tick")
            d = np.hypot(g.pos_x.to_numpy() - p["x"], g.pos_y.to_numpy() - p["y"])
            dz = np.abs(g.pos_z.to_numpy() - p["z"])
            on = (g.use.fillna(False).to_numpy().astype(bool) & g.player_alive.fillna(False).to_numpy().astype(bool)
                  & (d <= USE_R) & (dz <= USE_Z))
            ticks = g.tick.to_numpy()
            if not on.any():
                continue
            idx = np.flatnonzero(on)
            runs, a = [], idx[0]
            for u, v in zip(idx[:-1], idx[1:]):
                if ticks[v] - ticks[u] > GAP + 1:
                    runs.append((a, u)); a = v
            runs.append((a, idx[-1]))
            kit = g.has_defuser.fillna(False).to_numpy().astype(bool)
            for a, b in runs:
                done = t_def is not None and pid_def == int(pid) and int(ticks[a]) <= t_def <= int(ticks[b]) + DONE
                res.append(dict(j=j, t0=(int(ticks[a]) - s0) / 64.0, t1=(int(ticks[b]) - s0) / 64.0, done=bool(done),
                                kit=bool(kit[a]), d0=round(float(d[a]), 1)))
        # the begindefuse events where the data has them (a check of the rule)
        bd = ev[(ev.round_idx == ri) & (ev.event == "bomb_begindefuse")]
        out[ri] = dict(attempts=sorted(res, key=lambda q: q["t0"]),
                       begin_events=[((int(q.tick) - s0) / 64.0, pidx.get(int(q.player_id))) for q in bd.itertuples()],
                       defused_t=((t_def - s0) / 64.0) if t_def is not None else None)
    return out


def extract(mid: str, split: str) -> dict:
    d = E.load(mid, split)
    rdf = L.rounds(mid)
    att = _attempts(mid, rdf, d["rounds"])
    out = []
    for r in d["rounds"]:
        if not r["plant"]:
            continue
        ps = int(round(r["plant"]["t"] * E.HZ))
        if ps >= r["S"]:
            continue
        a = max(0, ps - int(PRE_S * E.HZ))
        q = dict(match=r["match"], split=split, round_idx=r["round_idx"], team=r["team"], pids=r["pids"], winner=r["winner"],
                 reason=r["reason"], plant=r["plant"], bomb_end=r["bomb_end"], end_t=r["end_t"], value=r["value"],
                 s_off=a, ps=ps - a, S=r["S"] - a, deaths=r["deaths"], throws=r["throws"], nades_perceived=r["nades_perceived"])
        for k in ("t", "pos", "alive", "hp", "armor", "kit", "spd", "area", "place", "nades", "weapon", "view_age", "view_pos",
                  "view_seen", "yaw", "carrier"):
            q[k] = r[k][a:]
        q.update(att.get(r["round_idx"], dict(attempts=[], begin_events=[], defused_t=None)))
        out.append(q)
    return dict(version=VERSION, match=mid, split=split, rounds=out)


def load(mid: str, split: str, use_cache: bool = True) -> dict:
    f = CACHE / f"{mid}.pkl"
    if use_cache and f.exists():
        try:
            d = pickle.loads(f.read_bytes())
            if d.get("version") == VERSION:
                return d
        except Exception:
            pass
    d = extract(mid, split)
    CACHE.mkdir(parents=True, exist_ok=True)
    f.write_bytes(pickle.dumps(d, protocol=5))
    return d
