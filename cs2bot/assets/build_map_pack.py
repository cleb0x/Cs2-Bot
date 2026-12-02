"""Build the de_dust2 asset pack under web/assets/de_dust2/ from awpy map data.

    python -m cs2bot.assets.build_map_pack

Outputs: radar.png, geometry.bin, nav.json, map.json and docs/img/map_pack_check.png.
Needs a small sample of dataset matches (states.parquet) in $CS2BOT_DATA/hf-sample/
(downloaded on demand by `ensure_sample`).
"""
from __future__ import annotations

import glob
import json
import os
import shutil
import sys
from collections import Counter
from pathlib import Path

import numpy as np

from cs2bot import paths
from cs2bot.attribution import ATTRIBUTION

paths.set_awpy_env()

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "web" / "assets" / "de_dust2"
VERSION = 2000951
MAP = "de_dust2"
SAMPLE_DIR = paths.HF_SAMPLE_DIR
REPO = "ArnieRamesh/CounterStrike-Dataset"
SAMPLE_IDX = (0, 400, 800, 1200, 1600)  # indices into the sorted list of de_dust2 match folders
POS_X, POS_Y, SCALE = -2476.0, 3239.0, 4.4


def ensure_sample() -> list[str]:
    files = sorted(glob.glob(str(SAMPLE_DIR / "labels/map=de_dust2/match=*/states.parquet")))
    if len(files) >= 5:
        return files
    from huggingface_hub import HfApi, hf_hub_download
    from cs2bot.data.download import REVISION
    items = sorted(i.path for i in HfApi().list_repo_tree(REPO, path_in_repo="labels/map=de_dust2", repo_type="dataset", revision=REVISION))
    for idx in SAMPLE_IDX:
        hf_hub_download(REPO, items[idx] + "/states.parquet", repo_type="dataset", local_dir=str(SAMPLE_DIR), revision=REVISION)
    return sorted(glob.glob(str(SAMPLE_DIR / "labels/map=de_dust2/match=*/states.parquet")))


def load_positions(files: list[str]):
    import pandas as pd
    cols = ["tick", "player_id", "round_idx", "pos_x", "pos_y", "pos_z", "last_place_name", "team_num", "player_alive"]
    frames = []
    for f in files:
        d = pd.read_parquet(f, columns=cols)
        d["match"] = Path(f).parent.name.split("=")[1]
        frames.append(d)
    return pd.concat(frames, ignore_index=True)


def convex_hull(pts: np.ndarray) -> np.ndarray:
    from scipy.spatial import ConvexHull
    h = ConvexHull(pts)
    return pts[h.vertices]  # counter-clockwise


def assign_areas(areas: list[dict], px: np.ndarray, py: np.ndarray, pz: np.ndarray, zpad: float = 25.0) -> np.ndarray:
    """For each point return the index of the containing nav area (2D point-in-polygon + z tolerance), or -1."""
    from matplotlib.path import Path as MPath
    best = np.full(len(px), -1, dtype=np.int32)
    bestdz = np.full(len(px), np.inf)
    for i, a in enumerate(areas):
        poly = np.array(a["poly"])
        m = ((px >= poly[:, 0].min()) & (px <= poly[:, 0].max()) & (py >= poly[:, 1].min()) & (py <= poly[:, 1].max())
             & (pz >= poly[:, 2].min() - zpad) & (pz <= poly[:, 2].max() + zpad))
        idx = np.nonzero(m)[0]
        if not len(idx):
            continue
        inside = MPath(poly[:, :2]).contains_points(np.c_[px[idx], py[idx]])
        idx = idx[inside]
        if not len(idx):
            continue
        # plane height at the point: use the mean z of corners (areas are near-planar); good enough for picking between levels
        dz = np.abs(pz[idx] - poly[:, 2].mean())
        better = dz < bestdz[idx]
        sel = idx[better]
        best[sel] = i
        bestdz[sel] = dz[better]
    return best


