"""Build web/data/stats/economy.json: CS2 money rules checked on pro data, and how pros buy, drop and save.

    /home/user/cs2-venv/bin/python -m cs2bot.stats.build_economy [--no-cache]

Matches: the 40 annotated 1k-release matches (cs2bot.data.load.list_matches(), never the 'extra' ones). Per-match
samples (money, inventory, armor, kit at the buy start and at freeze end; kills, plants, defuses; save decision
points) are cached in $CS2_PROCESSED/stats/economy/<match>.json (cs2bot/stats/econ_extract.py), the pickup
opportunities in $CS2_PROCESSED/stats/economy_pickups/<match>.json (cs2bot/stats/econ_pickups.py).
Models are fitted on the 30 train matches and evaluated on the 5 val and 5 test matches. Method and schema:
docs/SIM.md "Economy" and docs/CONTRACTS.md "Economy".

What is measured:
- rules: the round-end money of every player against the game's rules (convars), the kill award of every kill
  against weapons.json kill_award, plant / defuse awards, the half start money;
- buy classes: team equipment value at freeze end; the class borders are the minima of a Gaussian KDE (Silverman
  bandwidth) of the train teams' values (pistol rounds excluded);
- team buy model: multinomial logistic regression of the class on the team's economic situation (each player's
  money, kept weapons, loss bonus levels, what is public about the enemy, score, round type);
- player buys: the library of train player buys ("baskets"), sampled by the simulator with a Gaussian kernel on
  money inside the same (side, team class, kept primary, AWPer) situation; the bandwidth is the one with the best
  val log-likelihood;
- drops: who receives a primary from a teammate (logistic regression), who gives it, and which weapon;
- saves: a discrete-time hazard (logistic regression) of starting to save at a kill or the plant;
- pickups: whether a player who comes within reach of a primary on the ground picks it up (logistic regression).
"""
from __future__ import annotations

import argparse
import json
import math
import re
import time
from collections import Counter, defaultdict

import numpy as np
from scipy.optimize import minimize
from scipy.signal import argrelextrema
from scipy.stats import gaussian_kde

from cs2bot import paths as PATHS

from . import common as C
from . import econ_extract as E
from . import econ_pickups as EP

OUT = C.OUT_DIR / "economy.json"
SIDES = ("T", "CT")
CLASSES = ["eco", "force", "full"]          # non-pistol buy classes; 'pistol' = the first round of each half
W = {int(k): v for k, v in json.loads((C.ASSETS / "weapons.json").read_text()).items()}
PRIM_CATS = {"rifle", "smg", "sniper", "shotgun", "mg"}
NADE = {43: "flash", 44: "he", 45: "smoke", 46: "molotov", 47: "decoy", 48: "molotov"}
NADE_KINDS = ["smoke", "flash", "he", "molotov", "decoy"]
DEFAULT_PISTOL = {"T": 4, "CT": 61}          # mp_t_default_secondary glock; CT: hkp2000 or the usp_silencer loadout
DEFAULT_PISTOLS = {4, 32, 61}
KEVLAR, VESTHELM, HELMET, KIT = 650, 1000, 350, 400
TEAM_AWARD = {"ct_killed": 3250, "t_killed": 3250, "bomb_exploded": 3500, "bomb_defused": 3500, "time_ran_out": 3250}
LOSS_BASE, LOSS_STEP, LOSS_MAX = 1400, 500, 4
PLANTED_BUT_DEFUSED = 600
CT_PER_DEAD_T = 50
MAX_MONEY = 16000


def cat(i):
    w = W.get(int(i))
    return w["category"] if w else None


def price(i):
    w = W.get(int(i))
    if not w or w["category"] in ("knife", "c4"):
        return 0
    return int(w.get("price") or 0)


def kill_award(i):
    w = W.get(int(i))
    return int(w.get("kill_award", 300)) if w else 300


def primary_of(inv):
    ps = [i for i in (inv or []) if cat(i) in PRIM_CATS]
    return max(ps, key=price) if ps else 0


def pistol_of(inv):
    ps = [i for i in (inv or []) if cat(i) == "pistol"]
    return max(ps, key=price) if ps else 0


def nades_of(inv):
    c = Counter()
    for i in inv or []:
        if i in NADE:
            c[NADE[i]] += 1
    return c


def held_cat(prim):
    """0 none, 1 SMG / shotgun / MG / SSG 08, 2 rifle, 3 AWP / auto-sniper."""
    if not prim:
        return 0
    c = cat(prim)
    if c == "rifle":
        return 2
    if c == "sniper":
        return 1 if prim == 40 else 3
    return 1


def equip_value(inv, armor, helmet, kit):
    return sum(price(i) for i in inv or []) + (0 if (armor or 0) <= 0 else (VESTHELM if helmet else KEVLAR)) + (KIT if kit else 0)


def armor_target(a0, h0, a1, h1):
    """Armor bought: 0 nothing, 1 kevlar to 100, 2 kevlar + helmet."""
    if h1 and not h0:
        return 2
    if (a1 or 0) > (a0 or 0) and (a1 or 0) >= 100:
        return 2 if h1 else 1
    return 0


def armor_cost(target, armor, helmet):
    if target == 1:
        return KEVLAR if armor < 100 else 0
    if target == 2:
        if armor >= 100:
            return 0 if helmet else HELMET
        return KEVLAR if helmet else VESTHELM
    return 0


def is_half_start(n):
    return n in (0, 12) or (n >= 24 and (n - 24) % 3 == 0)


def side_of_half(n):
    return 0 if n < 12 else 1 if n < 24 else 2 + (n - 24) // 3


GT_DIR = PATHS.GT_DIR   # SteamDatabase GameTracking-CS2 files ($CS2BOT_DATA/gt, cs2bot/paths.py)


def buy_sides():
    """Weapon id -> the sides that can buy it: `used_by_classes` of the weapon's prefab in items_game.txt."""
    s = (GT_DIR / "items_game.txt").read_text(encoding="utf-8", errors="ignore")
    out = {}
    for k, v in W.items():
        if v["category"] in ("knife", "c4", "other"):
            continue
        m = re.search(r'"weapon_%s_prefab"\s*\{' % re.escape(v["name"]), s)
        if not m:
            continue
        i, depth = m.end(), 1
        j = i
        while depth and j < len(s):
            depth += {"{": 1, "}": -1}.get(s[j], 0)
            j += 1
        u = re.search(r'"used_by_classes"\s*\{([^}]*)\}', s[i:j])
        if u:
            cl = re.findall(r'"([\w-]+)"\s*"1"', u.group(1))
            out[str(k)] = sorted({"T" if c == "terrorists" else "CT" for c in cl if c in ("terrorists", "counter-terrorists")})
    return out


# ---------------------------------------------------------------- samples
def load_samples(no_cache=False):
    cache = C.PROC / "economy"
    cache.mkdir(parents=True, exist_ok=True)
    prim = {k: price(k) for k, v in W.items() if v["category"] in PRIM_CATS}
    out = []
    for _, m in C.matches().iterrows():
        cf = cache / f"{m.match_id}.json"
        d = None
        if cf.exists() and not no_cache:
            d = json.loads(cf.read_text())
            if d.get("version") != E.VERSION:
                d = None
        if d is None:
            d = E.extract(m.match_id, m.split, prim)
            cf.write_text(E.to_json(d))
        out.append(d)
    return out


