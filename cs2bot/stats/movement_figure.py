"""docs/img/sim_movement.png: pro vs bot movement (docs/SIM.md "Movement").

    node tools/movement_traj.mjs --out traj_after.json                 # this code (measured gait)
    node tools/movement_traj.mjs --no-gait --out traj_before.json      # the bodies without it (the code before)
    python -m cs2bot.stats.movement_figure --after-traj traj_after.json --before-traj traj_before.json \\
        --after <runner summary with the gait>.json --before <runner summary with --no-gait>.json

Rows 1-2: paths of T players through the same two corners in the first 40 s of a round, pro (val matches) / bots
before / bots after; green = walking (shift), orange = running, purple = crouched, grey dots = standing still.
Row 3: time shares still / walk / run / crouch (all alive time and while holding an area), walk share against the
audible-threat distance d_eff, corner clearance quantiles.
"""
from __future__ import annotations

import argparse
import json

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

from cs2bot.data import load as L  # noqa: E402

from . import build_movement as B  # noqa: E402
from .common import ASSETS, OUT_DIR, ROOT  # noqa: E402

RADAR = plt.imread(ASSETS / "de_dust2" / "radar.png")
MAP = json.loads((ASSETS / "de_dust2" / "map.json").read_text())
PX, PY, SC = MAP["pos_x"], MAP["pos_y"], MAP["scale"]
# two corners T players pass early in a round: Outside Long -> Long doors, and the bends of upper tunnels
BOXES = [("Outside Long -> Long doors", (150, 950, -350, 650)), ("Upper tunnels", (-1728, -980, 907, 1523))]
COLW, COLR, COLC = "#1a9850", "#e66101", "#7b3294"
GREY, BEFORE, AFTER, PRO = "#9a9a9a", "#bdbdbd", "#2a6fdb", "#333333"


def to_px(x, y):
    return (np.asarray(x) - PX) / SC, (PY - np.asarray(y)) / SC


def pro_tracks(n_matches=6):
    lm = L.list_matches()
    ml = [(m, s) for m, s in zip(lm.match_id, lm.split) if s == "val"][:n_matches]
    D = B.pool(ml)
    m = (D["side"] == 0) & (D["t"] < 40) & ~D["planted"]
    return [D[k][m] for k in ("life", "t", "x", "y", "walk", "duck", "spd")]


def bot_tracks(path):
    a = np.array(json.loads(open(path).read()), dtype=float)
    a = a[a[:, 2] == 0]
    life = a[:, 0] * 100 + a[:, 1]
    return life, a[:, 3], a[:, 4], a[:, 5], a[:, 6] > 0, a[:, 7] > 0, a[:, 8]


def draw_tracks(ax, tr, box, title, max_lives=60):
    life, t, x, y, walk, duck, spd = tr
    x0, x1, y0, y1 = box
    ax.imshow(RADAR, extent=(0, 1024, 1024, 0), cmap="gray", alpha=0.9)
    inb = (x >= x0) & (x <= x1) & (y >= y0) & (y <= y1)
    lives = np.unique(life[inb])[:max_lives]
    n_still = 0
    for lf in lives:
        k = (life == lf) & inb
        px, py = to_px(x[k], y[k])
        sp, wk, dk = spd[k], walk[k], duck[k]
        for i in range(1, len(px)):
            if abs(px[i] - px[i - 1]) + abs(py[i] - py[i - 1]) > 12:
                continue
            col = COLC if dk[i] and sp[i] > 30 else COLW if wk[i] and sp[i] > 30 else COLR
            ax.plot(px[i - 1:i + 1], py[i - 1:i + 1], color=col, lw=0.8, alpha=0.55)
        st = sp < 10
        n_still += int(st.sum())
        ax.scatter(px[st], py[st], s=1.5, color=GREY, alpha=0.5, lw=0)
    a0, b0 = to_px(x0, y1)
    a1, b1 = to_px(x1, y0)
    ax.set_xlim(a0, a1)
    ax.set_ylim(b1, b0)
    ax.set_xticks([])
    ax.set_yticks([])
    ax.set_title(f"{title} ({len(lives)} T lives)", fontsize=9)


