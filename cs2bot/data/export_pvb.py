"""Pros vs bots: export the real rounds the comparison runs on (docs/PROS_VS_BOTS.md).

    python -m cs2bot.data.export_pvb --rounds    # val+test rounds -> $CS2_PROCESSED/pvb/ (cs2bot/paths.py; not in git)
    python -m cs2bot.data.export_pvb --shipped   # extras of the 24 shipped replays -> web/data/pvb/extras.json

Each round file is replay format v1 (docs/CONTRACTS.md "Replays", built by export_replays.export_round) plus
optional extras that a v1 reader ignores (docs/CONTRACTS.md "Pros vs bots"):
  - top level: `id`, `split`, `round_end_f` (frame of round_end), `plant_f` (frame of the first plant or null);
  - `hurt` events: `hg` (hitgroup: head, chest, stomach, left_arm, ..., generic), `pen` (penetrated 0/1; 0 where the
    match does not log it);
  - `fire` events: `yaw`, `pitch` (exact 64 Hz view angles at the fire tick, 0.01 deg), `spd` (2-D speed, u/s),
    `duck` (duck_amount 0-1), `sc` (scoped at the fire tick or the tick before, 0/1), `air` (not grounded 0/1),
    `dyaw`, `dpitch` (view change from the tick before, 0.01 deg: the sub-tick moment of the ballistics replay),
    `walk` (walk key at the fire tick, 0/1);
  - each track: `kit` = change points [[frame, helmet 0/1, [inventory item ids, sorted]], ...].
`extras.json` holds the same fire extras (aligned with the fire events of each shipped replay, in order), the kits
and round_end_f for the 24 shipped replays, so the browser tab gets the exact shot angles too.
Only the 40 annotated matches of list_matches() are used; rounds with missing player rows are skipped.
"""
from __future__ import annotations

import argparse
import json
import os

import numpy as np
import polars as pl

from cs2bot import paths

from . import load as L
from .export_replays import export_round, HZ_SRC, STEP

OUT_DIR = str(paths.PROCESSED / "pvb")      # $CS2_PROCESSED/pvb (default $CS2BOT_DATA/processed/pvb, cs2bot/paths.py)
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
BASE_COLS = ["pos_x", "pos_y", "pos_z", "yaw", "pitch", "health", "armor_value", "active_weapon_id", "last_place_name",
             "player_alive", "is_scoped", "duck_amount", "has_bomb", "has_defuser", "flash_duration", "is_reloading",
             "fire", "walk"]
EXTRA_COLS = ["vel_x", "vel_y", "grounded", "inventory_ids", "has_helmet"]


def _places(match_ids) -> list[str]:
    seen = set()
    for mid in match_ids:
        for p in L.load_ticks(mid, ["last_place_name"])["last_place_name"].unique().to_list():
            if p:
                seen.add(p)
    return [""] + sorted(seen)


def _fire_extras(doc: dict, rt: pl.DataFrame, start: int) -> list[list]:
    """Exact 64 Hz shooter state for every fire event of `doc` (in order):
    [yaw, pitch, spd, duck, sc, air, dyaw, dpitch, walk]."""
    fires = [e for e in doc["events"] if e["type"] == "fire"]
    if not fires:
        return []
    keys = pl.DataFrame({"tick": [start + int(round(e["f"] * STEP)) for e in fires], "player_id": [e["pid"] for e in fires],
                         "i": list(range(len(fires)))}).with_columns(pl.col("player_id").cast(pl.UInt16))
    st = rt.select(["tick", "player_id", "yaw", "pitch", "vel_x", "vel_y", "duck_amount", "is_scoped", "grounded", "walk"])
    # the scope is already reset at the fire tick of a sniper shot: take the scope state of the tick before; the view
    # of the tick before gives the sub-tick view change
    prev = rt.select(["tick", "player_id", "is_scoped", "yaw", "pitch"]).with_columns((pl.col("tick") + 1).alias("tick")).rename(
        {"is_scoped": "sc_prev", "yaw": "yaw_prev", "pitch": "pitch_prev"})
    j = keys.join(st, on=["tick", "player_id"], how="left").join(prev, on=["tick", "player_id"], how="left").sort("i")
    out = []
    for r in j.iter_rows(named=True):
        if r["yaw"] is None:
            out.append(None)
            continue
        dyaw = dpitch = 0.0
        if r["yaw_prev"] is not None:
            dyaw = (float(r["yaw"]) - float(r["yaw_prev"]) + 540.0) % 360.0 - 180.0
            dpitch = float(r["pitch"]) - float(r["pitch_prev"])
        out.append([round(float(r["yaw"]), 2), round(float(r["pitch"]), 2), int(round(float(np.hypot(r["vel_x"] or 0, r["vel_y"] or 0)))),
                    round(float(r["duck_amount"] or 0), 2), int(bool(r["is_scoped"]) or bool(r["sc_prev"])), int(r["grounded"] is False),
                    round(dyaw, 2), round(dpitch, 2), int(bool(r["walk"]))])
    return out


