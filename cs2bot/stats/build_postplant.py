"""Post-plant, retake and defuse mechanisms measured from pro rounds -> web/data/stats/postplant.json.

    python -m cs2bot.stats.build_postplant [--jobs 2] [--no-cache]

Data: the 40 annotated matches of cs2bot.data.load.list_matches() (never the extras); the rounds with a plant of the
4 Hz per-round records of the CT plan layer (cs2bot/stats/ctplans_extract.py: positions, HP, kits, grenades, each
player's knowledge of every enemy with the measured callout delay) and the defuse attempts at 64 Hz
(cs2bot/stats/postplant_extract.py). Every fit uses the 30 train matches; val and test (5 + 5) are only reported.
Definitions shared with the simulator (web/js/sim/postplant.js), so that a pro fact and a bot fact mean the same:

  left       time to the explosion: 41.0 s after the pro plant event (combat.json bomb.plant_to_explosion_s; the sim's
             40 s timer starts at its plant), minus the time since the plant
  path       distance over the nav area graph (2-D centre to centre, both directions; ctplans_extract.Nav.dist_field,
             ctplan.js distField) from the bomb to the area under the player
  holding    an online hold: alive and every position of the last 2 s within 150 u of the current one (ctplan.js
             holdingHere; the past half of the movement.json hold rule)
  his view   what he knows of each enemy: his own perception at once, his teammates' after the measured call delay

Blocks (docs/SIM.md "Post-plant, retake and defuse"):

  speed      the retakers' closing speed along the path (path covered / time from leaving a hold to 600 u of the bomb)
  need       the team's defuse need = min over living CTs of path / speed + defuse time (5 s kit, 10 s without); the
             slack = left - need is the input of the CT save choice (build_retake.py, refitted with it)
  approach   the hazard per 0.25 s that a CT holding an area >= 600 u from the bomb leaves it and goes in (reaches 600 u)
  spots      staging (ctplans.json copies it; checked here) and the spot a retaker holds after going in (copied)
  defuser    who of the CTs goes for the bomb (choice fitted on the first defuse attempt of each round)
  defuse     the hazard per 0.25 s that a CT next to the bomb starts defusing; the share of short taps
  tpost      T after the plant: the post-plant positions copied from a pro team, the leave hazard and the escape spot
  throws     retake throws of the CTs and post-plant throws of the Ts at the bomb: hazards and copied landing points
  tsave      where T savers go before the plant (copied end positions)
  pro        the pro reference numbers the simulator is compared with
"""
from __future__ import annotations

import argparse
import json
import math
import time
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor

import numpy as np

from cs2bot.attribution import ATTRIBUTION

from . import common as SC
from . import ctplans_extract as E
from . import postplant_extract as P
from .build_ctplans import hold_local, stations, own_events, calib, r3
from .build_movement import logit_fit, loglik

OUT = SC.OUT_DIR / "postplant.json"
HZ = E.HZ
HOLD_W = 2 * HZ            # the online hold: the last 2 s
HOLD_U = 150.0
AT_BOMB = 600.0            # 'in': within this of the bomb (ctplans.json postplant.at_bomb; the retake start)
NEAR_BOMB = 1500.0         # a T 'near the bomb' (his view)
REACH_U = 120.0            # the defuse population: within this (2-D) of the bomb
KIT_S, NOKIT_S = 5.0, 10.0
DIED_CLOSER = 300.0        # an approach that ends in a death counts when the path distance fell by this
SPLITS = ("train", "val", "test")


def explode_s() -> float:
    c = json.loads((SC.OUT_DIR / "combat.json").read_text())
    return float(c["bomb"]["plant_to_explosion_s"]["p50"])


# ============================================================================ loading and shared per-round arrays
def _load(args):
    mid, split, use_cache = args
    return P.load(mid, split, use_cache)["rounds"]


def load_all(jobs=2, use_cache=True):
    ms = SC.matches()
    todo = [(m.match_id, m.split, use_cache) for m in ms.itertuples()]
    R = []
    if jobs > 1:
        with ProcessPoolExecutor(jobs) as ex:
            for rr in ex.map(_load, todo):
                R += rr
    else:
        for t in todo:
            R += _load(t)
    return R


def online_hold(pos, alive):
    S = len(pos)
    out = np.zeros(alive.shape, bool)
    for s in range(HOLD_W, S):
        ok = alive[s - HOLD_W:s + 1].all(0)
        d = np.hypot(pos[s - HOLD_W:s + 1, :, 0] - pos[s, :, 0], pos[s - HOLD_W:s + 1, :, 1] - pos[s, :, 1]).max(0)
        out[s] = ok & (d < HOLD_U)
    return out


def prep(R, N, xs):
    for r in R:
        p = r["plant"]
        F = N.dist_field(p["x"], p["y"], p["z"])
        ar = np.clip(r["area"].astype(np.int64), 0, None)
        dP = np.where(r["area"] >= 0, F[ar], np.nan)
        r["d2"] = np.hypot(r["pos"][..., 0] - p["x"], r["pos"][..., 1] - p["y"])
        r["dP"] = np.where(np.isfinite(dP), dP, r["d2"])
        r["field"] = F
        r["hold"] = hold_local(r["pos"], r["alive"])
        r["oh"] = online_hold(r["pos"], r["alive"])
        r["left"] = xs - (r["t"] - p["t"])
        # the round is over at the explosion, the defuse or the death of the last CT, whichever is first: the records run on
        # to the official end (a median 6.75 s after the last CT's death), and nothing after the round's end is post-plant play
        end = r["S"]
        ct = r["team"] == "CT"
        gone = np.flatnonzero(~(r["alive"][r["ps"]:] & ct).any(axis=1))
        elim = r["ps"] + int(gone[0]) if len(gone) else None
        r["bomb_first"] = False   # the round reached the explosion or the defuse with a CT alive
        if r["bomb_end"]:
            b = int(round((r["bomb_end"][1] - r["t"][0]) * HZ))
            r["bomb_first"] = elim is None or b <= elim
            end = min(end, b)
        if elim is not None:
            end = min(end, elim)
        r["end"] = max(r["ps"] + 1, min(end, r["S"]))
        ct_deaths = [d[0] for d in r["deaths"] if ct[d[1]] and r["alive"][r["ps"], d[1]]]
        t_elim = max(ct_deaths) if elim is not None and ct_deaths else math.inf
        r["over_t"] = min(r["bomb_end"][1] if r["bomb_end"] else math.inf, t_elim)   # the round's end (s, the records' clock)
        own_events(r)
        r["dl"] = r["deaths"]


def death_t(r, j):
    for d in r["deaths"]:
        if d[1] == j:
            return d[0]
    return math.inf


# ============================================================================ knowledge features (his view)
def ts_near_bomb(r, j, s, bx, by, max_age=3.0, rad=NEAR_BOMB):
    """Ts in his view near the bomb: count with information <= max_age s old within rad, the freshest age of a T
    within rad (any age), the nearest one's distance to the bomb (information <= 5 s), Ts accounted for (<= 5 s)."""
    en = r["team"] != r["team"][j]
    age = r["view_age"][s, j]
    vp = r["view_pos"][s, j]
    al = r["alive"][s]
    ok = en & al & np.isfinite(age)
    db = np.hypot(vp[:, 0] - bx, vp[:, 1] - by)
    near = ok & (db < rad)
    n_fresh = int((near & (age <= max_age)).sum())
    fresh_age = float(age[near].min()) if near.any() else math.inf
    k5 = ok & (age <= 5.0)
    d_near = float(db[k5].min()) if k5.any() else math.inf
    return n_fresh, fresh_age, d_near, int(k5.sum())


# ============================================================================ the retakers' speed and the defuse need
def approach_segments(r):
    """CT approach segments: (j, s, u, outcome) for every hold >= AT_BOMB from the bomb that he leaves after the plant:
    from the last holding sample s to the first sample u that is within AT_BOMB ('arrive'), holding again ('rehold'),
    after his death ('died' / 'died_closer': the path distance fell by DIED_CLOSER) or the end of the bomb ('none')."""
    out = []
    ps, end = r["ps"], r["end"]
    for j in np.flatnonzero(r["team"] == "CT"):
        for s in range(ps, end - 1):
            if not r["alive"][s, j]:
                break
            if not (r["oh"][s, j] and r["d2"][s, j] >= AT_BOMB and not r["oh"][s + 1, j]):
                continue
            u, res = s + 1, "none"
            while u < min(end + 1, r["S"]):   # the sample at the round's end still shows the last CT's death
                if not r["alive"][u, j]:
                    res = "died_closer" if r["dP"][u - 1, j] <= r["dP"][s, j] - DIED_CLOSER else "died"
                    break
                if u >= end:
                    break
                if r["d2"][u, j] < AT_BOMB:
                    res = "arrive"
                    break
                if r["oh"][u, j]:
                    res = "rehold"
                    break
                u += 1
            out.append((int(j), s, u, res))
    return out


