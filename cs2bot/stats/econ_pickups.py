"""Per-match pickup opportunities for cs2bot.stats.build_economy (cached JSON per match).

A gun on the ground is the best gun of a player who died (mp_death_drop_gun 1: the primary if he had one, else his
pistol), at the position of the player_death event, or a primary that a living player lost (a swap or a drop), at his
position. A pickup is a living player's inventory gaining a primary while one with the same item id lies within
PICK_MATCH_U of him (the nearest is taken off the ground).

A pickup OPPORTUNITY is a living player entering the 2-D radius RADIUS_U (|dz| < DZ_U) of a primary on the ground,
sampled at 8 Hz (every 8th tick); its outcome is whether he picks that gun up within WINDOW_S. A pickup at a sample
where he was not yet inside the radius opens its own opportunity (he walked over it between two samples). The same
definition, at the same 8 Hz, runs in the simulator (web/js/sim/economy.js attachRoundEconomy), so the measured
P(pickup | opportunity, situation) already contains how close "within RADIUS_U" has to get to touch a gun.

Features per opportunity (the player's situation at the sample): the category of the primary he holds and of the gun
on the ground (0 none, 1 SMG / shotgun / MG / SSG 08, 2 rifle, 3 AWP / auto-sniper), the price difference, his side,
whether his side can buy that gun (an enemy rifle), players alive on both teams, round time and the bomb state.
"""
from __future__ import annotations

import json
from collections import Counter

import numpy as np
import polars as pl

from cs2bot.data import load as L

VERSION = 1
TPS = 64
STEP = 8                 # 8 Hz samples
RADIUS_U = 128.0         # opportunity radius (2-D); the simulator uses the same (economy.js PICKUP_RADIUS). A dropped gun
                         # flies and lands away from the player_death position: at the pickup sample the picker is a median
                         # 95 u from that position (88% within 128 u, 131 pickups of 8 matches)
DZ_U = 64.0              # |dz| bound of an opportunity
PICK_MATCH_U = 200.0     # a gained gun is matched to a ground gun of the same id within this distance
WINDOW_S = 1.0           # outcome window after entering the radius


