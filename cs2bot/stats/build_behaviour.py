"""Build web/data/stats/behaviour.json: how pros move their view and body when nothing forces them to, and how they
react to grenades they can perceive. The simulator's bodies read the measured grenade-reaction parameters; the
movement and view numbers are the pro reference for the scorecard rows 'Movement and view'.

    python -m cs2bot.stats.build_behaviour [--limit N] [--no-cache] [--jobs 4]

Matches: the 40 annotated 1k-release matches (train/val/test, never the 'extra' ones), valid rounds only
(common.valid_rounds), live time (freeze end -> round end), 64 Hz. Per-match samples are cached in
$CS2_PROCESSED/stats/behaviour/<match>.pkl (cs2bot/paths.py). The definitions are mirrored for the bots in
web/js/sim/recorder.js (behaviourTracker, behaviourMetrics); docs/SIM.md "Movement, view and grenade reactions"
lists them.

Perception (what a player could know), the simulator's rules (web/js/brain/knowledge.js):
- seen: an enemy body point (z + 64/40/12) inside the 106 deg pinhole frustum with clear static LOS from the eye and
  no active smoke on the segment, evaluated at 16 Hz;
- heard: an enemy footstep (grounded, speed > 0.52 x weapon max speed) within 1100 u, or a gunshot within 3000 u
  (1000 u suppressed);
- grenade projectile: the flight is reconstructed as a ballistic arc from the release (grenade_thrown: thrower eye)
  to the detonation (flashbang_detonate / hegrenade_detonate / inferno_startburn) with the real flight time and the
  grenade gravity 0.4 x sv_gravity 800 = 320 u/s^2 (bounces are not reconstructed). A player sees it on a tick when
  the projectile is inside his frustum with clear LOS and no smoke on the segment.

Measures (calm = alive, live, not blind, no enemy seen within +-1 s, no own shot within +-1 s, not hurt in the last
1 s):
- yaw: |yaw speed| quantiles on calm ticks; yaw reversals per calm second = sign changes between consecutive yaw
  speed samples of >= 20 deg/s that are at most 0.25 s apart;
- position: on 1 s calm windows with path >= 32 u and mean speed <= 130 u/s the ratio path / net displacement;
  velocity reversals (angle > 135 deg between 16 Hz velocity samples >= 40 u/s at most 0.25 s apart) per second of
  calm moving time;
- big turns: the yaw changes by > 60 deg within 0.5 s; each is attributed to the first cause found in the 2 s before
  to 0.25 s after it: enemy seen, enemy heard, hurt, grenade (any detonation within 2000 u or a grenade projectile in
  view), teammate death within 2000 u (3 s before), own action (shot, grenade throw), path corner (heading change >
  45 deg at >= 80 u/s), round start (first 3 s), else 'none' (unexplained);
- wall: the horizontal view ray from the eye hits static geometry within 150 u (8 Hz, alive, not blind);
- flash look-aways: per flash and per player with LOS from the eye to the pop point within 2000 u: the yaw angle
  between the view and the pop point (theta) over the flight; turned away = theta at the pop minus its minimum in the
  last 1 s >= 60 deg; the turn onset is the first 1/16 s step of theta >= 6 deg (96 deg/s) after that minimum; turn
  back = the first such step back after the pop; blind = flash_duration set at the pop. The thrower (no perception
  delay: he knows when it pops) gets his own tolerance fit and lead before the pop (flash.thrower).
- molotov / HE dodges: per grenade and per player within reach of the landing point when the grenade left the hand
  (fire radius T 206 / CT 170 u + 40, HE 250 u): first projectile sighting, the radial speed away from the landing
  point, out of reach at the landing.
"""
from __future__ import annotations

import argparse
import json
import pickle
import time
from multiprocessing import Pool

import numpy as np
import pandas as pd

from cs2bot.attribution import ATTRIBUTION
from . import common as C
from cs2bot.brain import knowledge as K
from cs2bot.brain import constants as BC
from cs2bot.brain.rounddata import _flash_remaining

VERSION = 10   # v10: per-round motion sums with the full-buy group, records flagged by full buy, round ids
TPS = 64
EYE, EYE_DUCK = 64.0, 46.0
G_NADE = 320.0                 # u/s^2: grenade gravity 0.4 x sv_gravity 800
SIDES = ["T", "CT"]
NADE_W = {"flash": (43,), "he": (44,), "molotov": (46, 48), "smoke": (45,)}
DET_EV = {"flashbang_detonate": "flash", "hegrenade_detonate": "he", "inferno_startburn": "molotov"}
FUSE = {"flash": 1.61, "he": 1.62}
REACH = {"he": 250.0, "molotov": {"T": 246.0, "CT": 210.0}}
GUN_IDS = {int(k) for k, v in json.loads((C.ASSETS / "weapons.json").read_text()).items()
           if v["category"] in BC.SHOT_CATEGORIES}
YAW_BINS = np.concatenate([[0], np.geomspace(0.5, 3000, 120)])
MOVE_REV_DEG, YAW_REV_DPS, YAW_REV_GAP = 135.0, 20.0, 16
BIG_TURN_DEG, BIG_TURN_TICKS = 60.0, 32
CAUSES = ["enemy_seen", "enemy_heard", "hurt", "grenade", "teammate_death", "own_action", "path_corner", "round_start", "none"]


def wrap(a):
    return (np.asarray(a) + 180.0) % 360.0 - 180.0


def smoke_block(a, b, smokes):
    """a, b [N, 3]; smokes [S, 3] active ones. True where the segment passes within 144 u of a smoke centre."""
    return K.smoke_blocked(a, b, smokes) if len(smokes) else np.zeros(len(a), dtype=bool)


# ---------------------------------------------------------------- per match
class Ctx:
    def __init__(self, mid, split):
        cols = {"pos_x", "pos_y", "pos_z", "yaw", "pitch", "vel_x", "vel_y", "duck_amount", "player_alive",
                "flash_duration", "active_weapon_id", "fire", "grounded"}
        self.M = M = C.Match(mid, split, cols=cols, with_events=True)
        a = M.a
        self.x, self.y, self.z = a["pos_x"], a["pos_y"], a["pos_z"]
        self.yaw, self.pitch = a["yaw"], a["pitch"]
        self.vx, self.vy = a["vel_x"], a["vel_y"]
        self.alive = a["player_alive"] & M.live[:, None]
        self.duck = np.nan_to_num(a["duck_amount"]) >= BC.DUCK_THRESHOLD
        self.eyez = self.z + np.where(self.duck, EYE_DUCK, EYE)
        fd = np.nan_to_num(a["flash_duration"])
        self.fd = fd
        self.blind = _flash_remaining(fd) > 0
        self.fire = a["fire"] & np.isin(a["active_weapon_id"], list(GUN_IDS))
        self.weapon = a["active_weapon_id"]
        self.speed = np.hypot(np.nan_to_num(self.vx), np.nan_to_num(self.vy))
        ev = M.events
        self.ev = ev
        st = dict(zip(M.rounds.round_idx, M.rounds.start_tick))
        en = dict(zip(M.rounds.round_idx, M.rounds.end_tick))
        # smokes (x, y, z, t0, t1) by round
        self.smokes = []
        sd = ev[ev.event == "smokegrenade_detonate"]
        se = ev[ev.event == "smokegrenade_expired"]
        exp = {(int(r.round_idx), int(r.entity_id) if not pd.isna(r.entity_id) else -1): int(r.tick) for r in se.itertuples()}
        for r in sd.itertuples():
            k = (int(r.round_idx), int(r.entity_id) if not pd.isna(r.entity_id) else -1)
            self.smokes.append((float(r.event_x), float(r.event_y), float(r.event_z), int(r.tick), exp.get(k, int(r.tick) + int(22.06 * TPS))))
        self.smokes = np.array(self.smokes, dtype=np.float64).reshape(-1, 5)

    def smokes_at(self, t):
        s = self.smokes
        if not len(s):
            return np.zeros((0, 3))
        m = (s[:, 3] <= t) & (t < s[:, 4])
        return s[m, :3]


