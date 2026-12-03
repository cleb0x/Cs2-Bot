"""Pro round-outcome reference for the simulator scorecard -> web/data/sim/pro_reference.json.

    python tools/sim_pro_reference.py      (about 3 minutes; reads the dataset through cs2bot.data.load: $CS2_HF_DIR, default $CS2BOT_DATA/hf, cs2bot/paths.py)
    python tools/sim_pro_reference.py --economy-only   (only refresh the 'economy' block, 10 s)

Rounds: the 40 annotated 1k matches (train/val/test), the valid rounds of cs2bot.stats.common.valid_rounds (803).
'full_buy' = both teams have at least 4 players with armor and a rifle or sniper in the inventory 1 s after freeze end
(common.full_buy_flags, the one definition every stats builder uses); 'other' = the rest (pistol, eco, force, half buys).
Durations are live time (freeze end -> round_end). Live time has no tactical pauses: rounds without a plant end by
115 s (the round clock); rounds longer than that had a plant (40 s bomb timer).
Deaths per round: every death of a team player from freeze end to the round_end tick, split at the bomb_planted tick;
the bomb's blast lands 2-61 ticks after bomb_exploded, which is also the round_end tick, so C4 deaths are counted apart
(c4_deaths_per_round: deaths without an attacker within 2 s after bomb_exploded). Trades: an opposite-team kill in the
live window whose killer is killed by a teammate of the victim within 5 s (cs2bot/stats/build_comms.py pro_trades).
'economy' = the economy reference over ALL rounds of the 40 matches (cs2bot.stats.build_economy.pro_reference: buy class
mix by round and side, win rate by buy matchup, money, saves, drops, rounds per match, pistol conversion); the match
runner (tools/simulate_match.mjs) and the scorecard compare simulated matches with it.
"""
import json
import sys
from collections import Counter
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from cs2bot.data import load  # noqa: E402
from cs2bot.stats import common as SC  # noqa: E402

C4_WINDOW = 128   # ticks after bomb_exploded in which a death without an attacker is the blast
PHASE_BINS = [0, 20, 45, 75]   # s since freeze end: the position heatmap phases
TRADE_WINDOW = 5 * 64   # ticks: the killer is killed by a teammate of the victim within 5 s (build_comms.pro_trades)


def quant(a):
    a = np.asarray(a, dtype=float)
    if not len(a):
        return None
    q = np.percentile(a, [10, 25, 50, 75, 90])
    return {"p10": round(q[0], 1), "p25": round(q[1], 1), "p50": round(q[2], 1), "p75": round(q[3], 1), "p90": round(q[4], 1),
            "mean": round(float(a.mean()), 1), "n": int(len(a))}


def economy_block():
    from cs2bot.stats import build_economy
    return build_economy.pro_reference()