def extract(mid: str, split: str, W: dict) -> dict:
    """W: item id -> weapons.json entry (category, price)."""
    prim = {k for k, v in W.items() if v["category"] in ("rifle", "smg", "sniper", "shotgun", "mg")}
    price = {k: int(v.get("price") or 0) for k, v in W.items()}

    def best_gun(inv):
        ps = [i for i in inv if i in prim]
        if ps:
            return max(ps, key=lambda i: price.get(i, 0))
        ps = [i for i in inv if W.get(i, {}).get("category") == "pistol"]
        return max(ps, key=lambda i: price.get(i, 0)) if ps else None

    rd = L.rounds(mid)
    ev = L.load_events(mid)
    st = (pl.read_parquet(L._p(mid, "states"), columns=["tick", "player_id", "round_idx", "pos_x", "pos_y", "pos_z", "inventory_ids", "player_alive"])
          .filter((pl.col("player_id") < 10) & (pl.col("tick") % STEP == 0)))
    out = {"match": mid, "split": split, "version": VERSION, "opps": [], "pickups": 0, "rounds": 0}
    for _, r in rd.iterrows():
        if r.winner is None or not (r.end_tick > r.start_tick):
            continue
        teams = {int(p): t for p, t in r.teams.items() if int(p) < 10}
        if len(teams) != 10:
            continue
        ri = int(r.round_idx)
        g = st.filter((pl.col("round_idx") == ri) & (pl.col("tick") >= r.start_tick) & (pl.col("tick") <= r.end_tick)).sort(["tick", "player_id"])
        if g.height == 0:
            continue
        out["rounds"] += 1
        e = ev[(ev.round_idx == ri) & (ev.tick >= r.start_tick) & (ev.tick <= r.end_tick)]
        deaths = [(int(k.tick), int(k.player_id), float(k.player_x), float(k.player_y), float(k.player_z))
                  for k in e[e.event == "player_death"].itertuples() if k.player_id is not None and int(k.player_id) < 10 and k.player_x is not None]
        deaths.sort()
        plants = e[e.event == "bomb_planted"]
        plant_tick = int(plants.tick.iloc[0]) if len(plants) else None
        ground = []           # {id, x, y, z, tick, taken}
        prev = {}             # pid -> (x, y, z, inv list, alive)
        inside = set()        # (pid, ground index) inside the radius at the previous sample
        open_ = {}            # (pid, gi) -> opportunity dict
        di = 0
        ticks = g["tick"].to_numpy()
        cols = {c: g[c].to_list() for c in ("player_id", "pos_x", "pos_y", "pos_z", "inventory_ids", "player_alive")}
        i0 = 0
        n = len(ticks)
        while i0 < n:
            T = int(ticks[i0])
            i1 = i0
            while i1 < n and ticks[i1] == T:
                i1 += 1
            cur = {}
            for j in range(i0, i1):
                p = int(cols["player_id"][j])
                if cols["pos_x"][j] is None:
                    continue
                cur[p] = (cols["pos_x"][j], cols["pos_y"][j], cols["pos_z"][j], [int(x) for x in (cols["inventory_ids"][j] or [])], bool(cols["player_alive"][j]))
            i0 = i1
            # deaths up to this sample: the victim's best gun falls where he died
            while di < len(deaths) and deaths[di][0] <= T:
                dt, v, x, y, z = deaths[di]
                di += 1
                inv = prev.get(v, (0, 0, 0, [], False))[3]
                b = best_gun(inv)
                if b is not None:
                    ground.append(dict(id=b, x=x, y=y, z=z, tick=dt, taken=False))
            alive = {s: sum(1 for p, c in cur.items() if c[4] and teams.get(p) == s) for s in ("T", "CT")}
            planted = plant_tick is not None and plant_tick <= T
            for p, c in cur.items():
                if not c[4] or p not in prev or not prev[p][4] or p not in teams:
                    continue
                x, y, z, inv, _ = c
                inv0 = prev[p][3]
                gained = Counter(i for i in inv if i in prim) - Counter(i for i in inv0 if i in prim)
                lost = Counter(i for i in inv0 if i in prim) - Counter(i for i in inv if i in prim)
                side = teams[p]
                own0 = max((i for i in inv0 if i in prim), key=lambda i: price.get(i, 0), default=0)

                def feat(gi):
                    gg = ground[gi]
                    return dict(own=own0, gid=gg["id"], side=side, own_alive=alive[side], enemy_alive=alive["CT" if side == "T" else "T"],
                                t=round((T - r.start_tick) / TPS, 2), planted=planted)
                for gid in gained:
                    best, bd = None, PICK_MATCH_U ** 2
                    for gi, gg in enumerate(ground):
                        if gg["taken"] or gg["id"] != gid:
                            continue
                        d2 = (gg["x"] - x) ** 2 + (gg["y"] - y) ** 2
                        if d2 < bd:
                            best, bd = gi, d2
                    if best is None:
                        continue              # bought during the buy time, or handed over in the spawn
                    ground[best]["taken"] = True
                    out["pickups"] += 1
                    o = open_.pop((p, best), None)
                    if o is None:
                        o = feat(best)
                        o["walked_over"] = True
                    o["y"] = 1
                    out["opps"].append(o)
                for gid in lost:
                    ground.append(dict(id=gid, x=x, y=y, z=z, tick=T, taken=False))
            # opportunities: entering the radius of an untaken primary on the ground
            now_inside = set()
            for p, c in cur.items():
                if not c[4] or p not in teams or p not in prev:
                    continue
                x, y, z = c[0], c[1], c[2]
                for gi, gg in enumerate(ground):
                    if gg["taken"] or gg["id"] not in prim or gg["tick"] >= T:
                        continue
                    if (gg["x"] - x) ** 2 + (gg["y"] - y) ** 2 <= RADIUS_U ** 2 and abs(gg["z"] - z) < DZ_U:
                        now_inside.add((p, gi))
                        if (p, gi) not in inside and (p, gi) not in open_:
                            inv0 = c[3]
                            side = teams[p]
                            own0 = max((i for i in inv0 if i in prim), key=lambda i: price.get(i, 0), default=0)
                            open_[(p, gi)] = dict(own=own0, gid=gg["id"], side=side, own_alive=alive[side],
                                                  enemy_alive=alive["CT" if side == "T" else "T"], t=round((T - r.start_tick) / TPS, 2),
                                                  planted=planted, t0=T)
            inside = now_inside
            # resolve: window over, gun taken by someone else, or the player died
            for k in list(open_):
                o = open_[k]
                p, gi = k
                if T - o["t0"] >= WINDOW_S * TPS or ground[gi]["taken"] or not cur.get(p, (0, 0, 0, [], False))[4]:
                    o["y"] = 0
                    out["opps"].append(open_.pop(k))
            prev = cur
        for o in open_.values():
            o["y"] = 0
            out["opps"].append(o)
    for o in out["opps"]:
        o.pop("t0", None)
    return out


def to_json(d):
    return json.dumps(d, separators=(",", ":"), default=lambda o: o.item() if hasattr(o, "item") else str(o))
