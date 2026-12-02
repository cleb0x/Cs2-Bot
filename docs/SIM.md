# Simulator

A deterministic 64 Hz top-down Dust2 simulator in which bots play full rounds with only the knowledge their team could have. Everything they do is built from measured pro numbers (`combat.json`, `heatmaps.json`, `utility.json`, `aim.json`), the game files (`weapons.json`, `constants.json`, CS2 convars) and the map pack (`nav.json`, `geometry.bin`, `map.json`). Smokes, flashbangs, HE grenades and molotovs / incendiaries are simulated. Bullets are traced from the crosshair against CS2-like hitboxes and the map (`ballistics.js`); the crosshair moves by a controller measured from the pros' view angles (`aim.js`). It has two brains: the **Pro-stats rule brain** (the default) and the **learned brain** (the smoke-test model of `docs/BRAIN.md`). The simulator core is pure ES modules with no DOM, so it runs both in the browser and in Node 22. The Sandbox UI is built on top of the API below; there is no UI tab in this part.

```
node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --seed 1 --out web/data/sim/sim_rules.json   # 75 s
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT learned \
    --out web/data/sim/sim_learned.json                                          # 95 s
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT rules \
    --out web/data/sim/sim_learnedT_vs_rulesCT.json                              # 55 s
node tests/sim_engine.mjs                                                         # 15 tests, about 14 s
node tests/sim_aim.mjs                                                            # 8 aim / ballistics tests, about 2 s
/home/user/cs2-venv/bin/python -m cs2bot.stats.build_aim                         # web/data/stats/aim.json (90 s from the cache, 4 min cold)
node tools/aim_ballistics.mjs --recoil-check                                      # recoil axis grid on pro sprays (--fit: replay settings and hitbox search, 4 min)
/home/user/cs2-venv/bin/python tools/aim_figure.py                               # docs/img/sim_aim_calibration.png
NODE_PATH=/opt/node22/lib/node_modules node tests/sim_browser.mjs                # the core in headless Chromium
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario full_round_rifles --seed 7 \
    --times 12.9,31.1,70.5,109.6 --trail 12 --out docs/img/sim_round.png          # radar stills
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario full_round_rifles --seed 8 \
    --times 12.6,30.7,35.6,66.8 --trail 12 --out docs/img/sim_round_b.png
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario ten_hp_corner --seed 2 \
    --times 85.1,87,92 --belief CT --thoughts 5 --zoom 650,2330,2.6 --trail 6 --out docs/img/sim_ten_hp.png \
    --title "10 HP in a corner (ten_hp_corner, seed 2): the CT's intent probabilities (thoughts) and the CT team's enemy belief from memory only"
/home/user/cs2-venv/bin/python tools/sim_pro_reference.py                        # web/data/sim/pro_reference.json (3 min)
/home/user/cs2-venv/bin/python -m cs2bot.stats.build_utility                     # web/data/stats/utility.json (30 s)
node tools/sim_compare.mjs web/data/sim/sim_rules.json                           # realism targets + heatmap correlations
node tools/sim_timeline.mjs web/data/sim/sim_rules.json                          # deaths by phase, alive at the plant vs pros
```

![A simulated round with an A execute](img/sim_round.png)

The figure shows a full round between two rule brains (`full_round_rifles`, seed 7, plan "A short"). Lines are each player's last 12 s, dashes are the planned nav paths, x marks deaths, the labels are the current intents; fires are orange discs, smokes grey discs, a flash pop a white glow, and a white ring marks a flashed player:

- 12.9 s: default utility from the measured lineups: the CT incendiary in upper tunnel (10.8 s), the T molotov on catwalk (11.3 s) and the CT flash over Long (12.8 s) for the Long CT's info play.
- 31.1 s: the A short execute: smokes on CT spawn and under A, two T molotovs on ExtendedA, a CT incendiary on short stairs, and a T flash that has just blinded the CT under A for 3.3 s (white ring; the CT next to him, facing away, gets a 1 s back-flash).
- 70.5 s: the plant on A after a long fight (3 v 1).
- 109.6 s: just before the explosion.

![A simulated round with a B execute](img/sim_round_b.png)

