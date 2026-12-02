# Simulator

A deterministic 64 Hz top-down Dust2 simulator in which bots play full rounds with only the knowledge their team could have. Everything they do is built from measured pro numbers (`combat.json`, `heatmaps.json`), the game files (`weapons.json`, `constants.json`) and the map pack (`nav.json`, `geometry.bin`, `map.json`). It has two brains: the **Pro-stats rule brain** (the default) and the **learned brain** (the smoke-test model of `docs/BRAIN.md`). The simulator core is pure ES modules with no DOM, so it runs both in the browser and in Node 22. The Sandbox UI is built on top of the API below; there is no UI tab in this part.

```
node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --seed 1 --out web/data/sim/sim_rules.json   # 45 s
node tests/sim_engine.mjs                                                         # 11 tests, about 25 s
NODE_PATH=/opt/node22/lib/node_modules node tests/sim_browser.mjs                # the core in headless Chromium
NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario full_round_rifles --seed 6 \
    --times 18,56,67,98.8 --trail 12 --out docs/img/sim_round.png                # radar stills
/home/user/cs2-venv/bin/python tools/sim_pro_reference.py                        # web/data/sim/pro_reference.json (3 min)
```

![A simulated round with an A execute](img/sim_round.png)

The figure shows a full round between two rule brains (`full_round_rifles`, seed 6). Lines are each player's last 12 s, dashes are the planned nav paths, x marks deaths and the labels are the current intents:

- 18 s: Ts spread over B tunnels, lower tunnel, mid and Long; CTs hold B, mid doors and Long.
- 56 s: the A execute with measured smokes (CT cross, under A) and the plant.
- 67 s: the CTs rotate through mid doors.
- 98.8 s: retake and defuse.

![A simulated round with a B execute](img/sim_round_b.png)

The second round (seed 3) shows tunnel and lower-tunnel holds, with a CT delay smoke in B tunnels at 11 s, then a B execute with B-doors and window smokes, the plant, and a retake that rotates through mid doors.

## Architecture

| File | Role |
|---|---|
| `web/js/sim/index.js` | Public API: `createSim`, `loadContext`, `Sim`, `validateScenario`, `makeFileFetch` |
| `web/js/sim/world.js` | World state, the 64 Hz tick, perception, firing, damage, bomb, round end, events |
| `web/js/sim/nav.js` | Nav mesh: point → area lookup, heights, A* with a funnel, keep-on-nav movement, reachability |
| `web/js/sim/movement.js` | CS ground movement (friction, acceleration, mode speeds) |
| `web/js/sim/combat.js` | Hit chance, hitgroups, the CS damage and armor formula, trigger pulls, reload proxies |
| `web/js/sim/body.js` | Human execution: reaction, flicks, tracking, trigger discipline, counter-strafe, steering, peeks, weapon switching |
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

**Tick order** (`World.step`, dt = 1/64 s):

1. Smokes pop and expire.
2. Perception:
   - seen pairs every 2 ticks, using `brain.computeSeenPairs` (frustum, static LOS, smokes);
   - sounds: footsteps, the previous tick's shots, plant and defuse sounds;
   - both team memories update every tick.
3. Brains decide.
4. Bodies run: aim, steering and trigger.
5. Movement physics and nav containment.
6. Actions: reload, weapon switch, plant and defuse, fire, bomb pickup.
7. The bomb clock runs.
8. Round end is checked.
9. Recorder hooks run.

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
  - Plant and defuse sounds are a sim extension. They are given as `kind: 'plant' | 'defuse'` and therefore use the step radius of 1100 u. The defuse sound repeats once per second.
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
  - `tests/sim_engine.mjs` checks this. Over 6 full rounds, every body target and shot was at a currently seen enemy. Every rule-brain read of an enemy's x, y, z, velocity, yaw, HP, armor or weapon happened while that enemy was seen by the team: 4,750 target checks and 1,718 reads, with 0 violations.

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

