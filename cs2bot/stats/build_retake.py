"""Measure when pro CTs give up a retake and save -> web/data/stats/retake.json.

    python -m cs2bot.stats.build_retake [--jobs 2]

The rule brain's CTs decide, after the plant and again whenever the alive counts change or the time runs short, whether the team goes for
the bomb or saves its weapons. This replaces the former hand-set rule (P(save) = sigmoid(25 x (0.2 - odds)) with a
heuristic win estimate) by what pros chose in the same situation.

Decision points: every pro round with a plant (the 40 annotated matches, rounds usable by cs2bot.brain.rounddata), at
the plant, at every later change of the alive counts and when the slack (below) changes sign, while the bomb is
planted, with at least one CT and one T alive and at least 1 s on the bomb timer.

Inputs (what the CT team knows; the same definitions as rulebrain.js _retakeGroup / _defuseNeed): CTs alive, Ts
alive (scoreboard), bomb time left, the team's defuse need = the minimum over living CTs of straight distance to the
bomb x 1.25 / 225 u/s + defuse time (5 s with a kit, 10 s without), slack = time left - need, the CTs' mean HP.

Label (what the team did until the round ended): RETAKE if a CT alive at the decision came within 800 u of the bomb
or at least 600 u closer to it than he was at the decision (about 2.7 s of running toward it) before the round ended;
otherwise SAVE. Fights are not used: a decision point is a death, and saving CTs are also hunted.

Model: logistic regression on [1, n_ct, n_t, slack/10, min(slack, 0)/10, mean HP/100], fitted on the train split
(Newton, L2 1e-2), reported on val + test (log-loss vs the base rate, calibration by decile). The simulator samples
the save once per decision point (pick, don't average) and keeps it.
"""
from __future__ import annotations

import argparse
import json
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

from cs2bot import paths
from cs2bot.attribution import ATTRIBUTION
from cs2bot.brain import constants as BC
from cs2bot.brain import rounddata as R

from . import common as SC

OUT = SC.OUT_DIR / "retake.json"
APPROACH_U = 800.0
CLOSE_U = 600.0
SPEED, PATH_K, KIT_S, NOKIT_S = 225.0, 1.25, 5.0, 10.0      # rulebrain.js _defuseNeed (game defuse times)
FEATURES = ["bias", "n_ct", "n_t", "slack_10", "late_10", "hp_mean"]


def features(n_ct, n_t, slack, hp_mean):
    n_ct, n_t, slack, hp_mean = (np.asarray(v, dtype=np.float64) for v in (n_ct, n_t, slack, hp_mean))
    s = np.clip(slack, -20.0, 40.0)
    return np.stack([np.ones_like(s), n_ct, n_t, s / 10.0, np.minimum(s, 0.0) / 10.0, hp_mean / 100.0], -1)


def round_points(rd) -> list[dict]:
    if rd.plant is None:
        return []
    a = rd.a
    n = rd.n
    i0 = rd.plant["tick"] - rd.start_tick
    if not (0 <= i0 < n):
        return []
    iend = n - 1
    if rd.bomb_end is not None:
        iend = min(iend, rd.bomb_end[1] - rd.start_tick)
    iend = min(iend, rd.end_tick - rd.start_tick)
    alive = a["player_alive"]
    ct = rd.team == "CT"
    t = rd.team == "T"
    bx, by = rd.plant["x"], rd.plant["y"]
    dist = np.hypot(a["pos_x"] - bx, a["pos_y"] - by)
    nct = alive[:, ct].sum(1)
    nt = alive[:, t].sum(1)
    # the team's defuse need at every tick (living CTs; inf when none)
    dt = np.where(a["has_defuser"], KIT_S, NOKIT_S)
    need_all = np.where(alive & ct[None, :], dist * PATH_K / SPEED + dt, np.inf).min(1)
    pts, last = [], None
    for i in range(i0, iend + 1):
        left = BC.C4_SECONDS - (i - i0) / BC.TICK_RATE
        sig = (int(nct[i]), int(nt[i]), bool(left - need_all[i] < 0))
        if sig == last:
            continue
        last = sig
        if sig[0] == 0 or sig[1] == 0:
            break
        if left < 1.0:
            break
        cts = np.nonzero(ct & alive[i])[0]
        need = float(need_all[i])
        later = slice(i, iend + 1)
        dl = np.where(alive[later][:, cts], dist[later][:, cts], np.inf)
        came = bool((dl <= APPROACH_U).any() or (dl <= dist[i, cts] - CLOSE_U).any())
        pts.append(dict(match=rd.match_id, round_idx=rd.round_idx, t_after_plant=round((i - i0) / BC.TICK_RATE, 3),
                        n_ct=sig[0], n_t=sig[1], left=round(float(left), 3), need=round(float(need), 3),
                        slack=round(float(left - need), 3), hp_mean=round(float(a["health"][i, cts].mean()), 2),
                        save=int(not came), bomb_end=rd.bomb_end[0] if rd.bomb_end else None,
                        winner=rd.winner))
    return pts


