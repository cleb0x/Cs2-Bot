# Asset pack: de_dust2

Everything here is built by scripts under `cs2bot/assets/`; nothing is edited by hand. Raw inputs live outside git in `$CS2BOT_DATA/`.

| Asset | Path | Built by |
|---|---|---|
| Radar image (1024x1024) | `web/assets/de_dust2/radar.png` | copy of awpy-data `radars/de_dust2.png` |
| Collision mesh (239,917 triangles, 4.3 MB) | `web/assets/de_dust2/geometry.bin` | copy of awpy-data `geometry/de_dust2.mesh` |
| Nav mesh (2,242 areas) with place labels | `web/assets/de_dust2/nav.json` | `build_map_pack.py` |
| Map metadata, spawns, bombsites, place anchors | `web/assets/de_dust2/map.json` | `build_map_pack.py` |
| Weapon stats keyed by item definition index (71 entries) | `web/assets/weapons.json` | `weapons.py` |
| Movement, round and bomb constants with sources | `web/assets/constants.json` | `weapons.py` |
| Browser/Node LOS raycaster | `web/js/los.js` | hand-written |
| Alignment check image | `docs/img/map_pack_check.png` | `build_map_pack.py` |

Rebuild:

```
export CS2BOT_DATA=~/cs2-data               # default root outside git (cs2bot/paths.py)
export AWPY_DATA_DIR=$CS2BOT_DATA/awpy-data # default
python -m cs2bot.assets.build_map_pack     # needs awpy-data release 2000951; downloads a 5-match sample on first run
python -m cs2bot.assets.weapons            # downloads Valve game files via raw.githubusercontent.com (cached in $CS2BOT_DATA/gt/)
python -m cs2bot.assets.make_los_cases     # writes $CS2BOT_DATA/los_cases.json (20,000 cases + awpy answers)
node tests/los_parity.mjs; node tests/los_basic.mjs; pytest tests/test_assets_pack.py   # parity needs los_cases.json; without it the node test exits 2 (LOS_SKIP_OK=1 skips) and pytest generates the cases
```

## Map pack

- Radar transform is checked against awpy `map_data.json` (`pos_x -2476, pos_y 3239, scale 4.4`); the build asserts it.
- **Player sample.** Five Dust2 matches (sorted match-folder indices 0, 400, 800, 1200, 1600 of `labels/map=de_dust2/`: `001cd2419a`, `296334dd19`, `5073878b5b`, `7689aec629`, `9e4c21ed44`) are downloaded to `$CS2BOT_DATA/hf-sample/` (`states.parquet` only). Alive players at every 8th tick with a non-empty `last_place_name` give 590,454 position samples.
- **Area place.** A sample point belongs to an area when it is inside the area polygon in 2D and within 25 units of the area's z range; if several areas qualify the one whose mean corner z is closest wins. The area `place` is the majority `last_place_name` of its points. 1,819 of 2,242 areas were hit by the sample. The remaining 423 are filled by up to three rounds of majority vote over connected, already-labelled neighbours (these carry an extra key `"inferred": true`; 388 of them got a label, 35 stay `""`). Contract fields are unchanged; `inferred` is an optional extra.
- **Place anchors** (`places`): median position of all samples per place name (24 names; empty names are dropped).
- **Spawns:** positions of alive players at the first tick of each round, per team and match, clustered greedily (radius 20 u, at least 3 sightings): 15 T spots, 5 CT spots from 355 first-tick positions per team. The sample only ever shows these spots, so CT has fewer distinct spots than the 10 slots the game has; use them as spawn spots, not as the full slot list.
- **Bombsites:** convex hull of the corners of areas whose observed (not inferred) place is `BombsiteA` / `BombsiteB`. Note that `BombsiteB` is the whole callout region (it reaches towards the tunnels exit), so the hull is larger than the plant zone. Treat it as "callout region", not "plantable area".
- `bounds` is the min/max over all nav corners.

## Weapons and constants

