"""Evaluate a brain checkpoint against simple baselines, and run scenario probes.

  python -m cs2bot.brain.evaluate --ckpt RUN/checkpoint_best.pt --split val            # metrics
  python -m cs2bot.brain.evaluate --ckpt RUN/checkpoint_best.pt --split test --out RUN/eval_test.json
  python -m cs2bot.brain.evaluate --ckpt RUN/checkpoint_best.pt --probes-only          # scenario table

Baselines are fitted on the training split named in the checkpoint (same data_dir):
  prior       class frequencies (movement, look, intent) / base rate (survive, win)
  repeat      'repeat current movement' (the movement class of the previous 0.25 s) and 'keep current
              yaw bin' for look; scored as top-1 and, as a full distribution, through the empirical
              transition table P(next | current) with add-one smoothing
  pos-prior   enemy occupancy: per (enemy side, 5-s round-time bucket) cell histogram of the train split
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np
import torch

from . import constants as C
from . import features as F
from . import samples as S
from .model import calibrate_intent, from_checkpoint


def auc(y: np.ndarray, s: np.ndarray) -> float:
    y = np.asarray(y).astype(bool)
    if y.all() or (~y).all():
        return float("nan")
    order = np.argsort(s, kind="mergesort")
    ranks = np.empty(len(s))
    sv = s[order]
    # average ranks for ties
    i = 0
    r = np.arange(1, len(s) + 1, dtype=np.float64)
    while i < len(s):
        j = i
        while j + 1 < len(s) and sv[j + 1] == sv[i]:
            j += 1
        r[i:j + 1] = (i + j + 2) / 2.0
        i = j + 1
    ranks[order] = r
    npos = y.sum()
    return float((ranks[y].sum() - npos * (npos + 1) / 2) / (npos * (len(y) - npos)))


def topk(probs: np.ndarray, y: np.ndarray, k: int) -> float:
    if len(y) == 0:
        return float("nan")
    top = np.argsort(-probs, axis=1)[:, :k]
    return float((top == y[:, None]).any(1).mean())


def nll(probs: np.ndarray, y: np.ndarray) -> float:
    return float(-np.log(np.clip(probs[np.arange(len(y)), y], 1e-12, None)).mean()) if len(y) else float("nan")


def macro_f1(pred: np.ndarray, y: np.ndarray, n: int) -> tuple[float, list]:
    f1s = []
    for c in range(n):
        tp = ((pred == c) & (y == c)).sum()
        fp = ((pred == c) & (y != c)).sum()
        fn = ((pred != c) & (y == c)).sum()
        f1s.append(float(2 * tp / max(2 * tp + fp + fn, 1)) if (y == c).any() else float("nan"))
    return float(np.nanmean(f1s)), f1s


@torch.no_grad()
def predict(model, d: dict, batch: int = 4096) -> dict:
    n = len(d["tick"])
    outs = {k: [] for k in ("intent", "move", "look", "survive", "win", "grid")}
    for s in range(0, n, batch):
        idx = np.arange(s, min(n, s + batch))
        b = S.to_torch(d, idx, "cpu")
        o = model(b["own"], b["enemy"], b["glob"], b["own_mask"], b["enemy_mask"])
        outs["intent"].append(torch.softmax(o["intent"], -1).numpy())
        outs["move"].append(torch.softmax(o["move"], -1).numpy())
        outs["look"].append(torch.softmax(o["look"], -1).numpy())
        outs["survive"].append(torch.sigmoid(o["survive"]).numpy())
        outs["win"].append(torch.sigmoid(o["win"]).numpy())
        outs["grid"].append(torch.log_softmax(o["grid"], -1).numpy())
    return {k: np.concatenate(v) for k, v in outs.items()}


def transition(cur: np.ndarray, nxt: np.ndarray, n: int) -> np.ndarray:
    T = np.ones((n, n))
    np.add.at(T, (cur, nxt), 1)
    return T / T.sum(1, keepdims=True)


def grid_prior(tr: dict, bucket_s: float = 5.0) -> np.ndarray:
    nb = int(160 / bucket_s) + 1
    G = np.full((2, nb, C.GRID_N * C.GRID_N), 0.5)
    t = (tr["tick"] - 0).astype(np.float64)
    tb = np.minimum((_round_t(tr) / bucket_s).astype(int), nb - 1)
    side = tr["side_T"].astype(int)
    for j in range(5):
        c = tr["enemy_cells"][:, j]
        m = c >= 0
        np.add.at(G, (side[m], tb[m], c[m]), 1)
    return G / G.sum(-1, keepdims=True)


def _round_t(d: dict) -> np.ndarray:
    # round time is the first global feature (t / 115, clipped at 2)
    return d["glob"][:, 0].astype(np.float64) * C.ROUND_SECONDS


def metrics(model, d: dict, tr: dict) -> dict:
    P = predict(model, d)
    alive = d["own_alive"] & d["own_mask"]
    res = {"n_samples": int(len(d["tick"]))}
    # ---- movement
    m = alive & (d["move"] >= 0)
    y = d["move"][m].astype(int)
    pm = P["move"][m]
    prior = S.class_freq(tr["move"][tr["own_alive"]], C.N_MOVE) + 1
    prior = prior / prior.sum()
    prev = d["move_prev"][m].astype(int)
    trm = tr["own_alive"] & (tr["move"] >= 0)
    Tm = transition(tr["move_prev"][trm].astype(int), tr["move"][trm].astype(int), C.N_MOVE)
    res["move"] = dict(
        n=int(m.sum()), top1=topk(pm, y, 1), top3=topk(pm, y, 3), nll=nll(pm, y),
        prior_top1=topk(np.broadcast_to(prior, pm.shape), y, 1), prior_top3=topk(np.broadcast_to(prior, pm.shape), y, 3),
        prior_nll=nll(np.broadcast_to(prior, pm.shape), y),
        repeat_top1=float((prev == y).mean()), transition_top1=topk(Tm[prev], y, 1), transition_top3=topk(Tm[prev], y, 3),
        transition_nll=nll(Tm[prev], y))
    # ---- look
    m = alive & (d["look"] >= 0)
    y = d["look"][m].astype(int)
    pl = P["look"][m]
    cur = d["look_now"][m].astype(int)
    pred = pl.argmax(1)
    circ = lambda a, b: np.minimum((a - b) % C.N_LOOK, (b - a) % C.N_LOOK)
    lprior = S.class_freq(tr["look"][tr["own_alive"]], C.N_LOOK) + 1
    lprior = lprior / lprior.sum()
    trl = tr["own_alive"] & (tr["look"] >= 0)
    Tl = transition(tr["look_now"][trl].astype(int), tr["look"][trl].astype(int), C.N_LOOK)
    res["look"] = dict(n=int(m.sum()), top1=float((pred == y).mean()), within1=float((circ(pred, y) <= 1).mean()),
                       nll=nll(pl, y), prior_nll=nll(np.broadcast_to(lprior, pl.shape), y),
                       repeat_top1=float((cur == y).mean()), repeat_within1=float((circ(cur, y) <= 1).mean()),
                       transition_nll=nll(Tl[cur], y))
    # ---- intent
    m = alive & (d["intent"] >= 0)
    y = d["intent"][m].astype(int)
    pi = P["intent"][m]
    pred = pi.argmax(1)
    iprior = S.class_freq(tr["intent"][tr["own_alive"]], len(C.INTENTS)) + 1
    iprior = iprior / iprior.sum()
    mf1, f1s = macro_f1(pred, y, len(C.INTENTS))
    maj = np.full_like(y, int(iprior.argmax()))
    mf1_maj, _ = macro_f1(maj, y, len(C.INTENTS))
    conf = np.zeros((len(C.INTENTS), len(C.INTENTS)), dtype=int)
    np.add.at(conf, (y, pred), 1)
    res["intent"] = dict(n=int(m.sum()), accuracy=float((pred == y).mean()), macro_f1=mf1, nll=nll(pi, y),
                         f1=dict(zip(C.INTENTS, f1s)), prior_accuracy=float((maj == y).mean()), prior_macro_f1=mf1_maj,
                         prior_nll=nll(np.broadcast_to(iprior, pi.shape), y),
                         label_freq=dict(zip(C.INTENTS, (np.bincount(y, minlength=len(C.INTENTS)) / len(y)).round(4).tolist())),
                         confusion=conf.tolist())
    # ---- survive
    m = alive & (d["survive"] >= 0)
    y = d["survive"][m].astype(int)
    ps = P["survive"][m]
    base = float(tr["survive"][tr["own_alive"] & (tr["survive"] >= 0)].mean())
    res["survive"] = dict(n=int(m.sum()), auc=auc(y, ps), brier=float(((ps - y) ** 2).mean()),
                          prior_auc=0.5, prior_brier=float(((base - y) ** 2).mean()), base_rate=base)
    # ---- win
    m = d["win"] >= 0
    y = d["win"][m].astype(int)
    pw = P["win"][m]
    base = float(tr["win"][tr["win"] >= 0].mean())
    res["win"] = dict(n=int(m.sum()), auc=auc(y, pw), brier=float(((pw - y) ** 2).mean()),
                      prior_auc=0.5, prior_brier=float(((base - y) ** 2).mean()))
    # ---- enemy grid
    tgt, valid = S.grid_target(torch.from_numpy(d["enemy_cells"].astype(np.int64)))
    tgt, valid = tgt.numpy(), valid.numpy()
    G = grid_prior(tr)
    tb = np.minimum((_round_t(d) / 5.0).astype(int), G.shape[1] - 1)
    lp_prior = np.log(G[d["side_T"].astype(int), tb])
    res["grid"] = dict(n=int(valid.sum()), nll=float(-(tgt[valid] * P["grid"][valid]).sum(1).mean()),
                       pos_prior_nll=float(-(tgt[valid] * lp_prior[valid]).sum(1).mean()),
                       uniform_nll=math.log(C.GRID_N * C.GRID_N))
    return res


# ----------------------------------------------------------------------------- scenario probes

def _player(pid, team, x, y, z, yaw=0.0, hp=100, alive=True, weapon_id=7, **kw):
    p = dict(pid=pid, team=team, x=x, y=y, z=z, vx=0.0, vy=0.0, vz=0.0, yaw=yaw, pitch=0.0, hp=hp,
             armor=100 if hp > 0 else 0, helmet=True, weapon_id=weapon_id, alive=alive, has_bomb=False,
             has_defuser=False, flash=0.0, ducking=False, walking=False, scoped=False, grounded=True)
    p.update(kw)
    return p


def corner_scenario(side="CT", hp=10, bomb_left=20.0, planted=True, enemy_info="heard", info_age=2.0,
                    mates_alive=1, enemies_alive=2):
    """'I have `hp` HP in a corner (A site, Goose); enemies were last heard around the corner (A ramp);
    the bomb is planted with `bomb_left` s left; `mates_alive` teammates alive.' Returns (world, memory)."""
    me_team, en_team = side, ("T" if side == "CT" else "CT")
    t_plant = 60.0
    t = t_plant + (C.C4_SECONDS - bomb_left) if planted else 60.0
    me = _player(0, me_team, 1216.0, 2995.5, 132.0, yaw=-110.0, hp=hp, weapon_id=7 if side == "T" else 60)
    mates_pos = [(133.0, 2255.0, -111.0), (1497.0, 1664.0, 4.0), (-429.0, 1185.0, -79.0), (528.0, 2551.0, 112.0)]
    players = [me]
    for k in range(4):
        x, y, z = mates_pos[k]
        players.append(_player(1 + k, me_team, x, y, z, yaw=90.0, alive=k < mates_alive, hp=100 if k < mates_alive else 0))
    en_pos = [(1376.0, 2675.0, 97.0), (1350.0, 2560.0, 97.0), (372.0, 1667.0, 48.0), (-57.0, 1289.0, 13.0), (1497.0, 1500.0, 4.0)]
    for k in range(5):
        x, y, z = en_pos[k]
        players.append(_player(5 + k, en_team, x, y, z, yaw=90.0, alive=k < enemies_alive, hp=100 if k < enemies_alive else 0))
    if planted:
        bomb = dict(state="planted", x=1100.0, y=2560.0, z=96.0, site="A", planted_t=t_plant)
    else:
        bomb = dict(state="carried", x=en_pos[0][0], y=en_pos[0][1], z=en_pos[0][2], site=None, planted_t=None)
        if side == "T":
            bomb = dict(state="carried", x=me["x"], y=me["y"], z=me["z"], site=None, planted_t=None)
            me["has_bomb"] = True
    world = dict(t=t, bomb=bomb, players=players)
    enemies = []
    for k in range(5):
        x, y, z = en_pos[k]
        alive = k < enemies_alive
        if enemy_info == "none" or not alive:
            sx, sy, sz = C.SPAWN_CENTROID[en_team]
            e = dict(pid=5 + k, x=sx, y=sy, z=sz, t=0.0, source="none", dead=not alive, seen_by=[])
        else:
            e = dict(pid=5 + k, x=x, y=y, z=z, t=t - info_age, source=enemy_info, dead=False,
                     seen_by=[0] if (enemy_info == "seen" and info_age == 0) else [])
        enemies.append(e)
    memory = dict(side=side, t=t, enemies_alive=enemies_alive, enemies=enemies)
    return world, memory


