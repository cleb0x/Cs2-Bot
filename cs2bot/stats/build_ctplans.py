"""The CT plan layer and the grenade-throw choices measured from pro rounds -> web/data/stats/ctplans.json.

    python -m cs2bot.stats.build_ctplans [--jobs 2] [--no-cache] [--limit N]

Data: the 40 annotated matches of cs2bot.data.load.list_matches() (never the extras); valid rounds of
cs2bot.brain.rounddata; fits on the 30 train matches, quality reported on val and test (5 + 5 matches).
Per-round extraction (4 Hz, per-player knowledge with the callout delay): cs2bot/stats/ctplans_extract.py.
Blocks (docs/SIM.md "CT plan layer (measured)"):

  sites      the site centres (mean pro plant position, train), the origin of the path-distance fields
  setups     a library of pro CT rounds (train): per CT his stations (held areas) from the round start until his
             first own contact, rotation, the plant or his death, with their place, position, view and times;
             conditioned on what CTs know at the freeze end (buy class, AWP); the zone mix is checked on val/test
  leave      the hazard of leaving a pre-contact station (per 0.25 s) as a function of the station's place, the time
             held, the round time and what he knows (enemies located near, enemy utility perceived, teammate deaths)
  rotation   'starts moving toward the other site': hazard per CT and target site on what he has been told
  postplant  retake staging positions and save destinations after the plant
  throws     reactive throws (at a located enemy) as a hazard; lineup (pre-planned) throws per round
  win        round-win logistic for the display (alive, HP, bomb, time, kits); survive = death within 5 s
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
from .build_movement import logit_fit, loglik

OUT = SC.OUT_DIR / "ctplans.json"


def r3(v):
    return None if v is None or (isinstance(v, float) and not math.isfinite(v)) else round(float(v), 3)


def _load(args):
    mid, split, use_cache = args
    return E.load(mid, split, use_cache)


def load_all(limit=None, jobs=2, use_cache=True):
    ms = SC.matches(limit=limit)
    todo = [(m.match_id, m.split, use_cache) for m in ms.itertuples()]
    out = []
    if jobs > 1:
        with ProcessPoolExecutor(jobs) as ex:
            for d in ex.map(_load, todo):
                out.append(d)
    else:
        out = [_load(t) for t in todo]
    return out



# ============================================================================ shared per-round derived arrays
HOLD_U = 150.0             # holding an area: every position within +-2 s within this of the current one (movement.json rule)
VIA_U = 300.0              # the pro's path to a station is kept as the positions at least this far apart (a spacing, not tuned)
HOLD_W = 2 * E.HZ          # +-2 s
R_AT = 1000.0              # 'at a site': path distance to its centre below this (u); event definition of a rotation
ROT_WIN = 25.0             # s: a rotation reaches the target site (or dies on the way) within this after leaving the station
ROT_DROP = 1000.0          # u: ... dying on the way counts when the path distance fell by at least this, never rising > 300 u
NEAR_U = 2000.0            # an enemy / death / grenade is 'on site S' when it is nearer S than the other site and < this from S
SIDES2 = ("A", "B")
PISTOL_ROUNDS = (0, 12)


def site_centres(R):
    pl = {"A": [], "B": []}
    for r in R:
        if r["plant"] and r["split"] == "train":
            pl[r["plant"]["site"]].append([r["plant"]["x"], r["plant"]["y"], r["plant"]["z"]])
    return {k: np.mean(v, 0) for k, v in pl.items()}, {k: len(v) for k, v in pl.items()}


def prep(R, N, F):
    """Per round: path distances to both sites per sample and player (dA, dB), hold-local flags, plant sample."""
    for r in R:
        ar = np.clip(r["area"].astype(np.int64), 0, None)
        r["dA"] = np.where(r["area"] >= 0, F["A"][ar], np.nan).astype(np.float32)
        r["dB"] = np.where(r["area"] >= 0, F["B"][ar], np.nan).astype(np.float32)
        r["plant_s"] = int(r["plant"]["t"] * E.HZ) if r["plant"] else r["S"] + 10
        r["hold"] = hold_local(r["pos"], r["alive"])


def hold_local(pos, alive):
    S = len(pos)
    mx = np.zeros((S, 10), np.float32)
    for lag in range(-HOLD_W, HOLD_W + 1):
        if lag == 0:
            continue
        sh = np.full_like(pos, np.nan)
        sa = np.zeros_like(alive)
        if lag > 0:
            sh[:-lag] = pos[lag:]; sa[:-lag] = alive[lag:]
        else:
            sh[-lag:] = pos[:lag]; sa[-lag:] = alive[:lag]
        d = np.hypot(sh[..., 0] - pos[..., 0], sh[..., 1] - pos[..., 1])
        d = np.where(np.isfinite(d), d, 0.0)
        mx = np.maximum(mx, np.where(sa | ~np.isfinite(sh[..., 0]), d, 1e9))
    return (mx < HOLD_U) & alive


def stations(r, j):
    """Held areas of player j: [s_arr, s_leave) sample ranges with centre, view and place (movement.json hold rule)."""
    hl = r["hold"][:, j]
    pos, alive = r["pos"][:, j], r["alive"][:, j]
    st, en = SC.find_runs(hl)
    out = []
    for a, b in zip(st, en):
        if b - a < E.HZ:          # held for at least 1 s
            continue
        c = np.median(pos[a:b], 0)
        s0 = a
        while s0 > 0 and alive[s0 - 1] and np.hypot(*(pos[s0 - 1, :2] - c[:2])) < HOLD_U:
            s0 -= 1
        s1 = b
        while s1 < len(pos) and alive[s1] and np.hypot(*(pos[s1, :2] - c[:2])) < HOLD_U:
            s1 += 1
        if out and (s0 <= out[-1]["s1"] or np.hypot(*(out[-1]["c"][:2] - c[:2])) < HOLD_U):
            q = out[-1]
            if np.hypot(*(q["c"][:2] - c[:2])) < HOLD_U:
                q["s1"] = max(q["s1"], s1)
                continue
            s0 = max(s0, q["s1"])
        yw = np.deg2rad(r["yaw"][a:b, j])
        out.append(dict(s0=int(s0), s1=int(s1), c=c, yaw=float(np.rad2deg(np.arctan2(np.sin(yw).mean(), np.cos(yw).mean()))),
                        run=(int(a), int(b))))
    return out


def own_contact(r, j):
    """First sample at which player j sees an enemy himself (information of age 0 from a sighting) or is hurt."""
    en = r["team"] != r["team"][j]
    seen = ((r["view_age"][:, j, :] <= 0.01) & r["view_seen"][:, j, :] & en[None, :]).any(1)
    hp = r["hp"][:, j].astype(float)
    hurt = np.concatenate([[False], hp[1:] < hp[:-1]]) & r["alive"][:, j]
    f = np.flatnonzero(seen | hurt)
    return int(f[0]) if len(f) else r["S"]


def death_sample(r, j):
    d = np.flatnonzero(~r["alive"][:, j])
    return int(d[0]) if len(d) else r["S"]


def rotation_of(r, j, stn, k):
    """Is leaving station k of player j a rotation? -> (target site, start sample) or None."""
    q = stn[k]
    s = q["s1"]
    if s >= r["S"] or s >= r["plant_s"] or not r["alive"][s - 1, j]:
        return None
    dA, dB = r["dA"][s - 1, j], r["dB"][s - 1, j]
    if not (np.isfinite(dA) and np.isfinite(dB)):
        return None
    tgt = "A" if dA > dB else "B"
    d = r["dA"][:, j] if tgt == "A" else r["dB"][:, j]
    d0 = float(d[s - 1])
    end = min(r["S"], s + int(ROT_WIN * E.HZ))
    run_min = d0
    for u in range(s, end):
        if not r["alive"][u, j]:
            return (tgt, s - 1) if d0 - run_min >= ROT_DROP else None
        if not np.isfinite(d[u]):
            continue
        if d[u] < R_AT:
            return (tgt, s - 1)
        if d[u] > run_min + 300:
            return None
        run_min = min(run_min, float(d[u]))
    return None


def tracks(r):
    """Per CT: stations, own first contact, death, the rotation leaving each station, the pre-contact track
    (stations arrived at before his first own contact, plus the one he went to after it)."""
    out = {}
    for j in np.flatnonzero(r["team"] == "CT"):
        stn = stations(r, j)
        oc = own_contact(r, j)
        ds = death_sample(r, j)
        rots = [rotation_of(r, j, stn, k) for k in range(len(stn))]
        first_rot = next((k for k, x in enumerate(rots) if x is not None), None)
        trk = []
        for k, q in enumerate(stn):
            if q["s0"] >= r["plant_s"]:
                break
            if first_rot is not None and k > first_rot:
                break
            trk.append(k)
            if q["s0"] >= oc:      # the first station after his own contact closes the track
                break
            if first_rot is not None and k == first_rot:
                break
        out[int(j)] = dict(stn=stn, oc=oc, ds=ds, rots=rots, first_rot=first_rot, track=trk)
    return out



# ============================================================================ knowledge features (per viewer and sample)
def info_geometry(r, N, F):
    """Per viewer j, enemy e, sample s: the path distances to A and B of where e was at the newest information in j's
    view (nan without information or when e is known dead), and the age; deaths and perceived grenades with distances."""
    S = r["S"]
    age = r["view_age"]
    t = r["t"]
    si = np.clip(np.round((t[:, None, None] - np.where(np.isfinite(age), age, 0)) * E.HZ).astype(int), 0, S - 1)
    e_idx = np.arange(10)[None, None, :]
    ok = np.isfinite(age) & r["alive"][:, None, :]
    r["eA"] = np.where(ok, r["dA"][si, e_idx], np.nan).astype(np.float32)
    r["eB"] = np.where(ok, r["dB"][si, e_idx], np.nan).astype(np.float32)
    r["eplace"] = np.where(ok, r["place"][si, e_idx], -1)
    dl = []
    for (td, v, k, x, y, z) in r["deaths"]:
        a = N.find(x, y, z)
        dl.append(dict(t=td, v=v, side=r["team"][v], dA=F["A"][a], dB=F["B"][a], place=N.place[a]))
    r["dl"] = dl
    gl = []
    for q in r["nades_perceived"]:
        a = N.find(q["x"], q["y"], q["z"] - (150 if q["kind"] == "flash" else 0))
        gl.append(dict(t=q["t"], by=q["by"], kind=q["kind"], dA=F["A"][a], dB=F["B"][a], place=N.place[a], x=q["x"], y=q["y"]))
    r["gl"] = gl


def on_side(dS, dO):
    return (dS < dO) & (dS < NEAR_U)


ROT_FEATURES = ["bias", "enemies_S_0_3s", "enemies_S_3_10s", "enemies_O_0_3s", "enemies_O_3_10s", "enemies_mid_0_3s",
                "mates_dead_S_5s", "mates_dead_O_5s", "enemy_nades_S_5s", "enemy_nades_O_5s", "bomb_seen_S_10s",
                "cts_alive", "ts_alive", "mates_at_S", "mates_at_O", "t_30s", "t_after_30_30s", "own_dS_km", "own_dO_km"]


def rot_features(r, j, s, tgt):
    """Rotation hazard features of CT j at sample s toward site tgt (what he knows, docs/SIM.md)."""
    t = float(r["t"][s])
    oth = "B" if tgt == "A" else "A"
    en = r["team"] != r["team"][j]
    age = r["view_age"][s, j]
    eS, eO = (r["eA"], r["eB"]) if tgt == "A" else (r["eB"], r["eA"])
    dS_e, dO_e = eS[s, j], eO[s, j]
    known = en & np.isfinite(dS_e)
    sideS = known & on_side(dS_e, dO_e)
    sideO = known & on_side(dO_e, dS_e)
    mid = known & ~sideS & ~sideO
    f = [1.0,
         float((sideS & (age <= 3)).sum()), float((sideS & (age > 3) & (age <= 10)).sum()),
         float((sideO & (age <= 3)).sum()), float((sideO & (age > 3) & (age <= 10)).sum()),
         float((mid & (age <= 3)).sum())]
    side = r["team"][j]
    dS_k, dO_k = ("dA", "dB") if tgt == "A" else ("dB", "dA")
    f += [float(sum(1 for d in r["dl"] if d["side"] == side and 0 <= t - d["t"] <= 5 and on_side(d[dS_k], d[dO_k]))),
          float(sum(1 for d in r["dl"] if d["side"] == side and 0 <= t - d["t"] <= 5 and on_side(d[dO_k], d[dS_k])))]
    f += [float(min(3, sum(1 for g in r["gl"] if g["by"] == side and 0 <= t - g["t"] <= 5 and on_side(g[dS_k], g[dO_k])))),
          float(min(3, sum(1 for g in r["gl"] if g["by"] == side and 0 <= t - g["t"] <= 5 and on_side(g[dO_k], g[dS_k]))))]
    c = int(r["carrier"][s])
    f += [float(c >= 0 and en[c] and age[c] <= 10 and r["view_seen"][s, j, c] and bool(sideS[c]))]
    al = r["alive"][s]
    f += [float((al & ~en).sum()), float((al & en).sum())]
    dS = r[dS_k][s]; dO = r[dO_k][s]
    mates = al & ~en
    mates[j] = False
    f += [float((mates & (dS < R_AT)).sum()), float((mates & (dO < R_AT)).sum())]
    f += [t / 30.0, max(0.0, t - 30.0) / 30.0, float(dS[j]) / 1000.0, float(dO[j]) / 1000.0]
    return f


# the old score rule (rulebrain.js before this pass) as a predictor: its site score from the same knowledge
OLD_APPROACH = {"A": {"LongA", "ARamp", "Pit", "Side", "ShortStairs", "Catwalk", "ExtendedA", "BombsiteA", "UnderA"},
                "B": {"UpperTunnel", "BombsiteB", "BDoors", "Hole", "TunnelStairs"}}


def old_score(r, j, s, tgt, N, sites):
    t = float(r["t"][s])
    en = r["team"] != r["team"][j]
    age = r["view_age"][s, j]
    sc = 0.0
    for e in np.flatnonzero(en):
        if not np.isfinite(age[e]) or age[e] > 4 or not r["alive"][s, e]:
            continue
        p = r["eplace"][s, j, e]
        if p >= 0 and N.places[p] in OLD_APPROACH[tgt]:
            sc += 1.0 if r["view_seen"][s, j, e] else 0.7
    side = r["team"][j]
    sc += 0.8 * sum(1 for d in r["dl"] if d["side"] == side and 0 <= t - d["t"] < 4 and d["place"] in OLD_APPROACH[tgt])
    c = sites[tgt]
    sc += 0.6 * sum(1 for g in r["gl"] if g["by"] == side and 0 <= t - g["t"] <= 5 and
                    (np.hypot(g["x"] - c[0], g["y"] - c[1]) < 1300 or g["place"] in OLD_APPROACH[tgt]))
    return sc



def own_events(r):
    """Per sample and player: time of his last own sighting of an enemy and of his last damage taken (-inf if none)."""
    S = r["S"]
    t = r["t"]
    en = r["team"][None, :] != r["team"][:, None]                                  # [viewer, enemy]
    own_seen = ((r["view_age"] <= 0.01) & r["view_seen"] & en[None]).any(2)          # [S,10]
    hp = r["hp"].astype(float)
    hurt = np.zeros_like(own_seen)
    hurt[1:] = (hp[1:] < hp[:-1]) & r["alive"][1:]
    ar = np.where(own_seen, np.arange(S)[:, None], -1)
    ls = np.maximum.accumulate(ar, 0)
    ah = np.maximum.accumulate(np.where(hurt, np.arange(S)[:, None], -1), 0)
    r["t_own_seen"] = np.where(ls >= 0, t[np.clip(ls, 0, None)], -np.inf)
    r["t_hurt"] = np.where(ah >= 0, t[np.clip(ah, 0, None)], -np.inf)


LEAVE_NUM = ["bias", "log1p_held_s", "t_30s", "t_after_30_30s", "own_sight_2s", "hurt_3s", "enemies_near_0_3s",
             "enemy_nades_near_3s", "mate_dead_near_5s"]
NEAR_ME = 1500.0


def leave_features(r, j, s, held_s, ex=None):
    t = float(r["t"][s])
    en = r["team"] != r["team"][j]
    age = r["view_age"][s, j]
    vp = r["view_pos"][s, j]
    me = r["pos"][s, j]
    known = en & np.isfinite(age) & r["alive"][s] & (age <= 3)
    dn = np.hypot(vp[:, 0] - me[0], vp[:, 1] - me[1])
    side = r["team"][j]
    f = [1.0, math.log1p(held_s), t / 30.0, max(0.0, t - 30.0) / 30.0,
         float(t - r["t_own_seen"][s, j] <= 2.0), float(t - r["t_hurt"][s, j] <= 3.0),
         float((known & (dn < NEAR_ME)).sum()),
         float(min(3, sum(1 for g in r["gl"] if g["by"] == side and 0 <= t - g["t"] <= 3 and math.hypot(g["x"] - me[0], g["y"] - me[1]) < 1000))),
         float(sum(1 for d in r["dl"] if d["side"] == side and d["v"] != j and 0 <= t - d["t"] <= 5
                   and math.hypot(r["pos"][max(0, int(d["t"] * E.HZ) - 1), d["v"], 0] - me[0], r["pos"][max(0, int(d["t"] * E.HZ) - 1), d["v"], 1] - me[1]) < 2000))]
    return f


def fit_report(Xtr, ytr, Xev, yev, l2=1e-2):
    w = logit_fit(Xtr, ytr, l2=l2)
    pc = ytr.mean()
    const = float(np.mean(yev * np.log(pc) + (1 - yev) * np.log(1 - pc)))
    return w, dict(model=round(loglik(Xev, yev, w), 5), constant=round(const, 5))


def calib(X, y, w, nb=10):
    p = 1 / (1 + np.exp(-X @ w))
    q = np.quantile(p, np.linspace(0, 1, nb + 1))
    out = []
    for i in range(nb):
        m = (p >= q[i]) & (p <= q[i + 1]) if i == nb - 1 else (p >= q[i]) & (p < q[i + 1])
        if m.sum():
            out.append([r3(p[m].mean()), r3(y[m].mean()), int(m.sum())])
    return out


# ============================================================================ rotations
def rotation_block(R, N, sites):
    X, y, spl, old = [], [], [], []
    dest = {"A": [], "B": []}
    after_contact = []          # (split, s from the team's first information on the target side to the rotation start)
    for r in R:
        sp = r["split"]
        for j, q in r["tracks"].items():
            for k, st in enumerate(q["stn"]):
                rot = q["rots"][k]
                end = min(st["s1"], r["plant_s"], r["S"])
                for s in range(st["s0"], end):
                    if not r["alive"][s, j]:
                        break
                    dA, dB = r["dA"][s, j], r["dB"][s, j]
                    if not (np.isfinite(dA) and np.isfinite(dB)):
                        continue
                    tgt = "A" if dA > dB else "B"
                    yy = 1.0 if (rot is not None and s == st["s1"] - 1 and rot[0] == tgt) else 0.0
                    X.append(rot_features(r, j, s, tgt)); y.append(yy); spl.append(sp)
                    sc = old_score(r, j, s, tgt, N, sites)
                    old.append([1.0, float(sc >= 1.6), float(sc >= 2.6), float(sc >= 3.5)])
                if rot is not None:
                    tgt = rot[0]
                    dk = "dA" if tgt == "A" else "dB"
                    # destination: the first station he holds inside the target site after the start
                    for q2 in q["stn"][k + 1:]:
                        if q2["s0"] - st["s1"] > ROT_WIN * E.HZ:
                            break
                        if r[dk][min(q2["s0"], r["S"] - 1), j] < R_AT:
                            if sp == "train":
                                dest[tgt].append([round(float(q2["c"][0])), round(float(q2["c"][1])), round(float(q2["c"][2])), round(q2["yaw"])])
                            break
    X, y, old = np.array(X), np.array(y), np.array(old)
    spl = np.array(spl)
    tr, ev = spl == "train", spl != "train"
    w, ll = fit_report(X[tr], y[tr], X[ev], y[ev])
    wo, llo = fit_report(old[tr], y[tr], old[ev], y[ev])
    ll["old_score_rule"] = llo["model"]
    by = {}
    for nm in ("val", "test"):
        m = spl == nm
        pc = y[tr].mean()
        by[nm] = dict(n=int(m.sum()), events=int(y[m].sum()), model=round(loglik(X[m], y[m], w), 5), old_score_rule=round(loglik(old[m], y[m], wo), 5),
                      constant=round(float(np.mean(y[m] * np.log(pc) + (1 - y[m]) * np.log(1 - pc))), 5))
    return dict(
        features=ROT_FEATURES, weights=[round(float(a), 4) for a in w], step_s=1.0 / E.HZ,
        definition=dict(r_at=R_AT, win_s=ROT_WIN, drop_u=ROT_DROP, near_u=NEAR_U, hold_u=HOLD_U,
                        note="population: CT alive before the plant, holding an area (station); target = the site farther away "
                             "(path distance over the nav area graph); event = he leaves the station and reaches the target "
                             "site (path distance < r_at) within win_s, or dies on the way after the distance fell by drop_u "
                             "without rising > 300 u"),
        fit=dict(n_train=int(tr.sum()), events_train=int(y[tr].sum()), n_val_test=int(ev.sum()), events_val_test=int(y[ev].sum()),
                 loglik_val_test=ll, by_split=by, calibration_val_test=calib(X[ev], y[ev], w),
                 old_rule_weights=[round(float(a), 4) for a in wo], old_rule_features=["bias", "score>=1.6", "score>=2.6", "score>=3.5"]),
        destinations={k: v for k, v in dest.items()},
    )



# ============================================================================ set-ups (library) and the leave hazard
ZONES = {"A_long": {"LongA", "ARamp", "Pit", "Side", "LongDoors", "OutsideLong"},
         "A_site": {"BombsiteA", "ExtendedA", "ShortStairs", "Catwalk", "UnderA"},
         "Mid": {"MidDoors", "Middle", "CTSpawn", "TopofMid"},
         "B": {"BombsiteB", "BDoors", "Hole", "UpperTunnel", "TunnelStairs", "LowerTunnel", "OutsideTunnel"}}
ZONE_NAMES = list(ZONES)
OLD_SETUPS = [(0.55, ["A_long", "B", "A_site", "Mid", "B"]), (0.15, ["A_long", "B", "A_site", "Mid", "Mid"]),
              (0.15, ["A_long", "B", "A_long", "Mid", "B"]), (0.15, ["A_long", "B", "A_site", "A_site", "B"])]
THROW_KINDS = ("smoke", "flash", "he", "molotov")
SETUP_T = 20.0             # the set-up signature (zone counts) is read at 20 s (reporting / validation only)


def zone_of(place):
    for z, ps in ZONES.items():
        if place in ps:
            return z
    return "other"


def buy_classes(R):
    """Team equipment value at the freeze end -> pistol / eco / force / full with the economy.json rule (borders =
    minima of a Silverman Gaussian KDE of the train team values without pistol rounds)."""
    from scipy.signal import argrelextrema
    from scipy.stats import gaussian_kde
    vals = np.array([r["value"][sd] for r in R if r["split"] == "train" and r["round_idx"] not in PISTOL_ROUNDS and r["round_idx"] < 24
                     for sd in ("T", "CT")], float)
    xs = np.arange(0, 35000, 50)
    dens = gaussian_kde(vals, bw_method="silverman")(xs)
    mins = xs[argrelextrema(dens, np.less)[0]].tolist()
    borders = [int(mins[0]), int(mins[-1])]
    for r in R:
        r["cls"] = {sd: ("pistol" if r["round_idx"] in PISTOL_ROUNDS else
                         "eco" if r["value"][sd] < borders[0] else "force" if r["value"][sd] < borders[1] else "full") for sd in ("T", "CT")}
        cts = np.flatnonzero(r["team"] == "CT")
        r["ct_awp"] = bool(r["awp"][min(8, r["S"] - 1), cts].any())
    return dict(borders=borders, n_team_rounds=int(len(vals)), kde_minima=mins,
                note="team equipment value at the freeze end (weapons.json prices of every item held, armor 650 / 1000, kit 400); "
                     "first round of each half = pistol; borders = minima of a Silverman KDE of the train values (the economy.json rule)")


def signature(r, tr):
    s = min(int(SETUP_T * E.HZ), r["S"] - 1)
    c = Counter()
    for j in tr:
        if not r["alive"][s, j]:
            continue
        p = r["place"][s, j]
        c[zone_of(E.nav().places[p] if p >= 0 else "")] += 1
    return tuple(c.get(z, 0) for z in ZONE_NAMES)


def via_points(r, j, a, b, dest):
    """The path of player j from sample a to sample b as positions at least VIA_U apart (not the start, not within
    VIA_U of the destination): flat [x, y, z, x, y, z, ...]."""
    if a >= min(b, r["S"]):
        return []
    out, last = [], r["pos"][a, j, :2]
    for s in range(a + 1, b):
        if not r["alive"][s, j]:
            break
        xy = r["pos"][s, j, :2]
        if np.hypot(*(xy - last)) >= VIA_U:
            last = xy
            if np.hypot(*(xy - dest[:2])) >= VIA_U:
                out += [round(float(v)) for v in r["pos"][s, j]]
    return out


def setups_block(R, N):
    lib = []
    sigs = defaultdict(list)
    for r in R:
        cts = [int(j) for j in np.flatnonzero(r["team"] == "CT")]
        players = []
        for j in cts:
            q = r["tracks"][j]
            sts, via = [], []
            prev = 0
            for k in q["track"]:
                st = q["stn"][k]
                via.append(via_points(r, j, prev, st["s0"], st["c"]))
                prev = st["s1"]
                a = N.find(*st["c"])
                s1 = st["s1"]
                ended = s1 >= min(r["plant_s"], r["S"]) or not r["alive"][min(s1, r["S"] - 1), j] or q["rots"][k] is not None
                sts.append([round(float(st["c"][0])), round(float(st["c"][1])), round(float(st["c"][2])), round(st["yaw"]),
                            N.place[a], round(st["s0"] / E.HZ, 2), round(s1 / E.HZ, 2), int(ended)])
            if not sts:
                # never held an area before the plant / his death: the point he was heading to when it ended
                s_end = max(0, min(q["oc"], q["ds"], r["plant_s"], r["S"]) - 1)
                c = r["pos"][s_end, j]
                a = N.find(*c)
                sts.append([round(float(c[0])), round(float(c[1])), round(float(c[2])), round(float(r["yaw"][s_end, j])), N.place[a],
                            round(s_end / E.HZ, 2), round(s_end / E.HZ, 2), 1])
                via.append(via_points(r, j, 0, s_end, c))
            players.append(dict(awp=bool(r["awp"][min(8, r["S"] - 1), j]), st=sts, v=via))
        # the CT team's planned throws of the round (not reactive, released before the plant), by pro index in p:
        # [pro, kind, release s, landing x, y, z, release x, y, z, lineup id or null]
        th = []
        for q in r["throws"]:
            if q["side"] != "CT" or q["reactive"] or q["t_rel"] is None or q["rx"] is None or q["t_rel"] * E.HZ >= r["plant_s"]:
                continue
            if q["j"] not in cts:
                continue
            th.append([cts.index(q["j"]), q["kind"], round(q["t_rel"], 2), round(q["x"]), round(q["y"]), round(q["z"]),
                       round(q["rx"]), round(q["ry"]), round(q["rz"]), q["lineup"]])
        sig = signature(r, cts)
        key = (r["cls"]["CT"], r["ct_awp"])
        nth = tuple(sum(1 for q in th if q[1] == k) for k in THROW_KINDS)
        sigs[r["split"]].append((sig, key, r["prev_winner"] == "CT", r["score"][1] - r["score"][0] if r["score"] else 0, nth))
        if r["split"] == "train":
            lib.append(dict(m=r["match"][:6], r=r["round_idx"], cls=r["cls"]["CT"], awp=int(r["ct_awp"]), sig=list(sig), p=players, th=th))
    # val / test: likelihood of the zone signature at 20 s under the train frequencies, the conditional train frequencies
    # (buy class x AWP, back-off to the pooled ones below 20 rounds) and the old hand-set CT_SETUPS table
    tr = sigs["train"]
    allsig = sorted({s for v in sigs.values() for s, *_ in v})
    def freq(rows):
        c = Counter(s for s, *_ in rows)
        n = len(rows)
        return {s: (c.get(s, 0) + 0.5) / (n + 0.5 * len(allsig)) for s in allsig}
    pooled = freq(tr)
    cond = {}
    for key in {k for _, k, *_ in tr}:
        rows = [x for x in tr if x[1] == key]
        cond[key] = freq(rows) if len(rows) >= 20 else pooled
    prevw = {b: freq([x for x in tr if x[2] == b]) for b in (True, False)}
    by_awp = {b: freq([x for x in tr if x[1][1] == b]) for b in (True, False)}
    by_pistol = {b: freq([x for x in tr if (x[1][0] == "pistol") == b]) for b in (True, False)}
    by_eco = {b: freq([x for x in tr if (x[1][0] in ("pistol", "eco")) == b]) for b in (True, False)}
    by_class = {c: freq([x for x in tr if x[1][0] == c]) for c in {x[1][0] for x in tr}}
    # the copied round is also the CT utility plan: Poisson log-likelihood of the held-out planned throw counts per kind
    # (smoke, flash, HE, molotov) under the train means, pooled or by the CT buy class
    def pmeans(rows):
        return np.maximum(np.mean([x[4] for x in rows], axis=0), 1e-3)
    pm_pooled = pmeans(tr)
    pm_class = {c: pmeans([x for x in tr if x[1][0] == c]) for c in by_class}
    def pois(x, mu):
        return float(sum(k * math.log(m) - m - math.lgamma(k + 1) for k, m in zip(x[4], mu)))
    old = Counter()
    for w_, zs in OLD_SETUPS:
        old[tuple(zs.count(z) for z in ZONE_NAMES)] += w_
    def ll(rows, f):
        return round(float(np.mean([math.log(f(x)) for x in rows])), 4) if rows else None
    check = {}
    for nm in ("val", "test"):
        rows = sigs[nm]
        check[nm] = dict(n_rounds=len(rows),
                         pooled=ll(rows, lambda x: pooled[x[0]]),
                         by_class_awp=ll(rows, lambda x: cond.get(x[1], pooled)[x[0]]),
                         by_prev_round=ll(rows, lambda x: prevw[x[2]][x[0]]),
                         by_awp=ll(rows, lambda x: by_awp[x[1][1]][x[0]]),
                         by_pistol=ll(rows, lambda x: by_pistol[x[1][0] == "pistol"][x[0]]),
                         by_pistol_or_eco=ll(rows, lambda x: by_eco[x[1][0] in ("pistol", "eco")][x[0]]),
                         by_class=ll(rows, lambda x: by_class.get(x[1][0], pooled)[x[0]]),
                         throw_plan_pooled=round(float(np.mean([pois(x, pm_pooled) for x in rows])), 4),
                         throw_plan_by_class=round(float(np.mean([pois(x, pm_class.get(x[1][0], pm_pooled)) for x in rows])), 4),
                         old_table=ll(rows, lambda x: max(old.get(x[0], 0.0), 1e-3)),
                         old_table_share_of_rounds_covered=r3(np.mean([x[0] in old for x in rows])))
    top = Counter(s for s, *_ in tr).most_common(12)
    return dict(
        library=lib, zones={z: sorted(v) for z, v in ZONES.items()}, signature_t=SETUP_T,
        top_signatures_train=[[list(s), n] for s, n in top], n_train_rounds=len(tr),
        cells_train={f"{k[0]}|awp{int(k[1])}": sum(1 for x in tr if x[1] == k) for k in sorted({x[1] for x in tr})},
        check_val_test=check,
        throw_plan_train={c: [round(float(v), 2) for v in m] for c, m in [("pooled", pm_pooled)] + sorted(pm_class.items())},
        throw_plan_kinds=list(THROW_KINDS),
        note="each entry is one pro round (train): per CT his stations (x, y, z, yaw, place, arrive s, leave s, ended) from the "
             "round start until his first own contact (plus the station he went to after it), his first rotation, the plant "
             "or his death; ended = the last station was left by a rotation / the plant / death / round end (censored); th = the "
             "round's planned CT throws before the plant (not reactive): [pro index, kind, release s, landing x y z, release x y z, lineup]; "
             "v = per station the pro's path to it (from the round start or the previous station) as flat [x, y, z, ...] positions "
             "at least VIA_U apart",
        via_u=VIA_U,
    )


def leave_block(R, N):
    cnt = Counter()
    for r in R:
        if r["split"] != "train":
            continue
        for j, q in r["tracks"].items():
            for k in q["track"]:
                cnt[N.place[N.find(*q["stn"][k]["c"])]] += 1
    places = sorted(p for p, n in cnt.items() if n >= 60)
    X, y, spl = [], [], []
    for r in R:
        for j, q in r["tracks"].items():
            for k in q["track"]:
                st = q["stn"][k]
                pl_ = N.place[N.find(*st["c"])]
                oh = [float(pl_ == p) for p in places]
                end = min(st["s1"], r["plant_s"], r["S"])
                ev_ = st["s1"] < min(r["plant_s"], r["S"]) and r["alive"][min(st["s1"], r["S"] - 1), j] and q["rots"][k] is None
                for s in range(st["s0"], end):
                    if not r["alive"][s, j]:
                        break
                    X.append(leave_features(r, j, s, (s - st["s0"]) / E.HZ) + oh)
                    y.append(1.0 if (ev_ and s == end - 1) else 0.0)
                    spl.append(r["split"])
    X, y, spl = np.array(X), np.array(y), np.array(spl)
    tr, ev = spl == "train", spl != "train"
    w, ll = fit_report(X[tr], y[tr], X[ev], y[ev])
    base = [0, 1, 2, 3] + list(range(len(LEAVE_NUM), X.shape[1]))
    wb, llb = fit_report(X[tr][:, base], y[tr], X[ev][:, base], y[ev])
    ll["place_and_time_only"] = llb["model"]
    by = {}
    pc = y[tr].mean()
    for nm in ("val", "test"):
        m = spl == nm
        by[nm] = dict(n=int(m.sum()), events=int(y[m].sum()), model=round(loglik(X[m], y[m], w), 5),
                      place_and_time_only=round(loglik(X[m][:, base], y[m], wb), 5),
                      constant=round(float(np.mean(y[m] * np.log(pc) + (1 - y[m]) * np.log(1 - pc))), 5))
    # where the station after his own first contact is: back at an earlier station of his track (within HOLD_U x 2)?
    back, n_pc, first = 0, 0, 0
    for r in R:
        if r["split"] != "train":
            continue
        for j, q in r["tracks"].items():
            tk = q["track"]
            if len(tk) < 2 or q["stn"][tk[-1]]["s0"] < q["oc"] or q["stn"][tk[-2]]["s0"] >= q["oc"]:
                continue
            n_pc += 1
            c = q["stn"][tk[-1]]["c"]
            if any(np.hypot(*(q["stn"][k]["c"][:2] - c[:2])) < 2 * HOLD_U for k in tk[:-2]):
                back += 1
            if len(tk) == 2:
                first += 1
    post_contact = dict(n_train=n_pc, share_back_to_an_earlier_station=r3(back / max(1, n_pc)),
                        share_contact_at_first_station=r3(first / max(1, n_pc)),
                        note="tracks whose last station is the one after the pro's own first contact: is it within 300 u of an earlier "
                             "station of his track (he fell back to where he came from)?")
    return dict(features=LEAVE_NUM + ["place_" + p for p in places], places=places, weights=[round(float(a), 4) for a in w], step_s=1.0 / E.HZ,
                post_contact=post_contact,
                near_u=NEAR_ME,
                fit=dict(n_train=int(tr.sum()), events_train=int(y[tr].sum()), n_val_test=int(ev.sum()), events_val_test=int(y[ev].sum()),
                         loglik_val_test=ll, by_split=by, calibration_val_test=calib(X[ev], y[ev], w)),
                note="hazard per 0.25 s of leaving a station of the pre-contact track (not by a rotation: a rotation, the plant, "
                     "death or the round end censor); places with < 60 train stations share the baseline")



# ============================================================================ grenade throws
REACT_KINDS = ("flash", "he", "molotov")
KIND_I = {k: i for i, k in enumerate(E.NADE_KINDS)}
LINEUP_R = {"smoke": 160, "flash": 260, "he": 220, "molotov": 180}     # utility.json lineup cluster radii
R_GRID = (200, 300, 400, 500, 600, 700, 800, 1000, 1200, 1500)
INFO_AGE = 5.0             # s: an enemy is 'located' for a throw while the thrower's information about him is this fresh
THROW_D = (200.0, 2500.0)  # throwable distance band from the thrower to the located enemy (u)
THROW_FEATURES = ["bias", "target_dist_km", "target_dist_km_sq", "log1p_target_age", "target_seen", "enemies_near_target",
                  "sees_enemy_now", "side_T", "planted", "t_30s", "own_alive", "enemies_alive", "team_nades_near_target_10s",
                  "own_threw_3s"]


def _located(r, j, s):
    """Enemies located by player j at sample s: (indices, ages, positions, distances from him)."""
    en = r["team"] != r["team"][j]
    age = r["view_age"][s, j]
    ok = en & np.isfinite(age) & (age <= INFO_AGE) & r["alive"][s]
    vp = r["view_pos"][s, j]
    d = np.hypot(vp[:, 0] - r["pos"][s, j, 0], vp[:, 1] - r["pos"][s, j, 1])
    return ok, age, vp, d


def reactive_radius(R):
    """Per kind, the radius around a located enemy that best separates throws from a control (the same thrower's
    knowledge at a random other time of the round): argmax of the excess share (train)."""
    rng = np.random.default_rng(7)
    obs = defaultdict(list); ctl = defaultdict(list)
    for r in R:
        if r["split"] != "train":
            continue
        for q in r["throws"]:
            if q["t_rel"] is None or q["kind"] not in REACT_KINDS:
                continue
            for lst, s in ((obs, min(int(q["t_rel"] * E.HZ), r["S"] - 1)), (ctl, int(rng.integers(0, r["S"])))):
                ok, age, vp, d = _located(r, q["j"], s)
                dd = np.hypot(vp[:, 0] - q["x"], vp[:, 1] - q["y"])
                lst[q["kind"]].append(dd[ok].min() if ok.any() else np.inf)
    out = {}
    for k in REACT_KINDS:
        a, c = np.array(obs[k]), np.array(ctl[k])
        ex = [(float((a < R_).mean() - (c < R_).mean()), R_) for R_ in R_GRID]
        best = max(ex)
        out[k] = dict(radius=best[1], excess=r3(best[0]), share=r3((a < best[1]).mean()), control=r3((c < best[1]).mean()),
                      grid=[[R_, r3(e)] for e, R_ in ex])
    return out


def classify_throws(R, lineups, RR):
    """Tag every throw: reactive (lands within the kind's radius of an enemy the thrower located), lineup id (nearest
    lineup centre of the side and kind within the cluster radius), release sample."""
    by = defaultdict(list)
    for L_ in lineups:
        by[(L_["side"], L_["kind"])].append(L_)
    for r in R:
        for q in r["throws"]:
            q["s_rel"] = None if q["t_rel"] is None else min(max(int(q["t_rel"] * E.HZ), 0), r["S"] - 1)
            q["reactive"] = False
            if q["s_rel"] is not None and q["kind"] in REACT_KINDS:
                ok, age, vp, d = _located(r, q["j"], q["s_rel"])
                dd = np.hypot(vp[:, 0] - q["x"], vp[:, 1] - q["y"])
                q["reactive"] = bool((ok & (dd < RR[q["kind"]]["radius"])).any())
            best, bd = None, 1e9
            for L_ in by[(q["side"], q["kind"])]:
                dd = math.hypot(L_["x"] - q["x"], L_["y"] - q["y"])
                if dd < LINEUP_R[q["kind"]] and dd < bd and abs(L_["z"] - q["z"]) < 200:
                    best, bd = L_["id"], dd
            q["lineup"] = best


def throw_features(r, j, s, last_team_nades):
    ok, age, vp, d = _located(r, j, s)
    cand = ok & (d >= THROW_D[0]) & (d <= THROW_D[1])
    if not cand.any():
        return None
    i = int(np.flatnonzero(cand)[np.lexsort((d[cand], age[cand]))[0]])     # freshest, then nearest
    tx, ty = vp[i, 0], vp[i, 1]
    near = int((ok & (np.hypot(vp[:, 0] - tx, vp[:, 1] - ty) < 500)).sum()) - 1
    t = float(r["t"][s])
    side = r["team"][j]
    en = r["team"] != side
    sees = bool(((r["view_age"][s, j] <= 0.01) & r["view_seen"][s, j] & en).any())
    tn = sum(1 for (tt, x, y) in last_team_nades[side] if 0 <= t - tt <= 10 and math.hypot(x - tx, y - ty) < 600)
    al = r["alive"][s]
    return [1.0, d[i] / 1000.0, (d[i] / 1000.0) ** 2, math.log1p(float(age[i])), float(r["view_seen"][s, j, i]), float(near),
            float(sees), float(side == "T"), float(s >= r["plant_s"]), t / 30.0, float((al & ~en).sum()), float((al & en).sum()),
            float(min(tn, 3)), 0.0], i


def throws_block(R, utility, RR):
    lineups = [L_ for L_ in utility["lineups"] if L_["kind"] in ("smoke", "flash", "he", "molotov")]
    data = {k: ([], [], []) for k in REACT_KINDS}
    for r in R:
        rel = defaultdict(list)
        for q in r["throws"]:
            if q["s_rel"] is not None:
                rel[(q["s_rel"], q["j"])].append(q)
        det = sorted([(q["t_det"], r["team"][q["j"]], q["x"], q["y"]) for q in r["throws"]])
        last_rel = {}
        for s in range(r["S"]):
            t = float(r["t"][s])
            tn = {"T": [], "CT": []}
            for (tt, sd, x, y) in det:
                if tt > t:
                    break
                if t - tt <= 10:
                    tn[sd].append((tt, x, y))
            for j in range(10):
                if not r["alive"][s, j]:
                    continue
                kinds = [k for k in REACT_KINDS if r["nades"][s, j, KIND_I[k]] > 0]
                if not kinds:
                    continue
                f = throw_features(r, j, s, tn)
                if f is None:
                    continue
                x, _ = f
                x[-1] = float(t - last_rel.get(j, -99) <= 3)
                for k in kinds:
                    yy = float(any(q["kind"] == k and q["reactive"] for q in rel.get((s, j), [])))
                    data[k][0].append(x); data[k][1].append(yy); data[k][2].append(r["split"])
            for q in r["throws"]:
                if q["s_rel"] == s:
                    last_rel[q["j"]] = t
    out = dict(radius=RR, info_age_s=INFO_AGE, throw_dist=list(THROW_D), features=THROW_FEATURES, step_s=1.0 / E.HZ, kinds={})
    for k in REACT_KINDS:
        X, y, spl = (np.array(v) for v in data[k])
        tr, ev = spl == "train", spl != "train"
        w, ll = fit_report(X[tr], y[tr], X[ev], y[ev])
        by = {}
        pc = y[tr].mean()
        for nm in ("val", "test"):
            m = spl == nm
            by[nm] = dict(n=int(m.sum()), events=int(y[m].sum()), model=round(loglik(X[m], y[m], w), 5),
                          constant=round(float(np.mean(y[m] * np.log(pc) + (1 - y[m]) * np.log(1 - pc))), 5))
        out["kinds"][k] = dict(weights=[round(float(a), 4) for a in w],
                               fit=dict(n_train=int(tr.sum()), events_train=int(y[tr].sum()), loglik_val_test=ll, by_split=by,
                                        calibration_val_test=calib(X[ev], y[ev], w)))
    # pro reactive throws per round (validation targets), by side and kind
    def per_round(rr):
        per = defaultdict(float)
        for r in rr:
            for q in r["throws"]:
                if q["reactive"]:
                    per[(q["side"], q["kind"])] += 1
        return {sd: {k: r3(per[(sd, k)] / max(1, len(rr))) for k in REACT_KINDS} for sd in ("T", "CT")}
    out["per_round"] = per_round(R)
    # the full-buy rounds of every stats builder (common.full_buy_flags: 4 of 5 per team with armor and a rifle or
    # sniper): the reference of full_round_rifles; full_class = both teams' equipment value class 'full' (the former rule)
    out["per_round_full_buy"] = per_round([r for r in R if r["fb"]])
    out["per_round_full_class"] = per_round([r for r in R if r["cls"]["T"] == "full" and r["cls"]["CT"] == "full"])
    out["lineups"] = lineup_block(R, lineups)
    return out


def team_arrival(r, site):
    """First sample at which a T is at the site (path distance < R_AT): the execute's arrival."""
    d = r["dA"] if site == "A" else r["dB"]
    ts = np.flatnonzero(r["team"] == "T")
    m = (d[:, ts] < R_AT) & r["alive"][:, ts]
    f = np.flatnonzero(m.any(1))
    return float(r["t"][f[0]]) if len(f) else None


