"""Tests for cs2bot.stats: contract shape of the committed JSONs and each measurement helper on tiny inputs."""
import json
from pathlib import Path

import numpy as np
import pytest

from cs2bot.stats import measure as M
from cs2bot.stats import common as C
from cs2bot.stats.build_heatmaps import cell_index, phase_masks

ROOT = Path(__file__).resolve().parents[1]
HEAT = ROOT / "web/data/stats/heatmaps.json"
COMBAT = ROOT / "web/data/stats/combat.json"


# ---------------------------------------------------------------- contract shape
def test_heatmaps_contract():
    d = json.loads(HEAT.read_text())
    assert d["grid"] == {"nx": 64, "ny": 64, "cell_px": 16}
    keys = {m["key"] for m in d["maps"]}
    for s in ("T", "CT"):
        for ph in ("0_20", "20_45", "45_75", "75_plus", "post"):
            assert f"{s}_pos_{ph}" in keys
        for k in ("hold_pre", "hold_post", "deaths", "kills", "first_contact", "util_smoke", "util_molotov", "util_flash", "util_he"):
            assert f"{s}_{k}" in keys
    assert {"plant_A", "plant_B"} <= keys
    for m in d["maps"]:
        assert {"key", "group", "label", "values"} <= set(m)
        v = np.array(m["values"], dtype=float)
        assert v.shape == (4096,) and np.isfinite(v).all() and v.min() >= 0 and v.max() <= 1 + 1e-9
        assert v.max() > 0.99, m["key"]
        if "yaw" in m:
            assert len(m["yaw"]) == 4096
            assert all(y is None or -180 <= y <= 180 for y in m["yaw"])
    assert d["meta"]["spawn_check"]["T"]["t=0.0s"]["share_within_150u_of_spawn_spot"] > 0.99


def test_combat_contract():
    d = json.loads(COMBAT.read_text())
    q = d["reaction_ms"]["quantiles"]
    assert set(q) == {"p10", "p25", "p50", "p75", "p90"} and q["p10"] < q["p50"] < q["p90"]
    assert 0 < len(d["reaction_ms"]["samples"]) <= 500
    for cat, e in d["hit_prob"].items():
        assert e["bins"] == [0, 500, 1000, 1500, 2000, 3000]
        for k in ("standing", "moving"):
            assert len(e[k]) == 5 and all(v is None or 0 <= v <= 1 for v in e[k])
    assert set(d["hs_rate"]) >= {"pistol", "rifle", "sniper"}
    for cat, e in d["burst"].items():
        for i in range(5):
            vals = [e[k][i] for k in ("tap", "burst", "spray")]
            if vals[0] is not None:
                assert abs(sum(vals) - 1) < 1e-3
    cs = d["counter_strafe"]
    assert 0 <= cs["share_under_34pct_max_speed"] <= 1 and "p50" in cs["speed_at_shot_quantiles"]
    assert set(d["speeds"]) >= {"run", "walk", "crouch"}
    assert d["speeds"]["walk"] < d["speeds"]["run"] and d["speeds"]["crouch"] < d["speeds"]["walk"]
    assert d["bomb"]["defuse_kit_s"]["p50"] < d["bomb"]["defuse_nokit_s"]["p50"]
    assert d["duels"]["n_engagements"] > 100
    assert d["times"]["T"] and d["times"]["CT"]
    assert isinstance(d["notes"], dict) and "reaction_ms" in d["notes"]


# ---------------------------------------------------------------- helpers
def test_appearances():
    vis = np.zeros(60, dtype=bool)
    vis[20:25] = True      # appears after 20 unseen frames -> counts
    vis[30:33] = True      # re-appears after only 5 frames -> does not count
    vis[55] = True         # after 22 frames -> counts
    known = np.ones(60, dtype=bool)
    assert list(M.appearances(vis, known, 16)) == [20, 55]
    known[40:45] = False   # unknown frames inside the gap window of the frame at 55 invalidate it
    assert list(M.appearances(vis, known, 16)) == [20]
    assert len(M.appearances(np.ones(5, dtype=bool), np.ones(5, dtype=bool), 16)) == 0


