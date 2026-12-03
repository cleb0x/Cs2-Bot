"""Export a trained checkpoint to web/data/brain/model.json for the browser (web/js/brain/).

  python -m cs2bot.brain.export --ckpt RUN/checkpoint_best.pt --eval RUN/eval_val.json
  python -m cs2bot.brain.export --ckpt RUN/checkpoint_best.pt --fp16      # halve the file (weights as float16)

The intent head is exported calibrated (class-weighting undone, see model.calibrate_intent). Weights are
little-endian float32 (or float16) arrays in base64, keyed by the PyTorch state_dict name.
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import hashlib
import json
from pathlib import Path

import numpy as np
import torch

from . import constants as C
from . import features as F
from . import labels as LB
from .model import BrainNet, calibrate_intent, from_checkpoint, n_params

DEFAULT_OUT = C.ROOT / "web" / "data" / "brain" / "model.json"


def _b64(a: np.ndarray, dtype) -> str:
    return base64.b64encode(np.ascontiguousarray(a, dtype=dtype).astype(np.dtype(dtype).newbyteorder("<")).tobytes()).decode()


def move_vocab() -> list[str]:
    out = []
    for c in range(C.N_MOVE):
        m = LB.decode_move(c)
        out.append("stop" if m["mode"] == "stop" else f"{m['mode']}_{m['dir_deg']:g}")
    return out


def export(model: BrainNet, meta: dict, out: Path, fp16: bool = False) -> dict:
    sd = model.state_dict()
    weights = {}
    for k, v in sd.items():
        a = v.detach().cpu().numpy().astype(np.float32)
        weights[k] = dict(shape=list(a.shape), dtype="f16" if fp16 else "f32", data=_b64(a, np.float16 if fp16 else np.float32))
    wt = F.weapon_table()
    doc = dict(
        format="cs2bot-brain", version=1, smoke=bool(meta.get("smoke")),
        created=dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        feature_version=C.FEATURE_VERSION,
        knowledge_version=C.KNOWLEDGE_VERSION,   # samples.py trains only on features built with this perception rule
        config=dict(model.cfg, tokens=["own"] * 5 + ["enemy"] * 5 + ["global"], gelu="tanh", ln_eps=1e-5,
                    mask_bias=-1e9, n_params=n_params(model)),
        constants=C.as_dict(),
        vocab=dict(intents=list(C.INTENTS), move=move_vocab(), look_bin_deg=360.0 / C.N_LOOK,
                   move_dir_deg=360.0 / C.N_MOVE_DIRS, move_modes=list(C.MOVE_MODES),
                   bomb_states=list(C.BOMB_STATES), weapon_categories=list(C.WEAPON_CATEGORIES), sources=list(C.SOURCES)),
        feature_names=dict(own=list(F.OWN_NAMES), enemy=list(F.EN_NAMES), glob=list(F.G_NAMES)),
        norm={k: sd[k].cpu().numpy().astype(np.float32).tolist() for k in sd if k.startswith(("mean_", "std_"))},
        weapons={str(k): dict(cat=v[0], damage=v[1], max_speed=v[2], cycle_time=v[3],
                              category=C.WEAPON_CATEGORIES[v[0]]) for k, v in sorted(wt.items())},
        intent_calibrated=True,
        training=meta.get("training", {}), metrics=meta.get("metrics", {}), probes=meta.get("probes", []),
        weights=weights,
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    txt = json.dumps(doc, separators=(",", ":"))
    out.write_text(txt)
    return dict(path=str(out), bytes=len(txt), sha256=hashlib.sha256(txt.encode()).hexdigest(), params=n_params(model))


def load_model_json(path) -> tuple[BrainNet, dict]:
    """Rebuild the PyTorch model from model.json (exactly the weights the browser uses)."""
    doc = json.loads(Path(path).read_text())
    cfg = {k: doc["config"][k] for k in ("f_own", "f_en", "f_g", "d", "layers", "heads", "mlp_ratio", "n_intent", "n_move", "n_look", "grid")}
    m = BrainNet(**cfg)
    sd = {}
    for k, w in doc["weights"].items():
        dt_ = np.float16 if w["dtype"] == "f16" else np.float32
        a = np.frombuffer(base64.b64decode(w["data"]), dtype=np.dtype(dt_).newbyteorder("<")).astype(np.float32)
        sd[k] = torch.from_numpy(a.reshape(w["shape"]).copy())
    m.load_state_dict(sd)
    m.eval()
    return m, doc


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ckpt", required=True)
    ap.add_argument("--eval", nargs="*", default=None, help="evaluate.py --out JSON file(s) to embed (metrics per split + probes)")
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--fp16", action="store_true")
    args = ap.parse_args(argv)
    model, ck = from_checkpoint(args.ckpt)
    calibrate_intent(model, ck["intent_weights"])
    cfg = ck["cfg"]
    run = Path(args.ckpt).parent
    summ = json.loads((run / "summary.json").read_text()) if (run / "summary.json").exists() else {}
    meta = dict(smoke=bool(cfg.get("smoke")), training=dict(
        smoke=bool(cfg.get("smoke")), step=ck.get("step"), epoch=ck.get("epoch"), val_loss=ck.get("val"),
        train_matches=ck.get("train_matches"), val_matches=ck.get("val_matches"),
        train_samples=summ.get("train_samples"), train_minutes=summ.get("train_minutes"), device=summ.get("device"),
        device_name=summ.get("device_name"), backend=summ.get("backend"),
        ms_per_batch=summ.get("ms_per_batch_median"), batch_size=cfg.get("batch_size"), lr=cfg.get("lr"),
        loss_weights=cfg.get("loss_weights"), intent_class_weights=ck.get("intent_weights"), stop_reason=summ.get("stop_reason")))
    if args.eval:
        meta["metrics"] = {}
        for f in args.eval:
            ev = json.loads(Path(f).read_text())
            meta["metrics"][ev.get("split")] = dict(matches=ev.get("matches"), **ev.get("metrics", {}))
            meta["probes"] = ev.get("probes", [])
    info = export(model, meta, Path(args.out), args.fp16)
    print(json.dumps(info))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
