"""T round plans as pros play them (docs/SIM.md "T plans"): place sequences, waits, the commit to a site, switches,
hold spots and peek holds -> web/data/stats/tplans.json.

    python -m cs2bot.stats.build_tplans            # about 1 min from the movement cache (cs2bot/stats/build_movement.py)

Inputs: the 40 annotated matches (cs2bot.data.load.list_matches(); splits by match). Everything the simulator draws
from is FITTED / TAKEN FROM TRAIN; val and test are only used to report how well it generalises.

Samples: the 16 Hz per-player samples of the movement cache (<processed>/stats/movement/<match>.npz: positions,
speeds, view, the team's knowledge as web/js/brain/knowledge.js models it, alive players only), and the round table
of cs2bot.data.load.rounds (winner, reason, plant). Places are the nav places of the simulator (navplaces.py, the
same rule as nav.js placeAt). The T team's buy at freeze end (inventory_ids, armor_value 1 s after freeze end, as in
tools/sim_pro_reference.py) gives its class.

Per-match extractions are cached in <processed>/stats/tplans/ (--no-cache recomputes).
"""
from __future__ import annotations

import argparse
import json
import math
import pickle
import time
from collections import Counter, defaultdict

import numpy as np
import polars as pl

from cs2bot.attribution import ATTRIBUTION
from cs2bot.data import load as L

from .build_movement import VERSION as MOVE_VERSION
from .common import ASSETS, OUT_DIR, PROC, ROOT, WEAPONS, CATS, quantiles
from .navplaces import NavPlaces

CACHE = PROC / "tplans"
MOVE_CACHE = PROC / "movement"
VERSION = 1
HZ = 16
STEP = 1.0 / HZ
STILL = 20.0              # u/s: a player below this is holding (heatmaps.json hold definition: < 20 u/s)
MAPJ = json.loads((ASSETS / "de_dust2" / "map.json").read_text())
SITES = ("A", "B")


def _poly_contains(poly, x, y):
    from matplotlib.path import Path as MPath
    return MPath(np.asarray(poly)).contains_points(np.c_[x, y])


def on_site(NP, codes, x, y):
    """[n] 0 / 1 (A) / 2 (B): nav place BombsiteX and inside the map.json bombsite polygon (the callout outline)."""
    out = np.zeros(len(codes), np.int8)
    for k, s in enumerate(SITES):
        c = NP.names.index("Bombsite" + s)
        m = codes == c
        if m.any():
            inside = _poly_contains(MAPJ["bombsites"][s]["poly"], x[m], y[m])
            idx = np.flatnonzero(m)[inside]
            out[idx] = k + 1
    return out


# ----------------------------------------------------------------------------- extraction (one match)

def _buy(mid: str, rounds) -> dict:
    """T and CT loadout counts 1 s after freeze end: rifles/snipers, SMGs (+ shotguns, MGs), armor, equipment value."""
    w = json.loads((ASSETS / "weapons.json").read_text())
    cat = {int(k): v["category"] for k, v in w.items()}
    price = {int(k): v.get("price") or 0 for k, v in w.items()}
    st = L.load_ticks(mid, columns=["tick", "player_id", "round_idx", "inventory_ids", "armor_value", "has_helmet", "has_defuser"])
    want = pl.DataFrame({"round_idx": [int(r.round_idx) for r in rounds.itertuples()],
                         "tick": [int(r.start_tick) + 64 for r in rounds.itertuples()]}).cast({"round_idx": st["round_idx"].dtype, "tick": st["tick"].dtype})
    st = st.join(want, on=["round_idx", "tick"], how="inner")
    out = {}
    for r in rounds.itertuples():
        rows = st.filter((pl.col("round_idx") == r.round_idx)).to_dicts()
        c = {s: Counter() for s in ("T", "CT")}
        for q in rows:
            side = r.teams.get(q["player_id"])
            if side is None or q["player_id"] >= 10:
                continue
            inv = [int(i) for i in (q["inventory_ids"] or [])]
            cats = {cat.get(i) for i in inv}
            arm = (q["armor_value"] or 0) > 0
            c[side]["n"] += 1
            c[side]["rifle"] += int(bool(cats & {"rifle", "sniper"}))
            c[side]["smg"] += int(not (cats & {"rifle", "sniper"}) and bool(cats & {"smg", "shotgun", "mg"}))
            c[side]["armor"] += int(arm)
            c[side]["value"] += sum(price.get(i, 0) for i in inv) + (1000 if q["has_helmet"] else 650 if arm else 0) + (400 if q["has_defuser"] else 0)
        out[int(r.round_idx)] = {s: dict(c[s]) for s in c}
    return out


