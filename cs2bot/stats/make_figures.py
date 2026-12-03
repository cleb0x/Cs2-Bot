"""Render docs/img/stats_*.png from web/data/stats/{heatmaps,combat}.json.

    python -m cs2bot.stats.make_figures
"""
from __future__ import annotations

import json

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.colors import LinearSegmentedColormap

from . import common as C

IMG = C.ROOT / "docs" / "img"
RADAR = plt.imread(C.ASSETS / "de_dust2" / "radar.png")
HM = json.loads((C.OUT_DIR / "heatmaps.json").read_text())
CB = json.loads((C.OUT_DIR / "combat.json").read_text())
MAPS = {m["key"]: m for m in HM["maps"]}
COL = {"T": "#d98e04", "CT": "#2a6fdb"}
CMAP = {s: LinearSegmentedColormap.from_list(s, [(0, (0, 0, 0, 0)), (0.05, (*matplotlib.colors.to_rgb(COL[s]), 0.25)),
                                                (1, (*matplotlib.colors.to_rgb(COL[s]), 1.0))]) for s in COL}
plt.rcParams.update({"font.size": 10, "axes.spines.top": False, "axes.spines.right": False})


def grid(key):
    return np.array(MAPS[key]["values"], dtype=float).reshape(64, 64)


def overlay(ax, key, side, gamma=0.7, title=None, floor=0.04):
    ax.imshow(RADAR, extent=(0, 1024, 1024, 0), cmap="gray", alpha=0.85)
    g = grid(key)
    g = np.where(g < floor, 0.0, g) ** gamma
    ax.imshow(g, extent=(0, 1024, 1024, 0), cmap=CMAP[side], vmin=0, vmax=1, interpolation="bilinear")
    ax.set_xticks([]); ax.set_yticks([])
    for sp in ax.spines.values():
        sp.set_visible(False)
    ax.set_title(title or MAPS[key]["label"], fontsize=9)


def fig_positions():
    ph = [("0_20", "0-20 s"), ("20_45", "20-45 s"), ("45_75", "45-75 s"), ("75_plus", "75 s+ pre-plant"), ("post", "post-plant")]
    fig, axs = plt.subplots(2, 5, figsize=(17, 7))
    for r, s in enumerate(("T", "CT")):
        for c, (k, lab) in enumerate(ph):
            overlay(axs[r, c], f"{s}_pos_{k}", s, title=f"{s}  {lab}  (n={MAPS[f'{s}_pos_{k}']['n']:,})")
    fig.suptitle("Where pros stand on Dust2: alive players sampled every 8 ticks, by round phase (colour = relative density, low values hidden)")
    fig.tight_layout(); fig.savefig(IMG / "stats_positions.png", dpi=90); plt.close(fig)


def fig_holds():
    fig, axs = plt.subplots(1, 2, figsize=(14, 7.2))
    for ax, s in zip(axs, ("T", "CT")):
        key = f"{s}_hold_pre"
        overlay(ax, key, s, gamma=0.6, floor=0.06, title=f"{s} holds before the plant (still >= 1 s), arrows = mean view yaw")
        m = MAPS[key]
        yaw = np.array([np.nan if v is None else v for v in m["yaw"]]).reshape(64, 64)
        g = grid(key)
        ii, jj = np.where((g > 0.12) & np.isfinite(yaw))
        for i, j in zip(ii, jj):
            a = np.deg2rad(yaw[i, j])
            ax.arrow(j * 16 + 8, i * 16 + 8, 14 * np.cos(a), -14 * np.sin(a), head_width=6, color="k", lw=0.8, alpha=0.7)
    fig.tight_layout(); fig.savefig(IMG / "stats_holds.png", dpi=90); plt.close(fig)


def fig_events():
    items = [("T_first_contact", "T", "T at first contact"), ("CT_first_contact", "CT", "CT at first contact"),
             ("T_deaths", "T", "T deaths"), ("CT_deaths", "CT", "CT deaths"),
             ("T_util_smoke", "T", "T smokes"), ("CT_util_smoke", "CT", "CT smokes")]
    fig, axs = plt.subplots(2, 3, figsize=(14, 9.4))
    for ax, (k, s, t) in zip(axs.T.ravel() if False else axs.ravel(), items):
        overlay(ax, k, s, gamma=0.7, title=f"{t} (n={MAPS[k]['n']:,})")
    fig.tight_layout(); fig.savefig(IMG / "stats_events.png", dpi=85); plt.close(fig)


