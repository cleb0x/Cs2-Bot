# Pros vs bots

The owner asked: *"can you put real pros against the bots to see how they play, then compare the gameplay."*
This part puts the simulator's bots into real pro rounds. One side replays a real round from its recording; the other side is played by bots that start from the state of the real players they replace. Each bot is then compared with that real player (his "ghost"), and the bots' fights against the recorded pros are counted.

```
node tools/pros_vs_bots.mjs                                            # web/data/pvb/summary.json (8 min, 4 workers)
NODE_PATH=/opt/node22/lib/node_modules node tools/pvb_figure.mjs       # docs/img/pvb_compare.png (5 s)
node tests/pvb_engine.mjs                                              # 10 engine tests (6 s)
NODE_PATH=/opt/node22/lib/node_modules node tests/pvb_smoke.mjs [--shots docs/img]   # the tab in Chromium (40 s)
# data, only needed again when the data or the shot measurement change (the bots play no part in them):
python -m cs2bot.data.export_pvb --rounds    # val+test rounds -> $CS2_PROCESSED/pvb/ (cs2bot/paths.py; 162 rounds, 72 MB, 3 min)
python -m cs2bot.data.export_pvb --shipped   # web/data/pvb/extras.json (exact shot angles and kits of the 24 shipped replays)
python -m cs2bot.data.pvb_shots              # web/data/pvb/shot_model.json (train split, 3 passes, about 6 min)
```

After the behaviour branch lands, `node tools/pros_vs_bots.mjs` and the figure command regenerate every number here.

The web app has a **Pros vs bots** tab: pick one of the 24 shipped pro rounds, the side the bots play, the start moment and the brain, and watch the bots next to the ghosts of the real players.

![The Pros vs bots tab](img/pvb_tab.png)

The image shows round `16d22dd71d_r00` with the bots as CT, 13 s in. Recorded Ts are normal orange dots. The bots are blue dots with a white diamond. The faint dashed blue rings with trails are the real CTs the bots replaced (their last 6 s), and a dotted line joins each bot to his real player. The side panel lists each bot's distance to his real player, both callouts, and the intents of the last 2 s (label rules of docs/BRAIN.md) for the bot and the real player.

## How a round is built

### The recorded side

- **Movement.** Every recorded player follows his 16 Hz track interpolated to the 64 Hz tick: position, view yaw and pitch, active weapon and the duck, walk and scope flags. The recording is fixed, so **the pros cannot react to the bots**. `tests/pvb_engine.mjs` checks that every living pro is exactly at his recorded pose on every tick (22,488 poses, error 0).
- **Health.** HP and armor are start values. After the hand-over only the simulator's damage changes them.
- **Grenades.** Every recorded smoke, flash, HE and molotov is thrown as a real simulator grenade. It is released at the thrower's recorded `weapon_fire` of that grenade and detonates at the recorded point and time. If no throw is found, the release time is the measured median flight before the detonation. From there the simulator's grenade rules apply (docs/SIM.md "Grenades"): flashes blind by view angle and line of sight, HE and fire damage by the formulas, smokes block sight, fires burn. A grenade whose thrower is dead in the simulation is not thrown. 2,836 of the 2,853 grenades of the 162 rounds (99.4%) have their recorded throw.
- **Bomb.** Pickups, voluntary drops, plants and defuses happen at their recorded times, but only when the simulated state allows them. A plant needs the recorded planter alive and carrying the bomb; the plant sound starts 3.125 s before. A defuse needs the defuser alive within 120 u of the simulated bomb.
- **Shots.** Every recorded gun shot is traced through the map at the bots. The next section has the details. Knife swings are not modelled.
- **Before the start moment** both sides follow the recording, with recorded HP and deaths and no simulated damage. So the smokes, fires, the bomb and what each team knows at the hand-over are those of the real round. Knowledge means enemies seen or heard, under the knowledge rules of docs/BRAIN.md, perceived at 16 Hz like the brain's dataset. The bots also inherit the damage their real team had dealt to each enemy (hit feedback).

### Recorded shots: where the bullet actually goes

No hit-probability table is used. A shot is a ray from the shooter's eye along his recorded view, modified only by measured or game-file mechanisms (`web/js/sim/shotmodel.js`, numbers in `web/data/pvb/shot_model.json`, measured by `cs2bot/data/pvb_shots.py` on the 30 train matches):