def speed_block(R):
    rows = []
    for r in R:
        for (j, s, u, res) in r["segs"]:
            if res != "arrive":
                continue
            T = (u - s) / HZ
            dd = r["dP"][s, j] - r["dP"][u, j]
            rows.append((r["split"], dd, T, r["dP"][s, j]))
    out = {}
    for nm in ("train", "val", "test"):
        m = [x for x in rows if x[0] == nm]
        d = np.array([x[1] for x in m]); T = np.array([x[2] for x in m])
        out[nm] = dict(n=len(m), v_ratio=r3(d.sum() / T.sum()), v_p50=r3(np.median(d / T)), path_p50=r3(np.median([x[3] for x in m])),
                       time_p50=r3(np.median(T)))
    v = out["train"]["v_ratio"]
    return v, dict(v=v, by_split=out, definition="path covered (nav area-graph distance to the bomb) / time, summed over the "
                   "approaches of the train matches (a CT leaves a hold >= 600 u from the bomb and reaches 600 u), so the "
                   "need of a far CT is his path / v + the defuse time")


def team_need(r, s, v):
    ct = (r["team"] == "CT") & r["alive"][s]
    if not ct.any():
        return math.inf
    return float(np.min(r["dP"][s, ct] / v + np.where(r["kit"][s, ct], KIT_S, NOKIT_S)))


def team_labels(r, v):
    """The CT team's save / retake at every sample (build_retake.py decision points and label at 4 Hz with this need):
    1 = save, 0 = retake, -1 = no decision (no CT or T alive)."""
    ps, end = r["ps"], r["end"]
    lab = np.full(r["S"], -1, np.int8)
    last, cur = None, -1
    ct = r["team"] == "CT"
    for s in range(ps, end):
        al = r["alive"][s]
        nct, nt = int((al & ct).sum()), int((al & ~ct).sum())
        need = team_need(r, s, v)
        sig = (nct, nt, r["left"][s] - need < 0)
        if sig != last:
            last = sig
            if nct == 0 or nt == 0:
                cur = 0 if (nct and not nt) else -1
            else:
                came = False
                for j in np.flatnonzero(ct & al):
                    d = r["d2"][s:, j]; a = r["alive"][s:, j]
                    if ((d <= 800) & a).any() or ((d <= r["d2"][s, j] - 600) & a).any():
                        came = True
                        break
                cur = 0 if came else 1
        lab[s] = cur
    return lab


# ============================================================================ the retake: going in (approach hazard)
APPROACH_FEATURES = ["bias", "left_10", "slack_10", "slack_neg_10", "own_kit", "cts_alive", "ts_alive", "no_ts",
                     "mates_in", "mates_holding", "ts_near_bomb_3s", "log1p_age_t_near_bomb", "ts_unaccounted",
                     "own_path_km", "own_sight_2s", "hurt_3s"]


def approach_x(r, j, s, v):
    p = r["plant"]
    t = float(r["t"][s])
    al = r["alive"][s]
    ct = r["team"] == "CT"
    left = float(r["left"][s])
    slack = float(np.clip(left - team_need(r, s, v), -20.0, 40.0))
    nct, nt = int((al & ct).sum()), int((al & ~ct).sum())
    mates = al & ct
    mates[j] = False
    m_in = int((mates & (r["d2"][s] < AT_BOMB)).sum())
    m_hold = int((mates & (r["d2"][s] >= AT_BOMB) & r["oh"][s]).sum())
    nf, fa, _, acc = ts_near_bomb(r, j, s, p["x"], p["y"])
    return [1.0, left / 10.0, slack / 10.0, min(slack, 0.0) / 10.0, float(r["kit"][s, j]), float(nct), float(nt), float(nt == 0),
            float(m_in), float(m_hold), float(nf), math.log1p(min(fa, 20.0)), float(max(0, nt - acc)),
            float(r["dP"][s, j]) / 1000.0, float(t - r["t_own_seen"][s, j] <= 2.0), float(t - r["t_hurt"][s, j] <= 3.0)]


def old_go(r, s):
    """The former rule as a predictor: go when every living CT is within 900 u of the bomb or holding near the old staging
    point (850 u before the bomb along his path, +-300 u), or the clock forces it (left < old need + 7 s; old need =
    straight distance x 1.25 / 225 u/s + defuse time)."""
    al = r["alive"][s] & (r["team"] == "CT")
    ready = all(r["d2"][s, j] < 900 or (r["oh"][s, j] and abs(r["dP"][s, j] - 850) < 300) for j in np.flatnonzero(al))
    need = min(r["d2"][s, j] * 1.25 / 225 + (KIT_S if r["kit"][s, j] else NOKIT_S) for j in np.flatnonzero(al))
    return float(ready or r["left"][s] < need + 7)


def approach_rows(R, v):
    X, y, spl, old, meta = [], [], [], [], []
    for r in R:
        ev = {(j, s): res for (j, s, u, res) in r["segs"]}
        for j in np.flatnonzero(r["team"] == "CT"):
            for s in range(r["ps"], r["end"] - 1):
                if not r["alive"][s, j]:
                    break
                if not (r["oh"][s, j] and r["d2"][s, j] >= AT_BOMB and r["lab"][s] == 0):
                    continue
                res = ev.get((int(j), s))
                X.append(approach_x(r, int(j), s, v)); y.append(1.0 if res in ("arrive", "died_closer") else 0.0)
                spl.append(r["split"]); old.append([1.0, old_go(r, s)]); meta.append((r["match"], r["round_idx"], int(j), s))
    return np.array(X), np.array(y), np.array(spl), np.array(old), meta


def hazard_report(X, y, spl, old=None, l2=1e-2):
    tr, ev = spl == "train", spl != "train"
    w = logit_fit(X[tr], y[tr], l2=l2)
    pc = y[tr].mean()
    by = {}
    for nm in ("val", "test", "val+test"):
        m = ev if nm == "val+test" else spl == nm
        d = dict(n=int(m.sum()), events=int(y[m].sum()), model=round(loglik(X[m], y[m], w), 5),
                 constant=round(float(np.mean(y[m] * np.log(pc) + (1 - y[m]) * np.log(1 - pc))), 5))
        if old is not None:
            wo = logit_fit(old[tr], y[tr], l2=l2)
            d["old_rule"] = round(loglik(old[m], y[m], wo), 5)
        by[nm] = d
    return w, dict(n_train=int(tr.sum()), events_train=int(y[tr].sum()), by_split=by, calibration_val_test=calib(X[ev], y[ev], w))


# ============================================================================ the retake: staging check, the spot after going in
def staging_check(R, ctplans):
    """ctplans.json postplant.staging copies the staging of the pro retaker whose position at the plant was nearest; here
    the copy is scored on val / test retakers against the former rule (850 u before the bomb along the path): distance
    from the predicted staging to the pro's actual staging (his last hold 500-2,500 u from the bomb before reaching
    600 u), and how often 'straight in' is predicted right."""
    lib = ctplans["postplant"]["staging"]
    band = ctplans["postplant"]["stage_band"]
    err_nn, err_old, agree = [], [], []
    for r in R:
        if r["split"] == "train":
            continue
        p, ps = r["plant"], r["ps"]
        for j in np.flatnonzero(r["team"] == "CT"):
            if not r["alive"][ps, j]:
                continue
            d = r["d2"][ps:r["end"], j]; al = r["alive"][ps:r["end"], j]
            arr = np.flatnonzero((d < AT_BOMB) & al)
            if not len(arr) or arr[0] == 0:
                continue
            best = None
            for st in stations(r, int(j)):
                if st["s1"] <= ps or st["s0"] >= ps + arr[0]:
                    continue
                if band[0] <= math.hypot(st["c"][0] - p["x"], st["c"][1] - p["y"]) <= band[1]:
                    best = st
            p0 = r["pos"][ps, j]
            L = lib[p["site"]]
            k = int(np.argmin([math.hypot(q[0] - p0[0], q[1] - p0[1]) + abs(q[2] - p0[2]) * 2 for q in L]))
            pred = L[k][3:6] if len(L[k]) >= 7 else None
            agree.append((best is None) == (pred is None))
            if best is None or pred is None:
                continue
            err_nn.append(math.hypot(pred[0] - best["c"][0], pred[1] - best["c"][1]))
            # former rule: the point of his path 850 u before the bomb (the area on the area-graph path at field ~ 850)
            F = r["field"]
            a = int(r["area"][ps, j])
            if a >= 0 and F[a] > 900:
                N = E.nav()
                while F[a] > 850:
                    nxt = min((b for b, _ in N.adj[a]), key=lambda b: F[b])
                    if F[nxt] >= F[a]:
                        break
                    a = nxt
                err_old.append(math.hypot(N.c[a, 0] - best["c"][0], N.c[a, 1] - best["c"][1]))
            else:
                err_old.append(math.hypot(p0[0] - best["c"][0], p0[1] - best["c"][1]))
    q = lambda x: [r3(v) for v in np.percentile(x, [25, 50, 75])] if len(x) else None
    return dict(n=len(err_nn), copy_error_p25_50_75=q(err_nn), old_rule_error_p25_50_75=q(err_old),
                straight_in_predicted_right=r3(np.mean(agree)) if agree else None, n_retakers=len(agree))


