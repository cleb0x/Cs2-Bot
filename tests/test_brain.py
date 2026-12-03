"""Unit tests for the brain: knowledge, labels, features, model, export.

Tests marked `data` need the downloaded dataset ($CS2_HF_DIR, default ~/cs2-data/hf) and awpy-data ($AWPY_DATA_DIR).
Run: python -m pytest tests/test_brain.py
"""
import copy
import math
import os

import numpy as np
import pytest
import torch

from cs2bot import paths
from cs2bot.brain import constants as C
from cs2bot.brain import features as F
from cs2bot.brain import knowledge as K
from cs2bot.brain import labels as LB
from cs2bot.brain.model import BrainNet, calibrate_intent, n_params

HAVE_DATA = (paths.HF_DIR / "labels").is_dir() and paths.AWPY_DIR.is_dir()
data = pytest.mark.skipif(not HAVE_DATA, reason="dataset / awpy-data not available")
MID = "b622e9b30d"  # train match without missing rows


def player(pid, team, x, y, z=0.0, yaw=0.0, **kw):
    p = dict(pid=pid, team=team, x=float(x), y=float(y), z=float(z), vx=0.0, vy=0.0, vz=0.0, yaw=float(yaw), pitch=0.0,
             hp=100, armor=100, helmet=True, weapon_id=7, alive=True, has_bomb=False, has_defuser=False, flash=0.0,
             ducking=False, walking=False, scoped=False, grounded=True)
    p.update(kw)
    return p


def world(players, t=10.0, bomb=None):
    return dict(t=t, bomb=bomb or dict(state="carried", x=0.0, y=0.0, z=0.0, site=None, planted_t=None), players=players)


ALWAYS = lambda *a: True  # noqa: E731  (static LOS always clear)


# ----------------------------------------------------------------------------- knowledge

def test_frustum_angles():
    eye = (0.0, 0.0, 64.0)
    assert K.in_frustum(eye, 0.0, 0.0, (500.0, 0.0, 64.0))
    assert not K.in_frustum(eye, 0.0, 0.0, (-500.0, 0.0, 64.0))
    a50, a56 = math.radians(50), math.radians(56)
    assert K.in_frustum(eye, 0.0, 0.0, (500 * math.cos(a50), 500 * math.sin(a50), 64.0))
    assert not K.in_frustum(eye, 0.0, 0.0, (500 * math.cos(a56), 500 * math.sin(a56), 64.0))
    # vertical: 30 deg up visible, 40 deg up not; pitch -40 (looking up) brings it back
    assert K.in_frustum(eye, 0.0, 0.0, (500.0, 0.0, 64 + 500 * math.tan(math.radians(30))))
    assert not K.in_frustum(eye, 0.0, 0.0, (500.0, 0.0, 64 + 500 * math.tan(math.radians(40))))
    assert K.in_frustum(eye, 0.0, -40.0, (500.0, 0.0, 64 + 500 * math.tan(math.radians(40))))
    # yaw 90 looks north (+y)
    assert K.in_frustum(eye, 90.0, 0.0, (0.0, 500.0, 64.0))


def test_smoke_blocked():
    a, b = (0.0, 0.0, 64.0), (1000.0, 0.0, 64.0)
    assert K.smoke_blocked(a, b, [(500.0, 100.0, 64.0)])
    assert not K.smoke_blocked(a, b, [(500.0, 200.0, 64.0)])
    assert not K.smoke_blocked(a, b, [(1300.0, 0.0, 64.0)])   # beyond the end of the segment
    assert not K.smoke_blocked(a, b, [])


def test_seen_rules():
    o = player(0, "T", 0, 0, yaw=0.0)
    e = player(5, "CT", 800, 0)
    assert K.seen(o, e, ALWAYS)
    assert not K.seen(dict(o, yaw=180.0), e, ALWAYS)                      # looking away
    assert not K.seen(o, dict(e, alive=False), ALWAYS)
    assert not K.seen(o, e, lambda *a: False)                             # wall
    assert not K.seen(o, e, ALWAYS, [(400.0, 0.0, 64.0)])                 # smoke in between
    # a smoke touching only the head segment still blocks (dataset smoke_possible rule)
    assert not K.seen(o, e, ALWAYS, [(790.0, 0.0, 64 + 140.0)])
    assert K.seen(o, e, ALWAYS, [(790.0, 0.0, 64 + 150.0)])
    calls = []
    K.seen(o, dict(e, ducking=True), lambda *a: calls.append(a) or False)
    assert [c[5] for c in calls] == [46.0, 30.0, 12.0]                    # ducking body points
    assert all(c[2] == 64.0 for c in calls)                               # standing eye


