"""Pros vs bots shot model: where a real pro's bullet goes relative to his recorded view (docs/PROS_VS_BOTS.md).

    python -m cs2bot.data.pvb_shots      # -> web/data/pvb/shot_model.json (about 1 min, train split only)

Two parts:
1. Game-file accuracy per gun (weapons.vdata, both modes [unscoped, scoped]): spread, stand / crouch / move / fire /
   jump inaccuracy, recovery times and the bullet transition, number of bullets. The resolver in web/js/sim/recorded.js
   applies the CS accuracy rule with them.
2. Measured recoil: the recorded view angles exclude the aim punch, so a pro spraying pulls his view down while his
   bullets climb. For every bullet hit of the 30 train matches (player_hurt at the tick of the shooter's weapon_fire,
   64 Hz) the angle from the shooter's eye to the hit point (victim position + hitgroup height) minus his view angle is
   taken; its median per weapon and shot index k in the trigger pull (shots <= 1.5 cycle times apart, the pull rule
   of docs/SIM.md) minus the k = 1 median (no recoil on the first bullet; removes the hit-height bias) is the measured
   offset of the bullet from the view. Bins with fewer than MIN_N hits fall back to the category.
3. Measured view delay (lag compensation): the shooter sees, and the server rewinds, the victim where he was a few
   ticks before the shot. For first bullets (no recoil) of real hits on moving victims (> 150 u/s) the miss distance of
   the view ray to the victim's body axis is smallest with the victim LAG_TICKS ticks back; that delay is stored as
   `lag_ticks` and the recoil offsets are measured against the victim at that delay.
4. Measured hitbox layout: for the same hits (victim at the measured delay, bullet ray = view + recoil), the height above
   the victim's feet at which the ray passes his body axis, per hitgroup and stance; the medians place the hitbox capsules
   of web/js/sim/shotmodel.js (the recorded positions and views define the frame the bullets are traced in).
Also stored as the reference for the validation: real hits per gun shot and head share of bullet hurts (train).
"""
from __future__ import annotations

import json
import os

import numpy as np
import pandas as pd

from . import load as L
from ..assets.weapons import fetch, parse_kv3, parse_items_game, lookup, as_list

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
OUT = os.path.join(ROOT, "web/data/pvb/shot_model.json")
GUN_CATS = ["pistol", "smg", "rifle", "sniper", "shotgun", "mg"]
# hit point heights above the feet (standing) per hitgroup, used only for the offsets (their bias cancels at k = 1)
HG_Z = {"head": 62, "neck": 58, "chest": 50, "stomach": 38, "left_arm": 48, "right_arm": 48, "left_leg": 20, "right_leg": 20}
K_BINS = list(range(1, 13)) + [16, 20, 30]      # k = 1..12 individually, then 13-16, 17-20, 21-30 (and beyond: last bin)
MIN_N = 25


def kbin(k: int) -> int:
    for b in K_BINS:
        if k <= b:
            return b
    return K_BINS[-1]


def vdata_accuracy(weapons_json: dict) -> dict:
    kv = parse_kv3(fetch("weapons.vdata"))
    ids = parse_items_game(fetch("items_game.txt"))
    by_name = {n: i for i, n in ids.items()}
    out = {}
    for key, w in kv.items():
        if key not in by_name:
            continue
        wid = str(by_name[key])
        if wid not in weapons_json or weapons_json[wid]["category"] not in GUN_CATS:
            continue
        g = lambda k: lookup(w, kv, k)
        out[wid] = {
            "name": weapons_json[wid]["name"],
            "spread": as_list(g("m_flSpread")), "stand": as_list(g("m_flInaccuracyStand")), "crouch": as_list(g("m_flInaccuracyCrouch")),
            "move": as_list(g("m_flInaccuracyMove")), "fire": as_list(g("m_flInaccuracyFire")), "jump": as_list(g("m_flInaccuracyJump")),
            "rec_stand": g("m_flRecoveryTimeStand"), "rec_crouch": g("m_flRecoveryTimeCrouch"),
            "rec_stand_final": g("m_flRecoveryTimeStandFinal"), "rec_crouch_final": g("m_flRecoveryTimeCrouchFinal"),
            "rec_start": g("m_nRecoveryTransitionStartBullet"), "rec_end": g("m_nRecoveryTransitionEndBullet"),
            "bullets": g("m_nNumBullets") or 1,
        }
    return out


