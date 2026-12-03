"""Build web/data/stats/utility.json: how pros use grenades on Dust2 (the simulator's grenade rules and rule brain read it).

    python -m cs2bot.stats.build_utility [--limit N] [--no-cache]

Matches: the 40 annotated 1k-release matches (train/val/test, never the 'extra' ones), valid rounds only
(common.valid_rounds). Raw per-match samples are cached in $CS2_PROCESSED/ (default $CS2BOT_DATA/processed/)stats/utility/<match>.json.
Schema and method: docs/SIM.md "Pro utility (utility.json)". Every number below comes from these events:

- detonations: smokegrenade_detonate, flashbang_detonate, hegrenade_detonate, inferno_startburn (molotov and
  incendiary; inferno_expire / smokegrenade_expired give the durations); the thrower side is the side of player_id;
- release: the last tick (within 8 s before the detonation) on which the thrower held that grenade type
  (active_weapon_id 43 flash, 44 HE, 45 smoke, 46/48 molotov/incendiary); flight = detonation - release;
- player_blind (victim, thrower, blind_duration) joined with the victim's eye position and view (states) and the
  flash position (flashbang_detonate with the same entity_id);
- player_hurt with weapon_id 44 (HE) joined with the HE detonation of the same attacker (|dt| <= 2 ticks);
- burn damage: player_hurt with no weapon_id and a known attacker (the dataset leaves the inferno weapon empty;
  the hurts come every 0.2 s, have no armor damage and sit next to an active inferno of that attacker);
- loadouts: grenades in inventory_ids 1 s after freeze end; full buy = both teams have >= 4 players with armor
  and a rifle or sniper (the definition of tools/sim_pro_reference.py).
"""
from __future__ import annotations

import argparse
import json
import time
from collections import Counter, defaultdict

import numpy as np
import pandas as pd
import polars as pl

from cs2bot.attribution import ATTRIBUTION
from . import common as C
from cs2bot.data import load as L

SIDES = ["T", "CT"]
DET = {"smokegrenade_detonate": "smoke", "flashbang_detonate": "flash", "hegrenade_detonate": "he", "inferno_startburn": "molotov"}
HELD = {"smoke": (45,), "flash": (43,), "he": (44,), "molotov": (46, 48)}
NADE_IDS = {43: "flash", 44: "he", 45: "smoke", 46: "molotov", 47: "decoy", 48: "molotov"}
PHASES = [("0_20", 0, 20), ("20_45", 20, 45), ("45_75", 45, 75), ("75_plus", 75, 1e9)]
EYE, EYE_DUCK = 64.0, 46.0
VERSION = 2   # cache version


def phase_of(t, post):
    if post:
        return "post"
    for name, lo, hi in PHASES:
        if lo <= t < hi:
            return name
    return "75_plus"


# ---------------------------------------------------------------- nav places (callouts)
class Places:
    """Point -> nav-area place name (web/assets/de_dust2/nav.json), the callouts of map.json."""

    def __init__(self):
        nav = json.loads((C.ASSETS / "de_dust2" / "nav.json").read_text())
        self.polys, self.cz, self.place, bb = [], [], [], []
        for a in nav["areas"]:
            p = np.asarray(a["poly"], dtype=float)
            self.polys.append(p[:, :2]); self.cz.append(float(np.mean(p[:, 2]))); self.place.append(a["place"] or "")
            bb.append([p[:, 0].min(), p[:, 0].max(), p[:, 1].min(), p[:, 1].max()])
        self.bb = np.asarray(bb)
        self.cz = np.asarray(self.cz)
        self.cxy = np.asarray([[(b[0] + b[1]) / 2, (b[2] + b[3]) / 2] for b in bb])

    @staticmethod
    def _inside(poly, x, y):
        inside = False
        n = len(poly)
        for i in range(n):
            xi, yi = poly[i]; xj, yj = poly[i - 1]
            if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
                inside = not inside
        return inside

    def of(self, x, y, z, airborne=False):
        m = (self.bb[:, 0] <= x) & (self.bb[:, 1] >= x) & (self.bb[:, 2] <= y) & (self.bb[:, 3] >= y)
        best, bd = None, 1e18
        for i in np.flatnonzero(m):
            if not self._inside(self.polys[i], x, y):
                continue
            dz = z - self.cz[i]
            # an airborne flash is above the floor it lights up: prefer the highest floor below it
            d = (abs(dz) if dz >= -40 else 1e6 + abs(dz)) if airborne else abs(dz)
            if self.place[i] and d < bd:
                bd, best = d, self.place[i]
        if best is None:
            d = np.hypot(self.cxy[:, 0] - x, self.cxy[:, 1] - y) + np.where(np.array(self.place) == "", 1e9, 0)
            best = self.place[int(np.argmin(d))]
        return best


