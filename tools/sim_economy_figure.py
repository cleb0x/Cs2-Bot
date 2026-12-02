"""docs/img/sim_economy.png: pro vs bot buy class mix by round of the half, and win rate by buy matchup.

    /home/user/cs2-venv/bin/python tools/sim_economy_figure.py [--in web/data/sim/sim_match.json] [--out docs/img/sim_economy.png]

Bot: the `economy` block of the match summary (tools/simulate_match.mjs). Pro: its `reference.economy` block (all rounds of
the 40 annotated matches, cs2bot/stats/build_economy.py pro_reference_from). Same class definition on both sides: team
equipment value at freeze end against the pro class borders; round 1 of each half is the pistol round.
"""
import argparse
import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
CLS = ["pistol", "eco", "force", "full"]
# one hue light -> dark for the ordinal classes (eco < force < full); the pistol round has its own hue
FILL = {"pistol": "#f2a600", "eco": "#9cc4f2", "force": "#3b82d9", "full": "#173f75"}
LABEL = {"pistol": "pistol round", "eco": "eco", "force": "force / half buy", "full": "full buy"}
PRO, BOT = "#257de0", "#f47230"
INK, INK2, GRID = "#191919", "#666666", "#e6e6e6"


def stack(ax, rows, title):
    x = np.arange(1, 13)
    bottom = np.zeros(12)
    for c in CLS:
        v = np.array([(r.get(c) or 0.0) if r.get("n") else 0.0 for r in rows])
        ax.bar(x, v, 0.78, bottom=bottom, color=FILL[c], edgecolor="white", linewidth=1.5, label=LABEL[c])
        bottom += v
    for xi, r in zip(x, rows):
        ax.text(xi, 1.015, str(r.get("n", 0)), ha="center", va="bottom", fontsize=6.5, color=INK2)
    ax.set_xlim(0.4, 12.6)
    ax.set_ylim(0, 1.08)
    ax.set_xticks(x)
    ax.set_yticks([0, 0.25, 0.5, 0.75, 1.0])
    ax.set_yticklabels(["0", "25%", "50%", "75%", "100%"])
    ax.set_title(title, fontsize=10, color=INK, loc="left")
    ax.tick_params(colors=INK2, labelsize=8, length=0)
    for s in ("top", "right", "left"):
        ax.spines[s].set_visible(False)
    ax.spines["bottom"].set_color(GRID)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="inp", default="web/data/sim/sim_match.json")
    ap.add_argument("--out", default="docs/img/sim_economy.png")
    a = ap.parse_args()
    S = json.loads((ROOT / a.inp).read_text())
    E, R = S["economy"], S["reference"]["economy"]
    fig = plt.figure(figsize=(12, 9.2), dpi=150)
    gs = fig.add_gridspec(3, 2, height_ratios=[1, 1, 1.05], hspace=0.55, wspace=0.12)
    for i, side in enumerate(("T", "CT")):
        for j, (who, src) in enumerate((("Pro", R), ("Bots", E))):
            ax = fig.add_subplot(gs[i, j])
            stack(ax, src["class_mix_by_round_of_half"][side], f"{who}, {side} side: team buy class by round of the half")
            if i == 1:
                ax.set_xlabel("round of the half (numbers above the bars: team-rounds)", fontsize=8, color=INK2)
    h, lab = fig.axes[0].get_legend_handles_labels()
    fig.legend(h, lab, loc="upper center", ncol=4, frameon=False, fontsize=9, bbox_to_anchor=(0.5, 0.995))
    # win rate by matchup
    ax = fig.add_subplot(gs[2, :])
    keys = ["eco_vs_full", "force_vs_full", "full_vs_full", "full_vs_force", "full_vs_eco", "eco_vs_eco", "force_vs_force", "eco_vs_force", "force_vs_eco"]
    keys = [k for k in keys if k in R["matchup"] and R["matchup"][k]["n"] >= 10]
    y = np.arange(len(keys))
    pv = [R["matchup"][k]["win"] for k in keys]
    bv = [E["matchup"].get(k, {}).get("win") for k in keys]
    ax.barh(y - 0.19, pv, 0.36, color=PRO, label="pro")
    ax.barh(y + 0.19, [v if v is not None else 0 for v in bv], 0.36, color=BOT, label="bots")
    for yi, k, p, b in zip(y, keys, pv, bv):
        ax.text(p + 0.01, yi - 0.19, f"{p:.0%} (n {R['matchup'][k]['n']})", va="center", fontsize=7.5, color=INK)
        bn = E["matchup"].get(k, {}).get("n", 0)
        ax.text((b or 0) + 0.01, yi + 0.19, f"{b:.0%} (n {bn})" if b is not None else "no rounds", va="center", fontsize=7.5, color=INK)
    ax.set_yticks(y)
    ax.set_yticklabels([k.replace("_vs_", " vs ").replace("force", "force") for k in keys], fontsize=8.5, color=INK)
    ax.invert_yaxis()
    ax.set_xlim(0, 1.12)
    ax.set_xticks([0, 0.25, 0.5, 0.75, 1.0])
    ax.set_xticklabels(["0", "25%", "50%", "75%", "100%"])
    ax.axvline(0.5, color=GRID, lw=1, zorder=0)
    ax.tick_params(colors=INK2, labelsize=8, length=0)
    for s in ("top", "right", "left"):
        ax.spines[s].set_visible(False)
    ax.spines["bottom"].set_color(GRID)
    ax.set_title("Win rate of a team by its buy against the enemy's buy (rounds 2-12 of a half and overtime)", fontsize=10, color=INK, loc="left")
    ax.legend(loc="lower right", frameon=False, fontsize=8.5)
    m = S.get("match", {})
    fig.text(0.01, 0.005, f"Bots: {m.get('matches')} simulated matches, {m.get('rounds')} rounds (tools/simulate_match.mjs). Pro: all rounds of the 40 annotated matches. "
             f"Class from the team equipment value at freeze end (borders \\${R['class_borders'][0]:,} / \\${R['class_borders'][1]:,}).", fontsize=7.5, color=INK2)
    out = ROOT / a.out
    out.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out, bbox_inches="tight", facecolor="white")
    print(f"wrote {out.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
