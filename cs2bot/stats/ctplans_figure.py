"""docs/img/sim_ct_plans.png: the measured CT plan layer and throw choices, pros against bots (docs/SIM.md
"CT plan layer (measured)").

    python -m cs2bot.stats.ctplans_figure --before 'runs/main_s*.json' --after 'runs/ct_s*.json' [--before-ct 'runs/rot_s*.json'] \
        [--out docs/img/sim_ct_plans.png]

--before / --after: globs of tools/simulate.mjs summaries (full_round_rifles, the same seeds), pooled. --before-ct: the
CT rotation metrics of the before code when its summaries have no `ct_plans` (files holding a `ct_plans` block or the
bare block, e.g. web/js/sim/ctmetrics.js attached to the before code on the same seeds).
Row 1: CT positions 20-45 s (pro heatmap, bots before, bots after) and the Pearson correlation of the bots' CT
position heatmaps with the pros' by phase. Row 2: calibration of the fitted rotation and leave hazards on val / test
(ctplans.json), rotation timing quantiles (pro full-buy rounds: ctplans.json validation, bots: summary.ct_plans), grenades per round by
side and kind (pro full buy: the runner's utility.json reference, bots before / after).
"""
from __future__ import annotations

import argparse
import glob
import json

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

from .common import ASSETS, OUT_DIR, ROOT  # noqa: E402

RADAR = plt.imread(ASSETS / "de_dust2" / "radar.png")
PRO, BEFORE, AFTER = "#333333", "#bdbdbd", "#2a6fdb"
PHASES = ["0_20", "20_45", "45_75", "75_plus", "post"]


def pooled_map(files, key):
    tot = None
    for f in files:
        s = json.load(open(f))
        m = next(q for q in s["heatmaps"]["maps"] if q["key"] == key)
        v = np.array(m["values"], float)
        tot = v if tot is None else tot + v
    return tot


def pearson(a, b):
    a, b = a - a.mean(), b - b.mean()
    return float((a * b).sum() / np.sqrt((a * a).sum() * (b * b).sum()))


