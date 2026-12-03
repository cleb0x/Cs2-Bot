"""docs/img/decisions_plan.png: plan-aware decisions, pros vs bots (docs/SIM.md "Rule brain: measured decisions").

  python -m cs2bot.brain.decisions_plan_figure --former <earlier decisions.json> --before 'runs/before_*.json' \
      --after 'runs/after_*.json' [--out docs/img/decisions_plan.png]

(a) held-out pros (val + test) in contact (contact = the former gate, as in (b)) by plan phase: their labelled intent
    (labels.py), the former shipped model, their intent with the model's target (hold = stays within 150 u), the shipped
    model (decisions.json);
(b) the same phases in the simulator: the bots' labelled intents in contact (pro label rules, the former gate as the
    contact definition, tools/plan_decisions_check.mjs) before / after, next to the pros' (val + test);
(c) how rounds end: pros (full-buy rounds), bots before / after;
(d) the plan carried out: first entry onto the target site, time-outs, plants, CT rotations reaching the site.
"""
from __future__ import annotations

import argparse
import glob
import json
from pathlib import Path

import numpy as np

from . import constants as C
from . import decisions as D
from .decisions_study import gate_mask, gate_vars, phase_masks

INK, INK2, GRID = "#191919", "#666666", "#e6e6e6"
INT_COL = {"hold": "#257de0", "peek": "#f47230", "push": "#00b894", "fall_back": "#f2a600", "rotate": "#ee7fac", "plant": "#008a17"}
RUN_COL = {"pros": "#257de0", "before": "#f47230", "after": "#00b894"}
PHASES = [("T default", "T_default", "T before\nthe release"), ("T left, not entered", "T_left", "T released,\nnot on the site"),
          ("T entered", "T_entered", "T on the\nsite (pre-plant)"), ("CT rotating", "CT_rotating", "CT\nrotating"),
          ("CT not rotating", "CT_setup", "CT not\nrotating")]
FORMER_GATE = dict(age_s=4.0, dist=1600.0, hurt_s=2.0, mate_death_s=2.5, mate_death_dist=1000.0)
PRO = None   # pro_reference(), set in main


def pro_reference() -> dict:
    """The pros' numbers of panels (c) and (d): round ends and plants of full-buy rounds (web/data/sim/pro_reference.json,
    the runner's reference), P(commit) (tplans.json, Kaplan-Meier, full buy, train) and CT rotations per round by the
    event definition (ctplans.json validation, full buy)."""
    ref = json.loads((C.ROOT / "web" / "data" / "sim" / "pro_reference.json").read_text())["groups"]["full_buy"]
    tp = json.loads((C.ROOT / "web" / "data" / "stats" / "tplans.json").read_text())
    ct = json.loads((C.ROOT / "web" / "data" / "stats" / "ctplans.json").read_text())
    return dict(reasons=ref["reasons"], plant=ref["plant_rate"], commit=tp["commit"]["full"]["train"]["km_p_commit"],
                rot_reached=ct["validation"]["full_buy"]["rotations_per_round"])


def km_p_commit(R):
    """Kaplan-Meier P(commit) over rounds: event = the commit (r['commit']), censored at r['censor']."""
    T = np.array([r["commit"]["t"] if r.get("commit") else r["censor"] for r in R], float)
    E = np.array([bool(r.get("commit")) for r in R])
    o = np.argsort(T, kind="stable")
    T, E = T[o], E[o]
    S, k, n = 1.0, 0, len(T)
    while k < n:
        j = k
        while j < n and T[j] == T[k]:
            j += 1
        d = int(E[k:j].sum())
        if d:
            S *= 1 - d / (n - k)
        k = j
    return 1 - S


