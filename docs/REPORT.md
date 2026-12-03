# Project report

This report covers what cs2bot is, how it was built, how close the bots are to pros, what is still missing, and what to do next. It is written for the owner. Every number comes from a file in this repository, named next to the number or at the start of its section. The detailed references are [RESULTS.md](RESULTS.md) (the final numbers), [SIM.md](SIM.md) (every mechanism of the simulator), [BRAIN.md](BRAIN.md) (the learned brain) and [PROS_VS_BOTS.md](PROS_VS_BOTS.md).

Contents: [1 Goal and constraints](#1-goal-and-constraints) · [2 How it was built](#2-how-it-was-built) · [3 Results](#3-results) · [4 What is still hand-set, and the known gaps](#4-what-is-still-hand-set-and-the-known-gaps) · [5 PR history](#5-pr-history) · [6 Next steps](#6-next-steps) · [7 Credits and licence](#7-credits-and-licence)

## 1 Goal and constraints

**The goal.** A bot that plays Counter-Strike 2 like a professional player, with realistic decisions, movement and aim. The first scope is one map, de_dust2, in a top-down simulator. Playing inside the real game comes later ([DESIGN.md](DESIGN.md)).

**The owner's rule.** Everything is measured; nothing is a probability table:

> "skip the most probability tables that isnt needed and can be done with mesure ments instead of probability"

and "do everything that way" (PR #13). In practice ([DESIGN.md](DESIGN.md), "Principles"; [CLAUDE.md](../CLAUDE.md)):

- A bot goes through what a real player goes through: what he can see and hear, how long he takes to react, how fast he turns and moves, where his bullets go. The numbers for each step are measured on pro data, and the outcome (a hit, a dodge, a won round) follows from them.
- No hand-set or tabulated outcome chances such as "chance to hit at this distance". Where chance cannot be avoided (a reaction delay differs from one moment to the next), it is a distribution fitted to the data, and its source is written down.
- Where a player makes a choice (what to buy, whether to push), the bot draws from what pros chose in the same full situation.
- A bot uses only what its player could know. Every number has a source: the game files, the pro data, or a proxy that is listed as a proxy.

**The data.** Only the 40 annotated pro matches on Dust2 of the [CounterStrike-Dataset](https://huggingface.co/datasets/ArnieRamesh/CounterStrike-Dataset) (its "1k release"). They are split by match: 30 for training, 5 for validation and 5 for testing ([DATA.md](DATA.md)). Fitted models are trained on the 30 training matches and judged on the 10 held-out ones; a few measured distributions (for example some of the aim controller's) pool all 40 matches ([STATS.md](STATS.md)). The dataset has many more Dust2 matches outside its releases; the project can download 200 of them, but they have no visibility annotations and no official split, so they are used only on request (`--extra`). The data are licensed CC BY-NC 4.0, which means non-commercial use only.

**The machines.** Everything was built and run on a shared 4-CPU machine with no GPU ([FEASIBILITY.md](FEASIBILITY.md): "Blocked: ... any GPU"; [RESULTS.md](RESULTS.md): run times on "the 4-CPU development machine"). The one part that needs a GPU, the full training of the learned brain, is for the owner to run on his PC (AMD Ryzen 7 7800X3D, 32 GB RAM, AMD Radeon RX 9070 XT; [BRAIN.md](BRAIN.md#train-it-on-your-machine)).

## 2 How it was built

A team of AI agents (Claude Code) built the project in 33 pull requests. They were merged between 2 December 2026, 01:18 UTC (PR #1) and 3 December 2026, 11:15 UTC (PR #33); section 5 lists them, with the later ones (this report, and the silenced-weapon data fix of PR #PRNUM that the results below use).

### 2.1 The data pipeline

- **Download.** `cs2bot/data/download.py` fetches the 40 matches at a pinned dataset commit (`4a431fb0123d1c8deb11059cca56d5cdc326232f`), so the numbers cannot shift if the dataset changes upstream. The 40 matches are 1.471 GB: per-player states and key inputs at 64 Hz, game events, and the dataset's own visibility annotations ([DATA.md](DATA.md)).
- **Rounds.** 803 rounds have complete data for all 10 players: 626 train, 90 validation, 87 test ([STATS.md](STATS.md)). An early loader bug lost 35 of them, including a whole test match. The QA review found it and PR #16 fixed it.
- **The map.** The map data come from awpy: the radar image, the nav mesh (2,242 walkable areas) and the collision mesh (239,917 triangles) used for line of sight. The browser's line-of-sight code agrees with awpy's on 20,000 of 20,000 test cases ([ASSETS.md](ASSETS.md), [BRAIN.md](BRAIN.md)).
- **Game rules.** Weapon stats (71 entries) and the movement, round and money settings come from Valve's game files as published by SteamDatabase/GameTracking-CS2 ([ASSETS.md](ASSETS.md)).
- **Pro statistics.** Each builder in `cs2bot/stats/` covers one topic and writes one file of `web/data/stats/`: heatmaps, combat, grenades, reactions, callouts, aim, movement, T plans, CT plans, post-plant, retakes, economy ([STATS.md](STATS.md), [SIM.md](SIM.md)).

### 2.2 The knowledge model: no wallhack

Every bot input goes through a model of what the player knows ([BRAIN.md](BRAIN.md#knowledge-model-who-saw--heard-what), [SIM.md](SIM.md#perception-and-knowledge-no-wallhack)):

- **Seeing.** An enemy is seen if part of his body is inside the 106° field of view, with a clear line of sight and no smoke in the way. On the pro data this rule agrees with the dataset's visibility annotations for 99.90% of player pairs (F1 0.915). A fully flashed player sees nobody.
- **Hearing.** Shots are heard within 3,000 u (1,000 u for the silenced M4A1-S and USP-S) and running footsteps within 1,100 u. These radii are choices, not measurements.
- **Callouts.** A player knows what he sees or hears at once. What a teammate perceives reaches him **0.8125 s** later. This delay is measured. When a pro first sees an enemy his team did not know about, teammates who cannot see that enemy turn toward him with a median onset of 0.91 s (2,322 new sightings in the training matches). The 0.8125 s is that median minus the brain's mean wait for its next decision ([SIM.md](SIM.md#callouts-cs2botstatsbuild_commspy--webdatastatscommsjson)).
- **The test.** `tests/sim_engine.mjs` watches every read of enemy state while the bots think and act. Over 6 rule-brain rounds and one learned-brain round (501,404 brain and body turns) it found 0 violations. It also catches each of six wallhacks injected on purpose. During the project it found three real leaks, and all three were fixed ([SIM.md](SIM.md#perception-and-knowledge-no-wallhack)).

### 2.3 The measured mechanisms, layer by layer

The default brain is the **Pro-stats rule brain**. Each layer below replaced a hand-set rule or table, and the table names the PR that did it. Numbers are from [SIM.md](SIM.md) unless another file is named.

| Layer | What the bot does | How it is measured |
|---|---|---|
| Game rules (PR #8, #10, #23) | Movement physics, damage and armor, grenades, bomb timings and money follow the game | Valve's game files, with each rule checked on the pro data (for example the C4 armor rule on all 137 pro explosions, PR #29) |
| Grenade reactions (PR #18) | Sees a flash in flight, reacts after a delay, and turns away only if the blind would last longer than he tolerates | Reaction delay (median 0.553 s) and tolerance fitted on 4,810 reconstructed pro flash flights |
| Aim (PR #20, #25, #31) | The crosshair: a delay, a flick, corrections, tracking noise, recoil compensation | 21,425 enemy appearances in the 803 rounds, at 64 Hz |
| Trigger (PR #25) | Pulls when the crosshair error makes a pull likely, then holds and releases as pros do | Fitted on the first shots of 11,939 training appearances. Run on the pros' own held-out crosshair paths, it gives a median head error at the first shot of 1.44°. The pros' own is 1.36°; pulling at the measured time wherever the crosshair is gives 2.49° |
| Ballistics (PR #20) | Every bullet is traced with CS2 spread and recoil against 19 hitbox capsules and the map | Replaying 63,310 recorded pro shots predicts 17.8% hits; 25.0% were recorded (18.8% before the silenced-weapon hits were counted, PR #PRNUM) |
| Movement (PR #21) | Walk or run, small steps at a hold, ducking, stopping to shoot, corner lines, peeks, the move after a kill | The pros' 64 Hz positions and key inputs (8.42 M samples, [STATS.md](STATS.md)) |
| Team decisions and callouts (PR #22, #27) | In a fight, hold / peek / push / fall back / rotate is drawn from what pros chose in the same situation; a measured commitment decides whether a pick is kept or changed | A small neural network (29,191 parameters, 91 inputs) trained on 1,692,565 pro decisions from the training matches. When it decides, and how long a pick is kept, were both chosen by held-out likelihood |
| T plans (PR #24) | The Ts copy a whole pro T round: routes, holds, timing, who plants where | A library of 464 training rounds ([STATS.md](STATS.md), `web/data/stats/tplans.json`), re-timed by a measured commit hazard |
| CT plans and throws (PR #26) | The CTs copy a pro CT set-up; leaving, rotating and reactive grenades follow measured hazards | Pro CT rounds of the same buy class |
| After the plant (PR #28) | T post-plant spots and leaving, the retake, the defuse start, saving | Copies of the nearest pro, and measured hazards. The CT save-or-retake model reaches a held-out log-loss of 0.358; the base rate gives 0.634 |
| Economy (PR #23) | Team buy, player buys, drops, pickups | Money rules from the game files; models fitted on the pros' buys. The team-buy model reaches a validation log-loss of 0.304; the class prior gives 0.654 |

### 2.4 The learned brain: a smoke model

The design's main brain is a small transformer (1,001,562 parameters). It reads the situation as the team knows it. It outputs an intent, a movement, a look direction, a survival chance, a round-win chance and a map of where the enemies probably are ([BRAIN.md](BRAIN.md)). The whole pipeline is built and tested: features, labels, training, evaluation, export to the browser, and parity tests between Python and JavaScript.

The model in the repository is a **smoke test**: 6.5 minutes of CPU training on 6 training matches (170,108 samples). It shows that the pipeline learns. On two of the test matches it predicts the pros' intent with 79.3% accuracy; always guessing "hold" gets 65.8% (macro-F1 0.595 against 0.113). It is not a usable brain. Its look direction does not beat "keep the current view" (top-1 0.453 against 0.585), and its answers in the scenario probes are not meaningful. Section 6 covers the full run, which uses about 1.08 M samples from all 40 matches.

### 2.5 The simulator

The simulator is a top-down Dust2 world that ticks at 64 Hz, like the game ([SIM.md](SIM.md)). Its core (`web/js/sim/`) is plain JavaScript with no page code in it, so it runs both in Node 22 and in the browser. All randomness comes from seeded streams, so the same seed gives the same round; the tests check this. A tick of a rule-brain round takes about 0.14 ms in the browser (1.9 ms with the learned brain). Headless runners play single rounds (`tools/simulate.mjs`), full matches with the economy (`tools/simulate_match.mjs`) and bots against recorded pros (`tools/pros_vs_bots.mjs`).

### 2.6 The web demo

The demo is a static site in `web/`, with no build step and no outside dependencies. It has six tabs: Replay, Heatmaps, Sandbox (with the Full match mode), Scorecard, Pro or bot? and Pros vs bots. The README describes each one.

### 2.7 How the rule was enforced

- **Written where every agent reads it.** The rule is in [DESIGN.md](DESIGN.md) and in [CLAUDE.md](../CLAUDE.md), which every agent that works in the repository loads (PR #12, #13).
- **Reviews with adversarial verification before merging.** Each review finding was checked by an independent verifier who tried to refute it, and only confirmed findings were fixed. PR #14, #15 and #16 each state that their findings were "confirmed by an independent verifier". PR #17 and the integration passes #29-#31 fix further findings of the QA review. The reviews caught real errors:
  - a pro flash statistic 5 times too low (PR #14);
  - the blind test leaking its answer (PR #15);
  - rounds dropped by the loader (PR #16);
  - killing shots missing from the aim data (PR #31);
  - every T firing before every CT within a tick (PR #29).
- **Nothing tuned toward the pros.** Every pass compared its code with the code before it on the same 300 seeds and "changed nothing to move an outcome back" ([SIM.md](SIM.md#pass-history)). Where an outcome moved away from the pros, the gap was written down instead.
- **An honest yardstick.** The scorecard counts "calibration checks" separately (PR #30). In those rows the simulator draws the compared number from the pro number itself, so agreement there proves nothing.
- **Every leftover listed.** Every rule that is still hand-set is in one table, together with the measurement that would replace it ([SIM.md](SIM.md#what-is-still-hand-set); section 4).

## 3 Results

All numbers in this section are for the rule brains on the code of the silenced-weapon pass (PR #PRNUM, on main `3de4d1d`) and come from [RESULTS.md](RESULTS.md) unless another file is named. Since that pass the pros' hit rates count the hits of the M4A1-S, USP-S, MP5-SD and R8, which the data file under another weapon's id ([DATA.md](DATA.md), quirk 11).

- **Single rounds:** 300 rounds of 5 v 5 with rifles from the spawns (seeds 1-300), compared with the 364 pro rounds in which both teams had a full buy ("full buy").
- **Pro group:** some aim numbers exist for the pros only over all 803 rounds ("all").
- **Noise:** a share over 300 rounds has a standard error of about 2.9 points.
- **Status column:** it uses the scorecard's thresholds. For shares, "close" is within 5 points, "off" within 12, and "far" beyond that ([SCORECARD.md](SCORECARD.md#method)).

### 3.1 Single rounds

| Measure | Bots | Pros | Pro rounds | Scorecard status |
|---|---|---|---|---|
| T win | 57.7% | 50.8% | full buy (364) | off |
| Plant rate | 47.7% | 56.6% | full buy (364) | off |
| A share of the plants | 55.2% | 57.8% | full buy (364) | close |
| Plant time p10 / p25 / p50 / p75 / p90 (s) | 53.5 / 66.7 / 79.0 / 97.1 / 108.3 | 46.8 / 60.9 / 84.1 / 96.7 / 105.7 | full buy (364) | close (calibration) |
| Round duration mean (s) | 97.1 | 95.2 | full buy (364) | close |
| Kills per round | 6.77 | 6.69 | full buy (364) | close |
| Deaths per round before the plant, T / CT | 2.75 / 3.19 | 3.02 / 2.43 | full buy (364) | close / off |
| Deaths per round after the plant, T / CT | 0.42 / 0.42 | 0.55 / 0.69 | full buy (364) | off / far |
| Deaths in the C4 blast per 100 rounds, T / CT (after the round end) | 2.7 / 6.3 | 1.7 / 0.5 | full buy (364) | close / off |
| Deaths traded within 5 s, T / CT victims | 23.2% / 9.7% | 23.7% / 19.8% | full buy (364) | close / off |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 125 / 188 / 312 / 516 / 844 | 156 / 234 / 297 / 406 / 641 | full buy (364) | off |
| Reaction p50 already aimed / after a flick (ms) | 250 / 438 | 281 / 352 | full buy (364) | off / off |
| Already aimed at the appearance | 55.9% | 64.2% | full buy (364) | off |
| Head error at the first shot p50, all / already aimed / after a flick (°) | 1.56 / 1.27 / 2.49 | 1.55 / 1.19 / 3.55 | all (803) | off (pro: all rounds) |
| Shots per kill | 16.5 | 16.7 | all (803) | close (pro: all rounds) |
| Rifle headshot kills | 42.5% | 54.9% | full buy (364) | far |
| Head share of rifle bullet hurts | 14.6% | 20.9% | full buy (364) | off |
| Rifle hit rate, target within 10° of the crosshair | 25.2% | 41.2% (28.4% with the M4A1-S hits missing) | full buy (364) | far |
| Rifle hit rate by bullet of the pull 1 / 2 / 3-4 / 5-7 / 8-12 / 13+ | 27 / 27 / 25 / 22 / 21 / 18% | 34 / 43 / 47 / 43 / 34 / 33% (25 / 30 / 33 / 31 / 25 / 26%) | all (803) | far (pro: all rounds) |
| Time to kill p25 / p50 / p75 (s) | 0.22 / 0.44 / 0.66 | 0.00 / 0.20 / 0.42 (0.00 / 0.19 / 0.41) | all (803) | far (pro: all rounds) |
| Rifle shots below 34% of the max speed (counter-strafed) | 90.1% | 86.0% | full buy (364) | close |
| Still / walk / run / crouched share of alive time | 0.268 / 0.275 / 0.396 / 0.006 | 0.207 / 0.235 / 0.453 / 0.046 | full buy (364) | close |
| Engaged yaw reversals per s | 0.379 | 0.562 | full buy (364) | off |
| Unexplained big turns per min | 1.74 | 1.57 | full buy (364) | close |
| CT rotations per round; rounds with one | 0.87; 53.0% | 1.07; 61.0% | full buy (364) | off / off |
| T grenades per round: smoke / flash / HE / molotov | 2.99 / 3.35 / 0.56 / 1.62 | 3.55 / 5.32 / 0.87 / 2.68 | full buy (364) |  |
| CT grenades per round: smoke / flash / HE / molotov | 2.39 / 1.76 / 2.07 / 2.22 | 3.60 / 3.29 / 3.01 / 3.25 | full buy (364) |  |
| Enemies blinded per flash, T / CT | 0.74 / 0.49 | 0.87 / 0.74 | full buy (364) | off / off |
| Planted rounds defused | 16.8% | 19.9% | full buy (364) | close |

### 3.2 How rounds end

Shares of all rounds. The distance is the total variation: half the summed absolute differences, in points.

| Round end | Bots, 300 rounds | Pros, full buy | Bots, 40 matches | Pros, all rounds |
|---|---|---|---|---|
| CTs eliminated (T win) | 38.0% | 31.0% | 36.4% | 33.9% |
| Ts eliminated (CT win) | 22.3% | 32.4% | 27.9% | 34.5% |
| bomb exploded (T win) | 19.7% | 19.8% | 21.8% | 16.3% |
| bomb defused (CT win) | 8.0% | 11.3% | 4.5% | 12.2% |
| time ran out (CT win) | 12.0% | 5.5% | 9.4% | 3.1% |
| Distance from the pros' mix | 13.5 points | 0 | 14.3 points | 0 |

### 3.3 Full matches

40 simulated MR12 matches (890 rounds) with the CS2 economy, against all 803 pro rounds:

| Metric | Bots | Pros (all rounds) |
|---|---|---|
| Rounds per match, mean (p10-p90); matches with overtime | 22.3 (18-24); 10% | 20.4 (17-23); - |
| T win; first / second half | 58.2%; 59.8% / 56.3% | 50.2%; 49.6% / 51.2% |
| Plant rate | 42.4% | 54.2% |
| Kills per round | 6.67 | 6.70 |
| Pistol round: T win; the pistol winner wins round 2 | 57.5%; 88.8% | 47.9%; 76.7% |
| Eco / force against full: win rate | 11.4% / 15.4% | 12.5% / 30.1% |
| Round 2 of a half, T buy: eco / force / full | 22% / 21% / 56% | 29% / 18% / 54% |
| Rounds 4-12, T buy: eco / force / full | 5% / 7% / 89% | 10% / 7% / 83% |
| Round 2 of a half, CT buy: eco / force / full | 34% / 25% / 41% | 26% / 22% / 51% |
| Rounds 4-12, CT buy: eco / force / full | 7% / 8% / 84% | 7% / 7% / 86% |
| Money at the buy start p50; left at freeze end p50 | $4,400; $1,450 | $4,200; $1,200 |
| Survivors per lost round, T / CT | 0.44 / 0.49 | 0.10 / 0.60 |
| Team saves per round, T / CT | 0.060 / 0.255 | 0.080 / 0.232 (`save_models.json`) |
| Drops per team-round; weapon pickups per round | 0.45; 0.90 | 0.53; 1.04 |
| Reaction p50 (ms); shots per kill | 312; 16.6 | 297; 16.7 |
| Rifle headshot kills | 43.5% | 54.0% |

### 3.4 Scorecard counts

Close / off / far over all compared measures. The headline counts only the independent rows; calibration checks and rows compared with another pro group are counted separately.

| Run | Independent rows: close / off / far (of) | Calibration checks | Other pro group | All rows |
|---|---|---|---|---|
| 300 rounds, seeds 1-300 (the reference run above; not committed) | 46 / 51 / 22 (119) | 7 / 12 / 7 (26) | 2 / 6 / 2 (10) | 55 / 69 / 31 (155) |
| Committed rules run, 100 rounds (`sim_rules.json`) | 45 / 52 / 22 (119) | 9 / 11 / 6 (26) | 2 / 6 / 3 (11) | 56 / 69 / 31 (156) |
| Committed 40 matches (`sim_match.json`) | 39 / 55 / 22 (116) | 10 / 5 / 7 (22) | 0 / 0 / 0 (0) | 49 / 60 / 29 (138) |
| Learned brains, 4 rounds (smoke model) | 8 / 20 / 63 (91) | 2 / 0 / 18 (20) | 2 / 1 / 6 (9) | 12 / 21 / 87 (120) |
| Learned T against rule CT, 4 rounds (smoke model) | 21 / 16 / 59 (96) | 5 / 4 / 13 (22) | 0 / 6 / 3 (9) | 26 / 26 / 75 (127) |

The two learned runs play only 4 rounds with the smoke model. They check that the learned brain runs in the simulator, and their statuses mean little.

### 3.5 The blind test

The **Pro or bot?** tab plays 32 clips of 25-40 s: 16 from pro rounds and 16 from simulated full matches (`web/data/blindtest/answers.json`). Clips from both sources are drawn the same way ([SCORECARD.md](SCORECARD.md#pro-or-bot-blind-test)). PR #15 closed a leak that exposed the answer through the fetched file path, the file size and a global variable of the page. The repository records no viewers' scores, so there is no blind-test result yet.

[SCORECARD.md](SCORECARD.md#tells-that-remain-do-not-read-the-blind-test-score-as-a-realism-score-without-them) lists the tells that remain:
- the two bot teams are equally strong, and the T side wins more pistol rounds;
- bot rounds end on time more often;
- bots hold areas longer and never jump;
- bot flashes blind fewer players;
- bots switch weapons less.

### 3.6 Pros vs bots

For each of 176 held-out pro rounds, bots take over one side and play against the recording of the other side ([PROS_VS_BOTS.md](PROS_VS_BOTS.md#results)):

- **From the round start, the bots' routes differ from the real player's about as much as another pro's do.** After 5 / 10 / 15 s, a bot is 914 / 1,351 / 1,392 u from the real player he replaced. A pro from another round, at the same moment, is 823 / 1,286 / 1,329 u away.
- **Taken over mid-round, the bots stay about where a pro would.** After 5 / 10 s they are 389 / 590 u from the real player. A pro who stood at about the same spot ends up 345 / 549 u away, and a bot that does not move at all 263 / 439 u.
- **They hold, peek, push and rotate in the pros' proportions.** As T, the bots hold in 67% of 2 s windows and rotate in 23% (the real Ts: 64% / 25%). As CT: 67% / 24% (real: 66% / 25%). Their view direction differs from the real player's by a median 48°; a pro from about the same spot differs by 48°.
- **The fights are not a fair test.**
  - The recording cannot react, so the pros walk into bots they never see. The bots killed 952 pros and lost 20 bots to them, and won 61 of the 65 decided rounds.
  - A bot that only stands still still wins 75% of the first fights.
  - The recorded pros' shots, traced through the simulator's bullet model, hit only 79% as often as the pros really did (71% before the silenced-weapon pass refitted the bullet model on the corrected shots).
  - These numbers show that the opponents were blind, not that the bots out-aim pros.

### 3.7 What is close and what is not

**Close to the pros:**

- **Where the bots stand and go.** CT position heatmaps correlate with the pros' at r 0.89-0.96 before 75 s ([SIM.md](SIM.md#known-gaps), item 1). The Pros vs bots routes above match the variation between pros.
- **The pace of the game.** Kills per round 6.77 against 6.69, mean round length 97.1 s against 95.2 s, A share of the plants 55.2% against 57.8%.
- **Shooting volume and discipline.** Median reaction time 312 ms against 297 ms, shots per kill 16.5 against 16.7, rifle shots fired after a counter-strafe 90.1% against 86.0%.
- **The economy's choices.** T buys in rounds 4-12 are eco / force / full 5% / 7% / 89% against 10% / 7% / 83%. Median money at the buy start is $4,400 against $4,200.

**Not close:**

- **The Ts win the fights before the plant.** CTs die 3.19 times per round before the plant (pros 2.43). All Ts die in 22.3% of rounds (pros 32.4%). The T side wins 57.7% against 50.8%, 6.9 points toward the Ts (55.3% before the silenced-weapon pass; the change is within the noise of 300 rounds).
- **Too few plants, too many time-outs.** Plants in 47.7% of rounds against 56.6%. Rounds that end on time: 12.0% against 5.5%.
- **Aim quality.** With a visible enemy within 10° of the crosshair, 25.2% of the bots' rifle shots hit against 41.2% of the pros' (before the silenced-weapon pass the pros' rate was 28.4%: every M4A1-S hit was a miss in the data). Rifle headshot kills 42.5% against 54.9%; median time to kill 0.44 s against 0.20 s. The reaction time is close on average but split wrong: 250 ms when already aimed (pros 281 ms) and 438 ms after a flick (pros 352 ms).
- **Team play.** CT deaths traded within 5 s: 9.7% against 19.8%. CT rotations: 0.87 per round against 1.07.
- **Grenades.** Every kind is thrown less: for example T flashes 3.35 per round against 5.32, and CT flashes 1.76 against 3.29. Enemies blinded per flash: 0.74 / 0.49 (T / CT) against 0.87 / 0.74.
- **Stance.** Crouched 0.6% of the time against 4.6%; standing still 26.8% against 20.7%.
- **After the plant.** Defuses in 16.8% of planted rounds against 19.9%. Deaths in the C4 blast: 2.7 / 6.3 per 100 rounds (T / CT) against 1.7 / 0.5.
- **Matches.** The T side wins 58.2% of match rounds (pros 50.2%) and 57.5% of pistol rounds (47.9%). A force buy beats a full buy in 15.4% of the rounds against 30.1%, but the same code on other match seeds gives 27.6%: one 40-match run does not pin the buy-matchup rates ([SIM.md](SIM.md#known-gaps), item 10). After a lost round, 0.44 Ts survive (pros 0.10). Matches last 22.3 rounds against 20.4.

## 4 What is still hand-set, and the known gaps

[SIM.md](SIM.md) keeps the two full lists:
- ["What is still hand-set"](SIM.md#what-is-still-hand-set): every rule in the bot code that is neither from the game files nor measured;
- ["Known gaps"](SIM.md#known-gaps): the open problems, ordered by their impact on how pro-like a round looks and ends.

This section summarises both. Nothing was tuned to close any gap, and each gap comes with the measurement that would fix it.

### 4.1 Known gaps, by impact

1. **The fights before the plant go to the Ts.** The numbers are in 3.7. The CTs stand where pros stood, so the difference lies in who wins the fights from those spots. Located so far: the copied set-ups raised CT deaths at mid doors from 0.54 to 0.74 per round (PR #26). *Measured fix:* compare, place by place, the pros' fight outcome from the first sight (who damages first, kills per death, what each side knew) with the bots'. Then fix the mechanism that differs (peek timing, pre-aim, trade distance).
2. **Hit rate, headshots and time to kill.** The numbers are in 3.7. The silenced-weapon hits are counted since PR #PRNUM: the data file the hurts of the M4A1-S, USP-S, MP5-SD and R8 under the M4A4, P2000, MP7 and Deagle ids, so every hit of those guns had been a miss, and the pros' rifle hit rate had looked like 28.4% instead of 41.2%. The hitbox pose and the replay settings were refitted on the corrected training shots ([SIM.md](SIM.md#ballistics-validation-recorded-pro-shots-replayed)). Located causes of the rest:
   - The hitbox pose is a proxy, and the 64 Hz record cannot show everything. Replaying the pros' own shots through the same bullet model predicts 17.8% hits where they got 25.0%: 3.1% of the shots on the head against 5.8%, 14.7% on the body against 19.3%.
   - During sprays, the bots' sideways crosshair error is 1.3 times the pros' at bullets 3-7.
   - The pros' "visible" is the dataset's camera annotation, the bots' is a line of sight to any part of the body, so the two shot populations differ.

   *Measured fix:* the bots' hit rate on the camera annotation's rule, the pose refitted on the standing targets' hits, and the spray error split into its offset and its noise.
3. **Reaction split.** The median is close (312 against 297 ms), but already-aimed reactions are too fast (250 against 281 ms) and post-flick ones too slow (438 against 352 ms). *Measured fix:* refit the trigger's readiness together with the pre-aimed adjustment on the same pro first shots, and make the post-flick trigger depend on the time since the flick ended.
4. **Movement and stance.** Bots stand still 27% of the time (pros 20%), run 40% (pros 47%) and crouch 0.6% (pros 4.6%). They never crouch in fights and cannot jump, while 11.7% of pro exposures are jump peeks. *Measured fix:* hold durations from the copied plans, a duck rate that depends on whether the bot keeps his view, and jump physics from the game's settings with the measured jump-peek profile.
5. **Trades and team play.** CT deaths are traded half as often as the pros' (9.7% against 19.8%). Every call reaches every teammate after exactly 0.8125 s. In the pro data the delay spreads from 0.19 to 2.53 s (p10-p90), and not every teammate acts on a call. *Measured fix:* draw the delay per teammate from the measured distribution, deliver calls at the measured response rate, and copy the pros' rotation paths.
6. **Small view movements while engaged.** Yaw reversals are 0.379 per second against the pros' 0.562. The tracking noise has the pros' rhythm, but pros also make small corrections during holds. *Measured fix:* a correction hazard measured on the pros' tracking runs.
7. **After the plant.**
   - CT savers survive too often: pro Ts hunt them, while the bots only copy pro holds.
   - Defuses end 8.0% of rounds against 11.3%. Fewer CTs are alive at the plant, and the retake starts later: the first CT is within 600 u a median 13 s after the plant, pros 8.5 s.
   - Both sides die in the C4 blast far more often than pros.

   *Measured fix:* a T hunt hazard, a team "go" term in the retake hazard, and a CT leave hazard once the defuse can no longer finish.
8. **The T execute.**
   - The entry comes a median 7.7 s after the team's release; for pros it is 1.75 s.
   - A late commit replays the pro execute shifted in time, not sped up.
   - Ts hold areas for 48% of their time before the plant (pros 31%).
   - The execute grenades are hand-set.

   *Measured fix:* re-pace the execute from the pros' commit-to-plant times, and use the CT buy as a second key of the plan library.
9. **The CT copy after the first contact.** A bot holds his last copied spot while pros move on, and CTs throw fewer grenades than pros (3.7). *Measured fix:* a library of where pros held next, by the place of the contact, and the copied pro's throw spot as a station.
10. **Matches.** The round behaviour above skews the matches: pistol rounds favour the Ts, more Ts survive lost rounds, and matches are closer (the same bots play on both teams, with no difference in team strength). The economic choices themselves fit held-out pro data.
11. **The measured decisions.** In a fight, the bots' labelled hold is above the pros' in every plan phase. Several models were built before the flash-blind rule entered the knowledge model (knowledge version 1): the decision model, the learned `model.json`, and the measured inputs `movement.json`, `ctplans.json` and `comms.json`. The code now builds version 2. *Fix:* rebuild them together on version 2 and regenerate the outputs ([BRAIN.md](BRAIN.md#train-it-on-your-machine)).
12. **Grenade reactions.** Pros turn away from flashes they never had in view, most likely because of bounces, which the simulator does not model. The thrower turns away from his own flash too often (83% against 71%). *Measured fix:* grenade bounces off the map, and a call channel split by whether the teammate saw the throw.
13. **Statistics and references.** The aim numbers and the intent labels exist for the pros only over all rounds, not over the full-buy group. *Fix:* rebuild them on the full-buy subset.
14. **The learned brain is a smoke test.** Its bots walk real corridors but rarely execute, and they throw no grenades. *Fix:* the full training (section 6).
15. **Not modelled:** wallbangs, jumps, crouch-spraying, the slowdown when hit, burst fire modes, shotgun pellets, decoys, fire blocking vision, errors in hearing direction, and AWPs in single rounds (they do appear in matches).
16. **The C4 blast damage** uses the CS:GO formula, which does not fit the CS2 pro hurts. Armored survivors at 1,500-2,400 u took a median 18-41 HP where the formula gives 0-6 HP. *Measured fix:* fit the damage on the pros' blast hurts by distance and cover.

### 4.2 Rules that are still hand-set

Grouped by the gap above that each rule mainly affects. The grouping is this report's reading of [SIM.md](SIM.md#what-is-still-hand-set), and the table there has every number.

| Gap | Where | What is hand-set | Measured replacement |
|---|---|---|---|
| 1, 3 | `rulebrain.js` crosshair placement | Where a bot looks when no enemy is in sight: appearance points, likely hold angles, thresholds | A choice among candidate points, fitted on the pros' view angles |
| 1 | `rulebrain.js` threat choice | Which known enemy a bot reacts to (distance + 250 u per second of age) | Which enemy pros turn to, fitted on distance, age and visibility |
| 1, 11 | `decide.js` | Which intents are possible (for example, peek needs a threat known within 6 s and 1,600 u) | Keep only what the body needs and let the measured model decide the rest |
| 1, 7 | `rulebrain.js`, `tactics.js` | Fall-back spot: 140-600 u away, out of sight, toward home | Copy the nearest pro fall-back |
| 2 | `ballistics.js` | Hitbox pose (the areas are CS2's), CS:GO recoil constants, eye heights | CS2 values when available; otherwise the pose fitted on standing targets' hits |
| 2, 3 | `aim.js` | How the measured distributions are interpolated and combined | Endpoints that depend on distance; a fitted deconvolution |
| 4 | `gait.js` | Turning measured distributions into steps on the nav mesh (hold area, corner shaping) | Hold around the arrival spot; corner clearance by open space |
| 4 | `body.js` | Path steering, peek-spot search, phase timeouts | The peek spot from the pros' exposures |
| 5 | `knowledge.js` | One callout delay for every call and every teammate; exact hearing | Delay per teammate from the measured distribution; delivery at the measured rate; a hearing direction error |
| 5 | `ctplan.js` | Rotation destination drawn from all pro destinations of the site | The destination of the nearest pro rotation start |
| 6 | `body.js` | The free crosshair's turn speed; target choice among visible enemies | The pros' calm view speeds; target choice fitted on pro first shots |
| 7 | `rulebrain.js`, `postplant.js` | Steps between the measured hazards: T push on a heard defuse, arrival radii, T savers holding fire | The pros' reaction to a defuse sound; a defuse-release hazard; the T savers' trigger measured like the CT savers' |
| 8 | `rulebrain.js`, `utility.js` | T execute timing and its smokes and flashes | The pros' T throws relative to the commit |
| 8 | `tplan.js` | Mechanics of copying a pro round (snap radii, travel times, orphaned roles) | Bomb pickups and travel times from the pros |
| 8 | `rulebrain.js` | Urgent moves through known fires | Pro fire crossings against the time left |
| 9 | `rulebrain.js` | CT delay smoke at the first rotation | The smokes of the copied pro round after the rotation |
| 9 | `utility.js`, `grenades.js` | Throw geometry and pacing | Detonation points, scatter and timing from the 64 Hz actions |
| 10 | `economy.js`, `match.js` | Sampling back-offs, one AWPer per match, paid drops | Keep dropped-gun ownership; the AWPer per half from the pros |
| 15, 16 | `world.js`, `combat.js`, `grenades.js` | Proxies with no file or data source: reload times, deploy time, bomb pickup radius, smoke flight time, flash fade, fire spread, C4 falloff | Reload and deploy from the pros' 64 Hz weapon states; C4 damage fitted on pro blast hurts |
| - | `body.js` | Weapon handling (reloads, switches, knife), routing around fires | Pro reload and switch events; pro paths around fires |
| - | `rulebrain.js`, `learnedbrain.js` | Both brains decide at 8 Hz | A design rate; the measured commitment already scales with it |
| - | scenarios | The single pistol-round scenario has no round index | `round: 0` in the scenario |

## 5 PR history

Every merged pull request, in order ([github.com/cleb0x/cs2-bot](https://github.com/cleb0x/cs2-bot/pulls?q=is%3Apr+is%3Amerged)). PR #1 merged on 2 December 2026 and PR #33 on 3 December 2026.

| PR | Title | What it did |
|---|---|---|
| #1 | Repo layout, design doc and data contracts | Set up the folders, the design ([DESIGN.md](DESIGN.md)) and the file formats shared between parts ([CONTRACTS.md](CONTRACTS.md)). |
| #2 | Dust2 map pack, weapon constants and line-of-sight raycaster | Built the radar, the nav mesh, the collision mesh with a browser line-of-sight raycaster, and the weapon and game constants from Valve's files. |
| #3 | Dust2 data pipeline: download, loaders, pro replays | Download of the 40 annotated matches, loaders, and the pro round replays for the viewer. |
| #4 | Feasibility record from the container probes | Recorded what could be reached before the build: data, demo parsers, map assets, tools, and blockers (no GPU). |
| #5 | Browser replay viewer for real pro rounds | The static web app and the Replay tab. |
| #6 | Pro stats and heatmaps: how pros play Dust2 | First measurements of how pros play: heatmaps and combat numbers (reaction, hit rates, counter-strafing, duels). |
| #7 | Brain: situation model pipeline, knowledge model and browser runtime | The knowledge model, labels, features, the transformer, training, export and browser runtime, with a smoke-test model. |
| #8 | Simulator: Dust2 world, CS movement and combat, rule brain, learned-brain adapter | The 64 Hz simulator with the game's movement and damage, the first rule brain, the learned-brain adapter and the headless runner. |
| #9 | Sandbox tab: run scenarios, read the bot's thoughts, ask it what-ifs, edit setups | The Sandbox tab. |
| #10 | Simulator realism: grenades from measured pro rules, CT info plays, crosshair placement | Flashes, HE and fire with rules measured on pro events, CT info plays, crosshair placement. |
| #11 | Scorecard and Pro-or-bot blind test: measure how pro-like the bots are | The Scorecard tab (bot against pro, close / off / far) and the Pro or bot? blind test. |
| #12 | Design principle: measure the mechanism, not the outcome (plus CLAUDE.md project rules) | Wrote the owner's rule into DESIGN.md and the new CLAUDE.md. |
| #13 | Principle: measure everything, including decisions and the economy | Extended the rule to callouts, decisions, utility and the economy (docs only). |
| #14 | Fix pro blinded-per-flash rate (was 5x too low): same match set for blinds and flashes | Fixed the pros' "enemies blinded per flash", which had divided blinds from 6 matches by flashes from 40. |
| #15 | Web app fixes: blind-test answer leak, stuck states, Replay keyboard/end/error handling, rAF loops | Closed the blind test's answer leak and fixed stuck states and keyboard and drawing-loop bugs. |
| #16 | Data and training fixes: recover dropped rounds (full test set), real round ends, AMP dtype, save the last step | Recovered rounds the loader dropped (the test set went from 73 rounds of 4 matches to 87 rounds of 5) and fixed training details. |
| #17 | Reproducibility: one place for data paths, pinned dataset, real LOS parity test, setup docs, attribution | One setting for data paths (`CS2BOT_DATA`), the pinned dataset, a real line-of-sight parity test, [SETUP.md](SETUP.md), the NOTICE. |
| #18 | Bot behaviour: measured flash/grenade reactions (perception + reaction + turn), no more wall-staring or wiggle | Flash and grenade reactions as perception, a measured delay and a turn; removed the avoidance chances that made bots stare at walls. |
| #19 | Pros vs bots: real pro recordings against the bots, and how the bots' play compares | The Pros vs bots tab and runner. |
| #20 | Aim as a measured mechanism: crosshair controller, CS spread/recoil, shots traced against hitboxes (no hit table) | The measured crosshair controller and traced bullets; the hit-chance table removed. |
| #21 | Movement as a measured mechanism: how pros drive the physics (walk/run, hold shuffle, ducking, stops, corners, peeks, post-kill moves) | How pros drive the movement physics, measured from their 64 Hz inputs. |
| #22 | Team decisions and callouts measured: per-player knowledge with a measured callout delay, intent choice fitted to pros, measured saves and retakes | Per-player knowledge with the measured callout delay, the intent model fitted to pros, and measured team saves; the hand-set score table removed. |
| #23 | Economy and full matches: CS2 money rules from the game files, measured buys, drops, saves and pickups, Sandbox match mode | The money rules from the game files; measured buys, drops and pickups; full matches and the Sandbox's Full match mode. |
| #24 | T round plans copied from pro rounds: measured commit clock, routes, holds, planter and peek holds (no plan table) | The Ts copy whole pro rounds, re-timed by a measured hazard; the T plan table removed. |
| #25 | Aim follow-up measured: trigger on target, smooth tracking (no wiggle), pulls, stops and strafes from pro data; aim data keeps killing shots | The measured trigger, smooth tracking noise (the "wiggle" gone), and measured pulls, stops and strafes. |
| #26 | CT plan layer and grenade throws measured: set-ups copied from pro rounds, leave and rotation hazards, reactive throw hazard, planned lineups | The CTs copy pro set-ups, with measured leave, rotation and throw hazards; the CT tables removed. |
| #27 | Plan-aware measured decisions: plan facts as inputs, measured contact gate and commitment (time-outs 22% to 13%) | The team's plan as model inputs; when the model decides and how long a pick is kept, both measured. Time-outs went from 22.3% to 13.0%. |
| #28 | Post-plant, retake and defuse measured: T post-plant positions and leaving, retake start and defuse start hazards, savers copied from pros | The post-plant, retake and defuse play copied from pros or measured. |
| #29 | Integration: simulator correctness (no-wallhack probe, sub-tick shot order, C4 armor rule, learned-brain defuse, blind rule parity, grenades in flight, Sandbox fixes) | Review fixes: the no-wallhack check at the source, shots in their sub-tick order, the C4 armor rule, grenades drawn in flight. |
| #30 | Integration: stats rebuilt on all 803 rounds, honest scorecard (pro group per row, calibration checks counted apart), QA definition fixes | Every stats file rebuilt on the 803 rounds; each scorecard row names its pro group; calibration checks counted separately. |
| #31 | Integration: aim accuracy (killing shots back in combat.json, reaction timeline, first-bullet and spray accuracy) | The killing shots back in the aim data; the crosshair held until the enemy is noticed. Median reaction went from 375 ms to 297 ms (pros 297 ms). |
| #32 | Final pass: Pros vs bots through the validated ballistics, re-run on the final code; stills redrawn | The recorded pros' shots go through the validated bullet model; Pros vs bots re-run on the final code. |
| #33 | Final pass: every output regenerated, docs consolidated (one hand-set table, one gaps list), RESULTS.md, full-training guide for the owner's PC | Every output regenerated, the docs made consistent, [RESULTS.md](RESULTS.md), and the full-training guide for the owner's PC. |
| #34 | README and project report | The README and this report. |
| #PRNUM | Aim data: M4A1-S, USP-S, MP5-SD and R8 hits counted (were misses); ballistics refit on train | The hurts of the silenced and variant guns carry another gun's id in the data; joined to their shots, the pros' rifle hit rate is 41.2% instead of 28.4%. Hitboxes and replay settings refitted on the training shots; every output regenerated. |

The before and after numbers of each simulator pass are in [SIM.md, "Pass history"](SIM.md#pass-history).

## 6 Next steps

### 6.1 The full training of the learned brain

Run the six steps of [BRAIN.md, "Train it on your machine"](BRAIN.md#train-it-on-your-machine) on the owner's PC:
1. Build the features of all 40 matches (about 1.08 M samples).
2. Train on the RX 9070 XT under ROCm (Linux or WSL2), or on the CPU.
3. Evaluate on the held-out matches.
4. Export the model to the web app.
5. Compare its intent choices with the measured decision model on the same held-out decisions.
6. Re-run the learned simulator runs and the scorecard.

The times in BRAIN.md are estimates (well under 30 minutes for 40 epochs on the GPU, 1.5-2 hours on the CPU), because nothing has run on that machine or on any GPU. BRAIN.md also lists what to commit afterwards. As a separate step, rebuild the decision model and the measured inputs on the current knowledge model (gap 11), then regenerate every output.

### 6.2 The remaining measured replacements

Work through section 4.1 in order:
- the fights before the plant (a place-by-place comparison from the first sight);
- the hit rate and the headshots (the silenced-weapon hits are counted since PR #PRNUM; next, the bots' hit rate on the camera annotation's rule and the pose refitted on the standing targets' hits);
- the reaction split;
- ducking and jumps;
- per-teammate callouts and trades;
- the post-plant hunt, retake and blast-leave hazards.

Each follows the same recipe as the passes so far: measure on the 30 training matches, check on the 10 held-out ones, compare before and after on the same 300 seeds, and tune nothing.

### 6.3 Running the bot inside CS2

This is the next big step, and none of it has been tried yet. A sketch:

- **Where:** only on a local or private server that you run. Never on Valve matchmaking or on VAC-secured servers: running bots there would be cheating and risks bans.
- **How it connects:** a server-side plugin framework, such as Metamod:Source with CounterStrikeSharp, reads the game state every tick (positions, view angles, health, weapons, grenades, the bomb, events). It also drives the bots' inputs: movement keys, view angles, fire, use. **Verify this first:** check that a plugin can set a bot's buttons and view angles every tick and take over from the built-in bot AI. Everything else depends on it.
- **The brain:** the simulator's brains, decision model and bodies are JavaScript that already runs in Node 22. Run them in a sidecar process that the plugin talks to over a local connection, or port them to the plugin's language.
- **Line of sight:** use the engine's own traces, with smokes, instead of the exported collision mesh.
- **Keep the knowledge model.** Each bot must still get only what its team could know: seen pairs from the 106° field of view and engine traces, the hearing radii, the measured callout delay. The plugin must never pass true enemy state to the brain.
- **What gets better:** the game supplies the real hitboxes, spray patterns, wall penetration and jumps, so several proxies of section 4 disappear. The measured aim and movement mechanisms then drive the game's own physics and bullets.
- **Re-validate against pros in-game:** record demos of bot matches on the server, parse them into the same format as the pro data, and run the same statistics and scorecard against the pros. The design names demoparser2 or awpy for the parsing, and demoparser2 parsed a pro demo in the feasibility probes.

## 7 Credits and licence

- **Pro data:** [CounterStrike-Dataset](https://huggingface.co/datasets/ArnieRamesh/CounterStrike-Dataset) by Anirudhh Ramesh, CC BY-NC 4.0 (attribution, non-commercial), pinned revision `4a431fb0123d1c8deb11059cca56d5cdc326232f`. Everything derived from it is under the same terms: `web/data/replays/`, `web/data/stats/`, `web/data/blindtest/`, `web/data/brain/model.json`, `web/data/sim/` and the trained brain weights.
- **Map data:** [awpy](https://github.com/pnxenopoulos/awpy), map data release 2000951: radar image, nav mesh, collision mesh.
- **Game data:** Valve's game files as published by [SteamDatabase/GameTracking-CS2](https://github.com/SteamDatabase/GameTracking-CS2). Counter-Strike 2, Dust2 and their assets are the property of Valve Corporation. This project is unofficial and not affiliated with or endorsed by Valve.
- **Hitbox surface areas:** the CS2 values datamined by Ansimist (2023, "CS2 vs CS:GO hitbox surface area" spreadsheet), as cited in [SIM.md](SIM.md#ballistics-ballisticsjs).
- **Built by** a team of AI agents (Claude Code) for the owner.
- **The code** has no licence file yet. The owner has not chosen one, so by default all rights are reserved; the choice is his. The full notice is [NOTICE](../NOTICE).
