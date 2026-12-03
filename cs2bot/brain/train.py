"""Train the brain.

  python -m cs2bot.brain.train --config cs2bot/brain/configs/full.json          # owner's machine
  python -m cs2bot.brain.train --smoke                                          # <= 8 min CPU smoke run
  python -m cs2bot.brain.train --config my.json --device cuda --out runs/x

Config keys (defaults in DEFAULT, the smoke preset in SMOKE): data_dir, train_splits, val_split,
train_matches / val_matches (optional id lists), max_train_samples / max_val_samples, model {d, layers,
heads, mlp_ratio, dropout}, batch_size, lr, weight_decay, warmup_steps, epochs, max_minutes, grad_clip,
eval_every (steps), patience (evals without val improvement), loss_weights {intent, move, look, survive,
win, grid}, intent_weight_power (class weight = freq^-power), seed, amp (CUDA only), amp_dtype (auto | bf16 | fp16;
auto = bf16 on compute capability >= 8, else fp16 with GradScaler), out.

Writes <out>/config.json, log.jsonl (one JSON line per log/eval), checkpoint_best.pt (lowest val loss),
checkpoint_last.pt, norm.npz and summary.json. Logs are plain text/JSON (no TensorBoard).
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import os
import random
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as Fn

from cs2bot import paths

from . import constants as C
from . import features as F
from . import samples as S
from .model import BrainNet, n_params

BRAIN_DIR = str(paths.BRAIN_DIR)
DEFAULT = dict(
    data_dir=BRAIN_DIR, train_splits=["train"], val_split="val",
    train_matches=None, val_matches=None, max_train_samples=None, max_val_samples=60000,
    model=dict(d=128, layers=4, heads=4, mlp_ratio=4, dropout=0.1),
    batch_size=512, lr=6e-4, weight_decay=0.05, warmup_steps=500, epochs=30, max_minutes=None, grad_clip=1.0,
    eval_every=1000, patience=8, intent_weight_power=0.5,
    loss_weights=dict(intent=1.0, move=1.0, look=0.5, survive=0.5, win=0.5, grid=0.5),
    seed=1234, amp=True, out=os.path.join(BRAIN_DIR, "runs", "full"), smoke=False,
)
SMOKE = dict(
    max_train_samples=None, max_val_samples=20000, batch_size=256, lr=1e-3, warmup_steps=100, epochs=50,
    max_minutes=7.0, eval_every=200, patience=6, model=dict(d=128, layers=4, heads=4, mlp_ratio=4, dropout=0.0),
    out=os.path.join(BRAIN_DIR, "runs", "smoke"), smoke=True,
)


def pick_device(want: str | None = None) -> torch.device:
    """'auto': cuda > mps > cpu. ROCm builds of PyTorch present an AMD GPU through the torch.cuda API, so an AMD GPU is
    'cuda' here too (torch.version.hip is set; device_info() logs which backend ran)."""
    if want and want != "auto":
        return torch.device(want)
    if torch.cuda.is_available():
        return torch.device("cuda")
    if getattr(torch.backends, "mps", None) is not None and torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


def seed_all(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)
        torch.backends.cudnn.benchmark = False


def masked_ce(logits, target, mask, weight=None):
    """mean CE over positions where mask & target >= 0. logits [..., K], target [...]."""
    m = mask & (target >= 0)
    if m.sum() == 0:
        return logits.sum() * 0.0, 0
    return Fn.cross_entropy(logits[m].float(), target[m], weight=weight), int(m.sum())


def compute_losses(out: dict, b: dict, intent_w=None) -> dict:
    alive = b["own_alive"] & b["own_mask"]
    L = {}
    L["intent"], _ = masked_ce(out["intent"], b["intent"], alive, intent_w)
    L["move"], _ = masked_ce(out["move"], b["move"], alive)
    L["look"], _ = masked_ce(out["look"], b["look"], alive)
    sm = alive & (b["survive"] >= 0)
    L["survive"] = Fn.binary_cross_entropy_with_logits(out["survive"][sm].float(), b["survive"][sm].float()) if sm.any() else out["survive"].sum() * 0
    wm = b["win"] >= 0
    L["win"] = Fn.binary_cross_entropy_with_logits(out["win"][wm].float(), b["win"][wm].float()) if wm.any() else out["win"].sum() * 0
    tgt, gv = S.grid_target(b["enemy_cells"])
    if gv.any():
        lp = torch.log_softmax(out["grid"][gv].float(), dim=-1)
        L["grid"] = -(tgt[gv] * lp).sum(-1).mean()
    else:
        L["grid"] = out["grid"].sum() * 0
    return L


def total_loss(L: dict, w: dict):
    return sum(w[k] * L[k] for k in w)


@torch.no_grad()
def evaluate_loss(model, d, device, w, intent_w, batch=2048, amp_ctx=None) -> dict:
    model.eval()
    n = len(d["tick"])
    acc = {k: 0.0 for k in w}
    cnt = 0
    for s in range(0, n, batch):
        idx = np.arange(s, min(n, s + batch))
        b = S.to_torch(d, idx, device)
        with (amp_ctx() if amp_ctx else _null()):
            out = model(b["own"], b["enemy"], b["glob"], b["own_mask"], b["enemy_mask"])
        L = compute_losses(out, b, intent_w)
        for k in acc:
            acc[k] += float(L[k]) * len(idx)
        cnt += len(idx)
    model.train()
    res = {k: v / cnt for k, v in acc.items()}
    res["total"] = sum(w[k] * res[k] for k in w)
    return res


class _null:
    def __enter__(self):
        return None

    def __exit__(self, *a):
        return False


def merge(base: dict, over: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (over or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = merge(out[k], v)
        else:
            out[k] = v
    return out


def device_info(device: torch.device) -> dict:
    """What the run trained on, for log.jsonl and summary.json: the GPU's name and 'cuda <version>' or 'rocm <HIP
    version>' (an AMD GPU under a ROCm build is device 'cuda' too), else the device type."""
    if device.type == "cuda":
        hip = getattr(torch.version, "hip", None)
        return dict(device_name=torch.cuda.get_device_name(device),
                    backend=f"rocm {hip}" if hip else f"cuda {torch.version.cuda}")
    return dict(device_name=device.type, backend=device.type)


