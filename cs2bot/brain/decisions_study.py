"""The measured parts around the decision model (docs/SIM.md "Rule brain: measured decisions"):

gate     WHERE the model decides and where the team plan does. Every pro decision is scored: inside a gate the
         model's probability of what the pro did, outside it a plan proxy (the pro's own labelled intent over the
         previous 2 s, "keep doing what you were doing", smoothed with eps x the train prior, eps fitted on train).
         The gate's thresholds (enemy information age and distance, a hit, a teammate's death: the former hand-set
         gate's triggers) are swept on a grid and chosen by the val log-likelihood over ALL decisions; "no gate"
         (the model everywhere) and "never" (the plan everywhere) are in the comparison. The model inside the gate
         is the MLP trained on every decision (it covers any gate); the MLP trained on the gate's decisions only is
         compared with it in contact (the training population).
commit   HOW LONG a pick holds. Pros keep their in-contact intent from one 0.25 s step to the next with
         rho = sigmoid(w . z) and otherwise choose afresh from the model: P(y_k | y_k-1, x_k) = rho 1[same] +
         (1 - rho) P_model(y_k | x_k). z = [1, a new enemy in his sight, he was hit, a teammate died near him,
         log(1 + tau), min(tau, 4)], tau = s since his intent label last changed; fitted on train by maximum
         likelihood over consecutive decisions in contact (and his first decision in contact), compared on val / test
         with: a fresh draw every step, constant rho, events only, and the former rule's family (keep for 2 s after
         a change unless something new happens: rho_hi / rho_lo). The best on val ships (decide.js keepProb).
phases   the plan phases of a decision (planfacts.py facts): T default / left for the site / entered / plan unknown /
         after the plant; CT rotating / not / after the plant.
"""
from __future__ import annotations

import itertools

import numpy as np

from . import constants as C

STEP_TICKS = 16          # 4 Hz decision samples
FORMS = {
    "const": ("bias",),
    "events": ("bias", "new_enemy_seen", "hurt", "mate_died"),
    "events_tau": ("bias", "new_enemy_seen", "hurt", "mate_died", "log1p_tau", "min_tau_4"),
    "rule2s": ("tau<2s and no event", "otherwise"),
}


def names_idx():
    from .decisions import NAMES
    return {k: i for i, k in enumerate(NAMES)}


def gate_vars(X: np.ndarray) -> dict:
    """The raw gate variables recovered from the normalised features (decisions.build)."""
    n = names_idx()
    has1 = X[:, n["e1_dist"]] < 1          # a known enemy (<= 10 s) nearer than 3000 u
    return dict(seen=X[:, n["see_n"]] > 0,
                age=np.where(has1, np.expm1(X[:, n["e1_age"]].astype(np.float64) * np.log1p(60.0)), np.inf),
                dist=X[:, n["e1_dist"]].astype(np.float64) * 3000.0,
                hurt=np.where(X[:, n["hurt_age"]] < 1, X[:, n["hurt_age"]].astype(np.float64) * 10.0, np.inf),
                mds=np.where(X[:, n["md_age"]] < 1, X[:, n["md_age"]].astype(np.float64) * 10.0, np.inf),
                mdd=X[:, n["md_dist"]].astype(np.float64) * 1000.0)


def gate_mask(G: dict, g: dict | None) -> np.ndarray:
    """In contact by gate g (decisions.CONTACT keys; None = no gate: every decision)."""
    if g is None:
        return np.ones(len(G["seen"]), bool)
    tol = 1e-4
    m = (G["age"] <= g["age_s"] + tol) & (G["dist"] <= g["dist"] + tol)
    if g.get("seen", True):
        m |= G["seen"]
    if g.get("hurt_s", 0) > 0:
        m |= G["hurt"] <= g["hurt_s"] + tol
    if g.get("mate_death_s", 0) > 0:
        m |= (G["mds"] <= g["mate_death_s"] + tol) & (G["mdd"] <= g["mate_death_dist"] + tol)
    return m


def prev_index(d: dict, lag_ticks: int) -> np.ndarray:
    """[n] index of the same player's sample lag_ticks earlier in the same round of the same match, or -1."""
    n = len(d["tick"])
    mi = np.unique(d["match"], return_inverse=True)[1].astype(np.int64)
    key = (mi << 48) | (d["round_idx"].astype(np.int64) << 32) | (d["pid"].astype(np.int64) << 24)
    t = d["tick"].astype(np.int64)
    tmin = int(t.min())
    comb = key | (t - tmin)
    order = np.argsort(comb, kind="stable")
    cs = comb[order]
    want = key | np.clip(t - lag_ticks - tmin, 0, None)
    pos = np.clip(np.searchsorted(cs, want), 0, n - 1)
    ok = (cs[pos] == want) & (t - lag_ticks >= tmin)
    return np.where(ok, order[pos], -1)


