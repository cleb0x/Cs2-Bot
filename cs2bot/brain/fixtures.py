"""Dump the Python <-> JS parity fixture (tests/fixtures/brain_parity.json, used by tests/brain_parity.mjs).

  python -m cs2bot.brain.fixtures            # after exporting web/data/brain/model.json

Contents (all from a real val match):
  decisions      ~50 recorded decision inputs (world + team-memory snapshot + side) with the Python feature
                 vectors and the PyTorch outputs (logits) of the exported model
  memory_replay  10 s of 16 Hz knowledge steps (world, seenPairs, sounds) for both teams, with the Python
                 TeamMemory snapshots every 8 steps and the expected footstep sounds per step
  seen_cases     observer/target pairs (some behind smokes, some with a flash-blinded observer) with the Python seen()
                 answer (awpy LOS)
  constants      constants.as_dict() (the JS copies must be equal); blind: the blind rule's constants (knowledge.js BLIND)
World floats are rounded to 1e-4 before anything is computed from them, so both sides read identical inputs.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
import torch

from . import constants as C
from . import features as F
from . import knowledge as K
from . import labels as LB
from . import rounddata as R
from .dataset import side_samples
from .export import load_model_json

DEFAULT_OUT = C.ROOT / "tests" / "fixtures" / "brain_parity.json"


def _round_world(w: dict) -> dict:
    def r(v):
        return round(v, 4) if isinstance(v, float) else v
    out = dict(t=r(w["t"]), bomb={k: r(v) for k, v in w["bomb"].items()},
               players=[{k: r(v) for k, v in p.items()} for p in w["players"]])
    return out


def _round_mem(m: dict) -> dict:
    r = lambda v: round(v, 4) if isinstance(v, float) else v
    return dict(m, t=r(m["t"]), enemies=[{k: r(v) for k, v in e.items()} for e in m["enemies"]],
                direct=[{k: r(v) for k, v in q.items()} for q in m.get("direct", [])],
                dmg_pending=[{k: r(v) for k, v in q.items()} for q in m.get("dmg_pending", [])])


def _f(a, nd=7):
    return np.round(np.asarray(a, dtype=np.float64), nd).tolist()


@torch.no_grad()
def model_outputs(model, fx) -> dict:
    t = lambda a: torch.from_numpy(np.asarray(a))[None]
    o = model(t(fx["own"]), t(fx["enemy"]), t(fx["glob"]), t(fx["own_mask"]), t(fx["enemy_mask"]))
    return dict(intent=_f(o["intent"][0], 6), move=_f(o["move"][0], 6), look=_f(o["look"][0], 6),
                survive=_f(o["survive"][0], 6), win=round(float(o["win"][0]), 6), grid=_f(o["grid"][0], 5))


def pick_decisions(rounds, n=50, seed=7):
    rng = np.random.default_rng(seed)
    cands = []
    for ri, rd in enumerate(rounds):
        kn = K.round_knowledge(rd)
        lb = LB.round_labels(rd, kn)
        mems = {s: K.round_memory(rd, kn, s) for s in ("T", "CT")}
        for d, i in enumerate(lb["di"]):
            k = i // (C.TICK_RATE // C.KNOWLEDGE_HZ)
            for s in ("T", "CT"):
                m = mems[s]
                tags = []
                if rd.bomb_state[i] == C.BOMB_STATES.index("planted"):
                    tags.append("planted")
                if m["seen_by"][k].any():
                    tags.append("seen")
                if (~rd.a["player_alive"][i][m["own_j"]]).any():
                    tags.append("own_dead")
                if (m["source"][k] == C.SOURCE_HEARD).any():
                    tags.append("heard")
                cands.append((ri, d, int(i), int(k), s, tuple(tags)))
    out = []
    for tag, cnt in (("planted", 10), ("seen", 10), ("own_dead", 8), ("heard", 8)):
        pool = [c for c in cands if tag in c[5] and c not in out]
        for q in rng.choice(len(pool), size=min(cnt, len(pool)), replace=False):
            out.append(pool[q])
    pool = [c for c in cands if c not in out]
    for q in rng.choice(len(pool), size=n - len(out), replace=False):
        out.append(pool[q])
    return out


def build(model_path: Path, match: str = "2762714ec0", n: int = 50) -> dict:
    model, doc = load_model_json(model_path)
    txt = Path(model_path).read_text()
    rounds = R.load_match(match)
    picks = pick_decisions(rounds, n)
    decisions = []
    cache = {}
    max_ds_diff = 0.0
    for ri, d, i, k, side, tags in picks:
        rd = rounds[ri]
        if ri not in cache:
            kn = K.round_knowledge(rd)
            cache[ri] = (kn, LB.round_labels(rd, kn))
        kn, lb = cache[ri]
        mem = K.round_memory(rd, kn, side)
        snap = K.memory_snapshot(rd, mem, k, side)
        world = R.world_at(rd, i)
        # the dataset path and the per-sample path must agree on the unrounded inputs
        ds = side_samples(rd, kn, dict(lb, di=lb["di"][d:d + 1], intent=lb["intent"][d:d + 1], move=lb["move"][d:d + 1],
                                       look=lb["look"][d:d + 1], survive=lb["survive"][d:d + 1], cells=lb["cells"][d:d + 1],
                                       move_prev=lb["move_prev"][d:d + 1], look_now=lb["look_now"][d:d + 1]), side)
        fx0 = F.from_world(world, snap, side)
        for a, b in (("own", "own"), ("enemy", "enemy"), ("glob", "glob")):
            max_ds_diff = max(max_ds_diff, float(np.abs(ds[a][0] - fx0[b]).max()))
        world_r, snap_r = _round_world(world), _round_mem(snap)
        fx = F.from_world(world_r, snap_r, side)
        decisions.append(dict(match=rd.match_id, round_idx=rd.round_idx, tick=rd.start_tick + i, side=side, tags=list(tags),
                              world=world_r, memory=snap_r,
                              features=dict(own=_f(fx["own"]), enemy=_f(fx["enemy"]), glob=_f(fx["glob"]),
                                            own_mask=fx["own_mask"].astype(int).tolist(), enemy_mask=fx["enemy_mask"].astype(int).tolist(),
                                            own_pids=fx["own_pids"], enemy_pids=fx["enemy_pids"]),
                              outputs=model_outputs(model, fx)))
    assert max_ds_diff < 1e-6, f"dataset features differ from from_world features by {max_ds_diff}"
    # ---- memory replay: the 10 s window with the most knowledge events
    best = None
    for ri, rd in enumerate(rounds):
        kn = cache[ri][0] if ri in cache else K.round_knowledge(rd)
        if "hurts" not in kn:
            kn["hurts"] = K.step_hurts(rd, kn["idx"])
        ev = kn["seen"].any((1, 2)).astype(int) + np.array([len(s) > 0 for s in kn["sounds"]]) + 4 * np.array([len(h) for h in kn["hurts"]])
        L = 128
        if len(ev) <= L:
            continue
        cs = np.convolve(ev, np.ones(L), "valid")
        k0 = int(np.argmax(cs))
        if best is None or cs[k0] > best[0]:
            best = (cs[k0], ri, k0, kn)
    _, ri, k0, kn = best
    rd = rounds[ri]
    mems = {s: K.TeamMemory(s) for s in ("T", "CT")}
    steps = []
    for k in range(k0, k0 + 128):
        w = _round_world(R.world_at(rd, int(kn["idx"][k])))
        pairs, sounds, hurts = K.step_inputs(rd, kn, k)
        sounds = [{kk: (round(v, 4) if isinstance(v, float) else v) for kk, v in s.items()} for s in sounds]
        for s in ("T", "CT"):
            mems[s].update(w, pairs, sounds, hurts)
        rec = dict(world=w, seen_pairs=pairs, sounds=sounds, hurts=hurts,
                   footsteps=[s["pid"] for s in K.footstep_sounds(w)])
        if (k - k0) % 8 == 7:
            rec["snapshots"] = {s: _round_mem(mems[s].snapshot()) for s in ("T", "CT")}
        steps.append(rec)
    # ---- seen cases (awpy LOS): visible, not visible, and blocked only by a smoke
    rng = np.random.default_rng(3)
    want = dict(pos=120, neg=120, smoke=40)
    got = {k: [] for k in want}
    for _ in range(4000):
        if all(len(got[k]) >= want[k] for k in want):
            break
        rd = rounds[int(rng.integers(0, len(rounds)))]
        i = int(rng.integers(0, rd.end_tick - rd.start_tick))
        w = _round_world(R.world_at(rd, i))
        smokes = [[round(v, 4) for v in s_[:3]] for s_ in R.active_smokes(rd, rd.start_tick + i)]
        ps = w["players"]
        pairs = [(o, e) for o in ps for e in ps if o["team"] != e["team"] and o["alive"] and e["alive"]
                 and np.hypot(o["x"] - e["x"], o["y"] - e["y"]) < 2500]
        if not pairs:
            continue
        o, e = pairs[int(rng.integers(0, len(pairs)))]
        if rng.random() < 0.7:   # aim at the target, as a player checking that angle would
            o = dict(o, yaw=round(float(np.degrees(np.arctan2(e["y"] - o["y"], e["x"] - o["x"]))), 4), pitch=0.0)
        v = K.seen(o, e, None, smokes)
        kind = "pos" if v else ("smoke" if smokes and K.seen(o, e, None, ()) else "neg")
        if len(got[kind]) < want[kind]:
            got[kind].append(dict(obs=o, tgt=e, smokes=smokes, expected=v, kind=kind))
    # flash-blinded observers (the blind rule): visible pairs with the observer at 75% / 25% of a 4 s flash and at 90%
    # of a 1.1 s one (only the first is blind)
    blind_cases = []
    for c in got["pos"][:30]:
        for fl, tot in ((3.0, 4.0), (1.0, 4.0), (0.99, 1.1)):
            o = dict(c["obs"], flash=fl, flash_total=tot)
            v = K.seen(o, c["tgt"], None, c["smokes"])
            blind_cases.append(dict(obs=o, tgt=c["tgt"], smokes=c["smokes"], expected=v, kind="blind" if not v else "flashed_sees"))
    seen_cases = got["pos"] + got["neg"] + got["smoke"] + blind_cases
    return dict(model_sha256=hashlib.sha256(txt.encode()).hexdigest(), model_smoke=bool(doc.get("smoke")),
                constants=C.as_dict(), blind=dict(see_frac=C.BLIND_SEE_FRAC, min_s=C.BLIND_MIN_S, knowledge_version=C.KNOWLEDGE_VERSION),
                dataset_vs_world_max_diff=max_ds_diff, decisions=decisions,
                memory_replay=dict(match=rd.match_id, round_idx=rd.round_idx, k0=k0, steps=steps),
                seen_cases=seen_cases)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=str(C.ROOT / "web" / "data" / "brain" / "model.json"))
    ap.add_argument("--match", default="2762714ec0")
    ap.add_argument("--n", type=int, default=50)
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    args = ap.parse_args(argv)
    fx = build(Path(args.model), args.match, args.n)
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    txt = json.dumps(fx, separators=(",", ":"))
    Path(args.out).write_text(txt)
    print(json.dumps(dict(out=args.out, bytes=len(txt), decisions=len(fx["decisions"]),
                          replay_steps=len(fx["memory_replay"]["steps"]), seen_cases=len(fx["seen_cases"]),
                          seen_positive=sum(c["expected"] for c in fx["seen_cases"]),
                          dataset_vs_world_max_diff=fx["dataset_vs_world_max_diff"])))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
