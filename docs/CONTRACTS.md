# Data contracts

The parts of this project are built in parallel, so every file passed between them has a fixed format. This document defines those formats.
If you change a format, update this file in the same PR.

## Shared conventions

- **Map:** `de_dust2` only (for now). CS2 world units: 1 unit ≈ 1 inch; a player is 32 units wide and 72 tall; eye height is 64 above the feet.
- **Coordinates:** CS2 world `x, y, z`. Radar pixel transform (awpy map data, release `2000951`):
  `px = (x - pos_x) / scale`, `py = (pos_y - y) / scale`, with `pos_x = -2476`, `pos_y = 3239`, `scale = 4.4`, radar image `1024×1024`.
- **Yaw:** CS2 degrees, `0` = +x (east on radar), `90` = +y (north, i.e. up on the radar). On a canvas (y down) the screen angle is `-yaw`.
- **Teams:** `"T"` (team_num 2) and `"CT"` (team_num 3).
- **Weapons:** identified by the CS2 item definition index (`active_weapon_id` in the dataset). `web/assets/weapons.json` maps ids to names and stats.
- **Time:** the dataset and demos are 64 ticks per second. Round time `t` is in seconds since `round_freeze_end`.

## Local paths (not in git)

One place resolves them: `cs2bot/paths.py`. `CS2BOT_DATA` is the root (default `~/cs2-data`); `CS2_HF_DIR`, `CS2_PROCESSED`, `CS2_BRAIN_DIR`, `CS2_STATS_CACHE` (the stats builders' per-match caches, default `$CS2_PROCESSED/stats`) and `AWPY_DATA_DIR` override single parts. The pinned dataset commit is in `docs/DATA.md`.

| Path | Contents |
|---|---|
| any venv | Python 3.13 with `requirements.txt` and `requirements-dev.txt` installed (torch: the CPU build on the project machine; docs/SETUP.md lists the CUDA and ROCm builds). |
| `$CS2BOT_DATA/awpy-data/2000951/` | awpy map data: `radars/`, `navs/`, `geometry/`, `map_data.json`. Use `AWPY_DATA_DIR=$CS2BOT_DATA/awpy-data`. |
| `$CS2BOT_DATA/hf/` | Raw Parquet downloaded from the Hugging Face dataset `ArnieRamesh/CounterStrike-Dataset`. |
| `$CS2BOT_DATA/processed/` | Pipeline outputs too large for git. |

Every generated file in git must be reproducible by a script in `cs2bot/` or `tools/` (the commands are in the docs of each part; docs/RESULTS.md lists the simulator's). Hand-authored files are exempt: `web/data/scenarios/*.json`, the stills in `docs/img/` that `tools/` or the smoke tests produce, and the web source.

## `web/assets/de_dust2/map.json`
```json
{ "name": "de_dust2", "radar": "radar.png", "size": 1024,
  "pos_x": -2476, "pos_y": 3239, "scale": 4.4,
  "bounds": { "xmin": -2201.5, "xmax": 1785.5, "ymin": -1161, "ymax": 3115.5, "zmin": -182, "zmax": 196 },
  "spawns": { "T": [[x, y, z], ...], "CT": [[x, y, z], ...] },
  "bombsites": { "A": { "poly": [[x, y], ...] }, "B": { "poly": [[x, y], ...] } },
  "places": { "LongA": [x, y], ... } }
```
`places` gives a label anchor per callout (the median position of players whose `last_place_name` is that place).

## `web/assets/de_dust2/nav.json`
```json
{ "version": 1, "areas": [ { "id": 123, "poly": [[x, y, z], ...], "c": [x, y, z], "conn": [ids...], "place": "LongA" } ] }
```
`place` is the majority `last_place_name` of player positions that fall inside the area (`""` if unknown).

## `web/assets/de_dust2/geometry.bin` and `web/js/los.js`
- `geometry.bin` is the awpy collision mesh (`.mesh` layout: magic `AWMH`, u32 version, u32 n_verts, u32 n_tris, float32 xyz × n_verts, u32 × 3 × n_tris).
- `web/js/los.js` exports `async function loadLOS(url) -> { visible(ax, ay, az, bx, by, bz) -> boolean }` (static geometry only, built on a BVH).
- Smokes are handled by the caller: a segment is blocked if it passes within `144` units of the centre of an active smoke.

## `web/assets/weapons.json`
```json
{ "7": { "name": "ak47", "display": "AK-47", "category": "rifle", "damage": 36, "armor_ratio": 1.55, "hs_mult": 4.0,
         "range": 8192, "range_mod": 0.98, "cycle_time": 0.1, "max_speed": 215, "max_speed_alt": 215,
         "clip": 30, "reserve": 90, "penetration": 2.0 }, ... }
```
`category` is one of `pistol, smg, rifle, sniper, shotgun, mg, knife, grenade, c4, other`.
Guns also carry the accuracy fields of CS2 `weapons.vdata` (GameTracking-CS2) used by `web/js/sim/ballistics.js`: `spread, inaccuracy_stand, inaccuracy_crouch, inaccuracy_move, inaccuracy_fire, inaccuracy_jump, inaccuracy_land, inaccuracy_ladder` (first mode) with `*_alt` for the second mode (scoped / silencer on / burst), `inaccuracy_jump_initial, inaccuracy_jump_apex, recovery_time_stand, recovery_time_crouch, recovery_time_stand_final, recovery_time_crouch_final, recovery_transition_start_bullet, recovery_transition_end_bullet, recoil_angle, recoil_angle_variance, recoil_magnitude, recoil_magnitude_variance` (and `_alt`), `recoil_seed, zoom_levels, zoom_fov1, zoom_fov2` (built by `cs2bot/assets/weapons.py` `accuracy_fields`).

## Replays: `web/data/replays/index.json` and `web/data/replays/<id>.json`
`index.json` is a list: `[{ "id": "b622e9b30d_r03", "match_id": "b622e9b30d", "round_idx": 3, "winner": "T", "reason": "...", "duration": 87.4, "file": "b622e9b30d_r03.json", "split": "test" }]`

Each replay file:
```json
{ "version": 1, "map": "de_dust2", "match_id": "b622e9b30d", "round_idx": 3,
  "hz": 16, "start_tick": 7066, "n": 1398,
  "winner": "T", "reason": "t_win",
  "places": ["", "TSpawn", "LongA", ...],
  "tracks": [ { "pid": 0, "team": "T",
      "x": [...n], "y": [...n], "z": [...n], "yaw": [...n], "pitch": [...n],
      "hp": [...n], "armor": [...n], "weapon": [...n], "place": [...n], "flags": [...n] } ],
  "events": [ { "f": 120.5, "type": "kill", "pid": 3, "attacker": 7, "weapon": 7, "hs": true, "x": 0, "y": 0, "z": 0 } ] }
```
- Track arrays hold one value per frame, rounded to integers (x, y, z, yaw, pitch, hp, armor). `place` indexes into `places`.
- `flags` is a bitmask: `1` alive, `2` firing, `4` scoped, `8` ducking, `16` has_bomb, `32` has_defuser, `64` flashed, `128` walking, `256` reloading.
- `f` is a fractional frame index.
- Event `type` is one of `kill, hurt, fire, smoke, smoke_end, flash, he, molotov, molotov_end, plant, defuse, explode, bomb_drop, bomb_pickup`, with any of the fields `pid, attacker, weapon, hs, dmg, x, y, z, site`.

## Heatmaps: `web/data/stats/heatmaps.json`
```json
{ "version": 1, "grid": { "nx": 64, "ny": 64, "cell_px": 16 },
  "maps": [ { "key": "T_pos_0_20", "group": "Positions", "label": "T positions, 0-20 s", "n": 597455,
              "values": [ ...ny*nx floats in [0,1], row-major from the radar's top-left ] } ],
  "meta": { ... } }
```
The grid is in radar pixel space: cell `(i, j)` covers radar pixels `[j*16, (j+1)*16) x [i*16, (i+1)*16)`. Every map is Gaussian-smoothed (sigma 1 cell) and divided by its own maximum, so the maximum of each map is 1.
Built by `python -m cs2bot.stats.build_heatmaps`; method in `docs/STATS.md`. Keys (`{S}` = `T` or `CT`):
`{S}_pos_{0_20,20_45,45_75,75_plus,post}` (group Positions), `{S}_hold_{pre,post}` (Holds), `{S}_deaths`, `{S}_kills`, `{S}_first_contact`, `{S}_util_{smoke,molotov,flash,he}` (Utility), `plant_A`, `plant_B`.
Extras beyond the first version: `n` (raw sample count), on the hold maps `yaw` (array of 4096, circular mean view yaw in degrees, `null` where fewer than 5 samples) and `yaw_concentration` (0-1), and `meta` (matches, rounds per split, spawn sanity check, dropped off-radar samples). `groups.full_buy`: `{ rounds, definition, maps: [{ key, n, values }] }`, the `{S}_pos_*`, `{S}_deaths` and `{S}_kills` maps of the full-buy rounds only (same smoothing and normalisation; the scorecard's reference for a full-buy scenario).

## Combat and body stats: `web/data/stats/combat.json`
Measured from pro data by `python -m cs2bot.stats.build_combat` (method for every number in `notes` and `docs/STATS.md`). The simulator's "body" reads these.
```json
{ "version": 1,
  "reaction_ms": { "quantiles": { "p10": 0, "p25": 0, "p50": 0, "p75": 0, "p90": 0 }, "samples": [...<=500], ... },
  "hit_prob": { "<category>": { "bins": [0, 500, 1000, 1500, 2000, 3000], "standing": [...], "moving": [...] } },
  "hs_rate": { "<category>": 0.0 },
  "burst": { "<category>": { "bins": [...distance], "tap": [...], "burst": [...], "spray": [...] } },
  "counter_strafe": { "speed_at_shot_quantiles": {...}, "share_under_34pct_max_speed": 0.0 },
  "speeds": { "run": 0, "walk": 0, "crouch": 0 },
  "notes": { "<section>": "how it was measured" } }
```
Categories are `pistol, smg, rifle, sniper, shotgun, mg`. Probabilities are `null` for bins with fewer than 20 samples. Units: milliseconds, game units, units per second, seconds.
Extensions (all optional for readers; every key above keeps its contract meaning, `notes` is now a dict instead of a string):
- `reaction_ms`: `n, mean, n_appearances, share_prefired, share_fired_within_1_5s_given_not_prefired, by_split, by_distance, quantiles_given_aimed_at_appearance, quantiles_given_flick_needed`.
- `time_to_aim_ms`: `quantiles_when_not_already_aimed, share_already_aimed_at_appearance, share_not_aimed_within_1_5s, n, n_flicks`.
- `hit_prob[cat]`: `n_standing, n_moving, hits_standing, hits_moving, overall` (standing/moving = speed below/above 34% of the weapon's max speed). `hit_prob_population`: shot counts and hit shares with/without a target. The target is selected in the state of the tick before the shot (alive and visible there), so killing shots are in the population.
- `hit_prob_by_bullet: { rifle|pistol: [{ shots: '1-1'|'2-2'|'3-4'|'5-7'|'8-12'|'13-99', n, hit, n_standing, hit_standing, share_moving }] }`: the `hit_prob` population by the bullet's position in its trigger pull (the pro side of the simulator summary's `aim.rifle_hit_rate_by_shot_index`).
- `hs_detail[cat]`: kills, headshot kills, hurts and the head share of hurts. `hs_rate` is headshot kills / kills.
- `burst[cat]`: `n` per bin, `overall` (shares and mean shots per pull over all distances). `burst_method_check`: fire-button runs versus weapon_fire runs.
- `counter_strafe`: `n, share_standing_still_lt5, by_category, at_target_shots`.
- `speeds`: `run/walk/crouch` are rifle medians in units/s (steady state); `ratio_of_weapon_max_speed` (run 1.0, walk 0.52, crouch 0.34), `by_category`, `by_weapon`.
- `bomb`: `plant_s, defuse_kit_s, defuse_nokit_s, plant_to_explosion_s` (quantile dicts plus `n`; plant and defuse add `n_begin_event` / `n_hold_estimate`), `hold_estimate_check` (the button-hold estimate against the begin events where both exist), `matches_with_begin_events`. The simulator reads these instead of the plant/defuse constants in `constants.json`, which stay `null` (no game-file source; only `community_unverified` hints of 3.2 s, 5 s and 10 s are listed there). Begin -> completion where the match logs `bomb_beginplant` / `bomb_begindefuse` (6 of the 40 matches), the last button hold elsewhere.
- `duels`: `n_engagements, by_hp` (4x4 P(win) own HP bucket x enemy HP bucket, with `n`), `by_weapon` (`<mine>_vs_<theirs>`), `by_motion`, `first_damage_dealt`.
- `times`: `{ "T"|"CT": { "<place>": { p25, p50, p75, n_rounds, reach_share } } }` first-arrival seconds since freeze end per place.
- `counts_by_split`: matches, rounds, shots, appearances per split.
- `groups`: `{ full_buy | other: { rounds, reaction_ms, time_to_aim_ms, hit_prob, hit_prob_by_bullet, hs_rate, hs_detail, burst, counter_strafe, duels, times, counts_by_split, hit_prob_population } }`, the same blocks on the full-buy rounds (`cs2bot/stats/common.py` `full_buy_flags`) and on the other rounds. The top level stays every valid round (what the simulator reads); the scorecard compares a scenario with the group of its `reference`.

## T plans: `web/data/stats/tplans.json`
Measured from pro data by `python -m cs2bot.stats.build_tplans` (method in `docs/SIM.md` "T plans: copied from pro rounds"); read by `web/js/sim/tplan.js` (required: `loadContext` fails without the file and `prepareTPlans` throws without a library). The library and every fit are from the 30 train matches.
```json
{ "version": 1, "places": ["", "ARamp", ...],
  "library": [ { "id": "550503_r17", "cls": "full" | "other", "site": "A" | "B", "lanes": "short",
                 "commit_t": 78.6, "commit_H": 1.24, "plant_t": 84.1 | null, "plant": [x, y, z] | null, "end_t": 120.3,
                 "reason": "bomb_exploded", "w": 1.07,
                 "players": [ { "spawn": [x, y], "bomb0": 0, "planter": 1, "carrier": 1, "death_t": 61.2 | null,
                                "steps": [[kind, place, t_in, t_out, x, y, z, yaw | null], ...] } x5 ] } ],
  "commit": { "full" | "other": { "train": {...}, "val_test": {...}, "library_weighted": {...} } },
  "commit_hazard": { "bin_s": 10, "log_h0": [...12], "form": "behind_ahead_t",
                     "beta": { "behind": -0.136, "ahead": 0.616, "behind_x_t_min": 0.322 }, "se": {...}, "class_full": -0.499,
                     "forms": { "symmetric" | "behind_ahead" | "behind_ahead_t": { "beta", "se", "train_aic", "heldout_loglik", ... } },
                     "calibration_val_test": {...}, ... },
  "switch": { "events": {...}, "sim": { "w": [bias, alive_diff, time_left_min] } },
  "plan_types": {...}, "plant_t": {...}, "dwell": {...}, "dwell_full": {...},
  "holding_share_pre_plant": {...}, "holding_share_pre_plant_full": {...}, "definitions": {...} }
```
- Times are seconds since freeze end (round clock); positions in game units; `place` indexes `places` (nav places of `nav.json`).
- `steps`: kind 0 = via (the place he passed through, where he entered it; `yaw` null), 1 = hold (>= 1 s holding an area: spot, circular mean view yaw, start and end time), until the player's death, the plant or the round end.
- `commit_t`: the first T on the target site (the plant site, else the first site entered); `commit_H`: the pro team's accumulated commit hazard at it (`commit_hazard` without the class term); `w`: the sampling weight 1 / G(commit_t) (Kaplan-Meier of not being censored).
- `planter`: the T who planted; `carrier`: carried the bomb at the commit; `bomb0`: at freeze end.
- `commit_hazard`: log h = `log_h0[floor(t / bin_s)]` + g(d, t) (+ `class_full` for the full class), d = T alive − CT alive, t = round time (s); g by `form`: `symmetric` = `beta.alive_diff` d; `behind_ahead` = `beta.behind` min(d, 0) + `beta.ahead` max(d, 0); `behind_ahead_t` = that + `beta.behind_x_t_min` min(d, 0) t / 60 (`tplan.js` `commitRate`). `commit_H` uses the same form.

`web/data/stats/movement.json` and `web/data/stats/behaviour.json` `groups.full_buy`: the validation targets on the full-buy rounds (`cs2bot/stats/common.py` `full_buy_flags`) in the layout of the top level (movement: `rounds, samples, modes, speed_hist, gait.walk_share_by_d_eff, gait.walk_share_moving, episodes, crouch_hold, stops, post_kill.3s, hold, peeks, path.ratio, path.corners, first_contact`; behaviour: `rounds, motion, flash, dodge` without the fitted `mechanism`). The fits the simulator draws from stay those of all rounds; `movestats.js` `movementReference` and `recorder.js` `behaviourReference` read the group of a scenario's reference.

`web/data/stats/movement.json` `peeks.library`: the profile gains a last column `hold_s` (after `type`; seconds from his stop at the peek to his next move or the loss of sight) and `peeks.hold_s` gives it by type and split. Readers address the columns by name (`profile`), so older readers are unaffected.

## Brain: `web/data/brain/model.json` and `web/js/brain/`
Owned by the brain part and documented in `docs/BRAIN.md`. No dependencies; works in browsers and Node. The browser API is:
```js
import { loadBrain, shotSound } from './brain/index.js'
const brain = await loadBrain('data/brain/model.json')   // Node: loadBrain(null, { json: parsedModelJson })
const memory = brain.newTeamMemory('T')                  // what a team knows about its enemies (one per team)
memory.update(world, seenPairs, sounds, hurts)           // call every tick; hurts = [{ attacker, victim, dmg }] since the last call
memory.view(pid)                                         // Map(enemy pid -> what THIS player knows: own perception + calls)
memory.knownHp(enemyPid, viewerPid)                      // 100 - damage known (the team's called damage + the viewer's own)
const out = brain.decide(world, memory)                  // ~8 times per second; decide(world, memory, { sample: true, rng })
// out.players[pid] = { intent: { hold: p, ... }, intent_pick, move: { dir_deg, speed, mode, cls, probs },
//                      look_yaw, look_probs, survive }          (living players of memory.side only)
// out.team = { win_prob, enemy_belief: Float32Array(64*64) on the heatmap grid, enemy_belief_coarse: Float32Array(32*32) }
// out.smoke = true when the loaded model is a smoke-test model (not a real training run)
```
`world` = `{ t, bomb: { state, x, y, z, site, planted_t }, players: [{ pid, team, x, y, z, vx, vy, vz, yaw, pitch, hp, armor, helmet, weapon_id, alive, has_bomb, has_defuser, flash, flash_total?, ducking, walking, scoped, grounded? }] }`.
- `t`: round time in seconds since `round_freeze_end`. `bomb.state` is one of `none, carried, dropped, planted, defused, exploded`; `bomb.x/y/z` its position (the carrier's while carried); `site` `'A'|'B'|null`; `planted_t` the round time of the plant (`null` before).
- `flash`: remaining full-blind seconds (0 when not flashed).
- `flash_total` (optional): the total blind seconds of the flash behind `flash`. The knowledge model's blind rule (docs/BRAIN.md "Blind") needs it; when it is absent or 0, the observer is never treated as blind. The simulator state uses `flashTotal`.
- `ducking`, `walking` (walk key held), `scoped`, `alive`, `helmet`, `has_*`: booleans. `grounded` is optional (if absent, `|vz| < 1` counts as grounded). `weapon_id`: item definition index of the active weapon.
- The brain reads only the deciding team's own players from `world`; everything about enemies comes from `memory`.

`seenPairs` = list of `[observer_pid, target_pid]` pairs where the target is visible to the observer (field of view + line of sight + smokes). `brain.computeSeenPairs(world, los, smokes)` computes them with the rule the model was trained with (`los` from `web/js/los.js`, `smokes` = active smoke centres `[{x,y,z}]`).
`sounds` = list of `{ pid, x, y, z, kind: 'step' | 'shot' }`. `brain.footstepSounds(world)` gives this tick's footsteps; `shotSound(player)` the sound of a gun shot (call when a player fires a weapon for which `brain.isShotWeapon(weapon_id)` is true).

`hurts` = health damage between opposite teams since the last update, `dmg` capped at the victim's HP (the shooter sees it at once; the team after the call delay).

**Memory snapshot** (`memory.snapshot()`, also `state().debug.teams[T|CT].memory` in the simulator) = `{ side, t, enemies_alive, call_delay, enemies: [{ pid, x, y, z, t, source: 'none'|'seen'|'heard', dead, seen_by: [own pids who see him now], dmg }], direct: [{ obs, pid, x, y, z, t, source }], dmg_pending: [{ obs, pid, dmg }] }`.
- `enemies` is the team's CALLED knowledge: an observation of any teammate appears `call_delay` seconds (`K.call_delay_s`, measured, docs/BRAIN.md) after it was made, with the time it was made; `dmg` = damage the team dealt that has been called.
- `direct` is each own player's own perception (seen or heard by HIM), known to him at once; `dmg_pending` = damage a player dealt that his team does not know yet.
- `view(pid)` / `snapshotView(snapshot, pid)` (knowledge.js; `snapshot_view` in Python): per enemy the newer of his `direct` entry and the called entry (direct on a tie), with `{ seen_now, via: 'self'|'team', hp }`.
- `TeamMemory(side, callDelay)`: `callDelay = 0` gives the former instant team memory.

Outputs: `move.dir_deg` is an absolute world direction (CS2 yaw convention, `null` for `stop`), `move.speed` a nominal speed (weapon max speed x 1 / 0.52 / 0.34 for run / walk / crouch, 0 for stop), `move.probs` the 49 class probabilities (class `dir * 3 + mode`, dir k = k * 22.5 deg, mode run/walk/crouch; 48 = stop). `look_yaw` is the chosen 11.25-deg bin centre in [-180, 180). `survive` = P(alive in 5 s). `enemy_belief` is a probability distribution over the 64x64 heatmap cells (sums to 1; 32x32 model output spread evenly over 2x2 fine cells).

`model.json`: `{ format: "cs2bot-brain", version: 1, smoke, created, feature_version, config, constants, vocab, feature_names, norm, weapons, intent_calibrated, training, metrics, probes, weights: { <torch state_dict name>: { shape, dtype: "f32"|"f16", data: base64 little-endian } } }`. A model whose `feature_version` differs from `web/js/brain/features.js` is rejected by `loadBrain`.

## Simulator: `web/js/sim/`, `web/data/scenarios/`, `web/data/sim/`
Owned by the simulator part; the full description (rules, sources, numbers) is in `docs/SIM.md`. Pure ES modules, no DOM, no dependencies; browser and Node 22.

**API** (`web/js/sim/index.js`):
```js
const sim = await createSim({ base: '' });            // Node: createSim({ base: '/abs/web/', fetch: makeFileFetch(readFile) })
await sim.loadScenarioByName(name, { seed });        // or sim.loadScenario(json, { seed }); seed = integer, same seed -> same round
await sim.setBrain('T' | 'CT', 'rules' | 'learned'); // learned loads data/brain/model.json; rebuilds the round unless { keepRound: true }
sim.step(n); sim.advance(dtSeconds, { budgetMs }); sim.run({ until: 'end' | seconds });
sim.state({ belief, sightLines, paths }); sim.summary(); sim.events(); sim.on('event' | 'tick' | 'round_end', cb); sim.reset(seed);
```
- Time: 64 ticks/s; `state().t` is the round time in seconds since freeze end (as in CONTRACTS "Time").
- `state()` fields `players` (with the replay `flags` bitmask, 64 = flashed, and `weapon` short name), `smokes`, `molotovs` (`{ x, y, z, r, t_left, team }`), `flashes` (a pop for 0.5 s: `{ x, y, z, r, dur, t_left }`), `projectiles` (grenades in flight: `{ kind: 'flash'|'he'|'molotov', team, by, x, y, z, t_left, arc: [[x, y], ...] }`, the arc flown so far), `bomb`, `events` (render effects with `age`/`ttl`) and `overlays.paths` are directly drawable with `render.js` `view.draw(state)`. Players also carry `flash` (remaining blind seconds), `utility` (`{ smoke, flash, he, molotov }` left) and `throwing` (kind or null).
- `state().debug.players[pid]` = `{ intent, intent_pick, intent_probs: { hold, peek, push, fall_back, rotate, plant, defuse }, move_target, look_yaw, survive, sees: [pids], heard: [pids], path, brain, body }`; the rule brain adds `decision` (`'measured'`: sampled from the measured model in contact, `'plan'`: the plan's intent) and `model_probs` (the measured model's unmasked distribution).
- `state().debug.teams[T|CT]` = `{ brain, plan, win_prob, enemy_belief (Float32Array(4096) on the heatmap grid, sums to 1; only with { belief: true } for the rule brain), memory (TeamMemory snapshot), smoke (learned brain: true for a smoke-test model) }`.
- **Events** (`sim.on('event')`, `sim.events()`): the replay vocabulary `kill, hurt, fire, smoke, smoke_end, flash, he, molotov, molotov_end, plant, defuse, explode, bomb_drop, bomb_pickup`, plus `round_end { winner: 'T'|'CT', reason }`.
  - Every event carries `t` (round time, s), `tick` and `f = t × 16` (fractional 16 Hz replay frame).
  - Fields as in replays: `pid, attacker, weapon, hs, dmg, x, y, z, site`.
  - `hurt` also has `hitgroup`.
  - `reason` is one of `t_killed, ct_killed, bomb_exploded, bomb_defused, time_ran_out`.
  - The C4 blast is a `hurt`/`kill` with `attacker: null`, `weapon: 49`.
  - Grenades: `pid` is the thrower; `x, y, z` the detonation (`molotov` = fire start, `molotov_end` = fire end). Extra fields: `flash.blinded: [{ pid, dur }]` (blind seconds per player, teammates included) and `molotov_end.extinguished` (put out by a smoke). Grenade damage is a `hurt`/`kill` with `weapon` 44 (HE), 46 (molotov) or 48 (incendiary) and `hitgroup: 'generic'`.

**Ballistics** (`web/js/sim/ballistics.js`, the canonical shot model; method and sources in docs/SIM.md "Ballistics"). Pure functions, no DOM; randomness only through the `rng` passed in (`makeRng` of `rng.js`, called as `rng()` for U[0,1)). Units: world units, degrees; yaw 0 = +x counter-clockwise, pitch positive = looking down (as the replays).
```js
import { hitboxes, traceShot, traceRay, rayPlayers, GunState, weaponMode, inaccuracy, baseInaccuracy, spreadOf,
         sampleSpread, shotDirection, eyeHeight, HEAD_Z, CROUCH_DROP, GROUP_MULT } from './ballistics.js';
hitboxes({ x, y, z, yaw, duck | ducking }, out?)    // -> 19 capsules [{ bone, group, ax, ay, az, bx, by, bz, r }] (feet at z)
traceShot(env, {
  origin: { x, y, z },                               // the eye: feet z + eyeHeight(duck)
  yaw, pitch,                                        // eye angles (deg), or dir: [dx, dy, dz] (unit; then no spread is drawn)
  weaponId, weapon?,                                 // weapons.json id (entry looked up in env.ctx.weapons unless given)
  motion?: { speed, walking, grounded, ducking, scoped },   // CS inaccuracy inputs (u/s for speed)
  gun?: GunState,                                    // accuracy penalty + aim punch of the shooter (else a rested weapon)
  punch?: { pitch, yaw }, inaccuracy?,               // overrides (deg / tangent units)
  rng, shooter,                                      // seeded rng; the shooter's pid (never hit)
  players?, los?, maxDist?,                          // players [{ pid, x, y, z, yaw, duck|ducking, alive }] and los.js (else env.players / env.ctx.los)
})  // -> { pid, hitgroup: 'head'|'neck'|'chest'|'stomach'|'arm'|'leg', bone, dist, point: {x,y,z}, dir, inaccuracy } | null (a wall or nothing)
traceRay(env, origin, dir, { shooter, maxDist, players, los })   // -> { pid|null, hitgroup|null, bone, dist, point, wall } (first player or wall)
const g = new GunState(); g.step(dt, weapon, weaponId, mode, ducking) every tick; g.fire(weapon, weaponId, mode, ducking) after each bullet;
g.bulletPunch() -> { pitch, yaw } (deg added to the eye angles); weaponMode(weapon, id, scoped) -> 0 | 1 (scoped / silencer on)
```
- `env` is a `World` (`players`, `ctx.los`, `ctx.weapons`) or any `{ players, los, ctx: { weapons } }`; recorded pro states work directly (`duck` = `duck_amount`, alive players only).
- Smokes do not stop bullets; walls stop every bullet (no penetration).
- Replaying a recorded shot: eye = feet + `eyeHeight(duck_amount)`, the recorded yaw / pitch, a `GunState` stepped through the shooter's previous shots of the same weapon (`tools/aim_ballistics.mjs` `gunAt`), victims as recorded (the replay of docs/SIM.md also moves them 4 ticks back for lag compensation).

**Aim controller** (`web/js/sim/aim.js`): `makeAimModel(aimJson)` once, `new AimController(model, rng)` per player; `engage(t, h, v, dist)` plans the flick or the pre-aimed adjustment from the crosshair's offset to the aim point (deg) and returns the flick's end time; `update(t, dt, targetAngularSpeed, dist)` returns the crosshair offset `{ h, v }` (deg) each tick; `busy(t)`, `shift(t, dh, dv)`.

**Scenarios** (`web/data/scenarios/index.json` = `{ version, scenarios: [{ name, file, label }] }`, one JSON per scenario):
```json
{ "version": 1, "name": "...", "description": "...", "reference": "full_buy|other|all", "t": 0, "round_time": 115,
  "bomb": { "state": "none|carried|dropped|planted", "x": 0, "y": 0, "z": 0, "site": "A|B", "planted_t": 0, "carrier": 0 },
  "smokes": [{ "x": 0, "y": 0, "z": 0, "t_left": 18 }],
  "knowledge": { "T|CT": [{ "pid": 0, "x": 0, "y": 0, "z": 0, "age": 2, "source": "heard|seen" }] },
  "plan": { "T": { "site": "A|B", "name": "<plan name>" }, "CT": { "zones": ["A_long", "A_site", "Mid", "B"] } },
  "brains": { "T": "rules|learned", "CT": "rules|learned" },
  "players": [{ "pid": 0, "team": "T|CT", "name": "", "x": 0, "y": 0, "z": 0, "spawn": "random", "yaw": 0, "hp": 100,
                "armor": 100, "helmet": true, "weapon_id": 7, "secondary_id": 4, "knife_id": 59, "has_bomb": false,
                "has_defuser": false, "utility": { "smoke": 1, "flash": 2, "he": 0, "molotov": 1 }, "brain": "rules|learned", "alive": true }] }
```
- Required: `players[]` with a unique `pid` (0-63), `team`, `weapon_id`, and `x, y` or `"spawn": "random"`. Everything else is optional.
- Positions are world units and are projected onto the nav mesh.
- `knowledge` seeds the team memories at `t`: `age` is the number of seconds since the information.
- `utility` counts grenades per kind (`molotov` is the molotov for T and the incendiary for CT; `incendiary` is accepted as an alias); counts are clamped to 4 in total, 2 flashes and 1 of each other kind.

**Runner summaries** (`web/data/sim/*.json`, written by `tools/simulate.mjs`, each < 3 MB):
- `{ version: 1, kind: 'cs2bot-sim-summary', scenario, brains, seed, rounds, perf, outcomes, deaths_per_round, trades, rounds_list, heatmaps, kills, kills_columns, engagement_dist, reaction_ms, time_to_aim_ms, hit_prob, aim, counter_strafe, shots_per_kill, hs_rate, burst, duels, times, intents, stuck, utility, ct_plans, reference }`.
- `ct_plans` (CT rotations per round, their start and the time from the first information on that side, reactive throws per round by side and kind) uses the definitions of `web/data/stats/ctplans.json`; `reference.ct_plans` holds the pro numbers in the same layout.
- `aim` (crosshair error at the shots, aim height, hitgroups of bullet hurts, rifle hit rate by bullet of the pull, time to kill) uses the definitions of `web/data/stats/aim.json`; `reference.aim` holds the pro numbers in the same layout.
- `trades` = `{ window_s: 5, T | CT: { deaths, traded, rate } }`: deaths (opposite-team kills) whose killer is killed by a teammate of the victim within 5 s, by victim side (the definition of `comms.json` `trades`).
- `utility` (grenades per round by side and kind, blinds per flash, grenade damage to enemies per round) uses the definitions of `web/data/stats/utility.json`; `reference.utility` holds the pro numbers in the same layout.
- `heatmaps` uses the grid, keys (`{T,CT}_pos_{0_20,20_45,45_75,75_plus,post}`, `{T,CT}_{deaths,kills}`), smoothing and normalisation of `heatmaps.json`.
- `reaction_ms`, `time_to_aim_ms`, `hit_prob`, `burst`, `counter_strafe`, `duels` and `times` follow the definitions and layouts of `combat.json`.
- `intents.labelled` uses the label rules of docs/BRAIN.md.
- The field-by-field list is in docs/SIM.md "Runner output".

**Pro utility** (`web/data/stats/utility.json`, written by `python -m cs2bot.stats.build_utility`): grenade usage per side and phase, loadouts, lineups (landing point, release place, timing, frequency), flash / HE / molotov rules measured from the 40 annotated matches. Schema and method: docs/SIM.md "Pro utility". The simulator loads it if present (grenade rules fall back to the same constants; without it the rule brain throws no flashes, HE or molotovs).

**Callouts** (`web/data/stats/comms.json`, written by `python -m cs2bot.stats.build_comms`): `{ version, source, matches, definitions, call: { onset_median_s, quantiles_s, delay_s, method }, by_split: { train | val+test: { n_events, n_control, n_death, <case>: { n, resp | onset: { excess_by_4s, delay_s: { p10..p90 }, curve: { t_s, F, S_event, S_control } } }, damage: { <distance band>: { undamaged | damaged_1_49 | damaged_50_plus: { n, hold, peek, push, fall_back, rotate } }, push_by_time_since_damage, own_hp_x_enemy_damage } } }, trades: { train | val+test: { T | CT: { deaths, traded, rate } } } }`. Cases: `seen`, `seen_T`, `seen_CT`, `heard`, `seen_observer_alive`, `seen_observer_died_within_1s`, `seen_near_<1500u`, `seen_far_>=1500u`, `death_call`. Method: docs/SIM.md "Callouts".

**Measured decisions** (`web/data/brain/decisions.json`, written by `python -m cs2bot.brain.decisions export`; read by `web/js/sim/decide.js`, loaded by `loadContext` if present): `{ format: "cs2bot-decisions", version: 2, feature_version: "decide-features-v2", intents, feature_names, fourier_freqs, bounds, sites: { A, B: [x, y] }, contact: { age_s, dist, hurt_s, mate_death_s, mate_death_dist, seen? } | null (no gate: the model decides every decision), recent: { ... radii and windows }, plan_caps: { to_entry_s, since_entry_s, dist_u, rot_s }, target: { label, hold_u, note }, call_delay_s, norm: { mean, std }, inputs: [feature indices the model reads] | null (all), dropped_inputs: [names], layers: [{ shape: [out, in], act: 'relu'|'linear', W, b: { dtype: 'f32', data: base64 little-endian } }], params, trained_on, train_population: 'contact' | 'all', metrics: { val | test: { <model>: { n, accuracy, log_loss, brier, macro_f1, ece } } }, commit: { form: 'events_tau', features, w: [6], step_s, val_nll, test_nll } | null (the former 2 s rule), gate_study: { proxy, best: { gate, val_ll, val_share, test_ll, test_share }, no_gate_better_on_val, former (the former hand-set gate), previous_label_proxy: { best, splits, eps }, splits: { val | test: { n, no_gate, plan_only, former_gate: [ll, share], former_gate_scored_with_gate_run } }, population_in_contact: { val | test: { all_decisions, gate_decisions } } } | null, source, license, attribution }`. The features are defined once in `cs2bot/brain/decisions.py` `build()` and mirrored by `decide.js` `featuresFromRaw()` (tests/decide_parity.mjs); the last ten are the raw plan facts of the player's own team (`cs2bot/brain/planfacts.py`; `T_known, T_left, T_entered, T_to_entry, T_since_entry, T_dist, T_on_target, CT_rot, CT_rot_since, CT_rot_dist`, seconds and units, `T_to_entry` null = unknown), which the simulator gets from `tplan.js` `TPlanner.facts(p)` and `ctplan.js` `CTPlan.rotationFacts(p, m)`. A version-1 file (no plan features, no `commit`) still loads: the model reads its 85 features and the former 2 s commitment applies.

**Measured save or retake** (`web/data/stats/retake.json`, written by `python -m cs2bot.stats.build_retake`; read by `decide.js` `retakeSaveProb` / `tSaveProb`, loaded by `loadContext` if present): `{ version, source, definitions, constants: { approach_u, close_u, speed, explode_s, kit_s, nokit_s, need }, model: { kind: 'logistic', target: 'save', features: ['bias', 'n_ct', 'n_t', 'slack_10', 'late_10', 'hp_mean'], coef, fitted_on }, eval: { train | val+test: { n, saves, save_rate, log_loss, log_loss_base_rate, accuracy } }, calibration: [{ pred, obs, n }], observed_train: { '<n_ct>v<n_t>': { <slack band>: { n, save } } }, examples: [{ n_ct, n_t, slack, hp_mean, p_save }], t_model: { kind, target, features: ['bias', 'n_t', 'n_ct', 'left_10', 'site_dist_1000', 'bomb_carried', 'hp_mean'], coef, fitted_on, window_s, sites: { A, B: [x, y] }, eval, examples }, matches, license, attribution }` (`t_model`: the T side before the plant). P(save) = sigmoid(coef · [1, n_ct, n_t, s / 10, min(s, 0) / 10, hp_mean / 100]) with s = clip(slack, -20, 40) s, slack = bomb time left (the time to the explosion) - the CT team's defuse need = min over living CTs of his nav area-graph path to the bomb / `constants.speed` (`postplant.json` `speed.v`) + 5 s with a kit or 10 s without (`postplant.js` `need`; before the post-plant pass: straight distance x 1.25 / 225). Method: docs/SIM.md "Save or retake".

**Pro aim** (`web/data/stats/aim.json`, written by `python -m cs2bot.stats.build_aim`, which runs `node tools/aim_ballistics.mjs`): the pros' aim mechanism measured from the 64 Hz view angles of the 40 annotated matches and the ballistic validation. Top-level keys: `version, kind: 'cs2bot-aim', matches, rounds, geometry` (eye / head / chest heights shared with `ballistics.js`), `appearances, reaction_delay_s, flick` (amplitudes, duration laws, `endpoint_table`, `endpoint_samples` (`columns: [A_deg, gain, perp_deg]`, `rows` sorted by A: train flicks' endpoints relative to the aim point, which `aim.js` resamples; `check` by amplitude, train and val + test), `joint_timing.samples` [onset, post-flick delay], `appearance_cases`), `aimed_adjust, corrections` (trigger curve, `trigger_by_end_error_given_shot`, gap, gain), `tracking_ou` (within-run sd by distance), `tracking_noise` (the second-order noise process: omega, zeta, sd per axis by distance, fit and check), `tracking` (lag law), `shots` (crosshair error at shots, by distance, aim heights), `aim_point` (offsets from the head centre), `trigger` (readiness lognormals, knots and coefficients of the pull hazard, val + test check), `repull` (the next-pull hazard), `pulls` (`continuation` knots and coefficients, `release_after_kill_s`, `release_after_loss_of_sight_s`, `stop_to_shot`, `strafes_between_pulls`, `pulls_by_distance`), `spray_pulldown_rifle, ttk_s, shots_per_kill, ballistics` (`calibration` tables incl. `by_kill`, `recoil_compensation` (`vertical` / `horizontal` least squares, `vertical_iv` and `vertical_iv_median`: the slope with the bullet of the pull as the instrument, train, with `val_test`; `aim.js` uses `vertical_iv_median.slope`), `flick_shots`, `examples` for tests, `replay` settings, `model`), `notes` (definitions). The per-match cache is `$CS2_PROCESSED/stats/aim_v3/` (killing shots kept; a hurt joined to its shot by the weapon id the shot's hurts carry, `measure.hurt_weapon_id`, docs/DATA.md quirk 11; each pickle carries `cache_version` 3). Its `shots.json` (the input of `tools/aim_ballistics.mjs`, which refuses a version below 2) is `{ version: 2, hurt_weapon_id: { <shot weapon id>: <hurt weapon id> }, columns, hitgroups, matches, splits, geometry, shots }`; version 1 (aim cache v2) had no `hurt_weapon_id` and no hits for the M4A1-S, USP-S, MP5-SD and R8. Method: docs/SIM.md "Aim" and "Ballistics validation". `aim.js` reads it; without it the simulator does not load.

**CT plan layer and throw choices** (`web/data/stats/ctplans.json`, written by `python -m cs2bot.stats.build_ctplans`): measured from the 40 annotated matches, fitted on train, scored on val / test. Top-level keys: `version, kind: 'cs2bot-ctplans', source, sites` (A / B centres [x, y, z], the origin of the path-distance fields), `field_check` ([area index, distance to A, to B] for the parity test), `call_delay_s, hz, classes` (buy-class borders), `setups` (`library`: [{ m, r, cls, awp, sig, p: [{ awp, st: [[x, y, z, yaw, place, arrive s, leave s, ended]], v: [[x, y, z, x, y, z, ...] per station: the pro's path to it, positions `via_u` apart] }], th: [[pro, kind, release s, x, y, z, release x, y, z, lineup id]] }], `zones`, `check_val_test` (held-out log-likelihood of the zone mix at 20 s per conditioning and of the planned throw counts, `throw_plan_pooled` / `throw_plan_by_class`), `throw_plan_train` (planned CT throws per round, `throw_plan_kinds` order, pooled and by class); the simulator draws from the rounds of the CTs' buy class), `leave` and `rotation` (`features`, `weights` of a logistic hazard per `step_s` = 0.25 s, `fit` with val / test log-likelihoods and calibration; rotation also `definition` and `destinations: { A|B: [[x, y, z, yaw]] }`), `throws` (`radius` per kind, `info_age_s, throw_dist, features`, `kinds: { flash|he|molotov: { weights, fit } }`, `per_round`, `per_round_full_buy`, `lineups: { lineups: [{ id, side, kind, p: { cls (CT) | cls: { A|B|none } (T) }, t: {p0..p100}, n, t_arrive?: { A|B: {p0..p100} } }] }`), `postplant` (`staging: { A|B: [[x, y, z (at the plant), x, y, z, yaw (staging)?]] }`, `saves`: [[x, y, z (at the plant), x, y, z (end)]], `escapes`: [[x, y, z (7 s before the explosion), x, y, z (end)]]), `display` (`win`, `survive`: `features`, `weights`, `fit`; `win.kit_share_at_plant`, the measured share of CTs with a kit at the plant, is required: `makeCtPlans` throws without it), `validation` (pro rotation numbers and `ct_reach: { place: { reach_share, p25, p50, p75 } }` (the `combat.json` times definition at 4 Hz): `all | train | val_test | full_buy`), `meta`. Method: docs/SIM.md "CT plan layer and throw choices, measured". The simulator requires it (`loadContext`).

**Pro outcome reference** (`web/data/sim/pro_reference.json`, written by `tools/sim_pro_reference.py`):
- `{ version, source, definition, groups: { all | full_buy | other: { rounds, t_win, reasons, plant_rate, site_split, duration, plant_t, plant_after_90s, share_over_120s, max_duration_without_plant, deaths_per_round: { pre_plant: { T, CT }, post_plant: { T, CT }, total }, c4_deaths_per_round: { T, CT }, trades: { window_s, T|CT: { deaths, traded, rate } } } }, economy }` over the 803 valid rounds (`common.valid_rounds`); `full_buy` / `other` by `common.full_buy_flags`.
- `duration` and `plant_t` are quantile dicts in seconds of live time (freeze end → event). Deaths count every death of a team player from freeze end to the `round_end` tick, split at the plant; `c4_deaths_per_round` the deaths without an attacker within 2 s after `bomb_exploded` (they land after `round_end`); trades as `build_comms.pro_trades`.
- The simulator loads it into `ctx.proRef`, but no bot reads it (the T plans replaced the former execute timing from `plant_t`); the runners' `reference` block (`recorder.js` `proReference`) does.

**Post-plant, retake and defuse** (`web/data/stats/postplant.json`, written by `python -m cs2bot.stats.build_postplant`; read by `web/js/sim/postplant.js`; required: `loadContext` fails without it): measured from the rounds with a plant of the 40 annotated matches, fitted on train, scored on val / test. Top-level keys: `version, kind: 'postplant', source, hz, explode_s` (pro plant event to explosion), `at_bomb` (600 u), `hold: { window_s, radius_u }`, `kit_s, nokit_s`, `speed` (`v`: the retakers' closing speed along the nav area-graph path, u/s, and its splits), `approach`, `defuse` and `t_leave` (`features`, `weights` of a logistic hazard per `step_s` = 0.25 s, `fit: { n_train, events_train, by_split: { val|test|val+test: { n, events, model, constant, old_rule } }, calibration_val_test }`; `defuse` also `reach_u`, `attempts`, `tap: { features, weights, fit, tap_s, duration_s: [s] }`, `left_at_completed_start`), `staging_check`, `after_entry: { library: { A|B: [[x0, y0, z0 (at the approach start), x, y, z, yaw]] }, n, dist_to_bomb_p10_50_90 }`, `defuser: { features, weights (conditional logit), selected_by, train_lomo, loglik_val_test }`, `t_post: { k, library: { A|B: [{ p0: [x, y, z] (at the plant), st: [[x, y, z, yaw, t0, t1 (s after the plant)]], dep: s | null }] }, check }`, `escapes: { library: { A|B: [[x0, y0, z0 (at the departure), x, y, z (end)]] } }` (departures of rounds that reached the explosion or the defuse), `throws: { features, step_s, kinds: { smoke|flash|he|molotov: { weights (zeros for unused inputs), inputs, selected, train_lomo, fit } }, library: { kind: { T|CT: { A|B: [[rx, ry, rz, x, y, z]] } } }, per_planted_round_train }`, `t_save: { library: [[x0, y0, z0, x, y, z]], k, energy_val_test, ... }`, `ct_save: { library: { A|B: [[x0, y0, z0 (when his team turned to SAVE), x, y, z (end)]] }, k, energy_val_test, fire_check: { '<train|val+test> <save|retake> <far|near>': { sightings, fired_0_5s } }, ... }`, `pro: { all | full_buy: { rounds, defused_share, attempts_per_round, taps_per_round, deaths_after_plant, alive_at_plant, retake_start, left_at_defuse_start, t_dist_at_explosion, throws_per_planted_round, samples, by_alive: { '<CTs>-<Ts>' (alive at the plant): { n, never, save, defused, exploded, ct_killed, deaths_T, deaths_CT } } } }` (the reference of `tools/postplant_check.mjs`; `by_alive` over the planted rounds with a CT alive, for the comparison reweighted to a run's own alive counts, `ppmetrics.js` `reweightedComparison`), `matches, seconds, license, attribution`. Method: docs/SIM.md "Post-plant, retake and defuse, measured".

**Economy** (`web/data/stats/economy.json`, written by `python -m cs2bot.stats.build_economy`; method and numbers in docs/SIM.md "Economy"). The simulator loads it if present (`ctx.economy`); without it a match buys nothing beyond the kept weapons and nobody picks up a gun. Saves are not read from it: the simulator's save decisions are the team models of `retake.json` (docs/SIM.md "Saves: one mechanism per decision").
```json
{ "version": 1, "kind": "cs2bot-economy", "source": "...",
  "rules": { "convars": { "<name>": 0 }, "buy_sides": { "<item id>": ["T", "CT"] }, "round_end_money": { "<rule>": { "n": 0, "match": 0, "share": 0 } },
             "kill_awards": { "<weapon name>": { "n": 0, "match": 0, "share": 0 } }, "bomb_awards": {}, "half_start_money": {}, "max_money_seen": 16000 },
  "classes": { "names": ["pistol", "eco", "force", "full"], "borders": [7250, 14450], "kde": {}, "hltv_convention": {} },
  "team_buy": { "classes": ["eco", "force", "full"], "features": [], "mean": [], "std": [], "weights": [[]], "l2": 0, "eval": { "val": {}, "test": {} } },
  "baskets": { "columns": ["cls", "money", "held", "awper", "prim", "sec", "armor", "kit", "smoke", "flash", "he", "molotov", "decoy", "armor0", "helmet0", "kit0", "prim0",
                           "smoke_fe", "flash_fe", "he_fe", "molotov_fe", "decoy_fe", "armor_fe", "kit_fe"],
               "rows": { "T": [[]], "CT": [[]] }, "bandwidth": 300, "min_n": 30, "eval": {} },
  "drops": { "features": [], "mean": [], "std": [], "logit_weights": [], "logit_bias": 0, "weapons": { "T_other": { "<item id>": 0 } }, "donor": { "rank_1": { "n": 0, "share": 0 } }, "rate": {}, "eval": {} },
  "saves": { "features": [], "mean": [], "std": [], "logit_weights": [], "logit_bias": 0, "defaults": { "money": 0, "team_money": 0, "own_level": 0 }, "eval": {} },
  "pickups": { "features": [], "mean": [], "std": [], "logit_weights": [], "logit_bias": 0, "radius_u": 128, "dz_u": 64, "sample_hz": 8, "window_s": 1,
               "train_share_by_category": {}, "pickups_per_round": 0, "eval": {} },
  "reference": { "...": "the same block as pro_reference.json economy" }, "meta": {} }
```
- Logistic models: `P = softmax(W z + b)` (team buy, classes in `classes` order) or `sigmoid(logit_weights . z + logit_bias)` (drops, saves, pickups), with `z = (x - mean) / std` over `features` in order.
- `baskets.rows[side]` are the train player buys (one array per buy, columns as listed; `cls` indexes `classes.names`, item ids from `weapons.json`); `*_fe` is what the pro held at freeze end (grenade counts, armor 0 none / 1 kevlar / 2 with helmet, kit), the loadout the simulator completes.
- `drops.candidates`, `pickups.radius_u` / `dz_u` / `sample_hz` / `window_s` define the situations the models were fitted on; the simulator uses the same definitions.
- `saves` (the per-player save hazard) is measured and kept for the comparison with `retake.json` (`save_models.json`); the simulator does not read it.

**Bomb checks** (`web/data/stats/bomb_checks.json`, written by `python -m cs2bot.stats.build_bomb_checks`; not read by the simulator, it is the source of the defuse range and the C4 armor rule in `world.js`): `{ version, source, definitions, defuse: { bomb_defused | bomb_begindefuse: { n, matches, quantiles, d2, dz, abs_dz_max } }, c4_blast: { plants, explosions, explosions_with_hurt, hurts, hurts_dmg_armor_gt0, hitgroups, delay_ticks: { p10, p50, p90 }, hurts_with_tick_rows, deaths: { total, T, CT }, survivors: { total, armored, armored_lost_armor, unarmored }, armored_survivors_by_distance: [{ lo, hi, n, median_dmg_health, c4blast_at_centre }], formula }, matches, seconds, license, attribution }`. `d2` / `dz` are the quantiles `quantiles` of the defuser's 2-D distance and height difference to the bomb (the planter's position). Method: docs/SIM.md "World and round".

**Save model comparison** (`web/data/stats/save_models.json`, written by `python -m cs2bot.stats.compare_saves`; not read by the simulator): `{ version, source, definitions, dropped_alive_mismatch, points, result: { per_player: { '<val+test|train>|<CT_post|T_pre>|<A|B>': { n, events, predicted_economy, predicted_retake, logloss_economy, logloss_retake, logloss_base_rate } }, per_team: { '<split>|<ctx>|C': { ... } }, coverage: { CT_pre|CT_post|T_pre|T_post: { points, economy_save_starts, economy_predicted, t_pre_outside_window } }, double_counting: { CT_pre|T_pre_before_window: { economy_save_starts, later_team_point_and_did_not_go, later_team_point_and_went, no_later_team_point } } }, seconds, license, attribution }`. Labels: A = the economy hazard's outcome label, B = the behaviour label of build_retake.py per player, C = per team. Method: docs/SIM.md "Saves: one mechanism per decision".

**Full matches** (`web/js/sim/match.js`, `web/js/sim/economy.js`):
```js
import { Match } from './sim/match.js';
const m = new Match(sim, { seed, maxOvertimes: 8, brains: { A: 'rules', B: 'rules' } });   // team A = pids 0-4, starts as T
m.playRound();   // buy phase -> round in the sim -> rewards; returns the round record
m.play();        // until a team wins; m.summary() = { seed, over, winner: 'A'|'B'|null, score: { A, B }, rounds, awpers }
m.prepareRound(); m.loadRound(); /* sim.step(...) until the round is over */ m.finishRound();   // step-wise (Sandbox)
m.scoreboard();  // { round, half, score, sides, over, winner, teams: { A|B: { name, side, score, loss_level, next_loss_bonus, players: [{ pid, name, money, awper, inv }] } } }
```
- A round's scenario is a normal scenario (`players[]` with the bought loadout, `spawn: "random"`) plus `economy: { money: { pid: money at freeze end }, cls: { T, CT }, level_next: { T, CT } }`; `finishRound()` pays the rewards from `money`, the in-round economy (dropped guns, pickups) reads none of it.
- Round record (`m.history[i]`, `finishRound()`): `{ n, round, half: { half, ot, start, label }, seed, sides: { A, B }, winner_side, winner_team, reason, duration, plant, score_before, score_after, teams: { A|B: { side, cls, cls_value, value, probs, drops: [{ from, to, weapon, p }], loss_level_paid, survivors, players: [{ pid, name, awper, money_start, spent, bought: [item id | 'kevlar' | 'vesthelm' | 'helmet' | 'kit'], received_from, dropped_to, money_freeze_end, value, primary, armor, helmet, kit, alive, reward: { team, kills, bomb, ct_bonus }, money_end, kill_list }] } }, saves: [{ team, p, planted }] (the teams' save decisions of the round, retake.json: CT after the plant, T before it), pickups: [{ pid, id, from, own, t, p }], kills }`. `cls` is the class the team chose, `cls_value` the class of the equipment it ended up with (the one compared with pros).

**Match summary** (`web/data/sim/sim_match.json`, written by `tools/simulate_match.mjs`): a runner summary (`kind: 'cs2bot-sim-summary'`, the fields above) of every round of the matches, with `reference` = the pro group `all` (every valid round of the 40 matches), plus:
- `match: { matches, seed, rounds, recorded_rounds, full_buy_rounds, list: [{ seed, winner, score, rounds }] }` (`full_buy_rounds`: rounds in which both teams' equipment class was full);
- `economy: { rounds, team_rounds, class_mix: { T|CT: { pistol|second|third|later|overtime: { n, pistol, eco, force, full } } }, class_mix_by_round_of_half: { T|CT: [{ round, n, pistol, eco, force, full }] }, matchup: { "<own>_vs_<enemy>": { win, n } }, pistol_conversion: { share, n }, pistol_t_win: { share, n }, eco_vs_full_win, force_vs_full_win, money_start, money_freeze_end (quantiles), save: { survivors_per_lost_round, share_of_players, by_side: { T, CT }, n, team_saves_per_round, team_saves_per_round_by_side: { T, CT }, survivors_by_side_and_reason: { '<side>_<reason>': { rounds, survivors_per_lost_round } } }, drops_per_team_round, pickups_per_round, rounds_per_match: { p10..p90, mean, n, overtime_share }, t_win_by_half: { first|second|overtime: { t_win, n } }, kill_awards_per_team_round, equipment_value: { pistol|eco|force|full: quantiles }, intent_vs_value, match_winners }`;
- `reference.economy`: the pro numbers with the same definitions over all rounds of the 40 matches (`pro_reference.json` `economy`);
- `rounds_list_match` with `rounds_list_match_columns` (`seed, n, A_side, A_class, B_class, A_value, B_value, winner_team, reason, duration`).

`pro_reference.json` also has `economy` (written by `tools/sim_pro_reference.py`, or `--economy-only`): the block above for the pros, plus `class_borders` and `definition`.

## Scorecard: `web/data/sim/scorecard.json`
Written by `node tools/scorecard.mjs` (method and thresholds in `docs/SCORECARD.md`, which the same script generates). One entry per `web/data/sim/sim_*.json`.
```json
{ "version": 1, "kind": "cs2bot-scorecard", "created": "2025-01-01", "thresholds": { "pts|rel|tv|pearson|count": { "close": 5, "off": 12, "unit": "...", "what": "..." } },
  "runs": [ { "id": "rules", "file": "data/sim/sim_rules.json", "label": "...", "scenario": "...", "brains": { "T": "rules", "CT": "rules" }, "rounds": 100, "seed": 1,
              "smoke_model": null, "reference_group": "full_buy", "counts": { "close": 0, "off": 0, "far": 0, "total": 0 },
              "counts_calibrated": { ... }, "counts_other_group": { ... }, "counts_all": { ... }, "groups": ["Outcomes", "..."],
              "metrics": [ { "group": "", "name": "", "kind": "share|value|quantiles|vector|heatmap|info", "bot": 0, "pro": 0, "diff": 0,
                             "measure": "pts|rel|tv|pearson|count", "status": "close|off|far|n/a", "sev": 0, "note": "",
                             "pro_group": "full_buy|other|all", "evidence": "independent|calibrated|other_group", "calibrated": "what the sim draws (calibration rows only)" } ] } ] }
```
- `counts` (the headline) counts the `independent` rows only; `counts_calibrated` the rows whose bot value is drawn from the compared pro number (the `CALIBRATED` list of `tools/scorecard.mjs`), `counts_other_group` the rows whose pro value comes from another group than `reference_group` (no reference of that group exists), `counts_all` every row. `pro_group` is the group of the pro value (`reference.groups_used` of the summary).
- `share` values are 0-1 (`diff` in points); `quantiles` are `{p10..p90}`; `vector` rows add `labels[]` with `bot[]`/`pro[]` (distributions are normalised); `heatmap` rows have `key`, `pearson`, `intersection` (`diff` = r) and refer to `heatmaps.maps[key]` of the run's file and of `data/stats/heatmaps.json`. `sev` = difference / "off" threshold (1.0 = border of far).
- Simulated replays for the blind test: `web/data/sim_replays/` (replay format v1 plus `seed` in `index.json`), written by `tools/export_sim_replays.mjs`. By default each is a round of a simulated match: `index.json` rows add `source: 'match'`, `match_round` (1-based), `buy: { T, CT }` (team classes) and `score` (before the round); `round_idx` is the 0-based round number of the match.
- Blind-test clips: `web/data/blindtest/`, written by `tools/export_blindtest.py --seed 20261202` from `web/data/replays/` and `web/data/sim_replays/` (rerun it after either changes; the seed fixes the ids and the subset, so a rerun on the same inputs gives the same files). Both sources sit in one folder under opaque ids: `index.json` is `[{id, file, duration}]` (no source, seed or split), `cNNNN.json` is replay format v1 without `match_id`, `round_idx`, `start_tick`, `winner`, `reason`, `places` and the per-track `place`, whitespace-padded to a multiple of 64 KB, and `answers.json` (`{id: {src, match_id, round_idx, winner, reason, duration, seed?}}`) is fetched by the tab only after a guess. The two sources have the same number of clips, so a uniform pick is a fair coin. Tells that remain: the round length (`n`), play style, and anyone who opens `answers.json` by hand. `window.cs2Blind` (test hook that exposes the answer) exists only with `?test=1` in the page URL.

## Pros vs bots: `web/js/sim/recorded.js`, `web/data/pvb/`
Owned by the Pros vs bots part; method and numbers in `docs/PROS_VS_BOTS.md`.

**Recording extras.** Optional fields on replay format v1 (a v1 reader ignores them), written by `python -m cs2bot.data.export_pvb --rounds` for the val+test rounds to `$CS2_PROCESSED/pvb/` (default `$CS2BOT_DATA/processed/pvb/`, `cs2bot/paths.py`; not in git; `index.json` rows: `id, match_id, round_idx, split, winner, reason, duration, plant_t, armor_share, file`):
- top level: `id`, `split`, `round_end_f` (frame of `round_end`), `plant_f` (first plant, or null);
- `fire` events: `yaw`, `pitch` (exact 64 Hz view at the fire tick), `spd` (2-D speed), `duck` (duck_amount 0-1), `sc` (scoped at the fire tick or the tick before), `air` (not grounded), `dyaw`, `dpitch` (view change from the tick before, deg), `walk` (walk key, 0/1);
- `hurt` events: `hg` (hitgroup: `head, chest, stomach, left_arm, ..., generic`), `pen` (penetrated 0/1; 0 where the match does not log it);
- tracks: `kit` = inventory change points `[[frame, helmet 0/1, [item ids]], ...]`.

`web/data/pvb/extras.json` (`--shipped`) holds the same for the 24 shipped replays: `{ version, source, rounds: { <replay id>: { round_end_f, plant_f, fire: [[yaw, pitch, spd, duck, sc, air, dyaw, dpitch, walk] | null, ...] (one per fire event, in file order), kits: { <pid>: kit } } } }`.

**Recorded shots** (`recorded.js`): `recordedShot(fireInputs(fireEvent, weapons, shotHistory(fires, i, weapons)), { players, isEnemy, rng, settings: replaySettings(aimJson), shooter, los })` → `{ hits: [{ pid, hitgroup, dist, pellet }], blocked, end, cone, yaw, pitch }`: one recorded gun shot through `ballistics.traceShot` with the settings of aim.json `ballistics.replay` (docs/PROS_VS_BOTS.md "Recorded shots"). `PvbRound` takes `opts.replay` (default `replaySettings(sim.ctx.aim)`).

**`web/data/pvb/summary.json`** (`node tools/pros_vs_bots.mjs`):
- `{ version, kind: 'cs2bot-pvb-summary', created, command, method, modes, seed, recorded_shots: { model, replay: { subtick, sigma, sigmaPos, lagTicks }, source }, horizons_s, window_horizon_s, main, shipped, wall_s, compute_s, cached_runs }`; `main` (val+test rounds) and `shipped` (the 24 replays) have the same layout.
- A set: `{ set, rounds, splits, windows: { rules|still|other_pro|nearest_pro: { all, by_side: { T, CT }, by_start: { start, t20, t45, plant, mid } } }, full_rounds: { rules|still: { all, by_side } }, shot_validation: { draws_per_shot, all | <category>: { shots, real_hits_per_shot, sim_hits_per_shot, sim_hit_given_real_hit, real_hit_given_sim_hit, same_victim_given_both, head_share_real, head_share_sim, population: { shots, real_hits_per_shot, sim_hits_per_shot } }, replay_check (main only): { source, splits, draws_per_shot, settings, all | pistol | smg | rifle | sniper, by_weapon: { <name>: ... }, aim_json_val_test } }, flash_validation: { method, sides: { T|CT: { flashes, enemies_blinded_per_flash, teammates_blinded_per_flash, enemy_blind_over_1s_per_flash, enemy_blind_s_p50, team_blind_s_p50 } }, pro_reference }, timing }`. `by_start.mid` = t20, t45 and plant together; `sim_*` shot values are expected values over the draws; a replay-check row is `{ shots, actual, replay, joined: { shots, actual, actual_pvb, replay, pvb, mean_abs_diff, hits_only_in_pvb, of_them_other_weapon_id, hits_only_in_shots_json } }` (`actual`: the hits of shots.json; `actual_pvb`: the gun hurts by the shooter at the shot's tick, whatever their weapon id); `flash_validation.pro_reference` copies `utility.json` `flash.per_flash.all` and the blind-duration medians.
- Window aggregate: `{ windows, bot_windows, mean_duration_s, dist_to_real: { 0|2|5|10|15: { p25, p50, p75, mean, n, under_300 } }, same_callout, same_callout_n, view_diff_deg: { p25, p50, p75, within_30, n }, intent: { agreement, n, bot, real (label shares), confusion_real_by_bot }, first_kill: { windows_with_sim_kill, windows_with_real_kill, same_pair_given_both, same_players_given_both, n_both, bot_side_won_sim, replaced_side_won_real, same_winner_given_both, sim_first_kill_t_p50, real_first_kill_t_p50 }, survival: { bot, real, n }, damage_per_player: { bot_dealt, bot_taken, real_dealt, real_taken }, ended }`. For `other_pro` and `nearest_pro` the "bot" fields describe the other round's real player. `dist_to_real[0]` is the distance at the hand-over (the start offset).
- Round aggregate: `{ rounds, outcome: { bots|pros|undecided: n }, by_reason, kills: { bots, pros, other }, kd_bots_vs_pros, dropouts_per_round, decided, bot_win_share_of_decided, real_side_win_share, bot_dmg_per_round, pro_dmg_per_round, death_places: { bots, real: [[place, n]] }, deaths_per_round, death_t_p50, alive_at_end }`.

**Simulator additions** (all optional; unset = normal play): `p.driver = { move(p), act(p) }`, `world.endRule(w)`, `world.damageFilter(victim, attacker, weaponId)` (world.js) and `Sim.onBuild(world, sim)` (index.js). In a Pros vs bots round the event log adds `dropout { pid, team, hp, x, y, z, why: 'killed_in_reality' | 'round_over' }`, `round_end` may be `{ winner: null, reason: 'dropout' }`, and events copied from the real round before the hand-over carry `rec: true`. `PvbRound.state()` is `sim.state()` plus `players[].dropped | bot | recorded` and `pvb: { botSide, proSide, start, t0, brain, ghosts: [{ pid, team, x, y, z, yaw, alive, hp, place, trail: [[x, y], ...] }], dropouts, result }`.