def after_entry_library(R):
    """Where a retaker holds after going in: for every train approach that reached 600 u, his first hold (>= 1 s) that
    starts after it, within 1,200 u of the bomb, before the bomb ended and before he defused; with his position at
    the start of the approach (the key of the nearest-neighbour copy). [x0, y0, z0, x, y, z, yaw] per site."""
    lib = {"A": [], "B": []}
    dist = []
    for r in R:
        if r["split"] != "train":
            continue
        p = r["plant"]
        at = {a["j"]: a["t0"] for a in r["attempts"]}
        for (j, s, u, res) in r["segs"]:
            if res != "arrive":
                continue
            for st in stations(r, j):
                if st["s0"] < u or st["s0"] >= r["end"]:
                    continue
                if j in at and r["t"][min(st["s0"], r["S"] - 1)] >= at[j] - 0.5:
                    break
                dc = math.hypot(st["c"][0] - p["x"], st["c"][1] - p["y"])
                if dc > 1200:
                    break
                x0 = r["pos"][s, j]
                lib[p["site"]].append([round(float(x0[0])), round(float(x0[1])), round(float(x0[2])), round(float(st["c"][0])),
                                       round(float(st["c"][1])), round(float(st["c"][2])), round(st["yaw"])])
                dist.append(dc)
                break
    return dict(library=lib, n={k: len(v) for k, v in lib.items()}, dist_to_bomb_p10_50_90=[r3(v) for v in np.percentile(dist, [10, 50, 90])])


# ============================================================================ who defuses
DEFUSER_FEATURES = ["own_kit", "closest", "path_km"]


def defuser_rows(R):
    """The first defuse attempt of each round: the CTs alive at the choice moment (the first CT within 600 u after the
    plant, else the plant) who are still alive at the attempt; features at the choice moment."""
    rows = []
    for r in R:
        if not r["attempts"]:
            continue
        a = r["attempts"][0]
        sa = min(int(np.searchsorted(r["t"], a["t0"])), r["S"] - 1)
        ct = np.flatnonzero(r["team"] == "CT")
        m = next((s for s in range(r["ps"], sa + 1) if any(r["alive"][s, j] and r["d2"][s, j] < AT_BOMB for j in ct)), r["ps"])
        cand = [int(j) for j in ct if r["alive"][m, j] and r["alive"][sa, j]]
        if a["j"] not in cand or len(cand) < 2:
            continue
        dmin = min(r["dP"][m, j] for j in cand)
        X = np.array([[float(r["kit"][m, j]), float(r["dP"][m, j] == dmin), float(r["dP"][m, j]) / 1000.0] for j in cand])
        rows.append((r["split"], X, cand.index(a["j"])))
    return rows


def clogit_fit(rows, l2=1e-2, iters=50):
    k = rows[0][1].shape[1]
    w = np.zeros(k)
    for _ in range(iters):
        g = -l2 * w; H = l2 * np.eye(k)
        for _, X, c in rows:
            z = X @ w; p = np.exp(z - z.max()); p /= p.sum()
            mu = p @ X
            g += X[c] - mu
            H += (X * p[:, None]).T @ X - np.outer(mu, mu)
        step = np.linalg.solve(H, g)
        w += step
        if np.abs(step).max() < 1e-8:
            break
    return w


def clogit_ll(rows, w):
    s = 0.0
    for _, X, c in rows:
        z = X @ w; s += z[c] - (z.max() + math.log(np.exp(z - z.max()).sum()))
    return s / max(1, len(rows))


def defuser_block(R):
    rows = defuser_rows(R)
    tr = [q for q in rows if q[0] == "train"]
    ev = [q for q in rows if q[0] != "train"]
    w = clogit_fit(tr)
    uni = float(np.mean([-math.log(len(X)) for _, X, _ in ev]))
    # former rule: the kit holder closest to the bomb (deterministic; scored with the train share it was right)
    def old_pick(X):
        order = sorted(range(len(X)), key=lambda i: (-X[i, 0], X[i, 2]))
        return order[0]
    hit = np.mean([old_pick(X) == c for _, X, c in tr])
    old = float(np.mean([math.log(hit if old_pick(X) == c else (1 - hit) / (len(X) - 1)) for _, X, c in ev]))
    return dict(features=DEFUSER_FEATURES, weights=[r3(v) for v in w], n_train=len(tr), n_val_test=len(ev),
                loglik_val_test=dict(model=r3(clogit_ll(ev, w)), uniform=r3(uni), old_rule=r3(old)),
                old_rule_train_hit=r3(hit),
                note="conditional logit over the CTs alive at the choice moment (the first CT within 600 u of the bomb, else "
                     "the plant) and still alive at the first defuse attempt of the round; the sim draws the CT who goes for the "
                     "bomb from it at the same moment, and again when he dies")


# ============================================================================ the defuse start
DEFUSE_FEATURES = ["bias", "left_10", "slack_10", "slack_neg_10", "own_kit", "cts_alive", "ts_alive", "no_ts",
                   "ts_near_bomb_3s", "log1p_age_t_near_bomb", "nearest_t_to_bomb_km", "ts_unaccounted", "mates_in",
                   "own_sight_2s", "hurt_3s"]
DEFUSE_REACH = 200.0       # the population: within this (2-D) of the bomb (a 4 Hz sample before the start; 120 u missed 17%)
TAP_S = 1.0                # an attempt released within this, alive and without a teammate's defuse, is a tap


def attempt_start(r, a):
    """The defuse start: bomb_defused - the game defuse time for a completed attempt (5.016 / 10.016 s measured), else the
    first use tick near the bomb (the use run starts at the begin event: 0.08 s median, 10 events)."""
    if a["done"] and r["defused_t"] is not None:
        return r["defused_t"] - (5.016 if a["kit"] else 10.016)
    return a["t0"]


def attempt_kind(r, a):
    if a["done"]:
        return "done"
    j, t1 = a["j"], a["t1"]
    if death_t(r, j) - t1 < 0.6:
        return "died"
    if r["bomb_end"] and r["bomb_end"][1] - t1 < 0.6:
        return "exploded" if r["bomb_end"][0] == "exploded" else "mate_defused"
    if r["end_t"] - t1 < 0.6:
        return "round_end"
    return "tap" if t1 - a["t0"] < TAP_S else "released"


def defuse_x(r, j, s):
    p = r["plant"]
    t = float(r["t"][s])
    al = r["alive"][s]
    ct = r["team"] == "CT"
    left = float(r["left"][s])
    own = KIT_S if r["kit"][s, j] else NOKIT_S
    slack = float(np.clip(left - own, -10.0, 40.0))
    nct, nt = int((al & ct).sum()), int((al & ~ct).sum())
    mates = al & ct
    mates[j] = False
    nf, fa, dn, acc = ts_near_bomb(r, j, s, p["x"], p["y"])
    return [1.0, left / 10.0, slack / 10.0, min(slack, 0.0) / 10.0, float(r["kit"][s, j]), float(nct), float(nt), float(nt == 0),
            float(nf), math.log1p(min(fa, 20.0)), min(dn, 3000.0) / 1000.0, float(max(0, nt - acc)),
            float((mates & (r["d2"][s] < AT_BOMB)).sum()), float(t - r["t_own_seen"][s, j] <= 2.0), float(t - r["t_hurt"][s, j] <= 3.0)]