@torch.no_grad()
def run_model(model, world, memory, side):
    fx = F.from_world(world, memory, side)
    t = lambda a: torch.from_numpy(np.asarray(a))[None]
    o = model(t(fx["own"]), t(fx["enemy"]), t(fx["glob"]), t(fx["own_mask"]), t(fx["enemy_mask"]))
    return {k: v[0].numpy() for k, v in o.items()}, fx


def probes(model) -> list[dict]:
    rows = []
    grid = []
    for side in ("CT", "T"):
        for hp in (10, 50, 100):
            grid.append(dict(side=side, hp=hp, bomb_left=20.0, planted=True, enemy_info="heard"))
        for bl in (35.0, 10.0, 4.0):
            grid.append(dict(side=side, hp=10, bomb_left=bl, planted=True, enemy_info="heard"))
        grid.append(dict(side=side, hp=10, planted=False, enemy_info="heard"))
        grid.append(dict(side=side, hp=10, bomb_left=20.0, planted=True, enemy_info="seen", info_age=0.0))
        grid.append(dict(side=side, hp=10, bomb_left=20.0, planted=True, enemy_info="none"))
        grid.append(dict(side=side, hp=10, bomb_left=20.0, planted=True, enemy_info="heard", mates_alive=0))
    for g in grid:
        side = g["side"]
        world, memory = corner_scenario(**g)
        out, _ = run_model(model, world, memory, side)
        pi = torch.softmax(torch.from_numpy(out["intent"][0]), -1).numpy()
        rows.append(dict(scenario=g, intent=dict(zip(C.INTENTS, pi.round(3).tolist())),
                         survive=float(1 / (1 + np.exp(-out["survive"][0]))), win=float(1 / (1 + np.exp(-out["win"])))))
    return rows