def load_pickups(no_cache=False):
    cache = C.PROC / "economy_pickups"
    cache.mkdir(parents=True, exist_ok=True)
    out = []
    for _, m in C.matches().iterrows():
        cf = cache / f"{m.match_id}.json"
        d = None
        if cf.exists() and not no_cache:
            d = json.loads(cf.read_text())
            if d.get("version") != EP.VERSION:
                d = None
        if d is None:
            d = EP.extract(m.match_id, m.split, W)
            cf.write_text(EP.to_json(d))
        out.append(d)
    return out


# ---------------------------------------------------------------- the round sequence of a match
def walk_match(d):
    """Per round and side: loss bonus level before the round, last round's public facts, scores; adds 'pub'."""
    rounds = sorted(d["rounds"], key=lambda r: (r["n"], r["round_idx"]))
    state = {}

    def ident(r, side):
        return frozenset(int(p) for p, s in r["teams"].items() if s == side)

    prev_n = None
    for r in rounds:
        n = r["n"]
        r["gap"] = prev_n is not None and n != prev_n + 1 and not is_half_start(n)
        prev_n = n
        dead = {s: sum(1 for p in r["players"] if p["side"] == s and p["alive_end"] is False) for s in SIDES}
        alive = {s: sum(1 for p in r["players"] if p["side"] == s and p["alive_end"]) for s in SIDES}
        pub = {}
        for side in SIDES:
            k = ident(r, side)
            st = state.get(k)
            if st is None or is_half_start(n):
                st = {"level": 0, "last_loss": True, "last": None, "streak_w": 0}
                state[k] = st
            pub[side] = {"level": st["level"], "last_loss": st["last_loss"], "last": st["last"]}
        r["pub"] = pub
        # update after the round (public facts: outcome, reason, kill feed, survivors)
        for side in SIDES:
            st = state[ident(r, side)]
            won = r["winner"] == side
            if won:
                st["level"] = max(0, st["level"] - 1)
                award = TEAM_AWARD.get(r["reason"], 3250) * 5
            else:
                if st["last_loss"] and not is_half_start(n):
                    st["level"] = min(st["level"] + 1, LOSS_MAX)
                elif is_half_start(n):
                    st["level"] = 1                     # mp_starting_losses 1: the pistol loss pays level 1
                pay = LOSS_BASE + LOSS_STEP * st["level"] + (PLANTED_BUT_DEFUSED if (side == "T" and r["reason"] == "bomb_defused") else 0)
                award = pay * 5 - (pay * alive[side] if (side == "T" and r["reason"] == "time_ran_out") else 0)
            st["last_loss"] = not won
            if side == "CT":
                award += CT_PER_DEAD_T * dead["T"] * 5
            teams = r["teams"]
            kills = sum((kill_award(k["weapon"]) if teams.get(str(k["victim"])) != side else -300)
                        for k in r["kills"] if k["attacker"] is not None and teams.get(str(k["attacker"])) == side and k["attacker"] != k["victim"])
            bomb = sum(300 for b in r["bomb"] if b["pid"] is not None and teams.get(str(b["pid"])) == side)
            st["last"] = {"won": won, "survivors": alive[side], "income": (award + kills + bomb) / 5.0, "reason": r["reason"]}
    return rounds


# ---------------------------------------------------------------- per player buys
def player_buys(r, p):
    """What the player bought with his own money (and what he received) between the buy start and freeze end."""
    side = p["side"]
    if r["has_freeze"] and p["money_start"] is not None:
        m0, inv0 = p["money_start"], p["inv_start"] or []
        a0, h0, k0 = p["armor_start"] or 0, bool(p["helmet_start"]), bool(p["kit_start"])
    elif r["n"] == 0:
        # the match's first round has no freeze-time rows: start money 800 (mp_startmoney), default pistol only
        m0, a0, h0, k0 = 800, 0, False, False
        dp = [i for i in (p["inv_fe"] or []) if i in DEFAULT_PISTOLS]
        inv0 = [dp[0]] if dp else []
    else:
        return None
    inv1 = p["inv_fe"] or []
    a1, h1, k1 = p["armor_fe"] or 0, bool(p["helmet_fe"]), bool(p["kit_fe"])
    acq = Counter(inv1) - Counter(inv0)
    lost = Counter(inv0) - Counter(inv1)
    at = armor_target(a0, h0, a1, h1)
    cost = sum(price(i) * c for i, c in acq.items()) + armor_cost(at, a0, h0) + (KIT if k1 and not k0 else 0)
    spend = m0 - (p["money_fe"] or 0)
    resid = spend - cost
    prim0, prim1 = primary_of(inv0), primary_of(inv1)
    received = 0
    pa = [i for i in acq if cat(i) in PRIM_CATS]
    if pa and resid <= -price(pa[0]) + 150:
        received = pa[0]
    bought_prim = pa[0] if pa and not received else 0
    sec = [i for i in acq if cat(i) == "pistol" and i not in DEFAULT_PISTOLS]
    nades = Counter()
    for i, c in acq.items():
        if i in NADE:
            nades[NADE[i]] += c
    return dict(
        m0=m0, inv0=inv0, a0=a0, h0=h0, k0=k0, prim0=prim0, prim1=prim1, held=held_cat(prim0), received=received,
        prim_buy=bought_prim, sec_buy=sec[0] if sec else 0, armor=at, kit=int(k1 and not k0), nades=nades,
        spend=spend, cost=cost, resid=resid + (price(received) if received else 0), lost_prim=[i for i in lost if cat(i) in PRIM_CATS],
        value_fe=equip_value(inv1, a1, h1, k1), money_fe=p["money_fe"], nades_fe=nades_of(inv1),
        armor_fe=0 if a1 <= 0 else (2 if h1 else 1), kit_fe=int(bool(k1)),
    )


# ---------------------------------------------------------------- logistic regression (multinomial, L2)
def fit_mlr(X, y, K, lam):
    n, F = X.shape

    def f(wf):
        Wm = wf.reshape(K, F + 1)
        Z = X @ Wm[:, :F].T + Wm[:, F]
        Z -= Z.max(1, keepdims=True)
        P = np.exp(Z)
        P /= P.sum(1, keepdims=True)
        nll = -np.log(P[np.arange(n), y] + 1e-12).sum() / n
        G = P.copy()
        G[np.arange(n), y] -= 1
        gw = G.T @ X / n + lam * Wm[:, :F]
        gb = G.sum(0) / n
        return nll + 0.5 * lam * (Wm[:, :F] ** 2).sum(), np.concatenate([gw, gb[:, None]], 1).ravel()

    res = minimize(f, np.zeros(K * (F + 1)), jac=True, method="L-BFGS-B", options={"maxiter": 2000})
    return res.x.reshape(K, F + 1)


def mlr_proba(Wm, X):
    F = X.shape[1]
    Z = X @ Wm[:, :F].T + Wm[:, F]
    Z -= Z.max(1, keepdims=True)
    P = np.exp(Z)
    return P / P.sum(1, keepdims=True)


def logloss(P, y):
    return float(-np.mean(np.log(np.clip(P[np.arange(len(y)), y], 1e-9, 1))))


def auc(p, y):
    p, y = np.asarray(p), np.asarray(y)
    pos, neg = p[y == 1], p[y == 0]
    if not len(pos) or not len(neg):
        return None
    order = np.argsort(np.concatenate([pos, neg]))
    ranks = np.empty(len(order))
    ranks[order] = np.arange(1, len(order) + 1)
    return float((ranks[:len(pos)].sum() - len(pos) * (len(pos) + 1) / 2) / (len(pos) * len(neg)))