def old_defuse(r, j, s):
    """The former rule as a predictor: within 400 u, and the site clear (every living T known < 5 s old and > 1,500 u
    from the bomb, none seen within 1,100 u in 1.2 s) or the clock forcing it (left < defuse time + 4 s)."""
    p = r["plant"]
    en = r["team"] != "CT"
    age = r["view_age"][s, j]; vp = r["view_pos"][s, j]; al = r["alive"][s]
    db = np.hypot(vp[:, 0] - p["x"], vp[:, 1] - p["y"])
    unknown = (en & al & (~np.isfinite(age) | (age > 5) | (db < 1500))).sum()
    near = (en & al & np.isfinite(age) & (age < 1.2) & (db < 1100)).any()
    safe = (not near) and (unknown == 0)
    need = KIT_S if r["kit"][s, j] else NOKIT_S
    return float(r["d2"][s, j] < 400 and (safe or r["left"][s] < need + 4))


def defuse_rows(R):
    X, y, spl, old, starts = [], [], [], [], []
    for r in R:
        A = sorted([(attempt_start(r, a), a) for a in r["attempts"]], key=lambda q: q[0])
        for j in np.flatnonzero(r["team"] == "CT"):
            mine = [(t0, a) for t0, a in A if a["j"] == j]
            for s in range(r["ps"], r["end"]):
                if not r["alive"][s, j]:
                    break
                if r["d2"][s, j] > DEFUSE_REACH:
                    continue
                t = float(r["t"][s])
                if any(t0 <= t <= a["t1"] for t0, a in mine) or any(a["done"] and t0 <= t for t0, a in A):
                    continue
                ev = [(t0, a) for t0, a in mine if t < t0 <= t + 1.0 / HZ]
                X.append(defuse_x(r, int(j), s)); y.append(1.0 if ev else 0.0); spl.append(r["split"])
                old.append([1.0, old_defuse(r, int(j), s)])
                if ev:
                    starts.append((r, int(j), s, ev[0][1]))
    return np.array(X), np.array(y), np.array(spl), np.array(old), starts


def defuse_block(R):
    X, y, spl, old, starts = defuse_rows(R)
    w, rep = hazard_report(X, y, spl, old)
    n_att = sum(len(r["attempts"]) for r in R)
    kinds = Counter(attempt_kind(r, a) for r in R for a in r["attempts"])
    # taps: the share of starts that are released within TAP_S (alive, no teammate's defuse), with the features at the start
    tx, ty, ts_ = [], [], []
    tap_dur = []
    for (r, j, s, a) in starts:
        k = attempt_kind(r, a)
        if k in ("died", "exploded", "mate_defused", "round_end"):
            continue
        tx.append([1.0, float(r["alive"][s][r["team"] != "CT"].sum() == 0), defuse_x(r, j, s)[8]]); ty.append(1.0 if k == "tap" else 0.0)
        ts_.append(r["split"])
        if k == "tap" and r["split"] == "train":
            tap_dur.append(a["t1"] - a["t0"])
    tx, ty, ts_ = np.array(tx), np.array(ty), np.array(ts_)
    tw, trep = hazard_report(tx, ty, ts_)
    left_at = defaultdict(list)
    for (r, j, s, a) in starts:
        if a["done"]:
            left_at[r["split"]].append(float(r["left"][s]))
    return dict(features=DEFUSE_FEATURES, weights=[r3(v) for v in w], step_s=1.0 / HZ, reach_u=DEFUSE_REACH, fit=rep,
                attempts=dict(n=n_att, kinds=dict(kinds), with_population_sample=len(starts)),
                tap=dict(features=["bias", "no_ts", "ts_near_bomb_3s"], weights=[r3(v) for v in tw], fit=trep, tap_s=TAP_S,
                         duration_s=sorted(r3(v) for v in tap_dur)),
                left_at_completed_start={k: [r3(v) for v in np.percentile(x, [10, 25, 50, 75, 90])] for k, x in left_at.items()},
                note="population: a CT alive within reach_u of the planted bomb, not defusing, before a completed defuse; "
                     "event: a defuse attempt starts in the next 0.25 s (any attempt: completed, interrupted or a tap)")


def defuser_select(rows, variants):
    """Model choice by leave-one-match-out log-likelihood on the train matches (val + test have 16 rounds)."""
    tr = [q for q in rows if q[1] == "train"]
    mids = sorted(set(q[0] for q in tr))
    out = {}
    for name, cols in variants.items():
        cv, n = 0.0, 0
        for m in mids:
            a = [(s, X[:, cols], c) for (mm, s, X, c) in tr if mm != m]
            b = [(s, X[:, cols], c) for (mm, s, X, c) in tr if mm == m]
            if b:
                cv += clogit_ll(b, clogit_fit(a)) * len(b); n += len(b)
        out[name] = cv / n
    return out


# ============================================================================ T after the plant: positions, leaving, escapes
LEAVE_GAIN = 400.0         # the last departure: from a hold, outward until the end (never 50 u closer), at least this far
LEAVE_TOL = 50.0
K_CHOICES = (1, 3, 5, 10, 30)
# no "no CT alive" input: with no CT alive the round is over (pros and the sim), so the samples hold none
TLEAVE_FEATURES = ["bias", "left_10", "left_lt_10", "left_lt_5", "own_d_km", "ct_on_bomb_1_5s", "cts_near_bomb_3s", "cts_alive",
                   "ts_alive", "hp_100", "since_plant_lt_5"]


def last_departure(r, j):
    """(s, u): the last hold of T j after the plant that he leaves outward for good (never LEAVE_TOL closer again, at
    least LEAVE_GAIN farther at the bomb's end), and where that move ended (his next hold, or his position at the bomb's
    end); None. Only known when the round reached the bomb's end (explosion or defuse) with him alive: when the CTs
    died first (or he did), a later departure is censored (an early reposition is not a departure for good)."""
    ps = r["ps"]; end = min(r["end"], r["S"]) - 1
    if not r["bomb_first"] or not r["alive"][end, j]:
        return None
    last = end
    d = r["d2"][:last + 1, j]; hold = r["oh"][:last + 1, j]
    for s in range(last - 1, ps - 1, -1):
        if hold[s] and not hold[s + 1]:
            seg = d[s:last + 1]
            sm = np.minimum.accumulate(seg[::-1])[::-1]
            if (sm >= seg[0] - LEAVE_TOL).all() and seg[-1] - seg[0] >= LEAVE_GAIN:
                u = next((k for k in range(s + 1, last + 1) if hold[k]), last)
                return s, u
            return None
    return None


def tleave_x(r, j, s):
    p = r["plant"]
    al = r["alive"][s]
    ct = r["team"] == "CT"
    left = float(r["left"][s])
    age = r["view_age"][s, j]; vp = r["view_pos"][s, j]
    db = np.hypot(vp[:, 0] - p["x"], vp[:, 1] - p["y"])
    ok = ct & al & np.isfinite(age)
    on_bomb = bool((ok & (age <= 1.5) & (db < 140)).any())
    near = int((ok & (age <= 3) & (db < NEAR_BOMB)).sum())
    nct, nt = int((al & ct).sum()), int((al & ~ct).sum())
    return [1.0, left / 10.0, float(left < 10), float(left < 5), float(r["d2"][s, j]) / 1000.0, float(on_bomb), float(near),
            float(nct), float(nt), float(r["hp"][s, j]) / 100.0, float(r["t"][s] - p["t"] < 5.0)]


def old_leave(r, j, s):
    """The former rule as a predictor: leave when less than 7 s are left within 1,900 u and nobody is on the bomb."""
    return float(r["left"][s] < 7 and r["d2"][s, j] < 1900 and not tleave_x(r, j, s)[5])


