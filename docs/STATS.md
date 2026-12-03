# Pro statistics (Dust2)

What pros actually do on Dust2, measured from the 40 annotated 1k-release matches (30 train, 5 val, 5 test; all splits pooled, counts per split are stored in `combat.json` under `counts_by_split`). The simulator's body and the rule-based fallback brain read these numbers; the formats are in `docs/CONTRACTS.md` ("Heatmaps", "Combat and body stats").

```
python -m cs2bot.stats.build_heatmaps      # web/data/stats/heatmaps.json   (21 s)
python -m cs2bot.stats.build_combat        # web/data/stats/combat.json     (72 s)
python -m cs2bot.stats.make_figures        # docs/img/stats_*.png
python -m pytest tests/test_stats.py
```
Per-match raw samples are cached in `$CS2BOT_DATA/processed/stats/{heat,combat}/` (`--no-cache` recomputes). Total runtime from scratch: about 2 to 3 min of CPU on 4 cores for the three builders (utility alone about 30 s), more under load. `--extra` adds the 200 unannotated matches (off by default; visibility-based numbers skip them; only checked on one match, not run at scale).

Rounds used by the shipped JSON files: 768 (train 606, val 89, test 73), built before the loader fixes; the test match `42c82cacb8` contributed nothing then. `common.valid_rounds` now keeps every round whose 10 team players have no null rows from freeze end on (803 rounds: train 626, val 90, test 87, including all of `42c82cacb8`), so a rebuild of `web/data/stats/` gives slightly different numbers; the files have not been regenerated yet. `t = 0` is the `round_freeze_end` tick; teams come from `rounds().teams`; alive = `player_alive`. Only the live window (freeze end to `round_end`) is used. Every method is also described, in one or two sentences, in `combat.json` -> `notes`.

## Heatmaps

64x64 cells of 16 radar pixels, raw counts summed over matches, Gaussian smoothing (sigma 1 cell), divided by the map maximum. Extra keys beyond the contract: `n` (raw samples before smoothing), `yaw` / `yaw_concentration` on the hold maps (circular mean view yaw in degrees and its resultant length, `null` for cells with fewer than 5 samples), and a top-level `meta`.

| Group | Keys | Method |
|---|---|---|
| Positions | `{T,CT}_pos_{0_20,20_45,45_75,75_plus,post}` | alive players every 8 ticks; phases by time since freeze end before the plant, `post` = from the `bomb_planted` tick |
| Holds | `{T,CT}_hold_{pre,post}` | alive and horizontal speed < 20 u/s for >= 1 s (64 ticks); every 8th tick of such a stretch; mean yaw per cell |
| Deaths / kills | `{T,CT}_deaths`, `{T,CT}_kills` | victim position of the victim's side; attacker position of the attacker's side (no team kills, no world damage) |
| First contact | `{T,CT}_first_contact` | the side's player (victim or attacker) at the round's first damage event between opposite sides |
| Utility | `{T,CT}_util_{smoke,molotov,flash,he}` | detonation position (`event_x/y`) by thrower side; molotov = `inferno_startburn` |
| Bomb | `plant_A`, `plant_B` | planter position at `bomb_planted` |

Sanity checks (stored in `meta`): nothing falls off the radar except 2 flashbang detonations (of 4,000+) that were dropped; at t = 0 s 99.9% of alive players are exactly on a known spawn spot (about 0.1% of samples, 4 of 3,840 per side, are not; the spawn spots were themselves derived from first-tick positions, so this is a consistency check rather than an independent one), and the distance to the nearest spawn spot grows as expected: share within 150 u of a spawn spot is 99.9% at 0.5 s, 82% (T) / 72% (CT) at 1 s and 47% (T) / 2.6% (CT) at 2 s (CT only has 5 distinct spawn spots).

![positions by phase](img/stats_positions.png)

Ts open on Long, Mid and the tunnels (0-20 s), spread across the map by 45-75 s and cluster on and around both sites post-plant; CTs sit on the A and B sides and in the mid corridor in every phase. Positions are noticeably more spread late in the round than in the first 20 s.

![holds](img/stats_holds.png)

Hold spots with the average view direction (arrows) are the main material for a "hold an angle" behaviour: CTs hold both sites, the short/mid exits and Long; Ts hold Mid, Long doors and the tunnel exits before committing.

