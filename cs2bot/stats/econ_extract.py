"""Per-match economy samples for cs2bot.stats.build_economy (cached JSON per match).

For every round with a winner and a live window:
- per player: money at the start of the buy phase (round_start, the first tick in states) and at freeze end,
  the inventory (`inventory_ids`), armor, helmet and kit at both ticks, alive at the round end, money after the
  round (last tick before the next round), and the money at every kill / plant tick (for the reward checks);
- the round's kills (tick, victim, attacker, weapon, attacker money before / after), plant and defuse
  (tick, player, money before / after);
- save decision points: the live start, every kill and the plant. For each living player right after the
  point: side, HP, money, value of the primary he holds, alive counts, bomb state, time left; and what happened
  after it: alive at the end, damage dealt to enemies after the point.

Only the 40 annotated matches are used (build_economy passes them). Pistol rounds of the first half usually have
no freeze-time rows (states start one tick before freeze end), so their money at the buy start is None.
"""
from __future__ import annotations

import json

import numpy as np
import pandas as pd
import polars as pl

from cs2bot.data import load as L

VERSION = 5
COLS = ["tick", "player_id", "round_idx", "balance", "inventory_ids", "armor_value", "has_helmet", "has_defuser",
        "player_alive", "health"]
TPS = 64
ROUND_S = 115.0   # mp_roundtime_defuse 1.92 min
C4_S = 40.0       # mp_c4timer


def _rows(df: pl.DataFrame, ticks) -> dict:
    """(tick, pid) -> row dict for the given ticks."""
    sub = df.filter(pl.col("tick").is_in(list(ticks)))
    out = {}
    for r in sub.iter_rows(named=True):
        out[(int(r["tick"]), int(r["player_id"]))] = r
    return out


def _inv(r):
    v = r.get("inventory_ids") if r else None
    return [int(x) for x in v] if v is not None else None


def _int(x, d=None):
    try:
        if x is None or (isinstance(x, float) and np.isnan(x)):
            return d
        return int(x)
    except (TypeError, ValueError):
        return d