def seen_16(c: Ctx):
    """[T, 10] bool: an enemy is seen by the player (16 Hz, held for the next 3 ticks)."""
    M = c.M
    T = M.T
    out = np.zeros((T, 10), dtype=bool)
    for r in M.rounds.itertuples():
        ts = np.arange(r.start_tick - r.start_tick % 4, r.end_tick + 1, 4)
        ts = ts[(ts >= r.start_tick) & (ts < T)]
        if not len(ts):
            continue
        o, e = np.meshgrid(np.arange(10), np.arange(10), indexing="ij")
        o, e = o.ravel(), e.ravel()
        tt = np.repeat(ts, len(o))
        oo, ee = np.tile(o, len(ts)), np.tile(e, len(ts))
        ok = (M.team[tt, oo] >= 0) & (M.team[tt, ee] >= 0) & (M.team[tt, oo] != M.team[tt, ee]) & c.alive[tt, oo] & c.alive[tt, ee]
        tt, oo, ee = tt[ok], oo[ok], ee[ok]
        eye = np.stack([c.x[tt, oo], c.y[tt, oo], c.eyez[tt, oo]], -1).astype(np.float64)
        hit = np.zeros(len(tt), dtype=bool)
        offs = np.where(c.duck[tt, ee][:, None], np.array(BC.BODY_Z_DUCK), np.array(BC.BODY_Z_STAND))
        smoked = np.zeros(len(tt), dtype=bool)
        sm_any = len(c.smokes) > 0
        for k in range(3):
            pt = np.stack([c.x[tt, ee], c.y[tt, ee], c.z[tt, ee] + offs[:, k]], -1).astype(np.float64)
            fr = K.in_frustum(eye, c.yaw[tt, oo], c.pitch[tt, oo], pt) & ~hit
            idx = np.flatnonzero(fr)
            if len(idx):
                los = K.los_many(eye[idx], pt[idx], threads=1)
                hit[idx[los]] = True
            if sm_any:
                # a smoke touching any body segment blocks (knowledge.js)
                for s in c.smokes:
                    act = (s[3] <= tt) & (tt < s[4])
                    if act.any():
                        ii = np.flatnonzero(act)
                        smoked[ii] |= K.smoke_blocked(eye[ii], pt[ii], s[None, :3])
        vis = hit & ~smoked
        for k in range(4):
            t2 = tt[vis] + k
            m = t2 < T
            out[t2[m], oo[vis][m]] = True
    return out


def heard_mask(c: Ctx):
    """[T, 10] bool: an enemy footstep (16 Hz) or gunshot is audible to the player on that tick."""
    M = c.M
    T = M.T
    out = np.zeros((T, 10), dtype=bool)
    ms = C.WEAPONS.max_speed[np.clip(c.weapon.astype(np.int64), 0, 1023)]
    step = c.alive & np.nan_to_num(M.a["grounded"]).astype(bool) & (c.speed > BC.WALK_FRAC * ms)
    for t in np.flatnonzero(M.live)[::4]:
        src = np.flatnonzero(step[t])
        if not len(src):
            continue
        for p in np.flatnonzero(c.alive[t]):
            en = src[M.team[t, src] != M.team[t, p]]
            if len(en) and np.any((c.x[t, en] - c.x[t, p]) ** 2 + (c.y[t, en] - c.y[t, p]) ** 2 + (c.z[t, en] - c.z[t, p]) ** 2 <= BC.STEP_RADIUS ** 2):
                out[t:t + 4, p] = True
    wf = c.ev[(c.ev.event == "weapon_fire") & c.ev.weapon_id.isin(list(GUN_IDS))]
    for r in wf.itertuples():
        s, t = int(r.player_id), int(r.tick)
        if s >= 10 or t >= T:
            continue
        rad = BC.SHOT_RADIUS_SUPPRESSED if int(r.weapon_id) in BC.SUPPRESSED_IDS else BC.SHOT_RADIUS
        for p in np.flatnonzero(c.alive[t]):
            if M.team[t, p] != M.team[t, s] and (c.x[t, s] - c.x[t, p]) ** 2 + (c.y[t, s] - c.y[t, p]) ** 2 + (c.z[t, s] - c.z[t, p]) ** 2 <= rad * rad:
                out[t, p] = True
    return out


def dilate(b, before, after):
    """b [T, P] bool -> True where some True lies within [t - before, t + after]."""
    cs = np.concatenate([np.zeros((1, b.shape[1]), dtype=np.int64), np.cumsum(b, axis=0)])
    T = b.shape[0]
    lo = np.clip(np.arange(T) - before, 0, T)
    hi = np.clip(np.arange(T) + after + 1, 0, T)
    return (cs[hi] - cs[lo]) > 0


# ---------------------------------------------------------------- grenade flights
def throws_and_flights(c: Ctx):
    """[{kind, side, thrower, t_rel, t_det, p0, v0, det}] with the release matched to the detonation."""
    M, ev = c.M, c.ev
    thr = ev[ev.event == "grenade_thrown"]
    used = set()
    out = []
    for evn, kind in DET_EV.items():
        for r in M.ev(evn).itertuples():
            if pd.isna(r.player_id) or int(r.player_id) >= 10:
                continue
            pid, td = int(r.player_id), int(r.tick)
            if td >= M.T or M.team[td, pid] < 0:
                continue
            cand = thr[(thr.player_id == pid) & thr.weapon_id.isin(NADE_W[kind]) & (thr.tick <= td - 16) & (thr.tick >= td - 4 * TPS)]
            best, bs = None, 1e9
            for q in cand.itertuples():
                if q.Index in used:
                    continue
                fl = (td - int(q.tick)) / TPS
                s = abs(fl - FUSE[kind]) if kind in FUSE else -int(q.tick)
                if s < bs:
                    bs, best = s, q
            if best is not None:
                tr = int(best.tick)
                used.add(best.Index)
            else:
                # no grenade_thrown event (some matches have none): the last tick the thrower held that grenade type
                # in the 4 s before the detonation, + 1 tick (as build_utility.py's flight)
                lo = max(0, td - 4 * TPS)
                held = np.isin(c.weapon[lo:td, pid], NADE_W[kind])
                if not held.any():
                    continue
                tr = lo + int(np.flatnonzero(held)[-1]) + 1
            if kind in FUSE and abs((td - tr) / TPS - FUSE[kind]) > 0.25:
                continue
            if (td - tr) < 16:
                continue
            ez = c.z[tr, pid] + (EYE_DUCK if c.duck[tr, pid] else EYE)
            p0 = np.array([c.x[tr, pid], c.y[tr, pid], ez], dtype=np.float64)
            det = np.array([r.event_x, r.event_y, r.event_z], dtype=np.float64)
            T = (td - tr) / TPS
            v0 = (det - p0 - 0.5 * np.array([0, 0, -G_NADE]) * T * T) / T
            out.append({"kind": kind, "side": SIDES[M.team[td, pid]], "thrower": pid, "t_rel": tr, "t_det": td, "p0": p0, "v0": v0, "det": det,
                        "round": int(r.round_idx)})
    return out