![events](img/stats_events.png)

## Combat and body numbers

All of the following are in `combat.json`; the notes there give the precise definitions.

### Reaction and aim

`combat.json` is built on the 803 valid rounds (train 626, val 90, test 87) since the aim accuracy pass, with the shots selected by the alive and visible state of the tick before the shot (below, "Hit probability"; cache `$CS2BOT_DATA/processed/stats/combat_v3/`).

- **Reaction time** (appearance, defined from `visibility.parquet`, to first shot): p10/p25/p50/p75/p90 = 141 / 234 / 297 / 406 / 641 ms, n = 10,885 (from 21,812 appearances; 9.2% were pre-fired and are excluded, and 54.9% of the remaining appearances led to a shot within 1.5 s with the enemy visible on the frame before the shot, so the quantiles are conditional on shooting). By split p50 is 297 (train), 297 (test), 313 (val) ms. It rises mildly with distance (median 281 ms below 500 u, 328 ms at 1,500-2,000 u). Resolution is the 2-tick (31 ms) visibility frame. Before the aim accuracy pass the enemy had to be visible on the frame of the shot, which drops many first shots that kill (n 10,026 on the same rounds, 50.6% fired); the quantiles are the same on the 31 ms grid (mean 357.6 → 358.7 ms).
- When the crosshair was already within 5 degrees (yaw) at the appearance (65.1% of appearances) the median reaction is 281 ms; when a flick was needed it is 359 ms.
- **Time to aim** (yaw error < 5 degrees) when not already aimed: p50 281 ms, p25/p75 141 / 469 ms (n = 5,619); 6.6% never got within 5 degrees in 1.5 s.

![reaction](img/stats_reaction.png)

### Hit probability

Population: gun shots at a visible, alive enemy within a 10 degree cone of the crosshair, alive and visible on the tick before the shot (the victim of a killing shot is dead in the state of the shot's tick and often not marked visible on that frame: 32,144 of 88,604 gun shots; 27,726 with the state of the shot tick on the same rounds). P(hit) = a `player_hurt` by the same attacker/weapon on the same tick or up to 4 ticks later (in the data nearly all hurts are on the shot's own tick: in a check on one match 410 of the 417 hurts attributable within 20 ticks were at offset 0). Moving = speed > 34% of the weapon's max speed. Bins with < 20 shots are `null`. Rifle standing: 38.0 / 32.8 / 27.2 / 25.8 / 21.8% for 0-500 ... 2,000-3,000 u; rifle moving: 20.0 / 11.9 / 9.6 / 10.5 / 0%; rifle overall 29.2%. SMG standing 43.9 -> 25.6%; sniper standing 66 -> 61% (most AWP hits kill, so the former selection without killing shots gave 20 -> 34%). Pistol standing 30.7 -> 11.6%, moving 30.7 -> 16.0%. Overall hit share when a target is present: 29.5%, without one 4.7% (wallbangs, smoke, off-cone targets). With the former selection (alive and visible on the shot tick) on the same rounds: rifle standing 28.6 / 26.3 / 21.8 / 18.9 / 15.9%, overall 22.8%; rifle hit rate by bullet of the pull 18.7 / 24.8 / 27.2 / 23.4 / 16.5 / 20.2% against 24.8 / 30.2 / 33.1 / 31.4 / 25.0 / 26.1% now (bullets 1 / 2 / 3-4 / 5-7 / 8-12 / 13+, `hit_prob_by_bullet`; 31% of the first bullets are fired moving, 5-10% of the later ones).

Headshots (`hs_rate` = headshot kills / kills): pistol 78.1% (850 kills), SMG 54.1%, rifle 54.0% (3,289 kills), sniper 18.5%. Hitgroup = head share of damage events: rifle 20.6%, pistol 33.4%, sniper 14.7%.

![hit prob](img/stats_hit_prob.png)

### Trigger discipline

Method: weapon_fire events grouped into trigger pulls (a gap of more than 1.5 cycle times breaks a pull). The fire button was checked against it (`burst_method_check`): 10.4% of fire-button runs contain no shot at all (empty clip, switches), and on the rest the implied shot count (1 + run / cycle) matches the true count only 85% of the time, the same tap/burst/spray class 96% of the time. The events are exact, so they are used.