def bars(ax, groups, keys, title, ylabel):
    xs = np.arange(len(keys))
    w = 0.8 / len(groups)
    for i, (lab, src, col) in enumerate(groups):
        ax.bar(xs + (i - (len(groups) - 1) / 2) * w, [src.get(k) or 0 for k in keys], w, label=lab, color=col)
    ax.set_xticks(xs)
    ax.set_xticklabels(keys, fontsize=8)
    ax.set_ylabel(ylabel, fontsize=8)
    ax.legend(fontsize=7, frameon=False)
    ax.set_title(title, fontsize=9)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--after-traj", required=True)
    ap.add_argument("--before-traj", required=True)
    ap.add_argument("--after", required=True, help="runner summary with the gait (tools/simulate.mjs)")
    ap.add_argument("--before", required=True, help="runner summary with --no-gait")
    ap.add_argument("--out", default=str(ROOT / "docs/img/sim_movement.png"))
    a = ap.parse_args(argv)
    M = json.loads((OUT_DIR / "movement.json").read_text())
    after = json.loads(open(a.after).read())["movement"]
    before = json.loads(open(a.before).read())["movement"]
    nb, na = json.loads(open(a.before).read())["rounds"], json.loads(open(a.after).read())["rounds"]
    pro = pro_tracks()
    bots = {"before": bot_tracks(a.before_traj), "after": bot_tracks(a.after_traj)}
    fig = plt.figure(figsize=(14, 15))
    gs = fig.add_gridspec(3, 4, height_ratios=[1, 1, 0.85], hspace=0.3, wspace=0.24)
    for bi, (name, box) in enumerate(BOXES):
        for ci, (lab, tr) in enumerate((("pro, 6 val matches", pro), ("bots before", bots["before"]), ("bots after", bots["after"]))):
            ax = fig.add_subplot(gs[bi, ci])
            draw_tracks(ax, tr, box, lab)
            if ci == 0:
                ax.set_ylabel(name, fontsize=10)
    # legend panels on the right of the track rows: mode shares (all alive time / holding an area)
    keys = ["still", "walk", "run", "crouch"]
    ax = fig.add_subplot(gs[0, 3])
    bars(ax, (("pro", M["modes"]["all"], PRO), (f"bots before ({nb} rounds)", before["modes"]["all"], BEFORE),
              (f"bots after ({na} rounds)", after["modes"]["all"], AFTER)), keys, "speed modes, all alive time (16 Hz)", "share of alive time")
    ax = fig.add_subplot(gs[1, 3])
    hb = (before.get("hold") or {}).get("modes") or {}
    bars(ax, (("pro", M["hold"]["all"]["modes"], PRO), ("bots before", hb, BEFORE), ("bots after", after["hold"]["modes"], AFTER)), keys,
         "while holding an area (calm, within 150 u over +-2 s):\nkey taps of the hold shuffle", "share of holding time")
    # walk share vs d_eff
    ax = fig.add_subplot(gs[2, 0:2])
    bins = M["gait"]["walk_share_by_d_eff"]["bins"]
    centers = [(bins[i] + (bins[i + 1] if i + 1 < len(bins) else bins[i] + 500)) / 2 for i in range(len(bins))]
    for lab, vals, col, ls in (("pro train", M["gait"]["walk_share_by_d_eff"]["train"], PRO, "-"),
                               ("pro val+test", M["gait"]["walk_share_by_d_eff"]["val_test"], PRO, ":"),
                               ("bots before", before["walk_share_by_d_eff"]["all"], BEFORE, "-"),
                               ("bots after", after["walk_share_by_d_eff"]["all"], AFTER, "-")):
        v = [np.nan if q is None else q for q in vals]
        ax.plot(centers, v, ls, color=col, label=lab, marker="o", ms=3)
    R = M["gait"]["hear_radius"]
    ax.axvline(R, color="#999", lw=0.8, ls="--")
    ax.text(R + 40, 0.5, f"R = {R} u (footsteps)", fontsize=8, color="#666")
    ax.set_xlabel("d_eff: closest an enemy could be by the team memory (u)", fontsize=8)
    ax.set_ylabel("walk share of moving time (no own contact)", fontsize=8)
    ax.set_ylim(0, 0.62)
    ax.legend(fontsize=7.5, frameon=False)
    ax.set_title("walk (shift) when an enemy could hear the steps", fontsize=9)
    # corner clearance quantiles
    ax = fig.add_subplot(gs[2, 2])
    qs = ["p10", "p25", "p50", "p75", "p90"]
    for lab, src, col in (("pro", M["path"]["corners"]["all"], PRO), ("bots before", before["path"]["corners"]["all"], BEFORE),
                          ("bots after", after["path"]["corners"]["all"], AFTER)):
        ax.plot([10, 25, 50, 75, 90], [src[q] for q in qs], marker="o", color=col, label=lab)
    ax.set_xlabel("quantile (%)", fontsize=8)
    ax.set_ylabel("closest approach to a corner (u)", fontsize=8)
    ax.legend(fontsize=7.5, frameon=False)
    ax.set_title("corner clearance (corners of the nav\nshortest path, 3 s moving windows)", fontsize=9)
    # path ratio quantiles
    ax = fig.add_subplot(gs[2, 3])
    for lab, src, col in (("pro", M["path"]["ratio"], PRO), ("bots before", before["path"]["ratio"], BEFORE), ("bots after", after["path"]["ratio"], AFTER)):
        ax.plot([10, 25, 50, 75, 90], [src[q] for q in qs], marker="o", color=col, label=lab)
    ax.set_xlabel("quantile (%)", fontsize=8)
    ax.set_ylabel("walked / nav shortest path", fontsize=8)
    ax.legend(fontsize=7.5, frameon=False)
    ax.set_title("path length ratio (same windows)", fontsize=9)
    fig.suptitle("Movement: pros vs bots (pro = 40 annotated matches; bots = full_round_rifles, rule brains; before = no gait)", fontsize=11, y=0.995)
    fig.text(0.5, 0.968, "T paths in the first 40 s of a round at 16 Hz: green = walking (shift), orange = running, purple = crouched, grey dots = "
             "standing still (< 10 u/s).  Speed modes: still < 10 u/s; moving > 30 u/s by crouch / walk key / run.", ha="center", fontsize=8.5)
    fig.savefig(a.out, dpi=100, bbox_inches="tight")
    print("wrote", a.out)


if __name__ == "__main__":
    main()