def lineup_block(R, lineups):
    """Planned (non-reactive) throws of each lineup: rounds thrown / rounds by side buy class (T also by the plant site),
    release times (absolute, and for T relative to the team's arrival on the plant site)."""
    tr = [r for r in R if r["split"] == "train"]
    nrounds = Counter()
    for r in tr:
        for sd in ("T", "CT"):
            nrounds[(sd, r["cls"][sd])] += 1
            if sd == "T":
                nrounds[("T", r["cls"]["T"], r["plant"]["site"] if r["plant"] else "none")] += 1
    thrown = defaultdict(set)
    times = defaultdict(list)
    rel = defaultdict(list)
    for r in tr:
        arr = {sd: team_arrival(r, sd) for sd in ("A", "B")}
        for q in r["throws"]:
            if q["reactive"] or q["lineup"] is None or q["t_rel"] is None:
                continue
            sd = q["side"]
            key = (q["lineup"], sd, r["cls"][sd]) if sd == "CT" else (q["lineup"], sd, r["cls"][sd], r["plant"]["site"] if r["plant"] else "none")
            if (r["match"], r["round_idx"]) in thrown[key]:
                continue
            thrown[key].add((r["match"], r["round_idx"]))
            times[q["lineup"]].append(q["t_rel"])
            if sd == "T" and r["plant"] and arr.get(r["plant"]["site"]) is not None:
                rel[(q["lineup"], r["plant"]["site"])].append(q["t_rel"] - arr[r["plant"]["site"]])
    out = []
    classes = ("pistol", "eco", "force", "full")
    for L_ in lineups:
        lid, sd = L_["id"], L_["side"]
        e = dict(id=lid, side=sd, kind=L_["kind"])
        if sd == "CT":
            e["p"] = {c: r3(len(thrown[(lid, sd, c)]) / nrounds[(sd, c)]) if nrounds[(sd, c)] else None for c in classes}
        else:
            e["p"] = {c: {st: (r3(len(thrown[(lid, sd, c, st)]) / nrounds[(sd, c, st)]) if nrounds[(sd, c, st)] else None)
                          for st in ("A", "B", "none")} for c in classes}
        tt = np.array(times[lid])
        if len(tt) < 3:
            continue
        e["t"] = SC.quantiles(tt, (0, 10, 25, 50, 75, 90, 100), 2)
        e["n"] = int(len(tt))
        if sd == "T":
            for st in ("A", "B"):
                v = np.array(rel[(lid, st)])
                if len(v) >= 5:
                    # relative timing when it is tighter than the absolute one (IQR): the throw belongs to the execute
                    iqr_rel = np.subtract(*np.percentile(v, [75, 25]))
                    iqr_abs = np.subtract(*np.percentile(tt, [75, 25]))
                    if iqr_rel < iqr_abs:
                        e.setdefault("t_arrive", {})[st] = SC.quantiles(v, (0, 10, 25, 50, 75, 90, 100), 2)
        out.append(e)
    return dict(lineups=out, n_rounds_train={"|".join(k): v for k, v in nrounds.items()},
                note="planned throws = throws assigned to a utility.json lineup (nearest centre within the cluster radius, "
                     "|dz| < 200) that were not reactive; p = share of train rounds of that side buy class (T: and plant "
                     "site, 'none' = no plant) with at least one; t = release times (s); t_arrive = release time minus the "
                     "first T arrival on the plant site, kept when its IQR is below the absolute one")



