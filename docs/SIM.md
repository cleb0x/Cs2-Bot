# Simulator

A deterministic 64 Hz top-down Dust2 simulator in which bots play full rounds with only the knowledge their team could have. Everything they do is built from measured pro numbers (`combat.json`, `heatmaps.json`, `utility.json`, `aim.json`), the game files (`weapons.json`, `constants.json`, CS2 convars) and the map pack (`nav.json`, `geometry.bin`, `map.json`). Smokes, flashbangs, HE grenades and molotovs / incendiaries are simulated. Bullets are traced from the crosshair against CS2-like hitboxes and the map (`ballistics.js`); the crosshair moves by a controller measured from the pros' view angles (`aim.js`). It has two brains: the **Pro-stats rule brain** (the default) and the **learned brain** (the smoke-test model of `docs/BRAIN.md`). The simulator core is pure ES modules with no DOM, so it runs both in the browser and in Node 22. The Sandbox UI is built on top of the API below; there is no UI tab in this part.

```
node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --seed 1 --out web/data/sim/sim_rules.json   # 75 s
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT learned \
    --out web/data/sim/sim_learned.json                                          # 95 s
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT rules \
    --out web/data/sim/sim_learnedT_vs_rulesCT.json                              # 55 s
node tests/sim_engine.mjs                                                         # 21 tests, about 20 s
node tests/sim_aim.mjs                                                            # 8 aim / ballistics tests, about 2 s
/home/user/cs2-venv/bin/python -m cs2bot.stats.build_aim                         # web/data/stats/aim.json (20 s from the cache, 2.5 min cold)
node tools/aim_ballistics.mjs --recoil-check                                      # recoil axis grid on pro sprays (--fit: replay settings and hitbox search, 4 min)
/home/user/cs2-venv/bin/python tools/aim_figure.py                               # docs/img/sim_aim_calibration.png
NODE_PATH=/opt/node22/lib/node_modules node tests/sim_browser.mjs                # the core in headless Chromium
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario full_round_rifles --seed 4 \
    --times 12,36.3,50.8,68.2 --trail 12 --out docs/img/sim_round.png             # radar stills
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario full_round_rifles --seed 24 \
    --times 12,31.1,66.4,75.5 --trail 12 --out docs/img/sim_round_b.png
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario ten_hp_corner --seed 2 \
    --times 85.1,87,92 --belief CT --thoughts 5 --zoom 650,2330,2.6 --trail 6 --out docs/img/sim_ten_hp.png \
    --title "10 HP in a corner (ten_hp_corner, seed 2): the CT's intent probabilities (thoughts) and the CT team's enemy belief from memory only"
/home/user/cs2-venv/bin/python tools/sim_pro_reference.py                        # web/data/sim/pro_reference.json (3 min)
/home/user/cs2-venv/bin/python -m cs2bot.stats.build_utility                     # web/data/stats/utility.json (30 s)
/home/user/cs2-venv/bin/python -m cs2bot.stats.build_behaviour --jobs 4          # web/data/stats/behaviour.json (12 min; 4 s cached)
node tools/sim_compare.mjs web/data/sim/sim_rules.json                           # realism targets + heatmap correlations
node tools/sim_timeline.mjs web/data/sim/sim_rules.json                          # deaths by phase, alive at the plant vs pros
```

![A simulated round with an A execute](img/sim_round.png)

The figure shows a full round between two rule brains (`full_round_rifles`, seed 4, plan "A split (long + short)"). Lines are each player's last 12 s, dashes are the planned nav paths, x marks deaths, the labels are the current intents; fires are orange discs, smokes grey discs, a flash pop a white glow, a white ring marks a flashed player, and a dashed white line with a dot is a grenade in flight on its arc:

- 12 s: default utility from the measured lineups: T molotovs and smokes, CT incendiaries and an HE on the T approaches (10.4-11.6 s), T flashes over Long doors and in tunnels (9.4-12.1 s; the 12.1 s one blinds its thrower for 0.9 s and a teammate for 1.8 s).
- 36.3 s: the A split: a T flash from short has just blinded the CT on ExtendedA for 3.0 s (white ring; the thrower got 1 s); he dies 1.2 s later. Ts push from short and Long.
- 50.8 s: the plant on A (48.8 s), 3 v 3.
- 68.2 s: the retake: the last CT's flash (68.0 s) blinds the last T for 4.3 s (white ring, top right); the CT kills him at 72.1 s and defuses at 79.4 s.

![A simulated round with a B execute](img/sim_round_b.png)

The second round (seed 24, "B rush") starts with CT HE grenades on the T approaches and a T flash over Long doors that blinds the Long CT for 3.7 s (10.0 s), then the B execute through upper tunnel: smokes and molotovs on the site (25-27 s) and a T flash that blinds the B anchor for 3.5 s and a second CT for 1.8 s (30.9 s; at 31.1 s two more T flashes are in the air). The Ts plant at 64.4 s (2 v 1); the last CT's retake flash (75.3 s) blinds both Ts for 5.0 and 2.0 s (white rings), he kills both and defuses at 85.7 s.

## Architecture

| File | Role |
|---|---|
| `web/js/sim/index.js` | Public API: `createSim`, `loadContext`, `Sim`, `validateScenario`, `makeFileFetch` |
| `web/js/sim/world.js` | World state, the 64 Hz tick, perception, firing, damage, bomb, round end, events |
| `web/js/sim/nav.js` | Nav mesh: point → area lookup, heights, A* with a funnel, keep-on-nav movement, reachability |
| `web/js/sim/movement.js` | CS ground movement (friction, acceleration, mode speeds) |
| `web/js/sim/combat.js` | The CS damage and armor formula, trigger-pull lengths, reload proxies (no hit chance: bullets are traced) |
| `web/js/sim/ballistics.js` | Player hitboxes (19 capsules), CS weapon inaccuracy / spread / recoil, shot ray tracing against hitboxes and the BVH map (the canonical shot model, API in docs/CONTRACTS.md) |
| `web/js/sim/aim.js` | The crosshair controller of an engagement: onset delay, flick, pre-aimed adjustment, corrections, tracking noise and lag, recoil compensation (parameters from `aim.json`) |
| `web/js/sim/grenades.js` | Flashbang, HE and molotov / incendiary rules: throws, blindness, damage, fires, extinguishing, team knowledge of fires and detonations |
| `web/js/sim/utility.js` | The rule brain's grenade use (lineups from `utility.json`) |
| `web/js/sim/body.js` | Human execution: reaction, the engaged crosshair (through `aim.js`), trigger discipline, counter-strafe, steering, peeks, weapon switching |
| `web/js/sim/rulebrain.js` | The Pro-stats brain (strategic and reactive layers) |
| `web/js/sim/learnedbrain.js` | Adapter around `brain.decide()` |
| `web/js/sim/tactics.js` | Duel odds, arrival-time sampler, peek, cover and likely-angle search |
| `web/js/sim/spots.js` | Plant zones and hold, post-plant and utility spots from the heatmaps |
| `web/js/sim/belief.js` | The rule brain's enemy belief map (64×64) |
| `web/js/sim/recorder.js` | Per-round recorder and multi-round aggregator for the scorecard |
| `web/js/sim/rng.js`, `geom.js` | Seeded RNG (sfc32 with splitmix seeding, forked streams), geometry helpers |
| `web/js/sim/economy.js` | CS2 money rules from the game files; the measured team buy, player buys, drops, saves and pickups; in-round economy (saves, dropped guns, pickups) |
| `web/js/sim/match.js` | A full MR12 match with overtimes: buy phase → round → rewards → next round |
| `tools/simulate.mjs` | Headless runner |
| `tools/simulate_match.mjs` | Headless runner of full matches with the economy (`web/data/sim/sim_match.json`) |
| `cs2bot/stats/build_economy.py`, `econ_extract.py`, `econ_pickups.py` | Money rules checked on the pro data and the pros' buys, drops, saves and pickups, written to `web/data/stats/economy.json` |
| `tools/sim_economy_figure.py` | `docs/img/sim_economy.png` (buy class mix by round, win rate by buy matchup, pro vs bots) |
| `tools/sim_stills.mjs` | Radar stills (Node simulation, drawn by `render.js` in headless Chromium) |
| `tools/sim_pro_reference.py` | Pro round outcomes per buy type, written to `web/data/sim/pro_reference.json` |
| `cs2bot/stats/build_utility.py` | Pro grenade usage and grenade rules measured from the 40 annotated matches, written to `web/data/stats/utility.json` |
| `cs2bot/stats/build_behaviour.py` | Pro view, movement and grenade reactions at 64 Hz (the grenade-reaction parameters and the "Movement and view" reference), written to `web/data/stats/behaviour.json` |
| `cs2bot/stats/build_aim.py`, `aim_measure.py` | The pros' aim mechanism measured from the 64 Hz view angles of the 40 annotated matches, written to `web/data/stats/aim.json`; runs `tools/aim_ballistics.mjs` |
| `tools/aim_ballistics.mjs` | Replays every recorded pro gun shot through `ballistics.js` (Monte Carlo over the spread) and compares with the recorded `player_hurt`; the result is the `ballistics` block of `aim.json` |
| `tools/aim_figure.py` | `docs/img/sim_aim_calibration.png` (ballistic calibration, crosshair error at the first shot, hit rate by bullet) |
| `tools/sim_compare.mjs`, `tools/sim_timeline.mjs` | Realism targets of runner summaries (outcomes, reach, reaction, pulls, heatmap correlations); deaths by phase and alive counts at the plant against pro numbers |

**Tick order** (`World.step`, dt = 1/64 s):

1. Smokes pop and expire; a smoke that pops on a fire starts putting it out.
2. Grenades: releases of throws in progress, perception of the grenades in flight, flash / HE / molotov detonations, fire damage and expiry, fire knowledge.
3. Perception:
   - seen pairs every 2 ticks, using `brain.computeSeenPairs` (frustum, static LOS, smokes); a blinded observer sees nothing;
   - sounds: footsteps, the previous tick's shots, plant and defuse sounds;
   - both team memories update every tick.
