"""docs/img/sim_postplant.png: the post-plant, retake and defuse layer, pros against the bots before / after
(docs/SIM.md "Post-plant, retake and defuse").

    node tools/postplant_check.mjs ... --out check_before.json --summary-out before.json   (and the after files)
    python -m cs2bot.stats.postplant_figure --before before*.json --after after*.json \\
        --before-check check_before*.json --after-check check_after*.json [--out docs/img/sim_postplant.png]
    (each argument takes one or more files: chunks of one run are pooled)

Rows 1-2: T and CT positions after the plant (heatmaps, each map divided by its maximum): pros (heatmaps.json), bots
before, bots after, with the Pearson r of the bots' map with the pros'. Row 3: the retake start (the first CT within
600 u of the bomb) as the cumulative share of the planted rounds with a CT alive at the plant, by the seconds after the
plant; the time left at the start of the completed defuses (cumulative share of the planted rounds); the outcomes of
the planted rounds with a CT alive: pros, pros reweighted to the bots' alive counts at the plant (postplant.json
pro.full_buy.by_alive, the comparison of ppmetrics.js reweightedComparison), bots before and after. Pros: the full-buy
planted rounds of postplant.json (all 40 matches).
"""
from __future__ import annotations

import argparse
import json

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402

from .common import ASSETS, OUT_DIR, ROOT  # noqa: E402
from .tplans_figure import maps_of, heat  # noqa: E402

PRO, BEFORE, AFTER = "#333333", "#b0b0b0", "#2a6fdb"


def load_checks(paths):
    cc = [json.loads(open(p).read()) for p in paths]
    return {"rounds": sum(c["rounds"] for c in cc), "rounds_list": [r for c in cc for r in c["rounds_list"]]}


def bot_numbers(chk):
    P = [r for r in chk["rounds_list"] if r["plant"]]
    wct = [r for r in P if r["plant"]["CT"] > 0]
    start = sorted(r["start"] for r in wct if r.get("start") is not None and r["start"] > 0.25)
    n_in = sum(1 for r in wct if r.get("start") is not None and r["start"] <= 0.25)
    left = sorted(a["left"] for r in P for a in r["att"] if a["kind"] == "done")
    return dict(P=P, n_ct=len(wct), n_in=n_in, start=start, left=left,
                defused=sum(r["reason"] == "bomb_defused" for r in P) / max(1, len(P)))


