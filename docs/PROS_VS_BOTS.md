# Pros vs bots

The owner asked: *"can you put real pros against the bots to see how they play, then compare the gameplay."*
This part puts the simulator's bots into real pro rounds. One side replays a real round from its recording; the other side is played by bots that start from the state of the real players they replace. Each bot is then compared with that real player (his "ghost"), and the bots' fights against the recorded pros are counted.

```
node tools/pros_vs_bots.mjs --cache <dir> --budget 540                 # web/data/pvb/summary.json (2 workers, 20 min of worker time; run it until it writes the summary)
node tools/pros_vs_bots.mjs --shots-only --out <file>                  # only the recorded-shot validation (15 s; same numbers as the summary)
NODE_PATH=/opt/node22/lib/node_modules node tools/pvb_figure.mjs       # docs/img/pvb_compare.png (1 s)
node tests/pvb_engine.mjs                                              # 11 engine tests (14 s)
NODE_PATH=/opt/node22/lib/node_modules node tests/pvb_smoke.mjs [--shots docs/img]   # the tab in Chromium (30 s)
# data, only needed again when the data change (the bots play no part in them):
python -m cs2bot.data.export_pvb --rounds    # val+test rounds -> $CS2_PROCESSED/pvb/ (cs2bot/paths.py; 176 rounds, 82 MB, 35 s)
python -m cs2bot.data.export_pvb --shipped   # web/data/pvb/extras.json (exact shot fields and kits of the 24 shipped replays)
```

With `--cache <dir> --budget <s>` each round's results are kept in `<dir>`, and no new round starts after `<s>` seconds; the same command, run again, continues and writes the summary once every round is done (the results do not depend on how the run is split; clear `<dir>` after a code or data change). Without `--cache` it is one run. The shot validation's comparison with the ballistics replay reads `$CS2_PROCESSED/stats/aim_v2/shots.json` (`python -m cs2bot.stats.build_aim`); without it that part is skipped.

The web app has a **Pros vs bots** tab: pick one of the 24 shipped pro rounds, the side the bots play, the start moment and the brain, and watch the bots next to the ghosts of the real players.

![The Pros vs bots tab](img/pvb_tab.png)

The image shows round `16d22dd71d_r00` with the bots as CT, 13 s in. Recorded Ts are normal orange dots. The bots are blue dots with a white diamond. The faint dashed blue rings with trails are the real CTs the bots replaced (their last 6 s), and a dotted line joins each bot to his real player. The side panel lists each bot's distance to his real player, both callouts, and the intents of the last 2 s (label rules of docs/BRAIN.md) for the bot and the real player. At this moment three bots hold within 150-280 u of their real players (Catwalk, MidDoors, B doors against B site), P1 holds ShortStairs while the real P1 held MidDoors (920 u), and P2 is rotating through ExtendedA while the real P2 held B site (2,724 u). Below the panel, the tab repeats the medians over all 176 val+test rounds from `summary.json`.

## How a round is built

### The recorded side