def test_seen_blind_observer():
    # a flash-blinded observer sees nobody (the simulator's rule): remaining > 30% of the total and total >= 1.2 s
    o = player(0, "T", 0, 0, yaw=0.0)
    e = player(5, "CT", 800, 0)
    assert not K.seen(dict(o, flash=3.0, flash_total=4.0), e, ALWAYS)    # 75% left of a 4 s flash: white
    assert K.seen(dict(o, flash=1.0, flash_total=4.0), e, ALWAYS)        # 25% left: sees again
    assert K.seen(dict(o, flash=1.0, flash_total=1.1), e, ALWAYS)        # a short flash never blinds fully
    assert K.seen(dict(o, flash=2.0), e, ALWAYS)                         # no total given: not blind
    assert K.seen(o, dict(e, flash=3.0, flash_total=4.0), ALWAYS)        # the target's blindness does not matter
    assert K.is_blind(np.array([3.0, 1.0, 1.0, 0.0]), np.array([4.0, 4.0, 1.1, 4.0])).tolist() == [True, False, False, False]


def test_footsteps():
    run = player(1, "T", 0, 0, vx=200.0)
    assert K.makes_footsteps(run)                          # AK max speed 215 -> threshold 111.8
    assert not K.makes_footsteps(dict(run, vx=100.0))
    assert not K.makes_footsteps(dict(run, grounded=False))
    assert not K.makes_footsteps(dict(run, alive=False))
    p = dict(run)
    del p["grounded"]
    assert K.makes_footsteps(p) and not K.makes_footsteps(dict(p, vz=50.0))
    knife = player(2, "T", 0, 0, vx=125.0, weapon_id=515)   # knife 250 -> threshold 130
    assert not K.makes_footsteps(knife)


def test_team_memory_rules():
    own = [player(0, "T", 0, 0), player(1, "T", 3000, 0, alive=False)]
    en = [player(5, "CT", 1000, 0), player(6, "CT", 5000, 0), player(7, "CT", 900, 0, alive=False), player(8, "CT", 200, 200)]
    w = world(own + en, t=3.0)
    m = K.TeamMemory("T", 0.0)            # instant calls: the team layer follows the old single-memory rules
    m.update(w, [[0, 5], [1, 6], [5, 0]], [dict(pid=8, x=210.0, y=200.0, z=0.0, kind="step"),
                                           dict(pid=6, x=5000.0, y=0.0, z=0.0, kind="shot"),
                                           dict(pid=5, x=1.0, y=1.0, z=1.0, kind="shot")])
    e = {q["pid"]: q for q in m.snapshot()["enemies"]}
    assert e[5]["source"] == "seen" and e[5]["x"] == 1000.0 and e[5]["seen_by"] == [0]
    assert e[5]["t"] == 3.0                                    # sound from a seen enemy ignored
    assert e[6]["source"] == "none"                            # dead observer; shot 5000 u away > 3000
    assert tuple((e[6]["x"], e[6]["y"], e[6]["z"])) == C.SPAWN_CENTROID["CT"]
    assert e[7]["dead"] and e[7]["source"] == "none"
    assert e[8]["source"] == "heard" and e[8]["x"] == 210.0
    assert m.snapshot()["enemies_alive"] == 3
    # later: nothing new -> keeps info, time of info stays
    m.update(world(own + en, t=5.0), [], [])
    e = {q["pid"]: q for q in m.snapshot()["enemies"]}
    assert e[5]["t"] == 3.0 and e[5]["seen_by"] == [] and e[8]["source"] == "heard"
    # suppressed shot from 1500 u is not heard, unsuppressed is
    en2 = [dict(en[1], x=1500.0, weapon_id=60)]
    m2 = K.TeamMemory("T", 0.0).update(world(own + en2), [], [dict(pid=6, x=1500.0, y=0.0, z=0.0, kind="shot")])
    assert m2.snapshot()["enemies"][0]["source"] == "none"
    en2 = [dict(en[1], x=1500.0, weapon_id=7)]
    m2 = K.TeamMemory("T", 0.0).update(world(own + en2), [], [dict(pid=6, x=1500.0, y=0.0, z=0.0, kind="shot")])
    assert m2.snapshot()["enemies"][0]["source"] == "heard"
    # footsteps: 1100 u radius
    for d, want in ((1099.0, "heard"), (1101.0, "none")):
        m3 = K.TeamMemory("T", 0.0).update(world(own + [dict(en[0], x=d)]), [], [dict(pid=5, x=d, y=0.0, z=0.0, kind="step")])
        assert m3.snapshot()["enemies"][0]["source"] == want
    # snapshot round trip
    assert K.TeamMemory.from_snapshot(m.snapshot()).snapshot() == m.snapshot()


