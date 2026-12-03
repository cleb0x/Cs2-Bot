"""Measured decisions (cs2bot/brain/decisions.py) and the callout measurement (cs2bot/stats/build_comms.py)."""
from __future__ import annotations

import copy
import json

import numpy as np
import pytest

from cs2bot import paths
from cs2bot.brain import constants as C
from cs2bot.brain import decisions as D
from cs2bot.brain import knowledge as K

HAVE_DATA = (paths.HF_DIR / "labels").is_dir()
data = pytest.mark.skipif(not HAVE_DATA, reason="no pro data")


def player(pid, team, x, y, z=0.0, **kw):
    p = dict(pid=pid, team=team, x=float(x), y=float(y), z=float(z), vx=0.0, vy=0.0, vz=0.0, yaw=0.0, pitch=0.0, hp=100,
             armor=100, helmet=True, weapon_id=7, alive=True, has_bomb=False, has_defuser=False, flash=0.0, ducking=False,
             walking=False, scoped=False, grounded=True)
    p.update(kw)
    return p


def world(players, t=40.0, bomb=None):
    return dict(t=t, bomb=bomb or dict(state="none", x=None, y=None, z=None, site=None, planted_t=None), players=players)


NONE = dict(md_age=None, md_dist=None, kill_age=None, hurt_age=None, hurt_dmg3=0.0, smokes_near=0, fires_near=0, nades_near=0)


def _scene():
    own = [player(0, "CT", 0, 0, hp=15, utility=dict(flash=1, smoke=0, he=0, molotov=1)), player(1, "CT", 300, 0, hp=90),
           player(2, "CT", 2000, 2000, alive=False, hp=0)]
    en = [player(5, "T", 900, 0), player(6, "T", -2000, 0)]
    w = world(own + en)
    m = K.TeamMemory("CT")
    m.update(dict(w, t=39.0), [[1, 5]], [], [dict(attacker=1, victim=5, dmg=60.0)])
    m.update(w, [], [])
    return w, m


def test_feature_layout_and_values():
    assert D.NF == len(D.NAMES) == 95 and D.NAMES[-10:] == ["plan_" + k for k in D.PLAN_FIELDS]
    w, m = _scene()
    x, contact = D.from_world(w, m.snapshot(), "CT", 0, NONE)
    f = dict(zip(D.NAMES, x))
    assert x.dtype == np.float32 and x.shape == (D.NF,)
    assert f["hp"] == pytest.approx(0.15) and f["w_rifle"] == 1 and f["n_flash"] == 0.5 and f["n_molotov"] == 1
    assert f["mates_alive"] == pytest.approx(0.25) and f["near_mate_dist"] == pytest.approx(0.1) and f["near_mate_hp"] == pytest.approx(0.9)
    # player 0 did not see enemy 5: he knows him only through player 1's call (1 s later > the delay)
    assert f["e1_seen"] == 1 and f["e1_via_team"] == 1 and f["e1_hp"] == pytest.approx(0.4)
    assert f["e1_dist"] == pytest.approx(900 / 3000) and f["e1_age"] == pytest.approx(np.log1p(1.0) / np.log1p(60))
    assert f["defending"] == 1 and f["planted"] == 0 and f["bomb_known"] == 0
    assert contact                                     # a known enemy 1 s old at 900 u
    # no plan facts: the defaults (no target known, entry unknown, not rotating)
    assert f["plan_T_known"] == 0 and f["plan_T_to_entry"] == 1 and f["plan_CT_rot"] == 0 and f["plan_T_dist"] == 0
    # player 1 saw him himself
    f1 = dict(zip(D.NAMES, D.from_world(w, m.snapshot(), "CT", 1, NONE)[0]))
    assert f1["e1_via_team"] == 0 and f1["e1_hp"] == pytest.approx(0.4)


def test_features_use_only_knowledge():
    w, m = _scene()
    base, c0 = D.from_world(w, m.snapshot(), "CT", 0, NONE)
    w2 = copy.deepcopy(w)
    for p in w2["players"]:
        if p["team"] == "T":
            p.update(x=p["x"] + 500, y=p["y"] - 400, hp=3, weapon_id=9, yaw=33.0, has_bomb=True)
    again, c1 = D.from_world(w2, m.snapshot(), "CT", 0, NONE)
    assert np.array_equal(base, again) and c0 == c1


