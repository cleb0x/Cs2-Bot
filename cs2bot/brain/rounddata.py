"""Dense per-round arrays from the raw match Parquet (one match in RAM at a time).

A `Round` holds 64 Hz arrays of shape [n_ticks, 10] (players sorted by player_id) from the live start
(round_freeze_end, t = 0) to the last tick in states, plus the event-derived timelines the brain needs
(smokes, shots, bomb state, flash remaining). Rounds with missing player rows, no live time or not
exactly 10 players are skipped (docs/DATA.md quirks).
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd
import polars as pl

from cs2bot.data import load as L

from . import constants as C

COLS = ["pos_x", "pos_y", "pos_z", "vel_x", "vel_y", "vel_z", "yaw", "pitch", "health", "armor_value",
        "has_helmet", "active_weapon_id", "player_alive", "has_bomb", "has_defuser", "flash_duration",
        "duck_amount", "walk", "is_scoped", "grounded", "use", "fire"]


@dataclass
class Round:
    match_id: str
    round_idx: int
    start_tick: int
    end_tick: int
    last_tick: int
    winner: str | None
    pids: np.ndarray                  # [10] player ids
    team: np.ndarray                  # [10] 'T' / 'CT'
    a: dict = field(default_factory=dict)   # name -> [n, 10] arrays (64 Hz from start_tick)
    smokes: list = field(default_factory=list)  # (x, y, z, tick0, tick1)
    shots: list = field(default_factory=list)   # (tick, player_index)
    hurts: list = field(default_factory=list)   # (tick, attacker_index, victim_index, health damage capped at HP)
    plant: dict | None = None         # {tick, x, y, z, site, pid}
    bomb_end: tuple | None = None     # ('defused'|'exploded', tick)
    defuse_pid: int | None = None
    bomb_state: np.ndarray | None = None   # [n] index into C.BOMB_STATES
    bomb_pos: np.ndarray | None = None     # [n, 3]

    @property
    def n(self) -> int:
        return self.last_tick - self.start_tick + 1

    def t_of(self, idx):
        return np.asarray(idx) / C.TICK_RATE

    def side_mask(self, side: str) -> np.ndarray:
        return self.team == side


def _flash_remaining(fd: np.ndarray) -> np.ndarray:
    """flash_duration is the duration of the latest flash, held until it ends, so remaining blind time is
    duration - time since the value was set (0 when not flashed)."""
    n, p = fd.shape
    out = np.zeros_like(fd, dtype=np.float32)
    for j in range(p):
        f = fd[:, j]
        onset = np.zeros(n, dtype=np.int64)
        ch = np.concatenate([[True], f[1:] != f[:-1]])
        idx = np.where(ch, np.arange(n), 0)
        onset = np.maximum.accumulate(idx)
        rem = f - (np.arange(n) - onset) / C.TICK_RATE
        out[:, j] = np.where(f > 0, np.clip(rem, 0, None), 0)
    return out


def load_match(match_id: str, rounds_df=None, skip_missing: bool = True) -> list[Round]:
    rdf = rounds_df if rounds_df is not None else L.rounds(match_id)
    ev = L.load_events(match_id)
    df = L.load_ticks(match_id, columns=COLS, drop_missing=True)
    weapons = C.weapons()
    shot_ids = {int(k) for k, v in weapons.items() if v["category"] in C.SHOT_CATEGORIES}
    out = []
    for r in rdf.itertuples():
        if skip_missing and r.n_missing_live > 0:
            continue
        if r.end_tick <= r.start_tick:
            continue
        pids = np.array(sorted(r.teams.keys()))
        if len(pids) != 10:
            continue
        sub = df.filter((pl.col("round_idx") == r.round_idx) & (pl.col("tick") >= r.start_tick)
                        & pl.col("player_id").is_in([int(p) for p in pids]))
        n = r.last_tick - r.start_tick + 1
        if sub.height != n * 10 or sub["player_id"].n_unique() != 10:
            continue
        sub = sub.sort(["tick", "player_id"])
        a = {}
        for c in COLS:
            col = sub[c]
            if col.dtype == pl.Boolean:
                arr = col.fill_null(False).to_numpy().astype(bool)
            else:
                arr = col.fill_null(0).to_numpy().astype(np.float64 if c.startswith(("pos", "vel")) else np.float32)
            a[c] = arr.reshape(n, 10)
        a["active_weapon_id"] = a["active_weapon_id"].astype(np.int64)
        a["flash"] = _flash_remaining(a["flash_duration"])
        a["ducking"] = a["duck_amount"] >= C.DUCK_THRESHOLD
        rd = Round(match_id, int(r.round_idx), int(r.start_tick), int(r.end_tick), int(r.last_tick),
                   r.winner if r.winner in ("T", "CT") else None, pids,
                   np.array([r.teams[int(p)] for p in pids]), a)
        pid_index = {int(p): i for i, p in enumerate(pids)}
        e = ev[ev.round_idx == r.round_idx]
        # smokes
        det = e[e.event == "smokegrenade_detonate"]
        exp = e[e.event == "smokegrenade_expired"]
        for s in det.itertuples():
            t0 = int(s.tick)
            cand = exp[(exp.entity_id == s.entity_id) & (exp.tick >= t0)]
            t1 = int(cand.tick.iloc[0]) if len(cand) else t0 + int(C.SMOKE_MAX_S * C.TICK_RATE)
            t1 = min(t1, t0 + int(C.SMOKE_MAX_S * C.TICK_RATE))
            rd.smokes.append((float(s.event_x), float(s.event_y), float(s.event_z), t0, t1))
        # shots (audible weapon_fire)
        wf = e[(e.event == "weapon_fire") & (e.tick >= r.start_tick) & (e.tick <= r.last_tick)]
        for s in wf.itertuples():
            if s.weapon_id is not None and not (isinstance(s.weapon_id, float) and np.isnan(s.weapon_id)) \
                    and int(s.weapon_id) in shot_ids and int(s.player_id) in pid_index:
                rd.shots.append((int(s.tick), pid_index[int(s.player_id)]))
        # health damage between opposite teams (the knowledge model's 'damage the team dealt')
        ph = e[(e.event == "player_hurt") & (e.tick >= r.start_tick) & (e.tick <= r.last_tick)]
        for h in ph.itertuples():
            if h.attacker_id is None or h.attacker_id is pd.NA or (isinstance(h.attacker_id, float) and np.isnan(h.attacker_id)):
                continue
            ai, vi = pid_index.get(int(h.attacker_id)), pid_index.get(int(h.player_id))
            if ai is None or vi is None or rd.team[ai] == rd.team[vi]:
                continue
            ti = int(h.tick) - r.start_tick
            hp_before = float(a["health"][max(ti - 1, 0), vi])
            dmg = min(float(0 if h.dmg_health is None or h.dmg_health is pd.NA else h.dmg_health), hp_before)
            if dmg > 0:
                rd.hurts.append((int(h.tick), ai, vi, dmg))
        # bomb
        pe = e[e.event == "bomb_planted"]
        if len(pe):
            p0 = pe.iloc[0]
            rd.plant = dict(tick=int(p0.tick), x=float(p0.player_x), y=float(p0.player_y), z=float(p0.player_z),
                            site=str(p0.site).replace("Bombsite", ""), pid=int(p0.player_id))
        be = e[e.event.isin(["bomb_defused", "bomb_exploded"])]
        if len(be):
            b0 = be.iloc[0]
            rd.bomb_end = ("defused" if b0.event == "bomb_defused" else "exploded", int(b0.tick))
            if b0.event == "bomb_defused":
                rd.defuse_pid = int(b0.player_id)
        _bomb_timeline(rd, e)
        out.append(rd)
    return out


def _bomb_timeline(rd: Round, e) -> None:
    n = rd.n
    ticks = rd.start_tick + np.arange(n)
    state = np.zeros(n, dtype=np.int64)
    pos = np.zeros((n, 3), dtype=np.float64)
    hb = rd.a["has_bomb"] & rd.a["player_alive"]
    carried = hb.any(axis=1)
    carrier = np.argmax(hb, axis=1)
    P = np.stack([rd.a["pos_x"], rd.a["pos_y"], rd.a["pos_z"]], axis=-1)
    state[carried] = C.BOMB_STATES.index("carried")
    pos[carried] = P[np.arange(n), carrier][carried]
    # dropped: not carried and not planted -> last known position (drop event or last carrier position)
    drops = e[e.event == "bomb_dropped"]
    last = None
    dpos = {int(d.tick): (float(d.player_x), float(d.player_y), float(d.player_z)) for d in drops.itertuples()}
    drop_ticks = sorted(dpos)
    di = 0
    for i in range(n):
        while di < len(drop_ticks) and drop_ticks[di] <= ticks[i]:
            last = dpos[drop_ticks[di]]
            di += 1
        if carried[i]:
            last = tuple(pos[i])
        elif last is not None:
            state[i] = C.BOMB_STATES.index("dropped")
            pos[i] = last
    if rd.plant is not None:
        pm = ticks >= rd.plant["tick"]
        state[pm] = C.BOMB_STATES.index("planted")
        pos[pm] = (rd.plant["x"], rd.plant["y"], rd.plant["z"])
        if rd.bomb_end is not None:
            em = ticks >= rd.bomb_end[1]
            state[em] = C.BOMB_STATES.index(rd.bomb_end[0])
    rd.bomb_state = state
    rd.bomb_pos = pos


def world_at(rd: Round, i: int) -> dict:
    """The CONTRACTS `world` object for tick index i of a round (used for fixtures and examples)."""
    a = rd.a
    players = []
    for j, pid in enumerate(rd.pids):
        players.append(dict(
            pid=int(pid), team=str(rd.team[j]),
            x=float(a["pos_x"][i, j]), y=float(a["pos_y"][i, j]), z=float(a["pos_z"][i, j]),
            vx=float(a["vel_x"][i, j]), vy=float(a["vel_y"][i, j]), vz=float(a["vel_z"][i, j]),
            yaw=float(a["yaw"][i, j]), pitch=float(a["pitch"][i, j]),
            hp=int(a["health"][i, j]), armor=int(a["armor_value"][i, j]), helmet=bool(a["has_helmet"][i, j]),
            weapon_id=int(a["active_weapon_id"][i, j]), alive=bool(a["player_alive"][i, j]),
            has_bomb=bool(a["has_bomb"][i, j]), has_defuser=bool(a["has_defuser"][i, j]),
            flash=float(a["flash"][i, j]), flash_total=float(a["flash_duration"][i, j]) if a["flash"][i, j] > 0 else 0.0,
            ducking=bool(a["ducking"][i, j]), walking=bool(a["walk"][i, j]),
            scoped=bool(a["is_scoped"][i, j]), grounded=bool(a["grounded"][i, j]),
        ))
    st = C.BOMB_STATES[int(rd.bomb_state[i])]
    bomb = dict(state=st, x=float(rd.bomb_pos[i, 0]), y=float(rd.bomb_pos[i, 1]), z=float(rd.bomb_pos[i, 2]),
                site=(rd.plant["site"] if rd.plant and st in ("planted", "defused", "exploded") else None),
                planted_t=((rd.plant["tick"] - rd.start_tick) / C.TICK_RATE if rd.plant and st in ("planted", "defused", "exploded") else None))
    return dict(t=i / C.TICK_RATE, bomb=bomb, players=players)


def active_smokes(rd: Round, tick: int) -> list[tuple[float, float, float]]:
    return [(x, y, z) for (x, y, z, t0, t1) in rd.smokes if t0 <= tick < t1]
