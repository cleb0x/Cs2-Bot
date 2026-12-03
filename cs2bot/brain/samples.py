"""Load the cached brain samples (dataset.py output) into memory, compute normalisation statistics and
iterate over batches."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import torch

from . import constants as C

INPUTS = ("own", "enemy", "glob", "own_mask", "enemy_mask")
LABELS = ("intent", "move", "look", "survive", "win", "enemy_cells", "own_alive", "move_prev", "look_now", "side_T", "tick", "round_idx")


def manifest(data_dir) -> dict:
    return json.loads((Path(data_dir) / "manifest.json").read_text())


def split_matches(data_dir, split, matches=None) -> list[str]:
    man = manifest(data_dir)
    if man.get("feature_version") != C.FEATURE_VERSION:
        raise SystemExit(f"{data_dir}: feature_version {man.get('feature_version')} != {C.FEATURE_VERSION}; rebuild with cs2bot.brain.dataset")
    if man.get("knowledge_version", 1) != C.KNOWLEDGE_VERSION:
        raise SystemExit(f"{data_dir}: knowledge_version {man.get('knowledge_version', 1)} != {C.KNOWLEDGE_VERSION} (perception rules changed); rebuild with cs2bot.brain.dataset")
    splits = [split] if isinstance(split, str) else list(split)
    out = [m for m, v in sorted(man["matches"].items()) if v["split"] in splits and v.get("file")]
    if matches:
        out = [m for m in out if m in set(matches)]
    return out


def load(data_dir, split, matches=None, max_samples=None, seed=0, max_matches=None) -> dict:
    mids = split_matches(data_dir, split, matches)
    if max_matches:
        mids = mids[:max_matches]
    # with max_samples, subsample every match by the same fraction while loading, so peak RAM stays
    # near the final size (needed for the 200 extra matches on a 16 GB machine)
    man = manifest(data_dir)["matches"]
    total = sum(man[m]["n"] for m in mids)
    frac = min(1.0, max_samples / total) if (max_samples and total) else 1.0
    rng = np.random.default_rng(seed)
    parts = []
    for mid in mids:
        z = np.load(Path(data_dir) / "features" / f"{mid}.npz")
        n = len(z["tick"])
        idx = np.sort(rng.choice(n, int(round(n * frac)), replace=False)) if frac < 1.0 else slice(None)
        d = {k: z[k][idx] for k in INPUTS + LABELS}
        d["match"] = np.full(len(d["tick"]), mids.index(mid), dtype=np.int16)
        parts.append(d)
    if not parts:
        raise SystemExit(f"no samples for split {split} in {data_dir}")
    out = {k: np.concatenate([p[k] for p in parts]) for k in parts[0]}
    out["match_ids"] = mids
    return out


def norm_stats(d: dict, std_floor: float = 0.1) -> dict:
    om, em = d["own_mask"], d["enemy_mask"]
    own = d["own"][om].astype(np.float64)
    en = d["enemy"][em].astype(np.float64)
    g = d["glob"].astype(np.float64)
    st = {}
    for name, x in (("own", own), ("en", en), ("g", g)):
        st[f"mean_{name}"] = x.mean(0).astype(np.float32)
        st[f"std_{name}"] = np.maximum(x.std(0), std_floor).astype(np.float32)
    return st


def class_freq(labels: np.ndarray, n: int) -> np.ndarray:
    lab = labels[labels >= 0].astype(np.int64)
    return np.bincount(lab, minlength=n).astype(np.float64)


def to_torch(d: dict, idx, device) -> dict:
    b = {}
    for k in ("own", "enemy", "glob"):
        b[k] = torch.from_numpy(d[k][idx]).to(device, non_blocking=True)
    for k in ("own_mask", "enemy_mask", "own_alive"):
        b[k] = torch.from_numpy(d[k][idx]).to(device)
    for k in ("intent", "move", "look", "survive", "win", "enemy_cells"):
        b[k] = torch.from_numpy(d[k][idx].astype(np.int64)).to(device)
    return b


def grid_target(cells: torch.Tensor, n_cells: int = C.GRID_N * C.GRID_N):
    """cells [B,5] (-1 = dead) -> (target distribution [B, n_cells], valid [B])."""
    B = cells.shape[0]
    valid_cell = cells >= 0
    tgt = torch.zeros(B, n_cells, device=cells.device)
    tgt.scatter_add_(1, cells.clamp(min=0), valid_cell.float())
    cnt = valid_cell.sum(1)
    return tgt / cnt.clamp(min=1)[:, None], cnt > 0
