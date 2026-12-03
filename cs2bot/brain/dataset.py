"""Build brain training samples: one sample per (decision step at 8 Hz, team perspective).

  python -m cs2bot.brain.dataset                       # all 40 official 1k matches (train/val/test)
  python -m cs2bot.brain.dataset --limit 4 --splits train val    # a few matches per split (smoke)
  python -m cs2bot.brain.dataset --matches b622e9b30d 2762714ec0
  python -m cs2bot.brain.dataset --include-extra       # also the 200 'extra' matches (split 'extra', train-only)

Writes $CS2_BRAIN_DIR (default $CS2BOT_DATA/processed/brain)/features/<match_id>.npz (one per match) and manifest.json.
Matches already built with the current FEATURE_VERSION are skipped unless --force.

npz arrays (N samples): own [N,5,F_OWN] f32, enemy [N,5,F_EN] f32, glob [N,F_G] f32, own_mask/enemy_mask
[N,5] bool, own_alive [N,5] bool, own_pid/enemy_pid [N,5] int16; labels intent/move/look/survive [N,5] int8
(-1 = masked), win [N] int8, enemy_cells [N,5] int16 (32x32 grid cell of each living enemy, -1 if dead);
baselines move_prev/look_now [N,5] int8; meta round_idx [N] int16, tick [N] int32, side_T [N] bool.
"""
from __future__ import annotations

import argparse
import json
import os
import time
from pathlib import Path

import numpy as np

from cs2bot import paths
from cs2bot.data import load as L

from . import constants as C
from . import features as F
from . import knowledge as K
from . import labels as LB
from . import rounddata as R

OUT = paths.BRAIN_DIR


def side_samples(rd, kn: dict, lb: dict, side: str) -> dict:
    mem = K.round_memory(rd, kn, side)
    di = lb["di"]
    kd = di // (C.TICK_RATE // C.KNOWLEDGE_HZ)
    own_j, en_j = mem["own_j"], mem["enemy_j"]
    a = rd.a
    D = len(di)
    take = lambda name: a[name][di][:, own_j]
    o = dict(present=np.ones((D, 5)), x=take("pos_x"), y=take("pos_y"), z=take("pos_z"),
             vx=take("vel_x"), vy=take("vel_y"), vz=take("vel_z"), yaw=take("yaw"), pitch=take("pitch"),
             hp=take("health"), armor=take("armor_value"), helmet=take("has_helmet"),
             weapon_id=take("active_weapon_id"), alive=take("player_alive"), has_bomb=take("has_bomb"),
             has_defuser=take("has_defuser"), flash=take("flash"), ducking=take("ducking"), walking=take("walk"),
             scoped=take("is_scoped"), n_seen=mem["seen_by"][kd].sum(-1))
    vpos, _, _, vhp = K.memory_view_arrays(mem)
    o.update(ev_x=vpos[kd][..., 0], ev_y=vpos[kd][..., 1], ev_hp=vhp[kd])
    e = dict(present=np.ones((D, 5)), x=mem["pos"][kd, :, 0], y=mem["pos"][kd, :, 1], z=mem["pos"][kd, :, 2],
             t_info=mem["t"][kd], source=mem["source"][kd], dead=mem["dead"][kd],
             seen_now=mem["seen_by"][kd].any(1), hp=np.maximum(1.0, 100.0 - mem["dmg"][kd]))
    st = rd.bomb_state[di]
    planted_like = np.isin(st, [C.BOMB_STATES.index(s) for s in ("planted", "defused", "exploded")])
    site = 0 if rd.plant is None else {"A": 1, "B": 2}.get(rd.plant["site"], 0)
    g = dict(t=di / C.TICK_RATE, side_T=np.full(D, 1.0 if side == "T" else 0.0), bomb_state=st,
             bomb_x=rd.bomb_pos[di, 0], bomb_y=rd.bomb_pos[di, 1], bomb_z=rd.bomb_pos[di, 2],
             site=np.where(planted_like, site, 0),
             planted_t=np.full(D, ((rd.plant["tick"] - rd.start_tick) / C.TICK_RATE) if rd.plant else 0.0),
             enemies_alive=mem["enemies_alive"][kd])
    own, en, gl = F.build(o, e, g)
    i8 = lambda x: np.asarray(x).astype(np.int8)
    return dict(
        own=own, enemy=en, glob=gl, own_mask=np.ones((D, 5), bool), enemy_mask=np.ones((D, 5), bool),
        own_alive=o["alive"].astype(bool),
        own_pid=rd.pids[own_j][None].repeat(D, 0).astype(np.int16), enemy_pid=rd.pids[en_j][None].repeat(D, 0).astype(np.int16),
        intent=i8(lb["intent"][:, own_j]), move=i8(lb["move"][:, own_j]), look=i8(lb["look"][:, own_j]),
        survive=i8(lb["survive"][:, own_j]), win=np.full(D, lb["win"][side], dtype=np.int8),
        enemy_cells=lb["cells"][:, en_j].astype(np.int16),
        move_prev=i8(lb["move_prev"][:, own_j]), look_now=i8(lb["look_now"][:, own_j]),
        round_idx=np.full(D, rd.round_idx, dtype=np.int16), tick=(rd.start_tick + di).astype(np.int32),
        side_T=np.full(D, side == "T"),
    )