def t_block(R):
    X, y, spl, old = [], [], [], []
    esc = {"A": [], "B": []}
    lib = {"A": [], "B": []}
    dep_left = defaultdict(list)
    for r in R:
        p, ps = r["plant"], r["ps"]
        for j in np.flatnonzero(r["team"] == "T"):
            j = int(j)
            if not r["alive"][ps, j]:
                continue
            dep = last_departure(r, j)
            stop = dep[0] if dep else min(r["end"], r["S"]) - 1
            for s in range(ps, stop + 1):
                if not r["alive"][s, j] or s >= r["end"]:
                    break
                if not r["oh"][s, j]:
                    continue
                X.append(tleave_x(r, j, s)); y.append(1.0 if dep and s == dep[0] else 0.0); spl.append(r["split"])
                old.append([1.0, old_leave(r, j, s)])
            if dep:
                dep_left[r["split"]].append(float(r["left"][dep[0]]))
            if r["split"] != "train":
                continue
            if dep:
                a, b = r["pos"][dep[0], j], r["pos"][dep[1], j]
                esc[p["site"]].append([round(float(a[0])), round(float(a[1])), round(float(a[2])), round(float(b[0])),
                                       round(float(b[1])), round(float(b[2]))])
            # the copied track: his holds after the plant until his last departure (or death / the bomb's end)
            st = []
            for q in stations(r, j):
                if q["s1"] <= ps or q["s0"] > stop:
                    continue
                t0 = max(0.0, float(r["t"][max(q["s0"], ps)] - p["t"]))
                t1 = float(r["t"][min(q["s1"], stop, r["S"] - 1)] - p["t"])
                st.append([round(float(q["c"][0])), round(float(q["c"][1])), round(float(q["c"][2])), round(q["yaw"]), round(t0, 2), round(t1, 2)])
            p0 = r["pos"][ps, j]
            lib[p["site"]].append(dict(p0=[round(float(p0[0])), round(float(p0[1])), round(float(p0[2]))], st=st,
                                       dep=round(float(r["t"][dep[0]] - p["t"]), 2) if dep else None))
    X, y, spl, old = np.array(X), np.array(y), np.array(spl), np.array(old)
    w, rep = hazard_report(X, y, spl, old)
    return dict(leave=dict(features=TLEAVE_FEATURES, weights=[r3(v) for v in w], step_s=1.0 / HZ, fit=rep, gain_u=LEAVE_GAIN, tol_u=LEAVE_TOL,
                           departure_left={k: [r3(v) for v in np.percentile(x, [10, 25, 50, 75, 90])] for k, x in dep_left.items()},
                           note="population: a T alive after the plant, holding (online hold), before his last departure; event: "
                                "the last departure (he leaves the hold outward for good: never 50 u closer again, at least 400 u "
                                "farther at the bomb's end), known only when he is alive at the explosion or the defuse; rounds "
                                "the CTs lost first and Ts who died are censored at that end"),
                escapes=esc, library=lib)


def t_positions_check(R, lib):
    """Where Ts are after the plant: each held-out T copies the track of one of the K pro Ts (same site, train) whose
    position at the plant was nearest; energy score of his position at +5 / 10 / 20 / 30 s (E|X - y| - E|X - X'| / 2, a
    proper score for a sampled position) against the former rule (a T_hold_post spot within 1,300 u of the bomb weighted by
    v^1.4 / (1 + d / 400)) and against staying where he planted. K is chosen on val, reported on test."""
    H = json.loads((SC.OUT_DIR / "heatmaps.json").read_text())
    G = H["grid"]; hp = next(m for m in H["maps"] if m["key"] == "T_hold_post")["values"]
    NX, CP = G["nx"], G["cell_px"]
    cells = []
    for c, v in enumerate(hp):
        if v and v >= 0.04:
            i, jj = divmod(c, NX)
            cells.append(((jj + 0.5) * CP * SC.SCALE + SC.POS_X, SC.POS_Y - (i + 0.5) * CP * SC.SCALE, v))

    def track_pos(e, dt):
        p = e["p0"]
        for q in e["st"]:
            if q[4] <= dt:
                p = q
        return p

    def es(P, y):
        P = np.asarray(P, float)
        return float(np.hypot(P[:, 0] - y[0], P[:, 1] - y[1]).mean() - 0.5 * np.hypot(P[:, None, 0] - P[None, :, 0], P[:, None, 1] - P[None, :, 1]).mean())

    def es_w(P, w, y):
        P = np.asarray(P, float); w = np.asarray(w, float); w = w / w.sum()
        D = np.hypot(P[:, None, 0] - P[None, :, 0], P[:, None, 1] - P[None, :, 1])
        return float((w * np.hypot(P[:, 0] - y[0], P[:, 1] - y[1])).sum() - 0.5 * (w[:, None] * w[None, :] * D).sum())

    out = defaultdict(list)
    for r in R:
        if r["split"] == "train":
            continue
        ps, site = r["ps"], r["plant"]["site"]
        L = lib[site]
        P0 = np.array([e["p0"] for e in L], float)
        for j in np.flatnonzero(r["team"] == "T"):
            if not r["alive"][ps, j]:
                continue
            p0 = r["pos"][ps, j]
            order = np.argsort(np.hypot(P0[:, 0] - p0[0], P0[:, 1] - p0[1]) + 2 * np.abs(P0[:, 2] - p0[2]))
            oc = [(c[0], c[1], c[2] ** 1.4 / (1 + math.hypot(c[0] - p0[0], c[1] - p0[1]) / 400)) for c in cells
                  if math.hypot(c[0] - r["plant"]["x"], c[1] - r["plant"]["y"]) < 1300]
            for dt in (5, 10, 20, 30):
                s = ps + int(round(dt * HZ))
                if s >= min(r["end"], r["S"]) or not r["alive"][s, j]:
                    continue
                yv = r["pos"][s, j]
                for K in K_CHOICES:
                    out[(r["split"], "copy", K, dt)].append(es([track_pos(L[k], dt)[:2] for k in order[:K]], yv))
                out[(r["split"], "old", 0, dt)].append(es_w([(c[0], c[1]) for c in oc], [c[2] for c in oc], yv))
                out[(r["split"], "stay", 0, dt)].append(math.hypot(yv[0] - p0[0], yv[1] - p0[1]))
    val = {K: np.mean([np.mean(out[("val", "copy", K, dt)]) for dt in (5, 10, 20, 30)]) for K in K_CHOICES}
    Kbest = min(val, key=val.get)
    rep = {}
    for sp in ("val", "test"):
        rep[sp] = {f"+{dt}s": dict(n=len(out[(sp, "old", 0, dt)]), copy=r3(np.mean(out[(sp, "copy", Kbest, dt)])),
                                    old_rule=r3(np.mean(out[(sp, "old", 0, dt)])), stay=r3(np.mean(out[(sp, "stay", 0, dt)])))
                   for dt in (5, 10, 20, 30)}
    return Kbest, dict(k=Kbest, val_mean_by_k={str(k): r3(v) for k, v in val.items()}, energy_score=rep)


# ============================================================================ post-plant throws (not reactive)
THROW_KINDS = ("smoke", "flash", "he", "molotov")
NADE_I = {"flash": 0, "he": 1, "smoke": 2, "molotov": 3}
PTHROW_FEATURES = ["bias", "side_T", "since_plant_10", "left_10", "own_d_km", "own_in", "ct_in_known", "enemies_near_bomb_3s",
                   "cts_alive", "ts_alive", "own_throw_3s"]


def _reactive(r, q, s, RR, info_age):
    """ctplans.json throws: a flash / HE / molotov is reactive when it lands within the kind's radius of an enemy the
    thrower located (information <= info_age s old)."""
    if q["kind"] not in RR:
        return False
    j = q["j"]
    en = r["team"] != r["team"][j]
    age = r["view_age"][s, j]; vp = r["view_pos"][s, j]
    ok = en & np.isfinite(age) & (age <= info_age) & r["alive"][s]
    return bool((ok & (np.hypot(vp[:, 0] - q["x"], vp[:, 1] - q["y"]) < RR[q["kind"]]["radius"])).any())


def pthrow_x(r, j, s, last_own):
    p = r["plant"]
    al = r["alive"][s]
    ct = r["team"] == "CT"
    side_t = r["team"][j] == "T"
    en = r["team"] != r["team"][j]
    age = r["view_age"][s, j]; vp = r["view_pos"][s, j]
    near = int((en & al & np.isfinite(age) & (age <= 3) & (np.hypot(vp[:, 0] - p["x"], vp[:, 1] - p["y"]) < NEAR_BOMB)).sum())
    t = float(r["t"][s])
    if side_t:   # a CT in at the bomb, as this T knows it (his view, <= 3 s); a CT knows his own team
        cts_in = bool((en & al & np.isfinite(age) & (age <= 3) & (np.hypot(vp[:, 0] - p["x"], vp[:, 1] - p["y"]) < AT_BOMB)).any())
    else:
        cts_in = bool((al & ct & (r["d2"][s] < AT_BOMB)).any())
    return [1.0, float(side_t), (t - p["t"]) / 10.0, float(r["left"][s]) / 10.0, float(r["d2"][s, j]) / 1000.0,
            float(r["d2"][s, j] < AT_BOMB), float(cts_in), float(near), float((al & ct).sum()), float((al & ~ct).sum()),
            float(t - last_own <= 3.0)]


