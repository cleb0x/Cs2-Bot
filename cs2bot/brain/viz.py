"""Eyeball the intent labels: draw N random examples per intent on the radar.

  python -m cs2bot.brain.viz --matches b622e9b30d 0312516b8d 21e79c0028 --out docs/img/brain_intent_examples.png

Each panel is centred on the labelled player at the decision time t. Grey: his path over the previous 1 s;
coloured: his path over the 2 s intent window (dot = start, triangle = end); red dots: living enemies at t
(the nearest one ringed), faint red: their next 2 s; blue: teammates; yellow star: where he first gains a
clear line of sight to an enemy inside the window; orange square: the bomb if planted.
"""
from __future__ import annotations

import argparse

import numpy as np

from . import constants as C
from . import knowledge as K
from . import labels as LB
from . import rounddata as R

COLORS = dict(hold="#4c72b0", peek="#dd8452", push="#c44e52", fall_back="#55a868", rotate="#8172b3",
              plant="#937860", defuse="#da8bc3")


def collect(match_ids, per_intent=12, seed=0):
    rng = np.random.default_rng(seed)
    pool = {k: [] for k in C.INTENTS}
    for mid in match_ids:
        for rd in R.load_match(mid):
            kn = K.round_knowledge(rd)
            lb = LB.round_labels(rd, kn)
            it = lb["intent"]
            for name in C.INTENTS:
                d, j = np.nonzero(it == C.INTENTS.index(name))
                if len(d) == 0:
                    continue
                pick = rng.choice(len(d), size=min(len(d), 40), replace=False)
                for q in pick:
                    pool[name].append((rd, kn, lb, int(d[q]), int(j[q])))
    out = {}
    for name, lst in pool.items():
        if not lst:
            out[name] = []
            continue
        sel = rng.choice(len(lst), size=min(per_intent, len(lst)), replace=False)
        out[name] = [lst[s] for s in sel]
    return out


def draw(examples, out_png, per_intent=12, half=650.0):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    img = plt.imread(str(C.ASSETS / "de_dust2" / "radar.png"))
    pos_x, pos_y, scale = C.radar_xform()
    extent = (pos_x, pos_x + 1024 * scale, pos_y - 1024 * scale, pos_y)
    rows = len(C.INTENTS)
    fig, axes = plt.subplots(rows, per_intent, figsize=(per_intent * 1.9, rows * 2.05), dpi=90)
    for r, name in enumerate(C.INTENTS):
        for c in range(per_intent):
            ax = axes[r, c]
            ax.set_xticks([]); ax.set_yticks([])
            if c >= len(examples.get(name, [])):
                ax.axis("off")
                continue
            rd, kn, lb, d, j = examples[name][c]
            i = int(lb["di"][d])
            a = rd.a
            P = np.stack([a["pos_x"], a["pos_y"]], -1)
            alive = a["player_alive"]
            ax.imshow(img, extent=extent, interpolation="bilinear")
            x0, y0 = P[i, j]
            dn = float(lb["diag"]["d0"][d, j])
            h = half * (1.6 if name == "rotate" else 1.0)
            if name in ("push", "fall_back", "peek") and np.isfinite(dn):
                h = min(max(h, dn + 120.0), 1400.0)
            ax.set_xlim(x0 - h, x0 + h); ax.set_ylim(y0 - h, y0 + h)
            past = P[max(0, i - 64):i + 1, j]
            fut_end = min(rd.n - 1, i + C.INTENT_WINDOW)
            fut = P[i:fut_end + 1, j][alive[i:fut_end + 1, j]]
            ax.plot(past[:, 0], past[:, 1], color="0.6", lw=1.2)
            ax.plot(fut[:, 0], fut[:, 1], color=COLORS[name], lw=2.0)
            ax.plot([x0], [y0], "o", color=COLORS[name], ms=4, mec="k", mew=0.5)
            if len(fut):
                ax.plot([fut[-1, 0]], [fut[-1, 1]], "^", color=COLORS[name], ms=5, mec="k", mew=0.5)
            mates = [q for q in range(10) if rd.team[q] == rd.team[j] and q != j and alive[i, q]]
            ens = [q for q in range(10) if rd.team[q] != rd.team[j] and alive[i, q]]
            for q in mates:
                ax.plot(P[i, q, 0], P[i, q, 1], "o", color="#3b82f6", ms=3)
            near = int(lb["diag"]["near"][d, j])
            for q in ens:
                fq = P[i:fut_end + 1, q][alive[i:fut_end + 1, q]]
                ax.plot(fq[:, 0], fq[:, 1], color="#ef4444", lw=0.8, alpha=0.5)
                ax.plot(P[i, q, 0], P[i, q, 1], "o", color="#ef4444", ms=3.5)
                if q == near:
                    ax.plot(P[i, q, 0], P[i, q, 1], "o", mfc="none", mec="#ef4444", ms=8, mew=1.0)
            # first LOS gain inside the window
            kstep = C.TICK_RATE // C.KNOWLEDGE_HZ
            en_mask = rd.team != rd.team[j]
            k0 = i // kstep
            for s in range(1, C.INTENT_WINDOW // kstep + 1):
                k = min(k0 + s, len(kn["idx"]) - 1)
                if (kn["los"][k, j] & en_mask).any() and not (kn["los"][k0, j] & en_mask).any():
                    ii = min(int(kn["idx"][k]), rd.n - 1)
                    ax.plot(P[ii, j, 0], P[ii, j, 1], "*", color="#facc15", ms=8, mec="k", mew=0.4)
                    break
            if rd.bomb_state[i] == C.BOMB_STATES.index("planted"):
                ax.plot(rd.bomb_pos[i, 0], rd.bomb_pos[i, 1], "s", color="#f97316", ms=4)
            dg = lb["diag"]
            ax.set_title(f"{name} t={i / 64:.0f}s\nnet {dg['net'][d, j]:.0f} tw {dg['toward'][d, j]:+.0f} "
                         f"ex {dg['maxexc'][d, j]:.0f}", fontsize=6.5, pad=2)
    fig.suptitle("Intent label examples (grey: previous 1 s; colour: next 2 s; red: enemies at t; "
                 "yellow star: first line of sight to an enemy; tw = units closer to the nearest enemy; ex = max excursion)",
                 fontsize=9)
    fig.tight_layout(rect=(0, 0, 1, 0.98))
    fig.savefig(out_png)
    plt.close(fig)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--matches", nargs="+", default=["b622e9b30d", "0312516b8d", "21e79c0028"])
    ap.add_argument("--per-intent", type=int, default=12)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--out", default=str(C.ROOT / "docs" / "img" / "brain_intent_examples.png"))
    args = ap.parse_args(argv)
    ex = collect(args.matches, args.per_intent, args.seed)
    print({k: len(v) for k, v in ex.items()})
    draw(ex, args.out, args.per_intent)
    print("wrote", args.out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