- Sources (all `raw.githubusercontent.com/SteamDatabase/GameTracking-CS2/master/`): `game/csgo/pak01_dir/scripts/weapons.vdata` (KV3 text, stats), `game/csgo/pak01_dir/scripts/items/items_game.txt` (item definition index to internal name), `DumpSource2/convars.txt`, `game/csgo/cfg/gamemode_competitive.cfg`.
- `weapons.vdata` carries no item index; the index comes from `items_game.txt` (top-level `items` block, `name` field). Stats follow the `_base` chain. `max_speed` / `max_speed_alt` are the two entries of `m_flMaxSpeed` (e.g. AWP 200 / 100 scoped). `cycle_time` is the first entry of `m_flCycleTime` (`cycle_time_alt` the second, e.g. Glock burst). `reserve` = `m_nPrimaryReserveAmmoMax * clip` when `m_bReserveAmmoAsClips` (AK 90, AWP 10, Glock 60). Extra keys beyond the contract: `cycle_time_alt, num_bullets, full_auto, price, kill_award, spread, inaccuracy_*, recovery_time_stand`.
- `weapon_knife_twinblade` is in the vdata but has no item index in items_game.txt, so it is skipped. Items such as kevlar, defuser, taser and healthshot are included with category `other`.
- **Coverage check:** every distinct `active_weapon_id` in the 5 sample matches (40 values) maps to an entry, except id `0` (no active weapon; 200,494 rows, dead players). Knife skins seen (505, 507, 508, 515, 517, 518, 519, 523, 525) are all mapped.
- `constants.json`: every value has a `source`. Movement: sv_accelerate 5.5, sv_friction 5.2, sv_stopspeed 80, sv_maxspeed 320, sv_gravity 800, sv_jump_impulse 301.99 (convars.txt). Round: mp_roundtime_defuse 1.92 min (= 115 s), mp_freezetime 15, mp_buytime 20, mp_maxrounds 24 (gamemode_competitive.cfg), mp_c4timer 40 (convars.txt default).
- **Unverified, stored as null with a note:** walk and crouch speed modifiers, bomb plant time, defuse time with and without kit. No cvar or game file contains them. The notes record the community values (walk 0.52, crouch 0.34, plant 3.2 s, defuse 10 s / 5 s) under `community_unverified` only; do not treat them as measured.

## Line of sight (`web/js/los.js`)

`loadLOS(url, { buffer?, fetch? })` returns `{ visible(ax,ay,az,bx,by,bz), intersect(...), triCount, nodeCount, buildMs }`. A median-split BVH (4 triangles per leaf, flat typed arrays, depth-first node order, triangles pre-packed as `v0, e1, e2`) is traversed with an explicit stack; each leaf triangle is tested with Moller-Trumbore (no backface culling, segment parameter in (0, 1)). `visible` exits at the first hit; `intersect` returns the distance to the closest hit or `-1`. Static geometry only: smokes are the caller's job (CONTRACTS).

### Parity vs awpy `VisibilityChecker('de_dust2', version=2000951)`

20,000 random pairs (seed 12345) between random points on nav areas (area picked by polygon area, point by barycentric sampling, z interpolated, +64 eye height, coordinates on a 0.25 grid so float32 and float64 inputs are identical). Half of the B points are drawn from areas within 700 u of A (11,043 pairs end up < 800 u, 8,957 >= 800 u). awpy says visible for 39.9% (68.7% of near, 4.3% of far).

| Measure | Result |
|---|---|
| Agreement | 20,000 / 20,000 = 100.000% (near 11,043/11,043, far 8,957/8,957) |
| Disagreements | none (no pattern to report) |
| BVH build (Node 22, includes parsing) | about 200 to 250 ms (131,071 nodes) |
| Throughput (Node 22, one core) | about 270,000 segments/s in the test run (up to about 315,000 steady state); machine dependent, the test only fails below 50,000 |
| T spawn to CT spawn | blocked |
| Along Long A (1,451 u, between two LongA areas) | visible |

Reproduce with `python -m cs2bot.assets.make_los_cases && node tests/los_parity.mjs`.

## Licences

- awpy and awpy-data: MIT. The radar and the collision/nav meshes are derived from Valve's game files (Counter-Strike 2 assets); they are used here for the research simulator, and Valve keeps its rights in them.
- `weapons.json` and `constants.json` are values read from Valve game files via SteamDatabase/GameTracking-CS2 (a public tracking mirror).
- Place names, spawns and anchors are derived from the Hugging Face dataset `ArnieRamesh/CounterStrike-Dataset` (CC BY-NC 4.0): non-commercial use only. The raw sample parquet files are not committed.