def pthrow_block(R, ctplans):
    RR = ctplans["throws"]["radius"]; info_age = ctplans["throws"]["info_age_s"]
    data = {k: ([], [], [], []) for k in THROW_KINDS}
    lib = {k: {"T": {"A": [], "B": []}, "CT": {"A": [], "B": []}} for k in THROW_KINDS}
    counts = Counter()
    for r in R:
        p, t0 = r["plant"], float(r["t"][0])
        rel = defaultdict(list)
        for q in r["throws"]:
            if q["t_rel"] is None or q["t_rel"] < p["t"]:
                continue
            s = min(max(int(round((q["t_rel"] - t0) * HZ)), 0), r["S"] - 1)
            if s >= r["end"]:
                continue
            q2 = dict(q, react=_reactive(r, q, s, RR, info_age))
            rel[(s, q["j"])].append(q2)
            counts[(r["split"], q["side"], q["kind"], q2["react"])] += 1
            if r["split"] == "train" and not q2["react"] and q.get("rx") is not None:
                lib[q["kind"]][q["side"]][p["site"]].append([round(q["rx"]), round(q["ry"]), round(q["rz"]), round(q["x"]), round(q["y"]), round(q["z"])])
        last = defaultdict(lambda: -99.0)
        for s in range(r["ps"], r["end"]):
            t = float(r["t"][s])
            for j in range(10):
                if not r["alive"][s, j]:
                    continue
                x = None
                for k in THROW_KINDS:
                    if r["nades"][s, j, NADE_I[k]] <= 0:
                        continue
                    x = x or pthrow_x(r, j, s, last[j])
                    yy = float(any(q["kind"] == k and not q["react"] for q in rel.get((s, j), [])))
                    data[k][0].append(x); data[k][1].append(yy); data[k][2].append(r["split"]); data[k][3].append(r["match"])
            for (ss, j), qs in rel.items():
                if ss == s:
                    last[j] = t
    out = dict(features=PTHROW_FEATURES, step_s=1.0 / HZ, kinds={}, library=lib)
    sets = {"constant": [0], "reduced": PTHROW_REDUCED, "full": list(range(len(PTHROW_FEATURES)))}
    for k in THROW_KINDS:
        X, y, spl, mid = (np.array(v) for v in data[k])
        # the inputs: the set with the best train leave-one-match-out log-likelihood (11-76 train events per kind;
        # val + test hold 0-14)
        tr = spl == "train"
        lomo = {}
        for nm, cols in sets.items():
            ll = 0.0
            for m in sorted(set(mid[tr])):
                a, b = tr & (mid != m), tr & (mid == m)
                ll += loglik(X[b][:, cols], y[b], logit_fit(X[a][:, cols], y[a], l2=1e-2)) * b.sum()
            lomo[nm] = ll / tr.sum()
        best = max(lomo, key=lomo.get)
        cols = sets[best]
        w, rep = hazard_report(X[:, cols], y, spl)
        wf = np.zeros(len(PTHROW_FEATURES)); wf[cols] = w
        out["kinds"][k] = dict(weights=[r3(v) for v in wf], inputs=[PTHROW_FEATURES[c] for c in cols], selected=best,
                               train_lomo={nm: round(v, 6) for nm, v in lomo.items()}, fit=rep)
    nr = Counter(r["split"] for r in R)
    out["per_planted_round_train"] = {f"{sd} {k} {'reactive' if re else 'other'}": r3(counts[("train", sd, k, re)] / nr["train"])
                                      for sd in ("T", "CT") for k in THROW_KINDS for re in (False, True) if counts[("train", sd, k, re)]}
    out["note"] = ("population: a player alive after the plant holding a grenade of the kind, per 0.25 s; event: he releases a "
                   "throw of that kind that is not reactive (ctplans.json throws: reactive = lands within the kind's radius of an "
                   "enemy he located), which the reactive hazard of throws.js covers; landing: the pro throw of the same side, kind "
                   "and site whose release point is nearest (library [rx, ry, rz, x, y, z], train)")
    return out


PTHROW_REDUCED = [0, 1, 2, 4]      # bias, side, time since the plant, own distance (a candidate input set)


# ============================================================================ T saves before the plant: where they go
def _tsave_match(args):
    from . import build_retake as BR
    mid, split = args
    d = E.load(mid, split)
    out = []
    for r in d["rounds"]:
        S, t = r["S"], r["t"]
        ps = int(round(r["plant"]["t"] * HZ)) if r["plant"] else S
        ct, tt = r["team"] == "CT", r["team"] == "T"
        dsite = np.minimum(np.hypot(r["pos"][..., 0] - BR.SITES["A"][0], r["pos"][..., 1] - BR.SITES["A"][1]),
                           np.hypot(r["pos"][..., 0] - BR.SITES["B"][0], r["pos"][..., 1] - BR.SITES["B"][1]))
        last = None
        s0 = int((115.0 - BR.T_WINDOW_S) * HZ)
        for s in range(s0, min(S, ps + 1)):
            al = r["alive"][s]
            sig = (int((al & ct).sum()), int((al & tt).sum()))
            if sig == last:
                continue
            last = sig
            if 0 in sig or 115.0 - t[s] < 1.0:
                break
            ts = np.flatnonzero(tt & al)
            dl = np.where(r["alive"][s:ps + 1][:, ts], dsite[s:ps + 1][:, ts], np.inf)
            went = (r["plant"] is not None and ps >= s) or bool((dl <= BR.APPROACH_U).any() or (dl <= dsite[s, ts] - BR.CLOSE_U).any())
            if went:
                continue
            for j in ts:
                a = np.flatnonzero(r["alive"][s:, j])
                e = r["pos"][s + a[-1], j]
                p0 = r["pos"][s, j]
                out.append(dict(split=split, match=mid, p0=[round(float(v)) for v in p0], end=[round(float(v)) for v in e],
                                dsite0=float(dsite[s, j]), dsite1=float(dsite[s + a[-1], j])))
            break
    return out


def tsave_block(jobs=2):
    """Where pro T savers go: the rounds whose T team is labelled SAVE at a decision point of retake.json t_model (no plant
    follows and no T comes within 800 u of a bombsite centre or 600 u closer to one); per T alive at the first such point,
    his position there and his last position alive in the round (the copy keys on the first). The sim's former spot was
    T spawn (-760, -700) +- 300 / 100 u."""
    ms = SC.matches()
    rows = []
    with ProcessPoolExecutor(jobs) as ex:
        for q in ex.map(_tsave_match, list(zip(ms.match_id, ms.split))):
            rows += q
    tr = [q for q in rows if q["split"] == "train"]
    ev = [q for q in rows if q["split"] != "train"]
    lib = [q["p0"] + q["end"] for q in tr]
    # k by the train leave-one-match-out energy score; held out against the former spot (T spawn (-760, -700) +- 300 /
    # 100 u: its energy score over a grid of that box)
    trr = [("all", q["p0"], q["end"]) for q in tr]
    K, lomo = knn_choose(trr, [q["match"] for q in tr])
    evr = [("all", q["p0"], q["end"]) for q in ev]
    box = [(-760 + dx, -700 + dy) for dx in np.linspace(-300, 300, 7) for dy in np.linspace(-100, 100, 3)]
    old = float(np.mean([energy(box, q["end"]) for q in ev])) if ev else math.nan
    return dict(library=lib, k=K, train_lomo={str(k): r3(v) for k, v in lomo.items()}, n_train=len(tr), n_val_test=len(ev),
                energy_val_test=dict(copy=r3(knn_score(trr, evr, K)), copy_k1=r3(knn_score(trr, evr, 1)), old_spawn_spot=r3(old)),
                site_dist_end_p50=dict(train=r3(np.median([q["dsite1"] for q in tr])) if tr else None))


# ============================================================================ copies of a pro's end position (savers): k by the energy score
def energy(P, y):
    """Energy score of a sampled position (uniform over the points P) for the actual position y: E|X - y| - E|X - X'| / 2
    (a proper score for a distribution; lower is better)."""
    P = np.asarray(P, float)
    return float(np.hypot(P[:, 0] - y[0], P[:, 1] - y[1]).mean() - 0.5 * np.hypot(P[:, None, 0] - P[None, :, 0], P[:, None, 1] - P[None, :, 1]).mean())