def fig_reaction():
    s = np.array(CB["reaction_ms"]["samples"])
    q = CB["reaction_ms"]["quantiles"]
    fig, axs = plt.subplots(1, 2, figsize=(12, 4.2))
    ax = axs[0]
    ax.hist(s, bins=np.arange(0, 1500, 31.25), color="#3a7ca5")
    for k in ("p25", "p50", "p75"):
        ax.axvline(q[k], color="k", ls="--", lw=1, label=f"{k} = {q[k]:.0f} ms")
    ax.legend(fontsize=8, loc="upper right")
    ax.set_xlabel("ms from enemy appearing to first shot"); ax.set_ylabel(f"count (<= 500 samples of n={CB['reaction_ms']['n']:,})")
    ax.set_title("Reaction time (shots within 1.5 s of an appearance)")
    ax = axs[1]
    d = CB["reaction_ms"]["by_distance"]
    labs = [k for k in d if d[k]["p50"] is not None]
    x = np.arange(len(labs))
    ax.errorbar(x, [d[k]["p50"] for k in labs], yerr=[[d[k]["p50"] - d[k]["p25"] for k in labs], [d[k]["p75"] - d[k]["p50"] for k in labs]],
                fmt="o-", color="#3a7ca5", capsize=3)
    ax.set_xticks(x); ax.set_xticklabels([f"{k}\n(n={d[k]['n']})" for k in labs], fontsize=8)
    ax.set_xlabel("distance to enemy (units)"); ax.set_ylabel("median reaction ms (bars p25-p75)")
    ax.set_title("Reaction vs distance")
    fig.tight_layout(); fig.savefig(IMG / "stats_reaction.png", dpi=100); plt.close(fig)


def fig_hit():
    fig, axs = plt.subplots(1, 2, figsize=(12, 4.2))
    bins = CB["hit_prob"]["rifle"]["bins"]
    mid = [(a + b) / 2 for a, b in zip(bins[:-1], bins[1:])]
    cols = {"pistol": "#8c564b", "smg": "#2ca02c", "rifle": "#d62728", "sniper": "#7f7f7f"}
    for c in ("pistol", "smg", "rifle", "sniper"):
        e = CB["hit_prob"][c]
        for mode, ls in (("standing", "-"), ("moving", "--")):
            y = [np.nan if v is None else v for v in e[mode]]
            axs[0].plot(mid, y, ls, marker="o", color=cols[c], label=f"{c} {mode}")
    axs[0].set_xlabel("distance (units)"); axs[0].set_ylabel("P(shot hits | visible enemy near crosshair)")
    # the axis fits every plotted rate (snipers reach 0.6+; with the silenced weapons' hits, docs/DATA.md quirk 11, rifles 0.5)
    top = max([v for c in cols for m in ("standing", "moving") for v in CB["hit_prob"][c][m] if v is not None] + [0.45])
    axs[0].set_title("Hit probability by distance"); axs[0].legend(fontsize=7, ncol=4, loc="upper center")
    axs[0].set_ylim(0, np.ceil(top * 20) / 20 + 0.1)
    e = CB["hit_prob"]["rifle"]
    w = 180
    axs[1].bar(np.array(mid) - w / 2, e["n_standing"], w, label="standing", color="#d62728")
    axs[1].bar(np.array(mid) + w / 2, e["n_moving"], w, label="moving (>34% max speed)", color="#f2a0a0")
    axs[1].set_xlabel("distance (units)"); axs[1].set_ylabel("rifle shots in the sample"); axs[1].legend(); axs[1].set_title("Sample sizes (rifle)")
    fig.tight_layout(); fig.savefig(IMG / "stats_hit_prob.png", dpi=100); plt.close(fig)


def fig_burst():
    fig, axs = plt.subplots(1, 3, figsize=(14, 4))
    for ax, c in zip(axs, ("rifle", "pistol", "smg")):
        e = CB["burst"][c]
        lab = [f"{a}-{b}" for a, b in zip(e["bins"][:-1], e["bins"][1:])]
        tap, bur, spr = (np.array([np.nan if v is None else v for v in e[k]]) for k in ("tap", "burst", "spray"))
        x = np.arange(len(lab))
        ax.bar(x, tap, label="tap (1)", color="#4c78a8")
        ax.bar(x, bur, bottom=tap, label="burst (2-4)", color="#f2b134")
        ax.bar(x, spr, bottom=tap + bur, label="spray (5+)", color="#d1495b")
        ax.set_xticks(x); ax.set_xticklabels([f"{l}\nn={n}" for l, n in zip(lab, e["n"])], fontsize=7)
        ax.set_title(f"{c}: trigger pulls by distance"); ax.set_ylim(0, 1)
    axs[0].legend(fontsize=8, loc="upper center", bbox_to_anchor=(0.5, -0.18), ncol=3); axs[0].set_ylabel("share of trigger pulls")
    fig.tight_layout(); fig.savefig(IMG / "stats_burst.png", dpi=100); plt.close(fig)


def main(argv=None):
    import argparse
    argparse.ArgumentParser(description="Redraw the stats figures into docs/img from web/data/stats/*.json.").parse_args(argv)
    IMG.mkdir(parents=True, exist_ok=True)
    for f in (fig_positions, fig_holds, fig_events, fig_reaction, fig_hit, fig_burst):
        f()
        print("done", f.__name__)


if __name__ == "__main__":
    main()