def pool(files):
    """Pool the 4 Hz phase mixes and the per-round lists of several check chunks."""
    S = [json.loads(Path(f).read_text()) for f in files]
    S = [x for x in S if x.get("kind") == "cs2bot-plan-decisions-check"]      # skip runner summaries matched by the glob
    out = dict(rounds=sum(s["rounds"] for s in S), by_phase={})
    for _, key, _ in PHASES:
        mix, n = np.zeros(len(C.INTENTS)), 0
        for s in S:
            L = s["by_phase"].get(key, {}).get("labelled_contact")
            if L and L["n"]:
                mix += L["n"] * np.array([L[k] for k in C.INTENTS])
                n += L["n"]
        out["by_phase"][key] = (mix / max(1, n), n)
    R = [r for s in S for r in s["rounds_list"]]
    out["reasons"] = {k: sum(r["reason"] == k for r in R) / len(R) for k in PRO["reasons"]}
    # P(commit): Kaplan-Meier of the commit time (build_tplans / tools/tplans_check.mjs; the pros' 0.92 is this estimate),
    # else the observed share of rounds with a first entry (check outputs without the censoring times)
    out["commit"] = km_p_commit(R) if all("censor" in r for r in R) else sum(r["entry"] is not None for r in R) / len(R)
    out["plant"] = sum(r["plant_t"] is not None for r in R) / len(R)
    out["rot_reached"] = sum(sum(x["how"] == "reached" for x in r["rotations"]) for r in R) / len(R)
    out["rot_started"] = sum(len(r["rotations"]) for r in R) / len(R)
    # rotations by the pros' event definition (ctmetrics.js, recorded by the check tool when the checkout has it)
    ev = [r.get("rotation_events") for r in R]
    out["rot_events"] = sum(ev) / len(R) if all(e is not None for e in ev) else None
    return out


def pro_mixes(former_path):
    """Held-out pros in contact (the former gate) by phase: labels, target, former model, shipped model."""
    model, mean, std, doc = D.load_export()
    fm = D.load_export(former_path) if former_path else None
    keep_hold, keep_gate = D.TARGET_HOLD_U, D.CONTACT
    out = {}
    try:
        for target in (False, True):
            D.TARGET_HOLD_U = keep_hold if target else None
            D.CONTACT = FORMER_GATE
            d = {k: v for k, v in zip(("val", "test"), (D.load_split("val", False), D.load_split("test", False)))}
            X = np.concatenate([d["val"]["X"], d["test"]["X"]])
            y = np.concatenate([d["val"]["intent"], d["test"]["intent"]]).astype(int)
            c = gate_mask(gate_vars(X), FORMER_GATE)
            ph = phase_masks({"X": X})
            for nm, _, _ in PHASES:
                m = ph[nm] & c
                row = out.setdefault(nm, {"n": int(m.sum())})
                row["pros_target" if target else "pros_labels"] = np.bincount(y[m], minlength=len(C.INTENTS)) / max(1, m.sum())
                if target:
                    row["model"] = D.predict(model, X[m], mean, std).mean(0)
                elif fm:
                    row["former"] = D.predict(fm[0], X[m][:, :len(fm[3]["feature_names"])], fm[1], fm[2]).mean(0)
    finally:
        D.TARGET_HOLD_U, D.CONTACT = keep_hold, keep_gate
    return out


def intent_handles():
    from matplotlib.patches import Patch
    return [Patch(facecolor=c, edgecolor="white", label=k.replace("_", " ")) for k, c in INT_COL.items()]


def stack(ax, x, mix, width, label_once=None):
    b = 0.0
    for k, col in INT_COL.items():
        v = float(mix[C.INTENTS.index(k)])
        if v > 0:
            ax.bar(x, v, width, bottom=b, color=col, edgecolor="white", linewidth=1.5, label=k.replace("_", " ") if label_once else None)
        b += v