def choose_amp_dtype(pref, device):
    """AMP dtype: 'bf16' / 'fp16' force one; 'auto' uses bf16 only on GPUs with native bf16 (compute capability
    >= 8.0) and fp16 with GradScaler below that (Pascal/Volta/Turing, where bf16 would only be emulated). Under ROCm
    the capability is the GPU's gfx architecture (e.g. gfx1100 -> 11.0), so current AMD GPUs get bf16."""
    if pref == "bf16":
        return torch.bfloat16
    if pref == "fp16":
        return torch.float16
    if pref != "auto":
        raise ValueError(f"amp_dtype must be auto|bf16|fp16, got {pref!r}")
    if device.type == "cuda" and torch.cuda.get_device_capability(device)[0] >= 8:
        return torch.bfloat16
    return torch.float16


def train(cfg: dict, device_name: str | None = None) -> dict:
    seed_all(cfg["seed"])
    device = pick_device(device_name)
    out = Path(cfg["out"])
    out.mkdir(parents=True, exist_ok=True)
    (out / "config.json").write_text(json.dumps(cfg, indent=1))
    logf = open(out / "log.jsonl", "w")

    def log(rec):
        rec = dict(rec, wall=round(time.time() - t_start, 2))
        logf.write(json.dumps(rec) + "\n")
        logf.flush()
        print(json.dumps(rec), flush=True)

    t_start = time.time()
    tr = S.load(cfg["data_dir"], cfg["train_splits"], cfg.get("train_matches"), cfg.get("max_train_samples"), cfg["seed"])
    va = S.load(cfg["data_dir"], cfg["val_split"], cfg.get("val_matches"), cfg.get("max_val_samples"), cfg["seed"])
    log(dict(event="data", train=len(tr["tick"]), val=len(va["tick"]), train_matches=tr["match_ids"],
             val_matches=va["match_ids"], device=str(device), **device_info(device), load_s=round(time.time() - t_start, 1)))
    stats = S.norm_stats(tr)
    np.savez(out / "norm.npz", **stats)
    freq = S.class_freq(tr["intent"][tr["own_alive"]], len(C.INTENTS))
    p = freq / max(freq.sum(), 1)
    iw = np.where(p > 0, np.power(np.maximum(p, 1e-6), -cfg["intent_weight_power"]), 0.0)
    iw = np.minimum(iw / max((p * iw).sum(), 1e-9), 20.0)
    intent_w = torch.tensor(iw, dtype=torch.float32, device=device)

    mc = cfg["model"]
    model = BrainNet(F.F_OWN, F.F_EN, F.F_G, d=mc["d"], layers=mc["layers"], heads=mc["heads"],
                     mlp_ratio=mc["mlp_ratio"], dropout=mc.get("dropout", 0.0)).to(device)
    model.set_norm(stats)
    decay = [p_ for n_, p_ in model.named_parameters() if p_.ndim >= 2 and "type_emb" not in n_]
    nodecay = [p_ for n_, p_ in model.named_parameters() if not (p_.ndim >= 2 and "type_emb" not in n_)]
    opt = torch.optim.AdamW([{"params": decay, "weight_decay": cfg["weight_decay"]},
                             {"params": nodecay, "weight_decay": 0.0}], lr=cfg["lr"], betas=(0.9, 0.98))
    n = len(tr["tick"])
    bs = cfg["batch_size"]
    steps_per_epoch = max(1, n // bs)
    total_steps = steps_per_epoch * cfg["epochs"]
    warm = cfg["warmup_steps"]

    def lr_at(step):
        # cosine decay to 5% over the planned steps, or over the time budget when max_minutes ends first
        if step < warm:
            return cfg["lr"] * (step + 1) / warm
        q = (step - warm) / max(1, total_steps - warm)
        if cfg.get("max_minutes"):
            q = max(q, (time.time() - t_train) / 60 / cfg["max_minutes"])
        q = min(1.0, q)
        return cfg["lr"] * (0.05 + 0.95 * 0.5 * (1 + math.cos(math.pi * q)))

    use_amp = bool(cfg.get("amp")) and device.type == "cuda"
    amp_dtype = choose_amp_dtype(cfg.get("amp_dtype", "auto"), device) if use_amp else torch.float16
    scaler = torch.amp.GradScaler("cuda", enabled=use_amp and amp_dtype == torch.float16)
    amp_ctx = (lambda: torch.autocast("cuda", dtype=amp_dtype)) if use_amp else None
    w = cfg["loss_weights"]
    log(dict(event="model", params=n_params(model), steps_per_epoch=steps_per_epoch, total_steps=total_steps,
             amp=use_amp, amp_dtype=str(amp_dtype) if use_amp else None, intent_class_weights=iw.round(3).tolist()))
    rng = np.random.default_rng(cfg["seed"])
    best = math.inf
    best_step = 0
    bad = 0
    step = 0
    t_train = time.time()
    batch_times = []
    stop_reason = "epochs"
    hist = []
    v0 = evaluate_loss(model, va, device, w, intent_w, amp_ctx=amp_ctx)
    log(dict(event="eval", step=0, epoch=0, val=v0))
    hist.append(dict(step=0, val=v0["total"]))
    def eval_and_save(step, epoch):
        """Evaluate, save checkpoint_last (and checkpoint_best on improvement). Returns True to stop early."""
        nonlocal best, best_step, bad, last_eval_step
        v = evaluate_loss(model, va, device, w, intent_w, amp_ctx=amp_ctx)
        log(dict(event="eval", step=step, epoch=epoch, val=v))
        hist.append(dict(step=step, val=v["total"]))
        ck = dict(state_dict=model.state_dict(), model_cfg=model.cfg, cfg=cfg, step=step, epoch=epoch, val=v,
                  intent_weights=iw.tolist(), feature_version=C.FEATURE_VERSION,
                  train_matches=tr["match_ids"], val_matches=va["match_ids"])
        torch.save(ck, out / "checkpoint_last.pt")
        last_eval_step = step
        if v["total"] < best - 1e-4:
            best, best_step, bad = v["total"], step, 0
            torch.save(ck, out / "checkpoint_best.pt")
        else:
            bad += 1
        return bad >= cfg["patience"]

    last_eval_step = 0
    epoch = 0
    for epoch in range(cfg["epochs"]):
        perm = rng.permutation(n)
        for s in range(steps_per_epoch):
            idx = np.sort(perm[s * bs:(s + 1) * bs])
            tb = time.time()
            b = S.to_torch(tr, idx, device)
            for g in opt.param_groups:
                g["lr"] = lr_at(step)
            with (amp_ctx() if amp_ctx else _null()):
                out_ = model(b["own"], b["enemy"], b["glob"], b["own_mask"], b["enemy_mask"])
            L = compute_losses(out_, b, intent_w)
            loss = total_loss(L, w)
            opt.zero_grad(set_to_none=True)
            scaler.scale(loss).backward()
            scaler.unscale_(opt)
            gn = torch.nn.utils.clip_grad_norm_(model.parameters(), cfg["grad_clip"])
            scaler.step(opt)
            scaler.update()
            if device.type == "cuda":
                torch.cuda.synchronize()
            batch_times.append(time.time() - tb)
            step += 1
            if step % 50 == 0:
                log(dict(event="train", step=step, epoch=epoch, lr=lr_at(step), loss=float(loss.detach()),
                         **{k: round(float(v.detach()), 4) for k, v in L.items()}, grad_norm=float(gn),
                         ms_per_batch=round(1000 * float(np.median(batch_times[-50:])), 1)))
            minutes = (time.time() - t_train) / 60
            if step % cfg["eval_every"] == 0 or (cfg.get("max_minutes") and minutes >= cfg["max_minutes"]):
                if eval_and_save(step, epoch):
                    stop_reason = "early_stopping"
                    break
                if cfg.get("max_minutes") and minutes >= cfg["max_minutes"]:
                    stop_reason = "max_minutes"
                    break
        else:
            continue
        break
    if step > 0 and last_eval_step != step:
        # steps after the last periodic eval (epochs ran out): evaluate and save so checkpoint_last is the last model
        eval_and_save(step, epoch)
    if not (out / "checkpoint_best.pt").exists():
        v = evaluate_loss(model, va, device, w, intent_w, amp_ctx=amp_ctx)
        ck = dict(state_dict=model.state_dict(), model_cfg=model.cfg, cfg=cfg, step=step, epoch=epoch, val=v,
                  intent_weights=iw.tolist(), feature_version=C.FEATURE_VERSION,
                  train_matches=tr["match_ids"], val_matches=va["match_ids"])
        torch.save(ck, out / "checkpoint_best.pt")
        best, best_step = v["total"], step
    summary = dict(stop_reason=stop_reason, steps=step, best_val=best, best_step=best_step, initial_val=v0,
                   train_minutes=round((time.time() - t_train) / 60, 2), params=n_params(model),
                   ms_per_batch_median=round(1000 * float(np.median(batch_times)), 1) if batch_times else None,
                   batch_size=bs, device=str(device), **device_info(device), train_samples=n, val_samples=len(va["tick"]),
                   samples_per_s=round(bs / float(np.median(batch_times)), 1) if batch_times else None,
                   threads=torch.get_num_threads(), history=hist)
    (out / "summary.json").write_text(json.dumps(summary, indent=1))
    log(dict(event="done", **{k: v for k, v in summary.items() if k != "history"}))
    logf.close()
    return summary


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", default=None, help="JSON file merged over the defaults")
    ap.add_argument("--smoke", action="store_true", help="short CPU smoke preset (max 7 min of training)")
    ap.add_argument("--device", default="auto", help="auto | cpu | cuda | mps (an AMD GPU under a ROCm build of PyTorch is cuda)")
    ap.add_argument("--out", default=None)
    ap.add_argument("--data-dir", default=None)
    ap.add_argument("--max-minutes", type=float, default=None)
    ap.add_argument("--threads", type=int, default=None, help="torch CPU threads")
    args = ap.parse_args(argv)
    cfg = copy.deepcopy(DEFAULT)
    if args.smoke:
        cfg = merge(cfg, SMOKE)
    if args.config:
        cfg = merge(cfg, json.loads(Path(args.config).read_text()))
    if args.out:
        cfg["out"] = args.out
    if args.data_dir:
        cfg["data_dir"] = args.data_dir
    if args.max_minutes is not None:
        cfg["max_minutes"] = args.max_minutes
    if args.threads:
        torch.set_num_threads(args.threads)
    train(cfg, args.device)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
