"""Movement measurement helpers (cs2bot/stats/build_movement.py) and the shipped movement.json."""
import json
from pathlib import Path

import numpy as np

from cs2bot.stats import build_movement as B

ROOT = Path(__file__).resolve().parents[1]


def test_audible_distance_is_memory_distance_minus_approach():
    ed = np.array([[1000.0, 3000.0], [500.0, 400.0]])
    ea = np.array([[2.0, 0.0], [10.0, 0.0]])
    dead = np.array([[False, False], [False, True]])
    d = B.audible_distance(ed, ea, dead, 150.0)
    assert d.tolist() == [700.0, 0.0]          # 1000 - 300; 500 - 1500 floored at 0 (the dead enemy is ignored)


def test_runs_do_not_cross_lives():
    flag = np.array([1, 1, 0, 1, 1, 1, 1, 0], bool)
    brk = np.array([1, 0, 0, 0, 0, 1, 0, 0], bool)       # a new life starts at index 5
    st, ln = B.runs(flag, brk)
    assert st.tolist() == [0, 3, 5] and ln.tolist() == [2, 2, 2]


def test_life_shift():
    a = np.arange(6.0)
    brk = np.array([1, 0, 0, 1, 0, 0], bool)
    assert B.life_shift(a, brk, 1, -1.0).tolist() == [1, 2, -1, 4, 5, -1]
    assert B.life_shift(a, brk, -1, -1.0).tolist() == [-1, 0, 1, -1, 3, 4]


def test_movement_json_shape():
    M = json.loads((ROOT / "web/data/stats/movement.json").read_text())
    assert M["version"] == B.VERSION
    g = M["gait"]
    assert len(g["weights"]) == len(g["features"]) == len(B.GAIT_FEATURES)
    assert g["fit"]["loglik_val_test"]["model"] > g["fit"]["loglik_val_test"]["constant"]
    s = M["modes"]["all"]
    assert 0.8 < s["still"] + s["walk"] + s["run"] + s["crouch"] <= 1.0
    lib = M["peeks"]["library"]
    assert len(lib["rows"]) <= B.LIB_MAX and all(len(r) == len(lib["features"]) + len(lib["profile"]) for r in lib["rows"][:50])
    assert len(M["path"]["corners"]["quantile_knots_by_turn"]) == 3
    h = M["hold"]
    assert 0.3 < h["other"]["press_share"] < 0.8 and abs(h["other"]["press_mean"] - h["other"]["press_knot_mean"]) < 0.05
    assert abs(h["duck"]["share"] - h["duck"]["share_model"]) < 0.02
    line = M["path"]["corners"]["line"]
    assert 0 < line["s"] <= 1 and 0 <= line["a"] < 1 and line["L_u"] > 0
    assert set(M["post_kill"]["3s"]["by_group"]) == {"T_pre", "T_post", "CT_pre", "CT_post"}
    # what the bots draw from (web/js/sim/gait.js) is fitted on the train matches; val / test are reported next to it
    for b in (M["hold"]["fit"], M["stops"]["fit"], M["post_kill"]["3s"]["fit"]):
        assert b["split"] == "train"
    assert set(M["post_kill"]["3s"]["fit"]["by_group"]) == {"T_pre", "T_post", "CT_pre", "CT_post"}
    for b in (M["hold"]["by_split"], M["stops"]["by_split"], M["post_kill"]["3s"]["by_split"]):
        assert set(b) == {"train", "val", "test"}
    assert M["hold"]["fit"]["duck"]["rate_per_s"] == M["hold"]["by_split"]["train"]["duck_rate_per_s"]
    assert M["stops"]["fit"]["n"] == M["stops"]["by_split"]["train"]["n"] < M["stops"]["n"]
    assert M["gait"]["habit"]["tau_s"] > 0 and len(M["accel"]["walk"]["speed_frac_p50"]) == 9
    assert "license" in M and "attribution" in M


def test_knot_mean_matches_uniform_draws():
    kn = [[q, float(q)] for q in B.KNOT_QS]          # value = quantile in percent -> mean 50 over [0, 99.9] + clamp
    m = B.knot_mean(kn)
    assert abs(m - 50.0) < 0.2
