# Results

The reference numbers of the bots at the end of the project: the rule brains (the default) on the code of the silenced-weapon pass (branch `sim/silenced-weapons` on main `3de4d1d`), against the pros of the 40 annotated matches with the same definitions. Since that pass the pros' hits of the M4A1-S, USP-S, MP5-SD and R8 are counted (their hurts carry the M4A4, P2000, MP7 and Deagle ids in the data, docs/DATA.md quirk 11; before, every one of them was a miss): the pro hit rates and time to kill below are the corrected ones, and the ballistics was refitted on the corrected shots (docs/SIM.md "Ballistics validation"). The numbers of main `3de4d1d` before the pass are in docs/SIM.md "Pass history" and in git history. Single rounds are 300 rounds of `full_round_rifles` (5v5 rifles from the spawns, seeds 1-300); full matches are 40 MR12 matches with the CS2 economy (seeds 1-40). How each mechanism is measured is in docs/SIM.md; what is still hand-set and the known gaps are at its end. A share over 300 rounds has a standard error of about 2.9 points, over the 890 match rounds about 1.7 points.

**Pro group.** The pro value of each row comes from one group of pro rounds: *full buy* = the 364 rounds in which both teams have at least 4 players with armor and a rifle or sniper (`common.full_buy_flags`, the comparison group of `full_round_rifles`); *all* = all 803 valid rounds (the match runs, and the measurements that exist only over all rounds: `aim.json` and the intent labels). The scorecard status (close / off / far, docs/SCORECARD.md "Method") is that of the same row in the scorecard of the 300 rounds.

## Single rounds: 300 rounds of `full_round_rifles`

| Metric | Bots | Pros | Pro group | Status | Summary field |
|---|---|---|---|---|---|
| T win | 57.7% | 50.8% | full buy (364) | off | `outcomes.t_win` |
| Plant rate | 47.7% | 56.6% | full buy (364) | off | `outcomes.plant_rate` |
| A share of the plants | 55.2% | 57.8% | full buy (364) | close | `outcomes.site_split` |
| Plant time p10 / p25 / p50 / p75 / p90 (s) | 53.5 / 66.7 / 79.0 / 97.1 / 108.3 | 46.8 / 60.9 / 84.1 / 96.7 / 105.7 | full buy (364) | close (calibration) | `outcomes.plant_t` |
| Round duration mean (s) | 97.1 | 95.2 | full buy (364) | close | `outcomes.duration` |
| Kills per round | 6.77 | 6.69 | full buy (364) | close | `outcomes.kills_per_round` |
| Deaths per round before the plant, T / CT | 2.75 / 3.19 | 3.02 / 2.43 | full buy (364) | close / off | `deaths_per_round.pre_plant` |
| Deaths per round after the plant, T / CT | 0.42 / 0.42 | 0.55 / 0.69 | full buy (364) | off / far | `deaths_per_round.post_plant` |
| Deaths in the C4 blast per 100 rounds, T / CT (after the round end) | 2.7 / 6.3 | 1.7 / 0.5 | full buy (364) | close / off | `c4_deaths_per_round` |
| Deaths traded within 5 s, T / CT victims | 23.2% / 9.7% | 23.7% / 19.8% | full buy (364) | close / off | `trades` |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 125 / 188 / 312 / 516 / 844 | 156 / 234 / 297 / 406 / 641 | full buy (364) | off | `reaction_ms` |
| Reaction p50 already aimed / after a flick (ms) | 250 / 438 | 281 / 352 | full buy (364) | off / off | `reaction_ms.given_*` |
| Already aimed at the appearance | 55.9% | 64.2% | full buy (364) | off | `time_to_aim_ms` |
| Head error at the first shot p50, all / already aimed / after a flick (°) | 1.56 / 1.27 / 2.49 | 1.55 / 1.19 / 3.55 | all (803) | off (pro: all rounds) | `aim` |
| Shots per kill | 16.5 | 16.7 | all (803) | close (pro: all rounds) | `shots_per_kill` |
| Rifle headshot kills | 42.5% | 54.9% | full buy (364) | far | `hs_rate.rifle` |
| Head share of rifle bullet hurts | 14.6% | 20.9% | full buy (364) | off | `aim.hurt_hitgroups.rifle` |
| Rifle hit rate, target within 10° of the crosshair | 25.2% | 41.2% (28.4% with the M4A1-S hits missing) | full buy (364) | far | `hit_prob.rifle.overall` |
| Rifle hit rate by bullet of the pull 1 / 2 / 3-4 / 5-7 / 8-12 / 13+ | 27 / 27 / 25 / 22 / 21 / 18% | 34 / 43 / 47 / 43 / 34 / 33% (25 / 30 / 33 / 31 / 25 / 26%) | all (803) | far (pro: all rounds) | `aim.rifle_hit_rate_by_shot_index` (pros: `combat.json` `hit_prob_by_bullet`, a visible enemy within 10°) |
| Time to kill p25 / p50 / p75 (s) | 0.22 / 0.44 / 0.66 | 0.00 / 0.20 / 0.42 (0.00 / 0.19 / 0.41) | all (803) | far (pro: all rounds) | `aim.ttk_s` |
| Rifle shots below 34% of the max speed (counter-strafed) | 90.1% | 86.0% | full buy (364) | close | `counter_strafe.by_category.rifle` |
| Still / walk / run / crouched share of alive time | 0.268 / 0.275 / 0.396 / 0.006 | 0.207 / 0.235 / 0.453 / 0.046 | full buy (364) | close | `movement.modes.all` |
| Engaged yaw reversals per s | 0.379 | 0.562 | full buy (364) | off | `behaviour.motion` |
| Unexplained big turns per min | 1.74 | 1.57 | full buy (364) | close | `behaviour.motion` |
| CT rotations per round; rounds with one | 0.87; 53.0% | 1.07; 61.0% | full buy (364) | off / off | `ct_plans` |
| T grenades per round: smoke / flash / HE / molotov | 2.99 / 3.35 / 0.56 / 1.62 | 3.55 / 5.32 / 0.87 / 2.68 | full buy (364) |  | `utility.per_round` |
| CT grenades per round: smoke / flash / HE / molotov | 2.39 / 1.76 / 2.07 / 2.22 | 3.60 / 3.29 / 3.01 / 3.25 | full buy (364) |  | `utility.per_round` |
| Enemies blinded per flash, T / CT | 0.74 / 0.49 | 0.87 / 0.74 | full buy (364) | off / off | `utility.enemies_blinded_per_flash` |
| Planted rounds defused | 16.8% | 19.9% | full buy (364) | close | `postplant.defused_share` |

