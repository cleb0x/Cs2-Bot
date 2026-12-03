"""Build web/data/stats/aim.json: the pros' aim mechanism measured from 64 Hz view angles, plus the
validation of the simulator's ballistics (web/js/sim/ballistics.js) on real pro shots.

    python -m cs2bot.stats.build_aim [--limit N] [--no-cache] [--no-node]

1. Per match (40 annotated matches, cached in $CS2_PROCESSED/stats/aim_v3/<match>.pkl, cs2bot/paths.py):
   - every gun shot with the shooter's eye, view angles around the shot tick, movement state, the shot history
     (recoil / accuracy state) and every player near the line of fire, plus the hurts it caused (victim, hitgroup;
     a hurt is the shot's when it carries the weapon id of that shot's hurts, measure.hurt_weapon_id);
   - every appearance (an enemy becomes visible after >= 0.5 s unseen, the visibility rule of build_combat.py)
     with the angular error of the crosshair to the enemy's head and chest centre for 1.5 s, the shots fired and
     their hits.
2. The aim mechanism is measured on the appearances (reaction delay before the crosshair moves, flick amplitude,
   duration, peak speed and endpoint error, corrective submovements, tracking lag, hold noise, crosshair error
   and aim height at the shots, spray pull-down) and fitted to a compact controller.
3. The shots are written to $CS2_PROCESSED/stats/aim_v3/shots.json and replayed through the
   canonical ballistics.js by `node tools/aim_ballistics.mjs` (Monte Carlo over the spread); its calibration
   (predicted vs actual hit rate) and the measured recoil compensation are merged into aim.json.
Method of every number: docs/SIM.md "Aim" and the `notes` block of aim.json.
"""
from __future__ import annotations

import argparse
import json
import os
import pickle
import subprocess
import time
from multiprocessing import Pool

import numpy as np

from . import common as C
from . import measure as Ms
from . import aim_measure as A
from . import aim_engaged as AE
from .build_combat import load_vis, pick_targets, active_max_speed, GAP_FRAMES, PREFIRE_TICKS
from .common import CATS, GUN_CATS, WEAPONS, TPS
from cs2bot.attribution import ATTRIBUTION

# Geometry shared with web/js/sim/ballistics.js (the Node validation checks that they agree).
EYE_STAND, EYE_DUCK = 64.06, 46.04       # view offset standing / fully crouched (duck_amount 1)
HEAD_Z, CHEST_Z, CROUCH_DROP = 66.0, 48.0, 18.0   # head / chest hitbox centre above the feet, drop when crouched
PRE, POST = 8, 96                        # appearance window: 8 ticks before to 1.5 s after
CONE_EXPORT_DEG = 25.0                   # shots exported for the ballistic replay: some enemy within 25 deg
HIST_TICKS = 128                         # shot history kept for the accuracy / recoil state (2 s)
HG = ["generic", "head", "neck", "chest", "stomach", "left_arm", "right_arm", "left_leg", "right_leg"]
HG_CODE = {g: i for i, g in enumerate(HG)}
SPLIT_CODE = {"train": 0, "val": 1, "test": 2}
ROOT = C.ROOT
# v2: the victim of a killing shot is kept (he is dead in the state of the shot tick), hits carry a killed flag and the
# appearance windows carry the own velocity, keys and fire button (aim_engaged.py); v3: a hurt is joined to a shot by
# the weapon id the shot's hurts carry (measure.hurt_weapon_id: the M4A1-S, USP-S, MP5-SD and R8 hurts carry the id of
# the M4A4, P2000, MP7 and Deagle; until v2 every hit of those guns was a miss). Each pickle stores its version and is
# re-extracted when it differs.
CACHE_VERSION = 3
CACHE = C.PROC / f"aim_v{CACHE_VERSION}"


def eye_z(z, duck):
    return z + EYE_STAND - (EYE_STAND - EYE_DUCK) * np.clip(np.nan_to_num(duck), 0, 1)


def head_z(z, duck):
    return z + HEAD_Z - CROUCH_DROP * np.clip(np.nan_to_num(duck), 0, 1)


def chest_z(z, duck):
    return z + CHEST_Z - CROUCH_DROP * np.clip(np.nan_to_num(duck), 0, 1)


