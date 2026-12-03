"""Brain constants: the single place for every number used by knowledge, labels and features.

web/js/brain/knowledge.js and web/js/brain/features.js mirror these values; tests/brain_parity.mjs
checks that the JS copies equal `as_dict()` (dumped into the parity fixture).
"""
from __future__ import annotations

import json
import math
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ASSETS = ROOT / "web" / "assets"

FEATURE_VERSION = "brain-features-v2"   # v2: per-player view + callout delay + known enemy HP
TICK_RATE = 64

# ---------------------------------------------------------------- knowledge (who saw / heard what)
# CS2 camera: 90 deg horizontal FOV defined at 4:3, i.e. 106.26 deg at 16:9 (tan = 4/3) and a vertical
# half-angle of 36.87 deg (tan = 3/4). The frustum test is a pinhole camera: a point is in view when
# |right| <= TAN_H * forward and |up| <= TAN_V * forward in camera coordinates.
FOV_TAN_H = 4.0 / 3.0          # tan(53.13 deg)
FOV_TAN_V = 3.0 / 4.0          # tan(36.87 deg)
EYE_STAND = 64.0               # eye height above the feet (CONTRACTS)
EYE_DUCK = 46.0                # eye height when ducking
BODY_Z_STAND = (64.0, 40.0, 12.0)   # target points: head, chest, knees (standing)
BODY_Z_DUCK = (46.0, 30.0, 12.0)    # target points when the target ducks
DUCK_THRESHOLD = 0.5           # duck_amount >= this counts as ducking
SMOKE_RADIUS = 144.0           # a segment passing within this distance of a smoke centre is blocked
SMOKE_MAX_S = 22.5             # smoke lifetime cap (smokegrenade_expired comes 22.06 s after detonation)
# sound
STEP_RADIUS = 1100.0           # footsteps audible within this 3D distance
WALK_FRAC = 0.52               # footsteps only when horizontal speed > WALK_FRAC * weapon max speed
STEP_DEFAULT_MAX_SPEED = 250.0  # weapon max speed when the weapon id is unknown (knife = 250)
GROUNDED_VZ = 1.0              # JS fallback when `grounded` is absent: grounded if |vz| < this
SHOT_RADIUS = 3000.0           # unsuppressed gunshots audible within this 3D distance
SHOT_RADIUS_SUPPRESSED = 1000.0  # M4A1-S (60) and USP-S (61)
SUPPRESSED_IDS = (60, 61)
SHOT_CATEGORIES = ("pistol", "smg", "rifle", "sniper", "shotgun", "mg")  # weapon_fire of these = audible shot
# team memory
SOURCE_NONE, SOURCE_SEEN, SOURCE_HEARD = 0, 1, 2
SOURCES = ("none", "seen", "heard")
# Initial guess for an enemy nobody has seen or heard yet: the centroid of its team's spawns (map.json).
SPAWN_CENTROID = {"T": (-756.0, -791.1, 111.0), "CT": (257.3, 2415.2, -120.5)}
KNOWLEDGE_HZ = 16              # dataset: knowledge (LOS, sounds, memory) is evaluated every 4 ticks
# Callouts: a player knows what he perceives himself at once; an observation of any teammate (and the damage he
# dealt) reaches the rest of the team CALL_DELAY_S later. Measured by cs2bot/stats/build_comms.py (median onset of
# teammates' turns toward a newly seen enemy, beyond what they do toward unknown enemies; web/data/stats/comms.json),
# rounded to the 1/16 s knowledge step so the vectorised dataset and the sequential memory agree exactly.
CALL_DELAY_S = 0.8125
# Flash blindness (the simulator's rule, docs/SIM.md "Grenades"): an observer sees nobody while the remaining blind
# time is more than BLIND_SEE_FRAC of the flash's total (flash amount >= 0.7, sv_flashed_amount_for_blind_kill) and the
# flash lasted at least BLIND_MIN_S (shorter flashes never reach full white). Kept out of as_dict(): the shipped
# model.json was trained before the rule (KNOWLEDGE_VERSION 1) and its constants must stay as trained.
BLIND_SEE_FRAC = 0.3
BLIND_MIN_S = 1.2
# Version of the perception rules behind the dataset knowledge (seen, heard, memory): 1 = before the blind rule,
# 2 = flash-blinded observers see nobody. Feature and decision caches built with another version are rebuilt.
KNOWLEDGE_VERSION = 2