def match_points(mid: str, split: str) -> list[dict]:
    pts = []
    for rd in R.load_match(mid):
        for q in round_points(rd):
            q["split"] = split
            pts.append(q)
    return pts


def fit_logistic(X, y, l2=1e-2, iters=50):
    w = np.zeros(X.shape[1])
    for _ in range(iters):
        p = 1.0 / (1.0 + np.exp(-X @ w))
        g = X.T @ (p - y) + l2 * np.r_[0.0, w[1:]]
        H = X.T @ (X * (p * (1 - p))[:, None]) + l2 * np.diag(np.r_[0.0, np.ones(len(w) - 1)])
        step = np.linalg.solve(H, g)
        w -= step
        if np.abs(step).max() < 1e-9:
            break
    return w


def logloss(p, y):
    p = np.clip(p, 1e-9, 1 - 1e-9)
    return float(-(y * np.log(p) + (1 - y) * np.log(1 - p)).mean())


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--jobs", type=int, default=2)
    ap.add_argument("--out", default=str(OUT))
    args = ap.parse_args(argv)
    paths.set_awpy_env()
    ms = SC.matches()
    t0 = time.time()
    with ProcessPoolExecutor(max_workers=args.jobs) as ex:
        parts = list(ex.map(match_points, ms.match_id, ms.split))
    pts = [q for p in parts for q in p]
    sp = np.array([q["split"] for q in pts])
    y = np.array([q["save"] for q in pts], dtype=np.float64)
    X = features([q["n_ct"] for q in pts], [q["n_t"] for q in pts], [q["slack"] for q in pts], [q["hp_mean"] for q in pts])
    tr, ho = sp == "train", sp != "train"
    w = np.round(fit_logistic(X[tr], y[tr]), 5)      # the exported coefficients
    p = 1.0 / (1.0 + np.exp(-X @ w))
    base = y[tr].mean()
    ev = {}
    for name, m in (("train", tr), ("val+test", ho)):
        ev[name] = dict(n=int(m.sum()), saves=int(y[m].sum()), save_rate=round(float(y[m].mean()), 4),
                        log_loss=round(logloss(p[m], y[m]), 4), log_loss_base_rate=round(logloss(np.full(m.sum(), base), y[m]), 4),
                        accuracy=round(float(((p[m] > 0.5) == (y[m] > 0.5)).mean()), 4))
    # calibration (all splits pooled, by predicted decile) and the observed save share by situation (train)
    cal = []
    edges = np.quantile(p, np.linspace(0, 1, 11))
    for lo, hi in zip(edges[:-1], edges[1:]):
        m = (p >= lo) & (p <= hi)
        if m.any():
            cal.append(dict(pred=round(float(p[m].mean()), 3), obs=round(float(y[m].mean()), 3), n=int(m.sum())))
    table = {}
    for q, yy in zip(pts, y):
        if q["split"] != "train":
            continue
        k = f"{q['n_ct']}v{q['n_t']}"
        band = "slack<0" if q["slack"] < 0 else "slack 0-10" if q["slack"] < 10 else "slack>=10"
        e = table.setdefault(k, {}).setdefault(band, [0, 0])
        e[0] += 1
        e[1] += int(yy)
    table = {k: {b: dict(n=v[0], save=round(v[1] / v[0], 3)) for b, v in sorted(d.items())} for k, d in sorted(table.items())}
    # worked examples (also the Python <-> JS check of tests/decide_parity.mjs)
    ex = []
    for (nc, nt, sl, hp) in ((3, 3, 20.0, 80.0), (1, 3, 20.0, 100.0), (1, 3, 2.0, 100.0), (1, 2, -5.0, 60.0), (2, 1, 10.0, 50.0),
                             (1, 1, 15.0, 10.0), (4, 2, 25.0, 90.0), (2, 4, 5.0, 70.0)):
        pe = 1.0 / (1.0 + np.exp(-(features([nc], [nt], [sl], [hp])[0] @ w)))
        ex.append(dict(n_ct=nc, n_t=nt, slack=sl, hp_mean=hp, p_save=round(float(pe), 6)))
    doc = dict(version=1, source="cs2bot/stats/build_retake.py",
               definitions=__doc__.strip().split("\n\n", 1)[1],
               constants=dict(approach_u=APPROACH_U, close_u=CLOSE_U, speed=SPEED, path_k=PATH_K, kit_s=KIT_S, nokit_s=NOKIT_S),
               model=dict(kind="logistic", target="save", features=FEATURES, coef=[round(float(v), 5) for v in w],
                          fitted_on="train"),
               eval=ev, calibration=cal, observed_train=table, examples=ex,
               matches=dict(train=int((ms.split == "train").sum()), val=int((ms.split == "val").sum()),
                            test=int((ms.split == "test").sum())),
               seconds=round(time.time() - t0, 1))
    doc.update(ATTRIBUTION)
    Path(args.out).write_text(json.dumps(doc, indent=1))
    print(json.dumps(dict(model=doc["model"], eval=ev, calibration=cal), indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