def cluster_spawns(pts: np.ndarray, radius: float = 20.0, min_count: int = 3) -> list[list[float]]:
    """Greedy clustering; return cluster means for clusters seen at least `min_count` times."""
    left = list(range(len(pts)))
    clusters = []
    while left:
        c = pts[left[0]]
        for _ in range(3):
            d = np.linalg.norm(pts[left, :2] - c[:2], axis=1)
            members = [left[i] for i in np.nonzero(d <= radius)[0]]
            c = pts[members].mean(axis=0)
        clusters.append((len(members), c))
        s = set(members)
        left = [i for i in left if i not in s]
    clusters = [c for n, c in sorted(clusters, key=lambda t: -t[0]) if n >= min_count]
    return [[round(float(v), 1) for v in c] for c in clusters]


def main(argv=None) -> int:
    import argparse
    argparse.ArgumentParser(
        description="Rebuild web/assets/de_dust2 (radar, geometry, nav, map.json) from awpy-data ($AWPY_DATA_DIR) and a dataset sample."
    ).parse_args(argv)
    from awpy import NavMesh
    OUT.mkdir(parents=True, exist_ok=True)
    data_dir = Path(os.environ["AWPY_DATA_DIR"]) / str(VERSION)
    shutil.copyfile(data_dir / "radars" / f"{MAP}.png", OUT / "radar.png")
    shutil.copyfile(data_dir / "geometry" / f"{MAP}.mesh", OUT / "geometry.bin")
    md = json.loads((data_dir / "map_data.json").read_text())[MAP]
    assert (md["pos_x"], md["pos_y"], md["scale"]) == (POS_X, POS_Y, SCALE), md

    nav = NavMesh(MAP, version=VERSION)
    areas = []
    for aid in nav.areas["area_id"]:
        a = nav.area(int(aid))
        areas.append({"id": int(aid), "poly": [[round(v, 1) for v in c] for c in a["corners"]],
                      "c": [round(v, 1) for v in a["centroid"]], "conn": sorted(int(x) for x in a["connections"]),
                      "place": ""})

    df = load_positions(ensure_sample())
    alive = df[df.player_alive.fillna(False).astype(bool)]
    sub = alive[alive.tick % 8 == 0]
    sub = sub[sub.last_place_name.notna() & (sub.last_place_name != "")]
    px, py, pz = (sub[c].to_numpy(dtype=float) for c in ("pos_x", "pos_y", "pos_z"))
    place = sub.last_place_name.to_numpy()
    owner = assign_areas(areas, px, py, pz)
    votes: dict[int, Counter] = {}
    for o, p in zip(owner, place):
        if o >= 0:
            votes.setdefault(int(o), Counter())[p] += 1
    for i, c in votes.items():
        areas[i]["place"] = c.most_common(1)[0][0]
    n_labeled = sum(1 for a in areas if a["place"])

    # propagate labels to unvisited areas from neighbours (majority of labelled neighbours) so the whole mesh is labelled
    idx = {a["id"]: a for a in areas}
    unlabeled0 = len(areas) - n_labeled
    for _ in range(3):
        upd = {}
        for a in areas:
            if a["place"]:
                continue
            c = Counter(idx[n]["place"] for n in a["conn"] if n in idx and idx[n]["place"])
            if c:
                upd[a["id"]] = c.most_common(1)[0][0]
        if not upd:
            break
        for k, v in upd.items():
            idx[k]["place"] = v
            idx[k]["inferred"] = True
    # keep contract shape: "inferred" flag is an extra optional key (documented in docs/ASSETS.md)

    # place anchors: median position of players per place
    places = {}
    for name, g in sub.groupby("last_place_name"):
        places[name] = [round(float(g.pos_x.median()), 1), round(float(g.pos_y.median()), 1)]

    # spawns: positions at the first tick of each round (per match), per team
    first = alive.sort_values("tick").groupby(["match", "round_idx", "player_id"], sort=False).head(1)
    spawns = {}
    for team, num in (("T", 2), ("CT", 3)):
        t = first[first.team_num == num]
        pts = t[["pos_x", "pos_y", "pos_z"]].to_numpy(dtype=float)
        spawns[team] = cluster_spawns(pts)
    n_first = {k: int((first.team_num == v).sum()) for k, v in (("T", 2), ("CT", 3))}

    # bombsite polygons: convex hull of corners of areas labelled by observed (non-inferred) majority
    sites = {}
    for key, pl in (("A", "BombsiteA"), ("B", "BombsiteB")):
        pts = np.array([c[:2] for a in areas if a["place"] == pl and not a.get("inferred") for c in a["poly"]])
        sites[key] = {"poly": [[round(float(x), 1), round(float(y), 1)] for x, y in convex_hull(pts)]}

    allc = np.array([c for a in areas for c in a["poly"]])
    bounds = {"xmin": float(allc[:, 0].min()), "xmax": float(allc[:, 0].max()), "ymin": float(allc[:, 1].min()),
              "ymax": float(allc[:, 1].max()), "zmin": float(allc[:, 2].min()), "zmax": float(allc[:, 2].max())}
    mp = {"name": MAP, "radar": "radar.png", "size": 1024, "pos_x": POS_X, "pos_y": POS_Y, "scale": SCALE,
          "bounds": bounds, "spawns": spawns, "bombsites": sites, "places": places}
    mp.update(ATTRIBUTION)
    (OUT / "map.json").write_text(json.dumps(mp, indent=1) + "\n")
    (OUT / "nav.json").write_text(json.dumps({"version": 1, "areas": areas}, separators=(",", ":")) + "\n")
    stats = {"areas": len(areas), "labelled_observed": n_labeled, "unlabelled_before_propagation": unlabeled0,
             "labelled_final": sum(1 for a in areas if a["place"]), "points_used": int(len(sub)),
             "first_tick_positions": n_first, "spawn_counts": {k: len(v) for k, v in spawns.items()}}
    print(json.dumps(stats))
    render_check(mp, areas)
    return 0