def standardize(Xtr, *others):
    mu = Xtr.mean(0)
    sd = Xtr.std(0)
    sd[sd < 1e-9] = 1.0
    return mu, sd, [(x - mu) / sd for x in (Xtr,) + others]


def fit_with_val(Xtr, ytr, Xva, yva, K, lams=(0.001, 0.003, 0.01, 0.03, 0.1, 0.3, 1.0)):
    best = None
    for lam in lams:
        Wm = fit_mlr(Xtr, ytr, K, lam)
        ll = logloss(mlr_proba(Wm, Xva), yva)
        if best is None or ll < best[0]:
            best = (ll, lam, Wm)
    return best[1], best[2]


def r3(x):
    return None if x is None else round(float(x), 3)


# ---------------------------------------------------------------- build
TEAM_FEATURES = ["side_T", "money_1", "money_2", "money_3", "money_4", "money_5", "kept_value", "kept_rifles",
                 "own_level", "own_won_last", "enemy_level", "enemy_won_last", "enemy_survivors_last",
                 "enemy_income_last", "post_pistol", "last_of_half", "own_score", "enemy_score", "overtime"]
SAVE_FEATURES = ["T_pre", "T_post", "CT_post", "left", "own_alive", "enemy_alive", "hp", "prim_value", "money",
                 "team_money", "own_level", "eco", "force"]


def team_features(side, players_buy, pub_own, pub_en, n, own_score, en_score):
    ms = sorted([b["m0"] for b in players_buy], reverse=True)
    kept = sum(price(b["prim0"]) for b in players_buy)
    rifles = sum(1 for b in players_buy if held_cat(b["prim0"]) >= 2)
    last_en = pub_en["last"] or {}
    last_own = pub_own["last"] or {}
    return [1.0 if side == "T" else 0.0] + [m / 1000.0 for m in ms] + [
        kept / 1000.0, float(rifles), float(pub_own["level"]), 1.0 if last_own.get("won") else 0.0,
        float(pub_en["level"]), 1.0 if last_en.get("won") else 0.0, float(last_en.get("survivors", 0)),
        float(last_en.get("income", 0)) / 1000.0, 1.0 if n in (1, 13) else 0.0, 1.0 if n in (11, 23) else 0.0,
        float(own_score), float(en_score), 1.0 if n >= 24 else 0.0]


def tables(data):
    """Team-round and player-buy tables of all matches, with the buy class borders (KDE minima of the train values)."""
    teamrows, prows = [], []
    for d in data:
        rounds = walk_match(d)
        awp_count = defaultdict(Counter)          # (half, pid) -> rounds holding an AWP at freeze end
        for r in rounds:
            for p in r["players"]:
                if 9 in (p["inv_fe"] or []):
                    awp_count[side_of_half(r["n"])][p["pid"]] += 1
        awper = {h: (c.most_common(1)[0][0] if c and c.most_common(1)[0][1] >= 2 else None) for h, c in awp_count.items()}
        for r in rounds:
            if any(p["inv_fe"] is None for p in r["players"]):
                continue
            n = r["n"]
            val = {s: sum(equip_value(p["inv_fe"], p["armor_fe"], p["helmet_fe"], p["kit_fe"]) for p in r["players"] if p["side"] == s) for s in SIDES}
            for side in SIDES:
                en = "CT" if side == "T" else "T"
                ps = [p for p in r["players"] if p["side"] == side]
                if len(ps) != 5:
                    continue
                buys = [player_buys(r, p) for p in ps]
                own_score = r["t_score"] if side == "T" else r["ct_score"]
                en_score = r["ct_score"] if side == "T" else r["t_score"]
                row = dict(match=d["match"], split=d["split"], round_idx=r["round_idx"], n=n, side=side, value=val[side],
                           enemy_value=val[en], won=r["winner"] == side, reason=r["reason"], gap=r["gap"],
                           pistol=n in (0, 12), ot=n >= 24, own_score=own_score, en_score=en_score,
                           pub=r["pub"][side], pub_en=r["pub"][en],
                           survivors=sum(1 for p in ps if p["alive_end"]), buys=buys,
                           money_fe=[p["money_fe"] for p in ps],
                           feat=(team_features(side, buys, r["pub"][side], r["pub"][en], n, own_score, en_score)
                                 if all(b is not None for b in buys) else None))
                teamrows.append(row)
                aw = awper.get(side_of_half(n))
                for p, b in zip(ps, buys):
                    if b is None:
                        continue
                    prows.append(dict(match=d["match"], split=d["split"], n=n, side=side, pid=p["pid"], awper=int(p["pid"] == aw),
                                      team=row, **b))
    # buy class borders: minima of a Gaussian KDE (Silverman) of the train team values, pistol rounds excluded
    vals = np.array([t["value"] for t in teamrows if t["split"] == "train" and not t["pistol"] and not t["ot"]], dtype=float)
    xs = np.arange(0, 35000, 50)
    kde = gaussian_kde(vals, bw_method="silverman")
    dens = kde(xs)
    mins = xs[argrelextrema(dens, np.less)[0]].tolist()
    maxs = xs[argrelextrema(dens, np.greater)[0]].tolist()
    assert len(mins) >= 2, mins
    borders = [int(mins[0]), int(mins[-1])]

    def klass(v):
        return 0 if v < borders[0] else 1 if v < borders[1] else 2

    for t in teamrows:
        t["cls"] = "pistol" if t["pistol"] else CLASSES[klass(t["value"])]
        t["ecls"] = None
    by_key = {(t["match"], t["round_idx"], t["side"]): t for t in teamrows}
    for t in teamrows:
        o = by_key.get((t["match"], t["round_idx"], "CT" if t["side"] == "T" else "T"))
        t["ecls"] = o["cls"] if o else None

    classes = {"names": ["pistol"] + CLASSES, "borders": borders, "kde": {"bandwidth_factor": r3(kde.factor), "minima": mins, "maxima": maxs,
               "n_team_rounds": int(len(vals))},
               "hltv_convention": {"eco": [0, 5000], "semi_eco": [5000, 10000], "semi_buy": [10000, 20000], "full": [20000, None]},
               "note": "team equipment value at freeze end = sum of weapons.json prices of every item held (default pistols "
                       "included, knife and C4 0) + armor (650 kevlar, 1000 with helmet) + kit 400; first round of each half = pistol"}

    return teamrows, prows, classes


