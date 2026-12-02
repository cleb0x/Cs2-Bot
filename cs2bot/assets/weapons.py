"""Build web/assets/weapons.json and web/assets/constants.json from Valve game files
mirrored in SteamDatabase/GameTracking-CS2 (raw.githubusercontent.com).

    python -m cs2bot.assets.weapons

Raw copies are cached in $CS2BOT_DATA/gt/.
"""
from __future__ import annotations

import json
import re
import sys
import urllib.request
from pathlib import Path

from cs2bot import paths

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "web" / "assets"
GT = paths.GT_DIR
SD = "https://raw.githubusercontent.com/SteamDatabase/GameTracking-CS2/master/"
FILES = {
    "weapons.vdata": SD + "game/csgo/pak01_dir/scripts/weapons.vdata",
    "items_game.txt": SD + "game/csgo/pak01_dir/scripts/items/items_game.txt",
    "convars.txt": SD + "DumpSource2/convars.txt",
    "gamemode_competitive.cfg": SD + "game/csgo/cfg/gamemode_competitive.cfg",
}


def fetch(name: str) -> str:
    GT.mkdir(parents=True, exist_ok=True)
    p = GT / name
    if not p.exists() or p.stat().st_size == 0:
        with urllib.request.urlopen(FILES[name], timeout=120) as r:
            p.write_bytes(r.read())
    return p.read_text(encoding="utf-8", errors="replace")


# ---------------------------------------------------------------- KV3 text
_scalar = re.compile(r'^(?:[A-Za-z_]+:)?"(.*)"$')


def _value(tok: str):
    tok = tok.strip()
    if tok == "true":
        return True
    if tok == "false":
        return False
    if tok.startswith("["):
        inner = tok.strip("[] \t")
        return [_value(t) for t in inner.split(",")] if inner else []
    m = _scalar.match(tok)
    if m:
        return m.group(1)
    try:
        return int(tok)
    except ValueError:
        try:
            return float(tok)
        except ValueError:
            return tok


def parse_kv3(text: str) -> dict:
    """Parse the line-oriented KV3 text used by weapons.vdata into nested dicts."""
    stack: list[dict] = []
    root: dict = {}
    cur = root
    pending = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("<!--") or line.startswith("//"):
            continue
        if line == "{":
            if pending is None:  # top-level object
                stack.append(cur)
                continue
            child: dict = {}
            cur[pending] = child
            stack.append(cur)
            cur = child
            pending = None
        elif line == "}":
            cur = stack.pop() if stack else cur
        elif " = " in line or line.endswith("="):
            k, _, v = line.partition("=")
            k, v = k.strip(), v.strip()
            if v == "":
                pending = k
            else:
                cur[k] = _value(v)
    return root


def parse_items_game(text: str) -> dict[int, str]:
    """item definition index -> internal name, from the top-level "items" block."""
    lines = text.splitlines()
    start = next(i for i, l in enumerate(lines) if l == '\t"items"')
    out: dict[int, str] = {}
    idx = None
    for l in lines[start + 2:]:
        if l == "\t}":
            break
        m = re.match(r'^\t\t"(\d+)"$', l)
        if m:
            idx = int(m.group(1))
            continue
        m = re.match(r'^\t\t\t"name"\t+"([^"]+)"', l)
        if m and idx is not None:
            out[idx] = m.group(1)
            idx = None
    return out


# ------------------------------------------------------------ weapons.json
CATEGORY = {
    "WEAPONTYPE_PISTOL": "pistol", "WEAPONTYPE_SUBMACHINEGUN": "smg", "WEAPONTYPE_RIFLE": "rifle",
    "WEAPONTYPE_SNIPER_RIFLE": "sniper", "WEAPONTYPE_SHOTGUN": "shotgun", "WEAPONTYPE_MACHINEGUN": "mg",
    "WEAPONTYPE_KNIFE": "knife", "WEAPONTYPE_GRENADE": "grenade", "WEAPONTYPE_C4": "c4",
}
DISPLAY = {
    "deagle": "Desert Eagle", "elite": "Dual Berettas", "fiveseven": "Five-SeveN", "glock": "Glock-18",
    "ak47": "AK-47", "aug": "AUG", "awp": "AWP", "famas": "FAMAS", "g3sg1": "G3SG1", "galilar": "Galil AR",
    "m249": "M249", "m4a1": "M4A4", "m4a1_silencer": "M4A1-S", "mac10": "MAC-10", "p90": "P90",
    "mp5sd": "MP5-SD", "ump45": "UMP-45", "xm1014": "XM1014", "bizon": "PP-Bizon", "mag7": "MAG-7",
    "negev": "Negev", "sawedoff": "Sawed-Off", "tec9": "Tec-9", "taser": "Zeus x27", "hkp2000": "P2000",
    "usp_silencer": "USP-S", "mp7": "MP7", "mp9": "MP9", "nova": "Nova", "p250": "P250", "scar20": "SCAR-20",
    "sg556": "SG 553", "ssg08": "SSG 08", "cz75a": "CZ75-Auto", "revolver": "R8 Revolver",
    "flashbang": "Flashbang", "hegrenade": "HE Grenade", "smokegrenade": "Smoke Grenade",
    "molotov": "Molotov", "decoy": "Decoy Grenade", "incgrenade": "Incendiary Grenade", "c4": "C4",
    "knife": "Knife", "knife_t": "Knife", "healthshot": "Medi-Shot",
}