| Rule | Value | Source |
|---|---|---|
| Fire rate, magazine, reserve | `cycle_time`, `clip`, `reserve` | `weapons.json` |
| Reload time | Community CS2 values per weapon (AK 2.43 s, M4 3.07 s, AWP 3.67 s, USP-S 2.17 s, ...); category fallback | No game-file source (`weapons.json` and `constants.json` have none). Unverified proxy. |
| Per-shot P(hit) | `hit_prob[category][standing or moving][distance bin]`; a null bin takes the nearest non-null bin | `combat.json`. "Moving" means speed > 34% of max speed, as in the measurement. |
| Spray decay | Shot k of a trigger pull × `sprayFactor(k)` (1 for k ≤ 3, then −7% per shot, floor 0.4), divided by its expectation over the measured pull-length mix at that distance. This keeps the table mean and moves hits toward the first bullets. | Shape is an assumption; mean from `combat.json` |
| Aim error | P(hit) is full while the error ≤ target half-width (atan 14/d) + 1.5°, then falls linearly to 0 over 6° more. The error is the 3-D angle between the view and the aim point (z + 52, ducking z + 36). | The measured population had the target within a 10° cone |
| Hit needs LOS | Eye to aim point, or eye to head; a smoke on the line blocks the shot | `los.js` |
| Hitgroup | Head with the measured head share of hurts (rifle 20.6%, pistol 33.4%, sniper 14.7%, SMG 22.9%); otherwise chest 45%, stomach 20%, arms 15%, legs 20% | `combat.json` `hs_detail`. The body split is an assumption (no measurement). |
| Damage | `damage × range_mod^(d/500) × mult`; mult is head = `hs_mult` (4.0; M4A1-S 3.475), stomach 1.25, chest and arms 1.0, legs 0.75 | `weapons.json`; CS2 multipliers |
| Armor | If armored (head only with a helmet, never legs): health = dmg × armor_ratio / 2, armor −= (dmg − health) × 0.5; if that exceeds the armor, health = dmg − armor / 0.5 | `CCSPlayer::OnTakeDamage` |

Test cases:

- An AK headshot through a helmet kills from full HP at 100, 1,000 and 2,500 u.
- An M4A1-S headshot through a helmet does 92: a real CS asymmetry.
- An AWP chest shot kills an armored player at 200 to 3,000 u.
- A USP-S chest shot at 500 u on 100 armor: 16 health and 7 armor.
- Legs ignore armor (AK: 27).
- Stomach × 1.25 (AK: 45).

### Body (`body.js`): human-like execution, parameters from `combat.json`

**Reaction.** When an enemy appears, the yaw error to him is computed.

- **Already aimed (< 5°):** the reaction time RT is drawn from `reaction_ms.quantiles_given_aimed_at_appearance`. The player starts tracking after min(0.55 RT, 0.16 s).
- **Flick needed:**
  - one uniform u draws both the time to aim T_aim (`time_to_aim_ms.quantiles_when_not_already_aimed`) and RT (`quantiles_given_flick_needed`), so fast players flick and shoot fast;
  - the flick takes D = 0.07 + 0.035 log2(1 + amplitude / 4°) s (Fitts-style; 0.18 s for 30°);
  - it starts after a perception delay T_aim − s*·D, where s* is the fraction of a minimum-jerk movement at which the error falls below 5°;
  - the first shot comes at max(RT, T_aim) at the earliest.
- **Quantile functions** are linear between the measured p10 to p90. The tails go to 0.6 × p10 and to the 99th percentile of `reaction_ms.samples` (1.5 s for the time to aim).

**Aim.**

- A flick is a minimum-jerk curve toward the moving target, overshooting by N(4%, 5%) of the amplitude (clipped to −8% … 20%).
- Then a critically damped tracking spring takes over (ω = 22 rad/s, up to 900°/s), with tremor (Ornstein-Uhlenbeck, sd 0.3°, τ 0.15 s). This produces the micro-corrections.
- Without a target the crosshair moves with a softer spring (ω = 9 rad/s, up to 540°/s) toward the brain's look target.
- For 1 s after losing a target, the player keeps aiming at its last seen position.
- After a hit by an unseen attacker, the player turns to the attacker's position as the team knows it (shot sound).

**Trigger discipline.**

- Each trigger pull is a tap, a burst (2-4) or a spray (5 + geometric), drawn from `burst[category]` at the target distance.
- The spray-length mean is solved from `overall.mean_shots_per_run`: rifle 8.4, pistol 5.7, SMG 10.1.
- A pull starts when the error is below 2.5 × the fire threshold. Shots go out at `cycle_time` while the error is ≤ max(2.2°, half-width + 1.5°).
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
  - AWPs scope while holding or engaging.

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
  - A 35% chance to reposition inside the zone at 35-60 s.