def _ray(yaw, pit):
    yaw, pit = np.radians(yaw), np.radians(pit)
    return np.array([np.cos(pit) * np.cos(yaw), np.cos(pit) * np.sin(yaw), -np.sin(pit)])


def _axis_miss(o, d, vx, vy, vz, duck):
    """Smallest distance from the ray (o, d) to the victim's body axis (5 u above the feet to the top of the head)."""
    zs = np.linspace(5, 68 * (1 - 0.26 * duck), 24)
    p = np.stack([np.full_like(zs, vx), np.full_like(zs, vy), vz + zs], 1) - o
    along = p @ d
    return float(np.min(np.linalg.norm(p - along[:, None] * d, axis=1)))


LAGS = list(range(0, 13))
LAG_FOR_RECOIL = [0]     # set to the measured lag before the second pass


def measure(weapons_json: dict, split: str = "train") -> tuple[pd.DataFrame, dict]:
    rows, ref = [], {"shots": {}, "hits": {}, "head": {}, "lag": {d: [] for d in LAGS}}
    cat_of = lambda w: weapons_json.get(str(int(w)), {}).get("category")
    for mid in L.list_matches(split).match_id.tolist():
        ev = L.load_events(mid)
        rr = L.rounds(mid)
        live = {int(r.round_idx): (int(r.start_tick), int(r.end_tick)) for r in rr.itertuples()}
        t = L.load_ticks(mid, ["pos_x", "pos_y", "pos_z", "yaw", "pitch", "duck_amount", "vel_x", "vel_y"]).to_pandas().set_index(["tick", "player_id"])
        f = ev[ev.event == "weapon_fire"][["tick", "round_idx", "player_id", "weapon_id"]].copy()
        f["cat"] = f.weapon_id.map(cat_of)
        f = f[f.cat.isin(GUN_CATS)]
        f = f[[live.get(int(r), (0, -1))[0] <= tk <= live.get(int(r), (0, -1))[1] for r, tk in zip(f.round_idx, f.tick)]]
        f = f.sort_values(["player_id", "tick"]).reset_index(drop=True)
        f["cyc"] = f.weapon_id.map(lambda w: weapons_json[str(int(w))]["cycle_time"])
        gap = f.groupby("player_id").tick.diff()
        new = gap.isna() | (gap > 1.5 * f.cyc * 64 + 0.5) | (f.weapon_id != f.groupby("player_id").weapon_id.shift())
        f["k"] = f.groupby(new.cumsum()).cumcount() + 1
        h = ev[(ev.event == "player_hurt") & (ev.hitgroup != "generic")][["tick", "player_id", "attacker_id", "hitgroup"]]
        h = h[h.attacker_id.notna()].copy()
        h["attacker_id"] = h.attacker_id.astype(int)
        m = h.merge(f.rename(columns={"player_id": "attacker_id"}), on=["tick", "attacker_id"])
        m = m.drop_duplicates(["tick", "attacker_id", "player_id"])
        for c in GUN_CATS:
            ref["shots"][c] = ref["shots"].get(c, 0) + int((f.cat == c).sum())
            mc = m[m.cat == c].drop_duplicates(["tick", "attacker_id"])
            ref["hits"][c] = ref["hits"].get(c, 0) + int(len(mc))
            ref["head"][c] = ref["head"].get(c, 0) + int((m[m.cat == c].hitgroup == "head").sum())
        for r in m.itertuples():
            try:
                a = t.loc[(r.tick, r.attacker_id)]
                v = t.loc[(r.tick, int(r.player_id))]
            except KeyError:
                continue
            # view delay scan on first bullets at moving victims
            if not LAG_FOR_RECOIL[0] and r.k == 1 and np.hypot(v.vel_x, v.vel_y) > 150:
                o = np.array([a.pos_x, a.pos_y, a.pos_z + 64 - 18 * a.duck_amount])
                dd = _ray(a.yaw, a.pitch)
                for lag in LAGS:
                    if (r.tick - lag, int(r.player_id)) in t.index:
                        vl = t.loc[(r.tick - lag, int(r.player_id))]
                        ref["lag"][lag].append(_axis_miss(o, dd, vl.pos_x, vl.pos_y, vl.pos_z, vl.duck_amount))
            if LAG_FOR_RECOIL[0] and (r.tick - LAG_FOR_RECOIL[0], int(r.player_id)) in t.index:
                v = t.loc[(r.tick - LAG_FOR_RECOIL[0], int(r.player_id))]
            ez = a.pos_z + 64 - 18 * a.duck_amount
            vz = v.pos_z + HG_Z.get(r.hitgroup, 45) * (1 - 0.28 * v.duck_amount)
            dx, dy, dz = v.pos_x - a.pos_x, v.pos_y - a.pos_y, vz - ez
            yaw_to = np.degrees(np.arctan2(dy, dx))
            pit_to = -np.degrees(np.arctan2(dz, np.hypot(dx, dy)))
            hz = np.nan
            if LAG_FOR_RECOIL[0] and REC_TABLE[0] is not None:
                # height above the victim's feet where the bullet ray (view + measured recoil) passes his body axis
                dp, dyw = _recoil(REC_TABLE[0], weapons_json, int(r.weapon_id), int(r.k))
                d3 = _ray(a.yaw + dyw, a.pitch + dp)
                o = np.array([a.pos_x, a.pos_y, ez])
                h2 = d3[0] ** 2 + d3[1] ** 2
                tt = ((v.pos_x - o[0]) * d3[0] + (v.pos_y - o[1]) * d3[1]) / max(h2, 1e-9)
                hz = float(o[2] + d3[2] * tt - v.pos_z)
            rows.append((int(r.weapon_id), r.cat, int(r.k), (yaw_to - a.yaw + 180) % 360 - 180, pit_to - a.pitch, float(np.hypot(dx, dy)),
                         r.hitgroup, float(v.duck_amount), hz))
        print(f"{mid}: {len(m)} bullet hits", flush=True)
    return pd.DataFrame(rows, columns=["w", "cat", "k", "dyaw", "dpitch", "dist", "hg", "duck", "hz"]), ref