def arc_at(g, tick):
    tau = (np.asarray(tick) - g["t_rel"]) / TPS
    tau = np.clip(tau, 0, (g["t_det"] - g["t_rel"]) / TPS)[..., None]
    return g["p0"] + g["v0"] * tau + 0.5 * np.array([0, 0, -G_NADE]) * tau * tau


def projectile_seen(c: Ctx, g, pid):
    """[n] bool per tick t_rel..t_det: the projectile is in the player's frustum with clear LOS and no smoke."""
    ts = np.arange(g["t_rel"], g["t_det"] + 1)
    pt = arc_at(g, ts)
    eye = np.stack([c.x[ts, pid], c.y[ts, pid], c.eyez[ts, pid]], -1).astype(np.float64)
    ok = np.isfinite(eye).all(-1) & c.alive[ts, pid]
    fr = ok & K.in_frustum(eye, c.yaw[ts, pid], c.pitch[ts, pid], pt)
    idx = np.flatnonzero(fr)
    vis = np.zeros(len(ts), dtype=bool)
    if len(idx):
        los = K.los_many(eye[idx], pt[idx], threads=1)
        vis[idx[los]] = True
        sm = c.smokes_at(int(g["t_rel"]))
        if len(sm):
            vis[idx] &= ~K.smoke_blocked(eye[idx], pt[idx], sm)
    return ts, vis


def theta_series(c: Ctx, pid, ts, px, py):
    """horizontal angle (deg, 0..180) between the view and the direction to (px, py)."""
    to = np.degrees(np.arctan2(py - c.y[ts, pid], px - c.x[ts, pid]))
    return np.abs(wrap(c.yaw[ts, pid] - to))


def turn_analysis(theta, i_pop, i_lo):
    """theta [n] per tick (deg away from the pop point), i_pop index of the pop, i_lo first index of the window.
    turned = theta at the pop minus its minimum in [i_lo, i_pop] >= 60 deg. For a turn: the onset is found by
    walking back from the half-way point of the rise while theta still rises by >= 6 deg per 1/16 s (96 deg/s);
    the peak is the largest theta up to 0.3 s after the pop; turn back = the first 1/16 s step of >= 6 deg back
    toward the pop point after the pop."""
    seg = theta[i_lo:i_pop + 1]
    if not len(seg) or not np.isfinite(seg).all():
        return None
    i_min = i_lo + int(np.argmin(seg))
    th_min = float(theta[i_min])
    th_pop = float(theta[i_pop])
    out = {"th_min": th_min, "th_pop": th_pop, "turned": th_pop - th_min >= BIG_TURN_DEG, "onset": None, "back": None}
    if out["turned"]:
        th_pk = float(np.max(theta[i_min:i_pop + 1]))
        half = th_min + 0.5 * (th_pk - th_min)
        i_half = i_min + int(np.argmax(theta[i_min:i_pop + 1] >= half))
        onset = i_half
        while onset > i_min and onset + 3 < len(theta) and theta[onset + 3] - theta[onset - 1] >= 6.0:
            onset -= 1
        out["onset"] = onset
        hi = min(len(theta) - 1, i_pop + 20)
        j = onset + int(np.argmax(theta[onset:hi + 1]))
        out["peak"] = j
        out["th_peak"] = float(theta[j])
        out["amount"] = float(theta[j] - theta[onset])
        reach = theta[onset] + 0.9 * (theta[j] - theta[onset])
        k = onset + int(np.argmax(theta[onset:j + 1] >= reach))
        out["dur90"] = (k - onset) / TPS
        sp = np.diff(theta[onset:j + 1]) * TPS
        out["peak_speed"] = float(sp.max()) if len(sp) else 0.0
        for i in range(i_pop, len(theta) - 4):
            if theta[i] - theta[i + 4] >= 6.0:
                out["back"] = i
                break
    return out


def flash_records(c: Ctx, flights, seen):
    M = c.M
    recs = []
    for g in flights:
        if g["kind"] != "flash":
            continue
        td, tr = g["t_det"], g["t_rel"]
        # players blinded by this pop (flash_duration set at the pop, any distance), by relation to the thrower; the
        # dataset has player_blind events in 6 of the 40 matches only, so the states are the complete source
        cnt = {"enemy": 0, "team": 0, "self": 0}
        for p in range(10):
            if c.alive[td, p] and M.team[td, p] >= 0:
                b2 = c.fd[min(M.T - 1, td + 2), p]
                if b2 != c.fd[td - 1, p] and b2 >= 0.1:
                    cnt["self" if p == g["thrower"] else ("team" if SIDES[M.team[td, p]] == g["side"] else "enemy")] += 1
        recs.append({"fid": f"{M.match_id}:{td}", "count": True, "tside": g["side"], **cnt})
        det = g["det"]
        sm = c.smokes_at(td)
        for p in range(10):
            if not c.alive[td, p] or M.team[td, p] < 0:
                continue
            rel = "self" if p == g["thrower"] else ("team" if SIDES[M.team[td, p]] == g["side"] else "enemy")
            eye = np.array([c.x[td, p], c.y[td, p], c.eyez[td, p]], dtype=np.float64)
            d = float(np.linalg.norm(det - eye))
            blind = float(c.fd[min(M.T - 1, td + 2), p]) if c.fd[min(M.T - 1, td + 2), p] != c.fd[td - 1, p] else 0.0
            if d > 2000:
                ts, vis = projectile_seen(c, g, p)
                recs.append({"fid": f"{M.match_id}:{td}", "pid": p, "rel": rel, "side": SIDES[M.team[td, p]], "far": True, "tside": g["side"],
                             "vis_s": (td - int(ts[np.argmax(vis)])) / TPS if vis.any() else None, "blind": round(blind, 3)})
                continue
            los = bool(K.los_many(eye[None], det[None], threads=1)[0])
            if los and len(sm):
                los = not bool(K.smoke_blocked(eye[None], det[None], sm)[0])
            ts, vis = projectile_seen(c, g, p)
            first = int(ts[np.argmax(vis)]) if vis.any() else None
            lo = max(0, tr - 16)
            hi = min(M.T - 1, td + 2 * TPS)
            tw = np.arange(lo, hi + 1)
            alive_w = c.alive[tw, p]
            if not alive_w[: td - lo + 1].all():
                continue
            theta = theta_series(c, p, tw, det[0], det[1])
            theta = np.where(c.alive[tw, p], theta, np.nan)
            n_ok = int(np.flatnonzero(~np.isfinite(theta))[0]) if (~np.isfinite(theta)).any() else len(theta)
            ta1 = turn_analysis(theta[:n_ok], td - lo, max(0, td - TPS - lo))
            ta = turn_analysis(theta[:n_ok], td - lo, 0)
            if ta is None or ta1 is None:
                continue
            # placebo: the same measure 3 s earlier (same pop point, no flash in the air) for the chance level
            pl_lo, pl_td = lo - 3 * TPS, td - 3 * TPS
            placebo = None
            if pl_lo >= 0 and c.alive[pl_lo:pl_td + 1, p].all() and c.M.live[pl_lo]:
                thp = theta_series(c, p, np.arange(pl_lo, pl_td + 1), det[0], det[1])
                tp = turn_analysis(thp, pl_td - pl_lo, 0)
                placebo = None if tp is None else bool(tp["turned"])
            in_fov_pop = bool(K.in_frustum(eye[None], c.yaw[td, p], c.pitch[td, p], det[None])[0])
            t_ref = first if first is not None else tr
            eye_r = np.array([c.x[t_ref, p], c.y[t_ref, p], c.eyez[t_ref, p]], dtype=np.float64)
            in_fov_ref = bool(K.in_frustum(eye_r[None], c.yaw[t_ref, p], c.pitch[t_ref, p], det[None])[0])
            blind = float(c.fd[min(M.T - 1, td + 2), p]) if c.fd[min(M.T - 1, td + 2), p] != c.fd[td - 1, p] else 0.0
            # the blind time the player would get if he kept the view of the reference tick (the flash formula of
            # utility.json flash.fit), and his distance to the thrower at the release (throw sound)
            dv = det - eye_r
            yr, pr = np.radians(c.yaw[t_ref, p]), np.radians(c.pitch[t_ref, p])
            dot = float((np.cos(pr) * np.cos(yr) * dv[0] + np.cos(pr) * np.sin(yr) * dv[1] - np.sin(pr) * dv[2]) / max(1e-6, np.linalg.norm(dv)))
            band = 1.0 if dot >= 0.6 else 0.7 if dot >= 0.3 else 0.4 if dot >= 0.0 else 0.2
            b_ref = 5.355 * band * max(0.0, 1 - float(np.linalg.norm(dv)) / 3000)
            d_thr = float(np.linalg.norm(g["p0"] - np.array([c.x[tr, p], c.y[tr, p], c.eyez[tr, p]])))
            rec = {"fid": f"{M.match_id}:{td}", "pid": p, "rel": rel, "side": SIDES[M.team[td, p]], "tside": g["side"], "dist": round(d, 1), "los": los,
                   "vis_s": None if first is None else (td - first) / TPS, "vis_frac": float(vis.mean()),
                   "fov_pop": in_fov_pop, "fov_ref": in_fov_ref, "th_ref": float(theta_series(c, p, np.array([t_ref]), det[0], det[1])[0]),
                   "engaged": bool(seen[max(0, tr - TPS):td + 1, p].any()), "blind": round(blind, 3),
                   "flight": (td - tr) / TPS, "turned": bool(ta1["turned"]), "turned_full": bool(ta["turned"]), "th_min": ta["th_min"], "th_pop": ta["th_pop"],
                   "b_ref": round(b_ref, 3), "dot_ref": round(dot, 3), "placebo": placebo, "d_thr": round(d_thr, 1), "speed": float(c.speed[td, p])}
            if ta.get("onset") is not None:
                on = lo + ta["onset"]
                rec.update({"onset_s": (td - on) / TPS, "react_s": None if first is None else (on - first) / TPS, "onset_after_rel": (on - tr) / TPS, "amount": ta["amount"],
                            "th_peak": ta["th_peak"], "dur90": ta["dur90"], "peak_speed": ta["peak_speed"]})
            if ta.get("back") is not None:
                rec["back_s"] = (lo + ta["back"] - td) / TPS
            recs.append(rec)
    return recs


