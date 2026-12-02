"""Export ~24 diverse val/test rounds to web/data/replays/ (format: docs/CONTRACTS.md 'Replays').

    python -m cs2bot.data.export_replays [--out web/data/replays] [--n 24] [--max-mb 15]

16 Hz = every 4th tick (64 Hz source). Frame i is tick start_tick + 4*i. Each frame's `firing`
flag is OR-ed over the 4 source ticks it covers (so single shots are not lost). The replay runs
from round_freeze_end to round_end + TAIL_S seconds (capped at the last tick in the data).
"""
from __future__ import annotations

import argparse
import json
import os
import random

import numpy as np
import polars as pl

from cs2bot.attribution import ATTRIBUTION
from . import load as L

HZ_SRC, STEP = 64, 4
HZ = HZ_SRC // STEP
TAIL_S = 3.0
EVENT_MAP = {
    "weapon_fire": "fire", "player_death": "kill", "player_hurt": "hurt",
    "smokegrenade_detonate": "smoke", "smokegrenade_expired": "smoke_end",
    "flashbang_detonate": "flash", "hegrenade_detonate": "he",
    "inferno_startburn": "molotov", "inferno_expire": "molotov_end",
    "bomb_planted": "plant", "bomb_defused": "defuse", "bomb_exploded": "explode",
    "bomb_dropped": "bomb_drop", "bomb_pickup": "bomb_pickup",
}
FLAG = dict(alive=1, firing=2, scoped=4, ducking=8, has_bomb=16, has_defuser=32, flashed=64, walking=128, reloading=256)


def _i(x):
    return int(round(float(x)))