def pro_reference(no_cache=False):
    """The economy reference over all rounds of the 40 matches (tools/sim_pro_reference.py)."""
    data = load_samples(no_cache)
    teamrows, prows, classes = tables(data)
    ref = pro_reference_from(teamrows, prows, data)
    ref["class_borders"] = classes["borders"]
    pdata = load_pickups(no_cache)
    nr = sum(d["rounds"] for d in pdata)
    ref["pickups_per_round"] = r3(sum(d["pickups"] for d in pdata) / max(1, nr))
    return ref


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-cache", action="store_true")
    args = ap.parse_args()
    t0 = time.time()
    data = load_samples(args.no_cache)
    print(f"samples: {len(data)} matches, {sum(len(d['rounds']) for d in data)} rounds ({time.time() - t0:.1f} s)")

    # ------------------------------------------------ rules check
    rules = check_rules(data)

    teamrows, prows, classes = tables(data)

    team_model = fit_team_model(teamrows)
    baskets = fit_baskets(prows)
    drops = fit_drops(prows, teamrows)
    saves = fit_saves(data, teamrows)
    pdata = load_pickups(args.no_cache)
    pickups = fit_pickups(pdata)
    ref = pro_reference_from(teamrows, prows, data)
    ref["pickups_per_round"] = pickups["pickups_per_round"]

    out = {
        "version": 1, "kind": "cs2bot-economy",
        "source": "cs2bot/stats/build_economy.py (40 annotated 1k matches; models fitted on train, evaluated on val/test)",
        "rules": rules, "classes": classes, "team_buy": team_model, "baskets": baskets, "drops": drops, "saves": saves,
        "pickups": pickups, "reference": ref,
        "meta": {"matches": {s: sum(1 for d in data if d["split"] == s) for s in ("train", "val", "test")},
                 "team_rounds": {s: sum(1 for t in teamrows if t["split"] == s) for s in ("train", "val", "test")},
                 "player_buys": {s: sum(1 for p in prows if p["split"] == s) for s in ("train", "val", "test")}},
    }
    OUT.write_text(json.dumps(out, separators=(",", ":")))
    print(f"wrote {OUT} ({OUT.stat().st_size / 1e3:.0f} kB) in {time.time() - t0:.1f} s")
    summary = {k: out[k] for k in ("rules", "classes", "meta")}
    summary["team_buy_eval"] = team_model["eval"]
    summary["baskets_eval"] = baskets["eval"]
    summary["drops_eval"] = {k: drops[k] for k in ("eval", "rate", "donor")}
    summary["saves_eval"] = saves["eval"]
    summary["pickups"] = {k: pickups[k] for k in ("eval", "train_share_by_category", "pickups_per_round", "opportunities_per_round")}
    print(json.dumps(summary, indent=1)[:6000])


# ---------------------------------------------------------------- rules check
def check_rules(data):
    """Compare the measured money with the game rules. Returns the rule table with the agreement counts."""
    inc_ok, inc_n = Counter(), Counter()
    kill_ok = Counter()
    kill_n = Counter()
    bomb_ok = Counter()
    half_start = Counter()
    max_seen = 0
    for d in data:
        rounds = walk_match(d)
        for r in rounds:
            teams = r["teams"]
            dead = {s: sum(1 for p in r["players"] if p["side"] == s and p["alive_end"] is False) for s in SIDES}
            end_tick = None
            for p in r["players"]:
                for v in (p["money_start"], p["money_fe"], p["money_end"]):
                    if v is not None:
                        max_seen = max(max_seen, v)
            if is_half_start(r["n"]) and r["has_freeze"]:
                for p in r["players"]:
                    if p["money_start"] is not None:
                        half_start[(("ot" if r["n"] >= 24 else "reg"), p["money_start"])] += 1
            # kill awards
            for k in r["kills"]:
                a = k["attacker"]
                if a is None or a == k["victim"] or k["att_money_before"] is None or k["att_money_after"] is None:
                    continue
                if teams.get(str(a)) is None or teams.get(str(k["victim"])) is None:
                    continue
                if abs(k["t"] - r["duration"]) * 64 < 3:
                    continue      # the round-end tick also carries the team award
                tk = teams.get(str(a)) == teams.get(str(k["victim"]))
                exp = -300 if tk else kill_award(k["weapon"])
                before = k["att_money_before"]
                got = k["att_money_after"] - before
                key = "teammate" if tk else (W.get(k["weapon"], {}).get("name", str(k["weapon"])))
                kill_n[key] += 1
                kill_ok[key] += int(got == min(exp, MAX_MONEY - before) if not tk else got == max(exp, -before))
            for b in r["bomb"]:
                if b["money_before"] is None or b["money_after"] is None:
                    continue
                if b["kind"] == "defuse":
                    continue        # the defuse ends the round: the team award lands on the same tick
                bomb_ok[(b["kind"], b["money_after"] - b["money_before"] == min(300, MAX_MONEY - b["money_before"]))] += 1
            # round-end money of every player who did not kill on the last ticks
            last_kill = {k["attacker"] for k in r["kills"] if k["tick"] >= r["kills"][-1]["tick"] - 1} if r["kills"] else set()
            for p in r["players"]:
                if p["money_end"] is None or p["money_end_prev"] is None or p["pid"] in last_kill:
                    continue
                side = p["side"]
                won = r["winner"] == side
                pub = r["pub"][side]
                if won:
                    award = TEAM_AWARD.get(r["reason"], 3250)
                    rule = "win_" + r["reason"]
                else:
                    lvl = 1 if is_half_start(r["n"]) else (min(pub["level"] + 1, LOSS_MAX) if pub["last_loss"] else pub["level"])
                    award = LOSS_BASE + LOSS_STEP * lvl
                    rule = f"loss_level_{lvl}"
                    if side == "T" and r["reason"] == "bomb_defused":
                        award += PLANTED_BUT_DEFUSED
                        rule += "+planted"
                    if side == "T" and r["reason"] == "time_ran_out" and p["alive_end"]:
                        award, rule = 0, "loss_time_ran_out_alive_T"
                    if r["gap"]:
                        rule = "loss_after_missing_round"
                if side == "CT":
                    award += CT_PER_DEAD_T * dead["T"]
                exp = min(MAX_MONEY, p["money_end_prev"] + award) - p["money_end_prev"]
                got = p["money_end"] - p["money_end_prev"]
                if any(b["kind"] == "defuse" and b["pid"] == p["pid"] for b in r["bomb"]):
                    exp = min(MAX_MONEY, p["money_end_prev"] + award + 300) - p["money_end_prev"]
                inc_n[rule] += 1
                inc_ok[rule] += int(got == exp)
    def share(ok, n):
        return {k: {"n": n[k], "match": ok[k], "share": r3(ok[k] / n[k])} for k in sorted(n)}
    kills_tbl = share(kill_ok, kill_n)
    return {
        "convars": {
            "mp_startmoney": 800, "mp_maxmoney": MAX_MONEY, "mp_overtime_startmoney": 10000,
            "cash_team_elimination_bomb_map": 3250, "cash_team_terrorist_win_bomb": 3500,
            "cash_team_win_by_defusing_bomb": 3500, "cash_team_win_by_time_running_out_bomb": 3250,
            "cash_team_loser_bonus": LOSS_BASE, "cash_team_loser_bonus_consecutive_rounds": LOSS_STEP,
            "mp_consecutive_loss_max": LOSS_MAX, "mp_consecutive_loss_aversion": 1, "mp_starting_losses": 1,
            "cash_team_planted_bomb_but_defused": PLANTED_BUT_DEFUSED, "cash_player_bomb_planted": 300,
            "cash_player_bomb_defused": 300, "cash_player_killed_enemy_default": 300, "cash_player_killed_enemy_factor": 1,
            "cash_player_killed_teammate": -300, "cash_team_per_dead_enemy": CT_PER_DEAD_T,
            "mp_maxrounds": 24, "mp_overtime_maxrounds": 6, "mp_halftime": 1, "mp_match_can_clinch": 1,
            "mp_death_drop_gun": 1, "mp_death_drop_grenade": 3, "mp_death_drop_defuser": 1, "mp_buytime": 20,
            "ammo_grenade_limit_total": 4, "ammo_grenade_limit_flashbang": 2,
        },
        "buy_sides": buy_sides(),
        "buy_sides_source": "used_by_classes of each weapon prefab in items_game.txt (GameTracking-CS2)",
        "round_end_money": share(inc_ok, inc_n),
        "kill_awards": kills_tbl,
        "bomb_awards": {f"{k[0]}_{'ok' if k[1] else 'other'}": v for k, v in sorted(bomb_ok.items())},
        "half_start_money": {f"{k[0]}_{k[1]}": v for k, v in sorted(half_start.items())},
        "max_money_seen": max_seen,
        "note": "round_end_money: money after the round minus money on the tick before round_end, for every player who did not "
                "kill on the last tick; the expected value is the team award by reason or the loss bonus level of the rule "
                "(each loss after a loss raises the level by one up to 4, each win lowers it by one, each half starts as after "
                "one loss), + 600 for Ts after a defuse, 0 for Ts alive when time runs out, + 50 per dead T for every CT, "
                "capped at mp_maxmoney. Rounds after a missing round are listed apart.",
    }


