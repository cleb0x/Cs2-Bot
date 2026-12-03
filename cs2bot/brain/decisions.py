"""Measured intent choice: what pros chose in the same combination of circumstances (docs/SIM.md "Rule brain").

One sample = one living player at a decision step (4 Hz: every 2nd 8 Hz brain decision). Inputs are only what that
player knows at that moment (the two-layer knowledge model of knowledge.py: his own perception at once, his team's
calls after the measured delay; teammates' state from the HUD; the scoreboard; the bomb as his side can know it;
recent events he saw; utility he can see) and the plan facts of his own team (planfacts.py: the T team's release,
first entry and target site, his CT rotation; the same definitions as the plan layers). Target = the intent label of
the pro's next 2 s (labels.py, the rules of docs/BRAIN.md: hold, peek, push, fall_back, rotate, plant, defuse), with
'hold' = he stays within TARGET_HOLD_U (a slower relocation is 'rotate').

The CONTACT gate decides where the rule brain lets the model choose instead of the plan (chosen by the val
log-likelihood over all decisions, decisions_study.gate_study); the model is trained on every decision or on the
gate's (`train --pop`, compared in contact); the commitment is the pros' measured keep probability
(decisions_study.commit_study, decide.js keepProb).

`build(r)` is the one vectorised feature implementation (web/js/sim/decide.js mirrors it; the parity fixture
tests/fixtures/decide_parity.json checks both). `arrays_from_world()` feeds it one CONTRACTS world + memory
snapshot + recent events + plan facts (N = 1); `round_samples()` feeds it a recorded round.

  python -m cs2bot.brain.decisions build  [--jobs 2]          # samples of the 40 annotated matches (cached)
  python -m cs2bot.brain.decisions train [--pop all]          # fit on train, early stop on val, metrics on val/test
  python -m cs2bot.brain.decisions gate | commit              # the gate and the commitment (decisions_study.py)
  python -m cs2bot.brain.decisions export                     # web/data/brain/decisions.json
"""
from __future__ import annotations

import argparse
import json
import math
import os
import time
from pathlib import Path

import numpy as np

from cs2bot import paths
from cs2bot.attribution import ATTRIBUTION

from . import constants as C
from . import kcache
from . import knowledge as K

FEATURE_VERSION = "decide-features-v2"     # v2: the plan facts of the player's own team (planfacts.py)
OUT_DIR = kcache.DECISIONS_DIR      # $CS2_DECISIONS_DIR, default $CS2_PROCESSED/decisions (samples, runs)
FOURIER_F = (1.0, 2.0, 4.0, 8.0)
WGROUPS = ("pistol", "smg", "rifle", "sniper", "other")
# contact gate (the situations in which the rule brain lets the measured model choose instead of the plan): the best
# setting of decisions_study.GRID by the val log-likelihood over all decisions (`decisions gate`, gate.json); the former
# hand-set gate (the triggers of the former score table) is kept for the comparison
CONTACT = dict(age_s=4.0, dist=1200.0, hurt_s=10.0, mate_death_s=10.0, mate_death_dist=1000.0)
FORMER_CONTACT = dict(age_s=4.0, dist=1600.0, hurt_s=2.0, mate_death_s=2.5, mate_death_dist=1000.0)
RECENT = dict(window_s=10.0, mate_death_dist=1000.0, hurt_sum_s=3.0, smoke_dist=1000.0, fire_dist=400.0,
              nade_dist=1500.0, nade_s=3.0, info_recent_s=5.0, e1_max_age_s=10.0, near_hp_dist=1500.0,
              bomb_near_dist=300.0, bomb_near_age_s=2.0)
STRIDE = 2      # every 2nd decision step (4 Hz)
# The model's target: the pro's intent label over the next 2 s (labels.py), except that 'hold' means he stays within
# TARGET_HOLD_U of where he is (the plan layers' hold radius: build_tplans / build_ctplans / movement.json 150 u). A
# slower relocation that labels.py also calls 'hold' (net 150-320 u in 2 s, a walk) is a move on with the plan:
# 'rotate' (the rule brain's body stands still on 'hold' and follows the plan's goal on 'rotate').
TARGET_HOLD_U = 150.0
SITES = {k: tuple(C.map_meta()["places"]["Bombsite" + k][:2]) for k in ("A", "B")}   # map.json place centres

NAMES = (["side_T", "hp", "armor", "helmet"] + [f"w_{g}" for g in WGROUPS]
         + ["has_bomb", "has_defuser", "n_flash", "n_smoke", "n_he", "n_molotov", "speed", "v_toward", "ducking",
            "walking", "scoped", "blind", "x", "y", "z"]
         + [f"pos_{k}" for k in range(4 * len(FOURIER_F))]
         + ["mates_alive", "near_mate_dist", "near_mate_hp", "mates_500", "mates_1000", "mates_hp_mean",
            "enemies_alive", "adv", "e1_dist", "e1_age", "e1_seen", "e1_heard", "e1_seen_now", "e1_hp", "e1_sin",
            "e1_cos", "e1_via_team", "e2_dist", "e2_age", "known_1000", "known_2000", "see_n", "en_hp_sum",
            "min_hp_near", "t", "left", "planted", "bomb_loose", "site_A", "site_B", "since_plant", "bomb_dist",
            "bomb_known", "defending", "e_near_bomb", "dist_A", "dist_B", "md_age", "md_dist", "kill_age", "hurt_age", "hurt_dmg3", "smokes_near",
            "fires_near", "nades_near"]
         # the plan facts of his own team (planfacts.py; tplan.js planFacts / ctplan.js rotationFacts in the simulator)
         + ["plan_T_known", "plan_T_left", "plan_T_entered", "plan_T_to_entry", "plan_T_since_entry", "plan_T_dist",
            "plan_T_on_target", "plan_CT_rot", "plan_CT_rot_since", "plan_CT_rot_dist"])
NF = len(NAMES)
# raw plan facts (planfacts.FIELDS) and their normalisation caps (s, u)
PLAN_FIELDS = ("T_known", "T_left", "T_entered", "T_to_entry", "T_since_entry", "T_dist", "T_on_target",
               "CT_rot", "CT_rot_since", "CT_rot_dist")
PLAN_CAPS = dict(to_entry_s=30.0, since_entry_s=20.0, dist_u=3000.0, rot_s=25.0)


def wgroup_table() -> dict:
    out = {}
    for k, v in C.weapons().items():
        c = v["category"]
        out[int(k)] = WGROUPS.index(c) if c in WGROUPS else WGROUPS.index("other")
    return out


_WG = None


def _wg(wid: np.ndarray) -> np.ndarray:
    global _WG
    if _WG is None:
        _WG = wgroup_table()
    other = WGROUPS.index("other")
    flat = np.asarray(wid).ravel()
    return np.array([_WG.get(int(w), other) for w in flat], dtype=np.int64).reshape(np.shape(wid))


def _norm(x, lo, hi):
    return 2.0 * (np.asarray(x, dtype=np.float64) - lo) / (hi - lo) - 1.0