def main(argv=None) -> int:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    ap = argparse.ArgumentParser()
    ap.add_argument("--former", required=True, help="the earlier decisions.json (main before this pass)")
    ap.add_argument("--before", required=True, help="glob of plan_decisions_check outputs of the 'before' code")
    ap.add_argument("--after", required=True, help="glob of plan_decisions_check outputs of this code")
    ap.add_argument("--out", default=str(C.ROOT / "docs" / "img" / "decisions_plan.png"))
    a = ap.parse_args(argv)
    global PRO
    PRO = pro_reference()
    B, A = pool(sorted(glob.glob(a.before))), pool(sorted(glob.glob(a.after)))
    P = pro_mixes(a.former)
    plt.rcParams.update({"font.size": 9, "axes.edgecolor": INK2, "axes.labelcolor": INK, "xtick.color": INK2, "ytick.color": INK2,
                         "text.color": INK, "axes.spines.top": False, "axes.spines.right": False})
    fig = plt.figure(figsize=(15, 10.2), dpi=110)
    gs = fig.add_gridspec(2, 2, height_ratios=[1.15, 1.0], hspace=0.48, wspace=0.12)
    # (a) held-out pros and the models
    ax = fig.add_subplot(gs[0, 0])
    W = 0.19
    series = [("pros_labels", "P"), ("former", "F"), ("pros_target", "P*"), ("model", "M")]
    for i, (nm, _, short) in enumerate(PHASES):
        for j, (k, lab) in enumerate(series):
            if k in P[nm]:
                stack(ax, i + (j - 1.5) * (W + 0.02), P[nm][k], W, label_once=(i == 0 and j == 0))
                ax.text(i + (j - 1.5) * (W + 0.02), 1.015, lab, ha="center", va="bottom", fontsize=7.5, color=INK2, rotation=0)
    ax.set_xticks(range(len(PHASES)), [f"{s}\n(n {P[nm]['n']:,})" for nm, _, s in PHASES], fontsize=8)
    ax.set_ylim(0, 1.12)
    ax.set_yticks([0, 0.25, 0.5, 0.75, 1.0])
    ax.set_ylabel("share of decisions in contact")
    ax.set_title("(a) Held-out pros (val + test) in contact (contact = the former gate, as in (b)), by plan phase.\n"
                 "    P: pros, label rules; F: former model; P*: pros, the model's target (hold = stays within\n"
                 "    150 u); M: shipped model (mean prediction)", loc="left", fontsize=9.5)
    ax.yaxis.grid(True, color=GRID)
    ax.set_axisbelow(True)
    ax.legend(handles=intent_handles(), loc="upper center", bbox_to_anchor=(0.5, -0.17), ncol=6, frameon=False, fontsize=8)
    # (b) bots in the simulator
    ax = fig.add_subplot(gs[0, 1])
    W = 0.25
    for i, (nm, key, short) in enumerate(PHASES):
        for j, (mix, lab) in enumerate(((P[nm]["pros_labels"], "pros"), (B["by_phase"][key][0], "before"), (A["by_phase"][key][0], "after"))):
            x = i + (j - 1) * (W + 0.03)
            stack(ax, x, mix, W, label_once=(i == 0 and j == 0))
            ax.text(x, 1.015, lab, ha="center", va="bottom", fontsize=6.8, color=INK2)
    ax.set_xticks(range(len(PHASES)), [f"{s}\nbots n {B['by_phase'][k][1]:,}\n/ {A['by_phase'][k][1]:,}" for _, k, s in PHASES], fontsize=7.5)
    ax.set_ylim(0, 1.12)
    ax.set_yticks([0, 0.25, 0.5, 0.75, 1.0])
    ax.set_title(f"(b) In the simulator: labelled intents in contact by plan phase (pro label\n"
                 f"    rules; contact = the former gate); pros val + test, bots before / after\n"
                 f"    ({B['rounds']} / {A['rounds']} rounds of full_round_rifles)", loc="left", fontsize=9.5)
    ax.yaxis.grid(True, color=GRID)
    ax.set_axisbelow(True)
    ax.legend(handles=intent_handles(), loc="upper center", bbox_to_anchor=(0.5, -0.17), ncol=6, frameon=False, fontsize=8)
    # (c) round ends
    ax = fig.add_subplot(gs[1, 0])
    REAS = [("bomb_exploded", "exploded"), ("bomb_defused", "defused"), ("time_ran_out", "time-out"), ("ct_killed", "CTs eliminated"), ("t_killed", "Ts eliminated")]
    RC = ["#257de0", "#f47230", "#ec4647", "#00b894", "#6a4ce2"]
    rows = [("pros (full buy)", PRO["reasons"]), ("bots before", B["reasons"]), ("bots after", A["reasons"])]
    for i, (lab, R) in enumerate(rows[::-1]):
        left = 0.0
        for (k, nm), col in zip(REAS, RC):
            v = R.get(k, 0.0)
            ax.barh(i, v, left=left, color=col, edgecolor="white", linewidth=2, height=0.62, label=nm if i == 0 else None)
            if v >= 0.06:
                ax.text(left + v / 2, i, f"{v * 100:.0f}%", ha="center", va="center", fontsize=8.5, color="white")
            left += v
    ax.set_yticks(range(3), [r[0] for r in rows[::-1]])
    ax.set_xlim(0, 1)
    ax.set_xlabel("share of rounds")
    dist = lambda R: 50 * sum(abs(R.get(k, 0) - PRO["reasons"][k]) for k in PRO["reasons"])
    ax.set_title(f"(c) How rounds end (distance to the pros' mix: before {dist(B['reasons']):.1f}, after {dist(A['reasons']):.1f} points)", loc="left", fontsize=9.5)
    ax.legend(loc="upper center", bbox_to_anchor=(0.5, -0.2), ncol=5, frameon=False, fontsize=8)
    # (d) the plan carried out
    ax = fig.add_subplot(gs[1, 1])
    ev = B.get("rot_events") is not None and A.get("rot_events") is not None
    rk = "rot_events" if ev else "rot_reached"
    mets = [("commit", "P(commit): first T on the\ntarget site (Kaplan-Meier)"), ("plant", "plants\n(share)"), ("timeout", "time-outs\n(share)"),
            (rk, "CT rotations per round\n(pros' event definition)" if ev else "CT rotations reaching\nthe site per round")]
    vals = {"pros": [PRO["commit"], PRO["plant"], PRO["reasons"]["time_ran_out"], PRO["rot_reached"]],
            "before": [B["commit"], B["plant"], B["reasons"]["time_ran_out"], B[rk]],
            "after": [A["commit"], A["plant"], A["reasons"]["time_ran_out"], A[rk]]}
    W = 0.26
    for j, k in enumerate(("pros", "before", "after")):
        xs = np.arange(len(mets)) + (j - 1) * (W + 0.02)
        ax.bar(xs, vals[k], W, color=RUN_COL[k], edgecolor="white", linewidth=1.5, label={"pros": "pros", "before": "bots before", "after": "bots after"}[k])
        for x, v in zip(xs, vals[k]):
            ax.text(x, v + 0.02, f"{v:.2f}", ha="center", va="bottom", fontsize=7.5, color=INK2)
    ax.set_xticks(range(len(mets)), [m[1] for m in mets], fontsize=8)
    ax.set_title(f"(d) The plan carried out (CT rotations started / reaching the site in 25 s per round:\n    before {B['rot_started']:.2f} / {B['rot_reached']:.2f}, "
                 f"after {A['rot_started']:.2f} / {A['rot_reached']:.2f})", loc="left", fontsize=9.5)
    ax.yaxis.grid(True, color=GRID)
    ax.set_axisbelow(True)
    ax.set_ylim(0, max(max(v) for v in vals.values()) * 1.18)
    ax.legend(frameon=False, fontsize=8, loc="upper center", ncol=3)
    fig.suptitle("Plan-aware measured decisions: the model knows its team's plan (release, entry, rotation), pros vs bots", fontsize=12.5, x=0.01, ha="left")
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out, bbox_inches="tight", facecolor="white")
    print(out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