def test_team_memory_callout_delay():
    """Own perception at once; teammates after CALL_DELAY_S; damage: the shooter at once, the team after the delay."""
    D = C.CALL_DELAY_S
    assert 0.5 < D < 1.5 and abs(D * C.KNOWLEDGE_HZ - round(D * C.KNOWLEDGE_HZ)) < 1e-9
    own = [player(0, "T", 0, 0), player(1, "T", 2000, 0), player(2, "T", 0, 3000, alive=False)]
    en = [player(5, "CT", 500, 0, hp=100), player(6, "CT", 9000, 9000)]
    m = K.TeamMemory("T")
    m.update(world(own + en, t=10.0), [[0, 5]], [], [dict(attacker=0, victim=5, dmg=60.0)])
    v0, v1 = m.view(0), m.view(1)
    assert v0[5]["source"] == "seen" and v0[5]["via"] == "self" and v0[5]["seen_now"] and v0[5]["hp"] == 40.0
    assert v1[5]["source"] == "none" and v1[5]["hp"] == 100.0           # the call has not arrived yet
    assert m.snapshot()["enemies"][0]["source"] == "none" and m.snapshot()["enemies"][0]["seen_by"] == [0]
    # just before the delay: still not called; at the delay: called with the time of the observation
    m.update(world(own + [dict(en[0], x=700.0), en[1]], t=10.0 + D - 1 / 16), [], [])
    assert m.view(1)[5]["source"] == "none"
    m.update(world(own + [dict(en[0], x=800.0), en[1]], t=10.0 + D), [], [])
    v1 = m.view(1)
    assert v1[5]["source"] == "seen" and v1[5]["x"] == 500.0 and v1[5]["t"] == 10.0 and v1[5]["via"] == "team"
    assert v1[5]["hp"] == 40.0 and m.known_hp(5) == 40.0
    # the observer's own (newer) knowledge wins over the call; a dead observer's last call still arrives
    m.update(world(own + [dict(en[0], x=900.0), en[1]], t=11.0 + D), [[0, 5]], [])
    assert m.view(0)[5]["x"] == 900.0 and m.view(1)[5]["x"] == 500.0
    own_dead = [dict(own[0], alive=False), own[1], own[2]]
    m.update(world(own_dead + [dict(en[0], x=950.0), en[1]], t=11.0 + 2 * D), [], [])
    assert m.view(1)[5]["x"] == 900.0
    # per-listener hearing: only the player in range hears a footstep; his teammate learns it after the delay
    m2 = K.TeamMemory("T")
    m2.update(world(own + en, t=1.0), [], [dict(pid=5, x=500.0, y=0.0, z=0.0, kind="step")])
    assert m2.view(0)[5]["source"] == "heard" and m2.view(1)[5]["source"] == "none"
    snap = m2.snapshot()
    assert snap["direct"] == [dict(obs=0, pid=5, x=500.0, y=0.0, z=0.0, t=1.0, source="heard")]
    assert K.snapshot_view(snap, 0)[5] == m2.view(0)[5] and K.snapshot_view(snap, 1)[5] == m2.view(1)[5]
    # delay 0 gives the old instant team memory
    m3 = K.TeamMemory("T", 0.0).update(world(own + en, t=1.0), [[0, 5]], [])
    assert m3.view(1)[5]["source"] == "seen"


def test_spawn_centroid_matches_map():
    m = C.map_meta()
    for side in ("T", "CT"):
        assert np.allclose(np.mean(m["spawns"][side], 0), C.SPAWN_CENTROID[side], atol=0.06)