# ---------------------------------------------------------------- team buy model
def fit_team_model(teamrows):
    rows = [t for t in teamrows if not t["pistol"] and t["feat"] is not None]
    X = {s: np.array([t["feat"] for t in rows if t["split"] == s], dtype=float) for s in ("train", "val", "test")}
    y = {s: np.array([CLASSES.index(t["cls"]) for t in rows if t["split"] == s]) for s in ("train", "val", "test")}
    mu, sd, (Xtr, Xva, Xte) = standardize(X["train"], X["val"], X["test"])
    lam, Wm = fit_with_val(Xtr, y["train"], Xva, y["val"], 3)
    prior = np.bincount(y["train"], minlength=3) / len(y["train"])
    # money-only comparison model (own players' money and kept value)
    mi = [TEAM_FEATURES.index(k) for k in ("side_T", "money_1", "money_2", "money_3", "money_4", "money_5", "kept_value")]
    lam2, W2 = fit_with_val(Xtr[:, mi], y["train"], Xva[:, mi], y["val"], 3)
    ev = {}
    for s, Xs in (("val", Xva), ("test", Xte)):
        P = mlr_proba(Wm, Xs)
        P2 = mlr_proba(W2, Xs[:, mi])
        Pb = np.tile(prior, (len(Xs), 1))
        ev[s] = {"n": int(len(Xs)), "logloss": r3(logloss(P, y[s])), "logloss_money_only": r3(logloss(P2, y[s])),
                 "logloss_prior": r3(logloss(Pb, y[s])), "accuracy": r3(np.mean(P.argmax(1) == y[s])),
                 "accuracy_prior": r3(np.mean(prior.argmax() == y[s])),
                 "predicted_mix": [r3(v) for v in P.mean(0)], "actual_mix": [r3(v) for v in np.bincount(y[s], minlength=3) / len(y[s])]}
    return {"classes": CLASSES, "features": TEAM_FEATURES, "mean": [r3(v) for v in mu], "std": [r3(v) for v in sd],
            "weights": [[round(float(v), 4) for v in row] for row in Wm], "l2": lam, "n_train": int(len(Xtr)), "eval": ev,
            "note": "softmax(W x + b) over [eco, force, full], x standardised with mean/std (train); features: side_T, the "
                    "five players' money at the buy start sorted high to low ($1000), value of kept primaries ($1000), kept "
                    "rifles/AWPs, own loss bonus level (0-4), own team won the last round, enemy loss bonus level, enemy won "
                    "the last round, enemy survivors of the last round, enemy income in the last round per player ($1000, "
                    "public: outcome, kill feed, plant/defuse), round 2 of a half, last round of a half, own and enemy score, "
                    "overtime. L2 strength chosen on val."}


# ---------------------------------------------------------------- player buys
BASKET_COLS = ["cls", "money", "held", "awper", "prim", "sec", "armor", "kit", "smoke", "flash", "he", "molotov", "decoy",
               "armor0", "helmet0", "kit0", "prim0", "smoke_fe", "flash_fe", "he_fe", "molotov_fe", "decoy_fe", "armor_fe", "kit_fe"]
NFE = BASKET_COLS.index("smoke_fe")


def basket_row(p):
    cls = ["pistol"] + CLASSES
    return [cls.index(p["team"]["cls"]), int(p["m0"]), int(p["held"] if not p["received"] else held_cat(p["received"])), int(p["awper"]),
            int(p["prim_buy"]), int(p["sec_buy"]), int(p["armor"]), int(p["kit"])] + [int(p["nades"].get(k, 0)) for k in NADE_KINDS] + [
            int(p["a0"]), int(p["h0"]), int(p["k0"]), int(p["prim0"] or p["received"])] + [
            int(p["nades_fe"].get(k, 0)) for k in NADE_KINDS] + [int(p["armor_fe"]), int(p["kit_fe"])]


def armor_goal(row, armor, helmet):
    """Armor to buy for a row's loadout: what the pro bought, else the armor he held at freeze end if the player has none
    (or the helmet he held). The simulator uses the same rule (economy.js armorGoal)."""
    if row[6]:
        return row[6]
    held = row[NFE + 5]
    if held and armor <= 0:
        return held
    if held == 2 and not helmet:
        return 2
    return 0


def basket_cost(row, money, armor, helmet, kit, prim, sec, nades, side="T"):
    """Cost of a pro basket for a player with the given holdings (None if a part is not possible)."""
    c = 0
    if row[4] and row[4] != prim:
        c += price(row[4])
    if row[5] and row[5] != sec:
        c += price(row[5])
    c += armor_cost(armor_goal(row, armor, helmet), armor, helmet)
    if side == "CT" and (row[7] or row[NFE + 6]) and not kit:
        c += KIT
    total = sum(nades.values())
    for k, cnt in zip(NADE_KINDS, row[NFE:NFE + 5]):
        lim = 2 if k == "flash" else 1
        add = max(0, min(cnt - nades.get(k, 0), lim - nades.get(k, 0), 4 - total))
        total += add
        c += add * price({"smoke": 45, "flash": 43, "he": 44, "molotov": 46 if side == "T" else 48, "decoy": 47}[k])
    return c


def basket_outcome(row):
    """Coarse outcome of a buy for the evaluation: primary bought (category) x armor."""
    pc = held_cat(row[4]) if row[4] else -1
    return (pc + 1) * 3 + row[6]


def sample_dist(lib, key, money, holdings, h, min_n=30):
    """Weights of the library rows for a player (the simulator's rule, see web/js/sim/economy.js)."""
    side, cls, held, awper = key
    rows = lib[side]
    tries = [lambda r: r[0] == cls and r[2] == held and r[3] == awper,
             lambda r: r[0] == cls and r[2] == held,
             lambda r: r[0] == cls,
             lambda r: True]
    for t in tries:
        cand = [r for r in rows if t(r)]
        if len(cand) >= min_n:
            break
    armor, helmet, kit, prim, sec, nades = holdings
    out = []
    for r in cand:
        if (r[4] and r[4] != prim and side not in BUY_SIDES.get(str(r[4]), [side])) or (r[5] and r[5] != sec and side not in BUY_SIDES.get(str(r[5]), [side])):
            continue
        cost = basket_cost(r, money, armor, helmet, kit, prim, sec, nades, side)
        if cost > money:
            continue
        out.append((r, math.exp(-0.5 * ((r[1] - money) / h) ** 2)))
    return out


BUY_SIDES = {}