# ---------------------------------------------------------------- per-match extraction
def full_buy_rounds(mid, rounds, prim):
    st = L.load_ticks(mid, columns=["tick", "player_id", "round_idx", "inventory_ids", "armor_value"])
    fbc = C.full_buy_flags(mid, rounds)
    out, loadouts = {}, []
    for r in rounds.itertuples():
        t = st.filter((pl.col("round_idx") == r.round_idx) & (pl.col("tick") == r.start_tick + 64)).to_dicts()
        full = Counter()
        rows = []
        for q in t:
            team = r.teams.get(q["player_id"])
            if team is None or q["player_id"] >= 10:
                continue
            inv = [int(i) for i in (q["inventory_ids"] or [])]
            if (q["armor_value"] or 0) > 0 and any(i in prim for i in inv):
                full[team] += 1
            g = Counter(NADE_IDS[i] for i in inv if i in NADE_IDS)
            rows.append({"round_idx": int(r.round_idx), "side": team, "flash": g["flash"], "he": g["he"], "smoke": g["smoke"],
                         "molotov": g["molotov"], "decoy": g["decoy"]})
        fb = fbc[int(r.round_idx)]   # the one full-buy definition of every builder (the count above is the same rule)
        out[int(r.round_idx)] = fb
        for q in rows:
            q["full_buy"] = fb
        loadouts += rows
    return out, loadouts