def extract_match(mid: str, split: str, NP: NavPlaces) -> dict:
    f = MOVE_CACHE / f"{mid}.npz"
    if not f.exists():
        raise FileNotFoundError(f"{f}: run python -m cs2bot.stats.build_movement first (it fills the movement cache)")
    d = dict(np.load(f, allow_pickle=False))
    if int(d.get("version", -1)) != MOVE_VERSION:   # e.g. a v1 cache that lost 0312516b8d rounds 3-18 (build_movement.py)
        raise RuntimeError(f"{f}: movement cache version {int(d.get('version', -1))}, not {MOVE_VERSION}; "
                           "run python -m cs2bot.stats.build_movement first (it rebuilds the movement cache)")
    rounds = L.rounds(mid)
    rinfo = {int(r[0]): r for r in d["rinfo"]}
    rounds = rounds[rounds.round_idx.isin(list(rinfo))].reset_index(drop=True)
    buy = _buy(mid, rounds)
    codes = NP.codes(d["x"], d["y"], d["z"])
    site = on_site(NP, codes, d["x"], d["y"])
    spd = np.hypot(d["vx"], d["vy"])
    ev = L.load_events(mid)
    out = {"match": mid, "split": split, "rounds": []}
    nround = len(L.rounds(mid))
    for r in rounds.itertuples():
        ri = int(r.round_idx)
        m = d["rnd"] == ri
        pids = sorted(r.teams.keys())
        end_t = (r.end_tick - r.start_tick) / 64.0
        e = ev[(ev.round_idx == ri) & (ev.tick >= r.start_tick) & (ev.tick <= r.end_tick)]
        hurt = e[e.event == "player_hurt"]
        # first damage between the sides (movestats.js first_contact definition)
        fc = None
        for h in hurt.itertuples():
            a = h.attacker_id
            try:
                a = int(a)
            except (TypeError, ValueError):
                continue
            if a in r.teams and int(h.player_id) in r.teams and r.teams[a] != r.teams[int(h.player_id)]:
                fc = (int(h.tick) - r.start_tick) / 64.0
                break
        rr = dict(round_idx=ri, n_round=nround, winner=r.winner, reason=r.reason, end_t=end_t,
                  plant_site=r.plant_site if isinstance(r.plant_site, str) else None,
                  plant_t=(r.plant_tick - r.start_tick) / 64.0 if isinstance(r.plant_site, str) else None,
                  t_score=int(r.t_score), ct_score=int(r.ct_score), buy=buy.get(ri), first_damage_t=fc, players=[])
        for side_i, side in enumerate(("T", "CT")):
            for j, pid in enumerate(pids):
                if r.teams[pid] != side:
                    continue
                mm = m & (d["j"] == j)
                if not mm.any():
                    continue
                idx = np.flatnonzero(mm)
                idx = idx[np.argsort(d["k"][idx])]
                t = d["t"][idx].astype(np.float32)
                last = float(t[-1])
                died = last < end_t - 0.25
                rec = dict(pid=int(pid), side=side, t=t, x=d["x"][idx], y=d["y"][idx], z=d["z"][idx], spd=spd[idx].astype(np.float32),
                           yaw=d["yaw"][idx], place=codes[idx].astype(np.int16), site=site[idx], bomb=d["bomb"][idx],
                           sees=d["seesE"][idx], team_sees=d["teamSees"][idx], hp=d["hp"][idx], hurt_age=d["hurtAge"][idx],
                           nmate=d["nmate"][idx], nen=d["nen"][idx], planted=d["planted"][idx],
                           death_t=(last + STEP) if died else None)
                rr["players"].append(rec)
        out["rounds"].append(rr)
    return out


def load_match(mid: str, split: str, NP: NavPlaces, use_cache: bool = True) -> dict:
    CACHE.mkdir(parents=True, exist_ok=True)
    f = CACHE / f"{mid}.pkl"
    if use_cache and f.exists():
        with open(f, "rb") as fh:
            dd = pickle.load(fh)
        # the extraction is keyed on the movement cache it was made from, so a rebuilt movement cache rebuilds it too
        if dd.get("version") == VERSION and dd.get("move_version") == MOVE_VERSION:
            return dd
    t0 = time.time()
    dd = extract_match(mid, split, NP)
    dd["version"], dd["move_version"] = VERSION, MOVE_VERSION
    with open(f, "wb") as fh:
        pickle.dump(dd, fh, protocol=4)
    print(f"  {mid} [{split}] {len(dd['rounds'])} rounds, {time.time() - t0:.1f} s", flush=True)
    return dd


def all_rounds(use_cache: bool = True):
    NP = NavPlaces()
    ms = L.list_matches()
    ms = ms[ms.split.isin(["train", "val", "test"])]
    out = []
    for mid, split in zip(ms.match_id, ms.split):
        dd = load_match(mid, split, NP, use_cache)
        for r in dd["rounds"]:
            r["match"], r["split"] = mid, split
            out.append(r)
    return out, NP


# ----------------------------------------------------------------------------- per-round description

HOLD_WIN_S = 2.0          # holding an area: every position within +-2 s lies within HOLD_LOCAL_U of the current one
HOLD_LOCAL_U = 150.0      # (build_movement.hold_local / movestats.js holdLocal: one definition for pros and bots)
HOLD_MIN_S = 1.0          # a hold is >= 1 s of holding an area (the hold heatmaps' minimum, build_heatmaps.py)


def hold_local(x, y):
    """[n] bool: within +-2 s (every 4th 16 Hz sample) every position is within 150 u of the current one."""
    n = len(x)
    mx = np.zeros(n, np.float32)
    w = int(HOLD_WIN_S * HZ)
    for lag in range(-w, w + 1, 4):
        if lag == 0:
            continue
        xs = np.full(n, np.nan); ys = np.full(n, np.nan)
        if lag > 0:
            xs[:-lag] = x[lag:]; ys[:-lag] = y[lag:]
        else:
            xs[-lag:] = x[:lag]; ys[-lag:] = y[:lag]
        d = np.hypot(xs - x, ys - y)
        mx = np.maximum(mx, np.where(np.isfinite(d), d, 0.0))
    return mx < HOLD_LOCAL_U


def runs(b):
    b = np.asarray(b, bool)
    d = np.diff(np.r_[0, b.astype(np.int8), 0])
    return np.flatnonzero(d == 1), np.flatnonzero(d == -1)


def circ_mean_deg(a):
    r = np.deg2rad(np.asarray(a, float))
    return float(np.rad2deg(math.atan2(np.sin(r).mean(), np.cos(r).mean())))


def hold_runs(x, y):
    """Holds: runs of hold_local samples lasting >= HOLD_MIN_S; consecutive runs whose median positions are within
    HOLD_LOCAL_U of each other are one hold (he left the area only briefly). Returns [(a, b)] sample index ranges."""
    s0, s1 = runs(hold_local(x, y))
    keep = [(a, b) for a, b in zip(s0, s1) if (b - a) / HZ >= HOLD_MIN_S]
    out = []
    for a, b in keep:
        if out:
            pa, pb = out[-1]
            if math.hypot(np.median(x[a:b]) - np.median(x[pa:pb]), np.median(y[a:b]) - np.median(y[pa:pb])) < HOLD_LOCAL_U:
                out[-1] = (pa, b)
                continue
        out.append((a, b))
    return out