def nade_records(c: Ctx, flights):
    """molotov / HE: players within reach of the landing point at the release."""
    M = c.M
    recs = []
    for g in flights:
        if g["kind"] not in ("he", "molotov"):
            continue
        td, tr = g["t_det"], g["t_rel"]
        det = g["det"]
        reach = REACH["he"] if g["kind"] == "he" else REACH["molotov"][g["side"]]
        for p in range(10):
            if not c.alive[tr, p] or not c.alive[td, p] or M.team[td, p] < 0:
                continue
            if abs(c.z[tr, p] - det[2]) > 150:
                continue
            d0 = float(np.hypot(c.x[tr, p] - det[0], c.y[tr, p] - det[1]))
            if d0 > reach:
                continue
            rel = "self" if p == g["thrower"] else ("team" if SIDES[M.team[td, p]] == g["side"] else "enemy")
            ts, vis = projectile_seen(c, g, p)
            first = int(ts[np.argmax(vis)]) if vis.any() else None
            dd = np.hypot(c.x[tr:td + 1, p] - det[0], c.y[tr:td + 1, p] - det[1])
            rv = np.diff(dd) * TPS
            # onset of a step away: first tick with radial speed >= 100 u/s held for 1/8 s
            on = None
            for i in range(len(rv) - 8):
                if (rv[i:i + 8] >= 100).all():
                    on = tr + i
                    break
            recs.append({"kind": g["kind"], "rel": rel, "td": int(td), "d0": round(d0, 1), "d_det": round(float(dd[-1]), 1), "reach": reach,
                         "vis_s": None if first is None else (td - first) / TPS, "flight": (td - tr) / TPS,
                         "out": bool(dd[-1] > reach), "away": float(dd[-1] - d0),
                         "onset_s": None if on is None else (td - on) / TPS, "react_s": None if (on is None or first is None) else (on - first) / TPS,
                         "speed0": float(c.speed[tr, p])})
    return recs