def display_name(name: str, wtype: str) -> str:
    if name in DISPLAY:
        return DISPLAY[name]
    if name.startswith("knife_") or name == "bayonet":
        return name.replace("knife_", "").replace("_", " ").title() + " Knife"
    return name.replace("_", " ").title()


def lookup(w: dict, base: dict, key: str):
    """Value of `key` on weapon `w`, following the `_base` chain."""
    node = w
    seen = 0
    while node is not None and seen < 6:
        if key in node:
            return node[key]
        b = node.get("_base")
        node = base.get(b) if b else None
        seen += 1
    return None


def as_list(v):
    return v if isinstance(v, list) else [v, v]


def accuracy_fields(w: dict, kv: dict) -> dict:
    """Spread, inaccuracy, recovery and recoil fields of weapons.vdata used by the simulator's ballistics
    (web/js/sim/ballistics.js). Two-mode values are [primary, alt]: alt is the scoped mode of snipers and
    scoped rifles, the silencer-on mode of the M4A1-S / USP-S and the burst mode of the Glock / FAMAS.
    `*_alt` keys hold the second entry; the existing scalar keys stay the first entry."""
    out = {}
    two = {"spread": "m_flSpread", "inaccuracy_stand": "m_flInaccuracyStand", "inaccuracy_crouch": "m_flInaccuracyCrouch",
           "inaccuracy_move": "m_flInaccuracyMove", "inaccuracy_fire": "m_flInaccuracyFire", "inaccuracy_jump": "m_flInaccuracyJump",
           "inaccuracy_land": "m_flInaccuracyLand", "inaccuracy_ladder": "m_flInaccuracyLadder", "recoil_angle": "m_flRecoilAngle",
           "recoil_angle_variance": "m_flRecoilAngleVariance", "recoil_magnitude": "m_flRecoilMagnitude",
           "recoil_magnitude_variance": "m_flRecoilMagnitudeVariance"}
    for k, f in two.items():
        v = lookup(w, kv, f)
        if v is None:
            continue
        a, b = as_list(v)[:2]
        if k.startswith("recoil") or k in ("inaccuracy_jump", "inaccuracy_land", "inaccuracy_ladder"):
            out[k] = a
        out[k + "_alt"] = b
    one = {"inaccuracy_jump_initial": "m_flInaccuracyJumpInitial", "inaccuracy_jump_apex": "m_flInaccuracyJumpApex",
           "recovery_time_crouch": "m_flRecoveryTimeCrouch", "recovery_time_stand_final": "m_flRecoveryTimeStandFinal",
           "recovery_time_crouch_final": "m_flRecoveryTimeCrouchFinal",
           "recovery_transition_start_bullet": "m_nRecoveryTransitionStartBullet",
           "recovery_transition_end_bullet": "m_nRecoveryTransitionEndBullet", "recoil_seed": "m_nRecoilSeed",
           "zoom_levels": "m_nZoomLevels", "zoom_fov1": "m_nZoomFOV1", "zoom_fov2": "m_nZoomFOV2"}
    for k, f in one.items():
        v = lookup(w, kv, f)
        if v is not None:
            out[k] = v
    return out


