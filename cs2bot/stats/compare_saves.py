"""Which save model decides where: the team-level retake.json models against the per-player save hazard of economy.json.

    /home/user/cs2-venv/bin/python -m cs2bot.stats.compare_saves [--jobs 2] [--out PATH]

Two measured save models were built on separate branches and both decide, in the simulator, whether a player gives up
the objective and keeps his weapon:

- retake.json (cs2bot/stats/build_retake.py): the CT team after the plant (save or retake) and the T team before the
  plant from 40 s left on (save or go for a site), one draw per team at each change of the alive counts (and, for CTs,
  at the plant and when the slack changes sign); label = the team's behaviour (no living player went for the bomb /
  a site, and no plant followed);
- economy.json saves (cs2bot/stats/build_economy.py): a per-player hazard at every kill and at the plant, in all four
  side x bomb contexts; label = an outcome (his team lost the round, he survived it and dealt no more damage).

They overlap on the CT after the plant and on the T before the plant with <= 40 s left. This script puts both on the
same decision points of the held-out matches (val + test; both models were fitted on train) and scores them by
log-loss:

- per player, at the economy hazard's points (every kill and the plant, each living player): with the economy label
  (A) and with the behaviour label of build_retake.py applied to that player (B: from this point on he never came
  within 800 u of the bomb (CT) / a bombsite centre (T) or 600 u closer to it, and for a T no plant followed). A
  player's points end at his first save point of the label (a hazard: once saving, he keeps it). The team model's
  P(save) is the player's P(start saving) (the whole team saves together);
- per team, at the same events: the team behaviour label of build_retake.py (C: no living player went); the economy
  hazard's team prediction is the product of its per-player probabilities (the simulator draws each player
  independently, so the team gives up only if all of them do).

Also: the hazard's save starts outside the overlap that the team decisions cover later (double counting), and the pro
team saves per round with build_retake.py's labels (the reference for the simulator's team saves per round).

Output: JSON with the scores per context and label (default: web/data/stats/save_models.json) and a printed table.
The heavy part (dense round arrays) runs per match in --jobs processes; nothing here is fitted.
"""
from __future__ import annotations

import argparse
import json
import math
import time
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

from cs2bot import paths
from cs2bot.attribution import ATTRIBUTION
from cs2bot.brain import constants as BC
from cs2bot.brain import rounddata as R

from . import build_economy as BE
from . import build_retake as BR
from . import common as SC

OUT = SC.OUT_DIR / "save_models.json"


def sigmoid(x):
    return 1.0 / (1.0 + np.exp(-x))