def knn_score(lib, rows, K):
    """Mean energy score of copying the end of one of the K library entries nearest by the key position (x, y, z; height
    x 2), drawn uniformly. lib / rows: (group, key[3], end[3])."""
    out = []
    for g, key, end in rows:
        L = [q for q in lib if q[0] == g]
        if not L:
            continue
        d = np.array([math.hypot(q[1][0] - key[0], q[1][1] - key[1]) + 2 * abs(q[1][2] - key[2]) for q in L])
        o = np.argsort(d, kind="stable")[:K]
        out.append(energy([L[i][2][:2] for i in o], end))
    return float(np.mean(out)) if out else math.nan


def knn_choose(rows_tr, matches_tr):
    """k chosen by the train leave-one-match-out energy score."""
    lomo = {}
    for K in K_CHOICES:
        sc, n = 0.0, 0
        for m in sorted(set(matches_tr)):
            a = [q for q, mm in zip(rows_tr, matches_tr) if mm != m]
            b = [q for q, mm in zip(rows_tr, matches_tr) if mm == m]
            v = knn_score(a, b, K)
            if b and math.isfinite(v):
                sc += v * len(b); n += len(b)
        lomo[K] = sc / max(n, 1)
    return min(lomo, key=lomo.get), lomo


# ============================================================================ CT savers after the plant (where they go)
OLD_CT_ANCHORS = [(-473, 2061), (-1131, 2291), (258, 2408), (786, 2238), (-354, 1330), (1365, 1545)]


def ct_save_block(R, ctplans):
    """Where pro CT savers go after the plant: CTs alive at the end of a round lost to the explosion or the clock who never
    came within 1,200 u of the bomb after the plant (ctplans.json's saver definition). The copy keys on his position when
    his team's choice turned to SAVE (build_retake.py label at the latest decision point; else at the plant), the moment
    the sim's CT starts saving, and draws one of the k nearest train savers' end positions (k by the train
    leave-one-match-out energy score). Compared on val + test with ctplans.json's copy (keyed on the position at the
    plant, k = 1) and the former anchor rule."""
    rows = []
    for r in R:
        if r["winner"] != "T":
            continue
        p, ps = r["plant"], r["ps"]
        sd = next((s for s in range(ps, r["end"]) if r["lab"][s] == 1), None)
        se = min(r["end"], r["S"] - 1)   # the round's end (the explosion or the clock), not the official end ~7 s later
        for j in np.flatnonzero(r["team"] == "CT"):
            if not r["alive"][ps, j] or not r["alive"][se, j]:
                continue
            d = r["d2"][ps:se + 1, j]; al = r["alive"][ps:se + 1, j]
            if len(d) == 0 or d[al].min() <= 1200:
                continue
            k1 = r["pos"][sd if sd is not None and r["alive"][sd, j] else ps, j]
            rows.append(dict(split=r["split"], match=r["match"], site=p["site"], k0=r["pos"][ps, j], k1=k1, end=r["pos"][se, j],
                             bomb=(p["x"], p["y"])))
    tr = [q for q in rows if q["split"] == "train"]
    ev = [q for q in rows if q["split"] != "train"]
    lib_rows = [(q["site"], q["k1"], q["end"]) for q in tr]
    K, lomo = knn_choose(lib_rows, [q["match"] for q in tr])
    ev_rows = [(q["site"], q["k1"], q["end"]) for q in ev]
    plant_lib = [(q["site"], q["k0"], q["end"]) for q in tr]
    old = []
    for q in ev:
        bx, by = q["bomb"]
        best = max(OLD_CT_ANCHORS, key=lambda a: min(math.hypot(a[0] - bx, a[1] - by), 2600) - 0.4 * math.hypot(a[0] - q["k0"][0], a[1] - q["k0"][1])
                   - (2000 if math.hypot(a[0] - bx, a[1] - by) < 1800 else 0))
        old.append(math.hypot(best[0] - q["end"][0], best[1] - q["end"][1]))
    lib = {"A": [], "B": []}
    for q in tr:
        lib[q["site"]].append([round(float(v)) for v in q["k1"]] + [round(float(v)) for v in q["end"]])
    return dict(k=K, train_lomo={str(k): r3(v) for k, v in lomo.items()}, library=lib, n_train=len(tr), n_val_test=len(ev),
                energy_val_test=dict(copy=r3(knn_score(lib_rows, ev_rows, K)), ctplans_copy_plant_key=r3(knn_score(plant_lib, [(q["site"], q["k0"], q["end"]) for q in ev], 1)),
                                     old_rule=r3(np.mean(old)) if old else None))


def saver_fire_check(R):
    """Do pro CT savers shoot at the Ts they see? Per 4 Hz sample of a CT alive after the plant with his own sighting of a
    T (seen at that sample): did he fire (weapon_fire) within 0.5 s, by his team's label at the sample (build_retake.py:
    SAVE / RETAKE) and whether he is more than 1,200 u from the bomb. The check behind the CT savers' trigger in the sim
    (they shoot as everybody does; only T savers hold fire unless shot)."""
    from cs2bot.data import load as L
    by_m = defaultdict(list)
    for r in R:
        by_m[r["match"]].append(r)
    cnt = defaultdict(lambda: [0, 0])
    for mid, rr in by_m.items():
        ev = L.load_events(mid)
        st = dict(zip(L.rounds(mid).round_idx, L.rounds(mid).start_tick))
        wf = ev[ev.event == "weapon_fire"]
        for r in rr:
            s0 = st[r["round_idx"]]
            sub = wf[wf.round_idx == r["round_idx"]]
            pidx = {int(q): i for i, q in enumerate(r["pids"])}
            fires = defaultdict(list)
            for tk, pid in zip(sub.tick.to_numpy(), sub.player_id.to_numpy()):
                j = pidx.get(int(pid))
                if j is not None:
                    fires[j].append((int(tk) - s0) / 64.0)
            fires = {j: np.sort(np.array(x)) for j, x in fires.items()}
            ct = r["team"] == "CT"
            spl = "train" if r["split"] == "train" else "val+test"
            for s in range(r["ps"], r["end"]):
                if r["lab"][s] not in (0, 1):
                    continue
                for j in np.flatnonzero(ct & r["alive"][s]):
                    if not ((r["view_age"][s, j] <= 0.01) & r["view_seen"][s, j] & ~ct).any():
                        continue
                    key = f"{spl} {'save' if r['lab'][s] == 1 else 'retake'} {'far' if r['d2'][s, j] > 1200 else 'near'}"
                    f = fires.get(j, np.array([]))
                    t = r["t"][s]
                    cnt[key][0] += 1
                    cnt[key][1] += bool(((f >= t) & (f < t + 0.5)).any())
    return {k: dict(sightings=n, fired_0_5s=r3(f / max(n, 1))) for k, (n, f) in sorted(cnt.items())}