def fit_baskets(prows):
    BUY_SIDES.update(buy_sides())
    lib = {s: [basket_row(p) for p in prows if p["split"] == "train" and p["side"] == s] for s in SIDES}
    evalset = {s: [p for p in prows if p["split"] == s] for s in ("val", "test")}
    K = 15

    def holdings(p):
        return (p["a0"], p["h0"], p["k0"], p["prim0"] or p["received"], pistol_of(p["inv0"]), nades_of(p["inv0"]))

    def ll(ps, h):
        tot, n, acc, spend_err = 0.0, 0, 0, []
        for p in ps:
            row = basket_row(p)
            key = (p["side"], row[0], row[2], row[3])
            ws = sample_dist(lib, key, p["m0"], holdings(p), h)
            if not ws:
                continue
            q = np.full(K, 1e-3)
            exp_cost = 0.0
            sw = sum(w for _, w in ws)
            if sw <= 0:
                continue
            for r, w in ws:
                q[basket_outcome(r)] += w / sw
                exp_cost += w / sw * basket_cost(r, p["m0"], *holdings(p), p["side"])
            q /= q.sum()
            o = basket_outcome(row)
            tot += -math.log(q[o])
            acc += int(q.argmax() == o)
            spend_err.append(abs(exp_cost - basket_cost(row, p["m0"], *holdings(p), p["side"])))
            n += 1
        return tot / max(1, n), acc / max(1, n), float(np.median(spend_err)) if spend_err else None, n

    hs = [150, 300, 600, 1200, 2400, 100000]
    sel = {h: ll(evalset["val"], h)[0] for h in hs}
    h_best = min(sel, key=sel.get)
    ev = {}
    for s in ("val", "test"):
        l, a, se, n = ll(evalset[s], h_best)
        lb, ab, seb, _ = ll(evalset[s], 100000)      # no money kernel: the situation's marginal (feasible) mix
        ev[s] = {"n": n, "logloss": r3(l), "accuracy": r3(a), "median_abs_spend_error": se,
                 "logloss_no_money_kernel": r3(lb), "accuracy_no_money_kernel": r3(ab), "median_abs_spend_error_no_kernel": seb}
    return {"columns": BASKET_COLS, "rows": lib, "bandwidth": h_best, "bandwidth_val_logloss": {str(k): r3(v) for k, v in sel.items()},
            "min_n": 30, "eval": ev,
            "note": "rows = every train player's own buy: cls index into classes.names, money at the buy start, kept primary "
                    "category (0 none, 1 SMG/shotgun/MG/SSG 08, 2 rifle, 3 AWP/auto; a received drop counts as kept), AWPer "
                    "(the player who held the AWP most often in that half), primary bought (item id, 0 none), pistol bought, "
                    "armor (0 none, 1 kevlar, 2 kevlar+helmet), kit, grenades bought; then the holdings before the buy; then the grenades "
                    "the armor (0 / 1 / 2) and the kit he held at freeze end. The grenades, armor and kit of a row are a loadout: the simulator "
                    "buys what the player lacks of it (a survivor who kept grenades buys fewer). "
                    "The simulator draws one row with weight exp(-0.5 ((money_row - money) / bandwidth)^2) among the rows of the "
                    "same (side, class, kept, AWPer) that the player can afford (backing off to (class, kept), class, all when "
                    "fewer than min_n rows match). eval: log-loss / accuracy of the bought primary category x armor on val/test."}


# ---------------------------------------------------------------- drops
MAIN_RIFLE = {"T": 7, "CT": 60}


def fit_drops(prows, teamrows):
    # pair receivers with givers inside each team-round
    by_team = defaultdict(list)
    for p in prows:
        by_team[(p["match"], p["n"], p["side"])].append(p)
    rec_rows = []
    weapons = defaultdict(Counter)
    donor_rank = Counter()
    rate = defaultdict(lambda: [0, 0])
    for key, ps in by_team.items():
        t = ps[0]["team"]
        if t["cls"] not in ("force", "full") or len(ps) != 5:
            continue
        side = key[2]
        need = price(MAIN_RIFLE[side]) + VESTHELM
        rate[(side, t["cls"])][1] += 1
        for p in ps:
            if p["received"]:
                rate[(side, t["cls"])][0] += 1
                weapons[f"{side}_{'awper' if p['awper'] else 'other'}"][int(p["received"])] += 1
                givers = sorted([q for q in ps if q is not p], key=lambda q: -q["m0"])
                pay = [q for q in givers if q["resid"] >= price(p["received"]) - 150]
                lost = [q for q in givers if int(p["received"]) in q["lost_prim"]]
                g = pay[0] if pay else (lost[0] if lost else None)
                if g is not None:
                    donor_rank[("rank_" + str(givers.index(g) + 1)) if pay else "kept_weapon"] += 1
                else:
                    donor_rank["unknown"] += 1
            if p["prim0"] == 0:
                others = [q["m0"] for q in ps if q is not p]
                rec_rows.append((p["split"], [1.0 if side == "T" else 0.0, 1.0 if t["cls"] == "full" else 0.0, p["m0"] / 1000.0,
                                              ((p["m0"] - need) / 1000.0) ** 2, max(others) / 1000.0, float(p["awper"])], int(bool(p["received"]))))
    feats = ["side_T", "full", "money", "money_vs_rifle_sq", "richest_teammate_money", "awper"]
    X = {s: np.array([r[1] for r in rec_rows if r[0] == s]) for s in ("train", "val", "test")}
    y = {s: np.array([r[2] for r in rec_rows if r[0] == s]) for s in ("train", "val", "test")}
    mu, sd, (Xtr, Xva, Xte) = standardize(X["train"], X["val"], X["test"])
    lam, Wm = fit_with_val(Xtr, y["train"], Xva, y["val"], 2)
    base = y["train"].mean()
    ev = {}
    for s, Xs in (("val", Xva), ("test", Xte)):
        P = mlr_proba(Wm, Xs)
        ev[s] = {"n": int(len(Xs)), "logloss": r3(logloss(P, y[s])),
                 "logloss_base_rate": r3(logloss(np.tile([1 - base, base], (len(Xs), 1)), y[s])),
                 "auc": r3(auc(P[:, 1], y[s])), "received": int(y[s].sum()), "predicted": r3(P[:, 1].sum())}
    # binary softmax with class 1 = received: keep only the difference (logit weights)
    wlog = (Wm[1] - Wm[0])
    tot_dr = sum(donor_rank.values())
    return {"features": feats, "mean": [r3(v) for v in mu], "std": [r3(v) for v in sd],
            "logit_weights": [round(float(v), 4) for v in wlog[:-1]], "logit_bias": round(float(wlog[-1]), 4), "l2": lam,
            "candidates": "every player without a kept primary in a force or full round (pros: 636 of the 695 primaries received went to them)",
            "weapons": {k: {str(i): c for i, c in v.most_common()} for k, v in weapons.items()},
            "donor": {k: {"n": v, "share": r3(v / max(1, tot_dr))} for k, v in sorted(donor_rank.items())},
            "rate": {f"{k[0]}_{k[1]}": {"received_per_team_round": r3(v[0] / max(1, v[1])), "team_rounds": v[1]} for k, v in sorted(rate.items())},
            "n_train": int(len(Xtr)), "eval": ev,
            "note": "P(a player without a kept primary receives a primary from a teammate) = sigmoid(logit_weights . z + logit_bias), z "
                    "standardised with mean/std; money_vs_rifle_sq = ((money - price of the side's main rifle - 1000) / 1000)^2; received = he holds a primary at freeze end that his own money did not pay for (money spent "
                    "minus the price of what he got <= -price + 150); the giver is the teammate whose spending exceeds his own "
                    "items by the weapon's price (donor ranks by money: rank_1 = the richest), or who lost that weapon."}