def heat(ax, v, title):
    ax.imshow(RADAR, extent=(0, 1024, 1024, 0))
    g = v.reshape(64, 64)
    g = g / (g.max() or 1)
    ax.imshow(np.ma.masked_less(g, 0.02), extent=(0, 1024, 1024, 0), cmap="magma", alpha=0.75, vmin=0, vmax=0.6)
    ax.set_title(title, fontsize=9)
    ax.set_xticks([]); ax.set_yticks([])


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--before", required=True)
    ap.add_argument("--after", required=True)
    ap.add_argument("--before-ct", default=None)
    ap.add_argument("--out", default=str(ROOT / "docs" / "img" / "sim_ct_plans.png"))
    a = ap.parse_args(argv)
    fb, fa = sorted(glob.glob(a.before)), sorted(glob.glob(a.after))
    pro = {m["key"]: np.array(m["values"], float) for m in json.loads((OUT_DIR / "heatmaps.json").read_text())["maps"]}
    D = json.loads((OUT_DIR / "ctplans.json").read_text())
    REF = json.load(open(fa[0]))["reference"]["utility"]      # the runner's pro reference (utility.json, full buy)
    nb = sum(json.load(open(f))["rounds"] for f in fb)
    na = sum(json.load(open(f))["rounds"] for f in fa)

    fig = plt.figure(figsize=(16, 8.6))
    gs = fig.add_gridspec(2, 4, width_ratios=[1, 1, 1, 1.15], hspace=0.28, wspace=0.22)
    heat(fig.add_subplot(gs[0, 0]), pro["CT_pos_20_45"], "CT positions 20-45 s: pros (40 matches)")
    heat(fig.add_subplot(gs[0, 1]), pooled_map(fb, "CT_pos_20_45"), f"bots before ({nb} rounds)")
    heat(fig.add_subplot(gs[0, 2]), pooled_map(fa, "CT_pos_20_45"), f"bots after: copied pro set-ups ({na} rounds)")
    ax = fig.add_subplot(gs[0, 3])
    x = np.arange(len(PHASES))
    for i, (lab, fs, col) in enumerate((("before", fb, BEFORE), ("after", fa, AFTER))):
        r = [pearson(pooled_map(fs, "CT_pos_" + ph), pro["CT_pos_" + ph]) for ph in PHASES]
        ax.bar(x + (i - 0.5) * 0.38, r, 0.38, color=col, label=lab)
        for xi, v in zip(x, r):
            ax.text(xi + (i - 0.5) * 0.38, v + 0.01, f"{v:.2f}", ha="center", fontsize=7)
    ax.set_xticks(x, ["0-20 s", "20-45 s", "45-75 s", "75 s+", "after plant"], fontsize=8)
    # the legend sits above r = 1, clear of the bars and their labels
    ax.set_ylim(0, 1.2); ax.set_yticks(np.arange(0, 1.01, 0.2)); ax.set_ylabel("Pearson r with the pro heatmap")
    ax.set_title("CT position heatmaps by phase vs pros", fontsize=9); ax.legend(fontsize=8, loc="upper left", ncol=2)

    # calibration of the hazards on val / test
    ax = fig.add_subplot(gs[1, 0])
    for name, col, lab in (("rotation", "#d7301f", "rotation"), ("leave", "#238b45", "leave a station")):
        c = np.array(D[name]["fit"]["calibration_val_test"], float)
        ax.plot(c[:, 0] * 100, c[:, 1] * 100, "o-", color=col, label=f"{lab} (n {D[name]['fit']['n_val_test']:,})", ms=4)
    for k, col in (("flash", "#6a51a3"), ("he", "#e6550d"), ("molotov", "#fd8d3c")):
        c = np.array(D["throws"]["kinds"][k]["fit"]["calibration_val_test"], float)
        ax.plot(c[:, 0] * 100, c[:, 1] * 100, "s--", color=col, label=f"reactive {k}", ms=3, lw=1)
    m = max(ax.get_xlim()[1], ax.get_ylim()[1])
    ax.plot([0, m], [0, m], color="#999", lw=0.8)
    ax.set_xlabel("predicted hazard per 0.25 s (%), deciles"); ax.set_ylabel("observed (%)")
    ax.set_title("Fitted on train, checked on val / test", fontsize=9); ax.legend(fontsize=7)

    # rotation timing
    ax = fig.add_subplot(gs[1, 1])
    qs = ["p10", "p25", "p50", "p75", "p90"]
    V = D["validation"]["full_buy"]                            # rounds where both teams bought fully (full_round_rifles)
    ca = [json.load(open(f))["ct_plans"] for f in fa]
    cb = [json.load(open(f)) for f in sorted(glob.glob(a.before_ct))] if a.before_ct else [json.load(open(f)).get("ct_plans") for f in fb]
    cb = [c.get("ct_plans", c) for c in cb if c]
    for row, key, lab in ((1, "rotation_start_s", "start (s into the round)"), (0, "rotation_after_first_info_s", "after first info on that side (s)")):
        pv = [V[key][q] for q in qs]
        av = [float(np.mean([c[key][q] for c in ca])) for q in qs]
        ax.plot(pv, [row + 0.18] * 5, "o-", color=PRO, ms=5)
        if cb:
            bv = [float(np.mean([c[key][q] for c in cb])) for q in qs]
            ax.plot(bv, [row] * 5, "o-", color=BEFORE, ms=5)
        ax.plot(av, [row - 0.18] * 5, "o-", color=AFTER, ms=5)
        ax.text(1, row + 0.36, lab, fontsize=8)
    rp = float(np.mean([c["rotations_per_round"] for c in ca]))
    ax.plot([], [], "o-", color=PRO, label=f"pros (full buy): {V['rotations_per_round']:.2f} per round")
    if cb:
        ax.plot([], [], "o-", color=BEFORE, label=f"bots before: {float(np.mean([c['rotations_per_round'] for c in cb])):.2f} per round")
    ax.plot([], [], "o-", color=AFTER, label=f"bots after: {rp:.2f} per round")
    ax.set_yticks([]); ax.set_ylim(-0.5, 2.3); ax.set_xlabel("p10 / p25 / p50 / p75 / p90 (s)")
    ax.set_title("CT rotations (same definition for pros and bots)", fontsize=9); ax.legend(fontsize=8, loc="upper right")

    # grenades per round
    kinds = ["smoke", "flash", "he", "molotov"]
    for col_i, side in ((2, "CT"), (3, "T")):
        ax = fig.add_subplot(gs[1, col_i])
        pv = [REF["per_round"][side][k] for k in kinds]
        bv = [float(np.mean([json.load(open(f))["utility"]["per_round"][side][k] for f in fb])) for k in kinds]
        av = [float(np.mean([json.load(open(f))["utility"]["per_round"][side][k] for f in fa])) for k in kinds]
        x = np.arange(4)
        for i, (v, col, lab) in enumerate(((pv, PRO, "pros (full buy)"), (bv, BEFORE, "before"), (av, AFTER, "after"))):
            ax.bar(x + (i - 1) * 0.27, v, 0.27, color=col, label=lab)
        heb = float(np.mean([json.load(open(f))["utility"]["he_enemy_damage_per_round"][side] for f in fb]))
        hea = float(np.mean([json.load(open(f))["utility"]["he_enemy_damage_per_round"][side] for f in fa]))
        hep = REF["he_enemy_damage_per_round"][side]
        blb = float(np.mean([json.load(open(f))["utility"]["enemies_blinded_per_flash"][side] for f in fb]))
        bla = float(np.mean([json.load(open(f))["utility"]["enemies_blinded_per_flash"][side] for f in fa]))
        blp = REF["enemies_blinded_per_flash"][side]
        ax.text(0.02, 0.97, f"HE damage / round: pro {hep:.1f}, before {heb:.1f}, after {hea:.1f}\n"
                            f"blinded / flash: pro {blp:.2f}, before {blb:.2f}, after {bla:.2f}",
                transform=ax.transAxes, va="top", fontsize=7)
        ax.set_xticks(x, kinds); ax.set_ylim(0, max(max(pv), max(av), max(bv)) * 1.6)
        ax.set_title(f"{side} grenades per round", fontsize=9)
        if side == "CT":
            ax.legend(fontsize=7, loc="upper right", bbox_to_anchor=(1.0, 0.86))
    fig.suptitle("CT plan layer and throw choices measured from pro rounds: copied set-ups, leave / rotation / reactive-throw hazards", fontsize=11)
    fig.savefig(a.out, dpi=110, bbox_inches="tight")
    print("wrote", a.out)


if __name__ == "__main__":
    main()