# ------------------------------------------------------------------ extraction
def extract(args):
    match_id, split = args
    M = C.Match(match_id, split)
    vis = load_vis(match_id, M)
    if vis is None:
        return None
    F, K, V = vis
    a = M.a
    # ---- shots
    fe = M.ev("weapon_fire")
    fe = fe[fe.player_id.notna() & (fe.player_id < 10)]
    tick = fe.tick.to_numpy().astype(np.int64)
    att = fe.player_id.to_numpy().astype(np.int64)
    wid = fe.weapon_id.fillna(0).to_numpy().astype(np.int64)
    keep = WEAPONS.is_gun[np.clip(wid, 0, 1023)] & a["player_alive"][tick, att] & (tick >= 3) & (tick + 2 < M.T)
    tick, att, wid = tick[keep], att[keep], wid[keep]
    o = np.lexsort((tick, att))
    tick, att, wid = tick[o], att[o], wid[o]
    hu = M.ev("player_hurt")
    hu = hu[hu.attacker_id.notna() & (hu.attacker_id < 10) & (hu.player_id < 10)]
    h_att = hu.attacker_id.astype(int).to_numpy()
    h_tick = hu.tick.to_numpy().astype(np.int64)
    h_wid = hu.weapon_id.fillna(0).astype(int).to_numpy()
    h_vic = hu.player_id.astype(int).to_numpy()
    h_hg = np.array([HG_CODE.get(str(g), 0) for g in hu.hitgroup.fillna("generic")], dtype=np.int8)
    h_dmg = hu.dmg_health.fillna(0).astype(int).to_numpy()
    h_pen = hu.penetrated.fillna(0).astype(int).to_numpy() if "penetrated" in hu else np.zeros(len(hu), int)
    # the shot of each hurt: the attacker's latest shot within 4 ticks whose hurts carry the hurt's weapon id
    h_shot = Ms.attribute_hurts(att, tick, wid, h_att, h_tick, h_wid)
    hits_of = {}
    for j in np.flatnonzero(h_shot >= 0):
        # killed: the victim is dead in the state of the hurt's tick
        killed = int(not a["player_alive"][min(int(h_tick[j]), M.T - 1), int(h_vic[j])])
        hits_of.setdefault(int(h_shot[j]), []).append((int(h_vic[j]), int(h_hg[j]), int(h_dmg[j]), int(h_pen[j]), killed))
    ht, cdist, cen, cang = pick_targets(M, V, F, att, tick)
    side = M.team[tick, att]
    duck = np.nan_to_num(a["duck_amount"][tick, att])
    ex, ey, ez = a["pos_x"][tick, att], a["pos_y"][tick, att], eye_z(a["pos_z"][tick, att], duck)
    yaw, pitch = a["yaw"][tick, att], a["pitch"][tick, att]
    # angle from the view to every player's chest (export filter)
    px, py = a["pos_x"][tick], a["pos_y"][tick]
    pcz = chest_z(a["pos_z"][tick], a["duck_amount"][tick])
    ang = Ms.view_angle(yaw[:, None], pitch[:, None], px - ex[:, None], py - ey[:, None], pcz - ez[:, None])
    # players alive before the shot: the victim of a killing shot is already dead in the state of the shot tick
    alive = a["player_alive"][tick - 1]
    enemy = (M.team[tick] != side[:, None]) & (M.team[tick] >= 0) & alive
    near = np.where(alive, ang, np.inf)
    near[np.arange(len(tick)), att] = np.inf
    en_min = np.where(enemy, ang, np.inf).min(1) if len(tick) else np.zeros(0)
    shots = []
    for i in range(len(tick)):
        if not (en_min[i] <= CONE_EXPORT_DEG or i in hits_of):
            continue
        t, p, w = int(tick[i]), int(att[i]), int(wid[i])
        # shot history of this life and weapon (ticks before this shot, newest first)
        hist = []
        j = i - 1
        while j >= 0 and att[j] == p and wid[j] == w and t - tick[j] <= HIST_TICKS:
            hist.append(int(t - tick[j]))
            j -= 1
        pl = []
        for q in range(10):
            if q == p or not alive[i, q] or M.team[t, q] < 0:
                continue
            if not (near[i, q] <= CONE_EXPORT_DEG + 10 or any(h[0] == q for h in hits_of.get(i, []))):
                continue
            pl.append([q, int(M.team[t, q] == side[i]), round(float(a["pos_x"][t, q]), 2), round(float(a["pos_y"][t, q]), 2),
                       round(float(a["pos_z"][t, q]), 2), round(float(np.nan_to_num(a["duck_amount"][t, q])), 3),
                       round(float(a["yaw"][t, q]), 2), round(float(a["vel_x"][t, q]), 1), round(float(a["vel_y"][t, q]), 1)])
        shots.append(dict(
            t=t, p=p, w=w, side=int(side[i]),
            eye=[round(float(ex[i]), 2), round(float(ey[i]), 2), round(float(ez[i]), 2)], duck=round(float(duck[i]), 3),
            yaw=[round(float(a["yaw"][t + k, p]), 4) for k in (-2, -1, 0, 1)],
            pitch=[round(float(a["pitch"][t + k, p]), 4) for k in (-2, -1, 0, 1)],
            vel=[round(float(a["vel_x"][t, p]), 1), round(float(a["vel_y"][t, p]), 1), round(float(a["vel_z"][t, p]), 1)],
            ground=int(a["grounded"][t, p]), scoped=[int(a["is_scoped"][t - 1, p]), int(a["is_scoped"][t, p])], walk=int(a["walk"][t, p]),
            hist=hist, pl=pl, hits=hits_of.get(i, []),
            tgt=int(cen[i]) if ht[i] else -1, tdist=round(float(cdist[i]), 1) if ht[i] else None,
        ))
    # ---- appearances: crosshair error time series
    fire_by = {p: np.sort(tick[att == p]) for p in range(10)}
    shot_idx = {(int(att[i]), int(tick[i])): i for i in range(len(tick))}
    eng = []
    for _, r in M.rounds.iterrows():
        s0, e0 = int(r.start_tick), int(r.end_tick)
        fr = np.flatnonzero(F[s0:e0 + 1]) + s0
        if len(fr) < 40:
            continue
        for p in range(10):
            sd = M.team[s0, p]
            if sd < 0:
                continue
            known = K[fr, p]
            for e in range(10):
                if M.team[s0, e] == sd or M.team[s0, e] < 0:
                    continue
                vis_pe = V[fr, p, e]
                if not vis_pe.any():
                    continue
                for fi in Ms.appearances(vis_pe, known, GAP_FRAMES):
                    t0 = int(fr[fi])
                    if not (a["player_alive"][t0, p] and a["player_alive"][t0, e]) or t0 - PRE < s0:
                        continue
                    ks = np.arange(t0 - PRE, min(t0 + POST, e0) + 1)
                    alive_both = a["player_alive"][ks, p] & a["player_alive"][ks, e]
                    dp = np.nan_to_num(a["duck_amount"][ks, p])
                    de_ = np.nan_to_num(a["duck_amount"][ks, e])
                    exx, eyy, ezz = a["pos_x"][ks, p], a["pos_y"][ks, p], eye_z(a["pos_z"][ks, p], dp)
                    tx, ty, tz = a["pos_x"][ks, e], a["pos_y"][ks, e], a["pos_z"][ks, e]
                    hy, hp = A.angles_to(exx, eyy, ezz, tx, ty, head_z(tz, de_))
                    cy, cp = A.angles_to(exx, eyy, ezz, tx, ty, chest_z(tz, de_))
                    vf = np.where(F[ks], ks, ks - 1)
                    visk = V[np.clip(vf, 0, M.T - 1), p, e]
                    ft = fire_by[p]
                    lo, hi = np.searchsorted(ft, ks[0]), np.searchsorted(ft, ks[-1], side="right")
                    shot = np.zeros(len(ks), dtype=np.int8)       # 1 = shot, 2 = shot that hurt this enemy
                    hg = np.zeros(len(ks), dtype=np.int8)
                    for st in ft[lo:hi]:
                        k = int(st - ks[0])
                        shot[k] = 1
                        for (v_, g_, d_, pen_, kill_) in hits_of.get(shot_idx.get((p, int(st)), -1), []):
                            if v_ == e:
                                shot[k] = 2
                                hg[k] = g_
                    w0 = int(a["active_weapon_id"][t0, p])
                    eng.append(dict(
                        p=p, e=e, t0=t0, team=int(sd), wid=w0, cat=int(WEAPONS.cats_of(w0)),
                        prefired=bool(Ms.any_in(ft, t0 - PREFIRE_TICKS, t0)),
                        moving0=bool(np.hypot(a["vel_x"][t0, p], a["vel_y"][t0, p]) > 0.34 * float(active_max_speed(np.array(w0), a["is_scoped"][t0, p]))),
                        yaw=a["yaw"][ks, p].astype(np.float32), pitch=a["pitch"][ks, p].astype(np.float32),
                        hy=hy.astype(np.float32), hp=hp.astype(np.float32), cy=cy.astype(np.float32), cp=cp.astype(np.float32),
                        dist=np.hypot(tx - exx, ty - eyy).astype(np.float32),
                        spd=np.hypot(a["vel_x"][ks, p], a["vel_y"][ks, p]).astype(np.float32),
                        tspd=np.hypot(a["vel_x"][ks, e], a["vel_y"][ks, e]).astype(np.float32),
                        tduck=de_.astype(np.float32), vis=visk, alive=alive_both, shot=shot, hg=hg,
                        vx=a["vel_x"][ks, p].astype(np.float32), vy=a["vel_y"][ks, p].astype(np.float32),
                        keys=(a["forward"][ks, p].astype(np.uint8) | (a["back"][ks, p].astype(np.uint8) << 1) | (a["left"][ks, p].astype(np.uint8) << 2)
                              | (a["right"][ks, p].astype(np.uint8) << 3) | (a["walk"][ks, p].astype(np.uint8) << 4) | (a["duck"][ks, p].astype(np.uint8) << 5)),
                        fire=a["fire"][ks, p].astype(bool), awid=a["active_weapon_id"][ks, p].astype(np.int16),
                        tvx=a["vel_x"][ks, e].astype(np.float32), tvy=a["vel_y"][ks, e].astype(np.float32),
                    ))
    return dict(match_id=match_id, split=split, shots=shots, eng=eng, n_rounds=len(M.rounds), cache_version=CACHE_VERSION)


# ------------------------------------------------------------------ measurement of the aim mechanism
def engagement_series(g):
    """Per-tick error to head and chest (h, v), view velocity and toward-speed for one appearance."""
    ehh, evh = A.error_hv(g["yaw"], g["pitch"], g["hy"], g["hp"])
    ehc, evc = A.error_hv(g["yaw"], g["pitch"], g["cy"], g["cp"])
    wh, wv = A.view_velocity(g["yaw"], g["pitch"])
    # target angular velocity (horizontal, deg/s) as seen by the observer
    th = np.zeros(len(g["hy"]))
    th[1:] = A.wrap(np.diff(g["cy"])) * TPS
    return ehh, evh, ehc, evc, wh, wv, th