Rifle: taps 7.5% -> 62% from close to 2,000-3,000 u, sprays 65% -> 8%; overall tap 34%, burst (2-4) 30%, spray (5+) 37%, mean 4.3 shots per pull. Pistol is 65% taps overall, SMG 51% sprays, AWP/scout 88% taps (bursts here are quick re-shots).

![burst](img/stats_burst.png)

### Counter-strafing

Horizontal speed in the state at the shot: rifles p10/p25/p50/p75/p90 = 0 / 3.4 / 23 / 57 / 81 u/s; 86% of rifle shots are below 34% of the weapon's max speed (pistols 56%). Pooled over rifles and pistols: 81% under 34%, 24% under 5 u/s. At shots with a visible target in the cone the share under 34% is 78%.

### Speeds (replace the unverified constants)

Steady state (>= 0.75 s of unchanged key state, grounded, not scoped, not blocked) horizontal speed:

| mode | rifle median | ratio of the weapon's `max_speed` | n |
|---|---|---|---|
| run | 215 u/s (AK-47/Galil 215, M4A1-S/M4A4 225; knife 250) | 1.00 | 337,672 |
| walk (shift) | 111.8 u/s (AK 111.8, M4 117, knife 130) | 0.52 | 309,532 |
| crouch (duck held, moving) | 73.1 u/s (AK 73.1, M4 76.5) | 0.34 | 33,062 |

So `walk_speed_modifier` = 0.52 and `crouch_speed_modifier` = 0.34 of the weapon max speed, matching the community values listed in `constants.json` as unverified; they are now measured to three digits and equal for every weapon. Another 23k (run), 41k (walk) and 32k (crouch) samples with a key held but speed < 5 u/s (wall pressing) are excluded.

### Bomb timings

The dataset has no begin-plant/begin-defuse events, so these are estimates from the last uninterrupted button hold counted back from the completion event (fire button with C4 out for the plant, `use` for the defuse, both with speed < 30 u/s):

| | median | p10-p90 | n |
|---|---|---|---|
| plant | 3.125 s (200 ticks) | 3.125-3.44 | 367 of 416 plants |
| defuse with kit | 5.016 s | 5.016-5.016 | 51 |
| defuse without kit | 10.016 s | 10.016-10.016 | 39 |
| `bomb_planted` -> `bomb_exploded` | 41.0 s | 41.0 | 133 |

The defuse and plant medians are tick-exact and consistent with the community values (3.2 s / 5 s / 10 s; the data says 3.125 s for the plant). The bomb exploded 41 s after the plant event, one second more than the 40 s `mp_c4timer`.

### Duels

4,798 first engagements (first damage between two players in a round that ends with one of them killing the other within 4 s), two perspectives each. P(win) by own HP (rows) vs enemy HP (columns), HP buckets 1-20, 21-50, 51-80, 81-100: e.g. 81-100 vs 81-100 = 50% (by construction), 81-100 vs 1-20 = 81%, 1-20 vs 81-100 = 19%, 51-80 vs 81-100 = 33.5% (n = 905 per side). Weapon matchup (own category vs enemy): rifle vs pistol 74% (n = 957), rifle vs SMG 57%, sniper vs rifle 59%, rifle vs sniper 41%. Motion: a still player beats a moving player 73% of the time (n = 2,597), moving vs moving and still vs still are 50% by construction. The player who dealt the first damage wins 84% (selection effect: it is the one who shot first).

### Arrival times (s since freeze end, median with p25-p75; `times`)

T: OutsideLong 2.8 (2.2-4.3), TopofMid 1.4, OutsideTunnel 3.4, LongDoors 7.3 (6.0-13.2), UpperTunnel 7.0, LowerTunnel 17.4, Middle 23.4, Catwalk 29.1 (21.8-42.9), LongA 45.7 (25.2-70.0), BombsiteB 50.0 (29.6-75.6), BombsiteA 67.4 (48.5-84.4).
CT: MidDoors 2.5, UnderA 1.1, LongA 4.1 (4.0-4.6), BDoors 6.5, ExtendedA 7.8, BombsiteB 8.7 (8.0-9.8), ARamp 27.5, BombsiteA 33.4 (22.7-53.2) (A is reached by fewer CTs: 53% of rounds), Catwalk 16.3 (9.0-53.8).
`reach_share` in the file gives the share of rounds in which the side got there at all.