# ============================================================================ after the plant: staging and saves
STAGE_BAND = (500.0, 2500.0)   # u from the bomb: a held area on the way in (closer is on the site, farther is not the retake)
AT_BOMB = 600.0


def postplant_block(R, N):
    """Retake staging: for each CT alive at the plant who retook (came within AT_BOMB of the bomb, or died within 1500 u
    of it), the last area he held at STAGE_BAND from the bomb before that (none = he went straight in), paired with his
    position at the plant. Saves: CTs alive at the end of a round lost to the explosion or to time who never came within
    1200 u of the bomb after the plant: end position, paired with the position at the plant. T escapes: Ts alive at
    the explosion: position at the explosion, paired with the position 7 s before. The sim copies the pair whose first
    position is nearest to the player (nearest-neighbour copy of a pro)."""
    stage = {"A": [], "B": []}
    saves = {"A": [], "B": []}
    escapes = {"A": [], "B": []}
    nstage = Counter()
    for r in R:
        if r["split"] != "train" or not r["plant"]:
            continue
        site, ps = r["plant"]["site"], r["plant_s"]
        if ps >= r["S"]:
            continue
        bx, by = r["plant"]["x"], r["plant"]["y"]
        for j in np.flatnonzero(r["team"] == "CT"):
            if not r["alive"][ps, j]:
                continue
            p0 = r["pos"][ps, j]
            d = np.hypot(r["pos"][ps:, j, 0] - bx, r["pos"][ps:, j, 1] - by)
            al = r["alive"][ps:, j]
            arr = np.flatnonzero((d < AT_BOMB) & al)
            dead = np.flatnonzero(~al)
            if len(arr):
                s_end = ps + int(arr[0])
            elif len(dead) and d[max(0, dead[0] - 1)] < 1500:
                s_end = ps + int(dead[0]) - 1
            else:
                s_end = None
            if s_end is not None:
                best = None
                for st in r["tracks"][int(j)]["stn"]:
                    if st["s1"] <= ps or st["s0"] >= s_end:
                        continue
                    dc = math.hypot(st["c"][0] - bx, st["c"][1] - by)
                    if STAGE_BAND[0] <= dc <= STAGE_BAND[1]:
                        best = st
                rec = [round(float(p0[0])), round(float(p0[1])), round(float(p0[2]))]
                if best is not None:
                    rec += [round(float(best["c"][0])), round(float(best["c"][1])), round(float(best["c"][2])), round(best["yaw"])]
                    nstage["staged"] += 1
                else:
                    nstage["straight"] += 1
                stage[site].append(rec)
            elif r["alive"][r["S"] - 1, j] and r["winner"] == "T" and (len(d) == 0 or d[al].min() > 1200):
                e = r["pos"][r["S"] - 1, j]
                saves[site].append([round(float(p0[0])), round(float(p0[1])), round(float(p0[2])),
                                    round(float(e[0])), round(float(e[1])), round(float(e[2]))])
        if r["bomb_end"] and r["bomb_end"][0] == "exploded":
            se = min(int(r["bomb_end"][1] * E.HZ), r["S"] - 1)
            s7 = max(ps, se - 7 * E.HZ)
            for j in np.flatnonzero(r["team"] == "T"):
                if r["alive"][se, j] and r["alive"][s7, j]:
                    a_, b_ = r["pos"][s7, j], r["pos"][se, j]
                    escapes[site].append([round(float(a_[0])), round(float(a_[1])), round(float(a_[2])),
                                          round(float(b_[0])), round(float(b_[1])), round(float(b_[2]))])
    return dict(staging=stage, saves=saves, escapes=escapes, stage_band=list(STAGE_BAND), at_bomb=AT_BOMB,
                counts=dict(staged=nstage["staged"], straight=nstage["straight"],
                            saves={k: len(v) for k, v in saves.items()}, escapes={k: len(v) for k, v in escapes.items()}),
                note=postplant_block.__doc__.split("\n\n")[0].replace("\n    ", " "))