def measure(ds):
    """Aggregate all appearances into the aim-mechanism measurements and the fitted controller."""
    R = dict(reaction=[], flicks=[], corrections=[], track=[], hold=[], shots=[], aimh=[], spray=[], first=[], appear=[],
             corr_trigger=[], fs_after_flick=[], ou=[0.0, 0.0, 0.0, 0.0, 0, []])
    for d in ds:
        for g in d["eng"]:
            ehh, evh, ehc, evc, wh, wv, th = engagement_series(g)
            n = len(ehh)
            k0 = PRE
            ok = g["alive"].astype(bool)
            vis = g["vis"].astype(bool).copy()
            # usable window: both alive, up to the first death inclusive (a killing shot is fired on the tick its
            # victim dies: the state marks him dead on that tick, and he counts as seen as on the tick before)
            dead = np.flatnonzero(~ok[k0:])
            if len(dead) and dead[0] > 0:
                kd = k0 + int(dead[0])
                vis[kd] = vis[kd - 1]
                nk = kd + 1
            else:
                kd = None
                nk = k0 + (int(dead[0]) if len(dead) else n - k0)
            if nk - k0 < 8:
                continue
            ec = np.hypot(ehc, evc)
            s = A.toward_speed(wh, wv, ehc, evc)
            yaw_err0 = abs(float(A.wrap(g["yaw"][k0] - g["cy"][k0])))
            aimed = yaw_err0 < 5.0
            first_shot = None
            sh = np.flatnonzero(g["shot"][k0:nk] > 0)
            if len(sh):
                first_shot = k0 + int(sh[0])
            R["appear"].append((aimed, g["prefired"], float(ec[k0]), float(g["dist"][k0]), g["cat"], first_shot is not None,
                                g["moving0"]))
            # pre-aimed adjustment: error to the head at the appearance and at the first shot (the aim-point offset is
            # applied in fit_controller once it is measured)
            if first_shot is not None and not g["prefired"]:
                R.setdefault("aimed_adj", []).append((float(ehh[k0]), float(evh[k0]), float(ehh[first_shot]), float(evh[first_shot]),
                                                      float(g["dist"][k0]), float(g["dist"][first_shot]), float(g["tduck"][k0]),
                                                      float(g["tduck"][first_shot]), (first_shot - k0) / TPS))
            # ---- flick: needed when the 3-D error to the chest is > 5 deg at the appearance and not pre-fired
            moving_toward0 = s[k0] > A.V_ON
            if not aimed and not g["prefired"]:
                # how a flick-needed appearance (yaw error >= 5 deg) starts: the crosshair already turning toward the
                # enemy, a detected submovement after the appearance, or none (the error closes slowly / the target
                # walks into the crosshair)
                sub0 = A.find_submovement(s, k0, stop=nk)
                case = ("chest_within_5" if ec[k0] <= 5.0 else "moving_toward" if moving_toward0 else "no_submovement" if sub0 is None
                        else "onset_at_appearance" if sub0[0] <= k0 else "flick")
                R.setdefault("flick_cases", []).append((case, (first_shot - k0) / TPS if first_shot is not None else None))
            if ec[k0] > 5.0 and not g["prefired"]:
                stop = nk if first_shot is None else min(nk, first_shot + 1)
                sub = A.find_submovement(s, k0 if not moving_toward0 else k0, stop=nk)
                if sub is not None:
                    on, pk, en = sub
                    if not moving_toward0 and on > k0:
                        R["reaction"].append(((on - k0) / TPS, float(ec[k0]), float(g["dist"][k0]), g["cat"], g["moving0"], first_shot is not None))
                    Aamp, gain, along, perp = A.endpoint_error(ehc[on], evc[on], ehc[en], evc[en])
                    # endpoint relative to the head as well
                    R["flicks"].append(dict(
                        A=float(Aamp), D=(en - on) / TPS, vpk=float(s[pk]), gain=float(gain), along=float(along), perp=float(perp),
                        eh_end=float(ehh[en]), ev_end=float(evh[en]), ec_end=float(ec[en]), dist=float(g["dist"][on]),
                        tw=float(np.mean(np.abs(th[on:en + 1]))), own=float(g["spd"][on]), cat=g["cat"], on_rel=(on - k0) / TPS,
                        moving0=bool(moving_toward0), horiz=float(abs(ehc[on]) / max(Aamp, 1e-6)),
                        mjD=float(1.875 * max(Aamp * gain, 0.5) / max(s[pk], 1.0)),
                        # the head errors at the onset and the end (the endpoint relative to the measured aim point is
                        # computed in fit_controller once the aim point is known), the split for the train / check samples
                        eh_on=float(ehh[on]), ev_on=float(evh[on]), dist_en=float(g["dist"][en]),
                        tduck_on=float(g["tduck"][on]), tduck_en=float(g["tduck"][en]), split=d["split"],
                    ))
                    if first_shot is not None and first_shot >= on:
                        R["fs_after_flick"].append((first_shot - en) / TPS)
                        if not moving_toward0 and on > k0:
                            # joint timing of the same engagement: onset delay, flick duration, shot after the flick end
                            R.setdefault("timing", []).append(((on - k0) / TPS, (en - on) / TPS, (first_shot - en) / TPS, (first_shot - k0) / TPS))
                    # corrective submovements after the primary one (before the first shot / 1 s)
                    k = en
                    lim = min(nk, en + 64)
                    ncor = 0
                    while k < lim:
                        sub2 = A.find_submovement(s, k, stop=lim)
                        if sub2 is None:
                            break
                        on2, pk2, en2 = sub2
                        A2, g2, al2, pe2 = A.endpoint_error(ehc[on2], evc[on2], ehc[en2], evc[en2])
                        R["corrections"].append(dict(i=ncor, gap=(on2 - k) / TPS, A=float(A2), D=(en2 - on2) / TPS, gain=float(g2),
                                                     perp=float(pe2), vpk=float(s[pk2])))
                        if ncor == 0:
                            first_gap = (on2 - en) / TPS
                        ncor += 1
                        k = max(en2, on2 + 1)
                    R["corr_trigger"].append((float(ec[en]), ncor > 0, first_gap if ncor else None, float(g["dist"][en]), first_shot is not None,
                                              d["split"]))
            # ---- tracking: target visible and moving sideways, crosshair close (error to chest < 4 deg),
            #      no submovement in progress (|s| < V_ON)
            rng_k = np.arange(k0 + 8, nk)
            if len(rng_k):
                m = vis[rng_k] & (ec[rng_k] < 4.0) & (np.abs(s[rng_k]) < A.V_ON)
                for k in rng_k[m]:
                    R["track"].append((float(th[k]), float(ehc[k]), float(evc[k]), float(g["dist"][k]), float(g["spd"][k])))
                # OU fit of the tracking error: runs of >= 12 consecutive tracking ticks, deviations from the run mean
                # (the run mean is the aim-point offset of that engagement, in degrees)
                st_, en_ = C.find_runs(m)
                for a0, b0 in zip(st_, en_):
                    if b0 - a0 < 12:
                        continue
                    ks_ = rng_k[a0:b0]
                    for e_ in (ehc[ks_] + 0.0, evh[ks_] + 0.0):
                        x = e_ - e_.mean()
                        R["ou"][0] += float(np.dot(x[:-1], x[1:])); R["ou"][1] += float(np.dot(x, x)); R["ou"][4] += len(x)
                        R.setdefault("ou_dist", []).append((float(g["dist"][ks_].mean()), float(np.dot(x, x)), len(x)))
                    R["ou"][5].append((float(ehc[ks_].mean()), float(evh[ks_].mean()), float(g["dist"][ks_].mean())))
                    # the runs themselves for the time structure of the noise (aim_engaged.fit_tracking_noise)
                    R.setdefault("trk_runs", []).append((d["split"], float(g["dist"][ks_].mean()), ehc[ks_].astype(float), evh[ks_].astype(float)))
            # ---- time to kill: the window ends with a death and this observer's bullet hurt the enemy on the death
            #      tick (or up to 2 ticks before): first shot of the engagement -> that hit
            if first_shot is not None and kd is not None:
                hk = [k for k in range(max(first_shot, kd - 2), kd + 1) if g["shot"][k] == 2]
                if hk:
                    R.setdefault("ttk", []).append((hk[-1] - first_shot) / TPS)
            # ---- shots: crosshair error to head / chest, aim height on the target
            for k in range(k0, nk):
                if g["shot"][k] == 0 or not vis[k]:
                    continue
                kk = k - k0
                # crosshair height above the target's feet at the target's distance
                dist = float(g["dist"][k])
                # pitch to the head centre hp; crosshair pitch = g.pitch; height difference at distance
                ch = (np.tan(np.radians(g["hp"][k])) - np.tan(np.radians(g["pitch"][k]))) * dist
                aim_h = HEAD_Z - CROUCH_DROP * float(g["tduck"][k]) + ch
                idx_in = int((g["shot"][k0:k + 1] > 0).sum())
                R["shots"].append((float(ehh[k]), float(evh[k]), float(ehc[k]), float(evc[k]), dist, int(g["shot"][k] == 2),
                                   int(g["hg"][k]), idx_in, kk / TPS, bool(aimed), g["cat"], float(g["spd"][k]),
                                   float(aim_h), float(g["tduck"][k]), float(abs(th[k])), SPLIT_CODE[d["split"]]))
    return R