def probes_markdown(rows) -> str:
    head = "| side | HP | bomb | enemy info | mates | " + " | ".join(C.INTENTS) + " | survive 5 s | win |"
    lines = [head, "|" + "---|" * (6 + len(C.INTENTS) + 1)]
    for r in rows:
        g = r["scenario"]
        bomb = f"planted, {g.get('bomb_left', 20.0):.0f} s left" if g.get("planted", True) else "not planted"
        info = g.get("enemy_info", "heard") + (f" {g.get('info_age', 2.0):.0f} s ago" if g.get("enemy_info") != "none" else "")
        lines.append(f"| {g['side']} | {g['hp']} | {bomb} | {info} | {g.get('mates_alive', 1)} | "
                     + " | ".join(f"{r['intent'][k]:.2f}" for k in C.INTENTS) + f" | {r['survive']:.2f} | {r['win']:.2f} |")
    return "\n".join(lines)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--split", default="val")
    ap.add_argument("--matches", nargs="*", default=None)
    ap.add_argument("--max-train-samples", type=int, default=300000, help="for fitting the baselines")
    ap.add_argument("--data-dir", default=None)
    ap.add_argument("--out", default=None)
    ap.add_argument("--probes-only", action="store_true")
    ap.add_argument("--no-calibrate", action="store_true", help="keep the class-weighted intent logits")
    args = ap.parse_args(argv)
    torch.set_num_threads(2)
    model, ck = from_checkpoint(args.ckpt)
    if not args.no_calibrate and ck.get("intent_weights") is not None:
        calibrate_intent(model, ck["intent_weights"])
    cfg = ck["cfg"]
    data_dir = args.data_dir or cfg["data_dir"]
    res = dict(ckpt=str(args.ckpt), step=ck.get("step"), smoke=bool(cfg.get("smoke")),
               intent_calibrated=not args.no_calibrate)
    if not args.probes_only:
        tr = S.load(data_dir, cfg["train_splits"], ck.get("train_matches"), args.max_train_samples, 0)
        d = S.load(data_dir, args.split, args.matches)
        res.update(split=args.split, matches=d["match_ids"], metrics=metrics(model, d, tr))
    res["probes"] = probes(model)
    print(json.dumps({k: v for k, v in res.items() if k != "probes"}, indent=1))
    print(probes_markdown(res["probes"]))
    if args.out:
        Path(args.out).write_text(json.dumps(res, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