1. **View.** The exact 64 Hz yaw and pitch at the fire tick come from the export (`fire.yaw/pitch`). The 24 shipped replays get them from `extras.json`.
2. **Recoil.** The recorded view excludes the aim punch, so when a pro sprays he pulls his view down while his bullets climb. For 12,554 bullet hits of the train matches, the angle from the shooter's eye to the hit point, minus his view angle, was taken. Its median for shot k of a trigger pull, minus the median of the first shot, is the bullet's offset from the view. Shots ≤ 1.5 cycle times apart form one pull, as in docs/SIM.md. Rifle offsets: shot 3 −1.0°, shot 5 −3.6°, shot 8 −7.0°, shots 10+ about −8.5° (up). There is one table per weapon (AK-47, M4A4, M4A1-S, Galil, FAMAS, AWP, ...), with the category as fallback.
3. **Inaccuracy** follows the CS rule with the `weapons.vdata` values of each weapon and mode (scoped is mode 1):
   - stand or crouch inaccuracy;
   - plus the move inaccuracy times a linear ramp from 34% to 95% of the weapon's max speed;
   - plus the jump inaccuracy when airborne;
   - plus the accumulated fire penalty: each shot adds `fire`, which decays ×0.1 per recovery time, moving from the stand value to the final value over the transition bullets.

   The bullet leaves at a random offset of radius U × inaccuracy plus U × spread, at uniform angles, as in the game's FireBullets. This randomness is the game's own rule; it is not a fitted hit chance.
4. **Lag compensation, measured.** The shooter sees, and the server rewinds, the victim where he was a few ticks earlier. For the first bullets of real hits on moving victims (> 150 u/s), the median distance of the view ray from the victim's body axis is 12.0 u with the victim at the fire tick. It is smallest with the victim 5 ticks (78 ms) earlier, at 6.2 u (scan 0-12 ticks in `lag_scan`). The bots are therefore hit where they were 5 ticks before the shot.
5. **Hitboxes.** Head, chest, stomach, arm and leg capsules. Their heights are measured: the median height above the feet at which real rifle hits of each hitgroup pass the victim's body axis (train). Standing: head 61.2, chest 53.3, stomach 42.7, arm 51.4, leg 25.9 u. Crouched: head 48.9, chest 42.4, stomach 34.6 u. Hitgroups meet half-way between those medians. The widths are approximations of the CS2 hitboxes, with shoulders 18.6 u and limb radii 2.6-4.6 u.
6. **Trace.** The ray is traced against the map geometry (`los.intersect`; no penetration; smokes do not stop bullets) and the capsules of every living bot. The first capsule before the wall is the hit. It does the normal CS damage for that hitgroup (`combat.js` damage formula, armor, helmet).

**Validation**, on all 162 val+test rounds: every real gun shot is traced against the real opponents (lag-compensated) and compared with the real hurt events.

| Gun shots (162 rounds) | shots | real hits / shot | traced hits / shot | traced hit, given a real hit | real hit, given a traced hit | same victim, given both | head share of hits: real / traced |
|---|---|---|---|---|---|---|---|
| Rifle | 12,351 | 0.183 | 0.163 | 54% | 61% | 98% | 20% / 15% |
| Sniper | 447 | 0.459 | 0.333 | 58% | 80% | 99% | 15% / 11% |
| Pistol | 3,307 | 0.196 | 0.190 | 46% | 48% | 98% | 35% / 25% |
| SMG | 1,176 | 0.226 | 0.196 | 47% | 54% | 99% | 24% / 17% |

The traced shots hit about as often as the real ones (rifle 89%, pistol 97% of the real rate; sniper 73%), and when both hit, it is the same victim in 98-99% of cases. Shot by shot the trace reproduces about half of the real hits (see "Limits" for the causes). The 24 shipped replays give the same picture (rifle 0.160 real / 0.152 traced hits per shot); their replay events carry no hitgroup, so there is no real head share for them.

### The bots

