"""docs/img/sim_tplans.png: T plans copied from pro rounds, pros against the bots before / after (docs/SIM.md "T plans").

    node tools/simulate.mjs ... --out before.json   (and after.json)        # runner summaries (heatmaps)
    node tools/tplans_check.mjs ... --out check_before.json                 # commit / plant times (and check_after.json)
    python -m cs2bot.stats.tplans_figure --before before*.json --after after*.json \\
        --before-check check_before*.json --after-check check_after*.json [--out docs/img/sim_tplans.png]
    (each argument takes one or more files: chunks of one run are pooled)

Rows 1-2: T positions 20-45 s and 45-75 s (heatmaps, each map divided by its maximum): pros (heatmaps.json), bots
before, bots after. Row 3: the commit time (first T on the target site; Kaplan-Meier, rounds without one censored) and
the plant time as cumulative shares of rounds, pros (full class, train and val + test) and bots; Pearson correlation of
the bots' T position heatmaps with the pros' per phase.
"""
from __future__ import annotations

import argparse
import json

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

from . import build_tplans as B  # noqa: E402
from .common import ASSETS, OUT_DIR, ROOT  # noqa: E402

RADAR = plt.imread(ASSETS / "de_dust2" / "radar.png")
PRO, BEFORE, AFTER, VAL = "#333333", "#b0b0b0", "#2a6fdb", "#e08214"
PHASES = [("T_pos_0_20", "0-20 s"), ("T_pos_20_45", "20-45 s"), ("T_pos_45_75", "45-75 s"), ("T_pos_75_plus", "75 s +"), ("T_pos_post", "after the plant")]


def maps_of(summaries):
    """heatmaps of one or more runner summaries of the same scenario (chunks of a run): each map is divided by its
    maximum in a summary, so each chunk is turned back into a distribution (divided by its sum) and the chunks are summed
    weighted by their sample counts n"""
    out = {}
    for s in summaries:
        for m in s["heatmaps"]["maps"]:
            v = np.asarray(m["values"], float)
            v = v / max(v.sum(), 1e-12) * (m.get("n") or 1)
            out[m["key"]] = v if m["key"] not in out else out[m["key"]] + v
    return out


def load_checks(paths):
    """tplans_check outputs (chunks of a run): one rounds_list"""
    cc = [json.loads(open(p).read()) for p in paths]
    return {"rounds": sum(c["rounds"] for c in cc), "rounds_list": [r for c in cc for r in c["rounds_list"]]}


def km_curve(times, events, tmax=115.0):
    kt, ks = B.km(times, events)
    xs = np.linspace(0, tmax, 231)
    return xs, 1 - B.km_at(kt, ks, xs)


def share_curve(times, n, tmax=115.0):
    """cumulative share of all n rounds with the event by t (no censoring: a plant is a round outcome)"""
    xs = np.linspace(0, tmax, 231)
    t = np.sort(np.asarray(times, float))
    return xs, np.searchsorted(t, xs, side="right") / max(n, 1)


def check_curves(chk, key):
    rl = chk["rounds_list"]
    if key == "commit":
        T = [r["commit"]["t"] if r["commit"] else r.get("censor", 115.0) for r in rl]
        E = [r["commit"] is not None for r in rl]
        return km_curve(T, E)
    return share_curve([r["plant_t"] for r in rl if r["plant_t"] is not None], len(rl))


def pro_curves(R, split, key):
    rr = [r for r in R if (r["split"] == "train") == (split == "train") and r["cls"] == "full"]
    if key == "commit":
        T = [r["commit"]["t"] if r["commit"] else r["censor"] for r in rr]
        E = [r["commit"] is not None for r in rr]
        return km_curve(T, E)
    return share_curve([r["plant_t"] for r in rr if r["plant_t"] is not None], len(rr))