The second round (seed 8, "B rush") starts with CT utility on the T approaches (incendiaries in upper and lower tunnel, HE on Long doors and upper tunnel), then a B rush with T molotovs on the B site and smokes on B doors (30.7 s), a T flash that blinds the B anchor for 3 s (35.6 s), the plant at 48 s and a CT retake that ends with the defuse (66.8 s).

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
| `tools/simulate.mjs` | Headless runner |
| `tools/sim_stills.mjs` | Radar stills (Node simulation, drawn by `render.js` in headless Chromium) |
| `tools/sim_pro_reference.py` | Pro round outcomes per buy type, written to `web/data/sim/pro_reference.json` |
| `cs2bot/stats/build_utility.py` | Pro grenade usage and grenade rules measured from the 40 annotated matches, written to `web/data/stats/utility.json` |
| `cs2bot/stats/build_aim.py`, `aim_measure.py` | The pros' aim mechanism measured from the 64 Hz view angles of the 40 annotated matches, written to `web/data/stats/aim.json`; runs `tools/aim_ballistics.mjs` |
| `tools/aim_ballistics.mjs` | Replays every recorded pro gun shot through `ballistics.js` (Monte Carlo over the spread) and compares with the recorded `player_hurt`; the result is the `ballistics` block of `aim.json` |
| `tools/aim_figure.py` | `docs/img/sim_aim_calibration.png` (ballistic calibration, crosshair error at the first shot, hit rate by bullet) |
| `tools/sim_compare.mjs`, `tools/sim_timeline.mjs` | Realism targets of runner summaries (outcomes, reach, reaction, pulls, heatmap correlations); deaths by phase and alive counts at the plant against pro numbers |

**Tick order** (`World.step`, dt = 1/64 s):