def _vias(t, x, y, z, pc, a, b):
    """The places passed through in samples [a, b): one step per place visit (its first sample)."""
    out = []
    if b <= a:
        return out
    seg = pc[a:b]
    ch = np.flatnonzero(np.r_[True, seg[1:] != seg[:-1]])
    for k, i0 in enumerate(ch):
        i1 = ch[k + 1] if k + 1 < len(ch) else len(seg)
        g = a + i0
        out.append(dict(kind="via", place=int(seg[i0]), t_in=float(t[g]), t_out=float(t[a + i1 - 1]) + STEP,
                        x=float(x[g]), y=float(y[g]), z=float(z[g]), yaw=None, contact=None))
    return out


def steps_of(p, t_end):
    """A player's route up to t_end (exclusive): 'hold' steps (hold_runs: the median position, the circular mean view
    yaw, start and end time, and whether his team saw an enemy or he was hurt in the last 3 s during it) and, between
    them, 'via' steps (each place he passed through: where he entered it, time in and out)."""
    keep = p["t"] < t_end
    t, x, y, z = p["t"][keep], p["x"][keep], p["y"][keep], p["z"][keep]
    if len(t) < 2:
        return []
    pc = p["place"][keep]
    yaw = p["yaw"][keep]
    ts, hu = p["team_sees"][keep], p["hurt_age"][keep]
    steps = []
    cur = 0
    for a, b in hold_runs(x, y):
        steps += _vias(t, x, y, z, pc, cur, a)
        mx, my = float(np.median(x[a:b])), float(np.median(y[a:b]))
        k = a + int(np.argmin(np.hypot(x[a:b] - mx, y[a:b] - my)))
        steps.append(dict(kind="hold", place=int(pc[k]), t_in=float(t[a]), t_out=float(t[b - 1]) + STEP,
                          x=float(x[k]), y=float(y[k]), z=float(z[k]), yaw=circ_mean_deg(yaw[a:b]),
                          contact=bool(ts[a:b].any() or (hu[a:b] < 3).any())))
        cur = b
    steps += _vias(t, x, y, z, pc, cur, len(t))
    return steps


def entries(r, side="T"):
    """First time any player of the side is on each site (nav place BombsiteX inside the site outline): {1: t|None, 2: t|None}."""
    out = {1: None, 2: None}
    for p in r["players"]:
        if p["side"] != side:
            continue
        for c in (1, 2):
            i = np.flatnonzero(p["site"] == c)
            if len(i):
                tc = float(p["t"][i[0]])
                if out[c] is None or tc < out[c]:
                    out[c] = tc
    return out


def t_class(r):
    """The T team's buy as the Ts know it at freeze end: 'full' = at least 4 Ts with a rifle or sniper (the
    tools/sim_pro_reference.py full-buy rule for one side), 'other' = the rest (pistol, eco, force, half buys)."""
    return "full" if r["buy"]["T"].get("rifle", 0) >= 4 else "other"


def commit_of(r):
    """The team's commit: the target site = the plant site, else the site of the first entry; the commit time = the
    first T entry onto the target site. None if no T stepped onto a site (censored at `censor_of`)."""
    e = entries(r)
    if r["plant_site"]:
        c = 1 if r["plant_site"] == "A" else 2
        if e[c] is None:
            return None
        return dict(site=r["plant_site"], t=e[c], other=e[3 - c])
    fe = sorted((v, c) for c, v in e.items() if v is not None)
    if not fe:
        return None
    return dict(site="AB"[fe[0][1] - 1], t=fe[0][0], other=e[3 - fe[0][1]])


def censor_of(r):
    """Until when a round without a commit was observed: the last T death if every T died, else the round end."""
    ts = [p for p in r["players"] if p["side"] == "T"]
    if ts and all(p["death_t"] is not None for p in ts):
        return min(r["end_t"], max(p["death_t"] for p in ts))
    return r["end_t"]


def alive_at(r, side, t):
    return sum(1 for p in r["players"] if p["side"] == side and p["t"][0] <= t and (p["death_t"] is None or p["death_t"] > t))


def km(times, events):
    """Kaplan-Meier: (distinct event times, S(t) just after each); S = P(no event yet)."""
    times, events = np.asarray(times, float), np.asarray(events, bool)
    o = np.argsort(times, kind="stable")
    times, events = times[o], events[o]
    n = len(times)
    out_t, out_s, S = [], [], 1.0
    i = 0
    while i < n:
        j = i
        d = 0
        while j < n and times[j] == times[i]:
            d += events[j]
            j += 1
        if d:
            S *= 1 - d / (n - i)
            out_t.append(times[i]); out_s.append(S)
        i = j
    return np.array(out_t), np.array(out_s)


def km_at(kt, ks, t):
    """S(t-) of a KM curve (the value just before t)."""
    i = np.searchsorted(kt, t, side="left") - 1
    return np.where(i >= 0, ks[np.clip(i, 0, None)], 1.0)


def km_quantiles(kt, ks, qs=(0.1, 0.25, 0.5, 0.75, 0.9)):
    """Quantiles of the event time among rounds that have the event (F / F(end)) and P(event by the end)."""
    F = 1 - ks
    if not len(F) or F[-1] <= 0:
        return None, 0.0
    G = F / F[-1]
    return {f"p{int(q * 100)}": round(float(kt[min(np.searchsorted(G, q), len(kt) - 1)]), 1) for q in qs}, float(F[-1])


# ----------------------------------------------------------------------------- plan library and measurements

VIA_MIN_S = 0.5           # via steps shorter than two of the brain's 4 Hz plan updates are border flicker: dropped
LANES = {"LongA": "long", "ARamp": "long", "Pit": "long", "Side": "long", "LongDoors": "long",
         "ShortStairs": "short", "Catwalk": "short", "ExtendedA": "short", "UnderA": "short",
         "UpperTunnel": "tunnels", "TunnelStairs": "tunnels", "OutsideTunnel": "tunnels",
         "BDoors": "doors", "Hole": "doors", "MidDoors": "doors"}   # descriptive labels of the approach (reports only)