def _q(x, qs=(10, 25, 50, 75, 90), nd=3):
    x = np.asarray(x, dtype=float)
    x = x[np.isfinite(x)]
    if not len(x):
        return None
    return {f"p{q}": round(float(v), nd) for q, v in zip(qs, np.percentile(x, qs))} | {"n": int(len(x))}


def fit_controller(R):
    """Fit the compact aim controller and report its fit quality."""
    out = {}
    # appearances
    ap = np.array([(a[0], a[1], a[2], a[3], a[5], a[6]) for a in R["appear"]], dtype=float)
    out["appearances"] = dict(
        n=int(len(ap)), share_already_aimed_yaw5=round(float(ap[:, 0].mean()), 4), share_prefired=round(float(ap[:, 1].mean()), 4),
        share_chest_error_over_5deg=round(float((ap[:, 2] > 5).mean()), 4),
        initial_error_deg=_q(ap[:, 2]), initial_error_deg_given_flick=_q(ap[ap[:, 2] > 5, 2]),
        share_shot_within_1_5s=round(float(ap[:, 4].mean()), 4),
    )
    # reaction delay: appearance -> crosshair starts moving toward the enemy
    rc = np.array([r[:3] for r in R["reaction"]], dtype=float)
    rmv = np.array([r[4] for r in R["reaction"]], dtype=bool)
    out["reaction_delay_s"] = dict(
        all=_q(rc[:, 0]), own_still=_q(rc[~rmv, 0]), own_moving=_q(rc[rmv, 0]),
        given_shot_within_1_5s=_q(rc[np.array([r[5] for r in R["reaction"]], dtype=bool), 0]),
        given_no_shot=_q(rc[~np.array([r[5] for r in R["reaction"]], dtype=bool), 0]),
        by_amplitude={f"{lo}-{hi}": _q(rc[(rc[:, 1] >= lo) & (rc[:, 1] < hi), 0]) for lo, hi in ((5, 15), (15, 40), (40, 90), (90, 180))},
        by_distance={f"{lo}-{hi}": _q(rc[(rc[:, 2] >= lo) & (rc[:, 2] < hi), 0]) for lo, hi in ((0, 500), (500, 1000), (1000, 2000), (2000, 4000))},
        samples=[round(float(v), 4) for v in np.random.default_rng(0).choice(rc[:, 0], min(500, len(rc)), replace=False)],
    )
    # primary flick
    fl = R["flicks"]
    Aa = np.array([f["A"] for f in fl]); D = np.array([f["D"] for f in fl]); vp = np.array([f["vpk"] for f in fl])
    gain = np.array([f["gain"] for f in fl]); perp = np.array([f["perp"] for f in fl])
    dist = np.array([f["dist"] for f in fl]); tw = np.array([f["tw"] for f in fl]); own = np.array([f["own"] for f in fl])
    ok = (Aa >= 5) & (Aa <= 180) & (D > 0) & (D <= 0.6) & (vp > 0)
    a_, b_, r2D = A.fit_log_law(Aa[ok], D[ok], c=1.0)
    k_, p_, r2v = A.fit_power_law(Aa[ok], vp[ok])
    # endpoint scatter grows with amplitude: sd(along) and sd(perp) vs A in amplitude bins
    bins = [5, 10, 20, 40, 80, 180]
    rows = []
    for lo, hi in zip(bins[:-1], bins[1:]):
        m = ok & (Aa >= lo) & (Aa < hi)
        if m.sum() < 30:
            continue
        along = (1 - gain[m]) * Aa[m]
        rows.append(dict(A_lo=lo, A_hi=hi, n=int(m.sum()), A_mean=round(float(Aa[m].mean()), 2), D_p50=round(float(np.median(D[m])), 4),
                         vpk_p50=round(float(np.median(vp[m])), 1), gain_mean=round(float(np.mean(gain[m])), 4),
                         gain_p50=round(float(np.median(gain[m])), 4), gain_sd=round(float(A.robust_sd(gain[m])), 4),
                         along_sd_deg=round(float(A.robust_sd(along)), 3), perp_sd_deg=round(float(A.robust_sd(perp[m])), 3)))
    Am = np.array([r["A_mean"] for r in rows]); asd = np.array([r["along_sd_deg"] for r in rows]); psd = np.array([r["perp_sd_deg"] for r in rows])
    a0, a1, r2a = A.fit_linear(Am, asd)
    p0, p1, r2p = A.fit_linear(Am, psd)
    # dependence of the endpoint error on distance, target motion and own movement (robust sd of along / A)
    rel = (1 - gain) * 1.0
    dep = {}
    for name, x, edges in (("distance", dist, [0, 500, 1000, 2000, 5000]), ("target_ang_speed_deg_s", tw, [0, 5, 15, 40, 1000]),
                           ("own_speed", own, [0, 40, 100, 400])):
        dep[name] = []
        for lo, hi in zip(edges[:-1], edges[1:]):
            m = ok & (x >= lo) & (x < hi)
            if m.sum() >= 30:
                dep[name].append(dict(lo=lo, hi=hi, n=int(m.sum()), gain_mean=round(float(np.mean(gain[m])), 4),
                                      gain_sd=round(float(A.robust_sd(gain[m])), 4), perp_rel_sd=round(float(A.robust_sd(perp[m] / Aa[m])), 4)))
    out["flick"] = dict(
        n=int(ok.sum()), amplitude_deg=_q(Aa[ok]),
        duration_law=dict(form="D = a + b * log2(1 + A / 1 deg)", a=round(a_, 4), b=round(b_, 4), r2=round(r2D, 3)),
        peak_speed_law=dict(form="vpk = k * A^p (deg/s)", k=round(k_, 3), p=round(p_, 3), r2_log=round(r2v, 3)),
        min_jerk_check=dict(note="a minimum-jerk movement has vpk = 1.875 A / D", median_ratio=round(float(np.median(vp[ok] * D[ok] / Aa[ok])), 3)),
        gain=dict(mean=round(float(np.mean(gain[ok])), 4), p50=round(float(np.median(gain[ok])), 4), robust_sd=round(float(A.robust_sd(gain[ok])), 4)),
        endpoint_sd_law=dict(form="sd = c0 + c1 * A (deg), robust sd per amplitude bin", along_c0=round(a0, 4), along_c1=round(a1, 4), along_r2=round(r2a, 3),
                             perp_c0=round(p0, 4), perp_c1=round(p1, 4), perp_r2=round(r2p, 3)),
        by_amplitude=rows, dependence=dep,
        onset_after_appearance_s=_q([f["on_rel"] for f in fl]),
    )
    fc = R.get("flick_cases", [])
    if fc:
        cases = {}
        for c_ in sorted(set(x[0] for x in fc)):
            z = [x[1] for x in fc if x[0] == c_]
            sh_ = [v for v in z if v is not None]
            cases[c_] = dict(share=round(len(z) / len(fc), 4), n=len(z), share_shot=round(len(sh_) / len(z), 4), first_shot_s=_q(sh_))
        out["flick"]["appearance_cases"] = dict(
            note="appearances with a yaw error >= 5 deg, not pre-fired: how the crosshair starts (moving_toward = already turning toward "
                 "the enemy faster than 60 deg/s at the appearance)", n=len(fc), cases=cases)
    # minimum-jerk equivalent duration: the duration of a min-jerk movement with the measured amplitude and peak
    # speed (1.875 x moved amplitude / peak speed); its log-law in the amplitude and log scatter
    mjD = np.array([f["mjD"] for f in fl])
    okm = ok & (mjD > 0.02) & (mjD < 1.0)
    ma, mb, mr2 = A.fit_log_law(Aa[okm], mjD[okm], c=1.0)
    resid = np.log(mjD[okm]) - np.log(ma + mb * np.log2(1 + Aa[okm]))
    out["flick"]["min_jerk_duration_law"] = dict(form="D_mj = a + b * log2(1 + A / 1 deg), D_mj = 1.875 x moved amplitude / peak speed",
                                                 a=round(ma, 4), b=round(mb, 4), r2=round(mr2, 3), log_sd=round(float(A.robust_sd(resid)), 4),
                                                 by_amplitude=[dict(A_lo=lo, A_hi=hi, D_mj_p50=round(float(np.median(mjD[okm & (Aa >= lo) & (Aa < hi)])), 4))
                                                               for lo, hi in zip(bins[:-1], bins[1:]) if (okm & (Aa >= lo) & (Aa < hi)).sum() >= 30])
    # endpoint gain / perpendicular scatter tables used by the controller (amplitude <= 80 deg)
    out["flick"]["endpoint_table"] = [dict(A=r["A_mean"], gain_mean=r["gain_mean"], gain_sd=r["gain_sd"], perp_sd_deg=r["perp_sd_deg"]) for r in rows]
    tm = np.array(R.get("timing", []), dtype=float)
    if len(tm):
        rs = np.random.default_rng(2).choice(len(tm), min(600, len(tm)), replace=False)
        out["flick"]["joint_timing"] = dict(
            note="flick engagements with a shot: onset delay, flick duration (20 deg/s onset -> 20% of peak), first shot after the flick end, first shot after the appearance (s); samples are joint draws",
            onset_s=_q(tm[:, 0]), flick_s=_q(tm[:, 1]), shot_after_end_s=_q(tm[:, 2]), first_shot_s=_q(tm[:, 3]),
            spearman_onset_vs_shot_after_end=round(float(np.corrcoef(np.argsort(np.argsort(tm[:, 0])), np.argsort(np.argsort(tm[:, 2])))[0, 1]), 3),
            samples=[[round(float(a_), 4), round(float(c_), 4)] for a_, c_ in tm[rs][:, [0, 2]]])
    fs = np.array(R["fs_after_flick"], dtype=float)
    out["flick"]["first_shot_after_flick_end_s"] = _q(fs)
    out["flick"]["share_first_shot_before_flick_end"] = round(float((fs < 0).mean()), 4) if len(fs) else None
    # corrections
    co = R["corrections"]
    c1 = [c for c in co if c["i"] == 0]
    nf = max(1, len(fl))
    out["corrections"] = dict(
        per_flick=round(len(co) / nf, 3), share_with_correction=round(len(c1) / nf, 3),
        gap_s=_q([c["gap"] for c in c1]), amplitude_deg=_q([c["A"] for c in c1]), duration_s=_q([c["D"] for c in c1]),
        gain_mean=round(float(np.mean([c["gain"] for c in c1])), 4) if c1 else None,
        gain_robust_sd=round(float(A.robust_sd([c["gain"] for c in c1])), 4) if c1 else None,
    )
    if c1:
        cA = np.array([c["A"] for c in c1]); cD = np.array([c["D"] for c in c1])
        m = (cA > 0) & (cD > 0) & (cD < 0.6)
        ca, cb, cr2 = A.fit_log_law(cA[m], cD[m], c=1.0)
        out["corrections"]["duration_law"] = dict(a=round(ca, 4), b=round(cb, 4), r2=round(cr2, 3))
    # correction trigger: share of flicks followed by a correction (within 1 s) by the error left at the flick end
    ct = np.array([(c[0], c[1]) for c in R["corr_trigger"]], dtype=float)
    trig = []
    for lo, hi in ((0, 1), (1, 2), (2, 3), (3, 5), (5, 8), (8, 12), (12, 20), (20, 40), (40, 180)):
        m = (ct[:, 0] >= lo) & (ct[:, 0] < hi)
        if m.sum() >= 30:
            trig.append(dict(lo=lo, hi=hi, n=int(m.sum()), share_corrected=round(float(ct[m, 1].mean()), 4)))
    # error at which half of the flicks are followed by a correction (linear interpolation over the bins)
    thr = None
    for a_, b_ in zip(trig[:-1], trig[1:]):
        if a_["share_corrected"] < 0.5 <= b_["share_corrected"]:
            xa, xb = (a_["lo"] + a_["hi"]) / 2, (b_["lo"] + b_["hi"]) / 2
            thr = xa + (0.5 - a_["share_corrected"]) * (xb - xa) / (b_["share_corrected"] - a_["share_corrected"])
            break
    out["corrections"]["trigger_by_end_error"] = trig
    # the same among the flicks followed by a shot within the window: a player who means to shoot this target (the
    # simulated body always does) corrects more often; the controller draws its threshold from this curve, so it is
    # measured on the train matches only
    cs_ = np.array([(c[0], c[1]) for c in R["corr_trigger"] if c[4] and c[5] == "train"], dtype=float)
    trig_s = []
    for lo, hi in ((0, 1), (1, 2), (2, 3), (3, 5), (5, 8), (8, 12), (12, 20), (20, 40), (40, 180)):
        m = (cs_[:, 0] >= lo) & (cs_[:, 0] < hi)
        if m.sum() >= 30:
            trig_s.append(dict(lo=lo, hi=hi, n=int(m.sum()), share_corrected=round(float(cs_[m, 1].mean()), 4)))
    out["corrections"]["trigger_by_end_error_given_shot"] = trig_s
    out["corrections"]["trigger_by_end_error_given_shot_fitted_on"] = "train"
    out["corrections"]["threshold_deg_50pct"] = round(float(thr), 3) if thr is not None else None
    out["corrections"]["gap_after_flick_s"] = _q([c[2] for c in R["corr_trigger"] if c[2] is not None])
    # tracking OU: lag-1 autocorrelation of the error deviations pooled over runs; run means = aim-point offsets
    o_ = R["ou"]
    r1 = o_[0] / o_[1] if o_[1] > 0 else 0.0
    rm = np.array(o_[5], dtype=float)
    out["tracking_ou"] = dict(
        note="tracking runs (>= 12 ticks, chest error < 4 deg, no submovement): deviations from the run mean are an OU process",
        lag1_autocorr=round(float(r1), 4), tau_s=round(float(-1 / TPS / np.log(min(max(r1, 1e-3), 0.999))), 4),
        sd_deg=round(float(np.sqrt(o_[1] / max(1, o_[4]))), 4), n_ticks=int(o_[4]), n_runs=int(len(rm)),
        run_mean_h_deg=_q(rm[:, 0]) if len(rm) else None, run_mean_v_to_head_deg=_q(rm[:, 1]) if len(rm) else None,
        run_mean_v_to_head_units=_q(np.tan(np.radians(rm[:, 1])) * rm[:, 2], nd=2) if len(rm) else None,
    )
    # the OU sd by distance: sd^2 = a^2 + (b / d)^2 (an angular part and a part fixed in units at the target)
    od = np.array(R.get("ou_dist", []), dtype=float)
    if len(od):
        rows_ = []
        for lo, hi in ((0, 300), (300, 600), (600, 1000), (1000, 1500), (1500, 2200), (2200, 5000)):
            m = (od[:, 0] >= lo) & (od[:, 0] < hi)
            if od[m, 2].sum() > 500:
                rows_.append(dict(lo=lo, hi=hi, d_mean=round(float(np.average(od[m, 0], weights=od[m, 2])), 1),
                                  sd_deg=round(float(np.sqrt(od[m, 1].sum() / od[m, 2].sum())), 4), n_ticks=int(od[m, 2].sum())))
        d_ = np.array([r_["d_mean"] for r_ in rows_]); v_ = np.array([r_["sd_deg"] for r_ in rows_]) ** 2
        X = np.stack([np.ones_like(d_), (np.degrees(1.0) / d_) ** 2], 1)
        coef, *_ = np.linalg.lstsq(X, v_, rcond=None)
        coef = np.maximum(coef, 0)
        out["tracking_ou"]["by_distance"] = rows_
        out["tracking_ou"]["sd_law"] = dict(form="sd_deg^2 = a_deg^2 + (b_units / d * 57.3)^2", a_deg=round(float(np.sqrt(coef[0])), 4),
                                            b_units=round(float(np.sqrt(coef[1])), 3))
    # the time structure of the tracking noise: a second-order process fitted on the train runs, checked on val + test
    tr_ = [r_ for r_ in R.get("trk_runs", []) if r_[0] == "train"]
    ck_ = [r_ for r_ in R.get("trk_runs", []) if r_[0] != "train"]
    if tr_ and ck_:
        out["tracking_noise"] = AE.fit_tracking_noise([r_[1:] for r_ in tr_], [r_[1:] for r_ in ck_])
    # tracking: lag along the target's motion; error = -tau * omega + noise (h error sign: view - target)
    tr = np.array(R["track"], dtype=float)
    if len(tr):
        om, eh = tr[:, 0], tr[:, 1]
        m = np.abs(om) < 200
        c0, tau, r2t = A.fit_linear(om[m], -eh[m])
        moving = m & (np.abs(om) > 10)
        still = m & (np.abs(om) < 2)
        out["tracking"] = dict(
            n=int(m.sum()), lag_law=dict(form="h_error = -(c0 + tau * omega_target)", c0=round(c0, 4), tau_s=round(tau, 4), r2=round(r2t, 3)),
            residual_sd_moving_deg=round(float(A.robust_sd(eh[moving] + c0 + tau * om[moving])), 3) if moving.any() else None,
            hold_sd_h_deg=round(float(A.robust_sd(eh[still])), 3) if still.any() else None,
            hold_sd_v_deg=round(float(A.robust_sd(tr[still, 2])), 3) if still.any() else None,
            by_target_speed=[dict(lo=lo, hi=hi, n=int(((np.abs(om) >= lo) & (np.abs(om) < hi)).sum()),
                                  lag_deg_p50=round(float(np.median(-eh[(om >= lo) & (om < hi)])), 3) if ((om >= lo) & (om < hi)).sum() > 20 else None)
                             for lo, hi in ((0, 2), (2, 10), (10, 30), (30, 80))],
        )
    # shots: crosshair error and aim height
    sh = np.array(R["shots"], dtype=float)
    # columns: ehh, evh, ehc, evc, dist, hit, hg, idx, t, aimed, cat, spd, aim_h, tduck, tw, split (SPLIT_CODE)
    train = sh[:, 15] == SPLIT_CODE["train"]
    rifle = sh[:, 10] == CATS.index("rifle")
    first = sh[:, 7] == 1
    e_head = np.hypot(sh[:, 0], sh[:, 1])
    standing_t = sh[:, 13] < 0.1
    out["shots"] = dict(
        n=int(len(sh)), n_first=int(first.sum()),
        head_error_deg_first_shot=_q(e_head[first]), head_error_deg_first_shot_given_aimed=_q(e_head[first & (sh[:, 9] > 0)]),
        head_error_deg_first_shot_given_flick=_q(e_head[first & (sh[:, 9] == 0)]),
        head_error_deg_later_shots=_q(e_head[~first]),
        head_error_deg_first_shot_hits=_q(e_head[first & (sh[:, 5] > 0)]),
        head_h_error_deg_first=_q(sh[first, 0]), head_v_error_deg_first=_q(sh[first, 1]),
        aim_height_first_shot_standing_target=_q(sh[first & standing_t & (np.abs(sh[:, 0]) * sh[:, 4] / 57.3 < 16), 12], nd=2),
        aim_height_first_shot_crouched_target=_q(sh[first & (sh[:, 13] > 0.9) & (np.abs(sh[:, 0]) * sh[:, 4] / 57.3 < 16), 12], nd=2),
        time_of_first_shot_s=_q(sh[first, 8]),
        rifle_first_shot_head_error_deg=_q(e_head[first & rifle]),
    )
    # aim height model: crosshair height relative to the head centre (units) at the first shot, horizontally on the
    # body (|h| < 16 u at the target); offset from the head centre as a fraction of the target's height
    on = first & (np.abs(sh[:, 0]) * sh[:, 4] / 57.3 < 16) & (sh[:, 4] > 150)
    off = sh[on, 12] - (HEAD_Z - CROUCH_DROP * sh[on, 13])
    # the aim point the simulated crosshair goes to, and the reference of the trigger, re-pull and continuation fits:
    # standing / crouched offsets on the train matches only (the pooled distribution is kept for description)
    on_tr = on & train
    off_tr = sh[on_tr, 12] - (HEAD_Z - CROUCH_DROP * sh[on_tr, 13])
    out["aim_point"] = dict(
        note="crosshair height minus head-centre height (units) at the first shot of an engagement when the crosshair is horizontally on the body; "
             "offset_units (all 40 matches) describes the distribution, the standing / crouched offsets the simulator aims at are measured on the train matches",
        offset_units=_q(off, nd=2), offset_mean=round(float(np.mean(off)), 3), offset_robust_sd=round(float(A.robust_sd(off)), 3),
        offset_units_standing_target=_q(off_tr[sh[on_tr, 13] < 0.1], nd=2), offset_units_crouched_target=_q(off_tr[sh[on_tr, 13] > 0.9], nd=2),
        offset_fitted_on="train",
        samples=[round(float(v), 2) for v in np.random.default_rng(1).choice(off, min(500, len(off)), replace=False)],
    )
    out["ttk_s"] = dict(note="appearance windows that end with the enemy's death by this observer's bullet: first shot of the engagement -> the killing hit (s)",
                        **_q(R.get("ttk", [])))
    # first-shot crosshair error to the head by distance (validation of the simulated aim, docs/SIM.md "Aim")
    out["shots"]["head_error_deg_first_shot_by_distance"] = [
        dict(lo=lo, hi=hi, **_q(e_head[first & (sh[:, 4] >= lo) & (sh[:, 4] < hi)]),
             hit_rate=round(float((sh[first & (sh[:, 4] >= lo) & (sh[:, 4] < hi), 5] > 0).mean()), 4))
        for lo, hi in ((0, 500), (500, 1000), (1000, 1500), (1500, 2000), (2000, 3000))
        if (first & (sh[:, 4] >= lo) & (sh[:, 4] < hi)).sum() >= 30]
    # pre-aimed adjustment: an appearance with the crosshair within 5 deg of the aim point (head centre + the measured
    # offset, standing / crouched by the target's duck amount). The error vector at the first shot against the one at
    # the appearance: gain along the start offset (1 = on the aim point) and the scatter along / across it, by the
    # start amplitude. The controller plays it as one small submovement (aim.js); the scatter includes the tracking
    # noise at the shot, which the controller removes in quadrature as for the flick endpoints.
    ost = out["aim_point"]["offset_units_standing_target"]["p50"]
    ocr = out["aim_point"]["offset_units_crouched_target"]["p50"]
    aa = np.array(R.get("aimed_adj", []), dtype=float)
    if len(aa):
        def ap_deg(dist, duck):
            return np.degrees(np.arctan2(-(ost + (ocr - ost) * np.clip(duck, 0, 1)), np.maximum(dist, 50.0)))
        e0 = np.stack([aa[:, 0], aa[:, 1] - ap_deg(aa[:, 4], aa[:, 6])], 1)
        e1 = np.stack([aa[:, 2], aa[:, 3] - ap_deg(aa[:, 5], aa[:, 7])], 1)
        A0 = np.hypot(e0[:, 0], e0[:, 1])
        rows = []
        for lo, hi in ((0, 1), (1, 2), (2, 3.5), (3.5, 5)):
            m = (A0 >= lo) & (A0 < hi)
            if m.sum() < 30:
                continue
            u = e0[m] / np.maximum(A0[m], 1e-6)[:, None]
            along = (e1[m] * u).sum(1)
            perp = e1[m, 0] * (-u[:, 1]) + e1[m, 1] * u[:, 0]
            gain = 1 - along / np.maximum(A0[m], 1e-6)
            du = aa[m, 5] / np.degrees(1.0)          # units per degree at the target's distance (at the shot)
            rows.append(dict(A_lo=lo, A_hi=hi, n=int(m.sum()), A=round(float(A0[m].mean()), 3), gain_p50=round(float(np.median(gain)), 4),
                             along_sd_deg=round(float(A.robust_sd(along)), 4), perp_sd_deg=round(float(A.robust_sd(perp)), 4),
                             along_sd_units=round(float(A.robust_sd(along * du)), 3), perp_sd_units=round(float(A.robust_sd(perp * du)), 3),
                             error_at_shot_p50_deg=round(float(np.median(np.hypot(e1[m, 0], e1[m, 1]))), 3),
                             first_shot_s_p50=round(float(np.median(aa[m, 8])), 3)))
        out["aimed_adjust"] = dict(
            note="appearances with the crosshair within 5 deg of the aim point, not pre-fired, with a shot within 1.5 s: error at the first "
                 "shot vs the error at the appearance (aim point = head centre + measured offset); gain = 1 - along / A; robust sd, in degrees "
                 "and in units at the target (the scatter is about constant in units across distances: the controller uses units)",
            n=int((A0 < 5).sum()), by_amplitude=rows)
    # primary flick endpoints relative to the aim point (head centre + the measured offset by the target's duck amount):
    # gain along the start offset and the perpendicular error (deg), per flick. The controller resamples these joint
    # (gain, perp) pairs at the flick's amplitude (aim.js endpoint): the measured distribution is heavy-tailed (gain p50
    # 0.87, mean 0.76), so a normal with the mean and the robust sd puts too few endpoints close to the target and too
    # many at a medium distance. Train flicks are the samples; val + test flicks are the check.
    fl_ = [f for f in R["flicks"] if "eh_on" in f and 5 <= f["A"] <= 80 and 0 < f["D"] <= 0.6 and f["vpk"] > 0]
    if fl_:
        def ap_deg_(dist, duck):
            return np.degrees(np.arctan2(-(ost + (ocr - ost) * np.clip(duck, 0, 1)), np.maximum(dist, 50.0)))
        F_ = np.array([(f["eh_on"], f["ev_on"] - ap_deg_(f["dist"], f["tduck_on"]), f["eh_end"], f["ev_end"] - ap_deg_(f["dist_en"], f["tduck_en"]),
                        f["dist"]) for f in fl_], dtype=float)
        sp_ = np.array([f["split"] for f in fl_])
        A0 = np.hypot(F_[:, 0], F_[:, 1])
        u = F_[:, :2] / np.maximum(A0, 1e-6)[:, None]
        along = (F_[:, 2:4] * u).sum(1)
        perp = F_[:, 2] * (-u[:, 1]) + F_[:, 3] * u[:, 0]
        gain = 1 - along / np.maximum(A0, 1e-6)
        ok_ = (A0 >= 5) & (A0 <= 80) & np.isfinite(gain) & np.isfinite(perp)
        tr_m, ck_m = ok_ & (sp_ == "train"), ok_ & (sp_ != "train")
        idx = np.flatnonzero(tr_m)
        if len(idx) > 3000:
            idx = np.sort(np.random.default_rng(4).choice(idx, 3000, replace=False))
        idx = idx[np.argsort(A0[idx], kind="stable")]
        ratio = np.hypot(1 - gain, perp / np.maximum(A0, 1e-6))
        out["flick"]["endpoint_samples"] = dict(
            note="primary flicks (amplitude 5-80 deg, onset after the appearance or already moving, train matches): the amplitude A (deg, "
                 "error to the aim point at the onset), the gain along the start offset and the perpendicular error (deg) at the flick's end "
                 "(speed < 20% of its peak), relative to the aim point; sorted by A. The controller draws one of the 200 samples nearest in A "
                 "(aim.js endpoint). check: |end error| / A quantiles, train and val + test, by amplitude",
            columns=["A_deg", "gain", "perp_deg"], n_train=int(tr_m.sum()), n_check=int(ck_m.sum()),
            rows=[[round(float(A0[i]), 2), round(float(gain[i]), 4), round(float(perp[i]), 3)] for i in idx],
            gain_p50_train=round(float(np.median(gain[tr_m])), 4), gain_mean_train=round(float(np.mean(gain[tr_m])), 4),
            check=[dict(A_lo=lo, A_hi=hi, train=_q(ratio[tr_m & (A0 >= lo) & (A0 < hi)]), val_test=_q(ratio[ck_m & (A0 >= lo) & (A0 < hi)]))
                   for lo, hi in ((5, 10), (10, 20), (20, 40), (40, 80)) if (ck_m & (A0 >= lo) & (A0 < hi)).sum() >= 30])
    # spray pull-down: vertical error to the head by shot index within an engagement (rifles, continuous pulls)
    sp = {}
    for k in range(1, 21):
        m = rifle & (sh[:, 7] == k)
        if m.sum() >= 30:
            sp[str(k)] = dict(n=int(m.sum()), v_err_head_p50=round(float(np.median(sh[m, 1])), 3), v_err_mean=round(float(np.mean(np.clip(sh[m, 1], -20, 20))), 3))
    out["spray_pulldown_rifle"] = dict(note="vertical crosshair error to the head (deg, positive = crosshair below the head) by shot number within the engagement", by_shot=sp)
    return out