# ============================================================================ pro reference numbers (what the sim is compared with)
def pro_block(R, borders):
    def full_class(r):   # both teams' equipment value class 'full' (the CT plan library's buy classes)
        return r["value"]["T"] >= borders[1] and r["value"]["CT"] >= borders[1]
    fbf = {}

    def full(r):         # the full-buy group of every stats builder (common.full_buy_flags), the scorecard's reference
        if r["match"] not in fbf:
            fbf[r["match"]] = SC.full_buy_flags(r["match"])
        return bool(fbf[r["match"]].get(int(r["round_idx"]), False))
    out = {}
    for name, sel in (("all", lambda r: True), ("full_buy", full), ("full_class", full_class)):
        rr = [r for r in R if sel(r)]
        rs, start_in, never = [], 0, 0
        post = {"T": 0, "CT": 0}; at = {"T": [], "CT": []}
        dist_exp, left_def, att, taps, defused = [], [], 0, 0, 0
        th = Counter()
        for r in rr:
            for q in r["throws"]:
                if q["t_rel"] is not None and r["plant"]["t"] <= q["t_rel"] <= r["over_t"]:
                    th[f"{q['side']} {q['kind']}"] += 1
            ps, ct = r["ps"], r["team"] == "CT"
            al = r["alive"][ps]
            at["T"].append(int((al & ~ct).sum())); at["CT"].append(int((al & ct).sum()))
            for d in r["deaths"]:
                if r["plant"]["t"] <= d[0] <= r["over_t"] + 0.1:   # not the kills after the round's end
                    post["CT" if ct[d[1]] else "T"] += 1
            if (al & ct).any():
                f = next((s for s in range(ps, r["end"]) if (r["alive"][s] & ct & (r["d2"][s] < AT_BOMB)).any()), None)
                if f is None:
                    never += 1
                elif f == ps:
                    start_in += 1
                else:
                    rs.append((f - ps) / HZ)
            if r["bomb_end"] and r["bomb_end"][0] == "exploded":
                se = min(r["end"], r["S"] - 1)
                dist_exp += [float(r["d2"][se, j]) for j in np.flatnonzero(~ct) if r["alive"][se, j]]
            for a in r["attempts"]:
                att += 1
                taps += attempt_kind(r, a) == "tap"
                if a["done"]:
                    defused += 1
                    left_def.append(float(r["left"][0] - (attempt_start(r, a) - r["t"][0])))
        n = max(1, len(rr))
        nct = max(1, sum(1 for x in at["CT"] if x))
        q = lambda x: [r3(v) for v in np.percentile(x, [10, 25, 50, 75, 90])] if len(x) else None
        out[name] = dict(rounds=len(rr), defused_share=r3(defused / n), attempts_per_round=r3(att / n), taps_per_round=r3(taps / n),
                         deaths_after_plant=dict(T=r3(post["T"] / n), CT=r3(post["CT"] / n)),
                         alive_at_plant=dict(T=r3(np.mean(at["T"])), CT=r3(np.mean(at["CT"]))),
                         retake_start=dict(ct_in_at_plant=r3(start_in / nct), never=r3(never / nct), started_later=r3(len(rs) / nct),
                                           s_after_plant=q(rs)),
                         left_at_defuse_start=q(left_def), t_dist_at_explosion=q(dist_exp),
                         samples=dict(retake_start_s=[r3(v) for v in sorted(rs)], left_at_defuse_start=[r3(v) for v in sorted(left_def)]),
                         throws_per_planted_round={k: r3(v / n) for k, v in sorted(th.items())})
        out[name]["by_alive"] = by_alive(rr)
    return out


def by_alive(rr):
    """The pro outcomes after the plant by the alive counts at it ("CTs-Ts": n, then shares / means per planted round with
    a CT alive), so that a simulated run can be compared with the pros reweighted to its own counts at the plant (what
    comes into the plant is the T execute's and the fights' before it, not this layer's): no CT ever within 600 u of the
    bomb, the team's save label (build_retake.py) at any decision point, defused, exploded with a CT alive, every CT dead
    first, deaths after the plant until the round's end."""
    cells = defaultdict(Counter)
    for r in rr:
        ps, ct = r["ps"], r["team"] == "CT"
        al = r["alive"][ps]
        nct, nt = int((al & ct).sum()), int((al & ~ct).sum())
        if not nct:
            continue
        c = cells[f"{nct}-{nt}"]
        c["n"] += 1
        c["never"] += next((s for s in range(ps, r["end"]) if (r["alive"][s] & ct & (r["d2"][s] < AT_BOMB)).any()), None) is None
        c["save"] += bool((r["lab"][ps:r["end"]] == 1).any())
        c["defused"] += any(a["done"] for a in r["attempts"])
        c["exploded"] += bool(r["bomb_end"] and r["bomb_end"][0] == "exploded" and r["bomb_first"])
        c["ct_killed"] += bool(not r["bomb_first"] and not (r["alive"][min(r["end"], r["S"] - 1)] & ct).any())
        for d in r["deaths"]:
            if r["plant"]["t"] <= d[0] <= r["over_t"] + 0.1:
                c["deaths_CT" if ct[d[1]] else "deaths_T"] += 1
    keys = ("never", "save", "defused", "exploded", "ct_killed", "deaths_T", "deaths_CT")
    return {k: dict(n=c["n"], **{q: r3(c[q] / c["n"]) for q in keys}) for k, c in sorted(cells.items())}


# ============================================================================ main
def build(R, N, ctplans, jobs=2):
    xs = explode_s()
    t0 = time.time()
    prep(R, N, xs)
    for r in R:
        r["segs"] = approach_segments(r)
    v, speed = speed_block(R)
    for r in R:
        r["lab"] = team_labels(r, v)
    X, y, spl, old, _ = approach_rows(R, v)
    wa, ra = hazard_report(X, y, spl, old)
    approach = dict(features=APPROACH_FEATURES, weights=[r3(a) for a in wa], step_s=1.0 / HZ, fit=ra, at_bomb=AT_BOMB,
                    note="population: a CT alive after the plant, holding an area (online hold) at least 600 u from the bomb, while "
                         "his team retakes (the save label of build_retake.py at the latest decision point is RETAKE); event: he "
                         "leaves the hold and reaches 600 u of the bomb (or dies on the way after the path distance fell by "
                         f"{DIED_CLOSER:.0f} u) before holding again")
    rows = []
    for r in R:
        for q in defuser_rows([r]):
            rows.append((r["match"],) + q)
    variants = {"kit": [0], "closest": [1], "path": [2], "kit+path": [0, 2], "kit+closest+path": [0, 1, 2]}
    cv = defuser_select(rows, variants)
    best = max(cv, key=cv.get)
    cols = variants[best]
    trr = [(s, X_[:, cols], c) for (m, s, X_, c) in rows if s == "train"]
    evr = [(s, X_[:, cols], c) for (m, s, X_, c) in rows if s != "train"]
    wd = clogit_fit(trr)
    full = defuser_block(R)
    defuser = dict(features=[DEFUSER_FEATURES[c] for c in cols], weights=[r3(a) for a in wd], selected_by="train leave-one-match-out log-likelihood",
                   train_lomo={k: r3(a) for k, a in cv.items()}, n_train=len(trr), n_val_test=len(evr),
                   loglik_val_test=dict(model=r3(clogit_ll(evr, wd)), uniform=full["loglik_val_test"]["uniform"],
                                        old_rule=full["loglik_val_test"]["old_rule"], all_features=full["loglik_val_test"]["model"]),
                   note=full["note"])
    defuse = defuse_block(R)
    T = t_block(R)
    K, tcheck = t_positions_check(R, T["library"])
    doc = dict(
        version=1, kind="postplant", source="cs2bot/stats/build_postplant.py", hz=HZ, explode_s=xs, at_bomb=AT_BOMB,
        hold=dict(window_s=HOLD_W / HZ, radius_u=HOLD_U), kit_s=KIT_S, nokit_s=NOKIT_S,
        speed=speed,
        approach=approach,
        staging_check=staging_check(R, ctplans),
        ct_save=dict(ct_save_block(R, ctplans), fire_check=saver_fire_check(R)),
        after_entry=after_entry_library(R),
        defuser=defuser,
        defuse=defuse,
        t_post=dict(k=K, library=T["library"], check=tcheck,
                    note="each T copies the track (holds with view and times after the plant, until his last departure) of one of "
                         "the k pro Ts of the same site whose position at the plant was nearest (drawn uniformly; k chosen on val)"),
        t_leave=T["leave"],
        escapes=dict(library=T["escapes"], note="the spot a departing T goes to: the end of the departure of the pro whose position "
                                                "at his departure was nearest ([x0, y0, z0, x, y, z], train)"),
        throws=pthrow_block(R, ctplans),
        t_save=tsave_block(jobs),
        pro=pro_block(R, ctplans["classes"]["borders"]),
        matches=dict(train=int(sum(1 for r in R if r["split"] == "train")), val=int(sum(1 for r in R if r["split"] == "val")),
                     test=int(sum(1 for r in R if r["split"] == "test"))),
        seconds=round(time.time() - t0, 1),
    )
    doc.update(ATTRIBUTION)
    return doc


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--jobs", type=int, default=2)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--out", default=str(OUT))
    a = ap.parse_args(argv)
    R = load_all(a.jobs, not a.no_cache)
    ctplans = json.loads((SC.OUT_DIR / "ctplans.json").read_text())
    doc = build(R, E.nav(), ctplans, a.jobs)
    with open(a.out, "w") as f:
        json.dump(doc, f, separators=(",", ":"))
    print(json.dumps({k: doc[k] for k in ("speed", "staging_check", "defuser", "pro")}, indent=1))
    print("approach", doc["approach"]["fit"]["by_split"]["val+test"], "defuse", doc["defuse"]["fit"]["by_split"]["val+test"],
          "t_leave", doc["t_leave"]["fit"]["by_split"]["val+test"], "t_post k", doc["t_post"]["k"], doc["seconds"], "s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
