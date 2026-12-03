"""docs/img/sim_aim_calibration.png: validation of the ballistics and of the simulated aim (docs/SIM.md "Aim").

    /home/user/cs2-venv/bin/python tools/aim_figure.py [--sim web/data/sim/sim_rules.json] [--out docs/img/sim_aim_calibration.png]

Panels:
  1. Ballistic replay of recorded pro shots (aim.json ballistics.calibration): predicted vs actual hit rate by distance,
     rifles standing / moving and pistols standing.
  2. Crosshair error to the head at the first shot of an engagement by distance: pro (aim.json shots) vs bot (the
     simulator summary's aim block), median with the 25-75% band.
  3. Rifle hit rate by shot index within the trigger pull: bot (target visible, within 10 deg of the crosshair) vs the
     same pro population (combat.json hit_prob_by_bullet), with the replay population (any enemy within 10 deg of the
     view, visible or not) for reference.
  4. The trigger checked on the pros' own crosshair trajectories (val + test appearances, aim.json trigger.check): the
     head error at the first shot, pro vs the fitted trigger hazard vs a trigger at the measured time wherever the
     crosshair is (the previous bots' rule).
"""
import argparse
import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
BLUE, ORANGE, AQUA = "#257de0", "#f47230", "#00b894"   # categorical slots 1-3 of the reference palette
INK, INK2, GRID = "#191919", "#666666", "#e6e6e6"