- **Rotations on information:**
  - Each site's approach places are scored from memory over the last 4 s: seen enemies 1, heard 0.7, a teammate killed there 0.8.
  - A score ≥ 1.6 rotates the mid player and/or the closest CTs (2 rotators if ≥ 2.6) after 0.5-2.5 s.
  - One CT throws a delay smoke on the strongest measured CT smoke spot near the known Ts (`CT_util_smoke`: B upper tunnel, Long doors).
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

1. a fresh threat from memory (< 3 s, < 1800 u);
2. when holding with a measured yaw (`*_hold_*` yaw field), the most likely visible enemy appearance point within 55° of it, re-chosen every 1.5-4 s; otherwise the measured yaw ± 8°;
3. when moving, the most likely visible enemy point within 85° of the path direction.

Candidates are the enemy side's measured spots: for T `CT_hold_pre`; for CT the T positions at 20-75 s; after the plant the other side's `*_pos_post`. Remembered enemies are added with weight 3·exp(−age / 6 s). At most 8-10 LOS tests are made per choice.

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

`sim.state()` is ready to pass to `view.draw(state)` of `render.js`, which reads `players`, `smokes`, `bomb`, `events` and `overlays`:

```
{ t, tick, time_left, round_time, over, winner, reason,
  players: [{ pid, team, name, label:'P3', x, y, z, yaw, pitch, vx, vy, hp, armor, helmet, alive, weapon:'ak47', weapon_id,
              flags (replay bitmask), has_bomb, has_defuser, clip, reserve, reloading, planting, defusing, brain, place, stats }],
  smokes: [{ x, y, z, r:144, t_left }],
  bomb: { state, x, y, z, site, planted_t, carrier, time_left, defuser, defuse_progress, plant_progress },
  events: [{ kind:'shot'|'kill'|'burst', ..., age, ttl, team }],          // render effects (tracers, kill lines, explosion)
  overlays: { paths: [{ pts, team, width, alpha, dash, pid }], losLines? },
  debug: {
    players: { [pid]: { intent, intent_pick, intent_probs:{hold,peek,push,fall_back,rotate,plant,defuse}, scores (rules),
                        move_target, look_yaw, survive, role, stop, path, sees:[pids], heard:[pids], brain,
                        body: { target, aim:'flick'|'track'|'free', pull, path, arrived, peek, speed } } },
    teams: { T|CT: { brain, plan, win_prob, enemy_belief: Float32Array(4096) | null, smoke? (learned), decide_ms?,
                     memory: TeamMemory snapshot, brains, alive } } } }
```

`enemy_belief` is computed only with `{ belief: true }`. The learned brain always reports its model's map; the rule brain's map comes from `belief.js`.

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
                "has_bomb": false, "has_defuser": false, "utility": { "smoke": 1 }, "brain": "rules|learned", "alive": true }] }
```

- **Required:** `players[]`, with `pid` (0-63, unique), `team`, `weapon_id`, and `x, y` or `spawn: "random"`. A random spawn is drawn without repetition from the `map.json` spawn spots of the team.
- **Positions:** every position is projected onto the nav mesh (within 300 u).
- **Dead players:** include them with `alive: false` / `hp: 0`. The learned brain expects all ten players.
- **Bomb:** `bomb.state: "carried"` without a `has_bomb` player gives the bomb to a random T (seeded).
- **Knowledge:** `knowledge` seeds the team memories at t0 ("heard 2 s ago at ...").
- **Plan:** `plan` fixes the T plan or the CT zones.
- **Brain choice:** a player's `brain` overrides the scenario's `brains[team]`; `sim.setBrain()` overrides both.

| Scenario | Content |
|---|---|
| `full_round_rifles` | 5v5 from the spawns: AK-47 / Glock against M4A1-S, M4A4 / USP-S; kevlar + helmet; 4 CT kits; one smoke each |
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
  counter_strafe: { share_under_34pct_max_speed, by_category: {<cat>: {n, share_under_34pct_max_speed}} },
  shots_per_kill, hs_rate: { <cat>: {rate, kills} },
  burst: { <cat>: { bins, tap[5], burst[5], spray[5], n[5], overall: {n_runs, tap, burst, spray, mean_shots_per_run} } },
  duels: { n_engagements, p_win_if_dealt_first_damage, by_motion: {me_still__opp_moving: {p_win, n}, ...} },
  times: { T|CT: { <place>: { p25, p50, p75, n_rounds, reach_share } } },
  intents: { declared: {...}, declared_n, labelled: {...}, labelled_n },
  stuck: { episodes, seconds, where, note },
  reference: { group, outcomes, deaths_per_round, reaction_ms, ..., intents_labelled } }
```