- **Movement.** Every recorded player follows his 16 Hz track interpolated to the 64 Hz tick: position, view yaw and pitch, active weapon and the duck, walk and scope flags. The recording is fixed, so **the pros cannot react to the bots**. `tests/pvb_engine.mjs` checks that every living pro is exactly at his recorded pose on every tick (14,293 poses after the hand-over and 33,394 poses and HP values before it, error 0).
- **Health.** HP and armor are start values. After the hand-over only the simulator's damage changes them.
- **Grenades.** Every recorded smoke, flash, HE and molotov is thrown as a real simulator grenade. It is released at the thrower's recorded `weapon_fire` of that grenade and detonates at the recorded point and time. If no throw is found, the release time is the measured median flight before the detonation. From there the simulator's grenade rules apply (docs/SIM.md "Grenades"): flashes blind by view angle and line of sight, HE and fire damage by the formulas, smokes block sight, fires burn. A grenade whose thrower is dead in the simulation is not thrown. 3,120 of the 3,137 grenades of the 176 rounds (99.5%) have their recorded throw.
- **Bomb.** Pickups, voluntary drops, plants and defuses happen at their recorded times, but only when the simulated state allows them. A plant needs the recorded planter alive and carrying the bomb; the plant sound starts 3.125 s before. A defuse needs the defuser alive within 120 u of the simulated bomb.
- **Shots.** Every recorded gun shot goes through the simulator's ballistics from the recorded view (next section). Knife swings are not modelled.
- **Before the start moment** both sides follow the recording, with recorded HP and deaths and no simulated damage. So the smokes, fires, the bomb and what each team knows at the hand-over are those of the real round. Knowledge means enemies seen or heard, under the knowledge rules of docs/BRAIN.md, perceived at 16 Hz like the brain's dataset. The bots also inherit the damage their real team had dealt to each enemy (hit feedback).

### Recorded shots: the ballistics replay

A recorded gun shot goes through the simulator's canonical shot model, `ballistics.traceShot` (docs/CONTRACTS.md "Ballistics", docs/SIM.md "Ballistics"), exactly as the ballistics replay of docs/SIM.md "Ballistics validation" (`tools/aim_ballistics.mjs`) replays the pros' shots (`recordedShot` in `web/js/sim/recorded.js`). No hit-probability table is used:

1. **Eye and view.** The eye is the shooter's recorded feet at the fire tick plus `eyeHeight(duck_amount)`. The view is the exact 64 Hz yaw and pitch of the fire tick (`fire.yaw/pitch` of the export; the 24 shipped replays get them from `extras.json`).
2. **Weapon state.** A rested `GunState` is stepped tick by tick through the shooter's previous shots of the same weapon within 2 s, firing at each of them, with the shot's weapon mode (scoped, silencer) and stance (the replay's `gunAt`). It gives the accumulated accuracy penalty (CS recovery rule, `weapons.vdata` values) and the aim punch of the spray (the reconstructed recoil table with the fitted axis scales).
3. **Spread.** CS inaccuracy from the stance, the recorded speed and walk key, air and the penalty; the bullet leaves at the game's random offset (radius U × inaccuracy plus U × spread). This randomness is the game's own rule, not a fitted hit chance. A shotgun traces each pellet (`num_bullets`).
4. **Replay settings** (aim.json `ballistics.replay`, fitted by log-likelihood on the train matches): the shot leaves at a uniform sub-tick moment between the previous tick's view and the fire tick's view (the export's `dyaw`, `dpitch`), with a Gaussian of 8 u at the cone target's distance (what the 64 Hz record cannot show: the sub-tick view, victim animation), and every other player is where he was 4 ticks (62.5 ms) earlier (lag compensation; in the simulation the pose stored 4 ticks before).
5. **Trace.** The ray is traced against the CS2 hitbox capsules of every living player but the shooter and against the map (bullets stop at the first player or wall; no penetration; smokes do not stop bullets). A bot that is hit takes the normal CS damage for the hitgroup (`combat.js` damage formula, armor, helmet). A teammate in the line of fire stops the bullet and takes no damage.

**Validation** on the val+test rounds (`tools/pros_vs_bots.mjs`, numbers in Results): every real gun shot goes through this path against the real players (16 draws per shot) and is compared with the real hurts; for the replay's population (an enemy within 10° of the view, no wallbang hurt) it is also joined shot by shot with the ballistics replay of the same shots, computed from the 64 Hz shot records of `build_aim.py`.

### The bots

- **Start state.** At the start moment the bots take over the real players' position (projected onto the nav mesh), view, HP, armor and helmet. They also take over the weapons in the real inventory at that moment: the gun in hand if it is a primary, else the first primary, and the pistol. Each bot keeps the grenades the real player still had (`kit`), the defuse kit and the bomb.
- **Brain.** The rule brain by default. The learned brain can be chosen in the tab; it is the smoke-test model (docs/BRAIN.md). There is also a 'stand still' baseline: the body holds its start spot and view, but still reacts, aims and shoots.
- **CT zones.** For a CT take-over after the round start, the rule brain's zones (`plan.CT.zones`) follow where each CT stands (rulebrain `CT_ZONES`), because that is his role in the real round. The T plan is the brain's own choice.
- **Shooting.** The bots shoot with the simulator's normal body: the crosshair moves by the aim controller measured from pro view angles (`aim.js`), the trigger by the measured hazard (`body.js`), and the bullet goes through the same `ballistics.traceShot` as the recorded shots. Both sides' bullets therefore follow one mechanism; what differs is where the crosshair is: recorded for the pros, the measured controller for the bots.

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

`tests/pvb_engine.mjs` replays three rounds with the same proxies as `sim_engine.mjs`. Every bot target and shot was at a pro the bot saw (2,297 checks), and the rule brain read a pro's state only while the team saw him (950 reads). The pros have no knowledge of the bots at all, because they replay a fixed recording.

## The comparison

**Situation windows** (main numbers: the 176 val+test rounds exported from the 10 annotated val and test matches, every round whose 10 players have no missing rows; the test match `42c82cacb8` with its phantom player id 10 is included since the loader fix of PR #16, docs/DATA.md):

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

`node tools/pros_vs_bots.mjs --cache <dir> --budget 540` (seed 1, 2 worker processes, nice) ran on the code of main `36a77f8` (PR #31, aim accuracy) in two invocations of 543 s and 151 s (1,179 s of worker time) on the shared 4-CPU machine. Runs are deterministic: a second run on byte-identical code, split differently between the invocations, gave the same summary in every field but the timing. All numbers below are from `web/data/pvb/summary.json`.

![Pros vs bots comparison](img/pvb_compare.png)

### Situation windows: where the bots go

Val+test, 176 rounds, 1,160 windows, 4,817 bot-windows (352 round-start windows, 808 mid-round take-overs). Distances are the median (25th-75th percentile) distance in units from each bot, or baseline player, to the real player the bot replaced. For scale, a player with a rifle runs at 210-225 u/s (`weapons.vdata`).

| Measure | Bots (rule brain) | Stand still | Another pro, same moment | Nearest-spot pro |
|---|---|---|---|---|
| Round start: distance at +2 s | 403 (89-701) | 429 (392-448) | 388 (67-707) | 282 (61-697) |
| Round start: +5 s | 914 (320-1,664) | 1,013 (756-1,118) | 823 (299-1,656) | 887 (358-1,488) |
| Round start: +10 s | 1,355 (677-2,167) | 1,505 (1,056-1,856) | 1,290 (625-2,080) | 1,315 (719-1,951) |
| Round start: +15 s | 1,394 (787-2,170) | 1,615 (1,138-2,063) | 1,329 (797-2,082) | 1,331 (807-1,940) |
| Mid-round: distance at the hand-over | 0 | 0 | 849 (380-1,529) | 34 (15-61) |
| Mid-round: +2 s | 194 (99-304) | 133 (33-224) | 898 (430-1,556) | 163 (71-298) |
| Mid-round: +5 s | 387 (185-624) | 264 (84-479) | 986 (507-1,611) | 345 (161-601) |
| Mid-round: +10 s | 590 (307-937) | 427 (151-780) | 1,070 (585-1,698) | 563 (264-949) |
| Mid-round: +15 s | 700 (389-1,110) | 578 (241-1,001) | 1,172 (635-1,802) | 738 (383-1,172) |
| Same callout: round start / mid-round | 27% / 54% | 13% / 61% | 29% / 20% | 28% / 55% |
| Same intent label (2 s windows) | 62% | 66% | 59% | 57% |
| View yaw difference p50 / share within 30° | 48° / 36% | 47° / 38% | 53° / 33% | 47° / 37% |
| Survived the window | 99.5% (the real players: 88%) | 99.6% (84%) | 87% | 88% |
| Damage dealt / taken per player and window | 11.4 / 2.3 | 4.4 / 1.5 | | |
| ... the real players they replaced, same windows | 17.9 / 19.2 | 23.9 / 24.9 | | |

The stand-still windows end at their own first kill, so their real-player numbers cover other stretches of the real round than the bots' windows. Distance at +5 s / +10 s by start moment (bots / stand still / nearest-spot pro): +20 s 407 / 290 / 375 and 619 / 458 / 594; +45 s 375 / 222 / 286 and 566 / 379 / 505; 2 s after the plant 319 / 286 / 367 and 528 / 411 / 575.

Intent labels of the 2 s windows (docs/BRAIN.md label rules on both trajectories):

| Share of windows | hold | peek | push | fall back | rotate |
|---|---|---|---|---|---|
| Bots as T | 67% | 3% | 5% | 2% | 23% |
| The real Ts they replaced | 64% | 3% | 5% | 3% | 25% |
| Bots as CT | 67% | 3% | 4% | 2% | 24% |
| The real CTs they replaced | 66% | 4% | 3% | 3% | 25% |

The first kill involving the bot side in the window, against the first kill involving the replaced side in the real round within the same horizon:

| | Bots | Stand still | Real round |
|---|---|---|---|
| Windows with such a kill | 26% | 9% | 62% |
| Won by the bots' side (real: by the replaced side) | 91% | 79% | 50% |
| Time to it, p50 | 10.4 s | 5.3 s | 7.8 s |
| When both had one: same two players / same killer and victim | 23% / 11% (n 231) | 45% / 18% (n 89) | |
| When both had one: same side won | 52% | 43% | |

### Full rounds

352 full rounds (both sides of the 176 rounds) from the round start with the drop-out rule:

| | Bots (rule brain) | Stand still |
|---|---|---|
| Bots won / pros won / undecided | 59 / 4 / 289 | 6 / 13 / 333 |
| How the decided rounds ended | bots: all Ts killed 32, bomb exploded 12, all CTs killed 11, bomb defused 2, time 2; pros: time 3, bomb exploded 1 | pros: bomb exploded 7, time 6; bots: time 6 |
| Kills: bots on pros / pros on bots / other deaths | 936 / 19 / 8 | 54 / 2 / 4 |
| K/D of the bots against the pros | 49.3 | 27 |
| Drop-outs per round | 2.3 | 4.8 |
| Bot deaths per round (the real players they replaced: 3.3) | 0.07 | 0.01 |
| Damage per round: bots on pros / pros on bots | 289 / 16 | 35 / 1 |

By side (rule brain): as T the bots won 23 of the 26 decided rounds (all CTs killed 11, bomb exploded 12; the pros won 3 on time), as CT 36 of 37 (all Ts killed 32, defuse 2, time 2; the pros won 1 by the explosion). Where they died (top callouts): bots LongA 7, UpperTunnel 4, LongDoors 4, MidDoors 3 (26 deaths in all); the real players they replaced MidDoors 133, BombsiteB 129, ExtendedA 108, LongA 103, LongDoors 102, UpperTunnel 85. The bots die too rarely for a per-callout comparison.

**The 24 shipped replays** (164 windows, 701 bot-windows) show the same picture. Round start, +5 / +10 s: bots 943 / 1,494 u, another pro 882 / 1,341, nearest-spot pro 907 / 1,357. Mid-round, +5 / +10 s: bots 377 / 585 u, nearest-spot pro 412 / 637, stand still 272 / 461. Same callout mid-round: bots 57%, nearest-spot pro 50%, stand still 61%. Full rounds: bots won 8, pros 0, undecided 40; kills 138 against 0.

### Recorded shots

Every real gun shot of the 176 val+test rounds goes through the Pros vs bots shot path (`recordedShot`, 16 draws per shot) against the real players and is compared with the real hurts. A real hit is a gun hurt of an enemy by the shooter at the shot's tick; "traced" values are expected values over the draws.

| Gun shots (176 rounds) | shots | real hits / shot | traced hits / shot | traced / real | traced hit, given a real hit | real hit, given a traced hit | same victim, given both | head share of hits: real / traced |
|---|---|---|---|---|---|---|---|---|
| Rifle | 13,199 | 0.181 | 0.124 | 69% | 39% | 57% | 98% | 20% / 15% |
| Pistol | 3,560 | 0.193 | 0.165 | 85% | 39% | 46% | 98% | 35% / 19% |
| SMG | 1,387 | 0.217 | 0.157 | 72% | 40% | 56% | 99% | 24% / 17% |
| Sniper | 498 | 0.454 | 0.230 | 51% | 39% | 77% | 99% | 14% / 11% |
| All | 18,645 | 0.193 | 0.137 | 71% | 39% | 55% | 98% | 23% / 16% |

**Against the ballistics replay.** The same shots, in the replay's population (an enemy within 10° of the view, no wallbang hurt), are joined shot by shot with the ballistics replay of `tools/aim_ballistics.mjs` (48 draws per shot) computed from the 64 Hz shot records of `$CS2_PROCESSED/stats/aim_v2/shots.json`. Recomputed here, the replay gives 0.175 hits per shot on the 13,992 val+test shots of its population, as `aim.json` `ballistics.calibration.val_test` does (0.1757).

| Replay population, joined | shots | ballistics replay, hits / shot | Pros vs bots path, hits / shot | mean \|difference\| per shot | ... from Monte Carlo noise alone | real hits / shot | hits in shots.json / shot |
|---|---|---|---|---|---|---|---|
| Rifle | 9,271 | 0.167 | 0.173 | 0.059 | 0.049 | 0.252 | 0.179 |
| Pistol | 3,115 | 0.179 | 0.188 | 0.068 | 0.058 | 0.221 | 0.154 |
| SMG | 1,046 | 0.202 | 0.208 | 0.071 | 0.060 | 0.287 | 0.272 |
| Sniper | 465 | 0.244 | 0.246 | 0.084 | 0.062 | 0.486 | 0.486 |
| All | 13,898 | 0.175 | 0.182 | 0.063 | 0.052 | 0.255 | 0.190 |

- **The recorded pros hit at the replay's rate.** The Pros vs bots path gives 0.182 hits per shot where the replay gives 0.175 (+4%; rifle +4%, pistol +5%, SMG +3%, sniper +1%). Shot by shot the two differ by 0.063 on average, of which 0.052 is what two Monte Carlo estimates of the same probability (16 and 48 draws) differ by. The rest, and the 4%, come from the victims' poses: the Pros vs bots path places them at their 16 Hz poses interpolated to the lag-compensated moment, the replay at their 64 Hz poses moved back along their velocity.
- **Both hit less often than the pros did.** On this population the real hit rate is 0.255 per shot: the replay reaches 69% of it and the recorded pros 71% (rifle 69%, pistol 85%, SMG 72%, sniper 51%). The causes are those of the replay (docs/SIM.md "Ballistics validation" and "Known gaps").
- **shots.json misses the hits of the silenced weapons.** The M4A1-S, USP-S, MP5-SD and R8 hurts carry the weapon id of the M4A4, P2000, MP7 and Deagle in the data, and `build_aim.py` attributes a hurt only to a shot of the same weapon id. In the joined population all 902 real hits that shots.json misses are such hurts: its 2,651 M4A1-S shots have no hit (real 0.256 per shot) and its 970 USP-S shots none (real 0.213). So the "recorded" hit rate of the replay (0.190 here, 19.2% in docs/SIM.md on val+test, 18.8% on all matches) counts every M4A1-S and USP-S hit as a miss, and the replay's hitbox placement, recoil axis scales and replay settings were fitted on those records. The Pros vs bots validation counts any gun hurt by the shooter at the shot's tick, whatever its weapon id.

The 24 shipped replays give the same picture: rifle 0.159 real against 0.114 traced hits per shot, pistol 0.181 against 0.149; their replay events carry no hitgroup, so there is no real head share for them.

### Check of the simulator's flash rule on real players

The pros' grenades are real simulator grenades, so the simulator's flash rule can be checked on real play: each round is replayed with both sides recorded, and the 1,054 recorded flashes of the 176 rounds pop at their real points and times, in front of the real players at their real positions and with their real views (their real turning away included). The rule then decides who is blinded and for how long (docs/SIM.md "Grenades": the measured duration fit by view angle and distance, line of sight from the pop to the eye, else × 0.15 if only the body is in sight; a blind counts from 0.1 s, as in the simulator's flash event). The pro rates are `utility.json` `flash.per_flash.all`: all buys of the 6 matches that log `player_blind`, which are mostly other matches.

| Per flash, by the thrower's side | Rule on real players, T | Pros, T | Rule on real players, CT | Pros, CT |
|---|---|---|---|---|
| Flashes | 629 | 616 | 425 | 376 |
| Enemies blinded | 0.70 | 0.91 | 0.64 | 0.81 |
| Enemies blinded for more than 1 s | 0.55 | 0.65 | 0.49 | 0.61 |
| Teammates blinded (thrower excluded) | 0.39 | 0.80 | 0.61 | 0.90 |
| Enemy blind duration p50 (s) | 3.10 | 2.65 | 3.40 | 3.03 |
| Teammate blind duration p50 (s) | 0.98 | 0.97 (both sides) | 0.94 | |

With real throws and real views, the rule blinds 77% (T) and 79% (CT) as many enemies as the real flashes did, 85% / 81% of the blinds over 1 s, and 48% / 68% of the teammates; its enemy blinds last longer (p50 3.1-3.4 s against 2.7-3.0 s). The bots in the simulator blind 0.75 (T) and 0.42 (CT) enemies per flash (docs/SCORECARD.md, 100 full-buy rounds; pros in full-buy rounds 0.87 / 0.74). So the T bots blind about as many enemies per flash as the rule does with the real T throws: their gap to the pros is the rule itself, which misses short blinds and most teammate blinds. The CT bots blind 0.42 where the rule gives 0.64 on real CT throws, so about half of their gap is where, when and how often the CT flashes are thrown (docs/SIM.md "Known gaps", "CT plan layer (measured), what is left": planned throws need a thrower in place, and the CT bots throw about half the pros' reactive flashes). The match sets and buy groups differ, so these are rough splits. The 24 shipped replays (130 flashes): enemies 0.67 (T) / 1.00 (CT), teammates 0.43 / 0.61.

### What it shows about how the bots play

- **From the round start, the bots' routes are about as different from the real player's as another pro's.** At +5 / +10 / +15 s the bots are 914 / 1,355 / 1,394 u from the real player. A real pro from another round is 823 / 1,290 / 1,329 u away (nearest-spot pro: 887 / 1,315 / 1,331), and the same-callout rate is 27% against 28-29%. Pros themselves vary this much from round to round, so position alone hardly separates the bots from a pro in the first 15 s; the bots are 30-90 u further away than the two pro baselines.
- **Mid-round the bots now stay about where a pro stays.** Taken over at +20 s, +45 s or after the plant, the bots are 387 u from the real player after 5 s and 590 u after 10 s. A real pro who stood at about the same spot (34 u median at the hand-over) is 345 / 563 u away, and a bot that does not move at all 264 / 427 u. The bots keep the real player's callout 54% of the time, the nearest-spot pro 55%, standing still 61%. At the take-over the T bots continue the pro round whose Ts stood closest (`tplan.js`) and each CT copies a pro CT of his zone (`ctplan.js`), so they carry on from where pros stood at that moment. (In the first version of this comparison, on 162 rounds with the hand-set T plans that restarted from their first stop, the bots were 574 / 902 u away.)
- **They hold, peek, push and rotate in the pros' proportions.** As T the bots hold in 67% of the 2 s windows and rotate in 23% (the real Ts 64% / 25%), peek 3% (3%) and push 5% (5%); as CT hold 67% (66%), peek 3% (4%), push 4% (3%), rotate 24% (25%). The window-by-window agreement (62%) says less: a bot that never moves agrees 66% of the time, because pros hold most of the time.
- **They look about as differently as two pros do.** The median view difference is 48° for the bots and 47° for the nearest-spot pro; 36% and 37% are within 30°.
- **They meet the enemy later and less often.** The bots' side had a kill in 26% of the windows and the real players in 62%; the median first kill came at 10.4 s against 7.8 s. When both had one, it involved the same two players in 23% of cases. Much of this is the method: the pros keep playing against opponents who are no longer there and never come looking for the bots. These numbers cannot separate that from the bots' own movement.
- **Fights are not a fair test.** The bots' side won 91% of these first fights, and the real replaced side won 50%. A bot that only stands still also wins 79%. The bots took 2.3 damage per window against 19.2 for the real players. Over full rounds the bots killed 936 pros and lost 19 to them, and won 59 of the 63 decided rounds. This measures bots against opponents who cannot see or react to them, and who hit 71% as often as they really did. It does not show that the bots out-aim pros.

## Limits

- **The pros cannot react.** The recording is fixed. Pros walk into bots they never see, keep shooting at where their real opponent was, and drop out when their real life ended. So the fight numbers (kills, first fight won, survival) measure the bots against a blind opponent. They are an upper bound on how well the bots fight; the stand-still baseline shows how much of that is the blindness. The movement, position, view and intent numbers before the first kill are the fair part of the comparison.
- **One bullet mechanism, two crosshairs.** Both sides' bullets go through `ballistics.traceShot`. The pros' crosshair is their recorded view; the bots' crosshair is the aim controller and trigger measured from pro view angles. The fights therefore compare the bots' measured aim with the recorded aim, under one bullet model.
- **The recorded pros hit less often than they did.** On the replay's population the ballistics replay, and with it the recorded shots, give 71% of the pros' real hits (rifle 69%, pistol 85%, SMG 72%, sniper 51%; all gun shots 71%), and head shots are 16% of the traced hits against 23% of the real ones. So in Pros vs bots the pros shoot worse than they did in reality, which favours the bots. The causes are those of the replay (docs/SIM.md "Ballistics validation" and "Known gaps"): proxy hitbox pose and recoil table, the scope state of snipers, no wall penetration, the 64 Hz view of a sub-tick shot. Its hitbox placements, recoil scales and replay settings were also fitted on shot records in which every M4A1-S and USP-S hit counts as a miss (Results, "Recorded shots").
- **Shot by shot** the recorded path reproduces 39% of the real hits, and 55% of its hits are real hits; when both hit, it is the same victim 98% of the time. The validation puts the victims at their 16 Hz poses interpolated to the lag-compensated moment; the replay uses their 64 Hz poses.
- **16 Hz recording.** Positions and views between frames are interpolated. Shots use the exact 64 Hz eye, view, view change, speed, stance and scope of the fire tick.
- **Drop-outs.**
  - A round becomes undecided as soon as the remaining pros' recordings end. This happens to most full rounds, because the bots rarely kill every pro before the real deaths and the real round end.
  - After a drop-out the bots know the pro is gone (kill feed), as in the real round. A dropped-out pro takes no further part, even if in the simulation he would still be alive.
- **Mid-round take-over.**
  - The T plan is the library pro round whose living Ts stood closest to the bots at the take-over, continued from that moment (`tplan.js`); it is another team's round, so the bots walk that team's remaining route.
  - Each CT copies a pro CT whose station at that moment lay in the zone where the bot stands (`ctplan.js` with the zones of `rulebrain.js` `CT_ZONES`), from that station on.
  - Both start from where other pros stood, not from the replaced player's own intentions; the bots still move a little more than the nearest-spot pro (387 / 590 u against 345 / 563 u at +5 / +10 s).
- **Baselines.** The real-pro baselines come from other matches (other teams). The nearest-spot pro still starts 34 u (median) away mid-round. The stand-still baseline also shoots, so its fight numbers are not zero.
- **The learned brain** is the smoke-test model, so its numbers are not reported. It can be watched in the tab.
- **Grenades.** Recorded grenades detonate where they did in reality even if a bot now stands in the way (no bounces). Decoys are not thrown.
- **Knife.** Knife swings are not modelled. None of the 1,177 real kills of the 176 rounds was a knife kill.

## Outcome tables met on the way

The recorded side uses no outcome table: shots, grenades and the bomb follow mechanisms. The five tables listed here in earlier versions have all been replaced in the simulator since:

- **Bot shots** (`combat.js` `hit_prob`, a P(hit) table): the bots' bullets are traced by `ballistics.js` from a crosshair moved by the aim controller measured from pro view angles (docs/SIM.md "Ballistics", "Aim", "Body").
- **Flash avoidance** (`FLASH_AVOID`, `DODGE_S`): the measured perception, reaction delay and turn (docs/SIM.md "Grenade reactions").
- **Flash blind rule:** the duration fit and the chest-only factor (× 0.15, the mode of the reduced events) are measured on the `player_blind` events; the linear fade, the 0.7 blind threshold and the 1.2 s minimum remain proxies (docs/SIM.md "Known gaps", Grenades).
- **Strafing in duels:** the measured strafe rate and key-hold time between pulls and the stop-to-shot time (docs/SIM.md "Body").
- **Plans and positions:** the T plans are copied from pro rounds (`tplan.js`) and the CT set-ups, rotations and stations from pro rounds (`ctplan.js`); the hand-set leftovers of the T execute are listed in docs/SIM.md "Known gaps", T plans.

## Files

| File | Role |
|---|---|
| `web/js/sim/recorded.js` | Recordings, the recorded side (drivers), recorded shots through `ballistics.js` (`recordedShot`), hand-over, grenades, bomb, drop-out and end rules, ghosts (`PvbRound`) |
| `web/js/sim/pvbmetrics.js` | Label rules, recording frames, window / baseline / round metrics, live per-bot readout |
| `web/js/sim/world.js`, `index.js` | Additive hooks: `p.driver`, `world.endRule`, `world.damageFilter`, `Sim.onBuild` (docs/CONTRACTS.md) |
| `web/js/pvb.js`, `web/css/app.css`, `web/index.html` | The tab |
| `tools/pros_vs_bots.mjs` | Runner: windows, baselines, full rounds, shot and flash validation, 2 worker processes → `web/data/pvb/summary.json` |
| `tools/pvb_figure.mjs` | `docs/img/pvb_compare.png` |
| `cs2bot/data/export_pvb.py` | Round export with the 64 Hz shot fields, hurt hitgroups and kits |
| `web/data/pvb/extras.json`, `summary.json` | Shipped-replay extras (165 kB), results (240 kB) |
| `docs/img/pvb_tab.png`, `pvb_mobile.png`, `pvb_compare.png` | The tab (desktop, 390 px; from `tests/pvb_smoke.mjs --shots docs/img`), the comparison figure |
| `tests/pvb_engine.mjs`, `tests/pvb_smoke.mjs` | Engine tests (Node), tab test (Chromium) |