def motion_metrics(c: Ctx, seen, heard, flights):
    """Yaw jitter, position dithering, big turns with causes, wall facing (definitions in the module doc)."""
    M = c.M
    T = M.T
    hurt = np.zeros((T, 10), dtype=bool)
    for r in c.ev[c.ev.event == "player_hurt"].itertuples():
        if not pd.isna(r.player_id) and int(r.player_id) < 10 and int(r.tick) < T:
            hurt[int(r.tick), int(r.player_id)] = True
    engaged = dilate(seen, TPS, TPS) | dilate(c.fire, TPS, TPS) | dilate(hurt, TPS, 0)
    calm = c.alive & ~c.blind & ~engaged
    # per round, then summed into the reference groups ('all' and the full-buy rounds, common.full_buy_flags)
    fbr = C.full_buy_flags(M.match_id, M.rounds)
    groups = {"all": new_motion(), "full_buy": new_motion()}

    def done(r, res):
        add_motion(groups["all"], res)
        if fbr[int(r.round_idx)]:
            add_motion(groups["full_buy"], res)
    # grenade events (detonations) by tick with positions, own throws, deaths
    gre = c.ev[c.ev.event.isin(["flashbang_detonate", "hegrenade_detonate", "inferno_startburn", "smokegrenade_detonate"])]
    gre = gre[gre.tick < T]
    g_t, g_x, g_y = gre.tick.to_numpy(np.int64), gre.event_x.to_numpy(float), gre.event_y.to_numpy(float)
    thr = c.ev[(c.ev.event == "grenade_thrown") & (c.ev.tick < T)]
    own = c.fire.copy()
    for r in thr.itertuples():
        if not pd.isna(r.player_id) and int(r.player_id) < 10:
            own[max(0, int(r.tick) - 32):int(r.tick) + 1, int(r.player_id)] = True
    dth = c.ev[(c.ev.event == "player_death") & (c.ev.tick < T)]
    deaths = [(int(r.tick), int(r.player_id)) for r in dth.itertuples() if not pd.isna(r.player_id) and int(r.player_id) < 10]
    # projectile in view (any grenade, 16 Hz is enough)
    nade_seen = np.zeros((T, 10), dtype=bool)
    for g in flights:
        for p in range(10):
            if not c.alive[g["t_det"], p]:
                continue
            ts, vis = projectile_seen(c, g, p)
            nade_seen[ts[vis], p] = True
    for r in M.rounds.itertuples():
        res = new_motion()
        a, b = int(r.start_tick), int(min(r.end_tick, T - 2))
        for p in range(10):
            al = c.alive[a:b + 1, p]
            if al.sum() < 2:
                continue
            res["alive_s"] += al.sum() / TPS
            yaw = c.yaw[a:b + 1, p].astype(np.float64)
            x, y = c.x[a:b + 1, p].astype(np.float64), c.y[a:b + 1, p].astype(np.float64)
            vx, vy = np.nan_to_num(c.vx[a:b + 1, p]), np.nan_to_num(c.vy[a:b + 1, p])
            sp = np.hypot(vx, vy)
            cm = calm[a:b + 1, p]
            res["still_s"] += float((al & (sp < 10)).sum()) / TPS
            # yaw speed on calm ticks
            w = wrap(np.diff(yaw)) * TPS
            okw = cm[1:] & cm[:-1]
            aw = np.abs(w[okw])
            res["yaw_hist"] += np.histogram(aw, bins=np.append(YAW_BINS, 1e9))[0]
            res["calm_ticks"] += int(okw.sum())
            res["still_view"] += int((aw < 1.0).sum())
            res["calm_s"] += okw.sum() / TPS
            sig = np.flatnonzero(okw & (np.abs(w) >= YAW_REV_DPS))
            if len(sig) > 1:
                sg = np.sign(w[sig])
                res["yaw_rev"] += int(((np.diff(sig) <= YAW_REV_GAP) & (sg[1:] != sg[:-1])).sum())
            # 1 s calm windows: path / net while slow
            n = len(yaw)
            for s in range(0, n - 64, 64):
                if not cm[s:s + 65].all():
                    continue
                st = np.hypot(np.diff(x[s:s + 65]), np.diff(y[s:s + 65]))
                path = float(st.sum())
                if path >= 32 and path <= 130:
                    net = float(np.hypot(x[s + 64] - x[s], y[s + 64] - y[s]))
                    res["ratios"].append(path / max(net, 1.0))
            # velocity reversals at 16 Hz on calm moving samples
            k16 = np.arange(0, n, 4)
            mv = cm[k16] & (sp[k16] >= 40)
            res["move_s"] += mv.sum() / 16
            hx, hy = vx[k16], vy[k16]
            last = -99
            for i in np.flatnonzero(mv):
                for j in range(max(0, i - 4), i):
                    if mv[j]:
                        cosang = (hx[i] * hx[j] + hy[i] * hy[j]) / (sp[k16[i]] * sp[k16[j]])
                        if cosang < np.cos(np.radians(MOVE_REV_DEG)):
                            if i - last > 3:
                                res["move_rev"] += 1
                            last = i
                            break
            # the same reversal counts while engaged (alive, not blind, not calm: fights, peeks, ADAD)
            eg = al & ~c.blind[a:b + 1, p] & ~cm
            okw = eg[1:] & eg[:-1]
            res["eng_s"] += okw.sum() / TPS
            sig = np.flatnonzero(okw & (np.abs(w) >= YAW_REV_DPS))
            if len(sig) > 1:
                sg = np.sign(w[sig])
                res["eng_yaw_rev"] += int(((np.diff(sig) <= YAW_REV_GAP) & (sg[1:] != sg[:-1])).sum())
            mv = eg[k16] & (sp[k16] >= 40)
            res["eng_move_s"] += mv.sum() / 16
            last = -99
            for i in np.flatnonzero(mv):
                for j in range(max(0, i - 4), i):
                    if mv[j]:
                        cosang = (hx[i] * hx[j] + hy[i] * hy[j]) / (sp[k16[i]] * sp[k16[j]])
                        if cosang < np.cos(np.radians(MOVE_REV_DEG)):
                            if i - last > 3:
                                res["eng_move_rev"] += 1
                            last = i
                            break
            # big turns
            if n > BIG_TURN_TICKS + 1:
                d32 = np.abs(wrap(yaw[BIG_TURN_TICKS:] - yaw[:-BIG_TURN_TICKS]))
                okb = al[BIG_TURN_TICKS:] & al[:-BIG_TURN_TICKS]
                big = (d32 > BIG_TURN_DEG) & okb
                starts, ends = C.find_runs(big)
                for i0, i1 in zip(starts, ends):
                    t0, t1 = a + i0, a + i1 - 1 + BIG_TURN_TICKS
                    res["turns"][turn_cause(c, p, t0, t1, a, seen, heard, hurt, nade_seen, own, g_t, g_x, g_y, deaths, M)] += 1
        done(r, res)
        # wall facing at 8 Hz (alive, not blind)
    for r in M.rounds.itertuples():
        ts = np.arange(int(r.start_tick), int(min(r.end_tick, T - 1)) + 1, 8)
        tt = np.repeat(ts, 10)
        pp = np.tile(np.arange(10), len(ts))
        ok = c.alive[tt, pp] & ~c.blind[tt, pp]
        tt, pp = tt[ok], pp[ok]
        if not len(tt):
            continue
        res = new_motion()
        eye = np.stack([c.x[tt, pp], c.y[tt, pp], c.eyez[tt, pp]], -1).astype(np.float64)
        yr = np.radians(c.yaw[tt, pp].astype(np.float64))
        end = eye + np.stack([np.cos(yr) * 150, np.sin(yr) * 150, np.zeros_like(yr)], -1)
        wall = ~K.los_many(eye, end, threads=1)
        still = c.speed[tt, pp] < 10
        res["wall"][0] += int(wall.sum()); res["wall"][1] += len(wall)
        res["wall_still"][0] += int((wall & still).sum()); res["wall_still"][1] += int(still.sum())
        done(r, res)
    return groups


def new_motion():
    return {"yaw_hist": np.zeros(len(YAW_BINS), dtype=np.int64), "calm_s": 0.0, "yaw_rev": 0, "alive_s": 0.0,
            "still_view": 0, "calm_ticks": 0, "ratios": [], "move_rev": 0, "move_s": 0.0, "still_s": 0.0,
            "turns": {k: 0 for k in CAUSES}, "wall": [0, 0], "wall_still": [0, 0],
            "eng_s": 0.0, "eng_yaw_rev": 0, "eng_move_s": 0.0, "eng_move_rev": 0}


def add_motion(tot, res):
    for k, v in res.items():
        if k == "turns":
            for c_, n in v.items():
                tot[k][c_] += n
        elif k == "ratios":
            tot[k] += v
        elif k in ("wall", "wall_still"):
            tot[k][0] += v[0]; tot[k][1] += v[1]
        else:
            tot[k] = tot[k] + v