def heat(ax, v, title):
    ax.imshow(RADAR, extent=(0, 1024, 1024, 0), cmap="gray", alpha=0.85)
    g = v.reshape(64, 64)
    g = g / max(g.max(), 1e-9)
    ax.imshow(np.ma.masked_less(g, 0.03), extent=(0, 1024, 1024, 0), cmap="inferno", alpha=0.75, vmin=0, vmax=1)
    ax.set_title(title, fontsize=10)
    ax.set_xticks([]); ax.set_yticks([])


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--before", required=True, nargs="+"); ap.add_argument("--after", required=True, nargs="+")
    ap.add_argument("--before-check", required=True, nargs="+"); ap.add_argument("--after-check", required=True, nargs="+")
    ap.add_argument("--out", default=str(ROOT / "docs" / "img" / "sim_tplans.png"))
    a = ap.parse_args(argv)
    pro = {m["key"]: np.asarray(m["values"], float) for m in json.loads((OUT_DIR / "heatmaps.json").read_text())["maps"]}
    mb = maps_of([json.loads(open(f).read()) for f in a.before])
    ma = maps_of([json.loads(open(f).read()) for f in a.after])
    cb, ca = load_checks(a.before_check), load_checks(a.after_check)
    R, _ = B.all_rounds()
    for r in R:
        r["cls"] = B.t_class(r); r["commit"] = B.commit_of(r); r["censor"] = B.censor_of(r)

    fig = plt.figure(figsize=(15, 13.4))
    gs = fig.add_gridspec(3, 3, height_ratios=[1, 1, 0.8], hspace=0.14, wspace=0.24, top=0.95, bottom=0.05, left=0.05, right=0.98)
    for row, (key, lab) in enumerate([PHASES[1], PHASES[2]]):
        for col, (v, who) in enumerate([(pro[key], "pros"), (mb[key], "bots before"), (ma[key], "bots after")]):
            ax = fig.add_subplot(gs[row, col])
            r = "" if who == "pros" else f" (r = {np.corrcoef(v, pro[key])[0, 1]:.2f})"
            heat(ax, v, f"T positions {lab}: {who}{r}")
    for col, key in enumerate(("commit", "plant")):
        ax = fig.add_subplot(gs[2, col])
        for (x, y), c, lab, ls in ((pro_curves(R, "train", key), PRO, "pros, train (full class)", "-"),
                                   (pro_curves(R, "valtest", key), VAL, "pros, val + test", "--"),
                                   (check_curves(cb, key), BEFORE, f"bots before ({cb['rounds']} rounds)", "-"),
                                   (check_curves(ca, key), AFTER, f"bots after ({ca['rounds']} rounds)", "-")):
            ax.plot(x, y, color=c, ls=ls, lw=2, label=lab)
        ax.set_xlim(0, 115); ax.set_ylim(0, 1)
        ax.set_xlabel("round time (s)")
        ax.set_ylabel("share of rounds")
        ax.set_title("first T on the target site (commit), Kaplan-Meier" if key == "commit" else "plant (share of all rounds planted by t)", fontsize=10)
        ax.grid(alpha=0.3)
        ax.legend(fontsize=8, loc="upper left")
    ax = fig.add_subplot(gs[2, 2])
    xs = np.arange(len(PHASES))
    rb = [np.corrcoef(mb[k], pro[k])[0, 1] for k, _ in PHASES]
    ra = [np.corrcoef(ma[k], pro[k])[0, 1] for k, _ in PHASES]
    ax.bar(xs - 0.2, rb, 0.4, color=BEFORE, label="before")
    ax.bar(xs + 0.2, ra, 0.4, color=AFTER, label="after")
    for x, v in zip(xs, ra):
        ax.text(x + 0.2, v + 0.01, f"{v:.2f}", ha="center", fontsize=8)
    for x, v in zip(xs, rb):
        ax.text(x - 0.2, v + 0.01, f"{v:.2f}", ha="center", fontsize=8, color="#666")
    ax.set_xticks(xs); ax.set_xticklabels([l for _, l in PHASES], fontsize=8)
    # headroom above r = 1 for the legend, so it covers no bar (the bars start at 0)
    ax.set_ylim(0, 1.25); ax.set_yticks(np.linspace(0, 1, 6)); ax.set_ylabel("Pearson r with the pro heatmap")
    ax.set_title("T position heatmaps by phase: bots vs pros", fontsize=10)
    ax.legend(fontsize=8, loc="upper center", ncol=2); ax.grid(alpha=0.3, axis="y")
    fig.suptitle("T plans copied from pro rounds (tplan.js): positions, commit and plant against the pros", fontsize=13, y=0.985)
    fig.savefig(a.out, dpi=80, bbox_inches="tight")
    print("wrote", a.out)


if __name__ == "__main__":
    main()
