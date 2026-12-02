"""Pro round-outcome reference for the simulator scorecard -> web/data/sim/pro_reference.json.

    /home/user/cs2-venv/bin/python tools/sim_pro_reference.py      (about 3 minutes; needs /home/user/cs2-data/hf)
    /home/user/cs2-venv/bin/python tools/sim_pro_reference.py --economy-only   (only refresh the 'economy' block, 10 s)

Rounds: the 40 annotated 1k matches (train/val/test), every round with a winner and end_tick > start_tick
(799 rounds). 'full_buy' = both teams have at least 4 players with armor and a rifle or sniper in the inventory
1 s after freeze end (364 rounds); 'other' = the rest (pistol, eco, force, half buys). Durations are live time
(freeze end -> round_end); live time has no tactical pauses (rounds without a plant end by 115 s; longer rounds had a plant).
'economy' = the economy reference over ALL rounds of the 40 matches (cs2bot.stats.build_economy.pro_reference: buy class
mix by round and side, win rate by buy matchup, money, saves, drops, rounds per match, pistol conversion); the match
runner (tools/simulate_match.mjs) and the scorecard compare simulated matches with it.
"""
import json
import sys
from collections import Counter
from pathlib import Path

import numpy as np
import polars as pl

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from cs2bot.data import load  # noqa: E402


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
    weapons = json.loads((ROOT / "web/assets/weapons.json").read_text())
    prim = {int(k) for k, v in weapons.items() if v["category"] in ("rifle", "sniper")}
    ms = load.list_matches()
    ms = ms[ms["split"].isin(["train", "val", "test"])]
    groups = {g: {"reasons": Counter(), "t_win": 0, "n": 0, "dur": [], "sites": Counter(), "plant_t": []} for g in ("all", "full_buy", "other")}
    for mid in ms["match_id"].tolist():
        rounds = load.rounds(mid)
        st = load.load_ticks(mid, columns=["tick", "player_id", "round_idx", "inventory_ids", "armor_value"])
        for row in rounds.to_dict("records"):
            if row["winner"] is None or not (row["end_tick"] > row["start_tick"]):
                continue
            t = st.filter((pl.col("round_idx") == row["round_idx"]) & (pl.col("tick") == row["start_tick"] + 64))
            full = Counter()
            for q in t.to_dicts():
                team = row["teams"].get(q["player_id"])
                if team and (q["armor_value"] or 0) > 0 and any(int(i) in prim for i in (q["inventory_ids"] or [])):
                    full[team] += 1
            g2 = "full_buy" if full["T"] >= 4 and full["CT"] >= 4 else "other"
            for g in ("all", g2):
                G = groups[g]
                G["n"] += 1
                G["t_win"] += row["winner"] == "T"
                G["reasons"][row["reason"]] += 1
                G["dur"].append((row["end_tick"] - row["start_tick"]) / 64)
                if isinstance(row["plant_site"], str):
                    G["sites"][row["plant_site"]] += 1
                    G["plant_t"].append((row["plant_tick"] - row["start_tick"]) / 64)
    out = {"version": 1, "source": "tools/sim_pro_reference.py (40 annotated 1k matches, train/val/test)",
           "definition": __doc__.strip().splitlines()[3:7], "groups": {}}
    for g, G in groups.items():
        n = G["n"]
        npl = sum(G["sites"].values())
        out["groups"][g] = {
            "rounds": n, "t_win": round(G["t_win"] / n, 3),
            "reasons": {k: round(v / n, 3) for k, v in sorted(G["reasons"].items())},
            "plant_rate": round(npl / n, 3), "site_split": {s: round(G["sites"][s] / max(1, npl), 3) for s in ("A", "B")},
            "duration": quant(G["dur"]), "plant_t": quant(G["plant_t"]),
            "share_over_120s": round(float(np.mean(np.asarray(G["dur"]) > 120)), 3),
        }
    out["economy"] = economy_block()
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(out, indent=1))
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