def _kits(rt: pl.DataFrame, start: int, n: int) -> dict[int, list]:
    """Per player: change points [[frame, helmet, [ids]]] of the inventory sampled at 16 Hz."""
    d = rt.filter(((pl.col("tick") - start) % STEP == 0) & (pl.col("tick") >= start)).with_columns(
        fi=((pl.col("tick") - start) // STEP).cast(pl.Int64)).filter(pl.col("fi") < n).sort(["player_id", "fi"])
    out = {}
    for pid in range(10):
        g = d.filter(pl.col("player_id") == pid)
        pts, last = [], None
        for fi, hel, inv in zip(g["fi"].to_list(), g["has_helmet"].to_list(), g["inventory_ids"].to_list()):
            cur = (int(bool(hel)), sorted(int(x) for x in (inv or [])))
            if cur != last:
                pts.append([int(fi), cur[0], cur[1]])
                last = cur
        out[pid] = pts
    return out


def _round_doc(mid, rrow, ticks, ev, places, split):
    ri = int(rrow.round_idx)
    doc = export_round(mid, ri, rrow, ticks, ev, places, split)
    start = int(rrow.start_tick)
    rt = ticks.filter(pl.col("round_idx") == ri)
    fx = _fire_extras(doc, rt, start)
    # hurt events: the hitgroup (head share of the shot validation) and the wallbang flag (the population of the
    # ballistics replay excludes penetrating hits), in file order
    hg = ev[(ev.round_idx == ri) & (ev.event == "player_hurt") & (ev.tick >= start)].sort_values("tick", kind="stable")
    hk = {}
    for r in hg.itertuples():
        att = -1 if L.pd.isna(r.attacker_id) else int(r.attacker_id)
        pen = 0 if L.pd.isna(r.penetrated) else int(r.penetrated)
        hk.setdefault((int(r.tick), int(r.player_id), att), []).append((str(r.hitgroup), pen))
    for e in doc["events"]:
        if e["type"] == "hurt":
            lst = hk.get((start + int(round(e["f"] * STEP)), e["pid"], e.get("attacker", -1)))
            if lst:
                e["hg"], e["pen"] = lst.pop(0)
    k = 0
    for e in doc["events"]:
        if e["type"] != "fire":
            continue
        x = fx[k]; k += 1
        if x is not None:
            e["yaw"], e["pitch"], e["spd"], e["duck"], e["sc"], e["air"], e["dyaw"], e["dpitch"], e["walk"] = x
    kits = _kits(rt, start, doc["n"])
    for tr in doc["tracks"]:
        tr["kit"] = kits[tr["pid"]]
    doc["id"] = f"{mid}_r{ri:02d}"
    doc["split"] = split
    doc["round_end_f"] = round((int(rrow.end_tick) - start) / STEP, 2)
    doc["plant_f"] = round((int(rrow.plant_tick) - start) / STEP, 2) if rrow.plant_tick == rrow.plant_tick and rrow.plant_tick is not None else None
    return doc


def _armor_share(doc: dict) -> dict:
    """Share of each side's players with armor 1 s after freeze end (buy-type proxy, as in export_replays)."""
    fi = min(16, doc["n"] - 1)
    out = {}
    for side in ("T", "CT"):
        tr = [t for t in doc["tracks"] if t["team"] == side]
        out[side] = round(sum(1 for t in tr if t["armor"][fi] > 0) / max(1, len(tr)), 2)
    return out


def export_rounds(out: str, splits=("val", "test")) -> None:
    os.makedirs(out, exist_ok=True)
    ms = L.list_matches()
    ms = ms[ms.split.isin(list(splits))]
    places = _places(ms.match_id.tolist())
    index = []
    for m in ms.itertuples():
        rr = L.rounds(m.match_id)
        ok = rr[(rr.n_missing_rows == 0) & (rr.teams.map(len) == 10) & rr.winner.notna() & (rr.end_tick > rr.start_tick)]
        if not len(ok):
            continue
        ticks = L.load_ticks(m.match_id, BASE_COLS + EXTRA_COLS)
        ev = L.load_events(m.match_id)
        for rrow in ok.itertuples():
            doc = _round_doc(m.match_id, rrow, ticks, ev, places, m.split)
            with open(os.path.join(out, doc["id"] + ".json"), "w") as f:
                json.dump(doc, f, separators=(",", ":"))
            index.append({"id": doc["id"], "match_id": m.match_id, "round_idx": doc["round_idx"], "split": m.split,
                          "winner": doc["winner"], "reason": doc["reason"], "duration": round(doc["round_end_f"] / 16, 2),
                          "plant_t": round(doc["plant_f"] / 16, 2) if doc["plant_f"] is not None else None,
                          "armor_share": _armor_share(doc), "file": doc["id"] + ".json"})
        print(f"{m.match_id} ({m.split}): {len(ok)} rounds", flush=True)
    index.sort(key=lambda x: (x["split"], x["id"]))
    with open(os.path.join(out, "index.json"), "w") as f:
        json.dump(index, f, separators=(",", ":"))
    print(f"exported {len(index)} rounds to {out}")


def export_shipped(replay_dir: str, out_file: str) -> None:
    idx = json.load(open(os.path.join(replay_dir, "index.json")))
    res = {"version": 1, "source": "cs2bot/data/export_pvb.py --shipped", "rounds": {}}
    by_match: dict[str, list] = {}
    for e in idx:
        by_match.setdefault(e["match_id"], []).append(e)
    for mid, entries in by_match.items():
        rr = L.rounds(mid).set_index("round_idx", drop=False)
        ticks = L.load_ticks(mid, ["yaw", "pitch", "vel_x", "vel_y", "duck_amount", "is_scoped", "grounded", "walk", "inventory_ids", "has_helmet"])
        for e in entries:
            doc = json.load(open(os.path.join(replay_dir, e["file"])))
            rrow = rr.loc[e["round_idx"]]
            start = int(rrow.start_tick)
            assert start == doc["start_tick"], (e["id"], start, doc["start_tick"])
            rt = ticks.filter(pl.col("round_idx") == e["round_idx"])
            res["rounds"][e["id"]] = {
                "round_end_f": round((int(rrow.end_tick) - start) / STEP, 2),
                "plant_f": round((int(rrow.plant_tick) - start) / STEP, 2) if rrow.plant_tick == rrow.plant_tick and rrow.plant_tick is not None else None,
                "fire": _fire_extras(doc, rt, start),
                "kits": {str(k): v for k, v in _kits(rt, start, doc["n"]).items()},
            }
    os.makedirs(os.path.dirname(out_file), exist_ok=True)
    with open(out_file, "w") as f:
        json.dump(res, f, separators=(",", ":"))
    print(f"wrote {out_file} ({os.path.getsize(out_file) / 1e3:.0f} kB, {len(res['rounds'])} rounds)")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--rounds", action="store_true", help="export the val+test rounds to --out")
    ap.add_argument("--shipped", action="store_true", help="write web/data/pvb/extras.json for the 24 shipped replays")
    ap.add_argument("--out", default=OUT_DIR)
    a = ap.parse_args(argv)
    if a.rounds:
        export_rounds(a.out)
    if a.shipped:
        export_shipped(os.path.join(ROOT, "web/data/replays"), os.path.join(ROOT, "web/data/pvb/extras.json"))
    if not (a.rounds or a.shipped):
        ap.print_help()


if __name__ == "__main__":
    main()