REC_TABLE = [None]


def _recoil(rec, weapons_json, w, k):
    if k <= 1:
        return 0.0, 0.0
    i = next((j for j, b in enumerate(rec["bins"]) if k <= b), len(rec["bins"]) - 1)
    for t in (rec["by_weapon"].get(str(w)), rec["by_category"].get(weapons_json[str(w)]["category"])):
        if t and t["rows"][i][2] is not None:
            return t["rows"][i][2], t["rows"][i][3]
    return 0.0, 0.0


def hitbox_heights(df: pd.DataFrame) -> dict:
    """Median ray height (u above the feet) at the body axis per hitgroup and stance, rifle hits."""
    g = df[(df.cat == "rifle") & df.hz.notna()].copy()
    g["grp"] = g.hg.map(lambda h: "arm" if "arm" in h else "leg" if "leg" in h else "chest" if h == "neck" else h)
    out = {}
    for stance, m in (("stand", g.duck < 0.5), ("crouch", g.duck >= 0.5)):
        x = g[m].groupby("grp").hz.agg(["median", "size"])
        out[stance] = {k: {"z": round(float(x.loc[k, "median"]), 2), "n": int(x.loc[k, "size"])} for k in x.index}
    return out


def recoil_table(df: pd.DataFrame) -> dict:
    df = df.assign(kb=df.k.map(kbin))
    out = {"bins": K_BINS, "by_weapon": {}, "by_category": {}}

    def table(g):
        med = g.groupby("kb").agg(n=("dpitch", "size"), p=("dpitch", "median"), y=("dyaw", "median"),
                                  p_iqr=("dpitch", lambda x: x.quantile(.75) - x.quantile(.25)))
        if 1 not in med.index or med.loc[1, "n"] < MIN_N:
            return None
        p1, y1 = med.loc[1, "p"], med.loc[1, "y"]
        rows = []
        for b in K_BINS:
            if b in med.index and med.loc[b, "n"] >= MIN_N:
                rows.append([b, int(med.loc[b, "n"]), round(float(med.loc[b, "p"] - p1), 3), round(float(med.loc[b, "y"] - y1), 3),
                             round(float(med.loc[b, "p_iqr"]), 2)])
            else:
                rows.append([b, int(med.loc[b, "n"]) if b in med.index else 0, None, None, None])
        return {"k1_bias": [round(float(p1), 3), round(float(y1), 3)], "rows": rows}

    for c, g in df.groupby("cat"):
        t = table(g)
        if t:
            out["by_category"][c] = t
    for w, g in df.groupby("w"):
        t = table(g)
        if t:
            out["by_weapon"][str(w)] = t
    return out


