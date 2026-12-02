import json
import os

import polars as pl
import pytest

from cs2bot.data import export_replays as X
from cs2bot.data import load as L

pytestmark = pytest.mark.skipif(not os.path.isdir(L.DATA_DIR), reason="data not downloaded")
MID = "b622e9b30d"  # train match, 16 rounds, no missing rows


@pytest.fixture(scope="module")
def rnd():
    return L.rounds(MID)


def test_list_matches():
    m = L.list_matches()
    core = m[m.split != "extra"]
    assert set(core.split) == {"train", "val", "test"}
    assert core.groupby("split").size().to_dict() == {"train": 30, "val": 5, "test": 5}
    assert core.has_visibility.all()
    assert not m[m.split == "extra"].has_visibility.any()
    assert L.list_matches("val").shape[0] == 5


def test_load_ticks_join():
    d = L.load_ticks(MID)
    assert d.height == 924000
    assert {"pos_x", "health", "fire", "delta_yaw", "weapon_select"} <= set(d.columns)
    assert d.select(pl.col("fire").is_null().sum()).item() == 0
    assert d.group_by(["round_idx", "tick"]).len()["len"].unique().to_list() == [10]
    sub = L.load_ticks(MID, ["pos_x", "fire"])
    assert sub.columns == ["tick", "player_id", "round_idx", "pos_x", "fire"]
    assert L.load_visibility(MID) is not None


def test_rounds(rnd):
    assert len(rnd) == 16
    assert rnd.round_idx.tolist() == list(range(16))
    r0 = rnd.iloc[0]
    assert (r0.first_tick, r0.start_tick, r0.end_tick, r0.last_tick) == (7066, 7067, 9821, 10268)
    assert rnd.iloc[1].first_tick == 10269 and rnd.iloc[1].start_tick == 11549  # states include the freeze time
    assert r0.winner == "T" and r0.reason == "ct_killed" and r0.plant_site == "B" and r0.plant_tick == 8396
    ev = L.load_events(MID)
    fe = ev[ev.event == "round_freeze_end"].set_index("round_idx").tick
    assert rnd.start_tick.tolist() == fe.tolist()
    assert ((rnd.start_tick - rnd.first_tick) >= 0).all() and ((rnd.start_tick - rnd.first_tick) <= 2000).all()
    assert set(rnd.winner) <= {"T", "CT"}
    assert (rnd.end_tick <= rnd.last_tick).all() and (rnd.start_tick < rnd.end_tick).all()
    r8 = rnd.iloc[8]
    assert r8.bomb_end == "exploded" and r8.plant_site == "B"
    assert rnd.iloc[12].bomb_end == "defused" and rnd.iloc[12].winner == "CT"
    assert rnd.n_missing_rows.sum() == 0


def test_team_mapping(rnd):
    for t in rnd.teams:
        assert sorted(t) == list(range(10))
        assert sum(v == "T" for v in t.values()) == 5 and sum(v == "CT" for v in t.values()) == 5
    # sides swap between halves: round 0 and round 15 are on opposite sides... check mapping is stable inside a half
    assert rnd.teams.iloc[0] == rnd.teams.iloc[1]
    first, last = rnd.teams.iloc[0], rnd.teams.iloc[15]
    assert all(first[p] != last[p] for p in range(10))
    # consistent with team_num in states
    d = L.load_ticks(MID, ["team_num"]).filter(pl.col("round_idx") == 15).filter(pl.col("tick") == pl.col("tick").min())
    assert {int(p): L.TEAM_NAME[int(t)] for p, t in zip(d["player_id"], d["team_num"])} == last


def test_export_format(tmp_path):
    ri = 8  # bomb exploded on B
    rr = L.rounds(MID).set_index("round_idx", drop=False)
    ticks = L.load_ticks(MID, ["pos_x", "pos_y", "pos_z", "yaw", "pitch", "health", "armor_value", "active_weapon_id",
                               "last_place_name", "player_alive", "is_scoped", "duck_amount", "has_bomb", "has_defuser",
                               "flash_duration", "is_reloading", "fire", "walk"])
    places = [""] + sorted(set(ticks["last_place_name"].unique().to_list()) - {""})
    doc = X.export_round(MID, ri, rr.loc[ri], ticks, L.load_events(MID), places, "train")
    p = tmp_path / "r.json"
    p.write_text(json.dumps(doc, separators=(",", ":")))
    d = json.loads(p.read_text())
    assert d["version"] == 1 and d["map"] == "de_dust2" and d["hz"] == 16
    assert d["start_tick"] == rr.loc[ri].start_tick and d["winner"] == "T"
    assert len(d["tracks"]) == 10
    for t in d["tracks"]:
        for k in "x y z yaw pitch hp armor weapon place flags".split():
            assert len(t[k]) == d["n"] and all(isinstance(v, int) for v in t[k])
        assert t["team"] in ("T", "CT") and all(0 <= h <= 100 for h in t["hp"])
        assert all(0 <= v < len(places) for v in t["place"])
    # frame i is source tick start+4i: check one position
    t0 = d["tracks"][0]
    src = ticks.filter((pl.col("round_idx") == ri) & (pl.col("player_id") == 0) & (pl.col("tick") == d["start_tick"] + 4 * 100))
    assert t0["x"][100] == round(src["pos_x"][0])
    types = {e["type"] for e in d["events"]}
    assert {"kill", "plant", "explode"} <= types and types <= set(X.EVENT_MAP.values())
    assert all(0 <= e["f"] <= d["n"] for e in d["events"])
    k = next(e for e in d["events"] if e["type"] == "kill")
    assert {"pid", "attacker", "weapon", "hs", "x", "y", "z"} <= set(k)
    assert next(e for e in d["events"] if e["type"] == "plant")["site"] == "B"
    # alive flag matches hp>0
    assert all((f & 1) == (h > 0) for t in d["tracks"] for f, h in zip(t["flags"], t["hp"]))


def test_exported_index_if_present():
    root = os.path.join(os.path.dirname(__file__), "..", "web", "data", "replays")
    if not os.path.exists(os.path.join(root, "index.json")):
        pytest.skip("replays not exported")
    idx = json.load(open(os.path.join(root, "index.json")))
    assert len(idx) >= 20
    for e in idx:
        d = json.load(open(os.path.join(root, e["file"])))
        assert all(len(t[k]) == d["n"] for t in d["tracks"] for k in ("x", "hp", "flags", "place"))
        assert e["id"] == f"{d['match_id']}_r{d['round_idx']:02d}"