SPAWN_HOLD_S = None


def r1(v):
    return None if v is None else round(float(v), 1)


def r3(v):
    return None if v is None or (isinstance(v, float) and not math.isfinite(v)) else round(float(v), 3)


def compact_steps(steps):
    """Drop via steps shorter than VIA_MIN_S and repeated vias of one place; [kind 0 via / 1 hold, place, t_in, t_out,
    x, y, z, yaw]."""
    out = []
    for s in steps:
        if s["kind"] == "via" and s["t_out"] - s["t_in"] < VIA_MIN_S:
            continue
        if s["kind"] == "via" and out and out[-1][0] == 0 and out[-1][1] == s["place"]:
            out[-1][3] = r1(s["t_out"])
            continue
        out.append([1 if s["kind"] == "hold" else 0, s["place"], r1(s["t_in"]), r1(s["t_out"]), int(round(s["x"])),
                    int(round(s["y"])), int(round(s["z"])), None if s["yaw"] is None else int(round(s["yaw"]))])
    return out


def carrier_at(p, t):
    """Did the player carry the bomb at time t (alive then: a sample within one step)?"""
    i = np.searchsorted(p["t"], t, side="right") - 1
    return bool(i >= 0 and t - p["t"][i] <= STEP + 1e-6 and p["bomb"][i])


def planter_of(r):
    """The T who planted: of the Ts alive at the plant, the one who carried the bomb last before it."""
    best, bt = None, -1.0
    for p in r["players"]:
        if p["side"] != "T" or (p["death_t"] is not None and p["death_t"] <= r["plant_t"]):
            continue
        i = np.flatnonzero(p["bomb"] & (p["t"] <= r["plant_t"]))
        if len(i) and p["t"][i[-1]] > bt:
            best, bt = p, float(p["t"][i[-1]])
    return best


def lane_of(p, c, t_stop, NP):
    """Approach lane of a T who stepped onto site c before t_stop: the last place before his first site sample."""
    i = np.flatnonzero((p["site"] == c) & (p["t"] < t_stop))
    if not len(i):
        return None
    pre = p["place"][:i[0]]
    pre = pre[(pre != NP.names.index("Bombsite" + "AB"[c - 1]))]
    return LANES.get(NP.names[int(pre[-1])], "other") if len(pre) else None


def describe(r, NP):
    """Per-round plan description: class, commit, the lanes onto the site, lurkers, spread."""
    cm = r["commit"]
    d = dict(split=r["split"], cls=r["cls"], score=int(np.sign(r["t_score"] - r["ct_score"])),
             half=0 if r["round_idx"] < 12 else 1, committed=cm is not None)
    if cm is None:
        return d
    c = 1 if cm["site"] == "A" else 2
    t_stop = r["plant_t"] if r["plant_t"] is not None else r["end_t"]
    lanes = set()
    for p in r["players"]:
        if p["side"] == "T":
            ln = lane_of(p, c, t_stop, NP)
            if ln:
                lanes.add(ln)
    # lurkers: Ts alive at the commit farther than 1500 u from the target site's bombsite centre (map.json places)
    cx, cy = MAPJ["places"]["Bombsite" + cm["site"]]
    lurk = 0
    for p in r["players"]:
        if p["side"] != "T" or not (p["death_t"] is None or p["death_t"] > cm["t"]):
            continue
        i = np.searchsorted(p["t"], cm["t"]) - 1
        if i >= 0 and math.hypot(p["x"][i] - cx, p["y"][i] - cy) > 1500:
            lurk += 1
    d.update(site=cm["site"], commit_t=cm["t"], lanes="+".join(sorted(lanes)) or "none", lurkers=lurk,
             fake=cm["other"] is not None and cm["other"] < cm["t"], switch_after=cm["other"] is not None and cm["other"] > cm["t"])
    return d


def library_round(r, NP):
    """The plan of one committed train round, as the bots copy it: per T player his steps until his death, the plant or
    the round end (cut at a later entry onto the other site: that switch is the re-plan hazard's), whether he planted
    / carried the bomb at the commit, his spawn."""
    cm = r["commit"]
    t_cut = r["plant_t"] if r["plant_t"] is not None else r["end_t"]
    if cm["other"] is not None and cm["other"] > cm["t"]:
        t_cut = min(t_cut, cm["other"])
    pl = []
    for p in r["players"]:
        if p["side"] != "T" or p["t"][0] > 0.5:
            continue
        t_end = min(t_cut, p["death_t"] if p["death_t"] is not None else 1e9)
        st = compact_steps(steps_of(p, t_end))
        planter = r["plant_t"] is not None and p is planter_of(r)
        carrier = carrier_at(p, cm["t"])
        pl.append(dict(spawn=[int(round(p["x"][0])), int(round(p["y"][0]))], bomb0=int(bool(p["bomb"][0])), planter=int(planter),
                       carrier=int(carrier), death_t=r1(p["death_t"]), steps=st))
    if len(pl) != 5:
        return None
    pp = None
    if r["plant_t"] is not None:
        p = planter_of(r)
        if p is not None:
            i = np.searchsorted(p["t"], r["plant_t"]) - 1
            pp = [int(round(p["x"][i])), int(round(p["y"][i])), int(round(p["z"][i]))]
    return dict(id=f"{r['match'][:6]}_r{r['round_idx']:02d}", cls=r["cls"], site=cm["site"], commit_t=r1(cm["t"]),
                plant_t=r1(r["plant_t"]), plant=pp, end_t=r1(r["end_t"]), reason=r["reason"], players=pl)