def build_weapons() -> tuple[dict, list]:
    kv = parse_kv3(fetch("weapons.vdata"))
    ids = parse_items_game(fetch("items_game.txt"))
    by_name = {n: i for i, n in ids.items()}
    out: dict[str, dict] = {}
    unmapped = []
    for key, w in kv.items():
        if not (key.startswith("weapon_") or key.startswith("item_")) or key == "weapon_base":
            continue
        if key not in by_name:
            unmapped.append(key)
            continue
        wtype = lookup(w, kv, "m_WeaponType")
        cat = CATEGORY.get(wtype, "other")
        ms = as_list(lookup(w, kv, "m_flMaxSpeed"))
        clip = lookup(w, kv, "m_iMaxClip1")
        res = lookup(w, kv, "m_nPrimaryReserveAmmoMax")
        if lookup(w, kv, "m_bReserveAmmoAsClips") and res is not None and clip:
            res = res * clip
        short = key.replace("weapon_", "")
        out[str(by_name[key])] = {
            "name": short, "display": display_name(short, wtype), "category": cat,
            "damage": lookup(w, kv, "m_nDamage"), "armor_ratio": lookup(w, kv, "m_flArmorRatio"),
            "hs_mult": lookup(w, kv, "m_flHeadshotMultiplier"), "range": lookup(w, kv, "m_flRange"),
            "range_mod": lookup(w, kv, "m_flRangeModifier"), "cycle_time": as_list(lookup(w, kv, "m_flCycleTime"))[0], "cycle_time_alt": as_list(lookup(w, kv, "m_flCycleTime"))[1],
            "max_speed": ms[0], "max_speed_alt": ms[1] if len(ms) > 1 else ms[0],
            "clip": clip, "reserve": res, "penetration": lookup(w, kv, "m_flPenetration"),
            "num_bullets": lookup(w, kv, "m_nNumBullets"), "full_auto": lookup(w, kv, "m_bIsFullAuto"),
            "price": lookup(w, kv, "m_nPrice"), "kill_award": lookup(w, kv, "m_nKillAward"),
            "spread": as_list(lookup(w, kv, "m_flSpread"))[0],
            "inaccuracy_stand": as_list(lookup(w, kv, "m_flInaccuracyStand"))[0],
            "inaccuracy_crouch": as_list(lookup(w, kv, "m_flInaccuracyCrouch"))[0],
            "inaccuracy_move": as_list(lookup(w, kv, "m_flInaccuracyMove"))[0],
            "inaccuracy_fire": as_list(lookup(w, kv, "m_flInaccuracyFire"))[0],
            "recovery_time_stand": lookup(w, kv, "m_flRecoveryTimeStand"),
        }
        out[str(by_name[key])].update(accuracy_fields(w, kv))
    out = dict(sorted(out.items(), key=lambda kv_: int(kv_[0])))
    return out, unmapped


# ----------------------------------------------------------- constants.json
def cvar(convars: str, name: str):
    m = re.search(rf"^{re.escape(name)} (\S+)", convars, re.M)
    return m.group(1) if m else None


def num(s):
    if s is None:
        return None
    if s in ("true", "false"):
        return s == "true"
    return float(s) if "." in s else int(s)


def cfg_value(cfg: str, name: str):
    m = re.search(rf"^{re.escape(name)}\s+(\S+)", cfg, re.M)
    return num(m.group(1)) if m else None


