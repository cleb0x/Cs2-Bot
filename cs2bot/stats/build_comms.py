"""Measure how information spreads inside a pro team (callouts) -> web/data/stats/comms.json.

    /home/user/cs2-venv/bin/python -m cs2bot.stats.build_comms [--limit N] [--jobs 2] [--no-cache]

Data: the 40 annotated matches (cs2bot.data.load.list_matches(), never the extras), rounds usable by the brain
(cs2bot.brain.rounddata). Perception uses the brain's knowledge rules at 16 Hz (seen: frustum + static line of
sight + smokes; heard: shots within 3000 u / 1000 u suppressed, running footsteps within 1100 u, per listener).
The callout delay is fitted on the train split; val and test are reported as a check.

1. Position calls. Event: at step k0 player A sees (or only hears) enemy E and nobody on A's team saw or heard E
   in the previous 5 s. For every living teammate B who does not perceive E himself at k0 and whose view is at
   least 60 deg away from the bearing to E's position at k0, the response is the first tick (64 Hz, up to 4 s)
   at which B's view comes within 30 deg of that bearing ("turned to the call"). B is censored when he starts to
   perceive E himself, dies, or the round ends. Control: the same statistic toward an enemy that B's team does
   not know about at all (no team perception from 5 s before to 4 s after), sampled every 2 s, matched on the
   start angle (4 bins). Players also turn toward real enemies without a call (they pre-aim likely spots), so
   the call-driven part is the excess: F(tau) = 1 - S_event(tau) / S_control(tau) (Kaplan-Meier survival, per
   start-angle stratum, weighted by the event strata). Its quantiles (normalised by F(4 s)) are the delay from
   A's first perception to B's turn; the onset of B's turn (the last tick before the response at which B was
   still within 10 deg of his start angle) removes B's own turning time.
2. Dead players: the same response split by whether every observer died within 1 s of the sighting, and for
   deaths (A killed by E, E unknown to the rest of the team in the previous 5 s; the "he's at X" call).
3. Damage calls ('lit for 80'): pro choices (brain intent labels) of B when his nearest enemy known to the team
   (perceived < 3 s ago, < 1200 u) was damaged by a teammate (damage known to the team = health damage dealt,
   capped at the victim's health) versus undamaged, by distance band; and push rate by time since the damage.
"""
from __future__ import annotations

import argparse
import json
import os
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
import pandas as pd

from cs2bot.brain import constants as BC
from cs2bot.brain import kcache
from cs2bot.brain import knowledge as K
from cs2bot.brain import labels as LB
from cs2bot.data import load as L

from . import common as SC

OUT = SC.OUT_DIR / "comms.json"
CACHE = Path(os.environ.get("CS2_DECISIONS_DIR", "/home/user/cs2-data/processed/decisions")) / "comms"
VERSION = 4
STEP = BC.TICK_RATE // BC.KNOWLEDGE_HZ          # 4 ticks per knowledge step
W_NEW = 5 * BC.KNOWLEDGE_HZ                     # 5 s without team perception -> new information
H_TICKS = 4 * BC.TICK_RATE                      # response window 4 s
A0_MIN, RESP_DEG, ONSET_DEG = 60.0, 30.0, 10.0
A0_BINS = (60.0, 90.0, 120.0, 150.0, 180.01)
CTRL_EVERY = 2 * BC.KNOWLEDGE_HZ                # control samples every 2 s


def wrap180(a):
    return (np.asarray(a) + 180.0) % 360.0 - 180.0


def responses(rd, i0, B, sx, sy, cens):
    """Vectorised response of viewers B (tick index i0) toward spots (sx, sy). Returns a0 [M], resp [M] (ticks,
    -1 = none before the censor), onset [M] (ticks, -1), cens [M] (ticks)."""
    n = rd.n
    tau = np.arange(H_TICKS + 1)
    I = np.clip(i0[:, None] + tau[None, :], 0, n - 1)
    yaw = rd.a["yaw"][I, B[:, None]].astype(np.float64)
    bx = rd.a["pos_x"][I, B[:, None]]
    by = rd.a["pos_y"][I, B[:, None]]
    brg = np.degrees(np.arctan2(sy[:, None] - by, sx[:, None] - bx))
    a = np.abs(wrap180(yaw - brg))
    a0 = a[:, 0]
    valid = tau[None, :] < cens[:, None]
    hit = (a <= RESP_DEG) & valid
    resp = np.where(hit.any(1), hit.argmax(1), -1)
    # onset: last tick before the response at which the view was still within ONSET_DEG of the start angle
    still = (a >= (a0[:, None] - ONSET_DEG)) & (tau[None, :] <= np.where(resp >= 0, resp, -1)[:, None])
    last = np.where(still, tau[None, :], -1).max(1)
    onset = np.where(resp >= 0, np.maximum(last, 0), -1)
    return a0, resp, onset


