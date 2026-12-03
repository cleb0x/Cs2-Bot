"""Shared helpers for the stats builders: per-match dense arrays, weapon tables, grid binning.

Everything is indexed [tick, player_id] with the match's global tick number (ticks are global
within a match, max ~200k), player_id 0..9. Only rounds that pass `valid_rounds` are filled in.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

import numpy as np
import pandas as pd
import polars as pl

from cs2bot import paths as PATHS
from cs2bot.data import load as L

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / "web" / "assets"
OUT_DIR = ROOT / "web" / "data" / "stats"
PROC = PATHS.STATS_CACHE
TPS = 64
MS_PER_TICK = 1000.0 / TPS
GUN_CATS = ["pistol", "smg", "rifle", "sniper", "shotgun", "mg"]
CATS = ["pistol", "smg", "rifle", "sniper", "shotgun", "mg", "knife", "grenade", "c4", "other"]

MAP = json.loads((ASSETS / "de_dust2" / "map.json").read_text())
POS_X, POS_Y, SCALE = MAP["pos_x"], MAP["pos_y"], MAP["scale"]
NX = NY = 64
CELL = 16


def to_px(x, y):
    """World -> radar pixel (contract transform)."""
    return (np.asarray(x) - POS_X) / SCALE, (POS_Y - np.asarray(y)) / SCALE


class Weapons:
    """Lookup arrays by item definition index."""

    def __init__(self):
        w = json.loads((ASSETS / "weapons.json").read_text())
        n = 1024
        self.cat = np.full(n, CATS.index("other"), dtype=np.int8)  # id 0 and unknown -> other
        self.max_speed = np.full(n, 250.0, dtype=np.float32)
        self.max_speed_alt = np.full(n, 250.0, dtype=np.float32)
        self.cycle = np.full(n, 0.1, dtype=np.float32)
        self.name = {}
        for k, v in w.items():
            i = int(k)
            if i >= n:
                continue
            self.cat[i] = CATS.index(v["category"]) if v["category"] in CATS else CATS.index("other")
            self.max_speed[i] = v["max_speed"]
            self.max_speed_alt[i] = v.get("max_speed_alt", v["max_speed"])
            self.cycle[i] = v["cycle_time"]
            self.name[i] = v["name"]
        self.is_gun = np.isin(self.cat, [CATS.index(c) for c in GUN_CATS])

    def cats_of(self, ids):
        return self.cat[np.clip(np.asarray(ids, dtype=np.int64), 0, 1023)]


WEAPONS = Weapons()


def valid_rounds(match_id: str) -> pd.DataFrame:
    """Rounds usable for stats: no missing player rows, live window non-empty (docs/DATA.md quirks)."""
    rd = L.rounds(match_id)
    rd = rd[(rd.n_missing_live == 0) & (rd.end_tick > rd.start_tick)]
    return rd.reset_index(drop=True)


NUM_COLS = ["pos_x", "pos_y", "pos_z", "yaw", "pitch", "vel_x", "vel_y", "vel_z", "duck_amount", "health"]
BOOL_COLS = ["player_alive", "grounded", "is_scoped", "has_defuser", "has_bomb", "fire", "walk", "duck", "use",
             "forward", "back", "left", "right"]


class Match:
    """Dense per-tick arrays for the valid rounds of one match."""

    def __init__(self, match_id: str, split: str, cols: set[str] | None = None, with_events: bool = True):
        self.match_id, self.split = match_id, split
        self.rounds = valid_rounds(match_id)
        want = set(NUM_COLS + BOOL_COLS + ["active_weapon_id", "last_place_name"]) if cols is None else set(cols)
        df = L.load_ticks(match_id, columns=sorted(want), drop_missing=True)
        tick = df["tick"].to_numpy().astype(np.int64)
        pid = df["player_id"].to_numpy().astype(np.int64)
        ok = pid < 10
        # keep only valid rounds
        rid = df["round_idx"].to_numpy()
        ok &= np.isin(rid, self.rounds.round_idx.to_numpy())
        tick, pid = tick[ok], pid[ok]
        self.T = int(tick.max()) + 2 if len(tick) else 1
        self.a = {}
        for c in want:
            if c in ("last_place_name",):
                continue
            col = df[c].to_numpy()[ok]
            if c == "active_weapon_id":
                arr = np.zeros((self.T, 10), dtype=np.int16)
                arr[tick, pid] = np.nan_to_num(col.astype(np.float64)).astype(np.int16)
            elif c in BOOL_COLS:
                arr = np.zeros((self.T, 10), dtype=bool)
                arr[tick, pid] = np.nan_to_num(col.astype(np.float64)) > 0.5
            else:
                arr = np.full((self.T, 10), np.nan, dtype=np.float32)
                arr[tick, pid] = col.astype(np.float32)
            self.a[c] = arr
        if "last_place_name" in want:
            names = df["last_place_name"].to_numpy()[ok]
            codes, uniq = pd.factorize(pd.Series(names).fillna(""))
            arr = np.full((self.T, 10), -1, dtype=np.int16)
            arr[tick, pid] = codes
            self.a["place"] = arr
            self.place_names = list(uniq)
        # team code per tick/player: 0 = T, 1 = CT, -1 unknown; live mask and round start per tick
        self.team = np.full((self.T, 10), -1, dtype=np.int8)
        self.live = np.zeros(self.T, dtype=bool)
        self.rnd = np.full(self.T, -1, dtype=np.int32)  # index into self.rounds
        for i, r in self.rounds.iterrows():
            for p, t in r.teams.items():
                if p < 10:
                    self.team[r.first_tick:r.last_tick + 1, p] = 0 if t == "T" else 1
            self.live[r.start_tick:r.end_tick + 1] = True
            self.rnd[r.first_tick:r.last_tick + 1] = i
        self.live[self.T - 1:] = False
        self.events = None
        if with_events:
            ev = L.load_events(match_id)
            ev = ev[ev.round_idx.isin(self.rounds.round_idx)]
            st = dict(zip(self.rounds.round_idx, self.rounds.start_tick))
            ev = ev[ev.tick >= ev.round_idx.map(st)]
            self.events = ev

    def ev(self, name: str, live_only: bool = True) -> pd.DataFrame:
        e = self.events[self.events.event == name]
        if live_only:
            en = dict(zip(self.rounds.round_idx, self.rounds.end_tick))
            e = e[e.tick <= e.round_idx.map(en)]
        return e

    def side_of(self, pid, tick):
        return self.team[np.asarray(tick, dtype=np.int64), np.asarray(pid, dtype=np.int64)]


def speed2d(M: Match):
    return np.hypot(M.a["vel_x"], M.a["vel_y"])


def find_runs(b: np.ndarray):
    """Start and end (exclusive) indices of runs of True in a 1-D boolean array."""
    b = np.asarray(b, dtype=bool)
    d = np.diff(np.concatenate([[0], b.astype(np.int8), [0]]))
    return np.flatnonzero(d == 1), np.flatnonzero(d == -1)


def quantiles(x, qs=(10, 25, 50, 75, 90), nd=1):
    x = np.asarray(x, dtype=float)
    x = x[np.isfinite(x)]
    if len(x) == 0:
        return {f"p{q}": None for q in qs}
    v = np.percentile(x, qs)
    return {f"p{q}": round(float(a), nd) for q, a in zip(qs, v)}


def matches(include_extra: bool = False, limit: int | None = None):
    ms = L.list_matches()
    if not include_extra:
        ms = ms[ms.split != "extra"]
    ms = ms.reset_index(drop=True)
    return ms if limit is None else ms.head(limit)


# ---------------------------------------------------------------- reference groups (one definition for every builder)
# 'full_buy': both teams have at least 4 players with armor and a rifle or sniper in the inventory 1 s (64 ticks) after
# freeze end; 'other' = every other valid round (pistol, eco, force, half buys). The simulator's full_round_rifles
# scenario (every player with a rifle and armor) is compared with 'full_buy' (docs/SCORECARD.md, docs/STATS.md).
FULL_BUY_MIN_PLAYERS = 4
FULL_BUY_AT_TICKS = 64
GROUPS = ("all", "full_buy", "other")


def _primary_ids() -> set[int]:
    w = json.loads((ASSETS / "weapons.json").read_text())
    return {int(k) for k, v in w.items() if v["category"] in ("rifle", "sniper")}


def full_buy_flags(match_id: str, rounds: pd.DataFrame | None = None) -> dict[int, bool]:
    """round_idx -> True if the round is a full buy (definition above) for the given rounds (default: the valid ones).

    Cached per match in $CS2_STATS_CACHE/full_buy/<match>.json together with the round list it was computed for, so a
    different round population (loader change) recomputes it."""
    rounds = valid_rounds(match_id) if rounds is None else rounds
    want = sorted(int(r) for r in rounds.round_idx)
    f = PROC / "full_buy" / f"{match_id}.json"
    if f.exists():
        c = json.loads(f.read_text())
        if c.get("rounds") == want and c.get("version") == 1:
            return {int(k): bool(v) for k, v in c["flags"].items()}
    prim = _primary_ids()
    st = L.load_ticks(match_id, columns=["tick", "player_id", "round_idx", "inventory_ids", "armor_value"])
    out = {}
    for r in rounds.itertuples():
        t = st.filter((pl.col("round_idx") == r.round_idx) & (pl.col("tick") == r.start_tick + FULL_BUY_AT_TICKS)).to_dicts()
        n = {"T": 0, "CT": 0}
        for q in t:
            team = r.teams.get(q["player_id"])
            if team is None or q["player_id"] >= 10:
                continue
            if (q["armor_value"] or 0) > 0 and any(int(i) in prim for i in (q["inventory_ids"] or [])):
                n[team] += 1
        out[int(r.round_idx)] = n["T"] >= FULL_BUY_MIN_PLAYERS and n["CT"] >= FULL_BUY_MIN_PLAYERS
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps({"version": 1, "rounds": want, "flags": {str(k): v for k, v in out.items()}}))
    return out


def in_group(group: str, full_buy: bool) -> bool:
    return group == "all" or (group == "full_buy") == bool(full_buy)