4. Brains decide.
5. Bodies run: aim, steering and trigger.
6. Movement physics and nav containment; then the weapon state of every player advances (accuracy penalty recovery, recoil index, aim-punch decay; `ballistics.js` `GunState`).
7. Actions: reload, weapon switch, plant and defuse, fire (a traced bullet), bomb pickup.
8. The bomb clock runs.
9. Round end is checked.
10. Recorder hooks run (and the in-round economy of `economy.js`: save decisions after a kill or the plant, pickups at 8 Hz).

Players are processed in pid order. All randomness comes from seeded streams forked per subsystem (setup, combat, body per player, brain per team), so the same seed always gives the same round. This is tested.

## Rules and where each number comes from

### World and round

| Rule | Value | Source |
|---|---|---|
| Tick | 64 Hz | CONTRACTS |
| Round time | 115 s | `constants.json` `round_seconds` (mp_roundtime_defuse 1.92 min) |
| Bomb timer | 40 s from the plant | `mp_c4timer`. The data shows 41.0 s from plant to explosion (`combat.json` `bomb.plant_to_explosion_s`, 133 of 133 rounds). The extra second is a server delay between the plant event and the timer, so 40 s is used. |
| Plant | 3.125 s holding plant, speed < 30 u/s, inside a plant zone; any movement resets | `combat.json` `bomb.plant_s.p50` (the same speed threshold as the measurement) |
| Defuse | 5.0 s with a kit, 10.0 s without; within 62 u (2-D) and 64 u (z) of the bomb; standing still; one defuser at a time | `combat.json` 5.016 / 10.016 s rounded to 0.1 s (1-tick measurement offset). The 62 u range is an assumption. |
| Plant zone | Inside the `map.json` bombsite polygon, **and** smoothed plant-spot density ≥ 12% of the site maximum (`heatmaps.json` `plant_A` / `plant_B`), **and** on a nav area whose place is `BombsiteA` / `BombsiteB` | The bombsite polygons are callout regions (docs/ASSETS.md), so they are narrowed by where pros actually planted |
| Win conditions | All CTs dead → T (`ct_killed`, also after the plant); all Ts dead before the plant → CT (`t_killed`); explosion → T (`bomb_exploded`); defuse → CT (`bomb_defused`); 115 s without a plant → CT (`time_ran_out`) | CS rules; the reason strings follow `round_end` in the data |
| C4 blast | 500 damage, Gaussian falloff with sigma = 1750 / 3 u, halved by armor | CS:GO formula (radius 3.5 × 500) |
| Bomb pickup | A T within 48 u (2-D) and 64 u (z) of a dropped bomb | Assumption. The bomb drops where the carrier dies. |
| Smokes | 144 u spheres for 22.06 s. A thrown smoke lands at its target after distance / 750 + 0.8 s. | Radius: CONTRACTS. Duration: measured detonate → expire (docs/BRAIN.md). Flight time: assumption. |

### Grenades (`grenades.js`)

Every number is from the game files (`weapons.json` = `weapons.vdata`, CS2 `convars.txt` and `gamemode_competitive.cfg` of GameTracking-CS2) or measured from the pro data by `cs2bot/stats/build_utility.py` (`utility.json`, 40 annotated matches, 768 rounds). Proxies are marked.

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

`body.js` `DEFAULT_REACTIONS` holds the same numbers for a context without `behaviour.json` (the Sandbox); `tests/sim_engine.mjs` checks that they are equal. `behaviour.json` was built on the 768 valid rounds of the loader before PR #16, the same rounds as `combat.json`, `heatmaps.json` and `utility.json` on main. A `--no-cache` rebuild uses the fixed loader (more recovered rounds) and should be done together with the other stats files.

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
- **TeamMemory:** one per team, updated every tick with `memory.update(world, seenPairs, sounds)`.
- **Extra team knowledge:**
  - damage the team dealt to each enemy (hit feedback: enemy HP estimate = 100 − damage dealt);
  - the weapon of an enemy once seen;
  - the scoreboard (alive counts);
  - the bomb: Ts always know it; CTs only once it is planted (`world.bombView(team)`).
- **Who may use what:**
  - The body only targets and shoots enemies its player sees right now. A shot also needs LOS from the eye to the aim point or the head, and no smoke.
  - The rule brain reads enemies only through the team memory. It reads an enemy's motion state only while that enemy is seen.
  - The learned brain reads only its features (own team and memory).
  - Brains and bodies reach fires only through `knownFires(team)`; the world's lists of fires and of grenades in flight are not read by brains.
  - `tests/sim_engine.mjs` checks this. Over 6 full rounds, every body target and shot was at a currently seen enemy; every rule-brain read of an enemy's x, y, z, velocity, yaw, HP, armor or weapon happened while that enemy was seen by the team; no brain read the world's fire or in-flight lists; every fire a team learned of was its own, heard, seen or burning; and every perceived detonation matched the hearing / sight rule: 5,378 target checks, 1,938 enemy reads, 77 fire discoveries, 119 detonations and 124,604 known-fire reads, 0 violations.

### Movement (`movement.js`, `nav.js`)

| Rule | Value | Source |
|---|---|---|
| Friction | `speed -= max(speed, sv_stopspeed) × sv_friction × dt` | Source `CGameMovement::Friction`; sv_friction 5.2, sv_stopspeed 80 (`constants.json`) |
| Acceleration | `v += wishdir × min(wishspeed − v·wishdir, sv_accelerate × dt × wishspeed)` | Source `Accelerate`; sv_accelerate 5.5 |
| Wish speed | Weapon `max_speed` (`max_speed_alt` when scoped) × 1.0 run / 0.52 walk / 0.34 crouch | `weapons.json`; ratios from `combat.json` `speeds.ratio_of_weapon_max_speed` |
| Counter-strafe | The wish direction is set opposite to the velocity until the speed is below the shot threshold | |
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
| Radii, centres, axes (rifle-holding pose) | Head r 4.2 at 66 above the feet, chest r 5.8-6.3, legs r 4.3-5.0, arms r 2.0-3.3; each capsule's length is solved from its cited area, L = (A − 4πr²) / (2πr) | **Proxies** (no public CS2 dump): proportions of the 72-unit player. The standing top of the head is at 72.8, the crouched one at 54.8 (CS2 hulls 72 / 54). |
| Fitted placements | Upper chest (spine_3) at 59 (anatomical guess 53), spine_2 at 52 (48), spine_1 counted as chest (CS:GO's hitgroup of that bone is not documented) | **Fitted** to 57,322 recorded pro shots (the population before the loader fix of PR #16; 59,433 now) by the hitgroup log-likelihood (`aim_ballistics.mjs --fit`, greedy search over the head, neck, chest heights, the arms' offset and the spine_1 group, each capsule keeping its cited area) |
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

The kick is scaled per axis by factors **fitted** on 15,248 recorded pro rifle spray shots (bullets 2+ of a pull, hit + hitgroup log-likelihood over a 6 × 3 grid, `aim_ballistics.mjs --recoil-check`): vertical × 0.9, sideways × 0.5. Re-checked after the loader fix on 15,628 spray shots with a 5 × 3 grid around that point (vertical × 0.8-1.2, sideways × 0-2 relative to it): the chosen point is still the best by both log-likelihoods. On those shots the replay predicts 13.1% hits against 14.5% recorded (head share of hits 10.6 against 9.0%); with about the unscaled table (relative × 1.1 / × 2) 11.6% (head share 12.8%). The sideways pattern of the CS:GO generator is not where the CS2 bullets went (the pros' horizontal eye movement is uncorrelated with it, r² = 0).

### Ballistics validation: recorded pro shots replayed

`tools/aim_ballistics.mjs` takes every gun shot of the 40 annotated matches (803 rounds) with an enemy within 25° (76,306 shots), places every player near the line of fire with his recorded position, yaw and duck amount, rebuilds the shooter's weapon state (accuracy penalty, recoil index, punch) from his shot history, casts 48 bullets from the recorded eye along the recorded view with the spread model, and compares the predicted hit / hitgroup with the recorded `player_hurt` of that shot. Replay settings (they describe how the 64 Hz record relates to the real shot, they are not part of the bots' model; chosen by `--fit` on the log-likelihood): the view of the shot tick with a sub-tick moment between the previous and the shot tick, victims 4 ticks back (lag compensation), an extra 0.3° angular and 8 u positional noise for what the record cannot show. Population: an alive enemy within 10° of the view (head or chest reference), no wallbang hurt: 59,433 shots.

| Population | Shots | Predicted hit rate | Recorded | Head share of hits, predicted / recorded |
|---|---|---|---|---|
| All | 59,433 | 13.9% | 14.9% | 11.7 / 12.7% |
| Annotated-visible target in the cone (the `combat.json` population) | 27,725 | 24.5% | 22.6% | 12.1 / 9.3% |
| Enemy in the cone, not annotated visible | 31,708 | 4.5% | 8.1% | 10.0 / 20.9% |
| Val + test matches only | 13,099 | 15.2% | 15.2% | 11.7 / 12.9% |
| Rifles / pistols / SMGs / snipers | 42,564 / 11,403 / 3,719 / 1,737 | 12.8 / 16.9 / 18.7 / 8.6% | 14.0 / 13.3 / 23.6 / 29.2% | |

By distance (standing shooter; predicted / recorded hit rate per shot):

| Distance (u) | 0-500 | 500-1000 | 1000-1500 | 1500-2000 | 2000-3000 |
|---|---|---|---|---|---|
| Rifle, standing | 25.0 / 24.4% | 17.2 / 18.7% | 12.4 / 13.7% | 5.6 / 7.2% | 2.1 / 5.0% |
| Rifle, moving | 15.8 / 13.3% | 7.7 / 7.1% | 3.9 / 4.4% | 1.6 / 2.9% | 1.0 / 2.5% |
| Pistol, standing | 28.3 / 19.2% | 21.3 / 16.0% | 14.9 / 12.3% | 11.3 / 8.3% | 4.0 / 6.5% |

By bullet of a rifle pull (predicted / recorded): 1st 12.3 / 12.5%, 2nd 15.5 / 16.7%, 3rd-4th 14.7 / 16.8%, 5th-7th 11.8 / 13.0%, 8th-12th 8.8 / 8.9%, 13th+ 5.3 / 7.7%. Hitgroups of the hits, predicted / recorded: chest 45.8 / 54.5%, arm 25.6 / 12.9%, head 11.7 / 12.7%, stomach 7.8 / 14.2%, leg 9.1 / 5.0%, neck 0 / 0.8%. Reliability (shots grouped by predicted P(hit)): 0-2% → 5.7% recorded, 10-25% → 14.3%, 25-50% → 31.1%, 50-75% → 50.6%, 75-90% → 55.9%.

