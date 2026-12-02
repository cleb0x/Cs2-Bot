"""T plan measurement helpers (cs2bot/stats/build_tplans.py, navplaces.py), the peek hold of build_movement.py and the
shipped tplans.json."""
import json
from pathlib import Path

import numpy as np
import pytest

from cs2bot import paths as PATHS
from cs2bot.stats import build_movement as BM
from cs2bot.stats import build_tplans as B
from cs2bot.stats.navplaces import NavPlaces

ROOT = Path(__file__).resolve().parents[1]


def test_kaplan_meier_matches_hand_computation():
    # events at 1, 3; censored at 2, 4: S(1) = 3/4, S(3) = 3/4 * (1 - 1/2) = 3/8
    kt, ks = B.km([1, 2, 3, 4], [True, False, True, False])
    assert kt.tolist() == [1, 3]
    assert np.allclose(ks, [0.75, 0.375])
    assert float(B.km_at(kt, ks, 1.0)) == 1.0 and float(B.km_at(kt, ks, 2.0)) == 0.75


def test_hold_runs_merge_and_minimum():
    hz = B.HZ
    # 2 s still at (0, 0), 0.5 s step to (60, 0), 2 s still there, 3 s run away, 0.5 s still (too short)
    x = np.r_[np.zeros(2 * hz), np.linspace(0, 60, hz // 2), np.full(2 * hz, 60.0), np.linspace(60, 1500, 3 * hz), np.full(hz // 2, 1500.0)]
    y = np.zeros_like(x)
    r = B.hold_runs(x, y)
    assert len(r) == 1, r                   # the two stills within 150 u are one hold; the last one is < 1 s
    a, b = r[0]
    assert a == 0 and (b - a) / hz >= 2.5    # the +-2 s window ends the hold before he leaves the 150 u area


def test_steps_alternate_vias_and_holds():
    hz = B.HZ
    t = np.arange(10 * hz) / hz
    x = np.r_[np.zeros(3 * hz), np.linspace(0, 1000, 4 * hz), np.full(3 * hz, 1000.0)]
    p = dict(t=t, x=x, y=np.zeros_like(x), z=np.zeros_like(x), place=np.r_[np.full(5 * hz, 1), np.full(5 * hz, 2)].astype(np.int16),
             yaw=np.full_like(x, 90.0), team_sees=np.zeros(len(x), bool), hurt_age=np.full(len(x), 99.0))
    st = B.steps_of(p, 1e9)
    kinds = [s["kind"] for s in st]
    assert kinds[0] == "hold" and kinds[-1] == "hold" and "via" in kinds
    assert abs(st[0]["yaw"] - 90.0) < 1e-6 and st[-1]["x"] == 1000.0


def test_peek_hold_stops_and_moves():
    hz = BM.HZ
    n = 3 * hz
    spd = np.r_[np.full(4, 200.0), np.full(n - 4, 0.0)]
    x = np.r_[np.linspace(0, 40, 4), np.full(n - 4, 40.0)]
    x[4 + 8:] = 200.0                       # 0.5 s after the stop he is gone (> hold radius)
    D = dict(life=np.zeros(n, np.int64), losE=np.ones(n, bool), spd=spd, x=x, y=np.zeros(n))
    h = BM.peek_hold(D, np.array([0]), 34.6)
    assert abs(h[0] - 8 / hz) < 1e-9
    D["losE"][2] = False                    # lost sight before stopping: no hold
    assert BM.peek_hold(D, np.array([0]), 34.6)[0] == 0.0


def test_navplaces_match_the_game_places():
    if not (PATHS.HF_DIR / "labels").exists():
        pytest.skip("dataset not available")
    from cs2bot.data import load as L
    import polars as pl
    NP = NavPlaces()
    mid = L.list_matches(split="train").match_id.iloc[0]
    df = L.load_ticks(mid, columns=["pos_x", "pos_y", "pos_z", "last_place_name", "player_alive"], drop_missing=True)
    df = df.filter(pl.col("player_alive")).gather_every(64)
    nm = np.array(NP.names)[NP.codes(df["pos_x"].to_numpy(), df["pos_y"].to_numpy(), df["pos_z"].to_numpy())]
    assert np.mean(nm == df["last_place_name"].fill_null("").to_numpy()) > 0.95


def test_tplans_json():
    d = json.loads((ROOT / "web/data/stats/tplans.json").read_text())
    assert d["version"] == 1 and len(d["library"]) > 300
    places = d["places"]
    for R in d["library"]:
        assert R["cls"] in ("full", "other") and R["site"] in ("A", "B") and R["w"] >= 1
        assert len(R["players"]) == 5 and sum(p["planter"] for p in R["players"]) == (1 if R["plant_t"] is not None else 0)
        for p in R["players"]:
            for s in p["steps"]:
                assert s[0] in (0, 1) and 0 <= s[1] < len(places) and s[2] <= s[3]
                assert (s[7] is not None) == (s[0] == 1)
    # library and fits are train only; val + test are reported
    assert d["commit"]["full"]["train"]["n"] > d["commit"]["full"]["val_test"]["n"] > 0
    assert d["switch"]["events"]["train"] >= 1