# ============================================================================ display: round win and survival
ROUND_S, C4_S = 115.0, 40.0
WIN_FEATURES = ([f"alive_{c}v{t}" for c in range(6) for t in range(6)] + [f"planted_alive_{c}v{t}" for c in range(6) for t in range(6)]
                + ["ct_hp_missing_100", "t_hp_missing_100", "planted_x_c4_left_40s", "not_planted_x_round_left_115s", "planted_x_kits",
                   "not_planted_x_round_left_x_advantage"])
WIN_L2 = 1e-3              # chosen on val among 1e-3 / 0.1 / 1 (val log-lik -0.4712 / -0.4716 / -0.4744)
SURV_FEATURES = ["bias", "sees_enemy_now", "enemies_located_1500_3s", "nearest_located_km", "log1p_nearest_age", "hp_100",
                 "armor", "own_alive", "enemies_alive", "side_T", "planted"]


def win_x(nct, nt, hct, ht, planted, c4left, rleft, kits):
    """One cell per (CTs alive, Ts alive) before and after the plant, plus HP, the clocks and kits (ctplan.js winX)."""
    oh = [0.0] * 72
    oh[int(nct) * 6 + int(nt) + (36 if planted else 0)] = 1.0
    return oh + [hct / 100.0 - nct, ht / 100.0 - nt, planted * c4left / C4_S, (1 - planted) * rleft / ROUND_S, planted * kits,
                 (1 - planted) * rleft / ROUND_S * (nct - nt)]