def commit_block(rows, cls=None):
    """Commit-time distribution: observed (committed rounds), Kaplan-Meier (rounds without a commit censored) and the
    site split."""
    rr = [q for q in rows if cls is None or q["cls"] == cls]
    ev = [q for q in rr if q["commit"] is not None]
    T = [q["commit"]["t"] if q["commit"] else q["censor"] for q in rr]
    E = [q["commit"] is not None for q in rr]
    kt, ks = km(T, E)
    kq, kp = km_quantiles(kt, ks)
    return dict(n=len(rr), n_committed=len(ev), observed=quantiles([q["commit"]["t"] for q in ev]), km=kq, km_p_commit=r3(kp),
                site_A=r3(np.mean([q["commit"]["site"] == "A" for q in ev])) if ev else None,
                plant_rate=r3(np.mean([q["plant_site"] is not None for q in rr])) if rr else None,
                censored_reasons=dict(Counter(q["reason"] for q in rr if q["commit"] is None)))


def ipcw(rows):
    """Inverse probability of censoring weights for the committed rounds of each class: 1 / G(t_commit-), G = KM of
    staying uncensored (a round without a commit is 'censored' at censor_of; a commit ends the observation)."""
    out = {}
    for cls in ("full", "other"):
        rr = [q for q in rows if q["cls"] == cls]
        T = [q["commit"]["t"] if q["commit"] else q["censor"] for q in rr]
        E = [q["commit"] is None for q in rr]
        gt, gs = km(T, E)
        for q in rr:
            if q["commit"] is not None:
                out[id(q)] = float(1.0 / max(km_at(gt, gs, q["commit"]["t"]), 1e-3))
    return out


def weighted_quantiles(x, w, qs=(10, 25, 50, 75, 90)):
    o = np.argsort(x)
    x, w = np.asarray(x, float)[o], np.asarray(w, float)[o]
    c = np.cumsum(w) / w.sum()
    return {f"p{q}": round(float(x[min(np.searchsorted(c, q / 100), len(x) - 1)]), 1) for q in qs}


def switch_samples(rows):
    """Post-commit seconds until the plant, the round end, the Ts' death or a switch (first entry onto the other site):
    rows of (event, T alive - CT alive, time left / 60) per 1 s interval (piecewise-constant covariates)."""
    out = []
    for q in rows:
        cm = q["commit"]
        if cm is None:
            continue
        stop = min(q["plant_t"] if q["plant_t"] is not None else 1e9, q["end_t"])
        ev_t = cm["other"] if cm["other"] is not None and cm["other"] > cm["t"] else None
        if ev_t is not None and ev_t >= stop:
            ev_t = None
        t = cm["t"]
        end = ev_t if ev_t is not None else stop
        while t < end - 1e-6:
            dt = min(1.0, end - t)
            nt, nc = alive_at(q, "T", t), alive_at(q, "CT", t)
            if nt == 0:
                break
            ev = ev_t is not None and t + dt >= ev_t - 1e-6
            out.append((q["split"], float(ev), dt, nt - nc, (115.0 - t) / 60.0))
            t += dt
    return out


def poisson_fit(X, y, expo, iters=50, l2=1e-4):
    """Exponential hazard log h = X w (Newton on the Poisson likelihood with exposure)."""
    w = np.zeros(X.shape[1])
    w[0] = math.log(max(y.sum(), 0.5) / expo.sum())
    for _ in range(iters):
        mu = expo * np.exp(X @ w)
        g = X.T @ (y - mu) - l2 * w
        H = X.T @ (X * mu[:, None]) + l2 * np.eye(X.shape[1])
        step = np.linalg.solve(H, g)
        w += step
        if np.abs(step).max() < 1e-8:
            break
    mu = expo * np.exp(X @ w)
    se = np.sqrt(np.diag(np.linalg.inv(X.T @ (X * mu[:, None]) + l2 * np.eye(X.shape[1]))))
    return w, se


def poisson_ll(X, y, expo, w):
    mu = expo * np.exp(X @ w)
    return float((y * np.log(np.maximum(mu, 1e-12)) - mu).sum())


def switch_block(rows):
    S = switch_samples(rows)
    spl = np.array([s[0] for s in S])
    y = np.array([s[1] for s in S]); expo = np.array([s[2] for s in S])
    X = np.c_[np.ones(len(S)), [s[3] for s in S], [s[4] for s in S]]
    tr = spl == "train"
    w, se = poisson_fit(X[tr], y[tr], expo[tr])
    w0 = np.array([math.log(max(y[tr].sum(), 0.5) / expo[tr].sum()), 0, 0])
    ho = ~tr
    out = dict(definition="after the commit (first T on the target site) and before the plant: the team's first entry onto the other "
                          "site; 1 s exposure intervals with the scoreboard numbers (T alive - CT alive) and the time left; "
                          "exponential hazard log h = b0 + b1 (T - CT alive) + b2 (time left / 60 s), fitted on train",
               events={s: int(y[spl == s].sum()) for s in ("train", "val", "test")},
               exposure_s={s: round(float(expo[spl == s].sum()), 1) for s in ("train", "val", "test")},
               rate_per_s={s: r3(y[spl == s].sum() / max(expo[spl == s].sum(), 1e-9)) for s in ("train", "val", "test")},
               fit=dict(names=["bias", "alive_diff", "time_left_min"], w=[r3(v) for v in w], se=[r3(v) for v in se]),
               heldout_loglik=dict(model=r3(poisson_ll(X[ho], y[ho], expo[ho], w)), constant=r3(poisson_ll(X[ho], y[ho], expo[ho], w0)),
                                   n_events=int(y[ho].sum())))
    # without enough events for the covariates (|w| < 2 se), the constant train rate is used
    use = [v if abs(v) > 2 * s else 0.0 for v, s in zip(w[1:], se[1:])]
    out["sim"] = dict(w=[r3(w0[0]) if not any(use) else r3(w[0])] + [r3(v) for v in use],
                      note="covariates whose train estimate is within 2 standard errors of 0 are dropped (set to 0) and the "
                           "constant train rate is used for the bias")
    return out