def build_constants() -> dict:
    cv = fetch("convars.txt")
    cfg = fetch("gamemode_competitive.cfg")
    CV = "DumpSource2/convars.txt"
    CFG = "game/csgo/cfg/gamemode_competitive.cfg"
    movement = {}
    for name in ["sv_accelerate", "sv_accelerate_use_weapon_speed", "sv_airaccelerate", "sv_air_max_wishspeed",
                 "sv_friction", "sv_stopspeed", "sv_maxspeed", "sv_gravity", "sv_jump_impulse", "sv_maxvelocity",
                 "sv_staminamax", "sv_staminajumpcost", "sv_staminalandcost", "sv_staminarecoveryrate",
                 "sv_ladder_scale_speed", "sv_standable_normal", "sv_timebetweenducks", "sv_enablebunnyhopping"]:
        v = num(cvar(cv, name))
        movement[name] = {"value": v, "source": CV if v is not None else None}
    unverified = ("No cvar or game-file source for this value was found (searched convars.txt for walk/duck/crouch/speed). "
                  "Measure from demo velocity + buttons instead.")
    movement["walk_speed_modifier"] = {"value": None, "source": None, "note": unverified,
        "community_unverified": "CS:GO-era 0.52 (about 130 u/s at 250 run)"}
    movement["crouch_speed_modifier"] = {"value": None, "source": None, "note": unverified,
        "community_unverified": "CS:GO-era 0.34 (about 85 u/s at 250 run)"}
    rt = cfg_value(cfg, "mp_roundtime_defuse")
    if rt is None:
        rt = cfg_value(cfg, "mp_roundtime")
    rounds = {
        "mp_roundtime_defuse": {"value": cfg_value(cfg, "mp_roundtime_defuse"), "source": CFG,
                                "note": "minutes; the file also sets mp_roundtime"},
        "mp_roundtime": {"value": cfg_value(cfg, "mp_roundtime"), "source": CFG, "note": "minutes"},
        "round_seconds": {"value": round(rt * 60) if rt else None, "source": CFG, "note": "derived: minutes * 60 (1.92 min = 115 s)"},
        "mp_freezetime": {"value": cfg_value(cfg, "mp_freezetime"), "source": CFG, "note": "seconds"},
        "mp_c4timer": {"value": num(cvar(cv, "mp_c4timer")), "source": CV,
                       "note": "seconds; default cvar value, not overridden in gamemode_competitive.cfg"},
        "mp_buytime": {"value": cfg_value(cfg, "mp_buytime"), "source": CFG, "note": "seconds"},
        "mp_maxrounds": {"value": cfg_value(cfg, "mp_maxrounds"), "source": CFG},
        "mp_startmoney": {"value": cfg_value(cfg, "mp_startmoney"), "source": CFG},
        "mp_maxmoney": {"value": cfg_value(cfg, "mp_maxmoney"), "source": CFG},
        "mp_halftime": {"value": cfg_value(cfg, "mp_halftime"), "source": CFG},
        "cash_team_loser_bonus": {"value": cfg_value(cfg, "cash_team_loser_bonus"), "source": CFG},
        "cash_team_loser_bonus_consecutive_rounds": {"value": cfg_value(cfg, "cash_team_loser_bonus_consecutive_rounds"), "source": CFG},
        "cash_team_terrorist_win_bomb": {"value": cfg_value(cfg, "cash_team_terrorist_win_bomb"), "source": CFG},
        "cash_team_win_by_defusing_bomb": {"value": cfg_value(cfg, "cash_team_win_by_defusing_bomb"), "source": CFG},
        "cash_team_planted_bomb_but_defused": {"value": cfg_value(cfg, "cash_team_planted_bomb_but_defused"), "source": CFG},
        "cash_player_bomb_planted": {"value": cfg_value(cfg, "cash_player_bomb_planted"), "source": CFG},
        "cash_player_bomb_defused": {"value": cfg_value(cfg, "cash_player_bomb_defused"), "source": CFG},
    }
    bomb_note = ("Not stored in weapons.vdata, items_game.txt, convars.txt or gamemode_competitive.cfg (searched for plant/defus). "
                 "The timings are hard-coded in the server binary, so no file source could be verified here.")
    bomb = {
        "plant_time": {"value": None, "source": None, "note": bomb_note, "community_unverified": 3.2},
        "defuse_time_no_kit": {"value": None, "source": None, "note": bomb_note, "community_unverified": 10.0},
        "defuse_time_kit": {"value": None, "source": None, "note": bomb_note, "community_unverified": 5.0},
        "c4_timer": {"value": num(cvar(cv, "mp_c4timer")), "source": CV, "note": "seconds from plant to explosion"},
    }
    player = {
        "eye_height_stand": {"value": 64, "source": "docs/CONTRACTS.md convention (CS2 PLAYER_EYE_LEVEL 64.09 per community crate cs2-nav, unverified)"},
        "player_width": {"value": 32, "source": "docs/CONTRACTS.md convention"},
        "player_height_stand": {"value": 72, "source": "docs/CONTRACTS.md convention"},
        "tick_rate": {"value": 64, "source": "docs/CONTRACTS.md"},
    }
    return {
        "version": 1,
        "sources": {"repo": "SteamDatabase/GameTracking-CS2 (raw.githubusercontent.com, master)", "files": FILES},
        "movement": movement, "round": rounds, "bomb": bomb, "player": player,
        "notes": "value null = could not be verified from a game file; see note / community_unverified.",
        "attribution": "Valve game files via SteamDatabase/GameTracking-CS2; Counter-Strike 2 is Valve's; see NOTICE",
    }


def main(argv=None) -> int:
    import argparse
    argparse.ArgumentParser(
        description="Download Valve game files (cached in $CS2BOT_DATA/gt) and write web/assets/weapons.json and constants.json."
    ).parse_args(argv)
    OUT.mkdir(parents=True, exist_ok=True)
    weapons, unmapped = build_weapons()
    (OUT / "weapons.json").write_text(json.dumps(weapons, indent=1) + "\n")
    (OUT / "constants.json").write_text(json.dumps(build_constants(), indent=1) + "\n")
    print(f"weapons.json: {len(weapons)} entries; vdata entries without item def index: {unmapped}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
