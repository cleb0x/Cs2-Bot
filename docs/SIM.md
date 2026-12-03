# Simulator

A deterministic 64 Hz top-down Dust2 simulator in which bots play full rounds with only the knowledge their team could have. Everything they do is built from measured pro numbers (`combat.json`, `heatmaps.json`, `utility.json`, `aim.json`), the game files (`weapons.json`, `constants.json`, CS2 convars) and the map pack (`nav.json`, `geometry.bin`, `map.json`). Smokes, flashbangs, HE grenades and molotovs / incendiaries are simulated. Bullets are traced from the crosshair against CS2-like hitboxes and the map (`ballistics.js`); the crosshair moves by a controller measured from the pros' view angles (`aim.js`), and the trigger is pulled, held and released as the pros do it, by the measured hazard of the crosshair error, the measured continuation per bullet and the measured release delays (`body.js`). It has two brains: the **Pro-stats rule brain** (the default) and the **learned brain** (the smoke-test model of `docs/BRAIN.md`). The simulator core is pure ES modules with no DOM, so it runs both in the browser and in Node 22. The Sandbox UI is built on top of the API below; there is no UI tab in this part.

```
node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --seed 1 --out web/data/sim/sim_rules.json   # 75 s
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT learned \
    --out web/data/sim/sim_learned.json                                          # 95 s
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT rules \
    --out web/data/sim/sim_learnedT_vs_rulesCT.json                              # 55 s
node tests/sim_engine.mjs                                                         # 26 tests, about 2 min (--quick about 1 min)
node tests/sim_aim.mjs                                                            # 12 aim / trigger / ballistics tests, about 4 s
python -m cs2bot.stats.build_aim                         # web/data/stats/aim.json (1 min from the cache, 3.5 min cold)
node tools/aim_ballistics.mjs --recoil-check                                      # recoil axis grid on pro sprays (--fit: replay settings and hitbox search, 4 min)
python tools/aim_figure.py                               # docs/img/sim_aim_calibration.png
NODE_PATH=/opt/node22/lib/node_modules node tests/sim_browser.mjs                # the core in headless Chromium
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario full_round_rifles --seed 26 \
    --times 12,35,58.6,80.9 --trail 12 --out docs/img/sim_round.png               # radar stills
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario full_round_rifles --seed 39 \
    --times 13,46.6,57.8,104.7 --trail 12 --out docs/img/sim_round_b.png
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario ten_hp_corner --seed 4 \
    --times 85.05,85.2,85.55 --belief CT --thoughts 5 --zoom 650,2330,2.6 --trail 6 --out docs/img/sim_ten_hp.png \
    --title "10 HP in a corner (ten_hp_corner, seed 4): the CT's measured intent probabilities (thoughts) before and after he sees a T, and the CT team's enemy belief"
python tools/sim_pro_reference.py                        # web/data/sim/pro_reference.json (3 min)
python -m cs2bot.stats.build_utility                     # web/data/stats/utility.json (30 s)
python -m cs2bot.stats.build_behaviour --jobs 4          # web/data/stats/behaviour.json (12 min; 4 s cached)
python -m cs2bot.stats.build_comms --jobs 2               # web/data/stats/comms.json: callout delay (5 min; 30 s cached)
python -m cs2bot.brain.decisions build --jobs 2           # decision samples of the 40 matches (6 min)
python -m cs2bot.brain.decisions dump && node tools/eval_legacy_decisions.mjs   # former hand-set scores (features v1, former gate; not re-run)
python -m cs2bot.brain.decisions brainprobs --tag smoke_v2  # the learned brain's intent head on the same decisions (3 min)
CS2_DECISIONS_RUN=run python -m cs2bot.brain.decisions train --pop contact --epochs 10   # MLP on the gate's decisions only (1 min)
CS2_DECISIONS_RUN=run_all python -m cs2bot.brain.decisions train --pop all --epochs 10  # the shipped MLP: every decision (4 min)
CS2_DECISIONS_RUN=run_all python -m cs2bot.brain.decisions gate --all-run run_all --gate-run run   # the gate by val likelihood (5 min)
CS2_DECISIONS_RUN=run_all python -m cs2bot.brain.decisions commit   # the measured commitment (3 min)
CS2_DECISIONS_RUN=run_allinputs_v2 python -m cs2bot.brain.decisions train --pop all --epochs 10 --drop   # ablation: own motion read
CS2_DECISIONS_RUN=run_noplan_v2 python -m cs2bot.brain.decisions train --pop all --epochs 10 --drop speed v_toward \
    ducking walking plan_T_known plan_T_left plan_T_entered plan_T_to_entry plan_T_since_entry plan_T_dist plan_T_on_target \
    plan_CT_rot plan_CT_rot_since plan_CT_rot_dist                               # ablation: no plan inputs
CS2_DECISIONS_RUN=run_all python -m cs2bot.brain.decisions eval --baseline <main's decisions.json>   # val/test, by plan phase
CS2_DECISIONS_RUN=run_all python -m cs2bot.brain.decisions export   # web/data/brain/decisions.json
CS2_DECISIONS_RUN=run_all python -m cs2bot.brain.decisions figure   # docs/img/decisions_examples.png
node tools/plan_decisions_check.mjs --rounds 100 --seed 1 [--root <checkout of the 'before' code>] --out check_1.json \
    --summary-out check_1.sum.json --quiet                                       # plan phases, commit, rotations, outcomes (5 min)
python -m cs2bot.brain.decisions_plan_figure --former <main's decisions.json> \
    --before 'before_*.json' --after 'after_*.json'                              # docs/img/decisions_plan.png
node tests/sim_plan_decisions.mjs                                                 # 4 plan-decision tests, about 20 s
python -m cs2bot.stats.build_retake --jobs 2             # web/data/stats/retake.json: measured CT / T saves (1 min)
python -m cs2bot.brain.decide_fixtures && node tests/decide_parity.mjs
node tools/decisions_report.mjs --rounds 100 --seed 1 [--root <checkout of the 'before' code>] --out report.json   # before/after (also --rounds 200 --seed 101)
python -m cs2bot.stats.build_ctplans --jobs 2            # web/data/stats/ctplans.json (2 min cached, 7 min fresh)
node tests/sim_ctplans.mjs                                                        # 14 CT plan / throw tests, about 15 s
python -m cs2bot.stats.build_postplant --jobs 2          # web/data/stats/postplant.json (2 min cached; then build_retake)
python -m cs2bot.stats.build_bomb_checks --jobs 2        # web/data/stats/bomb_checks.json: defuse range and C4 blast checks (30 s)
node tests/sim_postplant.mjs                                                      # 10 post-plant / retake / defuse tests, about 60 s
node tools/postplant_check.mjs --rounds 150 --seed 1 --out check.json [--summary-out runner.json] [--root <checkout>]
node tools/sim_compare.mjs web/data/sim/sim_rules.json                           # realism targets + heatmap correlations
node tools/sim_timeline.mjs web/data/sim/sim_rules.json                          # deaths by phase, alive at the plant vs pros
```

![A simulated round with an A execute](img/sim_round.png)

The figure shows a full round between two rule brains (`full_round_rifles`, seed 26, on main `36a77f8`). The Ts copy pro round `6e05dd_r02` (A by Long, `tplan.js`), the CTs the set-up of pro round `7d1b99:9` (match:round, `ctplan.js`). Lines are each player's last 12 s, dashes are the planned nav paths, x marks deaths, the labels are the current intents; fires are orange discs, smokes grey discs, a flash pop a white glow, a white ring marks a flashed player, and a dashed white line with a dot is a grenade in flight on its arc:

- 12 s: the default. CTs hold B, mid doors and the pit, two more move from CT spawn toward mid doors and Long A; the Ts spread over top of mid, outside Long and upper tunnel. A T smoke in front of mid doors (4.5 s) and a CT smoke at Long doors (7.2 s) are up (grey discs) after a CT HE at mid doors (4.4 s); a CT flash at Long A (9.6 s) blinds only a teammate (0.9 s).
- 35 s: the fight for mid and Long. T flashes over mid doors (29.3 s, and 34.9 s with its white glow) blind CT6 at mid doors for 4.9 and 5.0 s and CT8 for 3.4 and 3.3 s, and a T flash at Long (34.3 s) blinds CT5 on Long A for 5.0 s (white rings). T3 has killed CT9 at Long doors (30.8 s). Next, T1 kills the blinded CT6 from Middle (38.0 s), CT5 kills the bomb carrier T3 at Long doors (39.6 s) and T4 picks up the bomb.
- 58.6 s: after T4 kills CT5 at Long A (49.3 s), the A execute down Long, 4 v 2: smokes toward CT spawn (55.8 s) and under A (58.4, 58.6 s) and a molotov at the end of Long A (58.4 s). The T flash at 57.8 s pops in front of its own team and blinds T0, T2 and T4 for 3.2, 4.4 and 1.9 s (white rings).
- 80.9 s: T4 planted on A at 75.3 s. The retake comes from CT spawn: T1 kills CT8 (79.8 s), CT7 kills T1 and T4 under A (80.1, 80.8 s), and CT7's molotov is in the air toward the site (dashed white line) while the fires of a CT molotov on the site and a T molotov on ExtendedA burn. T2 kills CT7 from the site with his pistol at 86.7 s: the Ts win by eliminating the CTs.

![A simulated round with a B execute](img/sim_round_b.png)

The second round (seed 39) copies pro round `cbfbbc_r07` for the Ts (B; `tplans.json` labels it "B tunnels", and three of the Ts go through mid) and the set-up of pro round `c4a435:15` for the CTs. 13 s: CT utility on upper tunnel, a molotov (9.6 s, orange disc) and an HE and a flash (12.9 s); a CT flash at Long A (9.3 s) blinds its thrower and a teammate (0.8 and 0.9 s) and no T. T2 kills CT9 at mid doors from top of mid at 14.5 s. 46.6 s: after four T flashes over mid doors and B doors (22.8-40.9 s) have blinded CT6 for 0.9-2.0 s each, CT6's flash blinds T0, T1 and T2 in Middle for 3.4, 3.3 and 2.1 s (white rings; T1, labelled "(flash)", is turning away); T2 still kills CT6 at mid doors at 50.7 s. 57.8 s: the B split: a T smoke toward CT spawn (48.8 s), T smokes on B doors and the site (51.5, 51.9 s) and a CT smoke on B doors (53.8 s); T0, T1 and T2 come through mid doors to B doors, T4 through upper tunnel. CT8 on the site has just killed the bomb carrier T3 (57.7 s); he kills T2 (61.0 s) and dies to T1 (62.2 s). 104.7 s: T4 picked up the bomb and planted at 76.2 s, 3 v 2. The two Long A CTs never rotated and come only after the plant, through mid doors; T4 kills CT5 at B doors (104.6 s; CT5's molotov is still in the air toward Hole) and CT7 at 110.2 s.

## Architecture

| File | Role |
|---|---|
| `web/js/sim/index.js` | Public API: `createSim`, `loadContext`, `Sim`, `validateScenario`, `makeFileFetch` |
| `web/js/sim/world.js` | World state, the 64 Hz tick, perception, firing, damage, bomb, round end, events |
| `web/js/sim/nav.js` | Nav mesh: point → area lookup, heights, A* with a funnel, keep-on-nav movement, reachability |
| `web/js/sim/movement.js` | CS ground movement (friction, acceleration, mode speeds) |
| `web/js/sim/gait.js` | How pros drive that physics (measured, `movement.json`): walk / run from the team memory, crouching at holds, corner clearance, peek profiles, repositioning after a kill (see "Movement") |
| `web/js/sim/movestats.js` | Movement statistics with one definition for pros and bots (path windows, corner clearance) and the runner's movement recorder |
| `web/js/sim/combat.js` | The CS damage and armor formula, reload proxies (no hit chance: bullets are traced; no pull-length table: the body keeps the trigger down bullet by bullet) |
| `web/js/sim/ballistics.js` | Player hitboxes (19 capsules), CS weapon inaccuracy / spread / recoil, shot ray tracing against hitboxes and the BVH map (the canonical shot model, API in docs/CONTRACTS.md) |
| `web/js/sim/aim.js` | The crosshair controller of an engagement: onset delay, flick, pre-aimed adjustment, corrections, smooth tracking noise and lag, recoil compensation; the trigger and pull model (hazard, readiness, re-pulls, continuation, release, stop, strafes); all parameters from `aim.json` |
| `web/js/sim/grenades.js` | Flashbang, HE and molotov / incendiary rules: throws, blindness, damage, fires, extinguishing, team knowledge of fires and detonations |
| `web/js/sim/utility.js` | The rule brain's grenade use (lineups from `utility.json`, choices from `throws.js`) |
| `web/js/sim/ctplan.js` | The measured CT plan layer: copied pro set-ups, station leave and rotation hazards, retake staging, save spots, `win_prob` and `survive` (`ctplans.json`) |
| `web/js/sim/throws.js` | Measured throw choices: the reactive-throw hazard, the per-round lineup draws (`ctplans.json`) |
| `web/js/sim/ctmetrics.js` | CT stations, rotations and reactive throws of simulated rounds with the pro definitions (runner `ct_plans`) |
| `web/js/sim/body.js` | Human execution: reaction, the engaged crosshair (through `aim.js`), the trigger (pulled by the measured hazard of the crosshair error, kept down bullet by bullet, released as measured), counter-strafe, strafes between pulls, steering, peeks, weapon switching |
| `web/js/sim/rulebrain.js` | The Pro-stats brain (strategic and reactive layers; the CT plan layer is in `ctplan.js`, the post-plant layer in `postplant.js`) |
| `web/js/sim/postplant.js` | The measured post-plant, retake and defuse layer: copied T post-plant tracks, the T departure hazard and escapes, the CT approach and defuse-start hazards, the defuser choice, post-plant throws, saver destinations (`postplant.json`) |
| `web/js/sim/learnedbrain.js` | Adapter around `brain.decide()` |
| `web/js/sim/tactics.js` | Duel odds, arrival-time sampler, peek, cover and likely-angle search |
| `web/js/sim/spots.js` | Plant zones and hold, post-plant and utility spots from the heatmaps |
| `web/js/sim/belief.js` | The rule brain's enemy belief map (64×64) |
| `web/js/sim/recorder.js` | Per-round recorder and multi-round aggregator for the scorecard |
| `web/js/sim/rng.js`, `geom.js` | Seeded RNG (sfc32 with splitmix seeding, forked streams), geometry helpers |
| `web/js/sim/economy.js` | CS2 money rules from the game files; the measured team buy, player buys, drops and pickups; in-round economy (dropped guns, pickups) |
| `web/js/sim/match.js` | A full MR12 match with overtimes: buy phase → round → rewards → next round |
| `tools/simulate.mjs` | Headless runner |
| `tools/simulate_match.mjs` | Headless runner of full matches with the economy (`web/data/sim/sim_match.json`) |
| `tools/sametick_check.mjs` | Same-tick shots by side: who fires first when shots of both sides fall in one tick (section "Correctness pass") |
| `cs2bot/stats/build_economy.py`, `econ_extract.py`, `econ_pickups.py` | Money rules checked on the pro data and the pros' buys, drops, saves and pickups, written to `web/data/stats/economy.json` |
| `cs2bot/stats/build_postplant.py`, `postplant_extract.py`, `postplant_figure.py`; `tools/postplant_check.mjs` | The post-plant, retake and defuse mechanisms measured from pro rounds (`web/data/stats/postplant.json`), the bots' post-plant targets with the same definitions, `docs/img/sim_postplant.png` |
| `cs2bot/stats/build_bomb_checks.py` | The defuse range and the C4 blast armor rule and falloff checked on the pro defuses and blast hurts (`web/data/stats/bomb_checks.json`; section "World and round", Known gaps "C4 blast falloff") |
| `cs2bot/stats/compare_saves.py` | The team save models of `retake.json` against the per-player save hazard of `economy.json` on the same held-out decision points (`web/data/stats/save_models.json`) |
| `tools/sim_economy_figure.py` | `docs/img/sim_economy.png` (buy class mix by round, win rate by buy matchup, pro vs bots) |
| `tools/sim_stills.mjs` | Radar stills (Node simulation, drawn by `render.js` in headless Chromium) |
| `tools/sim_pro_reference.py` | Pro round outcomes per buy type, written to `web/data/sim/pro_reference.json` |
| `cs2bot/stats/build_utility.py` | Pro grenade usage and grenade rules measured from the 40 annotated matches, written to `web/data/stats/utility.json` |
| `cs2bot/stats/build_behaviour.py` | Pro view, movement and grenade reactions at 64 Hz (the grenade-reaction parameters and the "Movement and view" reference), written to `web/data/stats/behaviour.json` |
| `cs2bot/stats/build_aim.py`, `aim_measure.py`, `aim_engaged.py` | The pros' aim mechanism measured from the 64 Hz view angles of the 40 annotated matches, written to `web/data/stats/aim.json`; runs `tools/aim_ballistics.mjs`. `aim_engaged.py`: the engaged part (tracking noise process, trigger hazard, re-pulls, pull continuation, release, stop-to-shot, strafes), fitted on the 30 train matches and checked on the 10 val + test matches |
| `tools/aim_ballistics.mjs` | Replays every recorded pro gun shot through `ballistics.js` (Monte Carlo over the spread) and compares with the recorded `player_hurt`; the result is the `ballistics` block of `aim.json` (with the sub-tick moment of fast-view shots, `flick_shots`); `--pull-rows` writes each pro bullet's weapon state for the pull-continuation fit |
| `tools/aim_figure.py` | `docs/img/sim_aim_calibration.png` (ballistic calibration, crosshair error at the first shot, hit rate by bullet, the trigger on the pros' own crosshair paths) |
| `cs2bot/stats/build_movement.py`, `tools/movement_geometry.mjs` | Pro movement measured from the 40 annotated matches, written to `web/data/stats/movement.json` (see "Movement") |
| `cs2bot/stats/build_ctplans.py`, `ctplans_extract.py`, `ctplans_figure.py` | The CT plan layer and the throw choices measured from the 40 annotated matches, written to `web/data/stats/ctplans.json`; `docs/img/sim_ct_plans.png` (see "CT plan layer and throw choices, measured") |
| `tools/sim_compare.mjs`, `tools/sim_timeline.mjs` | Realism targets of runner summaries (outcomes, reach, reaction, pulls, heatmap correlations); deaths by phase and alive counts at the plant against pro numbers |

**Tick order** (`World.step`, dt = 1/64 s):

1. Smokes pop and expire; a smoke that pops on a fire starts putting it out.
2. Grenades: releases of throws in progress, perception of the grenades in flight, flash / HE / molotov detonations, fire damage and expiry, fire knowledge.
3. Perception:
   - seen pairs every 2 ticks, using `brain.computeSeenPairs` (frustum, static LOS, smokes, and a flash-blinded observer sees nobody: the knowledge model's rule, the same in training, docs/BRAIN.md);
   - sounds: footsteps, the previous tick's shots, plant and defuse sounds;
   - both team memories update every tick.
4. Brains decide.
5. Bodies run: aim, steering and trigger.
6. Movement physics and nav containment; then the weapon state of every player advances (accuracy penalty recovery, recoil index, aim-punch decay; `ballistics.js` `GunState`).
7. Actions: reload, weapon switch and the plant / defuse state, player by player; then **the tick's shots in the order of their moment within the tick** (CS2 resolves shots sub-tick by their time: each shot carries the moment the body drew for it, `fireView.s`, the measured sub-tick moment of a trigger pull or a uniform one for the next bullets; a recorded pro's action in Pros vs bots gets a uniform moment, since the recording has no sub-tick time; equal moments are ordered at random from the seeded `order` stream); a player killed by an earlier shot of the same tick does not fire; then plant / defuse completions (a planter or defuser shot in this tick never completes) and bomb pickups.
8. The bomb clock runs.
9. Round end is checked.
10. Recorder hooks run (and the in-round economy of `economy.js`: save decisions after a kill or the plant, pickups at 8 Hz).

Apart from the shots, players are processed in pid order (until this pass the shots were too, so the lower pid, every T in the shipped scenarios, always shot first in a same-tick exchange). All randomness comes from seeded streams forked per subsystem (setup, combat, body per player, brain per team), so the same seed always gives the same round. This is tested.

## Rules and where each number comes from

### World and round

| Rule | Value | Source |
|---|---|---|
| Tick | 64 Hz | CONTRACTS |
| Round time | 115 s | `constants.json` `round_seconds` (mp_roundtime_defuse 1.92 min) |
| Bomb timer | 40 s from the plant | `mp_c4timer`. The data shows 41.0 s from plant to explosion (`combat.json` `bomb.plant_to_explosion_s`, 133 of 133 rounds). The extra second is a server delay between the plant event and the timer, so 40 s is used. |
| Plant | 3.125 s holding plant, speed < 30 u/s, inside a plant zone; any movement resets | `combat.json` `bomb.plant_s.p50` (the same speed threshold as the measurement) |
| Defuse | 5.0 s with a kit, 10.0 s without; within 62 u (2-D) and 64 u (z) of the bomb; standing still; one defuser at a time. One rule (`world.js` `inDefuseRange`) for the world, the body (which presses use as soon as it is in range) and the learned-brain adapter | `combat.json` 5.016 / 10.016 s rounded to 0.1 s (1-tick measurement offset). Range measured (`cs2bot/stats/build_bomb_checks.py` → `stats/bomb_checks.json` `defuse`, 40 matches): the defuser's 2-D distance to the planted bomb (the planter's position) has a sharp upper edge at 62.0 u in 98 pro defuses (p10 / p50 / p90 / max 31.5 / 59.7 / 61.6 / 62.0 u at `bomb_defused`; 26 `bomb_begindefuse` of 5 matches: max 61.9 u), so pros start as soon as they are in range; \|dz\| ≤ 55.7 u, the 64 u is a proxy |
| Plant zone | Inside the `map.json` bombsite polygon, **and** smoothed plant-spot density ≥ 12% of the site maximum (`heatmaps.json` `plant_A` / `plant_B`), **and** on a nav area whose place is `BombsiteA` / `BombsiteB` | The bombsite polygons are callout regions (docs/ASSETS.md), so they are narrowed by where pros actually planted |
| Win conditions | All CTs dead → T (`ct_killed`, also after the plant); all Ts dead before the plant → CT (`t_killed`); explosion → T (`bomb_exploded`); defuse → CT (`bomb_defused`); 115 s without a plant → CT (`time_ran_out`) | CS rules; the reason strings follow `round_end` in the data |
| C4 blast | 500 damage, Gaussian falloff with sigma = 1750 / 3 u; any armor halves the health damage and the armor is never reduced (`world.js` `c4Blast`); hurt hitgroup `generic` | Falloff: CS:GO formula (radius 3.5 × 500). Armor measured on the 137 explosions of the 40 matches (`build_bomb_checks.py` → `stats/bomb_checks.json` `c4_blast`): all 206 C4 hurts (in 109 of them) have `dmg_armor` 0 and none of the 184 armored survivors lost armor, so the gun rule (`CCSPlayer::OnTakeDamage` with its armor cap, `combat.js`) does not apply to the C4 in CS2. The 0.5 is the CS:GO blast ratio; with 8 unarmored survivors the data cannot check it. The falloff does not fit CS2 (Known gaps) |
| Bomb pickup | A T within 48 u (2-D) and 64 u (z) of a dropped bomb | Assumption. The bomb drops where the carrier dies. |
| Smokes | 144 u spheres for 22.06 s. A thrown smoke lands at its target after distance / 750 + 0.8 s. | Radius: CONTRACTS. Duration: measured detonate → expire (docs/BRAIN.md). Flight time: assumption. |

### Grenades (`grenades.js`)

Every number is from the game files (`weapons.json` = `weapons.vdata`, CS2 `convars.txt` and `gamemode_competitive.cfg` of GameTracking-CS2) or measured from the pro data by `cs2bot/stats/build_utility.py` (`utility.json`, 40 annotated matches, 803 valid rounds). Proxies are marked.

| Rule | Value | Source |
|---|---|---|
| Inventory | At most 4 grenades, 2 flashes, 1 of each other kind; `molotov` is the molotov (id 46) for T and the incendiary (48) for CT | `ammo_grenade_limit_total 4`, `ammo_grenade_limit_flashbang 2` (competitive cfg), `ammo_grenade_limit_default 1` |
| Throw | The grenade is out for 0.5 s (no shooting, crosshair on the target), then released; the gun needs 0.5 s to come back. A throw is aborted (grenade kept) if an enemy is engaged before the release. The throw makes a sound (step radius, 1100 u). | **Proxy** (no file source for the throw animation) |
| Flight | Flash and HE detonate 1.61 / 1.62 s after the release; a molotov lands after min(2, 0.7 + d / 1050) s; smokes unchanged. In flight a flash, HE or molotov is a point on a ballistic arc from the thrower's eye at the release to the detonation point (gravity 320 u/s², the flight time above); players can see it (see Grenade reactions) | Measured: detonation − last tick holding the grenade, p50 1.61 / 1.62 / 1.67 s (n 5,048 / 2,335 / 3,327; molotov fitted at the median throw distance 1,015 u); `molotov_throw_detonate_time 2`. Gravity 0.4 × `sv_gravity` 800. The arc is the same reconstruction as the pro measurement; bounces are not simulated |
| Landing | A lineup lands at its measured centre with the measured scatter (Rayleigh sigma = cluster spread / 1.18); a direct throw scatters 60 u + 6% of the distance | Spread: `utility.json` lineups; direct-throw scatter: **proxy** |
| Flash blindness | dur = 5.355 × band × (1 − d / 3000) s, band 1 / 0.7 / 0.4 / 0.2 for cos(view, flash) ≥ 0.6 / 0.3 / 0 / below; d from the eye; needs LOS from the flash to the eye (static geometry and smokes), else × 0.15 if the chest is visible, else nothing. Everyone in range, teammates and the thrower included. | Median fit of 2,099 pro `player_blind` events (`utility.json` `flash.fit`): 60% of the events lie within 2% of the formula; 20% are at 0.1-0.25 × (partly hidden flashes, hence the × 0.15 proxy for chest-only visibility) |
| Blind | The player sees nobody (seen pairs dropped) while the remaining time is > 30% of the total, i.e. flash amount ≥ 0.7, and only after a full flash (≥ 1.2 s); `flash` (remaining s) and flag 64 are set in the state | 0.7 = `sv_flashed_amount_for_blind_kill`; linear fade and the 1.2 s minimum are **proxies** |
| HE | raw = 99 × exp(−d² / (2 × (350 / 3)²)), d from the explosion to the body centre (feet + 36), needs static LOS; with armor 60% of raw goes to health and 40% to armor until the armor is gone; teammates × 0.85, self × 1 | `weapons.vdata` damage 99, range 350, armor ratio 1.2 (× 0.5 = 0.6); Gaussian falloff with sigma = radius / 3 as the C4. Checked on 1,203 pro HE hurts: rmse 5.99 HP (free fit A 96.2, sigma 112.5: rmse 5.34); armor share of raw p50 0.398 (n 640); `ff_damage_reduction_grenade 0.85`, `..._self 1` |
| Fire | Lifetime 7 s (molotov) / 5.5 s (incendiary); one damage tick every 0.2 s while inside, ramping 1, 2, ... 8 HP per tick (40 HP/s), armor ignored; outside, the ramp falls back by 1 per tick; teammates × 0.85 | `inferno_flame_lifetime 7`, `inferno_flame_lifetime_incendiary 5.5`, `inferno_damage 40`, `inferno_damage_timer 0.2`. Measured: durations p50 7.02 / 5.50 s (n 1,577 / 1,745), 2,233 burn hurts every 13 ticks with 0 armor damage, first hit after ≥ 2 s outside is 1 HP in 308 of 544 cases, 8 HP steady |
| Fire area | Radius 206 u (T) / 170 u (CT) around the landing point projected on the nav mesh, 80% of it at the start growing to 100% in 1.5 s; z within 90 u | Measured p90 distance of burn hurts from the origin (T 206, CT 170 u), p90 175 / 161 u in the first 0.5 s. Spread speed: **proxy** fitted to these numbers (`inferno_max_range 150` / `_ct 110` are the flame spread ranges) |
| Extinguish | A smoke popping within 125 u (2-D) of a fire's origin puts it out after 0.28 s; a molotov that lands inside a smoke goes out at once | Measured: of smokes that popped on a burning fire, 79% put it out within 100 u, 50% at 100-150 u, 3% at 150-200 u; delay p50 0.28 s (n 266). In-smoke landing: CS rule |
| Reactions | Turning away from a flash and stepping away from a molotov / HE are a perception → reaction-delay → turn mechanism with measured parameters, not chances (next section). The earlier hand-set chances (P 0.85 / 0.7 / 0.75 / 0.3) and warning times (0.45 / 0.9 / 0.8 s) are gone | `behaviour.json` (`cs2bot/stats/build_behaviour.py`) |

### Grenade reactions (`grenades.js` perception, `body.js` reaction)

The owner watched the Sandbox and saw bots "looking into the wall where enemies usually are flashing, but … without a flash being there". The cause was the old avoidance rule: the thrower's whole team turned 110° away with P 0.85 from every team flash popping within 2,400 u, whatever they faced and whether or not they could see the pop point; enemies who could see it coming did the same with P 0.7 and also stepped back. It is replaced by the mechanism a player goes through. Every parameter is measured from the 64 Hz pro data by `cs2bot/stats/build_behaviour.py` (`behaviour.json`; 40 matches, 4,810 reconstructed flash flights, 1,462 players in reach of a molotov / HE at its release).

1. **Flight.** A thrown flash, HE or molotov is a point on its ballistic arc from the release to the detonation (see Flight above). The pro measurement reconstructs every pro grenade the same way, from the `grenade_thrown` release (thrower's eye) to the `*_detonate` / `inferno_startburn` point and tick.
2. **Perception** (`Grenades._perceive`, every tick while in flight):
   - **sight:** the projectile is inside the player's 106° frustum with a clear line of sight (static geometry and smokes) and he is not blind;
   - **the call:** the thrower's teammates know about a team flash at the release. This is measured, not assumed: 85% of the teammates who never had the projectile in view (n 300) still turned away, against 7.5% in a placebo window 3 s earlier with the same pop point (n 903);
   - **the thrower** knows his own flash from the start.
   Nothing else triggers a reaction: no warning timer and no "flash expected here".
3. **Reaction delay** (sight and call): lognormal, median 0.553 s, σ 1.49, fitted by maximum likelihood with the pop as censoring. A flash that pops before the delay is over gets no reaction. The turn starts at the later of the end of the delay and the measured lead before the pop (p50 0.52 s, p10-p90 0.28-1.03 s, from pros who perceived the flash at least 1.2 s before it popped): players who perceive it early keep their angle until shortly before the pop.
4. **Decision:** he turns only if the blind time his view would give (the flash formula above) exceeds his tolerance, a logistic draw (a 3.22 s, s 0.62 s, fitted jointly with the delay). A pop without line of sight gives 0 s and never makes anyone turn. From the reaction until the pop he does not turn into the flash: if the brain's look target would give a blind above his tolerance, he turns away instead. A player who is fighting (has a target) keeps fighting.
5. **The thrower** has no delay. He turns the thrower lead before the pop (p50 0.73 s) if the blind exceeds his own tolerance (logistic a 1.32 s, s 2.21 s, fitted on 846 throwers with LOS to their own pop; pros turn away 73.5% of the time).
6. **The turn:** the view goes to `theta` off the pop point on the nearer side (`theta` drawn from the measured end angle, p50 126°, p10-p90 90-168°) with the fast tracking spring, and stays there until the pop plus the measured turn-back delay (p50 0.16 s, p90 0.64 s; 95% of pros turn back within 2 s). Then he returns to the view he had, unless the brain has a new look target.
7. **Molotov / HE:** an enemy who sees the projectile reacts after a lognormal delay (median 1.43 s, σ 1.38, n 998) and steps straight away from the landing point if he is within reach (fire radius + 40 u, HE 250 u). He stops when out of reach, at the landing + 0.3 s, or on a target. There is no step-back for flashes any more.

Fit quality (observed share of pros who turned away against the fitted mechanism; players not in a fight, pop point in LOS and in view when perceived):

| Visible time before the pop (s), sight | 0-0.25 | 0.25-0.5 | 0.5-0.75 | 0.75-1 | 1-1.25 | 1.25-1.7 |
|---|---|---|---|---|---|---|
| n | 534 | 477 | 301 | 164 | 80 | 59 |
| Observed | 0.03 | 0.13 | 0.22 | 0.36 | 0.50 | 0.59 |
| Fitted | 0.03 | 0.19 | 0.29 | 0.36 | 0.43 | 0.47 |

By channel: sight 0.174 observed / 0.196 fitted (n 1,615), call 0.552 / 0.504 (n 785). The thrower fit by predicted blind (bins 2.5-3.25 / 3.25-3.75 / 3.75-4.25 / 4.25-6 s): observed 0.68 / 0.69 / 0.80 / 0.82, fitted 0.67 / 0.73 / 0.76 / 0.82. The molotov / HE step: observed 0.01 / 0.08 / 0.19 / 0.31 / 0.47 / 0.48 against fitted 0.01 / 0.09 / 0.22 / 0.32 / 0.43 / 0.52 for 0-0.25 / 0.25-0.5 / 0.5-0.75 / 0.75-1 / 1-1.5 / 1.5-2.5 s visible. The fitted curve is too flat for flashes seen 1.25 s or more (0.47 against 0.59, n 59).

`body.js` `DEFAULT_REACTIONS` holds the same numbers for a context without `behaviour.json` (the Sandbox); `tests/sim_engine.mjs` checks that they are equal. `behaviour.json`, `combat.json`, `heatmaps.json` and `utility.json` were rebuilt together on the 803 valid rounds of the fixed loader (they had 768 before PR #16; docs/STATS.md lists every file).

### Perception and knowledge (no wallhack)

- **Seen:** `brain.computeSeenPairs(world, los, smokes)`, the rule the brain was trained with:
  - a pinhole frustum with a 106° horizontal FOV;
  - three body points;
  - static LOS through `los.js`;
  - a smoke touching any segment blocks the view.

  It is recomputed every 2 ticks.
- **Appearance:** an enemy enters a player's seen set after at least 0.5 s unseen. This is the same definition as the pro reaction statistic.
- **Sounds:** each heard sound reveals the source's position to the team (docs/BRAIN.md rules).
  - Footsteps follow the brain rule: grounded and faster than 0.52 × max speed, heard within 1100 u.
  - Shots are heard within 3000 u, or 1000 u for the M4A1-S and USP-S.
  - Plant and defuse sounds are a sim extension. They are given as `kind: 'plant' | 'defuse'` and therefore use the step radius of 1100 u. The defuse sound repeats once per second. Grenade throws are a sound of `kind: 'throw'` (step radius) as well.
- **Grenades** (the team's view, `grenades.js`):
  - a team knows a fire it threw, a fire one of its players hears (within 1100 u) or sees (LOS from an eye to 24 u above the origin, within 3000 u), and a fire it burns in; `knownFires(team)` is the only way brains and bodies reach fires;
  - detonations are information: a team perceives an enemy flash or HE within 3000 u (the gun-shot radius) or a smoke or molotov within 1100 u, or any of them in LOS within 3000 u (`heardNades(team, since)`); CT rotations use them;
  - incoming grenades are perceived as described in the Avoidance row above.
- **TeamMemory:** one per team, updated every tick with `memory.update(world, seenPairs, sounds, hurts)` (`hurts` = the `hurt` events since the last update). It has two layers (docs/BRAIN.md "TeamMemory"):
  - **direct**, per player: what he sees or hears himself, known to him at once;
  - **called**: what any teammate perceived reaches the team **0.8125 s** later (the measured callout delay, see "Callouts" below), also when the observer died in the meantime.
  - A player decides with `memory.view(pid)` (the newer of the two per enemy). The team layer (rotations, retakes, grenades, the enemy belief, the learned brain's enemy tokens) reads the called layer.
- **Extra team knowledge:**
  - damage the team dealt to each enemy (hit feedback: enemy HP estimate = 100 − damage dealt): the shooter knows it at once, his team after the call delay (`world.knownEnemyHp(team, pid, viewer)`, `memory.knownHp`);
  - the weapon of an enemy once seen;
  - the scoreboard (alive counts);
  - the bomb: Ts always know it; CTs only once it is planted (`world.bombView(team)`).
- **Who may use what:**
  - The body only targets and shoots enemies its player sees right now; a hit from an unseen attacker turns him toward the attacker only if he himself knows where the shot came from (his view). A shot also needs LOS from the eye to the aim point or the head, and no smoke.
  - The rule brain reads enemies only through the team memory. It reads an enemy's motion state only while that enemy is seen.
  - The learned brain reads only its features (own team and memory); the model gets the world through the team's view of the bomb (`world.bombView`).
  - Brains and bodies reach fires only through `knownFires(team)`; the world's lists of fires and of grenades in flight are not read by brains.
  - `tests/sim_engine.mjs` checks this at the source (`tests/lib/nowallhack.mjs`): during every brain turn (tick, onKill, the constructor and its world listeners) and every body turn (update and its callbacks), the players themselves carry accessors, so any path to an enemy is checked (`world.players`, `byPid`, `bodies[].p`, references kept from earlier ticks, onKill arguments); a brain may read an enemy's position, motion, view, HP, armor, weapon, ammo, grenades, stance, blindness or bomb / kit only while its team sees him, a body only while its own player sees him. Also checked: enemy bodies and gun states (any field), the other team's memory and seen weapons, other players' sight and hearing, raw sound, event and effect lists (an event about an enemy is readable only if an own player shot him), the world's fire, in-flight and detonation lists outside the grenade API, the bomb before a CT may know it, the scenario's enemy set-up, and the recorders' hooks and the event listeners. Over 6 rule rounds and one learned-against-learned round: 501,404 brain / body turns, 4,409 enemy-state reads by brains and 250,428 by bodies, all while seen; 11,792 body target checks (targets and shots at seen enemies known to the player); 54 fire discoveries, 115 perceived detonations and 95,958 known-fire reads, all legitimate; 0 violations. A self-test injects six wallhacks (a body aiming at the nearest enemy through walls; a rule brain reading enemies through `world.bodies`, enemy positions from the event log, the carried bomb, the other team's memory; a learned brain reading enemies through `byPid`) and each is reported. It found three leaks, fixed: after losing sight a body turned to the target's true position at that tick (now where he last saw him); the learned model got the raw bomb (masked by its features; now the team's view); and the rule brain's recent events (`decide.js` `RecentEvents`, a world listener) stored the place of every death, also of an enemy no own player had shot (a T killed in the C4 blast in seed 6, found after the merge with the post-plant pass), though only teammates' deaths were ever used (the place is now read only for those; the rounds are unchanged). The callouts test adds: over 2 full rounds, 5,069 sightings were in the seer's own view at once and all 100,944 entries of the teams' called layers were at least the measured 0.8125 s old.

### Callouts (`cs2bot/stats/build_comms.py` → `web/data/stats/comms.json`)

How fast does what one player perceives reach his teammates? Measured on the 40 annotated matches with the brain's perception rules (seen: frustum + line of sight + smokes; heard: per listener), fitted on the 30 train matches, checked on the 10 val + test matches.

- **Event:** player A sees an enemy E whom nobody on his team saw or heard in the previous 5 s.
- **Response:** a teammate B who does not perceive E himself and whose view is at least 60° away from the bearing to E's position turns his view to within 30° of that bearing (64 Hz, up to 4 s). B is censored when he starts to perceive E himself, dies, or the round ends. The **onset** is the last tick before the response at which B was still within 10° of his starting angle (it removes his own turning time).
- **Control:** the same response toward an enemy B's team does not know about at all (no perception from 5 s before to 4 s after), every 2 s, matched on the starting angle (4 bands). Players also turn toward real enemies without being told (pre-aiming likely spots), so only the **excess** over the control is the call: F(τ) = 1 − S_event(τ) / S_control(τ) (Kaplan-Meier survival per band, weighted by the event bands).

| Case (train) | n | Excess response by 4 s | Onset delay p10 / p25 / p50 / p75 / p90 (s) |
|---|---|---|---|
| New sighting | 2,322 | 26.4% | 0.19 / 0.44 / **0.91** / 1.81 / 2.53 |
| by a T / by a CT | 1,254 / 1,068 | 26.2 / 27.6% | p50 0.94 / 0.91 |
| observer still alive 1 s later / every observer died within 1 s | 1,971 / 351 | 27.0 / 23.1% | p50 0.88 / 1.28 |
| enemy < 1,500 u / >= 1,500 u from the teammate | 519 / 1,803 | 21.0 / 27.7% | p50 1.63 / 0.88 |
| after a teammate's death, toward his killer ("he's at X") | 442 | 25.7% | p50 0.75 |
| enemy only heard by A | 11,717 | 8.6% | p50 1.34 |
| val + test, new sighting | 699 | 21.8% | p50 1.00 |

- The knowledge model's delay is the train median onset minus the brain's mean wait for its next 8 Hz decision (1/16 s), on the 1/16 s knowledge grid: **0.8125 s**. It applies to every observation, including those of a player who died in the meantime (dead players' last information still spreads, at about the same rate) and to the damage a player dealt (known to him at once).
- Damage calls: teammates act on an enemy's known damage (push share 8.2 / 10.9 / 13.2% at 500-900 u for an undamaged / 1-49 / 50+ damaged enemy, train; val + test 10.1 / 12.9 / 11.9%; docs/BRAIN.md). Their timing could not be separated from the fight, so damage uses the same delay.
- Pro trades (a death whose killer is killed by a teammate of the victim within 5 s): T 24.2%, CT 20.4% of deaths (train; val + test 23.9 / 20.7%).

### Movement (`movement.js`, `nav.js`)

| Rule | Value | Source |
|---|---|---|
| Friction | `speed -= max(speed, sv_stopspeed) × sv_friction × dt` | Source `CGameMovement::Friction`; sv_friction 5.2, sv_stopspeed 80 (`constants.json`) |
| Acceleration | `v += wishdir × min(wishspeed − v·wishdir, sv_accelerate × dt × wishspeed)` | Source `Accelerate`; sv_accelerate 5.5 |
| Wish speed | Weapon `max_speed` (`max_speed_alt` when scoped) × 1.0 run / 0.52 walk / 0.34 crouch | `weapons.json`; ratios from `combat.json` `speeds.ratio_of_weapon_max_speed` |
| Counter-strafe | The wish direction is set opposite to the velocity until the speed is below the shot threshold. Out of a fight, a stop is braked this way in the measured share of stops and else by releasing the keys (`gait.js`, see "Movement: how pros drive the physics") | `movement.json` `stops` |
| Knife running | The knife is out while running at least 500 u along a path with no enemy known within 1600 u (last 6 s), no target and no hit. Knife speed is 250 u/s; the gun comes back on any sign of danger and needs 0.5 s before its first shot. | Pros run with the knife: 228k of 337k run samples are the knife (`combat.json` `speeds.by_category`). The 0.5 s deploy is a proxy (no game-file source). |
| Walkable space | The player's centre stays on the nav mesh: | `nav.json` (CS2 nav areas are inset from walls by the player hull) |
| | – positions are projected onto the current or a neighbouring area, so players slide along walls; | |
| | – z is the area floor, interpolated from the corners (fan triangles); | |
| | – a rise of up to 36 u is walked; up to 66 u only along a planned path (a jump); | |
| | – gaps between connected areas without a shared edge are crossed as planned hops (≤ 200 u); | |
| | – there are no unplanned level changes while following a path. | |

Paths:

- **A\*** runs over the 2,242 areas with entry-point tracking: the cost is the distance between successive portal crossing points. A jump costs +800 u and a drop of more than 64 u costs +40 u.
- **The funnel algorithm** then string-pulls the path through the shared-edge portals, with an 8 u margin.
- **Goals and spots** use only areas that are two-way walkable from the spawns. That is 2,094 areas, 98.4% of the mesh area; box tops and drop-only ledges are excluded.
- Path finding takes about 0.25 ms on average.

Measured in the tests:

| Measure | Result |
|---|---|
| 0 → 215 u/s (AK) | 36 ticks = 563 ms, equal to the closed form |
| 215 → 0 u/s with keys released | 24 ticks = 375 ms |
| Below 34% of max speed by counter-strafing | 5 ticks = 78 ms (13 ticks by releasing) |
| 10,000 random movement steps | All stay inside their area, and no step crosses geometry (LOS at knee height) |
| Stuck episodes (pressing a direction at < 20 u/s for > 3 s) | 0 in 100 full rounds |
| Starts from standstill against pros pressing a key (`movement.json` `accel`, 16 Hz medians) | within 0.05 of max speed every 1/16 s: walk 0.10-0.49 against 0.13-0.47, crouch 0.04-0.13 against 0.05-0.11, the first 0.19 s of running 0.27 / 0.49 / 0.65 against 0.32 / 0.51 / 0.64 (`tests/sim_movement.mjs`) |

### Combat (`combat.js`, `world.fire`)

A shot is a bullet: it leaves the eye along the crosshair, plus the aim punch of the recoil, plus the CS spread draw, and the first hitbox or wall on that ray decides what happens (`ballistics.js`, below). There is no hit-probability table and no drawn hitgroup in the shot path any more: `combat.json` `hit_prob` and the headshot shares are validation targets (Results).

| Rule | Value | Source |
|---|---|---|
| Fire rate, magazine, reserve | `cycle_time`, `clip`, `reserve` | `weapons.json` |
| Reload time | Community CS2 values per weapon (AK 2.43 s, M4 3.07 s, AWP 3.67 s, USP-S 2.17 s, ...); category fallback | No game-file source (`weapons.json` and `constants.json` have none). Unverified proxy. |
| The bullet | Eye (64.06 above the feet, 46.04 crouched) along the view + bullet punch + spread, traced against the 19 hitbox capsules of every other living player and the map mesh (BVH); the first hit wins | `ballistics.js` `traceShot` |
| Smokes | Do not stop bullets (as in CS2); they stop vision, so a bot shoots into a smoke only at a target it still sees | CS2 |
| Penetration | Out of scope: a wall or box stops every bullet (pros' wallbang hurts are excluded from the validation) | Gap |
| Hitgroup | The group of the capsule hit: head, neck, chest, stomach, arm, leg | Hitboxes below |
| Damage | `damage × range_mod^(d/500) × mult`; mult is head = `hs_mult` (4.0; M4A1-S 3.475), stomach 1.25, chest, neck and arms 1.0, legs 0.75; d = the bullet's travel distance | `weapons.json`; CS2 multipliers. The neck multiplier is checked on pro hurts (an M4A4 neck hit at 520 u did 22 health + 4 armor, as a chest hit). |
| Armor | If armored (head only with a helmet, never legs): health = dmg × armor_ratio / 2, armor −= (dmg − health) × 0.5; if that exceeds the armor, health = dmg − armor / 0.5 | `CCSPlayer::OnTakeDamage` |
| Friendly fire | A bullet that hits a teammate does 0.33 of the damage; bodies hold the trigger while a teammate is on the line of fire in front of the target (CS2 shows a friendly-fire warning on the crosshair) | `ff_damage_reduction_bullets` 0.33 (gamemode_competitive.cfg) |

Test cases:

- An AK headshot through a helmet kills from full HP at 100, 1,000 and 2,500 u.
- An M4A1-S headshot through a helmet does 92: a real CS asymmetry.
- An AWP chest shot kills an armored player at 200 to 3,000 u.
- A USP-S chest shot at 500 u on 100 armor: 16 health and 7 armor.
- Legs ignore armor (AK: 27).
- Stomach × 1.25 (AK: 45); neck = chest.

### Ballistics (`ballistics.js`)

The canonical shot model: the simulator's bullets and the replay of recorded pro shots (`tools/aim_ballistics.mjs`) both go through it. API in docs/CONTRACTS.md ("Simulator").

**Hitboxes.** 19 capsules per player (head, neck, 4 spine segments, pelvis, upper / lower arms, hands, upper / lower legs, ankles), placed from the player's position, yaw and duck amount (standing and crouched poses, interpolated).

| Item | Value | Source |
|---|---|---|
| Surface area of each capsule | head 361.39, neck 185.04, spine_0..3 686.12 / 727.64 / 802.49 / 691.15, pelvis 693.66, upper leg 791.94, lower leg 626.05, ankle 232.77, upper arm 369.07, lower arm 301.71, hand 117.78 / 119.81 u² | CS2 values datamined by Ansimist (2023, "CS2 vs CS:GO hitbox surface area" spreadsheet) |
| Radii, centres, axes (rifle-holding pose) | Head r 5.3 (fitted) at 66 above the feet (fitted; = the reference point of the aim measurement), chest r 5.8-6.3, legs r 4.3-5.0, arms r 2.0-3.3; each capsule's length is solved from its cited area, L = (A − 4πr²) / (2πr) | **Proxies** (no public CS2 dump): proportions of the 72-unit player. The standing top of the head is at 72.8, the crouched one at 54.8 (CS2 hulls 72 / 54). |
| Fitted placements | Head capsule centre at 66 with radius 5.3 (4.2 before the trigger pass), upper chest (spine_3) at 57 (59; anatomical guess 53), spine_2 at 46 (52), the arms 9 u further back and 4 u lower than the rifle-pose guess, spine_1 counted as stomach (CS:GO's hitgroup of that bone is not documented) | **Fitted on the train matches**: a third of their recorded pro shots with an enemy within 10° of the view, the killing shots included (16,440 shots; `aim_ballistics.mjs --fit`, greedy search over the head, neck, chest heights, the head radius, the arms' offset and the spine_1 group, each capsule keeping its cited area). Held-out check on the 13,992 val + test shots: hitgroup log-likelihood −0.6247 per shot, against −0.6284 for the placements of the first refit of this pass (made on all 40 matches: head 67.5 r 4.8, spine_2 48, arms 6 u back, spine_1 chest). The top placements are close on train (−0.6252 to −0.6272 for the ten best), so the pose is weakly identified by the hits |
| Eye height | 64.06 standing, 46.04 crouched | CS:GO `VEC_VIEW` / `VEC_DUCK_VIEW` (CS2 keeps the 72 / 54 hulls); proxy for CS2. The sim world moves the eye with the duck state. |

**Inaccuracy and spread** (CS `GetInaccuracy` / `FX_FireBullets` rules, every value from `weapons.vdata`):

| Item | Rule | Source |
|---|---|---|
| Base inaccuracy | `inaccuracy_stand` or `inaccuracy_crouch` (the `_alt` value scoped / silencer on) | `weapons.json` (weapons.vdata `m_flInaccuracyStand/Crouch`, two-mode) |
| Fire penalty | + `inaccuracy_fire` per bullet, decaying to the base with `recovery_time_stand/crouch` (×10 per recovery time), the recovery time ramping to the `_final` value between the recovery transition bullets | weapons.vdata `m_flInaccuracyFire`, `m_flRecoveryTime*`, `m_nRecoveryTransition*Bullet` |
| Movement | + `inaccuracy_move` × k, k = 0 below 34% of the max speed, 1 at 95%, raised to the power 0.25 when not walking | CS:GO `GetInaccuracy`; the exponent is a **proxy** (checked on moving pro shots: power 1 scores worse) |
| Air | + `inaccuracy_jump` when not on the ground | weapons.vdata (the sim does not jump) |
| Draw | Radius uniform in [0, inaccuracy] at a uniform angle, plus a second draw uniform in [0, `spread`] | CS `FX_FireBullets` |
| Snipers | Scoped = the `_alt` values (AWP 0.002 instead of 0.081 rad standing) | weapons.vdata `m_nZoomLevels` and two-mode fields |

**Recoil.** Each bullet adds an aim-punch impulse from the weapon's recoil table: angle `recoil_angle` ± `recoil_angle_variance`, magnitude `recoil_magnitude` ± `recoil_magnitude_variance`, generated with the weapon's `recoil_seed` by Valve's uniform random stream (the CS:GO generator; full-auto weapons blend each draw with the previous one, 0.55). The punch decays (CS:GO `DecayAimPunchAngle`: exponential 8 / s, linear 18 °/s, velocity decay 4.5 / s); the first 4 bullets are suppressed to 0.75-1; the bullet leaves at eye + punch × 2 (`weapon_recoil_scale`). These CS:GO constants are not in CS2's convars, so they are **proxies**. The CS2 spray patterns themselves are not public, so the table is a reconstruction. The recoil index relaxes with the accuracy penalty once the weapon is ready (proxy rule).

The kick is scaled per axis by factors **fitted** on 15,248 recorded pro rifle spray shots (bullets 2+ of a pull, hit + hitgroup log-likelihood over a 6 × 3 grid, `aim_ballistics.mjs --recoil-check`): vertical × 0.9, sideways × 0.5. Re-checked after the loader fix on 15,628 spray shots with a 5 × 3 grid around that point (vertical × 0.8-1.2, sideways × 0-2 relative to it): the chosen point is still the best by both log-likelihoods. Re-checked on the 13,086 train spray shots with the train-fitted hitboxes: the chosen point is the best by the hitgroup log-likelihood (−0.613); the hit log-likelihood prefers vertical × 0.9 of it (−0.3949 against −0.3976), so the scales stay. On those shots the replay predicts 13.1% hits against 14.5% recorded (head share of hits 10.6 against 9.0%); with about the unscaled table (relative × 1.1 / × 2) 11.6% (head share 12.8%). The sideways pattern of the CS:GO generator is not where the CS2 bullets went (the pros' horizontal eye movement is uncorrelated with it, r² = 0).

**Recoil compensation** (`aim_ballistics.mjs`, `ballistics.recoil_compensation`). The pros' eye moves down against the kick: regressed by least squares on the reconstructed bullet punch over rifle bullets 2+ the slope is 0.92 (intercept 0.81°, r² 0.65, 33,156 shots). The reconstructed kick differs from the real one (the CS2 patterns are not public), and that error attenuates a least-squares slope toward 0. The bullet of the pull moves the real kick but not the reconstruction's error, so it serves as an instrument: with it the slope is 0.972 on the means (train; val + test 1.004) and **0.996 on the medians per bullet** (train, weighted least squares over 22 bullets; val + test 1.072). The bots pull down by 0.996 of the kick (0.92 before this pass): with 0.92 their bullets climbed 8% of the kick (0.6° after 10 bullets) toward the top of the head, where a miss goes over it; the pros' bullets stay 0.4-1.0° below the head centre through the spray (`by_shot` medians). Sideways: the measured slope, 0.03 (r² 0), i.e. about none; the bots use it as measured.

### Ballistics validation: recorded pro shots replayed

`tools/aim_ballistics.mjs` takes every gun shot of the 40 annotated matches (803 rounds) with an enemy within 25° or a hurt (76,866 shots), places every player near the line of fire with his recorded position, yaw and duck amount, rebuilds the shooter's weapon state (accuracy penalty, recoil index, punch) from his shot history, casts 48 bullets from the recorded eye along the recorded view with the spread model, and compares the predicted hit / hitgroup with the recorded `player_hurt` of that shot. Replay settings (they describe how the 64 Hz record relates to the real shot, they are not part of the bots' model; chosen by `--fit` on the log-likelihood of a third of the train matches' shots, 16,440; the same settings win on train as on all 40 matches): the view of the shot tick with a sub-tick moment between the previous and the shot tick, victims 4 ticks back (lag compensation), an extra 8 u positional noise for what the record cannot show (the extra angular noise is 0 since the refit; 0.3° before). Population: an alive enemy within 10° of the view (head or chest reference), no wallbang hurt: 63,310 shots.

**The killing shots were missing.** The victim of a killing shot is dead in the state of the tick on which the shot is fired, so the export dropped him from the players near the line of fire and the appearance windows ended one tick before the kill. 4,174 of the 12,172 pro gun hurts (34%; 53% of them headshots, damage p50 105) were missing from the replay; they, and not sub-tick flick shots, were the "hurts with no enemy within 10° of the recorded view" of the previous pass (3,256 then; 209 now, of which the replay explains 55). The aim cache v2 (`$CS2_PROCESSED/stats/aim_v2`) keeps the players alive on the tick before the shot, runs the appearance windows to the death tick inclusive (the target counts as seen as on the tick before) and marks each hurt that killed. Every `aim.json` number below is from the corrected data. `combat.json` selected its shots by the enemies alive and visible on the shot tick and missed the killing shots too until the aim accuracy pass, which reads the tick before the shot (Results, "Aim accuracy pass").

| Population | Shots | Predicted hit rate | Recorded | Head share of hits, predicted / recorded |
|---|---|---|---|---|
| All | 63,310 | 16.1% | 18.8% | 16.4 / 23.6% |
| Killing shots (a hurt whose victim died on that tick) | 4,076 | 37.4% | 100% (by selection) | 16.9 / 53.8% |
| The other shots | 59,234 | 14.7% | 13.2% | 16.3 / 7.8% |
| Annotated-visible target in the cone (the `combat.json` population) | 27,725 | 25.0% | 22.6% | 16.8 / 9.3% |
| Train matches (the fits) | 49,318 | 15.7% | 18.6% | 16.4 / 23.5% |
| Val + test matches only (held out) | 13,992 | 17.6% | 19.2% | 16.4 / 23.9% |
| Rifles / pistols / SMGs / snipers | 45,096 / 12,108 / 3,912 / 2,180 | 14.9 / 18.6 / 19.8 / 21.7% | 17.4 / 16.6 / 27.1 / 43.5% | rifles 16.1 / 22.0%, pistols 18.8 / 34.2% |

(A killing shot is selected by its outcome, so its own head share says nothing about the model; the fair comparison is over all shots: the pros' head hits are 4.4% of the shots, the replay's 2.6%; their body hits 14.4% and 13.5%.)

By distance (standing shooter; predicted / recorded hit rate per shot):

| Distance (u) | 0-500 | 500-1000 | 1000-1500 | 1500-2000 | 2000-3000 |
|---|---|---|---|---|---|
| Rifle, standing | 27.0 / 32.5% | 19.4 / 23.3% | 14.6 / 16.2% | 7.3 / 7.7% | 3.0 / 4.1% |
| Rifle, moving | 16.0 / 17.3% | 7.7 / 8.4% | 4.2 / 5.2% | 1.8 / 2.9% | 1.2 / 1.9% |
| Pistol, standing | 29.6 / 28.8% | 23.0 / 19.7% | 17.1 / 14.3% | 13.6 / 9.4% | 5.7 / 3.6% |

By bullet of a pull (all weapons; predicted / recorded): 1st 14.0 / 15.7%, 2nd 17.5 / 20.1%, 3rd-4th 17.1 / 20.2%, 5th-7th 14.4 / 17.1%, 8th-12th 10.3 / 12.2%, 13th+ 5.8 / 10.0%. Hitgroups of the hits, predicted / recorded: chest 49.8 / 47.5%, head 16.4 / 23.6%, arm 14.4 / 11.2%, leg 8.2 / 4.2%, stomach 11.3 / 13.0%, neck 0 / 0.7%. Reliability (shots grouped by predicted P(hit)): 0-2% → 3.2% recorded, 10-25% → 21.5%, 25-50% → 39.5%, 50-75% → 54.6%, 75-90% → 60.8%. Crouched targets: head share 26.0 / 25.6%; standing targets 14.4 / 23.1%.

What this says:

- With the killing shots back, the replay under-predicts hits by 2.6 points (16.1 against 18.8%), almost all of it on the head: head hits are 2.6% of the replayed shots against 4.4% recorded, body hits 13.5% against 14.4%. The refitted hitboxes (a rounder head, the arms further back) took the predicted head share from 11.8% to 16.4%; the rest of the gap is in the proxy pose (standing targets: 14.4 against 23.1% heads; crouched targets are right, 26.0 against 25.6%), and in what the 64 Hz record cannot show. The train fit moved the stomach share of the hits toward the pros' (11.3 against 13.0%; 7.2% with the first refit) and the arms (14.4 against 11.2%; 16.2%).
- Rifles are within 1-6 points per distance bin and per bullet of a spray; pistols are too easy beyond 500 u, SMGs and snipers too hard (snipers 21.7 against 43.5%: scope state and sub-tick timing at the shot; the simulated rounds have no AWPs).
- **Flick shots are rare.** Only 0.66% of the gun shots (509) are fired while the view turns ≥ 4° between two ticks (≥ 256 °/s), and they make 0.41% of the hurts (50, 22% heads). Their sub-tick moment (`ballistics.flick_shots`) is chosen on the 411 train flick shots by the replay likelihood: a moment uniform in the tick (−0.1839) beats the recorded tick view (−0.2640) and the moment of closest approach to the enemy (−0.2380); closest approach plus a Gaussian timing jitter is best, but the jitter is not identified beyond "at least 8 ms": 2 / 4 / 8 / 16 / 32 ms give −0.1950 / −0.1936 / **−0.1794** / −0.1796 / −0.1794 (the first selection, on all 40 matches with a 2-16 ms grid, picked 16 ms at the grid's edge, where the moment is close to uniform). The 98 val + test flick shots (5 hurts) cannot separate the variants (uniform −0.1447, 4 ms −0.1410, 8 ms −0.1459, 32 ms −0.1445). The bots fire the first bullet of a pull at the closest approach plus the 8 ms jitter (`aim.js` `pullMoment`); pros do not time the click to the crossing better than about half a tick, and this concerns 0.4% of their hurts.

### Aim (`aim.js`): the crosshair mechanism measured from pro view angles

`cs2bot/stats/build_aim.py` measures, for every appearance in the 40 annotated matches (an enemy becomes visible in `visibility.parquet` after ≥ 0.5 s unseen, the rule of `combat.json`; 21,425 appearances in 803 rounds), the angular error between the pro's crosshair and the enemy's head (66 above the feet, 18 lower crouched) and chest (48) over 1.5 s at 64 Hz. Submovements are detected on the speed of the view toward the target (> 60 °/s for 2 ticks starts one; its onset is traced back to 20 °/s; it ends below 20% of its peak). The bots' crosshair runs the controller below; each step plays the measured distribution, nothing in it is a hit or outcome probability.

| Step | Bot | Measured (aim.json) |
|---|---|---|
| 1. Onset delay | A flick-needed appearance (yaw error ≥ 5°) draws its onset delay from one of 600 pro flick engagements with a shot (the post-flick delay of that sample is no longer used: the trigger decides, step 7) | Onset p10 / p50 / p90 78 / 219 / 453 ms; shot after the flick's end −31 / 31 / 469 ms; first shot 250 / 422 / 953 ms after the appearance (2,068 engagements; Spearman of onset and post-flick delay −0.08) |
| 1b. Already turning | A crosshair that is already turning toward the enemy faster than 60 °/s at the appearance keeps going: no onset delay | 16.8% of the pros' 6,791 flick-needed appearances (`flick.appearance_cases`); 53.6% start a detected flick after the appearance, 26.7% show no submovement (the error closes slowly or the target walks into the crosshair; first shot p50 328 ms against 391 ms after a detected flick) |
| 2. Primary flick | Minimum-jerk movement; duration D = 0.083 + 0.011 log2(1 + A) s × lognormal(0.363); the endpoint is one of the 200 measured train flicks nearest in amplitude (gain along the movement and perpendicular error, relative to the aim point: `flick.endpoint_samples`). That endpoint has the pro's tracking noise of the moment in it and the controller adds its own, so the sample's error is shrunk by the noise in quadrature (its expected share, 2 sd² of the squared error; a sample within that is put on the aim point and the noise makes its scatter). (Until the aim accuracy pass: a normal with the mean gain and the robust sd per amplitude, which put too few endpoints close to the target: the gain is heavy-tailed, p50 0.885, mean 0.79.) | 5,401 flicks: amplitude p50 22°; gain 0.87 / 0.81 / 0.76 / 0.69 / 0.51 (sd 0.19-0.55) and perpendicular sd 1.34 / 1.94 / 2.44 / 3.38 / 3.70° at A = 8 / 14 / 29 / 52 / 113°; D from peak speed (1.875 A / v_peak). Endpoint samples: 3,706 train flicks of 5-80° (3,000 kept), the end error over the amplitude p50 0.21 / 0.24 / 0.21 / 0.26 at 5-10 / 10-20 / 20-40 / 40-80°, val + test 0.20 / 0.23 / 0.26 / 0.23 (1,117 flicks); the controller's end error at 15° (900 u), its noise included, p25 / p50 / p75 0.12 / 0.25 / 0.45 of the amplitude against the val + test pros' 0.10 / 0.23 / 0.46 at 10-20° (`tests/sim_aim.mjs`) |
| 2b. Already aimed | Offset ≤ 5° from the aim point: one small adjustment with the measured gain; its scatter is measured in units at the target (about constant over distance) and converted at the target's distance | 7,752 appearances: gain 0.81-0.89, along-scatter 16-24 u, across 11-12 u at the first shot (A = 0.6 to 4.2°) |
| 3. Corrections | After the measured gap, a corrective submovement if the error left exceeds the player's threshold, drawn from the measured share of flicks corrected by the error left among the flicks followed by a shot (the body always means to shoot its target); gain N(0.68, 0.40). A threshold that is not reached starts a new 1 s window with a new draw (the measurement covers 1 s) | Share corrected within 1 s among flicks followed by a shot (train matches, the curve the bots draw from): 10% at < 1° error left, 33% at 3-5°, 52% at 5-8°, 69% at 12-20°, 78% at 20-40° (all flicks, all matches: 11 / 28 / 46 / 62 / 64%); gap p50 188 ms |
| 4. Tracking | A smooth second-order noise per axis, x'' = −2ζω x' − ω² x + white noise, ζ 1.23 and ω by distance (13.9 / 11.3 / 9.5 / 8.8 / 9.1 / 8.4 rad/s at 240 / 475 / 800 / 1,200 / 1,780 / 2,420 u), at the measured within-run sd per axis (vertical / horizontal 0.90); a lag of 0.025 s × the target's angular speed. It replaces the Ornstein-Uhlenbeck noise, whose white per-tick increments (speed autocorrelation −0.05) caused 97% of the bots' engaged yaw reversals | 7,505 train tracking runs (≥ 12 ticks, chest error < 4°, no submovement), checked on 2,249 val + test runs: the pros' error speed is correlated over 2-3 ticks (lag-1 / lag-2 0.77 / 0.41; the fit 0.74 / 0.42, the OU −0.05 / −0.04), speed / position sd 14.3 (fit 14.4, OU 30.0), position autocorrelation lags 1-10 within 0.03; horizontal-error reversals in the check runs 1.13 /s (the OU at the same level 13.3); by band (0-300 / 300-600 / 600-1000 / 1000-1500 u) 3.79 / 2.50 / 1.30 / 0.58 /s, the fitted process at the pros' run lengths and the level that reproduces their within-run sd 4.31 / 3.25 / 1.20 / 0.33, at the simulator's level 1.46 / 0.58 / 0.05 / 0.01 (Known gaps). Within-run sd 1.10 / 1.10 / 0.95 / 0.78 / 0.61 / 0.64° (`aim_engaged.fit_tracking_noise`) |
| 5. Aim point | The measured crosshair height at the first shot (train matches): head centre − 7.2 u (standing target), + 1.5 u (crouched); the head or the chest centre instead when that point is behind cover and they are not (map mesh, checked when the target is picked and every 8 ticks; a change re-aims with a corrective submovement) | 4,079 / 477 train first shots with the crosshair horizontally on the body (offset p25 / p50 / p75 −14.2 / −7.2 / −2.3 u standing, −5.0 / +1.5 / +7.7 u crouched); all 40 matches: aim height p25 / p50 / p75 51.8 / 58.7 / 63.6 u on standing targets |
| 6. Recoil | The eye is pulled down by 0.996 × the bullet punch (vertical); sideways by the measured slope, 0.03 (r² 0), i.e. about none | Rifle bullets of the pulls at an enemy within 10°: the slope with the bullet of the pull as the instrument, on the medians per bullet (train 0.996, val + test 1.072; on the means 0.972 / 1.004); least squares 0.92 (r² 0.65), attenuated by the error of the reconstructed kick (Ballistics, "Recoil compensation"); horizontal slope 0.03 (r² 0) |
| 7. Trigger | The first pull: ready after a readiness time drawn per case (lognormal), then on each tick P(pull) = 1 − exp(−λ/64), log λ = b[weapon] + piecewise-linear terms in the sub-tick minimum crosshair error to the aim point between the previous and this tick (units at the target), the view speed and the distance; the bullet leaves at the moment of closest approach in the tick plus the measured 8 ms timing jitter (train flick shots; Ballistics validation). Later pulls: the re-pull hazard (same terms plus the time since the last shot). No hit chance: the trigger is a timing mechanism, where the bullet goes is the crosshair's | Fitted on the first shots of 11,939 train appearances (not pre-fired, a gun out; maximum likelihood with the readiness summed out and a fitted share of appearances in which the player means to shoot, 0.998): readiness median 0.109 s (aimed, σ 0.72) / 0.056 s (flick, σ 1.10) / 0.118 s (sniper); rifle λ at 800 u, 10 °/s: 13.4 / 9.7 / 7.2 / 2.9 / 1.1 / 0.85 per s at 0 / 8 / 16 / 32 / 64 / 128 u error; a still view lowers it ×0.44 (−0.81), the distance term is within ±0.27. Re-pulls: 16,677 train ticks after 2,000 pulls, time term −1.99 at 0.1 s, +0.71 at 0.2 s, +0.97 at 0.3 s |

**The trigger, checked on the pros themselves.** Applied to the recorded crosshair trajectories of the 2,424 val + test appearances with a first shot (4 draws each), the fitted trigger gives the pros' first-shot error and timing; a trigger at the measured time wherever the crosshair is (the previous bots) gives 1.8× the error:

| Val + test | Pro | Trigger model | Time only |
|---|---|---|---|
| Head error at the first shot p10 / p25 / p50 / p75 / p90 (°) | 0.38 / 0.74 / 1.36 / 2.87 / 6.93 | 0.43 / 0.77 / 1.44 / 2.97 / 7.06 | 0.59 / 1.15 / 2.49 / 5.98 / 15.55 |
| ... already aimed | 0.33 / 0.63 / 1.13 / 2.01 / 3.47 | 0.38 / 0.65 / 1.17 / 2.07 / 3.54 | 0.48 / 0.93 / 1.71 / 3.19 / 5.49 |
| ... flick needed | 0.63 / 1.22 / 2.62 / 7.56 / 18.54 | 0.68 / 1.33 / 2.93 / 7.59 / 17.57 | 1.28 / 2.67 / 6.54 / 14.47 / 30.65 |
| Head error p50 at 0-500 / 500-1000 / 1000-1500 / 1500-2000 / 2000-3000 u | 3.16 / 1.43 / 0.91 / 0.60 / 0.39 | 3.23 / 1.52 / 0.95 / 0.66 / 0.36 | |
| First shot after the appearance p10 / p25 / p50 / p75 / p90 (s) | 0.14 / 0.23 / 0.30 / 0.42 / 0.66 | 0.11 / 0.19 / 0.28 / 0.42 / 0.67 | |
| First shots with the view turning > 250 °/s | 2.0% | 1.5% | |

The model fires in 77% of these appearances within the window (the pros did in all of them: the rest is the late tail it does not reach). The first pull of a moving player waits for the stop (Body, counter-strafe), so the hazard has no own-speed term; on the recorded trajectories it fires below 34% of the max speed 54% of the time against the pros' 68%, the stop makes up the difference in the simulation.

### Body (`body.js`): human-like execution, parameters from `combat.json` and `aim.json`

**Reaction.** When an enemy appears, the yaw error to him (aim point z + 52) is computed.

- **Already aimed (< 5°):** he notices the enemy in his crosshair after the measured readiness time of the trigger (`aim.json` `trigger.readiness_lognormal.aimed`, median 0.109 s, fitted with the pull hazard on the pros' first shots); from then on the pre-aimed adjustment (Aim, step 2b) and the pull hazard run together. (Until the aim accuracy pass the adjustment started after min(0.55 × a draw of the `combat.json` reaction given aimed, 0.16 s), a calibration; `makeHumanModel` and `RT_MECH_S` are gone, and the `combat.json` reaction quantiles only validate.)
- **Flick needed:** the crosshair starts the flick after the measured onset delay (Aim, step 1), unless it is already turning toward the enemy (step 1b).
- **Nothing he has not noticed moves his crosshair.** From the appearance until he notices the enemy, the free crosshair keeps the view target it had before (`body.js` `lookHold`). The brain reads the team memory, which knows the enemy at once, and re-plans its crosshair placement in that tick; that look takes effect once he has noticed. Before this rule 28% of the bots' pre-aimed appearances turned away at more than 60°/s in the next tick, toward a new look target 40-170° from the enemy (25 rounds). View speed in the first 4 ticks of the pre-aimed appearances, p50 / p75 / p90: pros 7 / 18 / 35°/s (rifles, 40 matches); bots 17 / 111 / 481°/s before, 6 / 14 / 24°/s after (40 rounds). Flick-needed appearances: pros 14 / 57 / 312, bots 62 / 156 / 338 before, 17 / 43 / 165 after.
- **The trigger** is ready after the measured readiness time and then pulled by the measured hazard of the actual crosshair error (Aim, step 7): the reaction (appearance to first shot) emerges from perception, the flick and the crosshair reaching the target. There is no drawn reaction time for the shot any more.

**Aim.**

- **Engaged:** the crosshair is the aim point on the target (step 5) plus the controller's offset (`aim.js`, steps 1-4) minus the recoil compensation (step 6). The bullets then go where that crosshair, the aim punch and the spread put them.
- Without a target the crosshair moves with a critically damped spring (ω = 15 rad/s, up to 540°/s) toward the brain's look target; a 30° change is within 5° after about 0.22 s. Turning away from a flash, and for 0.3 s the turn back, use ω = 22 rad/s, up to 900°/s (pros: 90% of the turn in p50 0.20 s, peak p50 883°/s). Idle looking and grenade reactions belong to the behaviour model (Grenade reactions).
- For 1 s after losing a target, the player keeps aiming at its last seen position.
- After a hit by an unseen attacker, the player turns to the attacker's position as the team knows it (shot sound).

**Trigger** (`body.js` `_trigger`; every parameter in `aim.json` `trigger`, `repull`, `pulls`, fitted on the 30 train matches by `aim_engaged.py`).

- **Pull:** the first pull at a target by the trigger hazard of the crosshair error once the readiness time has passed (Aim, step 7); the next ones by the re-pull hazard, at least 1.5 cycle times after the last shot.
- **A moving player stops first:** above 34% of his max speed when he decides, he presses the counter-strafe and shoots after the measured stop-to-shot time (rifles p10 / p50 / p90 0 / 62 / 125 ms), or, as 35% of the pros' rifle pull starts after moving do (pistols 57%), shoots while still pushing the keys and keeps moving through the pull. The speed at the shot then comes from the counter-strafe physics; the P(skip | moving) calibration is gone.
- **Hold:** the bullets go at the cycle time while the trigger stays down; after each bullet it stays down with the measured continuation probability of that bullet's state: where it goes without the spread (view + bullet punch: error to the aim point in units at the target), its inaccuracy at the target, the distance and the bullet of the pull (logistic, 46,391 train bullets; val + test continuation by distance 0.85 / 0.84 / 0.76 / 0.68 / 0.66 pro against 0.87 / 0.83 / 0.76 / 0.70 / 0.65 model at 0-500 / ... / 2,000-3,000 u, by bullet 0.72 / 0.80 / 0.82 / 0.80 / 0.82 / 0.83 against 0.71 / 0.79 / 0.83 / 0.81 / 0.81 / 0.84). The tap / burst / spray mix emerges from it; the `combat.json` shares and the geometric spray length are gone. In the data the distance and the bullet of the pull carry most of it: where the bullet goes adds little (the reconstructed recoil table is a proxy).
- **Release after the target dies or goes out of sight:** the trigger stays down for the measured delay from the death / the loss of sight to the release of the fire button (rifles p10 / p50 / p90 0.19 / 0.36 / 0.47 s after a kill, 3.0 bullets on average; 0.03 / 0.21 / 0.50 s after a loss of sight; pistols 0.08 / 0.03 s, no extra bullet); the bullets go on at the cycle time. `SPRAY_HOLD` (2 bullets + 1 with P 0.5) is gone.
- **Sub-tick moment:** the first bullet of a pull leaves at the moment of closest approach within the tick plus the measured 8 ms jitter (chosen on the train flick shots; 8-32 ms score the same, Ballistics validation), the later ones at a uniform moment; `world.fire` uses that view, the record keeps the tick's view as the pros' does.
- A teammate on the line of fire in front of the target holds the trigger (`rayPlayers` against the teammates' hitboxes). Snipers take one shot per pull.

**Strafes between pulls.** After the first pull at a target and while no pull or stop is pending, a strafe (a left / right key press across the line of fire) starts at the measured rate per second of between-pull time (rifles 1.42 /s train, 1.38 val + test; pistols 0.96, SMGs 1.10) and lasts the measured key-hold time (rifles p10 / p50 / p90 0.05 / 0.13 / 0.49 s), the other way if the previous one ended less than 0.5 s ago (A-D-A-D). A pull, a decided shot (the stop before it) or a change of target ends it at once. Not while planting, defusing or on an urgent move. The hand-set 0.02-per-tick chance at more than 600 u is gone.

**Steering and peeks.**

- **Steering:** players follow the funnel path. A corner is reached within 22 u, with corner blending within 70 u and braking to stop on the goal. If a corner gets no closer for 1.5 s, the path is re-planned.
- **Peeks:** the peek spot is the nearest straight-line-walkable point (16 directions × 6 radii, 32-260 u) with LOS from its eye to the threat's head.
  - A swing continues past that point by the library peek's overshoot and stays out for its measured hold (`hold_s`, see "T plans"), longer while a target is in sight (until 0.4 s after it; `body.js`).
  - A jiggle touches the spot, stays the library peek's time to the loss of sight and returns to cover.
- **Weapons:**
  - with an empty magazine in a fight the player switches to the pistol, otherwise reloads;
  - tactical reload below 40% after 2.5 s with nothing seen;
  - AWPs scope while holding or engaging, and unscope to move (a scoped walk, 52 u/s, does not beat ground friction in the movement model);
  - no shooting and no weapon switch while a grenade is out.
- **Fires:** the body plans paths with fires its team knows about at 12× cost per area, re-plans when the team learns of a fire or one ends, waits in front of a fire on its path, and steps out of a fire along the closest straight walkable way (16 directions), unless the brain marks the move urgent (clock) or a defuse is in its last second.

### Pro-stats rule brain (`rulebrain.js`)

**Strategic layer (team, 8 Hz)**

- **T plans: copied from pro rounds** (`tplan.js`, `data/stats/tplans.json`; section "T plans: copied from pro rounds" below). At freeze end the T team samples one train pro round of its buy class from a library of 438 and every bot follows one pro's route: the places he passed through and the areas he held (spot, view yaw, until when), with his timing. The commit (the first T on the target site) is re-timed by the measured commit hazard with the bots' own numbers, the measured switch hazard can move the target to the other site after the first entry, and the bomb carrier plants where and when his pro did (or as soon as the clock leaves only the plant time). The former hand-set plan table (6 plans with weights and roles), the routes, the exposure-weighted hold spots (`EXPOSURE_K` 1.5), the release rule (2-5 s minimum holds, team-correlated first-arrival draws), the lurk timing (4-12 s after the execute), the rush window (22-38 s), the 80 s cap on the execute and the forced execute in the last 28 s are gone.
- **Utility and the plant:**
  - The execute throws up to 2 smokes on the strongest measured T smoke spots (`T_util_smoke`) within 1000 u of the site: B doors and window for B, CT cross and under A for A. The execute utility is timed from the plan's predicted commit (`P.arrive`, 8 s before it the phase becomes `execute`; the throw offsets are the utility planner's).
  - The carrier plants on the library plant spot when it is within 500 u, else on a spot drawn from `plant_X` inside the plant zone (nearer spots weighted up).
  - A dropped bomb is fetched by the closest T.
- **T save** (measured: `build_retake.py` `t_model`, `decide.js` `tSaveProb`): before the plant, from 40 s left on, at every change of the alive counts the team gives up the site with the probability that pro T teams did in the same situation, and keeps it. Pro decision points: 949 train / 205 val + test; a point is labelled SAVE if no plant followed and no T came within 800 u of a bombsite centre or 600 u closer to one before the round ended (pros save at 10% of the train points). Logistic on Ts alive, CTs alive, time left, the closest T's distance to a bombsite centre, bomb carried and the Ts' mean HP (more CTs, less time, farther from a site, no bomb → save): val + test log-loss 0.366 against 0.426 for the base rate. For example 2 Ts against 4 CTs 2,000 u from a site with 25 s left save with 0.59, 3 against 2 at 1,200 u with 20 s left with 0.02. The former hand-set rule (< 30 s, ≤ 2 Ts against ≥ 2 more CTs) is gone. Savers go to the last position of one of the 5 pro T savers whose position when they began to save was nearest (`postplant.json` `t_save`; the former spot T spawn (−760, −700) ± 300 / 100 u is gone; "Post-plant, retake and defuse") and hold fire unless shot. This is the only T save mechanism: the per-player save hazard of `economy.json` scores worse on the same held-out decision points and is not used ("Economy", "Saves: one mechanism per decision").
- **Stopping a defuse:** after the plant, a CT known on the bomb (< 1.5 s, < 140 u: a defuse seen or heard) makes the bomb the plan's goal for every T (push); in contact the measured model still picks the intent (`e_near_bomb` is one of its inputs).
- **CT set-up, info plays, repositions, rotations** (measured, `ctplan.js`; details in "CT plan layer and throw choices, measured"):
  - each round the CT team copies one pro CT round of the train library of its own buy class (pistol / eco / force / full): every bot holds one pro CT's stations (positions and views) until that pro's first own contact (plus one station), his first rotation, the plant or his death, walks to each along the pro's own path and leaves it with the measured leave hazard; the forward info positions (Long doors, Middle, Catwalk, upper tunnel, ...) are stations or path points of the copied pros;
  - each CT holding an area (his station, or where he chose to hold in a fight) starts toward the farther site with the measured rotation hazard on what he has been told, to a pro rotation destination;
  - one CT throws a delay smoke on the strongest measured CT smoke spot near the known Ts (`CT_util_smoke`: B upper tunnel, Long doors) at the team's first rotation toward a site (hand-set, Known gaps);
  - the old `CT_SETUPS` weights, info-play chances and timers, the main-spot timer, the 35% reposition, the rotation score table, its thresholds, rotator counts and delays and the regroup rule are gone.
- **Retake** (measured, `postplant.js`; details, fits and validation in "Post-plant, retake and defuse"):
  - **Staging:** each CT copies the staging of the pro retaker (same site) whose position at the plant was nearest: the last area that pro held 500-2,500 u from the bomb on his way in, or none: that pro went straight in, so the bot goes in at once.
  - **Going in:** each CT holding an area at least 600 u from the bomb goes in with the measured approach hazard per 0.25 s (time left, slack, numbers, teammates in and holding, the Ts he knows near the bomb, his path); he then holds the spot the pro retaker whose approach started nearest held after going in. The former go rule (all CTs within 160 u of staging or 900 u of the bomb, or the clock: left < need + 7 s) is gone.
  - **Defuser and defuse:** the CT who goes for the bomb is drawn from the fitted choice (path distance) when the first CT comes within 600 u; a CT within 200 u of the bomb starts defusing with the measured defuse-start hazard (time left against his defuse time, the Ts he knows near the bomb, numbers, cover), a measured share of starts are taps. The former "clear" rule (every T known < 5 s old and > 1,500 u away, none seen within 1,100 u in 1.2 s), the 400 u start, the forced defuse at left < need + 4 s and the force flag at need + 1.5 s are gone.
  - **Save or retake** (measured: `cs2bot/stats/build_retake.py` → `data/stats/retake.json`, `decide.js` `retakeSaveProb`):
    - decided by the team at the plant, whenever the alive counts change (scoreboard) and when the time left falls below the team's defuse need; at each such point the team saves with the probability that pro CT teams saved in the same situation, and keeps the save;
    - the pro decision points are the same (1,077 train / 244 val + test points in rounds with a plant). A point is labelled RETAKE if a CT alive at it came within 800 u of the bomb or 600 u closer to it before the round ended, else SAVE (fights are not used: a decision point is a death, and saving CTs are also hunted). Pros save at 31% of the train points: 1v3 with >= 10 s of slack 33%, with 0-10 s 67%, with negative slack 87%; 2v4 with >= 10 s 48%; 3v3 with >= 10 s 7%; 2v2 with negative slack 71%; 1v1 with negative slack 31%;
    - model: logistic regression on CTs alive, Ts alive, slack = time left to the explosion − the team's defuse need, its negative part and the CTs' mean HP, fitted on train (coefficients in the file: more Ts and less slack → save; more CTs and more HP → retake). The need is the fastest CT's path to the bomb over the nav area graph / the retakers' measured closing speed (161 u/s, `postplant.json` `speed`) + 5 s with a kit or 10 s without; before the post-plant pass it was straight distance × 1.25 / 225 u/s and the model was refitted with the new definition (1,165 train / 267 val + test points): val + test log-loss 0.358 against 0.634 for the base rate, accuracy 84%; on the same held-out decision points of `compare_saves.py` the team log-loss is 0.340 against 0.362 with the former need;
    - the former hand-set rule (P(save) = sigmoid(25 × (0.2 − odds)) with heuristic retake odds, and a forced save when the retake was impossible in time) is gone;
    - savers run to the last position of one of the 30 pro CT savers whose position when their team turned to saving was nearest to where the bot begins to save (`postplant.json` `ct_save`; the copy keyed on the plant position of `ctplans.json` scored worse on val + test, "Post-plant, retake and defuse") and shoot as everybody does: pro CT savers fired within 0.5 s of 70% of their own sightings of a T (train 69.6%, val + test 72.8%; retakers 75.0% / 66.2%, `postplant.json` `ct_save.fire_check`), so the former "savers hold fire unless shot" holds only for T savers (hand-set, Known gaps). This is the only CT save mechanism: the per-player save hazard of `economy.json` scores worse on the same held-out decision points and is not used ("Economy", "Saves: one mechanism per decision").
- **Post-plant (T)** (measured, `postplant.js`; "Post-plant, retake and defuse"):
  - Each T copies the post-plant track (holds with view and times since the plant) of one of the 10 pro Ts of the bomb's site whose position at the plant was nearest, until that pro's last departure.
  - He leaves for good with the measured departure hazard (time left, his distance to the bomb, the CTs he knows on and near the bomb, numbers), to the end of the departure of the pro whose departure started nearest.
  - On hearing or seeing a defuse (an enemy within 140 u of the bomb, less than 1.5 s ago) the Ts push and peek the bomb (unless departed).
  - The former `T_hold_post` spots within 1,300 u spaced 220 u, the far T's hold-and-return 12 s before the explosion and the 7 s escape within 1,900 u are gone.

**Grenades (`utility.js`, `throws.js`).** Lineups (landing point, release place, spread) come from `utility.json`; which are thrown, when, and the reactive throws are measured (`ctplans.json`, see "CT plan layer and throw choices, measured"); throws read only the thrower's knowledge.

- **Planned throws:** CT - the copied pro round's planned throws, each by the bot who copies its thrower, at the pro's release time. T - each lineup is drawn once per round with the share of pro rounds of the T buy class and the plan's site in which it was thrown not reactively, released at a time drawn from the pro release times (execute lineups: relative to the arrival on the site). When the time comes the thrower (else the closest free teammate with that grenade) throws it if he stands within 700 u of the release point or has a line of sight to the landing point within 1300 u; otherwise it is dropped after 5 s (4 s in the execute). Without a planned flash in the execute the first player in front pops a flash 380 u ahead on his path. Execute smokes stay as before (2 measured `T_util_smoke` spots).
- **Reactive** (both sides, before and after the plant): every free player holding a flash, HE or molotov throws at the enemy he would throw at (the freshest he located, ≤ 5 s, 200-2,500 u away) with the measured hazard, along a measured lineup landing within the kind's reactive radius of that enemy from where he stands, else directly (line of sight, 300-1300 u); a flash pops 70% of the way, 140 u up. The old chance per check (0.08 × per-side factors), the 4 / 6 / 10 s cooldowns, the per-round budget and the T post-plant molotov rule are gone.
- **After the plant** (both sides, measured, `postplant.js` `throws`): the throws that are not at a located enemy (post-plant smokes most of all) by a hazard per kind, landing where the pro whose release point was nearest threw it (within 700 u of it). The former retake flashes (every CT with a flash within 2,200 u in the 2 s after the go) and the smoke on a fire on the bomb are gone: pros' retake flashes are reactive (above), and pros did not smoke out T fires on the bomb (0 of 13).
- **Blinded:** a blinded player decides at once; fall back is possible and his remaining blind time is an input of the measured decision model (no hand-set bonus).
- **Urgent moves** walk through known fires: the T before the plant with < 12 s left, a retaking CT whose time is short, a forced plan.

**Reactive layer (per player): measured decisions** (`decide.js`, `data/brain/decisions.json`, fitted by `cs2bot/brain/decisions.py`). Each player decides at 8 Hz, staggered by pid. The former hand-set additive scores (plan +3, `1.2 + 1.5 logit(P_hold)`, low-HP, enemy-HP, trade, clock and bomb bonuses) are gone. Instead:

1. **Where the model decides: the contact gate, measured** (`decisions.json` `contact`, chosen by `python -m cs2bot.brain.decisions gate`, `decisions_study.gate_study`). The measured model chooses when the player sees an enemy now, or an enemy in his own view (his perception or a call) is at most 4 s old and 1,200 u away, or he was hit in the last 10 s, or a teammate died within 1,000 u of him in the last 10 s. Otherwise his team's plan decides (the copied T plan, the CT plan layer: their routes, holds and timings are measured). The thresholds are chosen by held-out likelihood over every pro decision, not only those in contact: inside a candidate gate a decision is scored by the model's probability of what the pro did, outside it by a plan proxy, and the gate with the best val log-likelihood over all decisions is kept. The grid spans the former gate's triggers: information age 1-8 s, distance 800-3,000 u, a hit within 0-10 s, a teammate's death within 0-10 s and 500-1,000 u (10 s and 1,000 u are where the features' window ends), with or without "sees an enemy now". The plan proxy is the plan layers' own state on the pro's round: holding an area or not (the 150 u / ± 2 s hold rule of `build_tplans.py` / `build_ctplans.py`), with the pros' train intent mix of each. Mean log-likelihood per decision (val 211,367 / test 204,201 decisions):

   | Who decides | Val | Test | Decisions in contact (val / test) |
   |---|---|---|---|
   | The model everywhere (no gate) | −0.776 | −0.756 | 100% |
   | **Chosen gate: 4 s and 1,200 u, a hit or a teammate's death (1,000 u) within 10 s, an enemy in sight** | **−0.801** | **−0.774** | **42.0 / 39.5%** |
   | Former hand-set gate: 4 s and 1,600 u, a hit within 2 s, a teammate's death within 2.5 s and 1,000 u | −0.810 | −0.783 | 49.6 / 46.6% |
   | The plan proxy everywhere | −0.874 | −0.837 | 0% |

   The chosen gate beats the former one on val and on test. The model everywhere scores better still: outside contact it predicts the pros' labels better than "holding or not" does. The simulator nevertheless keeps the gate, because outside contact its plan layers do more than the proxy: they copy one pro's route, holds and timing (`tplan.js`, `ctplan.js`), and the model's intents carry no route or timing, so moving on would come from the plan in any case. With the other proxy tried, the pro's own label over the previous 2 s ("keep doing what you were doing", smoothed with 0.63 × the train prior, fitted on train), the best gate is wider (8 s and 3,000 u, 76% of the decisions) and scores worse on val (−0.849); the hold-rule proxy is the one with the plan layers' definitions. In the pro data 40.6% of the decisions are in contact by the chosen gate (train, 4 Hz, 687,700 of 1,692,565). There pros hold 50.1%, peek 8.4%, push 8.4%, fall back 6.8%, rotate 25.6%, plant 0.5% and defuse 0.1%; outside contact they hold 44.6% and rotate 51.0% (the plan's moves). The model is trained on every pro decision, in contact or not: in contact it scores val / test log-loss 1.036 / 1.023, against 1.049 / 1.038 for the same MLP trained on the gate's decisions only.
2. **What is possible** (the plan supplies the goals; nothing here is a preference): hold always; peek only against a known threat not in sight, or the killer of a teammate who just died nearby when this player knows where the killer is (a shot he heard or the call; an angle to peek); push with a known threat or a push plan; fall back with a known threat, when blind, when the CTs' bomb is planted or when the plan saves; rotate only toward the plan's goal (plan intent rotate or push); plant and defuse only when the plan offers them, and a defuse only if it can finish in the time left.
3. **What is chosen**: in contact, the intent is sampled from the measured model's distribution restricted to the possible intents (renormalised): what pros chose in the same combination of circumstances. The model's target is the pro's intent over the next 2 s (the label rules of `labels.py`), except that **hold means he stays within 150 u** (`TARGET_HOLD_U`, the plan layers' hold radius); a slower relocation that the label rules also call hold (150-320 u in 2 s, a walk) is a move on with the plan, `rotate`, because the rule brain's body stands still on hold and follows the plan's goal on rotate. The model sees everything the player knows at that moment, together (95 features are computed; the shipped model reads 91 of them, all but his own current motion, see "Why no own-motion inputs"):
   - himself: side, HP, armor, helmet, weapon group, bomb, kit, grenades left, scoped, blind time, position (normalised x, y, z, a Fourier code and the distances to both bombsites); computed but not read by the shipped model: speed, velocity toward the nearest known enemy, ducking, walking;
   - every teammate (HUD): alive count, the nearest one's distance and HP, how many within 500 / 1,000 u, their mean HP;
   - the enemies in his view: alive count (scoreboard), the man advantage, the nearest and second nearest known enemy (distance, age of the information, seen / heard, seen by him now, known HP, bearing relative to his view, whether it came from a call), known enemies within 1,000 / 2,000 u, how many he sees, the sum of their known HP, the lowest known HP near him, known enemies next to the bomb (a defuse heard or seen);
   - the clock (round time, time left on the round or the bomb), the bomb as his side knows it (state, site, time since the plant, his distance to it), whether his side is defending;
   - recent events he saw: a teammate's death near him and how long ago (trade chance), his last kill, the damage he took in the last 3 s and when, smokes within 1,000 u, fires his team knows within 400 u, enemy flashes and HEs his team perceived within 1,500 u in the last 3 s;
   - **his own team's plan** (`cs2bot/brain/planfacts.py` on pro rounds, `tplan.js` `facts` / `ctplan.js` `rotationFacts` for the bots, with the plan layers' event definitions; before the plant only). T: whether the team has a target site; whether it has left for the site (the release of the T plans' commit clock: the first moment at which the planned entry is no farther away than the way of the team's quickest player onto the site at his weapon's running speed; for pros computed on the realised entry); whether its first T stands on the target site (the T plans' commit); the seconds to the planned entry or since the first entry; his path distance to the target site (the area-graph field of `ctplans.json` `sites`); whether he stands on it. CT: whether he is inside a rotation (the CT plan layer's rotation event: from the moment he leaves his station toward the farther site until he reaches it, path distance < 1,000 u, or 25 s pass), the seconds since its start and his path distance to its site. A pro knows these facts about his own team; the bots read their own team's plan and their own position, nothing of the enemies (test "plan facts follow the plan layers"). Seconds and distances are capped for the input scale (30 s to the entry, 20 s since it, 25 s of rotation, 3,000 u).
4. **Commitment, measured** (`decisions.json` `commit`, `decide.js` `keepProb`, fitted by `python -m cs2bot.brain.decisions commit`). "Pick, don't average": at each step in contact a pro keeps his current intent with probability ρ and otherwise chooses afresh from the model (P(y_k | y_k−1, x_k) = ρ·1[same] + (1 − ρ)·P_model(y_k | x_k), consecutive 4 Hz decisions, maximum likelihood on the 687,700 train pairs in contact). ρ = sigmoid(1.279 − 6.704·[a new enemy in his sight] − 0.433·[he was hit] − 0.182·[a teammate died near him] + 0.310·log(1 + τ) − 0.154·min(τ, 4)), τ = seconds since his intent last changed: per 0.25 s a pro keeps it with 0.76-0.80 when nothing happens, re-chooses almost surely when he sees a new enemy (ρ < 0.01), and less sharply when hit (0.70). Per-pair log-loss val / test: 0.457 / 0.444, against 0.477 / 0.464 for the former rule's family (keep while τ < 2 s and nothing happens, ρ fitted per branch), 0.478 / 0.466 for a constant ρ, 0.457 / 0.445 for the events without τ, and 1.036 / 1.023 for a fresh draw every step; an indicator for entering contact adds nothing (val 0.4568 → 0.4568, weight −0.26), so the intent he had when he enters contact (the plan's) is kept or re-chosen by the same ρ. The bots decide every 0.125 s, so the no-event part of ρ applies with exponent dt / 0.25 s and the events of the step once. A pick is also re-chosen at once when it becomes impossible, when the plan forces an intent or when a peek is finished; outside contact the plan's intent is followed at every decision. The 2 s commitment (`COMMIT_S`) remains only for a `decisions.json` without `commit` (version 1).

The thoughts panel shows `intent_probs` (the masked distribution the bot sampled from, or 1 on the plan's intent), plus `decision` (`measured` / `plan`) and `model_probs` (the model's unmasked distribution) in `state().debug`.

**Why a small MLP.** Gradient-boosted trees would need a new dependency (none is installed and the site has none); torch is already the brain's dependency, and the export and pure-JS forward pass of the learned brain are reused in miniature. Two hidden layers of 128 ReLU units (91-128-128-7, 29,191 parameters) can represent interactions such as "low HP and the enemy damaged and a teammate close" or "rotating and an enemy in sight"; a multinomial logistic regression on the same inputs (644 parameters, main effects only) is fitted as the control. Cross-entropy without class weights, so the probabilities follow the pros' frequencies, which sampling needs; AdamW, cosine schedule, early stopping on val log-loss; 10 epochs over the 1,692,565 train decisions, 224 s of CPU (2 threads) for both models. In JS one decision costs about 45 µs (features 2-3 µs + forward pass), as before the plan inputs; 10 bots at 8 Hz add about 0.06 ms per tick.

**Why no own-motion inputs.** The player's own speed, velocity toward the enemy, ducking and walking are the output of his previous decisions. For pros they carry real momentum: the same MLP with them fits held-out pros better (in contact val / test log-loss 0.934 / 0.916 against 1.036 / 1.023 with the plan inputs; 0.686 / 0.671 against 0.784 / 0.769 on the former gate and target). In the simulator they carry the bots' own movement, which was much calmer than the pros' before the movement pass (they stood still 65% of the time against 20%), and fed it back: with them the bots held in 87% of their contact decisions (pros 72%), and on the code with the aim pass T executes stalled (24.7% time-outs, T 44.7%). After the movement pass the feedback was smaller but still there, and the model without them was closer to the pros on the round-end mix (16 against 25 points) and the time-outs (17.7 against 25.7%). **Re-checked with the plan inputs** (300 rounds, seeds 1-300, this branch merged with the CT plan layer, the same code and seeds for both; the all-inputs model with its own commitment fit, `CS2_DECISIONS_RUN=run_allinputs_v2 ... commit`): T win 58.0 ± 1.7% against 61.3 ± 3.3% with own motion (pro 50.8%), plants 47.0 against 52.3% (56.9%), time-outs 13.0 against 13.0%, the round-end mix 20.8 ± 3.8 against 22.5 ± 3.6 points from the pros', CT rotations reaching the site 0.70 against 0.74 per round, and the labelled choice in contact within 2 points in every plan phase. No outcome moves beyond the noise, while the all-inputs bots pick hold 3-5 points more often in contact (T before the release 62.6 against 57.3%, rotating CTs 39.2 against 34.3%, CTs not rotating 65.5 against 62.5%): the feedback of the bots' calmer movement is still there. So the shipped model still decides from the situation, and the movement gap stays a movement gap. `train --drop` with no names trains the all-inputs model (`CS2_DECISIONS_RUN=run_allinputs_v2`); `decisions.json` `inputs` lists the feature indices a model reads.

**Evaluation** (`CS2_DECISIONS_RUN=run_all python -m cs2bot.brain.decisions train --pop all --epochs 10`, then `eval --baseline <main's decisions.json>`, `results.json`; the pro's next-2-s intent with the 150 u hold, in contact by the chosen gate, held-out matches: val 88,730 / test 80,750 decisions):

| Model | Val log-loss | Test log-loss | Test accuracy | Test macro-F1 | Test ECE |
|---|---|---|---|---|---|
| Constant prior (train frequencies) | 1.380 | 1.365 | 0.486 | 0.093 | 0.016 |
| Learned brain intent head, smoke v1 (96% of val and 81% of test rows; labels.py hold) | 1.618 | 1.503 | 0.562 | 0.431 | 0.216 |
| Learned brain intent head, smoke v2 (labels.py hold) | 1.546 | 1.470 | 0.550 | 0.387 | 0.207 |
| Former shipped model (main: no plan inputs, trained on the former gate's decisions, labels.py hold) | 1.441 | 1.388 | 0.535 | 0.362 | 0.175 |
| Main effects only (logistic, the shipped inputs) | 1.182 | 1.169 | 0.526 | 0.433 | 0.026 |
| MLP trained on the gate's decisions only | 1.049 | 1.038 | 0.586 | 0.545 | 0.007 |
| MLP without the plan inputs (not shipped) | 1.043 | 1.027 | 0.591 | 0.563 | 0.010 |
| **Measured model (MLP, shipped: plan inputs, every decision, no own-motion inputs)** | **1.036** | **1.023** | **0.591** | **0.547** | **0.007** |
| MLP with the own-motion inputs too (not shipped) | 0.934 | 0.916 | 0.640 | 0.610 | 0.011 |

- **Like for like with the former model.** The targets differ only in hold against rotate (a 150-320 u walk), so the former model is not trained for the new split. With hold and rotate merged into one class, both scored on the same decisions: former 0.681 / 0.669, shipped 0.668 / 0.657 (val / test).
- **The plan inputs matter where the plan matters.** Over all contact decisions they gain 0.004-0.007 nats (the phases where they carry information are 3% of the contact decisions), but by plan phase (`results.json` `eval.phases`, val / test):

  | Phase (in contact, before the plant) | n val / test | Pros hold / push / rotate | Shipped: hold / push / rotate | Without plan inputs | Former model | Log-loss shipped / without plan / former (val; test) |
  |---|---|---|---|---|---|---|
  | T, the team has left for the site, nobody on it yet | 1,062 / 1,203 | 20.2 / 16.8 / 32.5%; 22.5 / 20.7 / 37.0% | 20.9 / 17.4 / 36.5%; 21.2 / 17.3 / 37.8% | 32.8 / 11.8 / 32.6%; 31.8 / 12.3 / 32.3% | hold 56.2%; 53.3% | 1.092 / 1.228 / 1.633; 1.090 / 1.190 / 1.527 |
  | T, the first T is on the target site | 4,826 / 4,365 | 36.1 / 9.4 / 27.9%; 39.7 / 7.7 / 24.2% | 34.2 / 10.1 / 29.7%; 37.0 / 9.8 / 25.5% | 34.2 / 9.3 / 29.9%; 35.8 / 9.3 / 25.6% | hold 55.5%; 55.0% | 1.050 / 1.057 / 1.311; 1.012 / 1.019 / 1.253 |
  | T default (before the release) | 26,052 / 21,318 | 47.9 / 10.4 / 28.3%; 48.6 / 10.1 / 28.9% | 46.4 / 10.3 / 30.1%; 46.4 / 9.8 / 30.6% | 46.1 / 10.8 / 29.7%; 46.8 / 9.8 / 29.9% | hold 70.1%; 70.5% | 1.025 / 1.034 / 1.492; 1.002 / 1.007 / 1.445 |
  | CT rotating | 1,656 / 1,559 | 17.4 / 30.2 / 36.4%; 20.1 / 24.6 / 36.2% | 20.7 / 22.3 / 42.2%; 20.0 / 21.1 / 43.4% | 30.3 / 15.8 / 36.9%; 29.4 / 16.1 / 36.5% | hold 56.5%; 55.2% | 1.005 / 1.125 / 1.693; 1.112 / 1.177 / 1.668 |
  | CT not rotating | 35,315 / 31,220 | 50.6 / 7.5 / 24.8%; 52.6 / 8.2 / 22.5% | 50.0 / 7.3 / 25.5%; 51.2 / 7.3 / 24.7% | 49.1 / 7.7 / 25.6%; 50.4 / 7.8 / 24.8% | hold 70.3%; 70.5% | 1.013 / 1.012 / 1.390; 1.008 / 1.003 / 1.337 |

  Executing Ts and rotating CTs hold 17-23% of their contact decisions and push or rotate more; without the plan facts the same MLP gives them 29-33% hold (the average contact situation), with them 20-21%. The former model held 53-57% there (its hold included the 150-320 u walk).
- The learned-brain smoke heads and the former model were trained for the labels.py hold, so on this target their log-loss is not like for like (above); the logistic control and the MLP ablations are. On the same inputs the MLP beats the main-effects model by 0.15 nats on both splits and is calibrated (ECE 0.007; the bot samples from it). The former hand-set scores (`decide_legacy.js`) were scored on the former gate and target only (log-loss 1.71 against 1.05 for the prior there, see the previous pass's numbers in git history).

![Measured decisions: evaluation and combinations](img/decisions_examples.png)

**Combinations** (val + test pooled; pros vs the mean predicted distribution over the same decisions; the 150 u hold). With own HP <= 20 against an enemy known to be at HP <= 50, pros with a teammate within 500 u push 15.1% and fall back 8.1% (n 430); alone they push 3.9% and fall back 12.2% (n 623). The shipped model gives push 8.7 vs 8.5% and fall back 6.2 vs 8.8% (the fall-back direction, but not the push difference; the main-effects model 8.9 vs 7.3% push). Healthy (HP > 70) with a teammate close against a damaged enemy pros push 12.5% (model 12.7%) against 6.8% (model 6.3%) when alone against an undamaged one. The what-if (panel i) moves only the teammate of the 965 low-HP decisions against a damaged enemy: the model's push goes from 7.6% (nobody within 1,000 u) to 9.2% (a teammate 300 u away), fall back from 8.5 to 7.5% and peek from 10.9 to 10.1%, so it attributes part of the difference between the pro groups to the teammate's distance itself and the rest to the inputs that come with it (numbers alive, positions, recent deaths, how many enemies he sees). Moving only the known HP of the nearest enemy from 100 to 30 (a "lit for 70" call) raises the model's push by 0.7-1.3 points and lowers its peek by 0.5-1.3 points in each of the four groups own HP <= 20 / > 70 × teammate within 500 u / alone (`results.json` `whatif.enemy_hp`). The damage-call effect measured in the callouts section (push 8.2 → 13.2% at 500-900 u) therefore travels mostly with the fight that caused the damage (recent hits, kills, enemies in sight), which the model sees directly.

**Turning the intent into a body command:**

- hold: go to the plan's hold spot, or, when the measured choice holds while the plan moves on, hold the spot where he chose to hold; walking. The gait's measured shuffle and ducking work around that spot (before the merge with the movement pass such holds had no spot, so 71% of the measured hold ticks stood dead still).
- peek: a peek spot against the threat, executed as one pro peek from a similar situation (`gait.js` `peekPlan`, see "Movement"): its kind (a jiggle when the pro lost sight again moving back, else a swing), keys, overshoot and how long he stayed out (the jiggle's time to the loss of sight; otherwise `hold_s`, the measured time from his stop at the peek to his next move or the loss of sight). The former hand-set kind rule (jiggle at HP ≤ 40 or against an AWP, wide when trading or above 60 HP) and the uniform 0.8-1.6 s hold are gone; without `movement.json` there is no peek library and the peek walks toward the threat.
- push: go toward the threat or the plan goal. Walk or run is decided by the measured gait (see "Movement"), not by the brain; the brain's own run / walk choices remain only without `movement.json` (and for the learned brain, whose model outputs the mode).
- fall_back: a cover spot 140-600 u away, out of LOS of all known threats and toward home.
- rotate, plant, defuse: the plan goal.

**Crosshair placement**, in order of preference:

1. a fresh threat from memory (< 3 s, < 1800 u): the **appearance point**, where he would first become visible on his nav path toward the player (path walked in 32 u steps from him, first point in static LOS from the eye at head height), recomputed when he moved > 100 u or after 0.5 s; else his position;
2. when the threat's information is older than 3 s, his appearance point stays the crosshair target (up to 8 s) as long as the team learns nothing new about the enemies, instead of the view swinging back to the hold angle on a timer;
3. when holding with a measured yaw (`*_hold_*` yaw field), the appearance points of the remembered enemies (< 8 s) and of the 6 most likely enemy spots within 2500 u, inside ±60° of the yaw; points within 6° are merged and the most likely one is held; else the most likely visible spot, else the measured yaw;
4. when moving, the most likely visible enemy point within 110° of the path direction (12 LOS tests).

The point is kept until there is a reason to change it (before this pass: re-drawn every 1.5-4 s with a 30% chance of taking the second point, and ± 8° random yaw offsets). The reasons are: the team learned something new about the enemies (a new sighting, sound or death in team memory; checked at most every 0.5 s), the point is no longer valid from where the player stands (out of the cone, behind him, closer than 250 u), or, when moving, 3 s since the last check. A new point replaces the current one only if it is at least 1.5× as likely (hysteresis). While waiting for his own info-play flash, a CT looks toward the spot he is about to take (the spot's measured yaw is meant for the spot and often faced a wall from where he waited).

Candidates are the enemy side's measured spots: for T `CT_hold_pre`; for CT the T positions at 20-75 s; after the plant the other side's `*_pos_post`. Remembered enemies are added with weight 3·exp(−age / 6 s). Appearance points depend only on geometry, so they are cached per (enemy cell, player position on a 32 u grid) while no smoke is active (included in the rule-brain cost below). The cache lives for one round: an entry holds the point computed from the exact positions of the first query in its cell, so a cache shared across rounds made a round depend on the rounds simulated before it in the same process (fixed; `tests/sim_engine.mjs` determinism test).

**Debug outputs.**

- `win_prob`: the round-win logistic fitted on pro rounds (`ctplans.json` `display.win`: one cell per alive count before and after the plant, HP, the bomb and round clocks, kits), from what the team knows. Before: sigmoid(0.85·Δalive + ΔHP / 250 ± 0.9 planted ± 0.8 late), val / test log-likelihood −0.523 against −0.511.
- `survive`: P(alive in 5 s) from the measured death hazard (`display.survive`: own sighting, located enemies near, distance, HP, armor, numbers). Before: 1 − exposure × (1 − P_duel) with hand-set exposures.
- `enemy_belief`: each living enemy with information is a Gaussian around his last known position. The radius is 80 u + 180 u per second of age (capped at 900 u), weighted by his side's measured position heatmap for the phase. Enemies without information are spread over that heatmap. Cells without nav get no mass, and the map sums to 1.

### Learned brain adapter (`learnedbrain.js`)

- **Calls:** `brain.decide(world, memory, { sample: true, rng })` runs every 8 ticks per team (8 Hz), with T on ticks ≡ 0 and CT on ticks ≡ 4 (mod 8). So at most one forward pass runs per tick.
- **Mapping to the body:**
  - `move.dir_deg` / `mode` becomes a direct wish direction (the nav mesh slides it along walls) and the run, walk or crouch speed;
  - `look_yaw` becomes the crosshair-placement target;
  - `intent_pick` 'plant' plants when the carrier is in a plant zone; 'defuse' (the label: a CT within 120 u of the planted bomb holding use) walks the CT to the bomb and defuses once he is within the world's defuse range (`inDefuseRange`, the same rule as the world and the body). Before this pass the adapter stopped him anywhere within 62 u while the body pressed use only within 50 u, so a CT whose decision came between 50 and 62 u stood there until the explosion (test: 45 / 56 / 61 u and walking in from 200 / 300 u all defuse).
- **Shooting** is the shared body layer, with the same reaction, aim and trigger as the rule brain.
- **Smoke-test flag:** `state().debug.teams[side].smoke` is `true` for the shipped model (`model.json` `"smoke": true`). The thoughts panel should show it.
- **Cost:** `decide()` takes about 11-12 ms per call on this machine.
  - Both teams learned: 3.0 ms per tick on average, about 5× faster than real time in Node.
  - One team learned: 1.6 ms per tick.
  - A tick with a decide takes about 12 ms, inside the 15.6 ms real-time tick budget.
  - For a UI, drive the sim with `sim.advance(dt, { budgetMs })`. It stops when the wall-clock budget per frame is used, so high speed multipliers are capped automatically when the learned brain is active. Rule-only simulation runs at 0.06 ms per tick (about 250× real time).

## API (`web/js/sim/index.js`)

```js
import { createSim } from './sim/index.js';
const sim = await createSim({ base: '' });          // browser: paths relative to web/ (or pass ctx, los, brainModel, proRef)
// Node: createSim({ base: '/abs/path/web/', fetch: makeFileFetch((p) => fs.promises.readFile(p)) })
await sim.loadScenarioByName('full_round_rifles', { seed: 1 });   // or sim.loadScenario(json, { seed })
await sim.setBrain('T', 'learned');                  // 'rules' | 'learned'; loads data/brain/model.json once;
                                                     // rebuilds the round (same seed) unless { keepRound: true }
sim.on('event', (ev) => {});                         // every world event (also 'tick', 'round_end')
sim.step(1);                                         // one tick; returns false once the round is over
sim.advance(dt, { budgetMs: 12 });                   // UI: dt seconds of game time (x speed), wall-clock capped
sim.run({ until: 'end' });                           // headless; or { until: seconds }
const st = sim.state({ belief: true, sightLines: false, paths: true });
sim.summary();                                       // { winner, reason, duration, t_end, plant_site, plant_t, kills, alive, brains }
sim.events();                                        // full event log
sim.reset(seed);  await sim.listScenarios();         // index.json
```

`sim.state()` is ready to pass to `view.draw(state)` of `render.js`, which reads `players`, `smokes`, `molotovs`, `flashes`, `bomb`, `events` and `overlays`:

```
{ t, tick, time_left, round_time, over, winner, reason,
  players: [{ pid, team, name, label:'P3', x, y, z, yaw, pitch, vx, vy, hp, armor, helmet, alive, weapon:'ak47', weapon_id,
              flags (replay bitmask; 64 = flashed), has_bomb, has_defuser, clip, reserve, reloading, planting, defusing,
              flash (remaining blind s), utility: { smoke, flash, he, molotov }, throwing: kind|null, brain, place, stats }],
  smokes: [{ x, y, z, r:144, t_left }],
  molotovs: [{ x, y, z, r (current fire radius), t_left, team }],          // drawn by render.js drawMolotov
  flashes: [{ x, y, z, r:110, dur:0.5, t_left }],                         // a flash pop for 0.5 s, drawn by drawFlash
  projectiles: [{ kind:'flash'|'he'|'molotov', team, by, x, y, z, t_left, arc:[[x,y]..] }],   // grenades in flight, drawn by drawProjectile
  bomb: { state, x, y, z, site, planted_t, carrier, time_left, defuser, defuse_progress, plant_progress },
  events: [{ kind:'shot'|'kill'|'burst', ..., age, ttl, team }],          // render effects (tracers, kill lines, C4 / HE explosions)
  overlays: { paths: [{ pts, team, width, alpha, dash, pid }], losLines? },
  debug: {
    players: { [pid]: { intent, intent_pick, intent_probs:{hold,peek,push,fall_back,rotate,plant,defuse}, scores (rules),
                        move_target, look_yaw, survive, role, stop, nade (rules: last grenade { kind, why, t, at }),
                        path, sees:[pids], heard:[pids], brain,
                        body: { target, aim:'flick'|'track'|'free', pull, path, arrived, peek, speed } } },
    teams: { T|CT: { brain, plan, win_prob, enemy_belief: Float32Array(4096) | null, smoke? (learned), decide_ms?,
                     memory: TeamMemory snapshot, brains, alive } } } }
```

`enemy_belief` is computed only with `{ belief: true }`. The learned brain always reports its model's map; the rule brain's map comes from `belief.js`.

Grenade events (`sim.on('event')`, `sim.events()`), in the replay vocabulary: `flash { pid (thrower), x, y, z, blinded: [{ pid, dur }] }`, `he { pid, x, y, z }`, `molotov { pid, x, y, z }` (fire start), `molotov_end { pid, x, y, z, extinguished }`. Grenade damage is a `hurt` / `kill` with `weapon` 44 (HE), 46 (molotov) or 48 (incendiary) and `hitgroup: 'generic'`. The learned brain does not throw grenades.

## Scenario schema (`web/data/scenarios/*.json`, listed in `index.json`)

```json
{ "version": 1, "name": "ten_hp_corner", "description": "...", "reference": "full_buy|other|all (runner comparison group)",
  "t": 85, "round_time": 115,
  "bomb": { "state": "none|carried|dropped|planted", "x": 0, "y": 0, "z": 0, "site": "A", "planted_t": 60, "carrier": 3 },
  "smokes": [{ "x": 0, "y": 0, "z": 0, "t_left": 18 }],
  "knowledge": { "CT": [{ "pid": 0, "x": 0, "y": 0, "z": 0, "age": 2, "source": "heard|seen" }] },
  "plan": { "T": { "site": "A", "name": "A long take" }, "CT": { "zones": ["A_long"] } },
  "brains": { "T": "rules", "CT": "learned" },
  "players": [{ "pid": 0, "team": "T", "name": "T1", "x": 0, "y": 0, "z": 0, "spawn": "random", "yaw": 90,
                "hp": 100, "armor": 100, "helmet": true, "weapon_id": 7, "secondary_id": 4, "knife_id": 59,
                "has_bomb": false, "has_defuser": false, "utility": { "smoke": 1, "flash": 2, "he": 0, "molotov": 1 },
                "brain": "rules|learned", "alive": true }] }
```

- **Required:** `players[]`, with `pid` (0-63, unique), `team`, `weapon_id`, and `x, y` or `spawn: "random"`. A random spawn is drawn without repetition from the `map.json` spawn spots of the team.
- **Positions:** every position is projected onto the nav mesh (within 300 u).
- **Dead players:** include them with `alive: false` / `hp: 0`. The learned brain expects all ten players.
- **Bomb:** `bomb.state: "carried"` without a `has_bomb` player gives the bomb to a random T (seeded).
- **Grenades:** `utility` counts per kind (`smoke`, `flash`, `he`, `molotov`; `incendiary` is an alias of `molotov`; a list of names also works), clamped to the competitive limits (4 in total, 2 flashes, 1 of each other kind).
- **Knowledge:** `knowledge` seeds the team memories at t0 ("heard 2 s ago at ...").
- **Plan:** `plan` fixes the T plan or the CT zones.
- **Brain choice:** a player's `brain` overrides the scenario's `brains[team]`; `sim.setBrain()` overrides both.

| Scenario | Content |
|---|---|
| `full_round_rifles` | 5v5 from the spawns: AK-47 / Glock against M4A1-S, M4A4 / USP-S; kevlar + helmet; 4 CT kits; grenades as the measured full-buy loadouts (T: smoke + 2 flashes + molotov ×3, smoke + flash + molotov + HE, smoke + flash + HE; CT: smoke + flash + incendiary + HE ×3, smoke + 2 flashes + incendiary, smoke + HE) |
| `pistol_round` | 5v5 Glock against USP-S, two players per side with kevlar, one kit |
| `ten_hp_corner` | Post-plant A, the brain's scenario probe: a CT with 10 HP at the Goose corner facing along the wall, a CT at CT spawn, two Ts on A ramp heard 2 s ago, bomb planted 25 s ago (15 s left) |
| `b_retake_2v3` | Bomb at B 10 s ago; three Ts on measured post-plant spots; two CTs with kits from B doors and mid doors |
| `long_a_duel` | 1v1: a T outside Long doors against a CT on the top measured Long hold spot (no bomb) |
| `mid_control` | 2v2 at 5 s: two Ts at top of mid (bomb), a CT AWP at mid doors and a CT on short |

The tests check that every position, spawn and planted bomb is on the mesh (and in the plant zone).

## Runner output (`tools/simulate.mjs` → `web/data/sim/*.json`)

Round i uses seed `seed + i`. The definitions mirror the pro measurements, so the numbers are directly comparable to `combat.json` and `heatmaps.json`; the `reference` block takes every pro number from the pro rounds of the scenario's group (`full_round_rifles`: the full-buy rounds of `common.full_buy_flags`; matches: all rounds), and `reference.groups_used` says which group each block really is (`aim.json` and the intent label frequencies exist only over all rounds).

```
{ version, kind: 'cs2bot-sim-summary', created, scenario, brains: {T, CT}, seed, rounds, smoke_model,
  perf: { ticks, ms_per_tick, wall_s, decide_ms },
  outcomes: { t_win, ct_win, reasons: {reason: share}, plant_rate, site_split: {A, B}, duration: {mean, p10..p90, n},
              plant_t: {p10..p90, n}, kills_per_round },
  deaths_per_round: { pre_plant: {T, CT}, post_plant: {T, CT} },   // deaths up to the round end
  c4_deaths_per_round: { T, CT },                                   // the blast after the round end
  trades: { window_s: 5, T: { deaths, traded, rate }, CT: { ... } },   // killer killed by a teammate of the victim within 5 s
  rounds_list: [{ seed, winner, reason, duration, plant_site, plant_t, kills }],
  heatmaps: { grid: {nx:64, ny:64, cell_px:16}, maps: [{ key, group, label, n, values[4096] }] },
  kills: [[round, t, victim_team, vx, vy, ax, ay, weapon, hs, dist]], kills_columns: [...],
  engagement_dist: { bins, kills: {p10..p90, n, hist}, first_damage: {...} },
  reaction_ms: { p10..p90, n, given_aimed, given_flick, n_appearances, share_prefired,
                 share_fired_within_1_5s_given_not_prefired, samples[<=500] },
  time_to_aim_ms: { share_already_aimed_at_appearance, quantiles_when_not_already_aimed, share_not_aimed_within_1_5s, n },   // appearances without a pre-fire
  hit_prob: { <cat>: { bins, standing[5], moving[5], n_standing, n_moving, overall } },
  aim: { head_error_deg_first_shot, ..._given_aimed, ..._given_flick, head_error_deg_later_shots, head_error_deg_first_shot_hits,
         aim_height_first_shot_standing_target, aim_height_first_shot_crouched_target,
         head_error_deg_first_shot_by_distance: [{ lo, hi, p10..p90, n, hit_rate }], rifle_hit_rate_by_shot_index: [{ shots, n, hit_rate }],
         hurt_hitgroups: { <cat>: { n, head, neck, chest, stomach, arm, leg } }, ttk_s: {p10..p90, n}, n_shots, n_first },
  counter_strafe: { share_under_34pct_max_speed, by_category: {<cat>: {n, share_under_34pct_max_speed}} },
  shots_per_kill, hs_rate: { <cat>: {rate, kills} },
  burst: { <cat>: { bins, tap[5], burst[5], spray[5], n[5], overall: {n_runs, tap, burst, spray, mean_shots_per_run} } },
  duels: { n_engagements, p_win_if_dealt_first_damage, by_motion: {me_still__opp_moving: {p_win, n}, ...} },
  times: { T|CT: { <place>: { p25, p50, p75, n_rounds, reach_share } } },
  intents: { declared: {...}, declared_n, labelled: {...}, labelled_n },
  stuck: { episodes, seconds, where, note },
  utility: { per_round: { T|CT: { smoke, flash, he, molotov } }, enemies_blinded_per_flash: { T, CT },
             teammates_blinded_per_flash: { T, CT }, self_blinded_per_flash: { T, CT }, enemy_blind_s: {p10..p90, n}, team_blind_s: {...},
             he_enemy_damage_per_round: { T, CT }, fire_enemy_damage_per_round: { T, CT } },
  behaviour: { motion: { alive_s, calm_s, still_share, yaw_speed_calm_dps: {p50..p99}, view_still_share_calm, yaw_reversals_per_s_calm,
                         yaw_reversals_per_s_engaged, slow_path_over_net: {p10..p90, mean, n, share_over_2}, move_reversals_per_moving_s,
                         move_reversals_per_moving_s_engaged, moving_s_calm, engaged_s, big_turns_per_min, unexplained_big_turns_per_min,
                         big_turn_causes: { enemy_seen, enemy_heard, hurt, grenade, teammate_death, own_action, path_corner, round_start, none },
                         big_turns_n, wall_150_share, wall_150_share_still, wall_samples },
               flash: { records, with_los, turned_away_share: { team|enemy: {share, n} }, turn_curve: { team|enemy|all: [{bin, n, turned}] },
                        turn_curve_not_engaged, turn_amount_deg, theta_after_turn_deg, turn_dur90_s, turn_peak_speed_dps, turn_back_after_pop_s,
                        turn_back_share_within_2s, turned_without_seeing, blind_s: { turned, not_turned }, engaged_share,
                        thrower: { n, turned_share, blind_s } },
               dodge: { molotov|he: { n, out_share_by_vis: [{bin, n, turned}], stepped_after_seeing_by_vis } } },
  ct_plans: { rounds, rotations_per_round, rounds_with_rotation, rotation_start_s: {p10..p90, n}, rotation_after_first_info_s: {...},
              share_rotations_without_info, reactive_throws_per_round: { T|CT: { flash, he, molotov } } },
  reference: { group, groups_used: { outcomes, deaths_per_round, trades, combat, utility, behaviour, aim, intents_labelled, movement, ct_plans },
               outcomes, deaths_per_round, c4_deaths_per_round, trades, reaction_ms, ..., intents_labelled,
               utility (same layout, from utility.json; blinded per flash from flash.per_flash[group]), behaviour (behaviour.json),
               ct_plans (same layout, from ctplans.json validation / throws: full-buy rounds for the full_buy group) } }
```

Definitions:

- **Heatmaps:** the same keys, grid, smoothing (Gaussian, sigma 1 cell) and normalisation (divided by the map's maximum) as `heatmaps.json`. That covers `{T,CT}_pos_{0_20,20_45,45_75,75_plus,post}` (positions every 0.5 s) and `{T,CT}_{deaths,kills}`.
- **Reaction:** appearance (≥ 0.5 s unseen) to the first shot at that enemy within 1.5 s; pre-fires (a shot in the previous 0.25 s) are excluded.
- **Time to aim:** the first tick with a yaw error < 5°.
- **Trigger pulls:** a gap of more than 1.5 cycle times ends a pull. The distance is that of the first shot with a target.
- **Moving:** speed > 34% of max speed.
- **Hit table** (`hit_prob`): shots with the target within 10° of the crosshair (to his feet + 48), the population of `combat.json`; a hit is a bullet that hurt an enemy. Before the traced bullets every shot at a target counted.
- **Aim block** (`aim`): the definitions of `aim.json` `shots`: the crosshair's angle to the target's head centre at each shot at him, `first` = the first shot after his appearance (within 1.5 s, not a pre-fire), aim height = the crosshair's height above his feet at his distance (only where the crosshair is horizontally within 16 u of his axis); hitgroups of bullet `hurt`s on enemies; TTK = first shot of the engagement to the kill by the same player within 1.5 s of the appearance. `reference.aim` holds the pro numbers (`aim.json`), `reference.hurt_head_share` the head share of all pro bullet hurts (`combat.json` `hs_detail`).
- **Duels:** first damage between two players followed by a kill within 4 s.
- **Grenades:** detonations per round by the thrower's side (`smoke`, `flash`, `he`, `molotov` events, as `utility.json` counts detonations); blinds of at least 0.1 s; damage to enemies only (HE `hurt`s and fire ticks).
- **Behaviour:** the 64 Hz definitions of `behaviour.json` applied to the simulated trajectories (`recorder.js` `behaviourTracker` / `behaviourMetrics`, mirroring `build_behaviour.py`; listed under "Movement, view and grenade reactions" below). `turned` in the curves is the share of players who turned ≥ 60° away (`out` for molotov / HE: out of reach at the landing). `attachRecorder(world, { behaviour: false })` turns the tracker off.
- **CT plans** (`ctmetrics.js`, the definitions of `build_ctplans.py` `validation_block`): stations, rotations (a CT leaves a station before the plant and reaches the farther site within 25 s, or dies on the way after the path distance fell by 1,000 u), the time from the rotator's first information about a T on that side, and reactive throws (a flash / HE / molotov landing within the kind's reactive radius of an enemy the thrower located, counted by `utility.js`).
- **Intents:**
  - `declared`: the brains' picks, at 8 Hz.
  - `labelled`: the pro label rules of docs/BRAIN.md, applied to the simulated trajectories at 2 Hz. It uses true positions and smoke-aware LOS for the peek rule, so it is the like-for-like comparison with the pro label distribution.

Committed files:

| File | Content | Size |
|---|---|---|
| `web/data/sim/sim_rules.json` | 100 rounds of `full_round_rifles`, rules against rules, seeds 1-100 | 0.26 MB |
| `web/data/sim/sim_learned.json` | 4 rounds, learned against learned (smoke model) | 0.17 MB |
| `web/data/sim/sim_learnedT_vs_rulesCT.json` | 4 rounds, learned T against rule CT | 0.16 MB |
| `web/data/sim/pro_reference.json` | Pro round outcomes, deaths, C4 deaths and trades for `all` (803 rounds), `full_buy` (364) and `other` (439), from `tools/sim_pro_reference.py` | |

The pro deaths per round (full buys: pre-plant T 3.02 / CT 2.43, post-plant T 0.55 / CT 0.70, 6.69 in total) count every death from freeze end to the `round_end` tick and are measured per group by `tools/sim_pro_reference.py` (they were hard-coded in `recorder.js` before). The bomb's blast is applied after `_end('T', 'bomb_exploded')` in the same tick, as in the game, where the blast damage lands 2-61 ticks after `round_end`: the recorder flags kills emitted once the round is over and reports them as `c4_deaths_per_round` (pro full buy: T 1.65 / CT 0.55 per 100 rounds), not in the deaths, kills and trades (QA F6). The time-to-aim shares and quantiles are over the appearances without a pre-fire, the denominators of `combat.json` (QA F8, STATS-6).

## Pro utility (`web/data/stats/utility.json`)

Built by `python -m cs2bot.stats.build_utility` (30 s; per-match samples cached in `$CS2_STATS_CACHE/utility/`, default `$CS2_PROCESSED/stats/utility/`, see `cs2bot/paths.py`) from the 40 annotated matches, 803 valid rounds (364 full buy). The method of each block is in its `notes`.

```
{ version: 1, source, rounds: { all, full_buy },
  usage: { all|full_buy: { T|CT: { smoke|flash|he|molotov: { per_round, n, per_round_by_phase: { 0_20, 20_45, 45_75, 75_plus, post }, t: {p10..p90, mean, n} } } } },
  loadouts: { full_buy|other: { T|CT: { players, mean: { smoke, flash, molotov, he, decoy }, sets: [{ set: { kind: count }, share }] } } },
  flight_s, throw_dist: { smoke|flash|he|molotov: {p10..p90, mean, n} }, detonation_height: { flash_above_release },
  molotov: { duration_s: { T, CT }, share_ended_early, extinguish_by_smoke_dist: [{ dist: [lo, hi], n, share_extinguished }],
             extinguish_delay_s, hurt_interval_ticks, first_hit_after_2s_clear: { dmg: n }, next_hit_given_prev, steady_hit,
             armor_damage_share, hurts, enemy_damage_per_round: { all|full_buy: { T, CT } }, team_damage_share,
             dist_of_hurt_from_origin, dist_of_hurt_by_side: { T, CT } },
  smoke: { duration_s },
  he: { hurts, damage_vs_center_dist: [{ dist, n, raw_dmg }], armor_share_of_raw, max_health_damage_armored,
        max_health_damage_unarmored, enemy_damage_per_round: { all|full_buy: { T, CT } }, enemies_hurt_per_he, fit: { A, sigma, rmse, ... } },
  flash: { blinds, flashes: { T, CT }, enemies_blinded_per_flash, teammates_blinded_per_flash, enemy_blind_s: { T, CT },
           enemy_blind_over_1s_per_flash, team_blind_s, max_blind_s, grid: { dot_bins, dist_bins, cells[dot][dist]: { n, p50, p90 } },
           fit: { a, R, band_factor, band_lo, median_abs_err_s, share_within_0_5s, ratio_to_model } },
  lineups: [{ id: 'CT_molotov_UpperTunnel_1', kind, side, place, x, y, z, n, per_round, per_round_full_buy, spread,
              phase: { 0_20, ..., post }, t: {p10..p90}, from: { x, y, z, place, dist } }],
  lineup_coverage: { kind: { T, CT } }, notes, meta }
```

- **Usage, full buy, per round** (detonations): T 3.5 smokes, 5.3 flashes, 0.9 HE, 2.7 molotovs; CT 3.6 smokes, 3.3 flashes, 3.0 HE, 3.2 incendiaries. CTs throw most of theirs in the first 20 s (CT HE 1.6 and incendiaries 1.9 per round before 20 s).
- **Lineups:** greedy density clusters of the detonation points (radius 160 u smokes, 260 u flashes, 220 u HE, 180 u molotovs; at least 8 detonations), 207 lineups covering 84-97% of the detonations of each kind and side; named after the nav place under the landing point. The most common: CT smoke on Long doors (82% of rounds), CT incendiary in upper tunnel (69%, at 9.5 s), T smoke on mid doors (72%, 13 s), CT HE on mid doors (66%, 4 s), T flash over Long doors (84%, 9 s).
- **Loadouts** at 1 s after freeze end, full buy: T smoke 0.90, flash 1.38, molotov 0.77, HE 0.28 per player (most common set smoke + 2 flashes + molotov, 40%); CT smoke 0.95, flash 0.94, incendiary 0.80, HE 0.72 (smoke + flash + incendiary + HE, 57%).
- **Damage to enemies per full-buy round:** HE T 5.4 / CT 21.6, fire T 8.0 / CT 6.8. Enemies blinded per flash T 0.87 / CT 0.74 (blind p50 2.65 / 3.03 s), teammates 0.67 / 0.85 (p50 0.97 s). These rates come from the 6 matches that log `player_blind` (`utility.json` `flash.per_flash`).

## Movement: how pros drive the physics (`gait.js`, `movement.json`)

The owner: "do the movement the same way, measure it." The physics above (friction, acceleration, mode speeds) is the game's. What was hand-set is how the bots *drive* it: when they walk or crouch, how they take corners, how they stop, how they peek, what they do at a hold and after a kill. Each of these is now a mechanism with parameters measured from the pros' 64 Hz states and key inputs:

```
python -m cs2bot.stats.build_movement     # web/data/stats/movement.json (2 min cached, 8 min fresh)
node tools/movement_geometry.mjs <windows.f32> <out.json>          # called by it: path geometry with the sim's own nav code
node tests/sim_movement.mjs                                         # 11 tests, about 15 s
node tools/simulate.mjs ... [--no-gait] [--gait-off walk,crouch,shuffle,stops,corners,peek,afterKill]
node tools/movement_traj.mjs --out traj_after.json [--no-gait]      # trajectories for the figure
python -m cs2bot.stats.movement_figure --after-traj ... --before-traj ... --after ... --before ...
```

**Data.** The 40 annotated matches (803 rounds, 8.42 M samples; 766 rounds before the movement cache was rebuilt on the fixed loader and the phantom-player fix of `_round_keys`): every alive player in the live window (freeze end to round end) at the 16 Hz knowledge steps of `cs2bot.brain.knowledge` (tick 4 k). What a player knows is his **team memory** (`TeamMemory` in `web/js/brain/knowledge.js`: seen by any teammate, heard footsteps and shots, last known position, the spawn centroid when nothing is known), the same object the bots read, so a threshold fitted on it applies to the simulator unchanged. Every parameter the bots draw from is fitted on the 30 train matches, with the val / test values next to it: the walk logit and its habit (`gait`), the hold shuffle and duck (`hold.fit`), the stop shares (`stops.fit`), the post-kill knots (`post_kill.3s.fit`), the corner knots and line, the peek library; `by_split` gives train / val / test. Descriptive pro distributions (the validation targets) pool all 40. The bots are measured by `web/js/sim/movestats.js` with the same definitions (one code path for the path geometry: `windowGeometry`, run on pro windows by `tools/movement_geometry.mjs`).

Knowledge only: every gait input is the team memory, the scoreboard (players alive) or the player's own state. `tests/sim_movement.mjs` checks that moving an enemy the team does not know about changes nothing. The team contact age is the time since the team memory last recorded a sighting (`TeamMemory.lastSeenT`, updated every tick whoever is moving; a test reads it exactly with the walk choice switched off).

### The mechanisms and their measured parameters

| Mechanism (`gait.js`) | What the bot does | Measured parameters (`movement.json`) |
|---|---|---|
| **Walk or run** (`drive`, `stealth`) | A moving player walks (shift: no footsteps) while his stealth drive s = w · x beats his habit: Φ(z) < sigmoid(s). x: d_eff = the closest any living enemy could be by the team memory (distance to his last known position − v × the age of that information, ≥ 0), a hinge at the footstep radius R, team contact age (s since any teammate saw an enemy, cap 10 s), own contact (sees an enemy or was hit in the last 3 s), time pressure (max(0, 30 − time left) / 30), AWP, numbers advantage. z is an Ornstein-Uhlenbeck process in time (the habit). An urgent move (clock) runs. | v = 150 u/s and R = 1,250 u (grid search on the train likelihood of walk ~ [d_eff < R]; on the 766 rounds of the first build 1,100 u, the step radius of `knowledge.js`, and 1,250 u were tied, on the 803 rounds 1,250 u is ahead by 0.0005 per sample); the windows 3 s / 45 s / 10 s are the best of a 3 × 3 × 3 grid (2 / 3 / 5 s, 20 / 30 / 45 s, 5 / 10 / 20 s) on the train likelihood of the full model (`gait.window_grid`: −0.54863 per sample, 3 / 30 / 10 s −0.54865; the hand-set 3 / 20 / 20 s was worse on the first build); w = −0.68 bias, −0.66 per km of d_eff, −1.70 per km beyond R, +0.94 per 10 s of team contact age, −1.30 own contact, −0.86 time pressure, −0.93 AWP, −0.15 per 2 players of advantage (logistic fit, 4.4 M train moving samples; val/test log-likelihood −0.534 against −0.564 for d_eff alone and −0.640 constant, calibrated in deciles). Habit time constant τ = 17.9 s: pros switch the walk key in 2.1% of 1/16 s steps, and τ is solved so that a thresholded OU process with the fitted P(walk) switches that often (`habit_persistence`). |
| **Holding an area: the shuffle** (`shuffle`) | A calm bot at his hold spot taps his movement keys: a press, a gap, a press... Durations and the key direction relative to his view (strafe, diagonal, forward, back) are drawn per press; a lateral press reverses the previous one with the measured share; walk / run of a press from the stealth drive. A press outside the held area goes back toward the spot, a press is cut at 1.5 × the radius, turns around at a wall, and ends if it has not got him moving after 0.5 s (see the crouch-start gap); beyond 2 × the radius the path steering brings him back. His view stays on the line from the hold spot (no re-aim for a few units of parallax). | Holding an area = all positions within ± 2 s inside 150 u, calm (no enemy seen, not hurt in 3 s, not firing), grounded: 31% of pro alive time. Train fit (`hold.fit`), from the WASD inputs (rifles / AWP): a key is pressed 59.9 / 50.3% of the time; presses p50 0.25 / 0.19 s (mean 0.41 / 0.36 s), gaps p50 0.125 / 0.125 s (mean 0.32 / 0.40 s), 64 / 56% strafe only, 20 / 20% diagonal, 10 / 15% forward, 7 / 10% back; 61 / 57% of lateral presses reverse the previous one; radius p90 35 u from the 4 s mean position. Val / test: rifles press 58.5 / 58.3% of the time, 58 / 58% of lateral presses reverse (all 40 matches: 59.6 / 50.5% pressed). Quantile knots (finer in the tail, the outlier maximum left out: the knot means equal the data means). |
| **Ducking at a hold** (`drive`) | A standing holder ducks after an exponential wait at the measured rate and stays down for a drawn duration, only where his crouched eye (46 u) still sees the head of a standing enemy at the point he watches. Presses while down are crouch steps. | Train fit: 0.178 duck episodes per second of standing hold time (val / test 0.197 / 0.197), durations p50 0.44 s (mean 1.33 s); duck share 19.2% of holding time (val / test 20.4 / 21.9%; all 40 matches 19.6%, 27.6% of the still part). Replaces the old "crouched by t" onset curve. The bots duck about half as much (see Validation and Known gaps). |
| **Stops** (`drive`) | The body brakes every stop with a counter-strafe; out of a fight (no target, peek or dodge) a stop instead releases the keys with the measured share, decided once per stop. | Stops from ≥ 0.6 × max speed to still (≥ 0.25 s) with no shot within 0.5 s: 61% counter-strafed (the key wish against the velocity), 64% when an enemy could be within R by the team memory, 47% otherwise (15,571 stops, all 40 matches, 803 rounds; 50% on the 766-round build with R = 1,100 u). The bots draw the train shares (`stops.fit`): 64.8% near, 48.1% far (12,637 stops; val 62.2 / 46.0%, test 60.8 / 42.1%). Durations p50 0.31 s. |
| **Corners** (`shapePath`) | After A* + funnel, every corner of a path of ≥ 300 u is pushed out along its outer bisector so that the new legs pass it at a clearance drawn from the pro clearance of corners with the same turn. A corner = funnel vertices < 24 u apart (one geometric corner) turning by ≥ 15°. The clearance quantiles along the path follow the measured line correlation (one line through a series of corners); the pushes are solved jointly (16 relaxation sweeps of push += target − clearance to the whole polyline), capped by the walkable space on the outer side and by the path before / after, and shrunk by bisection where a leg of the chain is not walkable. A shaped path is followed without the 70 u corner blend (a corner counts as reached within 8 u or once passed). | 61,333 pro 3 s moving windows (≥ 90% of samples > 60 u/s, net ≥ 300 u), 83,729 corners of their nav shortest paths: clearance p10 / p50 / p90 = 1.3 / 8.3 / 75.7 u (turn 15-45°), 3.7 / 34.5 / 125 u (45-90°), 4.9 / 37.0 / 144 u (90-180°). Line correlation of consecutive corners' normal scores ρ(ds) = 0.84 (0.40 + 0.60 exp(−ds / 60 u)) (fit to 0.84 / 0.65 / 0.47 / 0.41 / 0.35 / 0.25 at 0 / 29 / 72 / 137 / 274 / 452 u). |
| **Peeks** (`peekPlan`, rule brain `peek`) | The rule brain's peek takes the profile of one of the 16 most similar train pro peeks (standardised distance in: distance to the known enemy, age of that information, AWP, HP, numbers, side, bomb planted): jiggle (back out) or swing, overshoot past the edge, walk / run / crouch as the pro's keys (walk key, crouch; his speed at the exposure is not turned into a mode), dwell. | 15,979 exposures (line of sight to an enemy gained after ≥ 0.5 s without, while moving): jump 11.7%, crouch 5.1%, jiggle 12.7%, wide 25.0%, slow 24.9%, stop 20.6%; speed p50 by type 0.89 / 0.34 / 0.41 / 0.97 / 0.44 / 0.88 of max; overshoot p50 76 / 18 / −16 / 80 / 25 / 22 u. Library: 5,000 train exposures with a known enemy. By situation: AWPers jiggle 21.5% (rifles 11.7%) and swing wide 13.5% (26.3%); against a known enemy ≥ 1,200 u away 22% are jump peeks. |
| **After a kill** (`afterKill`, `anchor`) | A killer who was holding (< 60 u/s, enemies left) moves: distance from the measured 3 s displacement, direction from the measured angle between that displacement and his view at the kill (he faces his victim), either side, the walkable direction nearest to it; both from his own group (side, bomb planted or not). The rule brain moves its stored hold spot; other hold goals get a body anchor until the brain gives a new goal. | 2,778 kills: 3 s displacement p10 / p50 / p90 = 48 / 232 / 486 u (67% > 150 u; calm baseline 46 u, 27%). Direction within 60° of the view at the kill / sideways / back: T before the plant 57 / 30 / 13% (n 1,182, p50 258 u), T after 46 / 38 / 16% (196, 191 u), CT before 40 / 40 / 20% (1,190, 204 u), CT after 57 / 26 / 18% (210, 294 u). The bots draw the train knots (`post_kill.3s.fit`, 2,117 kills): T before 57 / 29 / 14% (893, p50 262 u), T after 42 / 41 / 17% (161, 187 u), CT before 40 / 40 / 20% (895, 207 u), CT after 55 / 24 / 21% (168, 294 u); val / test p50 236 / 206 u, 68 / 62% > 150 u. The old hand-set rule (out of LOS of the victim, away from him, by a weighted score) is gone. |
| **Physics check** | (no change) | Starts from standstill (key pressed after < 5 u/s, held 0.5 s): speed / max every 1/16 s, run 0.32 / 0.51 / 0.64, walk 0.13 / 0.20 / 0.28 / 0.34 / 0.40 / 0.43 / 0.46 / 0.47, crouch 0.05 / 0.06 / 0.07 / 0.08 / 0.09 / 0.10 / 0.11 / 0.11. `movement.js` gives the same within 0.05 (test). |

Proxies and choices that are not measurements:

- definitions shared by pros and bots: the 150 u "holding an area" window and the 300 u / 3 s path windows;
- the candidate grid of the walk model's feature windows (the windows themselves are chosen by the train likelihood); the 3 s hurt window of the "calm" definitions (holds, crouch, the walk curve), the same for pros and bots;
- the hold area around the brain's fixed spot: the 1.5 × / 2 × radius limits (the pro radius is around a moving 4 s centre), the 8-direction key quantisation of a press back toward the spot, the 24 u wall probe that turns a press around (or ends it) before a wall, and the end of a press that has not reached 20 u/s after 0.5 s (the crouch-start gap below);
- corners: the 24 u grouping of funnel vertices; the 300 u shaping minimum; the push cap min(400 u, 6 × the drawn clearance) (400 u is above the pro p95 of 273 u at 90-180° turns, so it binds only on outlier draws); the 60 u window of the "corner passed" test of a shaped path (`body.js`; a corner also counts as reached within 8 u);
- after a kill: the drawn spot is accepted when the walkable part of the line is at least half the drawn distance, else the next of 9 directions 15° apart is tried (none: no move);
- peeks: the 16 nearest peeks of the library (K) and its feature scaling (each feature divided by its spread). The hold after a non-jiggle peek is the library peek's measured `hold_s` (section "T plans"; it replaced the uniform 0.8-1.6 s).

### Validation: bots against pros

![Movement: pros vs bots](img/sim_movement.png)

The figure: top two rows, the paths of T players through two corners in the first 40 s of a round (pros from 6 val matches; bots from 20 rounds, seeds 300-319, the same seeds before and after). Before, the bots run one tight line through each corner and stand still where they stop (grey dots); after, they walk (green) where an enemy could hear them, take wider and more varied lines, and tap their keys at the doors they hold (the green / orange tangles at Long doors; the pros' doors show the same). Right: speed-mode shares over all alive time and while holding an area. Bottom: the walk share against d_eff, corner clearance and path-length quantiles.

"Before" = this branch with `--no-gait` (identical to main `2f2513a`: the same outcomes, kills and deaths on all 300 seeds, checked against a run of main), "after" = the measured gait with the review fixes (train-only fits, team contact age from the team memory, peek keys as measured); 300 rounds each (seeds 1-300, `--no-labels`), the same recorder (`movestats.js`, the pro definitions) on both sides. Pro = `movement.json` (all 40 matches) except where noted.

| Movement | Before | After | Pro |
|---|---|---|---|
| Still / walk / run / crouch, all alive time | 0.664 / 0.098 / 0.225 / 0.000 | 0.374 / 0.226 / 0.341 / 0.004 | 0.195 / 0.228 / 0.476 / 0.045 |
| Walk share of moving time | 0.304 | 0.398 | 0.344 |
| Walk share by d_eff 0-250 / 750-1000 / 1250-1500 / 2000-2500 u | 0.43 / 0.34 / 0.12 / 0.06 | 0.51 / 0.42 / 0.31 / 0.14 | 0.47 / 0.34 / 0.20 / 0.06 |
| Walk / run / hold (< 20 u/s) episode p50 (s) | 1.06 / 2.00 / 2.25 | 0.44 / 0.38 / 0.81 | 0.75 / 0.50 / 0.50 |
| Hold episode p90 (s) | 22.88 | 3.50 | 2.50 |
| Holding an area: share of alive time | 57.5% | 55.7% | 30.9% |
| Holding an area: still / walk / run / crouch | 0.961 / 0.023 / 0.008 / 0.000 | 0.508 / 0.208 / 0.196 / 0.007 | 0.449 / 0.130 / 0.265 / 0.047 |
| Holding an area: ducked share of the time | 0.000 | 0.094 | 0.196 |
| Holding an area: still stretch p50 / p90 (s) | 2.25 / 22.81 | 0.19 / 1.88 | 0.13 / 0.81 |
| Crouched share of calm still time | 0.000 | 0.152 | 0.248 |
| Stops with a counter-strafe (near / far) | 97.4% (98.3% / 93.9%) | 58.2% (59.4% / 52.6%) | 61.0% (64.4% / 49.5%) |
| Stop duration p10 / p50 / p90 (s) | 0.19 / 0.19 / 0.63 | 0.13 / 0.31 / 0.56 | 0.13 / 0.31 / 0.69 |
| Path length / shortest p10 / p50 / p90 | 0.993 / 1.001 / 1.051 | 1.000 / 1.023 / 1.238 | 0.985 / 1.028 / 1.260 |
| Path length / shortest p75 | 1.012 | 1.091 | 1.091 |
| Corner clearance p10 / p25 / p50 / p75 / p90 (u) | 1.2 / 2.6 / 4.4 / 7.7 / 20.7 | 0.9 / 2.3 / 6.5 / 16.9 / 37.6 | 1.5 / 3.9 / 10.5 / 39.8 / 90.6 |
| Corner clearance p50, enemy could hear / not | 4.60 / 4.00 | 6.70 / 6.10 | 9.60 / 12.40 |
| Peek types jump / crouch / jiggle / wide / slow / stop | 0.00 / 0.00 / 0.06 / 0.36 / 0.36 / 0.22 | 0.00 / 0.00 / 0.07 / 0.31 / 0.38 / 0.24 | 0.12 / 0.05 / 0.13 / 0.25 / 0.25 / 0.21 |
| Peek speed (fraction of max) p10 / p50 / p90 | 0.36 / 0.83 / 1.00 | 0.16 / 0.71 / 1.00 | 0.18 / 0.75 / 1.00 |
| Displacement 3 s after a kill p10 / p50 / p90 (u) | 0 / 91 / 577 | 5 / 169 / 538 | 48 / 232 / 486 |
| Moved > 150 u within 3 s of a kill | 42.7% | 53.8% | 67.0% |
| First contact time p10 / p50 / p90 (s) | 10.0 / 13.4 / 25.7 | 7.8 / 13.8 / 21.8 | 5.8 / 13.8 / 48.0 |
| T callout of the first contact: TopofMid / LongDoors / UpperTunnel / LowerTunnel | 0.17 / 0.28 / 0.33 / 0.14 | 0.21 / 0.30 / 0.31 / 0.11 | 0.26 / 0.23 / 0.14 / 0.06 |
| CT callout of the first contact: MidDoors / LongA / BombsiteB / Catwalk | 0.17 / 0.19 / 0.33 / 0.06 | 0.22 / 0.21 / 0.30 / 0.03 | 0.26 / 0.22 / 0.15 / 0.06 |
| Stuck episodes (s) | 2 (1.266) | 0 (0) |  |

Reading it:

- **Speed and stance.** Standing still drops from 66% to 37% of alive time (pro 20%), walking doubles to the pro share (22.6% against 22.8%), and walk / run / hold episodes now last as long as pros' (p50 0.44 / 0.38 / 0.81 s against 0.75 / 0.50 / 0.50 s; before 1.06 / 2.00 / 2.25 s, holds p90 23 s against 2.5 s). The remaining still excess is time composition: the rule brain holds an area 56% of the time against the pros' 31%, and within a held area the bots are still 51% of the time against 45%.
- **Ducking at holds** is about half the pros' (9.4% of holding time against 19.6%): the attempts come at the measured rate, but a third are vetoed where the crouched eye would lose the watched point, and the drawn durations are cut twice (Known gaps).
- **Walk mechanism.** The curve rises toward short d_eff as the pros' does, from the same model; at 750-2,500 u the bots walk more than pros (0.42 / 0.31 / 0.14 against 0.34 / 0.20 / 0.06). Under the model the bots' own situations predict 0.37 / 0.25 / 0.06 there (checked on 6 rounds); the rest is feedback: a walking player stays longer in the situations where he walks. Walk share of all moving time 0.40 against 0.34.
- **Stops** are counter-strafed in 58% of cases (pro 61%; 59 / 53% when an enemy could / could not be near, pro 64 / 50%) instead of 97%, with the pro stop durations (p50 0.31 s).
- **Paths.** The path-length ratio now matches the pros at every quantile (p50 1.023 against 1.028, p75 1.091 against 1.091, p90 1.238 against 1.260; before 1.001 / 1.012 / 1.051). Corner clearance moved toward pros (p50 6.5 u, p75 17 u, p90 38 u; before 4.4 / 7.7 / 21; pro 10.5 / 40 / 91), but the upper half is still about half the pros' (see Known gaps).
- **Peeks.** The exposures are mostly path following, not the brain's rare peek intent, so the type mix moves little (jiggles 6 → 7%, pro 13%; wide 36 → 31%, pro 25%) and there are no jump peeks (pro 12%: no jump physics). The peek speed spread now covers the pros' (p10 0.16 against 0.18, p50 0.71 against 0.75; before 0.36 / 0.83).
- **After a kill** the killer moves more than 150 u in 54% of cases (pro 67%, before 43%), p50 169 u (pro 232 u).
- **First contact** comes at the pro median (13.8 s) with a narrower spread (p90 22 s against 48 s). Its callouts change little and are still off where the brain's plans are: Ts meet the first enemy in upper tunnels in 32% of rounds (pro 14%), CTs on B site in 30% (pro 15%).

## T plans: copied from pro rounds (`tplan.js`, `tplans.json`)

The owner: "skip the most probability tables that isnt needed and can be done with mesure ments instead". The T side of the plan layer was a hand-set table: 6 plans with weights (0.26 / 0.17 / 0.07 / 0.24 / 0.17 / 0.09), roles, place routes, hold spots weighted by exp(−1.5 × exposure), hold releases (at least 2-5 s, team-correlated first-arrival draws), lurks leaving 4-12 s after the execute, a rush window of 22-38 s, an execute time drawn from the plant times minus 5 s, capped at 80 s "because the measured times include tactical pauses", and a forced execute in the last 28 s. All of it is replaced by what pro T teams did, copied whole, with two measured hazards that let the copy react to the round the bots are playing.

```
python -m cs2bot.stats.build_tplans        # web/data/stats/tplans.json (10 s from caches; needs the movement cache)
python -m cs2bot.stats.build_movement      # movement.json, now with the peek hold (hold_s) in the peek library
node tests/sim_tplans.mjs                                          # 7 tests, about 10 s
python -m pytest tests/test_tplans.py      # 6 tests
node tools/tplans_check.mjs --rounds 300 --seed 1 --out check.json [--root <other checkout>]   # the plan targets of a run
python -m cs2bot.stats.tplans_figure --before ... --after ... --before-check ... --after-check ...
```

**No tactical pauses in live time.** Pro rounds without a plant end by 115.0 s of live time (the round clock; 803 valid rounds), so the old reason for the 80 s cap does not hold: rounds longer than 115 s are rounds with a plant (40 s bomb timer), and the plant times need no cap.

### What is measured (`cs2bot/stats/build_tplans.py`)

Data: the 40 annotated matches (803 rounds: train 626, val 90, test 87; 766 before the movement cache was rebuilt on the fixed loader), the 16 Hz samples of the movement cache (positions, view, the team's knowledge as `knowledge.js` models it), places with the simulator's own rule (`navplaces.py` = `nav.js` `placeAt`, the nav area under the feet with the closest floor; 98% equal to the game's `last_place_name`). The library and every fit are train only; val and test are only reported.

- **Class** (what the Ts know of their buy at freeze end): `full` = at least 4 Ts with a rifle or sniper (the one-side version of `tools/sim_pro_reference.py`'s full buy), `other` = the rest.
- **Route of a pro T** until his death, the plant or the round end: *holds* (holding an area, the definition of `build_movement.hold_local` and `movestats.js`, for ≥ 1 s; consecutive holds within 150 u are one; the spot is his sample closest to the median position, the yaw his circular mean view, with the start and end time and whether his team saw an enemy during it) and, between them, *vias* (each place he passed through: where he entered it, time in and out; vias under 0.5 s, two plan updates, are border flicker and dropped). On average 12.5 steps per player, 2.8 of them holds.
- **Commit**: the target site is the plant site, else the site of the first entry; the commit time is the first T on it (nav place `BombsiteX` inside the `map.json` site outline). In 406 of 417 planted rounds the first site entered is the plant site. Plant − commit p50 8.5 s (p10-p90 4.4-17.0; val + test 8.6).

| Commit time (s), Kaplan-Meier (rounds without a commit censored when the last T died or the round ended) | p10 | p25 | p50 | p75 | p90 | P(commit) |
|---|---|---|---|---|---|---|
| full, train (401 rounds, 305 committed) | 30.9 | 50.4 | 72.4 | 86.9 | 97.3 | 0.92 |
| full, val + test (111, 82) | 31.2 | 44.1 | 67.9 | 83.8 | 97.3 | 0.92 |
| other, train (189, 133) | 22.8 | 36.8 | 57.8 | 88.4 | 106.4 | 1.00 |
| other, val + test (65, 35) | 22.4 | 33.8 | 51.9 | 67.3 | 83.2 | 0.81 |

  The rounds without a commit (full, train: 65 `t_killed`, 22 `ct_killed`, 9 `time_ran_out`) are censored, not dropped: dropping them would move the median commit 5 s earlier (observed p50 67.6 s).
- **Library**: the 438 committed train rounds (305 full, 133 other), each with the 5 routes, who planted (the T alive at the plant who carried the bomb last; else who carried it at the commit), the plant spot and the commit. Sampling weight w = 1 / G(commit time), G = the Kaplan-Meier probability of not being censored by then: the weighted library has exactly the Kaplan-Meier commit times above (the bots do not commit earlier just because late-committing teams die more often before committing). Weights 1.0-2.4 (full; effective sample 293 of 305), 1.0-5.1 (other; 103 of 133).
- **Plan groups** (descriptive: the target site × the places the Ts stepped onto the site from; train, full): B tunnels 33.4%, A short 27.9%, A long 21.6%, B doors + tunnels 9.5%, B doors 6.2%, A long + short 1.3%; 11% of full and 23% of other rounds commit before 30 s; 0.6-0.7 lurkers (Ts alive > 1,500 u from the site at the commit) on average. Val + test have the same groups (χ² train vs val + test, full: p 0.45; other: p 0.03 on 35 rounds) and site split (full p 0.74). The class changes the group mix (χ² p 0.009) and the commit time (Kruskal p < 0.001); the score (T behind / level / ahead) and the half do not change the site (p 0.07 / 0.49), the group (p 0.11 / 0.90) or the commit time (p 0.62 / 0.43), so the library is conditioned on the class only.
- **Commit hazard** (what re-times the copy): h(t) = h0(t) · exp(g(d(t), t) + c [full]), d = Ts alive − CTs alive (scoreboard), h0 piecewise constant in 10 s bins, fitted on train 1 s intervals (Poisson likelihood, the rounds without a commit censored). The numbers term is the form with the lowest train AIC of three (`build_tplans.numbers_terms`; all three in `tplans.json` `commit_hazard.forms`): symmetric β d (AIC 4993.2), behind / ahead (4981.4), and behind / ahead with the behind slope growing with the round time, g = β₋ min(d, 0) + β₊ max(d, 0) + β₋ₜ min(d, 0) t / 60 (4979.2, used): β₊ = 0.616 ± 0.052 (each player up multiplies the rate by 1.85), β₋ = −0.14 ± 0.19, β₋ₜ = 0.32 ± 0.15 per minute (each player down multiplies it by 0.98 at 30 s, 0.83 at 60 s, 0.71 at 90 s, 0.64 at 110 s: a team that is behind early still goes, late it waits), c = −0.50 ± 0.11; h0 rises from 0.007 /s at 10-30 s to 0.034 / 0.059 / 0.085 / 0.154 /s at 70 / 80 / 90 / 100-110 s; nobody steps onto a site after 110 s. Held out (val + test, 117 commits): log-likelihood −670.4 (symmetric −674.6, behind / ahead −673.0, time profile alone −694.1); observed / expected commits with the Ts behind by 2+ / 1 / level / ahead by 1 / 2+: 12 / 12.0, 23 / 20.5, 31 / 32.9, 23 / 26.0, 28 / 28.6 (symmetric: 12 / 8.4, 23 / 18.6, 31 / 38.3, 23 / 26.5, 28 / 23.9). With the numbers 10 or 15 s earlier the symmetric β stays 0.44 / 0.42 (a reaction to earlier picks, not only the execute's own kills). Each library round stores the pro team's accumulated hazard at its commit, E (without the class term, which cancels; mean 1.09).
- **Switch hazard** (after the commit, before the plant, a first entry onto the other site): 3 events in 5,009 s of train exposure (val 0, test 1): constant rate 0.0006 /s (the numbers and time-left terms are within 2 standard errors of 0 and dropped). Pros' switches happen before the commit (fakes and lone entries are part of the copied routes: 2-4% of rounds have an entry at the other site before the commit).
- **Holds before the commit** (what the bots copy; full, train / val / test): 2.6 / 2.4 / 2.2 per player; with contact p50 6.0 / 6.0 / 6.1 s (p90 23 / 21 / 22 s), without 4.0 / 3.9 / 3.8 s (p90 15 / 12 / 14 s). Ts hold an area 32.7 / 30.7 / 31.1% of their time before the plant.
- **Peek hold** (`build_movement.peek_hold`, a column `hold_s` of the peek library and `peeks.hold_s` by type): for each of the 15,979 pro exposures, the time from his stop at the peek (the first sample from the exposure with speed < 30 u/s while he still sees an enemy) to his next move (more than 34.6 u from there, the p90 radius of a holding pro) or the loss of sight, 0 if he lost sight before stopping (55% of exposures). Pros stay out briefly: p50 / p90 by type jump 0 / 0.31 s, crouch 0 / 0.50, jiggle 0.12 / 0.44, wide 0 / 0.44, slow 0.12 / 0.69, stop 0 / 0.50 (train library 0 / 0.56; val and test within 0.15 s of train at every quantile). Their line of sight itself lasts p50 0.38 s, p90 1.0 s. Every other `movement.json` value is unchanged (rebuilt and compared).

### The mechanism in the simulator (`tplan.js`, hooks in `rulebrain.js`)

1. **Plan.** At freeze end the T brain samples one library round of its class with the weights w (seeded; a scenario that names a site and a lane, e.g. `mid_control`, samples among those). The class is read from the Ts' primaries at that moment, so in a full match (`match.js`) it is the economy's real buy: a buy with at least 4 rifles or snipers takes `full` rounds, pistol rounds, ecos and lighter force buys take `other` rounds (pro pistol, eco and force rounds; 44 of the 133 `other` library rounds are pistol rounds). A scenario that starts later or with fewer Ts takes the library round whose alive pros stood closest to the bots at that time.
2. **Roles.** The bomb carrier takes the pro who planted (else the pro carrying the bomb at the commit); the others take the remaining pros with the smallest summed distance between spawn spots (all permutations).
3. **Route.** Each bot walks his pro's steps: a via is passed once he stands in its place or is closer to the next step than the via is; at a hold he stands on the pro's spot with the pro's yaw as the crosshair-placement anchor and leaves when the pro left (absolute round time; at once if he arrives late). In contact the measured decision model chooses (`decide.js`; the plan supplies the goal), and a bot whose choice is to hold holds where he is; the route resumes after.
4. **Commit clock.** The team accumulates H = Σ h0(t) exp(g(d, t)) dt with its own scoreboard numbers; the pro team stepped onto the site when its H reached E, so the bots plan their first entry for when theirs reaches E: with the pro's course of numbers at the pro's time, earlier after picks, later after losses (with even numbers throughout, the plan that the pros executed at 70.5 s after picks enters at 81.8 s; two players up at 47.9 s, two down at 91.8 s). `P.arrive` is the predicted entry with the current numbers (it times the execute utility). The team leaves for the site when the predicted entry is no farther away than the way of its quickest player onto the site (his nav path to his first step on the site, else to the site goal, at his weapon's running speed), so that its first T steps onto the site at the predicted time; firing the execute only when H reached E put the first entry 6.5 s (p50) after it. Until the team leaves, the pro's execute steps (those after his commit) wait and the bot holds where his route left him; when it leaves, the rest of the pro's earlier steps are dropped (a bot behind his pro's timeline takes the shortest way to the execute), and the execute steps run shifted by the planned entry minus the pro's commit. A hold is left at the pro's time, or earlier by the way to the next step (nav path at running speed) so as to reach it when the pro did.
5. **Plant.** The planter's route ends when his pro began to plant (the pro's plant time is the end of the plant, `bomb_planted`, so his route ends one game plant time, 3.125 s, before it); the carrier plants in the target site's plant zone when his route is done (where the pro planted) and the team has left for the site; where he stands in the target zone when he is behind his pro (the pro had begun to plant by now, shifted like the execute); or anywhere in a plant zone when the clock leaves only the plant time, his way to the plant spot (nav path) and his braking time to a standstill (the game's friction). In a library round without a plant (20% of the full-buy library: the Ts died, won by kills or ran out of time) nobody planted, so the bot with the bomb copies its carrier only until the commit; he and any bot that picked the bomb up go onto the target site when the team leaves.
6. **Orphans.** A bot whose pro died before the plant holds the pro's last spot until the commit and then goes onto the target site (the library plant spot, else the site's centre); a bot whose pro outlived the plant goes onto the site if the bots have not planted by the pro's plant time.
7. **Switch.** After the first bot steps onto the target site, before the plant, the team moves its target to the other site with the measured switch hazard; every bot then goes onto the other site.
8. **Peeks.** The rule brain's peek takes kind, keys, overshoot and hold from one library peek (above).

Knowledge: the planner reads the team's own players, the map, the library and the scoreboard (`enemiesAlive`); never an enemy position. Cost: included in the rule brain (`tests/sim_engine.mjs` performance test).

Proxies and choices that are not measurements: the 160 u (then 400 u) nav snap of a library spot; "reached" within 90 u and 70 u of height (as before); travel times as the nav path at the weapon's max speed (the bots run on the way; pros mix walking in); the site goal radius of 120 u; the orphan rule (hold the dead pro's last spot until the commit); a carrier without the planter's route plants at the library plant spot when it is within 500 u, else at a measured plant spot (`plant_A` / `plant_B` heatmap) weighted by 1 / (1 + distance / 300 u). Definitions shared by pros and bots: the 150 u / ± 2 s hold area, the 1 s hold minimum, the 0.5 s via minimum, the site outline.

### Validation

300 rounds before / after against the pros: Results, "T plans pass: before / after"; the figure `docs/img/sim_tplans.png` (`tplans_figure.py`): T position heatmaps at 20-45 and 45-75 s (pros, bots before, bots after), the commit and plant times as cumulative shares of rounds (pros train and val + test, bots before and after), and the heatmap correlation by phase. Fit quality of the measured parts on held-out matches is in "What is measured" (commit hazard: val + test log-likelihood and observed / expected commits by numbers; the library's groups, site split and commit times on val + test; peek holds on val and test). `tests/sim_tplans.mjs` checks the copy itself: at 8 / 14 / 20 s the bots whose pros were holding stand a median 42 u from their pro's spot (seeds 1-6, n 13; 22 u before the merge with the measured decisions); the far ones (p75 416 u) are bots whose in-contact choice (measured model) was to hold where they were or to push; bots following the plan stand 15-40 u from it. The commit clock with the pro's numbers commits at the pro's time.

## Movement, view and grenade reactions (64 Hz)

The owner watched the Sandbox and said the bots "are wiggling around a lot" and "look into the wall where enemies usually are flashing … without a flash being there". These metrics track that from now on (scorecard group "Movement and view"). The definitions are the docstring of `cs2bot/stats/build_behaviour.py` (pros, 64 Hz Parquet, 40 matches, 768 rounds, 140 h of alive time) and `recorder.js` `behaviourMetrics` (bots, the same code paths on the simulated 64 Hz trajectories):

- **calm:** alive, not blind, no enemy seen within ± 1 s, no own shot within ± 1 s, not hurt in the last 1 s; **engaged:** alive, not blind, not calm;
- **yaw reversals:** sign changes between yaw-speed samples of ≥ 20°/s at most 0.25 s apart, per second; **velocity reversals:** a heading change > 135° between 16 Hz velocity samples (≥ 40 u/s) at most 0.25 s apart, per second of moving time; **dithering:** 1 s calm windows with 32-130 u walked, path / net displacement;
- **big turn:** the yaw changes by more than 60° within 0.5 s. It is attributed to the first cause found from 2 s before to 0.25 s after it: enemy seen, enemy heard (footsteps, shots), hurt, grenade (detonation within 2000 u, or a projectile in view), teammate death within 2000 u (3 s before), own action (shot, throw), path corner (heading change > 45° at ≥ 80 u/s), round start (first 3 s), else **none (unexplained)**. Team callouts are not a cause, for pros or bots;
- **wall:** the horizontal view ray from the eye hits geometry within 150 u (8 Hz, alive, not blind);
- **flash turned away:** players within 2000 u with LOS from the eye to the pop point whose angle between view and pop point rose by ≥ 60° in the last 1 s before the pop. The curve uses the whole flight, players whose pop point was in view when they perceived it, binned by how long the projectile had been visible before the pop;
- **molotov / HE:** players in reach of the landing point at the release (fire radius + 40 u, HE 250 u), out of reach at the landing.

![Flash reactions before / after](img/sim_behaviour_before_after.png)

The figure shows the same seeds and times with the code before this pass (main `d97f53e`) and after it. Before, every teammate of the thrower turned toward a wall for flashes that could not blind them: 5 bots in seed 1 and 5 in seed 8, and the white labels mark them. After, nobody turns; the dashed lines are the flashes in flight on their arcs.

Bots: 300 rounds per side (seeds 1-300, three runs of 100); pro: `behaviour.json`.

| Measure | Pro | Before | After |
|---|---|---|---|
| Standing still (< 10 u/s), share of alive time | 19.6% | 64.5% | 65.2% |
| View still on calm ticks (\|yaw speed\| < 1°/s) | 52.4% | 60.7% | 63.8% |
| Yaw speed p90 on calm ticks | 50°/s | 41°/s | 32°/s |
| Yaw reversals per calm / engaged second | 0.25 / 0.61 | 0.10 / 0.29 | 0.09 / 0.29 |
| Slow 1 s windows with path > 2 × net | 22.8% | 2.5% | 1.6% |
| Velocity reversals per calm / engaged moving second | 0.29 / 0.41 | 0.043 / 0.15 | 0.035 / 0.14 |
| Big turns per minute | 10.9 | 8.0 | 6.6 |
| **Unexplained big turns per minute** | 1.69 | 1.90 | **1.63** |
| Facing a wall within 150 u (all / standing still) | 17.0 / 22.8% | 14.7 / 15.1% | 14.5 / 15.0% |
| **Flash: teammates with LOS to the pop who turned away** | 34.2% (n 2,431) | 48.7% | **31.7%** |
| **Flash: enemies with LOS to the pop who turned away** | 19.8% (n 3,472) | 41.2% | **18.2%** |
| Flash: throwers with LOS to their own pop who turned away | 73.5% | 90.9% | 83.3% |
| Flash: angle between view and pop after the turn, p50 | 126° | 110° | 132° |
| Flash: 90% of the turn reached in / peak turn speed, p50 | 0.20 s / 883°/s | 0.23 s / 785°/s | 0.25 s / 869°/s |
| Flash: turn back after the pop, p50 | 0.16 s | 0.14 s | 0.13 s |
| Flash: blind p50, turned away / did not | 0.96 / 3.60 s | 0.80 / 3.75 s | 0.88 / 3.77 s |
| HE: players in reach moving at the release | 55.6% | 30-34% | 25-31% |
| HE: out of reach at the landing, moving / still at the release | 33 / 16% | 36-41 / 26-35% | 24-31 / 5-8% |
| Molotov: out of reach at the landing, moving / still | 35 / 13% | 47-60 / 40-48% | 37-45 / 6-9% |

(Ranges are the three 100-round runs.)

Turned away from a flash by how long the projectile was visible before the pop (share, n in brackets; all relations, pooled):

| Visible (s) | never | 0-0.25 | 0.25-0.5 | 0.5-0.75 | 0.75-1 | 1-1.25 | 1.25+ |
|---|---|---|---|---|---|---|---|
| Pro | 0.81 (567) | 0.03 (712) | 0.14 (684) | 0.24 (453) | 0.36 (294) | 0.39 (193) | 0.41 (381) |
| Before | 0.94 (186) | 0.05 (44) | 0.11 (45) | 0.51 (45) | 0.58 (48) | 0.83 (36) | 0.76 (113) |
| After | 0.74 (65) | 0.07 (54) | 0.19 (103) | 0.29 (77) | 0.34 (53) | 0.50 (44) | 0.60 (140) |

Reading it:

- **Wiggle.** At 64 Hz the bots do not jitter more than pros, before or after. They reverse their view and their steps less often than pros (0.09 against 0.25 yaw reversals per calm second; 0.035 against 0.29 velocity reversals), and they stand still 65% of the time against 20%. What the owner saw as wiggling were episodes: turns to a wall and back for every team flash, an enemy step back for flashes in front, and the holding crosshair re-drawn every 1.5-4 s between angles with a random ± 8°. All three are gone. The remaining unexplained big turns (1.63 per minute, pro 1.69) come mostly from the brain's look target: checking the most likely enemy point in front while rotating, the look-ahead at path corners, and threats the player knows only from team memory (callouts). The diagnostic was a one-off script that tagged the look branch at each turn.
- **Flashes:** the share who turn away now matches pros for teammates (31.7% against 34.2%) and enemies (18.2% against 19.8%), the turn ends at the pro angle, and blinds have the pro durations: enemies blinded p50 2.83 s against 0.92 s before (pro 2.65 / 3.03 s). The curve rises with the visible time as the pro curve does. It is higher at 1.25 s and more (0.60 against 0.41): mostly teammates who watched their thrower throw, who turn away 66% of the time where pros turn 39%. The fitted call channel does not separate teammates who see the throw from those who do not (pros: 39% against 85%).
- **Molotov / HE:** the old rule stepped still players out of reach 26-48% of the time, whether or not they had seen the grenade. Now only a perceived grenade makes a still player step away (5-9% get out, pros 13-16%). Bots in reach are moving far less often than pros (25-31% against 56%), and that is the main reason they get out less. Fewer escapes raise the HE damage (next section).

## CT plan layer and throw choices, measured (`ctplan.js`, `throws.js`, `ctplans.json`)

The owner: "skip the most probability tables that isnt needed and can be done with mesure ments instead of probability". Until this pass the CT half of the rule brain's plan layer was hand-set: four `CT_SETUPS` with weights 0.55 / 0.15 / 0.15 / 0.15, info plays with per-zone chances (Long doors 0.45, Middle 0.3, Catwalk 0.35 / 0.3, upper tunnel 0.2) and timers (go at 3-12 s, hold 3-10 s), the main spot after 12-30 s, a 35% reposition at 35-60 s, a rotation score table (seen 1, heard 0.7, teammate killed 0.8, grenade 0.6) with thresholds 1.6 / 2.6 / 3.5, 1-2 rotators after 0.5-2.5 s, the regroup rule (≥ 2 more CTs, ≤ 3 Ts), staging 850 u before the bomb, six hand-picked save anchors; in `utility.js` a reactive chance of 0.08 per check scaled per side and kind, 4 / 6 / 10 s cooldowns, a per-round budget and lineups drawn with min(0.95, rate × early share) or rate / 0.5; and the displayed `win_prob` and `survive` heuristics. Each is replaced by a mechanism whose parameters are measured from pro rounds, or by a copy of what a pro did in the same situation:

```
python -m cs2bot.stats.build_ctplans --jobs 2     # web/data/stats/ctplans.json (2 min cached, 7 min fresh)
node tests/sim_ctplans.mjs                                                   # 14 tests, about 15 s
python -m cs2bot.stats.ctplans_figure --before 'runs/main_s*.json' --after 'runs/ct_s*.json'
                                                                             # docs/img/sim_ct_plans.png (the 300-round runs below)
```

**Data.** The 40 annotated matches, 803 rounds that `cs2bot.brain.rounddata` accepts (train 626, val 90, test 87), sampled at 4 Hz (`cs2bot/stats/ctplans_extract.py`, cached per match in `$CS2_PROCESSED/stats/ctplans/`). What a player knows is his own view: his own perception at once (the knowledge rules of `knowledge.py`: frustum + static LOS + smokes; shots within 3000 u / 1000 u suppressed and running footsteps within 1100 u of *him*) and his teammates' perception 0.8125 s later (the callout delay of `comms.json` `call.delay_s`, read by `ctplans_extract.call_delay()`; the sim's `knowledge.js` `view(pid)` applies the same delay); the newer information wins. Every model is fitted on the 30 train matches and scored on val and test (log-likelihood per sample against the constant hazard and against the rule it replaces). Path distances are Dijkstra distances over the nav area graph (`nav.json`, edges = 2-D distances between area centres, both directions) from the site centres (mean train plant position: A (1076, 2514), B (−1530, 2560)); `ctplan.js` builds the same fields (a parity test checks 24 areas within 1 u).

| Mechanism | What the bot does | Measured parameters (`ctplans.json`) |
|---|---|---|
| **Set-up** (`CTPlan.init`, `setups`) | Each round the CT team copies one pro CT round of the train library of its own buy class (the empirical distribution of set-ups and their planned utility, conditioned on what the CTs know of their buy: pistol rounds, then eco / force / full by the team's equipment value): every bot copies one pro CT's *stations* (held areas: every position within ± 2 s within 150 u, held ≥ 1 s, the movement.json hold rule) with the pro's position and view, from the round start until that pro's first own contact (he saw an enemy or was hit) plus the station he went to after it, his first rotation, the plant or his death, and walks to each station along the pro's own path (his positions on the way, kept every 300 u; the bot joins the path at its point nearest to him, since spawns are random, and takes the points in order). The forward info positions (Long doors, Middle, Catwalk, upper tunnel) are stations or path points of the copied pros. The AWPer copies the pro AWPer of the round when it has one; the others are assigned at random (CS2 spawns are random, roles are not tied to them). A scenario with `plan.CT.zones` copies, per bot, a pro whose station at the scenario time is in that zone. | 626 train rounds, 2.0 stations per pro CT (p90 4), 3.3 path points per station (max 32). Conditioning was tested on held-out rounds (log-likelihood of the zone mix at 20 s, val / test): pooled −3.936 / −4.104, **by the CT buy class −3.933 / −4.029**, by buy class × AWP −4.047 / −4.102, by AWP −4.112 / −4.158, by the previous round's winner −3.945 / −4.057, by pistol round −3.928 / −4.156, old `CT_SETUPS` table −5.18 / −5.68 (it covers 31% / 23% of the held-out set-ups). The copied round is also the team's utility plan: the Poisson log-likelihood of the held-out planned throw counts (smokes, flashes, HE, molotovs) is −5.38 / −5.38 by class against −6.30 / −6.53 pooled (train means per round: full 3.14 / 1.43 / 1.65 / 1.93, force 2.16 / 0.45 / 0.92 / 0.14, eco 0.51 / 0.12 / 0.32 / 0.02, pistol 0.58 / 0.18 / 0.11 / 0.02). The class is the only condition that improves both on both splits, so the library is drawn by class (pistol 55, eco 59, force 49, full 463 rounds). Most common zone mixes at 20 s (A long, A site, mid, B): 2-1-0-2 and 2-0-1-2 (46 rounds each), 3-0-0-2 (41), 1-1-1-2 (36). |
| **Leaving a station** (`CTPlan.tick`, `leave`) | At a copied station (within 150 u of it) the bot leaves for his next copied station with the hazard per 0.25 s. His own first contact closes the copied track as it closed the pro's: at most one more station after it. | Logistic hazard on 349,255 train station samples (4,828 leaves; rotations, the plant, death and the round end censor): bias −4.85, log(1 + s held) +0.45, round time −0.03 per 30 s and −0.19 more per 30 s after 30 s, own sighting in the last 2 s +0.52, hit in the last 3 s +0.49, located enemies within 1,500 u (≤ 3 s) −0.01 each, enemy grenades perceived within 1,000 u (3 s) +0.21 each, a teammate killed within 2,000 u (5 s) +0.47, and one term per station place (16 places with ≥ 60 train stations; upper tunnel +0.29, under A +0.01, Pit −0.81, A ramp −0.76). Val / test log-likelihood −0.0813 / −0.0739 against −0.0816 / −0.0743 for place and time only and −0.0827 / −0.0754 constant. Calibration on val / test (deciles of the predicted hazard): it under-predicts the observed rate by about 0.4 points per 0.25 s in the middle deciles (3rd-8th: predicted 0.9-1.7%, observed 1.3-2.2%) and over-predicts the top decile (3.3% against 2.8%) (Known gaps). |
| **Rotation** (`CTPlan.tick`, `rotation`) | A CT holding an area before the plant (the pros' population: any held area of the round, not only the copied stations; online: his positions of the last 2 s within 150 u, the past half of the pros' ± 2 s hold rule) starts toward the farther site (path distance) with the hazard per 0.25 s, from what he has been told; he goes to a pro rotation destination of that site (the first station pros held there after rotating, 153 for A, 68 for B). Who rotates emerges from each CT's own hazard; there is no team count, threshold or delay. The first rotation toward a site still triggers the CT delay smoke (hand-set, see Known gaps). | Event (pros and bots): he leaves a station and reaches the target site (path distance < 1,000 u) within 25 s, or dies on the way after the distance fell by ≥ 1,000 u without rising > 300 u. Logistic hazard on 417,766 train samples (635 rotations): bias −2.94; enemies located on the target side (nearer the target site than the other, < 2,000 u from it) +0.70 each if ≤ 3 s old, +0.52 if 3-10 s; on his own side −0.24 / −0.20; elsewhere ≤ 3 s +0.21; teammates killed on the target side in 5 s +0.54 (own side +0.11); enemy grenades perceived on the target side in 5 s +0.37 (own side +0.11); the bomb carrier seen on the target side in 10 s +0.30; −0.22 per CT and −0.20 per T alive; +0.17 per teammate at the target site and +0.15 at his own (< 1,000 u); −1.19 per 30 s until 30 s and −0.08 per 30 s after (+1.11 from 30 s on); −0.50 per km of his own path distance to the target. Val / test log-likelihood −0.0131 / −0.0112 against −0.0137 / −0.0118 for the old score rule (as a hazard: a logistic on its three thresholds, fitted on train) and −0.0142 / −0.0123 constant; calibrated in deciles (the top decile predicts 0.6%, observed 0.9%). |
| **Retake staging** (`CTPlan.staging`, `postplant.staging`) | When the bomb is planted each CT copies the staging of the pro retaker (same site) whose position at the plant was nearest: the last area that pro held 500-2,500 u from the bomb before he reached it (or died within 1,500 u of it); when that pro held none, he went straight in, and the bot pushes the bomb at once. Going in is measured since the post-plant pass (`postplant.js`, section "Post-plant, retake and defuse"). | 545 pro retakers (train): 272 staged, 273 went straight in. |
| **Saves and escapes** (`saveSpot`, `postplant.saves`, `.escapes`) | A saving CT runs to the end position of the pro saver whose position at the plant was nearest to his own position at the plant (recorded when the retake starts, whenever he later decides to save); a T leaving the blast (last 7 s) to the end position of the nearest pro escape (position 7 s before the explosion). Replaces the six hand-picked anchors and the distance score. Since the post-plant pass both are `postplant.json` copies (the CT saver keyed on where he begins to save, k = 30; the T's escape by the measured departure hazard), which score better on val + test (section "Post-plant, retake and defuse"). | CT savers (alive at the end of a lost round, never within 1,200 u of the bomb): A 54, B 86. T escapes (alive at the explosion): A 159, B 201. |
| **Regroup** | Removed. Numbers enter each CT's rotation hazard (CTs and Ts alive, teammates at each site), so moves under a man advantage come from the same measured hazard. | (rotation hazard) |
| **Reactive throws** (`throws.js` `reactiveTarget`, `reactiveP`) | Each free player holding a flash, HE or molotov considers the enemy he would throw at (the freshest he located, ≤ 5 s, 200-2,500 u away) and throws with the measured hazard per 0.25 s, before and after the plant: along a measured lineup landing within the kind's reactive radius of that enemy from where he stands, else directly (line of sight, 300-1,300 u); a flash pops 70% of the way, 140 u up. | Reactive = the throw lands within the radius of an enemy the thrower located; the radius per kind maximises the excess over a control (the same thrower's knowledge at a random time of the round, train): HE 600 u (45.1% of HE land that close against 21.6% control), molotov 800 u (41.9 / 28.2%), flash 1,200 u (54.3 / 37.8%). Logistic hazards (train: flash 2,044 throws in 470,388 samples, HE 858 / 213,238, molotov 1,133 / 332,522) on distance (km, km²), log(1 + age), seen or heard, other located enemies within 500 u of that enemy, own sighting now, side, bomb planted, round time, alive counts, the team's grenades within 600 u of that enemy in the last 10 s, own throw in the last 3 s. Val / test log-likelihood: flash −0.0283 / −0.0255 against −0.0289 / −0.0262 constant, HE −0.0207 / −0.0198 against −0.0218 / −0.0209, molotov −0.0213 / −0.0184 against −0.0222 / −0.0186. |
| **Planned throws** (`utility.js initRound`, `throws.js drawLineups`) | CT: the copied pro round's planned throws (not reactive, before the plant), each by the bot who copies its thrower (or, if he lacks the grenade, a teammate near the pro's release point), at the pro's release time, to the pro's lineup or landing point. T: each lineup is drawn once per round with the share of train rounds of the T buy class and the plan's site in which it was thrown not reactively; release time from the pro release times, for execute lineups relative to the team's arrival on the site (when that timing is tighter than the absolute one). | CT library: per round 2.59 smokes, 1.12 flashes, 1.33 HE, 1.44 incendiaries (626 rounds, 95% on a `utility.json` lineup); in the 463 full-buy rounds 3.14 / 1.43 / 1.65 / 1.93. T: 99 lineups (of the 182 `utility.json` lineups of both sides in the block) with shares per buy class (borders 7,450 / 14,400 of team equipment value, the economy.json KDE rule) and plant site, release-time quantiles; 42 with an arrival-relative timing. |
| **Win estimate** (`winProb`, `display.win`) | The team's round-win estimate in the Sandbox thoughts panel: a logistic with one cell per (CTs alive, Ts alive) before and after the plant, HP missing per side, the bomb clock, the round clock, kits (the Ts use the measured 35.9% kit share of CTs at the plant) and the clock × advantage; T = 1 − P(CT). The team's own HP and the HP the enemy has left by the damage it dealt. | 54,033 train samples (every 1 s), val / test log-likelihood −0.511 (old heuristic sigmoid(0.85 Δalive + ΔHP / 250 ± 0.9) −0.523, constant −0.693), Brier 0.175 (0.178). |
| **Survive** (`survive`, `display.survive`) | P(alive in 5 s) in the thoughts panel (the brain's survive label): 1 − a logistic of dying within 5 s on what he knows. | Log-odds of dying within 5 s: own sighting now +1.88, located enemies within 1,500 u (≤ 3 s) +0.33 each, −0.86 per km to the nearest located enemy, HP −1.02 per 100, armor −0.41, teammates alive −0.42 each; 424,800 train samples, val / test log-likelihood −0.177 against −0.223 constant, Brier 0.047 against 0.055. The old exposure heuristic (0.7 / 0.3 / 0.08 × (1 − P_duel)) is gone. |

**Proxies.** Each bot reads his own view (`knowledge.js` `view(pid)`: his perception at once, his teammates' calls after the measured 0.8125 s), as the hazards were fitted. (1) The CT buy class comes from the team's equipment value with the measured borders, and the first round of a match half (the round index, `match.js`) is the pistol class, as in the measurement; a single scenario carries no round index, so `pistol_round` copies eco rounds. (2) A rotating CT goes to a pro rotation destination of the site drawn from all of them (153 for A, 68 for B), not from those of pros who started where he is.

Definitions shared by pros and bots (event definitions, not probabilities): the 150 u / ± 2 s station rule (online in the sim, for the rotation population: the past 2 s); the rotation event (1,000 u site radius, 25 s, 1,000 u / 300 u); "on a site's side" (nearer that site, < 2,000 u); info ages 3 / 10 s, 2 s own sighting, 3 s hit, 5 s deaths and grenades; the 5 s located window and the 200-2,500 u throw band; the 500-2,500 u staging band and 600 u "at the bomb"; the lineup assignment (nearest centre within the cluster radius, |dz| < 200); the 300 u spacing of path points and the 150 u radius at which a path point counts as passed; the weight 2 of height differences in the nearest-pro copies (staging, saves, escapes). The 25 s rotation window, 1,000 u radius and 2,000 u side limit were chosen once and not tuned.

Checks of the mechanism against the data (`leave.post_contact`, `validation`): of the 557 train tracks that the station after the pro's own first contact closes, the contact came at his first station in 50%, and that last station is within 300 u of an earlier station of the track in 9.3% (so the copy goes on to it instead of "falling back to where he came from"). Pros rotate 1.02 times per round (58% of rounds), starting at p25 / p50 / p75 21 / 41 / 67 s; 39% of rotations start before the rotator was told about any T on that side; the others p25 / p50 / p75 5.5 / 15.0 / 30.2 s after that first information (rounds where both teams bought fully: 1.08 per round, 61%, 27 / 52 / 73 s, 35%, 8.2 / 20.8 / 36.5 s). In the 463 full-buy CT train rounds 56% / 37% / 24% have a CT at Long doors / Catwalk / Middle inside the copied window (round start to the leave of the last copied station), and 44% / 20% / 7% a station there (a one-off check on the extraction cache): most info positions are passed on the way, which is why the bot walks the pro's path.

### Validation: CT plan layer, bots against pros

![CT plan layer: pros vs bots](img/sim_ct_plans.png)

The figure: top, CT positions at 20-45 s (pros, bots before, bots after) and the correlation of every CT position heatmap phase with the pros'; bottom, the calibration of the fitted hazards on val / test (deciles of the predicted hazard per 0.25 s against the observed rate), rotation timing (pros in full-buy rounds and bots before / after with the same definition, `ctmetrics.js`), grenades per round with HE damage and enemies blinded per flash.

`full_round_rifles`, rules against rules, 300 rounds each, seeds 1-300 in three chunks of 100 (`node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --seed <1 | 101 | 201> --no-labels --quiet --out runs/ct_s<seed>.json`; ± = standard error over the three chunks, the rest pooled). "Before" = main at `e59f346` (PR #25 merged: the aim follow-up with the trigger on target, smooth tracking and measured pulls, stops and strafes, on top of the T plans copied from pro rounds, the economy, the measured decisions, callouts and saves), run in a detached worktree with `ctmetrics.js` attached as a passive recorder (main has no CT plan layer; the recorder draws no random numbers, and the before column reproduces main's published 300-round numbers: T 46.3%, plants 45.7%, exploded / defused / time-outs 18.0 / 7.0 / 25.7%, kills 6.65, shots per kill 20.0). "After" = this branch merged with it (the committed `sim_rules.json`, seeds 1-100 with labels on, gives exactly the after chunk of seeds 1-100). Main has no reactive-throw count. Pro: the runner's references (full-buy rounds of `pro_reference.json`, `utility.json`, the first-contact places of `movement.json`), the trades of `comms.json` (all rounds), and from `ctplans.json` `validation.full_buy` (rounds where both teams bought fully, 442) the rotations, the reactive throws and the CT reach (the `combat.json` times definition).

| Measure | Pro | Before | After |
|---|---|---|---|
| T win | 50.8% | 46.3% ± 2.8 | 55.0% ± 0.0 (55 / 55 / 55% on the chunks) |
| Plant rate; share on A | 56.9% / 58.0% | 45.7% / 58.9% | 47.0% / 55.8% |
| Round end: `ct_killed` / `t_killed` | 31.0% / 32.4% | 28.3% / 21.0% | 35.7% / 17.3% |
| Round end: `bomb_exploded` / `bomb_defused` / `time_ran_out` | 19.8% / 11.3% / 5.5% | 18.0% / 7.0% / 25.7% | 19.3% / 5.3% / 22.3% |
| Duration mean / plant time p50 (s) | 95.3 / 84.3 | 108.1 / 90.5 | 105.2 / 85.2 |
| Kills per round | 6.69 | 6.65 ± 0.06 | 6.83 ± 0.12 |
| First kill p50 (s) | 25.2 | 26.7 | 26.0 |
| Deaths per round before the plant, T / CT | 3.02 / 2.42 | 2.73 / 2.93 | 2.60 / 3.08 |
| Deaths after the plant per round, T / CT | 0.55 / 0.70 | 0.52 / 0.47 | 0.60 / 0.55 |
| Deaths after the plant per plant, T / CT | 0.97 / 1.23 | 1.15 / 1.02 | 1.28 / 1.18 |
| Deaths traded within 5 s (the killer is killed by a teammate of the victim; `comms.json` definition), T / CT victims | 24.1% / 20.5% | 18.9% / 9.5% | 19.4% / 10.4% |
| First contact (any player) p25 / p50 (s) | 9.1 / 13.8 | 12.2 / 15.8 | 13.1 / 20.5 |
| CT first contacts at Long doors / Middle / Catwalk / B site / Long A / mid doors | 0.04 / 0.04 / 0.06 / 0.15 / 0.22 / 0.26 | 0.06 / 0.07 / 0.03 / 0.27 / 0.17 / 0.27 | 0.12 / 0.03 / 0.09 / 0.13 / 0.18 / 0.30 |
| T first contacts at Long doors / upper tunnel / top of mid / outside long / lower tunnel | 0.23 / 0.14 / 0.26 / 0.05 / 0.06 | 0.22 / 0.30 / 0.27 / 0.02 / 0.07 | 0.26 / 0.14 / 0.27 / 0.04 / 0.05 |
| CT reach shares: Long doors / Middle / Catwalk / upper tunnel / short stairs / A site | 0.69 / 0.61 / 0.57 / 0.39 / 0.67 / 0.61 | 0.65 / 0.39 / 0.51 / 0.49 / 0.72 / 0.50 | 0.49 / 0.32 / 0.44 / 0.31 / 0.57 / 0.48 |
| CT reach shares: lower tunnel / top of mid / outside long / Pit | 0.38 / 0.37 / 0.37 / 0.37 | 0.11 / 0.09 / 0.04 / 0.06 | 0.13 / 0.14 / 0.07 / 0.14 |
| CT reach shares: mean absolute error over the 23 places pros reach in ≥ 5% of rounds | - | 0.112 ± 0.004 | 0.125 ± 0.003 |
| CT position heatmap r with pros, 0-20 / 20-45 / 45-75 / 75 s + / after the plant | - | 0.909 / 0.820 / 0.727 / 0.663 / 0.431 | 0.961 / 0.904 / 0.893 / 0.835 / 0.622 |
| T position heatmap r with pros, 0-20 / 20-45 / 45-75 / 75 s + / after the plant | - | 0.939 / 0.781 / 0.794 / 0.775 / 0.824 | 0.944 / 0.818 / 0.821 / 0.763 / 0.838 |
| Death / kill heatmap r, CT deaths / CT kills / T deaths / T kills | - | 0.755 / 0.681 / 0.738 / 0.686 | 0.750 / 0.681 / 0.704 / 0.701 |
| CT rotations per round | 1.08 | 0.51 ± 0.08 | 0.67 ± 0.08 |
| Rounds with a CT rotation | 61.1% | 34.0% | 41.3% |
| Rotation start p50 (s) | 51.8 | 48.7 | 54.8 |
| Rotation start after the first information on that side p25 / p50 (s) | 8.2 / 20.8 | 8.8 / 17.8 | 12.1 / 26.2 |
| Rotations before any information on that side | 35.4% | 44.7% | 40.6% |
| T grenades per round: smoke / flash / HE / molotov | 3.54 / 5.33 / 0.87 / 2.70 | 2.39 / 3.06 / 0.70 / 2.85 | 3.04 / 3.42 / 0.54 / 1.79 |
| T reactive throws per round: flash / HE / molotov | 2.71 / 0.39 / 1.19 | - | 2.14 / 0.38 / 1.30 |
| T HE / fire damage to enemies per round | 5.4 / 8.0 | 4.2 / 5.7 | 4.9 / 3.4 |
| T enemies blinded per flash | 0.87 | 0.50 | 0.79 |
| CT grenades per round: smoke / flash / HE / molotov | 3.59 / 3.27 / 2.99 / 3.24 | 2.52 / 1.39 / 2.75 / 3.41 | 2.37 / 1.85 / 2.00 / 2.28 |
| CT reactive throws per round: flash / HE / molotov | 1.56 / 1.17 / 1.06 | - | 0.79 / 0.92 / 0.84 |
| CT HE / fire damage to enemies per round | 21.6 / 6.8 | 23.9 / 3.7 | 16.8 / 2.8 |
| CT enemies blinded per flash | 0.74 | 0.23 | 0.57 |
| Reaction p50 (ms) / already aimed at the appearance | 297 / 0.653 | 375 / 0.563 | 375 / 0.571 |
| Shots per kill / rifle headshot kills | 16.7 / 54.0% | 20.0 / 48.9% | 20.5 / 49.0% |
| Still / walk / run share | 0.195 / 0.228 / 0.476 | 0.308 / 0.269 / 0.356 | 0.312 / 0.265 / 0.357 |
| Runner cost (ms per tick, all recorders, mean of the chunks) | - | 0.344 | 0.358 |

Reading it:

- **Where the CTs are.** The CT position heatmaps correlate with the pros' at r 0.91 / 0.82 / 0.73 / 0.66 / 0.43 before and 0.96 / 0.90 / 0.89 / 0.83 / 0.62 after (0-20 / 20-45 / 45-75 / 75 s + / after the plant). The death and kill maps move by −0.03 (T deaths 0.74 → 0.70) to +0.02 (T kills 0.69 → 0.70), and the T position maps move by −0.01 to +0.04 (they belong to the T plan layer).
- **First contacts.** They move to the pros' places: CT first contacts at B site 0.27 → 0.13 (pro 0.15), Catwalk 0.03 → 0.09 (0.06) and Middle 0.07 → 0.03 (0.04), T first contacts in upper tunnel 0.30 → 0.14 (0.14); Long doors goes the other way (CT 0.06 → 0.12, pro 0.04). Main's heatmap-sampled set-ups put CTs in upper tunnel early, where they met the Ts sooner than pros do. With the pros' set-ups the first contact comes later (p50 15.8 → 20.5 s, pro 13.8 s): the early fights pros take at Long doors, top of mid and outside long are still rare, since the copied stations hold and the in-contact choice holds (Known gaps).
- **Info positions and reach.** The reach error over the 23 places rises from 0.112 to 0.125. Upper tunnel moves past the pros' share (0.49 → 0.31, pro 0.39), and the places the old set-ups seldom reached are reached more (top of mid 0.09 → 0.14, Pit 0.06 → 0.14, outside long 0.04 → 0.07, lower tunnel 0.11 → 0.13, against 0.37-0.38). Long doors, Middle, Catwalk and short stairs are reached less (0.49 / 0.32 / 0.44 / 0.57 against 0.69 / 0.61 / 0.57 / 0.67): the copy ends one station after the pro's own first contact, and the repositions, pushes and late places pros reach after it are not copied (Known gaps).
- **Rotations.** 0.51 → 0.67 per round (pros in full-buy rounds 1.08), in 34 → 41% of rounds (61%); start p50 48.7 → 54.8 s (51.8 s); after the rotator's first information on that side p25 / p50 8.8 / 17.8 → 12.1 / 26.2 s (8.2 / 20.8 s). Rotations without information fall 44.7 → 40.6% (pro 35.4%). The count gap is in the execution, not in the hazard: on the code merged with the measured decisions (main `2270655`, seeds 1-30) the hazard started 1.5 rotations per round, but only 14 of 46 reached the site within 25 s: the rotating CTs are in contact (the decision gate) 62% of the time, and the measured in-contact choice, which has no input for the plan, holds 50% of that time. **Known gap, not hacked here:** started rotations stall because the in-contact decision model has no plan input; the plan-aware decisions branch adds it.
- **After the plant.** The CT position heatmap after the plant goes from r 0.43 to 0.62 (staging, saves and straight-in pushes copied from pros). The CTs fight for the bomb more: CT deaths after the plant 0.47 → 0.55 per round (pro 0.70) and per plant 1.02 → 1.18 (1.23); T deaths per plant 1.15 → 1.28 (0.97); explosions 18.0 → 19.3% (19.8%), defuses 7.0 → 5.3% (11.3%). The retake "go" and the defuse rule were still hand-set there; the measured post-plant layer replaces them ("Post-plant, retake and defuse").
- **Grenades.** CT HE damage per round 23.9 → 16.8 (pro 21.6) with fewer HE grenades (2.75 → 2.00 per round, pro 2.99); per CT HE grenade 8.7 → 8.4 damage (pro 7.2). Enemies blinded per flash CT 0.23 → 0.57 (0.74), T 0.50 → 0.79 (0.87). CT smokes / flashes / HE / molotovs per round 2.52 / 1.39 / 2.75 / 3.41 → 2.37 / 1.85 / 2.00 / 2.28 (pro 3.59 / 3.27 / 2.99 / 3.24); T 2.39 / 3.06 / 0.70 / 2.85 → 3.04 / 3.42 / 0.54 / 1.79 (3.54 / 5.33 / 0.87 / 2.70). Reactive throws per round: T flashes 2.14 (2.71), HE 0.38 (0.39), molotovs 1.30 (1.19); CT flashes 0.79 (1.56), HE 0.92 (1.17), molotovs 0.84 (1.06). There is no budget any more: the counts come from the copied plans, the drawn lineups and the hazard. Planned throws are still dropped when no thrower is in place (Known gaps), which keeps the totals below pros'. Grenade timing is not in the runner summary and is not validated here (the planned CT throws use the copied pro's release time).
- **Round outcomes: the T win rate moves from 46.3 to 55.0%** (pro 50.8%). It is as far from the pros' as before (4.2 against 4.5 points), on the other side, and the difference is about 2 standard errors (binomial, 300 rounds each; 55% on each of the three chunks against 43 / 52 / 44%). On the previous baseline (main `9bf1a87`, before the aim follow-up) the same layer moved it 49.3 → 50.3%. The Ts win more by eliminations (`ct_killed` 28.3 → 35.7%, pro 31.0%) and the CTs fewer (`t_killed` 21.0 → 17.3%, pro 32.4%): CT deaths before the plant rise 2.93 → 3.08 per round (pro 2.42) and T deaths fall 2.73 → 2.60 (3.02). Where (deaths before the plant per round by the victim's place): CT deaths at mid doors rise 0.54 → 0.74 (T deaths there 0.28 → 0.30), and the fights in upper tunnel are rarer (T deaths 0.46 → 0.26, CT deaths 0.26 → 0.15) because the copied set-ups no longer push CTs into upper tunnel early (reach 0.49 → 0.31, pro 0.39). The opening kill is unchanged (CT victims 57.7 → 57.0% of first kills). The positions are copied from pros; who wins the fights from them is decided by the duel, peek and in-contact decision models, and nothing is tuned here to move the outcome back (Known gaps, "CT plan layer"). Plants 45.7 → 47.0% (56.9%), A share of plants 59 → 56% (58%), time-outs 25.7 → 22.3% (5.5%; the decision model's regression without plan input), kills per round 6.65 → 6.83 (6.69). Deaths traded within 5 s: CT victims 9.5 → 10.4% (pro 20.5%), T victims 18.9 → 19.4% (24.1%).
- **Aim and movement.** Reaction p50 375 → 375 ms (pro 297 ms), already aimed at the appearance 0.563 → 0.571 (0.653); on the previous baseline the copied view angles moved the reaction 359 → 328 ms, and with the measured trigger of the aim follow-up it no longer moves. Shots per kill 20.0 → 20.5 (16.7), rifle headshot kills 48.9 → 49.0% (54.0%) and the still / walk / run shares (0.308 / 0.269 / 0.356 → 0.312 / 0.265 / 0.357, pro 0.195 / 0.228 / 0.476) are unchanged within noise: aim and movement are not this layer.
- **Fits.** Every hazard beats the constant on val and test, and the rotation hazard and the win logistic beat the rules they replace (the parameter table above; calibration in the figure).
- **Cost.** The runner costs 0.358 ms per tick against 0.344 on main (the three chunks of each side ran two at a time on a machine shared with other jobs). On the code merged with the measured decisions, `RuleBrain.tick` of both teams cost 0.147 ms per tick against 0.160 ms on main (6 rounds, seeds 700-705, both trees profiled at the same time); the CT plan layer's own share is 0.004 ms.
- **Scorecard** (the committed 100-round rules run, seeds 1-100: T 55%, plants 43%, time-outs 24%; main's seeds 1-100 were a low draw of T wins, 43%): 42 close / 69 off / 32 far of 143 rows, main 42 / 61 / 30 of 133. The ten new CT plan rows: rotation start and start after the first information close, rotations per round and rounds with a rotation far, reactive throws 1 close / 4 off / 1 far (CT flashes). Of the 133 shared rows 19 moved to a better status and 21 to a worse one. Better: T win, CT deaths after the plant, CT first arrival, CT positions 45-75 s, CT kills, T positions 20-45 s, enemies blinded per flash (both sides), T smokes and flashes, T HE damage, the rifle headshot rate, shots per pull, T trades, the time to aim, flash turns, the still stretch at holds. Worse: the elimination split (`ct_killed` close → off, `t_killed` off → far), defuses, T deaths and positions after the plant, the T callout reach, CT HE and molotov counts, T molotovs and fire damage, the first contact (off → far), standing against moving, the crosshair error after a flick, blind durations, the CT thrower blinded by his own flash, and the grenade-reach rows of the reaction pass. The match run: 54 / 53 / 28 of 135 (main 56 / 52 / 27).
- **Earlier comparisons.** On the code merged with the T plans and the economy (before = main `9bf1a87`, the same seeds and recorder): T win 49.3 ± 1.8 → 50.3 ± 2.4%, plants 46.3 → 43.0%, time-outs 28.7 → 29.0%, CT position heatmaps r 0.91 / 0.82 / 0.73 / 0.69 / 0.38 → 0.96 / 0.90 / 0.89 / 0.82 / 0.62, rotations 0.37 → 0.60 per round, CT deaths before the plant 2.92 → 2.98, CT HE damage 23.6 → 17.5 per round, enemies blinded per flash CT 0.24 → 0.55 and T 0.50 → 0.78, reaction p50 359 → 328 ms. On the code merged with the measured decisions (before = main `2270655`, seeds 1-100, 1001-1100, 2001-2100): T win 55.3 ± 0.7 → 54.3 ± 2.6%, plants 48.0 → 42.3%, CT position heatmaps r 0.91 / 0.80 / 0.75 / 0.68 / 0.44 → 0.95 / 0.87 / 0.88 / 0.86 / 0.64, rotations 0.42 → 0.67 per round, CT HE damage 35.9 → 27.4 per round, enemies blinded per flash CT 0.22 → 0.45 and T 0.48 → 0.83. Before the measured decisions (main `1723130`, old intent scores): plants 73.7 → 75.3%, CT reach error 0.119 → 0.077, rotations 0.74 → 1.00 per round. Each merge changed the baseline, so the table above is the one that counts.

### Full matches with the CT plan layer

40 match seeds (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`, `web/data/sim/sim_match.json`; before = main's committed run at `e59f346`, 913 rounds; merged 898 rounds, 1,273 s with 2 workers on the shared machine). In a match the first round of each regulation half copies pro pistol rounds (the round index, as in the measurement); without this branch the pistol round has no CT plan.

| Measure | Main `e59f346` | Merged | Pro |
|---|---|---|---|
| Pistol round T win; pistol winner wins round 2 | 52.5%; 85.0% | 55.0%; 78.8% | 47.9%; 76.7% |
| Round 2 buys, T eco / force / full | 31 / 17 / 51% | 26 / 23 / 51% | 29 / 17 / 54% |
| Round 2 buys, CT eco / force / full | 24 / 30 / 46% | 33 / 23 / 45% | 26 / 23 / 51% |
| T win, first / second half | 52.5 / 50.6% | 50.4 / 53.2% | 49.6 / 51.2% |
| Force against full: win; eco against full | 26.8%; 24.6% | 26.1%; **18.9%** | 30.1%; 12.5% |
| Rounds ending on time (all rounds) | 20.2% | 18.6% | |
| Survivors per lost round, T / CT | 0.85 / 0.58 | 0.81 / **0.35** | 0.10 / 0.60 |
| Team saves per round, T / CT | 0.099 / 0.307 | 0.090 / 0.259 | 0.080 / 0.230 |
| Full-buy rounds: T win / plants / time-outs | 50.4 / 50.4 / 22.4% (522) | 50.9 / **42.0** / 22.9% (507) | 50.8 / 56.9 / 5.5% |
| Rounds per match | 22.8 | 22.5 | 20.4 |
| Scorecard close / off / far, match run (135 rows) | 56 / 52 / 27 | 54 / 53 / 28 | |

- **Better:** eco buys win less often against full buys (24.6 → 18.9%, pro 12.5%), the pistol winner converts round 2 as often as pros (85.0 → 78.8%, pro 76.7%), the CT team saves come down to the pros' rate (0.307 → 0.259 per round, pro 0.230), and the full-buy T win stays at the pros' (50.4 → 50.9%, pro 50.8%).
- **Worse:** in the full-buy rounds of the matches the Ts plant less (50.4 → 42.0%, pro 56.9%; about 2.7 standard errors of the difference), while in the single-round runs above plants do not fall (45.7 → 47.0%). On the previous baseline (main `9bf1a87`) the matches showed the same drop (48.4 → 38.2%), and `tools/tplans_check.mjs` (seeds 1-150) found the Ts step onto a site as often and earlier (P(commit) 0.77 → 0.79, Kaplan-Meier p50 79.3 → 71.1 s, pro 72.4 s) but plant less often after it (plants per commit 0.61 → 0.57): the CTs hold the pros' on-site stations and retake positions. Not diagnosed further; the stall of the Ts' executes in contact (no plan input in the decision model) is the T side's known gap. Fewer CTs survive lost rounds (0.58 → 0.35 per lost round, pro 0.60): the CTs fight for the bomb more after the plant (the copied staging and straight-in pushes; CT deaths after the plant per plant 1.02 → 1.18 in single rounds, pro 1.23), and the only CT save is the team decision of `retake.json`. The pistol round is a little more T-sided (52.5 → 55.0%, pro 47.9%; 80 pistol rounds, a standard error of about 5.6 points, within noise).
- **Unchanged:** the rounds that end on time (20.2 → 18.6%) and the Ts who survive lost rounds (0.85 → 0.81 per lost round, pro 0.10) stay with the decision model's time-out regression.
- **On the previous baseline** (main `9bf1a87`, before the aim follow-up; 923 → 898 rounds): pistol T win 56.3 → 53.8%, force against full 41.7 → 30.5%, eco against full 21.1 → 20.3%, full-buy plants 48.4 → 38.2%, survivors per lost round T 1.01 → 0.93, CT 0.50 → 0.38.

## Post-plant, retake and defuse, measured (`postplant.js`, `postplant.json`)

The owner: "skip the most probability tables that isnt needed and can be done with mesure ments instead of probability" and "do everything that way". Until this pass the rule brain's play after the plant was hand-set: the Ts took `T_hold_post` heatmap spots within 1,300 u of the bomb spaced 220 u, a T more than 1,600 u away held and then returned to arrive 12 s before the explosion, and every T within 1,900 u ran out when 7 s were left; the CTs went when all were within 160 u of their staging point or 900 u of the bomb (or when left < need + 7 s), pushed in walking from 700 u and stopped 220 u short, the kit holder closest to the bomb defused when every T was "accounted for" (known < 5 s old and > 1,500 u away, none seen within 1,100 u in 1.2 s) from 400 u, or was forced at left < need + 4 s; every CT with a flash within 2,200 u flashed in the 2 s after the go (70% / 55% / 85% of the way, 140 u up), a known fire on the bomb was smoked out, the need was straight distance × 1.25 / 225 u/s, and T savers ran to T spawn (−760, −700) ± 300 / 100 u. Each is replaced by a mechanism measured from pro rounds or by a copy of what a pro did in the same situation:

```
python -m cs2bot.stats.build_postplant --jobs 2   # web/data/stats/postplant.json (2 min; the first run extracts the defuse attempts, 1 min)
python -m cs2bot.stats.build_retake --jobs 2      # retake.json with the new need (2.5 min), then
python -m cs2bot.stats.compare_saves --jobs 2     # save_models.json (4.5 min)
node tests/sim_postplant.mjs                                                # 10 tests, about 60 s
node tools/postplant_check.mjs --rounds 150 --seed 1|151 --quiet --out check_s1.json --summary-out run_s1.json [--root <before checkout>]
python -m cs2bot.stats.postplant_figure --before run_b*.json --after run_a*.json \
    --before-check check_b*.json --after-check check_a*.json            # docs/img/sim_postplant.png
```

**Data and shared definitions.** The 435 rounds with a plant of the 40 annotated matches that `cs2bot.brain.rounddata` accepts (train 345, val 45, test 45), from the 4 Hz records of the CT plan layer (`ctplans_extract.py`: positions, HP, kits, grenades, each player's view of every enemy with the measured 0.8125 s call delay), cut at 2 s before the plant (`postplant_extract.py`, cached in `$CS2_PROCESSED/stats/postplant/`). Defuse attempts come from the 64 Hz `use` key: a CT holding `use` alive within 100 u (2-D) and 80 u (height) of the planted bomb, gaps of 2 ticks bridged; the data has `bomb_begindefuse` events in only three matches (26 events), where the attempt starts a median 0.08 s before the event; 98 of 98 `bomb_defused` match an attempt, and their start is taken as the defuse time (5.016 / 10.016 s, `combat.json`) before the defuse. A round's post-plant samples end at the explosion, the defuse or the last CT's death, whichever is first (the records run on to the official end, a median 6.75 s after the last CT's death; 11% of the samples after the plant had no CT alive before this was cut), and the pro deaths and throws after the plant count until then. Every fit uses the 30 train matches; val and test are only reported. Definitions used by both the measurement and `postplant.js`: *left* = the time to the explosion (pros: 41.0 s after the plant event, `combat.json` `bomb.plant_to_explosion_s`; the sim's 40 s timer starts at its plant); *path* = the nav area-graph distance from the bomb (`ctplan.js` `distField`, the field of the CT plan layer); *holding* = alive with every position of the last 2 s within 150 u of the current one (the online half of the movement.json hold rule, `ctplan.js` `holdingHere`); *in* = within 600 u (2-D) of the bomb (`ctplans.json` `postplant.at_bomb`); what a player knows is his view (`knowledge.js` `view(pid)`), the scoreboard, his own team and the bomb as his team knows it.

| Mechanism | What the bot does | Measured parameters (`postplant.json`) |
|---|---|---|
| **Defuse need** (`PostPlant.need`; `speed`) | The team's need = min over living CTs of path / v + 5 s with a kit, 10 s without; it feeds the measured CT save choice (`retake.json`, its slack input) and the urgent move through fires. | v = the retakers' closing speed along the path: path covered / time over the 216 train approaches (a CT leaves a hold ≥ 600 u away and reaches 600 u): **161 u/s** (median per approach 156; val 173, test 168). `retake.json` was refitted with this need and the time to the explosion (`build_retake.py`; 1,165 train / 267 val + test decision points): val + test log-loss 0.358 against 0.634 for the base rate (accuracy 84%); on the same held-out decision points (`compare_saves.py`) the team log-loss is 0.340 against 0.362 with the former need, the per-player behaviour label 0.356 against 0.367. |
| **Staging** (`ctplan.js` `staging`, checked here) | Unchanged: the staging of the pro retaker whose position at the plant was nearest, or straight in. | Val + test retakers (73): the copy's staging lies a median 177 u from the pro's actual staging against 397 u for the former point 850 u before the bomb on his path (p25 / p75 55 / 762 against 194 / 816 u; 15 retakers with a staging in both); "straight in" is predicted right for 49%. |
| **Going in** (`PostPlant.tickCT`; `approach`) | A CT holding an area at least 600 u from the bomb, while his team retakes, leaves for the bomb with the hazard per 0.25 s; a CT whose copied staging is none, or who is within 600 u, is in at once. Who goes and when emerges per CT; there is no team "go". | Population: a CT alive after the plant, holding ≥ 600 u from the bomb, while the save label of `build_retake.py` at the latest decision point is RETAKE. Event: he leaves the hold and reaches 600 u (or dies on the way after the path distance fell by 300 u) before holding again. Logistic hazard on 14,777 train samples (237 events): bias −1.34, time left −0.13 per 10 s, slack −0.14 per 10 s and +1.81 per 10 s of negative slack (too late: they do not go), CTs alive +0.14 each, Ts alive −0.39 each, no T alive +0.66, teammates in +0.09 each, teammates holding −0.14 each, Ts he knows within 1,500 u of the bomb (≤ 3 s) −0.05 each, log(1 + age of the freshest such information) −0.07, Ts unaccounted (no information ≤ 5 s) −0.08 each, his path −0.62 per km, own sighting in 2 s +0.17, hit in 3 s −0.14. Val / test log-likelihood −0.0835 / −0.1047 against −0.0944 / −0.1186 constant and −0.0935 / −0.1178 for the former go rule (as a hazard on its indicator, fitted on train); calibrated in deciles (top decile 7.2% predicted, 8.7% observed). |
| **After going in** (`after_entry`) | A CT who goes in and does not go for the bomb holds the spot the pro retaker whose approach started nearest held after going in (his first hold, ≥ 1 s, within 1,200 u of the bomb), with its view. Replaces the 220 u stop and the 700 u walk (walk or run is the gait's, `gait.js`). | 80 train retakers (A 45, B 35); their spots lie p10 / p50 / p90 50 / 236 / 477 u from the bomb. |
| **Who goes for the bomb** (`_chooseDefuser`; `defuser`) | When the first CT comes within 600 u (or at the plant if one is there), the team draws the CT who goes for the bomb from a conditional logit over the living CTs; again when he dies. | The first attempt of 71 train / val / test rounds with ≥ 2 candidates (CTs alive at that moment and at the attempt). Inputs chosen by the train leave-one-match-out log-likelihood: path alone (−0.809; kit −0.998, kit + path −0.824, all three −0.847; uniform −0.986): weight −1.31 per km. On the 16 val + test rounds it scores −1.116 against −1.014 for a uniform draw and −1.037 for the former kit-then-closest rule (too few rounds to separate them; Known gaps). Pros (these 71 rounds): the closest CT defused in 54%, the kit holder in 62% of the 21 rounds where only some CTs had kits. |
| **Defuse start** (`tickCT`; `defuse`) | A CT within 200 u of the bomb starts defusing with the hazard per 0.25 s; then he defuses until done or dead (98 of the 116 pro attempts that were not taps or a teammate's ran to the end). A start is a tap with the fitted share, released after a tap duration drawn from the pros' (p10 / p50 / p90 0.07 / 0.14 / 0.67 s). | Population: a CT alive within 200 u (2-D) of the bomb, not defusing, before a completed defuse (120 u missed the sample before 17% of the starts). Event: an attempt starts within 0.25 s. 163 attempts: 98 completed, 35 taps (released < 1 s, alive), 11 released later, 12 a teammate's simultaneous press, 5 killed, 2 exploded. Logistic hazard on 2,325 train samples (114 starts): bias −1.27, time left −0.70 per 10 s, his slack (left − his defuse time) +0.49 per 10 s and +4.09 per 10 s of negative slack, kit −0.16, CTs alive −0.44, Ts alive −0.40, no T alive −0.51, Ts known within 1,500 u of the bomb (≤ 3 s) −0.62 each, log(1 + freshest age) −0.48, nearest known T to the bomb +1.09 per km, Ts unaccounted −1.27 each, teammates in (cover) +0.46 each, own sighting −0.57, hit +0.06. Val / test −0.2299 / −0.2340 against −0.2945 / −0.2695 constant and −0.2435 / −0.2506 for the former rule (clear or forced, within 400 u). Taps: logistic on [1, no T alive, Ts known near the bomb] (0.40, −2.92, 0.17; 23 of 108 train starts): val + test −0.606 against −0.607 constant (9 taps in 32 starts; kept because it follows the physical case: no tap without a T alive). The time left at the start of the completed defuses (train p10 / p50 / p90 10.5 / 21.0 / 32.4 s) is a check, not an input. |
| **T post-plant positions** (`PostPlant.initT`, `planT`; `t_post`) | At the plant each T copies the track of one of the 10 pro Ts of the bomb's site whose position at the plant was nearest (uniform draw): his holds after the plant (position, view, the times since the plant), until that pro's last departure (below); he takes each hold at the pro's time and keeps the last one. | 1,146 train pro Ts (A 665, B 481). k chosen on val by the energy score of the copied position against the pro's actual one at +5 / 10 / 20 / 30 s (a proper score for a sampled position; lower is better): k = 1 / 3 / 5 / 10 / 30 → 741 / 591 / 557 / 528 / 537. Test, k = 10: 251 / 376 / 558 / 862 u against 459 / 569 / 655 / 936 u for the former spot rule (`T_hold_post` within 1,300 u weighted v^1.4 / (1 + d / 400)) and 291 / 451 / 642 / 1,006 u for staying where he planted. Conditioning on the T alive count did not help (val). |
| **T leaving** (`tickT`; `t_leave`, `escapes`) | A T holding an area after the plant leaves for good with the hazard per 0.25 s, to the end of the departure of the pro whose departure started nearest; a CT known on the bomb (a defuse seen or heard) still makes the bomb his goal until he has left. | Event (pros and bots): his last departure: he leaves a hold outward for good (never 50 u closer again, at least 400 u farther at the bomb's end). It is known only when the round reaches the explosion or the defuse with him alive: a T who died, and every T of a round the CTs lost first, is censored at that end (a reposition before the round ended is not a departure for good). Logistic hazard on 59,161 train holding samples (164 departures): bias +0.39, time left −2.85 per 10 s, left < 10 s (no defuse without a kit can finish) −0.35, left < 5 s (none can) −2.81, his distance −1.29 per km, a CT he knows on the bomb (≤ 1.5 s, < 140 u) −0.64, CTs he knows near the bomb (≤ 3 s, < 1,500 u) −0.90 each, CTs alive −0.11, Ts alive +0.18, HP +0.10 per 100, the first 5 s after the plant +2.51 (a planter who moves out to a far post-plant spot). Val / test −0.0089 / −0.0106 against −0.0142 / −0.0132 constant and −0.0138 / −0.0130 for the former 7 s rule (10 / 11 departures); calibrated in deciles (top decile 1.9% predicted, 1.5% observed). An input for the escape time from the blast (the radius inside which the game's C4 formula kills him at his HP, minus his distance, over 225 u/s) does not improve val / test (−0.0098 either way): pros are almost never short of it (0.01% of the samples). Pro departures: time left p10 / p25 / p50 / p75 / p90 5.8 / 8.0 / 10.9 / 14.4 / 18.4 s (train). Escape library: 164 train departures (A 69, B 95). |
| **Post-plant throws** (`PostPlant.throws`; `throws`) | Both sides, after the plant: the throws that are not at a located enemy (those are `throws.js`'s reactive hazard) by a hazard per 0.25 s and kind for each free player holding one; it lands where the pro of the same side, kind and site whose release point is nearest threw it, if that release point is within 700 u (`utility.js`'s lineup reach). Replaces the retake flashes and the smoke on a fire. | Reactive = `ctplans.json`'s definition (lands within the kind's radius of an enemy the thrower located). Train per planted round: T smokes 0.28, flashes 0.13 (+0.17 reactive), HE 0.04 (+0.08), molotovs 0.09 (+0.11); CT smokes 0.15, flashes 0.05 (+0.21 reactive), HE 0.04 (+0.13), incendiaries 0.05 (+0.10). Inputs per kind by the train leave-one-match-out log-likelihood: smoke (76 train events) and molotov (22): bias, side, time since the plant, his distance to the bomb; flash (36) and HE (11): constant. Smoke: val + test −0.0157 against −0.0164 constant (14 events); flash, HE, molotov have 0-1 held-out events. Pros never smoked out a T fire on the bomb (0 of 13 T molotovs within 300 u of it; 1 of 65 CT post-plant smokes landed on a burning T molotov), so that rule is gone without a replacement. |
| **Savers** (`tSaveSpot`, `ctSaveSpot`; `t_save`, `ct_save`) | A T saving before the plant (`retake.json` `t_model`) and a CT saving after it (`retake.json` model, or his own fall back when the retake is lost) go to the last position of one of the k pro savers whose position when they began to save was nearest to his position now (uniform draw). | T: the Ts alive at the first SAVE decision point of `build_retake.py` (85 train, 19 val + test), k = 5 by the train leave-one-match-out energy score; val + test energy score 554 u against 2,178 u for the T spawn box (−760, −700) ± 300 / 100 u. CT: savers by the `ctplans.json` definition (alive at the end of a round lost to the explosion or the clock, never within 1,200 u of the bomb after the plant; 148 train, 20 val + test), keyed on their position when their team's label turned to SAVE, their destination = their position at the round's end, k = 30: 787 u against 1,904 u for `ctplans.json`'s copy keyed on the position at the plant and 1,766 u for the former anchors. |

**Proxies and choices that are not measurements.** The hold rule (2 s, 150 u), "in" (600 u), the defuse population (200 u), the approach event (reach 600 u, or die after the path fell by 300 u), the last-departure event (never 50 u closer, ≥ 400 u farther), the after-entry window (1,200 u) and the tap length (< 1 s) are event definitions shared by pros and bots, chosen once and not tuned. The weight 2 of height differences in the nearest-pro copies is the CT plan layer's. A defuse, once started, is kept until done or death (no measured abort; Known gaps). The urgent move through known fires for a retaking CT (left < need + 2 s) and the Ts' stop-the-defuse push (a CT known < 1.5 s old within 140 u of the bomb) remain hand-set triggers (Known gaps). The forced defuse intent of a CT whose start hazard fired is the commitment of that measured start, not a clock rule.

**No wallhack.** `tests/sim_postplant.mjs` proxies every enemy player during the brains' ticks after the plant (b_retake_2v3 seeds 1-2, the planted full rounds seeds 2 and 7): every read of an enemy's position, HP, weapon or defuse state happened while his team saw him (17,920 brain ticks after the plant, 334 reads); the one-defuser rule reads only the own team's `defusing`.

### Validation: post-plant, bots against pros

**After merging with the plan-aware decisions (main `029df54`, PR #27), with the review fixes.** `full_round_rifles`, rules against rules, 300 rounds each, seeds 1-300 in three chunks of 100 (`node tools/postplant_check.mjs --rounds 100 --seed 1|101|201 --summary-out ...`, 2 workers; ± = standard error over the chunks, the rest pooled; the runner's reaction, aim, shots and gait rows are the mean of the chunks). "Before" = main `029df54` (the plan-aware decisions on the CT plan layer, the T plans and the aim follow-up; run in a detached worktree of it): it reproduces main's published numbers exactly (T 58.0%, plants 47.0%, exploded / defused / time-outs 13.7 / 5.0 / 13.0%, kills 6.94). "After" = this branch merged with it, with the hold history kept from the round's start (review finding: `holding()` was false for the first 2 s after the plant, so the approach and T leave hazards could not fire then) and the path fallback of the fit. Before the plant the rounds are the same (the same 141 plants in 300 rounds, the same alive counts at them, the same commits). Pro: as below.

| Measure | Pro | Before (main `029df54`) | After (merged) |
|---|---|---|---|
| T win | 50.8% | 58.0 ± 1.7% | 57.7 ± 1.9% |
| Round end: `ct_killed` / `t_killed` | 31.0 / 32.4% | 44.3 / 24.0% | 30.7 / 23.0% |
| Round end: `bomb_exploded` / `bomb_defused` / `time_ran_out` | 19.8 / 11.3 / 5.5% | 13.7 / 5.0 / 13.0% | 27.0 / 6.0 / 13.3% |
| Round-end mix, distance to the pros' (points) | 0 | 20.8 | 15.0 |
| Plant rate; commit (first T on a site) | 56.9%; P(commit) 0.92 | 47.0 ± 2.5%; 77.3% of rounds | the same plants; 77.3% |
| Round duration mean (s) | 95.3 | 95.7 | 98.6 |
| Kills per round | 6.69 | 6.94 ± 0.14 | 6.66 ± 0.07 |
| Deaths per round before the plant, T / CT | 3.02 / 2.42 | 2.65 / 3.03 | 2.65 / 3.05 |
| Deaths per round after the plant, T / CT | 0.55 / 0.70 | 0.61 / 0.65 | 0.47 / 0.49 |
| Deaths traded within 5 s, T / CT victims | 24.1 / 20.5% | 23.9 / 10.4% | 23.1 / 10.9% |
| Reaction p50 / already aimed at the appearance | 297 ms / 0.653 | 385 ms / 0.548 | 375 ms / 0.549 |
| Shots per kill / rifle headshot kills | 16.7 / 54.0% | 19.6 / 45.7% | 19.4 / 46.3% |
| Still / walk / run share of alive time | 0.195 / 0.228 / 0.476 | 0.263 / 0.278 / 0.398 | 0.266 / 0.275 / 0.397 |
| CT rotations per round; rounds with one | 1.08; 61.1% | 0.87; 54.0% | 0.88; 54.0% |
| Position heatmap r with the pros after the plant, T / CT | - | 0.849 / 0.640 | 0.828 / 0.730 |
| Position heatmap r, T 75 s + / CT 75 s + | - | 0.750 / 0.833 | 0.787 / 0.831 |
| *Per planted round (141 bot plants; pros 253 full-buy plants)* | | | |
| Alive at the plant, T / CT | 3.11 / 2.28 | 3.46 / 1.94 | 3.46 / 1.94 |
| Deaths after the plant, T / CT | 0.97 / 1.24 | 1.29 / 1.39 | 1.01 / 1.04 |
| of them in the C4 blast, T / CT | 0.025 / 0.007 (11 T and 3 CT blast deaths in the 436 plants of the 40 matches, all buy types; the hurts come 0.4-0.9 s after `bomb_exploded`) | 0.20 / 0.08 | 0.13 / 0.13 |
| Defused; defuse attempts; taps | 20.2%; 0.32; 0.04 | 10.6%; 0.16; 0.00 | 12.8%; 0.17; 0.03 |
| Time left at the start of a completed defuse, p10 / p25 / p50 / p75 / p90 (s) | 10.4 / 14.9 / 21.8 / 29.7 / 33.0 | 6.5 / 9.1 / 11.3 / 14.2 / 24.1 | 8.5 / 15.1 / 17.1 / 19.5 / 21.2 |
| A CT within 600 u at the plant; never; the team saves (`retake.json`) | 25.5%; 41.7%; - | 0.7%; 49.6%; 63.1% | 0.7%; 58.2%; 64.5% |
| Retake start (first CT within 600 u) after the plant, p10 / p25 / p50 / p75 / p90 (s) | 1.0 / 3.5 / 8.5 / 14.5 / 23.5 | 8.0 / 10.8 / 16.1 / 23.2 / 27.2 | 6.5 / 10.6 / 14.4 / 18.2 / 23.4 |
| T distance to the bomb at the explosion (alive), p10 / p50 / p90 (u), three chunks | 1,364 / 1,884 / 3,148 | 1,088 / 1,284 / 1,514; 1,107 / 1,435 / 1,755; 1,055 / 1,451 / 1,707 | 1,381 / 1,878 / 2,649; 1,299 / 1,713 / 2,399; 1,277 / 1,769 / 2,526 |
| Grenades detonating after the plant, CT flash / HE / molotov / smoke | 0.27 / 0.16 / 0.17 / 0.13 | 0.39 / 0.18 / 0.17 / 0.03 | 0.11 / 0.20 / 0.16 / 0.10 |
| Grenades detonating after the plant, T flash / HE / molotov / smoke | 0.27 / 0.14 / 0.23 / 0.29 | 0.23 / 0.08 / 0.21 / 0.01 | 0.33 / 0.16 / 0.41 / 0.20 |

| Per planted round with a CT alive (141) | Pros (247) | Pros at the bots' alive counts | Before (main `029df54`) | After (merged) |
|---|---|---|---|---|
| The team saves | 46.2% | 59.6% | 63.1% | 64.5% |
| No CT ever within 600 u of the bomb | 41.7% | 57.1% | 49.6% | 58.2% |
| Defused | 20.6% | 11.0% | 10.6% | 12.8% |
| Exploded with a CT alive | 34.4% | 39.8% | 29.1% | 57.4% |
| Every CT dead first | 43.7% | 48.0% | 60.3% | 29.8% |
| T deaths after the plant | 1.00 | 0.82 | 1.29 | 1.01 |
| CT deaths after the plant | 1.27 | 1.07 | 1.39 | 1.04 |

On the merged code the measured post-plant layer moves the round ends toward the pros' (distance 20.8 → 15.0 points): CT eliminations 44.3 → 30.7% (pros 31.0%), kills per round 6.94 → 6.66 (6.69), the CTs' deaths after a plant 1.39 → 1.04 per planted round (pros at the bots' alive counts 1.07), the Ts' 1.29 → 1.01 (0.82), defuses 10.6 → 12.8% of the plants (11.0%), the defuse starts 6 s earlier (time left p50 11.3 → 17.1 s; pros 21.8 s), the retake start 1.7 s earlier (p50 16.1 → 14.4 s; pros 8.5 s), the rounds where no CT ever comes within 600 u to the pros' share at the bots' alive counts (58.2% against 57.1%), the Ts at the explosion farther out (p10 1,055-1,107 → 1,277-1,381 u, pros 1,364 u), the CT position heatmap after the plant (r 0.64 → 0.73), and the CT flashes and the smokes of both sides after the plant. The T win is unchanged (58.0 → 57.7%; the T side wins more than pros for reasons before the plant, section "Plan-aware decisions pass"). What it does not reach is the same as on main `214a174`: the CT savers survive (every CT dead first 29.8% against 48.0% for pros at the bots' alive counts, explosions with a CT alive 57.4% against 39.8%, so `bomb_exploded` 27.0% against 19.8% of all rounds; the T hunt is missing, Known gaps), T molotovs after the plant are high (0.41 against 0.23 per plant). On main the hand-set retake had the opposite error (every CT dead first 60.3%). **Regression: CTs dying in the C4 blast**, 0.08 → 0.13 per plant (pros ≈ 0; 18 CT deaths in 141 plants, 9 of them in three rounds where the whole remaining team died in it). In those rounds the CTs had gone in (approach hazard) and the defuse did not start in time: in one the drawn defuser was the far CT (1,050 u; the path-only conditional logit, Known gaps) while the two others held their copied after-entry spots 220-320 u from the bomb, beyond the 200 u of the defuse population; in one the kit holder, 311 u from the bomb with 10 s left (path field 477 u), walked a route to the bomb on the raised platform about three times as long as the field's (the path field is undirected, as in the measurement, so it counts drop-only links upward; the bots do not jump) and started with 1 s left; in one the last T was alive and in contact, where the measured decision model held the CTs. With no T alive the team save ends (the pros' decision points end there), and nothing measured moves a CT out of the blast once the defuse can no longer be done. Not hand-fixed here; the measured replacement (a CT blast-leave hazard, and the need on the bots' own routes) is sketched in Known gaps. The Ts' blast deaths fall 0.20 → 0.13 per plant.

**Full matches on the merged code** (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`, the committed `web/data/sim/sim_match.json`, 947 rounds, 1,035 s with 2 workers on the shared machine; before = main's committed run on `029df54`, 930 rounds; the runner's recorder covers the rounds where both teams bought fully):

| Measure (40 matches) | Pro | Before (main `029df54`) | After (merged) |
|---|---|---|---|
| Rounds; full-buy rounds recorded; rounds per match | 20.4 per match | 930; 569; 23.3 | 947; 576; 23.7 |
| Full-buy rounds: T win; plant rate | 50.8%; 56.9% | 56.2%; 47.5% | 58.7%; 47.4% |
| Full-buy rounds: `ct_killed` / `t_killed` / `bomb_exploded` / `bomb_defused` / `time_ran_out` | 31.0 / 32.4 / 19.8 / 11.3 / 5.5% | 39.4 / 23.4 / 16.9 / 7.2 / 13.2% | 32.6 / 22.9 / 26.0 / 5.2 / 13.2% |
| Full-buy rounds: kills per round; deaths before the plant T / CT; after the plant T / CT (per round) | 6.69; 3.02 / 2.42; 0.55 / 0.70 | 7.09; 2.76 / 3.16; 0.58 / 0.59 | 6.69; 2.69 / 3.14; 0.39 / 0.48 |
| Full-buy rounds: deaths traded within 5 s, T / CT victims | 24.1% / 20.5% | 22.8% / 11.1% | 23.3% / 9.7% |
| Full-buy rounds: position heatmap r after the plant, T / CT | - | 0.851 / 0.645 | 0.819 / 0.747 |
| Survivors per lost round, T / CT | 0.10 / 0.60 | 0.54 / 0.36 | 0.54 / 0.50 |
| Team saves per round, T / CT | 0.080 / 0.230 | 0.060 / 0.269 | 0.063 / 0.309 |
| T win 1st / 2nd half; pistol T win; pistol winner wins round 2 | 49.6 / 51.2%; 47.9%; 76.7% | 61.5 / 59.6%; 68.8%; 76.3% | 62.3 / 62.8%; 70.0%; 82.5% |
| Force against full: win; eco against full | 30.1%; 12.5% | 29.4%; 15.0% | 36.0%; 13.2% |
| Money at the buy start p50; left at the freeze end p50 | 4,200; 1,200 | 4,450; 1,450 | 4,500; 1,500 |

The matches agree with the 300 rounds: CT eliminations fall to the pros' rate (39.4 → 32.6% of the full-buy rounds, pros 31.0%), kills per round too (7.09 → 6.69, pros 6.69), the CT survivors of lost rounds rise toward the pros' (0.36 → 0.50, pros 0.60) and so do explosions, past the pros' (16.9 → 26.0%, pros 19.8%): the CT savers live, pro savers were hunted (Known gaps). The CT team saves rise above the pros' rate (0.27 → 0.31 per round, pros 0.23): fewer CTs at the plant than pros (the T execute), and with the path need the measured choice saves about as often as pros at the same alive counts. Defuses fall from 7.2 to 5.2% of the full-buy rounds (pros 11.3%; about 1 standard error of the difference). The full-buy T win moves from 56.2 to 58.7% (± 2.1 points each, within one standard error of the difference; single rounds 58.0 → 57.7%); the pistol rounds and the halves stay T-sided as on main (the plan-aware decisions pass).

**The pass as built, on main `214a174`** (before the plan-aware decisions; the numbers in the rest of this section, the scorecard paragraph excepted, are from these runs). `full_round_rifles`, rules against rules, 300 rounds each, seeds 1-300 in two chunks of 150 (`node tools/postplant_check.mjs --rounds 150 --seed 1|151 --summary-out ...`: the rounds of `tools/simulate.mjs --no-labels` with the post-plant metrics of `ppmetrics.js`, the commit and the CT plan metrics; ± = half the difference of the chunks, the rest pooled). "Before" = main `214a174` (PR #26 merged: the CT plan layer on the aim follow-up; run in a detached worktree with the same passive recorders), "after" = this branch merged with it. Before the plant the rounds are the same (the same plants in 141 of 300 rounds, the same alive counts at them); only the T savers' destinations differ. Pro: full-buy rounds of `pro_reference.json` (outcomes, deaths per round), `comms.json` (trades), `ctplans.json` (rotations), `postplant.json` `pro.full_buy` (after the plant, the same definitions; deaths and throws until the round's end).

| Measure | Pro | Before | After |
|---|---|---|---|
| T win | 50.8% | 55.0% ± 2.3 | 54.3% ± 3.0 |
| Round end: `ct_killed` / `t_killed` | 31.0% / 32.4% | 35.7% / 17.4% | 28.0% / 18.0% |
| Round end: `bomb_exploded` / `bomb_defused` / `time_ran_out` | 19.8% / 11.3% / 5.5% | 19.3% / 5.3% / 22.3% | 26.3% / 6.4% / 21.3% |
| Plant rate; on A; plant time p10 / p50 / p90 (s) | 56.9%; 58.0%; 46.9 / 84.3 / 105.9 | 47.0%; 56.0%; 59.6-60.1 / 81.6-84.5 / 105.8-111.8 (chunks) | the same plants |
| Commit (first T on a site) | P(commit) 0.92 (full class, Kaplan-Meier) | 69.4% of rounds | 69.4% |
| Kills per round | 6.69 | 6.83 ± 0.13 | 6.56 ± 0.06 |
| Deaths per round before the plant, T / CT | 3.02 / 2.42 | 2.60 / 3.08 | 2.61 / 3.08 |
| Deaths per round after the plant, T / CT | 0.55 / 0.70 | 0.60 / 0.55 | 0.45 / 0.41 |
| Deaths traded within 5 s, T / CT victims | 24.1% / 20.5% | 19.4% / 10.4% | 19.7% / 9.5% |
| CT rotations per round; rounds with one | 1.08; 61.1% | 0.67; 41.4% | 0.66; 42.0% |
| Position heatmap r with the pros after the plant, T / CT | - | 0.838 / 0.618 | 0.821 / 0.709 |
| Position heatmap r before the plant, T 0-20 / 20-45 / 45-75 / 75 s + | - | 0.944 / 0.817 / 0.821 / 0.760 | 0.944 / 0.817 / 0.821 / 0.773 |
| Position heatmap r before the plant, CT 0-20 / 20-45 / 45-75 / 75 s + | - | 0.961 / 0.904 / 0.893 / 0.836 | 0.961 / 0.904 / 0.893 / 0.839 |
| Death / kill heatmap r, CT deaths / CT kills / T deaths / T kills | - | 0.749 / 0.685 / 0.704 / 0.701 | 0.747 / 0.700 / 0.712 / 0.704 |
| *Per planted round (141 bot plants; pros 253 full-buy plants)* | | | |
| Alive at the plant, T / CT | 3.11 / 2.28 | 3.41 / 1.92 | 3.41 / 1.92 |
| Deaths after the plant, T / CT | 0.97 / 1.24 | 1.28 / 1.18 | 0.96 / 0.87 |
| of them in the C4 blast, T / CT | 0.025 / 0.007 (11 T and 3 CT blast deaths in the 436 plants of the 40 matches, all buy types; the hurts come 0.4-0.9 s after `bomb_exploded`) | 0.29 / 0.11 | 0.22 / 0.07 |
| Defused; defuse attempts; taps | 20.2%; 0.32; 0.04 | 11.3%; 0.24; 0.03 | 13.5%; 0.21; 0.06 |
| Time left at the start of a completed defuse, p10 / p25 / p50 / p75 / p90 (s) | 10.4 / 14.9 / 21.8 / 29.7 / 33.0 | 11.2 / 14.4 / 20.5 / 24.0 / 27.5 | 7.0 / 9.8 / 14.5 / 16.0 / 18.7 |
| Rounds with a CT alive: a CT within 600 u at the plant; never; the team saves (`retake.json`) | 25.5%; 41.7%; - | 1.4%; 55.3%; 53.9% | 1.4%; 64.5%; 61.0% |
| Retake start (first CT within 600 u) after the plant, p10 / p25 / p50 / p75 / p90 (s) | 1.0 / 3.5 / 8.5 / 14.5 / 23.5 | 7.6 / 11.8 / 19.9 / 26.3 / 31.3 | 7.8 / 11.9 / 16.5 / 21.4 / 26.6 |
| T distance to the bomb at the explosion (alive), p10 / p50 / p90 (u) | 1,364 / 1,884 / 3,148 | 1,068 / 1,357 / 1,825 and 952 / 1,367 / 1,623 (chunks) | 1,235 / 1,648 / 2,377 and 1,232 / 1,692 / 2,315 |
| Grenades detonating after the plant, CT flash / HE / molotov / smoke | 0.27 / 0.16 / 0.17 / 0.13 | 0.41 / 0.15 / 0.09 / 0.03 | 0.14 / 0.16 / 0.13 / 0.11 |
| Grenades detonating after the plant, T flash / HE / molotov / smoke | 0.27 / 0.14 / 0.23 / 0.29 | 0.21 / 0.08 / 0.26 / 0.01 | 0.31 / 0.11 / 0.40 / 0.24 |

**The pros at the bots' alive counts.** The bots come to the plant with fewer CTs and more Ts than pros (3.41 / 1.92 against 3.11 / 2.28 in the rounds with a CT alive), and what pros do after the plant depends on those numbers, so `postplant.json` keeps the pro outcomes by the alive counts at the plant (`pro.full_buy.by_alive`, cells "CTs-Ts") and `postplant_check.mjs` reweights them to a run's own counts (`ppmetrics.js` `reweightedComparison`; a cell with fewer than 3 pro rounds pools the rounds with the same CT count). Planted rounds with a CT alive (141 bot rounds):

| Per planted round with a CT alive | Pros (247) | Pros at the bots' alive counts | Before | After |
|---|---|---|---|---|
| The team saves (pros: the `build_retake.py` label at any decision point; bots: `retake.json` chose save) | 46.2% | 60.3% | 53.9% | 61.0% |
| No CT ever within 600 u of the bomb | 41.7% | 57.6% | 55.3% | 64.5% |
| Defused | 20.6% | 11.6% | 11.3% | 13.5% |
| Exploded with a CT alive | 34.4% | 38.2% | 41.1% | 56.0% |
| Every CT dead first | 43.7% | 49.2% | 47.5% | 30.5% |
| T deaths after the plant | 1.00 | 0.79 | 1.28 | 0.96 |
| CT deaths after the plant | 1.27 | 1.06 | 1.18 | 0.87 |

What the pass changes: the CTs now save about as often as pros did at the same alive counts (61.0% against 60.3%; the refitted `retake.json` with the path need), defuse a little more often than pros at those counts (13.5% against 11.6%; before 11.3%), and the Ts' deaths after the plant fall from 1.28 to 0.96 (pros at those counts 0.79): fewer die in the blast (0.29 → 0.22 per plant; the Ts at the explosion stand p10 1,232-1,235 u from it instead of 952-1,068, pros 1,364) and fewer in the forced retakes. What it does not reach: the bots' savers survive (every CT dead first 30.5% against 49.2%, CT deaths 0.87 against 1.06, explosions 56.0% against 38.2%): pro Ts hunt down savers, and in the rounds pros' label calls SAVE every CT still died first in 40% (reweighted to the bots' alive counts; bots' saving teams 20%); the bots' Ts after the plant copy pro holds and leave by the hazard, and nothing in the post-plant layer sends them after a known saver (Known gaps). The former hand-set retake sent the CTs in and so came closer on these three rows by losing more CTs (before: 47.5% / 1.18 / 41.1%). The CT savers now shoot as pros' savers did (`ct_save.fire_check`: pro savers more than 1,200 u from the bomb fired within 0.5 s of 69.6% (train) / 72.8% (val + test) of their own sightings of a T, retakers 75.0% / 66.2%) instead of holding fire unless shot; on these 300 rounds that moved no row by more than 1 point (with the former hold fire: save 60.3%, T deaths 0.98, every CT dead first 30.5%), so the savers' survival comes from where they are, not from their trigger. The defuses start later than pros' (time left p50 14.5 s against 21.8 s): pros' retakes start within 600 u at the plant in a quarter of the rounds and within 8.5 s (p50), the bots' at 16.5 s (p50), after the staging and the approach hazard (no bot CT is within 600 u of the bomb at the plant; pros 25.5%). The post-plant grenades come closer to the pros' on CT flashes (0.41 → 0.14 per plant, pros 0.27, the former rule flashed after every go), CT smokes (0.03 → 0.11, pros 0.13) and T smokes (0.01 → 0.24, pros 0.29); T molotovs are high (0.40 against 0.23; the reactive hazard of `throws.js` adds 0.11 per plant in pros).

**Full matches** (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`; before = main `214a174` in its detached worktree, after = this branch; the runner's recorder covers the rounds where both teams bought fully):

| Measure (40 matches) | Pro | Before | After |
|---|---|---|---|
| Rounds; full-buy rounds recorded | 20.4 per match | 898; 507 | 902; 535 |
| Full-buy rounds: T win; plant rate | 50.8%; 56.9% | 50.9%; 42.0% | 52.7%; 40.6% |
| Full-buy rounds: `ct_killed` / `t_killed` / `bomb_exploded` / `bomb_defused` / `time_ran_out` | 31.0 / 32.4 / 19.8 / 11.3 / 5.5% | 36.3 / 22.3 / 14.6 / 3.9 / 22.9% | 29.3 / 21.5 / 23.4 / 4.5 / 21.3% |
| Full-buy rounds: kills per round; deaths before the plant T / CT; after the plant T / CT (per round) | 6.69; 3.02 / 2.42; 0.55 / 0.70 | 6.74; 2.76 / 3.02; 0.45 / 0.52 | 6.66; 2.77 / 3.13; 0.37 / 0.38 |
| Full-buy rounds: deaths traded within 5 s, T / CT victims | 24.1% / 20.5% | 19.3% / 8.9% | 18.4% / 8.2% |
| Full-buy rounds: position heatmap r after the plant, T / CT | - | 0.854 / 0.596 | 0.800 / 0.747 |
| Survivors per lost round, T / CT | 0.10 / 0.60 | 0.81 / 0.35 | 0.77 / 0.50 |
| Team saves per round (T / CT) | - | 0.35 (0.09 / 0.26) | 0.34 (0.09 / 0.25) |
| T win 1st / 2nd half; pistol T win | 49.6 / 51.2%; 47.9% | 50.4 / 53.2%; 55.0% | 55.0 / 54.7%; 58.8% |
| Money at the buy start p50; left at the freeze end p50 | 4,200; 1,200 | 4,250; 1,250 | 4,400; 1,450 |

The matches agree with the 300 rounds: the CT savers now survive the lost rounds more (CT survivors per lost round 0.35 → 0.50, pros 0.60), the explosions rise (14.6% → 23.4% of the full-buy rounds, pros 19.8%) and the CTs' eliminations fall (36.3% → 29.3%, pros 31.0%); the CTs' deaths after the plant fall (0.52 → 0.38 per round, pros 0.70) for the reason above (the savers live, pro savers were hunted). The full-buy T win moves from 50.9% to 52.7% (± 2.2 points each, so within one standard error of the difference); the economy follows the saved weapons (money at the buy start p50 4,250 → 4,400, pros 4,200). The defuses stay at 4-5% of the full-buy rounds (3.9% → 4.5%, pros 11.3%): in the matches the bots plant in 41-42% of these rounds (pros 56.9%) and the CTs are fewer at the plant.

**Scorecard** (`node tools/scorecard.mjs` on the runs regenerated on the code merged with the plan-aware decisions; `docs/SCORECARD.md`): the rule-brain run (`sim_rules.json`, seeds 1-100) has 57 close, 66 off, 30 far of 153 metrics; the group "After the plant" adds 10 (4 close: defused, T distance at the explosion, T alive at the plant, T deaths after the plant; 5 off: defuse attempts, the time left at the defuse start, never within 600 u, CT alive at the plant, CT deaths after the plant; 1 far: the retake start). On main `029df54`'s 143 metrics: 47 / 69 / 27 → 53 / 61 / 29. Better: CT eliminations far → close (45% → 32%, pros 31%), explosions and defuses off → close (10% → 22% and 6% → 7%, pros 19.8% and 11.3%), the CT position heatmap after the plant far → off, CT rotations per round, the view still on calm ticks, the walk share and a few aim and movement rows that cross a border on the same seeds; worse: CT deaths after the plant per round close → far (0.60 → 0.43, pros 0.70: the savers live) and T deaths close → off (0.52 → 0.46, pros 0.55), and six flash, big-turn and HE-reach rows the layer does not drive (they cross a border on the same seeds). The match run: 58 / 53 / 24 → 48 / 62 / 25 of 135. Rows the post-plant layer drives: CT eliminations off → close (39.4% → 32.6%) and CT survivors per lost round far → off (0.36 → 0.50, pros 0.60) better; explosions (16.9% → 26.0%, pros 19.8%), defuses (7.2% → 5.2%, pros 11.3%) and T deaths after the plant (0.58 → 0.39, pros 0.55) close → off. The other 15 changes are rows it does not drive (the rounds of a match differ after the first changed round through the economy): rifle and SMG headshots, the first-shot head error, flash blinds, the T first-arrival times, the round-3 T buy mix, force against full, pistol conversion, rounds per match and the first-half T win cross a border toward worse, the fire-within-1.5 s, the flash turn-away, facing a wall and the HE reach rows toward better; none of them changes by more than the 40-match noise of its kind (e.g. pistol conversion 76.3 → 82.5% on 80 pistol rounds, force against full 29.4 → 36.0% on 153-161 rounds).

**Mechanisms on held-out pro data** (every fit on the 30 train matches; the details are in the table of mechanisms above): the approach hazard −0.0950 against −0.1075 for a constant and −0.1067 for the former go rule (val + test log-likelihood per 0.25 s sample, 51 events); the defuse start −0.2324 against −0.2794 and −0.2478 (33 starts); the T leave hazard −0.0098 against −0.0136 and −0.0133 (21 departures); the T post-plant copy (k = 10) energy score at +5 / +10 / +20 / +30 s on test 251 / 376 / 558 / 862 u against 459 / 569 / 655 / 936 u for the former spot rule; the savers' copies 554 u (T, against 2,178 u for the spawn box) and 787 u (CT, against 1,766 u for the former anchors); the closing speed 161 u/s (val 173, test 168); the retake need through `retake.json` (val + test log-loss 0.358 against 0.634 for the base rate); post-plant smoke −0.0157 against −0.0164 (14 events).

**Determinism, knowledge, cost.** `tests/sim_postplant.mjs` (10 tests): the same seed gives the same round, the hold history covers the last 2 s at the plant, the no-wallhack proxy above, and the rule-brain cost after the plant 0.04-0.11 ms per tick (5,760 ticks, b_retake_2v3; the range of the runs on the shared machine); the full suite of node and Python tests passes (Tests).

The figure (`docs/img/sim_postplant.png`, drawn from the 300-round runs on the code merged with the plan-aware decisions: before = main `029df54`, after = this branch): T and CT positions after the plant (pros, bots before, bots after, with r), the retake start and the time left at the completed defuses' start as cumulative shares, and the outcomes of the planted rounds with a CT alive against the pros and the pros at the bots' alive counts.

![Post-plant: pros against the bots before / after](img/sim_postplant.png)

## Economy (`economy.js`, `match.js`, `web/data/stats/economy.json`)

The owner: "do the economy and buys the same way, measure it ... do everything that way." So the money rules come from the game files (checked against every round of the pro data), and every economic choice (the team's buy, each player's purchase, drops, pickups) is drawn from a distribution fitted to what pros chose in the same situation; saves are the measured team decisions of `retake.json` (see "Saves: one mechanism per decision" below). There is no hand-set buy threshold, weight or save rule; the few numbers that are not fitted are listed under "Proxies".

```
python -m cs2bot.stats.build_economy            # web/data/stats/economy.json (1 min; 2-3 min without the per-match caches)
python tools/sim_pro_reference.py --economy-only  # the pro economy reference in pro_reference.json (1 min)
node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2 --out web/data/sim/sim_match.json   # 40 matches, 8-13 min
python tools/sim_economy_figure.py                # docs/img/sim_economy.png
node tests/sim_economy.mjs [--quick]                                      # 10 tests (9 with --quick)
```

`match.js` plays a full match: buy phase → one round in the existing World (the round's scenario carries the bought loadouts) → rewards → next round, with the side swap and overtimes. `economy.js` holds the rules and the measured models; `attachRoundEconomy` adds the in-round part (dropped guns and the measured pickups) to every round, also single-scenario rounds; the money is settled by `finishRound()` from the event log. A match runs in Node and the browser and is deterministic per seed: round n of match s has the seed `1000 s + n + 1`, the buy phase of each team its own fork.

### Money rules (game files)

Sources: `gamemode_competitive.cfg` and `convars.txt` of GameTracking-CS2 (`$CS2BOT_DATA/gt`), `weapons.json` (`price`, `kill_award` from `weapons.vdata`), `items_game.txt` (`used_by_classes`: which side can buy what). `build_economy.py` checks each rule against the money of every player in the 40 annotated matches (`economy.json` `rules`): money after the round minus money on the tick before `round_end`, for every player who did not kill on the last tick.

| Rule | Value | Convar / source | Pro check |
|---|---|---|---|
| Start money | $800 | `mp_startmoney 800` | 400 of 400 players at regulation half starts |
| Max money | $16,000 | `mp_maxmoney 16000` | highest balance seen 16,000 |
| Win: elimination / time ran out | $3,250 | `cash_team_elimination_bomb_map 3250`, `cash_team_win_by_time_running_out_bomb 3250` | 1,067 / 1,092 (T), 1,059 / 1,106 (CT); time ran out 91 / 108 |
| Win: bomb exploded / defused | $3,500 | `cash_team_terrorist_win_bomb 3500`, `cash_team_win_by_defusing_bomb 3500` | exploded 581 / 588, defused 366 / 394 |
| Loss bonus | $1,400 + $500 × level, level 0-4 ($1,400-3,400) | `cash_team_loser_bonus 1400`, `cash_team_loser_bonus_consecutive_rounds 500`, `mp_consecutive_loss_max 4` | levels 0-4: 93.7 / 91.6 / 93.4 / 89.0 / 88.6% of 809 / 862 / 741 / 509 / 492 |
| Loss bonus after a win | a loss after a loss raises the level by one; **each win lowers it by one** (not to zero) | `mp_consecutive_loss_aversion 1` | included in the level checks above (e.g. 3,400, W, W, loss → 2,400) |
| Half start | as after one loss: the pistol-round loser gets $1,900 | `mp_starting_losses 1` | level-1 losses after a pistol round |
| Ts lose after a defuse | loss bonus + $600 each | `cash_team_planted_bomb_but_defused 600` | 481 of 488 |
| Ts alive when time runs out | no loss bonus | (game rule, no convar) | 27 of 28 |
| CTs per dead T | + $50 per dead T, win or loss | `cash_team_per_dead_enemy 50` (convars.txt) | measured for CTs only; included in every CT check |
| Kill award | per weapon, `kill_award` (AWP $100, SMGs and the XM1014 $600 (P90 $300), Nova / MAG-7 / Sawed-Off $900, knife $1,500, rifles / pistols / grenades $300) | `weapons.vdata` `m_nKillAward`, `cash_player_killed_enemy_factor 1` | all kills of every weapon except AWP 586 / 588, M4A1-S 754 / 756 and HE 34 / 38 |
| Team kill | − $300 | `cash_player_killed_teammate -300` | 11 of 11 |
| Plant / defuse | + $300 to the player | `cash_player_bomb_planted 300`, `cash_player_bomb_defused 300` | 416 of 416 plants |
| Shorthanded bonus | not modelled (always 5 v 5) | `cash_team_bonus_shorthanded 1000` | - |
| Rounds | MR12: first to 13, sides swap after 12; clinch | `mp_maxrounds 24`, `mp_halftime 1`, `mp_match_can_clinch 1` | |
| Overtime | at 12-12: MR3 (first to 4 of 6), **$12,500**; no swap at the start of an overtime, swap after its 3rd round; repeats (first to 16, 19, ...) | `mp_overtime_maxrounds 6`; the start money is measured (40 of 40 players): the convar default `mp_overtime_startmoney 10000` is overridden by the tournament config | sides checked on the pro match with two overtimes |
| Buy limits | 1 primary, 1 pistol, kevlar $650, kevlar + helmet $1,000 (helmet alone $350 on full armor), kit $400 (CT), grenades ≤ 4, flashes ≤ 2, one of each other kind | `weapons.json` prices, `ammo_grenade_limit_total 4`, `ammo_grenade_limit_flashbang 2` | helmet-only buys cost exactly $350 in 131 of 169; 7,970 of 7,970 freeze-end grenade sets within the limits; 75% of all own buys are priced exactly (the rest buy and drop or pick up in the spawn) |
| Death | the dead lose everything and respawn with the default pistol (T Glock, CT USP-S, the pros' loadout choice over `mp_ct_default_secondary weapon_hkp2000`); the best gun falls where he died | `mp_death_drop_gun 1` | |
| Survivors | keep primary, pistol, armor, helmet, kit and grenades | | |
| Buy time | the whole buy happens before the round starts (the world has no buy zone) | `mp_buytime 20`, `mp_freezetime 15` | |

Equipment value (the buy class): sum of the `weapons.json` prices of every item held at freeze end (default pistols included), armor $650 / $1,000 with helmet, kit $400.

### Measured models (`cs2bot/stats/build_economy.py`, fitted on the 30 train matches, evaluated on val / test)

Samples: `cs2bot/stats/econ_extract.py` reads, per round and player, money, inventory, armor, helmet and kit at the buy start and at freeze end, kills with the attacker's money before / after, plants and defuses, and the save decision points; `cs2bot/stats/econ_pickups.py` the guns on the ground and the pickups. 40 matches, 1,608 team-rounds, 7,970 player buys.

- **Buy classes.** Team equipment value at freeze end of the train teams (pistol rounds excluded) has three modes (Gaussian KDE, Silverman: $3,400, $10,300, $27,100); the class borders are the two minima, **$7,250 and $14,400**: eco < $7,250 ≤ force / half buy < $14,400 ≤ full buy. The first round of each half is the pistol round. (HLTV's round history uses eco < $5k, semi-eco $5-10k, semi-buy $10-20k, full > $20k; the pro data put the borders between those.)
- **Team buy class** (`team_buy`): a multinomial logistic regression of [eco, force, full] on the full situation a pro team knows at the buy: its five players' money sorted high to low, the value of the primaries it kept and its kept rifles / AWPs, its loss bonus level and last result, the score, the round of the half (round 2, last round), overtime, and what is public about the enemy: its loss bonus level, last result, survivors and income per player (from the round outcome, the kill feed and the bomb; `publicIncome`). Never the enemy's real money or weapons (a test checks it). L2 strength chosen on val. Val log-loss 0.304 (class prior 0.654), accuracy 85.6% (prior 79.4%); test 0.194 (prior 0.654), 91.6% (prior 79.2%). A money-only model (own money and kept value) has val 0.306 / test 0.247: the enemy facts and the score add nothing on val and 0.05 on test.
- **Player buys** (`baskets`): the library of the 6,210 train player buys, each with what the pro bought (primary, pistol, armor, kit, grenades), what he held before, and the grenades, armor and kit he held at freeze end; indexed by (side, team class, kept primary category, AWPer). The sim draws one row among the rows of the player's situation that he can afford, weighted by a Gaussian kernel on money at the buy start (bandwidth $300, the best val log-likelihood of 150-2,400 and none), backing off to (class, kept), class, all when fewer than 30 rows match. The primary and pistol are purchases (a kept item is not bought again, a new primary replaces the kept one); the grenades, armor and kit are a loadout: the bot buys what he lacks of the pro's freeze-end loadout, so a survivor who kept grenades buys fewer, as pros do. The side's buy menu (`used_by_classes`) and the grenade limits apply. Eval on the bought primary category × armor: val log-loss 1.15 (1.24 without the money kernel), accuracy 59%; test 0.95 / 66%; median spend error $313 / $286 (without the kernel $511 / $533). The AWPer is the player of the team who held the AWP most often in that half (≥ 2 rounds); in a match he is fixed per team.
- **Drops** (`drops`): in force and full rounds, every player without a kept primary may receive one from a teammate, with P = logistic(side, full buy, his money, (his money − the side's rifle price − $1,000)², the richest teammate's money, AWPer): val AUC 0.78 (log-loss 0.391 against 0.452 for the base rate), test 0.82; 86 / 54 received against 79 / 63 predicted. (A first version used only players who could not afford rifle + armor; it missed 340 of the 636 primaries pros received without a kept one, most of them by players with $3,800-5,000 who then buy utility.) The weapon is drawn from the dropped primaries of that side and receiver role (T: AK-47 211 of 292, AWP 40; CT: M4A1-S 160, M4A4 65, AWP 25 of 301; AWPers: AWP 54 of 63 (CT) / 35 of 39 (T)); the giver by the measured money rank of givers (richest 39%, second 18%, third 6%, fourth 3%; a weapon kept from the last round 28% and unknown 6%, not modelled), among the teammates who can pay for it and keep a primary for themselves (450 of 463 pro givers hold one at freeze end, 408 a kept one). A giver's own buy is drawn at his money before the drop, as the pro rows record it. Measured received rate: 0.58 (T) / 0.61 (CT) per full-buy team-round, 0 / 0.08 per force buy.
- **Saves** (`saves`, measured but not used by the simulator, see the next section): a per-player discrete-time hazard. At every kill and at the plant, each living player who is not saving yet starts to save with P = logistic(side × bomb state, time left (round clock or C4), players alive on both sides, HP, the value of his primary, his money, his team's money, the loss bonus his team gets if it loses, the team's buy class). A pro "saved from" the first such point after which his team lost the round, he survived and dealt no more damage. Train: 232 save starts in 24,769 decision points (CT before the plant 137, CT after 66, T before 26, T after 3). Val / test AUC 0.80 / 0.81 (log-loss 0.023 / 0.031 against 0.026 / 0.035 for the base rate); the model over-predicts the rare events (13 / 19 starts against 31 / 28 predicted).
- **Pickups** (`pickups`): a gun on the ground is a dead player's best gun (`mp_death_drop_gun 1`) at his death position, or a primary a living player lost (a swap). An opportunity is a living player entering 128 u (2-D, |dz| < 64) of a primary on the ground, at 8 Hz; he picks it up within 1 s with P = logistic(the category of what he holds (none, SMG / shotgun / MG / SSG 08, rifle, AWP / auto) and of the gun on the ground, the price difference, side, whether his side can buy it, players alive, round time, bomb planted). Val / test AUC 0.85 / 0.83, 115 / 71 pickups against 97 / 71 predicted; pros pick up 1.05 primaries per round. Shares on train: a player without a primary takes a rifle 56% of the time, a rifler takes another rifle 6% and an AWP 14%, an AWPer takes a rifle 7%. The radius is measured too: dropped guns fly, and at the pickup sample the picker is a median 95 u (88% within 128 u, 131 pickups) from the player_death position; the sim drops the gun at the death position and uses the same radius, so the measured P holds. A swap leaves the old primary where he stands; the new gun keeps its clip and reserve; holding it needs `DEPLOY_S`.

### Saves: one mechanism per decision (`cs2bot/stats/compare_saves.py` → `web/data/stats/save_models.json`)

Two measured save models were built on separate branches: the team models of `retake.json` (`build_retake.py`; "Save or retake" and "T save" in the rule brain: the CT team after the plant, the T team before the plant from 40 s left, one draw per team at each change of the alive counts; label = the team's behaviour, nobody went for the bomb / a site again and no plant followed) and the per-player hazard above (label = an outcome: lost the round, survived, no more damage). Both decided the same saves after the merge. `compare_saves.py` puts them on the **same held-out decision points** (val + test; both fitted on train): the hazard's points (every kill and the plant, each living player) in the contexts both cover, the team model's P(save) standing for each player of the team.

| Decision points (val + test), label | n (events) | retake.json | economy hazard | Base rate |
|---|---|---|---|---|
| CT after the plant, per player: he never goes for the bomb again | 402 (64) | **0.356** | 0.512 | 0.445 |
| T before the plant, ≤ 40 s left, per player: he never goes for a site again, no plant | 293 (13) | **0.183** | 0.229 | 0.183 |
| CT after the plant, per team: nobody goes (the hazard: all players draw a save) | 218 (50) | **0.340** | 0.989 | 0.558 |
| T before the plant, per team | 142 (22) | **0.407** | 1.723 | 0.445 |
| CT after the plant, per player: the economy outcome label | 430 (8) | 0.236 | **0.086** | 0.097 |
| T before the plant, per player: the economy outcome label | 354 (1) | 0.070 | **0.021** | 0.020 |

(log-loss; predicted events per row, retake / hazard: 55.8 / 11.0, 9.0 / 1.1, 47.8 / 3.3, 10.7 / 0.1, 68.6 / 12.2, 17.1 / 1.4. The CT rows are those of the `retake.json` refitted with the path need in the post-plant pass; before it: 0.367, 0.362 and 0.237, predicted 58.5, 48.2 and 70.6.)

- **What the simulator decides** is the behaviour: whether a bot gives up the bomb or the site and runs to a save spot. On that label the team models win in both contexts, per player and per team; drawn per player, the hazard almost never makes a whole team save (3.3 team saves predicted against 50 on the CT points). The hazard wins only on its own outcome label, which is what the simulator should produce (who survives a lost round with his weapon), not what it chooses.
- **Double counting outside the overlap.** 116 of the 153 CT save starts the hazard places before the plant (all splits) are players who then did not go for the bomb at the plant, the retake decision; 37 went (they survived without dealing damage, not a save of behaviour). Of the 26 T starts before the 40 s window, 11 did not go at a later point, 5 went, and 10 had no later kill point, where the simulator's window-entry draw decides. A start is the first point after which nothing happened, not when the player chose to save.
- **So:** saves are the team decisions of `retake.json` only; the in-round economy keeps the dropped guns and the measured pickups; what a survivor keeps emerges from who survives. The hand-set rules (`sigmoid(25 × (0.2 − odds))`, "≤ 2 Ts against ≥ 2 more CTs with < 30 s left") were already gone with the team-decisions merge, so there is no fallback either. Not modelled: a T saving on his own after the plant (pros: 3 starts in 2,664 train points), and a single player saving while his team goes on (the team decision moves everybody).
- **How often** (`save_models.json` `team_saves_per_round`, build_retake.py's labels over the 803 usable rounds of the 40 matches): a pro CT team saves in 23.0% of rounds and a T team in 8.0%. The match run reports the same rate for the bots (Validation below).

What a bot knows when it decides: own team's money and weapons, the scoreboard (score, enemies alive), the kill feed, the round outcome and the bomb as his team sees it (`world.bombView`). The enemy's money is never read; the team buy uses only what a pro can infer (`tests/sim_economy.mjs` checks it).

### Validation: 40 simulated matches against the 40 pro matches

The table below is the economy pass's run (906 rounds); the committed `sim_match.json` and the figure are now the run on the code with the measured post-plant layer merged with the plan-aware decisions (on the T plans, the aim follow-up and the CT plan layer; 947 rounds; section "Post-plant, retake and defuse", "Full matches"; main's run with the plan-aware decisions had 930, with the CT plan layer 898). The economy pass's run: `web/data/sim/sim_match.json`: 40 matches (seeds 1-40) between rule brains, 906 rounds, 716 s with 2 workers on the shared machine (0.24 ms per tick including the economy and the recorder). The code is this branch merged with main `2270655`: the matches run the measured intent model (`decisions.json`), the measured gait (`movement.json`) and the measured team saves (`retake.json`). Pro: every round of the 40 annotated matches with the same definitions (`pro_reference.json` `economy`, `build_economy.pro_reference_from`); the Scorecard's **Economy** group has the same rows. Two runs of the command gave the same summary (determinism).

![Buy class mix by round, win rate by buy matchup: pro vs bots](img/sim_economy.png)

| Measure | Bots | Pro | Before the merge (888 rounds) |
|---|---|---|---|
| Buy class, round 2 of a half, T (eco / force / full) | 16 / 14 / 70% | 29 / 18 / 54% | 19 / 16 / 65% |
| Buy class, round 2 of a half, CT | 45 / 26 / 29% | 26 / 23 / 51% | 39 / 26 / 35% |
| Buy class, round 3, T / CT | 6 / 9 / 85% · 17 / 13 / 71% | 6 / 18 / 76% · 12 / 14 / 74% | 6 / 19 / 75% · 8 / 18 / 75% |
| Buy class, rounds 4-12, T / CT | 6 / 11 / 84% · 6 / 9 / 85% | 10 / 7 / 83% · 7 / 7 / 86% | 5 / 8 / 88% · 6 / 5 / 89% |
| Eco against full: win rate | 21.3% (n 136) | 12.5% (n 152) | 23.1% |
| Force against full: win rate | 30.4% (n 168) | 30.1% (n 136) | 29.8% |
| Pistol round: T win | 71.3% (n 80) | 47.9% (n 73) | 65.0% |
| Pistol conversion (the pistol winner wins round 2) | 83.8% | 76.7% | 70.0% |
| Money at the buy start, p10 / p50 / p90 | $2,495 / 4,300 / 8,400 | $2,350 / 4,200 / 7,655 | $2,600 / 4,450 / 8,250 |
| Money left at freeze end, p10 / p50 / p90 | $100 / 1,300 / 5,200 | $50 / 1,200 / 4,900 | $100 / 1,450 / 5,300 |
| Team equipment value p50: eco / force / full | $3,900 / 10,025 / 23,650 | $3,050 / 10,900 / 26,350 | $3,825 / 10,175 / 24,000 |
| Team saves per round, T / CT | 0.066 / 0.316 | 0.080 / 0.230 | (per-player hazard) |
| Survivors per lost round, T / CT | 0.62 / 0.47 | 0.10 / 0.60 | 0.45 / 0.63 |
| Rounds ending on time | 14.5% | | 6.1% |
| Drops per force / full team-round | 0.45 | 0.53 | 0.44 |
| Weapon pickups per round | 0.77 | 1.04 | 0.69 |
| Kill awards per team-round | $1,007 | $968 | $974 |
| Rounds per match, mean (p10-p90); overtime | 22.7 (18-29); 20% of matches | 20.4 (17-23); n 35 | 22.2; 12.5% |
| T win rate, first / second half | 59.2 / 56.1% | 49.6 / 51.2% | 53.8 / 57.6% |
| Full-buy rounds inside matches: T win / plant rate | 55.4% / 48.1% (n 520) | 50.8% / 56.9% | 54.7% / 72.8% |

With 80 team-rounds per bucket a share has a standard error of about 5 points (eco against full: 4 points). Pro team saves per round: build_retake.py's labels over the 803 usable rounds (`save_models.json`). Scorecard: the match run has 47 close / 54 off / 34 far of 135 rows; the committed 100-round rules run 35 / 59 / 39 of 133 (main: 37 / 57 / 39).

Reading it:

- **Met:** the buy class mix in rounds 4-12 (within 4 points per class on both sides), force against full (30.4% against 30.1%), the median money at the buy start ($4,300 against $4,200; p10 +6%, p90 +10%), the T team saves per round (0.066 against 0.080), the kill awards per team-round (4% high), the full against full matchup by construction.
- **Close, not met:** the full-buy equipment value is 10% low ($23,650 against $26,350; eco buys are 28% richer, force buys 8% poorer), money left at freeze end (p50 $1,300 against $1,200, p90 +6%), the round-3 mix (CT eco 17 against 12%, T force 9 against 18%).
- **Round 2 is skewed by the pistol round.** The bots' Ts win 71% of pistol rounds (pros 48%: the known T-sided pistol round, `pistol_round` scenario 75%). So more CTs are broke in round 2 (45% eco against 26%) and more Ts buy full (70% against 54%). The team buy model gets these situations right on held-out pro rounds (val / test accuracy 86 / 92%); the input distribution is off, not the choice.
- **T survivors.** 0.62 Ts survive a lost round against 0.10 for pros (0.45 before the merge). They are all time-outs: 131 rounds lost on time with 1.79 Ts alive on average, 0.07 survivors in a defuse, 0 in an elimination. The T team saves are at the pro rate (0.066 against 0.080 per round), so it is not the save choice: the rounds end on time far more often than pro rounds (14.5% of match rounds, 6.1% before the merge, pro full-buy rounds 5.5%), which is main's time-out regression of the measured decisions (no CT rule hunts saving Ts; a carrier in contact plants with the pros' 0.4% per decision; Known gaps, Outcomes). A T who survives keeps his rifle, so the next T eco carries more equipment ($3,900 against $3,050) and wins more often against a full buy (21% against 12.5%).
- **CT survivors** are 0.47 against 0.60 (0.63 before the merge, when each CT could also save on his own): the CT team saves more often than pros (0.32 against 0.23 per round), but a saving CT team in the bots' rounds is still caught more often (1.14 survivors per round lost to the explosion).
- **Spending.** Bots leave a little more money at freeze end (p50 $1,300 against $1,200) and their full buys are worth 10% less: in a 6-match check (before the merge) 6% of the players in full-buy teams had no primary (pros 2.4%), while grenades (3.2 against 3.3 per player) and armor ($935 against $943 per player) matched since the basket loadout fix.
- **Drops and pickups** are 15% and 26% below pro. The drop choice is calibrated on held-out pro rounds (79 / 63 predicted against 86 / 54 received), so the difference is in the situations (fewer bot players without a kept primary next to a rich teammate). Pickups need a gun on the ground within 128 u of a living player: bot rounds have fewer deaths in some phases and guns lie where their owner died rather than where they land.
- **Rounds per match** are 2.2 higher (22.7 against 20.4) and 20% of the matches go to overtime: two equally strong bot teams play closer matches than real teams of different strength.
- **Full buys inside matches** keep the single-round picture of the merged code: T win 55.4% (single rounds 52.7%, pro 50.8%; 2.2 points standard error), plants 48.1% (50.7%, pro 56.9%), kills per round 6.83 (6.91), reaction p50 344 ms (344 ms), already aimed 0.576 (0.572), deaths after the plant T 0.57 / CT 0.44 (0.55 / 0.55). The Scorecard lists the rest.

**After merging with the T plans** (`tplan.js`, section "T plans: copied from pro rounds"): the same 40 match seeds with 2 workers, 923 rounds, 796 s (0.244 ms per tick). The T plan's class is the economy's real buy (pistol rounds and ecos copy pro `other` rounds, 44 of them pro pistol rounds). `docs/img/sim_economy.png` is redrawn from this run.

| Measure | Main `86fda8d` (hand-set T plan) | With the T plans | Pro |
|---|---|---|---|
| Pistol round: T win | 71.3% | 56.3% | 47.9% |
| Pistol conversion | 83.8% | 72.5% | 76.7% |
| Buy class, round 2 of a half, T (eco / force / full) | 16 / 14 / 70% | 30 / 16 / 54% | 29 / 18 / 54% |
| Buy class, round 2 of a half, CT | 45 / 26 / 29% | 29 / 28 / 44% | 26 / 23 / 51% |
| Buy class, round 3, T / CT | 6 / 9 / 85% · 16 / 13 / 71% | 10 / 24 / 66% · 9 / 10 / 81% | 6 / 18 / 76% · 12 / 14 / 74% |
| Buy class, rounds 4-12, T / CT | 6 / 10 / 84% · 6 / 9 / 85% | 6 / 10 / 84% · 8 / 9 / 83% | 10 / 7 / 83% · 7 / 7 / 86% |
| Force against full: win | 30.4% | 41.7% | 30.1% |
| T win, first / second half | 59.2 / 56.1% | 50.6 / 52.5% | 49.6 / 51.2% |
| Rounds ending on time (all match rounds) | 14.5% | 22.9% | |
| Survivors per lost round, T / CT | 0.62 / 0.47 | 1.01 / 0.50 | 0.10 / 0.60 |
| Team saves per round, T / CT | 0.066 / 0.316 | 0.107 / 0.302 | 0.080 / 0.230 |
| Full-buy rounds inside matches: T win / plant rate / time-outs | 55.4 / 48.1 / 16.9% | 51.4 / 48.4 / 25.0% | 50.8 / 56.9 / 5.5% |
| Deaths traded within 5 s, T / CT (full-buy rounds) | 13.9 / 6.2% | 18.3 / 6.6% | 24.2 / 20.4% |
| Rounds per match, mean; overtime | 22.7; 20% | 23.1; 15% | 20.4 |
| Scorecard close / off / far: match run (135 rows); 100-round rules run (133 rows) | 47 / 54 / 34; 35 / 59 / 39 | 50 / 51 / 34; 41 / 56 / 36 | |

The pistol round is less T-sided (56% against 71%; pro 48%): the Ts copy pro pistol rounds instead of the full-buy plan table. Round 2 follows: the CTs are broke less often (29% eco against 45%; pro 26%) and the T round-2 mix is the pros'. The plan's time-out regression carries into matches: 22.9% of match rounds end on time (14.5% on main) and every one leaves the Ts alive (2.11 survivors per time-out loss), so T survivors per lost round rise to 1.01 (pro 0.10). Its cause and the planned fix are in Known gaps, "T plans" (the in-contact decision model has no plan input). Force buys win more often against full buys, on both sides (41-42% against 30%; pro 30%): a CT force beats full-buy Ts more often on time (22 time-outs in 83 such rounds against 13 in 87), and a T force copying pro force-buy rounds wins 41% (31% on main, n 92 / 81).

### Single rounds: the economy merged with the measured decisions

The in-round economy runs in single scenarios too; since the save reconciliation it adds only the dropped guns and the measured pickups (and the save spot is chosen from the bomb as the team knows it). "Before" = main `2270655` (aim, movement and the measured decisions and saves, run in a detached worktree of it), "after" = this branch merged with it; `full_round_rifles`, 300 rounds each (seeds 1-300, `tools/simulate.mjs --rounds 300 --seed 1 --no-labels`), the same recorder. Pro = full-buy rounds. The "before" column reproduces main's published numbers exactly.

| Measure | Before (main) | After (merged) | Pro |
|---|---|---|---|
| T win | 52.3% | 52.7% | 50.8% |
| Plant rate | 51.0% | 50.7% | 56.9% |
| `ct_killed` / `t_killed` | 35.0 / 22.0% | 35.7 / 20.7% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 17.3 / 8.0 / 17.7% | 17.0 / 7.7 / 19.0% | 19.8 / 11.3 / 5.5% |
| Kills per round | 6.87 | 6.91 | 6.69 |
| Deaths per round before the plant, T / CT | 2.83 / 2.98 | 2.81 / 3.01 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 0.56 / 0.51 | 0.55 / 0.55 | 0.55 / 0.70 |
| Deaths traded within 5 s, T / CT | 13.0 / 6.1% | 13.1 / 6.5% | 24.2 / 20.4% |
| Reaction p50 / already aimed | 344 ms / 0.573 | 344 ms / 0.572 | 297 ms / 0.653 |
| Shots per kill / rifle headshot kills | 27.1 / 38.8% | 27.6 / 39.1% | 16.7 / 54.0% |
| Still / walk / run share of alive time | 0.323 / 0.255 / 0.354 | 0.324 / 0.254 / 0.354 | 0.195 / 0.228 / 0.476 |
| Round duration p50 | 115 s | 115 s | 97.5 s |
| Simulation cost | 0.407 ms per tick | 0.406 ms per tick | |

202 of the 300 rounds are identical tick for tick; in the other 98 a pickup (or the save spot) changed the course, and 21 have another winner. Every difference is within one standard error of a 300-round share (2.9 points; time-outs +1.3 points, 4 rounds). The single-round gaps are main's (Known gaps, Outcomes): time-outs 19% against 5.5% (no CT rule hunts a saving T; the measured plant chance in contact), trades and post-plant CT deaths below pro.

(Before the merge, against the old hand-set save rules on main `2f2513a`, the per-player save hazard had cut time-outs from 15.7 to 5.0%; that comparison no longer applies: main's measured team saves replaced the old rules, and the hazard is not used, see "Saves: one mechanism per decision".)

### Proxies and gaps of the economy

Proxies (no game-file or data source for the exact value):

- The pickup radius (128 u, |dz| < 64) and the 8 Hz check: chosen from the measured distance between the death position and the pickup, and used identically in the measurement and the sim. A dropped gun lies exactly where its owner died (no flight).
- Where savers go is measured since the post-plant pass (section "Post-plant, retake and defuse"): a saving T before the plant goes to the last position of one of the 5 pro T savers whose position when they began to save was nearest (`postplant.json` `t_save`; the former random spot near T spawn is gone), a saving CT after the plant to the end position of one of the 30 nearest pro CT savers (`ct_save`), and a T leaving the blast to the end of the departure of the pro whose departure started nearest (`escapes`). The decision to save is measured (`retake.json`).
- The basket sampler's back-off size `min_n` = 30 rows (fixed, not tuned; the kernel bandwidth was chosen on val): fewer matching rows of (side, class, kept primary, AWPer) back off to (class, kept primary), class, all.
- The far-money fallback of the basket sampler: when every Gaussian weight of the affordable rows is below 1e-12 (a money level far from every pro row of the situation), the weights become exp(−|Δmoney| / bandwidth) over the same rows, so the nearest money levels win.
- The match's safety cap of 8 overtimes (`maxOvertimes`), after which the match ends as a draw; tournaments play on (one of the 40 pro matches has two overtimes).
- The buy is instant at the start of the round: no movement in the buy time, no buying after freeze end, no buying by a player who drops a weapon and walks back. Decoys are bought (the pro baskets have them) and count in the equipment value, but are not simulated.
- One AWPer per team, drawn from the match seed and kept for the whole match (pros: the player who held the AWP most often in that half).
- CT default pistol: USP-S (the pros' loadout choice; the convar default is the P2000, same price).

Gaps:

- **Pistol round and T survivors** (see Validation): round-behaviour gaps of the rule brain (the T-sided pistol round; rounds ending on time, main's regression of the measured decisions) that skew round 2, eco wins and the money left; the economic choices are right for the situations they get. The measured replacements belong to the plan layer: a CT hazard of hunting a saving T and the T execute's plant timing (the T and CT plan passes).
- **Drops**: 28% of pro drops are a weapon the giver kept from the last round (no money changes hands); the bots pay for every drop. Only primaries are dropped (no pistols, grenades or armor between teammates).
- **Team buy features** are the public facts a pro can infer from the scoreboard, kill feed and bomb; what pros see of the enemy's weapons during the round (saved rifles seen, an AWP spotted) is not a feature. The enemy-side features add 0.05 log-loss on test and nothing on val.
- **Saves**: the team decisions of `retake.json` (see "Saves: one mechanism per decision"); a team that decides to save never takes it back, a single player never saves while his team goes on, and a T never saves on his own after the plant (pros: 3 starts in 2,664 train points).
- **Shorthanded bonus** (`cash_team_bonus_shorthanded 1000`) and disconnect rules are not modelled (always 5 v 5). A team kill (a stray bullet or a grenade) costs $300.
- **Rounds per match**: the two teams are the same bots, so matches are closer than pro matches; there is no team strength or momentum.

## Results: rule brain on `full_round_rifles`

`sim_rules.json` is the committed 100-round run (seeds 1-100, intent labels on); with the measured decisions merged on top of the movement pass it gives T 54%, plants 43%, deaths traded 13.1 / 6.0% (T / CT); with the economy merged it gives T 55%, plants 44%, time-outs 17% (main `86fda8d`); with the T plans copied from pro rounds on top T 52%, plants 48%, time-outs 27%, deaths traded 20.6 / 6.4%, against T 49.3% and plants 46% over seeds 1-300; with the trigger pass on top T 43%, plants 44%, time-outs 28%, deaths traded 18.3 / 10.9%, against T 46.3% and plants 45.7% over seeds 1-300 (seeds 1-100 are a low draw of T wins); with the CT plan layer merged on top (the committed file) T 55%, plants 43%, time-outs 24%, deaths traded 20.3 / 11.8%, against T 55.0% and plants 47.0% over seeds 1-300 (section "CT plan layer and throw choices, measured"); 300-round comparisons below. A 100-round win rate has a standard error of about 5 points, so each before/after comparison uses more rounds: 300 rounds for the aim pass (seeds 1-100 and 20001-20200) and for the behaviour pass (seeds 1-300), and 1,200 rounds (seeds 20001-21200, `--no-labels`) for the earlier pass (main `5b5a62e` against its result; there the code before that pass gave a T win rate of 56.1 ± 1.4%, and the 51% of the earlier `sim_rules.json` was a favourable draw of seeds 1-100). The comparison group is the pro **full-buy** rounds (both teams with at least 4 players with armor and a rifle or sniper 1 s after freeze end, `common.full_buy_flags`); pro durations and plant times are live time (freeze end to `round_end`), which has no tactical pauses: rounds without a plant end by 115.0 s, and the full-buy rounds longer than 120 s (17%) are late plants with the 40 s bomb timer (an earlier version of this paragraph said pauses). With the plan-aware decisions on top of the CT plan layer: T 55%, plants 44%, time-outs 19%, deaths traded 24.0 / 11.4% (T / CT), against T 58.0% and plants 47.0% over seeds 1-300. With the measured post-plant layer merged on top of the plan-aware decisions (the committed file, identical to the after chunk of seeds 1-100 of its 300-round validation): T 54%, plants 44%, explosions 22%, defuses 7%, CT eliminations 32%, time-outs 19%, deaths traded 22.7 / 11.9% (T / CT), against T 57.7% and plants 47.0% over seeds 1-300 (section "Post-plant, retake and defuse"). With the correctness pass merged on top: T 61%, plants 47%, explosions 26%, defuses 6%, CT eliminations 35%, time-outs 11%, deaths traded 25.2 / 11.6% (T / CT), identical to the first 100 rounds of the 300-round validation, against T 57.0% and plants 48.7% over seeds 1-300 (section "Correctness pass"). With the stats files rebuilt on the 803 rounds on top of the correctness pass (the committed file, identical to the first 100 rounds of its 300-round validation): T 59%, plants 49%, explosions 19%, defuses 9%, CT eliminations 40%, time-outs 13%, deaths traded 20.3 / 9.0% (T / CT; the C4 blast after the round end counted apart), against T 57.3% and plants 45.3% over seeds 1-300 (section "Integration pass"). With the aim accuracy pass merged on top of the rebuilt stats files (the committed file, identical to seeds 1-100 of its 300-round validation on the merged code): T 52%, plants 50%, explosions 23%, defuses 10%, CT eliminations 29%, time-outs 14%, deaths traded 20.2 / 10.3% (T / CT), against T 55.3% and plants 47.7% over seeds 1-300 (section "Aim accuracy pass", "After merging with the rebuilt stats files").

### Aim accuracy pass: before / after

The integration pass's aim work: `combat.json` with the killing shots, where the reaction time went, and the hit rate by bullet. "Before" = main `92b8981`, "after" = this branch; `full_round_rifles`, 300 rounds each (seeds 1-300, `--no-labels`, the runner's recorder, run in worker threads and aggregated in seed order: the same summary as `tools/simulate.mjs --rounds 300 --seed 1 --no-labels`). Pro = full-buy rounds (outcomes and deaths, `pro_reference.json`), the rebuilt `combat.json` (all rounds, killing shots included) or `aim.json`. A 300-round win rate has a standard error of 2.9 points.

| Measure | Before | After | Pro |
|---|---|---|---|
| T win | 57.7% | 55.3% | 50.8% |
| Plant rate | 47.0% | 51.7% | 56.9% |
| `ct_killed` | 30.7% | 35.7% | 31.0% |
| `t_killed` | 23.0% | 23.0% | 32.4% |
| `bomb_exploded` | 27.0% | 19.7% | 19.8% |
| `bomb_defused` | 6.0% | 10.0% | 11.3% |
| `time_ran_out` | 13.3% | 11.7% | 5.5% |
| Deaths before the plant T / CT | 2.65 / 3.05 | 2.84 / 3.00 | 3.02 / 2.42 |
| Deaths after the plant T / CT | 0.47 / 0.49 | 0.56 / 0.59 | 0.55 / 0.70 |
| Traded within 5 s T / CT | 23.1% / 10.9% | 23.3% / 11.9% |  |
| Shots per kill | 19.4 | 16.5 | 16.7 (rifles 19.5) |
| Rifle headshot kills | 46.3% | 44.7% | 54.0% |
| Head share of rifle bullet hurts | 16.2% | 15.4% | 20.6% (`combat.json`, all hurts) |
| Time to kill p10 / p25 / p50 / p75 / p90 (s) | 0.11 / 0.28 / 0.44 / 0.72 / 0.98 | 0.11 / 0.22 / 0.44 / 0.70 / 0.98 | 0.00 / 0.00 / 0.19 / 0.41 / 0.70 |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 172 / 234 / 375 / 641 / 984 | 125 / 188 / 313 / 531 / 859 | 141 / 234 / 297 / 406 / 641 |
| Reaction given aimed (ms) | 172 / 219 / 336 / 563 / 891 | 109 / 156 / 250 / 406 / 672 | 141 / 219 / 281 / 375 / 531 |
| Reaction after a flick (ms) | 172 / 281 / 469 / 750 / 1063 | 172 / 281 / 438 / 703 / 1016 | 141 / 250 / 359 / 531 / 813 |
| Fired within 1.5 s (not prefired) | 63.5% | 67.7% | 54.9% |
| Already aimed at the appearance | 54.9% | 56.9% | 65.1% |
| Time to aim after a flick (ms) | 47 / 78 / 188 / 406 / 781 | 63 / 125 / 266 / 422 / 750 | 47 / 141 / 281 / 469 / 797 |
| Head error at the first shot (deg) | 0.55 / 1.04 / 2.11 / 4.58 / 10.73 | 0.49 / 0.87 / 1.65 / 3.16 / 6.59 | 0.41 / 0.77 / 1.55 / 3.71 / 10.47 |
| ... already aimed | 0.47 / 0.86 / 1.65 / 3.38 / 7.77 | 0.42 / 0.73 / 1.31 / 2.23 / 3.56 | 0.35 / 0.64 / 1.19 / 2.29 / 4.45 |
| ... after a flick | 0.74 / 1.48 / 3.03 / 6.66 / 15.06 | 0.73 / 1.43 / 2.75 / 5.91 / 13.51 | 0.68 / 1.41 / 3.55 / 11.07 / 24.30 |
| ... later shots | 0.97 / 1.84 / 3.63 / 6.32 / 9.13 | 0.92 / 1.75 / 3.44 / 6.09 / 8.78 | 0.82 / 1.57 / 3.35 / 7.21 / 12.41 |
| First-shot error p50 by distance (deg) | 3.74 / 1.79 / 1.31 / 0.87 / 0.74 | 2.95 / 1.41 / 1.04 / 0.84 / 0.54 | 3.57 / 1.59 / 0.99 / 0.71 / 0.54 |
| First-shot hit rate by distance | 31% / 22% / 18% / 18% / 15% | 38% / 30% / 24% / 19% / 13% | 23% / 21% / 21% / 27% / 34% |
| Rifle hit rate by bullet 1 / 2 / 3-4 / 5-7 / 8-12 / 13+ | 23% / 23% / 21% / 17% / 15% / 14% | 28% / 26% / 24% / 22% / 20% / 18% | 25% / 30% / 33% / 31% / 25% / 26% (`combat.json` `hit_prob_by_bullet`: a visible target in the cone, the bots' population) |
| ... bullets (n) | 8930 / 5964 / 7600 / 5261 / 2491 / 749 | 8450 / 5551 / 6800 / 4735 / 2012 / 577 |  |
| Rifle P(hit) standing by distance | 31% / 21% / 15% / 13% / 10% | 35% / 27% / 19% / 17% / 10% | 38% / 33% / 27% / 26% / 22% |
| Rifle P(hit) moving by distance | 23% / 9% / 6% / 7% / 4% | 21% / 12% / 7% / 5% / 3% | 20% / 12% / 10% / 11% / 0% |
| Rifle P(hit) overall | 20.7% | 24.9% | 29.2% |
| Rifle pulls tap / burst / spray, shots per pull | 30% / 39% / 31%, 3.78 | 31% / 39% / 31%, 3.71 | 34% / 30% / 37%, 4.32 |
| Counter-strafe (rifle shots < 34%) | 91.0% | 90.2% | 86.4% |
| Duel won by the first damage | 0.825 | 0.803 | 0.841 |
| Duel won standing against moving | 0.725 | 0.716 | 0.733 |
| Yaw reversals per engaged s | 0.585 | 0.409 | 0.605 |
| Round duration mean (s) | 98.6 | 98.9 | 95.3 |

**1. `combat.json` had no killing shots.** The victim of a killing shot is dead in the state of the shot's tick and often no longer marked visible on that frame, so `build_combat.py` dropped him from the hit table, the headshot hurts and the reactions, as the aim cache did before v2. `pick_targets` now takes the alive and visible state of the tick before the shot (`state_before`, used by `build_combat.py`; `build_aim.py` keeps its own selection), and the combat cache was rebuilt cold (`combat_v3`) on the 803 valid rounds. What moved, on the same rounds (`--state-at-shot` rebuilds the former selection): shots with a visible target in the cone 27,726 → 32,144; hit rate given a target 22.6 → 29.5% (rifles 22.8 → 29.2%, rifle standing by distance 28.6 / 26.3 / 21.8 / 18.9 / 15.9 → 38.0 / 32.8 / 27.2 / 25.8 / 21.8%, moving 15.6 / 9.8 / 7.9 → 20.0 / 11.9 / 9.6%; pistols 18.7 → 23.5%, SMGs 30.8 → 35.6%, snipers 26.7 → 62.7%); hits without such a target 5,830 → 2,658; rifle hit rate by bullet of the pull 18.7 / 24.8 / 27.2 / 23.4 / 16.5 / 20.2 → 24.8 / 30.2 / 33.1 / 31.4 / 25.0 / 26.1% (new block `hit_prob_by_bullet`); counter-strafe at target shots 77.7 → 78.9%; reactions n 10,026 → 10,885 and fired within 1.5 s 50.6 → 54.9%, the reaction quantiles unchanged on the 31 ms grid (mean 357.6 → 358.7 ms); rifle pulls by distance: taps 8.0 / 9.9 / 21.1 / 46.3 / 60.9 → 8.4 / 10.5 / 22.0 / 46.7 / 62.1%. Headshot rates, the kill counts, duels, speeds and bomb times do not depend on the selection. Against the committed file (768 rounds) the rebuild also adds the 35 rounds of the loader fix. The simulator read the reaction quantiles for the pre-aimed onset (min(0.55 × a draw, 0.16 s), shifted by `RT_MECH_S`); since this pass it reads none of them (2. below), so the rebuild changed only the pro side of the comparison.

**2. Where the reaction time went.** Timeline per appearance (40 rounds, rifles, the body's own state; pros: the trigger rows of `aim.json`'s cache, rifles):

- *Pre-aimed appearances.* The bots' crosshair left the enemy who had just appeared in it: in 28% of them the view turned away at more than 60°/s in the next tick, toward a new look target 40-170° from the enemy, because the rule brain reads the team memory, which knows the enemy at once, and re-planned its crosshair placement in that tick, while the body only noticed him 0.12 s later. The error to the aim point grew from 32 to 51 u (p50) in the first 4-6 ticks; the pros' stays at 27 u for 200 ms. View speed in the first 4 ticks p50 / p90: pros 7 / 35°/s, bots 17 / 481. The fix: nothing the player has not noticed moves his crosshair (`body.js` `lookHold`): 6 / 24°/s after, the error p50 25 u at the appearance and 20-22 u over the next 250 ms (final code, 40 rounds). With it alone the reaction given aimed was 281 ms on 40 rounds (pro 281) with the hand-set notice min(0.55 × reaction, 0.16 s); that is replaced by the measured readiness time of the trigger (the same perception delay the hazard was fitted with): 250 ms on 300 rounds, 30-60 ms faster than the pros at p10-p50, as the fitted trigger is on the pros' own paths (Known gaps).
- *Flick-needed appearances.* After the flick the bots fired p50 193 ms after its end (speed below 20% of the peak), the pros 16-62 ms. At the end the bots' error to the aim point was p50 90 u (tick error) against the pros' 35 u: the flick endpoint drawn from a normal with the mean gain (0.79) and the robust sd puts too few endpoints near the target (the measured gain is heavy-tailed, p50 0.885). The endpoints are now resampled from the measured pro flicks (`aim.json` `flick.endpoint_samples`, train, checked on val + test). After: the bots fire p50 129 ms after the flick's end, their error there p50 45 u (40 rounds), and the flick reaction moves 469 → 438 ms (pro 359); the rest is the error growth after the end (Known gaps, "Reaction after a flick").
- The definition of the reaction is not the cause: the bots' first shot at anyone after the appearance comes 0-16 ms (p50) before their first shot at the enemy who appeared (40 rounds; the pros' reaction counts any first shot with the enemy visible).

**3. Accuracy by bullet.** The figure's former comparison was between populations: the bots' shots with their target visible and within 10° of the crosshair, the pros' every shot with an enemy within 10° of the recorded view, visible or not. On that wider population the pros hit 16% on bullet 1 and 10% on bullets 13+; on the bots' population 25% and 26%. On the same population the bots hit less than the pros at every bullet (before: 23 / 23 / 21 / 17 / 15 / 14% against 25 / 30 / 33 / 31 / 25 / 26%). Bot against pro error of the bullet without the spread (view + bullet punch) to the head centre, rifles, the pros' visible-target shots of the replay (60 bot rounds, before):

- *Vertical:* the pros' bullets stay 6-10 u below the head centre through bullet 12 (p50); the bots' climbed from 8 u at bullet 1 to 2-4 u at bullets 8+, a quarter of them more than 6 u above the head centre at bullets 5-12 (p25 −6.5 to −6.8 u; pros −0.1 to 0.7 u). The recoil compensation 0.92 was a least-squares slope attenuated by the error of the reconstructed kick: the bot left 8% of the kick in the bullet. With the bullet of the pull as the instrument the slope is 0.996 (Ballistics, "Recoil compensation"). After: the bots' bullets stay 7-9 u below the head centre at every bullet (p50; p25 −1.9 to 1.4 u).
- *Horizontal:* the bots' crosshair was 1.2-1.6× further off sideways than the pros' at bullets 1-7 (p50 13.4 / 14.3 / 15.1 / 14.7 u against 11.0 / 10.5 / 9.2 / 10.2 u); after this pass it is the pros' at bullets 1-2 (p50 11.2 / 11.4 u against 11.0 / 10.5) and 1.3× at bullets 3-7 (12.2 / 13.2 against 9.2 / 10.2 u; Known gaps, "Horizontal crosshair error during sprays").

After: 28 / 26 / 24 / 22 / 20 / 18% against the pros' 25 / 30 / 33 / 31 / 25 / 26%; rifle hit rate overall 20.7 → 24.9% (pro 29.2%), standing by distance 31 / 21 / 15 / 13 / 10% → 35 / 27 / 19 / 17 / 10% (38 / 33 / 27 / 26 / 22%); shots per kill 19.4 → 16.5 (16.7, rifles 19.5).

**4. Time to kill** p50 stays 0.44 s (pro 0.19 s): p25 0.28 → 0.22 s (pro 0). A quarter of the pros' kills are a first shot that kills (a headshot); the bots' headshot kills are 44.7% against 54.0% (46.3% before), the head share of their hurts 15.4% against 20.6%: the replay of the pros' own shots predicts 16.4% heads where they got 23.6% (the proxy pose of the hitboxes, Ballistics validation).

**Outcomes.** Fights end sooner and more of them end with a kill: kills per round 6.66 → 6.99, explosions 27.0 → 19.7% (pro 19.8%), defuses 6.0 → 10.0% (11.3%), CT eliminations 30.7 → 35.7% (31.0%), plants 47.0 → 51.7% (56.9%), T win 57.7 → 55.3% (50.8%), time-outs 13.3 → 11.7% (5.5%); deaths after the plant T / CT 0.47 / 0.49 → 0.56 / 0.59 (0.55 / 0.70). **Worse:** engaged yaw reversals 0.585 → 0.409 per s (pro 0.605; not the endpoint model: both endpoint variants give 0.38-0.41 on 40 rounds; which of the other changes lowers it is not checked), rifle headshot kills 46.3 → 44.7% (pro 54.0%), the duel won by the player who dealt the first damage 0.825 → 0.803 (0.841).

**Scorecard** (`sim_rules.json`, the committed 100-round run, seeds 1-100, against main's): 57 / 66 / 30 → 61 / 63 / 29 close / off / far of 153 rows; the match run 48 / 62 / 25 → 61 / 52 / 22 of 135. Better in the rules run: the plant rate (far → close), T eliminations and time-outs (far → off), deaths after the plant (T and CT → close), the first-shot error already aimed and by distance, shots per kill, the rifle counter-strafe share, and grenade and post-plant rows that move with the fights. Worse: the rifle hit rate overall and by bullet (close → off: the pro side now has the killing shots and the bots' own population), the first-shot error after a flick (2.75° against 3.55°), the head share of rifle hits, engaged yaw reversals (close → far), CT rotations, the defuse time left and some grenade rows (not analysed; the fights now end sooner, 100 rounds). Two frame-time checks of `tests/sandbox_smoke.mjs` (the learned brain's frame under 50 ms, no frame over 50 ms) fail on the shared machine at a load of about 5, on main's code as well (74 ms); every functional check passes.

**Full matches** (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`; before = main's committed `sim_match.json`, the same command on `92b8981`; the runner's recorder covers the rounds where both teams bought fully):

| Measure | Before (main) | After | Pro |
|---|---|---|---|
| Rounds (full buy against full buy) | 947 (576) | 924 (537) | |
| Pistol round: T win | 70.0% | 57.5% | 47.9% |
| Pistol conversion | 82.5% | 76.3% | 76.7% |
| Eco / force against full: win rate | 13.2 / 36.0% | 16.8 / 33.9% | 12.5 / 30.1% |
| Rounds per match, mean; overtime | 23.7; 22.5% | 23.1; 12.5% | 20.4 |
| T win, first / second half | 62.3 / 62.8% | 59.4 / 59.0% | 49.6 / 51.2% |
| Full-buy rounds: T win / plant rate / kills per round | 58.7 / 47.4% / 6.69 | 58.5 / 48.4% / 6.96 | 50.8 / 56.9% / 6.69 |
| Full-buy rounds ending on time | 13.2% | 12.1% | 5.5% |
| Survivors per lost round, T / CT | 0.54 / 0.50 | 0.49 / 0.50 | 0.10 / 0.60 |
| Reaction p50, given aimed / after a flick (ms) | 375, 328 / 469 | 313, 250 / 438 | 297, 281 / 359 |
| Shots per kill; rifle headshot kills | 18.9; 47.3% | 16.5; 45.6% | 16.7; 54.0% |
| First-shot head error p50 (°); time to kill p50 (s) | 2.10; 0.45 | 1.63; 0.44 | 1.55; 0.19 |

The pistol round, where both sides fight with pistols at short range, moves furthest: T win 70.0 → 57.5% (pro 47.9%; 80 pistol rounds, a standard error of about 5.5 points), and with it overtime (22.5 → 12.5% of matches) and the round count. Full-buy rounds are unchanged within the noise (T win 58.7 → 58.5%); the match T side still wins 59% of the rounds of each half (pro 50%). Wall time 1,035 → 880 s with 2 workers on the shared machine.

**After merging with the correctness pass (main `2fb9569`, PR #29).** The tables above compare this pass with main `92b8981`. The correctness pass changes the order of a tick's shots (sub-tick moment), the defuse range, the C4 armor rule and where a body turns to a lost target; it does not touch the aim code. The merge conflicted only in the docs and generated files. `full_round_rifles`, rules against rules, 300 rounds each (seeds 1-300, `--no-labels`, the runner's recorders in 2 worker threads aggregated in seed order: the same summary as `tools/simulate.mjs --rounds 300 --seed 1 --no-labels`). "Before" = main `2fb9569` in a detached worktree; it reproduces main's published 300 rounds (T 57.0%, plants 48.7%, kills 6.86 per round). "After" = this branch merged with it. The committed `sim_rules.json` equals the after run's seeds 1-100 round for round. Pro: full-buy rounds (outcomes and deaths, `pro_reference.json`), `comms.json` (trades), this pass's `combat.json` (killing shots included) and `aim.json`.

| Measure | Before (main `2fb9569`) | After (merged) | Pro |
|---|---|---|---|
| T win | 57.0% | 58.0% | 50.8% |
| Plant rate | 48.7% | 49.3% | 56.9% |
| `ct_killed` / `t_killed` | 31.3 / 23.7% | 38.7 / 23.0% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 25.7 / 6.0 / 13.3% | 19.3 / 7.0 / 12.0% | 19.8 / 11.3 / 5.5% |
| Kills per round | 6.86 | 6.96 | 6.69 |
| Deaths before the plant T / CT | 2.71 / 3.11 | 2.82 / 3.07 | 3.02 / 2.42 |
| Deaths after the plant T / CT | 0.53 / 0.51 | 0.50 / 0.57 | 0.55 / 0.70 |
| Traded within 5 s T / CT | 21.7 / 11.4% | 21.5 / 11.1% | 24.1 / 20.5% |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 172 / 234 / 375 / 641 / 969 | 109 / 188 / 313 / 531 / 875 | 141 / 234 / 297 / 406 / 641 |
| Reaction p50 given aimed / after a flick (ms) | 328 / 453 | 250 / 438 | 281 / 359 |
| Already aimed at the appearance; fired within 1.5 s | 54.9%; 63.7% | 57.2%; 68.0% | 65.1%; 54.9% |
| Head error at the first shot p50, all / aimed / flick (deg) | 2.11 / 1.66 / 3.08 | 1.61 / 1.31 / 2.70 | 1.55 / 1.19 / 3.55 |
| First-shot error p50 by distance (deg) | 3.75 / 1.74 / 1.27 / 0.99 / 0.75 | 2.95 / 1.43 / 1.03 / 0.82 / 0.54 | 3.57 / 1.59 / 0.99 / 0.71 / 0.54 |
| Rifle hit rate by bullet 1 / 2 / 3-4 / 5-7 / 8-12 / 13+ | 23 / 23 / 21 / 17 / 16 / 15% | 28 / 26 / 24 / 22 / 19 / 19% | 25 / 30 / 33 / 31 / 25 / 26% |
| Rifle P(hit) overall; standing by distance | 20.8%; 31 / 21 / 16 / 13 / 10% | 24.8%; 36 / 27 / 20 / 16 / 9% | 29.2%; 38 / 33 / 27 / 26 / 22% |
| Shots per kill | 19.3 | 16.7 | 16.7 (rifles 19.5) |
| Rifle headshot kills; head share of rifle hurts | 48.1%; 17.2% | 44.8%; 15.4% | 54.0%; 20.6% |
| Time to kill p25 / p50 / p75 (s) | 0.23 / 0.44 / 0.75 | 0.22 / 0.44 / 0.67 | 0.00 / 0.19 / 0.41 |
| Counter-strafe (rifle shots < 34%) | 90.6% | 89.5% | 86.4% |
| Yaw reversals per engaged s | 0.606 | 0.394 | 0.605 |
| Still / walk / run share of alive time | 0.266 / 0.276 / 0.396 | 0.266 / 0.274 / 0.398 | 0.195 / 0.228 / 0.476 |

- **The aim results hold on the merged code.** Every aim measure is within a few ms or a few tenths of a point of the pass on `92b8981`. Reaction p50 is 313 / 250 / 438 ms (overall / aimed / flick), first-shot error p50 1.61°, rifle hit rate by bullet 28 / 26 / 24 / 22 / 19 / 19%, shots per kill 16.7.
- **Outcomes.** T win 57.0 → 58.0% (one standard error). The `ct_killed` rise is all after the plant. Of the 146 → 148 planted rounds, 77 → 58 end with the explosion, 51 → 69 with the CTs eliminated and 18 → 21 with a defuse. Before the plant, `ct_killed` / `t_killed` / time-outs are 43 / 71 / 40 → 47 / 69 / 36 rounds. So the retaking CTs fight and die instead of the bomb exploding without a fight. CT deaths after the plant move 0.51 → 0.57 (pro 0.70) and explosions 25.7 → 19.3% (pro 19.8%), while `ct_killed` overshoots (38.7 against 31.0%). On `92b8981` the same pass gave 30.7 → 35.7%. The CTs' low elimination of the Ts (`t_killed` 23.0 against 32.4%) and the time-outs (12.0 against 5.5%) are unchanged gaps.
- **Engaged yaw reversals: the cause, checked.** They fell 0.606 → 0.394 per engaged second (pro 0.605). On the merged code, seeds 1-40, the rate is 0.368 with the look hold (`body.js` `lookHold`) and 0.551 with it disabled (reaction given aimed p50 234 against 297 ms). So most of the drop is the look hold.
  - Before it, in 28% of the pre-aimed appearances the crosshair swung off the enemy at more than 60°/s toward the brain's new look target, then back once he was noticed. Each swing and return counts as a reversal.
  - The pros do not do that: their view speed is 7 / 35°/s at p50 / p90 in the first 60 ms. The former rate matched the pros' for the wrong reason.
  - The reversals still missing are the pros' small corrections while tracking (Known gaps, "Tracking micro-motion"), not something to put back. Not fixed.
- **Headshots.** Rifle headshot kills fell 48.1 → 44.8% (pro 54.0%) and the head share of rifle hurts 17.2 → 15.4% (20.6%). The drop is in the spray bullets only. The head share of rifle hits by bullet of the pull moved:
  - bullets 1 / 2: 15.6 / 14.3% → 16.3 / 17.8%;
  - bullets 3-4 / 5-7 / 8+: 17.4 / 21.0 / 23.7% → 13.7 / 14.5 / 11.5%.

  With the compensation 0.92 the spray bullets climbed to the head centre and above it. With the instrumented 0.996 they stay 7-9 u below it, as the pros' do. The replay of the pros' own shots predicts 16.4% heads where they got 23.6%, so the head deficit is in the proxy pose of the hitboxes (Known gaps, "Headshots and one-shot kills"), which the climbing bullets partly hid. Not fixed here.

**Full matches on the merged code** (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`, the committed `sim_match.json`, 873 rounds, 804 s with 2 workers on the shared machine; before = main's committed run on `2fb9569`, 855 rounds):

| Measure | Before (main `2fb9569`) | After (merged) | Pro |
|---|---|---|---|
| Rounds (full buy against full buy) | 855 (481) | 873 (530) | |
| Full-buy rounds: T win / plants / kills per round | 56.5 / 45.7% / 6.87 | 58.1 / 49.1% / 6.98 | 50.8 / 56.9% / 6.69 |
| Full-buy rounds: `ct_killed` / `t_killed` / exploded / defused / time-outs | 32.4 / 26.6 / 24.1 / 6.4 / 10.4% | 35.5 / 23.6 / 22.6 / 7.0 / 11.3% | 31.0 / 32.4 / 19.8 / 11.3 / 5.5% |
| Pistol round: T win; pistol winner wins round 2 | 60.0%; 73.4% | 58.8%; 82.5% | 47.9%; 76.7% |
| Eco / force against full: win rate | 17.5 / 35.8% | 11.1 / 29.4% | 12.5 / 30.1% |
| Rounds per match; matches with overtime | 21.4; 3 | 21.8; 5 | 20.4 |
| T win, first / second half | 59.6 / 58.3% | 60.6 / 56.1% | 49.6 / 51.2% |
| Survivors per lost round, T / CT | 0.44 / 0.47 | 0.46 / 0.48 | 0.10 / 0.60 |
| Reaction p50, given aimed / after a flick (ms) | 375, 328 / 453 | 313, 250 / 438 | 297, 281 / 359 |
| Shots per kill; rifle headshot kills | 18.5; 48.3% | 16.3; 42.6% | 16.7; 54.0% |
| First-shot head error p50 (°); time to kill p50 (s) | 2.02; 0.44 | 1.62; 0.44 | 1.55; 0.19 |

Eco and force buys against a full buy now win as often as the pros' do (11.1 / 29.4% against 12.5 / 30.1%): the full-buy side's better aim wins the uneven fights. Everything else is within the noise of 40 matches (80 pistol rounds: about 5.5 points; the full-buy T win: about 2.2 points).

**Scorecard on the merged code** (against main's): the rules run (`sim_rules.json`, seeds 1-100) moves 56 / 70 / 27 → 63 / 62 / 28 close / off / far of 153 rows (25 rows to a better status, 18 to a worse one); the match run 59 / 52 / 24 → 60 / 54 / 21 of 135 (15 better, 10 worse).
- **Better in the rules run:** the T win, explosions, defuses, time-outs, the plant rate, CT deaths after the plant, the retake rows (defused 12.8 → 20.7% of the plants, pro 20.2%; no CT within 600 u 61.7 → 44.8%, pro 41.7%), the first-shot error (all, already aimed, by distance) and the rifle pulls by distance.
- **Worse in the rules run:**
  - T deaths after the plant (0.52 → 0.76 per round, pro 0.55; 0.50 over the 300 rounds, so seeds 1-100 carry the noise);
  - the rifle hit rate overall, standing by distance and by bullet. The bots' own rates rose (overall 21.1 → 23.8%), but the pro side now has the killing shots (`combat.json` 22.8 → 29.2%), so these rows show the honest gap;
  - the rifle headshot rate and the head share (above);
  - engaged yaw reversals (above);
  - some grenade rows that move with the rounds.

The blind test was exported with its documented seed (`python tools/export_blindtest.py --seed 20261202`): 16 pro and 16 bot clips (the bot replays reached the 7.8 MB budget after 16 rounds instead of 15).

**After merging with the rebuilt stats files (main `65eaf2d`, PR #30).**
- **combat.json, rebuilt again.** The stats rebuild rebuilds `combat.json` too, so it was rebuilt cold once more with both changes in `build_combat.py` (cache version 4, `combat_v4`): the rebuild's round ids, reference groups, begin events and time-to-aim stop at a death, plus this pass's tick-before selection and `hit_prob_by_bullet` (now also per group).
  - The selection-dependent blocks equal this pass's: `hit_prob`, `hit_prob_by_bullet`, `reaction_ms`, `burst`, `counter_strafe`.
  - The definition-dependent blocks equal the rebuild's: `bomb`, `time_to_aim_ms`, `times`, `duels`, the headshots.
  - The full-buy group's rifle hit rate is 28.4% with the killing shots (22.3% without).
- **Reference group.** Since the rebuild the pro reference of `full_round_rifles` is the full-buy group for every block but `aim.json` (all rounds).
- **Runs** as above.
  - "Before" is main `65eaf2d`'s code, run in a detached checkout of the rebuild's branch, whose simulator files equal main's. It reproduces main's published 300 rounds (T 57.3%, plants 45.3%).
  - "After" is this branch merged with it, run in a scratch checkout byte-identical to the merged tree in `web/`, `cs2bot/` and `tools/`. The committed `sim_rules.json` equals its seeds 1-100.
- **Deaths.** The bots' deaths after the plant no longer count the C4 blast after the round end (the rebuild's recorder), so they are lower than in the tables above.

| Measure | Before (main `65eaf2d`) | After (merged) | Pro |
|---|---|---|---|
| T win | 57.3% | 55.3% | 50.8% |
| Plant rate | 45.3% | 47.7% | 56.6% |
| `ct_killed` / `t_killed` | 36.0% / 23.0% | 32.7% / 22.3% | 31.0% / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 21.3% / 7.0% / 12.7% | 22.7% / 6.7% / 15.7% | 19.8% / 11.3% / 5.5% |
| Kills per round | 6.73 | 6.59 | 6.69 |
| Deaths before the plant T / CT | 2.81 / 3.14 | 2.75 / 3.06 | 3.02 / 2.43 |
| Deaths after the plant T / CT | 0.36 / 0.41 | 0.36 / 0.43 | 0.55 / 0.69 |
| Traded within 5 s T / CT | 20.3% / 9.4% | 23.3% / 10.1% | 23.7% / 19.8% |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 172 / 234 / 375 / 625 / 969 | 125 / 188 / 297 / 516 / 859 | 156 / 234 / 297 / 406 / 641 |
| Reaction p50 given aimed / after a flick (ms) | 328 / 453 | 250 / 422 | 281 / 352 |
| Already aimed at the appearance; fired within 1.5 s | 55.7%; 65.1% | 56.6%; 66.9% | 64.2%; 53.6% |
| Head error at the first shot p50, all / aimed / flick (deg) | 2.01 / 1.65 / 2.87 | 1.61 / 1.29 / 2.62 | 1.55 / 1.19 / 3.55 |
| First-shot error p50 by distance (deg) | 3.52 / 1.72 / 1.24 / 0.97 / 0.56 | 2.89 / 1.39 / 1.09 / 0.82 / 0.62 | 3.57 / 1.59 / 0.99 / 0.71 / 0.54 |
| Rifle hit rate by bullet 1 / 2 / 3-4 / 5-7 / 8-12 / 13+ | 23 / 23 / 20 / 17 / 16 / 14% | 27 / 26 / 24 / 23 / 20 / 17% | 25 / 30 / 33 / 31 / 25 / 26% |
| Rifle P(hit) overall; standing by distance | 20.6%; 31 / 21 / 17 / 13 / 10% | 24.6%; 35 / 27 / 21 / 14 / 9% | 28.4%; 37 / 32 / 27 / 25 / 19% |
| Shots per kill | 19.3 | 16.8 | 16.7 (rifles 19.5) |
| Rifle headshot kills; head share of rifle hurts | 49.7%; 17.5% | 44.7%; 15.4% | 54.9%; 20.9% |
| Time to kill p25 / p50 / p75 (s) | 0.28 / 0.44 / 0.69 | 0.22 / 0.44 / 0.73 | 0.00 / 0.19 / 0.41 |
| Counter-strafe (rifle shots < 34%) | 90.7% | 89.9% | 86.0% |
| Yaw reversals per engaged s | 0.585 | 0.393 | 0.562 |
| Still / walk / run share of alive time | 0.272 / 0.269 / 0.397 | 0.27 / 0.274 / 0.394 | 0.196 / 0.228 / 0.474 |

- **The aim results hold again.**
  - Reaction p50 375 → 297 ms (full-buy pros 297); given aimed 328 → 250 (281); after a flick 453 → 422 (352).
  - First-shot error p50 2.01 → 1.61° (1.55).
  - Rifle hit rate by bullet 23 / 23 / 20 / 17 / 16 / 14 → 27 / 26 / 24 / 23 / 20 / 17%.
  - Shots per kill 19.3 → 16.8 (16.7).
- **Outcomes, within about one standard error each.**
  - T win 57.3 → 55.3% (pro 50.8%), plants 45.3 → 47.7% (56.6%), `ct_killed` 36.0 → 32.7% (31.0%).
  - Time-outs 12.7 → 15.7% (5.5%): 38 → 47 rounds without a plant. The two earlier comparisons of the same pass went the other way (13.3 → 11.7% on `92b8981`, 13.3 → 12.0% on `2fb9569`), so this is not attributed to the pass.
- **Headshots.** Rifle headshot kills 49.7 → 44.7% (full-buy pros 54.9%). Again the drop is in the spray bullets: the head share of rifle hits at bullets 5-7 / 8+ is 21.3 / 21.7% → 15.9 / 16.9%, at bullets 1 / 2 16.7 / 16.2% → 15.7 / 14.9%.
- **Yaw reversals:** 0.585 → 0.393 per engaged second (full-buy pros 0.562). This is the look hold (above).

**Full matches on the code merged with the stats rebuild** (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`, the committed `sim_match.json`, 911 rounds, 937 s with 2 workers; before = main's committed run on `65eaf2d`, 957 rounds). Since the rebuild the match reference is all pro rounds.

| Measure | Before (main `65eaf2d`) | After (merged) | Pro (all rounds) |
|---|---|---|---|
| T win / plants / time-outs | 61.9 / 44.9 / 11.0% | 54.9 / 42.6 / 9.5% | 50.2 / 54.2 / 3.1% |
| `ct_killed` / `t_killed` / exploded / defused | 39.5 / 20.6 / 22.4 / 6.6% | 35.7 / 28.6 / 19.2 / 6.9% | 33.9 / 34.5 / 16.3 / 12.2% |
| Kills per round | 6.67 | 6.75 | 6.70 |
| T win, first / second half | 63.5 / 63.7% | 55.0 / 55.8% | 49.6 / 51.2% |
| Pistol round: T win; pistol winner wins round 2 | 63.8%; 82.3% | 58.8%; 80.0% | 47.9%; 76.7% |
| Eco / force against full: win rate | 17.2 / 33.1% | 17.2 / 29.1% | 12.5 / 30.1% |
| Rounds per match; matches with overtime | 23.9; 8 | 22.8; 5 | 20.4 |
| Survivors per lost round, T / CT | 0.55 / 0.48 | 0.41 / 0.46 | 0.10 / 0.60 |
| Reaction p50, given aimed / after a flick (ms) | 375, 344 / 453 | 313, 250 / 438 | 297, 281 / 359 |
| Shots per kill; rifle headshot kills; pistol headshot kills | 18.6; 50.4%; 52.9% | 16.9; 43.9%; 50.5% | 16.7; 54.0%; 78.2% |
| First-shot head error p50 (°); time to kill p50 (s) | 2.04; 0.47 | 1.64; 0.45 | 1.55; 0.19 |

- **The T side's win rate over all match rounds moves 61.9 → 54.9%** (pro 50.2%): the CTs eliminate the Ts more often (`t_killed` 20.6 → 28.6%, pro 34.5%) and both halves move toward 50%. That is about three standard errors on 911 rounds. On the code merged with the correctness pass, the same pass moved the full-buy T win 56.5 → 58.1%, so part of the move is the draw of 40 matches.
- **Pistol headshots:** 52.9 → 50.5% on 1,328 pistol kills, so the rules run's pistol headshot row (13 kills) is noise.

**Scorecard on the code merged with the stats rebuild** (against main's; the headline counts the independent rows since the rebuild):
- **Rules run** (`sim_rules.json`, seeds 1-100): 47 / 56 / 16 → 46 / 52 / 21 close / off / far of 119 rows (19 to a better status, 24 to a worse one).
  - Better: the T win, both wipe-outs, the duel standing against moving, the first-shot error rows, the retake reach and the CTs alive at the plant.
  - Worse: the rifle hit rate rows (the bots' rate rose, but the full-buy pro side now has the killing shots, 22.3 → 28.4%) and the headshot rows (rifle 52.4 → 42.6% of 646 kills; pistol on 13 kills).
  - Also worse: the first-shot hit rate by distance on seeds 1-100. Over the 300 rounds it is 29 / 24 / 19 / 18 / 14% → 36 / 30 / 24 / 19 / 13%, while the pros' rises with distance (23 / 21 / 21 / 28 / 34%).
  - Also worse: engaged yaw reversals, and grenade and round-flow rows that move with seeds 1-100.
- **Match run:** 41 / 55 / 20 → 46 / 52 / 18 of 116 (17 better, 14 worse). Better: the T win, the halves, the wipe-outs, explosions, rounds per match. Worse: the rifle hit and headshot rows, yaw reversals, some grenade rows.
- **Blind test:** exported with its documented seed, 15 pro and 15 bot clips.

### Integration pass: the stats files on the 803 rounds, reference groups and definitions (before / after)

This branch changes no bot logic (`body.js` `DEFAULT_REACTIONS`, the fallback without `behaviour.json`, only mirrors the rebuilt file). What changes for the simulator is its inputs: the stats files that were built before the loader fix of PR #16 (768 rounds; the movement cache 766) were rebuilt on the 803 valid rounds (docs/STATS.md lists every file and its round counts): `combat.json` (the reaction given aimed, which times the pre-aimed adjustment, an input no longer read since the aim accuracy pass merged after this one; plant and defuse times), `behaviour.json` (the grenade-reaction mechanism, mirrored in `body.js` `DEFAULT_REACTIONS`), `movement.json` (the gait fits: the step radius of the walk model 1,250 u instead of 1,100 u, the windows 3 / 45 / 10 s, the stop shares), `tplans.json` (a library of 464 pro rounds instead of 438), `utility.json` (the lineups), `ctplans.json` (set-ups, hazards, throw plans; the molotov reactive radius 700 u instead of 800 u) and `postplant.json` (the throw fits). What changes for the comparison is the definitions (QA F5, F6, F8, STATS-2 to STATS-6): every pro number of a run's `reference` block comes from the pro rounds of the scenario's group (the full-buy rounds of `common.full_buy_flags` for `full_round_rifles`, all rounds for the matches), the kills of the C4 blast after the round end are counted apart (`c4_deaths_per_round`), the time-to-aim shares and quantiles are over the appearances without a pre-fire, and the scorecard counts calibration checks and rows against another pro group apart (docs/SCORECARD.md).

The tables of this section up to "Merge check on main `92b8981`" are the pass on main `92b8981`; the numbers on the code merged with the correctness pass (PR #29) are in the last paragraph, "After merging with the correctness pass". "Before" = main `92b8981` run in a detached copy with this branch's passive recorders and runners (`recorder.js`, `ppmetrics.js`, `simulate.mjs`, `simulate_match.mjs`; they draw no random numbers), so both columns use the same definitions: its rounds are main's published ones (seeds 1-300: T 57.7%, plants 47.0%, explosions 27.0%; the committed 100-round `sim_rules.json` round for round, except the kill counts of the 9 rounds in which the blast killed players after the round end). "After" = this branch. `full_round_rifles`, rules against rules, seeds 1-300 (`node tools/simulate.mjs --scenario full_round_rifles --rounds 300 --seed 1 --no-labels`); pro = the full-buy rounds (364). The rebuilt library and set-ups change the pro round that the T and CT teams copy from the first tick, so the two columns are two independent samples of 300 rounds: a share has a standard error of about 2.8 points, a difference of about 4 points.

| | Before (main, new definitions) | After (rebuilt inputs) | Pro (full buy) |
|---|---|---|---|
| T win | 57.7% | 59.7% | 50.8% |
| Plants | 47.0% | 48.7% | 56.6% |
| Round ends: CT eliminated / T eliminated / exploded / defused / time | 30.7 / 23.0 / 27.0 / 6.0 / 13.3% | 38.7 / 22.3 / 21.0 / 6.7 / 11.3% | 31.0 / 32.4 / 19.8 / 11.3 / 5.5% |
| Plant time p25 / p50 / p75 / p90 | 66.5 / 78.7 / 93.9 / 103.5 s | 69.3 / 85.3 / 97.5 / 109.2 s | 60.9 / 84.1 / 96.7 / 105.7 s |
| Plants after 90 s (share of plants) | 32.6% | 40.4% | 38.3% |
| Kills per round | 6.54 | 6.78 | 6.69 |
| Deaths per round before the plant, T / CT | 2.65 / 3.05 | 2.72 / 3.18 | 3.02 / 2.43 |
| Deaths per round after the plant (to the round end), T / CT | 0.41 / 0.43 | 0.39 / 0.49 | 0.55 / 0.70 |
| Deaths by the C4 blast after the round end, per 100 rounds, T / CT | 6.0 / 6.0 | 4.0 / 5.3 | 1.65 / 0.55 |
| Deaths traded within 5 s, T / CT | 23.1 / 10.9% | 22.5 / 10.2% | 23.7 / 19.8% |
| Reaction p50, all / already aimed | 375 / 336 ms | 375 / 328 ms | 297 / 281 ms |
| Already aimed at the appearance (no pre-fire) | 55.0% | 55.4% | 64.2% |
| Time to aim p50; not aimed within 1.5 s | 188 ms; 7.2% | 203 ms; 6.6% | 281 ms; 9.4% |
| Counter-strafe share (rifles and pistols) / rifle headshot rate | 91.0 / 46.3% | 91.0 / 48.8% | 85.5 / 54.9% |
| CT rotations per round | 0.88 | 0.97 | 1.07 |

- **The definitions alone** (main's rounds, old against new recorder): the post-plant deaths fall from T 0.47 / CT 0.49 to 0.41 / 0.43 per round, because 6 T and 6 CT deaths per 100 rounds came from the blast after the round end (the pros count to the round end; their blast deaths are 1.65 / 0.55 per 100 full-buy rounds, so the bots die in the blast several times as often: after this pass T 4.0 / CT 5.3 per 100 rounds; Known gaps). The share of appearances not aimed within 1.5 s is 17.2% of the not-aimed appearances on main and 7.2% of all appearances without a pre-fire (the pros' denominator; pro 9.4% in full buys, 9.0% over all rounds now that the pro scan stops at a death, 6.5% before). The already-aimed share leaves out the pre-fired appearances (54.9 → 55.0%). On the pro side the counter-strafe share is 85.5% in full buys against 81.1% over all rounds (81.3% on main's 768 rounds) (pistols are 17% of those shots over all rounds and 1% in full buys), the CTs reach Catwalk and Middle later (median 22.0 / 47.2 s in full buys against 16.0 / 29.8 s; reach 54 / 56% against 58 / 61%), and the movement, view and grenade-reaction targets are those of the full-buy rounds.
- **The rebuilt inputs** (same definitions): the plant times move to the pros' (p50 78.7 → 85.3 s, pro 84.1; plants after 90 s 32.6 → 40.4%, pro 38.3%) with the larger T library; these rows are calibration checks, since the T plans copy the pro plant times. CT eliminations rise 30.7 → 38.7% (2.1 standard errors; CT deaths before the plant 3.05 → 3.18, pro 2.43) and explosions fall 27.0 → 21.0% (pro 19.8%); the T win moves 57.7 → 59.7% (0.5 standard errors). The blast deaths fall (T 6.0 → 4.0, CT 6.0 → 5.3 per 100 rounds). The aim and reaction rows move little (reaction p50 375 ms both, already aimed 55.0 → 55.4%, rifle headshots 46.3 → 48.8%): no aim code changed, and of these rows only the reaction given aimed reads the rebuilt `combat.json` quantiles directly (they time the pre-aimed adjustment; 336 → 328 ms).
- **STATS-2, the plant tail:** the truncated tail the QA found (9% of the bots' plants after 90 s against 38.6% of the pros') came from the 80 s execute cap, which the T plans removed (PR #24): on main 32.6% of the plants come after 90 s, on this branch 40.4% (pros 38.3%). The new scorecard row "Plants after 90 s" keeps a truncated tail from hiding behind the median of the quantile errors.

**Scorecard** (`node tools/scorecard.mjs`; the rule-brain run is the committed `sim_rules.json`, seeds 1-100). The headline now counts only the independent rows (docs/SCORECARD.md "Which rows count"): 26 rows are calibration checks (plant times, the grenades per round, first arrivals and reach, the 0-20 s positions, the stop, hold, post-kill and corner draws, the flash turn knots, the aim point) and 11 compare with all pro rounds because no full-buy reference exists (`aim.json`, the intent labels). Main's scorecard counted all of them: 57 close / 66 off / 30 far of 153 rows. In three steps:

| Rule-brain run (100 rounds) | Independent rows | Calibration checks | Against all pro rounds |
|---|---|---|---|
| Main (old definitions, every row counted) | (57 / 66 / 30 of 153 in all; on the rows that are independent now 47 / 48 / 22 of 117) | | |
| Main's rounds, new definitions and references | 48 / 51 / 20 of 119 | 7 / 11 / 8 of 26 | 3 / 7 / 1 of 11 |
| This branch (rebuilt inputs) | 46 / 54 / 19 of 119 | 7 / 12 / 7 of 26 | 2 / 7 / 2 of 11 |
| Same, 300 rounds: main's rounds / this branch | 43 / 58 / 18 → 46 / 55 / 18 of 119 | 9 / 14 / 3 → 10 / 11 / 5 of 26 | 2 / 6 / 2 → 3 / 5 / 2 of 10 |

Three rows are new: plants after 90 s (a calibration check, off) and the T and CT deaths by the C4 blast per 100 rounds (6 / 8 against 1.65 / 0.55: off and far on the committed run). Every row whose status changed between main's scorecard and this branch's, with its difference (points, relative error, total variation or r) at each step; the last column is the same comparison on 300 rounds (main's rounds with the new definitions → this branch), which says whether a change on 100 rounds is more than noise:

| Row | main | definitions | rebuilt inputs | 300 rounds (definitions → rebuilt) |
|---|---|---|---|---|
| T win rate | close (3.2 pts) | close (3.2 pts) | off (5.2 pts) | off (6.9 pts) → off (8.9 pts) |
| Round end: T wiped out (t_killed, CT win) | far (12.4 pts) | far (12.4 pts) | off (9.4 pts) | off (9.4 pts) → off (10.1 pts) |
| Round end: Time ran out | far (13.5 pts) | far (13.5 pts) | off (6.5 pts) | off (7.8 pts) → off (5.8 pts) |
| Plant rate | far (12.9 pts) | far (12.6 pts) | off (7.6 pts) | off (9.6 pts) → off (7.9 pts) |
| Site A share of plants | off (5.7 pts) | off (5.5 pts) | close (0.7 pts) | close (1.1 pts) → close (1.0 pts) |
| T: share of rounds reaching each callout (calibration) | close (3.7 pts) | off (5.6 pts) | off (5.1 pts) | close (4.8 pts) → close (4.9 pts) |
| T positions, after the plant | close (r 0.80) | off (r 0.78) | off (r 0.78) | close (r 0.81) → off (r 0.76) |
| CT positions, after 75 s | off (r 0.74) | off (r 0.73) | close (r 0.80) | close (r 0.82) → close (r 0.85) |
| Rifle trigger pulls by distance (units) | close (0.09) | off (0.10) | off (0.13) | off (0.12) → off (0.13) |
| Rifle hit probability by distance, standing | off (5.4 pts) | close (5.0 pts) | close (3.9 pts) | close (5.0 pts) → close (4.5 pts) |
| Shots per rifle pull | close (0.11) | close (0.14) | off (0.16) | off (0.15) → off (0.15) |
| Counter-strafe share (rifle) | off (5.3 pts) | off (5.7 pts) | close (4.9 pts) | off (5.0 pts) → off (5.1 pts) |
| Duel win, I stand and the enemy moves | close (0.4 pts) | close (3.5 pts) | off (11.7 pts) | close (4.0 pts) → off (8.0 pts) |
| Crosshair error at the first shot, already aimed (deg) (pro: all rounds) | off (0.32) | off (0.32) | far (0.41) | far (0.39) → far (0.36) |
| Crosshair error at the first shot, after a flick (deg) (pro: all rounds) | close (0.13) | close (0.13) | off (0.21) | close (0.15) → off (0.18) |
| T smokes per round (calibration) | off (0.16) | off (0.16) | close (0.13) | close (0.11) → close (0.15) |
| T flashes per round (calibration) | far (0.35) | far (0.35) | off (0.33) | off (0.34) → off (0.33) |
| T HE grenades per round (calibration) | off (0.24) | off (0.24) | far (0.41) | off (0.20) → off (0.35) |
| T molotovs / incendiaries per round (calibration) | off (0.31) | off (0.31) | far (0.35) | off (0.28) → far (0.37) |
| CT smokes per round (calibration) | far (0.36) | far (0.36) | off (0.35) | off (0.34) → off (0.33) |
| T flash: enemies blinded per flash | off (0.17) | off (0.17) | close (0.12) | close (0.14) → close (0.13) |
| CT flash: enemies blinded per flash | off (0.34) | off (0.34) | far (0.41) | off (0.29) → far (0.39) |
| Teammate blind duration | far (0.35) | off (0.32) | off (0.22) | off (0.31) → off (0.16) |
| CT HE damage to enemies per round | close (0.11) | close (0.13) | off (0.21) | off (0.23) → off (0.23) |
| CT rotations per round | close (0.14) | close (0.13) | off (0.22) | off (0.18) → close (0.10) |
| Rounds with a CT rotation | close (3.1 pts) | close (3.0 pts) | off (7.0 pts) | off (7.0 pts) → close (4.0 pts) |
| CT rotation start (s into the round) | off (0.15) | off (0.18) | close (0.05) | off (0.15) → close (0.15) |
| CT rotation start after the first information on that side | close (0.12) | close (0.13) | off (0.22) | close (0.08) → close (0.14) |
| T reactive HE grenades per round | far (0.38) | off (0.21) | close (0.12) | off (0.22) → close (0.09) |
| Defuse attempts per planted round | off (0.28) | off (0.25) | close (0.02) | far (0.43) → far (0.36) |
| Retake: no CT ever within 600 u of the bomb | off (10.6 pts) | off (11.5 pts) | far (18.4 pts) | far (17.4 pts) → far (16.0 pts) |
| T distance to the bomb at the explosion | close (0.01) | close (0.10) | off (0.16) | close (0.12) → off (0.19) |
| View still on calm ticks | close (4.8 pts) | off (5.1 pts) | off (6.0 pts) | off (6.2 pts) → off (5.6 pts) |
| Unexplained big turns per minute | close (0.08) | off (0.16) | close (0.12) | close (0.13) → close (0.09) |
| Flash: thrower's teammates with LOS to the pop who turned away | close (2.5 pts) | close (3.9 pts) | off (6.8 pts) | close (3.2 pts) → off (5.4 pts) |
| Flash: turned away by visible time before the pop (s) | far (12.5 pts) | far (12.8 pts) | off (9.7 pts) | off (9.8 pts) → off (10.3 pts) |
| Flash: throwers with LOS to their own pop who turned away | off (8.7 pts) | off (11.5 pts) | far (12.2 pts) | off (11.8 pts) → far (15.3 pts) |
| CT flash: the thrower blinded per flash | off (0.32) | off (0.32) | far (0.39) | off (0.35) → far (0.39) |
| Molotov: out of reach at the landing by visible time (s) | far (24.4 pts) | far (24.3 pts) | off (7.9 pts) | off (10.1 pts) → off (8.8 pts) |
| HE: players in reach moving (>= 100 u/s) at the release | off (6.1 pts) | close (3.9 pts) | close (3.3 pts) | off (7.1 pts) → close (0.2 pts) |
| HE: out of reach at the landing by visible time (s) | off (8.9 pts) | off (8.3 pts) | far (13.6 pts) | off (7.9 pts) → off (10.9 pts) |
| Time share still / walk / run / crouch | off (5.5 pts) | close (4.4 pts) | close (4.9 pts) | close (4.9 pts) → close (4.7 pts) |
| Run episode (s) | off (0.25) | close (0.15) | close (0.15) | close (0.15) → close (0.15) |
| Holding an area: still / walk / run / crouch (calibration) | off (5.1 pts) | close (4.9 pts) | off (5.3 pts) | off (5.5 pts) → off (5.4 pts) |
| Stop duration, >= 0.6 x max to still (s) | off (0.18) | close (0.00) | close (0.00) | close (0.00) → close (0.00) |
| Peek type mix (exposures) | far (0.28) | far (0.25) | off (0.24) | far (0.25) → far (0.26) |
| CT: callout of the first contact (share of rounds) | close (2.8 pts) | close (3.7 pts) | off (5.7 pts) | close (3.6 pts) → close (4.2 pts) |

Why they changed:

- **Definitions and references (column 3):** 13 rows change status with the same bot rounds. In all of them the pro value changed, to the full-buy group or (the teammate blind duration) the full-buy group rebuilt on the 803 rounds: the movement and view targets (`movement.json` / `behaviour.json` `groups.full_buy`: the time shares off → close, run episodes off → close, stop durations off → close, the hold mix off → close, the view still on calm ticks and the unexplained big turns close → off, HE players moving at the release off → close), the shooting rows of `combat.json` `groups.full_buy` (the rifle hit table off → close, the rifle trigger pulls by distance close → off), the teammate blind duration (`utility.json` full buy, far → off), the T reactive HE grenades (`ctplans.json` `per_round_full_buy` by the common definition, far → off), the T position heatmap after the plant (`heatmaps.json` `groups.full_buy`, r 0.80 → 0.78, close → off) and the T reach by callout (`combat.json` `groups.full_buy.times`, close → off; a calibration check now). The bot-side definitions (the C4 kills apart, the pre-fire denominators) move numbers but change no status on this run.
- **Rebuilt inputs (column 4):** 38 rows change status. Each round copies another pro round than on main from its first tick, so many of these are a 100-round row crossing a border: on 300 rounds only 11 of them move the same way. Toward the pros: the CT rotation start (off → close), the T reactive HE grenades (close), plants after 90 s (calibration check). Away from the pros: the standing-against-moving duel (300 rounds: 72.5 → 68.5%, pro 76.5%), the crosshair error after a flick (against all pro rounds), T molotovs per round (calibration check: drawn at the pros' rate, thrown less), CT flashes (enemies blinded 0.53 → 0.45 per flash, pro 0.74; the CT throws are copied from `ctplans.json`, rebuilt with the rebuilt lineups), the throwers' own and their teammates' turn away from a flash and the CT thrower blinded by his own flash (`behaviour.json` rebuilt), the Ts' distance to the bomb at the explosion (p50 1.72 → 1.64 km, pro 1.90 km). The other 27 cross a border on these 100 rounds but keep their status on 300 rounds (for example the T win close → off: 54 → 56% on 100 rounds, 57.7 → 59.7% on 300, off both times; time-outs far → off: 19 → 12% on 100 rounds, 13.3 → 11.3% on 300, off both times).

**Full matches** (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`, the committed `web/data/sim/sim_match.json`; 946 rounds, 1,045 s with 2 workers on the shared machine). The match summary now records every round of the matches and compares it with all 803 pro rounds (main recorded only the rounds in which both teams bought fully, 576 of 947, and compared them with the full-buy pros). "Before" = main's matches (947 rounds, the same as its committed run) with the new recorder, "after" = this branch; pro = all rounds of the 40 matches:

| | Main (full-buy rounds, old definitions) | Main, all rounds, new definitions | After (rebuilt inputs) | Pro (all rounds) |
|---|---|---|---|---|
| Rounds recorded | 576 of 947 | 947 | 946 | 803 |
| T win | 58.7% | 62.3% | 61.6% | 50.2% |
| Plants | 47.4% | 47.6% | 45.2% | 54.2% |
| Round ends: CT eliminated / T eliminated / exploded / defused / time | 32.6 / 22.9 / 26.0 / 5.2 / 13.2% | 36.5 / 22.9 / 25.8 / 4.1 / 10.7% | 37.5 / 23.5 / 24.1 / 4.9 / 10.0% | 33.9 / 34.5 / 16.3 / 12.2 / 3.1% |
| Deaths per round after the plant, T / CT | 0.39 / 0.48 | 0.35 / 0.44 | 0.36 / 0.43 | 0.61 / 0.70 |
| Deaths by the C4 blast per 100 rounds, T / CT | (counted above) | 5.9 / 6.3 | 6.2 / 5.5 | 1.37 / 0.37 |
| Deaths traded within 5 s, T / CT | 23.3 / 9.7% | 23.6 / 9.0% | 21.9 / 9.8% | 24.1 / 20.5% |
| Headshot rate, rifle / SMG / pistol | 47.3 / 48.9 / 51.6% | 48.4 / 47.7 / 55.2% | 50.0 / 52.4 / 51.5% | 54.0 / 53.6 / 78.2% |
| Pistol conversion (the pistol winner wins round 2) | 82.5% | 82.5% | 73.8% | 76.7% |
| T win, first / second half | 62.3 / 62.8% | 62.3 / 62.8% | 58.1 / 67.0% | 49.6 / 51.2% |
| Survivors per lost round, T / CT | 0.54 / 0.50 | 0.54 / 0.50 | 0.47 / 0.49 | 0.10 / 0.60 |
| Rounds per match | 23.7 | 23.7 | 23.65 | 20.4 |

Scorecard of the match run: main 48 close / 62 off / 25 far of 135 rows (all counted); main's matches with all rounds and the new definitions 38 / 56 / 22 of 116 independent rows (+ 10 / 4 / 8 of 22 calibration checks); this branch 45 / 52 / 19 of 116 (+ 9 / 6 / 7 of 22). Every row whose status changed (the economy rows are over all rounds in both; there is no 300-round check for matches, and 40 matches of about 950 rounds have the noise of their kind: pistol conversion is a share of 80 rounds):

| Row | main (full-buy rounds of the matches) | all rounds, new definitions | rebuilt inputs |
|---|---|---|---|
| T win rate | off (7.9 pts) | far (12.1 pts) | off (11.4 pts) |
| Deaths per round, T, after plant | off (0.29) | far (0.42) | far (0.41) |
| Deaths per round, CT, after plant | off (0.32) | far (0.37) | far (0.39) |
| T: share of rounds reaching each callout (calibration) | close (5.0 pts) | close (4.9 pts) | off (5.9 pts) |
| T: median first-arrival time (s) (calibration) | off (0.16) | close (0.14) | close (0.13) |
| CT deaths | close (r 0.80) | off (r 0.80) | off (r 0.80) |
| Time to aim (ms), when not already aimed | off (0.17) | close (0.11) | close (0.14) |
| Rifle hit probability by distance, moving | off (5.5 pts) | close (4.9 pts) | close (4.0 pts) |
| Headshot rate, smg | off (5.2 pts) | off (5.9 pts) | close (1.2 pts) |
| Headshot rate, rifle | off (6.7 pts) | off (5.6 pts) | close (4.0 pts) |
| Crosshair error to the head at the first shot (deg) | far (0.36) | off (0.33) | off (0.34) |
| T smokes per round (calibration) | off (0.19) | close (0.11) | close (0.10) |
| T HE damage to enemies per round | off (0.29) | far (0.49) | far (0.49) |
| CT HE damage to enemies per round | off (0.28) | far (0.42) | far (0.47) |
| Unexplained big turns per minute | close (0.11) | off (0.16) | close (0.14) |
| Flash: turn back after the pop (s) (calibration) | far (0.39) | far (0.38) | off (0.35) |
| Flash: throwers with LOS to their own pop who turned away | off (11.9 pts) | far (13.3 pts) | off (11.7 pts) |
| CT flash: the thrower blinded per flash | far (0.38) | far (0.37) | off (0.31) |
| Flash: blind time of players who did not turn away (s) | close (0.14) | off (0.17) | off (0.16) |
| HE: players in reach moving (>= 100 u/s) at the release | close (4.7 pts) | off (5.8 pts) | close (3.0 pts) |
| T buy class mix, round 2 of a half (eco / force / full) | off (0.15) | off (0.15) | close (0.06) |
| T buy class mix, round 3 of a half (eco / force / full) | off (0.10) | off (0.10) | close (0.08) |
| Pistol conversion: the pistol winner wins round 2 | off (5.8 pts) | off (5.8 pts) | close (2.9 pts) |
| T win rate, first half | far (12.7 pts) | far (12.7 pts) | off (8.5 pts) |
| T win rate, second half | off (11.6 pts) | off (11.6 pts) | far (15.8 pts) |

- **All rounds and the new definitions (column 3):** the bots' T win over all rounds is 62.3% against 50.2% (far; 58.7% on the full-buy rounds, off), and the post-plant deaths of both sides go far (the blast kills after the round end are out, the pro post-plant deaths over all rounds are higher: T 0.61 against 0.55 in full buys). The HE damage of both sides goes far (bots T 3.8 → 3.0 per round, CT 15.5 → 12.1; pros over all rounds 5.9 / 20.7, in full buys 5.4 / 21.6; not broken down by buy class here). Toward the pros: the time to aim (the pro median 266 ms over all rounds with the scan stopped at a death), the rifle hit table when moving, the first-shot head error, T smokes per round (calibration check), T first arrivals (calibration check). The other changes are the pro group or the round population: the CT death heatmap (r 0.80 both, just across 0.8), the unexplained big turns, the flash turn-away of throwers and the blind time of players who did not turn away, HE players moving at the release.
- **Rebuilt inputs (column 4):** the T buy mix in rounds 2 and 3 of a half, pistol conversion (82.5 → 73.8%, pros 76.7%), rifle and SMG headshots, the T win and the first-half T win, the HE players moving at the release, the big turns and three flash rows (one a calibration check) toward the pros; the second-half T win (62.8 → 67.0%, pros 51.2%) and the T reach by callout (calibration check) away from them. The match rounds diverge from the first changed round through the economy, so these are within the 40-match noise of their kind (the pistol conversion moves by 7 of 80 pistol rounds).

**Earlier sections.** The "pro" columns of the earlier passes below compare the full-buy scenario with pro numbers over all rounds wherever they come from `combat.json` (reaction, aim, counter-strafe, the first arrivals and reach), `behaviour.json`, `movement.json` or the heatmaps (QA STATS-3, F5). The groups differ most for the CT info places: full buy against all rounds, CT reach Long doors 69 / 60%, Catwalk 54 / 58%, Middle 56 / 61%, upper tunnel 32 / 35%, medians 15.1 / 15.6 s, 22.0 / 16.0 s, 47.2 / 29.8 s, 50.8 / 36.1 s. On this branch (300 rounds) the bots' CT medians are Catwalk 14.3 s, Middle 27.0 s and upper tunnel 29.3 s (reach 43 / 39 / 28%): near the all-round medians (16.0 / 29.8 / 36.1 s), but 8, 20 and 22 s earlier than the full-buy ones. The CTs copy pro set-ups of their buy class from `ctplans.json`, whose class is the team equipment value (`classes`), not the loadout rule of the comparison group (docs/STATS.md, Caveats); whether that explains the early CT info places is not measured (Known gaps).

**Merge check on main `92b8981`** (before the correctness pass landed on main). At that point main had not moved since this pass merged it. The 300-round runs were repeated: "before" in a detached worktree of main with its own recorder reproduces main's published numbers (T 57.7%, plants 47.0%, explosions 27.0%, time-outs 13.3%, kills 6.66 and post-plant deaths T 0.47 / CT 0.49 with the blast counted, shots per kill 19.4); the same code with this branch's passive recorders (seeds 1-150 and 151-300) plays the same 300 rounds (winner, reason, duration and plant equal; the kill counts differ in the 26 rounds where the blast killed after the round end) and gives the "before" column above (kills 6.54, post-plant deaths 0.41 / 0.43, blast deaths 6.0 / 6.0 per 100 rounds, already aimed 55.0%, not aimed within 1.5 s 7.2%); "after" on this branch gives the "after" column, and its first 100 rounds equal the committed `sim_rules.json`. The committed `sim_rules.json`, both learned runs, `scorecard.json` / docs/SCORECARD.md, the simulated replays and the blind test (`--seed 20261202`) regenerate byte for byte apart from the wall-clock `perf`; two matches of `simulate_match.mjs` (seeds 1-2, 53 rounds) equal the committed `sim_match.json` round for round. CT eliminations (30.7 → 38.7%) by input, each run with one input set back to main's file and the rest rebuilt (`full_round_rifles`, seeds 1-300): `movement.json` 33.0%, `ctplans.json` + `postplant.json` 34.7%, `behaviour.json` + `combat.json` 38.0%, `tplans.json` 38.7% (T win 56.7 / 58.0 / 60.7 / 63.0%; plants 49.0 / 48.7 / 48.3 / 55.7%); no single file explains the rise and each difference is within 1.5 standard errors (Known gaps).

**After merging with the correctness pass (main `2fb9569`, PR #29).** The correctness pass landed on main while this pass waited, so it was merged here and everything was run again. The merged code differs from main only in this pass's inputs (the rebuilt stats files) and its passive recorders, so the comparison is again the rebuilt inputs and the definitions. `full_round_rifles`, rules against rules, seeds 1-300 (`node tools/simulate.mjs --scenario full_round_rifles --rounds 300 --seed 1 --no-labels`): "before" = main `2fb9569` in a detached worktree with its own recorder (it reproduces the correctness pass's published numbers: T 57.0%, plants 48.7%, kills 6.86), and the same code with this pass's passive recorders (seeds 1-150 and 151-300; the same 300 rounds, the kill counts differ in the 28 rounds where the blast killed after the round end); "after" = the merged code, whose first 100 rounds equal the committed `sim_rules.json`. Pro = the full-buy rounds.

| | Before (main `2fb9569`, its recorder) | Before (main, new definitions) | After (merged) | Pro (full buy) |
|---|---|---|---|---|
| T win | 57.0% | 57.0% | 57.3% | 50.8% |
| Plants | 48.7% | 48.7% | 45.3% | 56.6% |
| Round ends: CT eliminated / T eliminated / exploded / defused / time | 31.3 / 23.7 / 25.7 / 6.0 / 13.3% | the same | 36.0 / 23.0 / 21.3 / 7.0 / 12.7% | 31.0 / 32.4 / 19.8 / 11.3 / 5.5% |
| Plant time p50 / p90; plants after 90 s | 81.2 / 107.1 s; 32.9% | the same | 85.2 / 108.2 s; 35.3% | 84.1 / 105.7 s; 38.3% |
| Kills per round | 6.86 (with the blast) | 6.74 | 6.73 | 6.69 |
| Deaths per round before the plant, T / CT | 2.71 / 3.11 | 2.71 / 3.11 | 2.81 / 3.14 | 3.02 / 2.43 |
| Deaths per round after the plant (to the round end), T / CT | 0.53 / 0.51 (with the blast) | 0.46 / 0.47 | 0.36 / 0.41 | 0.55 / 0.70 |
| Deaths by the C4 blast after the round end, per 100 rounds, T / CT | (counted above) | 7.0 / 4.3 | 4.0 / 5.7 | 1.65 / 0.55 |
| Deaths traded within 5 s, T / CT | 21.7 / 11.4% | 21.7 / 11.4% | 20.3 / 9.4% | 23.7 / 19.8% |
| Reaction p50, all / already aimed | 375 / 328 ms | 375 / 328 ms | 375 / 328 ms | 297 / 281 ms |
| Already aimed at the appearance; not aimed within 1.5 s | 54.9%; 16.5% (of the not-aimed) | 55.0%; 6.8% | 55.7%; 6.8% | 64.2%; 9.4% |
| Shots per kill / rifle headshot kills | 19.3 / 48.1% | | 19.3 / 49.7% | 16.7 (all rounds) / 54.9% |
| Still / walk / run / crouch share | 26.6 / 27.6 / 39.6 / 0.5% | | 27.2 / 26.9 / 39.7 / 0.6% | 20.7 / 23.5 / 45.3 / 4.6% |
| CT rotations per round; duel won standing against a moving enemy | 0.89; 0.706 | | 1.00; 0.717 | 1.07; 0.765 |

- **The same direction as on `92b8981`, smaller:** CT eliminations 31.3 → 36.0% (1.2 standard errors; on `92b8981` 30.7 → 38.7%), explosions 25.7 → 21.3% toward the pros, CT rotations toward the pros, plants after 90 s 32.9 → 35.3% (a calibration check). The T win does not move (57.0 → 57.3%).
- **Away from the pros:** plants 48.7 → 45.3% (0.9 standard errors) and the post-plant deaths (0.46 / 0.47 → 0.36 / 0.41 per round against 0.55 / 0.70).
- **The C4 blast** with the correctness pass's armor rule (QA F7, the blast never takes armor) still kills far more often than in pro rounds: 4.0 / 5.7 per 100 rounds against 1.65 / 0.55 (Known gaps).

Scorecard (`node tools/scorecard.mjs` on the regenerated runs): the rule-brain run (`sim_rules.json`, seeds 1-100: T 59%, plants 49%, explosions 19%, CT eliminations 40%) has 47 close / 56 off / 16 far of 119 independent rows (+ 7 / 14 / 5 of 26 calibration checks, 3 / 6 / 2 of 11 against all pro rounds); main `2fb9569` counted every row, 56 / 70 / 27 of 153. Full matches (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`, the committed `sim_match.json`, 957 rounds, 950 s with 2 workers; every round recorded): 41 / 55 / 20 of 116 independent rows (+ 10 / 6 / 6 of 22 calibration checks); main's run (full-buy rounds only, every row counted) 59 / 52 / 24 of 135. Over all rounds of the 40 matches (main's per-round list against the merged one; pro = all 803 rounds): T win 58.8 → 61.9% (pro 50.2%), CT eliminations 35.3 → 39.5% (pro 33.9%), rounds where both teams bought fully 56.5 → 61.0% T (481 → 592 rounds; pro 50.8%), pistol conversion 73.4 → 82.3% (79 rounds; pro 76.7%), T win by half 59.6 / 58.3 → 63.5 / 63.7% (pro 49.6 / 51.2%), rounds per match 21.4 → 23.9 (111 overtime rounds against 18; pro 20.4). These move with the CT eliminations of the 300-round run, each by about 1.2-1.9 standard errors of its kind (CT eliminations the most). The regenerated replays and blind test (`--seed 20261202`), the economy figure and the scorecard and blind-test screenshots are from the merged code.

### Correctness pass: before / after

The integration pass's correctness fixes, nothing tuned: the tick's shots resolve in the order of their sub-tick moment instead of pid order, and a plant or defuse completes after the tick's shots ("Architecture", step 7); the body presses use within the world's defuse range (62 u, measured) instead of 50 u, and the learned-brain adapter walks the CT to the bomb and defuses within the same range ("World and round", "Learned brain adapter"); a body that loses sight of its target turns to where it last saw him, not to his true position (found by the no-wallhack probe, "Perception and knowledge"); the C4 hurt is `generic` with the measured armor rule (its health damage is unchanged); and the training knowledge has the simulator's blind rule (the simulator's own rule did not change). `full_round_rifles`, rules against rules, 300 rounds each (seeds 1-300, `node tools/simulate.mjs --scenario full_round_rifles --rounds 300 --seed 1 --no-labels`). "Before" = main `92b8981` (PR #28 merged; run in a copy of it), which reproduces main's published 300-round numbers (T 57.7%, explosions / defuses / time-outs 27.0 / 6.0 / 13.3%); "after" = this branch merged with it. 66 of the 300 rounds are identical (winner, reason, duration, plant, kills) and 214 have the same winner: a round is the same until its first tick with shots of both sides or its first defuse start between 50 and 62 u, and from there it diverges. ± = binomial standard error of one run. Pro: full-buy rounds (`pro_reference.json`), `comms.json` (trades), `postplant.json` `pro.full_buy` (after the plant).

| Measure | Before (main `92b8981`) | After | Pro |
|---|---|---|---|
| T win | 57.7 ± 2.9% | 57.0 ± 2.9% | 50.8% |
| Plant rate; A share of the plants | 47.0%; 56.7% | 48.7%; 61.0% | 56.9%; 58.0% |
| `ct_killed` / `t_killed` | 30.7 / 23.0% | 31.3 / 23.7% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 27.0 / 6.0 / 13.3% | 25.7 / 6.0 / 13.3% | 19.8 / 11.3 / 5.5% |
| Kills per round | 6.66 | 6.86 | 6.69 |
| Deaths per round before the plant, T / CT | 2.65 / 3.05 | 2.71 / 3.11 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 0.47 / 0.49 | 0.53 / 0.51 | 0.55 / 0.70 |
| Deaths traded within 5 s, T / CT victims | 23.1 / 10.9% | 21.7 / 11.4% | 24.1 / 20.5% |
| Shots per kill; rifle headshot kills | 19.4; 46.3% | 19.3; 48.1% | 16.7; 54.0% |
| Reaction p50; already aimed at the appearance | 375 ms; 0.549 | 375 ms; 0.549 | 297 ms; 0.653 |
| Duels won by the still side against a moving one | 0.725 (433) | 0.706 (452) | 0.734 (2,597) |
| Planted rounds; defused share of the plants; defuse attempts / taps per plant | 141; 12.8%; 0.17 / 0.028 | 146; 12.3%; 0.15 / 0.014 | -; 20.2%; 0.32 / 0.043 |
| Time left at the start of a completed defuse p10 / p25 / p50 / p75 / p90 (s) | 8.5 / 15.1 / 17.1 / 19.5 / 21.2 | 9.7 / 11.8 / 15.2 / 19.0 / 23.9 | 10.4 / 14.9 / 21.8 / 29.7 / 33.0 |
| Deaths after the plant per planted round, T / CT | 1.01 / 1.04 | 1.08 / 1.05 | 0.97 / 1.24 |

**Same-tick shots** (`node tools/sametick_check.mjs --rounds 300 --seed 1 [--root <before checkout>]`, the same rounds; the tool draws no random numbers): before, the shots of a tick resolved in pid order (every T before every CT), so of the players killed on a tick on which their body had decided to fire, without firing, 67 were CTs and 1 a T (his weapon was not ready). After, each shot carries its sub-tick moment (mean 0.507 for the T shots and 0.509 for the CT shots; 20,231 and 18,580 shots), on the 1,394 ticks with shots of both sides the first shot was a T's on 712 (51.1%) and a CT's on 682, and the players killed before their decided shot are 33 T and 49 CT (the CTs die more often, 3.11 against 2.71 deaths before the plant per round). Mutual exchanges (two enemies deciding on the same tick to fire at each other) 1,016 → 1,045; one killed the other on 108 → 128 of them (T killer 55 → 71, CT killer 53 → 57; the rounds diverge, so these are different fights), never both.

**The learned brain defuses** (learned CTs against rule-brain Ts, `node tools/simulate.mjs --rounds 20 --seed 1 --brainT rules --brainCT learned --no-labels`): the shipped smoke-test model does not retake, so these rounds cannot show the fix: in 20 rounds (13 → 15 plants) the learned CTs came within 600 u of the planted bomb in 1 → 2 of the planted rounds and picked 'defuse' on no decision, before or after (0 defuse attempts in both). The mechanism is checked by test 14 (the model's pick fixed to 'defuse': a lone CT defuses from 45, 56 and 61 u and walking in from 200 and 300 u; on main the same script defuses from 45 u only: from 56 and 61 u he stood still until the explosion, and from 200 and 300 u he followed the model's move instead of walking to the bomb).

**Full matches** (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`, the committed `web/data/sim/sim_match.json`, 855 rounds, 874 s with 2 workers on the shared machine; before = main's committed run on `92b8981`, 947 rounds; the runner's recorder covers the rounds where both teams bought fully):

| Measure | Before (main) | After | Pro |
|---|---|---|---|
| Full-buy rounds: T win / plants / time-outs | 58.7 / 47.4 / 13.2% (576) | 56.5 / 45.7 / 10.4% (481) | 50.8 / 56.9 / 5.5% |
| Full-buy rounds: `ct_killed` / `t_killed` / exploded / defused | 32.6 / 22.9 / 26.0 / 5.2% | 32.4 / 26.6 / 24.1 / 6.4% | 31.0 / 32.4 / 19.8 / 11.3% |
| Full-buy rounds: kills per round; trades T / CT | 6.69; 23.3 / 9.7% | 6.87; 22.5 / 10.3% | 6.69; 24.2 / 20.4% |
| Pistol round T win (80); pistol winner wins round 2 | 70.0%; 82.5% | 60.0%; 73.4% | 47.9%; 76.7% |
| Round 2 buys, T eco / force / full | 16.3 / 15.0 / 68.8% | 20.3 / 21.5 / 58.2% | 28.7 / 17.5 / 53.7% |
| Round 2 buys, CT eco / force / full | 37.5 / 32.5 / 30.0% | 40.5 / 20.3 / 39.2% | 26.3 / 22.5 / 51.2% |
| T win, first / second half | 62.3 / 62.8% | 59.6 / 58.3% | 49.6 / 51.2% |
| Force against full: win; eco against full | 36.0%; 13.2% | 35.8%; 17.5% | 30.1%; 12.5% |
| Survivors per lost round, T / CT | 0.54 / 0.50 | 0.44 / 0.47 | 0.10 / 0.60 |
| Team saves per round, T / CT | 0.063 / 0.309 | 0.051 / 0.277 | 0.080 / 0.230 |
| Rounds per match; matches with overtime | 23.7; 9 | 21.4; 3 | 20.4 (35 complete matches; 10 overtime rounds) |
| Scorecard close / off / far, match run (135 rows) | 48 / 62 / 25 | 59 / 52 / 24 | |

Reading it: every change is within about 1.5 standard errors (300 rounds: 2.9 points for a win rate; 40 matches: about 5.5 points for the 80 pistol rounds, 2.2 for the full-buy T win), so these runs show no outcome effect beyond noise. The pistol rounds (70.0 → 60.0% T, pro 47.9%), the halves and the round-2 buys all move toward the pros, the direction expected when the CT no longer loses every same-tick exchange, but no single one is significant. The 9 → 3 overtime matches explain most of the fewer rounds per match (regulation rounds 21.8 → 20.9 per match). The mechanism checks are the tests (sub-tick order, learned-brain defuse, C4 armor rule, no-wallhack probe) and the same-tick tool above. The runner's cost is unchanged (0.479 → 0.473 ms per tick on the loaded machine). Scorecard: the match run 48 / 62 / 25 → 59 / 52 / 24 close / off / far of 135 rows (18 rows to a better status, 6 to a worse one); the rules run (`sim_rules.json`, seeds 1-100) 57 / 66 / 30 → 56 / 70 / 27 of 153 (19 better, 17 worse), where the 100 seeds carry the noise: their T win moves 54 → 61% while the 300 rounds give 57.7 → 57.0%, and their post-plant rows (defused 15.9 → 12.8% of the plants, attempts 0.23 → 0.19 per plant, no CT within 600 u 52 → 62%) move by more than the 300 rounds' (12.8 → 12.3%, 0.17 → 0.15, 58 → 61%).

**Merge check and review fixes (as the pass lands on main `92b8981`).** Main has not moved since the merge above, so the merged code is this branch. The review asked for three fixes, none of which changes a round: the defuse range and the C4 armor rule now come from a committed script (`cs2bot/stats/build_bomb_checks.py` → `web/data/stats/bomb_checks.json`, 30 s on the 40 matches; it reproduces every number of the one-off check, and `bomb_begindefuse` is logged in 5 matches, not 6), CONTRACTS documents `flash_total` of the world players, and the Sandbox grenade figures zoom onto the flash's arc with the round's seed shown (docs/SANDBOX.md). The 300 rounds were run again on the final code, before (a detached worktree of main) and after, in three chunks of 100 seeds per side with the runner's recorders (`--no-labels`), and pooled: both sides equal the runs of the table above round for round (all 300 records and every summary block), so the decide.js `RecentEvents` fix of the no-wallhack probe changed no round and the same-tick counts above stand. `sim_rules.json`, both learned runs, the simulated replays and the scorecard regenerate byte for byte apart from the wall-clock `perf`; the blind test was exported with its documented seed (`python tools/export_blindtest.py --seed 20261202`), which draws a different subset of the 24 pro clips than the unseeded export it replaces.

### Plan-aware decisions pass: before / after

The measured in-contact decisions with the plan facts of the player's own team, the measured gate and the measured commitment ("Rule brain", reactive layer). `full_round_rifles`, rules against rules, 300 rounds, seeds 1-300 in three chunks of 100, all recorded by `tools/plan_decisions_check.mjs` (the runner summary of the same rounds, the plan phases, the commit, the CT rotations by `ctmetrics.js`; the recorders draw no random numbers: the before chunk 1-100 gives exactly the outcomes of the plain run). "Before" = main `214a174` (PR #26 merged: the CT plan layer on top of the T plans, the aim follow-up and the measured decisions without plan inputs); "after" = this branch merged with it. ± = standard error over the three chunks, the rest pooled. Pro: full-buy rounds (`pro_reference.json`), `tplans.json` (commit, Kaplan-Meier), `ctplans.json` (rotations), the labelled intents of val + test with the pro label rules.

| Measure | Before | After | Pro |
|---|---|---|---|
| T win | 55.0 ± 0.0% | 58.0 ± 1.7% | 50.8% |
| Plant rate | 47.0 ± 2.0% | 47.0 ± 2.5% | 56.9% |
| Plant time p10 / p25 / p50 / p75 / p90 (s) | 59.1 / 72.3 / 82.9 / 99.3 / 109.2 | 48.5 / 66.5 / 78.7 / 93.9 / 103.5 | 46.9 / 61.3 / 84.3 / 96.9 / 105.9 |
| `ct_killed` / `t_killed` | 35.7 / 17.3% | 44.3 / 24.0% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 19.3 / 5.3 / 22.3% | 13.7 / 5.0 / 13.0% | 19.8 / 11.3 / 5.5% |
| Round-end mix, distance to the pros' (points) | 21.5 | 20.8 | 0 |
| Round duration mean (s) | 105.2 | 95.7 | 95.3 |
| Kills per round | 6.83 | 6.94 | 6.69 |
| Deaths per round before the plant, T / CT | 2.60 / 3.08 | 2.65 / 3.03 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 0.60 / 0.55 | 0.61 / 0.65 | 0.55 / 0.70 |
| Deaths traded within 5 s, T / CT | 18.3 / 10.2% | 23.0 / 10.3% | 24.2 / 20.4% |
| P(commit): first T on the target site (Kaplan-Meier) | 0.78 ± 0.02 | 0.89 ± 0.03 | 0.92 (train; val + test 0.92) |
| Commit time p10 / p25 / p50 / p75 / p90 (s, Kaplan-Meier) | 38.4 / 56.1 / 73.9 / 89.6 / 103.5 | 32.3 / 50.0 / 67.2 / 84.9 / 99.8 | train 30.9 / 50.4 / 72.4 / 86.9 / 97.3; val + test 31.2 / 44.1 / 67.9 / 83.8 / 97.3 |
| Rounds with a first entry onto the copied target site | 69.0% | 77.0% | |
| Released (left for the site) without an entry, per 100 rounds | 23.0 | 13.7 | |
| Entry after the release p25 / p50 / p75 / p90 (s) | 6.8 / 14.3 / 23.3 / 40.1 | 4.2 / 7.7 / 14.3 / 21.0 | 1.0 / 1.75 / 3.5 / 7.0 (40 matches, 589 released rounds) |
| Entry after the planned entry (`P.arrive`) p25 / p50 / p75 / p90 (s) | 2.0 / 7.8 / 16.5 / 30.6 | 0.7 / 2.6 / 6.5 / 11.8 | 0 (the pros' release is computed on their realised entry) |
| Time-outs per 100 rounds: released, no entry / entry, no plant / never released | 11.3 / 7.7 / 3.3 | 4.7 / 5.7 / 2.7 | |
| CT rotations started per round (rotation hazard) | 1.56 | 1.67 | |
| ... reaching the site within 25 s / dying on the way, per round | 0.39 / 0.40 | 0.70 / 0.43 | |
| CT rotations per round, the pros' event definition; rounds with one | 0.67 ± 0.08; 41.3% | 0.87 ± 0.04; 54.0% | 1.08; 61.1% |
| Labelled hold in contact (pro label rules, the former gate as contact): T before the release / released, not on the site / on the site | 88.7 / 83.1 / 77.8% | 80.0 / 58.5 / 68.3% | 72.9 / 38.0 / 55.5% |
| ... CT rotating / not rotating | 81.7 / 87.3% | 58.1 / 82.7% | 40.2 / 72.4% |
| Picked in contact, released Ts: hold / push / rotate | 73.0 / 10.7 / 7.0% | 28.1 / 24.4 / 32.2% | (model target: 20.0 / 17.4 / 39.3%) |
| Picked in contact, rotating CTs: hold / push / rotate | 75.4 / 7.5 / 7.9% | 34.3 / 15.2 / 36.6% | (model target: 19.5 / 22.2 / 43.5%) |
| Labelled intents, all decisions: hold / peek / push / fall back / rotate | 79.6 / 3.2 / 2.8 / 1.0 / 13.1% | 75.2 / 4.2 / 3.7 / 1.6 / 15.0% | 68.8 / 4.7 / 4.6 / 3.3 / 18.2% |
| The same label 0.25 s later, in contact | 0.951 | 0.927 | 0.910 / 0.913 (val / test) |
| Movement still / walk / run / crouched-moving share | 31.2 / 26.5 / 35.7 / 0.6% | 26.3 / 27.8 / 39.8 / 0.5% | 19.5 / 22.8 / 47.6 / 4.5% |
| Position heatmaps r, T 0-20 / 20-45 / 45-75 / 75+ / post-plant | 0.94 / 0.81 / 0.81 / 0.72 / 0.81 | 0.96 / 0.90 / 0.87 / 0.69 / 0.82 | |
| Position heatmaps r, CT 0-20 / 20-45 / 45-75 / 75+ / post-plant | 0.95 / 0.88 / 0.85 / 0.77 / 0.58 | 0.96 / 0.90 / 0.86 / 0.74 / 0.60 | |
| Death / kill heatmaps r, T deaths / T kills / CT deaths / CT kills | 0.66 / 0.66 / 0.71 / 0.64 | 0.66 / 0.66 / 0.75 / 0.66 | |
| Rifle headshot kills | 49.0% | 45.7% | 54.0% |
| Rule brain cost (ms per tick of `RuleBrain.tick`, both teams) | 0.163 | 0.158 | |

![Plan-aware decisions: pros vs bots by plan phase, round ends, the plan carried out](img/decisions_plan.png)

Reading it:

- **Contact in panels (a) and (b) is the former gate** (an enemy in view at most 4 s old within 1,600 u, a hit within 2 s, a teammate's death within 2.5 s and 1,000 u), so that the pros and the bots before / after are counted on the same decisions as the bots' labels. Panel (a)'s counts therefore differ from the chosen-gate phase table in "Evaluation" above (released Ts: 2,474 val + test decisions here, 1,062 + 1,203 there), and so do the pros' shares.
- **The executes go on and the rotations arrive.** In contact, released Ts picked hold 73% of the time before and 28% after (the pros' target 20%), rotating CTs 75% and 34% (20%). The Ts reach the target site in more rounds (Kaplan-Meier P(commit) 0.78 → 0.89, pro 0.92; the commit quantiles move 4-7 s earlier, to within 2.5 s of the pros' val + test quantiles at p10, p50, p75 and p90), released teams that never reach the site fall from 23.0 to 13.7 per 100 rounds, and time-outs from 22.3 to 13.0% (pro 5.5%). The entry follows the planned one more closely (p50 2.6 s after it instead of 7.8 s). CT rotations reaching the site within 25 s almost double (0.39 → 0.70 per round; by the pros' event definition 0.67 → 0.87 against 1.08), and the T position heatmaps at 20-45 / 45-75 s (r 0.81 → 0.90 / 0.81 → 0.87) and the round length (105.2 → 95.7 s, pro 95.3) move to the pros'.
- **The labelled choice in contact moves toward the pros in every plan phase** (hold in contact: released Ts 83.1 → 58.5%, pros 38.0%; rotating CTs 81.7 → 58.1%, pros 40.2%), and the labels change less often than pros' (0.927 against 0.910 the same 0.25 s later; 0.951 before). The remaining gap is mostly movement: a bot that picks rotate or push walks or runs the plan's path at the gait's pace, and the pro label rules call less than 320 u in 2 s a hold (the bots still stand 26% and run 40% of the time against 20% and 48%).
- **Outcomes.** The T side now wins more than pros (55.0 → 58.0%, pro 50.8%): the executes that stalled now arrive, CTs are eliminated more often (35.7 → 44.3%, pro 31.0%) and Ts too (17.3 → 24.0%, pro 32.4%), bombs explode less (19.3 → 13.7%, pro 19.8%) and the round-end mix is as far from the pros' as before (21.5 → 20.8 points). The plant rate stays at 47% (pro 57%): 5.7 of the 13 time-outs per 100 rounds come after the first entry without a plant. CTs still die too often before the plant (3.03 against 2.42) and are traded half as often as pros (10.3 against 20.4%); both belong to the CT set-up and its spacing (Known gaps, "CT plan layer"), not to the decision model.
- **Deaths after the plant** CT 0.55 → 0.65 (pro 0.70); T trades 18.3 → 23.0% (pro 24.2%).
- **Scorecard** (`sim_rules.json`, the committed 100-round run, seeds 1-100, identical to the after chunk 1-100: T 55%, plants 44%, time-outs 19%): 47 close / 69 off / 27 far of 143 rows (main 42 / 69 / 32); 21 rows moved to a better status and 13 to a worse one. Worse: CTs eliminated (45 against 31%), bombs exploded (10 against 20%), the declared intent mix (rotate 31% against the pros' labelled 18%: the brain declares rotate when it moves on with the plan, the labels call a walk of less than 320 u a hold; the labelled mix, like for like, improved), the view still on calm ticks (0.47 against 0.52), the CT rotation start (p50 38.8 against 51.8 s: rotations now arrive, more of them early), the rifle headshot rate (45.8 against 54.0%; over the 300 rounds 49.0 → 45.7%, about 2 standard errors: more of the fights now come from pushes and rotations instead of holds, plausibly more of them on the move) and a few utility counts within their noise. Better: the labelled intent mix, CT rotations per round and rounds with one, T positions at 45-75 s and after the plant, T deaths after the plant, the time of the first contact, the speed distribution and several movement rows.

**Full matches** (`node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`, `web/data/sim/sim_match.json`; before = main's committed run, the same command on code identical to main `214a174`, 898 rounds; after 930 rounds, 733 s with 2 workers):

| Measure | Before (main) | After | Pro |
|---|---|---|---|
| Full-buy rounds: T win / plants / time-outs | 50.9 / 42.0 / 22.9% (507) | 56.2 / 47.5 / 13.2% (569) | 50.8 / 56.9 / 5.5% |
| Full-buy rounds: `ct_killed` / `t_killed` / exploded / defused | 36.3 / 22.3 / 14.6 / 3.9% | 39.4 / 23.4 / 16.9 / 7.2% | 31.0 / 32.4 / 19.8 / 11.3% |
| Full-buy rounds: plant time p50; round duration mean (s) | 88.6; 103.3 | 78.0; 96.0 | 84.3; 95.3 |
| Full-buy rounds: kills per round; trades T / CT | 6.74; 19.3 / 8.9% | 7.09; 22.8 / 11.1% | 6.69; 24.2 / 20.4% |
| Pistol round T win; pistol winner wins round 2 | 55.0%; 78.8% | 68.8%; 76.3% | 47.9%; 76.7% |
| Round 2 buys, T eco / force / full | 26 / 23 / 51% | 18 / 15 / 68% | 29 / 17 / 54% |
| Round 2 buys, CT eco / force / full | 33 / 23 / 45% | 40 / 29 / 31% | 26 / 23 / 51% |
| T win, first / second half | 50.4 / 53.2% | 61.5 / 59.6% | 49.6 / 51.2% |
| Force against full: win; eco against full | 26.1%; 18.9% | 29.4%; 15.0% | 30.1%; 12.5% |
| Rounds ending on time (all rounds) | 18.6% | 11.3% | |
| Survivors per lost round, T / CT | 0.81 / 0.35 | 0.54 / 0.36 | 0.10 / 0.60 |
| Team saves per round, T / CT | 0.090 / 0.259 | 0.060 / 0.269 | 0.080 / 0.230 |
| Rounds per match | 22.5 | 23.3 | 20.4 |
| Scorecard close / off / far, match run (135 rows) | 54 / 53 / 28 | 58 / 53 / 24 | |

- **Better:** full-buy time-outs 22.9 → 13.2% (pro 5.5%) and plants 42.0 → 47.5% (56.9%), the rounds ending on time 18.6 → 11.3%, the Ts who survive a lost round 0.81 → 0.54 (pro 0.10; they were the Ts of time-outs), defuses 3.9 → 7.2% (11.3%), plant time and round length closer to the pros', force and eco rounds against full buys at the pros' rates (29.4 / 15.0% against 30.1 / 12.5%).
- **Worse: the T side wins more than pros.** Full-buy T win 50.9 → 56.2% (single rounds 55.0 → 58.0%), and the pistol rounds 55.0 → 68.8% (pro 47.9%; each change is about 1.7-1.8 standard errors, all in the same direction), which shifts the round-2 buys (T full 51 → 68%, CT full 45 → 31%; pros 54 / 51%) and the halves (61.5 / 59.6% T). The executes that stalled now arrive, while the CT side still loses more fights before the plant than pros' CTs (3.16 deaths per full-buy round against 2.42) and is traded half as often (11.1 against 20.4%); with pistols the Ts copy pro pistol executes that now go on. These belong to the CT set-up's spacing and the trade decision of the CT plan layer (Known gaps, "CT plan layer"), and possibly to a selection effect in the plan facts (Known gaps, "Rule brain": the pros' release and target are defined on rounds whose Ts reached a site).

**Merge check (the pass as it lands on main `214a174`).** Main has not moved since this pass merged it, so the merged code is this branch. The six 100-round chunks were run again with the plain runner (`node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --seed 1|101|201 --no-labels`), "before" in a detached worktree of main, "after" on this branch: all 600 rounds equal the check tool's rounds above (winner, reason, duration, plant and kills), and the before column reproduces main's published numbers (T 55.0%, plants 47.0%, time-outs 22.3%, kills 6.83). The committed `sim_rules.json`, the learned runs, the simulated replays and the blind test (`--seed 20261202`) regenerate byte for byte apart from the wall-clock `perf`. The runner's own rows on those runs (seeds 1-300 pooled; pro: full-buy rounds, `behaviour.json`, `combat.json`, `comms.json`):

| Measure | Before (main `214a174`) | After | Pro |
|---|---|---|---|
| Reaction p50 / already aimed at the appearance | 375 ms / 0.571 | 385 ms / 0.548 | 297 ms / 0.653 |
| Shots per kill / rifle headshot kills | 20.5 / 49.0% | 19.6 / 45.7% | 16.7 / 54.0% |
| Still / walk / run share of alive time | 0.312 / 0.265 / 0.357 | 0.263 / 0.278 / 0.398 | 0.195 / 0.228 / 0.476 |
| Duel pairs with exactly one side moving | 18.7% (630 of 3,364) | 25.0% (888 of 3,552) | |
| Deaths traded within 5 s, T / CT (the runner's count) | 19.4 / 10.4% | 23.9 / 10.4% | 24.2 / 20.4% |
| Runner cost (ms per tick, mean of the chunks, shared machine) | 0.359 | 0.387 | |

The runner counts trades on its own kill list, so its T / CT rates differ by up to 1 point from the check tool's (18.3 / 10.2 → 23.0 / 10.3%, table above); both show the T trades rising to the pros' rate and the CT trades unchanged at half of it. The already-aimed share falls 2.3 points (about 1.5 standard errors over the chunks; the reaction p50 moves by less than one 15.6 ms tick) and the rifle headshot kills 3.3 points, while a third more duels have one side moving: the pushes and rotations that now go on meet enemies on the move, and a moving bot is aimed at about 45% of his appearances against 72-82% for a holder (Known gaps, "Body"). Not tuned here; the measured check is listed in Known gaps ("Body").

### T plans pass: before / after

"Before" = main `86fda8d` (the hand-set plan table, with the measured decisions, callouts and saves and the economy's in-round drops and pickups; run in a detached worktree of it), "after" = this branch merged with it (the T plans copied from pro rounds, `tplan.js`, section "T plans"). 300 rounds each, seeds 1-300 in two chunks of 150 (`node tools/tplans_check.mjs --rounds 150 --seed 1|151 --summary-out ...`, which runs the rounds as `simulate.mjs --no-labels` does and also measures the plan targets; `--root` a checkout of main for "before"). The "before" column reproduces main's published 300-round numbers (T 52.7%, plants 50.7%, time-outs 19.0%, kills 6.91, shots per kill 27.6). Pro: the full-buy rounds of `pro_reference.json` for the round outcomes, trades from `comms.json`, the full-class train and val + test rounds of `tplans.json` for the plan targets (the class of the library: at least 4 T rifles, whatever the CTs bought).

| Measure | Before | After | Pro |
|---|---|---|---|
| First T on the target site (commit), Kaplan-Meier p10 / p25 / p50 / p75 / p90 (s); P(commit) | 46.1 / 59.4 / 76.9 / 84.7 / 95.6; 0.82 | 38.1 / 57.6 / 78.1 / 89.9 / 102.6; 0.75 | train 30.9 / 50.4 / 72.4 / 86.9 / 97.3; val + test 31.2 / 44.1 / 67.9 / 83.8 / 97.3; 0.92 |
| Commit on A | 39.1% | 48.5% | train 50.8%, val + test 48.8% |
| Plant rate | 50.7% | 46.3% | 56.9% (class full: train 60.8%, val + test 56.8%) |
| Plants on A | 46.7% | 56.1% | 58% |
| Plant time p10 / p25 / p50 / p75 / p90 (s) | 67.3 / 80.1 / 88.2 / 98.0 / 107.2 | 60.5 / 72.8 / 89.5 / 103.8 / 110.8 | 46.9 / 61.3 / 84.3 / 96.9 / 105.9 |
| Commit to plant p10 / p50 / p90 (s) | 4.8 / 10.2 / 30.6 | 5.0 / 15.1 / 37.4 | 4.4 / 8.5 / 17.0 (train, all classes, n 326; class full 4.3 / 8.4 / 17.2, n 243) |
| T position heatmaps, Pearson r with the pros: 0-20 / 20-45 / 45-75 / 75+ s / after the plant | 0.76 / 0.59 / 0.60 / 0.66 / 0.84 | 0.94 / 0.78 / 0.80 / 0.78 / 0.84 | |
| CT position heatmaps, same phases | 0.90 / 0.79 / 0.75 / 0.70 / 0.50 | 0.91 / 0.82 / 0.73 / 0.69 / 0.38 | |
| Death positions, Pearson r: T / CT | 0.65 / 0.63 | 0.72 / 0.75 | |
| Ts holding an area before the plant, share of time | 54.3% | 48.4% | train 32.7%, val 30.7%, test 31.1% |
| Holds (>= 1 s) per T before the commit | 2.89 | 3.48 | train 2.60, val 2.44, test 2.23 |
| Hold duration p50 (p90), with / without contact (s) | 10.4-10.6 (39-40) / 4.7 (17) | 8.1-8.3 (25-26) / 4.9-5.3 (17-18) | train 5.9 (23.1) / 4.0 (15.0); test 6.1 (21.7) / 3.8 (14.4) |
| First contact p10 / p50 / p90 (s) | 8.6 / 14.6 / 27.0 | 8.9 / 16.2 / 34.1 | 5.8 / 13.8 / 48.0 |
| T callout of the first contact: TopofMid / LongDoors / UpperTunnel / LowerTunnel | 0.23 / 0.35 / 0.28 / 0.06 | 0.26 / 0.24 / 0.29 / 0.08 | 0.26 / 0.23 / 0.14 / 0.06 |
| CT callout of the first contact: MidDoors / LongA / BombsiteB / Catwalk | 0.23 / 0.24 / 0.27 / 0.02 | 0.25 / 0.18 / 0.26 / 0.03 | 0.26 / 0.22 / 0.15 / 0.06 |
| First kill p50 (s) | 27.8 | 27.9 | 25.2 |
| T win | 52.7% ± 2.9 | 49.3% ± 2.9 | 50.8% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 17.0% / 7.7% / 19.0% | 21.7% / 5.3% / 28.7% | 19.8% / 11.3% / 5.5% |
| `ct_killed` / `t_killed` | 35.7% / 20.7% | 27.7% / 16.7% | 31.0% / 32.4% |
| Deaths per round before the plant by phase 0-20 / 20-45 / 45-75 / 75+ s, T | 0.11 / 0.85 / 1.08 / 0.77 | 0.14 / 0.72 / 0.86 / 0.81 | 0.49 / 0.65 / 0.95 / 0.93 |
| Same, CT | 0.25 / 0.89 / 1.12 / 0.74 | 0.20 / 0.86 / 1.03 / 0.82 | 0.36 / 0.62 / 0.71 / 0.74 |
| Deaths per round after the plant, T / CT | 0.55 / 0.55 | 0.55 / 0.42 | 0.55 / 0.70 |
| Alive at the plant, T / CT | 2.99 / 1.69 | 3.42 / 1.67 | 3.13 / 2.26 |
| Kills per round | 6.91 | 6.42 | 6.7 |
| Deaths traded within 5 s (killer killed by a teammate of the victim), T / CT | 13.1% / 6.5% | 18.3% / 6.2% | 24.2% / 20.4% |
| Kill distance p50 (u) | 557 | 634 | |
| Reaction p50 / already aimed at appearance | 344 ms / 0.573 | 359 ms / 0.555 | 297 ms / 0.653 |
| Shots per kill / rifle headshot kills | 27.6 / 39.1% | 30.4 / 37.4% | 16.7 / 54.0% |
| Still / walk / run share of alive time | 0.324 / 0.255 / 0.354 | 0.318 / 0.263 / 0.354 | 0.195 / 0.228 / 0.476 |
| Duration mean / p50 (s) | 108.2 / 115.0 | 109.6 / 115.0 | 95.3 / 97.5 |
| Runner cost, ms per tick (`sim_rules.json`, 100 rounds with the recorder; shared machine) | 0.299 | 0.290 | |

Reading it:

- **Where the Ts are.** The T position heatmaps correlate 0.78-0.94 with the pros' before the plant (0.59-0.76 before): the Ts stand where pro Ts stood, phase by phase (`docs/img/sim_tplans.png`), and the deaths happen where pros' do (death-position r 0.72 / 0.75 against 0.65 / 0.63). The first contact happens where pros' happens on the T side (Top of mid 0.26, Long doors 0.24 against 0.26 / 0.23; Long doors was 0.35), the site splits move to the pros' (commits on A 49% against 49-51%, plants on A 56% against 58%; before 39 / 47%), and more T deaths are traded (18% against 13% before; pro 24%): the Ts move as a pro team, close enough to trade. The T win (49.3 ± 2.9%) is the pros' (50.8%).
- **Holds** are shorter (with contact p50 8 s against 10.5 s, p90 26 s against 40 s; pro 6 / 23 s) and more frequent (3.5 per T before the commit against 2.9; pro 2.2-2.6); the share of time holding falls from 54 to 48% (pro 31%).
- **The commit is later than the pros' and rarer** (P(commit) 0.75 against 0.92, before 0.82; p75 / p90 90 / 103 s against 87 / 97 s), and **time-outs rise from 19.0 to 28.7%** (pro 5.5%), plants fall from 51 to 46% (pro 57%). This is the known regression of this pass, not hidden or tuned away. The commit clock itself keeps the pro timing: before the merge with the measured decisions (main `1723130`, the same 300 seeds) it gave the pros' commit quantiles (34.8 / 51.9 / 70.6 / 88.2 / 100.9 s, P 0.88) and the T heatmaps 0.83-0.97. What the measured decisions changed is the way onto the site: the in-contact decision model has no plan input, so between the team's release and its first entry the alive Ts spend 47% of their decisions holding by the measured choice (65% of the decisions are in contact; seeds 1-50 and 151-200 on main `2270655`). On the merged code the first entry comes p50 8.2 s (p90 29 s) after the planned time (2.5 / 11 s before the measured decisions), and in 78 of 300 rounds the team leaves for the site and nobody reaches it. Of the 86 time-outs, 47 follow a release without an entry, 30 an entry without a plant (23 of all 86 end with the Ts down by 2 or more), 9 no release. The plan layer gives the move; in contact the measured model holds 80% of the time against the pros' 72% (section "Rule brain", known gaps). The fix is a plan input to the decision model, measured on pro rounds (Known gaps, "T plans"); a follow-up branch (plan-aware decisions) adds it. No hand-set override was added here.
- **Fights move farther out.** Kills happen at 634 u (p50) against 557 u: the Ts hold the pros' spots and view directions, which look down longer lines than the old exposure-weighted spots. At that range the same aim and ballistics need more shots (30.4 per kill against 27.6; pro 16.7) and land fewer headshots (37 against 39%); the reaction p50 is 15 ms slower (359 against 344 ms). Kills per round fall from 6.91 to 6.42 (pro 6.7), mostly because more rounds end on time with players alive.
- **CT positions after the plant** correlated less with the pros' (0.38 against 0.50): the plants moved toward A and later in the round, so the CTs' (hand-set) retake positions were drawn over a different mix. After merging with the CT plan layer (staging, saves and straight-in pushes copied from pros) the CT post-plant heatmap correlates at r 0.62 (section "CT plan layer and throw choices, measured").
- **Earlier comparison** (main `2270655`, before the economy merge, the same seeds and recorder): T 52.3 → 50.0%, plants 51.0 → 47.4%, time-outs 17.7 → 28.0%, T trades 13.0 → 20.4%, kills per round 6.87 → 6.45, the same heatmap correlations. The economy's drops and pickups do not change the picture.

### Before / after: measured decisions, callouts and saves

`tools/decisions_report.mjs`, seeds 1-300 on both sides with the same recorder (a 300-round win rate has a standard error of 2.9 points). Pro = full-buy rounds; trades and intents from all rounds of the 40 matches (`comms.json`, the decision dataset). "Shipped" = the measured model without the player's own motion inputs; "all inputs" (in the earlier tables "with motion") = the same MLP with them (`CS2_DECISIONS_RUN=run_allinputs`, exported with `decisions export --out` and run with `decisions_report.mjs --decisions`; see "Why no own-motion inputs").

**After merging with the movement pass** ("before" = main `1723130`: behaviour, pros vs bots, aim and movement passes; "after" = this branch merged with it, both decision models on the same code and seeds; the movement and shooting rows from `tools/simulate.mjs --rounds 300 --seed 1 --no-labels`, which gives the same outcomes on the same seeds):

| Measure | Before | After, shipped | After, all inputs | Pro |
|---|---|---|---|---|
| T win | 56.0 ± 2.9% | 52.3 ± 2.9% | 51.3 ± 2.9% | 50.8% |
| Plant rate | 75.0% | **51.0%** | 48.7% | 56.9% |
| `ct_killed` / `t_killed` | 13.0 / 13.3% | **35.0 / 22.0%** | 26.3 / 19.0% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 43.0 / 19.3 / 11.3% | **17.3 / 8.0** / 17.7% | 25.0 / 4.0 / 25.7% | 19.8 / 11.3 / 5.5% |
| Round-end mix: distance to the pros' (half the summed absolute differences of the five reasons) | 37.1 points | **16.2** | 25.4 | 0 |
| Kills per round | 6.23 | 6.87 | 6.60 | 6.69 |
| Deaths per round before the plant, T / CT | 2.25 / 2.11 | **2.83** / 2.98 | 2.74 / 2.87 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 1.08 / 0.79 | **0.56 / 0.51** | 0.53 / 0.46 | 0.55 / 0.70 |
| Deaths traded within 5 s, T / CT | 10.8 / 11.5% | 12.3 / 6.0% | 10.9 / 7.8% | 24.2 / 20.4% |
| Intents labelled with the pro rules: hold / peek / push / fall back / rotate | 79.5 / 2.7 / 2.9 / 2.0 / 12.3% | 79.9 / 3.1 / 3.3 / 1.2 / 12.1% | 80.5 / 2.7 / 3.0 / 1.4 / 12.1% | 69.4 / 4.4 / 4.3 / 3.3 / 18.1% |
| Choice in contact: hold / peek / push / fall back / rotate | (scores) | **79.5 / 5.1 / 7.8 / 4.6 / 3.0%** | 84.1 / 4.3 / 5.9 / 3.2 / 2.5% | 72.2 / 7.4 / 7.3 / 5.9 / 6.8% |
| Choice in contact: distance to the pros' (as above, plant included) | | **7.8 points** | 11.9 | 0 |
| Decisions taken by the measured model | 0 | 50% (50% follow the plan outside contact) | 49% | |
| Still / walk / run share of alive time | 0.374 / 0.226 / 0.341 | 0.323 / 0.255 / 0.354 | 0.344 / 0.243 / 0.346 | 0.195 / 0.228 / 0.476 |
| Holding an area: still / walk / run | 0.508 / 0.208 / 0.196 | 0.435 / 0.250 / 0.215 | 0.453 / 0.242 / 0.206 | 0.449 / 0.130 / 0.265 |
| Reaction p50 / shots per kill / rifle headshot kills | 328 ms / 28.2 / 40.0% | 344 ms / 27.1 / 38.8% | 344 ms / 29.6 / 38.5% | 297 ms / 16.7 / 54.0% |

- **Which model ships, re-measured on the merged code.** With the movement pass the bots' movement follows the measured pro gait, so the reason for leaving out the own-motion inputs (the bots' too-calm movement fed back into the choice) was measured again. The shipped model is closer to the pros on 10 of the 14 outcome numbers above (plants, both elimination lines, explosions, defuses, time-outs, T deaths before and after the plant, CT deaths after the plant, T trades), the all-inputs model on 4 (T win, both within 1 standard error of pro; kills per round; CT deaths before the plant; CT trades). Its round-end mix is 16 points from the pros' against 25, and its choice in contact 8 points against 12. The feedback has shrunk (hold in contact 87 → 84% with all inputs) but not gone: the bots still stand still a third of their time against a fifth for pros, and a still player in the pro data is a holding player, so with all inputs 26% of the rounds run out of time. The shipped model stays, at the price of a worse fit to held-out pros (test log-loss 0.769 against 0.671).
- **Toward pro, not at pro.** Against main, the measured decisions move plants 75 → 51% (pro 57%: 6 points short, 2 standard errors of the 300-round rate), elimination wins 13 / 13 → 35 / 22% (31 / 32%), explosions and defuses 43 / 19 → 17 / 8% (20 / 11%), T deaths before and after the plant 2.25 / 1.08 → 2.83 / 0.56 (3.02 / 0.55), and the T win rate 56.0 → 52.3% (50.8%). CTs now die too often before the plant (2.98 against 2.42) and too rarely after it (0.51 against 0.70). In the scorecard (the committed 100-round run, 133 rows) the rules run has 37 close / 57 off / 39 far against 32 / 61 / 38 of 131 on main; 20 rows moved to a better status and 19 to a worse one. The plant-rate row stays far (43% in the 100-round run, a low draw against the 51% of seeds 1-300); explosions, T win, T deaths before and after the plant and the declared intent mix became close; defuses, reaction time, the rifle headshot rate, the counter-strafe share at the shot and the CT death and kill heatmaps got worse.
- **Regression: time-outs** rise 11.3 → 17.7% (pro 5.5%). In the 53 rounds that ran out of time (each re-run alone with the same seed): 22 (42%) followed a measured T save, and no CT rule hunts saving Ts; in 21 the bomb carrier was offered the plant while in contact for 1,536 decisions in total, where the model's plant probability averaged 0.4% (the pros' plant share in contact), so he fought or held and the site was never planted; at the end the CTs held in 128 of their 148 intents. Both causes sit in the plan layer (the T execute's plant timing, CT behaviour against savers), which the T and CT plan passes replace with measured plans; nothing was tuned here.
- **Regression: CT trades** fall 11.5 → 6.0% of CT deaths (pro 20.4%). Over seeds 1-100 (the victim's nearest living teammate at his death, true state, a diagnostic): CT deaths after the plant, the best-traded CT deaths before (20%, retakes in a group), halve (85 → 42) because the measured CT save keeps CTs out of lost retakes; the extra CT deaths come before the plant and are isolated: 58% of the CT deaths have no teammate within 1,000 u (49% before) and those are traded 1-2% of the time, while a CT who dies with a teammate within 500 u is traded 23% of the time (26% before). The spacing comes from the hand-set CT setups and info plays, which the CT plan pass replaces. T trades rise 10.8 → 12.3%.
- **The gait reads the committed intents** (20 rounds, seeds 1-20, the shipped model): every one of the 154 peeks the measured model chose with a peek spot ran a library pro peek profile (`gait.peekPlan`); with no peek spot within 260 u the bot walks toward the threat, as before. A measured hold has a hold spot on 90% of its ticks (the rest are in sight of an enemy, where the engagement drives the body), and on the calm ticks at the spot the measured shuffle runs 90% of the time (plan holds 94%) and the bot is ducked 10% (plan holds 12%). Before the hold spot was given to measured holds, 71% of the measured hold ticks had none and stood dead still.
- **Intent mix:** the labelled mix barely moved; in contact the bots hold 80% against the pros' 72%.

**Before the movement pass** ("before" = main `2f2513a`: behaviour, pros vs bots and aim passes; "after" = this branch merged with it), the run in which the shipped model was first chosen:

| Measure | Before | After, shipped | After, with motion | Pro |
|---|---|---|---|---|
| T win | 51.3 ± 2.9% | 48.3 ± 2.9% | 44.7 ± 2.9% | 50.8% |
| Plant rate | 70.0% | 50.3% | 51.7% | 56.9% |
| `ct_killed` / `t_killed` | 14.7 / 14.3% | 29.3 / 26.3% | 25.3 / 21.7% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 36.7 / 19.0 / 15.3% | 19.0 / 9.0 / 16.3% | 19.3 / 9.0 / 24.7% | 19.8 / 11.3 / 5.5% |
| Kills per round | 5.96 | 6.83 | 6.54 | 6.69 |
| Deaths per round before the plant, T / CT | 2.41 / 2.00 | 3.00 / 2.85 | 2.83 / 2.59 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 0.80 / 0.76 | 0.53 / 0.45 | 0.55 / 0.58 | 0.55 / 0.70 |
| Deaths traded within 5 s, T / CT | 12.7 / 11.5% | 12.5 / 8.4% | 11.5 / 8.3% | 24.2 / 20.4% |
| Intents labelled with the pro rules: hold / peek / push / fall back / rotate | 78.0 / 1.8 / 3.1 / 2.2 / 14.3% | 79.5 / 2.4 / 3.1 / 1.5 / 13.3% | 79.7 / 1.9 / 2.9 / 1.7 / 13.5% | 69.4 / 4.4 / 4.3 / 3.3 / 18.1% |
| Choice in contact: hold / peek / push / fall back / rotate | (scores) | 80.7 / 4.9 / 7.6 / 4.3 / 2.5% | 87.4 / 3.3 / 4.9 / 2.1 / 2.3% | 72.2 / 7.4 / 7.3 / 5.9 / 6.8% |
| Decisions taken by the measured model | 0 | 44% (56% follow the plan outside contact) | 42% | |

**On the code before the aim pass** ("before" = main `235fd48`):

| Measure | Before | After, shipped | After, with motion | Pro |
|---|---|---|---|---|
| T win | 50.7 ± 2.9% | 62.0 ± 2.8% | 50.3 ± 2.9% | 50.8% |
| Plant rate | 78.7% | 72.3% | 67.0% | 56.9% |
| `ct_killed` / `t_killed` | 18.3 / 15.3% | 36.7 / 16.3% | 26.0 / 22.3% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 32.3 / 29.0 / 5.0% | 25.3 / 15.7 / 6.0% | 24.3 / 18.3 / 9.0% | 19.8 / 11.3 / 5.5% |
| Deaths per round before the plant, T / CT | 2.25 / 2.25 | 2.48 / 3.03 | 2.73 / 2.75 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 1.09 / 0.81 | 0.88 / 0.73 | 0.95 / 0.60 | 0.55 / 0.70 |
| Deaths traded within 5 s, T / CT | 14.8 / 14.6% | 18.4 / 10.7% | 11.8 / 9.5% | 24.2 / 20.4% |
| Choice in contact: hold / peek / push / fall back / rotate | (scores) | 80.0 / 5.1 / 7.4 / 4.7 / 2.7% | 86.8 / 3.6 / 4.9 / 2.1 / 2.6% | 72.2 / 7.4 / 7.3 / 5.9 / 6.8% |

- **Across the three merges** the outcome balance between the two models depends on the fight and movement models underneath: before the aim pass the shipped model was T-sided (62%) and the model with motion inputs balanced it (50.3%); with the aim pass the order flipped (48.3% against 44.7%, time-outs 16% against 25%); with the movement pass both are within noise of the pro T win rate and the shipped model is closer on the round-end mix and the contact choice. Re-run the comparison after any body, aim, movement or plan change.
- **Trades before the movement pass:** right after a teammate's death within 1,000 u the all-inputs model gave peek 18.5% and push 10% on pro situations but peek 15% / push 6% on the simulator's (166 cases), and the bots picked peek 12% / push 8%: the choice to trade is close to the pros'; the gap is in the situations the bots are in (see the CT spacing above) and in how fast and how well a swing is executed. The former table forced trades with +2.2 peek / +1.0 push.

The CT plan layer pass (300 rounds, seeds 1-300) is in "CT plan layer and throw choices, measured" above.

### Trigger pass: before / after

**After merging with the measured decisions, the economy and the T plans** (main `9bf1a87`: PR #21 measured gait, PR #22 per-player knowledge, callouts, the measured intent model and the team saves of `retake.json`, PR #23 the economy and full matches, PR #24 the T plans copied from pro rounds). "Before" = main `9bf1a87` (run in a detached worktree of it; it reproduces main's published 300-round numbers: T 49.3%, plants 46.3%, time-outs 28.7%, kills 6.42, shots per kill 30.4), "after" = this branch merged with it, with the review fixes (every fit of this pass on the 30 train matches, the strafe ended by a pull or a target change); `full_round_rifles`, 300 rounds each (seeds 1-300, `--no-labels`, the runner's recorder, run in a worker thread and aggregated in seed order: the same summary as `tools/simulate.mjs --rounds 300 --seed 1 --no-labels`). Pro = full-buy rounds (outcomes), `behaviour.json` / `movement.json` / `combat.json`, or the corrected `aim.json`. A 300-round win rate has a standard error of 2.9 points.

| Measure | Before | After | Pro |
|---|---|---|---|
| T win | 49.3% | 46.3% | 50.8% |
| Plant rate | 46.3% | 45.7% | 56.9% |
| `ct_killed` / `t_killed` | 27.7% / 16.7% | 28.3% / 21.0% | 31.0% / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 21.7% / 5.3% / 28.7% | 18.0% / 7.0% / 25.7% | 19.8% / 11.3% / 5.5% |
| Round duration mean (s) | 109.6 | 108.1 | 95.3 |
| Kills per round | 6.42 | 6.65 | 6.69 |
| Deaths per round before the plant, T / CT | 2.53 / 2.92 | 2.73 / 2.93 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 0.55 / 0.42 | 0.52 / 0.47 | 0.55 / 0.70 |
| Deaths traded within 5 s, T / CT | 18.3 / 6.2% | 18.9 / 9.5% | 24.2 / 20.4% (`comms.json`) |
| Movement still / walk / run / crouched-moving share | 31.8% / 26.3% / 35.4% / 0.6% | 30.9% / 26.9% / 35.6% / 0.6% | 19.5% / 22.8% / 47.6% / 4.5% |
| Shots per kill | 30.4 | 20.0 | 16.7 (rifles 19.5) |
| Rifle headshot kills | 37.3% | 48.9% | 54.0% |
| Head share of rifle bullet hurts | 11.6% | 17.3% | 22.0% (replay population, killing shots included); 20.6% (`combat.json`, all hurts) |
| Time to kill p10 / p25 / p50 / p75 / p90 (s) | 0.11 / 0.32 / 0.44 / 0.77 / 0.98 | 0.11 / 0.26 / 0.44 / 0.70 / 0.97 | 0.00 / 0.00 / 0.19 / 0.41 / 0.70 (killing first shots included: 0 s) |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 141 / 234 / 359 / 562 / 859 | 172 / 234 / 391 / 641 / 969 | 141 / 234 / 297 / 406 / 641 (`combat.json`) |
| Reaction p50 given aimed / flick (ms) | 312 / 406 | 344 / 469 | 281 / 359 |
| Fired within 1.5 s of an appearance | 75.1% | 68.1% | 50.6% |
| Crosshair error to the head at the first shot p10 / p25 / p50 / p75 / p90 (°) | 0.71 / 1.28 / 2.54 / 5.60 / 15.29 | 0.51 / 0.95 / 1.87 / 4.29 / 10.90 | 0.41 / 0.77 / 1.55 / 3.71 / 10.47 |
| ... already aimed | 0.60 / 1.04 / 1.91 / 3.77 / 9.29 | 0.43 / 0.79 / 1.46 / 2.90 / 6.49 | 0.35 / 0.64 / 1.19 / 2.29 / 4.45 |
| ... after a flick | 1.06 / 1.96 / 3.81 / 9.71 / 20.56 | 0.73 / 1.40 / 3.01 / 6.93 / 16.26 | 0.68 / 1.41 / 3.55 / 11.07 / 24.30 |
| ... later shots | 1.08 / 2.19 / 4.34 / 7.84 / 14.00 | 0.81 / 1.56 / 3.23 / 5.90 / 8.71 | 0.82 / 1.57 / 3.35 / 7.21 / 12.41 |
| First-shot error p50 at 0-500 / 500-1000 / 1000-1500 / 1500-2000 / 2000-3000 u (°) | 3.94 / 2.14 / 2.09 / 2.02 / 1.37 | 3.73 / 1.68 / 1.32 / 0.91 / 0.72 | 3.57 / 1.59 / 0.99 / 0.71 / 0.54 |
| First-shot hit rate by the same distances | 33% / 19% / 10% / 10% / 7% | 31% / 25% / 17% / 15% / 12% | 23% / 21% / 21% / 27% / 34% |
| Rifle P(hit), standing, 0-500 / 500-1000 / 1000-1500 / 1500-2000 u | 28.5% / 18.1% / 11.4% / 9.3% | 33.6% / 22.3% / 14.6% / 11.5% | 28.1% / 26.1% / 21.4% / 18.8% (`combat.json`, no killing shots) |
| Rifle P(hit), moving, 0-500 / 500-1000 / 1000-1500 u | 18.4% / 7.5% / 5.8% | 28.6% / 10.9% / 4.1% | 15.7% / 10.0% / 8.1% |
| Rifle P(hit) overall (target within 10° of the crosshair) | 16.6% | 19.7% | 22.5% |
| Rifle pulls tap / burst / spray, shots per pull | 27.3 / 37.6 / 35.1%, 3.93 | 32.1 / 39.3 / 28.6%, 3.60 | 33.5 / 29.5 / 36.9%, 4.32 |
| Rifle taps by distance (0-500 ... 2000-3000 u) | 12% / 14% / 26% / 47% / 64% | 24% / 27% / 33% / 42% / 46% | 7.5% → 62% (`combat.json`) |
| Rifle sprays by distance | 46% / 46% / 35% / 22% / 6% | 36% / 32% / 27% / 21% / 18% | 65% → 8% |
| Counter-strafe (rifle shots below 34% of max speed) | 95.1% | 94.9% | 86.4% |
| Duel won by the player who dealt the first damage | 0.846 | 0.814 | 0.84 |
| Duel won by the player who stands, against a moving one | 0.641 | 0.693 | 0.734 |
| Kill distance p50 (u) | 633 | 665 |  |
| Yaw reversals per engaged second | 7.21 | 0.46 | 0.61 |
| Yaw reversals per calm second | 0.128 | 0.126 | 0.254 |
| Velocity reversals per engaged moving second | 0.240 | 0.249 | 0.411 |

- **The aim targets hold on the merged code.** Engaged yaw reversals 7.21 → 0.46 per s (pro 0.61), first-shot error p50 2.54° → 1.87° (1.55°; by distance 3.73 / 1.68 / 1.32 / 0.91 / 0.72° against 3.57 / 1.59 / 0.99 / 0.71 / 0.54°), shots per kill 30.4 → 20.0 (16.7), rifle headshot kills 37.3 → 48.9% (54.0%), rifle hit rate 16.6 → 19.7% (22.5%). The merged decisions and T plans put the bots in more moving fights and longer lines than the code this pass was first measured on (main's first-shot error 2.54° here against 2.21° before PR #22), and the trigger closes about the same share of that gap.
- **Outcomes.** Fights end with more deaths: kills per round 6.42 → 6.65 (pro 6.69), T deaths before the plant 2.53 → 2.73 (3.02), T eliminations 16.7 → 21.0% (32.4%), CT eliminations 27.7 → 28.3% (31.0%), CT trades 6.2 → 9.5% (20.4%). Time-outs fall 28.7 → 25.7% (pro 5.5%: the time-out regression of the in-contact decision model, which has no plan input, Known gaps), explosions 21.7 → 18.0% (19.8%), defuses 5.3 → 7.0% (11.3%). The T win falls 49.3 → 46.3% (pro 50.8%; one standard error, 1.5 below the pros) and plants stay 46% (57%). The extra deaths fall on the Ts before the plant (2.53 → 2.73; CTs 2.92 → 2.93), and a player who stands wins more duels against a moving one (0.641 → 0.693, pro 0.734): the trigger waits for the crosshair, which favours the side that holds still, and before the plant that is mostly the CTs. Not checked further. On main `86fda8d` (before the T plans; the same seeds and recorder) the pass gave T 52.7 → 53.0%, plants 50.7 → 51.0%, time-outs 19.0 → 17.3%, kills per round 6.91 → 7.01, first-shot error 2.65° → 2.02°, shots per kill 27.6 → 18.7, engaged yaw reversals 7.33 → 0.53.
- **Movement** is unchanged within the noise: still / walk / run 30.9 / 26.9 / 35.6% (before 31.8 / 26.3 / 35.4%, pro 19.5 / 22.8 / 47.6%); the pull's stops and strafes compose with the gait and the T plans' holds (counter-strafe at the shot 94.9% against 95.1% before, pro 86.4%; velocity reversals while engaged 0.249 against 0.240, pro 0.411).
- **Worse:** the reaction p50 rises 359 → 391 ms (pro 297; after a flick 406 → 469 against 359): after a flick the bots wait for the crosshair (Known gaps). Time to kill p50 stays 0.44 s against 0.19 s.
- **Strafes between pulls** (10 rounds, rifles, the body's own state, main `86fda8d` merge): 1.43 starts per second of between-pull time (pro 1.42); with a pull now ending the strafe, the realized key hold is p10 / p50 / p90 0.02 / 0.06 / 0.26 s against the pros' 0.05 / 0.13 / 0.49 s (Known gaps).
- **Scorecard** (`sim_rules.json`, the committed 100-round run, seeds 1-100: T 43%, plants 44%, time-outs 28%; seeds 1-100 of the 300 above give exactly that, a low draw of T wins): 42 close / 61 off / 30 far of 133 rows (main 41 / 56 / 36); 21 rows moved to a better status and 12 to a worse one. Better: T eliminations, defuses, round duration, T deaths before and CT deaths after the plant, the rifle hit rate and headshot rate, the standing-against-moving duel (far → close), every crosshair-error row, shots per kill, the head share of hits, CT trades, engaged yaw reversals. Worse: T win and plant rate (the low draw of seeds 1-100: on seeds 1-300 46.3% / 45.7%), reaction after a flick, time to kill (off → far), the rifle hit rate of moving shooters by distance (few shots), shots per pull, T trades, T HE and CT fire damage, the still stretch at holds. The match run: 56 / 52 / 27 of 135 (main 50 / 51 / 34; better: force against full, the pistol round, CT survivors, the crosshair rows; worse: eco against full, the pistol conversion, reaction after a flick).

**Full matches** (`tools/simulate_match.mjs --matches 40 --seed 1 --workers 2`; before = main's committed `sim_match.json`, the same command on main `9bf1a87`):

| Measure | Before (main) | After | Pro |
|---|---|---|---|
| Rounds (full buy against full buy) | 923 (519) | 913 (522) | |
| Pistol round: T win | 56.3% | 52.5% | 47.9% |
| Pistol conversion | 72.5% | 85.0% | 76.7% |
| Buy class, round 2 of a half, T (eco / force / full) | 30 / 16 / 54% | 31 / 18 / 51% | 29 / 18 / 54% |
| Buy class, round 2 of a half, CT | 29 / 28 / 44% | 24 / 30 / 46% | 26 / 23 / 51% |
| Buy class, round 3, T / CT | 10 / 24 / 66% · 9 / 10 / 81% | 15 / 13 / 73% · 10 / 16 / 74% | 6 / 18 / 76% · 12 / 14 / 74% |
| Buy class, rounds 4-12, T / CT | 6 / 10 / 84% · 8 / 9 / 83% | 5 / 10 / 85% · 7 / 9 / 85% | 10 / 7 / 83% · 7 / 7 / 86% |
| Eco / force against full: win rate | 21.1 / 41.7% | 24.6 / 26.8% | 12.5 / 30.1% |
| Money at the buy start p50; left at freeze end p50 | $4,250; $1,300 | $4,250; $1,250 | $4,200; $1,200 |
| Team equipment value p50: eco / force / full | $3,700 / 10,450 / 23,750 | $3,750 / 10,100 / 23,700 | $3,050 / 10,900 / 26,350 |
| Team saves per round, T / CT | 0.107 / 0.302 | 0.099 / 0.307 | 0.080 / 0.230 |
| Survivors per lost round, T / CT | 1.01 / 0.50 | 0.85 / 0.58 | 0.10 / 0.60 |
| Rounds ending on time | 22.9% | 20.2% | 5.5% (full buys) |
| Drops per force / full team-round; pickups per round | 0.42; 0.90 | 0.46; 0.86 | 0.53; 1.04 |
| Rounds per match, mean; overtime | 23.1; 15% | 22.8; 10% | 20.4 |
| T win rate, first / second half | 50.6 / 52.5% | 52.5 / 50.6% | 49.6 / 51.2% |
| Full-buy rounds: T win / plant rate / kills per round | 51.4 / 48.4% / 6.72 | 50.4 / 50.4% / 6.85 | 50.8 / 56.9% / 6.69 |

Within the noise of 40 matches (a share of 80 team-rounds has a standard error of about 5 points) the economy is where it was. What moved: force buys win against full buys at the pros' rate again (26.8% against 41.7%, pro 30.1%; n 179), the time-outs fall 22.9 → 20.2% and with them the T survivors of lost rounds (1.01 → 0.85, pro 0.10: the time-out regression, Known gaps), CT survivors move to the pros' (0.58 against 0.60), and the pistol round is 4 points less T-sided (52.5%, pro 47.9%). On main `86fda8d` (before the T plans) the pass moved the pistol round from 71% to 54% T and round 2 with it; the T plans had already brought it to 56%.

**As first measured, before the merge with PR #22 / #23** (the record of the pass; the fits were then partly on all 40 matches and the strafe outlived a pull):

"Before" = main `1723130` (the movement pass merged: measured aim controller with the Ornstein-Uhlenbeck tracking noise, the first shot at a measured time wherever the crosshair is, `samplePull` tap / burst / spray shares, the hand-set spray tail, counter-strafe skip chance and strafe chance); "after" = this branch merged with that main: the smooth tracking noise, the trigger hazard of the crosshair error, re-pulls, the pull continuation per bullet, the measured release, stop-to-shot and strafes, the refitted hitboxes. 300 rounds each (seeds 1-100 and 20001-20200, `--no-labels`, the same recorder). Pro = full-buy rounds (outcomes), `behaviour.json` / `combat.json`, or the corrected `aim.json` (killing shots included: first-shot errors, time to kill). On 300 rounds a win rate has a standard error of about 2.9 points.

| Measure | Before | After | Pro |
|---|---|---|---|
| T win | 60.0% | 53.0% | 50.8% |
| Plant rate | 73.7% | 74.0% | 56.9% |
| `ct_killed` / `t_killed` | 13.0% / 8.7% | 15.3% / 11.7% | 31.0% / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 47.0% / 14.3% / 17.0% | 37.7% / 21.0% / 14.3% | 19.8% / 11.3% / 5.5% |
| Kills per round | 5.96 | 6.15 | 6.69 |
| Deaths per round before the plant, T / CT | 2.02 / 2.09 | 2.23 / 2.03 | 3.02 / 2.42 |
| Shots per kill | 28.8 | 19.0 | 16.7 (rifles 19.5) |
| Rifle headshot kills | 42.5% | 48.5% | 54.0% |
| Head share of rifle bullet hurts | 13.0% | 16.4% | 22.0% (replay population, killing shots included); 20.6% (`combat.json`, all hurts) |
| Time to kill p10 / p25 / p50 / p75 / p90 (s) | 0.11 / 0.22 / 0.44 / 0.75 / 0.98 | 0.11 / 0.23 / 0.44 / 0.69 / 0.98 | 0.00 / 0.00 / 0.19 / 0.41 / 0.70 (killing first shots included: 0 s) |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 141 / 219 / 328 / 531 / 859 | 172 / 234 / 375 / 609 / 953 | 141 / 234 / 297 / 406 / 641 (`combat.json`) |
| Reaction p50 given aimed / flick (ms) | 297 / 375 | 312 / 438 | 281 / 359 |
| Fired within 1.5 s of an appearance | 61.6% | 56.1% | 50.6% |
| Crosshair error to the head at the first shot p10 / p25 / p50 / p75 / p90 (°) | 0.60 / 1.11 / 2.21 / 5.72 / 15.70 | 0.44 / 0.83 / 1.72 / 3.85 / 10.25 | 0.41 / 0.77 / 1.55 / 3.71 / 10.47 |
| ... already aimed | 0.46 / 0.82 / 1.47 / 2.91 / 8.09 | 0.36 / 0.65 / 1.29 / 2.60 / 5.94 | 0.35 / 0.64 / 1.19 / 2.29 / 4.45 |
| ... after a flick | 0.99 / 1.81 / 3.79 / 9.93 / 20.96 | 0.62 / 1.26 / 2.58 / 5.68 / 15.28 | 0.68 / 1.41 / 3.55 / 11.07 / 24.30 |
| ... later shots | 1.17 / 2.39 / 4.72 / 8.23 / 14.68 | 0.88 / 1.72 / 3.47 / 6.24 / 9.13 | 0.82 / 1.57 / 3.35 / 7.21 / 12.41 |
| First-shot error p50 at 0-500 / 500-1000 / 1000-1500 / 1500-2000 / 2000-3000 u (°) | 3.97 / 2.25 / 1.53 / 1.06 / 1.00 | 3.55 / 1.69 / 1.05 / 0.64 / 0.56 | 3.57 / 1.59 / 0.99 / 0.71 / 0.54 |
| First-shot hit rate by the same distances | 30% / 20% / 15% / 12% / 7% | 29% / 24% / 23% / 19% / 15% | 23% / 21% / 21% / 27% / 34% |
| Rifle P(hit), standing, 0-500 / 500-1000 / 1000-1500 / 1500-2000 u | 26.3% / 18.4% / 14.6% / 11.6% | 31.4% / 22.8% / 18.5% / 16.3% | 28.1% / 26.1% / 21.4% / 18.8% (`combat.json`, no killing shots) |
| Rifle P(hit), moving, 0-500 / 500-1000 / 1000-1500 u | 21.4% / 7.1% / 3.5% | 24.7% / 12.2% / 5.6% | 15.7% / 10.0% / 8.1% |
| Rifle P(hit) overall (target within 10° of the crosshair) | 17.3% | 21.6% | 22.5% |
| Rifle pulls tap / burst / spray, shots per pull | 24.0 / 39.0 / 37.0%, 4.07 | 31.5 / 38.7 / 29.8%, 3.66 | 33.5 / 29.5 / 36.9%, 4.32 |
| Rifle taps by distance (0-500 ... 2000-3000 u) | 13% / 14% / 23% / 47% / 61% | 23% / 26% / 36% / 44% / 47% | 7.5% → 62% (`combat.json`) |
| Rifle sprays by distance | 46% / 46% / 35% / 20% / 8% | 38% / 34% / 26% / 21% / 16% | 65% → 8% |
| Counter-strafe (rifle shots below 34% of max speed) | 89.9% | 89.0% | 86.4% |
| Duel won by the player who dealt the first damage | 0.852 | 0.838 | 0.84 |
| Duel won by the player who stands, against a moving one | 0.739 | 0.710 | 0.734 |
| Kill distance p50 (u) | 648 | 633 |  |
| Yaw reversals per engaged second | 5.96 | 0.46 | 0.61 |
| Yaw reversals per calm second | 0.143 | 0.142 | 0.254 |
| Calm yaw speed p50 / p75 / p90 / p95 / p99 (°/s) | 1 / 11 / 46 / 112 / 482 | 1 / 11 / 46 / 112 / 482 | 0 / 10 / 50 / 161 / 601 |
| Velocity reversals per engaged moving second | 0.242 | 0.271 | 0.411 |

Mechanism checks of the bots against the pros (this branch; bots: 10 rounds, `diag` counts of the body's own state; pros: `aim.json`, val + test where both are given):

| Measure | Bot | Pro |
|---|---|---|
| Pull starts after moving (> 34% of max speed in the 0.5 s before): shot without a stop | 21% | 35% (rifles; val + test 32%) |
| ... time from the stop input to the shot p10 / p50 / p90 (s) | 0.03 / 0.08 / 0.19 | 0 / 0.06 / 0.13 |
| Strafes between pulls per second of between-pull time | 0.99 | 1.42 (val + test 1.38) |
| ... key-hold time p10 / p50 / p90 (s) | 0.06 / 0.15 / 0.52 | 0.05 / 0.13 / 0.49 |
| Release after a kill p10 / p50 / p90 (s) | 0.24 / 0.35 / 0.43 | 0.19 / 0.36 / 0.47 (val + test 0.22 / 0.34 / 0.44) |
| Release after a loss of sight p10 / p50 / p90 (s) | 0.04 / 0.23 / 0.65 | 0.03 / 0.21 / 0.50 |
| Yaw reversals in the 1.5 s after an appearance, by distance 0-300 / 300-600 / 600-1000 / 1000-1500 / 1500-2200 u (per s) | 2.41 / 1.24 / 0.45 / 0.20 / 0.13 (all 0.58; 15 rounds) | 2.50 / 1.69 / 1.04 / 0.65 / 0.34 (all 0.92) |
| ... yaw speed p50 / p75 / p90 / p99 (°/s) | 6.7 / 15.9 / 53.9 / 505 | 4.8 / 19.2 / 65.0 / 653 |

![Ballistic calibration, simulated aim and the trigger](img/sim_aim_calibration.png)

From the left (regenerated with the aim accuracy pass: `sim_rules.json`, 100 rounds): (1) every recorded pro shot with an enemy within 10° (killing shots included) replayed through `ballistics.js` (dashed) against what happened (solid); (2) the angle between the crosshair and the enemy's head at the first shot of an engagement by distance, pro (`aim.json`) and bot: the medians lie on the pros' from 500 u on (1.48 / 1.02 / 0.70 / 0.53° against 1.59 / 0.99 / 0.71 / 0.54°) and below them under 500 u (2.57 against 3.57°); (3) rifle hit rate by bullet of the pull, the bots (the target visible and within 10° of the crosshair) against the same pro population (`combat.json` `hit_prob_by_bullet`, killing shots included): 28 / 26 / 24 / 20 / 17 / 13% against 25 / 30 / 33 / 31 / 25 / 26% (bullets 1 / 2 / 3-4 / 5-7 / 8-12 / 13+; 205 bot bullets at 13+); the thin lines are the replay population (any enemy within 10° of the view, visible or not), which the earlier version of this panel compared the bots with; (4) the trigger on the pros' own crosshair paths (val + test): the fitted hazard reproduces the pros' first-shot error at every quantile, already aimed and after a flick, where a trigger at the measured time wherever the crosshair is (the previous bots) is 1.5-2.5× off.

Reading the tables (before the merge):

- **The wiggle is gone.** Yaw reversals per engaged second fall from 5.96 to 0.46 (pro 0.61). The Ornstein-Uhlenbeck noise of the controller moved the crosshair by white per-tick increments (speed autocorrelation −0.05; with it off the bots reversed 0.19 times per engaged second instead of 6.6). The pros' tracking error is smooth (speed autocorrelation 0.77 at one tick): the second-order process reproduces its time structure. The bots are now a little calmer than the pros while engaged, and calm reversals are unchanged (0.14 against 0.25: the calm view belongs to the movement and behaviour models).
- **Trigger on target.** The first-shot crosshair error falls from 2.21° to 1.72° median (pro 1.55° with the killing shots counted, 1.73° without), already aimed 1.47° → 1.29° (1.19°), and by distance it now follows the pros' (3.55 / 1.69 / 1.05 / 0.64 / 0.56° against 3.57 / 1.59 / 0.99 / 0.71 / 0.54°). After a flick the bots wait for the crosshair longer than the pros (2.58° against 3.55°): their reaction p50 rises from 328 to 375 ms (pro 297; flick 438 against 359). Part of it is selection: the bots fire within 1.5 s at 56% of the appearances against the pros' 51%.
- **Kill efficiency.** Shots per kill 28.8 → 19.0 (pro 16.7, rifles 19.5), rifle hit rate 17.3 → 21.6% (pro 22.5% without the killing shots), rifle headshot kills 42.5 → 48.5% (pro 54.0%), head share of rifle hurts 13.0 → 16.4% (pros 22.0% over the same replay population). Time to kill p50 stays 0.44 s: a quarter of the pros' kills come from a first shot that kills (one headshot, time to kill 0), fewer than a tenth of the bots' (the head deficit of the proxy hitboxes, Ballistics validation).
- **Outcomes.** T win 60.0 → 53.0% (pro 50.8%), bomb explosions 47 → 38%, defuses 14 → 21%, time-outs 17.0 → 14.3% (pro 5.5%), kills per round 5.96 → 6.15 (6.69). Plants stay at 74% (57%).
- **Pulls.** Taps 24 → 32%, sprays 37 → 30%, 3.66 shots per pull (pro 34 / 37%, 4.32): the mix by distance is flatter than the pros' (taps 23 → 47% from close to far against 7.5 → 62%).
- **Counter-strafe.** 89.0% of the rifle shots below 34% of the max speed (pro 86.4%), now from the stop before the shot and friction, not from a skip chance tuned to that share.
- **Scorecard** (rules run, `sim_rules.json`, 100 rounds): 37 close / 59 off / 35 far of 131 metrics (main: 32 / 61 / 38). Moved to better: yaw reversals per engaged second (far → off), shots per kill, the crosshair error at the first shot (overall, aimed, by distance: close; after a flick it stays off, 2.4° against 3.5°); still far: time to kill (0.44 against 0.19 s), the pistol headshot rate, calm view and step reversals (movement).

### Movement pass: before / after

"Before" = main `2f2513a` (this branch with `--no-gait` gives the same outcomes, kills and deaths on all 300 seeds), "after" = the measured gait (`gait.js`, docs "Movement: how pros drive the physics") with the review fixes (train-only fits, team contact age from the team memory, peek keys as measured); 300 rounds each (seeds 1-300, `--no-labels`, the same recorder). Pro = full-buy rounds (outcomes) or the `behaviour.json` / `combat.json` reference. The walk model's feature windows are now chosen by the train likelihood (3 s / 30 s / 10 s instead of the hand-set 3 / 20 / 20 s). The first version of this pass gave T 54.0%, plants 70.7%, exploded / defused / time out 42.0 / 17.0 / 17.7%; with the review fixes and the old windows T 54.7%, plants 70.0%, 43.3 / 15.7 / 19.3%. The new windows (team contact counts for 10 s, with a larger weight) move the plants up (70 → 75%) and the time-outs down (19 → 11%).

| Measure | Before | After | Pro |
|---|---|---|---|
| T win | 49.7% ± 2.9 | 56.0% ± 2.9 | 50.8% |
| Plant rate | 69.3% | 75.0% | 56.9% |
| `ct_killed` / `t_killed` | 14.3% / 14.7% | 13.0% / 13.3% | 31.0% / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 35.3% / 20.0% / 15.7% | 43.0% / 19.3% / 11.3% | 19.8% / 11.3% / 5.5% |
| Duration p50 (s) / plant time p50 (s) | 114.16 / 77.76 | 114.77 / 81.13 | 97.50 / 84.30 |
| Deaths per round before the plant, T / CT | 2.43 / 1.98 | 2.25 / 2.11 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 0.80 / 0.76 | 1.08 / 0.79 | 0.55 / 0.70 |
| Kills per round | 5.97 | 6.23 | 6.7 |
| Deaths traded within 5 s (killer killed by the victim's team; by player id), T / CT | 12.7% / 12.2% | 10.8% / 11.5% | - |
| Reaction p10 / p50 / p90 (ms) | 125 / 328 / 844 | 125 / 328 / 844 | 141 / 297 / 641 |
| Shots per kill | 28.1 | 28.2 | 16.7 |
| Rifle headshot kills | 39.3% | 40.0% | 54.0% |
| Duels: P(win) still vs moving opponent | 0.774 | 0.745 | 0.734 |
| HE damage to enemies per round, T / CT | 7.93 / 38.74 | 8.66 / 38.92 | 5.38 / 21.58 |
| Still (< 10 u/s), share of alive time | 66.4% | 37.4% | 19.6% |
| Velocity reversals per calm moving s (behaviour.json definition) | 0.035 | 0.448 | 0.290 |
| Slow 1 s windows with path > 2 x net | 1.8% | 31.8% | 22.8% |
| View still on calm ticks | 64.3% | 52.6% | 52.4% |
| HE: players in reach moving at the release | 30.6% | 34.4% | 55.6% |
| Runner cost (ms per tick, with the movement recorder) | 0.194 | 0.239 |  |

Ablations (seeds 1-100, T win; a 100-round rate has a standard error of 5 points, the runs share their seeds): no gait 48%; the gait at the code before the last two fixes 66%; without the hold shuffle 57%; shuffle for Ts only 62%, CTs only 53%; without the shuffle and without ducking 47%, without walking 55%, without the post-kill re-position 46%. The shift came mostly from Ts holding post-plant (shuffling, ducked) and from killers moving toward their victims' side with one pooled direction distribution. Measuring the post-kill direction per side and bomb state (CT holders mostly take another angle; T entries push on) and ending presses that do not move brought the first version of the full gait to 54.0 ± 2.9% on 300 rounds (before 49.7 ± 2.9%, pro 50.8%; bomb explosions 35 → 42%, defuses 20 → 17%). With the review fixes and the fitted walk windows it is 56.0 ± 2.9% (table above).

- The view and step metrics of the behaviour pass move toward pros where the bots were too calm: calm view-still share 64 → 53% (pro 52%), dithering windows 1.8 → 32% (pro 23%), velocity reversals 0.035 → 0.45 per calm moving second (pro 0.29). By the behaviour pass's definition the bots now reverse their steps more often than pros. A simpler count applied the same way to both (16 Hz samples at ≥ 40 u/s, > 135° within 0.25 s, calm = no enemy seen, not hurt in 1 s, not firing; 6 bot rounds, 10 train matches) says the opposite: 0.46 against 0.54 overall, 0.94 against 1.75 per moving second in held areas, 0.11 against 0.22 while travelling. The simple count gives the pros 0.54 where `behaviour.json` gives 0.29: the behaviour pass's calm excludes ± 1 s around sightings and own shots and it counts at most one reversal per 3 samples, which weighs the held-area taps differently. Each comparison is like for like; they disagree on the sign of the remaining gap. The hold-press speeds match (p25 / p50 / p75 / p90 27 / 59 / 107 / 162 u/s against 22 / 68 / 112 / 145).
- HE: players in reach moving at the release rose from 31% to 34% (pro 56%); HE damage did not fall (CT 38.9 per round, pro 21.6).
- The runner cost rose from 0.194 to 0.239 ms per tick with the same recorders (the two runs at different loads of a shared machine); the gait itself costs 0.03-0.06 ms per tick (four instrumented rounds), well under the 0.5 ms budget.
- **Outcome balance (not fixed here).** T win +6.3 points (56.0 ± 2.9% against 49.7 ± 2.9%, pro 50.8%), plants 69 → 75% (pro 57%), bomb explosions 35 → 43% (pro 20%), Ts dying more after the plant (0.80 → 1.08 per round, pro 0.55); time-outs fell 16 → 11% (pro 5.5%) and kills per round rose 5.97 → 6.23 (pro 6.7). Deaths traded within 5 s fell 12.5 → 11.1% (pro 24.2 / 20.4% T / CT, measured on the decisions branch); on the code before the window change they were 9.3% with the post-kill re-position and 10.0% without it, so the re-position is a small part. The ablations point at the Ts holding post-plant (tapping, ducked) and the post-kill moves; each follows the pro movement statistics, so the measured fixes belong to the retake logic, the duel model and the trade decisions (Known gaps).

### Aim and ballistics pass: before / after

"Before" = main `235fd48` (the behaviour pass merged; hit-probability table, drawn hitgroups, Fitts flick with a tracking spring; main `c1c6eec` adds the Pros vs bots drivers, which do not change normal play); "after" = this branch (measured aim controller, traced bullets, with the behaviour pass). Values are 100 rounds (seeds 1-100) · 300 rounds (seeds 1-100 and 20001-20200 pooled; all with the same recorder, the before runs and the 200 extra after runs with `--no-labels`). On 300 rounds a win rate has a standard error of about 2.9 points. Pro = full-buy rounds (outcomes) or all rounds (`combat.json`, `aim.json`).

| Measure | Before | After | Pro |
|---|---|---|---|
| T win | 47.0 · 50.7% | 48.0 · 50.0% | 50.8% |
| Plant rate | 77.0 · 75.0% | 72.0 · 67.0% | 56.9% |
| `ct_killed` / `t_killed` | 14 / 16 · 13.3 / 16.7% | 12 / 13 · 11.7 / 15.0% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 33 / 32 / 5 · 37.3 / 25.3 / 7.3% | 36 / 24 / 15 · 38.3 / 17.0 / 18.0% | 19.8 / 11.3 / 5.5% |
| Kills per round | 6.56 · 6.32 | 5.98 · 5.91 | 6.69 |
| Deaths per round before the plant, T / CT | 2.33 / 2.26 · 2.39 / 2.25 | 2.38 / 1.86 · 2.47 / 1.93 | 3.02 / 2.42 |
| Shots per kill | 14.9 · 14.6 | 27.2 · 27.9 | 16.7 (all rounds; rifles 19.5) |
| Rifle headshot kills | 57.1 · 57.5% | 38.8 · 40.1% | 54.0% |
| Head share of rifle bullet hurts | (drawn: 20.6%) | 13.0% (300 rounds) | 20.6% of all hurts; 12.7% of the hits the replay can see |
| Rifle P(hit), standing, 0-500 / 500-1000 / 1000-1500 / 1500-2000 u | 30.6 / 27.7 / 23.4 / 17.8% · 30.7 / 29.5 / 22.9 / 16.7% | 31.0 / 17.8 / 13.0 / 12.3% · 29.1 / 18.4 / 13.6 / 13.5% | 28.1 / 26.1 / 21.4 / 18.8% |
| Rifle P(hit), moving, 0-500 / 500-1000 / 1000-1500 u | 20.2 / 11.0 / 7.3% · 17.5 / 11.0 / 8.4% | 19.7 / 9.0 / 0.7% · 21.9 / 7.3 / 2.8% | 15.7 / 10.0 / 8.1% |
| Rifle P(hit) overall (target within 10° of the crosshair) | 24.9 · 25.3% | 18.7 · 18.3% | 22.5% |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 141 / 203 / 297 / 484 / 750 · 135 / 208 / 302 / 479 / 755 | 141 / 219 / 328 / 500 / 859 · 130 / 214 / 333 / 522 / 854 | 141 / 234 / 297 / 406 / 641 |
| Reaction p50 given aimed / flick (ms) | 266 / 344 · 276 / 344 | 297 / 391 · 292 / 391 | 281 / 359 |
| Time to aim p50, not already aimed (ms) | 156 · 156 | 188 · 188 | 281 |
| Already aimed at appearance | 53.1 · 54.1% | 54.7 · 55.7% | 65.3% |
| Duel won by the player who stands, against a moving one | 0.683 · 0.687 | 0.726 · 0.757 | 0.734 |
| Duel won by the player who dealt the first damage | 0.778 · 0.749 | 0.876 · 0.867 | 0.84 |
| Kill distance p50 (u) | 648 · 636 | 563 · 597 | |
| Rifle pulls tap / spray, shots per pull | 23.0 / 35.6%, 3.99 · 23.4 / 34.4%, 3.88 | 21.4 / 38.9%, 4.21 · 21.7 / 38.6%, 4.19 | 33.5 / 36.9%, 4.32 |
| Counter-strafe (shots below 34% of max speed) | 88.1 · 88.2% | 89.2 · 89.4% | 81.3% |

The simulated aim against the pros (after, 100 rounds of `sim_rules.json`; the first two rows pool 300 rounds; pro = `aim.json`):

| Measure | Bot | Pro |
|---|---|---|
| Rifle hit rate by bullet of the pull, 1 / 2 / 3-4 / 5-7 / 8-12 / 13+ | 21.3 / 20.1 / 18.5 / 15.9 / 10.6 / 6.9% (target within 10° of the crosshair) | 12.5 / 16.7 / 16.8 / 13.0 / 8.9 / 7.7% (an enemy within 10° of the recorded view) |
| Hitgroups of rifle bullet hurts: head / chest / stomach / arm / leg | 13.0 / 51.1 / 6.0 / 24.0 / 5.9% | 12.7 / 54.5 / 14.2 / 12.9 / 5.0% (hits of the replay population); 20.6% head over all rifle hurts |
| Crosshair error to the head at the first shot, p10 / p25 / p50 / p75 / p90 (°) | 0.58 / 1.11 / 2.50 / 6.15 / 16.69 | 0.46 / 0.84 / 1.73 / 4.19 / 11.51 |
| ... already aimed | 0.48 / 0.87 / 1.63 / 3.63 / 8.48 | 0.38 / 0.70 / 1.29 / 2.49 / 4.83 |
| ... after a flick | 0.92 / 1.92 / 4.51 / 10.59 / 23.24 | 0.76 / 1.54 / 3.96 / 11.86 / 25.26 |
| ... later shots (includes the pull-down against the recoil) | 1.26 / 2.48 / 4.95 / 8.78 / 16.79 | 0.85 / 1.61 / 3.42 / 7.49 / 13.25 |
| ... first shots that hit | 0.37 / 0.68 / 1.34 / 2.76 / 4.80 | 0.35 / 0.61 / 1.04 / 1.82 / 3.33 |
| First-shot error p50 at 0-500 / 500-1000 / 1000-1500 / 1500-2000 / 2000-3000 u (°) | 4.27 / 2.10 / 1.63 / 0.92 / 0.96 | 3.89 / 1.71 / 1.08 / 0.75 / 0.59 |
| First-shot hit rate by the same distances | 30.8 / 20.4 / 14.3 / 10.8 / 8.2% | 15.3 / 14.1 / 13.4 / 16.4 / 19.3% |
| Aim height at the first shot on a standing target, p10 / p25 / p50 / p75 / p90 (u above the feet) | 40.4 / 50.2 / 58.0 / 66.1 / 76.1 | 42.4 / 52.0 / 58.7 / 63.6 / 68.1 |
| Time to kill, p10 / p25 / p50 / p75 / p90 (s) | 0.11 / 0.28 / 0.44 / 0.66 / 0.95 | 0.09 / 0.19 / 0.30 / 0.55 / 0.81 |

![Ballistic calibration and simulated aim](img/sim_aim_calibration.png)

Left: every recorded pro shot with an enemy within 10° replayed through `ballistics.js` (dashed) against what happened (solid). Middle: the angle between the crosshair and the enemy's head at the first shot of an engagement, pro and bot, by distance. Right: rifle hit rate by bullet of the trigger pull. (The figure is regenerated with every pass; the current version, with a fourth panel, is described under "Trigger pass".)

Reading the tables:

- **What the mechanism gets right.** The aim height (median 58.0 against 58.7 u), the error after a flick (4.5° against 4.0° median, the same tails), the head share of the hits the replay can see (13.0 against 12.7%), the shape of the hit rate over a spray, the rifle hit rate at 0-500 u (29-31 against 28%), and two duel statistics that the hit table did not get: the player who deals the first damage now wins 87-88% (pro 84%; before 75-78%) and a standing player beats a moving one 73-76% (pro 73%; before 68-69%). The T win rate is 48 / 50.0 ± 2.9% (before 47 / 50.7 ± 2.9%; pro 50.8%): no change beyond noise.
- **Where it is off.** The crosshair is about 1.3-1.6× farther from the head at the first shot than a pro's beyond 500 u (median 2.50° against 1.73° overall; already aimed 1.63° against 1.29°), so at 500-2,000 u rifle hits fall from the table's 17-30% to 12-18% per shot (pro 19-26%), and fights happen closer (first damage p50 556-616 against 668-684 u before). Pros' first-shot error is smaller than their own tracking noise would give: they pull the trigger when the crosshair is on the target (see Known gaps). Fewer heads: 39-40% of rifle kills are headshots against 54%; the head share of hurts matches the pro hits that the replay can explain (13%), but 20% of the pros' gun hurts come from shots with no enemy within 10° of the recorded view (39% heads), which no model on the 64 Hz record reproduces. Together: 27-28 shots per kill against 17 (rifles 19.5), slower kills (TTK p50 0.44 against 0.30 s), fewer kills per round (5.9-6.0 against 6.3-6.6 before, 6.7 pro), CTs die less before the plant (1.9 against 2.3 before, 2.4 pro), more rounds run out of time (15-18% against 5-7% before, 5.5% pro), and the reaction p50 rises from 297-302 to 328-333 ms (pro 297; flick 391 against 344 before, 359 pro).
- **Scorecard** (rules run): 30 close / 39 off / 39 far of 108 metrics (main: 31 / 25 / 41 of 97). On the rows main has, 27 close / 34 off / 36 far; the 11 new Aim rows are 3 close / 5 off / 3 far. Rows that moved to worse: time-outs, round duration, CT deaths before the plant, the hit table by distance, the rifle headshot rate, CT kills heatmap; to better: already aimed, time to aim, the standing-vs-moving duel, CT reach and arrival times, CT deaths after the plant.

### Before / after: behaviour pass (grenade reactions, crosshair placement)

"Before" = main `d97f53e` (sim code unchanged since), "after" = the behaviour branch (with the hit table, before the aim pass); 300 rounds each (seeds 1-300, three runs of 100, the same seeds on both sides), the same recorder on both sides. A 300-round win rate has a standard error of 2.9 points. Pro = full-buy rounds; blinded per flash from `utility.json` `flash.per_flash.full_buy` (the corrected 6-match rates); thrower self-blinds from `behaviour.json` (flash_duration states, all rounds).

| Measure | Before | After | Pro |
|---|---|---|---|
| T win | 57.0 ± 2.9% | 50.7 ± 2.9% | 50.8% |
| Plant rate | 77.0% | 78.7% | 56.9% |
| `ct_killed` / `t_killed` | 18.0 / 13.3% | 18.0 / 15.7% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 39.0 / 21.0 / 8.7% | 32.7 / 29.0 / 4.7% | 19.8 / 11.3 / 5.5% |
| Deaths per round before the plant, T / CT | 2.29 / 2.33 | 2.26 / 2.24 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 0.89 / 0.78 | 1.09 / 0.82 | 0.55 / 0.70 |
| Reaction p10 / p50 / p90 (ms) | 125 / 302 / 729 | 134 / 307 / 745 | 141 / 297 / 641 |
| Already aimed at appearance | 0.534 | 0.541 | 0.653 |
| CT reach Long doors / Catwalk / Middle | 58 / 43 / 35% | 60 / 43 / 36% | 60 / 58 / 60% |
| Heatmap r, mean of the 14 maps (lowest: CT post-plant) | 0.656 (0.37) | 0.656 (0.43) | |
| Enemies blinded per flash, T / CT | 0.42 / 0.37 | 0.38 / 0.35 | 0.87 / 0.74 |
| Teammates blinded per flash, T / CT | 0.40 / 0.31 | 0.42 / 0.35 | 0.67 / 0.85 |
| Thrower blinded by his own flash, T / CT | 0.29 / 0.27 | 0.30 / 0.29 | 0.36 / 0.51 |
| Enemy / teammate blind p50 (s) | 0.92 / 0.88 | **2.83** / 0.96 | 2.65-3.03 / 0.97 |
| HE damage to enemies per round, T / CT | 4.0 / 22.8 | 7.5 / **39.1** | 5.4 / 21.6 |
| Fire damage to enemies per round, T / CT | 6.1 / 5.4 | 6.8 / 5.6 | 8.0 / 6.8 |
| Runner cost (ms per tick, incl. the recorder; machine shared) | 0.19 | 0.22 | |

- Outcomes, reaction, aim, reach and heatmaps are unchanged within noise. The T win rate moved 6.3 points toward pro, which is 1.5 standard errors of the difference, so it is not a measured effect. Defuses rose (21 → 29%, pro 11%) and explosions fell (39 → 33%, pro 20%): retake flashes now blind for their full time.
- Every heatmap moved by less than 0.02 except CT post-plant positions (+0.056).
- Flashes blind for pro durations now (enemies p50 2.83 s), because players who see a flash late no longer turn away with a fixed chance. Bot flashes still reach fewer players than pro flashes (0.35-0.42 enemies per flash against 0.74-0.87), so the remaining gap is where and when flashes are thrown, not the reaction.
- **Regression: HE damage.** CT HE damage rose from 22.8 to 39.1 per round (pro 21.6). The old rule moved 26-35% of the still players in reach out of the blast whether or not they had perceived the grenade. That matched the pro damage, but for the wrong reason. Now a still player escapes only if he sees the grenade in time (5-8%, pros 16%). Bots in reach are also moving less than half as often as pros (25-31% against 56%). The fix belongs to movement (bots stand still 65% of the time against 20%), not to a dodge chance.

### Before / after on the targets of the previous pass

"Before" = main `5b5a62e`, "after" = the code of that pass (before the behaviour pass). Values are 100 rounds (seeds 1-100) / 1,200 rounds (seeds 20001-21200).

| Measure | Before | After | Pro | Target |
|---|---|---|---|---|
| T win | 51.0 / 56.1 ± 1.4% | 54.0 / 56.3 ± 1.4% | 50.8% | 45-55% |
| Plant rate | 82.0 / 78.2% | 78.0 / 78.6% | 56.9% | 47-67% |
| `ct_killed` / `t_killed` | 13 / 11 · 15.5 / 13.6% | 13 / 13 · 18.3 / 12.8% | 31.0 / 32.4% | |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 38 / 32 / 6 · 40.7 / 22.3 / 8.0% | 41 / 24 / 9 · 38.0 / 22.6 / 8.3% | 19.8 / 11.3 / 5.5% | |
| Deaths per round before the plant, T / CT | 2.21 / 2.07 · 2.15 / 2.10 | 2.38 / 2.22 · 2.22 / 2.26 | 3.02 / 2.42 | T ≥ 2.6 |
| Deaths per round after the plant, T / CT | 1.10 / 0.90 · 0.94 / 0.85 | 0.90 / 0.75 · 0.94 / 0.86 | 0.55 / 0.70 | |
| CT reach Long doors / Catwalk / Middle (share of rounds) | 13 / 14 / 12 · 18 / 14 / 13% | 64 / 38 / 34 · 55 / 45 / 38% | 60 / 58 / 60% | ≥ 35% |
| CT first arrival p50, Long doors / Catwalk | 20.8 / 36.6 · 26.0 / 51.5 s | 13.0 / 22.6 · 13.5 / 24.1 s | 15.6 / 16.3 s | |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 156 / 234 / 344 / 500 / 828 · 156 / 238 / 336 / 500 / 785 | 125 / 203 / 313 / 484 / 719 · 133 / 203 / 313 / 492 / 750 | 141 / 234 / 297 / 406 / 641 | p50 ≤ 325 |
| Reaction p50 given aimed / flick (ms) | 313 / 406 · 309 / 398 | 281 / 359 · 279 / 367 | 281 / 359 | |
| Already aimed at appearance | 0.497 · 0.524 | 0.515 · 0.533 | 0.653 | ≥ 0.58 |
| Rifle pulls tap / burst / spray, mean shots | 31 / 44 / 25%, 3.28 · 31 / 43 / 26%, 3.34 | 24 / 41 / 35%, 3.90 · 24 / 42 / 35%, 3.89 | 34 / 30 / 37%, 4.32 | |
| Rifle sprays at 0-500 u | 30% · 34% | 45% · 41% | 65% | |
| Labelled peek / push (100 rounds) | 1.6 / 2.8% | 1.8 / 3.1% | 4.7 / 4.6% | |
| Player who dealt the first damage wins | 0.77 · 0.73 | 0.75 · 0.74 | 0.84 | |
| Rule-brain cost (runner, incl. recorder) | 0.064 ms/tick | 0.114 ms/tick | | < 0.3 |

Reading the table:

- **Met:** CT reach of Long doors and Catwalk (13-14% → 38-64%, first arrivals now close to the pro medians), reaction p50 (344 → 313 ms; the conditional medians now equal the pro ones for aimed shots and are 8 ms off for flicks), rule-brain cost.
- **Moved toward pro, not met:** already aimed (0.50 → 0.52-0.53), rifle sprays (mean pull 3.3 → 3.9 shots; taps fell below the pro share because most extra spray bullets come from pulls that used to end as taps or bursts), peeks and pushes.
- **Not met:** the plant rate (78-79% against 57%) and the T deaths before the plant (2.2-2.4 against 3.0). The T win rate is 54% on the committed seeds and 56.3 ± 1.4% on 1,200 rounds, the same as before this pass (56.1 ± 1.4%): the 45-55% band holds on the committed 100 rounds but not on the large sample, before or after.
- **Why the plant rate did not move** (measured with `tools/sim_timeline.mjs` and the pro data): pro full-buy rounds end with the whole T side dead before a plant in 33% of the rounds, the sim in 13-14%. In those pro rounds the Ts lose 0.8 players in the first 20 s and 1.0 in 20-45 s; in the sim the first 20 s are quiet (T deaths 0.16 per round against 0.49; first kill p50 29 s against 25 s). Of the pre-plant deaths in pro play 19% (T) and 16% (CT) are traded within 3 s; the sim trades far fewer (about 9% and 4%, estimated from positions). The CTs die before the plant about as often as pros (2.26 against 2.42 per round) but kill fewer Ts (K/D 0.98 against 1.25).
- **Tried and reverted** (each on 300-2,400 rounds, none moved the T win rate or plant rate beyond noise): one AWP per side as in the measured full-buy primaries (CT AWP on long or on B), aim punch and CS2 tagging on hits, a later execute cap (more time-outs), no T save rule, stronger trades, flatter CT spot sampling (off-angles), hiding the T default less, a riskier defuse, CT regroup and two-stage rotations (kept as behaviour, no measurable effect), flash-peeks for both sides (T flashes became 4× more effective than pro ones), plant only on a cleared site.

Grenades, 1,200 rounds (per round, by the thrower's side; pro = full-buy rounds of `utility.json`):

| Measure | T sim | T pro | CT sim | CT pro |
|---|---|---|---|---|
| Smokes / flashes / HE / molotovs thrown | 2.3 / 3.0 / 0.75 / 2.9 | 3.5 / 5.3 / 0.87 / 2.7 | 2.7 / 1.9 / 2.8 / 3.6 | 3.6 / 3.3 / 3.0 / 3.2 |
| Enemies blinded per flash | 0.41 | 0.87 | 0.36 | 0.74 |
| Teammates blinded per flash | 0.41 | 0.67 | 0.35 | 0.85 |
| Enemy blind duration p50 (s) | 0.92 (both sides) | 2.65 | | 3.03 |
| HE damage to enemies | 4.0 | 5.4 | 20.9 | 21.6 |
| Fire damage to enemies | 6.1 | 8.0 | 5.9 | 6.8 |

- Grenade counts and HE / fire damage are close to pro. Smokes and flashes are thrown less (no flash-peeks, fewer mid-round smokes).
- **Correction:** the pro blinded-per-flash numbers first used here (0.18 / 0.16) were about 5× too low. `player_blind` is logged in only 6 of the 40 matches, but the blinds were divided by the flashes of all 40 (fixed in `build_utility.py`; the pro values above are now the 6-match full-buy rates). Bot flashes reach about half as many enemies as pro flashes, not twice as many. They are mostly short back-flashes (p50 0.9 s against 2.65 s); a flash shorter than 1.2 s does not blind (see Grenades). The flash-avoidance chances in the Grenades table were calibrated toward the wrong number; they are now replaced by the measured reaction mechanism (see "Before / after: behaviour pass" below for the new rates). The flash-peek experiment was reverted for the same wrong reason and still needs redoing against the corrected rates.
- Turning the planned utility off for one side on 1,200 rounds (measured before the last two fixes: retake flashes, flash calls): T utility off → T win 55.3 ± 1.4%, CT utility off → 59.4 ± 1.4%, against 57.2 ± 1.4% with all utility on the same seeds (that run had the throw sound off, which made no difference).

Positions and timings:

- **Heatmaps:** Pearson correlation with the pro maps over 4,096 cells, before → after (1,200 rounds each; the 100-round files differ by up to ±0.05):

  | Map | Before | After |
  |---|---|---|
  | T_pos 0-20 / 20-45 / 45-75 / 75+ / post | 0.77 / 0.64 / 0.53 / 0.49 / 0.85 | 0.77 / 0.65 / 0.54 / 0.51 / 0.85 |
  | CT_pos 0-20 / 20-45 / 45-75 / 75+ / post | 0.88 / 0.82 / 0.75 / 0.66 / 0.38 | 0.91 / 0.80 / 0.70 / 0.65 / 0.40 |
  | Deaths T / CT | 0.62 / 0.68 | 0.68 / 0.70 |
  | Kills T / CT | 0.57 / 0.69 | 0.61 / 0.69 |

  Better or equal on 11 of 14 maps; CT positions at 20-45 / 45-75 / 75+ s are 0.025 / 0.043 / 0.009 lower (CTs now go forward, rotate in two stages and regroup).

- **First arrival** (median s, with the share of rounds in which the side got there; 100 rounds, after):

  | Side | Place | Pro | Sim |
  |---|---|---|---|
  | T | TopofMid | 1.4 | 1.5 |
  | T | OutsideLong | 2.8 | 3.4 |
  | T | UpperTunnel | 7.0 | 7.6 |
  | T | LongDoors | 7.3 | 7.9 |
  | T | LowerTunnel | 17.4 | 16.3 |
  | T | Middle | 23.4 | 28.3 |
  | T | Catwalk | 29.1 | 27.5 |
  | T | LongA | 45.7 | 47.6 |
  | T | BombsiteB | 50.0 (39%) | 51.9 (51%) |
  | T | BombsiteA | 67.4 (38%) | 64.9 (45%) |
  | CT | UnderA | 1.1 | 1.3 |
  | CT | MidDoors | 2.5 | 2.6 |
  | CT | LongA | 4.1 | 4.8 |
  | CT | BDoors | 6.5 | 5.5 |
  | CT | LongDoors | 15.6 (60%) | 13.0 (64%) |
  | CT | Catwalk | 16.3 (58%) | 22.6 (38%) |
  | CT | Middle | 31.1 (60%) | 25.1 (34%) |
  | CT | UpperTunnel | 36.4 (34%) | 23.8 (24%) |
  | CT | ARamp | 27.5 (56%) | 21.6 (69%) |
  | CT | BombsiteA | 33.4 (53%) | 23.0 (62%) |

Fights and body (100 rounds, after): rifle P(hit) and counter-strafe are as before (rifle shots below 34% of max speed 88%, pro 86%); rifle headshot kills 58% (pro 54%); kill distance p50 643 u; a still player beats a moving one in 0.69 of the duels (pro 0.73). Time to aim p50 when not already aimed is 172 ms (pro 281 ms): flicks are faster than pro flicks once started.

Other scenarios, 40 rounds each with the rule brain on both sides (seeds 1-40, `--no-labels`, the team-decisions branch merged with the movement pass; in brackets main's table, from an older code). Re-run with the economy merged (dropped guns and the measured pickups in every scenario), every scenario gives the same win rate and round-end counts:

| Scenario | Result |
|---|---|
| `long_a_duel` | T 45% (47.5%); CT (holder) 55% |
| `mid_control` | T 62.5% (67.5%); no plant (25%), 1 time-out |
| `pistol_round` | T 75% (75%) against 49% in the pro 'other' rounds; plants 65% (92.5%), time-outs 12.5%; the scenario has no flashes, HE or molotovs |
| `b_retake_2v3` | T 100% (100%): the CTs now go for the retake as pros do at 2v3 with time (the measured save chance is about 8%; before they saved in most rounds); 82.5% end with both CTs dead, 17.5% with the explosion |
| `ten_hp_corner` | T 87.5% (97.5%); 5 defuses in 40 rounds |

![10 HP in a corner](img/sim_ten_hp.png)

**"10 HP in a corner: hold, peek or fall back?"** (`ten_hp_corner`). The choice is now the measured one (`tools/decisions_report.mjs`, merged code):

- At the start (bomb planted at A, 15 s left, two Ts heard around the corner, one teammate at CT spawn) the 10 HP CT's thoughts are, with the plan-aware model (150 u hold), peek 0.45, rotate 0.27, hold 0.17, fall back 0.09, push 0.04 (seed 2, `tools/decisions_report.mjs`; seed 4 in the image: peek 0.42, rotate 0.28, hold 0.19, fall back 0.07); before this pass hold 0.63, peek 0.35, fall back 0.02, push 0.01. Rotate is his move with the retake plan (a walk of more than 150 u), which the former target called hold. He keeps the plan's hold he had when he entered contact with the measured commitment (picked hold in the image). His team's measured save chance at this point is 0.14-0.18 (2 CTs against 2 Ts, depending on where the teammate stands); at the start of the scenario 0.186 with the post-plant pass's need (nav path / 161 u/s + defuse time, 9.0 s) and the refitted `retake.json`, 0.183 before it (straight distance × 1.25 / 225 u/s, 7.5 s).
- Ask-the-bot sliders (one tick, seed 2): 100 HP gives peek 0.42 / rotate 0.28 / hold 0.16 / fall back 0.07; 50 HP 0.45 / 0.27 / 0.16 / 0.08; 10 HP with 5 s left 0.41 / 0.33 / 0.12 / 0.09; 10 HP with 35 s left 0.45 / 0.17 / 0.29 / 0.06 (before: 100 HP hold 0.50 / peek 0.47; 35 s left 0.76 / 0.22). More time still makes holding more likely and less time moving with the plan; HP moves the bars by a few points (pros in the same combinations differ by 2-3 points between HP <= 20 and > 70, "Combinations"); with 5 s left the team's measured save chance rises (0.14 → 0.41 in the Sandbox test), not the individual fall back.
- As soon as he sees a T (T1, 0.125 s in) a peek is no longer possible: the model gives hold 0.78, rotate 0.11, push 0.10 for the first 0.1 s (the image at 0.2 s, where one draw picked rotate) and hold 0.92-0.93, rotate 0.05, push 0.02-0.03 from 0.22 s on (the image at 0.55 s; before: hold 0.98, push 0.02): he fights from where he stands. In the image's seed (on main `36a77f8`) he hits T0 twice in the chest (25 damage each, 2.4 and 2.5 s in), T1 kills him at 2.6 s and then the last CT at CT spawn (14.0 s in): the Ts win.
- Before (the hand-set scores, main `1723130` with the movement pass) his thoughts at 10 HP were fall back 1.00 at every clock setting (hold 0.97 at 100 HP). Over 30 seeds his picks in the first 3 s were fall back 81%, hold 16% before and hold 94%, defuse 3%, push 2%, fall back 1% now; the rounds ended with an explosion 25 → 12 times, the elimination of both CTs 2 → 14 times and a defuse 3 → 4 times. He dies in 26 of 30 rounds in both cases. With the plan-aware decisions (main `214a174` before, this pass after): picks in the first 3 s hold 92 → 90%, defuse 4 → 4%, push 4 → 3%, rotate 0 → 3%; over 30 seeds the CTs are eliminated 12 → 16 times, the bomb explodes 11 → 10 times and is defused 7 → 4 times.

The image also shows the CT team's enemy belief from memory, centred on where the Ts were heard. The `survive` in the header is the measured 5 s death hazard (CT plan layer pass, `display.survive`): 0.62 before he sees a T and 0.20 / 0.19 once a T is in sight at 10 HP.

**Learned brain (smoke model)**, 4 rounds with both teams learned (`sim_learned.json`):

- The bots walk real corridors, stay on the mesh (0 stuck episodes) and hold; they throw no grenades (the learned brain has no grenade output).
- Their labelled intents (hold 67%, rotate 25%, fall_back 4%) are close to the pro distribution.
- They do not execute: 4 of 4 rounds end with `time_ran_out` and there are no plants. This is expected from the smoke-test model (docs/BRAIN.md).
- Learned T against rule CT (`sim_learnedT_vs_rulesCT.json`): 4 of 4 rounds end with `time_ran_out`.
- Retrain and re-run `node tools/simulate.mjs --brainT learned --brainCT learned --rounds 4 --seed 1` after the full training.

**Performance** (Node 22, this machine):

| Brains | Cost |
|---|---|
| Rules, 10 bots | 0.23 ms per tick with the traced bullets and the aim controller against 0.21 for main `c1c6eec`, measured side by side (10 rounds, seeds 500-509, `--no-labels`, the runner with its recorder, on a machine shared with other jobs, load about 4); `tests/sim_engine.mjs` measures 0.18 ms/tick at that load (target < 0.5 ms); the measured intent model costs about 54 µs per decision (about 0.07 ms per tick for 10 bots at 8 Hz) |
| Learned, both teams | 3.2-3.5 ms per tick; `decide()` 12-13 ms per call |
| Learned T, rule CT | 1.7-1.9 ms per tick |

Loading the context (assets, LOS BVH, nav, spots, `utility.json`) takes about 300 ms.

## Tests (`node tests/sim_engine.mjs [--quick]`)

There are 26 tests, all passing (about 2 min; `--quick` about 1 min):

1. Movement: acceleration and stop times against the closed-form Source formulas, mode speeds, counter-strafe.
2. Nav containment: 10k random steps stay on the mesh and never cross geometry at knee height.
3. Nav paths: A* + funnel paths (200 random paths all found; T → CT spawn path ≤ 1.6 × the straight line).
4. Spawns, plant spots and all scenario positions are on the mesh.
5. LOS integration: walls, Long A open, FOV, smoke blocking.
6. Damage cases (and the neck multiplier; the hit-chance table is gone).
7. Molotov: the burn hits of the first second are 1, 2, 3, 4, 5 HP with the thrower as attacker and weapon 46 / 48, armor untouched; the fire ends 7.0 s (T) / 5.5 s (CT) after it starts; nobody 400 u away is hurt.
8. Extinguishing: a smoke popping 60 u or 110 u from the origin ends the fire 0.28 s later (`extinguished`), one at 180 u does not; a molotov landing in a smoke goes out at once.
9. Flash: 500 u in front at eye height gives 5.355 × band × (1 − 500/3000) s for yaw offsets 0 / 65 / 80 / 180° (bands 1 / 0.7 / 0.4 / 0.2); the thrower behind it is blinded too; a blinded player has no seen pairs; a flash behind a wall (Long A) does nothing; the state carries the pop in the render shape.
10. HE: the hurt equals the formula with and without armor at 0-300 u (60/40 split, armor running out), weapon 44, attacker = thrower; no damage behind a wall; scenario grenades are clamped to the competitive limits.
11. Plant 200 ticks, explosion at +40 s, defuse 5 s / 10 s, and a defuse restart after moving.
12. C4 blast: armor halves the health damage whatever its amount (10 and 100 armor alike: no cap) and is never reduced; an armored CT at 975 u survives with 39 HP and keeps his 10 armor; the hurt is `generic`, weapon 49, no attacker.
13. Same-tick shots: 40 scripted same-tick AWP exchanges with alternating pids: the shot with the earlier sub-tick moment fires first every time; when it kills (38) the later shooter never fires; the winners split 18 T / 20 CT.
14. Learned-brain defuse: with the model's pick fixed to 'defuse', a lone CT with a kit defuses from 45, 56 and 61 u (5.02 s) and walking in from 200 and 300 u (6.50 / 7.36 s).
15. Determinism: the same seed gives the same event log and positions; another seed differs; a seed gives the same round in a fresh context and after other seeds; the compared round contains smokes, flashes, HE and molotovs.
16. No wallhack, grenades included, for both brains (see Perception), and its self-test (six injected wallhacks, all reported).
17. Callouts and measured decisions: over full rounds every enemy a player sees is in his own view at once (`via: 'self'`), every entry of the team's called layer is at least the measured 0.8125 s old, and every measured pick has a probability > 0 in a distribution that sums to 1; both decision modes occur (`measured` in contact, `plan` otherwise).
18. Grenade reactions, parameters: `DEFAULT_REACTIONS` equals `behaviour.json` (flash, thrower and dodge fits); the lognormal draws have the fitted median within 10%; the sim's arc and the recorder's (pro) reconstruction are the same and end at the detonation point.
19. No turn for a flash the player cannot perceive: an enemy flash thrown from behind him to points behind him or out of his view never enters his frustum, and a flash he sees in flight whose pop point is hidden behind a wall cannot blind him; in both cases his yaw stays within 1°.
20. Seen in flight: with a 0.2 s delay he watches the flash until the lead time, is 120° off at the pop (blind 0.89 s) and back within 20° of his angle 0.28 s after the pop; with a delay longer than the flight he does not turn and is flashed for more than 4 s.
21. The thrower: he turns from his own flash at the lead time even with a 5 s reaction delay (no perception delay); with a tolerance above the blind he keeps watching; with no LOS to the pop he never turns, even with a negative tolerance; when the brain's look target swings into the known flash 0.3 s before the pop he holds his view away and is not flashed.
22. Molotov step: a CT facing an incoming molotov that lands 120 u from him steps more than 60 u away before it lands; facing away (cannot see it) he does not move.
23. Stability: rule-brain CTs holding their spot (holders over 6 seeds, 10 s each with nothing in sight) make at most 3 yaw reversals (pros: 0.25 yaw reversals per calm second). With the measured gait they tap their keys as pros do, so their steps are bounded by the pro numbers instead: each holder within 2 × the pro hold radius (35 u) of the spot, and back-and-forth steps at most 1.5 × the pro rate (1.45 taps per s, 60% of lateral taps reversing) for the median holder with at most a quarter of the holders above it (the shuffle and the path steering back to the spot can alternate at the edge of the held area; main before the measured CT stations had 3 of 18 holders of seeds 1-12 above, this branch 6 of 34); without `movement.json`, no back-and-forth steps and less than 40 u of drift.
24. Every scenario loads, runs 15 s and returns renderer-ready state (with `molotovs` and `flashes`), belief maps that sum to 1, and intent probabilities that sum to 1.
25. Performance.

**Movement** (`node tests/sim_movement.mjs`, 11 tests): `movement.json` loads with plausible parameters (walk model better than the constant on val/test; the hold, stop and post-kill blocks the bots draw from are the train fits); d_eff comes from the team memory only (teleporting an enemy the team does not know about changes nothing; a heard enemy sets it); a teammate's sighting, own contact and time pressure lower the stealth drive; the team contact age is exact when nobody evaluates the walk choice between a sighting and the read; shaped paths keep their end points, are never shorter than the funnel path and every leg into or out of a pushed corner is walkable along the chain; peek plans are deterministic and varied; full rounds with the gait are deterministic; holders (CTs, seeds 1-10, first 25 s) tap their keys within 0.2 of the pros' press share at 0.8-2.5 presses per s, stay in the held area, attempt to duck at 0.7-1.3 × the measured rate and are ducked 0.25-1.5 × the pros' share (about half: Known gaps); after a kill the re-position follows the measured distance and direction; the physics matches the pros' acceleration from standstill; the path-window rule.

**CT plan layer and throws** (`node tests/sim_ctplans.mjs`, 14 tests): every fitted hazard beats the constant on val and test, the rotation hazard beats the old score rule and the win logistic the old heuristic, the set-up library predicts held-out set-ups better than the old table and the class-conditioned library better than the pooled one (zone mix and planned throws); the sim's path-distance fields equal the measurement's (24 areas, < 1 u); every CT copies a pro of one library round of the team's buy class (the AWPer the pro AWPer), the same seed gives the same copy; on the way to his station a bot's goal is a point of the copied pro's path, taken in order, then the station, which he reaches unless he was in contact (then the measured decisions move him; seeds 3 and 4); a scenario's fixed zones are honoured; an enemy the team does not know about changes no rotation, reactive-throw or win input (teleported next to a CT); Ts located on the other site raise a CT's rotation hazard and Ts on his own site lower it; a CT holding an area for 2 s off his copied station is in the rotation population (as pros are) and a moving CT is not; the planned CT throws are the copied round's, by the bot who copies the thrower; each retaking CT copies the staging of the nearest pro retaker of the site, and one whose pro went straight in pushes the bomb before the go; the win estimates of both teams sum to 1 and rise with the alive count; area lookups are exact (points next to area corners, each after a neighbour 4 u away) and a seed gives the same rotation features in a fresh context and after other rounds in the same one; a CT saver's copy stays keyed on his position at the plant when he has moved since; the first round of a match half is a pistol round (the round index), a single scenario is classed by its equipment, and the win model requires the measured kit share.

**Measured decisions** (`node tests/decide_parity.mjs`; `node tests/sim_plan_decisions.mjs`, 4 tests): Python / JS parity of the 95 features and the probabilities on 146 real val decisions (66 in contact, 32 of them with the team executing, on the site or rotating; max |diff| 5e-8 and 5e-7) and of the knowledge view; `decisions.json` carries the plan inputs, the measured gate and the measured commitment; `keepProb` over 0.25 s is the fitted ρ, two 0.125 s steps equal one 0.25 s step and an event acts once; over 4 rounds every living player's plan facts follow the plan layers (T: the release, the first entry, the target site, his path distance and whether he stands on it; CT: the rotation event's start, age and distance), there are none after the plant, and moving every enemy elsewhere changes none of them (his own team's plan only); the facts reach the model's features and their defaults stand when there is no plan.
`python -m pytest tests/test_decisions.py` (9 tests): the 95 features (the last ten the plan facts, their defaults and scaling), knowledge only, the measured gate's triggers, Python dataset rows equal to the world features, `decisions.json` carrying the chosen gate (better than the former one on val) and the measured commitment, and the plan facts on the rounds of a val match (release before the entry before the plant, a T on the target site at the commit, nothing after the plant; CT rotations within 25 s and outside 1,000 u of the site).

**Aim and ballistics** (`node tests/sim_aim.mjs`, 12 tests):

1. Hitboxes: standing / crouched heights (the top of the head within 74 / 55.5, feet at 0), every capsule keeps its cited CS2 surface area, the head capsule centre (fitted 66) within 2 u of the reference point `HEAD_Z`, yaw rotates the body about z.
2. Rays: at head height the head is hit, from the front at chest height the chest or an arm (rifle pose), from behind the chest / stomach / leg; beside or above the body nothing; a crouched target's head is 18 lower; the nearer of two players is hit; the shooter never hits himself.
3. Spread: the inaccuracy of AK-47, M4A4, USP-S and AWP standing / crouching / running equals the weapons.vdata values, and the mean radius of 20,000 draws is inaccuracy / 2 (± 2%); no movement inaccuracy below 34% of the max speed; scoped AWP < 0.2 × unscoped.
4. Recoil: over an AK spray the kick grows (no punch on the first bullet, > 3° after 10), the fire penalty accumulates bullet by bullet, and 1 s later punch, penalty and recoil index have recovered.
5. Walls: T spawn → CT spawn is blocked by the map, the same shot without the map hits; Long A is open.
6. Pro shots: the example shots of `aim.json` (rifle headshots, chest and leg hits, three clear misses; players where the replay's lag compensation put them) are reproduced by `traceShot` with the recorded view and the rebuilt weapon state (P(hit) ≥ 0.8 with the recorded hitgroup most likely, or ≤ 0.2 for misses); the annotated-visible calibration is within 15%.
7. Trigger and pull: the hazard at the knots equals exp(b + terms) of `aim.json` and falls with the error; the readiness median, the release-delay median and the no-stop share follow `aim.json`; the continuation is a probability that is higher close than far; `combat.js` has no `samplePull`.
8. Tracking noise: at each distance band the controller's stationary sd is the measured within-run sd, its error speed has a lag-1 autocorrelation above 0.6 (white increments give below 0) and it reverses no more often than the pros in their tracking runs.
9. Aim controller: the median flick gain at 20° is the measured endpoint samples' near that amplitude, the controller's error at the end of a 15° flick (its noise included) has the val + test pros' median and lower quartile, and the median flick duration follows `aim.json`; the crosshair path starts at the offset and ends at the planned endpoint, the flick ends at (0.871 − 0.09) × D; the pre-aimed adjustment has the measured gain.
10. Recoil compensation: the controller's vertical gain is the instrumented slope on the medians per bullet, both instrumented slopes are above the least-squares one, and val + test agree with train.
11. Body: an enemy appearing in the crosshair is noticed at the readiness draw (median = the measured readiness of the aimed case), and until then the free crosshair keeps the view target it had.
12. Simulator: `combat.js` has no hit-chance or hitgroup draw; the same seed gives the same shots, hits and hurts; every bullet hurt carries a hitbox hitgroup.

`python -m pytest tests/test_aim_engaged.py`: the analytic statistics of the noise process against simulation, its exact discretization, the reversal count, the sub-tick minimum, the knots and the key-wish direction.

**Economy and matches** (`node tests/sim_economy.mjs [--quick]`, 10 tests, 9 with `--quick`):

1. Round rewards by reason (3,250 / 3,500), + $600 for Ts after a defuse, nothing for Ts alive at the time-out, + $50 per dead T for CTs.
2. The loss bonus ladder 1,900 / 2,400 / 2,900 / 3,400 / 3,400 after a half start, one step down per win (3,400, W, W → 2,400), the pistol-round loser after a won pistol round gets 1,400.
3. Kill awards per weapon (AK-47 300, AWP 100, MP9 600, Nova 900, knife 1,500, HE 300, ...), − $300 for a team kill, plant and defuse $300, money never above $16,000.
4. Match flow: halftime money reset to $800 and side swap at round 13 with a pistol round, overtime at 12-12 with $12,500, no swap at the start of an overtime and a swap in its middle, the end rules (13 in regulation, 16 / 19 in overtimes, 15-15 goes on).
5. Buy model, 2,000 player buys in random situations: never spends money the player does not have (money before − spent = money after ≥ 0), grenade limits, armor ≤ 100, no T kit, each side's buy menu, pistol rounds spend ≤ $800 and buy no primary; drops and AWPs happen.
6. No wallhack in the buy: the enemy's real money and hidden weapons do not change the team's features, probabilities or purchases; the public facts (loss streak, last round) do.
7. One save mechanism: in `b_retake_2v3` (6 seeds) the CT team draws its save from `retake.json` at its first decision point, no player carries a per-player save flag and the in-round economy has no save decisions; a team save sends every living CT (except a defuser on the bomb) to a save spot; a match round's record lists the teams' save decisions.
8. Pickups: a pistol-only T takes a dropped M4A1-S far more often than an AK holder (29 / 40 against 8 / 40), the picked gun keeps its clip and reserve, recorded pros never pick up.
9. Determinism: the same match seed gives the same rounds, money and buys, another seed differs; money after the round = money at freeze end + rewards, capped.
10. A whole match finishes (first to 13 or an overtime winner) in reasonable time (seed 31: 29 rounds in 43 s on the merged code), with the measured decision model, gait and team saves loaded; money stays in 0-16,000, pistol rounds at rounds 1 and 13, sides swapped at 13.

**Browser check** (`NODE_PATH=/opt/node22/lib/node_modules node tests/sim_browser.mjs`): the core runs in headless Chromium from a static server. It loads the assets over HTTP (270 ms), runs 40 s of a rule-brain round (0.14 ms per tick), draws the state with `render.js`, switches T to the learned brain mid-round (1.9 ms per tick) and checks the belief map and intents. It fails on any console or page error.

## Known gaps

- **Outcomes** (300 rounds, seeds 1-300, the merged code with the movement pass and the measured decisions): plants (51%), elimination wins (35 / 22%), explosions and defuses (17 / 8%), kills per round (6.87) and T deaths (2.83 before, 0.56 after the plant) moved toward pro (57%, 31 / 32%, 20 / 11%, 6.69, 3.02 / 0.55) but are not there: the plant rate is 6 points short (2 standard errors of the 300-round rate; 43% in the committed 100-round run, scorecard "far"), Ts are wiped out too rarely (22 against 32%) and defuses are too rare. CTs die too often before the plant (2.98 against 2.42 per round) and too rarely after it (0.51 against 0.70). Time-outs are 17.7% against 5.5% (42% of them follow a measured T save that no CT rule hunts; in 21 of the 53 the carrier stays in contact near the site, where the measured plant probability is the pros' 0.4% per decision). Trades are below the pro rate, CT trades at 6.0% against 20.4% (T 12.3 against 24.2%): 58% of CT deaths have no teammate within 1,000 u, a spacing set by the hand-set CT setups. T win 52.3 ± 2.9% (pro 50.8%). With the economy merged (single rounds gain only the dropped guns and the measured pickups) the same seeds give T 52.7%, plants 50.7%, time-outs 19.0%, all within one standard error ("Economy", "Single rounds"). With the T plans copied from pro rounds on top of the economy (Results, "T plans pass"): T win 49.3 ± 2.9%, plants 46%, time-outs 28.7% (a known regression: the in-contact decision model has no plan input, see Known gaps, "T plans"), T trades 18.3%, kills per round 6.42. With the trigger pass merged on top (the final code of this branch, seeds 1-300; "Trigger pass: before / after"): T win 46.3%, plants 45.7%, eliminations 28.3 / 21.0%, explosions and defuses 18.0 / 7.0%, time-outs 25.7%, kills per round 6.65, T deaths before / after the plant 2.73 / 0.52, CT 2.93 / 0.47, trades T 18.9%, CT 9.5%; the committed `sim_rules.json` (seeds 1-100) gives T 43%, plants 44%, time-outs 28%. With the CT plan layer merged on top (this branch, seeds 1-300; "CT plan layer and throw choices, measured"): T win 55.0%, plants 47.0%, eliminations 35.7 / 17.3%, explosions and defuses 19.3 / 5.3%, time-outs 22.3%, kills per round 6.83, T deaths before / after the plant 2.60 / 0.60, CT 3.08 / 0.55, trades T 19.4%, CT 10.4% (the CTs die more before the plant: "CT plan layer (measured), what is left"); the committed `sim_rules.json` (seeds 1-100) gives T 55%, plants 43%, time-outs 24%. With the plan-aware decisions on top of the CT plan layer (main `214a174` merged, seeds 1-300, "Plan-aware decisions pass"): T win 58.0 ± 1.7% (55.0% before; the executes now arrive, so the T side wins more than pros), plants 47.0%, eliminations 44.3 / 24.0%, explosions and defuses 13.7 / 5.0%, time-outs 13.0% (22.3%), kills per round 6.94, round duration 95.7 s (pro 95.3), T deaths before / after the plant 2.65 / 0.61, CT 3.03 / 0.65, trades T 23.0%, CT 10.3%.
- **Pistol round:** T-sided: 75% in the `pistol_round` scenario on main `86fda8d` (its loadout has no flashes, HE or molotovs; not re-run with the T plans) and 71% in simulated matches with the measured pistol-round buys (56% with the T plans, which copy pro pistol rounds; 52.5% with the trigger pass on top), against 48-49% for pros.
- **Economy:** see "Economy", Validation and "Proxies and gaps of the economy": T survivors of lost rounds (0.62 against 0.10, all in rounds that end on time: 14.5% of match rounds; 1.01 and 22.9% with the T plans, see "After merging with the T plans"; 0.85 and 20.2% with the trigger pass, "Trigger pass: before / after"), CT survivors (0.47 against 0.60), eco wins against full buys (21% against 12.5%), drops and pickups below pro, closer matches than pros.
- **Grenades:**
  - A grenade flies on a ballistic arc to its landing point, but the landing point is still chosen, not thrown: the measured lineup point (with the measured scatter) or a point in line of sight. Bounces and wall throws are not simulated, so an arc can pass through geometry. Lineups need the thrower near the measured release point.
  - Proxies without a file or data source: the 0.5 s throw preparation, the direct-throw scatter, the fire spread speed, the linear flash fade with the 0.7 blind threshold and the 1.2 s minimum, the chest-only × 0.15 partial flash, the throw sound radius (1100 u), the 125 u extinguish radius taken from the measured 50% point.
  - Flashes reach about half as many enemies as pro flashes (0.35-0.42 against 0.74-0.87 per flash, see Results); their blind durations now match. Smokes and flashes are thrown less than by pros (no flash-peeks, few mid-round smokes). Decoys are not simulated. Fire does not block vision.
  - The learned brain throws no grenades.
- **Grenade reactions:**
  - Pro enemies who never had the reconstructed projectile in view still turned away 76% of the time (n 267, placebo 7%). This holds at every distance from the thrower (71-89% between 0 and 2,500 u), so the throw sound alone does not explain it. The likely cause is that real flashes bounce off walls into view where the no-bounce arc stays hidden. The bots have no such channel, so enemies turn only when they see the arc. The "never" bin of the curve is not like for like either: a player who turns away before the projectile comes into view never sees it.
  - The call channel pools all teammates. Pro teammates who watched the throw turn away 39% of the time and those who did not see it 85%; the bots turn 66% and 82%.
  - The reaction-delay distribution is wide (σ 1.49). The fit is too flat for flashes seen 1.25 s or more (0.47 fitted against 0.59 observed, n 59). The thrower fit predicts 73.5%, the bots turn 83% (n 396): the bots' view after the throw differs from the pros' view at the release, where the pro predicted blind was measured.
  - The molotov / HE step is a straight line away from the landing point, without a path search, and there is no crouch or jump.
- **Movement and view:** since the movement pass the bots stand still 37% of the time (pro 20%, 66% before; 32% with the measured decisions merged, which give measured holds a spot for the gait's shuffle) and their calm view is still as often as the pros' (53% against 52%; 51% after the decisions merge). They make 6.6 against 10.9 big turns per minute; the biggest missing cause is turns to heard enemies (about 1.9 against 4.7 per minute). Bots in reach of an HE are moving 34% of the time against 56%, and CT HE damage was 39 against 22 per round (27.4 since the CT plan layer pass, thrown by the copied plans and the measured reactive hazard; see below).
- **Movement (gait, measured; see "Movement: how pros drive the physics"):**
  - **Time composition.** Per held area the key taps follow the pros, but the rule brain holds an area 56% of the time against the pros' 31%, so the overall still share and the step-reversal metrics carry the brain's time split. The fix is in the decisions: hold durations at setups and route stops measured from pros; the CT stations and their leave times are measured (`ctplan.js`, the CT plan layer pass); the T route stops are the T plan layer's.
  - **Shuffle at the edge of the held area.** The shuffle's taps and the path steering back to the spot can alternate when the brain's spot is at the edge of where the player can stand (a corridor, a wall): 3 of 18 calm CT holders of seeds 1-12 on main before the CT plan layer and 6 of 34 with the copied pro stations made more back-and-forth steps than 1.5 × the pro rate; on the merged code 1 of the 12 holders of seeds 1-6 in test 20 does (the test bounds the population: the median holder within the limit, at most a quarter above it). Sketch: hold the area around where the player stands when he arrives (the measured 4 s centre), not around the brain's point.
  - **Outcomes** after the pass: T 56.0 ± 2.9% (49.7 before, pro 50.8), plants 75% (69%, pro 57%), bomb explosions 43% (35%, pro 20%), defuses 19% (20%, pro 11%), deaths traded within 5 s 11.1% (12.5%, pro 20-24%). The ablations show the post-plant holders (tapping, ducked) and the post-kill moves as the drivers; each matches the pro movement statistics, so the remaining balance belongs to the retake logic, the duel model and the trade decisions. With the measured decisions, callouts and saves merged on top: T 52.3%, plants 51%, explosions 17%, defuses 8%, time-outs 18% (see "Before / after: measured decisions, callouts and saves").
  - **Ducking at holds is about half the pros'.** Bots are ducked 9.4% of their holding time against 19.6% (300 rounds; scorecard row "Holding an area: ducked share"; crouched share of calm still time 0.15 against 0.25). The mechanism draws its attempts at the measured rate (0.165 per standing second against the train fit 0.178, `tests/sim_movement.mjs`), but (a) a third of the attempts are vetoed because the crouched eye would lose the point the bot watches, while the pro rate counts every hold, including holds where ducking hides the angle, so the rate where ducking keeps the view must be higher than the pooled one; and (b) the drawn durations (mean 1.33 s) are pro duck episodes already cut by the end of the pro hold, and they are cut again by the end of the bot's hold (realized mean about 0.8 s). Sketch of the measured replacement: the pro duck rate conditional on the crouched eye keeping the point the pro looks at (the first geometry hit along his view ray, LOS from the 46 u eye with the sim's LOS mesh), and the durations fitted with right-censoring at the end of the hold (Kaplan-Meier over the episodes that begin standing inside the hold), with the share of episodes brought into the hold (34%) as its own start rate.
  - **No jumps.** 11.7% of pro exposures are jump peeks (22% against a known enemy 1,200 u or more away). The physics has no airborne state, so a library jump peek runs as its ground profile. Sketch: `sv_jump_impulse` 301.99 and `sv_gravity` 800 (0.75 s in the air, apex 57 u), air acceleration with the 30 u/s air wish cap, the eye raised along the arc, the weapon's jump inaccuracy; then the measured jump-peek profile.
  - **Crouch steps from standstill** do not start with guns slower than 222.5 u/s (AK-47, AWP, Galil, SG 553, ...): `sv_accelerate` 5.5 × 0.34 × max speed per tick is below the `sv_stopspeed` friction (6.5 u/s per tick), while pros do start (0.11 of max after 0.5 s, `movement.json` `accel`). The CS2 acceleration while ducked needs checking against the game; the gait ends such presses after 0.5 s. Crouched moving is 0.5% of bot time against 4.5%: pros also duck in fights and peeks, which the engagement path never does.
  - **Peek types along paths.** Only the brain's peek intent copies a pro peek. Most bot exposures happen while following a path, where the line of sight opens at the path's pace (jiggle 7% against 13%, slow 38% against 25%). Sketch: find the path corner where the view opens toward the team belief's likely enemy positions and run the library profile there.
  - **Corner clearance** p75 / p90 17 / 38 u against 40 / 91 u. The pushes are capped by the walkable space along the bisector and by walkable legs; pros' wide swings happen where there is room. Sketch: measure the clearance conditional on the open space on the outer side of the corner and draw the target for the space the bot has.
  - **Walk at mid and long d_eff** is above the pro curve (0.42 / 0.31 / 0.14 at 750-1,000 / 1,250-1,500 / 2,000-2,500 u against 0.34 / 0.20 / 0.06; the model alone predicts 0.37 / 0.25 / 0.06 for the bots' situations): a walker stays longer in the situations where he walks, a feedback the marginal logistic plus a time habit does not capture. Sketch: fit the choice as switch hazards (walk → run and run → walk rates as functions of the same features).
  - **Hand-set leftovers:** the hold-area limits around the brain's fixed spot (1.5 × and 2 × the pro radius), the 24 u corner grouping, the 300 u shaping minimum, the 16 nearest library peeks.
- **T plans** (`tplan.js`; numbers in Results, "T plans pass"):
  - **Time-outs and the way onto the site.** On the T plans pass 28.7% of rounds ran out of time (pro 5.5%) because the in-contact decision model, which had no plan input, held where pros move on (47% of the alive Ts' decisions between the team's release and its first entry). With the plan facts as inputs (plan-aware decisions pass, 300 rounds): time-outs 22.3 → 13.0% on main `214a174`, Kaplan-Meier P(commit) 0.78 → 0.89 (pro 0.92), released teams without an entry 23.0 → 13.7 per 100 rounds, released Ts in contact pick hold 28% (pros' target 20%). Still open: (a) the entry follows the release late, p50 7.7 s against the pros' 1.75 s (the release is the moment the quickest T is that far from the site: for the bots P.arrive is the plan's own estimate and they arrive p50 2.6 s, p90 11.8 s after it; the walking gait and contacts on the way slow them; sketch: re-time P.arrive from the bots' own path and gait instead of the running speed, and measure the pros' entry delay after their release conditional on contact on the way); (b) 5.7 time-outs per 100 rounds after an entry without a plant: the carrier on the site with an enemy known nearby, where the plant is a choice of the in-contact model (the pros' 7.8-9.3% plant share in contact on the site, `results.json` phases) only when the plan offers it, and the bomb left on the ground (the closest T fetches it, a rule); (c) 4.7 per 100 after a release without an entry and 2.7 without a release (the measured T save, which no CT rule hunts).
  - **The execute is shifted, not re-paced.** When the bots commit later than the pro they copy (after losses), the pro's execute runs shifted by the difference with its own pace, so a late commit can leave too little time to plant (commit to plant p50 15.1 s, p90 37 s, against 8.5 / 17 s). Pros who commit late plant faster: commit to plant p50 10.5 / 8.8 / 6.8 / 8.4 / 6.7 / 5.2 s for commits at 0-40 / 40-60 / 60-75 / 75-90 / 90-100 / 100-115 s (train library, both classes; 78 / 84 / 51 / 71 / 30 / 12 rounds). Sketch: re-pace the copied execute by quantile mapping, the pro's commit-to-plant gap at its quantile among the pros of his commit-time bin to the same quantile of the bots' commit-time bin (a measured conditional distribution, `tplans.json`).
  - **Holding share** 48% of the Ts' time before the plant against 31%: the wait before the execute (the bots hold where the route left them until the team leaves) and holds in contact. Sketch: when the bots' commit is later than the pro's, take the pro's pre-commit steps from a library round with that later commit (re-sample the route at the time the clock changes), rather than waiting.
  - **The library is conditioned on the T buy only.** The scenario is full buy against full buy, but the class `full` includes rounds against CT ecos (plant p50 70.5 s for planted full-class rounds against 84.3 s for full-buy rounds of both teams). Sketch: condition on the CT class the Ts can know at freeze end (the CTs' loss bonus and last round's equipment, scoreboard); the economy is on main now, so in match mode these are known (`match.js` scenario `economy`), and the library needs the pro CT class per round (`build_economy` classes) as a second key, checked on val / test like the T class.
  - **Not copied:** grenades (the execute utility is the utility planner's, timed by `P.arrive` with the hand-set offsets listed in the next item); the pros' walk / run on the route (the gait decides; travel-time estimates assume running).
  - **Still hand-set on the T side** (not part of the copied plan; each needs its own measurement):
    - execute timing in `rulebrain.js`: phase `execute` at `P.arrive` − 8 s, smokes from `P.arrive` − 6 s, at most 2, spots within 1,000 u with weight > 0.15 and a thrower within 1,800 u, no more smokes after `P.arrive` + 5 s; in `utility.js` `planExecute`: flashes at arrive − 2 + U(0, 2.5) s, other grenades at arrive − 6 + U(0, 3) s, the pop flash at arrive − 1.5 + U(0, 1) s, lineups within 1,400 u, the phase-share threshold 0.5. Sketch: the pros' T throws relative to the commit (time-offset distribution and count per execute, by target site and lineup) from the utility events, the same commit definition as `tplans.json`;
    - a dropped bomb is fetched by the closest T. Sketch: who picks the bomb up and with what latency by distance, measured like the economy's weapon pickups;
    - walking through known fires when less than 12 s are left before the plant. Sketch: fire crossings against the time left (the T save spot, the post-plant spots, the lurk return and the 7 s escape are measured since the post-plant pass, "Post-plant, retake and defuse");
    - `body.js` peek fallbacks `pk.dwell ?? 0.06` s and `pk.hold ?? 0.9` s, used only when a library peek has no `hold_s` (`movement.json` now always has it). Sketch: drop the fallback.
- **No wallbangs:** penetration is out of scope: a wall or box stops every bullet. HE needs LOS from the explosion to the body centre.
- **Aim and ballistics** (measured mechanism; validation in Results, "Aim", "Body" and "Ballistics validation"):
  - **Reaction after a flick.** Since the aim accuracy pass the bots' reaction p50 is 297 ms against the full-buy pros' 297 (300 rounds on the code merged with the stats rebuild; 375 before the pass), already aimed 250 against 281 ms, after a flick still 422 against 352 ms (Results, "Aim accuracy pass"). Pre-aimed reactions are now 30-60 ms faster than the pros' at p10-p50 (109 / 156 / 250 against the full-buy pros' 156 / 219 / 281 ms; all rounds 141 / 219 / 281): the trigger hazard itself fires 15-47 ms early at p25-p50 on the pros' own crosshair paths (val + test, rifles: 172 / 266 / 375 ms against 219 / 281 / 375 at p25 / p50 / p75), and the bots start the pre-aimed adjustment at the readiness time, where pros show no movement before the shot (their error to the aim point stays about 27 u for 200 ms). After a flick the bots fire p50 129 ms after the flick's end (speed below 20% of its peak), the pros 16-62 ms: at the end the pros' error to the aim point (sub-tick minimum) is p25 / p50 10 / 29 u and stays 35-37 u for the next 8 ticks; the bots' is 14 / 33 u and grows to 50 u by then (40 rounds, rifles), so the hazard stays low and the bots wait for the correction (gap p50 188 ms). The bots' flick endpoints are the pros' (resampled since this pass); the growth after the end (target and own motion against a lag of only 25 ms, the exposed-part re-aim) is the next thing to measure: the pros' error to the aim point over the 250 ms after the flick end against the target's angular speed, then the controller's tracking of the bots on the same windows.
  - **Headshots and one-shot kills.** 44.7% of rifle kills are headshots (full-buy pros 54.9%), 15.4% of rifle hurts are on the head (20.9%, `combat.json` `groups.full_buy`, all hurts; 300 rounds on the code merged with the stats rebuild, 49.7 / 17.5% there before the aim accuracy pass; 40 matches 50.4 → 43.9%). The drop is in the spray bullets: the head share of rifle hits at bullets 5-7 / 8+ is 15.9 / 16.9% (21.3 / 21.7% before), at bullets 1 / 2 15.7 / 14.9% (16.7 / 16.2%; on the code merged with the correctness pass 14.5 / 11.5% against 21.0 / 23.7% at bullets 5-7 / 8+), because the instrumented recoil compensation keeps the spray bullets 7-9 u below the head centre as the pros' are, where the former 0.92 let them climb to it. The replay itself predicts 16.4% heads where the pros got 23.6% (standing targets 14.4 against 23.1%; crouched targets right): the remaining gap is in the proxy pose of the hitboxes. Time to kill p50 0.44 against 0.19 s (p25 0.22 against 0.00: a quarter of the pros' kills come from a first shot that kills).
  - **Tracking micro-motion.** The bots' tracking noise has the pros' time structure but their within-run level as its stationary sd: in runs of the pros' length the bots' error speed is about 0.6× the pros' (300-600 u: reversals 0.58 against 2.50 per s). A stationary process with the pros' within-run speed needs 1.6× that sd (its slow drift is never corrected), which doubles the bots' total error while holding an aimed target and their engaged reversals (1.25 per s, slower trigger); matching the speed with a faster ω instead gives 1.37 per s. Pros cut the drift with corrective submovements during holds; the controller corrects only after a movement (and in 1 s windows), so a corrective element during holds is the missing mechanism. Since the aim accuracy pass it is also the main missing source of the engaged reversals (0.393 against the full-buy pros' 0.562 per engaged second, 300 rounds on the code merged with the stats rebuild): the look hold removed the swing off a just-seen enemy and back (28% of the pre-aimed appearances), which had supplied most of them (seeds 1-40 on the code merged with the correctness pass: 0.368 with the look hold, 0.551 without it; Results, "Aim accuracy pass").
  - **Pull length.** The pros' continuation per bullet depends mostly on the distance and the bullet of the pull; where the bullet goes (crosshair + reconstructed recoil) adds little in the data (the recoil table is a proxy). The emergent mix is flatter in distance than the pros': taps 24 → 46% from close to far (pro 7.5 → 62%), 3.60 shots per pull (4.32; merged code).
  - **Strafe key-hold is cut twice.** The strafe between pulls draws its key-hold time from the pros' presses (p50 0.13 s) and now ends when a pull starts, so the realized holds are shorter (p50 0.06 s, 10 rounds) at the pros' start rate (1.43 against 1.42 per s). The pro presses already end where the pro decided to shoot, so the drawn time and the bot's own trigger truncate the same press. Sketch of the measured replacement: fit the key release as a hazard of the time since the press with the shot decision as a competing event (Kaplan-Meier of the pro presses, censored at the first shot), and let the trigger hazard end the rest, so the two together reproduce the pro hold distribution.
  - **Horizontal crosshair error during sprays.** On the same population (a visible target within 10° of the crosshair) the bots hit 27 / 26 / 24 / 23 / 20 / 17% of their rifle bullets 1 / 2 / 3-4 / 5-7 / 8-12 / 13+ against the pros' 25 / 30 / 33 / 31 / 25 / 26% (300 rounds, the code merged with the stats rebuild). The vertical recoil compensation is the pros' since the aim accuracy pass; the horizontal error of the bots' crosshair at the bullet is larger than the pros' (p50 at bullets 3-4 12.5 u against 9.2 u, 5-7 13.5 against 9.8 u, the horizontal punch reconstructed the same way for both; 60 rounds against the pros' visible-target shots of the replay). Both parts of the bots' error add to it: in counterfactual runs (on the code before the measured endpoints and the instrumented compensation) the bots' bullet-1 horizontal error p50 was 12.5 u with both, 8.0 u with the residual offset removed and 8.6 u with the tracking noise removed (pro 11.0; 11.3 on the final code). The tracking noise uses the pros' within-run plain sd (1.0-1.1° per axis at 300-1000 u), while their within-run robust sd is 0.82-1.00° horizontal and 0.57-0.66° vertical, and the pros' horizontal error while holding a still target has a robust sd of 0.78° in total: the pros' error is heavy-tailed (a narrow core and rare large excursions), which a Gaussian process with the plain sd spreads over the core. Sketch: fit the noise level to the pros' within-run quantiles (robust sd per axis and distance) and let the tails come from the measured submovements and corrections; check the engaged yaw reversals (0.39 per engaged s against 0.61 after this pass), the first-shot error and the hit rate by bullet on val / test.
  - **Proxies in the ballistics:** hitbox radii, centres and axes (areas are cited, the pose is not; refitted on the train shots of the corrected population: the arms are still hit 1.3× too often, legs 2.0×, stomach 0.87×), the CS:GO recoil constants and recoil-table generator (axis scales fitted), the movement-inaccuracy exponent 0.25, the recoil index relaxation, the eye heights. Snipers are 2× too hard in the replay (21.7 against 43.5%: scope state at the shot; AWPs appear only in the full matches); pistols 1.1× too easy, SMGs 0.7×.
  - **Proxies in the controller and the trigger:** the quantile functions' tails (0.6 × p10 and p90 + (p90 − p75)) beyond the measured p10-p90; the flick endpoints are measured in degrees and drawn from the 200 nearest in amplitude, pooled over distances (the pre-aimed scatter is in units); the per-sample quadrature shrink of the measured flick endpoints by the tracking noise (a deconvolution in expectation, not in distribution; an alternative that kept the samples as measured and restarted the noise at the flick's end matched the endpoint quantiles as well, but left the view nearly still after the flick, view speed p50 6 against the pros' 19°/s two ticks after the end, and the reaction after a flick p50 was 500 against 453 ms on the same 40 rounds); the 'already turning' case uses the bot's idle spring velocity; the correction threshold is redrawn every second after the measured first second; readiness is lognormal (the form is chosen, its parameters fitted); the strafe side alternates when the previous strafe ended less than 0.5 s ago.
  - **Not modelled:** tagging (slowdown on hit), jumping and air inaccuracy in the sim (the body never jumps), crouch-spraying (the body never ducks to shoot), the Glock / FAMAS burst modes, shotguns' pellets (one bullet per shot).
- **Statistics and references** (integration pass, docs/STATS.md, docs/SCORECARD.md):
  - **No full-buy group for `aim.json` and the intent labels.** The crosshair rows (aim.json, `cs2bot/stats/build_aim.py`) and the intent label frequencies (docs/BRAIN.md) exist only over all rounds, so the full-buy run compares them with pistol and eco rounds too; the scorecard shows them as "pro: all rounds" and leaves them out of the headline. Sketch: the same `common.full_buy_flags` subset in `build_aim.py` (its per-shot cache has the round) and in the label pass of `cs2bot/brain`.
  - **Plant duration tail.** Outside the 6 matches with `bomb_beginplant` the plant duration is the button-hold estimate, whose tail is a method artefact (p75 / p90 3.30 / 3.48 s against 3.125 s on the matches that have both); the simulator uses the median (3.125 s), which both agree on.
  - **Deaths by the C4 blast** are counted apart (QA F6) but not changed by this pass: both sides die to the blast far more often than pros (T 4.0 / CT 5.3 per 100 rounds against 1.65 / 0.55 over seeds 1-300 on main `92b8981`; T 4.0 / CT 5.7 on the code merged with the correctness pass, whose C4 armor rule fixes QA F7 (the blast never takes armor, `bomb_checks.json`); Results, "Integration pass"). The blast falloff itself is a separate gap ("C4 blast falloff" below); the T escape and a CT blast-leave hazard measured on pro players are the sketch.
  - **CT info places early against full buys.** The bots' CT first arrivals at Catwalk, Middle and upper tunnel (p50 14.3 / 27.0 / 29.3 s over seeds 1-300) are near the all-round pro medians (16.0 / 29.8 / 36.1 s) but 8-22 s before the full-buy ones (22.0 / 47.2 / 50.8 s), and the places are reached less often (43 / 39 / 28% against 54 / 56 / 32%). The CT set-ups are copied by the team equipment class of `ctplans.json` (`classes`), not by the loadout rule of the comparison group, and the copy ends one station after the pro's own first contact (see "CT plan layer"). Not measured which of the two drives it. Sketch: count the first arrivals of the library rounds of each class by the comparison rule, and draw the set-up from the rounds of the class that the loadout rule would give.
  - **CT eliminations after the rebuild.** CT eliminations rose from 30.7% (main `92b8981`) to 38.7% over seeds 1-300 (pro 31.0%; 2.1 standard errors), and from 31.3% to 36.0% on the code merged with the correctness pass (1.2 standard errors). An ablation on this branch, each run with one input set back to main's file (built on the loader before PR #16) and everything else rebuilt (300 rounds each; Results, "Integration pass", merge check), spreads the rise over several files: main's `movement.json` 33.0%, main's `ctplans.json` + `postplant.json` 34.7%, main's `behaviour.json` + `combat.json` 38.0%, main's `tplans.json` 38.7%; each single difference is within 1.5 standard errors. Main's files are the stale measurements, so going back to them is no fix. Sketch: on the rebuilt inputs, find where the CTs die (the death heatmap and phase, `sim_timeline.mjs`, against the full-buy pros) with the gait's step radius and windows of `movement.json` and the CT set-ups of `ctplans.json` varied one at a time over 600+ rounds, then fix the mechanism that reads them.
  - **Calibration checks.** The scorecard lists the rows whose bot value is drawn from the compared pro number (`CALIBRATED` in `tools/scorecard.mjs`). The list is kept by hand: a new mechanism that samples a pro distribution directly needs an entry.
- **Unverified proxies:** reload and deploy times, the defuse height limit (64 u; the 62 u range is measured), the smoke flight time and the bomb pickup radius have no game-file source.
- **C4 blast falloff.** The CS:GO Gaussian (500, sigma 583 u) does not fit the CS2 pro hurts of the 137 explosions: armored survivors took median 18 / 21 / 22 / 26 / 41 / 15 HP (`bomb_checks.json` `c4_blast.armored_survivors_by_distance`) at 1,300-1,500 / 1,500-1,700 / 1,700-1,900 / 1,900-2,100 / 2,100-2,400 / 2,400-3,500 u from the bomb (n 38 / 37 / 32 / 20 / 20 / 27), where the formula gives about 14 / 6 / 2 / 0.7 / 0.1 / 0 HP (at the band centres, `c4blast_at_centre`), and the damage depends on more than the distance (one explosion: 6 HP at 1,465 u in Long doors, 79 HP at 2,200 u in the Pit). The blast comes after the round end, so it matters for who keeps his gear in a match. Sketch: fit the damage on the pro hurts (and the unhurt living players) as a function of distance and occlusion between the bomb and the player (static LOS, path length), train matches, checked on val / test.
- **Training knowledge predates the blind rule.** The shipped learned model and `decisions.json` were trained on knowledge that counted flash-blinded observers' sightings (8.9% of the seen pairs, docs/BRAIN.md); the code now builds training knowledge with the simulator's rule (`KNOWLEDGE_VERSION` 2), so the next feature / decision rebuild and training use it. `movement.json`, `ctplans.json` and `comms.json` were also measured with the former rule.
- **Jumps:** players walk rises up to 36 u. Bigger rises (≤ 66 u) and gaps (≤ 200 u) are taken only as planned hops without a jump arc or its time cost. Ladders do not exist on Dust2.
- **Sound:** hearing is exact (no direction error, as in the brain's knowledge rules). The plant, defuse and throw sounds use the step radius (1100 u).
- **Body:** already aimed at appearance 0.56 against 0.65 (300 rounds on the merged code; 0.58 in `sim_rules.json`): holders are aimed at 72-82% of their appearances, moving players at about 45% (they aim at the most likely visible enemy spot, not at corners about to open). Since the plan-aware decisions more fights happen on the move (duel pairs with one side moving 18.7 → 25.0%; already aimed 0.571 → 0.548, rifle headshot kills 49.0 → 45.7% against the pros' 54.0%; Results, "Plan-aware decisions pass", merge check). Sketch of the measured check before any change: the pros' already-aimed share, first-shot crosshair error and headshot rate by shooter and target motion (`combat.json` kills and `aim.json` appearances split by the speeds at the first shot), the same split in the bots, and the aim controller's moving-shooter terms refitted on train only where the two differ on val / test. The hand-set numbers of the engagement path are gone: the first shot at a drawn reaction time (now the measured trigger hazard), the spray tail after a kill (2 bullets + 1 with P 0.5; now the measured release delay), the counter-strafe skip chance (now the measured stop-to-shot time), the tap / burst / spray shares and the geometric spray length (now the measured continuation per bullet), the pause between pulls (recovery time × U(0.7, 1.3); now the measured re-pull hazard), the 0.02-per-tick ADAD chance beyond 600 u (now the measured strafe rate and key-hold time). Still chosen in the engagement path: the items under "Proxies in the controller and the trigger" above.
- **Rule brain:**
  - peeks and pushes are rarer than in the pro labels (4.2% and 3.7% of all decisions against 4.7% and 4.6%, labelled with the pro rules; 3.2 / 2.8% before the plan inputs), and the bots' labels say hold more often in contact in every plan phase (released Ts 58.5% against 38.0%, rotating CTs 58.1% against 40.2%, Ts before the release 80.0% against 72.9%; 300 rounds, "Plan-aware decisions pass") although they pick hold far less (28% and 34% for released Ts and rotating CTs, the model's target for pros 20%): a pick of rotate or push walks the plan's path at the gait's pace, and less than 320 u in 2 s is a labelled hold. The shipped model does not read the player's own motion because the bots' calmer movement feeds back into it (re-checked with the plan inputs: no outcome better beyond the noise and 3-5 points more hold picks, "Why no own-motion inputs"); the price is a worse fit to held-out pros (in contact test log-loss 1.023 against 0.916). The fix is in movement (the bots stand still 26% of the time against 20% and run 40% against 48%), not in a bonus;
  - the measured model chooses only in contact; outside contact the plan's intent stands. The plan's own choices are still hand-set where listed in the open issues of this pass; the CT rotation scores and thresholds, info-play chances and the regroup rule are measured since the CT plan layer pass (section "CT plan layer and throw choices"), and the T side's 28 s forced execute, 2-5 s hold-stop releases and peek kind by HP are replaced by the T plans (section "T plans");
  - **the contact gate is measured, the plan proxy it is scored against is coarse.** The gate's thresholds are chosen by the val likelihood over every pro decision (section "Rule brain", item 1: 4 s and 1,200 u, a hit or a teammate's death within 10 s, val −0.801 against −0.810 for the former hand-set gate), but the model everywhere scores better still (−0.776), because the proxy for "the plan decides" is only the plan layers' hold rule (holding an area or not, with the pros' intent mix of each). The simulator keeps the gate because its plan layers carry the routes and holds that no intent output has. Sketch of the measured replacement: score the plan layers themselves as the proxy (the T / CT plan copy run on the pro's own round state, the copied pro's next 2 s as a distribution over the library rounds the plan would draw), or let the model choose outside contact too between "stay" and "go on with the plan's route" (its hold and rotate), with the plan supplying where; then the gate disappears if it scores at least as well on val;
  - the windows and radii of the "recent events" inputs (`decisions.py` `RECENT`: deaths within 10 s and 1,000 u, damage summed over 3 s, smokes within 1,000 u, fires within 400 u, grenades within 1,500 u and 3 s, a known enemy kept as the nearest for 10 s, the bomb neighbourhood 300 u / 2 s) are feature definitions of the learned model, not outcome numbers: the model learns how much each matters; they are still hand-chosen, and a sweep by val log-loss would choose them;
  - the commitment is measured (`decisions.json` `commit`: the pros' per-step keep probability after a new enemy in sight, a hit, a teammate's death and with the time since the last change); a finished peek still re-opens the choice at once (a rule of the peek's execution), and so does an intent that became impossible. Sketch: an event term "his peek ended" in the same keep-probability fit, with the end of the pro peeks of `movement.json` `peeks` as the event;
  - **what is possible is still a rule** (`decide.js` `intentProbs` `avail`): peek, push and fall back need a known threat in sight or known < 6 s and < 1,600 u away; peeking the killer of a teammate needs the death within 1,000 u in the last 2.5 s (`rulebrain.js` `TRADE`); rotate only toward the plan's goal. The model already reads the age and distance of the nearest known enemy and the recent deaths, so these windows cut its distribution where pros still peek or push. Sketch: keep only what the body cannot execute without (a position to peek or push toward: any known enemy, any age), let the model's probability decide the rest, and check on val that the masked distribution scores at least as well as now;
  - **plan facts not modelled**: the post-plant facts are not inputs yet. Since the post-plant layer was merged (section "Post-plant, retake and defuse") they exist as measured events in both the pro data and the simulator: for a CT, whether he has gone in (the approach event, `PostPlant` `R.going`), the time since and his path to the bomb, whether he is the drawn defuser; for a T, whether he is on his copied post-plant track or has left (the last departure, `m.pp.dep`) and the time since. Sketch: compute them on pro rounds with `build_postplant.py`'s event definitions (online, from his own team's events only), add them to the plan inputs and refit on train, compare on val in the post-plant decisions; the bots' "seconds to the planned entry" is the plan's own estimate (`tplan.js` `P.arrive`), the pros' is the realised entry (what they planned is not observable), so the bots' release is computed on the planned entry, the pros' on the realised one; a pro round in which no T reached a site has no known target (28 / 30% of the val / test T decisions in contact before the plant are in such rounds), while a bot team has one unless it saves. This is a selection effect: a pro decision is 'released' or 'on the way' only in rounds whose Ts reached the site, so the model learns the way onto the site from executes that arrived, and the bots read 'released' in every round the plan releases (one candidate for the T side winning more than pros, Results, "Plan-aware decisions pass"). Sketch: the pros' target and release from their routes before the first contact (the site their paths lead to and the commit clock on that path, as the T plans' library labels a round), defined whether or not the execute arrived, then refit and compare on val;
  - there is no jump-peek, boost, fake or mid-round call beyond rotations.
- **Callouts:** one delay (0.8125 s) for every call: the measured spread (p10-p90 0.19-2.53 s), the lower call rate of heard-only information (9% against 26%) and the longer delay of dying observers (1.28 s) are not modelled; damage is called with the same delay because its timing could not be separated from the fight. **Every call reaches every teammate**, while the measured excess response to a new sighting is 26% of the teammates by 4 s (train, n 2,322; 22% on val + test, n 699). That response is a look-turn proxy (a teammate turning toward the enemy beyond the control rate), so it bounds the share of teammates who act on a call from below and the true share of teammates informed is not measured: some informed teammates do not turn (they hold their angle), and the bots' delivery to all is the upper end. Sketch of the measured replacement: sample each call's delay per teammate from the measured onset distribution (`comms.json` `seen.onset.delay_s`, with the share that never responds as a per-teammate miss), separately for heard-only information and dying observers, with the same draw in `knowledge.py` (seeded per round) for Python / JS parity. The crosshair-placement memory signature, the hold-angle candidates, the CT rotation scores, the enemy belief map and the learned brain's enemy tokens read the team's called layer, so a player's own sighting reaches them only after the delay.
- **Display outputs:** `win_prob` and `survive` are measured (see "CT plan layer and throw choices, measured"); the CT save and the T save are measured too.
- **CT plan layer (measured), what is left** (`ctplan.js`, `utility.js`, `rulebrain.js` CT blocks; sketches of the measured replacements; numbers from the 300-round validation on the merged code, pros in full-buy rounds):
  - **Rotations are started but finished less often than pros'.** Before the plan-aware decisions a rotating CT in contact held 75% of the time (the model had no plan input) and 0.39 of the 1.56 rotations started per round reached the site within 25 s. With the rotation facts as inputs (300 rounds on main `214a174`): rotating CTs in contact pick hold 34% (the pros' target 20%), 0.70 of 1.67 started rotations per round reach the site within 25 s and 0.43 die on the way; by the pros' event definition 0.67 → 0.87 rotations per round against 1.08, in 54% of rounds against 61%. The remaining gap: rotators die on the way (0.43 per round; pros' rotation events include deaths on the way only after 1,000 u of progress), and the labelled hold of rotating CTs in contact is still 58% against 40% (the gait's pace, see "Rule brain"). Sketch: the pros' rotation path choice (which route, how fast, with or without a teammate) measured on the same events, so the rotator does not walk into the Ts' known positions alone.
  - **More CT deaths before the plant (T win 55.0%, pro 50.8%).** On the code merged with the aim follow-up the copied set-ups raise the CT deaths before the plant from 2.93 to 3.08 per round (pro 2.42), most at mid doors (0.54 → 0.74 per round), and lower the T deaths from 2.73 to 2.60 (3.02), most in upper tunnel (0.46 → 0.26, where the old set-ups pushed CTs early); the CTs' elimination wins fall 21.0 → 17.3% (pro 32.4%) and the T win rate rises 46.3 → 55.0% (about 2 standard errors; 49.3 → 50.3% on the previous baseline). The positions are the pros'; who wins the fights from them is decided by the duel, peek and in-contact decision models, and nothing is tuned here to move it back. Sketch: measure per held place the pros' CT fight outcome from the first sight (first-damage share, kills per death, by what each side knew), compare the bots place by place, and refit the model where they diverge (the hold / peek choice in contact, the peek timing, or the crossfire spacing) on train, checked on val / test.
  - **After his own first contact** a bot holds the last copied station until a rotation (the measured decisions move him in fights). Pros reposition after contacts too (the station after the contact is in the copied track, the ones after it are not), so places pros reach later or by repositioning are reached less: short stairs, A site, Catwalk and Long doors 0.57 / 0.48 / 0.44 / 0.49 against 0.67 / 0.61 / 0.57 / 0.69, Middle, top of mid, outside long and lower tunnel 0.32 / 0.14 / 0.07 / 0.13 against 0.61 / 0.37 / 0.37 / 0.38 (the reach error over 23 places is 0.125, main's heatmap-sampled set-ups 0.112). The first contact comes later than pros' (p50 20.5 against 13.8 s) for the same reason: the early fights pros take at Long doors, top of mid and outside long are rare. Sketch: a post-contact station library (where pros held next, by the place of the contact and what they knew), chosen by nearest situation, with the same leave hazard and the pro's path.
  - **Rotation timing and destination.** Timed from the rotator's first information on that side, the counted rotations start later than pros' (p25 / p50 12.1 / 26.2 against 8.2 / 20.8 s); this is the same execution gap (the quick ones meet contact). 41% of the counted rotations start before the rotator was told about any T on that side (pros 35%): the Ts are located later than pros locate them, and the hazard's clock term then starts rotations on time alone. The destination is drawn from all pro destinations of the site, not those of pros who started near him (sketch: the destination of the nearest pro rotation start). The rotation population is "holding an area" with the past 2 s of the pros' ± 2 s rule (the future half is unknown online).
  - **The delay smoke** at the first rotation toward a site (`_delaySmoke`: the strongest `CT_util_smoke` spot with value ≥ 0.3 within 900 u of the Ts known in the last 4 s on the site's approach places (`SITE_APPROACH`), thrown by the closest CT with a smoke within 1,600 u) is hand-set. Sketch: the CT smokes of the copied pro round after the copied pro's rotation start (landing points and delays after the start), like the planned throws.
  - **Throw geometry** that is chosen, not measured: the flash pop at 70% (55%, 85%) of the way and 140 u up within 300-1,600 u, the T execute pop flash (380 u ahead, 180 u up, at the arrival − 1.5 + U(0, 1) s), the 700 u release radius and the 1,300 u direct-throw limit, the 5 s (4 s) window of a planned throw, the 2 s between two throws of a player, no throws within 1.5 s of being hurt, the direct-throw scatter 60 u + 6% of the distance, `grenades.js` `THROW_PREP` 0.5 s with the grenade out before the release. Sketch: the detonation point of the pros' reactive flashes relative to the thrower and the enemy (fraction of the way, height) and the scatter of their direct throws by distance, drawn per throw; the per-player gap between throws and the equip-to-release time from the pro 64 Hz actions.
  - **Throws need a thrower in place**: a planned throw is dropped when nobody stands within 700 u of the release point or has a line of sight to the landing point. Pros walk to their release points; the bots throw from where their copied stations and paths put them. CT smokes / flashes / HE / molotovs per round 2.37 / 1.85 / 2.00 / 2.28 against 3.59 / 3.27 / 2.99 / 3.24, T flashes / molotovs 3.42 / 1.79 against 5.33 / 2.70. Sketch: the copied pro's release point as a station of his track at the release time.
  - **Reactive throws** per round (on the code merged with the aim follow-up) are close to pros' for T HE (0.38 against 0.39) and T molotovs (1.30 against 1.19), below for CT HE (0.92 against 1.17), CT molotovs (0.84 against 1.06) and T flashes (2.14 against 2.71), and about half for CT flashes (0.79 against 1.56; 1.29 on the code before the measured decisions, so the per-player views with the call delay lowered it; not analysed further). CT HE damage is 16.8 per round against 21.6 with fewer HE grenades than pros (2.00 against 2.99 per round); per grenade it is 8.4 against 7.2 damage (8.3 on the code merged with the T plans, 12.1 on the code merged with the measured decisions), the targets' reaction (bots in reach move and get out less often), not the throw choice. Sketch: with the release-point stations above, re-check the counts; the hazard needs no change.
  - **Pistol round scenario**: in a match the first round of each regulation half copies pro pistol rounds (the round index of `match.js`); the single `pistol_round` scenario has no round index and is classed by its equipment (eco). Sketch: give the scenario `round: 0`.
  - **Leave hazard calibration**: on val / test it under-predicts the observed leave rate by about 0.4 points per 0.25 s in the middle deciles (3rd-8th) and over-predicts the top decile (3.3% against 2.8%), so the bots hold their copied stations a little longer than pros in the common situations. Sketch: a more flexible time-held and round-time basis (splines instead of log(1 + s) and two linear pieces) and the place × contact interaction, refitted on train, kept only if the val / test calibration and log-likelihood improve.
  - **Definitions** chosen once (not probabilities, shared by pros and bots): the rotation event (1,000 u site radius, 25 s, 1,000 / 300 u), the 2,000 u side limit, the 3 / 10 s information ages, the 500-2,500 u staging band, the 5 s located window and the 200-2,500 u throw band, the 300 u path-point spacing and the 150 u passing radius, the weight 2 of height differences in the nearest-pro copies (staging, saves, escapes).
- **Post-plant, retake and defuse (measured), what is left** (`postplant.js`; numbers from the validation in "Post-plant, retake and defuse"):
  - **The savers survive too often** (300 rounds on the code merged with the plan-aware decisions, against the pros at the bots' alive counts at the plant, "Validation: post-plant"): every CT dead first 29.8% against 48.0%, explosions with a CT alive 57.4% against 39.8% (`bomb_exploded` 27.0% of all rounds against 19.8%); the CT deaths after the plant (1.04 against 1.07 per plant), the rounds where no CT comes within 600 u (58.2% against 57.1%) and the team save share (64.5% / 59.6%) match. On main `214a174`: every CT dead first 30.5% against 49.2%, CT deaths 0.87 against 1.06. Pro Ts hunt savers (in the rounds pros' label calls SAVE every CT still died first in 40%; bots 20%); the bots' Ts after the plant only copy pro holds and leave by the hazard. Sketch: a T "hunt" hazard after the plant, measured on pro Ts (event: he leaves his hold toward a CT he knows away from the bomb and closes 600 u on him; inputs the time left, the numbers, the saver's distance and information age), with the destination at the known saver, fitted on train and checked on val / test; and, for the CT, the hazard that a saver re-engages (pro savers' exit fights).
  - **Ts die in the blast** (0.13 per plant on the merged code, pros about none; main 0.20; on main `214a174` 0.29 → 0.22): the T leave hazard is fitted on pros, who almost never are short of the time to get out (an escape-time input from the game's blast formula does not improve val / test), and a departing T who meets an enemy is moved by the in-contact decision model (`decide.js`, which has the time left and his distance to the bomb as inputs but saw almost no pro in contact at a few seconds from the explosion), which can hold him inside the lethal radius. Sketch: the in-contact choice of pros during their last departure (event definition above) as a measured input of the decision model (the plan-aware decisions own `decide.js`), or the hazard of a stop during a departure measured on pros.
  - **CTs die in the blast** (0.13 per plant on the merged code against 0.08 on main `029df54` and about none for pros; 9 of the 18 deaths in three rounds where the whole remaining team died): CTs who went in stay at their copied after-entry spots, or are held by the in-contact decision model, while the defuse cannot start in time: the drawn defuser is the far CT (path-only logit, below), or his route to a bomb on a raised platform is about three times the path field's (the field is undirected, as in the measurement, so it counts drop-only links upward; the bots do not jump). With no T alive the team save ends, and no measured mechanism moves a CT out of the blast once the defuse can no longer be done. Sketch: a CT blast-leave hazard per 0.25 s measured on pro CTs after the plant like the T last departure (event: a CT within 1,750 u of the bomb leaves outward for good; inputs: time left minus his own need, kit, Ts alive, a teammate defusing, time left < 10 / 5 s), fitted on train and checked on val / test, the destination copied from the pros' CT departures; and the need on the bots' own routes (the directed nav graph), with the closing speed refitted on the pros' realised route times.
  - **What comes into the plant is not this layer's.** Almost no bot plant happens with a CT within 600 u of the bomb (0.7% against 25.5% of the pros' full-buy plants), the CTs are fewer at the plant (1.94 against 2.28, 300 rounds on the merged code) and the Ts more (3.46 against 3.11): the T execute (T plans) and the fights before the plant. The measured CT save choice then saves more often than pros overall (64.5% of the planted rounds with a CT alive against 46.2%), about as often as pros at the same alive counts (64.5% against 59.6%), and fewer retakes start; the defuses start later (time left p50 17.1 s against 21.8 s).
  - **Going in is per CT; pros go in more together.** The approach hazard gives a teammate holding only −0.14 and a teammate in +0.09 per player, so the bots' retakes are staggered, and the retake starts later than pros' (Results). Sketch: a team term, the time since a teammate left his hold (the "go" call), measured on the pro approach events as another input, checked on val / test.
  - **No defuse abort.** A started defuse runs to the end or death (98 of 116 non-tap pro attempts did; 11 were released after ≥ 1 s). Sketch: the release hazard per 0.25 s of a defusing pro (an enemy seen, a hit, a teammate's death near), measured on the 11 releases plus the taps.
  - **The defuser choice has little held-out evidence** (16 val + test rounds; the train-chosen path model scores −1.116 against −1.014 for a uniform draw). Sketch: pool the choice over every attempt (not only the first of a round) and over the CTs within 1,000 u, and refit with the kit as a candidate input.
  - **Taps:** the tap share (logistic on "no T alive" and the Ts known near the bomb) is no better than the constant on val + test (−0.606 against −0.607, 9 taps in 32 starts); kept for its sign. The bots tap rarely because their defuses start mostly with no T alive.
  - **Post-plant throws:** flash and HE hazards are constants (36 / 11 train events); val + test hold 0-1 events for flash, HE and molotov, so only the smoke hazard has a held-out check. Landing points are copied only within 700 u of a pro release point (`utility.js` lineup reach, a proxy).
  - **Retake start timing**: the first CT within 600 u p50 14.4 s after the plant against 8.5 s on the merged code (16.5 s on main `214a174`; pros 25.5% already in at the plant, bots 0.7%); the staging is copied and the approach hazard is fitted on pros holding ≥ 600 u away, so the gap is the CTs' positions at the plant (CT plan layer, T execute).
  - **Still hand-set after the plant:** the CT's urgent move through known fires when left < his need + 2 s; the Ts' push on the bomb when a CT is known within 140 u of it (< 1.5 s; the decision model's `e_near_bomb` input uses 300 u / 2 s); a CT's own save when he picks fall back and left < the team's need + 0.5 s (`rulebrain.js` `_decide`); the defuser walking to within 100 u (half the defuse population radius) before the start hazard; arrival radii (80 u at a copied spot, 120 u at the staging); a tap is released at its drawn duration + 0.25 s (one sample step of the hazards); copied spots snap to the nav within 300 u; T savers before the plant hold fire unless shot (the CT savers' trigger is measured, `ct_save.fire_check`). Sketches: the T savers' trigger checked the same way (weapon_fire within 0.5 s of an own sighting, T players at the `t_model` SAVE decision points against the others); the fire crossing as a hazard on the time left against the need (pro players entering a burning fire after the plant); the T push as a hazard on the defuse sound (pro Ts within 1,500 u after a defuse start); the personal save folded into the measured team save (per-player save label of `compare_saves.py`, B); the tap release from the 64 Hz use key without the step; the snap radius as the p99 distance of the pros' copied positions to their nearest nav area.
  - **The C4 blast** is the CS:GO formula (500 damage, sigma 583 u); pros stand 1,370 u or farther at 90% of explosions. Their blast hurts are in the data 0.4-0.9 s after `bomb_exploded` (p10-p90 28-55 ticks; 206 hurts in 109 of the 137 explosions of the 40 matches, 14 deaths), which an end-of-round cut at the explosion tick misses: the armor rule is measured from them ("World and round") and the falloff does not fit them (the C4 blast falloff gap above).
- **Learned brain:** the model is a smoke test, so its decisions are weak.
- **Belief maps:** the rule-brain belief map is for display only; the rule brain does not use it to decide.
