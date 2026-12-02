"""Loaders for the downloaded de_dust2 Parquet data (see docs/DATA.md).

Memory/speed: a match is ~0.9-1.4M rows (ticks x 10 players). states.parquet is ~34 columns
(~0.5 GB as polars in RAM, 14-25 MB on disk); actions adds ~17 columns. Reading + joining one
match with polars takes about 1 s; pass `columns=` to read only what you need (projection is
applied at read time). Prefer polars for bulk work; `pandas=True` converts at the end.
"""
from __future__ import annotations

import json
import os
from functools import lru_cache

import pandas as pd
import polars as pl

DATA_DIR = os.environ.get("CS2_HF_DIR", "/home/user/cs2-data/hf")
MAP = "de_dust2"
KEYS = ["tick", "player_id", "round_idx"]
TEAM_NAME = {2: "T", 3: "CT"}


def _p(match_id: str, kind: str, root: str | None = None) -> str:
    root = root or DATA_DIR
    d = "annotations" if kind == "visibility" else "labels"
    return os.path.join(root, d, f"map={MAP}", f"match={match_id}", f"{kind}.parquet")


@lru_cache(maxsize=None)
def _splits(root: str) -> dict[str, str]:
    m = pd.read_parquet(os.path.join(root, "releases/1k/matches.parquet"))
    return dict(zip(m.match_id, m.split))


def list_matches(split: str | None = None, root: str | None = None) -> pd.DataFrame:
    """DataFrame(match_id, split, n_rounds, has_visibility) for every downloaded Dust2 match.

    split in {'train','val','test','extra'} or None for all. Sorted by match_id.
    """
    root = root or DATA_DIR
    sp = _splits(root)
    base = os.path.join(root, "labels", f"map={MAP}")
    rows = []
    for name in sorted(os.listdir(base)):
        mid = name[len("match="):]
        if not all(os.path.exists(_p(mid, k, root)) for k in ("states", "actions", "events")):
            continue
        s = sp.get(mid, "extra")
        if split is not None and s != split:
            continue
        ev = pd.read_parquet(_p(mid, "events", root), columns=["event"])
        rows.append((mid, s, int((ev.event == "round_end").sum()), os.path.exists(_p(mid, "visibility", root))))
    return pd.DataFrame(rows, columns=["match_id", "split", "n_rounds", "has_visibility"])


def load_ticks(match_id: str, columns: list[str] | None = None, pandas: bool = False, root: str | None = None,
               drop_missing: bool = False):
    """states joined with actions on (tick, player_id, round_idx). Polars DataFrame by default.

    `columns` may mix state and action columns; keys are always included.
    drop_missing=True removes rows whose player entity is missing (all fields null, e.g. a phantom
    player_id 10 or a disconnected player); default False keeps the raw rows. See rounds().n_missing_rows.
    """
    st = pl.read_parquet(_p(match_id, "states", root))
    ac = pl.read_parquet(_p(match_id, "actions", root))
    if columns is not None:
        want = set(columns)
        st = st.select([c for c in st.columns if c in KEYS or c in want])
        ac = ac.select([c for c in ac.columns if c in KEYS or c in want])
    if len(ac.columns) > len(KEYS):
        df = st.join(ac, on=KEYS, how="left", maintain_order="left")
    else:
        df = st
    if drop_missing:
        pos = pl.read_parquet(_p(match_id, "states", root), columns=KEYS + ["pos_x"]).filter(pl.col("pos_x").is_null()).select(KEYS)
        df = df.join(pos, on=KEYS, how="anti")
    df = df.sort(["round_idx", "tick", "player_id"])
    return df.to_pandas() if pandas else df


def load_events(match_id: str, root: str | None = None) -> pd.DataFrame:
    return pd.read_parquet(_p(match_id, "events", root))


def load_visibility(match_id: str, root: str | None = None):
    p = _p(match_id, "visibility", root)
    return pd.read_parquet(p) if os.path.exists(p) else None


