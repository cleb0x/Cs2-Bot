"""Sanity statistics over all downloaded Dust2 matches; prints JSON (used for docs/DATA.md).

    python -m cs2bot.data.sanity > "$CS2BOT_DATA/processed/sanity.json"
"""
from __future__ import annotations

import json
import sys
from collections import Counter, defaultdict

import numpy as np
import polars as pl

from . import load as L

X0, Y0, SC, SZ = -2476.0, 3239.0, 4.4, 1024
BOUNDS = (X0, X0 + SZ * SC, Y0 - SZ * SC, Y0)  # xmin, xmax, ymin, ymax


def check_match(mid: str) -> dict:
    d = L.load_ticks(mid)
    r = L.rounds(mid)
    n = d.height
    per_tick = d.group_by(["round_idx", "tick"]).agg(n=pl.len(), nu=pl.col("player_id").n_unique(),
                                                    nt=(pl.col("team_num").fill_null(-1) == 2).sum(), nc=(pl.col("team_num").fill_null(-1) == 3).sum(),
                                                    nnull=pl.col("pos_x").is_null().sum())
    # contiguity: ticks per round == last-first+1
    contig = d.group_by("round_idx").agg(a=pl.col("tick").min(), b=pl.col("tick").max(), k=pl.col("tick").n_unique())
    bad_contig = contig.filter(pl.col("b") - pl.col("a") + 1 != pl.col("k")).height
    st = pl.read_parquet(L._p(mid, "states"), columns=["tick", "player_id", "round_idx"])
    ac = pl.read_parquet(L._p(mid, "actions"), columns=["tick", "player_id", "round_idx"])
    keys_equal = st.equals(ac)
    alive = d.filter(pl.col("player_alive"))
    out = dict(
        match_id=mid, rows=n, rounds=r.shape[0], ticks=per_tick.height,
        ticks_not_10_rows=per_tick.filter(pl.col("n") != 10).height,
        ticks_not_10_unique_players=per_tick.filter(pl.col("nu") != 10).height,
        ticks_team_not_5_5=per_tick.filter((pl.col("nt") != 5) | (pl.col("nc") != 5)).height,
        ticks_with_missing_player_rows=per_tick.filter(pl.col("nnull") > 0).height,
        ticks_team_not_5_5_and_no_missing=per_tick.filter(((pl.col("nt") != 5) | (pl.col("nc") != 5)) & (pl.col("nnull") == 0)).height,
        rounds_with_missing_rows=int((r.n_missing_rows > 0).sum()),
        rounds_with_incomplete_team_map=int(sum(len(t) != 10 for t in r.teams)),
        round_idx_list=[int(x) for x in r.round_idx],
        n_round_end_events=int((L.load_events(mid).event == "round_end").sum()),
        rounds_noncontiguous=bad_contig, states_actions_keys_equal=bool(keys_equal),
        pos_out_of_bounds=int(d.filter((pl.col("pos_x") < BOUNDS[0]) | (pl.col("pos_x") > BOUNDS[1]) | (pl.col("pos_y") < BOUNDS[2]) | (pl.col("pos_y") > BOUNDS[3])).height),
        pos_nan=int(d.select(pl.col("pos_x").is_null() | pl.col("pos_x").is_nan()).sum().item()),
        hp_min=int(d["health"].min()), hp_max=int(d["health"].max()), null_rows=int(d["pos_x"].is_null().sum()),
        armor_max=int(d["armor_value"].max()),
        alive_with_hp0=alive.filter(pl.col("health") == 0).height,
        dead_with_hp_gt0=d.filter(~pl.col("player_alive") & (pl.col("health") > 0)).height,
        z_min=float(d["pos_z"].min()), z_max=float(d["pos_z"].max()),
        start_eq_freeze_end=None, winners=r.winner.value_counts().to_dict(), reasons=r.reason.value_counts().to_dict(),
        plants=r.plant_site.value_counts().to_dict(), bomb_end=r.bomb_end.value_counts().to_dict(),
        
    )
    ev = L.load_events(mid)
    out["freeze_ticks"] = [int(x) for x in (r.start_tick - r.first_tick)]
    out["round_live_s"] = [round(float(x), 1) for x in (r.end_tick - r.start_tick) / 64]
    out["post_round_ticks"] = [int(x) for x in (r.last_tick - r.end_tick)]
    # teams: constant within a round? (team_num per player per round)
    tn = d.group_by(["round_idx", "player_id"]).agg(k=pl.col("team_num").n_unique()).filter(pl.col("k") > 1).height
    out["team_changes_within_round"] = tn
    # team of each player per round -> list of round idx where mapping changes vs previous round
    prev = None; swaps = []
    for ri, t in zip(r.round_idx, r.teams):
        if prev is not None and t != prev:
            same = sum(prev.get(p) == t.get(p) for p in t)
            swaps.append((int(ri), "full_swap" if same == 0 else f"partial({same})"))
        prev = t
    out["team_changes"] = swaps
    out["round_idx_eq_score_sum"] = bool(all(int(a) == int(b) + int(c) for a, b, c in zip(r.round_idx, r.t_score, r.ct_score)))
    return out


def main(argv=None):
    import argparse
    argparse.ArgumentParser(description="Sanity statistics over all downloaded Dust2 matches; JSON on stdout, progress on stderr (~12 min).").parse_args(argv)
    ms = L.list_matches()
    res = []
    for i, row in ms.iterrows():
        o = check_match(row.match_id); o["split"] = row.split; res.append(o)
        print(i, row.match_id, file=sys.stderr, flush=True)
    json.dump(res, sys.stdout, default=str)


if __name__ == "__main__":
    main()