def extract(mid, split, prim):
    M = C.Match(mid, split, with_events=True,
                cols={"pos_x", "pos_y", "pos_z", "yaw", "pitch", "duck_amount", "active_weapon_id", "armor_value", "player_alive"})
    rd = M.rounds
    fb, loadouts = full_buy_rounds(mid, rd, prim)
    info = {int(r.round_idx): r for r in rd.itertuples()}
    out = {"match": mid, "split": split, "rounds": [], "throws": [], "blinds": [], "he": [], "burn": [], "loadouts": loadouts,
           # player_blind is logged in only 6 of the 40 matches: per-flash rates must use those matches only
           "has_blind_events": bool(len(M.ev("player_blind")))}
    for r in rd.itertuples():
        plant = None if pd.isna(r.plant_tick) else int(r.plant_tick)
        out["rounds"].append({"round_idx": int(r.round_idx), "full_buy": fb.get(int(r.round_idx), False), "start": int(r.start_tick),
                              "end": int(r.end_tick), "plant": plant, "winner": r.winner})
    ev = M.events
    aw = M.a["active_weapon_id"]

    def tsec(row):
        return (int(row.tick) - int(info[int(row.round_idx)].start_tick)) / 64.0

    def post(row):
        p = info[int(row.round_idx)].plant_tick
        return (not pd.isna(p)) and int(row.tick) >= int(p)

    expire = {}
    for en in ("inferno_expire", "smokegrenade_expired"):
        e = ev[ev.event == en]
        for row in e.itertuples():
            expire[(en, int(row.round_idx), (-1 if pd.isna(row.entity_id) else int(row.entity_id)))] = int(row.tick)
    flash_pos = {}
    for evn, kind in DET.items():
        e = M.ev(evn)
        for row in e.itertuples():
            if pd.isna(row.player_id):
                continue
            pid, tk = int(row.player_id), int(row.tick)
            if pid >= 10 or tk >= M.T:
                continue
            side = M.team[tk, pid]
            if side < 0:
                continue
            # release: last tick holding this grenade type in the 8 s before the detonation
            lo = max(0, tk - 512)
            held = np.isin(aw[lo:tk, pid], HELD[kind])
            rel = lo + int(np.flatnonzero(held)[-1]) if held.any() else None
            q = {"kind": kind, "round_idx": int(row.round_idx), "side": SIDES[side], "t": round(tsec(row), 3), "post": bool(post(row)),
                 "x": round(float(row.event_x), 1), "y": round(float(row.event_y), 1), "z": round(float(row.event_z), 1), "tick": tk, "pid": pid,
                 "full_buy": fb.get(int(row.round_idx), False)}
            if rel is not None:
                q["flight"] = round((tk - rel) / 64.0, 3)
                q["rx"], q["ry"], q["rz"] = (round(float(M.a[c][rel, pid]), 1) for c in ("pos_x", "pos_y", "pos_z"))
            ent = (-1 if pd.isna(row.entity_id) else int(row.entity_id))
            if kind == "molotov":
                x = expire.get(("inferno_expire", int(row.round_idx), ent))
                if x is not None:
                    q["dur"] = round((x - tk) / 64.0, 3)
            if kind == "smoke":
                x = expire.get(("smokegrenade_expired", int(row.round_idx), ent))
                if x is not None:
                    q["dur"] = round((x - tk) / 64.0, 3)
            if kind == "flash":
                flash_pos[(int(row.round_idx), ent)] = (float(row.event_x), float(row.event_y), float(row.event_z), pid, SIDES[side])
            out["throws"].append(q)
    # flash blindness: victim eye and view at the blind tick, distance and view angle to the flash
    for row in M.ev("player_blind").itertuples():
        if pd.isna(row.player_id) or row.player_id >= 10:
            continue
        key = (int(row.round_idx), (-1 if pd.isna(row.entity_id) else int(row.entity_id)))
        fp = flash_pos.get(key)
        tk, v = int(row.tick), int(row.player_id)
        if fp is None or tk >= M.T or not M.a["player_alive"][tk, v]:
            continue
        fx, fy, fz, thrower, tside = fp
        ez = M.a["pos_z"][tk, v] + (EYE_DUCK if M.a["duck_amount"][tk, v] > 0.5 else EYE)
        dx, dy, dz = fx - M.a["pos_x"][tk, v], fy - M.a["pos_y"][tk, v], fz - ez
        d = float(np.sqrt(dx * dx + dy * dy + dz * dz))
        yaw, pit = np.deg2rad(M.a["yaw"][tk, v]), np.deg2rad(M.a["pitch"][tk, v])
        fwd = np.array([np.cos(pit) * np.cos(yaw), np.cos(pit) * np.sin(yaw), -np.sin(pit)])
        dot = float(fwd @ np.array([dx, dy, dz]) / max(d, 1e-6))
        vside = M.team[tk, v]
        out["blinds"].append({"round_idx": int(row.round_idx), "t": round(tsec(row), 3), "dur": round(float(row.blind_duration), 3),
                              "dist": round(d, 1), "dot": round(dot, 3), "self": v == thrower,
                              "team": bool(vside >= 0 and SIDES[vside] == tside), "tside": tside, "victim_side": SIDES[vside] if vside >= 0 else None})
    hu = M.ev("player_hurt")
    he_det = defaultdict(list)
    for q in out["throws"]:
        if q["kind"] == "he":
            he_det[q["pid"]].append(q)
    for row in hu[hu.weapon_id == 44].itertuples():
        if pd.isna(row.attacker_id) or pd.isna(row.player_id) or row.player_id >= 10:
            continue
        a, v, tk = int(row.attacker_id), int(row.player_id), int(row.tick)
        cands = [q for q in he_det.get(a, []) if abs(q["tick"] - tk) <= 2]
        if not cands or tk >= M.T:
            continue
        q = cands[0]
        px, py, pz = (float(M.a[c][tk - 1, v]) for c in ("pos_x", "pos_y", "pos_z"))
        arm = float(M.a["armor_value"][tk - 1, v])
        out["he"].append({"round_idx": int(row.round_idx), "t": round(tsec(row), 3), "dmg": int(row.dmg_health), "dmg_armor": int(row.dmg_armor),
                          "armor_before": arm, "dist_feet": round(float(np.sqrt((px - q["x"]) ** 2 + (py - q["y"]) ** 2 + (pz - q["z"]) ** 2)), 1),
                          "dist_center": round(float(np.sqrt((px - q["x"]) ** 2 + (py - q["y"]) ** 2 + (pz + 36 - q["z"]) ** 2)), 1),
                          "team": bool(M.team[tk, v] == M.team[tk, a]), "self": a == v, "side": SIDES[M.team[tk, a]], "post": bool(post(row))})
    # burn damage (no weapon id, known attacker) next to an active inferno of that attacker
    infer = [q for q in out["throws"] if q["kind"] == "molotov"]
    for row in hu[hu.weapon_id.isna() & hu.attacker_id.notna()].itertuples():
        if pd.isna(row.player_id) or row.player_id >= 10:
            continue
        a, v, tk = int(row.attacker_id), int(row.player_id), int(row.tick)
        act = [q for q in infer if q["pid"] == a and q["round_idx"] == int(row.round_idx) and q["tick"] <= tk <= q["tick"] + 64 * (q.get("dur", 7.2) + 0.3)]
        if not act or tk >= M.T:
            continue
        px, py = float(M.a["pos_x"][tk - 1, v]), float(M.a["pos_y"][tk - 1, v])
        q = min(act, key=lambda o: (o["x"] - px) ** 2 + (o["y"] - py) ** 2)
        out["burn"].append({"round_idx": int(row.round_idx), "tick": tk, "t": round(tsec(row), 3), "victim": v, "attacker": a, "dmg": int(row.dmg_health),
                            "dmg_armor": int(row.dmg_armor), "armor_before": float(M.a["armor_value"][tk - 1, v]),
                            "dist": round(float(np.hypot(px - q["x"], py - q["y"])), 1), "since_start": round((tk - q["tick"]) / 64.0, 3),
                            "team": bool(M.team[tk, v] == M.team[tk, a]), "side": SIDES[M.team[tk, a]], "post": bool(post(row))})
    return out