def test_first_after_any_in():
    t = np.array([10, 40, 200])
    assert M.first_after(t, 5, 10) == 10
    assert M.first_after(t, 10, 40) == 40      # strictly after t0
    assert M.first_after(t, 40, 100) is None
    assert M.any_in(t, 5, 10) and not M.any_in(t, 10, 39)


def test_yaw_error_and_time_to_aim():
    assert M.yaw_error(0, 0, 0, 10, 0) == pytest.approx(0)
    assert M.yaw_error(90, 0, 0, 10, 0) == pytest.approx(90)
    assert M.yaw_error(-170, 0, 0, -10, 1e-6) == pytest.approx(10, abs=0.01)  # wraps around 180
    assert M.time_to_aim(np.array([30, 20, 8, 4, 2])) == (3, False)
    assert M.time_to_aim(np.array([1, 20])) == (0, True)
    assert M.time_to_aim(np.array([30, 20])) == (None, False)


def test_view_angle_pitch_sign():
    # pitch > 0 looks down in CS2: looking down at a target below is aligned
    assert M.view_angle(0, 45, 10, 0, -10) == pytest.approx(0, abs=1e-2)
    assert M.view_angle(0, 0, 10, 0, 10) == pytest.approx(45, abs=1e-2)


def test_hit_flags():
    # attacker 1 shoots at ticks 100, 103, 200; attacker 2 at 100. Hurts: (1,100) (1,104) (2,150) (1,200)
    att = [1, 1, 1, 2]
    tick = [100, 103, 200, 100]
    hit = M.hit_flags(att, tick, [1, 1, 2, 1], [100, 104, 150, 200], 4)
    # hurt (1,100) -> shot 100; hurt (1,104) -> latest shot is 103 -> shot 103; (2,150) too late; (1,200) -> shot 200
    assert list(hit) == [True, True, True, False]
    # weapon mismatch is rejected
    hit = M.hit_flags([1], [100], [1], [100], 4, f_weapon=[7], h_weapon=[44])
    assert not hit[0]
    assert M.hit_flags([1], [100], [1], [100], 4, f_weapon=[7], h_weapon=[7])[0]
    # the silenced / variant guns' hurts carry their base gun's id (measure.HURT_WEAPON_ID, docs/DATA.md quirk 11):
    # an M4A1-S (60) shot is hit by a hurt with the M4A4's id 16, USP-S 61 by 32, MP5-SD 23 by 33, R8 64 by 1
    for fw, hw in ((60, 16), (61, 32), (23, 33), (64, 1)):
        assert M.hit_flags([1], [100], [1], [100], 4, f_weapon=[fw], h_weapon=[hw])[0]
        assert not M.hit_flags([1], [100], [1], [100], 4, f_weapon=[hw], h_weapon=[fw])[0]
    # but not by another gun's hurt, and an M4A4 shot keeps its own id
    assert not M.hit_flags([1], [100], [1], [100], 4, f_weapon=[60], h_weapon=[7])[0]
    assert M.hit_flags([1], [100], [1], [100], 4, f_weapon=[16], h_weapon=[16])[0]
    assert list(M.hurt_weapon_id([60, 61, 23, 64, 7, 16])) == [16, 32, 33, 1, 7, 16]
    # attribute_hurts: the shot index per hurt (-1 when none), the same rule; no shots at all -> all -1
    j = M.attribute_hurts([1, 1, 2], [100, 103, 100], [60, 60, 7], [1, 2, 1], [104, 100, 100], [16, 7, 32])
    assert list(j) == [1, 2, -1]
    assert list(M.attribute_hurts([], [], [], [1], [100], [7])) == [-1]


def test_shot_runs_and_classes():
    att = np.array([1, 1, 1, 1, 1, 2])
    tick = np.array([0, 6, 12, 100, 200, 5])
    w = np.array([7] * 6)
    cyc = np.full(6, 6.4)
    rid, ln = M.shot_runs(att, tick, w, cyc, 1.5)
    assert list(rid) == [0, 0, 0, 1, 2, 3] and list(ln) == [3, 1, 1, 1]
    assert list(M.classify_run([1, 2, 4, 5, 30])) == [0, 1, 1, 2, 2]
    # a weapon switch splits a run
    rid, _ = M.shot_runs([1, 1], [0, 5], [7, 9], [6.4, 6.4])
    assert list(rid) == [0, 1]
    assert list(M.button_run_shots([3, 13, 64], [6.4, 6.4, 6.4])) == [1, 3, 11]