# ------------------------------------------------------------------ shots per kill
def count_shots_kills(args):
    """Gun shots (weapon_fire) and gun kills (player_death by another player) per weapon category of one match."""
    match_id, split = args
    M = C.Match(match_id, split)
    fe = M.ev("weapon_fire")
    fe = fe[fe.player_id.notna() & (fe.player_id < 10)]
    wid = np.clip(fe.weapon_id.fillna(0).to_numpy().astype(int), 0, 1023)
    de = M.ev("player_death")
    dw = np.clip(de.weapon_id.fillna(0).to_numpy().astype(int), 0, 1023)
    other = de.attacker_id.notna().to_numpy() & (de.attacker_id.fillna(-1).to_numpy() != de.player_id.to_numpy())
    out = {}
    for c in GUN_CATS:
        ci = CATS.index(c)
        out[c] = [int((WEAPONS.cats_of(wid) == ci).sum()), int(((WEAPONS.cats_of(dw) == ci) & other).sum())]
    return match_id, out


def shots_per_kill(ms, workers, no_cache=False):
    f = CACHE / "shots_kills.json"
    cache = json.load(open(f)) if f.exists() and not no_cache else {}
    todo = [(r.match_id, r.split) for _, r in ms.iterrows() if r.match_id not in cache]
    if todo:
        with Pool(min(workers, len(todo))) as pool:
            for mid, o in pool.imap_unordered(count_shots_kills, todo):
                cache[mid] = o
        json.dump(cache, open(f, "w"))
    tot = {c: [0, 0] for c in GUN_CATS}
    for _, r in ms.iterrows():
        for c, (a_, b_) in cache.get(r.match_id, {}).items():
            tot[c][0] += a_
            tot[c][1] += b_
    sh_, k_ = sum(v[0] for v in tot.values()), sum(v[1] for v in tot.values())
    return dict(note="gun shots (weapon_fire) / kills by a gun of another player, all rounds of the 40 matches",
                all=round(sh_ / max(1, k_), 3), shots=sh_, kills=k_,
                by_category={c: dict(shots=v[0], kills=v[1], shots_per_kill=round(v[0] / v[1], 3) if v[1] else None) for c, v in tot.items() if v[0]})