# ---------------------------------------------------------------- decisions and labels
DECISION_STRIDE = 8            # ticks between decisions (8 Hz)
MOVE_HORIZON = 16              # ticks: movement label = displacement over the next 0.25 s
MOVE_STOP_SPEED = 40.0         # u/s: slower than this over the horizon -> 'stop'
N_MOVE_DIRS = 16
MOVE_MODES = ("run", "walk", "crouch")
N_MOVE = N_MOVE_DIRS * len(MOVE_MODES) + 1   # 49; class = dir * 3 + mode, last = stop
MOVE_STOP = N_MOVE - 1
# nominal speed of a movement class as a fraction of the weapon's max speed (decode only; walk/crouch are
# the community values noted in web/assets/constants.json, unverified)
MOVE_SPEED_FRAC = {"run": 1.0, "walk": 0.52, "crouch": 0.34}
LOOK_HORIZON = 32              # ticks: look label = absolute yaw 0.5 s ahead
N_LOOK = 32                    # yaw bins of 11.25 deg, bin k centred on k * 11.25 deg
INTENT_WINDOW = 128            # ticks (2 s) of future used by the intent rules
INTENTS = ("hold", "peek", "push", "fall_back", "rotate", "plant", "defuse")
PEEK_MIN_EXCURSION = 24.0      # peek: the player must move at least this far from where he stood
PEEK_MAX_NET = 250.0           # ... and end the window less than this far away (else push/rotate)
ADVANCE_MIN = 150.0            # push / fall_back: change of distance to the nearest enemy (u)
ENGAGE_RADIUS = 1200.0         # push / fall_back only when the nearest enemy is closer than this
ADVANCE_SHARE = 0.5            # ... and the change of distance is >= this share of the net displacement
ROTATE_MIN_NET = 320.0         # rotate: net displacement over the window (u)
PLANT_LOOKAHEAD = 256          # ticks: plant if this player's bomb_planted event is within 4 s
DEFUSE_RADIUS = 120.0          # defuse: within this 2D distance of the planted bomb ...
ACTION_HOLD_FRAC = 0.5         # ... with use (defuse) / fire with C4 (plant) held >= half of the next second
C4_ID = 49
SURVIVE_HORIZON = 320          # ticks: survive label = alive 5 s later
GRID_N = 32                    # enemy occupancy grid: 32 x 32 cells of 32 radar px (140.8 u)
GRID_OUT_N = 64                # JS API upsamples to the 64 x 64 heatmap grid (CONTRACTS)

# ---------------------------------------------------------------- features
ROUND_SECONDS = 115.0
C4_SECONDS = 40.0
VEL_SCALE = 250.0
DIST_SCALE = 3000.0
FLASH_CAP = 5.0
INFO_CAP_S = 60.0
FOURIER_FREQS = (1.0, 2.0, 4.0, 8.0, 16.0)
WEAPON_CATEGORIES = ("pistol", "smg", "rifle", "sniper", "shotgun", "mg", "knife", "grenade", "c4", "other")
BOMB_STATES = ("none", "carried", "dropped", "planted", "defused", "exploded")
MAX_PLAYERS = 5


@lru_cache(maxsize=None)
def map_meta() -> dict:
    return json.loads((ASSETS / "de_dust2" / "map.json").read_text())


@lru_cache(maxsize=None)
def weapons() -> dict:
    return json.loads((ASSETS / "weapons.json").read_text())


def bounds() -> dict:
    return map_meta()["bounds"]


def radar_xform() -> tuple[float, float, float]:
    m = map_meta()
    return float(m["pos_x"]), float(m["pos_y"]), float(m["scale"])


def as_dict() -> dict:
    """Every constant the JS side mirrors (dumped into the parity fixture and model.json)."""
    return dict(
        feature_version=FEATURE_VERSION, tick_rate=TICK_RATE,
        fov_tan_h=FOV_TAN_H, fov_tan_v=FOV_TAN_V, eye_stand=EYE_STAND, eye_duck=EYE_DUCK,
        body_z_stand=list(BODY_Z_STAND), body_z_duck=list(BODY_Z_DUCK), duck_threshold=DUCK_THRESHOLD,
        smoke_radius=SMOKE_RADIUS, smoke_max_s=SMOKE_MAX_S,
        step_radius=STEP_RADIUS, walk_frac=WALK_FRAC, step_default_max_speed=STEP_DEFAULT_MAX_SPEED,
        grounded_vz=GROUNDED_VZ, shot_radius=SHOT_RADIUS, shot_radius_suppressed=SHOT_RADIUS_SUPPRESSED,
        suppressed_ids=list(SUPPRESSED_IDS), shot_categories=list(SHOT_CATEGORIES),
        sources=list(SOURCES), call_delay_s=CALL_DELAY_S, spawn_centroid={k: list(v) for k, v in SPAWN_CENTROID.items()},
        decision_stride=DECISION_STRIDE, move_horizon=MOVE_HORIZON, move_stop_speed=MOVE_STOP_SPEED,
        n_move_dirs=N_MOVE_DIRS, move_modes=list(MOVE_MODES), n_move=N_MOVE, n_look=N_LOOK,
        move_speed_frac=dict(MOVE_SPEED_FRAC),
        look_horizon=LOOK_HORIZON, intents=list(INTENTS), grid_n=GRID_N, grid_out_n=GRID_OUT_N,
        round_seconds=ROUND_SECONDS, c4_seconds=C4_SECONDS, vel_scale=VEL_SCALE, dist_scale=DIST_SCALE,
        flash_cap=FLASH_CAP, info_cap_s=INFO_CAP_S, fourier_freqs=list(FOURIER_FREQS),
        weapon_categories=list(WEAPON_CATEGORIES), bomb_states=list(BOMB_STATES), max_players=MAX_PLAYERS,
        bounds=bounds(), radar=dict(zip(("pos_x", "pos_y", "scale"), radar_xform())),
    )


def yaw_bin(yaw_deg, n=N_LOOK):
    """Bin k covers [k*w - w/2, k*w + w/2) degrees, w = 360/n."""
    import numpy as np
    w = 360.0 / n
    return (np.floor(np.mod(np.asarray(yaw_deg, dtype=np.float64) + w / 2, 360.0) / w).astype(np.int64)) % n


def deg(x):
    return x * 180.0 / math.pi