# ----------------------------------------------------------------------------- labels

def test_move_class_and_bins():
    h = C.MOVE_HORIZON
    z = np.zeros(1)
    assert LB.move_class(np.array([[0.0, 0.0]]), z, z, h)[0] == C.MOVE_STOP
    assert LB.move_class(np.array([[5.0, 0.0]]), z, z, h)[0] == C.MOVE_STOP          # 20 u/s < 40
    assert LB.move_class(np.array([[60.0, 0.0]]), z, z, h)[0] == 0                     # run east
    assert LB.move_class(np.array([[0.0, 30.0]]), z, np.ones(1), h)[0] == 4 * 3 + 1   # walk north
    assert LB.move_class(np.array([[-30.0, 0.0]]), np.ones(1), np.ones(1), h)[0] == 8 * 3 + 2  # crouch west
    assert LB.decode_move(13) == dict(dir_deg=90.0, mode="walk")
    assert LB.decode_move(C.MOVE_STOP)["mode"] == "stop"
    assert C.yaw_bin(np.array([0.0, 5.6, 5.625, -5.7, 180.0, -180.0, 359.0])).tolist() == [0, 0, 1, 31, 16, 16, 0]
    assert C.N_MOVE == 49 and len(C.INTENTS) == 7


def test_radar_cell():
    pos_x, pos_y, scale = C.radar_xform()
    assert LB.radar_cell(pos_x + 1, pos_y - 1) == 0
    assert LB.radar_cell(pos_x + 1023 * scale, pos_y - 1023 * scale) == C.GRID_N * C.GRID_N - 1
    assert LB.radar_cell(pos_x + 40 * scale, pos_y - 70 * scale) == 2 * C.GRID_N + 1


@pytest.fixture(scope="module")
def real_round():
    if not HAVE_DATA:
        pytest.skip("no data")
    from cs2bot.brain import rounddata as R
    rd = R.load_match(MID)[1]
    kn = K.round_knowledge(rd)
    return rd, kn, LB.round_labels(rd, kn)


@data
def test_round_labels_real(real_round):
    rd, kn, lb = real_round
    D = len(lb["di"])
    assert D == (rd.end_tick - rd.start_tick) // C.DECISION_STRIDE + 1
    alive = rd.a["player_alive"][lb["di"]]
    for k, n in (("intent", len(C.INTENTS)), ("move", C.N_MOVE), ("look", C.N_LOOK), ("survive", 2)):
        x = lb[k]
        assert x.shape == (D, 10)
        assert (x[~alive] == -1).all(), k                      # dead players are masked
        assert x[alive].max() < n and x.min() >= -1
    it = lb["intent"][alive]
    freq = np.bincount(it, minlength=len(C.INTENTS)) / len(it)
    assert freq.argmax() == C.INTENTS.index("hold")
    assert freq[C.INTENTS.index("plant")] > 0                  # round 1 has a plant
    assert 0.0 < (lb["move"][alive] == C.MOVE_STOP).mean() < 0.6
    # the planter is labelled 'plant' just before his bomb_planted event
    j = int(np.nonzero(rd.pids == rd.plant["pid"])[0][0])
    d = np.searchsorted(lb["di"], rd.plant["tick"] - rd.start_tick) - 4
    assert lb["intent"][d, j] == C.INTENTS.index("plant")


@data
def test_memory_vectorised_equals_sequential(real_round):
    from cs2bot.brain import rounddata as R
    rd, kn, _ = real_round
    for side in ("T", "CT"):
        mem = K.round_memory(rd, kn, side)
        m = K.TeamMemory(side)
        for k in range(0, len(kn["idx"])):
            w = R.world_at(rd, int(kn["idx"][k]))
            pairs, sounds, hurts = K.step_inputs(rd, kn, k)
            m.update(w, pairs, sounds, hurts)
            if k % 25 == 0 or k == len(kn["idx"]) - 1:
                assert m.snapshot() == K.memory_snapshot(rd, mem, k, side), (side, k)
            # dataset footsteps follow the same rule as footstep_sounds(world)
            assert sorted(s["pid"] for s in sounds if s["kind"] == "step") == sorted(s["pid"] for s in K.footstep_sounds(w))


