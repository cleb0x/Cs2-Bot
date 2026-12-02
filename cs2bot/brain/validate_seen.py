"""Validate knowledge.seen() against the dataset's camera visibility labels (visibility.parquet, 32 Hz).

For every 32 Hz frame with a known camera, every living POV player and every living enemy:
  ours   = seen(pov, enemy)  (frustum + static LOS to any body point + smoke spheres)
  theirs = enemy listed in the POV's camera view with visible=True (= line_of_sight and not smoke_possible)
Also reports the two parts separately: in-camera (listed) vs our frustum test, and their line_of_sight vs
our clear segment, both restricted to pairs listed by the dataset.

  python -m cs2bot.brain.validate_seen --matches 2762714ec0 41bcd2c602 --out /home/user/cs2-data/processed/brain/seen_validation.json
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np

from cs2bot.data import load as L

from . import constants as C
from . import knowledge as K
from . import rounddata as R


def _counts(ours, theirs) -> dict:
    ours = np.asarray(ours, bool)
    theirs = np.asarray(theirs, bool)
    tp = int((ours & theirs).sum()); fp = int((ours & ~theirs).sum())
    fn = int((~ours & theirs).sum()); tn = int((~ours & ~theirs).sum())
    n = tp + fp + fn + tn
    return dict(n=n, tp=tp, fp=fp, fn=fn, tn=tn, agreement=(tp + tn) / max(n, 1),
                precision=tp / max(tp + fp, 1), recall=tp / max(tp + fn, 1),
                f1=2 * tp / max(2 * tp + fp + fn, 1), pos_rate_theirs=(tp + fn) / max(n, 1))


def validate_match(mid: str, max_rounds: int | None = None) -> dict:
    vis = L.load_visibility(mid)
    rounds = R.load_match(mid)
    if max_rounds:
        rounds = rounds[:max_rounds]
    acc = {k: [] for k in ("ours", "theirs", "fov", "listed", "los", "los_static", "their_los", "dist")}
    for rd in rounds:
        kn = K.round_knowledge(rd, step=2)
        pid_j = {int(p): j for j, p in enumerate(rd.pids)}
        v = vis[(vis.round_idx == rd.round_idx) & vis.camera_known]
        v = v[(v.tick >= rd.start_tick) & (v.tick <= rd.end_tick)]
        for row in v.itertuples():
            i = int(row.tick) - rd.start_tick
            if i % 2:
                continue
            k = i // 2
            o = pid_j.get(int(row.pov_idx))
            if o is None or not kn["alive"][k, o]:
                continue
            listed = {}
            for p in (row.players if row.players is not None else []):
                listed[int(p["player_id"])] = (bool(p["visible"]), bool(p["line_of_sight"]))
            for e in range(10):
                if rd.team[e] == rd.team[o] or not kn["alive"][k, e]:
                    continue
                pid = int(rd.pids[e])
                vis_e, los_e = listed.get(pid, (False, False))
                acc["ours"].append(kn["seen"][k, o, e]); acc["theirs"].append(vis_e)
                acc["fov"].append(kn["fov"][k, o, e]); acc["listed"].append(pid in listed)
                acc["los"].append(kn["los"][k, o, e]); acc["their_los"].append(los_e)
                acc["los_static"].append(kn["los_static"][k, o, e])
                acc["dist"].append(float(np.linalg.norm(kn["P"][k, o] - kn["P"][k, e])))
    return {k: np.asarray(v) for k, v in acc.items()}


def summarise(acc: dict) -> dict:
    lst = acc["listed"]
    out = dict(
        seen=_counts(acc["ours"], acc["theirs"]),
        frustum_vs_listed=_counts(acc["fov"], lst),
        static_los_given_listed=_counts(acc["los_static"][lst], acc["their_los"][lst]),
    )
    o, t = acc["ours"], acc["theirs"]
    fp, fn = o & ~t, ~o & t
    out["errors"] = dict(
        fp_not_listed=int((fp & ~lst).sum()), fp_listed_their_los_false=int((fp & lst & ~acc["their_los"]).sum()),
        fp_listed_their_los_true_smoke=int((fp & lst & acc["their_los"]).sum()),
        fn_our_frustum_false=int((fn & ~acc["fov"]).sum()), fn_our_static_los_false=int((fn & acc["fov"] & ~acc["los_static"]).sum()),
        fn_our_smoke=int((fn & acc["fov"] & acc["los_static"] & ~acc["los"]).sum()),
        fn_other=int((fn & acc["fov"] & acc["los"]).sum()))
    d = acc["dist"]
    out["seen_by_distance"] = {}
    for lo, hi in ((0, 500), (500, 1000), (1000, 2000), (2000, 1e9)):
        m = (d >= lo) & (d < hi)
        out["seen_by_distance"][f"{lo}-{int(hi) if hi < 1e9 else 'inf'}"] = _counts(acc["ours"][m], acc["theirs"][m])
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--matches", nargs="*", default=None, help="match ids (default: first 3 val matches)")
    ap.add_argument("--max-rounds", type=int, default=None)
    ap.add_argument("--out", default="/home/user/cs2-data/processed/brain/seen_validation.json")
    args = ap.parse_args(argv)
    mids = args.matches or L.list_matches("val").match_id.tolist()[:3]
    t0 = time.time()
    parts = []
    per = {}
    for mid in mids:
        acc = validate_match(mid, args.max_rounds)
        per[mid] = summarise(acc)["seen"]
        parts.append(acc)
        print(mid, json.dumps({k: round(v, 4) if isinstance(v, float) else v for k, v in per[mid].items()}), flush=True)
    allacc = {k: np.concatenate([p[k] for p in parts]) for k in parts[0]}
    res = summarise(allacc)
    res["per_match"] = per
    res["matches"] = mids
    res["constants"] = dict(fov_tan_h=C.FOV_TAN_H, fov_tan_v=C.FOV_TAN_V, body_z_stand=C.BODY_Z_STAND,
                            body_z_duck=C.BODY_Z_DUCK, eye_stand=C.EYE_STAND, eye_duck=C.EYE_DUCK,
                            smoke_radius=C.SMOKE_RADIUS)
    res["seconds"] = time.time() - t0
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(res, indent=1))
    print(json.dumps({k: v for k, v in res.items() if k != "per_match"}, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
