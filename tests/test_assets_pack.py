import glob
import json
import os
import shutil
import struct
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "web" / "assets" / "de_dust2"


def test_kv3_parser_and_scalar_forms():
    from cs2bot.assets.weapons import parse_kv3, as_list
    kv = parse_kv3('<!-- kv3 -->\n{\n\tweapon_x = \n\t{\n\t\tm_nDamage = 36\n\t\tm_flMaxSpeed = [ 215.0, 100.0 ]\n'
                   '\t\tm_bIsFullAuto = true\n\t\tm_szName = "weapon_x"\n\t\tsub = \n\t\t{\n\t\t\ta = resource_name:"p"\n\t\t}\n\t}\n}\n')
    w = kv["weapon_x"]
    assert w["m_nDamage"] == 36 and w["m_flMaxSpeed"] == [215.0, 100.0] and w["m_bIsFullAuto"] is True
    assert w["m_szName"] == "weapon_x" and w["sub"]["a"] == "p"
    assert as_list(3.0) == [3.0, 3.0]


def test_weapons_json():
    w = json.loads((ROOT / "web/assets/weapons.json").read_text())
    ak = w["7"]
    assert ak["name"] == "ak47" and ak["category"] == "rifle" and ak["damage"] == 36
    assert ak["armor_ratio"] == 1.55 and ak["clip"] == 30 and ak["reserve"] == 90 and ak["max_speed"] == 215
    assert w["9"]["max_speed"] == 200 and w["9"]["max_speed_alt"] == 100  # AWP scoped
    cats = {"pistol", "smg", "rifle", "sniper", "shotgun", "mg", "knife", "grenade", "c4", "other"}
    assert all(v["category"] in cats for v in w.values())


def test_sample_weapon_ids_all_mapped():
    from cs2bot import paths
    files = glob.glob(str(paths.HF_SAMPLE_DIR / "labels/*/*/states.parquet"))
    if not files:
        pytest.skip("no hf sample")
    import pandas as pd
    w = json.loads((ROOT / "web/assets/weapons.json").read_text())
    ids = set()
    for f in files:
        ids |= {int(i) for i in pd.read_parquet(f, columns=["active_weapon_id"]).active_weapon_id.dropna().unique()}
    unmapped = sorted(i for i in ids if str(i) not in w)
    assert unmapped == [0], unmapped  # id 0 = no active weapon (dead players)


def test_constants_json():
    c = json.loads((ROOT / "web/assets/constants.json").read_text())
    assert c["movement"]["sv_accelerate"]["value"] == 5.5
    assert c["movement"]["sv_friction"]["value"] == 5.2
    assert c["round"]["mp_freezetime"]["value"] == 15 and c["round"]["mp_c4timer"]["value"] == 40
    assert c["bomb"]["plant_time"]["value"] is None and c["bomb"]["plant_time"]["note"]


def test_map_pack_files():
    mp = json.loads((PACK / "map.json").read_text())
    assert (mp["pos_x"], mp["pos_y"], mp["scale"], mp["size"]) == (-2476, 3239, 4.4, 1024)
    assert len(mp["spawns"]["T"]) >= 5 and len(mp["spawns"]["CT"]) >= 5
    for s in mp["bombsites"].values():
        assert len(s["poly"]) >= 3
    assert "LongA" in mp["places"] and "TSpawn" in mp["places"]
    nav = json.loads((PACK / "nav.json").read_text())
    ids = {a["id"] for a in nav["areas"]}
    assert len(ids) == 2242
    assert all(c in ids for a in nav["areas"] for c in a["conn"])
    assert sum(1 for a in nav["areas"] if a["place"]) > 2000
    head = (PACK / "geometry.bin").read_bytes()[:16]
    magic, ver, nv, nt = struct.unpack("<4sIII", head)
    assert magic == b"AWMH" and nt == 239917
    assert (PACK / "radar.png").read_bytes()[:4] == b"\x89PNG"


def test_spawns_and_sites_are_where_expected():
    mp = json.loads((PACK / "map.json").read_text())
    # T spawn is south-west (low y), CT spawn is north (high y); site A is east, site B is west
    assert all(p[1] < 0 for p in mp["spawns"]["T"]) and all(p[1] > 2000 for p in mp["spawns"]["CT"])
    ax = sum(p[0] for p in mp["bombsites"]["A"]["poly"]) / len(mp["bombsites"]["A"]["poly"])
    bx = sum(p[0] for p in mp["bombsites"]["B"]["poly"]) / len(mp["bombsites"]["B"]["poly"])
    assert ax > 500 and bx < -1000


@pytest.mark.skipif(shutil.which("node") is None, reason="node not available")
def test_los_node_tests(tmp_path):
    """Geometry/BVH checks plus parity with awpy on 20,000 cases.

    If the cases file is missing, it is generated into tmp_path (needs awpy and awpy-data). If that is
    impossible the parity part is reported as SKIPPED with a reason, never as a silent pass.
    """
    from cs2bot import paths
    env = dict(os.environ)
    cases = Path(env.get("LOS_CASES") or paths.LOS_CASES)
    if not cases.exists():
        cases = tmp_path / "los_cases.json"
        g = subprocess.run([sys.executable, "-m", "cs2bot.assets.make_los_cases", "20000", str(cases)],
                           capture_output=True, text=True, cwd=ROOT, timeout=900)
        if g.returncode != 0 or not cases.exists():
            env["LOS_SKIP_OK"] = "1"
            r = subprocess.run(["node", str(ROOT / "tests" / "los_parity.mjs")], capture_output=True, text=True, env=env)
            assert r.returncode == 0, r.stdout + r.stderr  # the non-parity checks still must pass
            pytest.skip("LOS parity NOT run: could not generate cases (needs awpy + awpy-data): " + (g.stderr or g.stdout)[-300:])
    env["LOS_CASES"] = str(cases)
    r = subprocess.run(["node", str(ROOT / "tests" / "los_parity.mjs")], capture_output=True, text=True, env=env)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "parity:" in r.stdout, "parity check did not run:\n" + r.stdout