1. Smokes pop and expire; a smoke that pops on a fire starts putting it out.
2. Grenades: releases of throws in progress, flash / HE / molotov detonations, fire damage and expiry, fire knowledge.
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
10. Recorder hooks run.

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
| Flight | Flash and HE detonate 1.61 / 1.62 s after the release; a molotov lands after min(2, 0.7 + d / 1050) s; smokes unchanged | Measured: detonation − last tick holding the grenade, p50 1.61 / 1.62 / 1.67 s (n 5,048 / 2,335 / 3,327; molotov fitted at the median throw distance 1,015 u); `molotov_throw_detonate_time 2` |
| Landing | A lineup lands at its measured centre with the measured scatter (Rayleigh sigma = cluster spread / 1.18); a direct throw scatters 60 u + 6% of the distance | Spread: `utility.json` lineups; direct-throw scatter: **proxy** |
| Flash blindness | dur = 5.355 × band × (1 − d / 3000) s, band 1 / 0.7 / 0.4 / 0.2 for cos(view, flash) ≥ 0.6 / 0.3 / 0 / below; d from the eye; needs LOS from the flash to the eye (static geometry and smokes), else × 0.15 if the chest is visible, else nothing. Everyone in range, teammates and the thrower included. | Median fit of 2,099 pro `player_blind` events (`utility.json` `flash.fit`): 60% of the events lie within 2% of the formula; 20% are at 0.1-0.25 × (partly hidden flashes, hence the × 0.15 proxy for chest-only visibility) |
| Blind | The player sees nobody (seen pairs dropped) while the remaining time is > 30% of the total, i.e. flash amount ≥ 0.7, and only after a full flash (≥ 1.2 s); `flash` (remaining s) and flag 64 are set in the state | 0.7 = `sv_flashed_amount_for_blind_kill`; linear fade and the 1.2 s minimum are **proxies** |
| HE | raw = 99 × exp(−d² / (2 × (350 / 3)²)), d from the explosion to the body centre (feet + 36), needs static LOS; with armor 60% of raw goes to health and 40% to armor until the armor is gone; teammates × 0.85, self × 1 | `weapons.vdata` damage 99, range 350, armor ratio 1.2 (× 0.5 = 0.6); Gaussian falloff with sigma = radius / 3 as the C4. Checked on 1,203 pro HE hurts: rmse 5.99 HP (free fit A 96.2, sigma 112.5: rmse 5.34); armor share of raw p50 0.398 (n 640); `ff_damage_reduction_grenade 0.85`, `..._self 1` |
| Fire | Lifetime 7 s (molotov) / 5.5 s (incendiary); one damage tick every 0.2 s while inside, ramping 1, 2, ... 8 HP per tick (40 HP/s), armor ignored; outside, the ramp falls back by 1 per tick; teammates × 0.85 | `inferno_flame_lifetime 7`, `inferno_flame_lifetime_incendiary 5.5`, `inferno_damage 40`, `inferno_damage_timer 0.2`. Measured: durations p50 7.02 / 5.50 s (n 1,577 / 1,745), 2,233 burn hurts every 13 ticks with 0 armor damage, first hit after ≥ 2 s outside is 1 HP in 308 of 544 cases, 8 HP steady |
| Fire area | Radius 206 u (T) / 170 u (CT) around the landing point projected on the nav mesh, 80% of it at the start growing to 100% in 1.5 s; z within 90 u | Measured p90 distance of burn hurts from the origin (T 206, CT 170 u), p90 175 / 161 u in the first 0.5 s. Spread speed: **proxy** fitted to these numbers (`inferno_max_range 150` / `_ct 110` are the flame spread ranges) |
| Extinguish | A smoke popping within 125 u (2-D) of a fire's origin puts it out after 0.28 s; a molotov that lands inside a smoke goes out at once | Measured: of smokes that popped on a burning fire, 79% put it out within 100 u, 50% at 100-150 u, 3% at 150-200 u; delay p50 0.28 s (n 266). In-smoke landing: CS rule |
| Avoidance | Players perceive a molotov / HE about to land in reach 0.8 s before (line of sight to the landing point or within 600 u, or own team) and step away with P 0.75 (0.3 while fighting); enemies who see a flash in front of them coming or heard the throw turn 110° away and step back with P 0.7 at 0.9 s before the pop; the thrower's team (call) keeps or turns its view at least 110° away from it with P 0.85 at 0.45 s, wherever it faces | **Proxies**, chances calibrated so grenade damage and blinds per round come close to `utility.json` (see Results). Note: the blind target they were calibrated to was wrong (see the Results correction). |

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
- Without a target the crosshair moves with a critically damped spring (ω = 15 rad/s, up to 540°/s) toward the brain's look target; a 30° change is within 5° after about 0.22 s. Turning away from a flash uses ω = 22 rad/s (900°/s). (Idle looking belongs to the behaviour part.)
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
- **T save:** not planted, < 30 s left, ≤ 2 Ts against ≥ 2 more CTs. The Ts hide toward T spawn and hold fire unless shot.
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
    - decided by the team whenever the alive counts change, with P(save) = sigmoid(25 × (0.2 − odds));
    - odds = sigmoid(1.2 × (eff_us − eff_them) − 0.5), with eff = Σ(0.25 + 0.75 × HP / 100) and the enemy HP as known to the team;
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
2. when holding with a measured yaw (`*_hold_*` yaw field), the appearance points of the remembered enemies (< 8 s) and of the 6 most likely enemy spots within 2500 u, inside ±60° of the yaw; points within 6° are merged and the most likely one is held (the second with P 0.3), re-chosen every 1.5-4 s; else the most likely visible spot, else the measured yaw ± 8°;
3. when moving, the most likely visible enemy point within 110° of the path direction (12 LOS tests), kept for up to 1.6 s while it stays in front and farther than 250 u.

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
             teammates_blinded_per_flash: { T, CT }, enemy_blind_s: {p10..p90, n}, team_blind_s: {...},
             he_enemy_damage_per_round: { T, CT }, fire_enemy_damage_per_round: { T, CT } },
  reference: { group, outcomes, deaths_per_round, reaction_ms, ..., intents_labelled, utility (same layout, from utility.json) } }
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

## Results: rule brain on `full_round_rifles`

`sim_rules.json` is the committed 100-round run (seeds 1-100, intent labels on). A 100-round win rate has a standard error of about 5 points, so each before/after comparison also uses more rounds of the code before and after the pass: 300 rounds for the aim pass (seeds 1-100 and 20001-20200), 1,200 rounds (seeds 20001-21200, `--no-labels`) for the earlier pass, where the code before it (main `5b5a62e`) gave a T win rate of 56.1 ± 1.4% (the 51% of its `sim_rules.json` was a favourable draw of seeds 1-100). The comparison group is the pro **full-buy** rounds (both teams with at least 4 players with armor and a rifle or sniper); pro durations and plant times are live time, so they include tactical pauses (17% of full-buy rounds last more than 120 s).