Definitions:

- **Heatmaps:** the same keys, grid, smoothing (Gaussian, sigma 1 cell) and normalisation (divided by the map's maximum) as `heatmaps.json`. That covers `{T,CT}_pos_{0_20,20_45,45_75,75_plus,post}` (positions every 0.5 s) and `{T,CT}_{deaths,kills}`.
- **Reaction:** appearance (≥ 0.5 s unseen) to the first shot at that enemy within 1.5 s; pre-fires (a shot in the previous 0.25 s) are excluded.
- **Time to aim:** the first tick with a yaw error < 5°.
- **Trigger pulls:** a gap of more than 1.5 cycle times ends a pull. The distance is that of the first shot with a target.
- **Moving:** speed > 34% of max speed.
- **Duels:** first damage between two players followed by a kill within 4 s.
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

## Results: 100 rule-brain rounds of `full_round_rifles` (`sim_rules.json`)

The comparison group is the pro **full-buy** rounds: both teams have at least 4 players with armor and a rifle or sniper. Pro durations and plant times are live time, so they include tactical pauses (17% of full-buy rounds last more than 120 s).

| Outcome | Simulated | Pro (full buy, 364 rounds) | Pro (all 799 rounds) |
|---|---|---|---|
| T win | **51.0%** | 50.8% | 50.1% |
| Plant rate | 82.0% | 56.9% | 54.2% |
| Site split A / B (of plants) | 56 / 44% | 58 / 42% | 59 / 41% |
| Plant time p25 / p50 / p75 | 58.8 / 78.7 / 85.4 s | 61.3 / 84.3 / 96.9 s | 51.2 / 70.9 / 90.6 s |
| Duration mean / median | 105.4 / 110.9 s | 95.3 / 97.5 s | 84.4 / 85.8 s |
| `ct_killed` / `t_killed` | 13 / 11% | 31.0 / 32.4% | 33.7 / 34.5% |
| `bomb_exploded` / `bomb_defused` | 38 / 32% | 19.8 / 11.3% | 16.4 / 12.3% |
| `time_ran_out` | 6% | 5.5% | 3.1% |
| Deaths per round: pre-plant T / CT | 2.21 / 2.07 | 3.02 / 2.42 | |
| Deaths per round: post-plant T / CT | 1.10 / 0.90 | 0.55 / 0.70 | |
| Deaths per round: total | 6.28 | 6.69 | |

Reading the table:

- The **T win rate**, **site split**, **plant timing**, **time-outs** and the **number of kills** match the pro data.
- The rule brain lets the Ts **plant too often** (82% against 57%). As a result, the rounds that pros decide by eliminations (CT wipes the Ts before the plant, or T wipes the CTs) are decided by the bomb instead (explosion or defuse).
- Pre-plant, the Ts lose too few players: 2.2 against 3.0 per round. In pro play the execute costs the Ts more.
- Likely causes are missing CT utility (molotovs and flashes on the execute; only CT delay smokes are modelled) and missing crossfire play.

Positions and timings:

- **Heatmaps:** Pearson correlation with the pro maps, over 4096 cells.

  | Map | Correlation |
  |---|---|
  | T_pos 0-20 / 20-45 / 45-75 / 75+ / post | 0.77 / 0.65 / 0.51 / 0.47 / 0.79 |
  | CT_pos 0-20 / 20-45 / 45-75 / 75+ / post | 0.89 / 0.78 / 0.68 / 0.64 / 0.42 |
  | Deaths T / CT | 0.69 / 0.65 |
  | Kills T / CT | 0.55 / 0.69 |

- **First arrival** (median s, pro / sim, with the share of rounds in which the side got there):

  | Side | Place | Pro | Sim |
  |---|---|---|---|
  | T | TopofMid | 1.4 | 1.4 |
  | T | OutsideLong | 2.8 | 3.1 |
  | T | OutsideTunnel | 3.4 | 3.5 |
  | T | UpperTunnel | 7.0 | 7.6 |
  | T | LongDoors | 7.3 | 7.6 |
  | T | TunnelStairs | 14.0 | 13.3 |
  | T | LowerTunnel | 17.4 | 14.6 |
  | T | Middle | 23.4 | 23.9 |
  | T | Catwalk | 29.1 | 23.5 |
  | T | ShortStairs | 43.8 | 49.8 |
  | T | LongA | 45.7 | 42.3 |
  | T | BombsiteB | 50.0 (39%) | 57.8 (54%) |
  | T | BombsiteA | 67.4 (38%) | 60.7 (52%) |
  | CT | UnderA | 1.1 | 1.3 |
  | CT | MidDoors | 2.5 | 2.6 |
  | CT | LongA | 4.1 | 4.7 |
  | CT | BDoors | 6.5 | 5.5 |
  | CT | BombsiteB | 8.7 | 7.3 |
  | CT | ARamp | 27.5 | 27.9 |
  | CT | BombsiteA | 33.4 | 30.3 |
  | CT | LongDoors | 15.6 (60%) | 20.8 (13%) |
  | CT | Catwalk | 16.3 (58%) | 36.6 (14%) |

  Pro CTs push Long doors and Catwalk far more often than the sim's CTs.

Fights and body:

| Measure | Simulated | Pro |
|---|---|---|
| Reaction (appearance → first shot) p10 / p25 / p50 / p75 / p90 | 156 / 234 / 344 / 500 / 828 ms | 141 / 234 / 297 / 406 / 641 ms |
| Reaction p50, already aimed / flick | 313 / 406 ms | 281 / 359 ms |
| Already aimed at appearance | 49.7% | 65.3% |
| Time to aim p50 when not aimed | 203 ms | 281 ms |
| Fired within 1.5 s (not pre-fired) | 68% | 51% |
| Rifle P(hit) standing, 0-500 … 2000-3000 u | 32 / 28 / 24 / 19 / 10% | 28 / 26 / 21 / 19 / 16% |
| Rifle P(hit) moving | 17 / 12 / 8 / 11% | 16 / 10 / 8 / 10% |
| Rifle shots below 34% of max speed | 90% | 86% (rifles), 81% (rifles and pistols) |
| Rifle pulls tap / burst / spray | 31 / 44 / 25% (mean 3.3 shots) | 34 / 30 / 37% (4.3) |
| Rifle headshot kills | 57% | 54% |
| Duel won by the still player against a moving one | 0.716 | 0.734 |
| Duel won by the player who dealt the first damage | 0.77 | 0.84 |
| Kill distance p50 (p10-p90) | 703 u (231-1479) | |
| Labelled intents: hold / rotate / push / peek / fall_back / plant / defuse | 78.4 / 14.6 / 2.8 / 1.6 / 1.8 / 0.5 / 0.3% | 68.8 / 18.2 / 4.6 / 4.7 / 3.3 / 0.33 / 0.12% |

The simulated rifle hit rates are higher at short range because sprays are shorter: pulls end when the target dies or disappears. Sprays are cut by kills, and the counter-strafe adds time before the first shot, so the simulated reaction is about 45 ms slower than the pro one.

Other scenarios, 40 rounds each with the rule brain on both sides:

| Scenario | Result |
|---|---|
| `long_a_duel` | T 45%; CT (holder) 55% |
| `mid_control` | T 67.5%; plant 40% |
| `pistol_round` | T 80% against 49% in the pro 'other' rounds: the pistol round is T-sided in the sim (plants 90%) |
| `b_retake_2v3` | The CTs save in most rounds (P(save) ≈ 0.78 at odds 0.15), T 100% |
| `ten_hp_corner` | T 97.5% |

![10 HP in a corner](img/sim_ten_hp.png)

**"10 HP in a corner: hold, peek or fall back?"** (`ten_hp_corner`). At the start the rule brain's thoughts for the 10-HP CT are:

- hold 0.88;
- fall back 0.10;
- peek 0.01;
- survive 0.82;
- team `win_prob` 0.22.

The reasons:

- The duel odds of a 10-HP peeker against a holder are about 7%. A holder against a peeker has about 39%.
- The teammate at CT spawn makes waiting plausible.
- The team decides to save with about 45% probability (retake odds 0.21).

If the team does not save, the CT defuses when the clock forces it (5 s with a kit). Over 50 seeds his first pick is hold in 35 and fall back (team save) in 15. He survives the round in 3, all three by defusing; the other 47 end in an explosion (41) or the elimination of both CTs (6). The image (seed 2) also shows the CT team's enemy belief from memory: it is centred on where the Ts were heard. In that round a T clears the corner and wins the duel.

**Learned brain (smoke model)**, 4 rounds with both teams learned (`sim_learned.json`):

- The bots walk real corridors, stay on the mesh (0 stuck episodes) and hold.
- Their labelled intents (hold 70%, rotate 24%, fall_back 3.5%) are close to the pro distribution.
- They do not execute: 3 of 4 rounds end with `time_ran_out` and there are no plants. This is expected from the smoke-test model (docs/BRAIN.md).
- Learned T against rule CT: 4 of 4 rounds end with `time_ran_out`.
- Retrain and re-run `node tools/simulate.mjs --brainT learned --brainCT learned` after the full training.

**Performance** (Node 22, this machine):

| Brains | Cost |
|---|---|
| Rules, 10 bots | 0.058-0.066 ms per tick (target < 1 ms), including the recorder; about 0.4% of real time |
| Learned, both teams | 2.9-3.0 ms per tick; `decide()` 11-12 ms per call |
| Learned T, rule CT | 1.6 ms per tick |

Loading the context (assets, LOS BVH, nav, spots) takes about 270 ms.

## Tests (`node tests/sim_engine.mjs [--quick]`)

There are 11 tests, all passing:

1. Movement: acceleration and stop times against the closed-form Source formulas, mode speeds, counter-strafe.
2. Nav containment: 10k random steps stay on the mesh and never cross geometry at knee height.
3. Nav paths: A* + funnel paths (200 random paths all found; T → CT spawn path ≤ 1.6 × the straight line).
4. Spawns, plant spots and all scenario positions are on the mesh.
5. LOS integration: walls, Long A open, FOV, smoke blocking.
6. Damage cases.
7. Plant 200 ticks, explosion at +40 s, defuse 5 s / 10 s, and a defuse restart after moving.
8. Determinism: the same seed gives the same event log and positions; another seed differs.
9. No wallhack (see Perception).
10. Every scenario loads, runs 15 s and returns renderer-ready state, belief maps that sum to 1, and intent probabilities that sum to 1.
11. Performance.

**Browser check** (`NODE_PATH=/opt/node22/lib/node_modules node tests/sim_browser.mjs`): the core runs in headless Chromium from a static server. It loads the assets over HTTP (270 ms), runs 40 s of a rule-brain round (0.14 ms per tick), draws the state with `render.js`, switches T to the learned brain mid-round (1.9 ms per tick) and checks the belief map and intents. It fails on any console or page error.

## Known gaps

- **Outcomes:** the Ts plant too often (82% against 57%), so elimination wins are too rare and bomb outcomes too frequent. The pistol round is T-sided. CTs push Long doors and Catwalk far less than pros.
- **Utility:** only smokes are modelled (T execute smokes, CT delay smokes). Flashes, molotovs and HE grenades, and the delays and damage they cause, are missing. Economy and buys are not simulated; the loadout comes from the scenario.
- **No wallbangs:** penetration is ignored, and a shot needs LOS to the aim point or the head.
- **Hit model:** it is the measured per-shot table, not ballistics. Spray patterns, first-shot inaccuracy, crouching and target movement only act through the table and the aim error. The body hitgroup split (chest, stomach, arms, legs) is an assumption.
- **Unverified proxies:** reload and deploy times, the defuse range (62 u), the smoke flight time and the bomb pickup radius have no game-file source.
- **Jumps:** players walk rises up to 36 u. Bigger rises (≤ 66 u) and gaps (≤ 200 u) are taken only as planned hops without a jump arc or its time cost. Ladders do not exist on Dust2.
- **Sound:** hearing is exact (no direction error, as in the brain's knowledge rules). The plant and defuse sounds use the step radius (1100 u).
- **Body:** the reaction is about 45 ms slower than the pro p50 (counter-strafe before the first shot). The already-aimed share is 50% against 65% (crosshair placement uses heatmap spots, not the exact corner an enemy appears at). Sprays are shorter than pro sprays.
- **Rule brain:** peeks and pushes are rarer than in the pro labels (1.6% and 2.8% against 4.7% and 4.6%). There is no jump-peek, boost, fake or mid-round call beyond rotations.
- **Heuristic outputs:** `win_prob`, `survive` and the retake odds are heuristics, not learned.
- **Learned brain:** the model is a smoke test, so its decisions are weak.
- **Belief maps:** the rule-brain belief map is for display only; the rule brain does not use it to decide.