@data
def test_seen_vectorised_equals_scalar(real_round):
    from cs2bot.brain import rounddata as R
    rd, kn, _ = real_round
    rng = np.random.default_rng(0)
    ks = rng.choice(len(kn["idx"]), 30, replace=False)
    for k in ks:
        i = int(kn["idx"][k])
        w = R.world_at(rd, i)
        sm = R.active_smokes(rd, rd.start_tick + i)
        for o in range(10):
            for e in range(10):
                if rd.team[o] != rd.team[e]:
                    assert kn["seen"][k, o, e] == K.seen(w["players"][o], w["players"][e], None, sm)


# ----------------------------------------------------------------------------- features

def _scenario():
    own = [player(0, "T", -500, 0, yaw=90.0, has_bomb=True), player(1, "T", -400, 100, hp=40, weapon_id=9),
           player(2, "T", 0, 0, alive=False, hp=0, weapon_id=0)]
    en = [player(5, "CT", 300, 2000), player(6, "CT", 600, 2400)]
    w = world(own + en, t=30.0, bomb=dict(state="carried", x=-500.0, y=0.0, z=0.0, site=None, planted_t=None))
    mem = K.TeamMemory("T", 0.0).update(w, [[0, 5]], []).snapshot()
    return w, mem


def test_feature_shapes_and_values():
    w, mem = _scenario()
    fx = F.from_world(w, mem, "T")
    assert fx["own"].shape == (5, F.F_OWN) and fx["enemy"].shape == (5, F.F_EN) and fx["glob"].shape == (F.F_G,)
    assert (F.F_OWN, F.F_EN, F.F_G) == (59, 31, 21)
    assert fx["own"].dtype == np.float32
    assert fx["own_mask"].tolist() == [True, True, True, False, False]
    assert fx["enemy_mask"].tolist() == [True, True, False, False, False]
    o = dict(zip(F.OWN_NAMES, fx["own"][1]))
    assert o["hp"] == pytest.approx(0.4) and o["w_sniper"] == 1 and o["alive"] == 1
    assert dict(zip(F.OWN_NAMES, fx["own"][0]))["n_seen"] == pytest.approx(0.2)
    assert (fx["own"][3:] == 0).all()
    g = dict(zip(F.G_NAMES, fx["glob"]))
    assert g["side_T"] == 1 and g["bomb_carried"] == 1 and g["bomb_known"] == 1
    assert g["own_alive"] == pytest.approx(0.4) and g["enemies_alive"] == pytest.approx(0.4)
    e = dict(zip(F.EN_NAMES, fx["enemy"][0]))
    assert e["src_seen"] == 1 and e["seen_now"] == 1 and e["dt"] == 0
    e1 = dict(zip(F.EN_NAMES, fx["enemy"][1]))
    assert e1["src_none"] == 1 and e1["dt"] == pytest.approx(0.0) and e1["hp"] == 1.0
    # with the measured callout delay the team (enemy tokens) does not know yet, but the observer does (own token)
    w, _ = _scenario()
    mem = K.TeamMemory("T").update(w, [[0, 5]], [], [dict(attacker=0, victim=5, dmg=30.0)]).snapshot()
    fx = F.from_world(w, mem, "T")
    e = dict(zip(F.EN_NAMES, fx["enemy"][0]))
    assert e["src_none"] == 1 and e["seen_now"] == 1 and e["hp"] == 1.0
    o0, o1 = dict(zip(F.OWN_NAMES, fx["own"][0])), dict(zip(F.OWN_NAMES, fx["own"][1]))
    assert o0["near_enemy_hp"] == pytest.approx(0.7) and o1["near_enemy_hp"] == pytest.approx(1.0)
    d0 = np.hypot(300 + 500, 2000) / C.DIST_SCALE
    assert o0["near_enemy_dist"] == pytest.approx(d0, rel=1e-5) and o1["near_enemy_dist"] != pytest.approx(o0["near_enemy_dist"])