HAZ_BIN_S = 10.0          # the commit hazard's baseline is piecewise constant in 10 s bins of round time


def commit_samples(rows):
    """Before the commit (or the censoring): 1 s intervals with the round time, the scoreboard numbers (T alive - CT
    alive), the class and whether the commit happened in the interval."""
    out = []
    for r in rows:
        cm = r["commit"]
        end = cm["t"] if cm else r["censor"]
        t = 0.0
        while t < end - 1e-9:
            dt = min(1.0, end - t)
            nt, nc = alive_at(r, "T", t), alive_at(r, "CT", t)
            if nt == 0:
                break
            ev = cm is not None and t + dt >= cm["t"] - 1e-9
            out.append((r["split"], r["cls"], t, nt - nc, float(ev), dt))
            t += dt
    return out


def numbers_terms(d, t, form="behind_ahead_t"):
    """The numbers term of the commit hazard, as columns: d = T alive - CT alive (scoreboard), t = round time (s).
    'symmetric': b d. 'behind_ahead': b_behind min(d, 0) + b_ahead max(d, 0). 'behind_ahead_t' (the one used, lowest train AIC): b_behind min(d, 0) + b_ahead max(d, 0) + b_behind_t min(d, 0) t/60
    (being behind slows the commit more as the round goes on)."""
    d = np.asarray(d, float); t = np.asarray(t, float)
    if form == "symmetric":
        return np.c_[d]
    neg = np.minimum(d, 0)
    if form == "behind_ahead":
        return np.c_[neg, np.maximum(d, 0)]
    return np.c_[neg, np.maximum(d, 0), neg * t / 60.0]


HAZ_FORMS = {"symmetric": ["alive_diff"], "behind_ahead": ["behind", "ahead"], "behind_ahead_t": ["behind", "ahead", "behind_x_t_min"]}
HAZ_FORM = "behind_ahead_t"