def build(r: dict) -> tuple[np.ndarray, np.ndarray]:
    """Vectorised features. r: arrays with leading dim N (see arrays_from_world for the fields).
    Returns (X [N, NF] float32, contact [N] bool)."""
    f = lambda k: np.asarray(r[k], dtype=np.float64)
    N = len(f("t"))
    b = C.bounds()
    yaw = np.radians(f("yaw"))
    px, py = f("x"), f("y")
    # ---- enemies (the player's view)
    epres = np.asarray(r["e_present"], bool) & ~np.asarray(r["e_dead"], bool)
    esrc = np.asarray(r["e_src"], dtype=np.int64)
    eage = np.maximum(f("e_age"), 0.0)
    ex, ey = f("e_x"), f("e_y")
    ed = np.hypot(ex - px[:, None], ey - py[:, None])
    known = epres & (esrc > 0)
    cand = known & (eage <= RECENT["e1_max_age_s"])
    dm = np.where(cand, ed, np.inf)
    order = np.argsort(dm, axis=1, kind="stable")
    j1, j2 = order[:, 0], order[:, 1]
    rows = np.arange(N)
    has1 = np.isfinite(dm[rows, j1])
    has2 = np.isfinite(dm[rows, j2])
    d1, d2 = np.where(has1, dm[rows, j1], 0.0), np.where(has2, dm[rows, j2], 0.0)
    a1, a2 = eage[rows, j1], eage[rows, j2]
    ux = np.where(has1, (ex[rows, j1] - px) / np.maximum(d1, 1e-6), 0.0)
    uy = np.where(has1, (ey[rows, j1] - py) / np.maximum(d1, 1e-6), 0.0)
    brg = np.arctan2(ey[rows, j1] - py, ex[rows, j1] - px) - yaw
    ehp = f("e_hp")
    recent = known & (eage < RECENT["info_recent_s"])
    near_hp = np.where(recent & (ed < RECENT["near_hp_dist"]), ehp, np.inf).min(1)
    seen_now = np.asarray(r["e_seen_now"], bool) & epres
    # ---- mates
    mal = np.asarray(r["m_present"], bool) & np.asarray(r["m_alive"], bool)
    md = np.where(mal, np.hypot(f("m_x") - px[:, None], f("m_y") - py[:, None]), np.inf)
    jm = md.argmin(1)
    hasm = np.isfinite(md[rows, jm])
    nmates = mal.sum(1)
    mhp = np.where(mal, f("m_hp"), 0.0)
    # ---- bomb
    bvis, bknown = _bomb_view(r["b_state"], r["side_T"])
    planted = bvis == C.BOMB_STATES.index("planted")
    planted_like = np.isin(bvis, [C.BOMB_STATES.index(s) for s in ("planted", "defused", "exploded")])
    t = f("t")
    ptime = np.where(planted_like, f("planted_t"), 0.0)
    site = np.asarray(r["site"], dtype=np.int64)
    bd = np.hypot(f("b_x") - px, f("b_y") - py)
    side_T = f("side_T")
    # ---- recent
    inf_or = lambda v: np.where(np.isfinite(v), v, np.inf)
    md_age, md_dist = inf_or(f("md_age")), inf_or(f("md_dist"))
    kill_age, hurt_age = inf_or(f("kill_age")), inf_or(f("hurt_age"))
    cap10 = lambda v: np.where(np.isfinite(v), np.minimum(v, RECENT["window_s"]) / RECENT["window_s"], 1.0)
    wg = _wg(r["wid"])
    xn, yn, zn = _norm(px, b["xmin"], b["xmax"]), _norm(py, b["ymin"], b["ymax"]), _norm(f("z"), b["zmin"], b["zmax"])
    four = []
    for fr in FOURIER_F:
        four += [np.sin(math.pi * fr * xn), np.cos(math.pi * fr * xn), np.sin(math.pi * fr * yn), np.cos(math.pi * fr * yn)]
    cols = [side_T, f("hp") / 100.0, f("armor") / 100.0, f("helmet")]
    cols += [(wg == k).astype(np.float64) for k in range(len(WGROUPS))]
    cols += [f("has_bomb"), f("has_defuser"), np.minimum(f("n_flash"), 2.0) / 2.0, np.minimum(f("n_smoke"), 1.0),
             np.minimum(f("n_he"), 1.0), np.minimum(f("n_molotov"), 1.0),
             np.minimum(np.hypot(f("vx"), f("vy")), 500.0) / 250.0,
             np.clip((f("vx") * ux + f("vy") * uy) / 250.0, -2.0, 2.0),
             f("ducking"), f("walking"), f("scoped"), np.clip(f("flash"), 0.0, 5.0) / 5.0, xn, yn, zn]
    cols += four
    cols += [nmates / 4.0,
             np.where(hasm, np.minimum(md[rows, jm], 3000.0) / 3000.0, 1.0),
             np.where(hasm, f("m_hp")[rows, jm] / 100.0, 0.0),
             (md <= 500.0).sum(1) / 4.0, (md <= 1000.0).sum(1) / 4.0,
             np.where(nmates > 0, mhp.sum(1) / np.maximum(nmates, 1) / 100.0, 0.0),
             f("enemies_alive") / 5.0, (1.0 + nmates - f("enemies_alive")) / 5.0,
             np.where(has1, np.minimum(d1, 3000.0) / 3000.0, 1.0),
             np.where(has1, np.log1p(np.minimum(a1, 60.0)) / math.log1p(60.0), 1.0),
             np.where(has1, (esrc[rows, j1] == C.SOURCE_SEEN).astype(np.float64), 0.0),
             np.where(has1, (esrc[rows, j1] == C.SOURCE_HEARD).astype(np.float64), 0.0),
             np.where(has1, seen_now[rows, j1].astype(np.float64), 0.0),
             np.where(has1, ehp[rows, j1] / 100.0, 1.0),
             np.where(has1, np.sin(brg), 0.0), np.where(has1, np.cos(brg), 0.0),
             np.where(has1, np.asarray(r["e_via_team"], np.float64)[rows, j1], 0.0),
             np.where(has2, np.minimum(d2, 3000.0) / 3000.0, 1.0),
             np.where(has2, np.log1p(np.minimum(a2, 60.0)) / math.log1p(60.0), 1.0),
             (recent & (ed < 1000.0)).sum(1) / 5.0, (recent & (ed < 2000.0)).sum(1) / 5.0,
             seen_now.sum(1) / 5.0,
             np.where(epres, ehp, 0.0).sum(1) / 500.0,
             np.where(np.isfinite(near_hp), near_hp / 100.0, 1.0),
             np.clip(t / C.ROUND_SECONDS, 0.0, 2.0),
             np.where(planted, np.clip((C.C4_SECONDS - (t - ptime)) / C.C4_SECONDS, 0.0, 1.0),
                      np.clip((C.ROUND_SECONDS - t) / C.ROUND_SECONDS, 0.0, 1.0)),
             planted.astype(np.float64),
             np.isin(bvis, [C.BOMB_STATES.index("carried"), C.BOMB_STATES.index("dropped")]).astype(np.float64),
             (planted_like & (site == 1)).astype(np.float64), (planted_like & (site == 2)).astype(np.float64),
             np.where(planted_like, np.clip((t - ptime) / C.C4_SECONDS, 0.0, 1.5), 0.0),
             np.where(bknown, np.minimum(bd, 3000.0) / 3000.0, 1.0), bknown.astype(np.float64),
             (((side_T < 0.5) & ~planted_like) | ((side_T > 0.5) & planted_like)).astype(np.float64),
             np.where(bknown, (known & (eage < RECENT["bomb_near_age_s"])
                               & (np.hypot(ex - f("b_x")[:, None], ey - f("b_y")[:, None]) <= RECENT["bomb_near_dist"])).sum(1), 0) / 5.0,
             np.minimum(np.hypot(px - SITES["A"][0], py - SITES["A"][1]), 3000.0) / 3000.0,
             np.minimum(np.hypot(px - SITES["B"][0], py - SITES["B"][1]), 3000.0) / 3000.0,
             cap10(md_age), np.where(np.isfinite(md_dist), np.minimum(md_dist, 1000.0) / 1000.0, 1.0),
             cap10(kill_age), cap10(hurt_age), np.minimum(f("hurt_dmg3"), 100.0) / 100.0,
             np.minimum(f("smokes_near"), 3.0) / 3.0, np.minimum(f("fires_near"), 2.0) / 2.0,
             np.minimum(f("nades_near"), 3.0) / 3.0]
    # ---- the plan facts of his own team (raw seconds / units; T_to_entry = inf when the plan's entry is unknown)
    pc = PLAN_CAPS
    te = f("T_to_entry")
    cols += [f("T_known"), f("T_left"), f("T_entered"),
             np.where(np.isfinite(te), np.minimum(np.maximum(te, 0.0), pc["to_entry_s"]) / pc["to_entry_s"], 1.0),
             np.clip(f("T_since_entry"), 0.0, pc["since_entry_s"]) / pc["since_entry_s"],
             np.clip(f("T_dist"), 0.0, pc["dist_u"]) / pc["dist_u"], f("T_on_target"), f("CT_rot"),
             np.clip(f("CT_rot_since"), 0.0, pc["rot_s"]) / pc["rot_s"], np.clip(f("CT_rot_dist"), 0.0, pc["dist_u"]) / pc["dist_u"]]
    X = np.stack([np.broadcast_to(c, (N,)) for c in cols], -1)
    assert X.shape[1] == NF, (X.shape, NF)
    G = CONTACT
    if G is None:                       # no gate: the model decides every decision
        contact = np.ones(N, bool)
    else:
        contact = has1 & (a1 <= G["age_s"]) & (d1 <= G["dist"])
        if G.get("seen", True):
            contact |= seen_now.sum(1) > 0
        if G.get("hurt_s", 0) > 0:
            contact |= hurt_age <= G["hurt_s"]
        if G.get("mate_death_s", 0) > 0:
            contact |= (md_age <= G["mate_death_s"]) & (md_dist <= G["mate_death_dist"])
    return X.astype(np.float32), contact


def _bomb_view(state, side_T):
    from .features import team_bomb_view
    return team_bomb_view(state, side_T)


# ----------------------------------------------------------------------------- one sample from a world
SELF_FIELDS = ("hp", "armor", "helmet", "has_bomb", "has_defuser", "vx", "vy", "ducking", "walking", "scoped", "flash",
               "x", "y", "z", "yaw")


def plan_defaults() -> dict:
    """Raw plan facts of a player without a plan (CT not rotating, T after the plant or without a known target)."""
    return {k: (np.inf if k == "T_to_entry" else 0.0) for k in PLAN_FIELDS}


def arrays_from_world(world: dict, snap: dict, side: str, pid: int, recent: dict, plan: dict | None = None) -> dict:
    """N = 1 raw arrays for player `pid` of `side`: world = CONTRACTS world (own players only are read, plus
    `utility` {flash, smoke, he, molotov} of the player), snap = TeamMemory.snapshot() of his team, recent =
    {md_age, md_dist, kill_age, hurt_age, hurt_dmg3, smokes_near, fires_near, nades_near} (None = never), plan = the
    raw plan facts of his own team (PLAN_FIELDS; missing keys = plan_defaults(); T_to_entry None = unknown)."""
    me = next(p for p in world["players"] if p["pid"] == pid)
    mates = sorted([p for p in world["players"] if p["team"] == side and p["pid"] != pid], key=lambda p: p["pid"])[:4]
    view = K.snapshot_view(snap, pid)
    ens = [view[k] for k in sorted(view)][:5]
    r = {k: np.array([float(me.get(k) or 0.0)]) for k in SELF_FIELDS}
    u = me.get("utility") or {}
    for k in ("flash", "smoke", "he", "molotov"):
        r["n_" + k] = np.array([float(u.get(k, 0))])
    r["wid"] = np.array([int(me.get("weapon_id") or 0)])
    r["side_T"] = np.array([1.0 if side == "T" else 0.0])
    r["t"] = np.array([float(world["t"])])
    for k in ("m_present", "m_alive", "m_x", "m_y", "m_hp"):
        r[k] = np.zeros((1, 4))
    for s, q in enumerate(mates):
        r["m_present"][0, s] = 1
        r["m_alive"][0, s] = 1.0 if q["alive"] else 0.0
        r["m_x"][0, s], r["m_y"][0, s], r["m_hp"][0, s] = q["x"], q["y"], float(q["hp"])
    for k in ("e_present", "e_dead", "e_src", "e_age", "e_x", "e_y", "e_seen_now", "e_hp", "e_via_team"):
        r[k] = np.zeros((1, 5))
    for s, e in enumerate(ens):
        r["e_present"][0, s] = 1
        r["e_dead"][0, s] = 1.0 if e["dead"] else 0.0
        r["e_src"][0, s] = C.SOURCES.index(e["source"])
        r["e_age"][0, s] = float(world["t"]) - e["t"]
        r["e_x"][0, s], r["e_y"][0, s] = e["x"], e["y"]
        r["e_seen_now"][0, s] = 1.0 if e["seen_now"] else 0.0
        r["e_hp"][0, s] = e["hp"]
        r["e_via_team"][0, s] = 1.0 if e["via"] == "team" else 0.0
    r["e_src"] = r["e_src"].astype(np.int64)
    r["enemies_alive"] = np.array([float(snap["enemies_alive"])])
    bm = world.get("bomb") or {}
    st = bm.get("state") or "none"
    r["b_state"] = np.array([C.BOMB_STATES.index(st) if st in C.BOMB_STATES else 0])
    r["b_x"], r["b_y"] = np.array([float(bm.get("x") or 0.0)]), np.array([float(bm.get("y") or 0.0)])
    r["site"] = np.array([{"A": 1, "B": 2}.get(bm.get("site"), 0)])
    r["planted_t"] = np.array([float(bm["planted_t"]) if bm.get("planted_t") is not None else 0.0])
    for k in ("md_age", "md_dist", "kill_age", "hurt_age"):
        v = recent.get(k)
        r[k] = np.array([np.inf if v is None else float(v)])
    for k in ("hurt_dmg3", "smokes_near", "fires_near", "nades_near"):
        r[k] = np.array([float(recent.get(k) or 0.0)])
    pd_ = plan_defaults()
    for k in PLAN_FIELDS:
        v = (plan or {}).get(k, pd_[k])
        r[k] = np.array([np.inf if v is None else float(v)])
    return r