- **Start state.** At the start moment the bots take over the real players' position (projected onto the nav mesh), view, HP, armor and helmet. They also take over the weapons in the real inventory at that moment: the gun in hand if it is a primary, else the first primary, and the pistol. Each bot keeps the grenades the real player still had (`kit`), the defuse kit and the bomb.
- **Brain.** The rule brain by default. The learned brain can be chosen in the tab; it is the smoke-test model (docs/BRAIN.md). There is also a 'stand still' baseline: the body holds its start spot and view, but still reacts, aims and shoots.
- **CT zones.** For a CT take-over after the round start, the rule brain's zones (`plan.CT.zones`) follow where each CT stands (rulebrain `CT_ZONES`), because that is his role in the real round. The T plan is the brain's own choice.
- **Shooting.** The bots shoot with the simulator's normal body and combat model (`body.js`, `combat.js`). Its hit chance is the measured pro `hit_prob` table; it is not the ray model above (see "Limits").

### Drop-outs and the end of the round

- **Drop-out.** A pro whose recording ends while he is still alive in the simulation drops out. He was killed in reality (by the player who is now a bot, or by someone else), or the real round ended. He leaves play at that moment: not alive, `dropped`, a `dropout` event, no kill event and nobody credited. He is drawn hollow and grey. The bots' team memory then counts him as gone, as the kill feed would have shown in the real round.
- **Round end.** CS rules apply, with the bots having to beat every pro themselves:
  - all bots dead → the pros win (for bots playing T: only before a plant);
  - all pros killed by the simulation → the bots win (for pros playing T: only before a plant);
  - bomb explosion, defuse and time as usual;
  - **if no pro is left in play and at least one dropped out, the round ends undecided** (`round_end { winner: null, reason: 'dropout' }`).

  So drop-outs never hand the bots a kill or a win.
- **Round clock.** The simulated round clock runs at least to 0.5 s after the real round end (unless the real round ended by time), so a recording is never cut short. Live time has no tactical pauses: pro rounds without a plant end by 115.0 s (the round clock) and every longer round had a plant (40 s bomb timer; `web/data/sim/pro_reference.json` `max_duration_without_plant`).
- **Reporting.** Kills between bots and pros are counted separately from drop-outs and from other deaths (C4, own grenades).

### Perception: no wallhack in either direction

The bots perceive the pros only through the normal knowledge model:
- sight: field of view, line of sight and smokes;
- footsteps from the recorded speed;
- the recorded gunshots and grenade throws.

`tests/pvb_engine.mjs` replays three rounds with the same proxies as `sim_engine.mjs`. Every bot target and shot was at a pro the bot saw (2,242 checks), and the rule brain read a pro's state only while the team saw him (736 reads). The pros have no knowledge of the bots at all, because they replay a fixed recording.

## The comparison

**Situation windows** (main numbers: the 162 val+test rounds exported from the 10 annotated val and test matches; test match `42c82cacb8` has a phantom player in every round and is skipped, as in docs/DATA.md):

- **Starts.** For every round and both sides, at the round start, +20 s, +45 s and 2 s after the plant (when there is one and the round is still running 1 s later). Both sides need a living player at the start.
- **End.** The window ends at the first kill involving the bot side, or after a horizon of 30 s from the round start and 15 s otherwise. After the first fight the situations diverge, so later numbers would not compare like with like.
- **Per bot, against his ghost:**
  - distance to the real player's position at the hand-over (+0 s, the start offset) and at +2, +5, +10 and +15 s (positions frozen at a death);
  - the same-callout rate (nav place vs recorded place, 8 Hz);
  - agreement of the intent labels (docs/BRAIN.md label rules on both trajectories, 2 Hz windows of 2 s, fully inside the window);
  - view-direction difference (|yaw difference|, 8 Hz);
  - survival over the window;
  - damage dealt and taken;
  - for the window, the first kill involving the bot side in the simulation against the first kill involving the replaced side in reality within the horizon: same pair, same players, which side won.
- **Baselines**, to make the numbers mean something:
  - **Stand still:** the bots hold their start spot and view (they still shoot). Simulated like the bots, with the same windows.
  - **Another pro, same moment:** the same side's real players of one different round (seeded, from another match), from the same start moment. They are paired one to one with this round's players by nearest position at the start and compared with them over the same window length as the bots. This is how much two real pros differ in comparable moments. At the round start everyone starts in spawn, so this is a fair baseline there; mid-round the paired players usually stand far apart already at the start (see the "distance at the hand-over" row).
  - **Nearest-spot pro:** for each real player, the real player of the same side, from any round of another match, who stood nearest to him (3-D) at the same start moment. It removes most of the start offset, so it answers: how differently does a real pro play from about the same spot at the same moment? Same window lengths as the bots.