def old_win(nct, nt, hct, ht, planted, rleft):
    x = 0.85 * (nct - nt) + (hct - ht) / 250.0
    if planted:
        x -= 0.9
    elif rleft < 25:
        x += 0.8
    return 1 / (1 + math.exp(-x))


def display_block(R):
    Xw, yw, sw, ow = [], [], [], []
    Xs, ys, ss = [], [], []
    for r in R:
        if r["winner"] not in ("T", "CT"):
            continue
        ct = r["team"] == "CT"
        ycw = 1.0 if r["winner"] == "CT" else 0.0
        end_s = min(r["S"], int(r["end_t"] * E.HZ))
        for s in range(0, end_s, E.HZ):
            al = r["alive"][s]
            nct, nt = float((al & ct).sum()), float((al & ~ct).sum())
            if nct == 0 or nt == 0 and s < r["plant_s"]:
                continue
            hp = r["hp"][s].astype(float) * al
            planted = float(s >= r["plant_s"])
            t = float(r["t"][s])
            c4left = max(0.0, C4_S - (t - r["plant"]["t"])) if planted else 0.0
            rleft = max(0.0, ROUND_S - t)
            kits = float((al & ct & r["kit"][s]).sum())
            Xw.append(win_x(nct, nt, hp[ct].sum(), hp[~ct].sum(), planted, c4left, rleft, kits)); yw.append(ycw); sw.append(r["split"])
            ow.append(old_win(nct, nt, hp[ct].sum(), hp[~ct].sum(), planted, rleft))
            # survival over the next 5 s per living player
            for j in np.flatnonzero(al):
                ok, age, vp, d = _located(r, j, s)
                near = ok & (age <= 3) & (d < 1500)
                en = r["team"] != r["team"][j]
                sees = bool(((r["view_age"][s, j] <= 0.01) & r["view_seen"][s, j] & en).any())
                dn = float(d[ok].min()) / 1000.0 if ok.any() else 3.0
                an = float(age[ok][np.argmin(d[ok])]) if ok.any() else 10.0
                s5 = min(s + 5 * E.HZ, r["S"] - 1)
                Xs.append([1.0, float(sees), float(near.sum()), min(dn, 3.0), math.log1p(min(an, 10.0)), r["hp"][s, j] / 100.0,
                           float(r["armor"][s, j] > 0), float((al & ~en).sum()), float((al & en).sum()), float(r["team"][j] == "T"), planted])
                ys.append(0.0 if r["alive"][s5, j] else 1.0); ss.append(r["split"])
    out = {}
    Xw, yw, sw, ow = np.array(Xw), np.array(yw), np.array(sw), np.array(ow)
    tr, ev = sw == "train", sw != "train"
    w, ll = fit_report(Xw[tr], yw[tr], Xw[ev], yw[ev], l2=WIN_L2)
    pe = np.clip(ow[ev], 1e-6, 1 - 1e-6)
    ll["old_heuristic"] = round(float(np.mean(yw[ev] * np.log(pe) + (1 - yw[ev]) * np.log(1 - pe))), 5)
    pm = 1 / (1 + np.exp(-Xw[ev] @ w))
    brier = dict(model=r3(np.mean((pm - yw[ev]) ** 2)), old_heuristic=r3(np.mean((ow[ev] - yw[ev]) ** 2)),
                 constant=r3(np.mean((yw[tr].mean() - yw[ev]) ** 2)))
    ks = [float(r["kit"][s, j]) for r in R if r["split"] == "train" and r["plant"] and r["plant_s"] < r["S"]
          for s in (r["plant_s"],) for j in np.flatnonzero((r["team"] == "CT") & r["alive"][s])]
    out["win"] = dict(features=WIN_FEATURES, kit_share_at_plant=r3(np.mean(ks)), weights=[round(float(a), 4) for a in w], round_s=ROUND_S, c4_s=C4_S,
                      fit=dict(n_train=int(tr.sum()), n_val_test=int(ev.sum()), loglik_val_test=ll, brier_val_test=brier,
                               calibration_val_test=calib(Xw[ev], yw[ev], w)),
                      note="P(CT wins the round) from the CT side's view, sampled every 1 s while both teams have players (after the "
                           "plant also with no T left); HP = true HP sums (the sim uses its own HP and 100 minus the damage it dealt)")
    Xs, ys, ss = np.array(Xs), np.array(ys), np.array(ss)
    tr, ev = ss == "train", ss != "train"
    w, ll = fit_report(Xs[tr], ys[tr], Xs[ev], ys[ev], l2=1e-3)
    pm = 1 / (1 + np.exp(-Xs[ev] @ w))
    out["survive"] = dict(features=SURV_FEATURES, weights=[round(float(a), 4) for a in w], horizon_s=5.0,
                          fit=dict(n_train=int(tr.sum()), n_val_test=int(ev.sum()), loglik_val_test=ll,
                                   brier_val_test=dict(model=r3(np.mean((pm - ys[ev]) ** 2)), constant=r3(np.mean((ys[tr].mean() - ys[ev]) ** 2))),
                                   calibration_val_test=calib(Xs[ev], ys[ev], w)),
                          note="P(dead within 5 s) of a living player from what he knows (the brain's survive label); survive = 1 - P")
    return out



