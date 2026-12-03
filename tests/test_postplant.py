"""The post-plant measurement (cs2bot/stats/build_postplant.py): event definitions on synthetic tracks and the shipped file."""
import json
import math

import numpy as np

from cs2bot.stats import build_postplant as BP
from cs2bot.stats import common as SC


def _track(xs, alive=None):
    S = len(xs)
    pos = np.zeros((S, 10, 3), np.float32)
    pos[:, 0, 0] = xs
    al = np.ones((S, 10), bool) if alive is None else alive
    return pos, al


def test_online_hold_needs_2s_within_150u():
    xs = [0.0] * 12 + [100.0 * k for k in range(1, 8)]
    pos, al = _track(xs)
    oh = BP.online_hold(pos, al)
    assert not oh[:BP.HOLD_W, 0].any()                 # less than 2 s of history
    assert oh[BP.HOLD_W:12, 0].all()                   # standing still
    assert not oh[13:, 0].any()                        # moving away


def test_last_departure_is_the_final_outward_move():
    # hold near the bomb (x = 0), wander, hold again at 300 u, then leave outward for good to 1,200 u
    xs = [0.0] * 12 + [200.0, 300.0] + [300.0] * 12 + [300.0 + 150 * k for k in range(1, 7)] + [1200.0] * 4
    pos, al = _track(xs)
    r = dict(ps=0, end=len(xs), S=len(xs), alive=al, d2=np.abs(pos[..., 0]), oh=BP.online_hold(pos, al), bomb_first=True)
    s, u = BP.last_departure(r, 0)
    assert xs[s] == 300.0 and xs[s + 1] > 300.0 and xs[u] >= 1200.0 - 1e-6
    # the same track in a round the CTs lost before the explosion: a departure for good is not known (censored)
    assert BP.last_departure(dict(r, bomb_first=False), 0) is None
    # a T who comes back toward the bomb has no last departure
    xs2 = xs + [600.0] * 4
    pos2, al2 = _track(xs2)
    r2 = dict(ps=0, end=len(xs2), S=len(xs2), alive=al2, d2=np.abs(pos2[..., 0]), oh=BP.online_hold(pos2, al2), bomb_first=True)
    assert BP.last_departure(r2, 0) is None


def test_energy_score_is_proper():
    y = (0.0, 0.0)
    assert abs(BP.energy([(0.0, 0.0)], y)) < 1e-12
    # the true spread scores better than a point at the mean when the truth is spread
    rng = np.random.default_rng(1)
    pts = rng.normal(0, 300, size=(200, 2))
    ys = rng.normal(0, 300, size=(400, 2))
    spread = np.mean([BP.energy(pts, q) for q in ys])
    point = np.mean([BP.energy([(0.0, 0.0)], q) for q in ys])
    assert spread < point


def test_conditional_logit_recovers_a_preference():
    rng = np.random.default_rng(2)
    rows = []
    for _ in range(400):
        X = np.c_[rng.integers(0, 2, 3), rng.uniform(0, 3, 3)].astype(float)
        z = 1.0 * X[:, 0] - 1.5 * X[:, 1]
        p = np.exp(z - z.max()); p /= p.sum()
        rows.append(("train", X, int(rng.choice(3, p=p))))
    w = BP.clogit_fit(rows)
    assert abs(w[0] - 1.0) < 0.35 and abs(w[1] + 1.5) < 0.35


def test_shipped_file_fits_and_shapes():
    d = json.loads((SC.OUT_DIR / "postplant.json").read_text())
    assert d["kind"] == "postplant" and d["matches"] == {"train": 345, "val": 45, "test": 45}
    for k in ("approach", "defuse", "t_leave"):
        assert len(d[k]["weights"]) == len(d[k]["features"])
        f = d[k]["fit"]["by_split"]["val+test"]
        assert f["model"] > f["constant"] and f["model"] > f["old_rule"]
    assert 120 < d["speed"]["v"] < 225
    assert d["t_post"]["k"] in BP.K_CHOICES and d["t_save"]["k"] in BP.K_CHOICES and d["ct_save"]["k"] in BP.K_CHOICES
    for k, q in d["throws"]["kinds"].items():
        assert len(q["weights"]) == len(d["throws"]["features"]) and q["selected"] == max(q["train_lomo"], key=q["train_lomo"].get)
    retake = json.loads((SC.OUT_DIR / "retake.json").read_text())
    assert retake["constants"]["speed"] == d["speed"]["v"] and math.isclose(retake["constants"]["explode_s"], d["explode_s"])