### Aim and ballistics pass: before / after

"Before" = main `7b36549` (hit-probability table, drawn hitgroups, Fitts flick with a tracking spring); "after" = this branch (measured aim controller, traced bullets). Values are 100 rounds (seeds 1-100) · 300 rounds (seeds 1-100 and 20001-20200 pooled; the 200 extra with `--no-labels`). On 300 rounds a win rate has a standard error of about 2.9 points. Pro = full-buy rounds (outcomes) or all rounds (`combat.json`, `aim.json`).

| Measure | Before | After | Pro |
|---|---|---|---|
| T win | 54.0 · 58.0% | 50.0 · 54.7% | 50.8% |
| Plant rate | 78.0 · 79.3% | 72.0 · 70.3% | 56.9% |
| `ct_killed` / `t_killed` | 13 / 13 · 17.3 / 14.7% | 13 / 10 · 15.7 / 11.3% | 31.0 / 32.4% |
| `bomb_exploded` / `bomb_defused` / `time_ran_out` | 41 / 24 / 9 · 40.7 / 21.3 / 6.0% | 37 / 24 / 16 · 39.0 / 16.3 / 17.7% | 19.8 / 11.3 / 5.5% |
| Kills per round | 6.25 · 6.31 | 5.97 · 5.87 | 6.69 |
| Deaths per round before the plant, T / CT | 2.38 / 2.22 · 2.29 / 2.28 | 2.32 / 2.02 · 2.24 / 2.01 | 3.02 / 2.42 |
| Shots per kill | 15.1 · 15.0 | 32.1 · 31.5 | 16.7 (all rounds; rifles 19.5) |
| Rifle headshot kills | 58.4 · 57.2% | 38.0 · 38.3% | 54.0% |
| Head share of rifle bullet hurts | (drawn: 20.6%) | 12.1% (300 rounds) | 20.6% of all hurts; 12.7% of the hits the replay can see |
| Rifle P(hit), standing, 0-500 / 500-1000 / 1000-1500 / 1500-2000 u | 29.6 / 30.2 / 23.6 / 16.4% · 31.2 / 29.1 / 22.8 / 17.5% | 30.6 / 17.4 / 12.5 / 12.0% · 29.7 / 17.1 / 13.5 / 10.8% | 28.1 / 26.1 / 21.4 / 18.8% |
| Rifle P(hit), moving, 0-500 / 500-1000 / 1000-1500 u | 16.1 / 12.1 / 6.6% · 16.9 / 11.3 / 7.5% | 17.8 / 7.9 / 1.8% · 18.8 / 6.4 / 3.1% | 15.7 / 10.0 / 8.1% |
| Rifle P(hit) overall (target within 10° of the crosshair) | 25.1 · 25.2% | 16.9 · 17.1% | 22.5% |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 125 / 203 / 313 / 484 / 719 · 135 / 208 / 318 / 495 / 757 | 125 / 219 / 344 / 531 / 875 · 130 / 214 / 344 / 547 / 881 | 141 / 234 / 297 / 406 / 641 |
| Reaction p50 given aimed / flick (ms) | 281 / 359 · 286 / 365 | 313 / 391 · 302 / 406 | 281 / 359 |
| Time to aim p50, not already aimed (ms) | 172 · 177 | 188 · 193 | 281 |
| Already aimed at appearance | 51.5 · 52.1% | 51.5 · 52.8% | 65.3% |
| Duel won by the player who stands, against a moving one | 0.686 · 0.678 | 0.794 · 0.766 | 0.734 |
| Duel won by the player who dealt the first damage | 0.746 · 0.734 | 0.863 · 0.873 | 0.84 |
| Kill distance p50 (u) | 643 · 663 | 606 · 622 | |
| Rifle pulls tap / spray, shots per pull | 23.9 / 35.4%, 3.90 · 23.5 / 35.4%, 3.87 | 23.4 / 38.0%, 4.13 · 23.1 / 38.5%, 4.17 | 33.5 / 36.9%, 4.32 |
| Counter-strafe (shots below 34% of max speed) | 88.3 · 88.4% | 89.7 · 89.6% | 81.3% |
| Rule-brain cost (runner, incl. recorder) | 0.206 · 0.204 ms/tick | 0.159 · 0.156 ms/tick | target < 0.5 |

