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

One place resolves them: `cs2bot/paths.py`. `CS2BOT_DATA` is the root (default `~/cs2-data`); `CS2_HF_DIR`, `CS2_PROCESSED`, `CS2_BRAIN_DIR` and `AWPY_DATA_DIR` override single parts. The pinned dataset commit is in `docs/DATA.md`.

| Path | Contents |
|---|---|
| any venv | Python 3.13 with `requirements.txt` and `requirements-dev.txt` installed (torch is the CPU build). |
| `$CS2BOT_DATA/awpy-data/2000951/` | awpy map data: `radars/`, `navs/`, `geometry/`, `map_data.json`. Use `AWPY_DATA_DIR=$CS2BOT_DATA/awpy-data`. |
| `$CS2BOT_DATA/hf/` | Raw Parquet downloaded from the Hugging Face dataset `ArnieRamesh/CounterStrike-Dataset`. |
| `$CS2BOT_DATA/processed/` | Pipeline outputs too large for git. |

Every generated file in git must be reproducible by a script in `cs2bot/`. Hand-authored files are exempt: `web/data/scenarios/*.json`, the stills in `docs/img/` that `tools/` or the smoke tests produce, and the web source.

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
Extras beyond the first version: `n` (raw sample count), on the hold maps `yaw` (array of 4096, circular mean view yaw in degrees, `null` where fewer than 5 samples) and `yaw_concentration` (0-1), and `meta` (matches, rounds per split, spawn sanity check, dropped off-radar samples).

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
- `hit_prob[cat]`: `n_standing, n_moving, hits_standing, hits_moving, overall` (standing/moving = speed below/above 34% of the weapon's max speed). `hit_prob_population`: shot counts and hit shares with/without a target.
- `hs_detail[cat]`: kills, headshot kills, hurts and the head share of hurts. `hs_rate` is headshot kills / kills.
- `burst[cat]`: `n` per bin, `overall` (shares and mean shots per pull over all distances). `burst_method_check`: fire-button runs versus weapon_fire runs.
- `counter_strafe`: `n, share_standing_still_lt5, by_category, at_target_shots`.
- `speeds`: `run/walk/crouch` are rifle medians in units/s (steady state); `ratio_of_weapon_max_speed` (run 1.0, walk 0.52, crouch 0.34), `by_category`, `by_weapon`.
- `bomb`: `plant_s, defuse_kit_s, defuse_nokit_s, plant_to_explosion_s` (quantile dicts plus `n`). The simulator reads these instead of the plant/defuse constants in `constants.json`, which stay `null` (no game-file source; only `community_unverified` hints of 3.2 s, 5 s and 10 s are listed there). Estimated from button holds because the dataset has no begin events.
- `duels`: `n_engagements, by_hp` (4x4 P(win) own HP bucket x enemy HP bucket, with `n`), `by_weapon` (`<mine>_vs_<theirs>`), `by_motion`, `first_damage_dealt`.
- `times`: `{ "T"|"CT": { "<place>": { p25, p50, p75, n_rounds, reach_share } } }` first-arrival seconds since freeze end per place.
- `counts_by_split`: matches, rounds, shots, appearances per split.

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
`world` = `{ t, bomb: { state, x, y, z, site, planted_t }, players: [{ pid, team, x, y, z, vx, vy, vz, yaw, pitch, hp, armor, helmet, weapon_id, alive, has_bomb, has_defuser, flash, ducking, walking, scoped, grounded? }] }`.
- `t`: round time in seconds since `round_freeze_end`. `bomb.state` is one of `none, carried, dropped, planted, defused, exploded`; `bomb.x/y/z` its position (the carrier's while carried); `site` `'A'|'B'|null`; `planted_t` the round time of the plant (`null` before).
- `flash`: remaining full-blind seconds (0 when not flashed). `ducking`, `walking` (walk key held), `scoped`, `alive`, `helmet`, `has_*`: booleans. `grounded` is optional (if absent, `|vz| < 1` counts as grounded). `weapon_id`: item definition index of the active weapon.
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
- `state()` fields `players` (with the replay `flags` bitmask, 64 = flashed, and `weapon` short name), `smokes`, `molotovs` (`{ x, y, z, r, t_left, team }`), `flashes` (a pop for 0.5 s: `{ x, y, z, r, dur, t_left }`), `bomb`, `events` (render effects with `age`/`ttl`) and `overlays.paths` are directly drawable with `render.js` `view.draw(state)`. Players also carry `flash` (remaining blind seconds), `utility` (`{ smoke, flash, he, molotov }` left) and `throwing` (kind or null).
- `state().debug.players[pid]` = `{ intent, intent_pick, intent_probs: { hold, peek, push, fall_back, rotate, plant, defuse }, move_target, look_yaw, survive, sees: [pids], heard: [pids], path, brain, body }`; the rule brain adds `decision` (`'measured'`: sampled from the measured model in contact, `'plan'`: the plan's intent) and `model_probs` (the measured model's unmasked distribution).
- `state().debug.teams[T|CT]` = `{ brain, plan, win_prob, enemy_belief (Float32Array(4096) on the heatmap grid, sums to 1; only with { belief: true } for the rule brain), memory (TeamMemory snapshot), smoke (learned brain: true for a smoke-test model) }`.
- **Events** (`sim.on('event')`, `sim.events()`): the replay vocabulary `kill, hurt, fire, smoke, smoke_end, flash, he, molotov, molotov_end, plant, defuse, explode, bomb_drop, bomb_pickup`, plus `round_end { winner: 'T'|'CT', reason }`.
  - Every event carries `t` (round time, s), `tick` and `f = t × 16` (fractional 16 Hz replay frame).
  - Fields as in replays: `pid, attacker, weapon, hs, dmg, x, y, z, site`.
  - `hurt` also has `hitgroup`.
  - `reason` is one of `t_killed, ct_killed, bomb_exploded, bomb_defused, time_ran_out`.
  - The C4 blast is a `hurt`/`kill` with `attacker: null`, `weapon: 49`.
  - Grenades: `pid` is the thrower; `x, y, z` the detonation (`molotov` = fire start, `molotov_end` = fire end). Extra fields: `flash.blinded: [{ pid, dur }]` (blind seconds per player, teammates included) and `molotov_end.extinguished` (put out by a smoke). Grenade damage is a `hurt`/`kill` with `weapon` 44 (HE), 46 (molotov) or 48 (incendiary) and `hitgroup: 'generic'`.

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
- `{ version: 1, kind: 'cs2bot-sim-summary', scenario, brains, seed, rounds, perf, outcomes, deaths_per_round, trades, rounds_list, heatmaps, kills, kills_columns, engagement_dist, reaction_ms, time_to_aim_ms, hit_prob, counter_strafe, shots_per_kill, hs_rate, burst, duels, times, intents, stuck, utility, reference }`.
- `trades` = `{ window_s: 5, T | CT: { deaths, traded, rate } }`: deaths (opposite-team kills) whose killer is killed by a teammate of the victim within 5 s, by victim side (the definition of `comms.json` `trades`).
- `utility` (grenades per round by side and kind, blinds per flash, grenade damage to enemies per round) uses the definitions of `web/data/stats/utility.json`; `reference.utility` holds the pro numbers in the same layout.
- `heatmaps` uses the grid, keys (`{T,CT}_pos_{0_20,20_45,45_75,75_plus,post}`, `{T,CT}_{deaths,kills}`), smoothing and normalisation of `heatmaps.json`.
- `reaction_ms`, `time_to_aim_ms`, `hit_prob`, `burst`, `counter_strafe`, `duels` and `times` follow the definitions and layouts of `combat.json`.
- `intents.labelled` uses the label rules of docs/BRAIN.md.
- The field-by-field list is in docs/SIM.md "Runner output".

**Pro utility** (`web/data/stats/utility.json`, written by `python -m cs2bot.stats.build_utility`): grenade usage per side and phase, loadouts, lineups (landing point, release place, timing, frequency), flash / HE / molotov rules measured from the 40 annotated matches. Schema and method: docs/SIM.md "Pro utility". The simulator loads it if present (grenade rules fall back to the same constants; without it the rule brain throws no flashes, HE or molotovs).

**Callouts** (`web/data/stats/comms.json`, written by `python -m cs2bot.stats.build_comms`): `{ version, source, matches, definitions, call: { onset_median_s, quantiles_s, delay_s, method }, by_split: { train | val+test: { n_events, n_control, n_death, <case>: { n, resp | onset: { excess_by_4s, delay_s: { p10..p90 }, curve: { t_s, F, S_event, S_control } } }, damage: { <distance band>: { undamaged | damaged_1_49 | damaged_50_plus: { n, hold, peek, push, fall_back, rotate } }, push_by_time_since_damage, own_hp_x_enemy_damage } } }, trades: { train | val+test: { T | CT: { deaths, traded, rate } } } }`. Cases: `seen`, `seen_T`, `seen_CT`, `heard`, `seen_observer_alive`, `seen_observer_died_within_1s`, `seen_near_<1500u`, `seen_far_>=1500u`, `death_call`. Method: docs/SIM.md "Callouts".

**Measured decisions** (`web/data/brain/decisions.json`, written by `python -m cs2bot.brain.decisions export`; read by `web/js/sim/decide.js`, loaded by `loadContext` if present): `{ format: "cs2bot-decisions", version: 1, feature_version, intents, feature_names, fourier_freqs, bounds, sites: { A, B: [x, y] }, contact: { age_s, dist, hurt_s, mate_death_s, mate_death_dist }, recent: { ... radii and windows }, call_delay_s, norm: { mean, std }, layers: [{ shape: [out, in], act: 'relu'|'linear', W, b: { dtype: 'f32', data: base64 little-endian } }], params, trained_on, metrics: { val | test: { <model>: { n, accuracy, log_loss, brier, macro_f1, ece } } }, source, license, attribution }`. The features are defined once in `cs2bot/brain/decisions.py` `build()` and mirrored by `decide.js` `featuresFromRaw()` (tests/decide_parity.mjs).

**Measured save or retake** (`web/data/stats/retake.json`, written by `python -m cs2bot.stats.build_retake`; read by `decide.js` `retakeSaveProb`, loaded by `loadContext` if present): `{ version, source, definitions, constants: { approach_u, close_u, speed, path_k, kit_s, nokit_s }, model: { kind: 'logistic', target: 'save', features: ['bias', 'n_ct', 'n_t', 'slack_10', 'late_10', 'hp_mean'], coef, fitted_on }, eval: { train | val+test: { n, saves, save_rate, log_loss, log_loss_base_rate, accuracy } }, calibration: [{ pred, obs, n }], observed_train: { '<n_ct>v<n_t>': { <slack band>: { n, save } } }, examples: [{ n_ct, n_t, slack, hp_mean, p_save }], matches, license, attribution }`. P(save) = sigmoid(coef · [1, n_ct, n_t, s / 10, min(s, 0) / 10, hp_mean / 100]) with s = clip(slack, -20, 40) s, slack = bomb time left - the CT team's defuse need. Method: docs/SIM.md "Save or retake".

**Pro outcome reference** (`web/data/sim/pro_reference.json`, written by `tools/sim_pro_reference.py`):
- `{ version, source, definition, groups: { all | full_buy | other: { rounds, t_win, reasons, plant_rate, site_split, duration, plant_t, share_over_120s } } }`.
- `duration` and `plant_t` are quantile dicts in seconds of live time (freeze end → event).
- The rule brain reads `full_buy.plant_t` / `other.plant_t` to time T executes; if the file is missing it falls back to `combat.json` `times`.

## Scorecard: `web/data/sim/scorecard.json`
Written by `node tools/scorecard.mjs` (method and thresholds in `docs/SCORECARD.md`, which the same script generates). One entry per `web/data/sim/sim_*.json`.
```json
{ "version": 1, "kind": "cs2bot-scorecard", "created": "2025-01-01", "thresholds": { "pts|rel|tv|pearson|count": { "close": 5, "off": 12, "unit": "...", "what": "..." } },
  "runs": [ { "id": "rules", "file": "data/sim/sim_rules.json", "label": "...", "scenario": "...", "brains": { "T": "rules", "CT": "rules" }, "rounds": 100, "seed": 1,
              "smoke_model": null, "reference_group": "full_buy", "counts": { "close": 0, "off": 0, "far": 0, "total": 0 }, "groups": ["Outcomes", "..."],
              "metrics": [ { "group": "", "name": "", "kind": "share|value|quantiles|vector|heatmap|info", "bot": 0, "pro": 0, "diff": 0,
                             "measure": "pts|rel|tv|pearson|count", "status": "close|off|far|n/a", "sev": 0, "note": "" } ] } ] }
```
- `share` values are 0-1 (`diff` in points); `quantiles` are `{p10..p90}`; `vector` rows add `labels[]` with `bot[]`/`pro[]` (distributions are normalised); `heatmap` rows have `key`, `pearson`, `intersection` (`diff` = r) and refer to `heatmaps.maps[key]` of the run's file and of `data/stats/heatmaps.json`. `sev` = difference / "off" threshold (1.0 = border of far).
- Simulated replays for the blind test: `web/data/sim_replays/` (replay format v1 plus `seed` in `index.json`), written by `tools/export_sim_replays.mjs`.
- Blind-test clips: `web/data/blindtest/`, written by `tools/export_blindtest.py` from `web/data/replays/` and `web/data/sim_replays/` (rerun it after either changes). Both sources sit in one folder under opaque ids: `index.json` is `[{id, file, duration}]` (no source, seed or split), `cNNNN.json` is replay format v1 without `match_id`, `round_idx`, `start_tick`, `winner`, `reason`, `places` and the per-track `place`, whitespace-padded to a multiple of 64 KB, and `answers.json` (`{id: {src, match_id, round_idx, winner, reason, duration, seed?}}`) is fetched by the tab only after a guess. The two sources have the same number of clips, so a uniform pick is a fair coin. Tells that remain: the round length (`n`), play style, and anyone who opens `answers.json` by hand. `window.cs2Blind` (test hook that exposes the answer) exists only with `?test=1` in the page URL.