def build_match(mid: str, threads: int = 2) -> dict:
    parts = []
    for rd in R.load_match(mid):
        kn = K.round_knowledge(rd, threads=threads)
        lb = LB.round_labels(rd, kn)
        for side in ("T", "CT"):
            parts.append(side_samples(rd, kn, lb, side))
    if not parts:
        return {}
    return {k: np.concatenate([p[k] for p in parts]) for k in parts[0]}


def match_list(splits, limit=None, matches=None, include_extra=False):
    lm = L.list_matches()
    if matches:
        lm = lm[lm.match_id.isin(matches)]
        return list(zip(lm.match_id, lm.split))
    out = []
    want = list(splits) + (["extra"] if include_extra else [])
    for s in want:
        ids = lm[lm.split == s].match_id.tolist()
        if limit:
            ids = ids[:limit]
        out += [(m, s) for m in ids]
    return out


def load_manifest(out: Path = OUT) -> dict:
    p = out / "manifest.json"
    return json.loads(p.read_text()) if p.exists() else {"feature_version": C.FEATURE_VERSION, "knowledge_version": C.KNOWLEDGE_VERSION, "matches": {}}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--splits", nargs="+", default=["train", "val", "test"])
    ap.add_argument("--limit", type=int, default=None, help="at most this many matches per split")
    ap.add_argument("--matches", nargs="*", default=None, help="explicit match ids (overrides --splits/--limit)")
    ap.add_argument("--include-extra", action="store_true", help="also build the 200 extra matches (off by default)")
    ap.add_argument("--out", default=str(OUT))
    ap.add_argument("--threads", type=int, default=2, help="awpy LOS threads")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args(argv)
    out = Path(args.out)
    (out / "features").mkdir(parents=True, exist_ok=True)
    man = load_manifest(out)
    if man.get("feature_version") != C.FEATURE_VERSION or man.get("knowledge_version", 1) != C.KNOWLEDGE_VERSION:
        man = {"feature_version": C.FEATURE_VERSION, "knowledge_version": C.KNOWLEDGE_VERSION, "matches": {}}
    todo = match_list(args.splits, args.limit, args.matches, args.include_extra)
    print(f"{len(todo)} matches -> {out}", flush=True)
    for mid, split in todo:
        f = out / "features" / f"{mid}.npz"
        if not args.force and f.exists() and mid in man["matches"]:
            print(f"skip {mid} (built)", flush=True)
            continue
        t0 = time.time()
        d = build_match(mid, args.threads)
        if not d:
            print(f"{mid}: no usable rounds", flush=True)
            man["matches"][mid] = dict(split=split, n=0, rounds=0, file=None)
            continue
        np.savez(f, **d)
        man["matches"][mid] = dict(split=split, n=int(len(d["tick"])), rounds=int(len(np.unique(d["round_idx"]))),
                                   file=f"features/{mid}.npz", bytes=f.stat().st_size, seconds=round(time.time() - t0, 1))
        (out / "manifest.json").write_text(json.dumps(man, indent=1))
        print(f"{mid} [{split}] {man['matches'][mid]}", flush=True)
    (out / "manifest.json").write_text(json.dumps(man, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