The simulated aim against the pros (after, 100 rounds of `sim_rules.json`; the first two rows pool 300 rounds; pro = `aim.json`):

| Measure | Bot | Pro |
|---|---|---|
| Rifle hit rate by bullet of the pull, 1 / 2 / 3-4 / 5-7 / 8-12 / 13+ | 19.4 / 19.1 / 17.1 / 14.5 / 12.4 / 9.3% (target within 10° of the crosshair) | 12.5 / 16.7 / 16.8 / 13.0 / 8.9 / 7.7% (an enemy within 10° of the recorded view) |
| Hitgroups of rifle bullet hurts: head / chest / stomach / arm / leg | 12.1 / 50.4 / 6.7 / 24.6 / 6.2% | 12.7 / 54.5 / 14.2 / 12.9 / 5.0% (hits of the replay population); 20.6% head over all rifle hurts |
| Crosshair error to the head at the first shot, p10 / p25 / p50 / p75 / p90 (°) | 0.65 / 1.23 / 2.65 / 7.17 / 17.96 | 0.46 / 0.84 / 1.73 / 4.19 / 11.51 |
| ... already aimed | 0.52 / 0.90 / 1.77 / 3.56 / 9.74 | 0.38 / 0.70 / 1.29 / 2.49 / 4.83 |
| ... after a flick | 0.96 / 1.97 / 4.61 / 11.69 / 24.52 | 0.76 / 1.54 / 3.96 / 11.86 / 25.26 |
| ... later shots (includes the pull-down against the recoil) | 1.23 / 2.50 / 4.86 / 8.62 / 16.80 | 0.85 / 1.61 / 3.42 / 7.49 / 13.25 |
| ... first shots that hit | 0.42 / 0.71 / 1.35 / 2.52 / 4.64 | 0.35 / 0.61 / 1.04 / 1.82 / 3.33 |
| First-shot error p50 at 0-500 / 500-1000 / 1000-1500 / 1500-2000 / 2000-3000 u (°) | 4.18 / 2.45 / 1.94 / 1.26 / 0.87 | 3.89 / 1.71 / 1.08 / 0.75 / 0.59 |
| First-shot hit rate by the same distances | 28.2 / 16.5 / 15.5 / 11.5 / 3.9% | 15.3 / 14.1 / 13.4 / 16.4 / 19.3% |
| Aim height at the first shot on a standing target, p10 / p25 / p50 / p75 / p90 (u above the feet) | 40.4 / 49.3 / 57.8 / 65.5 / 74.9 | 42.4 / 52.0 / 58.7 / 63.6 / 68.1 |
| Time to kill, p10 / p25 / p50 / p75 / p90 (s) | 0.11 / 0.22 / 0.44 / 0.77 / 0.98 | 0.09 / 0.19 / 0.30 / 0.55 / 0.81 |

![Ballistic calibration and simulated aim](img/sim_aim_calibration.png)

Left: every recorded pro shot with an enemy within 10° replayed through `ballistics.js` (dashed) against what happened (solid). Middle: the angle between the crosshair and the enemy's head at the first shot of an engagement, pro and bot, by distance. Right: rifle hit rate by bullet of the trigger pull.

Reading the tables:

- **What the mechanism gets right.** The aim height (median 57.8 against 58.7 u), the error after a flick (4.6° against 4.0° median, the same tails), the hitgroup head share of the hits the replay can see (12.1 against 12.7%), the shape of the hit rate over a spray, the rifle hit rate at 0-500 u (30 against 28%), and two duel statistics that the hit table did not get: the player who deals the first damage now wins 86-87% (pro 84%; before 73-75%) and a standing player beats a moving one 77-79% (pro 73%; before 68%). The T win rate is 50% on the committed seeds and 54.7 ± 2.9% on 300 rounds (before 54 / 58.0 ± 2.8%); the difference is within noise.
- **Where it is off.** The crosshair is about 1.4× farther from the head at the first shot than a pro's at every distance (median 2.65° against 1.73°, already aimed 1.77° against 1.29°), most at long range, so at 500-2,000 u rifle hits fall from the table's 16-30% to 11-17% per shot (pro 19-26%), and the first damage happens closer (589 against 660 u). Pros' first-shot error is smaller than their own tracking noise would give: they pull the trigger when the crosshair is on the target (see Known gaps). Fewer heads: 38% of rifle kills are headshots against 54%; the head share of hurts matches the pro hits that the replay can explain (12%), but 20% of the pros' gun hurts come from shots with no enemy within 10° of the recorded view (39% heads), which no model on the 64 Hz record reproduces. Together: 32 shots per kill against 17 (rifles 19.5), slower kills (TTK p50 0.44 against 0.30 s), fewer kills per round (5.9-6.0 against 6.3 before, 6.7 pro), more rounds that run out of time (16-18% against 6-9% before, 5.5% pro), and the reaction p50 rises from 313-318 to 344 ms (pro 297; flick 391-406 against 359).
- **Scorecard:** on the 70 rows that existed before, 18 close / 28 off / 24 far against 28 / 18 / 24 before; the 11 new Aim rows are 2 close / 4 off / 5 far, and the pistol headshot rate (now with enough pistol kills to be shown) is far. The rows that moved from close to off are the hit table, the headshot rate, the reaction, the round duration and the time-outs, all downstream of the larger first-shot error and the missing headshots.

### Earlier pass: before / after on its targets (CT aggression, crosshair placement, sprays)

"Before" = main `5b5a62e`, "after" = that branch. Values are 100 rounds (seeds 1-100) / 1,200 rounds (seeds 20001-21200).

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
- **Correction:** the pro blinded-per-flash numbers first used here (0.18 / 0.16) were about 5× too low. `player_blind` is logged in only 6 of the 40 matches, but the blinds were divided by the flashes of all 40 (fixed in `build_utility.py`; the pro values above are now the 6-match full-buy rates). Bot flashes reach about half as many enemies as pro flashes, not twice as many. They are mostly short back-flashes (p50 0.9 s against 2.65 s); a flash shorter than 1.2 s does not blind (see Grenades). The flash-avoidance chances in the Grenades table were calibrated toward the wrong number, and the flash-peek experiment was reverted for the same wrong reason; both need redoing against the corrected rates.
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
| `long_a_duel` | T 47.5%; CT (holder) 52.5% |
| `mid_control` | T 67.5%; plant 25% |
| `pistol_round` | T 75% (before 80%) against 49% in the pro 'other' rounds (plants 92.5%); the scenario has no flashes, HE or molotovs |
| `b_retake_2v3` | The CTs save in most rounds; T 100% |
| `ten_hp_corner` | T 97.5% |

![10 HP in a corner](img/sim_ten_hp.png)

**"10 HP in a corner: hold, peek or fall back?"** (`ten_hp_corner`). The CT now places his crosshair on the appearance point of the Ts he heard, so 0.125 s into the scenario he already sees one of them in all 50 seeds (before this pass he faced along the wall and saw nobody at the start). With an enemy in sight and 10 HP against 100, fall back is open and the duel odds dominate:

- in seed 2 (the image) his thoughts are fall back 1.00 (the team has decided to save: retake odds 0.21, P(save) = sigmoid(25 × (0.2 − 0.21)) ≈ 0.44), survive 0.82;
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
| Rules, 10 bots | 0.16 ms per tick with the traced bullets and the aim controller (the code before the aim pass measured 0.20 in the same session; both on a machine shared with other jobs, so the costs are not comparable to the earlier 0.11-0.12), including the recorder; `tests/sim_engine.mjs` measures 0.12-0.16 ms/tick depending on the machine load, about 1% of real time |
| Learned, both teams | 3.2-3.5 ms per tick; `decide()` 12-13 ms per call |
| Learned T, rule CT | 1.7-1.9 ms per tick |

Loading the context (assets, LOS BVH, nav, spots, `utility.json`) takes about 300 ms.

## Tests (`node tests/sim_engine.mjs [--quick]`)

There are 15 tests, all passing:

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
14. Every scenario loads, runs 15 s and returns renderer-ready state (with `molotovs` and `flashes`), belief maps that sum to 1, and intent probabilities that sum to 1.
15. Performance.