def plan_proxy_ll(y: np.ndarray, prev: np.ndarray, eps: float, prior: np.ndarray) -> np.ndarray:
    """log P of the plan proxy: the pro keeps his previous-2-s label with 1 - eps, else the prior."""
    has = prev >= 0
    yp = np.where(has, y[np.maximum(prev, 0)], -1)
    p = np.where(has, (1 - eps) * (y == yp) + eps * prior[y], prior[y])
    return np.log(np.maximum(p, 1e-12))


# the grid of gate thresholds (the former gate's triggers; the hit and teammate-death windows end at the features'
# 10 s window (decisions.RECENT window_s), the teammate-death radius at its 1,000 u)
GRID = dict(age_s=(1, 2, 3, 4, 5, 6, 8), dist=(800, 1000, 1200, 1400, 1600, 2000, 3000), hurt_s=(0, 1, 2, 3, 4, 6, 8, 10),
            mate_death_s=(0, 1, 2.5, 4, 5, 6, 8, 10), mate_death_dist=(500, 750, 1000), seen=(True, False))


def gate_study(splits: dict, P_all: dict, prior: np.ndarray, former: dict, P_gate: dict | None = None, proxy: str = "route") -> dict:
    """splits: {'train'|'val'|'test': all decisions (load_split(contact_only=False))}; P_all: {'val'|'test': model
    probabilities of every decision}; P_gate: optional probabilities of the model trained on the former gate's
    decisions. proxy: 'previous' = the pro's own label over the previous 2 s (smoothed with eps x prior, eps on train);
    'route' = the plan layers' plan on the pro's own round, holding an area or not (build_tplans / build_ctplans hold
    rule, dataset `hold_area`), with the pros' train intent mix of each. Returns the comparison and the best gate
    (val log-likelihood over all decisions)."""
    y = {k: d["intent"].astype(np.int64) for k, d in splits.items()}
    G = {k: gate_vars(splits[k]["X"]) for k in ("val", "test")}
    eps = None
    if proxy == "previous":
        prev = {k: prev_index(d, 8 * STEP_TICKS) for k, d in splits.items()}
        eg = np.round(np.linspace(0.02, 0.98, 97), 3)
        ll_tr = [float(plan_proxy_ll(y["train"], prev["train"], e, prior).mean()) for e in eg]
        eps = float(eg[int(np.argmax(ll_tr))])
        lp = {k: plan_proxy_ll(y[k], prev[k], eps, prior) for k in ("val", "test")}
        proxy_train = max(ll_tr)
    else:
        h = splits["train"]["hold_area"].astype(bool)
        mix = {b: (np.bincount(y["train"][h == b], minlength=len(prior)) + 1.0) / ((h == b).sum() + len(prior)) for b in (False, True)}
        lp = {k: np.log(np.where(splits[k]["hold_area"].astype(bool)[:, None], mix[True][None], mix[False][None])[np.arange(len(y[k])), y[k]])
              for k in ("val", "test")}
        proxy_train = float(np.log(np.where(h[:, None], mix[True][None], mix[False][None])[np.arange(len(h)), y["train"]]).mean())
    lm = {k: np.log(np.maximum(P_all[k][np.arange(len(y[k])), y[k]], 1e-12)) for k in ("val", "test")}
    lg = {k: np.log(np.maximum(P_gate[k][np.arange(len(y[k])), y[k]], 1e-12)) for k in ("val", "test")} if P_gate else None

    def score(g, k, L=None):
        m = gate_mask(G[k], g)
        return float(np.where(m, (L or lm)[k], lp[k]).mean()), float(m.mean())

    out = dict(proxy=proxy, eps=eps, plan_proxy_train_ll=proxy_train, former=former, splits={})
    for k in ("val", "test"):
        out["splits"][k] = dict(n=int(len(y[k])), no_gate=float(lm[k].mean()), plan_only=float(lp[k].mean()),
                                former_gate=score(former, k), former_gate_scored_with_gate_run=score(former, k, lg) if lg else None)
    rows, best = [], None
    for vals in itertools.product(*GRID.values()):
        g = dict(zip(GRID.keys(), vals))
        if g["mate_death_s"] == 0 and g["mate_death_dist"] != 1000:
            continue
        v, sh = score(g, "val")
        rows.append([*vals, round(v, 5), round(sh, 4)])
        if best is None or v > best[0] + 1e-12:
            best = (v, g)
    g = best[1]
    out["grid"] = dict(columns=[*GRID.keys(), "val_ll", "val_share"], rows=rows)
    tv, ts = score(g, "test")
    out["best"] = dict(gate=g, val_ll=best[0], val_share=score(g, "val")[1], test_ll=tv, test_share=ts)
    # held out, is the model everywhere better still? (it is: docs/SIM.md explains why the simulator keeps a gate)
    out["no_gate_better_on_val"] = bool(out["splits"]["val"]["no_gate"] >= best[0])
    return out