# ============================================================================ validation targets (same definitions as ctmetrics.js)
def first_info_on(r, j, side_site):
    """Per sample: has CT j been told about a T on the side of site `side_site` yet (time of the first such info)."""
    eS, eO = (r["eA"], r["eB"]) if side_site == "A" else (r["eB"], r["eA"])
    en = r["team"] != r["team"][j]
    m = (en[None, :] & np.isfinite(eS[:, j]) & on_side(eS[:, j], eO[:, j])).any(1)
    f = np.flatnonzero(m)
    return float(r["t"][f[0]]) if len(f) else None


def validation_block(R):
    """Pro numbers with the definitions the sim recorder uses (web/js/sim/ctmetrics.js), all 40 matches and by split."""
    out = {}
    for nm, sel in (("all", lambda r: True), ("train", lambda r: r["split"] == "train"), ("val_test", lambda r: r["split"] != "train"),
                    ("full_buy", lambda r: r["fb"]),   # common.full_buy_flags, the reference group of every builder
                    ("full_class", lambda r: r["cls"]["T"] == "full" and r["cls"]["CT"] == "full")):
        rr = [r for r in R if sel(r)]
        nrot, starts, after, per_round_any = 0, [], [], 0
        for r in rr:
            any_ = False
            for j, q in r["tracks"].items():
                for k, x in enumerate(q["rots"]):
                    if x is None:
                        continue
                    nrot += 1; any_ = True
                    t0 = float(r["t"][x[1]])
                    starts.append(t0)
                    fi = first_info_on(r, j, x[0])
                    if fi is not None and fi <= t0:
                        after.append(t0 - fi)
            per_round_any += any_
        out[nm] = dict(rounds=len(rr), rotations_per_round=r3(nrot / max(1, len(rr))), rounds_with_rotation=r3(per_round_any / max(1, len(rr))),
                       rotation_start_s=SC.quantiles(starts), rotation_after_first_info_s=SC.quantiles(after),
                       share_rotations_without_info=r3(1 - len(after) / max(1, nrot)), ct_reach=ct_reach(rr))
    return out


