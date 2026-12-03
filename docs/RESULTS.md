# Results

The reference numbers of the bots at the end of the project: the rule brains (the default) on the final code (main `36a77f8`, PR #31 merged; the simulator code of this commit is the same), against the pros of the 40 annotated matches with the same definitions. Single rounds are 300 rounds of `full_round_rifles` (5v5 rifles from the spawns, seeds 1-300); full matches are 40 MR12 matches with the CS2 economy (seeds 1-40). How each mechanism is measured is in docs/SIM.md; what is still hand-set and the known gaps are at its end. A share over 300 rounds has a standard error of about 2.9 points, over the 911 match rounds about 1.6 points.

**Pro group.** The pro value of each row comes from one group of pro rounds: *full buy* = the 364 rounds in which both teams have at least 4 players with armor and a rifle or sniper (`common.full_buy_flags`, the comparison group of `full_round_rifles`); *all* = all 803 valid rounds (the match runs, and the measurements that exist only over all rounds: `aim.json` and the intent labels). The scorecard status (close / off / far, docs/SCORECARD.md "Method") is that of the same row in the scorecard of the 300 rounds.

## Single rounds: 300 rounds of `full_round_rifles`

| Metric | Bots | Pros | Pro group | Status | Summary field |
|---|---|---|---|---|---|
| T win | 55.3% | 50.8% | full buy (364) | close | `outcomes.t_win` |
| Plant rate | 47.7% | 56.6% | full buy (364) | off | `outcomes.plant_rate` |
| A share of the plants | 57.3% | 57.8% | full buy (364) | close | `outcomes.site_split` |
| Plant time p10 / p25 / p50 / p75 / p90 (s) | 56.3 / 68.1 / 78.4 / 94.8 / 105.0 | 46.8 / 60.9 / 84.1 / 96.7 / 105.7 | full buy (364) | close (calibration) | `outcomes.plant_t` |
| Round duration mean (s) | 98.9 | 95.2 | full buy (364) | close | `outcomes.duration` |
| Kills per round | 6.59 | 6.69 | full buy (364) | close | `outcomes.kills_per_round` |
| Deaths per round before the plant, T / CT | 2.75 / 3.06 | 3.02 / 2.43 | full buy (364) | close / off | `deaths_per_round.pre_plant` |
| Deaths per round after the plant, T / CT | 0.36 / 0.43 | 0.55 / 0.69 | full buy (364) | off / far | `deaths_per_round.post_plant` |
| Deaths in the C4 blast per 100 rounds, T / CT (after the round end) | 6.3 / 4.7 | 1.7 / 0.5 | full buy (364) | off / off | `c4_deaths_per_round` |
| Deaths traded within 5 s, T / CT victims | 23.3% / 10.1% | 23.7% / 19.8% | full buy (364) | close / off | `trades` |
| Reaction p10 / p25 / p50 / p75 / p90 (ms) | 125 / 188 / 297 / 516 / 859 | 156 / 234 / 297 / 406 / 641 | full buy (364) | off | `reaction_ms` |
| Reaction p50 already aimed / after a flick (ms) | 250 / 422 | 281 / 352 | full buy (364) | off / off | `reaction_ms.given_*` |
| Already aimed at the appearance | 56.6% | 64.2% | full buy (364) | off | `time_to_aim_ms` |
| Head error at the first shot p50, all / already aimed / after a flick (°) | 1.61 / 1.29 / 2.62 | 1.55 / 1.19 / 3.55 | all (803) | off (pro: all rounds) | `aim` |
| Shots per kill | 16.8 | 16.7 | all (803) | close (pro: all rounds) | `shots_per_kill` |
| Rifle headshot kills | 44.7% | 54.9% | full buy (364) | off | `hs_rate.rifle` |
| Head share of rifle bullet hurts | 15.4% | 20.9% | full buy (364) | off | `aim.hurt_hitgroups.rifle` |
| Rifle hit rate, target within 10° of the crosshair | 24.6% | 28.4% | full buy (364) | close | `hit_prob.rifle.overall` |
| Rifle hit rate by bullet of the pull 1 / 2 / 3-4 / 5-7 / 8-12 / 13+ | 27 / 26 / 24 / 22 / 20 / 17% | 25 / 30 / 33 / 31 / 25 / 26% | all (803) |  | `aim.rifle_hit_rate_by_shot_index` (pros: `combat.json` `hit_prob_by_bullet`, a visible enemy within 10°) |
| Time to kill p25 / p50 / p75 (s) | 0.22 / 0.44 / 0.73 | 0.00 / 0.19 / 0.41 | all (803) | far (pro: all rounds) | `aim.ttk_s` |
| Rifle shots below 34% of the max speed (counter-strafed) | 89.9% | 86.0% | full buy (364) | close | `counter_strafe.by_category.rifle` |
| Still / walk / run / crouched share of alive time | 0.270 / 0.274 / 0.394 / 0.005 | 0.207 / 0.235 / 0.453 / 0.046 | full buy (364) | off | `movement.modes.all` |
| Engaged yaw reversals per s | 0.393 | 0.562 | full buy (364) | off | `behaviour.motion` |
| Unexplained big turns per min | 1.81 | 1.57 | full buy (364) | off | `behaviour.motion` |
| CT rotations per round; rounds with one | 0.86; 53.0% | 1.07; 61.0% | full buy (364) | off / off | `ct_plans` |
| T grenades per round: smoke / flash / HE / molotov | 2.98 / 3.40 / 0.56 / 1.62 | 3.55 / 5.32 / 0.87 / 2.68 | full buy (364) |  | `utility.per_round` |
| CT grenades per round: smoke / flash / HE / molotov | 2.40 / 1.75 / 2.05 / 2.20 | 3.60 / 3.29 / 3.01 / 3.25 | full buy (364) |  | `utility.per_round` |
| Enemies blinded per flash, T / CT | 0.71 / 0.50 | 0.87 / 0.74 | full buy (364) | off / off | `utility.enemies_blinded_per_flash` |
| Planted rounds defused | 14.0% | 19.9% | full buy (364) | off | `postplant.defused_share` |

**Round-end mix** (shares of all rounds; the distance is the total variation, half the summed absolute differences, in points):

| Round end | Bots, 300 rounds | Pros, full buy | Bots, 40 matches | Pros, all rounds |
|---|---|---|---|---|
| CTs eliminated (T win) | 32.7% | 31.0% | 35.7% | 33.9% |
| Ts eliminated (CT win) | 22.3% | 32.4% | 28.6% | 34.5% |
| bomb exploded (T win) | 22.7% | 19.8% | 19.2% | 16.3% |
| bomb defused (CT win) | 6.7% | 11.3% | 6.9% | 12.2% |
| time ran out (CT win) | 15.7% | 5.5% | 9.5% | 3.1% |
| Distance from the pros' mix | 14.8 points | 0 | 11.1 points | 0 |

## Full matches: 40 matches, 911 rounds

Every round of the matches against all 803 pro rounds (the economy needs whole matches, 804 rounds with the one round that has a missing player).

| Metric | Bots | Pros (all rounds) | Summary field |
|---|---|---|---|
| Rounds per match, mean (p10-p90); matches with overtime | 22.8 (19-28); 12% | 20.4 (17-23); - | `economy.rounds_per_match` |
| T win; first / second half | 54.9%; 55.0% / 55.8% | 50.2%; 49.6% / 51.2% | `outcomes`, `economy.t_win_by_half` |
| Plant rate | 42.6% | 54.2% | `outcomes.plant_rate` |
| Kills per round | 6.75 | 6.70 | `outcomes.kills_per_round` |
| Pistol round: T win; the pistol winner wins round 2 | 58.8%; 80.0% | 47.9%; 76.7% | `economy.pistol_*` |
| Eco / force against full: win rate | 17.2% / 29.1% | 12.5% / 30.1% | `economy.*_vs_full_win` |
| Round 2 of a half, T buy: eco / force / full | 28% / 18% / 55% | 29% / 18% / 54% | `economy.class_mix` |
| Rounds 4-12, T buy: eco / force / full | 5% / 8% / 87% | 10% / 7% / 83% | `economy.class_mix` |
| Round 2 of a half, CT buy: eco / force / full | 35% / 25% / 40% | 26% / 22% / 51% | `economy.class_mix` |
| Rounds 4-12, CT buy: eco / force / full | 8% / 9% / 83% | 7% / 7% / 86% | `economy.class_mix` |
| Money at the buy start p50; left at freeze end p50 | $4,400; $1,450 | $4,200; $1,200 | `economy.money_*` |
| Survivors per lost round, T / CT | 0.41 / 0.46 | 0.10 / 0.60 | `economy.save.by_side` |
| Team saves per round, T / CT | 0.064 / 0.241 | 0.080 / 0.232 (`save_models.json`) | `economy.save` |
| Drops per team-round; weapon pickups per round | 0.45; 0.89 | 0.53; 1.04 | `economy` |
| Reaction p50 (ms); shots per kill | 312; 16.9 | 297; 16.7 | `reaction_ms`, `shots_per_kill` |
| Rifle headshot kills | 43.9% | 54.0% | `hs_rate.rifle` |

## Scorecard counts

Close / off / far per run (docs/SCORECARD.md "Method"). The headline counts only the independent rows; the calibration checks (the simulator draws the compared quantity from that pro number, so they test only that a mechanism reproduces its input) and the rows that compare with another pro group (no reference of the run's group exists) are counted apart.

| Run | Independent rows: close / off / far (of) | Calibration checks | Other pro group | All rows |
|---|---|---|---|---|
| 300 rounds, seeds 1-300 (the reference run above; not committed) | 44 / 56 / 19 (119) | 7 / 12 / 7 (26) | 3 / 6 / 1 (10) | 54 / 74 / 27 (155) |
| Committed rules run, 100 rounds (`sim_rules.json`) | 46 / 52 / 21 (119) | 8 / 11 / 7 (26) | 4 / 5 / 2 (11) | 58 / 68 / 30 (156) |
| Committed 40 matches (`sim_match.json`) | 46 / 52 / 18 (116) | 8 / 7 / 7 (22) | 0 / 0 / 0 (0) | 54 / 59 / 25 (138) |
| Learned brains, 4 rounds (smoke model) | 10 / 18 / 65 (93) | 2 / 0 / 18 (20) | 2 / 2 / 4 (8) | 14 / 20 / 87 (121) |
| Learned T against rule CT, 4 rounds (smoke model) | 20 / 21 / 57 (98) | 5 / 6 / 11 (22) | 1 / 3 / 4 (8) | 26 / 30 / 72 (128) |

The four-round learned runs only check that the learned brain plays through the simulator; their statuses mean little (docs/BRAIN.md: the model is a smoke test).

## How to reproduce each number

From the repository root, with the data set up as in docs/SETUP.md (only `cs2bot` and the committed `web/` files are needed for the simulator runs). Times: wall-clock on the 4-CPU development machine, shared with another engineer's runs (load 3-5), each command under `nice`.

```
node tools/simulate.mjs --scenario full_round_rifles --rounds 300 --seed 1 --no-labels --quiet --out rules300.json   # single-round table, 12.5 min
node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2 --out web/data/sim/sim_match.json   # match table, 15 min with 2 workers
node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --seed 1 --out web/data/sim/sim_rules.json   # committed rules run, 4 min
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT learned --out web/data/sim/sim_learned.json   # 2 min
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT rules --out web/data/sim/sim_learnedT_vs_rulesCT.json   # 1.2 min
node tools/scorecard.mjs   # scorecard counts, under 1 s
```

- **Single-round table and round-end mix:** the fields named in the table, in `rules300.json`; the pro values are its `reference` block (`reference.groups_used` names the group of each block). The scorecard of the 300 rounds was made by running `tools/scorecard.mjs` in a scratch copy whose `web/data/sim/` holds only `rules300.json`.
- **Match table:** the fields named in the table, in `web/data/sim/sim_match.json`; the pro values are its `reference.economy` and `reference.outcomes`, except the team saves (`web/data/stats/save_models.json` `result.team_saves_per_round`).
- **Scorecard counts:** `web/data/sim/scorecard.json` `runs[].counts`, `counts_calibrated`, `counts_other_group`, `counts_all`.
- The runs are deterministic: the same seeds give the same rounds (tested in `tests/sim_engine.mjs` and `tests/sim_economy.mjs`); the committed `sim_rules.json` is the first 100 of the 300 rounds round for round.