def turn_cause(c, p, t0, t1, a, seen, heard, hurt, nade_seen, own, g_t, g_x, g_y, deaths, M):
    lo, hi = max(a, t0 - 2 * TPS), min(M.T - 1, t1 + 16)
    if seen[lo:hi + 1, p].any():
        return "enemy_seen"
    if heard[lo:hi + 1, p].any():
        return "enemy_heard"
    if hurt[lo:hi + 1, p].any():
        return "hurt"
    if nade_seen[lo:hi + 1, p].any():
        return "grenade"
    m = (g_t >= lo) & (g_t <= hi)
    if m.any() and np.any(np.hypot(g_x[m] - c.x[t0, p], g_y[m] - c.y[t0, p]) < 2000):
        return "grenade"
    for (td, v) in deaths:
        if t0 - 3 * TPS <= td <= hi and v != p and M.team[td, v] == M.team[td, p] and np.hypot(c.x[td - 1, v] - c.x[t0, p], c.y[td - 1, v] - c.y[t0, p]) < 2000:
            return "teammate_death"
    if own[lo:hi + 1, p].any():
        return "own_action"
    i, j = max(a, t0 - 8), min(M.T - 1, t1 + 8)
    s0, s1 = c.speed[i, p], c.speed[j, p]
    if s0 >= 80 and s1 >= 80:
        h0 = np.degrees(np.arctan2(c.vy[i, p], c.vx[i, p]))
        h1 = np.degrees(np.arctan2(c.vy[j, p], c.vx[j, p]))
        if abs(wrap(h1 - h0)) > 45:
            return "path_corner"
    if t0 - a < 3 * TPS:
        return "round_start"
    return "none"


def extract(mid, split):
    t = time.time()
    c = Ctx(mid, split)
    seen = seen_16(c)
    heard = heard_mask(c)
    flights = throws_and_flights(c)
    fbr = C.full_buy_flags(mid, c.M.rounds)
    rid = c.M.rounds.round_idx.to_numpy()
    fb_at = lambda tick: bool(fbr[int(rid[c.M.rnd[int(tick)]])]) if c.M.rnd[int(tick)] >= 0 else False
    fl, nd = flash_records(c, flights, seen), nade_records(c, flights)
    for r in fl:
        r["fb"] = fb_at(int(r["fid"].split(":")[1]))
    for r in nd:
        r["fb"] = fb_at(r["td"])
    out = {"match": mid, "split": split, "rounds": len(c.M.rounds), "round_ids": [int(x) for x in rid],
           "rounds_full_buy": int(sum(fbr.values())),
           "flash": fl, "nades": nd,
           "motion": motion_metrics(c, seen, heard, flights),
           "flights": [{"kind": g["kind"], "fb": fb_at(g["t_det"]), "flight": (g["t_det"] - g["t_rel"]) / TPS, "dist": float(np.hypot(*(g["det"][:2] - g["p0"][:2]))),
                        "vz0": float(g["v0"][2]), "vh0": float(np.hypot(*g["v0"][:2]))} for g in flights],
           "sec": time.time() - t}
    return out


def _job(args):
    mid, split, cache, no_cache = args
    cf = cache / f"{mid}.pkl"
    if cf.exists() and not no_cache:
        d = pickle.loads(cf.read_bytes())
        # another extraction version or another round population (loader change): rebuild
        if d.get("_v") == VERSION and d.get("round_ids") == [int(r) for r in C.valid_rounds(mid).round_idx]:
            return d
    d = extract(mid, split)
    d["_v"] = VERSION
    cf.write_bytes(pickle.dumps(d))
    return d


# ---------------------------------------------------------------- summary
def q(x, qs=(10, 25, 50, 75, 90), nd=3):
    x = np.asarray([v for v in x if v is not None and np.isfinite(v)], dtype=float)
    if not len(x):
        return {"n": 0}
    v = np.percentile(x, qs)
    o = {f"p{k}": round(float(a), nd) for k, a in zip(qs, v)}
    o["mean"] = round(float(x.mean()), nd)
    o["n"] = int(len(x))
    return o


def hist_quant(hist, qs=(50, 75, 90, 95, 99)):
    cs = np.cumsum(hist)
    tot = cs[-1]
    edges = np.append(YAW_BINS, YAW_BINS[-1])
    out = {}
    for k in qs:
        i = int(np.searchsorted(cs, tot * k / 100.0))
        out[f"p{k}"] = round(float(edges[min(i, len(edges) - 1)]), 2)
    return out


VIS_BINS = [(None, None, "never"), (0.0, 0.25, "0-0.25"), (0.25, 0.5, "0.25-0.5"), (0.5, 0.75, "0.5-0.75"), (0.75, 1.0, "0.75-1"),
            (1.0, 1.25, "1-1.25"), (1.25, 9.0, "1.25+")]
QK = (2, 10, 25, 50, 75, 90, 98)     # quantile knots stored for the simulator's quantile functions


def curve(recs, key="vis_s", flag="turned_full"):
    out = []
    for lo, hi, lab in VIS_BINS:
        s = [r for r in recs if (r[key] is None if lo is None else (r[key] is not None and lo <= r[key] < hi))]
        out.append({"bin": lab, "n": len(s), "turned": round(float(np.mean([r[flag] for r in s])), 4) if s else None})
    return out


def knots(x):
    x = np.asarray([v for v in x if v is not None and np.isfinite(v)], dtype=float)
    return {f"p{k}": round(float(v), 4) for k, v in zip(QK, np.percentile(x, QK))} | {"n": int(len(x))} if len(x) else {"n": 0}


def fit_binary(V, turned, b=None, delta=0.1):
    """Maximum likelihood of P(turned) = tol(b) x F(V - delta): F a lognormal reaction delay (perception -> the
    earliest the player can start), tol a logistic CDF in b (the predicted blind seconds; omitted when b is None).
    Returns the parameters, the negative log-likelihood and the fitted probabilities."""
    from scipy.optimize import minimize
    from scipy.stats import norm
    V, T = np.asarray(V, float), np.asarray(turned, bool)
    bb = None if b is None else np.asarray(b, float)

    def P(x):
        p = norm.cdf((np.log(np.maximum(V - delta, 1e-3)) - x[0]) / np.exp(x[1]))
        if bb is not None:
            p = p / (1 + np.exp(-(bb - x[2]) / np.exp(x[3])))
        return np.clip(p, 1e-9, 1 - 1e-9)

    def nll(x):
        p = P(x)
        return -float(np.sum(np.where(T, np.log(p), np.log(1 - p))))
    best = None
    starts = [[np.log(0.6), np.log(0.5)], [np.log(1.0), np.log(0.8)], [np.log(0.4), np.log(0.3)]]
    for x0 in starts:
        if bb is not None:
            x0 = x0 + [3.0, np.log(0.6)]
        r = minimize(nll, x0, method="Nelder-Mead", options={"maxiter": 20000, "xatol": 1e-7, "fatol": 1e-7})
        if best is None or r.fun < best.fun:
            best = r
    x = best.x
    out = {"reaction_s": {"dist": "lognormal", "median": round(float(np.exp(x[0])), 4), "sigma": round(float(np.exp(x[1])), 4)},
           "delta_s": delta, "n": int(len(V)), "nll": round(float(best.fun), 2)}
    if bb is not None:
        out["tolerance_blind_s"] = {"dist": "logistic", "a": round(float(x[2]), 4), "s": round(float(np.exp(x[3])), 4)}
    return out, P(x)


def fit_table(groups, T, P):
    rows = []
    for lab, m in groups:
        if m.sum():
            rows.append({"bin": lab, "n": int(m.sum()), "observed": round(float(T[m].mean()), 4), "fitted": round(float(P[m].mean()), 4)})
    return rows


