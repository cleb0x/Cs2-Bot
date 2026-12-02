"""Python <-> JS parity fixture for the measured decisions (tests/decide_parity.mjs).

  python -m cs2bot.brain.decide_fixtures        # after `python -m cs2bot.brain.decisions export`

From real rounds of val match 2762714ec0: ~120 player decisions (contact and not, both sides, planted bomb, recent
deaths / hurts / kills, smokes; plus decisions of Ts executing or on the site and of rotating CTs) with the CONTRACTS
world (+ the player's grenades), his team's memory snapshot (both knowledge layers), his recent events, his team's
plan facts (planfacts.py), the Python features and the exported model's probabilities. World and
snapshot floats are rounded to 1e-4 first so both sides read identical inputs. Also checks that the dataset
features (vectorised over the round) equal the features rebuilt from these JSON inputs.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np

from . import constants as C
from . import decisions as D
from . import kcache
from . import knowledge as K
from . import labels as LB
from . import rounddata as R
from .fixtures import _round_world

OUT = C.ROOT / "tests" / "fixtures" / "decide_parity.json"


def _r(v):
    return round(v, 4) if isinstance(v, float) else v


def _round_snap(m):
    rr = lambda d: {k: _r(v) for k, v in d.items()}
    return dict(m, t=_r(m["t"]), enemies=[rr(e) for e in m["enemies"]], direct=[rr(q) for q in m["direct"]],
                dmg_pending=[rr(q) for q in m["dmg_pending"]])


def build(match="2762714ec0", n=120, seed=5):
    import torch
    model, mean, std, doc = D.load_export()
    rounds, kns = kcache.load(match)
    ex = D.match_extras(match)
    plans = D.match_plans(match, "val")
    rng = np.random.default_rng(seed)
    cases, max_ds = [], 0.0
    for ri in rng.choice(len(rounds), size=min(8, len(rounds)), replace=False):
        rd, kn = rounds[int(ri)], kns[int(ri)]
        lb = LB.round_labels(rd, kn)
        raws = []
        smp = D.round_samples(rd, kn, lb, ex, raw_out=raws, plan=plans[int(rd.round_idx)])
        mems = {s: K.round_memory(rd, kn, s) for s in ("T", "CT")}
        pool = []
        for (side, pid, ticks, sel, r) in raws:
            for q in np.nonzero(sel)[0]:
                pool.append((side, pid, int(ticks[q]), int(q), r))
        pick = list(rng.choice(len(pool), size=min(n // 8, len(pool)), replace=False))
        # plus up to 2 decisions of each plan phase in this round (T left for the site, T on it, CT rotating)
        for fld in ("T_left", "T_entered", "CT_rot"):
            ph = [k for k, (_, _, _, q, r) in enumerate(pool) if r[fld][q] > 0 and k not in pick]
            pick += [ph[int(i)] for i in rng.choice(len(ph), size=min(2, len(ph)), replace=False)] if ph else []
        for k in pick:
            side, pid, tick, q, r = pool[int(k)]
            i = tick - rd.start_tick
            j = int(np.nonzero(rd.pids == pid)[0][0])
            world = R.world_at(rd, i)
            for pl in world["players"]:
                if pl["pid"] == pid:
                    pl["utility"] = {k2: int(r["n_" + k2][q]) for k2 in ("flash", "smoke", "he", "molotov")}
            snap = K.memory_snapshot(rd, mems[side], i // (C.TICK_RATE // C.KNOWLEDGE_HZ), side)
            recent = {k2: (None if not np.isfinite(r[k2][q]) else float(r[k2][q])) for k2 in ("md_age", "md_dist", "kill_age", "hurt_age")}
            recent.update({k2: float(r[k2][q]) for k2 in ("hurt_dmg3", "smokes_near", "fires_near", "nades_near")})
            plan = {k2: (None if not np.isfinite(r[k2][q]) else float(r[k2][q])) for k2 in D.PLAN_FIELDS}
            x0, c0 = D.from_world(world, snap, side, pid, recent, plan)
            row = np.nonzero((smp["tick"] == tick) & (smp["pid"] == pid))[0]
            max_ds = max(max_ds, float(np.abs(smp["X"][row[0]] - x0).max()))
            w_r, s_r = _round_world(world), _round_snap(snap)
            for pl in w_r["players"]:
                if pl["pid"] == pid:
                    pl["utility"] = world["players"][j]["utility"]
            rec_r = {k2: _r(v) for k2, v in recent.items()}
            plan_r = {k2: _r(v) for k2, v in plan.items()}
            x, c = D.from_world(w_r, s_r, side, pid, rec_r, plan_r)
            with torch.no_grad():
                pr = torch.softmax(model(torch.from_numpy(((x[None] - mean) / std).astype(np.float32))), -1).numpy()[0]
            cases.append(dict(round_idx=rd.round_idx, tick=tick, side=side, pid=pid, contact=bool(c), world=w_r, memory=s_r,
                              recent=rec_r, plan=plan_r, features=np.round(x.astype(np.float64), 7).tolist(), probs=np.round(pr.astype(np.float64), 7).tolist()))
    assert max_ds < 1e-5, f"dataset features differ from world features by {max_ds}"
    txt = Path(D.EXPORT).read_text()
    return dict(model_sha256=hashlib.sha256(txt.encode()).hexdigest(), feature_version=D.FEATURE_VERSION,
                names=list(D.NAMES), dataset_vs_world_max_diff=max_ds, cases=cases,
                weapons_categories={k: v["category"] for k, v in C.weapons().items()})


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(OUT))
    args = ap.parse_args(argv)
    fx = build()
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    txt = json.dumps(fx, separators=(",", ":"))
    Path(args.out).write_text(txt)
    print(dict(out=args.out, bytes=len(txt), cases=len(fx["cases"]), contact=sum(c["contact"] for c in fx["cases"]),
               dataset_vs_world_max_diff=fx["dataset_vs_world_max_diff"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