def ct_reach(rr):
    """CT reach per place (the combat.json `times` definition at 4 Hz with the nav place of each position): share of
    rounds in which an alive CT stood in the place, and the first time (s) p25 / p50 / p75 over those rounds."""
    N = E.nav()
    first = defaultdict(list)
    for r in rr:
        cts = np.flatnonzero(r["team"] == "CT")
        seen = {}
        for s in range(r["S"]):
            for j in cts:
                p = r["place"][s, j]
                if r["alive"][s, j] and p >= 0 and p not in seen:
                    seen[p] = s / E.HZ
        for p, t in seen.items():
            first[N.places[p]].append(t)
    return {nm: dict(reach_share=r3(len(v) / max(1, len(rr))), p25=round(float(np.percentile(v, 25)), 1),
                     p50=round(float(np.percentile(v, 50)), 1), p75=round(float(np.percentile(v, 75)), 1))
            for nm, v in sorted(first.items())}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--jobs", type=int, default=2)
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--extract-only", action="store_true")
    ap.add_argument("--only", default=None, help="comma-separated blocks (debug)")
    a = ap.parse_args(argv)
    t0 = time.time()
    data = load_all(a.limit, a.jobs, not a.no_cache)
    print(f"extracted {sum(len(d['rounds']) for d in data)} rounds of {len(data)} matches in {time.time() - t0:.0f} s")
    if a.extract_only:
        return 0
    out = build(data, only=a.only.split(",") if a.only else None)
    OUT.write_text(json.dumps(out, separators=(",", ":")) + "\n")
    print(f"wrote {OUT} ({OUT.stat().st_size / 1e6:.2f} MB) in {time.time() - t0:.0f} s")
    return 0