# ---------------------------------------------------------------- summary
def qd(x, nd=2):
    x = np.asarray(x, dtype=float)
    x = x[np.isfinite(x)]
    if not len(x):
        return {"n": 0}
    q = np.percentile(x, [10, 25, 50, 75, 90])
    return {"p10": round(q[0], nd), "p25": round(q[1], nd), "p50": round(q[2], nd), "p75": round(q[3], nd), "p90": round(q[4], nd),
            "mean": round(float(x.mean()), nd), "n": int(len(x))}


def cluster(points, radius):
    """Greedy density clustering: the point with most neighbours within `radius` seeds a cluster that takes them."""
    P = np.asarray(points, dtype=float)
    left = np.ones(len(P), dtype=bool)
    out = []
    if not len(P):
        return out
    D = np.hypot(P[:, None, 0] - P[None, :, 0], P[:, None, 1] - P[None, :, 1]) if len(P) <= 4000 else None
    while left.any():
        idx = np.flatnonzero(left)
        nb = (D[np.ix_(idx, idx)] < radius).sum(1)
        c = idx[int(np.argmax(nb))]
        mem = idx[D[c, idx] < radius]
        # re-centre once on the members' median and take the members of the re-centred disc
        cx, cy = np.median(P[mem, 0]), np.median(P[mem, 1])
        dd = np.hypot(P[idx, 0] - cx, P[idx, 1] - cy)
        mem = idx[dd < radius]
        if not len(mem):
            mem = np.array([c])
        out.append(mem)
        left[mem] = False
    return out


DOT_BANDS = [0.6, 0.3, 0.0]          # view-angle bands (cos): >= 0.6, 0.3-0.6, 0-0.3, < 0


def band_of(dot):
    for i, b in enumerate(DOT_BANDS):
        if dot >= b:
            return i
    return len(DOT_BANDS)


RATIO_BINS = [0, 0.1, 0.25, 0.5, 0.98, 1.02, 1.5, 1e9]


def wmedian(v, w):
    o = np.argsort(v)
    cw = np.cumsum(w[o])
    return float(v[o][np.searchsorted(cw, cw[-1] / 2)])


def fit_flash(bl):
    """Median (L1) fit of blind_duration ~ a * g[band(dot)] * max(0, 1 - dist / R), g[0] = 1, over a grid of R
    (per band the L1-optimal factor is the f-weighted median of dur / f)."""
    d = np.array([b["dist"] for b in bl]); c = np.array([b["dot"] for b in bl]); y = np.array([b["dur"] for b in bl])
    band = np.array([band_of(v) for v in c])
    best = None
    for R in np.arange(1500, 8001, 50):
        f = np.maximum(1e-6, 1 - d / R)
        coef, sae = [], 0.0
        for k in range(4):
            m = (band == k) & (d < R)
            ak = wmedian(y[m] / f[m], f[m])
            coef.append(ak)
            sae += float(np.abs(y[band == k] - ak * np.maximum(0, 1 - d[band == k] / R)).sum())
        if best is None or sae < best[0]:
            best = (sae, R, coef)
    sae, R, coef = best
    a = coef[0]
    pred = np.array([coef[k] for k in band]) * np.maximum(0, 1 - d / R)
    return {"model": "median fit: dur = a * band_factor[band(dot)] * max(0, 1 - dist / R); bands dot >= 0.6, 0.3-0.6, 0-0.3, < 0",
            "a": round(a, 3), "R": float(R), "band_factor": [round(v / a, 3) for v in coef], "band_lo": DOT_BANDS + [-1.0],
            "median_abs_err_s": round(float(np.median(np.abs(pred - y))), 3), "mean_abs_err_s": round(float(np.mean(np.abs(pred - y))), 3),
            "share_within_0_5s": round(float(np.mean(np.abs(pred - y) < 0.5)), 3), "n": int(len(y)),
            "ratio_to_model": {"bins": RATIO_BINS, "share": [round(float(v), 3) for v in np.histogram(y / np.maximum(pred, 1e-6), bins=RATIO_BINS)[0] / len(y)]}}


def fit_he(pairs):
    """raw HE damage ~ A * exp(-d^2 / (2 sigma^2)) (least squares over a grid of sigma, A closed form)."""
    d = np.array([p[0] for p in pairs], dtype=float); y = np.array([p[1] for p in pairs], dtype=float)
    best = None
    for sg in np.arange(60, 200.1, 0.5):
        f = np.exp(-d * d / (2 * sg * sg))
        A = float((f * y).sum() / (f * f).sum())
        sse = float(((y - A * f) ** 2).sum())
        if best is None or sse < best[0]:
            best = (sse, sg, A)
    sse, sg, A = best
    game = 99 * np.exp(-d * d / (2 * (350 / 3) ** 2))
    return {"model": "raw = A * exp(-d^2 / (2 sigma^2)), d = detonation to the victim's centre (feet + 36)", "A": round(A, 1), "sigma": round(float(sg), 1),
            "rmse": round(float(np.sqrt(sse / len(y))), 2), "rmse_game_file_99_sigma_350_over_3": round(float(np.sqrt(((y - game) ** 2).mean())), 2), "n": int(len(y))}


