"""Generate LOS parity cases (random nav-area point pairs at eye height) and awpy's answers.

    python -m cs2bot.assets.make_los_cases [n=20000] [out=$CS2BOT_DATA/los_cases.json]
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import numpy as np

from cs2bot import paths

paths.set_awpy_env()
ROOT = Path(__file__).resolve().parents[2]
VERSION = 2000951


def sample_points(areas, area_idx, rng):
    """Random point on each chosen area (triangle fan, barycentric, z interpolated) + 64 eye height, on a 0.25 grid."""
    pts = np.zeros((len(area_idx), 3))
    for k, i in enumerate(area_idx):
        poly = np.array(areas[i]["poly"])
        n = len(poly)
        tris = [(0, j, j + 1) for j in range(1, n - 1)]
        w = []
        for a, b, c in tris:
            e1, e2 = poly[b, :2] - poly[a, :2], poly[c, :2] - poly[a, :2]
            w.append(abs(e1[0] * e2[1] - e1[1] * e2[0]) + 1e-9)
        a, b, c = tris[rng.choice(len(tris), p=np.array(w) / sum(w))]
        r1, r2 = rng.random(), rng.random()
        if r1 + r2 > 1:
            r1, r2 = 1 - r1, 1 - r2
        p = poly[a] + r1 * (poly[b] - poly[a]) + r2 * (poly[c] - poly[a])
        pts[k] = p
    pts[:, 2] += 64.0
    return np.round(pts * 4) / 4


def main(argv=None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description="Generate LOS parity cases (random nav points + awpy answers) for tests/los_parity.mjs.")
    ap.add_argument("n", nargs="?", type=int, default=20000, help="number of cases (default 20000)")
    ap.add_argument("out", nargs="?", default=str(paths.LOS_CASES), help="output file (default $CS2BOT_DATA/los_cases.json)")
    args = ap.parse_args(argv)
    from awpy import VisibilityChecker
    n, out = args.n, Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(12345)
    areas = json.loads((ROOT / "web/assets/de_dust2/nav.json").read_text())["areas"]
    cen = np.array([a["c"] for a in areas])
    def shoelace(poly):
        q = np.array(poly)[:, :2]
        return abs(np.dot(q[:, 0], np.roll(q[:, 1], -1)) - np.dot(q[:, 1], np.roll(q[:, 0], -1))) / 2

    size = np.array([max(1.0, shoelace(a["poly"])) for a in areas])
    p = size / size.sum()
    ia = rng.choice(len(areas), n, p=p)
    ib = np.empty(n, dtype=int)
    near = rng.random(n) < 0.5
    for k in range(n):
        if near[k]:
            d = np.linalg.norm(cen[:, :2] - cen[ia[k], :2], axis=1)
            cand = np.nonzero(d < 700)[0]
            ib[k] = rng.choice(cand)
        else:
            ib[k] = rng.choice(len(areas), p=p)
    A, B = sample_points(areas, ia, rng), sample_points(areas, ib, rng)
    vc = VisibilityChecker("de_dust2", version=VERSION)
    vis = vc.is_visible_many(A, B).to_numpy()
    dist = np.linalg.norm(A - B, axis=1)
    out.write_text(json.dumps({"n": n, "map": "de_dust2", "awpy_version": VERSION,
                               "a": A.tolist(), "b": B.tolist(), "visible": vis.tolist()}))
    print(f"{n} cases -> {out}; visible {vis.mean():.3f}; near(<800u) {(dist < 800).sum()} far {(dist >= 800).sum()}; "
          f"visible near {vis[dist < 800].mean():.3f} far {vis[dist >= 800].mean():.3f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