**Full rounds.** From the round start to the end, with the drop-out rule, for both sides of every round: outcomes split by how the round ended, kills between bots and pros, and where the bots died against where the real players they replaced died. The numbers are for the rule-brain bots and for the stand-still baseline.

## Results

> **Numbers in this section** were measured before the behaviour change (PR #18, measured flash reactions). `web/data/pvb/summary.json` and `docs/img/pvb_compare.png` were regenerated after it; the headline numbers moved only slightly: at round start the bots are 368 / 854 / 1,362 u from the real player at +2 / +5 / +10 s (nearest-spot pro 302 / 903 / 1,324), and mid-round they still leave the spot faster than a pro. All tables here are refreshed again after the remaining simulator changes (aim, movement, decisions, economy) land.

`node tools/pros_vs_bots.mjs` (seed 1) ran in 477 s with 4 worker processes on the shared 4-CPU machine while other jobs were running. Runs are deterministic: two runs gave identical numbers in every field. All numbers below are from `web/data/pvb/summary.json`.

![Pros vs bots comparison](img/pvb_compare.png)

### Situation windows: where the bots go

Val+test, 162 rounds, 1,064 windows, 4,418 bot-windows (324 round-start windows, 740 mid-round take-overs). Distances are the median (25th-75th percentile) distance in units from each bot, or baseline player, to the real player the bot replaced. For scale, a player with a rifle runs at 210-225 u/s (`weapons.vdata`).

| Measure | Bots (rule brain) | Stand still | Another pro, same moment | Nearest-spot pro |
|---|---|---|---|---|
| Round start: distance at +2 s | 368 (61-738) | 429 (391-448) | 410 (75-705) | 302 (67-697) |
| Round start: +5 s | 851 (288-1,702) | 1,010 (754-1,117) | 919 (362-1,673) | 903 (389-1,557) |
| Round start: +10 s | 1,357 (632-2,204) | 1,498 (1,060-1,859) | 1,356 (687-2,108) | 1,322 (737-1,987) |
| Round start: +15 s | 1,386 (759-2,141) | 1,606 (1,130-2,064) | 1,404 (803-2,114) | 1,360 (821-1,946) |
| Mid-round: distance at the hand-over | 0 | 0 | 802 (382-1,461) | 35 (16-64) |
| Mid-round: +2 s | 266 (150-412) | 136 (34-224) | 860 (405-1,476) | 168 (75-305) |
| Mid-round: +5 s | 574 (297-873) | 267 (87-480) | 948 (492-1,540) | 345 (155-602) |
| Mid-round: +10 s | 902 (485-1,338) | 428 (159-776) | 1,104 (654-1,677) | 568 (268-962) |
| Mid-round: +15 s | 1,022 (574-1,599) | 578 (238-992) | 1,230 (695-1,822) | 719 (364-1,168) |
| Same callout: round start / mid-round | 28% / 44% | 13% / 61% | 28% / 20% | 28% / 54% |
| Same intent label (2 s windows) | 60% | 66% | 58% | 58% |
| View yaw difference p50 / share within 30° | 52° / 35% | 48° / 38% | 54° / 32% | 49° / 36% |
| Survived the window (the real player: 88%) | 100% | 100% | 87% | 88% |
| Damage dealt / taken per player and window | 11.7 / 1.8 | 4.4 / 1.3 | | |
| ... the real players they replaced, same windows | 18.8 / 19.5 | 23.8 / 24.3 | | |

Distance at +5 s / +10 s by start moment (bots / stand still / nearest-spot pro): +20 s 584 / 295 / 371 and 909 / 474 / 593; +45 s 588 / 228 / 286 and 912 / 391 / 531; 2 s after the plant 473 / 280 / 391 and 848 / 339 / 585.

Intent labels of the 2 s windows (docs/BRAIN.md label rules on both trajectories):

| Share of windows | hold | peek | push | fall back | rotate |
|---|---|---|---|---|---|
| Bots as T | 55% | 2% | 3% | 4% | 36% |
| The real Ts they replaced | 64% | 4% | 5% | 3% | 24% |
| Bots as CT | 72% | 1% | 2% | 3% | 23% |
| The real CTs they replaced | 66% | 4% | 3% | 3% | 25% |

The first kill involving the bot side in the window, against the first kill involving the replaced side in the real round within the same horizon:

| | Bots | Stand still | Real round |
|---|---|---|---|
| Windows with such a kill | 23% | 10% | 62% |
| Won by the bots' side (real: by the replaced side) | 91% | 78% | 50% |
| Time to it, p50 | 10.9 s | 6.4 s | 7.8 s |
| When both had one: same two players / same killer and victim | 23% / 8% (n 181) | 40% / 21% (n 94) | |
| When both had one: same side won | 50% | 57% | |

### Full rounds

324 full rounds (both sides of the 162 rounds) from the round start with the drop-out rule:

| | Bots (rule brain) | Stand still |
|---|---|---|
| Bots won / pros won / undecided | 47 / 0 / 277 | 5 / 11 / 308 |
| How the decided rounds ended | all Ts killed 25, all CTs killed 14, bomb exploded 6, time 1, bomb defused by the bots 1 | pros: bomb exploded 6, time 5; bots: time 5 |
| Kills: bots on pros / pros on bots / other deaths | 868 / 25 / 9 | 58 / 1 / 3 |
| K/D of the bots against the pros | 34.7 | 58 |
| Drop-outs per round | 2.3 | 4.8 |
| Bot deaths per round (the real players they replaced: 3.4) | 0.10 | 0.01 |
| Damage per round: bots on pros / pros on bots | 294 / 18 | 37 / 1 |

Where they died (top callouts): bots BombsiteB 6, LongDoors 5, UpperTunnel 4, ShortStairs, LongA and BDoors 3 each (33 deaths in all); the real players they replaced BombsiteB 124, MidDoors 124, LongDoors 97, LongA 94, ExtendedA 93, UpperTunnel 77. The bots die too rarely for a per-callout comparison.

**The 24 shipped replays** (164 windows, 701 bot-windows) show the same picture. Round start, +5 / +10 s: bots 798 / 1,299 u, another pro 882 / 1,329, nearest-spot pro 906 / 1,357. Mid-round, +5 / +10 s: bots 570 / 846 u, nearest-spot pro 409 / 622, stand still 287 / 466. Same callout mid-round: bots 46%, nearest-spot pro 50%, stand still 60%. Full rounds: bots won 12, pros 0, undecided 36; kills 149 against 5.

### Check of the simulator's flash rule on real players

The pros' grenades are real simulator grenades, so the simulator's flash rule can be checked on real play: each round is replayed with both sides recorded, and the 951 recorded flashes of the 162 rounds pop at their real points and times, in front of the real players at their real positions and with their real views (their real turning away included). The rule then decides who is blinded and for how long (docs/SIM.md "Grenades": the measured duration fit by view angle and distance, line of sight from the pop to the eye, else × 0.15 if only the body is in sight; a blind counts from 0.1 s, as in the simulator's flash event). The pro rates are `utility.json` `flash.per_flash.all`: all buys of the 6 matches that log `player_blind`, which are mostly other matches.

| Per flash, by the thrower's side | Rule on real players, T | Pros, T | Rule on real players, CT | Pros, CT |
|---|---|---|---|---|
| Flashes | 573 | 615 | 378 | 376 |
| Enemies blinded | 0.71 | 0.91 | 0.64 | 0.81 |
| Enemies blinded for more than 1 s | 0.57 | 0.65 | 0.50 | 0.61 |
| Teammates blinded (thrower excluded) | 0.38 | 0.80 | 0.63 | 0.90 |
| Enemy blind duration p50 (s) | 3.11 | 2.65 | 3.43 | 3.03 |
| Teammate blind duration p50 (s) | 0.99 | 0.97 (both sides) | 0.94 | |

With real throws and real views, the rule blinds 79% as many enemies as the real flashes did, 81-87% of the blinds over 1 s, and 48% (T) / 70% (CT) of the teammates. The bots in the simulator blind 0.41 (T) and 0.36 (CT) enemies per flash (docs/SIM.md on main, full-buy rounds; pros 0.87 / 0.74). So about two thirds of the bots' gap comes from where the bots throw and how they turn, which is where the hand-set avoidance chances act (`FLASH_AVOID` in body.js). The rest is the rule itself, which misses short and teammate blinds, plus the different match sets. The 24 shipped replays (130 flashes): enemies 0.67 (T) / 1.00 (CT), teammates 0.43 / 0.61.

### What it shows about how the bots play

- **From the round start, the bots' routes are as different from the real player's as another pro's.** At +5 / +10 / +15 s the bots are 851 / 1,357 / 1,386 u from the real player. A real pro from another round is 919 / 1,356 / 1,404 u away (nearest-spot pro: 903 / 1,322 / 1,360). Both have the same 28% same-callout rate. Pros themselves vary this much from round to round, so position alone does not separate the bots from a pro in the first 15 s.
- **Mid-round the bots leave the spot; the pros stay.** Taken over at +20 s, +45 s or after the plant, the bots are 574 u from the real player after 5 s and 902 u after 10 s. A real pro who stood at about the same spot (35 u median) is 345 / 568 u away, and a bot that does not move at all is closer still (267 / 428 u). The bots keep the real player's callout 44% of the time, against 54% for the nearest-spot pro and 61% for standing still. At the take-over the rule brain starts a fresh T plan from its first stop, and each CT walks to a spot of the zone he stands in, so the bots relocate where a pro holds.
- **The bots rotate more and peek and push less.** As T they move through the map ("rotate") in 36% of the 2 s windows against 24% for the real Ts. They peek in 2% (real 4%) and push in 3% (real 5%). As CT they hold more (72% against 66%) and peek in 1% against 4%. The overall label agreement (60%) on its own says little: a bot that never moves agrees 66% of the time, because pros hold most of the time.
- **They look about as differently as two pros do.** The median view difference is 52° for the bots and 49° for the nearest-spot pro; 35% and 36% are within 30°.
- **They meet the enemy later and less often.** The bots' side had a kill in 23% of the windows and the real players in 62%; the median first kill came at 10.9 s against 7.8 s. When both had one, it involved the same two players in 23% of cases. Much of this is the method: the pros keep playing against opponents who are no longer there and never come looking for the bots. These numbers cannot separate that from the bots' own movement.
- **Fights are not a fair test.** The bots' side won 91% of these first fights, and the real replaced side won 50%. A bot that only stands still also wins 78%. The bots took 1.8 damage per window against 19.5 for the real players. Over full rounds the bots killed 868 pros and lost 25, and won every decided round. This measures bots against opponents who cannot see or react to them. It does not show that the bots out-aim pros.

## Limits

- **The pros cannot react.** The recording is fixed. Pros walk into bots they never see, keep shooting at where their real opponent was, and drop out when their real life ended. So the fight numbers (kills, first fight won, survival) measure the bots against a blind opponent. They are an upper bound on how well the bots fight; the stand-still baseline shows how much of that is the blindness. The movement, position, view and intent numbers before the first kill are the fair part of the comparison.
- **Two different shot models.** Recorded shots are traced (mechanism above, 89% of the real rifle hit rate). Bot shots use the simulator's measured hit-chance table. The two sides' accuracy is calibrated to the same pro data, but not by the same mechanism.
- **Shot tracing misses some real hits.** 54% of real rifle hits are reproduced and 61% of traced hits are real hits. Known causes:
  - no wall penetration, and map geometry that is coarser than the game's: for 9.5% of the real rifle hits and 21% of the real sniper hits, the recorded view ray (with the recoil offset, no spread) meets map geometry before it reaches the victim (lag-compensated pose; all 162 rounds);
  - CS2 sub-tick shot timing: the view between two ticks is not in the data;
  - the per-shot spread of the recoil pattern around its median;
  - per-player ping: one measured lag for everyone;
  - the 16 Hz positions of the victims in the validation.

  Head shots are under-represented (rifle 15% of the traced hits, 20% of the real ones).
- **16 Hz recording.** Positions and views between frames are interpolated. Shots use exact 64 Hz angles and positions.
- **Drop-outs.**
  - A round becomes undecided as soon as the remaining pros' recordings end. This happens to most full rounds, because the bots rarely kill every pro before the real deaths and the real round end.
  - After a drop-out the bots know the pro is gone (kill feed), as in the real round. A dropped-out pro takes no further part, even if in the simulation he would still be alive.
- **Mid-round take-over.**
  - The rule brain was built to play from the round start. At +20 / +45 s it draws a fresh T plan, and T routes start from their first stop.
  - The CT zones follow the take-over position.
  - Both make the bots move away from where they were taken over; this is part of the mid-round distance gap above.
- **Baselines.** The real-pro baselines come from other matches (other teams). The nearest-spot pro still starts 35 u (median) away mid-round. The stand-still baseline also shoots, so its fight numbers are not zero.
- **The learned brain** is the smoke-test model, so its numbers are not reported. It can be watched in the tab.
- **Grenades.** Recorded grenades detonate where they did in reality even if a bot now stands in the way (no bounces). Decoys are not thrown.
- **Knife.** Knife swings are not modelled. None of the 1,125 real kills of the 162 rounds was a knife kill.

## Outcome tables met on the way

The recorded side uses no outcome table: shots, grenades and the bomb follow mechanisms. These hand-set or tabulated outcome probabilities remain in the simulator code this work runs on, each with the measured mechanism that could replace it:

- **Bot shots** (`combat.js` `hit_prob`, a measured P(hit) table, and an assumed body hitgroup split). Replace with the ray trace of `shotmodel.js` (recoil, CS inaccuracy, measured hitboxes, map trace), driven by a measured aim error: the angle between a pro's view and the victim's body at each fire tick, by time since first sight and target speed (train split). The trace already gives 89% of the real rifle hit rate from real views.
- **Flash avoidance** (`body.js` `FLASH_AVOID`: team 0.85, enemy 0.7, dodge 0.75 / 0.3 while fighting; `grenades.js` `DODGE_S` 0.8 s). Replace with the measured turn: from real players' recorded yaw around flashes they could see or hear, the reaction delay and turn speed distributions. The check above shows that real views alone give 79% of the real enemy blinds.
- **Flash blind thresholds** (`grenades.js`: body-only sight × 0.15, full blind from 1.2 s, can see below 0.7): fit to the `player_blind` durations of the 6 matches that log them, split by eye / body line of sight.
- **Strafing in duels** (`body.js`: P 0.02 per tick beyond 600 u). Replaced since by the measured strafe rate and key-hold time between pulls and the measured stop-to-shot time (docs/SIM.md "Body", trigger pass).
- **Plans and positions** (`rulebrain.js`: T plan and CT setup weights tuned to the plant split, mid-round reposition P 0.35, second-best angle P 0.3). Replace with frequencies measured from pro positions in the same situation. The mid-round numbers above show the bots relocate where pros hold.

## Files

| File | Role |
|---|---|
| `web/js/sim/recorded.js` | Recordings, the recorded side (drivers), hand-over, grenades, bomb, drop-out and end rules, ghosts (`PvbRound`) |
| `web/js/sim/shotmodel.js` | Recoil, CS inaccuracy, lag-compensated hitbox capsules, ray tracing of recorded shots |
| `web/js/sim/pvbmetrics.js` | Label rules, recording frames, window / baseline / round metrics, live per-bot readout |
| `web/js/sim/world.js`, `index.js` | Additive hooks: `p.driver`, `world.endRule`, `world.damageFilter`, `Sim.onBuild` (docs/CONTRACTS.md) |
| `web/js/pvb.js`, `web/css/app.css`, `web/index.html` | The tab |
| `tools/pros_vs_bots.mjs` | Runner: windows, baselines, full rounds, shot validation, 4 worker processes → `web/data/pvb/summary.json` |
| `tools/pvb_figure.mjs` | `docs/img/pvb_compare.png` |
| `cs2bot/data/export_pvb.py`, `cs2bot/data/pvb_shots.py` | Round export with shot extras and kits; shot model measurement |
| `web/data/pvb/shot_model.json`, `extras.json`, `summary.json` | Measured shot model (20 kB), shipped-replay extras (120 kB), results (229 kB) |
| `docs/img/pvb_tab.png`, `pvb_mobile.png`, `pvb_compare.png` | The tab (desktop, 390 px; from `tests/pvb_smoke.mjs --shots docs/img`), the comparison figure |
| `tests/pvb_engine.mjs`, `tests/pvb_smoke.mjs` | Engine tests (Node), tab test (Chromium) |