def render_check(mp: dict, areas: list[dict]) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.patches import Polygon
    from PIL import Image
    img = Image.open(OUT / "radar.png")
    names = sorted({a["place"] for a in areas if a["place"]})
    cmap = plt.get_cmap("tab20")
    col = {n: cmap(i % 20) for i, n in enumerate(names)}
    tp = lambda x, y: ((x - POS_X) / SCALE, (POS_Y - y) / SCALE)  # noqa: E731
    fig, ax = plt.subplots(figsize=(12, 12), dpi=100)
    ax.imshow(img)
    for a in areas:
        pts = [tp(c[0], c[1]) for c in a["poly"]]
        ax.add_patch(Polygon(pts, closed=True, fc=col.get(a["place"], (0.5, 0.5, 0.5, 1)) if a["place"] else (0.5, 0.5, 0.5, 1),
                             ec=(0, 0, 0, 0.35), lw=0.3, alpha=0.45 if not a.get("inferred") else 0.2))
    for n, (x, y) in mp["places"].items():
        u, v = tp(x, y)
        ax.text(u, v, n, fontsize=8, ha="center", va="center", color="white",
                bbox=dict(boxstyle="round,pad=0.15", fc="black", ec="none", alpha=0.65))
    for team, c in (("T", "orange"), ("CT", "cyan")):
        for x, y, _ in mp["spawns"][team]:
            u, v = tp(x, y)
            ax.plot(u, v, "o", mfc=c, mec="black", ms=7)
    for k, s in mp["bombsites"].items():
        pts = [tp(x, y) for x, y in s["poly"]]
        ax.add_patch(Polygon(pts, closed=True, fc="none", ec="red", lw=2))
        cu, cv = np.mean(pts, axis=0)
        ax.text(cu, cv - 18, "Site " + k, color="red", fontsize=14, ha="center", weight="bold")
    ax.set_xlim(0, 1024)
    ax.set_ylim(1024, 0)
    ax.axis("off")
    ax.set_title("de_dust2 map pack check: nav areas by place, spawns (orange T / cyan CT), bombsite outlines (red)")
    p = ROOT / "docs" / "img" / "map_pack_check.png"
    p.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(p, bbox_inches="tight", dpi=100)


if __name__ == "__main__":
    sys.exit(main())