def extract(mid: str, split: str, prim_price: dict) -> dict:
    """prim_price: item id -> price for primaries (rifle/smg/sniper/shotgun/mg) used for the held value."""
    rd = L.rounds(mid)
    ev = L.load_events(mid)
    st = pl.read_parquet(L._p(mid, "states"), columns=COLS).filter(pl.col("player_id") < 10)
    out = {"match": mid, "split": split, "version": VERSION, "rounds": []}
    for _, r in rd.iterrows():
        if r.winner is None or not (r.end_tick > r.start_tick):
            continue
        ri = int(r.round_idx)
        teams = {int(p): t for p, t in r.teams.items() if int(p) < 10}
        if len(teams) != 10:
            continue
        g = st.filter(pl.col("round_idx") == ri)
        e = ev[ev.round_idx == ri]
        live = e[(e.tick >= r.start_tick) & (e.tick <= r.end_tick)]
        kills = live[live.event == "player_death"].sort_values("tick")
        hurts = live[live.event == "player_hurt"]
        plants = live[live.event == "bomb_planted"]
        defuses = live[live.event == "bomb_defused"]
        plant_tick = int(plants.tick.iloc[0]) if len(plants) else None
        # ticks we need
        kticks = [int(t) for t in kills.tick]
        dec = sorted({int(r.start_tick)} | {t for t in kticks if t < r.end_tick} | ({plant_tick} if plant_tick and plant_tick < r.end_tick else set()))
        need = {int(r.first_tick), int(r.start_tick), int(r.end_tick) - 1, int(r.end_tick), int(r.last_tick)}
        for t in kticks:
            need |= {t - 1, t + 1}
        for t in list(plants.tick) + list(defuses.tick):
            need |= {int(t) - 1, int(t) + 1}
        for t in dec:
            need.add(t + 1)
        rows = _rows(g, need)

        def row(t, p):
            return rows.get((int(t), int(p)))

        players = []
        for p, side in sorted(teams.items()):
            a, f, en, la = row(r.first_tick, p), row(r.start_tick, p), row(r.end_tick, p), row(r.last_tick, p)
            if f is None:
                continue
            has_freeze = r.start_tick - r.first_tick >= TPS and a is not None
            players.append(dict(
                pid=p, side=side,
                money_start=_int(a["balance"]) if has_freeze else None,
                money_fe=_int(f["balance"]),
                inv_start=_inv(a) if has_freeze else None, inv_fe=_inv(f),
                armor_start=_int(a["armor_value"], 0) if has_freeze else None, helmet_start=bool(a["has_helmet"]) if has_freeze else None,
                kit_start=bool(a["has_defuser"]) if has_freeze else None,
                armor_fe=_int(f["armor_value"], 0), helmet_fe=bool(f["has_helmet"]), kit_fe=bool(f["has_defuser"]),
                alive_end=bool(en["player_alive"]) if en is not None else None,
                money_end_prev=_int(row(r.end_tick - 1, p)["balance"]) if row(r.end_tick - 1, p) is not None else None,
                money_end=_int(la["balance"]) if la is not None else None,
                inv_end=_inv(la),
            ))
        # kills with the attacker's money just before / after
        klist = []
        for _, k in kills.iterrows():
            t = int(k.tick)
            att = _int(k.attacker_id)
            vic = _int(k.player_id)
            b0 = row(t - 1, att) if att is not None and att < 10 else None
            b1 = row(t + 1, att) if att is not None and att < 10 else None
            klist.append(dict(tick=t, t=(t - r.start_tick) / TPS, victim=vic, attacker=att, weapon=_int(k.weapon_id, 0),
                              att_money_before=_int(b0["balance"]) if b0 else None, att_money_after=_int(b1["balance"]) if b1 else None))
        bomb = []
        for kind, df_ in (("plant", plants), ("defuse", defuses)):
            for _, b in df_.iterrows():
                t = int(b.tick)
                p = _int(b.player_id)
                b0, b1 = (row(t - 1, p), row(t + 1, p)) if p is not None and p < 10 else (None, None)
                bomb.append(dict(kind=kind, tick=t, pid=p, money_before=_int(b0["balance"]) if b0 else None,
                                 money_after=_int(b1["balance"]) if b1 else None))
        # damage dealt to enemies per attacker (tick, attacker, dmg) for the save labels
        dmg = []
        for _, h in hurts.iterrows():
            att, vic = _int(h.attacker_id), _int(h.player_id)
            if att is None or vic is None or att >= 10 or vic >= 10 or teams.get(att) == teams.get(vic):
                continue
            dmg.append((int(h.tick), att, _int(h.dmg_health, 0)))
        # save decision points
        decisions = []
        alive_end = {q["pid"]: q["alive_end"] for q in players}
        for d in dec:
            after = {p: row(d + 1, p) for p in teams}
            if any(v is None for v in after.values()):
                continue
            alive = {p: bool(v["player_alive"]) for p, v in after.items()}
            n_alive = {s: sum(1 for p, a in alive.items() if a and teams[p] == s) for s in ("T", "CT")}
            if n_alive["T"] == 0 or n_alive["CT"] == 0:
                continue
            planted = plant_tick is not None and plant_tick <= d
            t = (d - r.start_tick) / TPS
            left = (C4_S - (d - plant_tick) / TPS) if planted else (ROUND_S - t)
            for p, side in teams.items():
                if not alive[p]:
                    continue
                v = after[p]
                inv = _inv(v) or []
                prim = max([prim_price.get(i, 0) for i in inv] + [0])
                dmg_after = sum(x for (tt, a, x) in dmg if a == p and tt > d)
                decisions.append(dict(
                    tick=d, t=round(t, 3), left=round(left, 3), planted=planted, side=side, pid=p,
                    own_alive=n_alive[side], enemy_alive=n_alive["CT" if side == "T" else "T"],
                    hp=_int(v["health"], 0), money=_int(v["balance"], 0), prim_value=prim,
                    team_money=sum(_int(after[q]["balance"], 0) for q in teams if teams[q] == side),
                    alive_end=alive_end.get(p), dmg_after=dmg_after,
                    first=(d == int(r.start_tick)), event="start" if d == int(r.start_tick) else ("plant" if d == plant_tick else "kill"),
                ))
        out["rounds"].append(dict(
            round_idx=ri, n=int(r.t_score + r.ct_score), t_score=int(r.t_score), ct_score=int(r.ct_score),
            winner=r.winner, reason=r.reason, plant_site=r.plant_site if isinstance(r.plant_site, str) else None,
            plant_t=((plant_tick - r.start_tick) / TPS) if plant_tick else None,
            duration=(r.end_tick - r.start_tick) / TPS, has_freeze=bool(r.start_tick - r.first_tick >= TPS),
            freeze_ticks=int(r.start_tick - r.first_tick),
            n_missing_rows=int(r.n_missing_rows), teams={str(k): v for k, v in teams.items()},
            players=players, kills=klist, bomb=bomb, decisions=decisions,
        ))
    return out


def to_json(d):
    return json.dumps(d, separators=(",", ":"), default=lambda o: o.item() if hasattr(o, "item") else str(o))