def style(ax, title, xlabel, ylabel):
    ax.set_title(title, loc="left", fontsize=11, color=INK, pad=16)
    ax.set_xlabel(xlabel, color=INK2, fontsize=9)
    ax.set_ylabel(ylabel, color=INK2, fontsize=9)
    ax.grid(True, color=GRID, linewidth=0.8)
    ax.set_axisbelow(True)
    for s in ("top", "right"):
        ax.spines[s].set_visible(False)
    for s in ("left", "bottom"):
        ax.spines[s].set_color("#bbbbbb")
    ax.tick_params(colors=INK2, labelsize=8)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sim", default=str(ROOT / "web/data/sim/sim_rules.json"))
    ap.add_argument("--out", default=str(ROOT / "docs/img/sim_aim_calibration.png"))
    args = ap.parse_args()
    aim = json.load(open(ROOT / "web/data/stats/aim.json"))
    sim = json.load(open(args.sim))
    cal = aim["ballistics"]["calibration"]
    fig, axs = plt.subplots(1, 4, figsize=(20, 4.6), dpi=130)
    fig.patch.set_facecolor("white")

    # 1. predicted vs actual pro hit rate by distance
    ax = axs[0]
    for (cat, mot, color, label) in (("rifle", "standing", BLUE, "rifle, standing"), ("rifle", "moving", ORANGE, "rifle, moving"),
                                     ("pistol", "standing", AQUA, "pistol, standing")):
        row = cal["by_category"][cat]
        bins = row["bins"]
        xs, pr, ac, ns = [], [], [], []
        for i, b in enumerate(row[mot]):
            if b.get("n", 0) >= 100 and b.get("pred") is not None:
                xs.append((bins[i] + bins[i + 1]) / 2); pr.append(b["pred"] * 100); ac.append(b["actual"] * 100); ns.append(b["n"])
        ax.plot(xs, ac, "-o", color=color, lw=2, ms=6, label=f"{label}: actual")
        ax.plot(xs, pr, "--", color=color, lw=2, marker="o", ms=6, mfc="white", label=f"{label}: replay")
    ov = cal["overall"]
    style(ax, "Pro shots replayed through ballistics.js", "distance to the enemy (units)", "hit rate per shot (%)")
    ax.text(0.0, 1.0, f"{ov['n']:,} pro shots with an enemy within 10° of the view; overall replay {ov['pred'] * 100:.1f}%, actual {ov['actual'] * 100:.1f}%",
            transform=ax.transAxes, ha="left", va="bottom", fontsize=7.5, color=INK2)
    ax.legend(fontsize=7.5, frameon=False, loc="upper right", ncol=1)
    ax.set_ylim(0, None)

    # 2. crosshair error at the first shot by distance
    ax = axs[1]
    pro = aim["shots"]["head_error_deg_first_shot_by_distance"]
    bot = (sim.get("aim") or {}).get("head_error_deg_first_shot_by_distance") or []
    for rows, color, label, dx in ((pro, BLUE, "pro", -25), (bot, ORANGE, "bot", 25)):
        rows = [r for r in rows if r.get("n", 0) >= 20 and r.get("p50") is not None]
        xs = [(r["lo"] + r["hi"]) / 2 + dx for r in rows]
        ax.vlines(xs, [r["p25"] for r in rows], [r["p75"] for r in rows], color=color, lw=6, alpha=0.35)
        ax.plot(xs, [r["p50"] for r in rows], "-o", color=color, lw=2, ms=6, label=f"{label} (median, 25-75% bar)")
    style(ax, "Crosshair error at the first shot", "distance to the enemy (units)", "angle from the crosshair to the head centre (°)")
    ax.legend(fontsize=8, frameon=False, loc="upper right")
    ax.set_ylim(0, None)

    # 3. rifle hit rate by shot index: the bots' population (the target visible and within 10 deg of the crosshair)
    #    against the same pro population (combat.json hit_prob_by_bullet, killing shots included); the replay
    #    population (every shot with an enemy within 10 deg of the view, visible or not) for reference
    ax = axs[2]
    pr = cal["by_shot_index"]
    combat = json.load(open(ROOT / "web/data/stats/combat.json"))
    pv = {r["shots"]: r for r in (combat.get("hit_prob_by_bullet") or {}).get("rifle", [])}
    bs = {r["shots"]: r for r in (sim.get("aim") or {}).get("rifle_hit_rate_by_shot_index", [])}
    keys = [r["shots"].replace("-30", "-99") for r in pr]
    labels = [k.replace("-99", "+") for k in keys]
    labels = [lb if lb.split("-")[0] != lb.split("-")[-1] else lb.split("-")[0] for lb in labels]
    x = list(range(len(pr)))
    if pv:
        ax.plot(x, [pv[k]["hit"] * 100 if k in pv else None for k in keys], "-o", color=BLUE, lw=2, ms=6, label="pro, visible target in the cone (bots' population)")
    ax.plot(x, [r["actual"] * 100 for r in pr], "-", color=BLUE, lw=1, alpha=0.5, label="pro, any enemy within 10° (replay population)")
    ax.plot(x, [r["pred"] * 100 for r in pr], "--", color=BLUE, lw=1, alpha=0.5, label="... its ballistic replay")
    yb = [bs[k]["hit_rate"] * 100 if k in bs and bs[k]["n"] >= 20 else None for k in keys]
    ax.plot([i for i, v in zip(x, yb) if v is not None], [v for v in yb if v is not None], "-o", color=ORANGE, lw=2, ms=6, label="bot (target visible, within 10°)")
    ax.set_xticks(x, labels)
    style(ax, "Rifle hit rate by bullet of the trigger pull", "bullet number in the pull", "hit rate per shot (%)")
    ax.legend(fontsize=7.5, frameon=False, loc="lower left")
    ax.set_ylim(0, None)

    # 4. the trigger on the pros' own trajectories
    ax = axs[3]
    tr = aim.get("trigger")
    if tr:
        ck = tr["check"]["val_test"]
        qs = ("p10", "p25", "p50", "p75", "p90")
        xq = [10, 25, 50, 75, 90]
        for case, ls in (("aimed", "-"), ("flick", ":")):
            h = ck[case]["head_error_deg_first_shot"]
            ax.plot(xq, [h["pro"][q] for q in qs], ls, color=BLUE, lw=2, marker="o", ms=5, label=f"{case}: pro")
            ax.plot(xq, [h["model"][q] for q in qs], ls, color=ORANGE, lw=2, marker="o", ms=5, label=f"{case}: trigger hazard")
            ax.plot(xq, [h["time_only"][q] for q in qs], ls, color=INK2, lw=1.5, marker="o", ms=4, mfc="white", label=f"{case}: at the measured time")
        ax.set_yscale("log")
        ax.text(0.0, 1.0, f"{ck['n_engagements']:,} val + test appearances with a first shot, recorded crosshair trajectories",
                transform=ax.transAxes, ha="left", va="bottom", fontsize=7.5, color=INK2)
    style(ax, "Trigger on the pros' own crosshair paths", "quantile (%)", "head error at the first shot (°, log)")
    ax.legend(fontsize=7, frameon=False, loc="upper left", ncol=1)

    fig.text(0.01, 0.01, f"Pro: 40 annotated matches (aim.json; the bullet panel's visible-target curve: combat.json hit_prob_by_bullet, killing shots included). Bot: {sim.get('rounds')} rounds of {sim.get('scenario')} ({Path(args.sim).name}), rule brains.",
             fontsize=8, color=INK2)
    fig.tight_layout(rect=(0, 0.04, 1, 1))
    fig.savefig(args.out, facecolor="white")
    print("wrote", args.out)


if __name__ == "__main__":
    main()