# ------------------------------------------------------------------ export for the Node ballistic replay
def export_shots(ds, path):
    rows = []
    for mi, d in enumerate(ds):
        for s in d["shots"]:
            rows.append([mi, s["t"], s["p"], s["w"], s["side"], s["eye"], s["duck"], s["yaw"], s["pitch"], s["vel"], s["ground"],
                         s["scoped"], s["walk"], s["hist"], s["pl"], s["hits"], s["tgt"], s["tdist"]])
    # version 2 (aim cache v3): the hits of the M4A1-S, USP-S, MP5-SD and R8 are attributed (measure.HURT_WEAPON_ID)
    doc = dict(version=2, hurt_weapon_id={str(k): v for k, v in Ms.HURT_WEAPON_ID.items()}, columns=["match", "tick", "pid", "weapon", "side", "eye", "duck", "yaw_tm2_tp1", "pitch_tm2_tp1", "vel", "grounded",
                                   "scoped_tm1_t", "walk", "hist_ticks", "players[pid,teammate,x,y,z,duck,yaw,vx,vy]", "hits[victim,hitgroup,dmg,penetrated]",
                                   "cone_target", "cone_dist"],
               hitgroups=HG, matches=[d["match_id"] for d in ds], splits=[d["split"] for d in ds],
               geometry=dict(eye_stand=EYE_STAND, eye_duck=EYE_DUCK, head_z=HEAD_Z, chest_z=CHEST_Z, crouch_drop=CROUCH_DROP), shots=rows)
    with open(path, "w") as f:
        json.dump(doc, f, separators=(",", ":"))
    return len(rows)


