"""Build web/data/stats/heatmaps.json from the annotated pro matches.

    python -m cs2bot.stats.build_heatmaps [--extra] [--limit N] [--sigma 1.0]

Per match, raw cell counts are cached in $CS2_PROCESSED/ (default $CS2BOT_DATA/processed/)stats/heat/<match>.npz and
summed, smoothed (Gaussian, sigma in cells) and normalised by the per-map maximum.
"""
from __future__ import annotations

import argparse
import json
import time

import numpy as np
from scipy.ndimage import gaussian_filter

from cs2bot.attribution import ATTRIBUTION
from . import common as C
from .common import NX, NY, CELL

SIDES = ["T", "CT"]
PHASES = [("0_20", 0, 20, "0-20 s"), ("20_45", 20, 45, "20-45 s"), ("45_75", 45, 75, "45-75 s"),
          ("75_plus", 75, 1e9, "75 s+ (pre-plant)"), ("post", None, None, "post-plant")]
SAMPLE_EVERY = 8
HOLD_SPEED = 20.0
HOLD_TICKS = C.TPS  # >= 1 s
UTIL = {"smokegrenade_detonate": "smoke", "inferno_startburn": "molotov",
        "flashbang_detonate": "flash", "hegrenade_detonate": "he"}


def cell_index(x, y):
    """World coords -> flat cell index in the 64x64 radar grid; returns (idx, in_radar mask)."""
    px, py = C.to_px(x, y)
    ok = np.isfinite(px) & np.isfinite(py) & (px >= 0) & (px < NX * CELL) & (py >= 0) & (py < NY * CELL)
    j = np.clip((np.nan_to_num(px) // CELL).astype(int), 0, NX - 1)
    i = np.clip((np.nan_to_num(py) // CELL).astype(int), 0, NY - 1)
    return i * NX + j, ok


class Acc:
    def __init__(self):
        self.cnt, self.cos, self.sin, self.off = {}, {}, {}, {}

    def add(self, key, x, y, yaw=None):
        idx, ok = cell_index(x, y)
        self.off[key] = self.off.get(key, 0) + int((~ok).sum())
        idx = idx[ok]
        self.cnt[key] = self.cnt.get(key, 0) + np.bincount(idx, minlength=NX * NY).astype(np.float64)
        if yaw is not None:
            r = np.deg2rad(np.asarray(yaw, dtype=float)[ok])
            self.cos[key] = self.cos.get(key, 0) + np.bincount(idx, weights=np.cos(r), minlength=NX * NY)
            self.sin[key] = self.sin.get(key, 0) + np.bincount(idx, weights=np.sin(r), minlength=NX * NY)


def phase_masks(t, post):
    """Phase name -> boolean mask for sample times t (s since freeze end) and post-plant flags."""
    out = {}
    for name, lo, hi, _ in PHASES:
        out[name] = post if name == "post" else (~post) & (t >= lo) & (t < hi)
    return out


CHECK_T = (0.0, 0.5, 1.0, 2.0)


def spawn_check(M, stats):
    """Distance of alive players to the nearest known spawn spot at t = 0, 0.5, 1, 2 s after freeze end."""
    sp = {s: np.array(C.MAP["spawns"][s])[:, :2] for s in SIDES}
    for _, r in M.rounds.iterrows():
        for ts in CHECK_T:
            t = int(r.start_tick + ts * C.TPS)
            for si, s in enumerate(SIDES):
                m = M.a["player_alive"][t] & (M.team[t] == si)
                p = np.stack([M.a["pos_x"][t][m], M.a["pos_y"][t][m]], 1)
                d = np.linalg.norm(p[:, None, :] - sp[s][None], axis=2).min(1)
                st = stats[s].setdefault(ts, {"n": 0, "within150": 0, "sum": 0.0, "max": 0.0})
                st["n"] += len(d)
                st["within150"] += int((d <= 150).sum())
                st["sum"] += float(d.sum())
                st["max"] = max(st["max"], float(d.max()) if len(d) else 0.0)


def merge_check(tot, c):
    for s in SIDES:
        for ts, v in c[s].items():
            t = tot[s].setdefault(ts, {"n": 0, "within150": 0, "sum": 0.0, "max": 0.0})
            t["n"] += v["n"]; t["within150"] += v["within150"]; t["sum"] += v["sum"]; t["max"] = max(t["max"], v["max"])


GROUP_KEYS = [f"{s}_pos_{p[0]}" for s in SIDES for p in PHASES] + [f"{s}_{n}" for n in ("deaths", "kills") for s in SIDES]
CACHE_VERSION = 2   # v2: the full-buy group (common.full_buy_flags) of the position / death / kill maps


class GroupAcc:
    """Accumulates every sample into 'all' and, for the full-buy rounds, also into 'full_buy' (GROUP_KEYS only)."""

    def __init__(self):
        self.g = {"all": Acc(), "full_buy": Acc()}

    def add(self, key, x, y, yaw=None, fb=False):
        self.g["all"].add(key, x, y, yaw)
        if key in GROUP_KEYS:
            fx, fy = np.asarray(x)[np.asarray(fb, bool)], np.asarray(y)[np.asarray(fb, bool)]
            self.g["full_buy"].add(key, fx, fy)


def extract(M: C.Match) -> tuple[dict, dict]:
    acc = GroupAcc()
    fbr = C.full_buy_flags(M.match_id, M.rounds)
    chk = {s: {} for s in SIDES}
    spawn_check(M, chk)
    x_, y_, yaw_ = M.a["pos_x"], M.a["pos_y"], M.a["yaw"]
    alive_, vx, vy = M.a["player_alive"], M.a["vel_x"], M.a["vel_y"]
    spd = np.hypot(vx, vy)
    for _, r in M.rounds.iterrows():
        s0, e0 = int(r.start_tick), int(r.end_tick)
        plant = int(r.plant_tick) if r.plant_tick == r.plant_tick and r.plant_tick is not None else 10**9
        ticks = np.arange(s0, e0 + 1, SAMPLE_EVERY)
        t = (ticks - s0) / C.TPS
        pm = phase_masks(t, ticks >= plant)
        fb = fbr[int(r.round_idx)]
        for si, s in enumerate(SIDES):
            sel = alive_[ticks] & (M.team[ticks] == si)  # (k, 10)
            for name, m in pm.items():
                mm = sel & m[:, None]
                acc.add(f"{s}_pos_{name}", x_[ticks][mm], y_[ticks][mm], fb=np.full(int(mm.sum()), fb))
        # holds: alive and speed < 20 u/s for >= 1 s; sampled every 8 ticks while the hold lasts
        for p in range(10):
            si = M.team[s0, p]
            if si < 0:
                continue
            still = alive_[s0:e0 + 1, p] & (spd[s0:e0 + 1, p] < HOLD_SPEED)
            a, b = C.find_runs(still)
            for st, en in zip(a, b):
                if en - st < HOLD_TICKS:
                    continue
                tk = np.arange(s0 + st, s0 + en)
                tk = tk[((tk - s0) % SAMPLE_EVERY) == 0]
                if not len(tk):
                    continue
                for ph, m in (("pre", tk < plant), ("post", tk >= plant)):
                    if m.any():
                        acc.add(f"{SIDES[si]}_hold_{ph}", x_[tk[m], p], y_[tk[m], p], yaw_[tk[m], p])
    # events
    de = M.ev("player_death")
    vs = M.side_of(de.player_id.fillna(0).astype(int), de.tick)
    as_ = M.side_of(de.attacker_id.fillna(0).astype(int), de.tick)
    dfb = de.round_idx.map(lambda ri: fbr.get(int(ri), False)).to_numpy(bool)
    for si, s in enumerate(SIDES):
        m = (vs == si)
        acc.add(f"{s}_deaths", de.player_x[m].to_numpy(), de.player_y[m].to_numpy(), fb=dfb[m])
        m = (as_ == si) & (vs != si) & de.attacker_id.notna().to_numpy()
        acc.add(f"{s}_kills", de.attacker_x[m].to_numpy(), de.attacker_y[m].to_numpy(), fb=dfb[m])
    hu = M.ev("player_hurt")
    hu = hu[hu.attacker_id.notna()]
    hs = M.side_of(hu.player_id.astype(int), hu.tick)
    ha = M.side_of(hu.attacker_id.astype(int), hu.tick)
    hu = hu[(hs >= 0) & (ha >= 0) & (hs != ha)]
    first = hu.sort_values("tick").groupby("round_idx").head(1)
    fs = M.side_of(first.player_id.astype(int), first.tick)
    for si, s in enumerate(SIDES):
        # side-s player's position at the first damage event: victim if the victim is side s, else attacker
        px = np.where(fs == si, first.player_x, first.attacker_x)
        py = np.where(fs == si, first.player_y, first.attacker_y)
        acc.add(f"{s}_first_contact", px, py)
    for evn, name in UTIL.items():
        e = M.ev(evn)
        sd = M.side_of(e.player_id.fillna(0).astype(int), e.tick)
        for si, s in enumerate(SIDES):
            m = sd == si
            acc.add(f"{s}_util_{name}", e.event_x[m].to_numpy(), e.event_y[m].to_numpy())
    pl_ = M.events[M.events.event == "bomb_planted"]
    for site in ("A", "B"):
        e = pl_[pl_.site == f"Bombsite{site}"]
        acc.add(f"plant_{site}", e.player_x.to_numpy(), e.player_y.to_numpy())
    return acc.g, chk


LABELS = {"pos": "positions", "hold": "holds (still >= 1 s)", "deaths": "deaths", "kills": "kills (attacker positions)",
          "first_contact": "first contact (both players at the round's first damage)"}


def describe(key):
    if key.startswith("plant_"):
        return "Bomb plant spots", f"Bomb plant spots, site {key[-1]} (planter position)"
    side, rest = key.split("_", 1)
    if rest.startswith("pos_"):
        ph = {p[0]: p[3] for p in PHASES}[rest[4:]]
        return "Positions", f"{side} positions, {ph}"
    if rest.startswith("hold_"):
        return "Holds", f"{side} holds, {'pre' if rest.endswith('pre') else 'post'}-plant"
    if rest.startswith("util_"):
        n = rest[5:]
        return "Utility", f"{side} {n} detonations"
    return {"deaths": ("Deaths", f"{side} deaths"), "kills": ("Kills", f"{side} kills (attacker positions)"),
            "first_contact": ("First contact", f"{side} players at first contact")}[rest]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--extra", action="store_true", help="also use the 200 unannotated extra matches (off by default)")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--sigma", type=float, default=1.0)
    ap.add_argument("--out", default=str(C.OUT_DIR / "heatmaps.json"))
    ap.add_argument("--no-cache", action="store_true")
    args = ap.parse_args()
    cache = C.PROC / "heat"
    cache.mkdir(parents=True, exist_ok=True)
    ms = C.matches(args.extra, args.limit)
    total = Acc()
    total_fb, rounds_fb = {}, 0
    chk = {s: {} for s in SIDES}
    per_split = {}
    t0 = time.time()
    for k, row in ms.iterrows():
        cf = cache / f"{row.match_id}.npz"
        d = np.load(cf, allow_pickle=True)["data"].item() if cf.exists() and not args.no_cache else None
        # a cache from another version or another round population (loader change) is rebuilt
        if d is not None and (d.get("version") != CACHE_VERSION or d.get("round_ids") != [int(r) for r in C.valid_rounds(row.match_id).round_idx]):
            d = None
        if d is None:
            M = C.Match(row.match_id, row.split, with_events=True,
                        cols={"pos_x", "pos_y", "yaw", "vel_x", "vel_y", "player_alive"})
            g, c = extract(M)
            acc = g["all"]
            fbr = C.full_buy_flags(M.match_id, M.rounds)
            d = {"cnt": acc.cnt, "cos": acc.cos, "sin": acc.sin, "off": acc.off, "chk": c, "rounds": len(M.rounds),
                 "cnt_full_buy": g["full_buy"].cnt, "rounds_full_buy": int(sum(fbr.values())),
                 "version": CACHE_VERSION, "round_ids": [int(r) for r in M.rounds.round_idx]}
            np.savez_compressed(cf, data=np.array(d, dtype=object))
            del M
        for key, v in d["cnt_full_buy"].items():
            total_fb[key] = total_fb.get(key, 0) + v
        rounds_fb += d["rounds_full_buy"]
        for key, v in d["cnt"].items():
            total.cnt[key] = total.cnt.get(key, 0) + v
            total.off[key] = total.off.get(key, 0) + d["off"].get(key, 0)
        for key in d["cos"]:
            total.cos[key] = total.cos.get(key, 0) + d["cos"][key]
            total.sin[key] = total.sin.get(key, 0) + d["sin"][key]
        merge_check(chk, d["chk"])
        per_split[row.split] = per_split.get(row.split, 0) + d["rounds"]
        print(f"[{k + 1}/{len(ms)}] {row.match_id} {row.split} rounds={d['rounds']} {time.time() - t0:.0f}s", flush=True)

    order = [f"{s}_pos_{p[0]}" for s in SIDES for p in PHASES]
    order += [f"{s}_hold_{ph}" for s in SIDES for ph in ("pre", "post")]
    order += [f"{s}_{n}" for n in ("deaths", "kills", "first_contact") for s in SIDES]
    order += [f"{s}_util_{n}" for n in UTIL.values() for s in SIDES]
    order += ["plant_A", "plant_B"]
    def smooth(cnt):
        n = int(cnt.sum())
        g = gaussian_filter(cnt.reshape(NY, NX), args.sigma, mode="constant") if n else cnt.reshape(NY, NX)
        return n, g / g.max() if g.max() > 0 else g

    maps = []
    for key in order:
        cnt = total.cnt.get(key, np.zeros(NX * NY))
        n, g = smooth(cnt)
        group, label = describe(key)
        m = {"key": key, "group": group, "label": label, "n": n,
             "values": [round(float(v), 4) for v in g.ravel()]}
        if key in total.cos:
            c, s_ = total.cos[key], total.sin[key]
            ang = np.rad2deg(np.arctan2(s_, c))
            R = np.hypot(c, s_) / np.maximum(cnt, 1)
            yaw = [None if cnt[i] < 5 else int(round(ang[i])) for i in range(NX * NY)]
            m["yaw"] = yaw
            m["yaw_concentration"] = [None if cnt[i] < 5 else round(float(R[i]), 2) for i in range(NX * NY)]
        maps.append(m)
    # the same maps on the full-buy rounds only (the scorecard compares the full_round_rifles scenario with them)
    fb_maps = []
    for key in GROUP_KEYS:
        n, g = smooth(total_fb.get(key, np.zeros(NX * NY)))
        fb_maps.append({"key": key, "n": n, "values": [round(float(v), 4) for v in g.ravel()]})
    out = {"version": 1, "grid": {"nx": NX, "ny": NY, "cell_px": CELL}, "maps": maps,
           "groups": {"full_buy": {"rounds": rounds_fb, "definition": "both teams at least 4 players with armor and a rifle or sniper 1 s after freeze end (common.full_buy_flags)", "maps": fb_maps}},
           "meta": {"matches": len(ms), "rounds_by_split": per_split, "sigma_cells": args.sigma,
                    "sample_every_ticks": SAMPLE_EVERY, "hold": {"speed_lt": HOLD_SPEED, "min_s": 1.0},
                    "off_radar_dropped": {k: v for k, v in total.off.items() if v},
                    "spawn_check": {s: {f"t={ts}s": {"samples": v["n"], "share_within_150u_of_spawn_spot": round(v["within150"] / max(v["n"], 1), 3),
                                                  "mean_dist_u": round(v["sum"] / max(v["n"], 1), 1), "max_dist_u": round(v["max"], 1)}
                                      for ts, v in chk[s].items()} for s in SIDES},
                    "extra_matches_used": bool(args.extra)}}
    import os
    out.update(ATTRIBUTION)
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    print("wrote", args.out, os.path.getsize(args.out), "bytes", f"{time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