def flash_mechanism(fr):
    """Fit the look-away mechanism on players not in a fight, with LOS to the pop point that was in their view when
    they perceived the flash: enemies perceive it by seeing the projectile, the thrower's teammates by the call at
    the release (85% of the teammates who never saw the projectile still turned away)."""
    rows = []
    for r in fr:
        if r["engaged"] or not r["los"] or not r["fov_ref"]:
            continue
        if r["rel"] == "enemy":
            if r["vis_s"] is None:
                continue
            rows.append(("sight", r["vis_s"], r["b_ref"], r["turned_full"], r.get("onset_s")))
        elif r["rel"] == "team":
            rows.append(("call", r["flight"], r["b_ref"], r["turned_full"], r.get("onset_s")))
    ch = np.array([q[0] for q in rows])
    V = np.array([q[1] for q in rows]); b = np.array([q[2] for q in rows]); T = np.array([q[3] for q in rows])
    fit, P = fit_binary(V, T, b)
    vb = [(f"{lo}-{hi}", (ch == "sight") & (V >= lo) & (V < hi)) for lo, hi in ((0, .25), (.25, .5), (.5, .75), (.75, 1), (1, 1.25), (1.25, 1.7))]
    bbins = [(f"{c} {lo}-{hi}", (ch == c) & (b >= lo) & (b < hi)) for c in ("sight", "call") for lo, hi in ((0, 2.5), (2.5, 3.25), (3.25, 3.75), (3.75, 4.25), (4.25, 6))]
    fit["fit_by_visible_s"] = fit_table(vb, T, P)
    fit["fit_by_predicted_blind_s"] = fit_table(bbins, T, P)
    fit["fit_by_channel"] = fit_table([("sight (enemies)", ch == "sight"), ("call (thrower's teammates)", ch == "call")], T, P)
    # when early perceivers start the turn: time before the pop
    fit["lead_before_pop_s"] = knots([q[4] for q in rows if q[3] and q[4] is not None and q[1] >= 1.2])
    return fit


def thrower_mechanism(fr):
    """The thrower of a flash knows when it pops: no perception or reaction delay. He turns away when the blind time
    he would get with the view he had at the release exceeds his tolerance (logistic, fitted here on the throwers not
    in a fight with LOS to their own pop point); the turn starts the measured lead before the pop."""
    from scipy.optimize import minimize
    s = [r for r in fr if r["rel"] == "self" and r["los"] and not r["engaged"]]
    b = np.array([r["b_ref"] for r in s], float)
    T = np.array([r["turned_full"] for r in s], bool)

    def P(x):
        return np.clip(1 / (1 + np.exp(-(b - x[0]) / np.exp(x[1]))), 1e-9, 1 - 1e-9)

    def nll(x):
        p = P(x)
        return -float(np.sum(np.where(T, np.log(p), np.log(1 - p))))
    best = min((minimize(nll, x0, method="Nelder-Mead", options={"maxiter": 20000, "xatol": 1e-7, "fatol": 1e-7})
                for x0 in ([3.0, np.log(0.6)], [1.5, np.log(2.0)])), key=lambda r: r.fun)
    out = {"n": int(len(s)), "turned_share": round(float(T.mean()), 4) if len(s) else None,
           "tolerance_blind_s": {"dist": "logistic", "a": round(float(best.x[0]), 4), "s": round(float(np.exp(best.x[1])), 4)},
           "nll": round(float(best.fun), 2)}
    Pf = P(best.x)
    out["fit_by_predicted_blind_s"] = fit_table([(f"{lo}-{hi}", (b >= lo) & (b < hi)) for lo, hi in ((0, 2.5), (2.5, 3.25), (3.25, 3.75), (3.75, 4.25), (4.25, 6))], T, Pf)
    tw = [r for r in s if r["turned_full"] and r.get("onset_s") is not None]
    out["lead_before_pop_s"] = knots([r["onset_s"] for r in tw])
    out["blind_s"] = {k: q([r["blind"] for r in s if (r["turned_full"] == (k == "turned")) and r["blind"] > 0]) for k in ("turned", "not_turned")}
    return out


def dodge_mechanism(nr):
    """Molotov / HE: enemies within reach who saw the projectile; 'stepped' = a step away from the landing point
    (radial speed >= 100 u/s for 1/8 s) that starts after the first sighting."""
    s = [r for r in nr if r["rel"] == "enemy" and r["vis_s"] is not None]
    V = np.array([r["vis_s"] for r in s]); T = np.array([r.get("react_s") is not None and r["react_s"] >= 0 for r in s])
    fit, P = fit_binary(V, T, None, delta=0.125)
    fit["fit_by_visible_s"] = fit_table([(f"{lo}-{hi}", (V >= lo) & (V < hi)) for lo, hi in ((0, .25), (.25, .5), (.5, .75), (.75, 1), (1, 1.5), (1.5, 2.5))], T, P)
    return fit


def group_data(data, group):
    """The per-match samples of one reference group: the motion sums of that group and the flash / grenade records of
    its rounds."""
    if group == "all":
        return [dict(d, motion=d["motion"]["all"]) for d in data]
    return [dict(d, motion=d["motion"][group], flash=[r for r in d["flash"] if r["fb"]], nades=[r for r in d["nades"] if r["fb"]],
                 flights=[g for g in d["flights"] if g["fb"]]) for d in data]