**Round-end mix** (shares of all rounds; the distance is the total variation, half the summed absolute differences, in points):

| Round end | Bots, 300 rounds | Pros, full buy | Bots, 40 matches | Pros, all rounds |
|---|---|---|---|---|
| CTs eliminated (T win) | 38.0% | 31.0% | 36.4% | 33.9% |
| Ts eliminated (CT win) | 22.3% | 32.4% | 27.9% | 34.5% |
| bomb exploded (T win) | 19.7% | 19.8% | 21.8% | 16.3% |
| bomb defused (CT win) | 8.0% | 11.3% | 4.5% | 12.2% |
| time ran out (CT win) | 12.0% | 5.5% | 9.4% | 3.1% |
| Distance from the pros' mix | 13.5 points | 0 | 14.3 points | 0 |

## Full matches: 40 matches, 890 rounds

Every round of the matches against all 803 pro rounds (the economy needs whole matches, 804 rounds with the one round that has a missing player). The buy-matchup rates of one 40-match run are not pinned: the same code on match seeds 41-80 gives eco / force against full 18.8% / 27.6%, the pistol winner taking round 2 81.3% and T rounds 55.2% (docs/SIM.md "Known gaps", item 10).

| Metric | Bots | Pros (all rounds) | Summary field |
|---|---|---|---|
| Rounds per match, mean (p10-p90); matches with overtime | 22.3 (18-24); 10% | 20.4 (17-23); - | `economy.rounds_per_match` |
| T win; first / second half | 58.2%; 59.8% / 56.3% | 50.2%; 49.6% / 51.2% | `outcomes`, `economy.t_win_by_half` |
| Plant rate | 42.4% | 54.2% | `outcomes.plant_rate` |
| Kills per round | 6.67 | 6.70 | `outcomes.kills_per_round` |
| Pistol round: T win; the pistol winner wins round 2 | 57.5%; 88.8% | 47.9%; 76.7% | `economy.pistol_*` |
| Eco / force against full: win rate | 11.4% / 15.4% | 12.5% / 30.1% | `economy.*_vs_full_win` |
| Round 2 of a half, T buy: eco / force / full | 22% / 21% / 56% | 29% / 18% / 54% | `economy.class_mix` |
| Rounds 4-12, T buy: eco / force / full | 5% / 7% / 89% | 10% / 7% / 83% | `economy.class_mix` |
| Round 2 of a half, CT buy: eco / force / full | 34% / 25% / 41% | 26% / 22% / 51% | `economy.class_mix` |
| Rounds 4-12, CT buy: eco / force / full | 7% / 8% / 84% | 7% / 7% / 86% | `economy.class_mix` |
| Money at the buy start p50; left at freeze end p50 | $4,400; $1,450 | $4,200; $1,200 | `economy.money_*` |
| Survivors per lost round, T / CT | 0.44 / 0.49 | 0.10 / 0.60 | `economy.save.by_side` |
| Team saves per round, T / CT | 0.060 / 0.255 | 0.080 / 0.232 (`save_models.json`) | `economy.save` |
| Drops per team-round; weapon pickups per round | 0.45; 0.90 | 0.53; 1.04 | `economy` |
| Reaction p50 (ms); shots per kill | 312; 16.6 | 297; 16.7 | `reaction_ms`, `shots_per_kill` |
| Rifle headshot kills | 43.5% | 54.0% | `hs_rate.rifle` |