def commit_design(S, nb, form=HAZ_FORM):
    t = np.array([q[2] for q in S]); d = np.array([q[3] for q in S], float)
    full = np.array([q[1] == "full" for q in S], float)
    X = np.zeros((len(S), nb))
    X[np.arange(len(S)), np.minimum((t // HAZ_BIN_S).astype(int), nb - 1)] = 1.0
    return np.c_[X, numbers_terms(d, t, form), full]


def commit_hazard(R):
    """When the team commits, as a hazard: h(t) = h0(t) exp(g(d(t), t) + c [full]), h0 piecewise constant in 10 s bins of
    round time, d = T alive - CT alive (scoreboard), g = b_behind min(d, 0) + b_ahead max(d, 0) + b_behind_t min(d, 0) t/60
    (chosen by train AIC over the symmetric b d and a behind / ahead split; numbers_terms), fitted on train (Poisson
    likelihood of 1 s intervals, rounds without a commit censored). The bots use it to re-time the copied plan: they
    commit when their accumulated hazard reaches the one the pro team had accumulated at its commit (same class, so c
    cancels)."""
    S = commit_samples(R)
    nb = int(math.ceil(120 / HAZ_BIN_S))
    y = np.array([q[4] for q in S]); e = np.array([q[5] for q in S])
    spl = np.array([q[0] for q in S])
    tr = spl == "train"
    ho = ~tr
    d = np.array([q[3] for q in S], float)
    forms = {}
    for form, names in HAZ_FORMS.items():
        X = commit_design(S, nb, form)
        w, se = poisson_fit(X[tr], y[tr], e[tr])
        ll = poisson_ll(X[tr], y[tr], e[tr], w)
        forms[form] = dict(X=X, w=w, se=se, names=names, train_ll=ll, aic=2 * X.shape[1] - 2 * ll,
                           heldout_ll=poisson_ll(X[ho], y[ho], e[ho], w))
    X0 = forms[HAZ_FORM]["X"][:, :nb]
    w0, _ = poisson_fit(X0[tr], y[tr], e[tr])
    F = forms[HAZ_FORM]
    X, w, se, k = F["X"], F["w"], F["se"], len(F["names"])
    # calibration on val + test: observed vs expected commits by the numbers difference, for each form
    cal = {}
    for form, G in forms.items():
        mu = e * np.exp(G["X"] @ G["w"])
        cal[form] = {}
        for lo, hi, nm in ((-5, -2, "behind_2plus"), (-1, -1, "behind_1"), (0, 0, "level"), (1, 1, "ahead_1"), (2, 5, "ahead_2plus")):
            m = ho & (d >= lo) & (d <= hi)
            cal[form][nm] = dict(observed=int(y[m].sum()), expected=r1(mu[m].sum()), exposure_s=r1(e[m].sum()))
    return dict(definition=commit_hazard.__doc__.strip(), bin_s=HAZ_BIN_S, form=HAZ_FORM,
                log_h0=[r3(v) for v in w[:nb]],
                beta={nm: r3(v) for nm, v in zip(F["names"], w[nb:nb + k])}, se={nm: r3(v) for nm, v in zip(F["names"], se[nb:nb + k])},
                class_full=r3(w[nb + k]), se_class_full=r3(se[nb + k]),
                events={sp: int(y[spl == sp].sum()) for sp in ("train", "val", "test")},
                heldout_loglik=dict(model=r3(F["heldout_ll"]), time_only=r3(poisson_ll(X0[ho], y[ho], e[ho], w0))),
                forms={f: dict(beta={nm: r3(v) for nm, v in zip(G["names"], G["w"][nb:nb + len(G["names"])])},
                               se={nm: r3(v) for nm, v in zip(G["names"], G["se"][nb:nb + len(G["names"])])},
                               train_loglik=r3(G["train_ll"]), train_aic=r1(G["aic"]), heldout_loglik=r3(G["heldout_ll"]))
                       for f, G in forms.items()},
                calibration_val_test=cal, _w=w, _k=k)


def accumulated_hazard(r, H):
    """The pro team's accumulated commit hazard at its commit (without the class term, which cancels)."""
    nb = len(H["log_h0"])
    w, k = H["_w"], H["_k"]
    acc, t = 0.0, 0.0
    end = r["commit"]["t"]
    while t < end - 1e-9:
        dt = min(1.0, end - t)
        d = alive_at(r, "T", t) - alive_at(r, "CT", t)
        g = float(numbers_terms([d], [t], H["form"])[0] @ w[nb:nb + k])
        acc += math.exp(w[min(int(t // HAZ_BIN_S), nb - 1)] + g) * dt
        t += dt
    return acc


def dwell_block(rows, NP, cls=None):
    """Holds before the commit (what the bots copy): their durations by whether the team saw an enemy (or the player
    was hurt) during the hold, per split (all classes, or one class)."""
    out = {}
    for sp in ("train", "val", "test"):
        ct, nc, nh = [], [], []
        for q in rows:
            if q["split"] != sp or q["commit"] is None or (cls is not None and q["cls"] != cls):
                continue
            for p in q["players"]:
                if p["side"] != "T":
                    continue
                st = steps_of(p, q["commit"]["t"])
                h = [s for s in st if s["kind"] == "hold"]
                nh.append(len(h))
                for s in h:
                    (ct if s["contact"] else nc).append(s["t_out"] - s["t_in"])
        out[sp] = dict(holds_per_player=quantiles(nh, nd=1) | {"mean": r3(np.mean(nh))},
                       contact=quantiles(ct) | {"n": len(ct)}, no_contact=quantiles(nc) | {"n": len(nc)})
    return out


def holding_share(rows, cls=None):
    """Share of the Ts' alive time before the plant spent holding an area (hold_local), per split: the movestats.js
    'holding an area' measure for this population (live Ts before the plant)."""
    out = {}
    for sp in ("train", "val", "test"):
        a = n = 0
        for q in rows:
            if q["split"] != sp or (cls is not None and q["cls"] != cls):
                continue
            for p in q["players"]:
                if p["side"] != "T":
                    continue
                keep = p["t"] < (q["plant_t"] if q["plant_t"] is not None else 1e9)
                if keep.sum() < 2:
                    continue
                hl = hold_local(p["x"][keep], p["y"][keep])
                a += hl.sum(); n += len(hl)
        out[sp] = r3(a / max(n, 1))
    return out


def plan_types(desc):
    """Plan groups: target site x the lanes the Ts stepped onto the site from, with their frequencies by class, by the
    score at round start (T behind / level / ahead) and by half; commit-time quantiles per group."""
    out = {}
    tr = [d for d in desc if d["committed"]]
    keyf = lambda d: f"{d['site']} {d['lanes']}"
    for cls in ("full", "other", "all"):
        dd = [d for d in tr if cls == "all" or d["cls"] == cls]
        c = Counter(keyf(d) for d in dd)
        n = len(dd)
        out[cls] = {k: dict(share=r3(v / n), n=v, commit_t=quantiles([d["commit_t"] for d in dd if keyf(d) == k]),
                            fake=r3(np.mean([d["fake"] for d in dd if keyf(d) == k])),
                            lurkers_mean=r3(np.mean([d["lurkers"] for d in dd if keyf(d) == k])))
                    for k, v in c.most_common()}
    by = {}
    for nm, f in (("score", lambda d: ("T behind", "level", "T ahead")[d["score"] + 1]), ("half", lambda d: ("first", "second")[d["half"]])):
        g = defaultdict(list)
        for d in tr:
            g[f(d)].append(d)
        by[nm] = {k: dict(n=len(v), site_A=r3(np.mean([d["site"] == "A" for d in v])), commit_t=quantiles([d["commit_t"] for d in v])) for k, v in g.items()}
    return out, by


def chi2_independence(table):
    """Pearson chi-square test of independence for a contingency table (rows x cols); returns (stat, dof, p)."""
    from scipy.stats import chi2
    t = np.asarray(table, float)
    t = t[t.sum(1) > 0][:, t.sum(0) > 0]
    e = t.sum(1, keepdims=True) * t.sum(0, keepdims=True) / t.sum()
    stat = float(((t - e) ** 2 / np.maximum(e, 1e-9)).sum())
    dof = (t.shape[0] - 1) * (t.shape[1] - 1)
    return round(stat, 2), dof, round(float(chi2.sf(stat, dof)), 4)


def build(use_cache=True):
    R, NP = all_rounds(use_cache)
    for r in R:
        r["cls"] = t_class(r)
        r["commit"] = commit_of(r)
        r["censor"] = censor_of(r)
    train = [r for r in R if r["split"] == "train"]
    held = [r for r in R if r["split"] != "train"]
    W = ipcw(train)
    H = commit_hazard(R)
    lib = []
    for r in train:
        if r["commit"] is None:
            continue
        L_ = library_round(r, NP)
        if L_ is None:
            continue
        L_["w"] = round(W[id(r)], 3)
        L_["lanes"] = describe(r, NP)["lanes"]
        L_["commit_H"] = round(accumulated_hazard(r, H), 4)
        lib.append(L_)
    desc = [describe(r, NP) for r in R]
    types, by = plan_types([d for d in desc if d["split"] == "train"])
    types_ho, _ = plan_types([d for d in desc if d["split"] != "train"])
    # does the plan depend on the score or the half (train, committed rounds)? site x score / half
    trd = [d for d in desc if d["split"] == "train" and d["committed"]]
    dep = {}
    for nm, f, levels in (("score", lambda d: d["score"], (-1, 0, 1)), ("half", lambda d: d["half"], (0, 1)), ("cls", lambda d: d["cls"], ("full", "other"))):
        tab = [[sum(1 for d in trd if f(d) == lv and d["site"] == s) for s in SITES] for lv in levels]
        dep[nm] = dict(site=chi2_independence(tab))
        keys = sorted({f"{d['site']} {d['lanes']}" for d in trd})
        tab = [[sum(1 for d in trd if f(d) == lv and f"{d['site']} {d['lanes']}" == k) for k in keys] for lv in levels]
        dep[nm]["plan_type"] = chi2_independence(tab)
        from scipy.stats import mannwhitneyu, kruskal
        grp = [[d["commit_t"] for d in trd if f(d) == lv] for lv in levels]
        grp = [g for g in grp if len(g) >= 5]
        dep[nm]["commit_t_kruskal_p"] = round(float(kruskal(*grp).pvalue), 4) if len(grp) >= 2 else None
    # held out: do val + test rounds have the train plan groups and site split? (chi-square, train vs val + test)
    hod = [d for d in desc if d["split"] != "train" and d["committed"]]
    heldout = {}
    for cls in ("full", "other"):
        keys = sorted({f"{d['site']} {d['lanes']}" for d in trd + hod if d["cls"] == cls})
        tab = [[sum(1 for d in dd if d["cls"] == cls and f"{d['site']} {d['lanes']}" == k) for k in keys] for dd in (trd, hod)]
        heldout[cls] = dict(plan_type=chi2_independence(tab),
                            site=chi2_independence([[sum(1 for d in dd if d["cls"] == cls and d["site"] == s_) for s_ in SITES] for dd in (trd, hod)]))
    # library: the IPCW-weighted commit times per class against the KM of train, val and test
    commit = {}
    for cls in ("full", "other"):
        lw = [(L_["commit_t"], L_["w"]) for L_ in lib if L_["cls"] == cls]
        commit[cls] = dict(train=commit_block(train, cls), val_test=commit_block(held, cls),
                           library_weighted=weighted_quantiles([a for a, _ in lw], [b for _, b in lw]),
                           library_unweighted=quantiles([a for a, _ in lw]), n_library=len(lw),
                           library_site_A_weighted=r3(sum(b for (a, b), L_ in zip(lw, [L_ for L_ in lib if L_["cls"] == cls]) if L_["site"] == "A") / sum(b for _, b in lw)))
    # plant time by plan group (train and val/test, all classes)
    plant = {}
    for sp, rr in (("train", train), ("val_test", held)):
        g = defaultdict(list)
        for r, d in zip(rr, [describe(r, NP) for r in rr]):
            if r["plant_t"] is not None and d["committed"]:
                g[f"{d['site']} {d['lanes']}"].append(r["plant_t"])
                g["all"].append(r["plant_t"])
                g[f"cls_{r['cls']}"].append(r["plant_t"])
                g["plant_minus_commit"].append(r["plant_t"] - d["commit_t"])
        plant[sp] = {k: quantiles(v) | {"n": len(v)} for k, v in g.items()}
        for cls in ("full", "other"):
            ps = [r for r in rr if r["cls"] == cls and r["plant_site"]]
            plant[sp][f"cls_{cls}"]["site_A"] = r3(np.mean([r["plant_site"] == "A" for r in ps])) if ps else None
    out = dict(
        version=1, source="cs2bot/stats/build_tplans.py (40 annotated matches; library and fits from the 30 train matches)",
        definitions=dict(
            places="nav places of the simulator (nav.json; cs2bot/stats/navplaces.py = nav.js placeAt)",
            on_site="nav place BombsiteX inside the map.json bombsite outline",
            commit="target site = the plant site, else the site of the first T entry; commit time = the first T entry onto it",
            commit_H="the pro team's accumulated commit hazard at its commit (commit_hazard, without the class term)",
            cls=t_class.__doc__.strip(),
            hold=f"holding an area (every position within +-{HOLD_WIN_S:g} s within {HOLD_LOCAL_U:g} u of the current one, "
                 f"build_movement.hold_local) for >= {HOLD_MIN_S:g} s; consecutive holds within {HOLD_LOCAL_U:g} u merged; spot = the "
                 "sample closest to the median position, yaw = circular mean of the view",
            via=f"each place passed through between holds (where he entered it); vias shorter than {VIA_MIN_S:g} s dropped",
            steps="[kind (0 via, 1 hold), place index, t_in, t_out, x, y, z, yaw] in s since freeze end, until the player's death, "
                  "the plant or the round end (cut at a later entry onto the other site, the switch hazard's event)",
            weight="w = 1 / G(commit time), G = Kaplan-Meier of not being censored (rounds without a commit are censored when the "
                   "last T died or the round ended): sampling the library by w gives the KM commit-time distribution",
            lanes="descriptive labels of the place a T came from onto the site (reports only)"),
        places=NP.names,
        library=lib,
        commit=commit,
        plant_t=plant,
        commit_hazard={k: v for k, v in H.items() if not k.startswith("_")},
        switch=switch_block(R),
        plan_types=dict(train=types, val_test=types_ho, by_situation=by, dependence_train=dep, train_vs_val_test=heldout),
        dwell=dwell_block(R, NP),
        dwell_full=dwell_block(R, NP, "full"),
        holding_share_pre_plant=holding_share(R),
        holding_share_pre_plant_full=holding_share(R, "full"),
        rounds_by_split=dict(Counter(r["split"] for r in R)),
        license="CC BY-NC 4.0", attribution=ATTRIBUTION,
    )
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--out", default=str(OUT_DIR / "tplans.json"))
    args = ap.parse_args(argv)
    t0 = time.time()
    out = build(use_cache=not args.no_cache)
    s = json.dumps(out, separators=(",", ":"))
    Path_ = __import__("pathlib").Path
    Path_(args.out).write_text(s + "\n")
    print(f"wrote {args.out} ({len(s) / 1e6:.2f} MB, {len(out['library'])} library rounds) in {time.time() - t0:.0f} s")
    for cls, c in out["commit"].items():
        print(cls, json.dumps(c))
    print("switch", json.dumps(out["switch"]))
    print("commit hazard", json.dumps(out["commit_hazard"]))
    print("dependence", json.dumps(out["plan_types"]["dependence_train"]))
    print("dwell", json.dumps(out["dwell"]))
    print("holding share", out["holding_share_pre_plant"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