def from_world(world, snap, side, pid, recent, plan=None):
    X, contact = build(arrays_from_world(world, snap, side, pid, recent, plan))
    return X[0], bool(contact[0])


# ----------------------------------------------------------------------------- recorded rounds
def match_extras(mid: str) -> dict:
    """Per match: inventory grenade counts [round_idx] -> arrays, and events for kills / fires / flashes / HE."""
    import polars as pl
    from cs2bot.data import load as L
    st = pl.read_parquet(L._p(mid, "states"), columns=["tick", "player_id", "round_idx", "inventory_ids"])
    cnt = lambda ids: pl.col("inventory_ids").list.eval(pl.element().is_in(ids).cast(pl.Int16)).list.sum().fill_null(0)
    st = st.with_columns([cnt([43]).alias("n_flash"), cnt([45]).alias("n_smoke"), cnt([44]).alias("n_he"),
                          cnt([46, 48]).alias("n_molotov")]).drop("inventory_ids")
    ev = L.load_events(mid)
    return dict(inv=st, ev=ev)


def round_samples(rd, kn: dict, lb: dict, extras: dict, stride: int = STRIDE, raw_out: list | None = None,
                  plan: dict | None = None) -> dict:
    """Samples of one recorded round, both sides: X [M, NF], contact [M], intent [M], plus keys. plan = the round's
    raw plan facts (planfacts.round_facts: [S, 10] per field on the 4 Hz grid of the decision samples, players in
    the round's pid order); None = plan_defaults() for everyone."""
    import pandas as pd
    import polars as pl
    a = rd.a
    di_all = lb["di"]
    keep = np.arange(0, len(di_all), stride)
    di = di_all[keep]
    D = len(di)
    step = C.TICK_RATE // C.KNOWLEDGE_HZ
    kd = np.minimum(di // step, len(kn["idx"]) - 1)
    t = di / C.TICK_RATE
    n = rd.n
    pidx = {int(p): j for j, p in enumerate(rd.pids)}
    # inventory counts at the decision ticks
    inv = extras["inv"].filter((pl.col("round_idx") == rd.round_idx) & pl.col("tick").is_in((rd.start_tick + di).tolist()))
    invc = {k: np.zeros((D, 10)) for k in ("n_flash", "n_smoke", "n_he", "n_molotov")}
    if inv.height:
        ti = np.searchsorted(rd.start_tick + di, inv["tick"].to_numpy())
        pj = np.array([pidx.get(int(p), -1) for p in inv["player_id"].to_numpy()])
        ok = (pj >= 0) & (ti < D)
        for k in invc:
            invc[k][ti[ok], pj[ok]] = inv[k].to_numpy()[ok]
    ev = extras["ev"]
    e_r = ev[(ev.round_idx == rd.round_idx) & (ev.tick >= rd.start_tick) & (ev.tick <= rd.last_tick)]
    # own deaths: tick + position, kills per attacker, hurts per victim
    alive = a["player_alive"]
    dead_at = np.where((~alive).any(0), (~alive).argmax(0), n)
    P = np.stack([a["pos_x"], a["pos_y"], a["pos_z"]], -1)
    death_pos = P[np.clip(dead_at - 1, 0, n - 1), np.arange(10)]
    kills = [[] for _ in range(10)]
    for d in e_r[e_r.event == "player_death"].itertuples():
        if pd.isna(d.attacker_id) or pd.isna(d.player_id):
            continue
        aj, vj = pidx.get(int(d.attacker_id)), pidx.get(int(d.player_id))
        if aj is not None and vj is not None and rd.team[aj] != rd.team[vj]:
            kills[aj].append(int(d.tick) - rd.start_tick)
    hurts = [[] for _ in range(10)]
    for (tk, aj, vj, dmg) in rd.hurts:
        hurts[vj].append((tk - rd.start_tick, dmg))
    fires = []
    st_ = e_r[e_r.event == "inferno_startburn"]
    ex_ = ev[(ev.round_idx == rd.round_idx) & (ev.event == "inferno_expire")]
    for f_ in st_.itertuples():
        c = ex_[(ex_.entity_id == f_.entity_id) & (ex_.tick >= f_.tick)]
        t1 = int(c.tick.iloc[0]) if len(c) else int(f_.tick) + 7 * C.TICK_RATE
        fires.append((float(f_.event_x), float(f_.event_y), int(f_.tick) - rd.start_tick, t1 - rd.start_tick))
    nades = []
    for f_ in e_r[e_r.event.isin(["flashbang_detonate", "hegrenade_detonate"])].itertuples():
        tj = pidx.get(int(f_.player_id)) if not pd.isna(f_.player_id) else None
        if tj is not None:
            nades.append((float(f_.event_x), float(f_.event_y), int(f_.tick) - rd.start_tick, rd.team[tj]))
    out = {k: [] for k in ("X", "contact", "intent", "tick", "pid", "side_T", "net", "hold_area")}
    for side in ("T", "CT"):
        mem = K.round_memory(rd, kn, side)
        vpos, vt, vsrc, vhp = K.memory_view_arrays(mem)
        own_j, en_j = mem["own_j"], mem["enemy_j"]
        for o, j in enumerate(own_j):
            al = alive[di, j]
            lab = lb["intent"][keep, j]
            sel = al & (lab >= 0)
            if not sel.any():
                continue
            r = {}
            r["side_T"] = np.full(D, 1.0 if side == "T" else 0.0)
            r["t"] = t
            for k, col in (("hp", "health"), ("armor", "armor_value"), ("helmet", "has_helmet"), ("has_bomb", "has_bomb"),
                           ("has_defuser", "has_defuser"), ("vx", "vel_x"), ("vy", "vel_y"), ("ducking", "ducking"),
                           ("walking", "walk"), ("scoped", "is_scoped"), ("flash", "flash"), ("x", "pos_x"), ("y", "pos_y"),
                           ("z", "pos_z"), ("yaw", "yaw")):
                r[k] = a[col][di, j].astype(np.float64)
            r["wid"] = a["active_weapon_id"][di, j]
            for k in invc:
                r[k] = invc[k][:, j]
            mates = [q for q in own_j if q != j]
            r["m_present"] = np.ones((D, 4))
            r["m_alive"] = alive[di][:, mates].astype(np.float64)
            r["m_x"], r["m_y"] = a["pos_x"][di][:, mates], a["pos_y"][di][:, mates]
            r["m_hp"] = a["health"][di][:, mates].astype(np.float64)
            r["e_present"] = np.ones((D, 5))
            r["e_dead"] = mem["dead"][kd].astype(np.float64)
            r["e_src"] = vsrc[kd, o]
            r["e_age"] = mem["tnow"][kd][:, None] - vt[kd, o]
            r["e_x"], r["e_y"] = vpos[kd, o, :, 0], vpos[kd, o, :, 1]
            r["e_seen_now"] = mem["seen_by"][kd, o].astype(np.float64)
            r["e_hp"] = vhp[kd, o]
            use_d = (mem["d_src"][kd, o] > 0) & (mem["d_t"][kd, o] >= mem["t"][kd])
            r["e_via_team"] = (~use_d).astype(np.float64)
            r["enemies_alive"] = mem["enemies_alive"][kd].astype(np.float64)
            r["b_state"] = rd.bomb_state[di]
            r["b_x"], r["b_y"] = rd.bomb_pos[di, 0], rd.bomb_pos[di, 1]
            site = 0 if rd.plant is None else {"A": 1, "B": 2}.get(rd.plant["site"], 0)
            r["site"] = np.full(D, site)
            r["planted_t"] = np.full(D, ((rd.plant["tick"] - rd.start_tick) / C.TICK_RATE) if rd.plant else 0.0)
            # recent events (what he saw: teammates' deaths near him, his kills, his damage taken, utility near)
            px, py = a["pos_x"][di, j], a["pos_y"][di, j]
            mda, mdd = np.full(D, np.inf), np.full(D, np.inf)
            for q in mates:
                if dead_at[q] >= n:
                    continue
                age = (di - dead_at[q]) / C.TICK_RATE
                dd = np.hypot(px - death_pos[q, 0], py - death_pos[q, 1])
                ok = (age >= 0) & (age <= RECENT["window_s"]) & (dd <= RECENT["mate_death_dist"]) & (age < mda)
                mda, mdd = np.where(ok, age, mda), np.where(ok, dd, mdd)
            r["md_age"], r["md_dist"] = mda, mdd
            ka = np.full(D, np.inf)
            for ki in kills[j]:
                age = (di - ki) / C.TICK_RATE
                ka = np.where((age >= 0) & (age < ka), age, ka)
            r["kill_age"] = ka
            ha, h3 = np.full(D, np.inf), np.zeros(D)
            for (hi, dmg) in hurts[j]:
                age = (di - hi) / C.TICK_RATE
                ha = np.where((age >= 0) & (age < ha), age, ha)
                h3 = h3 + np.where((age >= 0) & (age <= RECENT["hurt_sum_s"]), dmg, 0.0)
            r["hurt_age"], r["hurt_dmg3"] = ha, h3
            ticks = rd.start_tick + di
            sm = np.zeros(D)
            for (x, y, z, t0, t1) in rd.smokes:
                sm += ((ticks >= t0) & (ticks < t1) & (np.hypot(px - x, py - y) <= RECENT["smoke_dist"])).astype(np.float64)
            r["smokes_near"] = sm
            fi = np.zeros(D)
            for (x, y, t0, t1) in fires:
                fi += ((di >= t0) & (di < t1) & (np.hypot(px - x, py - y) <= RECENT["fire_dist"])).astype(np.float64)
            r["fires_near"] = fi
            na = np.zeros(D)
            for (x, y, t0, tt) in nades:
                if tt == side:
                    continue
                age = (di - t0) / C.TICK_RATE
                na += ((age >= 0) & (age <= RECENT["nade_s"]) & (np.hypot(px - x, py - y) <= RECENT["nade_dist"])).astype(np.float64)
            r["nades_near"] = na
            pd_ = plan_defaults()
            for k in PLAN_FIELDS:
                if plan is None:
                    r[k] = np.full(D, pd_[k])
                else:
                    s4 = np.minimum(di // (C.TICK_RATE // 4), plan[k].shape[0] - 1)
                    r[k] = plan[k][s4, plan["_j"][int(rd.pids[j])]].astype(np.float64)
            X, contact = build(r)
            if raw_out is not None:
                raw_out.append((side, int(rd.pids[j]), rd.start_tick + di, sel, r))
            out["X"].append(X[sel])
            out["contact"].append(contact[sel])
            out["intent"].append(lab[sel].astype(np.int8))
            out["tick"].append((rd.start_tick + di[sel]).astype(np.int32))
            out["pid"].append(np.full(int(sel.sum()), int(rd.pids[j]), dtype=np.int16))
            out["side_T"].append(np.full(int(sel.sum()), side == "T"))
            # the label window's net displacement (labels.py diag; the decision target's hold radius) and whether he
            # holds an area by the plan layers' rule (planfacts `_hold`; the gate study's plan proxy, not an input)
            out["net"].append(lb["diag"]["net"][keep, j][sel].astype(np.float32))
            if plan is not None:
                out["hold_area"].append(plan["_hold"][np.minimum(di // (C.TICK_RATE // 4), plan["_hold"].shape[0] - 1), plan["_j"][int(rd.pids[j])]][sel])
            else:
                out["hold_area"].append(np.zeros(int(sel.sum()), bool))
    if not out["X"]:
        return {}
    res = {k: np.concatenate(v) for k, v in out.items()}
    res["round_idx"] = np.full(len(res["tick"]), rd.round_idx, dtype=np.int16)
    return res


def match_plans(mid: str, split: str) -> dict:
    """round_idx -> the round's raw plan facts (planfacts.round_facts on the 4 Hz extraction of
    cs2bot/stats/ctplans_extract.py, built and cached on first use), with "_j" = pid -> column."""
    from cs2bot.stats import ctplans_extract as E
    from . import planfacts as PF
    N = E.nav()
    F = PF.Fields(N)
    out = {}
    for r in E.load(mid, split)["rounds"]:
        f = PF.round_facts(r, N, F)
        f["_j"] = {int(p): j for j, p in enumerate(r["pids"])}
        out[int(r["round_idx"])] = f
    return out


def build_match(mid: str, split: str = "") -> dict:
    from . import kcache
    from . import labels as LB
    rounds, kns = kcache.load(mid)
    ex = match_extras(mid)
    plans = match_plans(mid, split)
    parts = []
    for rd, kn in zip(rounds, kns):
        lb = LB.round_labels(rd, kn)
        pl_ = plans.get(int(rd.round_idx))
        assert pl_ is not None, (mid, rd.round_idx)
        s = round_samples(rd, kn, lb, ex, plan=pl_)
        if s:
            parts.append(s)
    if not parts:
        return {}
    return {k: np.concatenate([p[k] for p in parts]) for k in parts[0]}


def _build_one(mid, split, force):
    f = OUT_DIR / "ds" / f"{mid}.npz"
    meta = OUT_DIR / "ds" / f"{mid}.json"
    if not force and f.exists() and meta.exists():
        m = json.loads(meta.read_text())
        if (m.get("feature_version") == FEATURE_VERSION and m.get("call_delay") == C.CALL_DELAY_S
                and m.get("knowledge_version", 1) == C.KNOWLEDGE_VERSION):
            return m
    t0 = time.time()
    d = build_match(mid, split)
    f.parent.mkdir(parents=True, exist_ok=True)
    m = dict(match=mid, split=split, feature_version=FEATURE_VERSION, call_delay=C.CALL_DELAY_S,
             knowledge_version=C.KNOWLEDGE_VERSION, n=0, n_contact=0)
    if d:
        np.savez(f, **d)
        m.update(n=int(len(d["tick"])), n_contact=int(d["contact"].sum()), seconds=round(time.time() - t0, 1))
    meta.write_text(json.dumps(m))
    return m


def cmd_build(args):
    from concurrent.futures import ProcessPoolExecutor
    from cs2bot.data import load as L
    paths.set_awpy_env()
    lm = L.list_matches()
    lm = lm[lm.split != "extra"]
    if args.limit:
        lm = lm.groupby("split").head(args.limit)
    with ProcessPoolExecutor(max_workers=args.jobs) as ex:
        futs = [ex.submit(_build_one, m, s, args.force) for m, s in zip(lm.match_id, lm.split)]
        for fu in futs:
            print(fu.result(), flush=True)


def load_split(split: str, contact_only: bool = True) -> dict:
    from cs2bot.data import load as L
    lm = L.list_matches()
    mids = sorted(lm[lm.split == split].match_id)
    parts = []
    for mid in mids:
        f = OUT_DIR / "ds" / f"{mid}.npz"
        if not f.exists():
            continue
        z = dict(np.load(f))
        if not len(z.get("tick", [])):
            continue
        # the gate is recomputed from the features with the current CONTACT (decisions_study.gate_mask = build()'s rule),
        # so a gate chosen by `decisions gate` needs no rebuild
        from .decisions_study import gate_mask, gate_vars
        z["contact"] = gate_mask(gate_vars(z["X"]), CONTACT)
        if "net" in z and TARGET_HOLD_U is not None:
            I_ = {k: i for i, k in enumerate(C.INTENTS)}
            z["intent"] = np.where((z["intent"] == I_["hold"]) & (z["net"] >= TARGET_HOLD_U), I_["rotate"], z["intent"]).astype(z["intent"].dtype)
        sel = z["contact"] if contact_only else np.ones(len(z["tick"]), bool)
        d = {k: v[sel] for k, v in z.items()}
        d["match"] = np.array([mid] * int(sel.sum()))
        parts.append(d)
    return {k: np.concatenate([p[k] for p in parts]) for k in parts[0]}


def cmd_brainprobs(args):
    """Intent probabilities of an exported learned brain (model.json) for every val/test decision, keyed by
    (match, round_idx, tick, pid): the learned-brain baseline of the evaluation. --delay sets the knowledge model's
    call delay used to build its features (0 = the instant team memory the shipped v1 smoke model was trained with)."""
    import torch
    torch.set_num_threads(2)
    from cs2bot.data import load as L
    from . import kcache
    from . import labels as LB
    from .dataset import side_samples
    from .export import load_model_json
    from . import samples as S
    paths.set_awpy_env()
    C.CALL_DELAY_S = float(args.delay)
    model, doc = load_model_json(args.model)
    assert doc.get("feature_version") == C.FEATURE_VERSION, (doc.get("feature_version"), C.FEATURE_VERSION)
    lm = L.list_matches()
    out_dir = OUT_DIR / "brain_probs" / args.tag
    out_dir.mkdir(parents=True, exist_ok=True)
    for mid in sorted(lm[lm.split.isin(["val", "test"])].match_id):
        fz = OUT_DIR / "ds" / f"{mid}.npz"
        if not fz.exists():
            continue
        z = np.load(fz)
        if not len(z["tick"]):
            continue
        need = set(zip(z["round_idx"][z["contact"]].tolist(), z["tick"][z["contact"]].tolist(), z["side_T"][z["contact"]].tolist()))
        rounds, kns = kcache.load(mid)
        keys, probs = [], []
        for rd, kn in zip(rounds, kns):
            lb = LB.round_labels(rd, kn)
            for side in ("T", "CT"):
                d = side_samples(rd, kn, lb, side)
                sel = np.array([(rd.round_idx, int(t_), side == "T") in need for t_ in d["tick"]], dtype=bool)
                if not sel.any():
                    continue
                d = {k: (v[sel] if isinstance(v, np.ndarray) and len(v) == len(sel) else v) for k, v in d.items()}
                with torch.no_grad():
                    for s0 in range(0, len(d["tick"]), 2048):
                        idx = np.arange(s0, min(len(d["tick"]), s0 + 2048))
                        b = S.to_torch(d, idx, "cpu")
                        o = model(b["own"], b["enemy"], b["glob"], b["own_mask"], b["enemy_mask"])
                        pr = torch.softmax(o["intent"], -1).numpy()        # [B,5,7] (calibrated at export)
                        kk = np.stack([np.full((len(idx), 5), rd.round_idx), np.repeat(d["tick"][idx][:, None], 5, 1),
                                       d["own_pid"][idx]], -1).reshape(-1, 3)
                        keys.append(kk)
                        probs.append(pr.reshape(-1, NI))
        if not keys:
            continue
        keys = np.concatenate(keys)
        probs = np.concatenate(probs)
        np.savez(out_dir / f"{mid}.npz", keys=keys.astype(np.int64), probs=probs.astype(np.float32))
        print(mid, len(keys), flush=True)


# ----------------------------------------------------------------------------- model, training, evaluation
RUN = OUT_DIR / os.environ.get("CS2_DECISIONS_RUN", "run")      # training run dir (models, metrics, probabilities)
# The shipped model does not read the player's own current motion (DEFAULT_DROP, docs/SIM.md "Why no own-motion inputs");
# the same MLP with every input is trained in run_allinputs (train --drop with no names) and evaluated alongside.
DEFAULT_DROP = ("speed", "v_toward", "ducking", "walking")
ABLATIONS = {"run_allinputs_v2": "mlp_all_inputs", "run_noplan_v2": "mlp_no_plan"}   # run dir -> key in the evaluation (features v2)
EXPORT = C.ROOT / "web" / "data" / "brain" / "decisions.json"
NI = len(C.INTENTS)


def make_model(hidden=(128, 128), dropout=0.1, inputs=None):
    """MLP over the standardised features; `inputs` = the feature indices it reads (None = all NF)."""
    import torch
    import torch.nn as nn

    class Select(nn.Module):
        def __init__(self, idx):
            super().__init__()
            self.register_buffer("idx", torch.as_tensor(list(idx), dtype=torch.long))

        def forward(self, x):
            return x.index_select(-1, self.idx)

    layers, n = [], NF
    if inputs is not None:
        layers.append(Select(inputs))
        n = len(inputs)
    for h in hidden:
        layers += [nn.Linear(n, h), nn.ReLU(), nn.Dropout(dropout)]
        n = h
    layers.append(nn.Linear(n, NI))
    return nn.Sequential(*layers)


def fit(model, Xtr, ytr, Xva, yva, mean, std, epochs=40, batch=4096, lr=2e-3, wd=1e-4, patience=4, seed=0, log=print):
    """AdamW, cross-entropy without class weights (the probabilities must follow the pros' frequencies, because the
    bot samples from them), early stopping on validation log-loss. Returns (best state, history)."""
    import torch
    import torch.nn.functional as Fn
    torch.manual_seed(seed)
    g = torch.Generator().manual_seed(seed)
    xt = torch.from_numpy(((Xtr - mean) / std).astype(np.float32))
    yt = torch.from_numpy(ytr.astype(np.int64))
    xv = torch.from_numpy(((Xva - mean) / std).astype(np.float32))
    yv = torch.from_numpy(yva.astype(np.int64))
    opt = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=wd)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=epochs)
    best, best_state, bad, hist = float("inf"), None, 0, []
    for ep in range(epochs):
        model.train()
        perm = torch.randperm(len(yt), generator=g)
        tl, nb = 0.0, 0
        for s0 in range(0, len(perm), batch):
            idx = perm[s0:s0 + batch]
            loss = Fn.cross_entropy(model(xt[idx]), yt[idx])
            opt.zero_grad()
            loss.backward()
            opt.step()
            tl += float(loss.detach())
            nb += 1
        sched.step()
        model.eval()
        with torch.no_grad():
            vl = float(sum(Fn.cross_entropy(model(xv[i:i + 65536]), yv[i:i + 65536], reduction="sum") for i in range(0, len(yv), 65536)) / len(yv))
        hist.append(dict(epoch=ep + 1, train=round(tl / nb, 5), val=round(vl, 5)))
        log(f"epoch {ep + 1}: train {tl / nb:.4f} val {vl:.4f}")
        if vl < best - 1e-4:
            best, bad = vl, 0
            best_state = {k: v.detach().clone() for k, v in model.state_dict().items()}
        else:
            bad += 1
            if bad >= patience:
                break
    model.load_state_dict(best_state)
    return model, hist


def predict(model, X, mean, std):
    import torch
    model.eval()
    out = []
    with torch.no_grad():
        for i in range(0, len(X), 65536):
            out.append(torch.softmax(model(torch.from_numpy(((X[i:i + 65536] - mean) / std).astype(np.float32))), -1).numpy())
    return np.concatenate(out) if out else np.zeros((0, NI), np.float32)


def metrics(P: np.ndarray, y: np.ndarray, n_bins: int = 10) -> dict:
    P = np.clip(np.asarray(P, dtype=np.float64), 1e-12, 1.0)
    P = P / P.sum(1, keepdims=True)
    pred = P.argmax(1)
    conf = P.max(1)
    ece = 0.0
    for lo in np.linspace(0, 1, n_bins, endpoint=False):
        m = (conf > lo) & (conf <= lo + 1.0 / n_bins)
        if m.any():
            ece += m.mean() * abs((pred[m] == y[m]).mean() - conf[m].mean())
    f1 = []
    for c in range(NI):
        tp = ((pred == c) & (y == c)).sum()
        fp = ((pred == c) & (y != c)).sum()
        fn = ((pred != c) & (y == c)).sum()
        f1.append(float(2 * tp / max(2 * tp + fp + fn, 1)) if (y == c).any() else float("nan"))
    onehot = np.eye(NI)[y]
    return dict(n=int(len(y)), accuracy=round(float((pred == y).mean()), 4),
                log_loss=round(float(-np.log(P[np.arange(len(y)), y]).mean()), 4),
                brier=round(float(((P - onehot) ** 2).sum(1).mean()), 4),
                macro_f1=round(float(np.nanmean(f1)), 4), ece=round(float(ece), 4),
                f1={k: (None if np.isnan(v) else round(v, 3)) for k, v in zip(C.INTENTS, f1)},
                mean_pred={k: round(float(v), 4) for k, v in zip(C.INTENTS, P.mean(0))},
                observed={k: round(float(v), 4) for k, v in zip(C.INTENTS, onehot.mean(0))})


def brain_tags() -> list[str]:
    """Learned-brain baselines with computed probabilities (decisions brainprobs --tag <tag>), e.g. smoke_v1, smoke_v2, full."""
    d = OUT_DIR / "brain_probs"
    return sorted(p.name for p in d.iterdir() if p.is_dir()) if d.exists() else []


def brain_probs_for(d: dict, tag: str):
    """Learned-brain intent probabilities for the samples of d (joined on match, round, tick, pid); NaN rows
    where the brain has no sample."""
    out = np.full((len(d["tick"]), NI), np.nan, dtype=np.float64)
    for mid in np.unique(d["match"]):
        f = OUT_DIR / "brain_probs" / tag / f"{mid}.npz"
        if not f.exists():
            continue
        z = np.load(f)
        key = lambda r, t, p_: (r.astype(np.int64) << 40) | (t.astype(np.int64) << 8) | p_.astype(np.int64)
        kb = key(z["keys"][:, 0], z["keys"][:, 1], z["keys"][:, 2])
        order = np.argsort(kb)
        m = d["match"] == mid
        kd = key(d["round_idx"][m], d["tick"][m], d["pid"][m])
        pos = np.searchsorted(kb[order], kd)
        pos = np.clip(pos, 0, len(kb) - 1)
        ok = kb[order][pos] == kd
        rows = np.nonzero(m)[0]
        out[rows[ok]] = z["probs"][order][pos[ok]]
    return out


def combos(d: dict) -> dict:
    """The owner's combinations: boolean masks over samples (own HP, the nearest known enemy's known HP, teammates)."""
    n = {k: i for i, k in enumerate(NAMES)}
    X = d["X"]
    hp = X[:, n["hp"]] * 100
    e_hp = X[:, n["e1_hp"]] * 100
    e_known = (X[:, n["e1_seen"]] + X[:, n["e1_heard"]]) > 0
    mate = X[:, n["near_mate_dist"]] * 3000
    alive_m = X[:, n["mates_alive"]] > 0
    low = hp <= 20
    return {
        "HP<=20, enemy damaged (<=50), mate <=500u": low & e_known & (e_hp <= 50) & alive_m & (mate <= 500),
        "HP<=20, enemy damaged (<=50), alone": low & e_known & (e_hp <= 50) & ~(alive_m & (mate <= 1000)),
        "HP<=20, enemy undamaged, mate <=500u": low & e_known & (e_hp > 90) & alive_m & (mate <= 500),
        "HP<=20, enemy undamaged, alone": low & e_known & (e_hp > 90) & ~(alive_m & (mate <= 1000)),
        "HP>70, enemy damaged (<=50), mate <=500u": (hp > 70) & e_known & (e_hp <= 50) & alive_m & (mate <= 500),
        "HP>70, enemy undamaged, alone": (hp > 70) & e_known & (e_hp > 90) & ~(alive_m & (mate <= 1000)),
    }


def cmd_train(args):
    import torch
    torch.set_num_threads(args.threads)
    t0 = time.time()
    contact_only = args.pop == "contact"
    tr, va, te = load_split("train", contact_only), load_split("val", contact_only), load_split("test", contact_only)
    print({k: len(v["tick"]) for k, v in (("train", tr), ("val", va), ("test", te))}, flush=True)
    mean = tr["X"].mean(0).astype(np.float64)
    std = np.maximum(tr["X"].std(0).astype(np.float64), 0.1)
    ytr, yva, yte = (z["intent"].astype(np.int64) for z in (tr, va, te))
    RUN.mkdir(parents=True, exist_ok=True)
    res = dict(feature_version=FEATURE_VERSION, call_delay=C.CALL_DELAY_S, n=dict(train=len(ytr), val=len(yva), test=len(yte)),
               contact_share={k: round(float(np.mean(z)), 4) for k, z in (("train", _contact_share("train")),)})
    prior = (np.bincount(ytr, minlength=NI) + 1.0) / (len(ytr) + NI)
    drop = [k for k in (args.drop or []) if k]
    assert all(k in NAMES for k in drop), drop
    inputs = [i for i, k in enumerate(NAMES) if k not in drop] if drop else None
    res["dropped_inputs"] = drop
    res["pop"] = args.pop          # the training population: 'contact' (the gate's decisions) or 'all' decisions
    res["gate"] = CONTACT
    models = {}
    for name, hidden, lr, ep in (("logistic", (), 2e-2, min(args.epochs, 12)), ("mlp", tuple(args.hidden), args.lr, args.epochs)):
        m = make_model(hidden, dropout=0.0 if not hidden else args.dropout, inputs=inputs)
        m, hist = fit(m, tr["X"], ytr, va["X"], yva, mean, std, epochs=ep, seed=args.seed, lr=lr, batch=args.batch,
                      patience=3, log=lambda s_, nm=name: print(nm, s_, flush=True))
        models[name] = m
        res.setdefault("history", {})[name] = hist
        torch.save(dict(state=m.state_dict(), hidden=list(hidden), mean=mean, std=std, inputs=inputs), RUN / f"{name}.pt")
    res["params"] = {k: int(sum(p_.numel() for p_ in m.parameters())) for k, m in models.items()}
    res["train_seconds"] = round(time.time() - t0, 1)
    (RUN / "results.json").write_text(json.dumps(res, indent=1))
    # the MLP's probabilities of EVERY val / test decision (the gate and commitment studies read them)
    for split, d in (("val", va if not contact_only else None), ("test", te if not contact_only else None)):
        d = d or load_split(split, False)
        np.save(RUN / f"probs_all_{split}.npy", predict(models["mlp"], d["X"], mean, std).astype(np.float32))
    if contact_only:
        evaluate_run(tr, va, te, baseline=args.baseline)
    else:
        evaluate_run(None, None, None, baseline=args.baseline)


def _load_pt(name, run=None):
    import torch
    ck = torch.load((run or RUN) / f"{name}.pt", weights_only=False)
    m = make_model(tuple(ck["hidden"]), inputs=ck.get("inputs"))
    m.load_state_dict(ck["state"])
    return m, ck["mean"], ck["std"]


def evaluate_run(tr=None, va=None, te=None, baseline=None):
    """Metrics of the saved models and the baselines on val and test, on the decisions in contact (writes
    results.json 'eval'); baseline = an earlier export (decisions.json) scored on the same decisions with the features
    it knows (its feature_names are a prefix of NAMES), and the intent mix by plan phase."""
    tr = tr or load_split("train")
    va = va or load_split("val")
    te = te or load_split("test")
    res = json.loads((RUN / "results.json").read_text())
    ytr = tr["intent"].astype(np.int64)
    prior = (np.bincount(ytr, minlength=NI) + 1.0) / (len(ytr) + NI)
    models = {k: _load_pt(k) for k in ("logistic", "mlp")}
    base = None
    if baseline:
        bm, bmean, bstd, bdoc = load_export(baseline)
        assert list(NAMES[:len(bdoc["feature_names"])]) == list(bdoc["feature_names"]), "baseline features are not a prefix"
        base = (bm, bmean, bstd, len(bdoc["feature_names"]))
    # ablations (other run dirs, e.g. CS2_DECISIONS_RUN=run_allinputs ... train --drop): the same MLP with other inputs,
    # evaluated on the same decisions
    for rdir, key in ABLATIONS.items():
        if RUN != OUT_DIR / rdir and (OUT_DIR / rdir / "mlp.pt").exists():
            try:
                models[key] = _load_pt("mlp", OUT_DIR / rdir)
            except RuntimeError as e:          # a run of another feature version
                print(f"skip ablation {rdir}: {str(e).splitlines()[0]}")
    ev = {}
    for split, d in (("val", va), ("test", te)):
        y = d["intent"].astype(np.int64)
        P = {"prior": np.broadcast_to(prior, (len(y), NI))}
        for k, (m, mean, std) in models.items():
            P[k] = predict(m, d["X"], mean, std)
        if base:
            P["former_shipped"] = predict(base[0], d["X"][:, :base[3]], base[1], base[2])
        for tag in brain_tags():
            bp = brain_probs_for(d, tag)
            ok = np.isfinite(bp).all(1)
            if ok.any():
                P[f"brain_{tag}"] = bp
                ev.setdefault(split, {})[f"brain_{tag}_coverage"] = round(float(ok.mean()), 4)
        leg = RUN / f"legacy_{split}.f32"
        if leg.exists():
            L_ = np.fromfile(leg, dtype=np.float32).reshape(-1, NI).astype(np.float64)
            if len(L_) == len(y):          # dumped for the same decisions (decisions dump with the same gate)
                P["hand_set_rules"] = L_
        ev.setdefault(split, {})
        for k, pr in P.items():
            ok = np.isfinite(pr).all(1)
            ev[split][k] = metrics(pr[ok], y[ok])
        # a learned brain that covers only part of the decisions: every model on that same subset (like for like)
        for tag in brain_tags():
            k = f"brain_{tag}"
            if k in P and not np.isfinite(P[k]).all():
                ok = np.isfinite(P[k]).all(1)
                ev[split][f"subset_{tag}"] = {kk: {q: v for q, v in metrics(pr[ok], y[ok]).items() if q in ("n", "accuracy", "log_loss", "macro_f1", "ece")}
                                              for kk, pr in P.items()}
        cm = {}
        for cname, mask in combos(d).items():
            row = dict(n=int(mask.sum()), pros={k: round(float(v), 4) for k, v in zip(C.INTENTS, np.eye(NI)[y[mask]].mean(0))} if mask.any() else None)
            for k, pr in P.items():
                ok = mask & np.isfinite(pr).all(1)
                if ok.any():
                    row[k] = {kk: round(float(v), 4) for kk, v in zip(C.INTENTS, pr[ok].mean(0))}
            cm[cname] = row
        ev[split]["combinations"] = cm
        # the intent mix in contact by plan phase (planfacts.py): pros vs the mean predicted distribution, log-loss
        from .decisions_study import phase_masks
        ph = {}
        for nm, msk in phase_masks(d).items():
            row = dict(n=int(msk.sum()), pros={k: round(float(v), 4) for k, v in zip(C.INTENTS, np.eye(NI)[y[msk]].mean(0))} if msk.any() else None)
            for k, pr in P.items():
                ok = msk & np.isfinite(pr).all(1)
                if ok.any() and k in ("prior", "mlp", "logistic", "former_shipped", "mlp_no_plan", "mlp_all_inputs"):
                    row[k] = {kk: round(float(v), 4) for kk, v in zip(C.INTENTS, pr[ok].mean(0))}
                    row[k + "_log_loss"] = round(float(-np.log(np.maximum(pr[ok][np.arange(int(ok.sum())), y[ok]], 1e-12)).mean()), 4)
            ph[nm] = row
        ev[split]["phases"] = ph
        np.save(RUN / f"probs_{split}.npy", P["mlp"].astype(np.float32))
    res["eval"] = ev
    res["prior"] = {k: round(float(v), 4) for k, v in zip(C.INTENTS, prior)}
    res["whatif"] = whatif(models["mlp"], va, te)
    (RUN / "results.json").write_text(json.dumps(res, indent=1))
    for split in ("val", "test"):
        for k, v in ev[split].items():
            if isinstance(v, dict) and "accuracy" in v:
                print(f"{split:5s} {k:22s} acc {v['accuracy']:.4f} logloss {v['log_loss']:.4f} f1 {v['macro_f1']:.3f} ece {v['ece']:.4f} n {v['n']}")


def whatif(model_ms, va, te) -> dict:
    """Counterfactual of the fitted model on the val + test decisions with own HP <= 20, a known enemy with known HP
    <= 50 and at least one teammate alive: the mean predicted distribution with the nearest teammate set 300 u away
    vs nobody within 1000 u (every other input unchanged)."""
    m, mean, std = model_ms
    n = {k: i for i, k in enumerate(NAMES)}
    X = np.concatenate([va["X"], te["X"]])
    sel = ((X[:, n["hp"]] * 100 <= 20) & ((X[:, n["e1_seen"]] + X[:, n["e1_heard"]]) > 0) & (X[:, n["e1_hp"]] * 100 <= 50)
           & (X[:, n["mates_alive"]] > 0))
    Xs = X[sel].copy()
    close, alone = Xs.copy(), Xs.copy()
    close[:, n["near_mate_dist"]] = 300.0 / 3000.0
    close[:, n["mates_500"]] = np.maximum(close[:, n["mates_500"]], 0.25)
    close[:, n["mates_1000"]] = np.maximum(close[:, n["mates_1000"]], 0.25)
    alone[:, n["near_mate_dist"]] = np.maximum(alone[:, n["near_mate_dist"]], 1500.0 / 3000.0)
    alone[:, n["mates_500"]] = 0.0
    alone[:, n["mates_1000"]] = 0.0
    out = dict(n=int(sel.sum()))
    for k, Z in (("mate_300u", close), ("alone", alone)):
        out[k] = {kk: round(float(v), 4) for kk, v in zip(C.INTENTS, predict(m, Z, mean, std).mean(0))}
    # the known HP of the nearest enemy alone ('lit for 70'): 100 vs 30, by own HP and teammate
    hp, md = X[:, n["hp"]] * 100, X[:, n["near_mate_dist"]] * 3000
    known = (X[:, n["e1_seen"]] + X[:, n["e1_heard"]]) > 0
    ma = X[:, n["mates_alive"]] > 0
    groups = {"own HP <= 20, teammate <= 500 u": (hp <= 20) & known & ma & (md <= 500),
              "own HP <= 20, alone": (hp <= 20) & known & ~(ma & (md <= 1000)),
              "own HP > 70, teammate <= 500 u": (hp > 70) & known & ma & (md <= 500),
              "own HP > 70, alone": (hp > 70) & known & ~(ma & (md <= 1000))}
    out["enemy_hp"] = {}
    for g, msk in groups.items():
        row = dict(n=int(msk.sum()))
        for ehp in (100, 30):
            Z = X[msk].copy()
            Z[:, n["e1_hp"]] = ehp / 100.0
            if ehp < 100:
                Z[:, n["min_hp_near"]] = np.minimum(Z[:, n["min_hp_near"]], ehp / 100.0)
            row[f"hp_{ehp}"] = {kk: round(float(v), 4) for kk, v in zip(C.INTENTS, predict(m, Z, mean, std).mean(0))}
        out["enemy_hp"][g] = row
    return out


def _contact_share(split):
    from cs2bot.data import load as L
    lm = L.list_matches()
    tot = con = 0
    for mid in lm[lm.split == split].match_id:
        f = OUT_DIR / "ds" / f"{mid}.json"
        if f.exists():
            m = json.loads(f.read_text())
            tot += m["n"]
            con += m["n_contact"]
    return [con / max(tot, 1)]


def cmd_gate(args):
    """The contact gate by held-out log-likelihood over every decision (decisions_study.gate_study) -> RUN/gate.json.
    Inside a gate: the MLP trained on every decision (--all-run); outside: the plan proxy. The MLP of RUN (trained on
    the current gate's decisions) is scored on the current gate too."""
    from . import decisions_study as DSt
    splits = {k: load_split(k, False) for k in ("train", "val", "test")}
    ytr = splits["train"]["intent"].astype(np.int64)
    prior = np.bincount(ytr, minlength=NI) / len(ytr)
    run_all, run_gate = OUT_DIR / args.all_run, OUT_DIR / args.gate_run
    P_all = {k: np.load(run_all / f"probs_all_{k}.npy").astype(np.float64) for k in ("val", "test")}
    P_gate = ({k: np.load(run_gate / f"probs_all_{k}.npy").astype(np.float64) for k in ("val", "test")}
              if (run_gate / "probs_all_val.npy").exists() and run_gate != run_all else None)
    # 'former' = the former hand-set gate, scored with the same model inside it (and with the model of --gate-run)
    out = DSt.gate_study(splits, P_all, prior, dict(FORMER_CONTACT), P_gate, proxy="route")
    out["previous_label_proxy"] = {k: v for k, v in DSt.gate_study(splits, P_all, prior, dict(FORMER_CONTACT), P_gate, proxy="previous").items() if k != "grid"}
    # the training population: the gated MLP against the all-decisions MLP on the decisions in contact (current gate)
    pop = {}
    for k in ("val", "test"):
        c = DSt.gate_mask(DSt.gate_vars(splits[k]["X"]), CONTACT)
        y = splits[k]["intent"].astype(np.int64)[c]
        pop[k] = {"all_decisions": metrics(P_all[k][c], y)["log_loss"], "gate_decisions": metrics(P_gate[k][c], y)["log_loss"] if P_gate else None}
    out["population_in_contact"] = pop
    out["all_run"], out["gate_run"] = args.all_run, args.gate_run
    (RUN / "gate.json").write_text(json.dumps(out, indent=1))
    print(json.dumps({k: v for k, v in out.items() if k != "grid"}, indent=1))


def cmd_commit(args):
    """The measured commitment (decisions_study.commit_study) with the MLP of RUN -> RUN/commit.json."""
    from . import decisions_study as DSt
    m, mean, std = _load_pt("mlp")
    pairs = {}
    for k in ("train", "val", "test"):
        d = load_split(k, False)
        c = DSt.gate_mask(DSt.gate_vars(d["X"]), CONTACT)
        P = predict(m, d["X"], mean, std)
        pairs[k] = DSt.commit_pairs(d, c, P)
        del d, P
    out = DSt.commit_study(pairs)
    (RUN / "commit.json").write_text(json.dumps(out, indent=1))
    print(json.dumps(out, indent=1))


def cmd_dump_val_test(args):
    """X of the val/test contact samples as raw float32 for the JS evaluation of the former hand-set scores."""
    RUN.mkdir(parents=True, exist_ok=True)
    for split in ("val", "test"):
        d = load_split(split)
        d["X"].astype(np.float32).tofile(RUN / f"X_{split}.f32")
        print(split, d["X"].shape, flush=True)
    (RUN / "X_names.json").write_text(json.dumps(list(NAMES)))


def _b64(a):
    import base64
    return base64.b64encode(np.ascontiguousarray(a, dtype="<f4").tobytes()).decode()


def cmd_export(args):
    import torch
    ck = torch.load(RUN / "mlp.pt", weights_only=False)
    res = json.loads((RUN / "results.json").read_text())
    m = make_model(tuple(ck["hidden"]), inputs=ck.get("inputs"))
    m.load_state_dict(ck["state"])
    lin = [l_ for l_ in m if l_.__class__.__name__ == "Linear"]
    layers = []
    for i, l_ in enumerate(lin):
        W = l_.weight.detach().numpy().astype(np.float32)
        layers.append(dict(shape=list(W.shape), act="relu" if i < len(lin) - 1 else "linear",
                           W=dict(dtype="f32", data=_b64(W)), b=dict(dtype="f32", data=_b64(l_.bias.detach().numpy()))))
    ev = res["eval"]
    slim = {sp: {k: {kk: v[kk] for kk in ("n", "accuracy", "log_loss", "brier", "macro_f1", "ece")} for k, v in ev[sp].items()
                 if isinstance(v, dict) and "accuracy" in v} for sp in ev}
    commit = None
    if (RUN / "commit.json").exists():
        cj = json.loads((RUN / "commit.json").read_text())
        f = cj["fits"][cj["choice"]]
        assert cj["choice"] == "events_tau", "decide.js keepProb implements the events_tau form"
        commit = dict(form=cj["choice"], features=f["features"], w=f["w"], step_s=cj["step_s"],
                      val_nll=round(f["val"], 4), test_nll=round(f["test"], 4))
    gate = None
    if (RUN / "gate.json").exists():
        gj = json.loads((RUN / "gate.json").read_text())
        gate = dict(proxy=gj["proxy"], best=gj["best"], no_gate_better_on_val=gj["no_gate_better_on_val"], former=gj["former"],
                    previous_label_proxy={k: gj["previous_label_proxy"][k] for k in ("best", "splits", "eps")},
                    splits=gj["splits"], population_in_contact=gj.get("population_in_contact"))
        assert {k: float(v) for k, v in gj["best"]["gate"].items() if k != "seen"} == {k: float(v) for k, v in CONTACT.items()}, \
            "CONTACT is not the gate study's best gate"
    doc = dict(format="cs2bot-decisions", version=2, feature_version=FEATURE_VERSION, intents=list(C.INTENTS),
               feature_names=list(NAMES), fourier_freqs=list(FOURIER_F), bounds=C.bounds(),
               sites={k: list(v) for k, v in SITES.items()}, contact=CONTACT, recent=RECENT, plan_caps=PLAN_CAPS,
               target=dict(label="labels.py intent over the next 2 s", hold_u=TARGET_HOLD_U,
                           note="hold = stays within hold_u; a slower relocation labelled hold is rotate (moves on with the plan)"),
               call_delay_s=C.CALL_DELAY_S, norm=dict(mean=[float(x) for x in ck["mean"]], std=[float(x) for x in ck["std"]]),
               inputs=ck.get("inputs"), dropped_inputs=res.get("dropped_inputs", []),
               layers=layers, params=res["params"]["mlp"], trained_on=res["n"], train_population=res.get("pop", "contact"),
               metrics=slim, commit=commit, gate_study=gate,
               source="cs2bot/brain/decisions.py (fit on the train split, early stopping on val; docs/SIM.md)")
    doc.update(ATTRIBUTION)
    out = Path(args.out) if getattr(args, "out", None) else EXPORT
    out.parent.mkdir(parents=True, exist_ok=True)
    txt = json.dumps(doc, separators=(",", ":"))
    out.write_text(txt)
    print(dict(path=str(out), bytes=len(txt), params=doc["params"]))


def load_export(path=EXPORT):
    """(torch model, mean, std) rebuilt from decisions.json (exactly the weights the browser uses)."""
    import base64
    import torch
    doc = json.loads(Path(path).read_text())
    hidden = tuple(L_["shape"][0] for L_ in doc["layers"][:-1])
    m = make_model(hidden, inputs=doc.get("inputs"))
    lin = [l_ for l_ in m if l_.__class__.__name__ == "Linear"]
    dec = lambda w: np.frombuffer(base64.b64decode(w["data"]), dtype="<f4")
    for l_, L_ in zip(lin, doc["layers"]):
        l_.weight.data = torch.from_numpy(dec(L_["W"]).reshape(L_["shape"]).copy())
        l_.bias.data = torch.from_numpy(dec(L_["b"]).copy())
    m.eval()
    return m, np.array(doc["norm"]["mean"]), np.array(doc["norm"]["std"]), doc


def cmd_figure(args):
    """docs/img/decisions_examples.png: held-out log-loss and calibration per model, and the owner's combinations
    (what pros chose vs what each model predicts, val + test pooled)."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    res = json.loads((RUN / "results.json").read_text())
    ev = res["eval"]
    INK, INK2, GRID = "#191919", "#666666", "#e6e6e6"
    COL = {"pros": "#257de0", "mlp": "#f47230", "mlp_all_inputs": "#f9b48c", "logistic": "#00b894", "hand_set_rules": "#f2a600",
           "brain_smoke_v1": "#ee7fac", "brain_smoke_v2": "#6a4ce2", "prior": "#9c9c9c", "former_shipped": "#ec4647", "mlp_no_plan": "#c9a227"}
    LAB = {"pros": "Pros (observed)", "mlp": "Measured model (MLP, shipped)", "logistic": "Main effects only (logistic)",
           "hand_set_rules": "Former hand-set weights", "brain_smoke_v1": "Learned brain, smoke v1 (main; its rows only)",
           "brain_smoke_v2": "Learned brain, smoke v2 (main)", "prior": "Constant prior",
           "mlp_all_inputs": "MLP with the player's own current motion (not shipped)",
           "former_shipped": "Former shipped model (no plan inputs, labels.py hold)", "mlp_no_plan": "MLP without the plan inputs (not shipped)"}
    plt.rcParams.update({"font.size": 9, "axes.edgecolor": INK2, "axes.labelcolor": INK, "xtick.color": INK2,
                         "ytick.color": INK2, "text.color": INK, "axes.spines.top": False, "axes.spines.right": False})
    fig = plt.figure(figsize=(15, 10.5), dpi=110)
    gs = fig.add_gridspec(3, 4, height_ratios=[1.0, 1.0, 1.0], hspace=0.55, wspace=0.28)
    # ---- (a) log-loss per model, val and test
    ax = fig.add_subplot(gs[0, :2])
    keys = [k for k in ("prior", "hand_set_rules", "brain_smoke_v1", "brain_smoke_v2", "former_shipped", "logistic", "mlp_no_plan", "mlp_all_inputs", "mlp")
            if k in ev["test"]]
    xs = np.arange(len(keys))
    for o, split in ((-0.18, "val"), (0.18, "test")):
        vals = [ev[split][k]["log_loss"] for k in keys]
        bars = ax.bar(xs + o, vals, width=0.34, color=[COL[k] for k in keys], edgecolor="white", linewidth=2,
                      alpha=1.0 if split == "test" else 0.55)
        for x_, v in zip(xs + o, vals):
            ax.text(x_, v + 0.02, f"{v:.2f}", ha="center", va="bottom", fontsize=7.5, color=INK2)
    # tick labels: at most about 12 characters per line, or neighbours overlap (8 models in half the figure width)
    SHORT = {"prior": "Constant\nprior", "hand_set_rules": "Former\nhand-set\nweights", "brain_smoke_v1": "Brain\nsmoke v1\n*its rows\nonly",
             "brain_smoke_v2": "Brain\nsmoke v2\n(main)", "logistic": "Main effects\nonly\n(logistic)",
             "mlp_all_inputs": "MLP + own\ncurrent\nmotion\n(not shipped)", "mlp": "Measured\nmodel (MLP,\nshipped)",
             "former_shipped": "Former\nmodel (main,\nno plan)", "mlp_no_plan": "MLP without\nplan inputs\n(not shipped)"}
    ax.set_xticks(xs, [SHORT[k] for k in keys], fontsize=6.8 if len(keys) > 7 else 7.5)
    ax.set_ylabel("log-loss (lower is better)")
    ax.set_title("(a) Held-out log-loss of the pro's next intent in contact (light: val, dark: test)", loc="left", fontsize=10)
    ax.yaxis.grid(True, color=GRID)
    ax.set_axisbelow(True)
    # ---- (b) reliability (top-label confidence vs accuracy), test
    ax = fig.add_subplot(gs[0, 2:])
    probs_test = np.load(RUN / "probs_test.npy")
    te = load_split("test")
    y = te["intent"].astype(int)
    curves = {"mlp": probs_test}
    leg = RUN / "legacy_test.f32"
    if leg.exists():
        curves["hand_set_rules"] = np.fromfile(leg, dtype=np.float32).reshape(-1, NI)
    for k, P in curves.items():
        conf, pred = P.max(1), P.argmax(1)
        bins = np.linspace(0, 1, 11)
        cx, cy = [], []
        for lo, hi in zip(bins[:-1], bins[1:]):
            m = (conf > lo) & (conf <= hi)
            if m.sum() >= 50:
                cx.append(conf[m].mean())
                cy.append((pred[m] == y[m]).mean())
        ax.plot(cx, cy, "-o", color=COL[k], lw=2, ms=5, label=f"{LAB[k]} (ECE {ev['test'][k]['ece']:.3f})")
    ax.plot([0, 1], [0, 1], "--", color=INK2, lw=1, label="perfect calibration")
    ax.set_xlabel("predicted probability of the top intent")
    ax.set_ylabel("observed share it was right")
    ax.set_title("(b) Calibration on test (Pick, don't average needs honest probabilities)", loc="left", fontsize=10)
    ax.legend(frameon=False, fontsize=8, loc="upper left")
    ax.grid(True, color=GRID)
    ax.set_axisbelow(True)
    # ---- (c) combinations (val + test pooled, weighted by n)
    combs = list(ev["test"]["combinations"].keys())
    show = ["peek", "push", "fall_back", "rotate"]          # hold is the rest (printed in the panel)
    series = [k for k in ("pros", "mlp", "logistic", "hand_set_rules") if k == "pros" or k in ev["test"]]
    # one y scale for every combination panel and the what-if: the largest shown share, rounded up to 0.05
    YMAX = max([0.25] + [ev[sp]["combinations"][c][k][q] + 0.06 for sp in ("val", "test") for c in combs for k in series
                         if ev[sp]["combinations"][c].get(k) for q in show])
    YMAX = float(np.ceil(YMAX * 20) / 20)
    for ci, cname in enumerate(combs):
        ax = fig.add_subplot(gs[1 + ci // 3, ci % 3 if ci // 3 == 0 else ci % 3])
        rows = [ev[sp]["combinations"][cname] for sp in ("val", "test")]
        n = sum(r["n"] for r in rows)
        width = 0.8 / len(series)
        for si, k in enumerate(series):
            vals = []
            for intent in show:
                num = sum(r["n"] * r[k][intent] for r in rows if r.get(k)) if n else 0
                den = sum(r["n"] for r in rows if r.get(k))
                vals.append(num / den if den else 0)
            ax.bar(np.arange(len(show)) + (si - (len(series) - 1) / 2) * width, vals, width=width * 0.92,
                   color=COL[k], label=LAB[k] if ci == 0 else None, edgecolor="white", linewidth=1)
        ax.set_xticks(np.arange(len(show)), [s_.replace("_", " ") for s_ in show], fontsize=8)
        ax.set_ylim(0, YMAX)
        ax.yaxis.grid(True, color=GRID)
        ax.set_axisbelow(True)
        hold = {k: (sum(r["n"] * r[k]["hold"] for r in rows if r.get(k)) / max(1, sum(r["n"] for r in rows if r.get(k)))) for k in series}
        ax.text(0.99, 0.97, "hold: " + " / ".join(f"{hold[k] * 100:.0f}%" for k in series), transform=ax.transAxes, ha="right",
                va="top", fontsize=7.5, color=INK2)
        p0, p1, p2 = [q.replace("enemy damaged (<=50)", "enemy HP <= 50").replace("mate <=500u", "teammate <= 500 u")
                      .replace("HP<=20", "own HP <= 20").replace("HP>70", "own HP > 70") for q in cname.split(", ")]
        ax.set_title(f"({chr(99 + ci)}) {p0} · {p1}\n{p2}  (n {n:,}, val + test)", loc="left", fontsize=8.5)
        if ci % 3 == 0:
            ax.set_ylabel("share of decisions")
    fig.legend(*fig.axes[2].get_legend_handles_labels(), loc="lower center", ncol=4, frameon=False, fontsize=9,
               bbox_to_anchor=(0.5, 0.005))
    # ---- (i) what-if: the same low-HP decisions against a damaged enemy, with a teammate close vs alone
    ax = fig.add_subplot(gs[1, 3])
    wi = res.get("whatif")
    if wi:
        xs = np.arange(len(show))
        for si, (k, col, lab) in enumerate((("mate_300u", COL["mlp"], "teammate 300 u away"), ("alone", "#3a3a3a", "nobody within 1000 u"))):
            ax.bar(xs + (si - 0.5) * 0.38, [wi[k][q] for q in show], width=0.36, color=col, edgecolor="white", label=lab)
        ax.set_xticks(xs, [s_.replace("_", " ") for s_ in show], fontsize=8)
        ax.set_ylim(0, YMAX)
        ax.text(0.01, 0.97, f"hold: {wi['mate_300u']['hold'] * 100:.0f}% (300 u) / {wi['alone']['hold'] * 100:.0f}% (none)", transform=ax.transAxes,
                ha="left", va="top", fontsize=7.5, color=INK2)
        ax.yaxis.grid(True, color=GRID)
        ax.set_axisbelow(True)
        ax.legend(frameon=False, fontsize=7.5, loc="upper left", bbox_to_anchor=(0.0, 0.9))
        ax.set_title(f"(i) What-if, measured model, HP <= 20 · enemy\nHP <= 50: only the teammate moves (n {wi['n']:,})", loc="left", fontsize=8.5)
    ax_extra = fig.add_subplot(gs[2, 3])
    ax_extra.axis("off")
    txt = ["Inputs: everything the player knows at once",
           "(own state, every teammate, his view of the",
           "enemies = own perception + calls after",
           f"{C.CALL_DELAY_S:.4g} s, known damage, scoreboard,",
           "clock, bomb, recent deaths / kills / hits,",
           "smokes, fires and flashes near him,",
           "his own team's plan (release, entry, rotation).",
           "Target: the pro's labelled intent over the",
           "next 2 s (docs/BRAIN.md rules; hold = stays",
           f"within {TARGET_HOLD_U:.0f} u), in contact.",
           f"Fit on {res['n']['train']:,} train decisions (30 matches);",
           *(["not read: his own current motion"] if res.get("dropped_inputs") else []),
           f"val {res['n']['val']:,} / test {res['n']['test']:,} (5 + 5 matches).",
           "(c)-(h): mean predicted distribution over",
           "the decisions of that combination (val + test)",
           "vs the pros' actual choices; hold = the rest",
           "(" + " / ".join({"pros": "pros", "mlp": "MLP", "logistic": "logistic", "hand_set_rules": "hand-set"}[k] for k in series) + ")."]
    ax_extra.text(0.0, 1.0, "\n".join(txt), va="top", ha="left", fontsize=8.5, color=INK, family="DejaVu Sans")
    fig.suptitle("Measured decisions: what pros chose in the same combination of circumstances", fontsize=13, x=0.01, ha="left")
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out, bbox_inches="tight", facecolor="white")
    print(out)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--jobs", type=int, default=2)
    b.add_argument("--limit", type=int, default=None, help="matches per split")
    b.add_argument("--force", action="store_true")
    bp = sub.add_parser("brainprobs")
    bp.add_argument("--model", default=str(C.ROOT / "web" / "data" / "brain" / "model.json"))
    bp.add_argument("--delay", type=float, default=C.CALL_DELAY_S)
    bp.add_argument("--tag", required=True)
    t = sub.add_parser("train")
    t.add_argument("--hidden", type=int, nargs="*", default=[128, 128])
    t.add_argument("--dropout", type=float, default=0.1)
    t.add_argument("--epochs", type=int, default=25)
    t.add_argument("--lr", type=float, default=3e-3)
    t.add_argument("--batch", type=int, default=4096)
    t.add_argument("--threads", type=int, default=2)
    t.add_argument("--seed", type=int, default=0)
    t.add_argument("--drop", nargs="*", default=list(DEFAULT_DROP), help="feature names the models do not read (still computed); --drop with no names = every input")
    t.add_argument("--pop", choices=("contact", "all"), default="contact", help="training population: the gate's decisions or all")
    t.add_argument("--baseline", default=None, help="an earlier decisions.json scored on the same decisions (e.g. main's)")
    gp = sub.add_parser("gate")
    gp.add_argument("--all-run", default="run_all", help="run dir of the MLP trained on every decision (train --pop all)")
    gp.add_argument("--gate-run", default="run", help="run dir of the MLP trained on the current gate's decisions (train --pop contact)")
    sub.add_parser("commit")
    sub.add_parser("dump")
    ev_ = sub.add_parser("eval")
    ev_.add_argument("--baseline", default=None)
    ex = sub.add_parser("export")
    ex.add_argument("--out", default=None, help="default web/data/brain/decisions.json")
    fg = sub.add_parser("figure")
    fg.add_argument("--out", default=str(C.ROOT / "docs" / "img" / "decisions_examples.png"))
    args = ap.parse_args(argv)
    if args.cmd == "train":
        cmd_train(args)
    elif args.cmd == "dump":
        cmd_dump_val_test(args)
    elif args.cmd == "eval":
        evaluate_run(baseline=args.baseline)
    elif args.cmd == "export":
        cmd_export(args)
    elif args.cmd == "figure":
        cmd_figure(args)
    elif args.cmd == "build":
        cmd_build(args)
    elif args.cmd == "brainprobs":
        cmd_brainprobs(args)
    elif args.cmd == "gate":
        cmd_gate(args)
    elif args.cmd == "commit":
        cmd_commit(args)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