## Scorecard counts

Close / off / far per run (docs/SCORECARD.md "Method"). The headline counts only the independent rows; the calibration checks (the simulator draws the compared quantity from that pro number, so they test only that a mechanism reproduces its input) and the rows that compare with another pro group (no reference of the run's group exists) are counted apart.

| Run | Independent rows: close / off / far (of) | Calibration checks | Other pro group | All rows |
|---|---|---|---|---|
| 300 rounds, seeds 1-300 (the reference run above; not committed) | 46 / 51 / 22 (119) | 7 / 12 / 7 (26) | 2 / 6 / 2 (10) | 55 / 69 / 31 (155) |
| Committed rules run, 100 rounds (`sim_rules.json`) | 45 / 52 / 22 (119) | 9 / 11 / 6 (26) | 2 / 6 / 3 (11) | 56 / 69 / 31 (156) |
| Committed 40 matches (`sim_match.json`) | 39 / 55 / 22 (116) | 10 / 5 / 7 (22) | 0 / 0 / 0 (0) | 49 / 60 / 29 (138) |
| Learned brains, 4 rounds (smoke model) | 8 / 20 / 63 (91) | 2 / 0 / 18 (20) | 2 / 1 / 6 (9) | 12 / 21 / 87 (120) |
| Learned T against rule CT, 4 rounds (smoke model) | 21 / 16 / 59 (96) | 5 / 4 / 13 (22) | 0 / 6 / 3 (9) | 26 / 26 / 75 (127) |

The four-round learned runs only check that the learned brain plays through the simulator; their statuses mean little (docs/BRAIN.md: the model is a smoke test).

## How to reproduce each number

From the repository root, with the data set up as in docs/SETUP.md (only `cs2bot` and the committed `web/` files are needed for the simulator runs). Times: wall-clock on the 4-CPU development machine, shared with another engineer's runs (load 3-5), each command under `nice`.

```
node tools/simulate.mjs --scenario full_round_rifles --rounds 300 --seed 1 --no-labels --quiet --out rules300.json   # single-round table, 10 min
node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2 --out web/data/sim/sim_match.json   # match table, 16 min with 2 workers
node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --seed 1 --out web/data/sim/sim_rules.json   # committed rules run, 4 min
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT learned --out web/data/sim/sim_learned.json   # 2 min
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT rules --out web/data/sim/sim_learnedT_vs_rulesCT.json   # 1.2 min
node tools/scorecard.mjs   # scorecard counts, under 1 s
```

- **Single-round table and round-end mix:** the fields named in the table, in `rules300.json`; the pro values are its `reference` block (`reference.groups_used` names the group of each block). The scorecard of the 300 rounds was made by running `tools/scorecard.mjs` in a scratch copy whose `web/data/sim/` holds only `rules300.json`.
- **Match table:** the fields named in the table, in `web/data/sim/sim_match.json`; the pro values are its `reference.economy` and `reference.outcomes`, except the team saves (`web/data/stats/save_models.json` `result.team_saves_per_round`).
- **Scorecard counts:** `web/data/sim/scorecard.json` `runs[].counts`, `counts_calibrated`, `counts_other_group`, `counts_all`.
- The runs are deterministic: the same seeds give the same rounds (tested in `tests/sim_engine.mjs` and `tests/sim_economy.mjs`); the committed `sim_rules.json` is the first 100 of the 300 rounds round for round.