**Aim and ballistics** (`node tests/sim_aim.mjs`, 8 tests):

1. Hitboxes: standing / crouched heights (top of the head 72.8 / 54.8, feet at 0), every capsule keeps its cited CS2 surface area, yaw rotates the body about z.
2. Rays: at head height the head is hit, from the front at chest height the arm (rifle pose), from behind the chest / stomach / leg; beside or above the body nothing; a crouched target's head is 18 lower; the nearer of two players is hit; the shooter never hits himself.
3. Spread: the inaccuracy of AK-47, M4A4, USP-S and AWP standing / crouching / running equals the weapons.vdata values, and the mean radius of 20,000 draws is inaccuracy / 2 (± 2%); no movement inaccuracy below 34% of the max speed; scoped AWP < 0.2 × unscoped.
4. Recoil: over an AK spray the kick grows (no punch on the first bullet, > 3° after 10), the fire penalty accumulates bullet by bullet, and 1 s later punch, penalty and recoil index have recovered.
5. Walls: T spawn → CT spawn is blocked by the map, the same shot without the map hits; Long A is open.
6. Pro shots: the example shots of `aim.json` (a rifle headshot, chest and leg hits, three clear misses) are reproduced by `traceShot` with the recorded view and the rebuilt weapon state (P(hit) ≥ 0.8 with the recorded hitgroup most likely, or ≤ 0.2 for misses); the annotated-visible calibration is within 15%.
7. Aim controller: the mean flick gain at 20° and the median flick duration follow `aim.json`; the crosshair path starts at the offset and the flick ends at (0.871 − 0.09) × D; the pre-aimed adjustment has the measured gain.
8. Simulator: `combat.js` has no hit-chance or hitgroup draw; the same seed gives the same shots, hits and hurts; every bullet hurt carries a hitbox hitgroup.

**Browser check** (`NODE_PATH=/opt/node22/lib/node_modules node tests/sim_browser.mjs`): the core runs in headless Chromium from a static server. It loads the assets over HTTP (270 ms), runs 40 s of a rule-brain round (0.14 ms per tick), draws the state with `render.js`, switches T to the learned brain mid-round (1.9 ms per tick) and checks the belief map and intents. It fails on any console or page error.

## Known gaps

- **Outcomes:** the Ts plant too often (70-72% against 57%) and lose too few players before the plant (2.2-2.3 against 3.0), so elimination wins are too rare (`t_killed` 10-11% against 32%) and bomb outcomes and time-outs too frequent (time ran out 16-18% against 5.5%, up from 6-9% with the hit table: fights last longer, see the aim gaps). The first 20 s are too quiet, trades are rare. T win 50% on the committed seeds, 54.7 ± 2.9% on 300 rounds.
- **Pistol round:** T-sided (75% against 49%); its loadout has no flashes, HE or molotovs (the pistol-round buys were not measured).
- **Grenades:**
  - Throws are not ballistic: a grenade lands at its measured lineup point (with the measured scatter) or flies straight to a point in line of sight; bounces and wall throws are not simulated. Lineups need the thrower near the measured release point.
  - Proxies without a file or data source: the 0.5 s throw preparation, the direct-throw scatter, the fire spread speed, the linear flash fade with the 0.7 blind threshold and the 1.2 s minimum, the chest-only × 0.15 partial flash, the avoidance chances and timings, the throw sound radius (1100 u), the 125 u extinguish radius taken from the measured 50% point.
  - Flashes reach about half as many enemies as pro flashes (corrected pro rate, see Results), mostly as short back-flashes; smokes and flashes are thrown less than by pros (no flash-peeks, few mid-round smokes). Decoys are not simulated. Fire does not block vision.
  - The learned brain throws no grenades.