def test_plan_facts_features():
    w, m = _scene()
    plan = dict(CT_rot=1, CT_rot_since=5.0, CT_rot_dist=1500.0)
    f = dict(zip(D.NAMES, D.from_world(w, m.snapshot(), "CT", 0, NONE, plan)[0]))
    pc = D.PLAN_CAPS
    assert f["plan_CT_rot"] == 1 and f["plan_CT_rot_since"] == pytest.approx(5.0 / pc["rot_s"])
    assert f["plan_CT_rot_dist"] == pytest.approx(1500.0 / pc["dist_u"]) and f["plan_T_known"] == 0
    tplan = dict(T_known=1, T_left=1, T_entered=0, T_to_entry=6.0, T_since_entry=0.0, T_dist=4500.0, T_on_target=0)
    g = dict(zip(D.NAMES, D.from_world(w, m.snapshot(), "CT", 0, NONE, tplan)[0]))
    assert g["plan_T_left"] == 1 and g["plan_T_to_entry"] == pytest.approx(6.0 / pc["to_entry_s"]) and g["plan_T_dist"] == 1.0
    # the other inputs do not change with the plan facts
    base = D.from_world(w, m.snapshot(), "CT", 0, NONE)[0]
    assert np.array_equal(base[:-10], D.from_world(w, m.snapshot(), "CT", 0, NONE, tplan)[0][:-10])


def test_contact_gate():
    """The measured gate (decisions.CONTACT, chosen by `decisions gate`): an enemy in sight, an enemy known <= 4 s and
    <= 1,200 u, a hit or a teammate's death within 1,000 u in the last 10 s (the features' window)."""
    assert D.CONTACT == dict(age_s=4.0, dist=1200.0, hurt_s=10.0, mate_death_s=10.0, mate_death_dist=1000.0)
    own = [player(0, "T", 0, 0), player(1, "T", 100, 0)]
    en = [player(5, "CT", 3000, 0)]
    w = world(own + en, t=20.0)
    snap = K.TeamMemory("T").update(w, [], []).snapshot()
    _, c = D.from_world(w, snap, "T", 0, NONE)
    assert not c                                        # nothing known
    for rec, want in ((dict(NONE, hurt_age=1.0), True), (dict(NONE, hurt_age=9.0), True), (dict(NONE, hurt_age=11.0), False),
                      (dict(NONE, md_age=8.0, md_dist=800.0), True), (dict(NONE, md_age=2.0, md_dist=1200.0), False)):
        assert D.from_world(w, snap, "T", 0, rec)[1] == want, rec
    snap2 = K.TeamMemory("T").update(w, [[0, 5]], []).snapshot()
    assert D.from_world(w, snap2, "T", 0, NONE)[1]      # he sees an enemy (3000 u away)