What this says:

- Rifles, which decide the simulated rounds, are within 1-2 points per distance bin up to 1,500 u and per bullet of a spray; the model is a little too hard beyond 1,500 u.
- The arms are hit twice as often as recorded and the stomach half as often: the arm capsules of the proxy pose sit too far in front of the torso (arms take the chest multiplier, so damage is affected only through the 1.25 stomach multiplier).
- Pistols are too easy (16.9 against 13.3%), SMGs and above all snipers too hard (8.6 against 29.2%). The sniper gap is most likely the scope state and timing at the shot (pros unscope right after the shot, and the 64 Hz record cannot tell a quick-scope's sub-tick moment); the simulated rounds have no AWPs.
- 3,256 recorded hurts come from shots with no enemy within 10° of the recorded view (the replay explains 34 of them); 39% of the hits outside the annotated cone are headshots. These are fast flick shots whose sub-tick view the 64 Hz record cannot show, and very close targets; they are a part of the pros' headshots that no model on the recorded view can reproduce.

### Aim (`aim.js`): the crosshair mechanism measured from pro view angles

`cs2bot/stats/build_aim.py` measures, for every appearance in the 40 annotated matches (an enemy becomes visible in `visibility.parquet` after ≥ 0.5 s unseen, the rule of `combat.json`; 21,425 appearances in 803 rounds), the angular error between the pro's crosshair and the enemy's head (66 above the feet, 18 lower crouched) and chest (48) over 1.5 s at 64 Hz. Submovements are detected on the speed of the view toward the target (> 60 °/s for 2 ticks starts one; its onset is traced back to 20 °/s; it ends below 20% of its peak). The bots' crosshair runs the controller below; each step plays the measured distribution, nothing in it is a hit or outcome probability.

| Step | Bot | Measured (aim.json) |
|---|---|---|
| 1. Onset delay | A flick-needed appearance (yaw error ≥ 5°) draws (onset delay, first shot after the flick's end) jointly from one of 600 pro flick engagements with a shot | Onset p10 / p50 / p90 78 / 219 / 453 ms; shot after the flick's end −31 / 31 / 469 ms; first shot 250 / 422 / 953 ms after the appearance (2,068 engagements; Spearman of onset and post-flick delay −0.08) |
| 1b. Already turning | A crosshair that is already turning toward the enemy faster than 60 °/s at the appearance keeps going: no onset delay | 16.8% of the pros' 6,791 flick-needed appearances (`flick.appearance_cases`); 53.6% start a detected flick after the appearance, 26.7% show no submovement (the error closes slowly or the target walks into the crosshair; first shot p50 328 ms against 391 ms after a detected flick) |
| 2. Primary flick | Minimum-jerk movement; duration D = 0.083 + 0.011 log2(1 + A) s × lognormal(0.363); endpoint gain along the movement and perpendicular scatter from the amplitude table (the tracking noise at the end is removed in quadrature) | 5,401 flicks: amplitude p50 22°; gain 0.87 / 0.81 / 0.76 / 0.69 / 0.51 (sd 0.19-0.55) and perpendicular sd 1.34 / 1.94 / 2.44 / 3.38 / 3.70° at A = 8 / 14 / 29 / 52 / 113°; D from peak speed (1.875 A / v_peak) |
| 2b. Already aimed | Offset ≤ 5° from the aim point: one small adjustment with the measured gain; its scatter is measured in units at the target (about constant over distance) and converted at the target's distance | 7,752 appearances: gain 0.81-0.89, along-scatter 16-24 u, across 11-12 u at the first shot (A = 0.6 to 4.2°) |
| 3. Corrections | After the measured gap, a corrective submovement if the error left exceeds the player's threshold, drawn from the measured share of flicks corrected by error left; gain N(0.68, 0.40) | Share corrected 11% at < 1° error, 28% at 3-5°, 45% at 5-8°, 62-63% at 12-40° (50% at 8.5°); gap p50 188 ms |
| 4. Tracking | Ornstein-Uhlenbeck noise, sd by distance, τ 0.14 s, and a lag of 0.025 s × the target's angular speed | 9,543 tracking runs (505,560 ticks): sd 1.08 / 1.03 / 0.91 / 0.75 / 0.56 / 0.50° at 240 / 479 / 804 / 1,200 / 1,769 / 2,421 u; lag-1 autocorrelation 0.895; lag 0.025 s |
| 5. Aim point | The measured crosshair height at the first shot: head centre − 7.3 u (standing target), + 2.2 u (crouched); the head or the chest centre instead when that point is behind cover and they are not (map mesh, checked when the target is picked and every 8 ticks; a change re-aims with a corrective submovement) | 4,292 / 562 first shots with the crosshair horizontally on the body: aim height p25 / p50 / p75 52.0 / 58.7 / 63.6 u on standing targets |
| 6. Recoil | The eye is pulled down by 0.91 × the bullet punch (vertical), not sideways | Rifle bullets 2+ at a visible enemy: eye vertical error = 0.80 + 0.91 × modelled kick (r² 0.63, 31,183 shots); horizontal slope 0.02 (r² 0) |

The first shot of an engagement goes at the flick's end plus the measured delay; already aimed, at the measured reaction given aimed (`combat.json`, minus the 40 ms mechanical delay, as before). A later trigger pull waits until no submovement is in progress (the crosshair has settled). The tap / burst / spray choice, its lengths and the counter-strafe stay as before (Trigger discipline).

### Body (`body.js`): human-like execution, parameters from `combat.json` and `aim.json`

**Reaction.** When an enemy appears, the yaw error to him (aim point z + 52) is computed.

- **Already aimed (< 5°):** the decision time RT is drawn from `reaction_ms.quantiles_given_aimed_at_appearance` minus the 40 ms mechanical delay the body adds (2-tick perception, the stop; floored at 0.6 × p10; quantile functions linear between p10 and p90, tails to 0.6 × p10 and the 99th percentile of the samples). The player notices the enemy after min(0.55 RT, 0.16 s): the crosshair makes the measured pre-aimed adjustment (Aim, step 2b) and the first shot goes at RT.
- **Flick needed:** onset delay and post-flick delay are one joint pro sample (Aim, step 1), unless the crosshair is already turning toward the enemy (step 1b). The reaction (appearance to first shot) emerges from onset + flick duration + post-flick delay + the stop.
- The trigger pull, and with it the counter-strafe, is planned as soon as the enemy is noticed, so stopping overlaps the reaction instead of adding to it.

**Aim.**

- **Engaged:** the crosshair is the aim point on the target (step 5) plus the controller's offset (`aim.js`, steps 1-4) minus the recoil compensation (step 6). The bullets then go where that crosshair, the aim punch and the spread put them.
- Without a target the crosshair moves with a critically damped spring (ω = 15 rad/s, up to 540°/s) toward the brain's look target; a 30° change is within 5° after about 0.22 s. Turning away from a flash, and for 0.3 s the turn back, use ω = 22 rad/s, up to 900°/s (pros: 90% of the turn in p50 0.20 s, peak p50 883°/s). Idle looking and grenade reactions belong to the behaviour model (Grenade reactions).
- For 1 s after losing a target, the player keeps aiming at its last seen position.
- After a hit by an unseen attacker, the player turns to the attacker's position as the team knows it (shot sound).

**Trigger discipline.**

- Each trigger pull is a tap, a burst (2-4) or a spray (5 + geometric), drawn from `burst[category]` at the target distance.
- The spray-length mean is solved from `overall.mean_shots_per_run`: rifle 8.4, pistol 5.7, SMG 10.1.
- The first shot of an engagement goes at the measured time (above); a later pull waits until no submovement of the crosshair is in progress (the crosshair has settled); the bullets of a burst or spray go out at `cycle_time` wherever the crosshair is. There is no error threshold any more: a miss is a bullet that missed.
- A teammate on the line of fire in front of the target holds the trigger (`rayPlayers` against the teammates' hitboxes).
- A burst or spray cut by the target's death or loss of sight goes on for 2-3 more bullets (2, +1 with P 0.5: about 0.2-0.3 s to react at 600 rpm), never beyond the planned pull length (a calibration toward the measured rifle pull shares; open issue).
- Between pulls the player waits `recovery_time_stand` × U(0.7, 1.3) (sprays × U(0.5, 1)). Snipers take one shot per pull.

**Counter-strafe.**

- The measured share of shots below 34% of max speed (`counter_strafe.by_category`, rifle 86%) is reached by letting only shooters who are moving when a pull starts skip the stop.
- P(skip | moving) = (1 − share) / P(moving at pull start), with P estimated online per category.
- Otherwise the player stops (counter-strafes) to a threshold of 0.34 × max × u^0.8 before shooting.
- Between pulls at more than 600 u, holders and peekers do short ADAD strafes (0.12-0.24 s).

**Steering and peeks.**

- **Steering:** players follow the funnel path. A corner is reached within 22 u, with corner blending within 70 u and braking to stop on the goal. If a corner gets no closer for 1.5 s, the path is re-planned.
- **Peeks:** the peek spot is the nearest straight-line-walkable point (16 directions × 6 radii, 32-260 u) with LOS from its eye to the threat's head.
  - A wide swing continues 60 u past that point and holds 0.8-1.6 s.
  - A jiggle touches the spot and returns to cover.
- **Weapons:**
  - with an empty magazine in a fight the player switches to the pistol, otherwise reloads;
  - tactical reload below 40% after 2.5 s with nothing seen;
  - AWPs scope while holding or engaging, and unscope to move (a scoped walk, 52 u/s, does not beat ground friction in the movement model);
  - no shooting and no weapon switch while a grenade is out.
- **Fires:** the body plans paths with fires its team knows about at 12× cost per area, re-plans when the team learns of a fire or one ends, waits in front of a fire on its path, and steps out of a fire along the closest straight walkable way (16 directions), unless the brain marks the move urgent (clock) or a defuse is in its last second.

### Pro-stats rule brain (`rulebrain.js`)

**Strategic layer (team, 8 Hz)**

- **T plans** are weighted 50% A and 50% B. B executes through the tunnels fail more often, so this gives the measured plant split: 56% A in the 100-round run against 58% A in the data.

  | Plan | Weight | Roles |
  |---|---|---|
  | A split (long + short) | 0.26 | long, short, long, lower_a, lurk_b |
  | A long take | 0.17 | long ×3, short, lurk_lower |
  | A short | 0.07 | short ×2, long, lower_a, lurk_b |
  | B tunnels | 0.24 | b_tunnels ×3, lower_b, lurk_long |
  | B mid split | 0.17 | b_tunnels ×2, mid_doors_b ×2, lurk_long |
  | B rush | 0.09 | b_tunnels ×3, lower_b, lurk_long |

  The bomb carrier gets the first role.
- **Routes** are place sequences, for example:
  - long: `OutsideLong → LongDoors (hold) → LongA (hold) → BombsiteA`;
  - short: `TopofMid (hold) → Middle (hold) → Catwalk (hold) → ShortStairs → BombsiteA`;
  - b_tunnels: `OutsideTunnel → UpperTunnel (hold) → BombsiteB`.
- **Route spots:**
  - hold stops: a spot from `T_hold_pre` in that place, weighted by exp(−1.5 × exposure). Exposure is the summed value of strong CT hold spots (`CT_hold_pre` ≥ 0.3) in LOS, because pros hold the default out of sight.
  - pass stops: `T_pos_0_20` / `T_pos_20_45`;
  - site stops: `T_hold_post`.
- **Timing:**
  - The execute arrival is drawn from the measured **plant times** of full-buy rounds (`pro_reference.json`; p25/50/75 = 61/84/97 s, minus 5 s). For other loadouts the 'other' group is used. A rush goes at 22-38 s.
  - The arrival is capped at 80 s, because the measured times include tactical pauses.
  - Each hold stop is released at min(the next place's measured first-arrival time − travel, the execute time − remaining travel), after holding at least 2-5 s. Arrival times come from `combat.json` `times.T` with a team-correlated quantile draw.
  - Lurkers hold until 4-12 s after the execute, then rotate.
  - The last 28 s force the execute.
- **Utility and the plant:**
  - The execute throws up to 2 smokes on the strongest measured T smoke spots (`T_util_smoke`) within 1000 u of the site: B doors and window for B, CT cross and under A for A.
  - The carrier plants on a spot drawn from `plant_X` inside the plant zone.
  - A dropped bomb is fetched by the closest T.
- **T save:** each T decides with the measured save hazard of "Economy" (at every kill and at the plant, `p.econSave`); a saving T hides toward T spawn before the plant, away from the bomb after it, and holds fire unless shot. Only without `economy.json` the old hand-set rule applies: not planted, < 30 s left, ≤ 2 Ts against ≥ 2 more CTs.
- **CT setups:**
  - Zones per CT, for example `A_long, B, A_site, Mid, B` (0.55); three other variants.
  - Two phases: an early spot weighted by the 0-20 s CT positions (aggressive info positions), then at 12-30 s the main spot weighted by the 20-45 s positions. Both come from `CT_hold_pre` in the zone, at least 300 u apart.
  - Crossfires: the main spots of a zone see its entrance (centre of the nav portals between the places: B tunnel exit, the end of catwalk, Long doors), a second CT of the zone from an angle at least 35° away from the first (up to 12 re-draws).
  - A 35% chance to reposition inside the zone at 35-60 s.
- **CT info plays:** per CT, at most one forward spot taken at 3-12 s, held 3-10 s, then back to the setup: A_long → `LongDoors` (P 0.45), Mid → `Middle` (0.3) or `Catwalk` (0.35), A_site → `Catwalk` (0.3), B → `UpperTunnel` (0.2). The spot is a `CT_hold_pre` spot of the place weighted by the 0-20 s CT positions. A CT with a flash first throws a measured CT flash lineup from near there that lands within 1300 u of the spot (or a pop flash 250 u past it) and goes when it pops. The play is skipped when two or more Ts are known near the spot, and ends on a rotation, on damage or when two Ts are known within 700 u. The chances are calibrated toward the measured CT reach of Long doors / Catwalk / Middle (60 / 58 / 60% of rounds).
- **Rotations on information:**
  - Each site's approach places are scored from memory over the last 4 s: seen enemies 1, heard 0.7, a teammate killed there 0.8, and each enemy grenade the team perceived on the site or its approaches in the last 5 s 0.6.
  - A score ≥ 1.6 rotates the mid player and/or the closest CTs (2 rotators if ≥ 2.6) after 0.5-2.5 s; a later score ≥ 3.5 (a confirmed hit) sends every other CT except one anchor of the other site.
  - One CT throws a delay smoke on the strongest measured CT smoke spot near the known Ts (`CT_util_smoke`: B upper tunnel, Long doors).
  - Man advantage: when the CTs outnumber the Ts by two or more (scoreboard, at most 3 Ts left) they regroup to at least two per site, the extra player on the site closer to the Ts' last known positions.
- **Retake:**
  - **Staging:** each CT goes to a staging point 850 u before the bomb along his path.
  - **Go:** when all CTs are within 160 u of their staging point (or within 900 u of the bomb), or when the clock forces it.
  - **Defuser:** the kit holder closest to the bomb. He defuses when the site is clear, that is every living T is accounted for (information < 5 s old and > 1500 u from the bomb) and none was seen near the bomb in the last 1.2 s, or when time forces it (left < defuse time + 4 s).
  - **Save or retake:**
    - each CT decides with the measured save hazard of "Economy" (at every kill and at the plant, `p.econSave`); before the plant a saving CT hides too. Only without `economy.json` the old hand-set team rule applies: P(save) = sigmoid(25 × (0.2 − odds)) whenever the alive counts change;
    - odds = sigmoid(1.2 × (eff_us − eff_them) − 0.5), with eff = Σ(0.25 + 0.75 × HP / 100) and the enemy HP as known to the team (still shown in the thoughts; a heuristic);
    - savers run to a spot at least 1800 u from the bomb and hold fire unless shot;
    - if a retake is impossible in time, everyone saves.
- **Post-plant (T):**
  - Each T takes a `T_hold_post` spot within 1300 u of the bomb, weighted by distance to him and spaced 220 u apart.
  - A T more than 1600 u away first holds where he is (cutting rotations), then returns to arrive about 12 s before the explosion.
  - On hearing or seeing a defuse (an enemy within 140 u of the bomb, less than 1.5 s ago) the Ts push and peek the bomb.
  - In the last 7 s they leave the blast radius.

**Grenades (`utility.js`).** Lineups (landing point, release place, timing, frequency) come from `utility.json`; throws read only the team's knowledge.

- **Default utility** (both sides): each lineup thrown mostly in the first 45 s is planned with P = its full-buy rate × its early share, at a time drawn from its measured timing (for example CT incendiary in upper tunnel at about 9.5 s, CT HE at mid doors at 4 s, T flash over Long doors at 9 s, T smoke on mid doors at 13 s). When the time comes, the closest free teammate (no enemy in sight, not engaged, not blind) with that grenade throws it if he stands within 700 u of the measured release point or has a line of sight to the landing point within 1300 u; otherwise it is dropped. T lineups near a site that are not early belong to the execute; CT flashes go with the info plays and retakes.
- **T execute:** lineups within 1400 u of the target site (molotovs on the usual CT spots, flashes, HE; P = full-buy rate / 0.5), molotovs and HE 6-3 s before the arrival, flashes 2 s before to 0.5 s after; without a planned flash the first player in front pops a flash 380 u ahead on his path. Execute smokes stay as before (2 measured `T_util_smoke` spots).
- **Reactive** (both sides, before the plant): for an enemy the team saw or heard in the last 2.5 s, a free player in range of a measured molotov / HE lineup landing within 500 u of him, or with a direct throw at 300-1300 u (line of sight), throws a molotov (else an HE) with a chance per 8 Hz check of 0.08 × a per-side factor (T molotov 0.5, T HE 0.05, CT molotov 1, CT HE 0.5), with a 6 s cooldown per enemy and 4 s per team. The factors are calibrations (see Results).
- **Post-plant T:** a CT known within 450 u of the bomb (< 1.5 s) or a defuse heard: the closest T with a molotov (else an HE) within 1600 u throws it on the bomb, unless a T fire already burns there.
- **Retake CT:** a known fire on the bomb is smoked out by the closest CT with a smoke; when the retake goes, every CT with a flash within 2200 u flashes in the next 0-2 s: at a T known near the bomb (pop 70% of the way, 140 u up, with a line of sight to him), else a measured CT flash lineup near the bomb from where he stands, else a pop flash 380 u ahead on his path.
- **Budget:** a team throws at most round(pro full-buy mean + 0.3) of each kind per round (T: 4 smokes, 6 flashes, 1 HE, 3 molotovs; CT: 4, 4, 3, 4), so it does not throw more than pros do on average.
- **Blinded:** a blinded player decides at once; fall back is allowed and gets +2.5, push −2, peek −3.
- **Urgent moves** walk through known fires: the T before the plant with < 12 s left, a retaking CT whose time is short, a forced plan.

**Reactive layer (per player).** Each player decides at 8 Hz, staggered by pid. He decides at once when he sees a new enemy, takes damage, finishes a peek or a teammate dies within 1000 u. Scores for the brain's seven intents (`hold, peek, push, fall_back, rotate, plant, defuse`) are added up, then turned into `intent_probs` with a softmax (temperature 1):

| Term | When | Score |
|---|---|---|
| Plan | the strategic layer's intent | +3.0 |
| Masks | peek needs a known threat not in sight (information < 6 s, < 1600 u) or a trade target; push needs a threat or a push plan; fall_back needs an unseen threat, a save or the plan, or (in an open duel) HP ≤ 25 against an enemy above 50, or being outnumbered in sight, or a T in the default spotted at > 900 u; rotate, plant and defuse only when planned | −∞ |
| Enemy in sight | hold | +1.2 + 1.5 logit(P_hold) |
| | push | +0.4·adv + 0.8 [enemy HP < 50] − 0.8 [defending] + 1.5 logit(P_peek) |
| | fall_back | +1.5 logit(1 − P_hold) + 1.2 [HP ≤ 30] − 0.3·adv |
| | rotate | −2.5 |
| Fresh unseen threat (< 4 s, < 1600 u) | hold | +1.2 [defending] or +0.4, + 1.2 logit(P_hold) + 0.8 [own AWP] |
| | peek | +0.3 + 1.5 logit(P_peek) − 0.8 [enemy AWP] − 0.6 [own AWP] + 0.4 [info < 1.5 s] |
| | peek, information value (info 1-6 s old, < 1200 u) | +2.0 (+0.8 for a T in the default); −2.5 within 4 s of the last peek |
| | push | +0.4·adv + 1.0 [enemy HP < 50] − 1.0 [defending] − 1.5 [HP ≤ 30] + 0.8 logit(P_peek) |
| | fall_back | +1.2 [HP ≤ 30] + 0.4·max(0, −adv) − 0.5 |
| | rotate | −1.5 within 900 u, else −0.3 |
| T in the default spotted at > 900 u | fall_back +2.0, hold −0.5 | |
| Trade: a teammate died < 1000 u away in the last 2.5 s, killer known, own HP ≥ 35 | peek +2.2, push +1.0, hold −0.5 | |
| CT retake impossible in time | fall_back +4, push −2, peek −2, defuse masked | |
| CT retake, own time is short (left < own travel + defuse + 4 s) | push +1.5, hold −1, fall_back −1 | |
| CT team chose to save | fall_back +4, push −2, peek −2 | |
| T, not planted, < 20 s left | push +1.0, hold −0.5 | |
| T after the plant, defuse heard or seen | push +2.0, peek +2.5, hold −1.5 | |

Definitions for the table:

- adv = own alive − enemies alive (scoreboard).
- defending = CT before the plant, or T after it.
- P_hold = duel(me still, enemy moving); the enemy's motion is observed if he is seen, otherwise assumed moving.
- P_peek = duel(me moving, enemy still).
- **duel()** combines the measured tables as independent log-odds: logit P = logit `by_hp[my HP][enemy HP]` + logit `by_weapon[mine_vs_theirs]` + logit `by_motion[...]` (`combat.json` `duels`). The enemy HP is 100 minus the damage the team dealt to him.

**Picking.** "Pick, don't average": one intent is drawn from the probabilities with the brain's seeded RNG. It is kept for 0.8 s (hold), 1.2 s (peek) or 1.0 s (others), plus U(0, 0.6) s, unless its probability falls below 0.2 or the plan forces it.

**Turning the intent into a body command:**

- hold: stay, or go to the hold spot, walking.
- peek: a peek spot against the threat. A wide swing when trading or healthy; a jiggle at HP ≤ 40 or against an AWP.
- push: go toward the threat or the plan goal; walk when an unseen enemy is within 900 u.
- fall_back: a cover spot 140-600 u away, out of LOS of all known threats and toward home.
- rotate, plant, defuse: the plan goal.

**Crosshair placement**, in order of preference:

1. a fresh threat from memory (< 3 s, < 1800 u): the **appearance point**, where he would first become visible on his nav path toward the player (path walked in 32 u steps from him, first point in static LOS from the eye at head height), recomputed when he moved > 100 u or after 0.5 s; else his position;
2. when the threat's information is older than 3 s, his appearance point stays the crosshair target (up to 8 s) as long as the team learns nothing new about the enemies, instead of the view swinging back to the hold angle on a timer;
3. when holding with a measured yaw (`*_hold_*` yaw field), the appearance points of the remembered enemies (< 8 s) and of the 6 most likely enemy spots within 2500 u, inside ±60° of the yaw; points within 6° are merged and the most likely one is held; else the most likely visible spot, else the measured yaw;
4. when moving, the most likely visible enemy point within 110° of the path direction (12 LOS tests).

The point is kept until there is a reason to change it (before this pass: re-drawn every 1.5-4 s with a 30% chance of taking the second point, and ± 8° random yaw offsets). The reasons are: the team learned something new about the enemies (a new sighting, sound or death in team memory; checked at most every 0.5 s), the point is no longer valid from where the player stands (out of the cone, behind him, closer than 250 u), or, when moving, 3 s since the last check. A new point replaces the current one only if it is at least 1.5× as likely (hysteresis). While waiting for his own info-play flash, a CT looks toward the spot he is about to take (the spot's measured yaw is meant for the spot and often faced a wall from where he waited).

Candidates are the enemy side's measured spots: for T `CT_hold_pre`; for CT the T positions at 20-75 s; after the plant the other side's `*_pos_post`. Remembered enemies are added with weight 3·exp(−age / 6 s). Appearance points depend only on geometry, so they are cached per (enemy cell, player position on a 32 u grid) while no smoke is active (included in the rule-brain cost below).

**Debug outputs.**

- `win_prob` = sigmoid(0.85·(alive difference) + (own HP − known enemy HP) / 250 ± 0.9 when planted ± 0.8 when < 25 s left and not planted). This is a heuristic, not learned.
- `survive` = 1 − exposure × (1 − P_duel), with exposure 0.7 in sight, 0.3 for a fresh threat within 1200 u, else 0.08.
- `enemy_belief`: each living enemy with information is a Gaussian around his last known position. The radius is 80 u + 180 u per second of age (capped at 900 u), weighted by his side's measured position heatmap for the phase. Enemies without information are spread over that heatmap. Cells without nav get no mass, and the map sums to 1.

### Learned brain adapter (`learnedbrain.js`)

- **Calls:** `brain.decide(world, memory, { sample: true, rng })` runs every 8 ticks per team (8 Hz), with T on ticks ≡ 0 and CT on ticks ≡ 4 (mod 8). So at most one forward pass runs per tick.
- **Mapping to the body:**
  - `move.dir_deg` / `mode` becomes a direct wish direction (the nav mesh slides it along walls) and the run, walk or crouch speed;
  - `look_yaw` becomes the crosshair-placement target;
  - `intent_pick` 'plant' or 'defuse' triggers the action when it is possible there (in a plant zone / within 62 u of the bomb).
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

Round i uses seed `seed + i`. The definitions mirror the pro measurements, so the numbers are directly comparable to `combat.json` and `heatmaps.json`.

```
{ version, kind: 'cs2bot-sim-summary', created, scenario, brains: {T, CT}, seed, rounds, smoke_model,
  perf: { ticks, ms_per_tick, wall_s, decide_ms },
  outcomes: { t_win, ct_win, reasons: {reason: share}, plant_rate, site_split: {A, B}, duration: {mean, p10..p90, n},
              plant_t: {p10..p90, n}, kills_per_round },
  deaths_per_round: { pre_plant: {T, CT}, post_plant: {T, CT} },
  rounds_list: [{ seed, winner, reason, duration, plant_site, plant_t, kills }],
  heatmaps: { grid: {nx:64, ny:64, cell_px:16}, maps: [{ key, group, label, n, values[4096] }] },
  kills: [[round, t, victim_team, vx, vy, ax, ay, weapon, hs, dist]], kills_columns: [...],
  engagement_dist: { bins, kills: {p10..p90, n, hist}, first_damage: {...} },
  reaction_ms: { p10..p90, n, given_aimed, given_flick, n_appearances, share_prefired,
                 share_fired_within_1_5s_given_not_prefired, samples[<=500] },
  time_to_aim_ms: { share_already_aimed_at_appearance, quantiles_when_not_already_aimed, share_not_aimed_within_1_5s },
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
  reference: { group, outcomes, deaths_per_round, reaction_ms, ..., intents_labelled,
               utility (same layout, from utility.json; blinded per flash from flash.per_flash[group]), behaviour (behaviour.json) } }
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
- **Intents:**
  - `declared`: the brains' picks, at 8 Hz.
  - `labelled`: the pro label rules of docs/BRAIN.md, applied to the simulated trajectories at 2 Hz. It uses true positions and smoke-aware LOS for the peek rule, so it is the like-for-like comparison with the pro label distribution.

Committed files:

| File | Content | Size |
|---|---|---|
| `web/data/sim/sim_rules.json` | 100 rounds of `full_round_rifles`, rules against rules, seeds 1-100 | 0.26 MB |
| `web/data/sim/sim_learned.json` | 4 rounds, learned against learned (smoke model) | 0.17 MB |
| `web/data/sim/sim_learnedT_vs_rulesCT.json` | 4 rounds, learned T against rule CT | 0.16 MB |
| `web/data/sim/pro_reference.json` | Pro round outcomes for `all` (799 rounds), `full_buy` (364) and `other` (435), from `tools/sim_pro_reference.py` | |

The pro deaths per round for full buys in the reference block (pre-plant T 3.02 / CT 2.42, post-plant T 0.55 / CT 0.70, 6.69 in total) were measured with the same round filter in a one-off run of the same loader code. They are hard-coded in `recorder.js` `proReference`.

## Pro utility (`web/data/stats/utility.json`)

Built by `python -m cs2bot.stats.build_utility` (30 s; per-match samples cached in `/home/user/cs2-data/processed/stats/utility/`) from the 40 annotated matches, 768 valid rounds (349 full buy). The method of each block is in its `notes`.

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

## Economy (`economy.js`, `match.js`, `web/data/stats/economy.json`)

The owner: "do the economy and buys the same way, measure it ... do everything that way." So the money rules come from the game files (checked against every round of the pro data), and every economic choice (the team's buy, each player's purchase, drops, saves, pickups) is drawn from a distribution fitted to what pros chose in the same situation. There is no hand-set buy threshold, weight or save rule.

```
/home/user/cs2-venv/bin/python -m cs2bot.stats.build_economy            # web/data/stats/economy.json (1 min; 2-3 min without the per-match caches)
/home/user/cs2-venv/bin/python tools/sim_pro_reference.py --economy-only  # the pro economy reference in pro_reference.json (1 min)
node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2 --out web/data/sim/sim_match.json   # 40 matches, 8-13 min
/home/user/cs2-venv/bin/python tools/sim_economy_figure.py                # docs/img/sim_economy.png
node tests/sim_economy.mjs [--quick]                                      # 10 tests (9 with --quick)
```

`match.js` plays a full match: buy phase → one round in the existing World (the round's scenario carries the bought loadouts) → rewards → next round, with the side swap and overtimes. `economy.js` holds the rules and the measured models; `attachRoundEconomy` adds the in-round part (saves, dropped guns and pickups, kill-award money) to every round, also single-scenario rounds (there the money features take the pro medians of full-buy rounds, `saves.defaults`). A match runs in Node and the browser and is deterministic per seed: round n of match s has the seed `1000 s + n + 1`, the buy phase of each team its own fork.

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
- **Saves** (`saves`): a discrete-time hazard. At every kill and at the plant, each living player who is not saving yet starts to save with P = logistic(side × bomb state, time left (round clock or C4), players alive on both sides, HP, the value of his primary, his money, his team's money, the loss bonus his team gets if it loses, the team's buy class). A pro "saved from" the first such point after which his team lost the round, he survived and dealt no more damage. Train: 232 save starts in 24,769 decision points (CT before the plant 137, CT after 66, T before 26, T after 3). Val / test AUC 0.80 / 0.81 (log-loss 0.023 / 0.031 against 0.026 / 0.035 for the base rate); the model over-predicts the rare events (13 / 19 starts against 31 / 28 predicted). The biggest weights: enemies alive (+0.89 per standard deviation), the value of his gun (+0.45), T before the plant (−0.80). A saving bot falls back: a T before the plant to a spot near T spawn, a T after the plant and a CT to `_saveSpot` (≥ 1,800 u from the bomb as his team knows it, away from the known enemies). This replaces the two hand-set save rules of the rule brain (`sigmoid(25 × (0.2 − retake odds))` for CTs, "≤ 2 Ts against ≥ 2 more CTs with < 30 s left" for Ts); they stay only for a context without `economy.json`.
- **Pickups** (`pickups`): a gun on the ground is a dead player's best gun (`mp_death_drop_gun 1`) at his death position, or a primary a living player lost (a swap). An opportunity is a living player entering 128 u (2-D, |dz| < 64) of a primary on the ground, at 8 Hz; he picks it up within 1 s with P = logistic(the category of what he holds (none, SMG / shotgun / MG / SSG 08, rifle, AWP / auto) and of the gun on the ground, the price difference, side, whether his side can buy it, players alive, round time, bomb planted). Val / test AUC 0.85 / 0.83, 115 / 71 pickups against 97 / 71 predicted; pros pick up 1.05 primaries per round. Shares on train: a player without a primary takes a rifle 56% of the time, a rifler takes another rifle 6% and an AWP 14%, an AWPer takes a rifle 7%. The radius is measured too: dropped guns fly, and at the pickup sample the picker is a median 95 u (88% within 128 u, 131 pickups) from the player_death position; the sim drops the gun at the death position and uses the same radius, so the measured P holds. A swap leaves the old primary where he stands; the new gun keeps its clip and reserve; holding it needs `DEPLOY_S`.

What a bot knows when it decides: own team's money and weapons, the scoreboard (score, enemies alive), the kill feed, the round outcome and the bomb as his team sees it (`world.bombView`). The enemy's money is never read; the team buy uses only what a pro can infer (`tests/sim_economy.mjs` checks both).

### Validation: 40 simulated matches against the 40 pro matches

`web/data/sim/sim_match.json`: 40 matches (seeds 1-40) between rule brains, 888 rounds, 503 s with 2 workers on the shared machine (0.17 ms per tick including the economy and the recorder). Pro: every round of the 40 annotated matches with the same definitions (`pro_reference.json` `economy`, `build_economy.pro_reference_from`); the Scorecard's **Economy** group has the same rows.

![Buy class mix by round, win rate by buy matchup: pro vs bots](img/sim_economy.png)

| Measure | Bots | Pro |
|---|---|---|
| Buy class, round 2 of a half, T (eco / force / full) | 19 / 16 / 65% | 29 / 18 / 54% |
| Buy class, round 2 of a half, CT | 39 / 26 / 35% | 26 / 23 / 51% |
| Buy class, round 3, T / CT | 6 / 19 / 75% · 8 / 18 / 75% | 6 / 18 / 76% · 12 / 14 / 74% |
| Buy class, rounds 4-12, T / CT | 5 / 8 / 88% · 6 / 5 / 89% | 10 / 7 / 83% · 7 / 7 / 86% |
| Eco against full: win rate | 23.1% (n 121) | 12.5% (n 152) |
| Force against full: win rate | 29.8% (n 141) | 30.1% (n 136) |
| Pistol round: T win | 65.0% (n 80) | 47.9% (n 73) |
| Pistol conversion (the pistol winner wins round 2) | 70.0% | 76.7% |
| Money at the buy start, p10 / p50 / p90 | $2,600 / 4,450 / 8,250 | $2,350 / 4,200 / 7,655 |
| Money left at freeze end, p10 / p50 / p90 | $100 / 1,450 / 5,300 | $50 / 1,200 / 4,900 |
| Team equipment value p50: eco / force / full | $3,825 / 10,175 / 24,000 | $3,050 / 10,900 / 26,350 |
| Survivors per lost round (saves), T / CT | 0.45 / 0.63 | 0.10 / 0.60 |
| Drops per force / full team-round | 0.44 | 0.53 |
| Weapon pickups per round | 0.69 | 1.04 |
| Kill awards per team-round | $974 | $968 |
| Rounds per match, mean (p10-p90); overtime | 22.2 (18-28); 12.5% of matches | 20.4 (17-23); n 35 |
| T win rate, first / second half | 53.8 / 57.6% | 49.6 / 51.2% |
| Full-buy rounds inside matches: T win / plant rate | 54.7% / 72.8% (n 545) | 50.8% / 56.9% |

With 80 team-rounds per bucket a share has a standard error of about 5 points (eco against full: 4 points).

Reading it:

- **Met:** the buy class mix from round 3 on (within 5 points per class on both sides), force against full (29.8% against 30.1%), the money at the buy start (8% off on the quantiles), CT saves (0.63 against 0.60 survivors per lost round), the kill awards per team-round (1% off), the full-buy equipment value within 8%, the full against full matchup by construction.
- **Round 2 is skewed by the pistol round.** The bots' Ts win 65% of pistol rounds (pros 48%: the known T-sided pistol round, `pistol_round` scenario 77.5%). So more CTs are broke in round 2 (39% eco against 26%) and more Ts buy full (65% against 54%). The team buy model gets these situations right on held-out pro rounds (val / test accuracy 86 / 92%); the input distribution is off, not the choice.
- **T survivors.** 0.45 Ts survive a lost round against 0.10 for pros. They are not measured T saves (pros start 29 T saves in 627 train rounds, and the bots' T saves are as rare: 2 in 56 rounds of a 3-match check). In the bots' lost T rounds the CTs defuse while Ts are still alive away from the bomb, and Ts that never reach a site live through time-outs. Both are round-behaviour gaps of the rule brain (Outcomes in "Known gaps"). They feed the economy: a T who survives keeps his rifle, so the next T eco carries more equipment ($3,825 against $3,050) and wins more often against a full buy (23% against 12.5%).
- **Spending.** Bots leave a little more money at freeze end (p50 $1,450 against $1,200) and their full buys are worth 9% less ($24,000 against $26,350): in a 6-match check 6% of the players in full-buy teams had no primary (pros 2.4%), while grenades (3.2 against 3.3 per player) and armor ($935 against $943 per player) match since the basket loadout fix.
- **Drops and pickups** are 17% and 34% below pro. The drop choice is calibrated on held-out pro rounds (79 / 63 predicted against 86 / 54 received), so the difference is in the situations (fewer bot players without a kept primary next to a rich teammate). Pickups need a gun on the ground within 128 u of a living player: bot rounds have fewer deaths in some phases and guns lie where their owner died rather than where they land.
- **Rounds per match** are 1.8 higher (22.2 against 20.4): two equally strong bot teams play closer matches than real teams of different strength.
- **Full buys inside matches** keep the single-round picture: T win 54.7% (single rounds 48.7%, pro 50.8%; 2.1 points standard error), plants 72.8% (75.0%, pro 56.9%); against `sim_rules.json`: kills per round 6.67 (6.56), reaction p50 344 ms (344 ms), already aimed 0.543 (0.535), deaths after the plant T 1.10 / CT 1.20 (1.13 / 1.18). The Scorecard lists the rest.

### Single rounds: the measured saves and pickups against the old rules

The in-round economy also runs in single scenarios: the measured save hazard replaces the rule brain's two hand-set save rules, and the measured pickups apply. "Before" = main `2f2513a` (with the measured aim), "after" = this branch; `full_round_rifles`, 300 rounds each (seeds 1-300, `--no-labels`), the same recorder. Pro = full-buy rounds.

| Measure | Before | After | Pro |
|---|---|---|---|
| T win | 49.7% | 48.7% | 50.8% |
| Plant rate | 69.3% | 75.0% | 56.9% |
| `ct_killed` / `t_killed` | 14.3 / 14.7% | 23.3 / 19.3% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 35.3 / 20.0 / 15.7% | 25.3 / 27.0 / 5.0% | 19.8 / 11.3 / 5.5% |
| Deaths per round before the plant, T / CT | 2.43 / 1.98 | 2.43 / 1.93 | 3.02 / 2.42 |
| Deaths per round after the plant, T / CT | 0.80 / 0.76 | 1.09 / 1.19 | 0.55 / 0.70 |
| Kills per round | 5.97 | 6.64 | 6.69 |
| Round duration p50 | 114 s | 108 s | 97.5 s |
| Reaction p50 / already aimed | 328 ms / 0.551 | 344 ms / 0.541 | 297 ms / 0.653 |
| Shots per kill | 28.1 | 27.4 | 17 |
| Heatmap r, mean of the 14 maps (CT post-plant) | 0.669 (0.44) | 0.678 (0.54) | |

A 300-round share has a standard error of about 2.9 points. Time-outs fell to the pro rate (15.7 → 5.0%, pro 5.5%) and elimination wins rose toward pro (29.0 → 42.6% of rounds, pro 63.4%): the old T rule hid every outnumbered T late in the round, and the old CT rule saved whole teams. With the measured hazard fewer players save, so more die after the plant (T 0.80 → 1.09, pro 0.55) and CTs defuse more (20 → 27%, pro 11%); the plant rate rose by 5.7 points (1.6 standard errors of the difference). Aim, reaction, reach and utility are unchanged within noise.

### Proxies and gaps of the economy

Proxies (no game-file or data source for the exact value):

- The pickup radius (128 u, |dz| < 64) and the 8 Hz check: chosen from the measured distance between the death position and the pickup, and used identically in the measurement and the sim. A dropped gun lies exactly where its owner died (no flight).
- Where a saving player goes: the existing hide spots of the rule brain (a random spot near T spawn for Ts before the plant, `_saveSpot` anchors ≥ 1,800 u from the bomb otherwise). The decision to save is measured; the place is not.
- The buy is instant at the start of the round: no movement in the buy time, no buying after freeze end, no buying by a player who drops a weapon and walks back. Decoys are bought (the pro baskets have them) and count in the equipment value, but are not simulated.
- One AWPer per team, drawn from the match seed and kept for the whole match (pros: the player who held the AWP most often in that half).
- CT default pistol: USP-S (the pros' loadout choice; the convar default is the P2000, same price).

Gaps:

- **Pistol round and T survivors** (see Validation): round-behaviour gaps of the rule brain that skew round 2, eco wins and the money left; the economic choices are right for the situations they get.
- **Drops**: 28% of pro drops are a weapon the giver kept from the last round (no money changes hands); the bots pay for every drop. Only primaries are dropped (no pistols, grenades or armor between teammates).
- **Team buy features** are the public facts a pro can infer from the scoreboard, kill feed and bomb; what pros see of the enemy's weapons during the round (saved rifles seen, an AWP spotted) is not a feature. The enemy-side features add 0.05 log-loss on test and nothing on val.
- **Saves**: decision points are kills and the plant only (as measured); a player who starts to save never stops saving. The hazard over-predicts the rare val / test starts (31 / 28 predicted against 13 / 19).
- **Shorthanded bonus** (`cash_team_bonus_shorthanded 1000`) and disconnect rules are not modelled (always 5 v 5). A team kill (a stray bullet or a grenade) costs $300.
- **Rounds per match**: the two teams are the same bots, so matches are closer than pro matches; there is no team strength or momentum.

## Results: rule brain on `full_round_rifles`

`sim_rules.json` is the committed 100-round run (seeds 1-100, intent labels on). A 100-round win rate has a standard error of about 5 points, so each before/after comparison uses more rounds: 300 rounds for the aim pass (seeds 1-100 and 20001-20200) and for the behaviour pass (seeds 1-300), and 1,200 rounds (seeds 20001-21200, `--no-labels`) for the earlier pass (main `5b5a62e` against its result; there the code before that pass gave a T win rate of 56.1 ± 1.4%, and the 51% of the earlier `sim_rules.json` was a favourable draw of seeds 1-100). The comparison group is the pro **full-buy** rounds (both teams with at least 4 players with armor and a rifle or sniper); pro durations and plant times are live time, so they include tactical pauses (17% of full-buy rounds last more than 120 s).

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

Left: every recorded pro shot with an enemy within 10° replayed through `ballistics.js` (dashed) against what happened (solid). Middle: the angle between the crosshair and the enemy's head at the first shot of an engagement, pro and bot, by distance. Right: rifle hit rate by bullet of the trigger pull.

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

Other scenarios, 40 rounds each with the rule brain on both sides (seeds 1-40):

| Scenario | Result |
|---|---|
| `long_a_duel` | T 40.0%; CT (holder) 60.0% |
| `mid_control` | T 47.5%; plant 42.5% |
| `pistol_round` | T 77.5% against 49% in the pro 'other' rounds (plants 92.5%); the scenario has no flashes, HE or molotovs |
| `b_retake_2v3` | T 97.5%: with the measured save hazard the CTs retake (and die) in most rounds (`ct_killed` 90%); with the old team save rule they saved in most rounds |
| `ten_hp_corner` | T 92.5% |

(Seeds 1-40 on the merged code with the measured aim and the economy's measured saves; each scenario that starts mid-round draws one save decision at its start.)

![10 HP in a corner](img/sim_ten_hp.png)

**"10 HP in a corner: hold, peek or fall back?"** (`ten_hp_corner`). The CT now places his crosshair on the appearance point of the Ts he heard, so 0.125 s into the scenario he already sees one of them in all 50 seeds (before this pass he faced along the wall and saw nobody at the start). With an enemy in sight and 10 HP against 100, fall back is open and the duel odds dominate:

- in seed 2 (the image, made with the old hand-set team save rule, before the measured save hazard of "Economy") his thoughts are fall back 1.00 (the team had decided to save: retake odds 0.21, P(save) = sigmoid(25 × (0.2 − 0.21)) ≈ 0.44), survive 0.82;
- when the team does not save, a typical start is fall back 0.81, hold 0.19, survive 0.57 (in-sight exposure);
- over 50 seeds his first pick is fall back in 42 and hold in 8; he survives in 1 (by defusing); the rounds end with an explosion (39), the elimination of both CTs (10) or a defuse (1).

The image also shows the CT team's enemy belief from memory, centred on where the Ts were heard. In seed 2 a T clears the corner and wins the duel.

**Learned brain (smoke model)**, 4 rounds with both teams learned (`sim_learned.json`):

- The bots walk real corridors, stay on the mesh (0 stuck episodes) and hold; they throw no grenades (the learned brain has no grenade output).
- Their labelled intents (hold 67%, rotate 25%, fall_back 4%) are close to the pro distribution.
- They do not execute: 4 of 4 rounds end with `time_ran_out` and there are no plants. This is expected from the smoke-test model (docs/BRAIN.md).
- Learned T against rule CT (`sim_learnedT_vs_rulesCT.json`): 4 of 4 rounds end with `time_ran_out`.
- Retrain and re-run `node tools/simulate.mjs --brainT learned --brainCT learned --rounds 4 --seed 1` after the full training.

**Performance** (Node 22, this machine):

| Brains | Cost |
|---|---|
| Rules, 10 bots | 0.23 ms per tick with the traced bullets and the aim controller against 0.21 for main `c1c6eec`, measured side by side (10 rounds, seeds 500-509, `--no-labels`, the runner with its recorder, on a machine shared with other jobs, load about 4); `tests/sim_engine.mjs` measures 0.18 ms/tick at that load (target < 0.5 ms) |
| Learned, both teams | 3.2-3.5 ms per tick; `decide()` 12-13 ms per call |
| Learned T, rule CT | 1.7-1.9 ms per tick |

Loading the context (assets, LOS BVH, nav, spots, `utility.json`) takes about 300 ms.

## Tests (`node tests/sim_engine.mjs [--quick]`)

There are 21 tests, all passing:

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
12. Determinism: the same seed gives the same event log and positions; another seed differs; the compared round contains smokes, flashes, HE and molotovs.
13. No wallhack, grenades included (see Perception).
14. Grenade reactions, parameters: `DEFAULT_REACTIONS` equals `behaviour.json` (flash, thrower and dodge fits); the lognormal draws have the fitted median within 10%; the sim's arc and the recorder's (pro) reconstruction are the same and end at the detonation point.
15. No turn for a flash the player cannot perceive: an enemy flash thrown from behind him to points behind him or out of his view never enters his frustum, and a flash he sees in flight whose pop point is hidden behind a wall cannot blind him; in both cases his yaw stays within 1°.
16. Seen in flight: with a 0.2 s delay he watches the flash until the lead time, is 120° off at the pop (blind 0.89 s) and back within 20° of his angle 0.28 s after the pop; with a delay longer than the flight he does not turn and is flashed for more than 4 s.
17. The thrower: he turns from his own flash at the lead time even with a 5 s reaction delay (no perception delay); with a tolerance above the blind he keeps watching; with no LOS to the pop he never turns, even with a negative tolerance; when the brain's look target swings into the known flash 0.3 s before the pop he holds his view away and is not flashed.
18. Molotov step: a CT facing an incoming molotov that lands 120 u from him steps more than 60 u away before it lands; facing away (cannot see it) he does not move.
19. Stability: rule-brain CTs holding their spot (9 holders over 3 seeds, 10 s each with nothing in sight) make at most 3 yaw reversals, no back-and-forth steps and drift less than 40 u (pros: 0.25 yaw reversals per calm second).
20. Every scenario loads, runs 15 s and returns renderer-ready state (with `molotovs` and `flashes`), belief maps that sum to 1, and intent probabilities that sum to 1.
21. Performance.

**Aim and ballistics** (`node tests/sim_aim.mjs`, 8 tests):

1. Hitboxes: standing / crouched heights (top of the head 72.8 / 54.8, feet at 0), every capsule keeps its cited CS2 surface area, yaw rotates the body about z.
2. Rays: at head height the head is hit, from the front at chest height the arm (rifle pose), from behind the chest / stomach / leg; beside or above the body nothing; a crouched target's head is 18 lower; the nearer of two players is hit; the shooter never hits himself.
3. Spread: the inaccuracy of AK-47, M4A4, USP-S and AWP standing / crouching / running equals the weapons.vdata values, and the mean radius of 20,000 draws is inaccuracy / 2 (± 2%); no movement inaccuracy below 34% of the max speed; scoped AWP < 0.2 × unscoped.
4. Recoil: over an AK spray the kick grows (no punch on the first bullet, > 3° after 10), the fire penalty accumulates bullet by bullet, and 1 s later punch, penalty and recoil index have recovered.
5. Walls: T spawn → CT spawn is blocked by the map, the same shot without the map hits; Long A is open.
6. Pro shots: the example shots of `aim.json` (a rifle headshot, chest and leg hits, three clear misses) are reproduced by `traceShot` with the recorded view and the rebuilt weapon state (P(hit) ≥ 0.8 with the recorded hitgroup most likely, or ≤ 0.2 for misses); the annotated-visible calibration is within 15%.
7. Aim controller: the mean flick gain at 20° and the median flick duration follow `aim.json`; the crosshair path starts at the offset and the flick ends at (0.871 − 0.09) × D; the pre-aimed adjustment has the measured gain.
8. Simulator: `combat.js` has no hit-chance or hitgroup draw; the same seed gives the same shots, hits and hurts; every bullet hurt carries a hitbox hitgroup.

**Economy and matches** (`node tests/sim_economy.mjs [--quick]`, 10 tests, 9 with `--quick`):

1. Round rewards by reason (3,250 / 3,500), + $600 for Ts after a defuse, nothing for Ts alive at the time-out, + $50 per dead T for CTs.
2. The loss bonus ladder 1,900 / 2,400 / 2,900 / 3,400 / 3,400 after a half start, one step down per win (3,400, W, W → 2,400), the pistol-round loser after a won pistol round gets 1,400.
3. Kill awards per weapon (AK-47 300, AWP 100, MP9 600, Nova 900, knife 1,500, HE 300, ...), − $300 for a team kill, plant and defuse $300, money never above $16,000.
4. Match flow: halftime money reset to $800 and side swap at round 13 with a pistol round, overtime at 12-12 with $12,500, no swap at the start of an overtime and a swap in its middle, the end rules (13 in regulation, 16 / 19 in overtimes, 15-15 goes on).
5. Buy model, 2,000 player buys in random situations: never spends money the player does not have (money before − spent = money after ≥ 0), grenade limits, armor ≤ 100, no T kit, each side's buy menu, pistol rounds spend ≤ $800 and buy no primary; drops and AWPs happen.
6. No wallhack in the buy: the enemy's real money and hidden weapons do not change the team's features, probabilities or purchases; the public facts (loss streak, last round) do.
7. The save features read only the own team, the scoreboard, the bomb as the team sees it and the clock (moving, hurting and re-arming the hidden enemies changes nothing); a mid-round scenario draws once at its start, a round from t = 0 draws nothing before the first kill.
8. Pickups: a pistol-only T takes a dropped M4A1-S far more often than an AK holder (29 / 40 against 8 / 40), the picked gun keeps its clip and reserve, recorded pros never pick up.
9. Determinism: the same match seed gives the same rounds, money and buys, another seed differs; money after the round = money at freeze end + rewards, capped.
10. A whole match finishes (first to 13 or an overtime winner) in reasonable time, money stays in 0-16,000, pistol rounds at rounds 1 and 13, sides swapped at 13.

**Browser check** (`NODE_PATH=/opt/node22/lib/node_modules node tests/sim_browser.mjs`): the core runs in headless Chromium from a static server. It loads the assets over HTTP (270 ms), runs 40 s of a rule-brain round (0.14 ms per tick), draws the state with `render.js`, switches T to the learned brain mid-round (1.9 ms per tick) and checks the belief map and intents. It fails on any console or page error.

## Known gaps

- **Outcomes:** the Ts plant too often (67-72% against 57%) and lose too few players before the plant (2.4-2.5 against 3.0), so elimination wins are too rare (`t_killed` 13-15% against 32%) and bomb outcomes and time-outs too frequent (time ran out 15-18% against 5.5%, up from 5-7% with the hit table: fights last longer, see the aim gaps). The first 20 s are too quiet, trades are rare. T win 48% on the committed seeds, 50.0 ± 2.9% on 300 rounds.
- **Pistol round:** T-sided: 77.5% in the `pistol_round` scenario (its loadout has no flashes, HE or molotovs) and 65% in simulated matches with the measured pistol-round buys, against 48-49% for pros.
- **Economy:** see "Economy", Validation and "Proxies and gaps of the economy": T survivors of lost rounds (0.45 against 0.10), eco wins against full buys (23% against 12.5%), drops and pickups below pro, closer matches than pros.
- **Grenades:**
  - A grenade flies on a ballistic arc to its landing point, but the landing point is still chosen, not thrown: the measured lineup point (with the measured scatter) or a point in line of sight. Bounces and wall throws are not simulated, so an arc can pass through geometry. Lineups need the thrower near the measured release point.
  - Proxies without a file or data source: the 0.5 s throw preparation, the direct-throw scatter, the fire spread speed, the linear flash fade with the 0.7 blind threshold and the 1.2 s minimum, the chest-only × 0.15 partial flash, the throw sound radius (1100 u), the 125 u extinguish radius taken from the measured 50% point.
  - Flashes reach about half as many enemies as pro flashes (0.35-0.42 against 0.74-0.87 per flash, see Results); their blind durations now match. Smokes and flashes are thrown less than by pros (no flash-peeks, few mid-round smokes). Decoys are not simulated. Fire does not block vision.
  - Grenades in flight are in `w.nades.renderState().projectiles`, but `sim.state()` (`index.js`, being changed in parallel) does not pass them on yet, so the Sandbox does not draw them; the stills do.
  - The learned brain throws no grenades.
- **Grenade reactions:**
  - Pro enemies who never had the reconstructed projectile in view still turned away 76% of the time (n 267, placebo 7%). This holds at every distance from the thrower (71-89% between 0 and 2,500 u), so the throw sound alone does not explain it. The likely cause is that real flashes bounce off walls into view where the no-bounce arc stays hidden. The bots have no such channel, so enemies turn only when they see the arc. The "never" bin of the curve is not like for like either: a player who turns away before the projectile comes into view never sees it.
  - The call channel pools all teammates. Pro teammates who watched the throw turn away 39% of the time and those who did not see it 85%; the bots turn 66% and 82%.
  - The reaction-delay distribution is wide (σ 1.49). The fit is too flat for flashes seen 1.25 s or more (0.47 fitted against 0.59 observed, n 59). The thrower fit predicts 73.5%, the bots turn 83% (n 396): the bots' view after the throw differs from the pros' view at the release, where the pro predicted blind was measured.
  - The molotov / HE step is a straight line away from the landing point, without a path search, and there is no crouch or jump.
- **Movement and view:** the bots are calmer than pros, not wigglier. They stand still 65% of the time against 20%, reverse their view 0.09 against 0.25 times per calm second, reverse their steps 0.035 against 0.29 times per moving second, and make 6.6 against 10.9 big turns per minute. The biggest missing cause is turns to heard enemies (about 1.9 against 4.7 per minute). As a result, bots in reach of an HE are moving 25-31% of the time against 56%, and CT HE damage is 39 against 22 per round.
- **No wallbangs:** penetration is out of scope: a wall or box stops every bullet. HE needs LOS from the explosion to the body centre.
- **Aim and ballistics** (measured mechanism; validation in Results and "Ballistics validation"):
  - **Trigger on target.** The first-shot crosshair error is 1.1-1.6× the pros' (median 2.50° against 1.73°; already aimed 1.63° against 1.29°; at 1,000-1,500 u 1.63° against 1.08°). Pros fire their first shot closer to the head than their own tracking noise and pre-aimed scatter would put it: the trigger is pulled when the crosshair is on the target, while the bot fires at the measured time wherever the crosshair is. Mechanism to add: measure in `aim.json` the trigger hazard as a function of the crosshair error in units at the target (first shots per tick at error e over the ticks spent at e during the ready window, already-aimed and post-flick appearances), and let the body pull the trigger on each tick with that relative rate once the measured decision time has come; refit the decision-time distribution so that the realized reaction keeps matching.
  - **Headshots.** 39-40% of rifle kills are headshots (pro 54%), 13% of rifle hurts are on the head (pro 20.6% of all hurts, 12.7% of the hurts the replay can explain). 20% of the pros' gun hurts (39% of them heads) come from shots with no enemy within 10° of the recorded 64 Hz view: flick shots whose sub-tick view is not recorded, and very close targets. No model on the recorded view reproduces them yet; a sub-tick flick model (the shot fired during the flick at the moment the crosshair crosses the head, measured from the hurt positions of those shots) would be the next step.
  - **Consequences:** 27-28 shots per kill against 17 (rifles 19.5), TTK p50 0.44 against 0.30 s, kills per round 5.9-6.0 against 6.7, reaction p50 328-333 against 297 ms (flick 391 against 359: the joint pro timing sample is from detected flicks, which are slower than the 27% of flick-needed pro appearances without a detected submovement).
  - **Proxies in the ballistics:** hitbox radii, centres and axes (areas are cited, the pose is not; the arms are hit 2× too often and the stomach 0.5× in the replay), the CS:GO recoil constants and recoil-table generator (axis scales fitted), the movement-inaccuracy exponent 0.25, the recoil index relaxation, the eye heights. Snipers are 3× too hard in the replay (scope state at the shot; no AWPs in the simulated rounds); pistols 1.3× too easy, SMGs 0.8×.
  - **Proxies in the controller:** the quantile functions' tails (0.6 × p10 and p90 + (p90 − p75)) beyond the measured p10-p90; the OU noise is isotropic (pros' vertical noise is 85-90% of the horizontal); the flick endpoint scatter is in degrees pooled over distances (the pre-aimed scatter is in units); the 'already turning' case uses the bot's idle spring velocity.
  - **Not modelled:** tagging (slowdown on hit), jumping and air inaccuracy in the sim (the body never jumps), crouch-spraying (the body never ducks to shoot), the Glock / FAMAS burst modes, shotguns' pellets (one bullet per shot).
- **Unverified proxies:** reload and deploy times, the defuse range (62 u), the smoke flight time and the bomb pickup radius have no game-file source.
- **Jumps:** players walk rises up to 36 u. Bigger rises (≤ 66 u) and gaps (≤ 200 u) are taken only as planned hops without a jump arc or its time cost. Ladders do not exist on Dust2.
- **Sound:** hearing is exact (no direction error, as in the brain's knowledge rules). The plant, defuse and throw sounds use the step radius (1100 u).
- **Body:** already aimed at appearance 0.55-0.56 against 0.65: holders are aimed at 72-82% of their appearances, moving players at about 45% (they aim at the most likely visible enemy spot, not at corners about to open). Time to aim p50 188 ms against 281 ms. Rifle taps are below the pro share (21-22% against 34%). Still hand-set or calibrated in the engagement path: the spray tail after a kill (2 bullets + 1 with P 0.5), the counter-strafe skip chance, the tap / burst / spray shares by distance (`combat.json` burst table), the ADAD strafe chance between pulls. Measured replacements: the spray tail = the measured reaction delay to a kill or loss of sight × the cycle time; the counter-strafe = the measured time from the stop input to the shot (the speed at the shot then emerges from friction); the pull length = keep firing while the traced crosshair + recoil stays within the target and stop after the measured reaction to a kill / loss; the strafes = the measured strafe timing of pros between pulls (`speeds`, view and velocity reversals).
- **Rule brain:** peeks and pushes are rarer than in the pro labels (1.8% and 3.1% against 4.7% and 4.6%). There is no jump-peek, boost, fake or mid-round call beyond rotations and the regroup.
- **Heuristic outputs:** `win_prob`, `survive` and the retake odds are heuristics, not learned.
- **Learned brain:** the model is a smoke test, so its decisions are weak.
- **Belief maps:** the rule-brain belief map is for display only; the rule brain does not use it to decide.