def main(argv=None):
    weapons = json.load(open(os.path.join(ROOT, "web/assets/weapons.json")))
    acc = vdata_accuracy(weapons)
    _, ref0 = measure(weapons)
    lag_curve = {d: (round(float(np.median(v)), 3), len(v)) for d, v in ref0["lag"].items() if v}
    lag = min(lag_curve, key=lambda d: lag_curve[d][0])
    print("view delay scan (median axis miss of first bullets at moving victims, u):", lag_curve, "->", lag, "ticks", flush=True)
    LAG_FOR_RECOIL[0] = lag
    df, ref = measure(weapons)
    rec = recoil_table(df)
    # third pass: hit heights with the final recoil table (view + recoil ray at the lag-compensated victim)
    REC_TABLE[0] = rec
    df3, _ = measure(weapons)
    hb = hitbox_heights(df3)
    print("hitbox heights:", hb, flush=True)
    res = {
        "version": 1, "source": "python -m cs2bot.data.pvb_shots (train split, 30 matches, 64 Hz)",
        "accuracy": acc,
        "lag_ticks": int(lag),
        "hitbox_z": hb,
        "lag_scan": {str(d): {"median_miss_u": v[0], "n": v[1]} for d, v in lag_curve.items()},
        "recoil": rec,
        "reference_train": {c: {"shots": ref["shots"][c], "hits": ref["hits"][c],
                                "hits_per_shot": round(ref["hits"][c] / ref["shots"][c], 4) if ref["shots"][c] else None,
                                "head_share_of_hits": round(ref["head"][c] / max(1, ref["hits"][c]), 4)} for c in GUN_CATS},
        "notes": {
            "accuracy": "weapons.vdata per mode [unscoped, scoped]; inaccuracy in radians (tangent units) as the game stores them",
            "recoil": "rows [k_bin, n_hits, d_pitch_deg, d_yaw_deg, pitch_iqr_deg]: median (target - view) angle of bullet hits at "
                      "shot k of a pull minus the k = 1 median; the bullet goes to view + (d_pitch, d_yaw); pitch > 0 is down. "
                      f"Bins with fewer than {MIN_N} hits are null (use the category).",
            "hitbox_z": "median height above the feet (u) at which the bullet ray (recorded view + measured recoil) passes the victim's "
                        "body axis, victim lag_ticks back, per hitgroup (neck counted as chest) and stance (duck_amount >= 0.5), rifle "
                        "hits of the train split; places the hitbox capsules (web/js/sim/shotmodel.js)",
            "lag_ticks": "view delay: the victim is taken lag_ticks 64 Hz ticks before the shot (lag compensation), the delay that "
                         "minimises the median distance of the first-bullet view ray to the body axis of moving (> 150 u/s) victims "
                         "of real hits (lag_scan)",
            "reference_train": "real bullet hits (player_hurt with a non-generic hitgroup at the tick of the shooter's weapon_fire) "
                               "per gun weapon_fire during live time, and the head share of those hurts",
        },
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, "w") as f:
        json.dump(res, f, separators=(",", ":"))
    print(f"wrote {OUT} ({os.path.getsize(OUT) / 1e3:.0f} kB); {len(df)} hits; weapons with own recoil: {sorted(rec['by_weapon'])}")
    for c in ["rifle", "pistol", "smg", "sniper"]:
        t = rec["by_category"].get(c)
        if t:
            print(c, [(r[0], r[1], r[2], r[3]) for r in t["rows"]])


if __name__ == "__main__":
    main()