## Aim mechanism (`web/data/stats/aim.json`)

`python -m cs2bot.stats.build_aim` (about 3.5 min cold on 4 cores, 1 min from its cache in `$CS2BOT_DATA/processed/stats/aim_v2/`) measures the pros' crosshair mechanism from the 64 Hz view angles of the same 40 matches: onset delay, flick durations and endpoints, the pre-aimed adjustment, corrective submovements, the tracking noise as a second-order process, the aim point, the crosshair error at the shots, time to kill and shots per kill; the trigger (a readiness time and the pull hazard of the crosshair error), the next pull, the pull continuation per bullet, the release after a kill or a loss of sight, the stop before a moving shot and the strafes between pulls (`cs2bot/stats/aim_engaged.py`, fitted on the 30 train matches, checked on the 10 val + test); it also replays every recorded gun shot through the simulator's ballistics (`tools/aim_ballistics.mjs`; the replay settings, the hitbox placements and the sub-tick moment of flick shots are chosen on the train matches' shots, the val + test shots are the check). The aim point the bots aim at and the correction curve among flicks followed by a shot are measured on train as well; the other controller distributions of the first aim pass pool the 40 matches. Method and numbers: docs/SIM.md "Aim", "Body" and "Ballistics validation". From it: pros fire their first shot with the crosshair p50 1.6° from the enemy's head (1.2° when already aimed, 3.5° after a flick), 3.6° at < 500 u and 0.5° at 2,000-3,000 u; time to kill p50 0.19 s (a quarter of the kills are one-shot: 0 s); 16.7 gun shots per gun kill (rifles 19.5). The cache before v2 lost every killing shot (the victim is dead in the state of that tick): 34% of the hurts and half of the headshots; the numbers above include them.

## CT plans and throw choices (`web/data/stats/ctplans.json`)

`python -m cs2bot.stats.build_ctplans --jobs 2` (2 min cached, 7 min fresh) measures, on the 803 valid rounds of the 40 matches at 4 Hz with each player's own view (his perception at once, his teammates' after the 0.8125 s callout delay), the CT set-ups (a library of pro CT rounds with the team's buy class: each CT's held areas until his first own contact and his path to each), the CT reach of every place, the hazards of leaving a held area, of rotating to the other site and of a reactive throw (flash / HE / molotov at a located enemy), the per-round lineup shares, retake staging / save / escape positions and the round-win and 5 s survival logistics; fitted on train, scored on val / test. Pros rotate 1.02 times per round (58% of rounds), p50 41 s into the round and 15 s after the rotator was first told about a T on that side; reactive throws per round T 2.16 flashes, 0.33 HE, 0.95 molotovs, CT 1.22 / 0.92 / 0.75. Method, numbers and the simulator use: docs/SIM.md "CT plan layer and throw choices, measured"; format: docs/CONTRACTS.md.

## Caveats

- Hit probability is conditional on a visible target in a 10 degree cone, and the "visible" flag comes from the dataset's camera-based annotation (stricter than line of sight); hits without such a target are not in the table (2,658 hits). The target is alive and visible on the tick before the shot (since the aim accuracy pass): the victim of a killing shot is dead in the state of the shot's tick and often no longer marked visible on that frame (one checked match: 47 of 121 victims visible on the kill frame, 98 on the frame before). `build_combat.py --state-at-shot` rebuilds the former selection for comparison; `build_aim.py` keeps the shot tick for its own cache (`pick_targets(state_before=False)`). The simulator no longer reads the reaction quantiles (the pre-aimed onset is the trigger's measured readiness since that pass); they validate.
- Reaction times are conditional on shooting within 1.5 s and measured at a 31 ms resolution; shots at enemies the player was already tracking (pre-fires, 9.2%) are excluded.
- Bomb times are the last uninterrupted hold, not an explicit begin-event.
- The duel "first damage dealt" number is a selection effect and should not be used as a skill number.
- Sample sizes: shotguns and machine guns are too rare (2 and 0 kills) to give stats; `null` marks bins with < 20 samples.
