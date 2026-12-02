# Feasibility

This file records what was tested in this container before the build. It is based on the probe log at `/home/user/cs2-data/probes_summary.txt`. Numbers are copied from that log. Items marked "not tested" were not run.

## Summary

Everything needed for a first de_dust2 build can be reached from this container. Non-video pro data is available without a token. The Hugging Face dataset `ArnieRamesh/CounterStrike-Dataset` stores per-match Parquet files for de_dust2 (64 Hz states, actions, events, and camera-visibility labels). Its 1k release has 40 Dust2 matches and a 1.471 GB core. The Hugging Face mirror `blanchon/opencs2_dataset_demo` provides raw pro `.dem` files. One of them was parsed end to end with demoparser2 0.42.2. awpy 3.3.1 map assets for release 2000951 downloaded and loaded. They give a radar image, a nav mesh with 2242 areas, and a collision mesh with 239,917 triangles for line of sight. Blocked: HLTV (Cloudflare challenge), most GitHub API calls, and any GPU. No open-source CS2 top-down simulator exists to reuse, so the simulator must be written. Walk and crouch speed fractions are not confirmed by any game file. The MLMove trained weights are not released, so any model must be trained on our own data. Most data sources are non-commercial or have unclear rights.

> **Correction (after the data pipeline ran):** the probes said ticks run from freeze end to round end. That holds only for a match's first round. Later rounds start at `round_start` and include the freeze time (usually 20 s). Use the `round_freeze_end` event as t = 0. See `docs/DATA.md` for this and other data quirks.

## Pro data on Hugging Face