def cum(xs, n, offset=0, grid=None):
    grid = np.linspace(0, 40, 161) if grid is None else grid
    t = np.sort(np.asarray(xs, float))
    return grid, (offset + np.searchsorted(t, grid, side="right")) / max(n, 1)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--before", required=True, nargs="+"); ap.add_argument("--after", required=True, nargs="+")
    ap.add_argument("--before-check", required=True, nargs="+"); ap.add_argument("--after-check", required=True, nargs="+")
    ap.add_argument("--out", default=str(ROOT / "docs" / "img" / "sim_postplant.png"))
    a = ap.parse_args(argv)
    pro = {m["key"]: np.asarray(m["values"], float) for m in json.loads((OUT_DIR / "heatmaps.json").read_text())["maps"]}
    sb = [json.loads(open(f).read()) for f in a.before]
    sa = [json.loads(open(f).read()) for f in a.after]
    mb, ma = maps_of(sb), maps_of(sa)
    cb, ca = load_checks(a.before_check), load_checks(a.after_check)
    nb, na = bot_numbers(cb), bot_numbers(ca)
    PP = json.loads((OUT_DIR / "postplant.json").read_text())["pro"]["full_buy"]

    fig = plt.figure(figsize=(15, 14.2))
    gs = fig.add_gridspec(3, 3, height_ratios=[1, 1, 0.85], hspace=0.16, wspace=0.26, top=0.95, bottom=0.05, left=0.05, right=0.98)
    for row, (key, lab) in enumerate([("T_pos_post", "T"), ("CT_pos_post", "CT")]):
        for col, (v, who) in enumerate([(pro[key], "pros"), (mb[key], "bots before"), (ma[key], "bots after")]):
            ax = fig.add_subplot(gs[row, col])
            r = "" if who == "pros" else f" (r = {np.corrcoef(v, pro[key])[0, 1]:.2f})"
            heat(ax, v, f"{lab} positions after the plant: {who}{r}")
    # retake start
    ax = fig.add_subplot(gs[2, 0])
    rs = PP["samples"]["retake_start_s"]
    n_ct_pro = round(len(rs) / max(PP["retake_start"]["started_later"], 1e-9))
    n_in_pro = PP["retake_start"]["ct_in_at_plant"] * n_ct_pro
    for (x, y), c, lab in ((cum(rs, n_ct_pro, n_in_pro), PRO, f"pros, full buy ({n_ct_pro} rounds)"),
                           (cum(nb["start"], nb["n_ct"], nb["n_in"]), BEFORE, f"bots before ({nb['n_ct']})"),
                           (cum(na["start"], na["n_ct"], na["n_in"]), AFTER, f"bots after ({na['n_ct']})")):
        ax.step(x, y, where="post", color=c, lw=2, label=lab)
    ax.set_xlim(0, 40); ax.set_ylim(0, 1)
    ax.set_xlabel("seconds after the plant"); ax.set_ylabel("share of planted rounds with a CT alive")
    ax.set_title("retake start: the first CT within 600 u of the bomb", fontsize=10)
    ax.grid(alpha=0.3); ax.legend(fontsize=8, loc="upper left")
    # defuse start
    ax = fig.add_subplot(gs[2, 1])
    grid = np.linspace(0, 40, 161)
    lp = PP["samples"]["left_at_defuse_start"]
    for xs, n, c, lab in ((lp, PP["rounds"], PRO, f"pros (defused {PP['defused_share']:.0%})"),
                          (nb["left"], len(nb["P"]), BEFORE, f"bots before (defused {nb['defused']:.0%})"),
                          (na["left"], len(na["P"]), AFTER, f"bots after (defused {na['defused']:.0%})")):
        t = np.sort(np.asarray(xs, float))
        y = (len(t) - np.searchsorted(t, grid, side="left")) / max(n, 1)
        ax.step(grid, y, where="post", color=c, lw=2, label=lab)
    ax.set_xlim(40, 0); ax.set_ylim(0, None)
    ax.set_xlabel("time left at the start of a completed defuse (s)"); ax.set_ylabel("share of planted rounds defused, started by then")
    ax.set_title("defuse start (completed defuses)", fontsize=10)
    ax.grid(alpha=0.3); ax.legend(fontsize=8, loc="upper left")
    # outcomes per planted round with a CT alive: pros, pros reweighted to the bots' alive counts at the plant, bots
    ax = fig.add_subplot(gs[2, 2])
    keys = ["save", "never", "defused", "exploded", "ct_killed", "deaths_T", "deaths_CT"]
    labs = ["CT team saves", "no CT within\n600 u of the bomb", "defused", "exploded", "every CT dead", "T deaths", "CT deaths"]
    BA = PP["by_alive"]

    def bot_vals(chk):
        P = [r for r in chk["rounds_list"] if r["plant"] and r["plant"]["CT"] > 0]
        f = dict(save=lambda r: bool(r.get("diag") and r["diag"]["save"]), never=lambda r: r.get("start") is None,
                 defused=lambda r: r["reason"] == "bomb_defused", exploded=lambda r: r["reason"] == "bomb_exploded",
                 ct_killed=lambda r: r["reason"] == "ct_killed", deaths_T=lambda r: r["post"]["T"], deaths_CT=lambda r: r["post"]["CT"])
        return P, [float(np.mean([f[k](r) for r in P])) for k in keys]

    def cell(nct, nt):
        c = BA.get(f"{nct}-{nt}")
        if c and c["n"] >= 3:
            return c
        same = [v for k, v in BA.items() if int(k.split("-")[0]) == nct]
        n = sum(v["n"] for v in same)
        return {k: sum(v[k] * v["n"] for v in same) / n for k in keys} if n else None

    Pa, va = bot_vals(ca)
    _, vb = bot_vals(cb)
    cells = [cell(r["plant"]["CT"], r["plant"]["T"]) for r in Pa]
    vr = [float(np.mean([c[k] for c in cells if c])) for k in keys]
    tot = sum(v["n"] for v in BA.values())
    vp = [sum(v[k] * v["n"] for v in BA.values()) / tot for k in keys]
    ys = np.arange(len(labs))[::-1]
    for off, vals, c, lab in ((0.3, vp, "#8a8a8a", f"pros, full buy ({tot})"), (0.1, vr, PRO, "pros at the bots' alive counts"),
                              (-0.1, vb, BEFORE, f"bots before ({len(Pa)})"), (-0.3, va, AFTER, "bots after")):
        ax.barh(ys + off, vals, 0.2, color=c, label=lab)
        for y, v in zip(ys, vals):
            ax.text(v + 0.01, y + off, f"{v:.2f}", va="center", fontsize=6.5)
    ax.set_yticks(ys); ax.set_yticklabels(labs, fontsize=8)
    ax.set_xlim(0, 1.45); ax.set_xlabel("share / deaths per planted round with a CT alive")
    al = lambda P: (np.mean([r["plant"]["T"] for r in P]), np.mean([r["plant"]["CT"] for r in P]))
    ta, cta = al(Pa)
    ax.set_title(f"after the plant (alive at it T / CT: pros {PP['alive_at_plant']['T']:.2f} / {PP['alive_at_plant']['CT']:.2f}, "
                 f"bots {ta:.2f} / {cta:.2f})", fontsize=9)
    ax.legend(fontsize=7, loc="upper right", framealpha=0.95); ax.grid(alpha=0.3, axis="x")
    fig.suptitle("Post-plant, retake and defuse from measured mechanisms (postplant.js): pros against the bots before / after", fontsize=13, y=0.985)
    fig.savefig(a.out, dpi=80, bbox_inches="tight")
    print("wrote", a.out)


if __name__ == "__main__":
    main()