def test_steady_mask_and_run_back():
    code = np.array([1, 1, 1, 1, 1, 2, 2, 2, 1])
    assert list(M.steady_mask(code, 3)) == [False, False, False, True, True, False, False, False, False]
    f = np.array([0, 1, 1, 1, 0, 1, 1])
    assert M.run_back(f, 3) == 3 and M.run_back(f, 4) == 0 and M.run_back(f, 6) == 2


def test_hp_bucket_wilson():
    assert list(M.hp_bucket([1, 20, 21, 50, 51, 80, 81, 100])) == [0, 0, 1, 1, 2, 2, 3, 3]
    lo, hi = M.wilson(50, 100)
    assert lo < 0.5 < hi and M.wilson(0, 0) == (None, None)


def test_find_runs_quantiles_and_grid():
    a, b = C.find_runs(np.array([0, 1, 1, 0, 1]))
    assert list(a) == [1, 4] and list(b) == [3, 5]
    q = C.quantiles([1, 2, 3, 4, 5])
    assert q["p50"] == 3.0
    # radar transform: world (pos_x, pos_y) is the radar top-left; far off-map is flagged
    idx, ok = cell_index(np.array([-2476.0, 1e5, -2476.0 + 4.4 * 17]), np.array([3239.0, 0.0, 3239.0]))
    assert list(ok) == [True, False, True] and idx[0] == 0 and idx[2] == 1
    t = np.array([1.0, 30.0, 50.0, 80.0, 90.0])
    pm = phase_masks(t, np.array([False, False, False, False, True]))
    assert [int(pm[k].sum()) for k in ("0_20", "20_45", "45_75", "75_plus", "post")] == [1, 1, 1, 1, 1]


def test_flash_rates_use_matching_denominator():
    """player_blind is logged in only some matches: blinded-per-flash must divide by those matches' flashes only."""
    u = json.loads((ROOT / "web/data/stats/utility.json").read_text())
    fl = u["flash"]
    assert fl["blind_matches"], "no match logs player_blind"
    assert len(fl["blind_matches"]) < u["meta"]["matches"]
    for grp in ("all", "full_buy"):
        pf = fl["per_flash"][grp]
        for s in ("T", "CT"):
            assert pf["flashes"][s] > 50
            # pros blind on average more than half an enemy per flash; the old bug gave ~0.17
            assert 0.4 < pf["enemies_blinded_per_flash"][s] < 2.0
            assert 0.2 < pf["teammates_blinded_per_flash"][s] < 2.0
    assert fl["enemies_blinded_per_flash"] == fl["per_flash"]["all"]["enemies_blinded_per_flash"]


def test_bomb_checks_back_world_rules():
    """bomb_checks.json is the source of world.js DEFUSE_RANGE and of the C4 armor rule (armor never reduced)."""
    import re
    b = json.loads((ROOT / "web/data/stats/bomb_checks.json").read_text())
    assert b["matches"] == {"train": 30, "val": 5, "test": 5}
    world = (ROOT / "web/js/sim/world.js").read_text()
    rng = float(re.search(r"DEFUSE_RANGE = (\d+(?:\.\d+)?);", world).group(1))
    d = b["defuse"]["bomb_defused"]
    assert d["n"] >= 90 and d["d2"][-1] <= rng < d["d2"][-1] + 1.0      # the range is the pros' upper edge
    assert b["defuse"]["bomb_begindefuse"]["d2"][-1] <= rng
    c = b["c4_blast"]
    assert c["hurts"] > 100 and c["hurts_dmg_armor_gt0"] == 0
    assert c["survivors"]["armored"] > 100 and c["survivors"]["armored_lost_armor"] == 0
    assert c["deaths"]["total"] == c["deaths"]["T"] + c["deaths"]["CT"]