# ---------------------------------------------------------------- saves
def save_rows(data, teamrows, truncate=True):
    """The save hazard's decision points: (split, features, label, side, planted, key); key = match, round_idx, pid,
    tick, left, saver_from (also used by cs2bot/stats/compare_saves.py, with truncate=False: every point of a player,
    also those after his save start, to put the team-level retake.json models on the same points)."""
    tinfo = {(t["match"], t["round_idx"], t["side"]): t for t in teamrows}
    rows = []
    for d in data:
        for r in d["rounds"]:
            by_pid = defaultdict(list)
            for x in r["decisions"]:
                if x["event"] == "start":
                    continue
                by_pid[x["pid"]].append(x)
            for pid, xs in by_pid.items():
                xs.sort(key=lambda x: x["tick"])
                side = xs[0]["side"]
                t = tinfo.get((d["match"], r["round_idx"], side))
                if t is None:
                    continue
                lost = r["winner"] != side
                saver_from = None
                for x in xs:
                    if lost and x["alive_end"] and x["dmg_after"] == 0:
                        saver_from = x["tick"]
                        break
                lvl_next = min(t["pub"]["level"] + 1, LOSS_MAX) if t["pub"]["last_loss"] else t["pub"]["level"]
                for x in xs:
                    if truncate and saver_from is not None and x["tick"] > saver_from:
                        break
                    f = [float(side == "T" and not x["planted"]), float(side == "T" and x["planted"]), float(side == "CT" and x["planted"]),
                         max(0.0, x["left"]) / 40.0, float(x["own_alive"]), float(x["enemy_alive"]), x["hp"] / 100.0,
                         x["prim_value"] / 1000.0, x["money"] / 1000.0, x["team_money"] / 5000.0, float(lvl_next),
                         float(t["cls"] == "eco"), float(t["cls"] == "force")]
                    rows.append((d["split"], f, int(saver_from is not None and x["tick"] == saver_from), side, x["planted"],
                                 dict(match=d["match"], round_idx=r["round_idx"], pid=pid, tick=x["tick"], left=x["left"],
                                      saver_from=saver_from)))
    return rows


def fit_saves(data, teamrows):
    rows = save_rows(data, teamrows)
    X = {s: np.array([r[1] for r in rows if r[0] == s]) for s in ("train", "val", "test")}
    y = {s: np.array([r[2] for r in rows if r[0] == s]) for s in ("train", "val", "test")}
    mu, sd, (Xtr, Xva, Xte) = standardize(X["train"], X["val"], X["test"])
    lam, Wm = fit_with_val(Xtr, y["train"], Xva, y["val"], 2)
    base = y["train"].mean()
    ev = {}
    for s, Xs in (("val", Xva), ("test", Xte)):
        P = mlr_proba(Wm, Xs)
        ev[s] = {"n": int(len(Xs)), "events": int(y[s].sum()), "predicted_events": r3(P[:, 1].sum()),
                 "logloss": r3(logloss(P, y[s])), "logloss_base_rate": r3(logloss(np.tile([1 - base, base], (len(Xs), 1)), y[s])),
                 "auc": r3(auc(P[:, 1], y[s]))}
    wlog = Wm[1] - Wm[0]
    by = Counter((r[3], r[4], r[2]) for r in rows if r[0] == "train")
    full = np.array([r[1] for r in rows if r[0] == "train" and r[1][11] == 0 and r[1][12] == 0])
    defaults = {"money": float(np.median(full[:, 8]) * 1000), "team_money": float(np.median(full[:, 9]) * 5000),
                "own_level": float(np.median(full[:, 10])), "n": int(len(full))}
    return {"features": SAVE_FEATURES, "mean": [r3(v) for v in mu], "std": [r3(v) for v in sd],
            "logit_weights": [round(float(v), 4) for v in wlog[:-1]], "logit_bias": round(float(wlog[-1]), 4), "l2": lam,
            "defaults": defaults, "n_train": int(len(Xtr)), "train_events": {f"{k[0]}_{'post' if k[1] else 'pre'}": by[(k[0], k[1], 1)] for k in by if k[2] == 1},
            "eval": ev,
            "note": "discrete-time hazard: at every kill and at the plant each living player who is not saving yet starts to save "
                    "with P = sigmoid(logit_weights . z + logit_bias). A pro 'saved from' the first such point after which his team "
                    "lost the round, he survived it and dealt no more damage to enemies. Features: side x bomb state (T before the "
                    "plant, T after it, CT after it; CT before the plant is the base), time left / 40 s (round clock, or the C4 clock "
                    "after the plant), own and enemy players alive, HP / 100, value of his primary ($1000), his money ($1000), his "
                    "team's money / $5000, the loss bonus level his team gets if it loses, own team's buy class this round (eco, force)."}


# ---------------------------------------------------------------- pickups
PICK_FEATURES = ["own_1", "own_2", "own_3", "ground_2", "ground_3", "dprice", "side_T", "own_side_gun", "own_alive",
                 "enemy_alive", "t", "planted"]


def pick_features(o, sides):
    own, g = held_cat(o["own"]), held_cat(o["gid"])
    return [float(own == 1), float(own == 2), float(own == 3), float(g == 2), float(g == 3),
            (price(o["gid"]) - price(o["own"] or 0)) / 1000.0, float(o["side"] == "T"),
            float(o["side"] in sides.get(str(o["gid"]), [o["side"]])), float(o["own_alive"]), float(o["enemy_alive"]),
            float(o["t"]) / 115.0, float(bool(o["planted"]))]


def fit_pickups(pdata):
    sides = buy_sides()
    rows = [(d["split"], pick_features(o, sides), int(o["y"]), o) for d in pdata for o in d["opps"]]
    X = {s: np.array([r[1] for r in rows if r[0] == s]) for s in ("train", "val", "test")}
    y = {s: np.array([r[2] for r in rows if r[0] == s]) for s in ("train", "val", "test")}
    mu, sd, (Xtr, Xva, Xte) = standardize(X["train"], X["val"], X["test"])
    lam, Wm = fit_with_val(Xtr, y["train"], Xva, y["val"], 2)
    base = y["train"].mean()
    ev = {}
    for s, Xs in (("val", Xva), ("test", Xte)):
        P = mlr_proba(Wm, Xs)
        ev[s] = {"n": int(len(Xs)), "pickups": int(y[s].sum()), "predicted": r3(P[:, 1].sum()), "logloss": r3(logloss(P, y[s])),
                 "logloss_base_rate": r3(logloss(np.tile([1 - base, base], (len(Xs), 1)), y[s])), "auc": r3(auc(P[:, 1], y[s]))}
    wlog = Wm[1] - Wm[0]
    # the measured share by (own category, ground category), train: shows what the model learned
    tab = defaultdict(lambda: [0, 0])
    for r in rows:
        if r[0] != "train":
            continue
        k = f"own{held_cat(r[3]['own'])}_ground{held_cat(r[3]['gid'])}"
        tab[k][0] += r[2]
        tab[k][1] += 1
    nr = sum(d["rounds"] for d in pdata)
    return {"features": PICK_FEATURES, "mean": [r3(v) for v in mu], "std": [r3(v) for v in sd],
            "logit_weights": [round(float(v), 4) for v in wlog[:-1]], "logit_bias": round(float(wlog[-1]), 4), "l2": lam,
            "radius_u": EP.RADIUS_U, "dz_u": EP.DZ_U, "sample_hz": EP.TPS // EP.STEP, "window_s": EP.WINDOW_S, "n_train": int(len(Xtr)),
            "train_share_by_category": {k: {"n": v[1], "picked": v[0], "share": r3(v[0] / max(1, v[1]))} for k, v in sorted(tab.items())},
            "pickups_per_round": r3(sum(d["pickups"] for d in pdata) / max(1, nr)),
            "opportunities_per_round": r3(sum(len(d["opps"]) for d in pdata) / max(1, nr)), "rounds": nr, "eval": ev,
            "note": "an opportunity = a living player enters the 2-D radius radius_u (|dz| < dz_u) of a primary on the ground "
                    "(a dead player's best gun at his death position, or a primary a living player lost), sampled at sample_hz; "
                    "outcome = he picks that gun up within window_s (cs2bot/stats/econ_pickups.py). P = sigmoid(logit_weights . z + "
                    "logit_bias), z standardised with mean/std; categories 0 none, 1 SMG/shotgun/MG/SSG 08, 2 rifle, 3 AWP/auto "
                    "(own_0 and ground_1 are the base); dprice = ground price - own primary price ($1000); own_side_gun = his side "
                    "can buy that gun; t = round time / 115 s; all rounds of the 40 matches, fitted on train."}