def test_features_use_only_team_knowledge():
    w, mem = _scenario()
    base = F.from_world(w, mem, "T")
    w2 = copy.deepcopy(w)
    for p in w2["players"]:
        if p["team"] == "CT":     # move / hurt / re-arm the enemies: the T features must not change
            p.update(x=p["x"] + 700, y=p["y"] - 300, hp=1, weapon_id=9, yaw=12.0, has_defuser=True)
    again = F.from_world(w2, mem, "T")
    for k in ("own", "enemy", "glob"):
        assert np.array_equal(base[k], again[k]), k
    # the CT does not know where a carried bomb is; it learns it once the bomb is planted
    mct = K.TeamMemory("CT", 0.0).update(w, [], []).snapshot()
    g = dict(zip(F.G_NAMES, F.from_world(w, mct, "CT")["glob"]))
    assert g["bomb_known"] == 0 and g["bomb_none"] == 1 and g["bomb_x"] == 0
    w3 = dict(w, bomb=dict(state="planted", x=1100.0, y=2500.0, z=96.0, site="A", planted_t=20.0))
    g = dict(zip(F.G_NAMES, F.from_world(w3, mct, "CT")["glob"]))
    assert g["bomb_planted"] == 1 and g["site_A"] == 1 and g["since_plant"] == pytest.approx(10 / 40)
    assert g["time_left"] == pytest.approx(30 / 40)