def export_round(match_id: str, ri: int, rrow, ticks: pl.DataFrame, ev, places: list[str], split: str) -> dict:
    start = int(rrow.start_tick)
    stop = min(int(rrow.last_tick), int(rrow.end_tick) + int(TAIL_S * HZ_SRC))
    n = (stop - start) // STEP + 1
    d = ticks.filter((pl.col("round_idx") == ri) & (pl.col("tick") <= stop) & (pl.col("tick") >= start)).with_columns(
        fi=(pl.col("tick") - start) // STEP, sample=((pl.col("tick") - start) % STEP == 0))
    # firing OR-ed over the window; everything else sampled at the window's first tick
    fire = d.group_by(["player_id", "fi"]).agg(fire=pl.col("fire").any(), walk=pl.col("walk").any())
    d = d.filter(pl.col("sample")).join(fire, on=["player_id", "fi"], suffix="_w").sort(["player_id", "fi"])
    pidx = {p: i for i, p in enumerate(places)}
    tracks = []
    for pid in range(10):
        g = d.filter(pl.col("player_id") == pid)
        assert g.height == n, (match_id, ri, pid, g.height, n)
        a = lambda c: g[c].to_numpy()
        flags = (a("player_alive").astype(int) * 1 + a("fire_w").astype(int) * 2 + a("is_scoped").astype(int) * 4
                 + (a("duck_amount") > 0.5).astype(int) * 8 + a("has_bomb").astype(int) * 16 + a("has_defuser").astype(int) * 32
                 + (a("flash_duration") > 0).astype(int) * 64 + a("walk_w").astype(int) * 128 + a("is_reloading").astype(int) * 256)
        tracks.append(dict(
            pid=pid, team=rrow.teams[pid],
            x=np.rint(a("pos_x")).astype(int).tolist(), y=np.rint(a("pos_y")).astype(int).tolist(),
            z=np.rint(a("pos_z")).astype(int).tolist(), yaw=np.rint(a("yaw")).astype(int).tolist(),
            pitch=np.rint(a("pitch")).astype(int).tolist(), hp=a("health").astype(int).tolist(),
            armor=a("armor_value").astype(int).tolist(), weapon=a("active_weapon_id").astype(int).tolist(),
            place=[pidx[p or ""] for p in g["last_place_name"].to_list()], flags=flags.astype(int).tolist()))
    events = []
    e = ev[(ev.round_idx == ri) & (ev.tick >= start) & (ev.tick <= stop) & ev.event.isin(EVENT_MAP)]
    for r in e.itertuples():
        t = EVENT_MAP[r.event]
        o = {"f": round((r.tick - start) / STEP, 1), "type": t}
        def nn(v): return not L.pd.isna(v)
        if t in ("kill", "hurt"):
            o["pid"] = int(r.player_id)
            if nn(r.attacker_id): o["attacker"] = int(r.attacker_id)
            if nn(r.weapon_id): o["weapon"] = int(r.weapon_id)
            if t == "kill" and nn(r.headshot): o["hs"] = bool(r.headshot)
            if t == "hurt" and nn(r.dmg_health): o["dmg"] = int(r.dmg_health)
            px, py, pz = r.player_x, r.player_y, r.player_z
        elif t == "fire":
            o["pid"] = int(r.player_id); o["weapon"] = int(r.weapon_id)
            px, py, pz = r.player_x, r.player_y, r.player_z
        elif t in ("smoke", "smoke_end", "flash", "he", "molotov", "molotov_end"):
            if nn(r.player_id): o["pid"] = int(r.player_id)
            px, py, pz = r.event_x, r.event_y, r.event_z
        elif t in ("plant", "defuse", "explode"):
            if nn(r.player_id): o["pid"] = int(r.player_id)
            if nn(r.site): o["site"] = str(r.site).replace("Bombsite", "")
            px, py, pz = r.player_x, r.player_y, r.player_z
            if t == "explode" and nn(r.event_x): px, py, pz = r.event_x, r.event_y, r.event_z
        else:  # bomb_drop / bomb_pickup
            o["pid"] = int(r.player_id)
            px, py, pz = r.player_x, r.player_y, r.player_z
        if nn(px): o["x"], o["y"], o["z"] = _i(px), _i(py), _i(pz)
        events.append(o)
    return {"version": 1, "map": "de_dust2", "match_id": match_id, "round_idx": ri, "hz": HZ,
            "start_tick": start, "n": n, "winner": rrow.winner, "reason": rrow.reason,
            "places": places, "tracks": tracks, "events": events}


def select_rounds(cands, n_total: int, seed: int = 7):
    """cands: DataFrame(match_id, split, round_idx, winner, reason, plant_site, bomb_end, dur, eco).
    Greedy over wanted categories, then fill by spreading over matches."""
    rng = random.Random(seed)
    cands = cands.sample(frac=1.0, random_state=seed).reset_index(drop=True)
    chosen: list[int] = []
    used_matches: dict[str, int] = {}

    def take(mask, k=1):
        got = 0
        for i in cands[mask].sort_values("m_used" if "m_used" in cands else "round_idx").index:
            if i in chosen: continue
            if used_matches.get(cands.match_id[i], 0) >= 4: continue
            chosen.append(i); used_matches[cands.match_id[i]] = used_matches.get(cands.match_id[i], 0) + 1
            got += 1
            if got >= k: break

    c = cands
    take(c.dur == c.dur.max()); take(c.dur == c.dur.min())            # longest, quickest
    take((c.winner == "T") & (c.bomb_end == "exploded") & (c.plant_site == "A"), 2)
    take((c.winner == "T") & (c.bomb_end == "exploded") & (c.plant_site == "B"), 2)
    take((c.winner == "CT") & (c.bomb_end == "defused") & (c.plant_site == "A"), 2)
    take((c.winner == "CT") & (c.bomb_end == "defused") & (c.plant_site == "B"), 2)
    take((c.winner == "T") & (c.reason == "ct_killed") & c.plant_site.isna(), 2)     # T win by elimination, no plant
    take((c.winner == "T") & (c.reason == "ct_killed") & c.plant_site.notna(), 1)    # T win by elimination after plant
    take((c.winner == "CT") & (c.reason == "t_killed") & c.plant_site.isna(), 2)
    take((c.winner == "CT") & (c.reason == "t_killed") & c.plant_site.notna(), 1)
    take((c.winner == "CT") & (c.reason == "time_ran_out"), 1)
    take(c.eco == "eco", 3); take(c.eco == "full", 2)
    # fill: other reasons, then anything, spread over matches
    rest = [i for i in cands.sort_values("dur").index if i not in chosen]
    rng.shuffle(rest)
    for i in rest:
        if len(chosen) >= n_total: break
        if used_matches.get(cands.match_id[i], 0) >= 3: continue
        chosen.append(i); used_matches[cands.match_id[i]] = used_matches.get(cands.match_id[i], 0) + 1
    return cands.loc[chosen[:n_total]].sort_values(["split", "match_id", "round_idx"]).reset_index(drop=True)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "../../web/data/replays"))
    ap.add_argument("--n", type=int, default=24)
    ap.add_argument("--max-mb", type=float, default=15.0)
    a = ap.parse_args(argv)
    out = os.path.abspath(a.out)
    os.makedirs(out, exist_ok=True)
    for f in os.listdir(out):
        if f.endswith(".json"): os.remove(os.path.join(out, f))

    ms = L.list_matches()
    ms = ms[ms.split.isin(["val", "test"])]
    rows, cache = [], {}
    for m in ms.itertuples():
        r = L.rounds(m.match_id)
        t = L.load_ticks(m.match_id, ["armor_value", "player_alive", "balance"])
        st = t.filter(pl.col("tick") == pl.col("tick").min().over("round_idx")).select(["round_idx", "player_id", "armor_value"]).to_pandas()
        for x in r.itertuples():
            if x.n_missing_rows or len(x.teams) != 10 or x.winner is None:
                continue  # skip rounds with missing player rows
            ar = st[st.round_idx == x.round_idx]
            tm = ar.player_id.map(x.teams)
            arm = {s: float((ar.armor_value[tm == s] > 0).mean()) for s in ("T", "CT")}
            eco = "eco" if max(arm.values()) < 0.4 else ("full" if min(arm.values()) >= 0.8 else "mixed")
            rows.append(dict(match_id=m.match_id, split=m.split, round_idx=x.round_idx, winner=x.winner, reason=x.reason,
                             plant_site=x.plant_site, bomb_end=x.bomb_end, dur=(x.end_tick - x.start_tick) / HZ_SRC, eco=eco))
    import pandas as pd
    sel = select_rounds(pd.DataFrame(rows), a.n)

    # places: union over all selected matches
    places = [""]
    seen = set()
    for mid in sel.match_id.unique():
        for p in L.load_ticks(mid, ["last_place_name"])["last_place_name"].unique().to_list():
            if p and p not in seen: seen.add(p)
    places += sorted(seen)

    index, total, drop_fire = [], 0, False
    def run(drop_fire):
        index.clear(); tot = 0
        for mid, g in sel.groupby("match_id"):
            rr = L.rounds(mid).set_index("round_idx", drop=False)
            ticks = L.load_ticks(mid, ["pos_x", "pos_y", "pos_z", "yaw", "pitch", "health", "armor_value", "active_weapon_id",
                                       "last_place_name", "player_alive", "is_scoped", "duck_amount", "has_bomb", "has_defuser",
                                       "flash_duration", "is_reloading", "fire", "walk"])
            ev = L.load_events(mid)
            for s in g.itertuples():
                rrow = rr.loc[s.round_idx]
                doc = export_round(mid, int(s.round_idx), rrow, ticks, ev, places, s.split)
                doc.update(ATTRIBUTION)
                if drop_fire: doc["events"] = [e for e in doc["events"] if e["type"] != "fire"]
                rid = f"{mid}_r{int(s.round_idx):02d}"
                with open(os.path.join(out, rid + ".json"), "w") as f:
                    json.dump(doc, f, separators=(",", ":"))
                tot += os.path.getsize(os.path.join(out, rid + ".json"))
                index.append({"id": rid, "match_id": mid, "round_idx": int(s.round_idx), "winner": rrow.winner, "reason": rrow.reason,
                              "duration": round((rrow.end_tick - rrow.start_tick) / HZ_SRC, 1), "file": rid + ".json", "split": s.split})
        return tot
    total = run(False)
    if total > a.max_mb * 1e6:
        total = run(True); drop_fire = True
    index.sort(key=lambda x: (x["split"], x["id"]))
    with open(os.path.join(out, "index.json"), "w") as f:
        json.dump(index, f, separators=(",", ":"))
    print(f"exported {len(index)} rounds, {total/1e6:.2f} MB (fire events {'dropped' if drop_fire else 'kept'})")
    print(sel[["match_id", "split", "round_idx", "winner", "reason", "plant_site", "bomb_end", "dur", "eco"]].to_string())


if __name__ == "__main__":
    main()