def summarize(data, places):
    rounds = [(d["match"], r) for d in data for r in d["rounds"]]
    n_all = len(rounds)
    fb_keys = {(m, r["round_idx"]) for m, r in rounds if r["full_buy"]}
    n_fb = len(fb_keys)
    throws = [dict(q, match=d["match"]) for d in data for q in d["throws"]]
    out = {"version": 1, "source": "cs2bot/stats/build_utility.py: the 40 annotated 1k matches (train/val/test), valid rounds",
           "rounds": {"all": n_all, "full_buy": n_fb}}
    # ---- usage per round, by side, kind, phase
    usage = {}
    for grp, keys in (("all", None), ("full_buy", fb_keys)):
        g = {}
        nr = n_all if keys is None else n_fb
        for s in SIDES:
            g[s] = {}
            for k in DET.values():
                sel = [q for q in throws if q["side"] == s and q["kind"] == k and (keys is None or (q["match"], q["round_idx"]) in keys)]
                ph = Counter(phase_of(q["t"], q["post"]) for q in sel)
                g[s][k] = {"per_round": round(len(sel) / max(1, nr), 3), "n": len(sel),
                           "per_round_by_phase": {p: round(ph[p] / max(1, nr), 3) for p in ("0_20", "20_45", "45_75", "75_plus", "post")},
                           "t": qd([q["t"] for q in sel if not q["post"]], 1)}
        usage[grp] = g
    out["usage"] = usage
    # ---- loadouts at freeze end + 1 s
    lo = [q for d in data for q in d["loadouts"]]
    lds = {}
    for grp in ("full_buy", "other"):
        g = {}
        for s in SIDES:
            sel = [q for q in lo if q["side"] == s and q["full_buy"] == (grp == "full_buy")]
            sets = Counter(tuple((k, q[k]) for k in ("smoke", "flash", "molotov", "he") if q[k]) for q in sel)
            g[s] = {"players": len(sel), "mean": {k: round(float(np.mean([q[k] for q in sel])), 3) if sel else 0 for k in ("smoke", "flash", "molotov", "he", "decoy")},
                    "sets": [{"set": dict(k), "share": round(v / max(1, len(sel)), 3)} for k, v in sets.most_common(12)]}
        lds[grp] = g
    out["loadouts"] = lds
    # ---- flight times and throw distances
    out["flight_s"] = {k: qd([q["flight"] for q in throws if q["kind"] == k and "flight" in q]) for k in DET.values()}
    out["throw_dist"] = {k: qd([np.hypot(q["x"] - q["rx"], q["y"] - q["ry"]) for q in throws if q["kind"] == k and "rx" in q], 0) for k in DET.values()}
    out["detonation_height"] = {"flash_above_release": qd([q["z"] - q["rz"] - 64 for q in throws if q["kind"] == "flash" and "rz" in q], 0)}
    # ---- durations (smoke, molotov) and extinguishing: for every smoke that detonates while a fire of the same round
    # burns, did the fire end within 0.6 s (and before its normal lifetime)? By smoke-to-fire distance.
    smokes = [q for q in throws if q["kind"] == "smoke"]
    mol = {s: [q for q in throws if q["kind"] == "molotov" and q["side"] == s] for s in SIDES}
    life = {s: float(np.median([q["dur"] for q in mol[s] if "dur" in q])) for s in SIDES}
    by_round = defaultdict(list)
    for z in smokes:
        by_round[(z["match"], z["round_idx"])].append(z)
    ext_bins = [0, 50, 100, 150, 200, 250, 300, 400]
    pairs, delays = [], []
    for s in SIDES:
        for q in mol[s]:
            if "dur" not in q:
                continue
            end = q["tick"] + q["dur"] * 64
            for z in by_round[(q["match"], q["round_idx"])]:
                if not (q["tick"] - 8 <= z["tick"] <= end):
                    continue
                d = float(np.hypot(z["x"] - q["x"], z["y"] - q["y"]))
                ended = (end - z["tick"]) <= 40 and q["dur"] < life[s] - 0.3
                pairs.append((d, ended))
                if ended and d < 250:
                    delays.append((end - z["tick"]) / 64)
    ext_tab = []
    for lo_, hi in zip(ext_bins[:-1], ext_bins[1:]):
        sel = [e for d, e in pairs if lo_ <= d < hi]
        ext_tab.append({"dist": [lo_, hi], "n": len(sel), "share_extinguished": round(float(np.mean(sel)), 3) if sel else None})
    out["molotov"] = {
        "duration_s": {s: qd([q["dur"] for q in mol[s] if "dur" in q]) for s in SIDES},
        "share_ended_early": {s: round(float(np.mean([q["dur"] < life[s] - 0.3 for q in mol[s] if "dur" in q])), 3) for s in SIDES},
        "extinguish_by_smoke_dist": ext_tab, "extinguish_delay_s": qd(delays),
    }
    out["smoke"] = {"duration_s": qd([q["dur"] for q in smokes if "dur" in q])}
    # ---- burn damage: ramp per 0.2 s hit, armor, damage per round
    burn = [dict(b, match=d["match"]) for d in data for b in d["burn"]]
    seqs = defaultdict(list)
    for b in sorted(burn, key=lambda o: (o["match"], o["victim"], o["tick"])):
        seqs[(b["match"], b["victim"])].append(b)
    first, steady, gaps, ramp_pairs = [], [], [], Counter()
    for v in seqs.values():
        prev = None
        for b in v:
            gap = None if prev is None else b["tick"] - prev["tick"]
            if gap is not None:
                gaps.append(gap)
            if gap is None or gap > 128:
                first.append(b["dmg"])
            elif gap <= 16:
                ramp_pairs[(prev["dmg"], b["dmg"])] += 1
                if prev["dmg"] >= 8:
                    steady.append(b["dmg"])
            prev = b
    enemy_burn = {s: round(sum(b["dmg"] for b in burn if b["side"] == s and not b["team"]) / max(1, n_all), 2) for s in SIDES}
    enemy_burn_fb = {s: round(sum(b["dmg"] for b in burn if b["side"] == s and not b["team"] and (b["match"], b["round_idx"]) in fb_keys) / max(1, n_fb), 2) for s in SIDES}
    out["molotov"].update({
        "hurt_interval_ticks": qd(gaps and [g for g in gaps if g <= 16], 1),
        "first_hit_after_2s_clear": dict(sorted(Counter(first).items())),
        "next_hit_given_prev": {f"{a}->{b}": n for (a, b), n in sorted(ramp_pairs.items()) if n >= 20},
        "steady_hit": qd(steady, 1), "armor_damage_share": round(float(np.mean([b["dmg_armor"] > 0 for b in burn if b["armor_before"] > 0])), 3),
        "hurts": len(burn), "enemy_damage_per_round": {"all": enemy_burn, "full_buy": enemy_burn_fb},
        "team_damage_share": round(sum(b["dmg"] for b in burn if b["team"]) / max(1, sum(b["dmg"] for b in burn)), 3),
        "dist_of_hurt_from_origin": qd([b["dist"] for b in burn], 0),
        "dist_of_hurt_by_side": {s: qd([b["dist"] for b in burn if b["side"] == s], 0) for s in SIDES},
    })
    # ---- HE: damage vs distance, armor split
    he = [dict(h, match=d["match"]) for d in data for h in d["he"]]
    arm = [h for h in he if h["armor_before"] > 0 and h["dmg"] + h["dmg_armor"] > 0]
    bins = [0, 50, 100, 150, 200, 250, 300, 350, 400]
    tab = []
    for lo_, hi in zip(bins[:-1], bins[1:]):
        sel = [h for h in he if lo_ <= h["dist_center"] < hi]
        raw = [h["dmg"] + h["dmg_armor"] if h["armor_before"] > 0 else h["dmg"] for h in sel]
        tab.append({"dist": [lo_, hi], "n": len(sel), "raw_dmg": qd(raw, 1)})
    out["he"] = {
        "hurts": len(he), "damage_vs_center_dist": tab,
        "armor_share_of_raw": qd([h["dmg_armor"] / (h["dmg"] + h["dmg_armor"]) for h in arm if h["dmg"] + h["dmg_armor"] >= 10], 3),
        "max_health_damage_armored": int(max([h["dmg"] for h in arm], default=0)),
        "max_health_damage_unarmored": int(max([h["dmg"] for h in he if h["armor_before"] <= 0], default=0)),
        "enemy_damage_per_round": {"all": {s: round(sum(h["dmg"] for h in he if h["side"] == s and not h["team"]) / max(1, n_all), 2) for s in SIDES},
                                   "full_buy": {s: round(sum(h["dmg"] for h in he if h["side"] == s and not h["team"] and (h["match"], h["round_idx"]) in fb_keys) / max(1, n_fb), 2) for s in SIDES}},
        "enemies_hurt_per_he": {s: round(sum(1 for h in he if h["side"] == s and not h["team"]) / max(1, sum(1 for q in throws if q["kind"] == "he" and q["side"] == s)), 3) for s in SIDES},
        "fit": fit_he([(h["dist_center"], h["dmg"] + h["dmg_armor"] if h["armor_before"] > 0 else h["dmg"]) for h in he]),
    }
    # ---- flashes: blind duration vs view angle and distance
    # player_blind exists in only some matches (6 of the 40): every per-flash rate divides blinds by the flashes of
    # those same matches. Older caches have no has_blind_events flag; a non-empty blind list marks the same matches.
    bm = sorted(d["match"] for d in data if d.get("has_blind_events", bool(d["blinds"])))
    bl = [dict(b, match=d["match"]) for d in data for b in d["blinds"]]
    fl = [q for q in throws if q["kind"] == "flash" and q["match"] in bm]
    nfl = {s: sum(1 for q in fl if q["side"] == s) for s in SIDES}

    def per_flash(grp):
        sel_b = bl if grp == "all" else [b for b in bl if (b["match"], b["round_idx"]) in fb_keys]
        n = {s: sum(1 for q in fl if q["side"] == s and (grp == "all" or (q["match"], q["round_idx"]) in fb_keys)) for s in SIDES}
        return {"flashes": n,
                "enemies_blinded_per_flash": {s: round(sum(1 for b in sel_b if b["tside"] == s and not b["team"]) / max(1, n[s]), 3) for s in SIDES},
                "teammates_blinded_per_flash": {s: round(sum(1 for b in sel_b if b["tside"] == s and b["team"] and not b["self"]) / max(1, n[s]), 3) for s in SIDES},
                "enemy_blind_over_1s_per_flash": {s: round(sum(1 for b in sel_b if b["tside"] == s and not b["team"] and b["dur"] > 1) / max(1, n[s]), 3) for s in SIDES},
                # blind durations of the group (the scorecard's reference group)
                "enemy_blind_s": {s: qd([b["dur"] for b in sel_b if b["tside"] == s and not b["team"]]) for s in SIDES},
                "team_blind_s": qd([b["dur"] for b in sel_b if b["team"] and not b["self"]])}
    dot_bins = [-1.0, -0.5, 0.0, 0.3, 0.6, 0.8, 1.01]
    dist_bins = [0, 300, 600, 900, 1200, 1600, 2500]
    grid = []
    for a, b in zip(dot_bins[:-1], dot_bins[1:]):
        row = []
        for c, e in zip(dist_bins[:-1], dist_bins[1:]):
            sel = [x["dur"] for x in bl if a <= x["dot"] < b and c <= x["dist"] < e]
            row.append({"n": len(sel), "p50": round(float(np.median(sel)), 2) if len(sel) >= 10 else None,
                        "p90": round(float(np.percentile(sel, 90)), 2) if len(sel) >= 10 else None})
        grid.append(row)
    out["flash"] = {
        "blinds": len(bl), "flashes": nfl, "blind_matches": bm,
        "enemies_blinded_per_flash": {s: round(sum(1 for b in bl if b["tside"] == s and not b["team"]) / max(1, nfl[s]), 3) for s in SIDES},
        "teammates_blinded_per_flash": {s: round(sum(1 for b in bl if b["tside"] == s and b["team"] and not b["self"]) / max(1, nfl[s]), 3) for s in SIDES},
        "per_flash": {"all": per_flash("all"), "full_buy": per_flash("full_buy")},
        "enemy_blind_s": {s: qd([b["dur"] for b in bl if b["tside"] == s and not b["team"]]) for s in SIDES},
        "enemy_blind_over_1s_per_flash": {s: round(sum(1 for b in bl if b["tside"] == s and not b["team"] and b["dur"] > 1) / max(1, nfl[s]), 3) for s in SIDES},
        "team_blind_s": qd([b["dur"] for b in bl if b["team"] and not b["self"]]),
        "max_blind_s": round(max(b["dur"] for b in bl), 2),
        "grid": {"dot_bins": dot_bins, "dist_bins": dist_bins, "cells": grid},
        "fit": fit_flash(bl),
    }
    # ---- lineups: clusters of detonation points per kind and side, named by the nav place
    radius = {"smoke": 160, "flash": 260, "he": 220, "molotov": 180}
    lineups = []
    for k in DET.values():
        for s in SIDES:
            sel = [q for q in throws if q["kind"] == k and q["side"] == s]
            if not sel:
                continue
            nr = n_all
            for mem in cluster([[q["x"], q["y"]] for q in sel], radius[k]):
                if len(mem) < 8:
                    continue
                qs = [sel[i] for i in mem]
                x, y, z = (float(np.median([q[c] for q in qs])) for c in ("x", "y", "z"))
                ph = Counter(phase_of(q["t"], q["post"]) for q in qs)
                rel = [q for q in qs if "rx" in q]
                lineups.append({
                    "kind": k, "side": s, "place": places.of(x, y, z, airborne=(k == "flash")), "x": round(x), "y": round(y), "z": round(z),
                    "n": len(qs), "per_round": round(len(qs) / nr, 4),
                    "per_round_full_buy": round(sum(1 for q in qs if q["full_buy"]) / max(1, n_fb), 4), "spread": round(float(np.median([np.hypot(q["x"] - x, q["y"] - y) for q in qs])), 0),
                    "phase": {p: round(ph[p] / len(qs), 3) for p in ("0_20", "20_45", "45_75", "75_plus", "post")},
                    "t": qd([q["t"] for q in qs if not q["post"]], 1),
                    "from": {"x": round(float(np.median([q["rx"] for q in rel]))), "y": round(float(np.median([q["ry"] for q in rel]))),
                             "z": round(float(np.median([q["rz"] for q in rel]))), "place": places.of(np.median([q["rx"] for q in rel]), np.median([q["ry"] for q in rel]), np.median([q["rz"] for q in rel])),
                             "dist": round(float(np.median([np.hypot(q["x"] - q["rx"], q["y"] - q["ry"]) for q in rel])))} if rel else None,
                })
    lineups.sort(key=lambda o: (o["kind"], o["side"], -o["n"]))
    # names: kind side place (#k when a place has several)
    seen = Counter()
    for l in lineups:
        seen[(l["kind"], l["side"], l["place"])] += 1
        l["id"] = f"{l['side']}_{l['kind']}_{l['place'] or 'unknown'}_{seen[(l['kind'], l['side'], l['place'])]}"
    out["lineups"] = lineups
    out["lineup_coverage"] = {k: {s: round(sum(l["n"] for l in lineups if l["kind"] == k and l["side"] == s) / max(1, sum(1 for q in throws if q["kind"] == k and q["side"] == s)), 3) for s in SIDES} for k in DET.values()}
    out["notes"] = {
        "usage": "detonations per round (all valid rounds or full-buy rounds) by thrower side; phase = s since freeze end before the plant, 'post' after the bomb_planted tick",
        "loadouts": "grenades in inventory_ids 1 s after freeze end (two flashes appear twice in the list); full buy as in tools/sim_pro_reference.py",
        "flight_s": "detonation tick minus the last tick the thrower held that grenade type (within 8 s); includes the throw animation after the last held tick only partly",
        "flash": "player_blind is logged in only the matches listed in flash.blind_matches; every per-flash rate (enemies/teammates blinded per flash) divides by the flashes of those matches only (per_flash.all / per_flash.full_buy). player_blind joined with the flashbang_detonate of the same entity; dist = victim eye to the flash, dot = cos of the angle between the victim's view and the flash direction; dur = blind_duration (s)",
        "he": "player_hurt weapon 44 joined with the HE detonation of the attacker within 2 ticks; raw = health + armor damage when armored (CS2 splits HE damage 60/40)",
        "molotov": "burn hurts = player_hurt without weapon id with a known attacker, during an inferno of that attacker; T throw molotovs (7 s), CT incendiaries (5.5 s)",
        "lineups": "greedy density clusters of detonation points (radius smoke 160, flash 260, HE 220, molotov 180 u), >= 8 detonations; place = nav area under the point; 'from' = median release position",
    }
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--out", default=str(C.OUT_DIR / "utility.json"))
    args = ap.parse_args()
    weapons = json.loads((C.ASSETS / "weapons.json").read_text())
    prim = {int(k) for k, v in weapons.items() if v["category"] in ("rifle", "sniper")}
    cache = C.PROC / "utility"
    cache.mkdir(parents=True, exist_ok=True)
    ms = C.matches(False, args.limit)
    data = []
    t0 = time.time()
    for k, row in ms.iterrows():
        cf = cache / f"{row.match_id}.json"
        d = None
        if cf.exists() and not args.no_cache:
            d = json.loads(cf.read_text())
            # another extraction version or another round population (loader change): rebuild
            if d.get("_v") != VERSION or [r["round_idx"] for r in d["rounds"]] != [int(r) for r in C.valid_rounds(row.match_id).round_idx]:
                d = None
        if d is None:
            d = extract(row.match_id, row.split, prim)
            d["_v"] = VERSION
            cf.write_text(json.dumps(d))
        data.append(d)
        print(f"[{k + 1}/{len(ms)}] {row.match_id} {row.split} rounds={len(d['rounds'])} throws={len(d['throws'])} {time.time() - t0:.0f}s", flush=True)
    out = summarize(data, Places())
    out["meta"] = {"matches": len(ms), "rounds_by_split": dict(Counter(d["split"] for d in data for _ in d["rounds"]))}
    out.update(ATTRIBUTION)
    with open(args.out, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    import os
    print("wrote", args.out, os.path.getsize(args.out), "bytes", f"{time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