| Item | Status | Evidence |
|---|---|---|
| Access without a token | works | Dataset `ArnieRamesh/CounterStrike-Dataset` ([link](https://huggingface.co/datasets/ArnieRamesh/CounterStrike-Dataset)) reports `gated:false`. Repo sha `4a431fb0123d1c8deb11059cca56d5cdc326232f`, lastModified 2026-12-01. The tree has 33,538 entries: 28,779 files totalling 19,292 GB. |
| Non-video labels, separate from video | works | `labels/` and `annotations/` hold standalone Parquet per match. The WebDataset shards (`shards/*.tar`) bundle `rgb.mp4` with the labels, so the shards mean downloading video. |
| Official loader `modalities=` option | partial | Accepts only `audio`, `masks`, `depth`. The base shard (`rgb`, `actions`, `states`) is always downloaded, 0.28 to 1.6 GB each, 5 rounds per shard. Does not avoid video. Loader code was read, not run (it needs Python 3.12, uv and av). |
| Label access that avoids video | works | `hf_hub_download` of single Parquet files, or the loader's `label_path()` / `label_paths()`. |
| Remote column-projected read | works | `states.parquet` for match `0312516b8d`: 6 of 34 columns read in 2.2 s, about 18.6 MB fetched. The file is 20,916,737 bytes and has 1,441,321 rows. Projection saves little, because position and velocity columns dominate the size. |
| `states.parquet` | works | Match `b622e9b30d`: 924,000 rows (16 rounds x 10 players x ticks), 34 columns. Keys `tick`, `player_id` (0 to 9), `round_idx`. Position, `pitch`, `yaw`, velocity, `last_place_name`, `active_weapon_id`, `inventory_ids`, scope, reload, ammo, alive, health, armor, helmet, defuser, bomb, balance, flash duration, `team_num` (2 = T, 3 = CT), scores, kills. Ticks are contiguous at 64 Hz from freeze end to round end. |
| `actions.parquet` | works | Same 924,000 rows and keys as `states`. Columns: `delta_pitch`, `delta_yaw` (wrapped to [-180, 180)), 12 boolean buttons (`forward`, `back`, `left`, `right`, `jump`, `duck`, `walk`, `fire`, `rightclick`, `reload`, `inspect`, `use`), and `weapon_select`. Mean rates: fire 0.091, forward 0.418, walk 0.125. |
| `events.parquet` | works | 3,278 rows, 33 columns, 21 event types (for example `weapon_fire` 2014, `player_hurt` 411, `grenade_thrown` 241, `player_death` 116, `flashbang_detonate` 94). |
| `visibility.parquet` | works, partial coverage | 256,675 rows at 32 Hz (`tick` stride 2). Per player: `relation`, `bbox`, `line_of_sight`, `smoke_possible`, `visible`. `visible` = `line_of_sight` AND NOT `smoke_possible`. Means: 3.18 entries per frame, LOS 0.177, visible 0.163. Method string: `approximate_body_bounds_awpy_static_geometry_smoke_spheres`, `map_version=2000930`. Only living players in the POV camera view are listed. Exists only for the 40 matches in the 1k release. |
| `cameras.parquet` | works, not needed | 513,350 rows. POV and viewmodel camera matrices. Not used by a top-down bot. |
| Metadata | partial | `metadata/matches.parquet`: 318 rows. `hltv_url` is null for all 318. Players are anonymous (ids 0 to 9 per match). No SteamIDs or names. `clips.parquet`: 65,080 rows. |
| 1k release, de_dust2 | works | 40 matches, 804 rounds, 153.01 POV-hours. Split: train 30, val 5, test 5. Recon release has 5 Dust2 matches. Core sizes: actions 0.174 GB, states 0.931 GB, events 0.005 GB, visibility 0.361 GB, total 1.471 GB. Cameras add 2.434 GB (3.905 GB total). Per match: states about 23 MB, actions 4.3 MB, events 0.13 MB, visibility about 9 MB. |
| Dust2 matches beyond 1k | partial | 1,925 matches under `labels/map=de_dust2`. 1,885 of them are in no manifest and have no metadata rows or split. Their size: actions 8.17 GB, states 43.93 GB, events 0.242 GB, about 52.3 GB, no visibility. Sample `001cd2419a`: 1,117,830 rows, 13 rounds, 10 players. README says 10k is "In progress (pending HF storage grant)". |
| Files to skip | n/a | For the Dust2 1k release: `poses` 380.9 GB, RGB shards 230.1 GB, masks 25.2 GB, depth 234.8 GB. |
| Sound or footstep events | blocked | None in this dataset. Hearing must be estimated from weapon fire, grenade, bomb events, velocity and the walk/duck buttons. |
| Demo files and HLTV links | blocked | No `.dem` files in the repo. `hltv_url` is null. Only `demo_sha256` is given. The README points to `scripts/README.md`, which expects a local demo path or an S3 bucket. Not tested further. |

## Raw demos and parsers

| Item | Status | Evidence |
|---|---|---|
| Pro demo source: `blanchon/opencs2_dataset_demo` | works (download); rights unclear | [Hugging Face dataset](https://huggingface.co/datasets/blanchon/opencs2_dataset_demo), not gated. 1988 `.dem` files, 137 metadata Parquet files (16 MB). de_dust2: 399 metadata rows, 398 `.dem` files. Patch 14141. Dates 2026-03-23 to 2026-04-20. Dust2 total 185.9 GB, median 446 MB, smallest 223,960,737 bytes. HLTV stars: 349 Dust2 maps have 0 stars, 50 have 1 to 5. Events include IEM Rio 2026 (16 Dust2 maps) and PGL Bucharest 2026 (15). Dataset card says CC BY 4.0, but the README says demos were "scraped from HLTV.org". Redistribution rights are unclear. |
| Single demo download | works | `infinite-talent-vs-og-m1-dust2.dem`: 279,275,582 bytes in 10.6 s. SHA-256 `0edacf4d1b98f61c2124d46618a581861281f862fc1099fee48a9a41a0de9afa`. Event per meta.json: "BC Game Masters Championship Season 1". HLTV demo_id 106109 ([demo page](https://www.hltv.org/download/demo/106109)). |
| Demo header | works | demoparser2 0.42.2: `map_name` de_dust2, `patch_version` 14141, `demo_version_name` valve_demo_2, `demo_file_stamp` PBDEMS2. Server name `DracuLAN S3` does not match the event name in meta.json, so scraped metadata may not always match the demo. |
| Tick rate and completeness | works | 64.0 ticks per game second. Every tick present (gap always 1). Ticks 0 to 109,025 (about 28.4 min). No warmup ticks. 14 rounds: CT won rounds 1 to 6 and 8 to 12, T won rounds 7, 13 and 14. The log also says "13-1", which does not match that list, so the score is unresolved. |
| Per-tick player table (`parse_ticks`) | works | 20 props in 2.0 s. 1,090,260 rows (109,026 ticks x 10 players). 852,521 rows with `is_alive` true. `FIRE` true on 47,699 rows. 24 distinct non-empty `last_place_name` values. Saved as Parquet: 18.5 MB. |
| Event tables | works | `player_death` 100, `player_hurt` 377, `weapon_fire` 1772, `smokegrenade_detonate` 72 (with x, y, z), `flashbang_detonate` 90, `hegrenade_detonate` 42, `inferno_startburn` 51, `bomb_planted` 5 (with site), `bomb_defused` 3, `bomb_exploded` 1, `player_sound` 10,430. `parse_grenades` gave 1,442,923 rows of grenade trajectories. |
| Extra per-tick props | works | Present: `FORWARD`, `BACK`, `LEFT`, `RIGHT`, `JUMP`, `DUCK`, `RELOAD`, `USE`, `RIGHTCLICK`, `ZOOM`, `INSPECT`, `SCOREBOARD`, `buttons`, `is_scoped` (true on 30,188 rows), `ducked`, `is_walking`, `spotted` (true on 70,082 rows), `flash_duration`, `inventory`, `is_defusing`, `has_defuser`, `has_helmet`, `usercmd_mouse_dx` (non-zero on 287,455 rows), `usercmd_mouse_dy`, `usercmd_viewangle_x/y`, `usercmd_buttonstate_1`. Not found as columns: `WALK`, `m_bSpottedByMask`, `in_crouch`, `usercmd_forwardmove`. |
| Missing events | partial | `player_footstep`, `player_jump`, `player_blind` absent in this demo (later found: `player_blind` exists in 6 of the 40 release matches, see DATA.md quirk 10). `round_end` is not a native event (demoparser2 rebuilds it). Use `player_sound` and `flash_duration` instead. |
| Position props | works (per README) | `X`, `Y`, `Z`, `yaw`, `pitch`, `velocity_X/Y/Z`, `health`, `armor_value`, `active_weapon_name`, `last_place_name`, `is_alive`, `team_num`. Names taken from the [demoparser2 README](https://raw.githubusercontent.com/LaihoE/demoparser/main/README.md) and confirmed on the demo above. |
| awpy `Demo` parser on a `.dem` | not tested | No demo was available in the tools probe. API stubs list `ticks`, `kills`, `damages`, `bomb`, `grenades`, `smokes`, `shots`, `snapshots`. Whether yaw, pitch, buttons and place are exposed was not checked. |
| Other demo sources | blocked or unknown | `KEDevO/CounterQuant-CS2-Demos` and `mikusama99/OpenCS2` return HTTP 401 (private or gated). `Unit293/CQ-Avatar-Training` is public, cc-by-4.0, with `avatar_sequences.parquet` (1,827,929 train and 202,652 val rows). These are processed per-player sequences, not demos. Content not tested. |
| HLTV direct download | blocked | `www.hltv.org/results`, `/` and `/download/demo/90000` return HTTP 403 with `cf-mitigated: challenge` (Cloudflare "Just a moment..."). The proxy connection itself succeeded. The challenge was not bypassed. |

## Map assets and line of sight

| Item | Status | Evidence |
|---|---|---|
| awpy map data download | works | `AWPY_DATA_DIR=... awpy get 2000951` returned 22 maps. Release 2000951 = patch 1.42.0.1, buildid 27045800, version_date Nov 30 2026. Zips: `geometry.zip` 47,257,297 B, `navs.zip` 7,683,060 B, `images.zip` 3,064,357 B. An earlier attempt in the demo probe failed with HTTP 403; the later explicit-version run succeeded. |
| Automatic "latest" lookup | blocked | `api.github.com` returns 403. Pass the version explicitly (`2000951`). |
| de_dust2 radar | works | `radars/de_dust2.png`: 176,194 bytes, 1024 x 1024 RGBA. Checked visually with a world grid and a nav overlay. No lower-level radar (single level). |
| World-to-radar transform | works | `map_data.json`: `pos_x` -2476.0, `pos_y` 3239.0, `scale` 4.4, `rotate` 1.0, `zoom` 1.1. `px = (x - pos_x) / scale`, `py = (pos_y - y) / scale`. Same values as the CONTRACTS.md transform. Rendered nav and grid line up with the radar. |
| Nav mesh | works | `NavMesh('de_dust2', version=2000951)`: 2242 areas, nav format 36.1, 6275 directed edges, 0 ladder references. Loads in 0.001 s. Centroid range: x -2193 to 1781, y -1161 to 3101, z -174 to 194. Exported to `de_dust2_nav.json` (379,318 bytes). |
| Pathfinding | works | T spawn to CT spawn: 75 areas, about 5219 units (weight = distance), or 65 areas (weight = hops). Another run from (-680, -800, 100) to (250, 2300, -100): 73 areas, about 4909 units, 0.73 ms. Spawn coordinates in the probes were read off the radar, not taken from game data. |
| Callout (place) names in the nav | blocked | The nav (v36.1 via awpy) has no place field. Callouts must come from demo `last_place_name`, then be assigned to nav areas by majority vote. |
| Collision mesh | works | `geometry/de_dust2.mesh`: 4,344,292 bytes. `AWMH`, version 1, 122,106 vertices, 239,917 triangles. The byte count matches the layout exactly. Loads in 0.054 to 0.06 s. |
| Line-of-sight checks | works (static only) | At eye height (floor + 64): T spawn to CT spawn: not visible (3320 units). (1350, 600) to (1350, 1600): visible. (1350, 600) to LongA corner (1350, 2100): visible (1502 units). LongA corner to A site: visible. Mid doors to Xbox: visible. A site to B site: not visible. |
| LOS speed | works | `is_visible_many`: 200,000 rays in 0.070 s (about 2.86 M rays/s, 4 CPUs). Another run: 100,000 segments in 0.045 s (0.138 s with one thread). Single `is_visible`: about 390k/s. 10,000 single calls in 0.02 s. |
| LOS limits | known gap | Static geometry only. Ignores smokes, moving doors and bullet penetration. Smokes need a sphere test (spheres of radius 144 units, per CONTRACTS.md) or the `smokes=` parameter of `compute_map_control`. |
| `compute_map_control` | works | Methods `vision`, `raycast`, `reachability`: 2.5 ms, 3.9 ms, 1.3 ms. Takes yaw, `fov` (default 90), crouch and blind flags, and smoke spheres. Static geometry only. |
| Radar rendering (awpy `plot.frame`) | works | Mock players on the radar render at the correct places, with HP/armor bars and a short yaw tick. No view cone, so the viewer must draw cones itself. |
| Walk and duck speed fractions | partial (unconfirmed) | No cvar or game-file value found. Community values only: `cs2-nav` 0.3.20 constants `RUNNING_SPEED` 250, `CROUCHING_SPEED` 85 (0.34). A Steam comment claims walk 130 (0.52 x 250). CS:GO-era modifiers unconfirmed for CS2. Plan: measure from demo velocity with the WALK and DUCK buttons. |

## Toolchain

| Item | Status | Evidence |
|---|---|---|
| Machine | works | 4 CPUs, 15 GB RAM, 59 GB free disk at probe time. |
| Core tools | works | node v22.23.5, npm 10.9.9, python3 3.13.18, pip 24.0, uv 0.11.32, bun 1.4.4, go 1.24.7, openjdk 21.0.13.1, cargo and rustc 1.97.0, clang present. |
| Python packages (probe venv) | works | demoparser2 0.42.2, awpy 3.3.1 (own Rust parser `_awpy`, no longer depends on demoparser2), polars 2.2.0, pandas 3.1.2, pyarrow 26.0.1, numpy 2.5.5, pydantic 2.14.4, matplotlib 3.11.2, pillow 13.0.0, onnx 1.23.2, onnxruntime 1.32.0. Venv size about 607 MB. |
| GPU / CUDA | blocked | `nvidia-smi` not found. onnxruntime providers: `AzureExecutionProvider`, `CPUExecutionProvider` only. Training is CPU only. |
| PyTorch | partial | `pip index versions torch` lists 2.5.0 to 2.15.0. The CPU index `download.pytorch.org/whl/cpu` lists 2.15.0+cpu. Not installed in the probes, so an import was not tested. |
| onnxruntime-web and Vite | works | onnxruntime-web 1.31.1 and vite 8.4.0 in a throwaway project. `vite build` took 551 ms. WASM output 29,520.97 kB (7,066.50 kB gzip) plus a 408 kB JS chunk. |
| Python ONNX to browser | works | Tiny MatMul + Relu model (opset 17). Python output `[1.35, 1.60, 1.85]`. Same file in onnxruntime-web (WASM) in headless Chromium: exact match. Gotcha: `ort-wasm-simd-threaded.jsep.mjs` and `.wasm` must be served next to `ort.min.js`. |
| Playwright and Chromium | works | Playwright 1.63.0, Chromium 158.0.8127.36. 512 x 512 canvas with two dots and 90-degree view cones rendered at devicePixelRatio 1. Screenshot checked. |
| Rust to WASM | works | `rustup target add wasm32-unknown-unknown` worked. 407-byte `simcore.wasm` ran in node: `step(0, 250, 1/64)` = 21.484375. Edition 2024 needs `#[unsafe(no_mangle)]`. |
| wasm-pack | partial | Not installed. `wasm-pack` 0.15.1 is on crates.io. Not built. Plain cargo builds work, so it is optional. |
| Weapon constants | works | `weapons.vdata` from [SteamDatabase/GameTracking-CS2](https://raw.githubusercontent.com/SteamDatabase/GameTracking-CS2/master/game/csgo/pak01_dir/scripts/weapons.vdata): 242,985 bytes, KV3 text, last commit touching it `04d3e4a` on Oct 22 2026. 85 weapon entries extracted to JSON. Fields include `m_nDamage`, `m_flArmorRatio`, `m_flHeadshotMultiplier`, `m_flPenetration`, `m_flRange`, `m_flRangeModifier`, `m_flCycleTime`, `m_flMaxSpeed`, `m_iMaxClip1`, `m_nPrimaryReserveAmmoMax`. Reload time has no explicit field; `m_flDisallowAttackAfterReloadStartDuration` (AK 2.466667) is a proxy and needs checking against demo reload events. `items_game.txt` exists but was not downloaded. |
| Movement cvars | works | `DumpSource2/convars.txt` (464,779 bytes): `sv_accelerate` 5.5, `sv_accelerate_use_weapon_speed` true, `sv_friction` 5.2, `sv_stopspeed` 80, `sv_maxspeed` 320, `sv_airaccelerate` 12, `sv_air_max_wishspeed` 30, `sv_gravity` 800, `sv_jump_impulse` 301.99338, `sv_maxvelocity` 3500, `sv_staminamax` 80, `sv_enablebunnyhopping` false. |
| Competitive settings | works | `gamemode_competitive.cfg`: `mp_roundtime_defuse` 1.92, `mp_freezetime` 15, `mp_buytime` 20, `mp_maxrounds` 24, `mp_startmoney` 800. |
| Other web references | blocked | `developer.valvesoftware.com` 403. `steamanalyst.com` 403. `counterstrike.fandom.com` 402. `counterstrikewiki.com/Movement_Mechanics` loads but gives no walk or duck numbers. |

## Reusable open-source code

| Item | Status | Evidence |
|---|---|---|
| awpy 3.3.1 | works | [pnxenopoulos/awpy](https://github.com/pnxenopoulos/awpy), MIT, last commit 2026-11-22. Provides NavMesh, VisibilityChecker, compute_map_control, plot, and a demo parser. Tested for nav, LOS and plot. Demo parser not tested. |
| awpy-data, release 2000951 | works | [pnxenopoulos/awpy-data](https://github.com/pnxenopoulos/awpy-data), listed as MIT, last commit 2026-12-01. Asset license not checked separately. |
| demoparser2 0.42.2 | works | [LaihoE/demoparser](https://github.com/LaihoE/demoparser), MIT, last commit 2026-11-29. PyPI metadata has no license field. In-browser WASM build (`src/wasm`) not built or run. |
| cs2-nav 0.3.20 | partial | [JanEricNitschke/cs2_meeting_points](https://github.com/JanEricNitschke/cs2_meeting_points), MIT, last commit 2026-11-26. Rust port of awpy nav and visibility. Imported only. |
| MLMove and CSKnow | partial | [David-Durst/csknow](https://github.com/David-Durst/csknow), MIT, last commit `40c9691` on 2024-09-22. CS:GO only. Code read, not run. Paper [arXiv 2408.13934](https://arxiv.org/abs/2408.13934); project page [davidbdurst.com/mlmove](https://davidbdurst.com/mlmove/). No trained weights released. Model per paper and code: 10 player tokens, 3-layer MLP embedding to 256-d, 4-layer transformer (d=256), 97-way movement output, about 5.4M parameters, about 1.5 h on one RTX 4090 (paper). Supplemental zip has no code or weights. CSKnow sample tarball is 1,192,814,484 bytes. Full set: 30 GB compressed, 230 GB uncompressed, requester pays. No dataset license stated. |
| Pearce and Zhu behavioural cloning | partial (reference) | [TeaPearce/Counter-Strike_Behavioural_Cloning](https://github.com/TeaPearce/Counter-Strike_Behavioural_Cloning). No LICENSE file. README: personal and open research use, no commercial license. Last commit 2024-10-29. Pixel input, CS:GO. HF dataset [TeaPearce/CounterStrike_Deathmatch](https://huggingface.co/datasets/TeaPearce/CounterStrike_Deathmatch) has tag `license:mit`, 37 files; Dust2 deathmatch about 5500 HDF5 files (about 700 GB); expert Dust2 190 files (about 24 GB). |
| Open Pixel2Play (P2P) | partial (reference) | [elefant-ai/open-p2p](https://github.com/elefant-ai/open-p2p), MIT, last commit 2026-01-30. Model [elefantai/open-p2p](https://huggingface.co/elefantai/open-p2p) tagged MIT (150M, 300M, 600M, 1200M checkpoints). Dataset [elefantai/p2p-full-data](https://huggingface.co/datasets/elefantai/p2p-full-data) has "Modified MIT License"; game footage is subject to publisher EULAs. 108,851 clips, about 10,007 h. CS2 subset: 11 clips, 98,471 frames (about 1.4 h). Pixel-based. The 150M model needs 8 x H100 for about 70 h (paper). |
| CS Demo Manager (2D viewer) | partial (reference) | [akiver/cs-demo-manager](https://github.com/akiver/cs-demo-manager), MIT, last commit 2026-11-27. Canvas drawing code in `src/ui/match/viewer-2d/` (player dot with yaw triangle, grenades, shots, infernos). Tied to Electron and PostgreSQL. Not run. Parser [akiver/cs-demo-analyzer](https://github.com/akiver/cs-demo-analyzer): MIT, Go, demoinfocs-golang v4.5.1. |
| sparkoo/csgo-2d-demo-viewer | partial | [sparkoo/csgo-2d-demo-viewer](https://github.com/sparkoo/csgo-2d-demo-viewer), live at [2d.sparko.cz](https://2d.sparko.cz). MIT, last commit 2026-11-17. Go-to-WASM parser in a web worker, Preact and Vite frontend. Closest browser starting point. Not built. |
| shuji-koike/csgo | partial | [shuji-koike.github.io/dem](https://shuji-koike.github.io/dem), CC BY-NC 2.0, last commit 2024-12-23. Experimental CS2 support. Not run. |
| linus4/csgoverview | partial | MIT, Go and SDL desktop, CS:GO, last commit 2024-05-11. Not run. |
| boltgolt/boltobserv | not usable as code | [boltgolt/boltobserv](https://github.com/boltgolt/boltobserv), GPL-3.0. Live GSI radar, not a replay. Last commit 2026-05-15. |
| csknow web_vis | partial | MIT, TypeScript canvas, CS:GO. Not run. |
| LaihoE/demoparser-wasm-demo | unclear | [LaihoE/demoparser-wasm-demo](https://github.com/LaihoE/demoparser-wasm-demo). No LICENSE file found. Last commit 2025-06-10. Not run. |
| DZSimulator | not available | [lacyyy/DZSimulator](https://github.com/lacyyy/DZSimulator) (CS:GO Danger Zone). `git clone` failed: repo not publicly reachable. |
| demotracer | not usable as code | [unicbm/demotracer](https://github.com/unicbm/demotracer), AGPL-3.0. Replays CS2 rounds through bots on a local server. Not a simulator. |
| AtomicBool/cs2-map-parser | unclear | [AtomicBool/cs2-map-parser](https://github.com/AtomicBool/cs2-map-parser). C++, vphys to `.tri`. No license file. Not run. |
| ValveResourceFormat | partial | [ValveResourceFormat/ValveResourceFormat](https://github.com/ValveResourceFormat/ValveResourceFormat), MIT, C#. Decompiles CS2 maps, physics and radar. Last commit 2026-12-01. Not run. |
| recastnavigation | partial | [recastnavigation/recastnavigation](https://github.com/recastnavigation/recastnavigation), zlib, C++. Generic navmesh building. Not run. |
| Open-source CS2 top-down simulator | not found | Searches found none. The simulator must be written. awpy supplies walkable areas and line of sight. |

## Blockers and workarounds

- **HLTV is behind Cloudflare** (HTTP 403, challenge page). Workaround: use the Hugging Face mirror `blanchon/opencs2_dataset_demo`.
- **GitHub API is blocked** (`api.github.com`, `codeload.github.com`, and most `github.com` repo APIs return 403). Release assets and `raw.githubusercontent.com` work. Workaround: pass awpy's version explicitly (`2000951`), and fetch single files from raw.githubusercontent.com. Git clone over https to public repos worked.
- **`modalities=` in the official loader still downloads RGB.** Workaround: download `labels/*.parquet` and `annotations/*.parquet` directly.
- **Visibility labels exist only for the 40 matches in the 1k release.** For the other 1,885 Dust2 matches, compute visibility with awpy `VisibilityChecker` (the same method the dataset uses).
- **No sound events in the ArnieRamesh data.** Estimate hearing from weapon fire, grenades, bomb events, velocity and buttons. Demos do have `player_sound` (10,430 rows in one demo), so demo-based data can use it.
- **Players are anonymous and HLTV links are missing.** Pro players cannot be matched to HLTV records.
- **Nav mesh has no callout names.** Use majority-vote `last_place_name` from demos.
- **LOS ignores smokes, moving doors and penetration.** Add smoke spheres in code.
- **Walk and duck speed fractions are unconfirmed.** Measure them from demo data.
- **Reload time has no explicit field** in `weapons.vdata`. Check the proxy field against demo reload events.
- **No GPU.** Keep models small. Train on the 4-core CPU.
- **Trained MLMove weights are not released.** Re-implement the architecture and retrain on own CS2 data.
- **Some sources returned 401, 402 or 403** (KEDevO, mikusama99, developer.valvesoftware.com, steamanalyst, counterstrike.fandom). None were bypassed.
- **Several lines of the probe log end mid-sentence** (the visibility line, the "Demo parser" line, the "Caveats" line in the toolchain probe, and the "Main gaps" line). Those details are missing from the log.

## Licenses

- `ArnieRamesh/CounterStrike-Dataset` (non-video labels, visibility): CC BY-NC 4.0, non-commercial use only.
- `blanchon/opencs2_dataset_demo` (raw demos): dataset card says CC BY 4.0, but demos were scraped from HLTV. Redistribution rights unclear.
- `Unit293/CQ-Avatar-Training`: cc-by-4.0 (content not tested).
- awpy: MIT. awpy-data: listed as MIT, asset license not checked separately.
- demoparser2 (LaihoE/demoparser): MIT.
- cs2-nav: MIT.
- MLMove / csknow code: MIT. CSKnow data: no license stated.
- Pearce and Zhu code: no LICENSE file, non-commercial statement in README. HF dataset tag: MIT.
- Open P2P code: MIT. Weights tag: MIT. Dataset: "Modified MIT License", game footage subject to EULAs.
- CS Demo Manager and cs-demo-analyzer: MIT.
- sparkoo/csgo-2d-demo-viewer: MIT.
- shuji-koike/csgo: CC BY-NC 2.0.
- linus4/csgoverview: MIT.
- csknow web_vis: MIT.
- boltgolt/boltobserv: GPL-3.0.
- unicbm/demotracer: AGPL-3.0.
- LaihoE/demoparser-wasm-demo: no LICENSE file found.
- AtomicBool/cs2-map-parser: no license file.
- ValveResourceFormat: MIT.
- recastnavigation: zlib.
- lacyyy/DZSimulator: MIT per search snippet only (not cloned).
- SteamDatabase/GameTracking-CS2 (weapons.vdata, convars.txt): license not checked.
- Game-derived map assets (awpy-data): license not checked.

## What this means for the build

- Use the per-match Parquet under `labels/` and `annotations/` from `ArnieRamesh/CounterStrike-Dataset`. Do not use the WebDataset shards. Start with the 40-match 1k set (1.471 GB core; split train 30, val 5, test 5).
- The ArnieRamesh data is non-commercial (CC BY-NC 4.0). Keep that in mind for any published model or data.
- Parse raw demos with demoparser2 (about 2.0 s for the 20-prop per-tick table of one demo; 18.5 MB Parquet). Keep demo files and derived tables out of git, per the project rule. Clarify rights for the `blanchon` mirror before publishing anything derived from it.
- Use awpy for the nav mesh and LOS. Add smokes in code. Build the nav-to-callout mapping from `last_place_name`.
- Take weapon and movement constants from `weapons.vdata` (85 weapons) and `convars.txt`. Measure walk and duck speed from demo data instead of hard-coding 130 or 85.
- The design docs assume sound events. The ArnieRamesh data has none. Demo `player_sound` can supply them for demo-based data. For the 1k labels, estimate hearing from events and movement.
- Viewer: start from sparkoo/csgo-2d-demo-viewer (MIT) or port the canvas drawing code from CS Demo Manager (MIT). Draw view cones and knowledge overlays in our own code. onnxruntime-web runs an exported model in the browser, so the trained brain can drive the viewer.
- Simulator: write it. Core in TypeScript or Rust compiled to WASM (both verified buildable here).
- Brain: use MLMove's design (MIT code) as a blueprint. Retrain on CS2 data on CPU. Port MLMove's humanness metrics for evaluation.
- Coordinates: the CS2 nav bounds match MLMove's bounds within about 60 units, and the radar origin matches the CS2 awpy map data, so one world frame works for both.