@data
def test_dataset_features_equal_from_world(real_round):
    from cs2bot.brain import rounddata as R
    from cs2bot.brain.dataset import side_samples
    rd, kn, lb = real_round
    for side in ("T", "CT"):
        ds = side_samples(rd, kn, lb, side)
        mem = K.round_memory(rd, kn, side)
        for d in (0, 37, len(lb["di"]) // 2, len(lb["di"]) - 1):
            i = int(lb["di"][d])
            fx = F.from_world(R.world_at(rd, i), K.memory_snapshot(rd, mem, i // 4, side), side)
            for k in ("own", "enemy", "glob"):
                assert np.array_equal(ds[k][d], fx[k]), (side, d, k)


# ----------------------------------------------------------------------------- model

def _batch(B=3):
    g = torch.Generator().manual_seed(0)
    own = torch.randn(B, 5, F.F_OWN, generator=g)
    en = torch.randn(B, 5, F.F_EN, generator=g)
    gl = torch.randn(B, F.F_G, generator=g)
    om = torch.ones(B, 5, dtype=torch.bool)
    em = torch.tensor([[1, 1, 1, 0, 0]] * B, dtype=torch.bool)
    return own, en, gl, om, em


def test_model_shapes_and_masking():
    torch.manual_seed(0)
    m = BrainNet(F.F_OWN, F.F_EN, F.F_G).eval()
    assert 500_000 <= n_params(m) <= 3_000_000
    own, en, gl, om, em = _batch()
    out = m(own, en, gl, om, em)
    assert out["intent"].shape == (3, 5, 7) and out["move"].shape == (3, 5, 49) and out["look"].shape == (3, 5, 32)
    assert out["survive"].shape == (3, 5) and out["win"].shape == (3,) and out["grid"].shape == (3, 1024)
    en2 = en.clone()
    en2[:, 3:] = 99.0                       # masked enemy slots must not influence anything
    out2 = m(own, en2, gl, om, em)
    for k in out:
        assert torch.allclose(out[k], out2[k], atol=1e-6), k
    en3 = en.clone()
    en3[:, 0] += 1.0
    assert not torch.allclose(m(own, en3, gl, om, em)["intent"], out["intent"])


def test_calibrate_intent():
    m = BrainNet(F.F_OWN, F.F_EN, F.F_G).eval()
    b = _batch()
    a = m(*b)["intent"]
    w = np.array([0.5, 2, 2, 3, 1, 7, 13.0])
    calibrate_intent(m, w)
    c = m(*b)["intent"]
    assert torch.allclose(c - a, -torch.log(torch.tensor(w, dtype=torch.float32)).expand_as(a), atol=1e-5)


def test_grid_target_and_auc():
    from cs2bot.brain import samples as S
    from cs2bot.brain.evaluate import auc
    tgt, valid = S.grid_target(torch.tensor([[3, 3, 10, -1, -1], [-1] * 5]))
    assert valid.tolist() == [True, False]
    assert tgt[0, 3] == pytest.approx(2 / 3) and tgt[0].sum() == pytest.approx(1.0) and tgt[1].sum() == 0
    y = np.array([0, 0, 1, 1])
    assert auc(y, np.array([0.1, 0.4, 0.35, 0.8])) == pytest.approx(0.75)
    assert auc(y, np.array([0.5, 0.5, 0.5, 0.5])) == pytest.approx(0.5)


def test_export_roundtrip(tmp_path):
    from cs2bot.brain.export import export, load_model_json
    torch.manual_seed(1)
    m = BrainNet(F.F_OWN, F.F_EN, F.F_G, d=32, layers=2, heads=4).eval()
    info = export(m, dict(smoke=True), tmp_path / "model.json")
    m2, doc = load_model_json(tmp_path / "model.json")
    assert doc["smoke"] is True and doc["feature_version"] == C.FEATURE_VERSION
    assert len(doc["vocab"]["move"]) == 49 and doc["vocab"]["move"][13] == "walk_90"
    b = _batch()
    for k, v in m(*b).items():
        assert torch.equal(v, m2(*b)[k]), k
    assert info["params"] == n_params(m)


# ----------------------------------------------------------------------------- loader / training fixes
@data
@pytest.mark.parametrize("mid,n_rounds", [("42c82cacb8", 14), ("0312516b8d", 19)])
def test_load_match_keeps_rounds_with_phantom_player(mid, n_rounds):
    from cs2bot.brain import rounddata as R
    rds = R.load_match(mid)
    assert len(rds) == n_rounds
    for rd in rds:
        assert rd.n > 0 and len(rd.pids) == 10 and rd.winner in ("T", "CT")


@data
def test_load_match_real_end_for_spurious_round_end():
    from cs2bot.brain import rounddata as R
    rds = {rd.round_idx: rd for rd in R.load_match("226d3b421f")}
    assert 22 in rds and rds[22].winner == "T" and rds[22].end_tick == 200932
    assert {rd.round_idx for rd in R.load_match("97c7693669")} >= {15}  # null rows only during freeze time


def test_amp_dtype_choice(monkeypatch):
    from cs2bot.brain import train as TR
    cpu, cuda = torch.device("cpu"), torch.device("cuda", 0)
    assert TR.choose_amp_dtype("bf16", cpu) is torch.bfloat16 and TR.choose_amp_dtype("fp16", cuda) is torch.float16
    for cap, want in [((6, 1), torch.float16), ((7, 0), torch.float16), ((7, 5), torch.float16),
                      ((8, 0), torch.bfloat16), ((9, 0), torch.bfloat16)]:
        monkeypatch.setattr(torch.cuda, "get_device_capability", lambda d=None, cap=cap: cap)
        assert TR.choose_amp_dtype("auto", cuda) is want, cap
    with pytest.raises(ValueError):
        TR.choose_amp_dtype("fp32", cuda)


@data
def test_final_checkpoint_is_last_step(tmp_path):
    """Steps after the last periodic eval must still be evaluated and saved (checkpoint_last == last step)."""
    import json
    from cs2bot.brain import dataset as D
    from cs2bot.brain import train as TR
    feat = tmp_path / "brain"
    (feat / "features").mkdir(parents=True)
    d = D.build_match("42c82cacb8")
    man = dict(feature_version=C.FEATURE_VERSION, knowledge_version=C.KNOWLEDGE_VERSION, matches={})
    for mid, split, sl in [("aaaaaaaaaa", "train", slice(0, 2000)), ("bbbbbbbbbb", "val", slice(2000, 2600))]:
        np.savez(feat / "features" / f"{mid}.npz", **{k: v[sl] for k, v in d.items()})
        man["matches"][mid] = dict(split=split, n=len(d["tick"][sl]), rounds=1, file=f"features/{mid}.npz")
    (feat / "manifest.json").write_text(json.dumps(man))
    cfg = TR.merge(TR.DEFAULT, dict(data_dir=str(feat), out=str(tmp_path / "run"), batch_size=256, epochs=2,
                                    eval_every=5, warmup_steps=2, max_val_samples=None, max_minutes=None, amp=False,
                                    model=dict(d=16, layers=1, heads=2, mlp_ratio=2, dropout=0.0)))
    torch.set_num_threads(2)
    TR.train(cfg, "cpu")
    summ = json.loads((tmp_path / "run" / "summary.json").read_text())
    assert summ["stop_reason"] == "epochs" and summ["steps"] == 14 and summ["steps"] % 5 != 0
    assert torch.load(tmp_path / "run" / "checkpoint_last.pt", weights_only=False)["step"] == summ["steps"]
    assert summ["history"][-1]["step"] == summ["steps"]
    assert torch.load(tmp_path / "run" / "checkpoint_best.pt", weights_only=False)["step"] == summ["best_step"]