NOTES = {
    "source": "40 annotated matches (cs2bot.data.load.list_matches()); 64 Hz states, weapon_fire / player_hurt events, visibility.parquet. "
              "The controller distributions of the first aim pass (reaction, flick, corrections, tracking lag, shots) pool the splits; the fits of "
              "the trigger pass use the 30 train matches and report val + test as the check: trigger, repull, pulls, tracking_noise, aim_point "
              "(standing / crouched offsets), corrections.trigger_by_end_error_given_shot, and in ballistics the replay settings, the hitbox "
              "placements and the flick-shot moment",
    "appearance": "an enemy becomes visible (visibility.parquet, camera known) after >= 0.5 s unseen; the window runs 8 ticks before to 1.5 s after, cut at a death",
    "error": "angle between the view (yaw, pitch) and the direction from the eye (feet + 64.06 - 18.02 x duck_amount) to the enemy's head (feet + 66 - 18 x duck) or chest (feet + 48 - 18 x duck) centre; h = horizontal (scaled by cos pitch), v = vertical (positive = crosshair below)",
    "submovement": "speed of the view toward the target (deg/s) above 60 deg/s for 2 ticks starts a submovement; its onset is traced back to where it first exceeded 20 deg/s; it ends where the speed falls below 20% of its peak or reaches a local minimum below 60% of it",
    "reaction_delay_s": "appearance -> onset of the first submovement toward the enemy (flick needed: chest error > 5 deg, not pre-fired, not already moving toward it)",
    "flick": "first submovement after the appearance; amplitude = chest error at its onset, gain = 1 - (end error along the start direction) / amplitude; endpoint sd = robust sd (1.4826 MAD) per amplitude bin, fitted linearly in the amplitude",
    "corrections": "further submovements within 1 s after the flick",
    "tracking": "ticks with the enemy visible, chest error < 4 deg and no submovement: horizontal error vs the enemy's horizontal angular speed (lag), residual and hold noise (robust sd)",
    "shots": "every shot of the observer in the window while the enemy is visible; first = first shot of the engagement",
    "hits": "a player_hurt by the shooter is his shot's when the shot is his latest within 4 ticks before the hurt and the hurt carries the weapon id of that "
            "shot's hurts: the M4A1-S, USP-S, MP5-SD and R8 hurts carry the id of the M4A4, P2000, MP7 and Deagle in the data (measure.HURT_WEAPON_ID, "
            "docs/DATA.md quirk 11; aim cache v3, until v2 every hit of those guns was counted as a miss)",
    "aim_point": "crosshair height on the target at the first shot, relative to the head centre",
    "ballistics": "the exported shots replayed through web/js/sim/ballistics.js by tools/aim_ballistics.mjs (Monte Carlo over the CS spread model), compared with the real player_hurt events",
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=int)
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--no-node", action="store_true", help="skip the Node ballistic replay (keeps the previous 'ballistics' block)")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--out", default=str(C.OUT_DIR / "aim.json"))
    args = ap.parse_args()
    CACHE.mkdir(parents=True, exist_ok=True)
    ms = C.matches(False, args.limit)
    t0 = time.time()
    def cached(mid):
        f = CACHE / f"{mid}.pkl"
        if args.no_cache or not f.exists():
            return False
        with open(f, "rb") as fh:
            return pickle.load(fh).get("cache_version") == CACHE_VERSION
    todo = [(r.match_id, r.split) for _, r in ms.iterrows() if not cached(r.match_id)]
    if todo:
        with Pool(min(args.workers, len(todo))) as pool:
            for d in pool.imap_unordered(extract, todo):
                if d is None:
                    continue
                pickle.dump(d, open(CACHE / f"{d['match_id']}.pkl", "wb"))
                print(f"extracted {d['match_id']} shots={len(d['shots'])} appearances={len(d['eng'])} {time.time() - t0:.0f}s", flush=True)
    ds = []
    for _, r in ms.iterrows():
        f = CACHE / f"{r.match_id}.pkl"
        if f.exists():
            d = pickle.load(open(f, "rb"))
            if d.get("cache_version") != CACHE_VERSION:
                raise RuntimeError(f"{f}: aim cache version {d.get('cache_version')}, expected {CACHE_VERSION}")
            ds.append(d)
    print(f"loaded {len(ds)} matches {time.time() - t0:.0f}s", flush=True)
    R = measure(ds)
    out = dict(version=1, kind="cs2bot-aim", matches=len(ds), rounds=int(sum(d["n_rounds"] for d in ds)),
               geometry=dict(eye_stand=EYE_STAND, eye_duck=EYE_DUCK, head_z=HEAD_Z, chest_z=CHEST_Z, crouch_drop=CROUCH_DROP))
    out.update(fit_controller(R))
    # the trigger: when the first shot is pulled, as a hazard of the crosshair error (aim_engaged.py)
    ap_ = out["aim_point"]
    T_ = AE.trigger_rows(ds, ap_["offset_units_standing_target"]["p50"], ap_["offset_units_crouched_target"]["p50"],
                         lambda w_: float(WEAPONS.max_speed[int(w_)]), CATS)
    out["trigger"] = AE.trigger_block(T_)
    print(f"trigger fitted on {out['trigger']['fit']['n_train_engagements']} engagements {time.time() - t0:.0f}s", flush=True)
    Rr_ = AE.repull_rows(ds, ap_["offset_units_standing_target"]["p50"], ap_["offset_units_crouched_target"]["p50"],
                         lambda w_: float(WEAPONS.cycle[int(w_)]), CATS)
    out["repull"] = AE.repull_block(Rr_)
    print(f"re-pull hazard fitted {time.time() - t0:.0f}s", flush=True)
    out["shots_per_kill"] = shots_per_kill(ms, args.workers, args.no_cache)
    shots_path = CACHE / "shots.json"
    n = export_shots(ds, shots_path)
    print(f"exported {n} shots -> {shots_path} {time.time() - t0:.0f}s", flush=True)
    prev = {}
    if os.path.exists(args.out):
        try:
            prev = json.load(open(args.out))
        except Exception:
            prev = {}
    pull_rows = CACHE / "pull_rows.json"
    if not args.no_node:
        bal = CACHE / "ballistics.json"
        subprocess.run(["node", str(ROOT / "tools" / "aim_ballistics.mjs"), "--shots", str(shots_path), "--out", str(bal),
                        "--pull-rows", str(pull_rows)], check=True)
        out["ballistics"] = json.load(open(bal))
    elif "ballistics" in prev:
        out["ballistics"] = prev["ballistics"]
    # the pull: continuation per bullet (from the replay's weapon-state reconstruction), release, stop, strafes
    if pull_rows.exists():
        Cr_ = AE.continuation_rows(pull_rows, ap_["offset_units_standing_target"]["p50"], ap_["offset_units_crouched_target"]["p50"])
        out["pulls"] = AE.pulls_block(ds, Cr_, lambda w_: float(WEAPONS.cycle[int(w_)]), lambda w_: float(WEAPONS.max_speed[int(w_)]), CATS)
        print(f"pull model fitted {time.time() - t0:.0f}s", flush=True)
    elif "pulls" in prev:
        out["pulls"] = prev["pulls"]
    out["notes"] = NOTES
    out.update(ATTRIBUTION)
    with open(args.out, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    print("wrote", args.out, os.path.getsize(args.out), "bytes", f"{time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