# ----------------------------------------------------------------------------- commitment
def tau_since_change(d: dict, prev1: np.ndarray) -> np.ndarray:
    """s since the player's intent label last changed (his 4 Hz sequence in the round; 0 at its start)."""
    mi = np.unique(d["match"], return_inverse=True)[1]
    order = np.lexsort((d["tick"], d["pid"], d["round_idx"], mi))
    y = d["intent"]
    tau = np.zeros(len(y))
    for idx in order:
        q = prev1[idx]
        tau[idx] = 0.0 if q < 0 else (tau[q] + STEP_TICKS / C.TICK_RATE if y[q] == y[idx] else 0.0)
    return tau


def commit_pairs(d: dict, contact: np.ndarray, P: np.ndarray) -> dict:
    """Consecutive decisions (0.25 s apart) with the second in contact; P = model probabilities of every sample."""
    n = names_idx()
    p1 = prev_index(d, STEP_TICKS)
    q = np.maximum(p1, 0)
    tau = tau_since_change(d, p1)
    sel = (p1 >= 0) & contact
    X = d["X"]
    y = d["intent"].astype(np.int64)
    return dict(same=(y == y[q])[sel], pm=P[sel, :][np.arange(int(sel.sum())), y[sel]],
                new_enemy_seen=(X[:, n["see_n"]] > X[q, n["see_n"]] + 1e-6)[sel],
                hurt=(X[:, n["hurt_age"]] * 10 < 0.25 - 1e-6)[sel], mate_died=(X[:, n["md_age"]] * 10 < 0.25 - 1e-6)[sel],
                tau=tau[q][sel], entry=(~contact[q])[sel])


def commit_Z(dd: dict, form: str) -> np.ndarray:
    ev = dd["new_enemy_seen"] | dd["hurt"] | dd["mate_died"]
    one = np.ones(len(dd["same"]))
    if form == "const":
        return one[:, None]
    if form == "events":
        return np.c_[one, dd["new_enemy_seen"], dd["hurt"], dd["mate_died"]].astype(float)
    if form == "events_tau":
        return np.c_[one, dd["new_enemy_seen"], dd["hurt"], dd["mate_died"], np.log1p(dd["tau"]), np.minimum(dd["tau"], 4.0)].astype(float)
    if form == "rule2s":
        k = (dd["tau"] < 2.0) & ~ev
        return np.c_[k, ~k].astype(float)
    raise ValueError(form)


def commit_nll(w, Z, dd):
    rho = 1.0 / (1.0 + np.exp(-(Z @ w)))
    return float(-np.log(np.maximum(rho * dd["same"] + (1 - rho) * dd["pm"], 1e-12)).mean())


def commit_study(pairs: dict) -> dict:
    """pairs: {'train'|'val'|'test': commit_pairs(...)}. Fits every form on train; the best val form is chosen."""
    from scipy.optimize import minimize
    out = dict(step_s=STEP_TICKS / C.TICK_RATE, splits={k: dict(n=int(len(v["same"])), same=round(float(v["same"].mean()), 4),
                                                                   entry_share=round(float(v["entry"].mean()), 4),
                                                                   fresh_draw=float(-np.log(np.maximum(v["pm"], 1e-12)).mean()))
                                                       for k, v in pairs.items()}, fits={})
    for form in FORMS:
        Zt = commit_Z(pairs["train"], form)
        r = minimize(commit_nll, np.zeros(Zt.shape[1]), args=(Zt, pairs["train"]), method="L-BFGS-B")
        out["fits"][form] = dict(features=list(FORMS[form]), w=[round(float(x), 5) for x in r.x], train=commit_nll(r.x, Zt, pairs["train"]),
                                 val=commit_nll(r.x, commit_Z(pairs["val"], form), pairs["val"]),
                                 test=commit_nll(r.x, commit_Z(pairs["test"], form), pairs["test"]))
    best = min(out["fits"], key=lambda f: out["fits"][f]["val"])
    out["choice"] = best
    # entry into contact: does it change the keep probability? (an indicator added to the chosen form)
    Zt = np.c_[commit_Z(pairs["train"], best), pairs["train"]["entry"]]
    r = minimize(commit_nll, np.zeros(Zt.shape[1]), args=(Zt, pairs["train"]), method="L-BFGS-B")
    out["entry_check"] = dict(w_entry=round(float(r.x[-1]), 4),
                              val=commit_nll(r.x, np.c_[commit_Z(pairs["val"], best), pairs["val"]["entry"]], pairs["val"]))
    return out


# ----------------------------------------------------------------------------- plan phases
def phase_masks(d: dict) -> dict:
    n = names_idx()
    X = d["X"]
    sT = X[:, n["side_T"]] > 0.5
    pl = X[:, n["planted"]] > 0
    known, left, ent, rot = (X[:, n[k]] > 0.5 for k in ("plan_T_known", "plan_T_left", "plan_T_entered", "plan_CT_rot"))
    return {"T default": sT & known & ~left & ~pl, "T left, not entered": sT & left & ~ent & ~pl, "T entered": sT & ent & ~pl,
            "T plan unknown": sT & ~known & ~pl, "T after the plant": sT & pl,
            "CT rotating": ~sT & rot & ~pl, "CT not rotating": ~sT & ~rot & ~pl, "CT after the plant": ~sT & pl}