def rounds(match_id: str, root: str | None = None) -> pd.DataFrame:
    """Per-round table.

    columns: round_idx, first_tick (first tick in states; for round_idx>0 this is round_start, i.e. it
    INCLUDES the ~20 s freeze time; only the first round of a match starts at freeze end),
    start_tick (round_freeze_end event tick = live start, what the contract calls start_tick),
    end_tick (the round_end event with tick > start_tick and a winner: winner decided; the spurious
    winner-less round_end events at round_start are ignored), last_tick (last tick present in states; the
    post-round period up to round_officially_ended is included), n_ticks (= last_tick-start_tick+1),
    winner ('T'/'CT'),
    reason, plant_site ('A'/'B'/None; first plant of the round), plant_tick, bomb_end ('defused'/
    'exploded'/None), bomb_end_tick, t_score, ct_score (score at round start), n_missing_rows (rows of the
    10 team players whose pos/health are null because the entity is missing; phantom player ids such as 10 are
    not counted), n_missing_live (the same, restricted to tick >= start_tick; freeze-time nulls do not count), teams (dict player_id -> 'T'/'CT' for that round).
    Note round_idx is NOT always contiguous (some rounds are dropped from the dataset, some matches start at 1).
    """
    ev = load_events(match_id, root)
    st = pl.read_parquet(_p(match_id, "states", root), columns=["tick", "player_id", "round_idx", "team_num", "t_score", "ct_score", "pos_x"])
    agg = st.group_by("round_idx").agg(
        first_tick=pl.col("tick").min(), last_tick=pl.col("tick").max(),
        t_score=pl.col("t_score").first(), ct_score=pl.col("ct_score").first(),
    ).sort("round_idx").to_pandas()
    # Team = most frequent valid team_num (2/3) per (round, player). team_num is occasionally null or 0
    # for a few ticks / a whole round for a player whose entity is missing, so the first tick is not safe.
    valid = st.filter(pl.col("team_num").is_in([2, 3])).group_by(["round_idx", "player_id", "team_num"]).len()
    valid = valid.sort("len", descending=True).unique(subset=["round_idx", "player_id"], keep="first").to_pandas()
    teams = {r: {int(p): TEAM_NAME[int(t)] for p, t in zip(g.player_id, g.team_num)} for r, g in valid.groupby("round_idx")}

    # null-position rows, counted only for the 10 players of the round's teams (a phantom entity such as
    # player_id 10 is not a team player and is ignored)
    nulls = st.filter(pl.col("pos_x").is_null()).select(["round_idx", "player_id", "tick"]).to_pandas()
    nulls_by_round = {r: g for r, g in nulls.groupby("round_idx")}

    out = []
    for _, r in agg.iterrows():
        ri = int(r.round_idx)
        e = ev[ev.round_idx == ri]
        fe = e[e.event == "round_freeze_end"]
        start = int(fe.tick.iloc[0]) if len(fe) else int(r.first_tick)
        # The first round_end of a round is sometimes a spurious winner-less event at/before round_start;
        # the real one is the first with tick > start_tick and a winner.
        re_ = e[(e.event == "round_end") & (e.tick > start) & e.winner.notna()]
        if len(re_) == 0:
            re_ = e[(e.event == "round_end") & (e.tick > start)]
        ng = nulls_by_round.get(ri)
        if ng is not None:
            ng = ng[ng.player_id.isin(list(teams[ri].keys()))]
        n_miss = int(len(ng)) if ng is not None else 0
        n_miss_live = int((ng.tick >= start).sum()) if ng is not None else 0
        wn = re_.winner.iloc[0] if len(re_) else None
        rs = re_.reason.iloc[0] if len(re_) else None
        pl_ = e[e.event == "bomb_planted"]
        bd = e[e.event.isin(["bomb_defused", "bomb_exploded"])]
        out.append(dict(
            round_idx=ri, first_tick=int(r.first_tick), start_tick=start,
            end_tick=int(re_.tick.iloc[0]) if len(re_) else int(r.last_tick),
            last_tick=int(r.last_tick), n_ticks=int(r.last_tick - start + 1),
            winner=str(wn) if pd.notna(wn) else None,
            reason=str(rs) if pd.notna(rs) else None,
            plant_site=(str(pl_.site.iloc[0]).replace("Bombsite", "") if len(pl_) else None),
            plant_tick=int(pl_.tick.iloc[0]) if len(pl_) else None,
            bomb_end=({"bomb_defused": "defused", "bomb_exploded": "exploded"}[bd.event.iloc[0]] if len(bd) else None),
            bomb_end_tick=int(bd.tick.iloc[0]) if len(bd) else None,
            t_score=int(r.t_score), ct_score=int(r.ct_score), n_missing_rows=n_miss, n_missing_live=n_miss_live, teams=teams[ri],
        ))
    return pd.DataFrame(out)