# ---------------------------------------------------------------- pro reference (scorecard, figures)
ROUND_BUCKETS = [("pistol", lambda n: n in (0, 12)), ("second", lambda n: n in (1, 13)), ("third", lambda n: n in (2, 14)),
                 ("later", lambda n: 3 <= n <= 11 or 15 <= n <= 23), ("overtime", lambda n: n >= 24)]


def bucket_of(n):
    for k, f in ROUND_BUCKETS:
        if f(n):
            return k
    return "later"


def pro_reference_from(teamrows, prows, data):
    """Economy summaries over ALL rounds of the 40 matches (the same definitions as tools/simulate_match.mjs)."""
    T = [t for t in teamrows]
    mix = {}
    for side in SIDES:
        mix[side] = {}
        for b, f in ROUND_BUCKETS:
            ts = [t for t in T if t["side"] == side and f(t["n"])]
            c = Counter(t["cls"] for t in ts)
            mix[side][b] = {"n": len(ts), **{k: r3(c[k] / max(1, len(ts))) for k in ["pistol"] + CLASSES}}
    # the same by round of the half (1-12, regulation only): the figure docs/img/sim_economy.png
    by_round = {}
    for side in SIDES:
        by_round[side] = []
        for k in range(12):
            ts = [t for t in T if t["side"] == side and t["n"] < 24 and t["n"] % 12 == k]
            c = Counter(t["cls"] for t in ts)
            by_round[side].append({"round": k + 1, "n": len(ts), **{q: r3(c[q] / max(1, len(ts))) for q in ["pistol"] + CLASSES}})
    # win rate by matchup (own class vs enemy class), both sides pooled
    mu = defaultdict(lambda: [0, 0])
    for t in T:
        if t["ecls"] is None or t["pistol"]:
            continue
        k = f"{t['cls']}_vs_{t['ecls']}"
        mu[k][0] += t["won"]
        mu[k][1] += 1
    matchup = {k: {"win": r3(v[0] / v[1]), "n": v[1]} for k, v in sorted(mu.items())}
    # pistol conversion: the pistol winner wins the next round
    conv = [0, 0]
    pist_t = [0, 0]
    byk = {(t["match"], t["n"], t["side"]): t for t in T}
    for t in T:
        if t["n"] in (0, 12) and t["won"]:
            nx = byk.get((t["match"], t["n"] + 1, t["side"]))
            if nx is not None:
                conv[0] += nx["won"]
                conv[1] += 1
        if t["n"] in (0, 12) and t["side"] == "T":
            pist_t[0] += t["won"]
            pist_t[1] += 1
    # money at the buy start and left at freeze end (per player, non-pistol rounds)
    m0 = [p["m0"] for p in prows if p["n"] not in (0, 12)]
    mfe = [p["money_fe"] for p in prows if p["n"] not in (0, 12) and p["money_fe"] is not None]
    # saves: survivors of the losing team
    lost = [t for t in T if not t["won"]]
    surv = [t["survivors"] for t in lost]
    by_side_surv = {s: r3(np.mean([t["survivors"] for t in lost if t["side"] == s])) for s in SIDES}
    # drops: primaries received per team-round (force/full)
    rec = defaultdict(int)
    for p in prows:
        if p["received"]:
            rec[(p["match"], p["n"], p["side"])] += 1
    fr = [t for t in T if t["cls"] in ("force", "full")]
    drops = float(np.mean([rec.get((t["match"], t["n"], t["side"]), 0) for t in fr])) if fr else None
    # rounds per match (complete regulation matches: final score known from the last round)
    rpm = []
    for d in data:
        rs = sorted(d["rounds"], key=lambda r: r["n"])
        if not rs:
            continue
        last = rs[-1]
        ts, cs = last["t_score"] + (last["winner"] == "T"), last["ct_score"] + (last["winner"] == "CT")
        if max(ts, cs) >= 13:
            rpm.append(ts + cs)
    # side win rate per half (T)
    halves = {}
    for name, f in (("first", lambda n: n < 12), ("second", lambda n: 12 <= n < 24), ("overtime", lambda n: n >= 24)):
        ts = [t for t in T if t["side"] == "T" and f(t["n"])]
        halves[name] = {"t_win": r3(np.mean([t["won"] for t in ts])) if ts else None, "n": len(ts)}
    # kill awards per team-round
    ka = []
    for d in data:
        for r in d["rounds"]:
            for side in SIDES:
                ka.append(sum(kill_award(k["weapon"]) for k in r["kills"] if k["attacker"] is not None and r["teams"].get(str(k["attacker"])) == side
                              and r["teams"].get(str(k["victim"])) != side))
    eco_win = matchup.get("eco_vs_full", {}).get("win")
    force_win = matchup.get("force_vs_full", {}).get("win")
    # equipment value by class
    val = {c: C.quantiles([t["value"] for t in T if t["cls"] == c], nd=0) for c in ["pistol"] + CLASSES}
    return {
        "rounds": len(T) // 2, "team_rounds": len(T),
        "class_mix": mix, "class_mix_by_round_of_half": by_round, "matchup": matchup,
        "pistol_conversion": {"share": r3(conv[0] / max(1, conv[1])), "n": conv[1]},
        "pistol_t_win": {"share": r3(pist_t[0] / max(1, pist_t[1])), "n": pist_t[1]},
        "eco_vs_full_win": eco_win, "force_vs_full_win": force_win,
        "money_start": C.quantiles(m0, nd=0), "money_freeze_end": C.quantiles(mfe, nd=0),
        "save": {"survivors_per_lost_round": r3(np.mean(surv)), "share_of_players": r3(np.mean(surv) / 5), "by_side": by_side_surv, "n": len(lost)},
        "drops_per_team_round": r3(drops), "rounds_per_match": {**C.quantiles(rpm, nd=1), "mean": r3(np.mean(rpm)) if rpm else None, "n": len(rpm)},
        "t_win_by_half": halves, "kill_awards_per_team_round": {**C.quantiles(ka, nd=0), "mean": r3(np.mean(ka))},
        "equipment_value": val,
        "definition": "all rounds of the 40 annotated matches with a winner and a live window; class per team from the "
                      "equipment value at freeze end (classes.borders); matchup = own class vs the enemy's (pistol rounds "
                      "excluded); pistol conversion = the pistol-round winner also wins the next round; saves = players of the "
                      "losing team alive at the round end; drops = primaries a player received from a teammate in force/full "
                      "rounds; rounds per match over matches with a 13-round winner in the data (missing rounds lower it).",
    }


if __name__ == "__main__":
    main()
