"""Cached per-round raw perception (seen pairs, clear lines, sounds) for the measurement and decision builders.

`knowledge.round_knowledge` costs about 6 s per match (awpy line-of-sight). The comms measurement
(cs2bot/stats/build_comms.py) and the decision dataset (cs2bot/brain/decisions.py) both need it for all 40
annotated matches, so the expensive part (seen, clear line of sight, sound lists) is stored once per match in
$CS2_DECISIONS_DIR (default $CS2_PROCESSED/decisions)/kn/<match>.pkl (bit-packed, about 1 MB per match) and the cheap
derived arrays are rebuilt from the round.
"""
from __future__ import annotations

import os
import pickle
from pathlib import Path

import numpy as np

from cs2bot import paths

from . import constants as C
from . import knowledge as K
from . import rounddata as R

# working dir of the callout measurement and the decision model (caches, samples, runs); not in git
DECISIONS_DIR = Path(os.environ["CS2_DECISIONS_DIR"]).expanduser() if os.environ.get("CS2_DECISIONS_DIR") else paths.PROCESSED / "decisions"
CACHE = DECISIONS_DIR / "kn"
VERSION = 3     # 2: rebuilt with the loader fixes of PR #16 (recovered rounds, phantom players); 3: blind observers see nobody


def _pack(b: np.ndarray):
    return (b.shape, np.packbits(b.astype(bool).ravel()))


def _unpack(t):
    shape, bits = t
    n = int(np.prod(shape))
    return np.unpackbits(bits, count=n).astype(bool).reshape(shape)


def load(match_id: str, threads: int = 2, use_cache: bool = True):
    """(rounds, [kn per round]) with kn as knowledge.round_knowledge returns it (seen, los, sounds, heard,
    heard_pos, alive, P, idx; fov / los_static are not kept)."""
    rounds = R.load_match(match_id)
    f = CACHE / f"{match_id}.pkl"
    raw = None
    if use_cache and f.exists():
        try:
            raw = pickle.loads(f.read_bytes())
            if raw.get("version") != VERSION or len(raw["rounds"]) != len(rounds):
                raw = None
        except Exception:
            raw = None
    if raw is None:
        raw = {"version": VERSION, "rounds": []}
        for rd in rounds:
            kn = K.round_knowledge(rd, threads=threads)
            raw["rounds"].append(dict(round_idx=rd.round_idx, seen=_pack(kn["seen"]), los=_pack(kn["los"]),
                                      sounds=kn["sounds"]))
        CACHE.mkdir(parents=True, exist_ok=True)
        f.write_bytes(pickle.dumps(raw, protocol=5))
    kns = []
    for rd, r in zip(rounds, raw["rounds"]):
        assert r["round_idx"] == rd.round_idx
        kns.append(rebuild(rd, _unpack(r["seen"]), _unpack(r["los"]), r["sounds"]))
    return rounds, kns


def rebuild(rd, seen, los, sounds) -> dict:
    """The round_knowledge dict from the cached parts (same values as knowledge.round_knowledge)."""
    step = C.TICK_RATE // C.KNOWLEDGE_HZ
    a = rd.a
    idx = np.arange(0, rd.n, step)
    P = np.stack([a["pos_x"], a["pos_y"], a["pos_z"]], -1)[idx]
    alive = a["player_alive"][idx]
    heard, heard_pos = K.side_hearing(rd, idx, alive, P, sounds)
    return dict(idx=idx, seen=seen, los=los, sounds=sounds, heard=heard, heard_pos=heard_pos, alive=alive, P=P,
                hurts=K.step_hurts(rd, idx))