- **No wallbangs:** penetration is out of scope: a wall or box stops every bullet. HE needs LOS from the explosion to the body centre.
- **Aim and ballistics** (measured mechanism; validation in Results and "Ballistics validation"):
  - **Trigger on target.** The first-shot crosshair error is about 1.4× the pros' at every distance (median 2.65° against 1.73°; already aimed 1.77° against 1.29°). Pros fire their first shot closer to the head than their own tracking noise and pre-aimed scatter would put it: the trigger is pulled when the crosshair is on the target, while the bot fires at the measured time wherever the crosshair is. Mechanism to add: measure in `aim.json` the trigger hazard as a function of the crosshair error in units at the target (first shots per tick at error e over the ticks spent at e during the ready window, already-aimed and post-flick appearances), and let the body pull the trigger on each tick with that relative rate once the measured decision time has come; refit the decision-time distribution so that the realized reaction keeps matching.
  - **Headshots.** 38% of rifle kills are headshots (pro 54%), 12% of rifle hurts are on the head (pro 20.6% of all hurts, 12.7% of the hurts the replay can explain). 20% of the pros' gun hurts (39% of them heads) come from shots with no enemy within 10° of the recorded 64 Hz view: flick shots whose sub-tick view is not recorded, and very close targets. No model on the recorded view reproduces them yet; a sub-tick flick model (the shot fired during the flick at the moment the crosshair crosses the head, measured from the hurt positions of those shots) would be the next step.
  - **Consequences:** 32 shots per kill against 17 (rifles 19.5), TTK p50 0.44 against 0.30 s, kills per round 5.9-6.0 against 6.7, reaction p50 344 against 297 ms (flick 391-406 against 359: the joint pro timing sample is from detected flicks, which are slower than the 27% of flick-needed pro appearances without a detected submovement).
  - **Proxies in the ballistics:** hitbox radii, centres and axes (areas are cited, the pose is not; the arms are hit 2× too often and the stomach 0.5× in the replay), the CS:GO recoil constants and recoil-table generator (axis scales fitted), the movement-inaccuracy exponent 0.25, the recoil index relaxation, the eye heights. Snipers are 3× too hard in the replay (scope state at the shot; no AWPs in the simulated rounds); pistols 1.3× too easy, SMGs 0.8×.
  - **Proxies in the controller:** the quantile functions' tails (0.6 × p10 and p90 + (p90 − p75)) beyond the measured p10-p90; the OU noise is isotropic (pros' vertical noise is 85-90% of the horizontal); the flick endpoint scatter is in degrees pooled over distances (the pre-aimed scatter is in units); the 'already turning' case uses the bot's idle spring velocity.
  - **Not modelled:** tagging (slowdown on hit), jumping and air inaccuracy in the sim (the body never jumps), crouch-spraying (the body never ducks to shoot), the Glock / FAMAS burst modes, shotguns' pellets (one bullet per shot).
- **Unverified proxies:** reload and deploy times, the defuse range (62 u), the smoke flight time and the bomb pickup radius have no game-file source.
- **Jumps:** players walk rises up to 36 u. Bigger rises (≤ 66 u) and gaps (≤ 200 u) are taken only as planned hops without a jump arc or its time cost. Ladders do not exist on Dust2.
- **Sound:** hearing is exact (no direction error, as in the brain's knowledge rules). The plant, defuse and throw sounds use the step radius (1100 u).
- **Body:** already aimed at appearance 0.52-0.53 against 0.65: holders are aimed at 72-82% of their appearances, moving players at about 45% (they aim at the most likely visible enemy spot, not at corners about to open). Time to aim p50 188-193 ms against 281 ms. Rifle taps are below the pro share (23% against 34%). Still hand-set or calibrated in the engagement path: the spray tail after a kill (2 bullets + 1 with P 0.5), the counter-strafe skip chance, the tap / burst / spray shares by distance (`combat.json` burst table), the ADAD strafe chance between pulls. Measured replacements: the spray tail = the measured reaction delay to a kill or loss of sight × the cycle time; the counter-strafe = the measured time from the stop input to the shot (the speed at the shot then emerges from friction); the pull length = keep firing while the traced crosshair + recoil stays within the target and stop after the measured reaction to a kill / loss; the strafes = the measured strafe timing of pros between pulls (`speeds`, view and velocity reversals).
- **Rule brain:** peeks and pushes are rarer than in the pro labels (1.8% and 3.1% against 4.7% and 4.6%). There is no jump-peek, boost, fake or mid-round call beyond rotations and the regroup.
- **Heuristic outputs:** `win_prob`, `survive` and the retake odds are heuristics, not learned.
- **Learned brain:** the model is a smoke test, so its decisions are weak.
- **Belief maps:** the rule-brain belief map is for display only; the rule brain does not use it to decide.