def match_samples(mid: str, split: str) -> dict:
    rounds, kns = kcache.load(mid)
    ev = L.load_events(mid)
    out = dict(match=mid, split=split, sight=[], ctrl=[], death=[], dmg=[], dmg_rate=[])
    for rd, kn in zip(rounds, kns):
        pidx = {int(p): j for j, p in enumerate(rd.pids)}
        Kn = len(kn["idx"])
        seen = kn["seen"]
        hb, _ = K.listener_hearing(rd, kn)
        direct = seen | hb                                       # [K, o, e]
        alive = kn["alive"]
        team = rd.team
        last_i = rd.end_tick - rd.start_tick                     # live window only
        alive64 = rd.a["player_alive"]
        # first tick of death per player (n if never)
        dead_at = np.where((~alive64).any(0), (~alive64).argmax(0), rd.n)
        for side in ("T", "CT"):
            own = np.nonzero(team == side)[0]
            ens = np.nonzero(team != side)[0]
            tdir = direct[:, own][:, :, ens].any(1)              # [K, 5e] team perceives enemy
            for ei, e in enumerate(ens):
                col = tdir[:, ei]
                # ---------------- events: new information
                cs = np.concatenate([[0], np.cumsum(col)])
                for k0 in np.nonzero(col)[0]:
                    if k0 < 16 or kn["idx"][k0] > last_i:
                        continue
                    if cs[k0] - cs[max(0, k0 - W_NEW)] > 0:
                        continue
                    obs = [o for o in own if direct[k0, o, e]]
                    kind = "seen" if any(seen[k0, o, e] for o in obs) else "heard"
                    i0 = int(kn["idx"][k0])
                    obs_death = max(dead_at[o] for o in obs) - i0
                    sx, sy = rd.a["pos_x"][i0, e], rd.a["pos_y"][i0, e]
                    Bs = [b for b in own if b not in obs and alive[k0, b]]
                    if not Bs:
                        continue
                    Bs = np.array(Bs)
                    cens = []
                    for b in Bs:
                        fut = direct[k0:k0 + H_TICKS // STEP + 1, b, e]
                        c = int(fut.argmax()) * STEP if fut.any() else H_TICKS + 1
                        c = min(c, dead_at[b] - i0, last_i - i0 + 1)
                        cens.append(c)
                    cens = np.array(cens)
                    a0, resp, onset = responses(rd, np.full(len(Bs), i0), Bs, np.full(len(Bs), sx), np.full(len(Bs), sy), cens)
                    for q, b in enumerate(Bs):
                        if a0[q] < A0_MIN:
                            continue
                        out["sight"].append([kind == "seen", float(a0[q]), int(resp[q]), int(onset[q]), int(cens[q]),
                                             int(obs_death), float(np.hypot(sx - rd.a["pos_x"][i0, b], sy - rd.a["pos_y"][i0, b])),
                                             side == "T"])
                # ---------------- control: enemy unknown to the team from 5 s before to 4 s after
                for k in range(W_NEW, Kn - H_TICKS // STEP - 1, CTRL_EVERY):
                    if kn["idx"][k] > last_i or not alive[k, e]:
                        continue
                    if col[k - W_NEW:k + H_TICKS // STEP + 1].any():
                        continue
                    i0 = int(kn["idx"][k])
                    Bs = np.array([b for b in own if alive[k, b]])
                    if not len(Bs):
                        continue
                    cens = np.minimum(np.minimum(dead_at[Bs] - i0, last_i - i0 + 1), H_TICKS + 1)
                    sx, sy = rd.a["pos_x"][i0, e], rd.a["pos_y"][i0, e]
                    a0, resp, onset = responses(rd, np.full(len(Bs), i0), Bs, np.full(len(Bs), sx), np.full(len(Bs), sy), cens)
                    for q, b in enumerate(Bs):
                        if a0[q] >= A0_MIN:
                            out["ctrl"].append([float(a0[q]), int(resp[q]), int(onset[q]), int(cens[q]),
                                                float(np.hypot(sx - rd.a["pos_x"][i0, b], sy - rd.a["pos_y"][i0, b]))])
        # ---------------- deaths: A killed by E, E unknown to the rest of A's team in the last 5 s
        e_r = ev[ev.round_idx == rd.round_idx]
        for d in e_r[e_r.event == "player_death"].itertuples():
            if pd.isna(d.attacker_id) or pd.isna(d.player_id):
                continue
            a_, e_ = pidx.get(int(d.player_id)), pidx.get(int(d.attacker_id))
            if a_ is None or e_ is None or team[a_] == team[e_]:
                continue
            i0 = int(d.tick) - rd.start_tick
            if i0 < 0 or i0 > last_i:
                continue
            k0 = min(i0 // STEP, Kn - 1)
            own = np.nonzero(team == team[a_])[0]
            others = [o for o in own if o != a_]
            if direct[max(0, k0 - W_NEW):k0 + 1][:, others, e_].any():
                continue
            Bs = np.array([b for b in others if alive64[min(i0 + 1, rd.n - 1), b]])
            if not len(Bs):
                continue
            cens = []
            for b in Bs:
                fut = direct[k0 + 1:k0 + H_TICKS // STEP + 2, b, e_]
                c = (int(fut.argmax()) + 1) * STEP if fut.any() else H_TICKS + 1
                cens.append(min(c, dead_at[b] - i0, last_i - i0 + 1))
            cens = np.array(cens)
            sx, sy = rd.a["pos_x"][i0, e_], rd.a["pos_y"][i0, e_]
            a0, resp, onset = responses(rd, np.full(len(Bs), i0), Bs, np.full(len(Bs), sx), np.full(len(Bs), sy), cens)
            for q in range(len(Bs)):
                if a0[q] >= A0_MIN:
                    out["death"].append([float(a0[q]), int(resp[q]), int(onset[q]), int(cens[q])])
        # ---------------- damage known to the team and what teammates chose
        lb = LB.round_labels(rd, kn)
        di = lb["di"][lb["di"] <= last_i]
        D = len(di)
        dcum = np.zeros((D, 10, 10))
        dlast = np.full((D, 10, 10), -10 ** 9)
        for (tk, a_, v_, dmg) in rd.hurts:
            i = tk - rd.start_tick
            d0 = int(np.searchsorted(di, i, side="left"))
            if d0 < D:
                dcum[d0:, a_, v_] += dmg
                dlast[d0:, a_, v_] = np.maximum(dlast[d0:, a_, v_], i)
        kd = np.minimum(di // STEP, Kn - 1)
        for side in ("T", "CT"):
            own = np.nonzero(team == side)[0]
            ens = np.nonzero(team != side)[0]
            tdir = direct[:, own][:, :, ens].any(1)
            lastk = np.where(tdir, np.arange(Kn)[:, None], -1)
            lastk = np.maximum.accumulate(lastk, 0)[kd]                              # [D,5e]
            ok_e = (lastk >= 0) & ((kd[:, None] - lastk) <= 3 * BC.KNOWLEDGE_HZ) & alive64[di][:, ens]
            pe = kn["P"][np.clip(lastk, 0, None), ens[None, :]][..., :2]               # [D,5e,2]
            for b in own:
                lab = lb["intent"][:len(di), b]
                pb = np.stack([rd.a["pos_x"][di, b], rd.a["pos_y"][di, b]], -1)
                dist = np.linalg.norm(pe - pb[:, None, :], axis=-1)
                dist = np.where(ok_e & (dist < 1200), dist, np.inf)
                en = dist.argmin(1)
                dd = dist[np.arange(D), en]
                sel = np.isfinite(dd) & alive64[di, b] & (lab >= 0)
                e_j = ens[en]
                tot = dcum[np.arange(D), :, e_j].sum(1) - dcum[np.arange(D), b, e_j]
                own_d = dcum[np.arange(D), b, e_j]
                others = [x for x in own if x != b]
                lastt = dlast[np.arange(D)][:, others, :][np.arange(D), :, e_j].max(1)
                age = np.where(lastt > -10 ** 8, (di - lastt) / BC.TICK_RATE, -1.0)
                hp = rd.a["health"][di, b]
                for q in np.nonzero(sel)[0]:
                    out["dmg"].append([int(lab[q]), float(dd[q]), float(tot[q]), float(own_d[q]), float(age[q]),
                                       float(hp[q]), side == "T"])
    return out


def cached_samples(mid, split, use_cache=True):
    f = CACHE / f"{mid}.json"
    if use_cache and f.exists():
        d = json.loads(f.read_text())
        if d.get("version") == VERSION:
            return d
    d = match_samples(mid, split)
    d["version"] = VERSION
    CACHE.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(d))
    return d


# ---------------------------------------------------------------- statistics
def km(times, events, grid):
    """Kaplan-Meier survival on a grid of ticks. times = event or censor tick, events = bool."""
    times = np.asarray(times, dtype=np.int64)
    events = np.asarray(events, bool)
    S = np.ones(len(grid))
    s = 1.0
    gi = 0
    order = np.argsort(times, kind="stable")
    t_sorted, e_sorted = times[order], events[order]
    n_at_risk = len(times)
    uniq = np.unique(t_sorted)
    pos = 0
    surv_at = {}
    for u in uniq:
        cnt = np.searchsorted(t_sorted, u, side="right") - pos
        d = int(e_sorted[pos:pos + cnt].sum())
        if n_at_risk > 0 and d > 0:
            s *= 1.0 - d / n_at_risk
        surv_at[int(u)] = s
        n_at_risk -= cnt
        pos += cnt
    keys = np.array(sorted(surv_at))
    vals = np.array([surv_at[k] for k in keys])
    for gi, g in enumerate(grid):
        j = np.searchsorted(keys, g, side="right") - 1
        S[gi] = vals[j] if j >= 0 else 1.0
    return S


def excess_curve(ev_rows, ctl_rows, col_t, grid):
    """F(tau) = 1 - S_ev / S_ctl per start-angle stratum, weighted by the event strata.
    rows: dicts with a0, t (response or onset tick, -1 none), cens."""
    F = np.zeros(len(grid))
    Sev_all = np.zeros(len(grid))
    Sct_all = np.zeros(len(grid))
    n = 0
    for lo, hi in zip(A0_BINS[:-1], A0_BINS[1:]):
        e = [r for r in ev_rows if lo <= r["a0"] < hi]
        c = [r for r in ctl_rows if lo <= r["a0"] < hi]
        if len(e) < 20 or len(c) < 20:
            continue
        te = [r[col_t] if r[col_t] >= 0 else r["cens"] for r in e]
        ee = [r[col_t] >= 0 for r in e]
        tc = [r[col_t] if r[col_t] >= 0 else r["cens"] for r in c]
        ec = [r[col_t] >= 0 for r in c]
        Se, Sc = km(te, ee, grid), km(tc, ec, grid)
        F += len(e) * (1 - Se / np.maximum(Sc, 1e-9))
        Sev_all += len(e) * Se
        Sct_all += len(e) * Sc
        n += len(e)
    if n == 0:
        return None
    return dict(F=F / n, S_event=Sev_all / n, S_control=Sct_all / n, n=n)


def delay_quantiles(F, grid, qs=(0.1, 0.25, 0.5, 0.75, 0.9)):
    """Quantiles (s) of the call-driven delay: F made monotone, normalised by its value at the end of the window."""
    Fm = np.maximum.accumulate(np.clip(F, 0, None))
    tot = Fm[-1]
    if tot <= 0:
        return {f"p{int(q * 100)}": None for q in qs}, 0.0
    out = {}
    for q in qs:
        j = int(np.searchsorted(Fm / tot, q))
        out[f"p{int(q * 100)}"] = round(float(grid[min(j, len(grid) - 1)]) / BC.TICK_RATE, 3)
    return out, float(tot)


def summarize(samples: list[dict]) -> dict:
    grid = np.arange(0, H_TICKS + 1, 2)
    res = {}
    groups = {"train": [s for s in samples if s["split"] == "train"],
              "val+test": [s for s in samples if s["split"] in ("val", "test")]}
    for gname, ss in groups.items():
        sight = [dict(seen=r[0], a0=r[1], resp=r[2], onset=r[3], cens=r[4], obs_death=r[5], dist=r[6], T=r[7])
                 for s in ss for r in s["sight"]]
        ctrl = [dict(a0=r[0], resp=r[1], onset=r[2], cens=r[3], dist=r[4]) for s in ss for r in s["ctrl"]]
        death = [dict(a0=r[0], resp=r[1], onset=r[2], cens=r[3]) for s in ss for r in s["death"]]
        g = dict(n_events=len(sight), n_control=len(ctrl), n_death=len(death))
        cases = {
            "seen": [r for r in sight if r["seen"]],
            "seen_T": [r for r in sight if r["seen"] and r["T"]],
            "seen_CT": [r for r in sight if r["seen"] and not r["T"]],
            "heard": [r for r in sight if not r["seen"]],
            "seen_observer_alive": [r for r in sight if r["seen"] and r["obs_death"] > BC.TICK_RATE],
            "seen_observer_died_within_1s": [r for r in sight if r["seen"] and r["obs_death"] <= BC.TICK_RATE],
            "seen_near_<1500u": [r for r in sight if r["seen"] and r["dist"] < 1500],
            "seen_far_>=1500u": [r for r in sight if r["seen"] and r["dist"] >= 1500],
            "death_call": death,
        }
        for name, rows in cases.items():
            out = {"n": len(rows)}
            for col in ("resp", "onset"):
                ex = excess_curve(rows, ctrl, col, grid)
                if ex is None:
                    continue
                q, tot = delay_quantiles(ex["F"], grid)
                out[col] = dict(excess_by_4s=round(tot, 3), delay_s=q,
                                curve=dict(t_s=[round(float(x) / BC.TICK_RATE, 3) for x in grid[::4]],
                                           F=[round(float(x), 4) for x in ex["F"][::4]],
                                           S_event=[round(float(x), 4) for x in ex["S_event"][::4]],
                                           S_control=[round(float(x), 4) for x in ex["S_control"][::4]]))
            g[name] = out
        # damage calls
        dm = np.array([r for s in ss for r in s["dmg"]], dtype=np.float64) if any(s["dmg"] for s in ss) else np.zeros((0, 7))
        I = {n_: i_ for i_, n_ in enumerate(BC.INTENTS)}
        dmg_out = {}
        if len(dm):
            lab, dist, tot, own, age, hp = dm[:, 0], dm[:, 1], dm[:, 2], dm[:, 3], dm[:, 4], dm[:, 5]
            bands = [(0, 500), (500, 900), (900, 1200)]
            for lo, hi in bands:
                m = (dist >= lo) & (dist < hi) & (own == 0)
                row = {}
                for nm, sel in (("undamaged", m & (tot == 0)), ("damaged_1_49", m & (tot > 0) & (tot < 50)),
                                ("damaged_50_plus", m & (tot >= 50))):
                    nn = int(sel.sum())
                    row[nm] = dict(n=nn, **{k: (round(float((lab[sel] == I[k]).mean()), 4) if nn else None)
                                            for k in ("hold", "peek", "push", "fall_back", "rotate")})
                dmg_out[f"{lo}-{hi}u"] = row
            # push share by time since the latest damage by a teammate (>= 50 total), all bands
            prof = {}
            m = (own == 0) & (tot >= 50)
            for lo, hi in ((0, 0.5), (0.5, 1.0), (1.0, 2.0), (2.0, 4.0), (4.0, 1e9)):
                sel = m & (age >= lo) & (age < hi)
                nn = int(sel.sum())
                prof[f"{lo}-{hi if hi < 1e8 else 'inf'}s"] = dict(n=nn, push=round(float((lab[sel] == I["push"]).mean()), 4) if nn else None,
                                                                   peek=round(float((lab[sel] == I["peek"]).mean()), 4) if nn else None)
            base = (own == 0) & (tot == 0)
            prof["undamaged"] = dict(n=int(base.sum()), push=round(float((lab[base] == I["push"]).mean()), 4),
                                     peek=round(float((lab[base] == I["peek"]).mean()), 4))
            dmg_out["push_by_time_since_damage"] = prof
            # own HP low and enemy damaged (the owner's example)
            combos = {}
            for nm, sel in (("own_hp<=30,enemy_undamaged", (hp <= 30) & (tot == 0) & (own == 0)),
                            ("own_hp<=30,enemy_damaged_50+", (hp <= 30) & (tot >= 50) & (own == 0)),
                            ("own_hp>70,enemy_undamaged", (hp > 70) & (tot == 0) & (own == 0)),
                            ("own_hp>70,enemy_damaged_50+", (hp > 70) & (tot >= 50) & (own == 0))):
                nn = int(sel.sum())
                combos[nm] = dict(n=nn, **{k: (round(float((lab[sel] == I[k]).mean()), 4) if nn else None)
                                           for k in ("hold", "peek", "push", "fall_back")})
            dmg_out["own_hp_x_enemy_damage"] = combos
        g["damage"] = dmg_out
        res[gname] = g
    return res


def pro_trades(ms, window_s: float = 5.0) -> dict:
    """Share of deaths (opposite-team kills, live window of usable rounds) whose killer is killed by a teammate of
    the victim within `window_s` seconds (the usual 'traded' definition), per victim side and split."""
    out = {}
    for mid, split in zip(ms.match_id, ms.split):
        rr = SC.valid_rounds(mid)
        ev = L.load_events(mid)
        for r in rr.itertuples():
            e = ev[(ev.round_idx == r.round_idx) & (ev.event == "player_death") & (ev.tick >= r.start_tick) & (ev.tick <= r.end_tick)]
            ks = []
            for d in e.itertuples():
                if pd.isna(d.player_id) or pd.isna(d.attacker_id):
                    continue
                v, a = int(d.player_id), int(d.attacker_id)
                if v not in r.teams or a not in r.teams or r.teams[v] == r.teams[a]:
                    continue
                ks.append((int(d.tick), v, a))
            for (tk, v, a) in ks:
                side = r.teams[v]
                tr = any(v2 == a and 0 < (t2 - tk) <= window_s * BC.TICK_RATE and r.teams.get(a2) == side for (t2, v2, a2) in ks)
                g = out.setdefault("train" if split == "train" else "val+test", {}).setdefault(side, [0, 0])
                g[0] += 1
                g[1] += int(tr)
    return {g: {s_: dict(deaths=v[0], traded=v[1], rate=round(v[1] / max(v[0], 1), 4)) for s_, v in d.items()} for g, d in out.items()}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--limit", type=int, default=None)
    ap.add_argument("--jobs", type=int, default=2)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--out", default=str(OUT))
    args = ap.parse_args(argv)
    os.environ.setdefault("AWPY_DATA_DIR", "/home/user/cs2-data/awpy-data")
    ms = SC.matches(limit=args.limit)
    t0 = time.time()
    with ProcessPoolExecutor(max_workers=args.jobs) as ex:
        futs = [ex.submit(cached_samples, m, s, not args.no_cache) for m, s in zip(ms.match_id, ms.split)]
        samples = []
        for f in futs:
            d = f.result()
            samples.append(d)
            print(f"{d['match']} [{d['split']}] events {len(d['sight'])} control {len(d['ctrl'])} deaths {len(d['death'])} "
                  f"dmg {len(d['dmg'])}  {time.time() - t0:.0f}s", flush=True)
    res = summarize(samples)
    tr = res["train"]["seen"].get("onset", {}).get("delay_s", {})
    med = tr.get("p50")
    # the knowledge model's delay: the measured onset minus the rule brain's mean wait for its next 8 Hz decision
    # (1/16 s), on the 1/16 s knowledge grid
    used = round(max(0.0, med - 1.0 / 16.0) * BC.KNOWLEDGE_HZ) / BC.KNOWLEDGE_HZ if med is not None else None
    call = dict(
        method="median onset of teammates' turns toward a newly seen enemy beyond the control rate (train split); "
               "knowledge delay = that minus the mean wait for the next 8 Hz decision (1/16 s), rounded to 1/16 s",
        onset_median_s=med, quantiles_s=tr, delay_s=used,
        dead_observers="info of observers who died within 1 s still spreads (excess and delay in by_split)",
    )
    doc = dict(version=1, source="cs2bot/stats/build_comms.py", matches=dict(
        train=int((ms.split == "train").sum()), val=int((ms.split == "val").sum()), test=int((ms.split == "test").sum())),
        definitions=__doc__.strip().split("\n\n", 1)[1], call=call, by_split=res, trades=pro_trades(ms))
    Path(args.out).write_text(json.dumps(doc, indent=1))
    print(json.dumps(call, indent=1))
    for g in ("train", "val+test"):
        r = res[g]
        print(g, {k: (v.get("n"), v.get("onset", {}).get("excess_by_4s"), v.get("onset", {}).get("delay_s", {}).get("p50"),
                     v.get("resp", {}).get("delay_s", {}).get("p50")) for k, v in r.items() if isinstance(v, dict) and "n" in v})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
