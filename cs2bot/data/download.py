"""Download the de_dust2 Parquet data from ArnieRamesh/CounterStrike-Dataset (CC BY-NC 4.0).

Only per-match label/annotation Parquet files are fetched (never video, shards, poses,
cameras, masks or depth).

    python -m cs2bot.data.download --out /home/user/cs2-data/hf --extra 200
"""
from __future__ import annotations

import argparse
import json
import os
from concurrent.futures import ThreadPoolExecutor

import pandas as pd
from huggingface_hub import HfApi, hf_hub_download

REPO = "ArnieRamesh/CounterStrike-Dataset"
MAP = "de_dust2"
META_FILES = [
    "metadata/matches.parquet", "metadata/rounds.parquet", "metadata/clips.parquet",
    "releases/1k/matches.parquet", "releases/1k/train.parquet",
    "releases/1k/val.parquet", "releases/1k/test.parquet",
]
LABELS = ["states", "actions", "events"]


def _get(rel: str, out: str) -> str:
    dest = os.path.join(out, rel)
    if os.path.exists(dest) and os.path.getsize(dest) > 0:
        return dest
    return hf_hub_download(REPO, rel, repo_type="dataset", local_dir=out)


def list_all_dust2_matches() -> list[str]:
    api = HfApi()
    ids = []
    for e in api.list_repo_tree(REPO, path_in_repo=f"labels/map={MAP}", repo_type="dataset"):
        name = e.path.rsplit("/", 1)[-1]
        if name.startswith("match="):
            ids.append(name[len("match="):])
    return sorted(ids)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="/home/user/cs2-data/hf")
    ap.add_argument("--extra", type=int, default=0, help="extra non-1k Dust2 matches (first N by sorted id)")
    ap.add_argument("--threads", type=int, default=4)
    a = ap.parse_args(argv)
    os.makedirs(a.out, exist_ok=True)

    for f in META_FILES:
        _get(f, a.out)
    meta = pd.read_parquet(os.path.join(a.out, "releases/1k/matches.parquet"))
    mm = pd.read_parquet(os.path.join(a.out, "metadata/matches.parquet"))
    dust = set(mm[mm["map"] == MAP].match_id)
    core = meta[meta.match_id.isin(dust)][["match_id", "split"]].sort_values("match_id")
    print("1k dust2 matches:", len(core), core.split.value_counts().to_dict())

    tasks = []
    for mid in core.match_id:
        for n in LABELS:
            tasks.append(f"labels/map={MAP}/match={mid}/{n}.parquet")
        tasks.append(f"annotations/map={MAP}/match={mid}/visibility.parquet")

    extra_ids = []
    if a.extra > 0:
        in_release = set(meta.match_id) | set(mm.match_id)
        extra_ids = [m for m in list_all_dust2_matches() if m not in in_release][: a.extra]
        for mid in extra_ids:
            for n in LABELS:
                tasks.append(f"labels/map={MAP}/match={mid}/{n}.parquet")
    print(f"{len(tasks)} files to ensure ({len(extra_ids)} extra matches)")

    done = 0
    with ThreadPoolExecutor(a.threads) as ex:
        for _ in ex.map(lambda r: _get(r, a.out), tasks):
            done += 1
            if done % 50 == 0:
                print(f"  {done}/{len(tasks)}", flush=True)

    with open(os.path.join(a.out, "extra_matches.json"), "w") as f:
        json.dump(extra_ids, f)
    total = sum(os.path.getsize(os.path.join(d, x)) for d, _, fs in os.walk(a.out) for x in fs)
    print(f"done. total size on disk: {total/1e9:.3f} GB")


if __name__ == "__main__":
    main()