def round_geometry(mid: str, wanted: dict) -> dict:
    """For each (round_idx, tick) in wanted[round_idx]: positions-derived team state and behaviour labels.

    Returns {(round_idx, tick): dict(ct=..., t=..., players={pid: dict(B=0/1)}, n_ct, n_t)}."""
    out = {}
    for rd in R.load_match(mid):
        ticks = wanted.get(rd.round_idx)
        if not ticks:
            continue
        a = rd.a
        n = rd.n
        iend = min(n - 1, rd.end_tick - rd.start_tick)
        alive = a["player_alive"]
        ct = rd.team == "CT"
        t = rd.team == "T"
        iplant = rd.plant["tick"] - rd.start_tick if rd.plant is not None else None
        if rd.plant is not None:
            bx, by = rd.plant["x"], rd.plant["y"]
            dbomb = np.hypot(a["pos_x"] - bx, a["pos_y"] - by)
            dt = np.where(a["has_defuser"], BR.KIT_S, BR.NOKIT_S)
            iend_post = iend if rd.bomb_end is None else min(iend, rd.bomb_end[1] - rd.start_tick)
            path = BR.ct_paths(rd, iplant, iend_post)          # the need of build_retake.py (postplant.js defuseNeed)
            _, v_ret, explode = BR.need_setup()
        dsite = np.minimum(np.hypot(a["pos_x"] - BR.SITES["A"][0], a["pos_y"] - BR.SITES["A"][1]),
                           np.hypot(a["pos_x"] - BR.SITES["B"][0], a["pos_y"] - BR.SITES["B"][1]))
        carried = rd.bomb_state == BC.BOMB_STATES.index("carried")
        pid_of = [int(p) for p in rd.pids]
        for tick in ticks:
            i = tick + 1 - rd.start_tick          # the economy points read the state right after the event
            if not (0 <= i <= iend):
                continue
            rec = dict(n_ct=int(alive[i, ct].sum()), n_t=int(alive[i, t].sum()), players={})
            planted = iplant is not None and iplant <= i - 1
            if planted and i <= iend_post:
                cts = np.nonzero(ct & alive[i])[0]
                left = explode - (i - iplant) / BC.TICK_RATE
                need = float(np.min(path[i, cts] / v_ret + dt[i, cts])) if len(cts) else math.inf
                later = slice(i, iend_post + 1)
                went = {}
                for j in cts:
                    dl = np.where(alive[later, j], dbomb[later, j], np.inf)
                    went[pid_of[j]] = bool((dl <= BR.APPROACH_U).any() or (dl <= dbomb[i, j] - BR.CLOSE_U).any())
                rec["ct"] = dict(left=float(left), slack=float(left - need), hp_mean=float(a["health"][i, cts].mean()) if len(cts) else 0.0,
                                 team_went=any(went.values()))
                for pid, g in went.items():
                    rec["players"][pid] = dict(B=int(not g))
            if not planted:
                ts = np.nonzero(t & alive[i])[0]
                left = BC.ROUND_SECONDS - i / BC.TICK_RATE
                iend_pre = iend if iplant is None else min(iend, iplant)
                later = slice(i, iend_pre + 1)
                plant_after = iplant is not None and iplant >= i
                went = {}
                for j in ts:
                    dl = np.where(alive[later, j], dsite[later, j], np.inf)
                    went[pid_of[j]] = plant_after or bool((dl <= BR.APPROACH_U).any() or (dl <= dsite[i, j] - BR.CLOSE_U).any())
                rec["t"] = dict(left=float(left), site_dist=float(dsite[i, ts].min()) if len(ts) else 4000.0,
                                bomb=int(bool(carried[i])), hp_mean=float(a["health"][i, ts].mean()) if len(ts) else 0.0,
                                team_went=any(went.values()))
                for pid, g in went.items():
                    rec["players"][pid] = dict(B=int(not g))
            out[(rd.round_idx, tick)] = rec
    return out


def _geom_job(args):
    mid, wanted = args
    paths.set_awpy_env()
    return mid, round_geometry(mid, wanted), team_save_rounds(mid)


def team_save_rounds(mid: str) -> dict:
    """Rounds of the match and those in which a team saved at some decision point of build_retake.py (its labels)."""
    n = ct = t = 0
    for rd in R.load_match(mid):
        n += 1
        ct += int(any(q["save"] for q in BR.round_points(rd)))
        t += int(any(q["save"] for q in BR.t_round_points(rd)))
    return dict(rounds=n, ct_save_rounds=ct, t_save_rounds=t)