def main():
    p = ROOT / "web/data/sim/pro_reference.json"
    if "--economy-only" in sys.argv:
        out = json.loads(p.read_text())
        out["economy"] = economy_block()
        p.write_text(json.dumps(out, indent=1))
        print(json.dumps(out["economy"], indent=1)[:2000])
        return
    ms = load.list_matches()
    ms = ms[ms["split"].isin(["train", "val", "test"])]
    groups = {g: {"reasons": Counter(), "t_win": 0, "n": 0, "dur": [], "sites": Counter(), "plant_t": [],
                  "pre": Counter(), "post": Counter(), "c4": Counter(), "dur_noplant": [],
                  "trades": {"T": [0, 0], "CT": [0, 0]},
                  "phase": {"T": [0, 0, 0, 0], "CT": [0, 0, 0, 0]}, "first_kill": [], "alive_at_plant": []} for g in SC.GROUPS}
    for mid in ms["match_id"].tolist():
        rounds = SC.valid_rounds(mid)
        fb = SC.full_buy_flags(mid, rounds)
        ev = load.load_events(mid)
        de = ev[ev.event == "player_death"]
        bx = ev[ev.event == "bomb_exploded"]
        for row in rounds.to_dict("records"):
            ri = row["round_idx"]
            d = de[(de.round_idx == ri) & (de.tick >= row["start_tick"])]
            plant = row["plant_tick"] if isinstance(row["plant_site"], str) else None
            pre, post, c4 = Counter(), Counter(), Counter()
            phase = {"T": [0, 0, 0, 0], "CT": [0, 0, 0, 0]}
            first = None
            for x in d.itertuples():
                team = row["teams"].get(int(x.player_id))
                if team is None:
                    continue
                if x.tick <= row["end_tick"]:
                    t = (x.tick - row["start_tick"]) / 64
                    first = t if first is None else min(first, t)
                    if plant is not None and x.tick >= plant:
                        post[team] += 1
                    else:
                        pre[team] += 1
                        phase[team][sum(t >= b for b in PHASE_BINS[1:])] += 1
            # trades (cs2bot/stats/build_comms.py pro_trades): an opposite-team kill in the live window whose killer is
            # killed by a teammate of the victim within 5 s
            ks = [(int(x.tick), int(x.player_id), int(x.attacker_id)) for x in d[d.tick <= row["end_tick"]].itertuples()
                  if not pd.isna(x.attacker_id) and int(x.player_id) in row["teams"] and int(x.attacker_id) in row["teams"]
                  and row["teams"][int(x.player_id)] != row["teams"][int(x.attacker_id)]]
            trades = {"T": [0, 0], "CT": [0, 0]}
            for (tk, v, a) in ks:
                side = row["teams"][v]
                trades[side][0] += 1
                trades[side][1] += int(any(v2 == a and 0 < t2 - tk <= TRADE_WINDOW and row["teams"].get(a2) == side for (t2, v2, a2) in ks))
            for b in bx[bx.round_idx == ri].itertuples():
                for x in d[(d.tick >= b.tick) & (d.tick <= b.tick + C4_WINDOW) & d.attacker_id.isna()].itertuples():
                    team = row["teams"].get(int(x.player_id))
                    if team is not None and x.tick > row["end_tick"]:
                        c4[team] += 1
            for g in SC.GROUPS:
                if not SC.in_group(g, fb[ri]):
                    continue
                G = groups[g]
                G["n"] += 1
                G["t_win"] += row["winner"] == "T"
                G["reasons"][row["reason"]] += 1
                G["dur"].append((row["end_tick"] - row["start_tick"]) / 64)
                if plant is None:
                    G["dur_noplant"].append((row["end_tick"] - row["start_tick"]) / 64)
                else:
                    G["sites"][row["plant_site"]] += 1
                    G["plant_t"].append((plant - row["start_tick"]) / 64)
                G["pre"].update(pre); G["post"].update(post); G["c4"].update(c4)
                for side in ("T", "CT"):
                    G["trades"][side][0] += trades[side][0]; G["trades"][side][1] += trades[side][1]
                    G["phase"][side] = [a + b for a, b in zip(G["phase"][side], phase[side])]
                if first is not None:
                    G["first_kill"].append(first)
                if plant is not None:
                    G["alive_at_plant"].append((5 - pre["T"], 5 - pre["CT"]))
    out = {"version": 1, "source": "tools/sim_pro_reference.py (40 annotated 1k matches, train/val/test)",
           "definition": __doc__.strip().splitlines()[5:], "groups": {}}
    for g, G in groups.items():
        n = G["n"]
        npl = sum(G["sites"].values())
        pt = np.asarray(G["plant_t"])
        out["groups"][g] = {
            "rounds": n, "t_win": round(G["t_win"] / n, 3),
            "reasons": {k: round(v / n, 3) for k, v in sorted(G["reasons"].items())},
            "plant_rate": round(npl / n, 3), "site_split": {s: round(G["sites"][s] / max(1, npl), 3) for s in ("A", "B")},
            "duration": quant(G["dur"]), "plant_t": quant(G["plant_t"]),
            "plant_after_90s": round(float((pt > 90).mean()), 3) if len(pt) else None,
            "share_over_120s": round(float(np.mean(np.asarray(G["dur"]) > 120)), 3),
            "max_duration_without_plant": round(max(G["dur_noplant"]), 2) if G["dur_noplant"] else None,
            "deaths_per_round": {"pre_plant": {s: round(G["pre"][s] / n, 3) for s in ("T", "CT")},
                                 "post_plant": {s: round(G["post"][s] / n, 3) for s in ("T", "CT")},
                                 "total": round((sum(G["pre"].values()) + sum(G["post"].values())) / n, 3)},
            "c4_deaths_per_round": {s: round(G["c4"][s] / n, 4) for s in ("T", "CT")},
            # round flow (tools/sim_timeline.mjs): deaths before the plant by phase 0-20 / 20-45 / 45-75 / 75+ s,
            # the first kill, players alive at the plant
            "deaths_by_phase": {s: [round(v / n, 3) for v in G["phase"][s]] for s in ("T", "CT")},
            "first_kill_p50": round(float(np.median(G["first_kill"])), 1) if G["first_kill"] else None,
            "alive_at_plant": {s: round(float(np.mean([a[i] for a in G["alive_at_plant"]])), 2) for i, s in enumerate(("T", "CT"))} if G["alive_at_plant"] else None,
            "trades": {"window_s": TRADE_WINDOW / 64, **{s: {"deaths": G["trades"][s][0], "traded": G["trades"][s][1],
                                                             "rate": round(G["trades"][s][1] / max(1, G["trades"][s][0]), 4)} for s in ("T", "CT")}},
        }
    out["economy"] = economy_block()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(out, indent=1))
    print(json.dumps({g: {k: v for k, v in G.items() if k != "economy"} for g, G in out["groups"].items()}, indent=1))


if __name__ == "__main__":
    main()