def build(data, only=None):
    R = [r for d in data for r in d["rounds"]]
    fbf = {}
    for r in R:   # the full-buy group of every stats builder (common.full_buy_flags)
        if r["match"] not in fbf:
            fbf[r["match"]] = SC.full_buy_flags(r["match"])
        r["fb"] = bool(fbf[r["match"]].get(int(r["round_idx"]), False))
    N = E.nav()
    sites, nplant = site_centres(R)
    F = {k: N.dist_field(*v) for k, v in sites.items()}
    t0 = time.time()
    prep(R, N, F)
    for r in R:
        info_geometry(r, N, F)
        own_events(r)
        r["tracks"] = tracks(r)
    classes = buy_classes(R)
    utility = json.loads((SC.OUT_DIR / "utility.json").read_text())
    RR = reactive_radius(R)
    classify_throws(R, [L_ for L_ in utility["lineups"] if L_["kind"] in ("smoke", "flash", "he", "molotov")], RR)
    print(f"prepared {len(R)} rounds in {time.time() - t0:.0f} s")
    out = dict(version=1, kind="cs2bot-ctplans", source="cs2bot/stats/build_ctplans.py",
               sites={k: [round(float(x), 1) for x in v] for k, v in sites.items()}, sites_n_plants_train=nplant,
               call_delay_s=data[0]["delay"], hz=E.HZ, classes=classes,
               # parity check of the path-distance fields (ctplan.js distField builds the same from nav.json)
               field_check=[[int(i), round(float(F["A"][i]), 1), round(float(F["B"][i]), 1)] for i in range(0, N.n, 97)])
    blocks = [("setups", lambda: setups_block(R, N)), ("leave", lambda: leave_block(R, N)),
              ("rotation", lambda: rotation_block(R, N, sites)),
              ("throws", lambda: throws_block(R, utility, RR)),
              ("postplant", lambda: postplant_block(R, N)), ("display", lambda: display_block(R)),
              ("validation", lambda: validation_block(R))]
    for name, fn in blocks:
        if only and name not in only:
            continue
        t1 = time.time()
        out[name] = fn()
        print(f"{name}: {time.time() - t1:.0f} s")
        if "fit" in out[name]:
            print(json.dumps(out[name]["fit"].get("by_split")), json.dumps(out[name]["fit"].get("loglik_val_test")))
    out["meta"] = dict(matches={sp: sorted({d["match"] for d in data if d["split"] == sp}) for sp in ("train", "val", "test")},
                       rounds_by_split={sp: sum(1 for r in R if r["split"] == sp) for sp in ("train", "val", "test")})
    out["license"] = "CC BY-NC 4.0 (derived from the pro dataset)"
    out["attribution"] = ATTRIBUTION
    return out


if __name__ == "__main__":
    raise SystemExit(main())