def ll(p, y):
    p = np.clip(np.asarray(p, dtype=np.float64), 1e-9, 1 - 1e-9)
    y = np.asarray(y, dtype=np.float64)
    return float(-(y * np.log(p) + (1 - y) * np.log(1 - p)).mean()) if len(y) else None


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--jobs", type=int, default=2)
    ap.add_argument("--out", default=str(OUT))
    args = ap.parse_args(argv)
    t0 = time.time()
    econ = json.loads((SC.OUT_DIR / "economy.json").read_text())
    retake = json.loads((SC.OUT_DIR / "retake.json").read_text())
    S = econ["saves"]
    mu, sd = np.array(S["mean"]), np.array(S["std"])
    we, be = np.array(S["logit_weights"]), S["logit_bias"]
    wct = np.array(retake["model"]["coef"])
    wt = np.array(retake["t_model"]["coef"])
    window = retake["t_model"]["window_s"]

    data = BE.load_samples()
    teamrows, _, _ = BE.tables(data)
    rows = BE.save_rows(data, teamrows, truncate=False)
    wanted = defaultdict(lambda: defaultdict(set))
    for r in rows:
        k = r[5]
        wanted[k["match"]][k["round_idx"]].add(k["tick"])
    jobs = [(m, {ri: sorted(ts) for ri, ts in d.items()}) for m, d in wanted.items()]
    geom, per_round = {}, dict(rounds=0, ct_save_rounds=0, t_save_rounds=0)
    with ProcessPoolExecutor(max_workers=args.jobs) as ex:
        for mid, g, sr in ex.map(_geom_job, jobs):
            geom[mid] = g
            for k in per_round:
                per_round[k] += sr[k]
    print(f"geometry of {len(geom)} matches in {time.time() - t0:.0f} s")

    # per-player points with both models' P(start saving)
    pts = []
    mism = 0
    for split, f, yA, side, planted, k in rows:
        g = geom.get(k["match"], {}).get((k["round_idx"], k["tick"]))
        if g is None:
            continue
        if (side == "CT" and (g["n_ct"], g["n_t"]) != (int(f[4]), int(f[5]))) or (side == "T" and (g["n_t"], g["n_ct"]) != (int(f[4]), int(f[5]))):
            mism += 1
            continue
        pe = float(sigmoid(((np.array(f) - mu) / np.where(sd > 0, sd, 1)) @ we + be))
        ctx = ("CT_post" if planted else "CT_pre") if side == "CT" else ("T_post" if planted else "T_pre")
        pr, team = None, None
        if ctx == "CT_post" and "ct" in g:
            c = g["ct"]
            pr = float(sigmoid(BR.features([g["n_ct"]], [g["n_t"]], [c["slack"]], [c["hp_mean"]])[0] @ wct))
            team = c
        elif ctx == "T_pre" and "t" in g and g["t"]["left"] <= window:
            c = g["t"]
            pr = float(sigmoid(BR.t_features([g["n_t"]], [g["n_ct"]], [c["left"]], [c["site_dist"]], [c["bomb"]], [c["hp_mean"]])[0] @ wt))
            team = c
        B = (g["players"].get(k["pid"]) or {}).get("B")
        pts.append(dict(split=split, ctx=ctx, match=k["match"], round_idx=k["round_idx"], pid=k["pid"], tick=k["tick"],
                        saver_from=k["saver_from"], yA=yA, B=B, pe=pe, pr=pr, team_went=team["team_went"] if team else None))

    # label B hazard: the first point from which he never went
    by_player = defaultdict(list)
    for q in pts:
        by_player[(q["match"], q["round_idx"], q["pid"])].append(q)
    for qs in by_player.values():
        qs.sort(key=lambda q: q["tick"])
        b_from = next((q["tick"] for q in qs if q["B"] == 1), None)
        for q in qs:
            q["inA"] = q["saver_from"] is None or q["tick"] <= q["saver_from"]
            q["inB"] = q["B"] is not None and (b_from is None or q["tick"] <= b_from)
            q["yB"] = int(b_from is not None and q["tick"] == b_from)

    res = dict(per_player={}, per_team={}, coverage={})
    team_base = {"CT_post": retake["eval"]["train"]["save_rate"], "T_pre": retake["t_model"]["eval"]["train"]["save_rate"]}   # build_retake's train rates
    for split_name, sel in (("val+test", lambda q: q["split"] != "train"), ("train", lambda q: q["split"] == "train")):
        for ctx in ("CT_post", "T_pre"):
            P = [q for q in pts if sel(q) and q["ctx"] == ctx and q["pr"] is not None]
            for lab in ("A", "B"):
                Q = [q for q in P if q["in" + lab]]
                y = [q["y" + lab] for q in Q]
                base = float(np.mean([q["y" + lab] for q in pts if q["split"] == "train" and q["ctx"] == ctx and q["pr"] is not None and q["in" + lab]]))
                res["per_player"][f"{split_name}|{ctx}|{lab}"] = dict(
                    n=len(Q), events=int(sum(y)), predicted_economy=round(sum(q["pe"] for q in Q), 1), predicted_retake=round(sum(q["pr"] for q in Q), 1),
                    logloss_economy=round(ll([q["pe"] for q in Q], y), 4), logloss_retake=round(ll([q["pr"] for q in Q], y), 4),
                    logloss_base_rate=round(ll([base] * len(Q), y), 4))
            # team level: one point per (round, tick) of the team, label C = nobody went; economy = product over players
            groups = defaultdict(list)
            for q in P:
                groups[(q["match"], q["round_idx"], q["tick"])].append(q)
            yC, pR, pE = [], [], []
            for qs in groups.values():
                yC.append(int(not qs[0]["team_went"]))
                pR.append(qs[0]["pr"])
                pE.append(float(np.prod([q["pe"] for q in qs])))
            res["per_team"][f"{split_name}|{ctx}|C"] = dict(
                n=len(yC), events=int(sum(yC)), predicted_economy=round(sum(pE), 1), predicted_retake=round(sum(pR), 1),
                logloss_economy=round(ll(pE, yC), 4), logloss_retake=round(ll(pR, yC), 4),
                logloss_base_rate=round(ll([team_base[ctx]] * len(yC), yC), 4))
    # where the economy hazard's save starts fall (train): contexts the team models do not cover
    for ctx in ("CT_pre", "CT_post", "T_pre", "T_post"):
        Q = [q for q in pts if q["split"] == "train" and q["ctx"] == ctx and q["inA"]]
        res["coverage"][ctx] = dict(points=len(Q), economy_save_starts=int(sum(q["yA"] for q in Q)),
                                    economy_predicted=round(sum(q["pe"] for q in Q), 1),
                                    t_pre_outside_window=int(sum(q["yA"] for q in Q if ctx == "T_pre" and q["pr"] is None)) if ctx == "T_pre" else None)
    # double counting: an economy save start outside the overlap (CT before the plant, T before the 40 s window) whose
    # player later reaches a point the team models decide (the plant for a CT, the window for a T) and did not go there
    dc = {}
    for ctx, later_ctx in (("CT_pre", "CT_post"), ("T_pre", "T_pre")):
        n0 = covered = no_later = went = 0
        for qs in by_player.values():
            st = next((q for q in qs if q["yA"] == 1 and q["ctx"] == ctx and q["pr"] is None), None)
            if st is None:
                continue
            n0 += 1
            nxt = next((q for q in qs if q["tick"] > st["tick"] and q["ctx"] == later_ctx and q["pr"] is not None), None)
            if nxt is None:
                no_later += 1
            elif nxt["B"] == 1:
                covered += 1
            else:
                went += 1
        dc[ctx if ctx == "CT_pre" else "T_pre_before_window"] = dict(economy_save_starts=n0, later_team_point_and_did_not_go=covered,
                                                                     later_team_point_and_went=went, no_later_team_point=no_later)
    res["double_counting"] = dc
    # how often a pro team saves per round (all rounds of the 40 matches, build_retake.py labels): the reference for the
    # simulator's team saves per round (tools/simulate_match.mjs economy.save.team_saves_per_round)
    res["team_saves_per_round"] = dict(per_round, ct=round(per_round["ct_save_rounds"] / max(1, per_round["rounds"]), 4),
                                       t=round(per_round["t_save_rounds"] / max(1, per_round["rounds"]), 4),
                                       both=round((per_round["ct_save_rounds"] + per_round["t_save_rounds"]) / max(1, per_round["rounds"]), 4))
    doc = dict(version=1, source="cs2bot/stats/compare_saves.py", definitions=__doc__.strip().split("\n\n", 1)[1],
               dropped_alive_mismatch=mism, points=len(pts), result=res, seconds=round(time.time() - t0, 1))
    doc.update(ATTRIBUTION)
    Path(args.out).write_text(json.dumps(doc, indent=1))
    print(json.dumps(res, indent=1))
    print(f"points {len(pts)}, alive-count mismatches dropped {mism}, {time.time() - t0:.0f} s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