@data
def test_dataset_rows_equal_world_features():
    from cs2bot.brain import kcache, labels as LB, rounddata as R
    rounds, kns = kcache.load("2762714ec0")
    ex = D.match_extras("2762714ec0")
    rd, kn = rounds[2], kns[2]
    raws = []
    smp = D.round_samples(rd, kn, LB.round_labels(rd, kn), ex, raw_out=raws)
    mems = {s: K.round_memory(rd, kn, s) for s in ("T", "CT")}
    n = 0
    for side, pid, ticks, sel, r in raws[:4]:
        for q in np.nonzero(sel)[0][::40]:
            i = int(ticks[q]) - rd.start_tick
            w = R.world_at(rd, i)
            for p in w["players"]:
                if p["pid"] == pid:
                    p["utility"] = {k: int(r["n_" + k][q]) for k in ("flash", "smoke", "he", "molotov")}
            snap = K.memory_snapshot(rd, mems[side], i // 4, side)
            rec = {k: (None if not np.isfinite(r[k][q]) else float(r[k][q])) for k in ("md_age", "md_dist", "kill_age", "hurt_age")}
            rec.update({k: float(r[k][q]) for k in ("hurt_dmg3", "smokes_near", "fires_near", "nades_near")})
            x, c = D.from_world(w, snap, side, pid, rec)
            row = np.nonzero((smp["tick"] == ticks[q]) & (smp["pid"] == pid))[0][0]
            assert np.abs(smp["X"][row] - x).max() < 1e-5 and bool(smp["contact"][row]) == c
            n += 1
    assert n > 10


def test_exported_model_and_comms_files():
    doc = json.loads((C.ROOT / "web" / "data" / "brain" / "decisions.json").read_text())
    assert doc["format"] == "cs2bot-decisions" and doc["feature_names"] == list(D.NAMES)
    assert doc["contact"] == D.CONTACT and doc["plan_caps"] == D.PLAN_CAPS and doc["target"]["hold_u"] == D.TARGET_HOLD_U
    # the gate study chose the shipped gate (val), and the measured commitment beats the former 2 s rule's family (val)
    gs = doc["gate_study"]
    assert {k: float(v) for k, v in gs["best"]["gate"].items() if k != "seen"} == D.CONTACT
    assert gs["best"]["val_ll"] > gs["splits"]["val"]["former_gate"][0] and gs["former"] == D.FORMER_CONTACT
    assert doc["commit"]["form"] == "events_tau" and len(doc["commit"]["w"]) == 6
    assert doc["call_delay_s"] == C.CALL_DELAY_S and doc["intents"] == list(C.INTENTS)
    m, mean, std, _ = D.load_export()
    w, mem = _scene()
    x, _ = D.from_world(w, mem.snapshot(), "CT", 0, NONE)
    p = D.predict(m, x[None], mean, std)[0]
    assert p.shape == (7,) and abs(p.sum() - 1) < 1e-5
    comms = json.loads((C.ROOT / "web" / "data" / "stats" / "comms.json").read_text())
    q = comms["call"]
    # the knowledge model uses the measured delay: median onset minus the mean 8 Hz decision wait, on the 1/16 s grid
    assert C.CALL_DELAY_S == q["delay_s"] == round((q["onset_median_s"] - 1 / 16) * 16) / 16
    tr = comms["by_split"]["train"]
    assert tr["seen"]["n"] > 1000 and tr["seen"]["onset"]["excess_by_4s"] > 0.15


def test_retake_model_file():
    from cs2bot.stats import build_retake as BR
    doc = json.loads((C.ROOT / "web" / "data" / "stats" / "retake.json").read_text())
    w = np.array(doc["model"]["coef"])
    assert doc["model"]["features"] == BR.FEATURES and len(w) == len(BR.FEATURES)
    for e in doc["examples"]:
        p = 1 / (1 + np.exp(-(BR.features([e["n_ct"]], [e["n_t"]], [e["slack"]], [e["hp_mean"]])[0] @ w)))
        assert abs(p - e["p_save"]) < 1e-6
    # fitted on train, better than the base rate on val + test; more Ts alive -> more saves, more slack -> fewer
    ev = doc["eval"]["val+test"]
    assert ev["log_loss"] < ev["log_loss_base_rate"]
    assert w[BR.FEATURES.index("n_t")] > 0 and w[BR.FEATURES.index("slack_10")] < 0
    tm = doc["t_model"]
    tw = np.array(tm["coef"])
    assert tm["features"] == BR.T_FEATURES and len(tw) == len(BR.T_FEATURES)
    for e in tm["examples"]:
        x = BR.t_features([e["n_t"]], [e["n_ct"]], [e["left"]], [e["site_dist"]], [e["bomb"]], [e["hp_mean"]])[0]
        assert abs(1 / (1 + np.exp(-(x @ tw))) - e["p_save"]) < 1e-6
    assert tm["eval"]["val+test"]["log_loss"] < tm["eval"]["val+test"]["log_loss_base_rate"]
    assert tw[BR.T_FEATURES.index("n_ct")] > 0 and tw[BR.T_FEATURES.index("n_t")] < 0


@data
def test_retake_decision_points():
    from cs2bot.brain import rounddata as R
    from cs2bot.stats import build_retake as BR
    pts = [q for rd in R.load_match("2762714ec0") for q in BR.round_points(rd)]
    assert len(pts) > 10
    for q in pts:
        # left = the time to the explosion (41.0 s after the pro plant event, postplant.json explode_s)
        assert q["n_ct"] >= 1 and q["n_t"] >= 1 and 1.0 <= q["left"] <= BR.need_setup()[2] and q["save"] in (0, 1)
        assert abs(q["slack"] - (q["left"] - q["need"])) < 1e-2
    tp = [q for rd in R.load_match("2762714ec0") for q in BR.t_round_points(rd)]
    assert len(tp) > 5 and all(q["left"] <= BR.T_WINDOW_S and q["n_t"] >= 1 and q["n_ct"] >= 1 for q in tp)


@data
def test_plan_facts_on_pro_rounds():
    """planfacts.py on the rounds of a val match: the T facts follow the T plans' commit (first T on the target site =
    the plant site, else the first entry) and the commit-clock release, the CT facts the ctplans rotation event; all
    end at the plant."""
    from cs2bot.brain import planfacts as PF
    from cs2bot.stats import build_ctplans as BC
    plans = D.match_plans("2762714ec0", "val")
    n_left = n_rot = 0
    for ridx, f in plans.items():
        T, P = f["T_known"], f["_plan"]
        if P is None:
            assert not T.any() and not f["T_left"].any()
        else:
            s_l, s_e = P["s_left"], P["s_entry"]
            assert s_l <= s_e <= P["plant_s"]
            known_rows = np.flatnonzero(T.any(1))
            assert known_rows.max() < P["plant_s"]                         # nothing after the plant
            assert not f["T_left"][:s_l].any() and not f["T_entered"][:s_e].any()
            assert (f["T_entered"] <= f["T_left"]).all() and (f["T_left"] <= T).all()
            on = f["T_on_target"][s_e]
            assert on.max() == 1                                           # the commit: a T stands on the target site
            fin = np.isfinite(f["T_to_entry"]) & (T > 0)
            assert (f["T_to_entry"][fin] >= 0).all()
            n_left += int(f["T_left"].any())
        rot = f["CT_rot"] > 0
        if rot.any():
            n_rot += 1
            assert (f["CT_rot_since"][rot] <= BC.ROT_WIN + 1e-6).all() and (f["CT_rot_dist"][rot] >= BC.R_AT - 1e-6).all()
            assert not (rot & (T > 0)).any()                              # T and CT facts never on the same player
    assert n_left > 5 and n_rot > 2 and len(PF.FIELDS) == len(D.PLAN_FIELDS)