def summarize(data):
    out = {"version": 1, "source": "cs2bot/stats/build_behaviour.py (40 annotated 1k matches, train/val/test, 64 Hz)"}
    # ---- movement and view
    mo = [d["motion"] for d in data]
    yh = np.sum([m["yaw_hist"] for m in mo], axis=0)
    calm_s = sum(m["calm_s"] for m in mo)
    alive_s = sum(m["alive_s"] for m in mo)
    turns = {k: sum(m["turns"][k] for m in mo) for k in CAUSES}
    nturn = sum(turns.values())
    ratios = np.concatenate([np.asarray(m["ratios"], dtype=float) for m in mo])
    wall = np.sum([m["wall"] for m in mo], axis=0)
    wst = np.sum([m["wall_still"] for m in mo], axis=0)
    out["motion"] = {
        "alive_s": round(alive_s, 1), "calm_s": round(calm_s, 1),
        "still_share": round(sum(m["still_s"] for m in mo) / alive_s, 4),
        "yaw_speed_calm_dps": hist_quant(yh),
        "view_still_share_calm": round(sum(m["still_view"] for m in mo) / max(1, sum(m["calm_ticks"] for m in mo)), 4),
        "yaw_reversals_per_s_calm": round(sum(m["yaw_rev"] for m in mo) / calm_s, 4),
        "slow_path_over_net": {**q(ratios, nd=3), "share_over_2": round(float((ratios > 2).mean()), 4)},
        "move_reversals_per_moving_s": round(sum(m["move_rev"] for m in mo) / max(1e-9, sum(m["move_s"] for m in mo)), 4),
        "moving_s_calm": round(sum(m["move_s"] for m in mo), 1),
        "engaged_s": round(sum(m["eng_s"] for m in mo), 1),
        "yaw_reversals_per_s_engaged": round(sum(m["eng_yaw_rev"] for m in mo) / max(1e-9, sum(m["eng_s"] for m in mo)), 4),
        "move_reversals_per_moving_s_engaged": round(sum(m["eng_move_rev"] for m in mo) / max(1e-9, sum(m["eng_move_s"] for m in mo)), 4),
        "big_turns_per_min": round(nturn / (alive_s / 60), 3),
        "unexplained_big_turns_per_min": round(turns["none"] / (alive_s / 60), 4),
        "big_turn_causes": {k: round(v / max(1, nturn), 4) for k, v in turns.items()},
        "big_turns_n": nturn,
        "wall_150_share": round(float(wall[0] / max(1, wall[1])), 4),
        "wall_150_share_still": round(float(wst[0] / max(1, wst[1])), 4),
        "wall_samples": int(wall[1]),
    }
    # ---- flash reactions
    fr = [r for d in data for r in d["flash"] if not r.get("count") and r["rel"] != "self" and not r.get("far")]
    sel = [r for r in fr if r["los"]]
    F = out["flash"] = {"records": len(fr), "with_los": len(sel)}
    # the simple metric: of the players with LOS to the pop point (within 2000 u), the share who turned >= 60 deg away
    # in the last 1 s before the pop
    F["turned_away_share"] = {rel: {"share": round(float(np.mean([r["turned"] for r in sel if r["rel"] == rel])), 4),
                                    "n": sum(1 for r in sel if r["rel"] == rel)} for rel in ("team", "enemy")}
    # the mechanism curve: pop point in LOS and in view when perceived; turned >= 60 deg away over the whole flight,
    # by how long the projectile had been visible before the pop
    crit = [r for r in sel if r["fov_ref"]]
    F["turn_curve"] = {rel: curve([r for r in crit if r["rel"] == rel]) for rel in ("team", "enemy")}
    F["turn_curve"]["all"] = curve(crit)
    F["turn_curve_not_engaged"] = {rel: curve([r for r in crit if r["rel"] == rel and not r["engaged"]]) for rel in ("team", "enemy")}
    tw = [r for r in crit if r["turned_full"] and r.get("amount") is not None]
    F["theta_after_turn_deg"] = knots([r["th_peak"] for r in tw])
    F["turn_amount_deg"] = knots([r["amount"] for r in tw])
    F["turn_dur90_s"] = knots([r["dur90"] for r in tw])
    F["turn_peak_speed_dps"] = knots([r["peak_speed"] for r in tw])
    F["turn_back_after_pop_s"] = knots([r["back_s"] for r in tw if r.get("back_s") is not None])
    F["turn_back_share_within_2s"] = round(float(np.mean([r.get("back_s") is not None for r in tw])), 4) if tw else None
    F["turned_without_seeing"] = {rel: {"share": round(float(np.mean([r["turned_full"] for r in crit if r["vis_s"] is None and r["rel"] == rel])), 4),
                                        "n": sum(1 for r in crit if r["vis_s"] is None and r["rel"] == rel)} for rel in ("team", "enemy")}
    # chance level: the same 'turned away' measure 3 s before the release (no flash in the air), same players and pop point
    F["placebo_turned_share"] = {rel: {"share": round(float(np.mean([r["placebo"] for r in crit if r["rel"] == rel and r.get("placebo") is not None])), 4),
                                       "n": sum(1 for r in crit if r["rel"] == rel and r.get("placebo") is not None)} for rel in ("team", "enemy")}
    F["placebo_turned_share_never_seen"] = round(float(np.mean([r["placebo"] for r in crit if r["vis_s"] is None and r.get("placebo") is not None])), 4)
    F["blind_s"] = {k: q([r["blind"] for r in crit if (r["turned_full"] == (k == "turned")) and r["blind"] > 0]) for k in ("turned", "not_turned")}
    F["engaged_share"] = round(float(np.mean([r["engaged"] for r in crit])), 4) if crit else None
    F["flight_s"] = q([g["flight"] for d in data for g in d["flights"] if g["kind"] == "flash"])
    F["mechanism"] = flash_mechanism(fr)
    F["thrower"] = thrower_mechanism([r for d in data for r in d["flash"] if not r.get("count") and not r.get("far")])
    # players blinded (>= 0.1 s) per flash by the thrower's side, from flash_duration in the states (all 40 matches;
    # utility.json counts player_blind events, which exist in 6 of the 40 matches, so its per-flash rates are ~5x low)
    cr = [r for d in data for r in d["flash"] if r.get("count")]
    F["blinded_per_flash"] = {rel: {side: round(float(np.mean([r[rel] for r in cr if r["tside"] == side])), 4) for side in SIDES} for rel in ("enemy", "team", "self")}
    F["blinded_per_flash"]["flashes"] = {side: sum(1 for r in cr if r["tside"] == side) for side in SIDES}
    # ---- molotov / HE dodges
    nr = [r for d in data for r in d["nades"] if r["rel"] != "self"]
    out["dodge"] = {}
    for kind in ("molotov", "he"):
        s = [r for r in nr if r["kind"] == kind]
        mv = [r for r in s if r["speed0"] >= 100]
        st = [r for r in s if r["speed0"] < 100]
        sh = lambda a: round(float(np.mean([r["out"] for r in a])), 4) if a else None
        out["dodge"][kind] = {"n": len(s), "out_share_by_vis": curve(s, flag="out"),
                              "stepped_after_seeing_by_vis": curve([dict(r, st=r.get("react_s") is not None and r["react_s"] >= 0) for r in s], flag="st"),
                              "flight_s": q([r["flight"] for r in s]),
                              # moving (>= 100 u/s) when the grenade left the hand, and out of reach at the landing by that
                              "moving_share": round(float(np.mean([r["speed0"] >= 100 for r in s])), 4) if s else None,
                              "out_share": sh(s), "out_share_moving": sh(mv), "out_share_still": sh(st)}
    out["dodge"]["mechanism"] = dodge_mechanism(nr)
    out["definitions"] = __doc__.strip().split("\n\n", 2)[2]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--out", default=str(C.OUT_DIR / "behaviour.json"))
    ap.add_argument("--records", default=None, help="also dump the flash / dodge records (JSON) for analysis")
    args = ap.parse_args()
    cache = C.PROC / "behaviour"
    cache.mkdir(parents=True, exist_ok=True)
    ms = C.matches(False, args.limit)
    t0 = time.time()
    jobs = [(r.match_id, r.split, cache, args.no_cache) for r in ms.itertuples()]
    with Pool(args.jobs) as pool:
        data = []
        for k, d in enumerate(pool.imap(_job, jobs)):
            data.append(d)
            print(f"[{k + 1}/{len(jobs)}] {d['match']} {d['split']} rounds={d['rounds']} flashes={len(d['flash'])} {d['sec']:.0f}s ({time.time() - t0:.0f}s)", flush=True)
    out = summarize(group_data(data, "all"))
    # the comparison blocks on the full-buy rounds (common.full_buy_flags); the fitted mechanisms stay those of 'all'
    fb = summarize(group_data(data, "full_buy"))
    fb["flash"].pop("mechanism", None)
    fb["dodge"].pop("mechanism", None)
    out["groups"] = {"full_buy": {"rounds": sum(d["rounds_full_buy"] for d in data), "motion": fb["motion"], "flash": fb["flash"], "dodge": fb["dodge"]}}
    out["meta"] = {"matches": len(data), "rounds": sum(d["rounds"] for d in data),
                   "rounds_by_split": {sp: sum(d["rounds"] for d in data if d["split"] == sp) for sp in ("train", "val", "test")}}
    out.update(ATTRIBUTION)
    if args.records:
        with open(args.records, "w") as f:
            json.dump({"flash": [r for d in data for r in d["flash"]], "nades": [r for d in data for r in d["nades"]]}, f)
    with open(args.out, "w") as f:
        json.dump(out, f, indent=1)
    print(json.dumps({k: v for k, v in out.items() if k != "definitions"}, indent=1)[:6000])
    print("wrote", args.out, f"{time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
