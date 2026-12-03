# Brain

The brain is a small situation-aware model. For every living player of one team it outputs an intent, a movement, a look direction and a survival estimate. For the team it outputs a round-win estimate and a heatmap of where the enemies probably are. It uses only what that team could know, and it is trained by imitating what pros did in similar situations.

> **Status.** The whole pipeline is built and tested here (knowledge, labels, features, dataset, model, training, evaluation, export, browser runtime, parity tests). The model in `web/data/brain/model.json` is a **smoke test**: 6.5 minutes of CPU training on 6 train matches (early-stopped; the exported checkpoint is from about one epoch; retrained on `brain-features-v2` in the callouts pass), `"smoke": true`. It proves that the pipeline learns. It is not a usable bot brain. It was also trained before the blind rule (knowledge version 1, section "Knowledge model"). The real training run is for a stronger machine; see [Train it on your machine](#train-it-on-your-machine).

Code: `cs2bot/brain/` (Python), `web/js/brain/` (browser/Node), tests in `tests/test_brain.py`, `tests/brain_parity.mjs` and `tests/brain_api.mjs`.

## Architecture

```
 recorded round (64 Hz states, events)              simulator world (every tick)
          |                                                    |
          v                                                    v
 knowledge.py  ---- same rules, mirrored ---->  knowledge.js
   seen(): frustum + static LOS + smoke           computeSeenPairs(world, los, smokes)
   sounds: shots (events), footsteps (speed)      footstepSounds(world), shotSound(p)
   TeamMemory per team (16 Hz in the dataset)     brain.newTeamMemory(side).update(world, seenPairs, sounds)
          |                                                    |
          v                                                    v
 features.py  ---- identical, parity-tested --> features.js
   5 own tokens (59), 5 enemy-memory tokens (31), 1 global token (21)
          |                                                    |
          v                                                    v
 model.py (PyTorch) ---- export.py -> model.json -> model.js (pure JS)
   standardise -> per-type 2-layer embedding + type vector
   -> 4 pre-LN transformer blocks (d 128, 4 heads, MLP 512, tanh-GELU, key mask for absent slots)
   -> LayerNorm -> heads:
        own token:    intent (7) | move (49) | look (32) | survive (1)
        global token: win (1) | enemy grid (32 x 32)
          |                                                    |
 labels.py (privileged future/true info)          index.js: brain.decide(world, memory) at ~8 Hz
 dataset.py -> train.py -> evaluate.py            -> per-player intent / move / look / survive,
                                                     team win_prob + enemy_belief (64 x 64)
```

The model has 1,001,562 parameters (about 4 MB as float32). A `decide()` call for one team takes about 11-21 ms in Node 22 on the project machine, depending on its load (see [JS API](#js-api-for-the-simulator)).

## Knowledge model (who saw / heard what)

All constants are in `cs2bot/brain/constants.py`. `web/js/brain/knowledge.js` and `features.js` keep copies, and the parity test checks that every JS copy is equal to the Python value.

**seen(observer, target).** Both players are alive, the observer is not flash-blinded, and:

- **Blind** (since knowledge version 2): an observer sees nobody while his remaining blind time is more than 30% of that flash's total (flash amount >= 0.7, `sv_flashed_amount_for_blind_kill`) and the flash lasted at least 1.2 s (`constants.py` `BLIND_SEE_FRAC`, `BLIND_MIN_S`; `knowledge.js` `BLIND`, `isBlind`). The remaining time and the total come from the dataset's `flash_duration` (`rounddata._flash_remaining`); in the simulator from the flash that blinded him. This is the simulator's rule (docs/SIM.md "Grenades"), which dropped these sightings at inference while the training knowledge kept them: 14,243 of the 159,768 seen pairs of 39 of the 40 matches (8.9%) have an observer blind by it (1.8% of the alive player-steps are blind). The shipped smoke model and `decisions.json` were trained before the rule (knowledge version 1); `KNOWLEDGE_VERSION` in `constants.py` makes `cs2bot.brain.dataset`, `samples.py` and `kcache.py` rebuild their features and caches at the next run, and `export.py` writes the version into new models. The 0.3 and 1.2 s are proxies (no file source), listed in docs/SIM.md.

- some body point of the target is inside the observer's camera frustum with a clear static line of sight from the observer's eye. Body points are z + 64 / 40 / 12 standing and z + 46 / 30 / 12 ducking. The eye is at z + 64, or z + 46 when ducking.
- The frustum is a pinhole camera with the CS2 field of view at 16:9: horizontal half-angle 53.13 deg (tan = 4/3), vertical half-angle 36.87 deg (tan = 3/4), with pitch > 0 looking down.
- Line of sight uses awpy `VisibilityChecker('de_dust2', version=2000951)` in Python and `web/js/los.js` in JS. They agree on 20,000 of 20,000 cases (docs/ASSETS.md).
- No eye-to-body-point segment passes within 144 u of an active smoke. A smoke touching any part of the body blocks the view.
- Smokes run from `smokegrenade_detonate` to `smokegrenade_expired` (22.06 s later in every case checked in val match 2762714ec0; capped at 22.5 s).

**Validation against the dataset's camera visibility** (`python -m cs2bot.brain.validate_seen`). The test covers 3 val matches (2762714ec0, 41bcd2c602, 807c9389f4) at 32 Hz: every frame with a known camera, every living POV player and every living enemy, 4,354,118 pairs. The reference is `visible` = enemy listed in the POV camera view with `line_of_sight` and not `smoke_possible`.

| Check | Agreement | Precision | Recall | F1 |
|---|---|---|---|---|
| **seen() vs `visible`** | 99.90% | 0.930 | 0.900 | 0.915 |
| frustum test vs "listed in camera view" | 96.4% | 0.960 | 0.975 | 0.968 |
| static LOS vs their `line_of_sight` (listed pairs) | 99.8% | 0.972 | 0.922 | 0.947 |

By distance (precision / recall): < 500 u 0.960 / 0.896, 500-1000 u 0.934 / 0.919, 1000-2000 u 0.911 / 0.876, > 2000 u 0.926 / 0.904.

Remaining errors:

- 2,226 of the 2,609 misses are pairs where our three centre-line body points are all blocked but the dataset's body box is visible. Its method string is `approximate_body_bounds_awpy_static_geometry_smoke_spheres` on map version 2000930, and our mesh is 2000951.
- The false positives split into 856 "dataset says smoke" and 838 "dataset says no LOS".

The rule was tuned on 2 val matches (first 8 rounds of 2762714ec0 and 41bcd2c602), choosing the best F1. Those matches are part of the 3-match validation above; on the untouched third match (807c9389f4) alone, seen() scores precision 0.904, recall 0.894, F1 0.899.

| Variant (body points / smoke rule) | Precision | Recall | F1 |
|---|---|---|---|
| 3 centre points, smoke blocks only the segment it touches | 0.916 | 0.915 | 0.916 |
| **3 centre points, a smoke touching any segment blocks (chosen)** | 0.939 | 0.915 | 0.927 |
| + 2 lateral points +-8 u at the chest | 0.891 | 0.962 | 0.925 |
| + 2 lateral points +-16 u at the chest | 0.821 | 0.971 | 0.889 |
| + lateral points at chest and head | 0.778 | 0.978 | 0.866 |

**Sounds.** The dataset has no sound events, so sounds are derived.

| Sound | When | Heard within (3D, from a living listener's feet) |
|---|---|---|
| shot | `weapon_fire` of a pistol, SMG, rifle, sniper, shotgun or MG (knife, grenades and C4 excluded) | 3000 u; 1000 u for M4A1-S (60) and USP-S (61) |
| footstep | a grounded player moving horizontally faster than 0.52 x his active weapon's max speed (`weapons.json`, 250 if unknown) | 1100 u |

A heard sound reveals the source's exact position at that moment. Jumps and landings are not modelled. The 3000 u shot radius is a choice: CS2 gunshots carry across most of Dust2. It is documented here and in `constants.py`.

**TeamMemory: what each player knows, and what his team has called.** A player knows what he sees or hears himself at once; what a teammate perceives reaches him only when it is called out. The memory therefore has two layers (`knowledge.py` / `knowledge.js`, identical rules):

- **direct**, per own player: the last position of each enemy *he* saw or heard (time, source `seen` / `heard`), known to him at once. Hearing is per listener: a sound is his only if he is within its radius.
- **called**, per team (`enemies` in the snapshot): an observation of any teammate reaches the team `CALL_DELAY_S` = **0.8125 s** later, with the time it was made. The team's observation of an enemy at a step is the old rule (seen by any teammate, else heard, a later sound overwriting an earlier one).
- **damage**: the health damage a player deals is known to him at once and to his team after the same delay (the shooter sees the hit; "lit for 80" is a call). Known HP = 100 minus the known damage (at least 1).
- instant for everyone: the kill feed (`dead`), the scoreboard (enemies alive), teammates' own state (HUD), and `seen_by` (the own players who see the enemy now; each of them knows it directly).
- **view(pid)**: per enemy, the newer of his direct entry and the called entry (direct on a tie), plus his known HP of that enemy. This is what a player decides with.

The delay is **measured** (`python -m cs2bot.stats.build_comms`, `web/data/stats/comms.json`, method in docs/SIM.md "Callouts"): when a player first sees an enemy his team did not know about (nobody saw or heard him in the previous 5 s), teammates who cannot perceive that enemy themselves turn toward his position more often than they turn toward an enemy nobody knows about (the control). On the train split (2,322 teammate responses) the excess response reaches 26% by 4 s, and its onset (the start of the turn) has quantiles p10 / p25 / p50 / p75 / p90 = 0.19 / 0.44 / **0.91** / 1.81 / 2.53 s (val + test: median 1.00 s, n 699). The knowledge delay is that median minus the brain's mean wait for its next 8 Hz decision (1/16 s), on the 1/16 s knowledge grid: 0.8125 s. One delay for every call keeps the knowledge deterministic and the Python / JS parity exact; the spread of the measured distribution is not modelled (docs/SIM.md "Known gaps").

What else was measured:

- **Dead players' information still spreads.** When every observer died within 1 s of the sighting the excess response is 23% (train, n 351; median onset 1.28 s) against 27% when the observer lived; after a teammate's death (the "he's at X" call about the killer, n 442) it is 26% with a median onset of 0.75 s. So a call is delivered even if its observer dies before the delay is over.
- **Heard-only information is called less** (excess 9% by 4 s for an enemy one player only heard, median onset 1.34 s). The knowledge model still calls it with the same delay; this is listed as a gap.
- **Damage changes what teammates do.** For a player whose nearest enemy known to the team is 500-900 u away, the share of pushes is 8.2% when that enemy is undamaged, 10.9% after 1-49 known damage and 13.2% after 50 or more (peeks 7.9% / 12.5% / 11.9%; n 391 k / 68 k / 30 k decisions, train). A low-HP player (<= 30) peeks more against a damaged enemy (16% vs 11%) but does not push more; a healthy one pushes more (13% vs 9%). On val + test the low-HP player falls back more instead (12.5% vs 9.8%) and peeks less (8.7% vs 11.1%), so how a low-HP player uses a damage call is not stable across matches; the healthy player's extra pushes are (13.8% vs 10.9%). The push share is highest in the first 0.5 s after the damage (20%) and decays (11% after more than 4 s), so the timing of damage calls could not be separated from the fight itself; damage uses the same delay as positions.

The update rule, per call (`update(world, seenPairs, sounds, hurts)`):

1. Mark the dead and clear `seen_by`.
2. Seen pairs from living own observers to living enemies: the observer's direct entry, `seen_by`, and the team observation.
3. Sounds in list order from living enemies: every living own listener within the radius who does not see that enemy gets a direct `heard` entry; if nobody on the team sees him, the team observation becomes `heard` (a later sound overwrites).
4. Queue the team observations and the damage (`hurts` = `[{ attacker, victim, dmg }]`, own attackers, enemy victims) with the current time.
5. Deliver every queued call whose time is at most `t - CALL_DELAY_S` (in time order) to the called layer.
6. Count the living enemies.

With `TeamMemory(side, 0)` the called layer equals the former instant team memory (tested).

The dataset evaluates knowledge at 16 Hz and forward-fills it with vectorised numpy (`round_memory`: the called layer is the forward-filled team layer 13 knowledge steps earlier; the direct layer per own player; damage as cumulative sums). A test checks that this gives exactly the snapshots of the sequential `TeamMemory` (both layers and the damage, with the measured delay and with 0), and the parity test replays 128 steps of a real round in JS (with damage) with identical snapshots.

## Labels (what the pro did next)

Decisions are taken every 8 ticks (8 Hz) from the live start (`round_freeze_end`, t = 0) to `round_end`. Each sample is one decision step seen from one team. Only rounds without missing player rows and with exactly 10 players are used (docs/DATA.md). Labels may use future and true information; inputs never do. Rules are in `cs2bot/brain/labels.py`.

| Label | Definition |
|---|---|
| move (49) | Displacement over the next 16 ticks (0.25 s). Average speed < 40 u/s gives `stop`. Otherwise the class is `dir * 3 + mode`, where dir is one of 16 absolute world directions (bin k centred on k x 22.5 deg) and mode is `crouch` (mean duck_amount >= 0.5), else `walk` (walk key held >= half the time), else `run`. |
| look (32) | Absolute view yaw 32 ticks (0.5 s) ahead, in 11.25-deg bins centred on k x 11.25 deg. |
| intent (7) | Rules over the next 2 s (below). |
| survive | Alive 5 s later (deaths after round end count). |
| win | The team won the round. |
| enemy grid | True positions of the living enemies, as cells of a 32 x 32 grid in radar pixel space (32 px = 140.8 u cells). |

Per-player labels are masked for players who are dead at the decision (move and look also when dead at the end of their horizon). Win labels are masked for rounds without a winner. In the intent window, positions after a death are frozen at the death spot.

**Intent rules.** The first matching rule wins:

1. **plant**: a T whose own `bomb_planted` event comes within 4 s, or who holds fire with the C4 out for at least half of the next second.
2. **defuse**: a CT within 120 u (2D) of the planted bomb holding `use` for at least half of the next second, or whose own `bomb_defused` comes within 2 s.
3. **peek**: no clear line of sight to any living enemy now (true positions, FOV ignored, smoke-aware); a clear line later in the window; the player moves at least 24 u from his spot and ends less than 250 u from it. That is, he gains sight of an angle, then stops or returns.
4. **push**: the nearest living enemy is within 1200 u and the player ends at least 150 u closer to that enemy's position at t, and the gain is at least half of his net displacement.
5. **fall_back**: the same, but at least 150 u further away.
6. **rotate**: net displacement of at least 320 u in the 2 s (a sustained relocation).
7. **hold**: everything else (stays within a small area).

These rules were checked by eye. `python -m cs2bot.brain.viz` draws 12 random examples per intent on the radar: `docs/img/brain_intent_examples.png`. Each panel shows:

- grey: the previous 1 s;
- colour: the next 2 s;
- red: enemies at t (nearest ringed);
- star: first line of sight to an enemy.

The first version used a 2000 u engagement radius and no direction share. Its "push" examples were mostly players running out of spawn towards enemies 1500-2000 u away behind walls, and its peeks included 400 u runs. After tightening (1200 u, at least half of the movement towards or away from the enemy, peek net under 250 u), the examples look right:

- pushes advance on a nearby enemy;
- fall-backs move away from one;
- peeks are short moves that open a line of sight;
- plants and defuses sit on the bomb.

Known quirk: a few `defuse` examples are a short `use` tap at the bomb followed by leaving (a fake or aborted defuse). They are kept, because the decision to start a defuse is what the label means.

Label distribution, all 40 matches (30 train, 5 val, 5 test), 4,212,245 player-decisions (rebuilt after the loader fixes, see "Data loading" below):

| hold | peek | push | fall_back | rotate | plant | defuse |
|---|---|---|---|---|---|---|
| 69.0% | 4.5% | 4.5% | 3.3% | 18.3% | 0.34% | 0.15% |

Per split, hold / peek / push / fall_back / rotate / plant / defuse: train 69.5 / 4.4 / 4.3 / 3.3 / 18.1 / 0.33 / 0.15; val 66.1 / 5.2 / 5.0 / 3.5 / 19.7 / 0.34 / 0.11; test 67.6 / 4.7 / 4.9 / 3.1 / 19.1 / 0.36 / 0.19 (%).

Movement over all 40 matches: stop 28.7%, run 44.9%, walk 22.7%, crouch 3.8%. Survive-5-s base rate: 94.9% (train 95.1%, val 94.0%, test 94.2%). The earlier 10-match numbers (hold 68.8%, survive 94.8%) were measured on the smoke subset only.

### Data loading

`rounddata.load_match` loads a round when its 10 team players (`rounds().teams`) have no null rows from `round_freeze_end` on (`n_missing_live == 0`) and the round has a real `round_end` (winner T or CT, tick after freeze end). Two data quirks used to cost rounds, and are handled now:

- a phantom 11th player entity (`player_id` 10) is ignored (its rows are dropped before the shape check, and it is not counted as missing);
- null rows in freeze time only, and winner-less `round_end` events at `round_start`, no longer drop a round.

Rounds used for training data (30 / 5 / 5 matches): train 626 rounds, 862,896 samples; val 90 rounds, 114,992 samples; test 87 rounds, 106,042 samples (all 5 test matches). Before the fix it was train 590 / 813,600, val 89 / 114,012, test 73 / 87,946 (4 of 5 test matches). The only rounds still skipped are train 226d3b421f round 19 (1,210 null rows of real players in the live window) and nothing in val/test. Test match 42c82cacb8 gives 14 rounds, 0312516b8d gives 19.

## Features (`brain-features-v2`)

`features.build()` is the single vectorised implementation. The dataset builder feeds it arrays from the recorded rounds, and `features.from_world(world, memory, side)` feeds it one CONTRACTS `world` and a memory snapshot. Both give identical values (tested; max difference 0.0 on the fixture samples). `features.js` mirrors it (max difference 5e-8 on 50 recorded decisions).

Inputs:

- **Own team:** only the team's own players are read from `world`.
- **Enemies:** only the team memory is read. A test moves, hurts and re-arms the enemies in `world` and checks that the features do not change.
- **Bomb:** the T side always knows the bomb's state and position. The CT side only knows them once the bomb is planted.

| Token | Features |
|---|---|
| own (5 x 59), sorted by pid | x, y, z normalised to map bounds ([-1, 1]); velocity / 250; sin, cos yaw; pitch / 90; hp / 100; armor / 100; helmet; weapon category one-hot (10); weapon damage / 100, max speed / 250, cycle time / 2; has_bomb; has_defuser; flash (remaining s / 5); ducking; walking; scoped; alive; number of enemies he sees now / 5; distance / 3000 and relative bearing (sin, cos) to the nearest known-alive enemy **in his own view** (his perception + the team's calls); distance to the bomb if known; bomb known; that enemy's known HP / 100 (1 if none); Fourier position code (sin/cos of pi f x and pi f y, f = 1, 2, 4, 8, 16; 20 values) |
| enemy (5 x 31), from the team's called knowledge, sorted by pid | last known x, y, z; time since info / 60 and log1p / log 61 (capped at 60 s); source one-hot (none / seen / heard); known dead; seen now (by a teammate); known HP / 100 (100 minus the called damage); Fourier code of the last known position |
| global (21) | round time / 115; side is T; team-visible bomb state one-hot (none, carried, dropped, planted, defused, exploded); site A / B (planted); time since plant / 40; bomb x, y (if known); bomb known; own alive / 5; enemies alive / 5 (scoreboard); own total HP / 500; own players with a primary weapon out / 5; enemies seen now / 5; enemies with info < 5 s old / 5; time left (bomb timer once planted, else round timer) |

The model standardises every feature with training-set mean and std (std floored at 0.1). The statistics are stored in the checkpoint and in `model.json` (`norm`).

## Model and training

- **BrainNet** (`model.py`): 11 tokens (5 own, 5 enemy, 1 global); d = 128, 4 layers, 4 heads, MLP ratio 4; pre-LN; tanh-GELU; absent slots masked as keys with -1e9. Dead own players and known-dead enemies are kept as tokens with their flags, because where a teammate died is information. Heads are linear. Only Linear, LayerNorm, softmax attention and GELU are used, so `model.js` is a direct transcription.
- **Loss:** CE intent (class weights freq^-0.5, normalised, capped at 20) + CE move + 0.5 CE look + 0.5 BCE survive + 0.5 BCE win + 0.5 soft CE of the enemy grid (target = the living enemies' cells, normalised). Per-player terms only count for living players.
- **Calibration:** the intent class weighting is undone at evaluation and export by subtracting log w_c from the intent logits (`model.calibrate_intent`). The exported probabilities therefore follow pro frequencies, which is what "pick, don't average" sampling needs.
- **`train.py`:**
  - device auto (cuda > mps > cpu);
  - AdamW (betas 0.9 / 0.98, weight decay 0.05 on matrices only);
  - linear warmup, then cosine to 5% (over the epochs, or over `max_minutes` when that ends first);
  - grad clip 1;
  - AMP on CUDA: bf16 on GPUs with native bf16 (compute capability 8.0+), fp16 with GradScaler below that (Pascal, Volta, Turing); the config key `amp_dtype` (`auto` default, `bf16`, `fp16`) forces one, and the choice is logged (`event: model`, `amp_dtype`);
  - deterministic seeds;
  - val loss every `eval_every` steps and once more after the last step when the epochs run out (so `checkpoint_last.pt` is always the last model and the last steps can be `checkpoint_best.pt`); `checkpoint_best.pt` / `checkpoint_last.pt`; early stopping (`patience` evaluations);
  - plain `log.jsonl` and `summary.json` (with the measured ms per batch).
- **`evaluate.py`:** compares against baselines fitted on the training split:
  - class prior;
  - "repeat current movement" (the class of the previous 0.25 s) and "keep current yaw bin";
  - the empirical transition table P(next | current);
  - a per-side, per-5-s position prior for the enemy grid.

## Smoke run (this machine) and its metrics

The smoke run is meant to prove that the pipeline learns, nothing more.

```bash
python -m cs2bot.brain.dataset --matches 0312516b8d 21e79c0028 226d3b421f 22cf775ba9 273d7f8c27 2b2b1b87de 2762714ec0 41bcd2c602 16d22dd71d b2303576eb   # 36 s
python -m cs2bot.brain.train --smoke --config cs2bot/brain/configs/smoke.json --threads 2
R=$CS2BOT_DATA/processed/brain/runs/smoke
python -m cs2bot.brain.evaluate --ckpt $R/checkpoint_best.pt --split val --out $R/eval_val.json
python -m cs2bot.brain.evaluate --ckpt $R/checkpoint_best.pt --split test --out $R/eval_test.json
python -m cs2bot.brain.export --ckpt $R/checkpoint_best.pt --eval $R/eval_val.json $R/eval_test.json
```

- **Data.** Retrained in the callouts pass on `brain-features-v2` (two-layer knowledge with the measured call delay, known enemy HP) with the fixed loader. Train: 6 train matches, 170,108 samples (0312516b8d now gives all 19 rounds instead of 3). Val: 2 val matches, a 20,000-sample subset for early stopping, all 48,986 samples for metrics. Test: 2 test matches (16d22dd71d, b2303576eb), 42,246 samples, never seen in training or model selection. (The v1 smoke model it replaces was trained on 147,088 samples with the old loader; its metrics were within 0.02 of these on every head.)
- **Training.** 1800 steps of batch 256 (about 2.7 epochs) in 6.5 min of training (CPU, 2 threads, 135 ms per batch median on a machine shared with two other jobs, 1,900 samples/s); 392 s wall clock including data loading and the 10 evaluations.
- **Loss.** Val loss went from 12.17 at initialisation to **5.96** at step 600 (about one epoch), and the training-batch loss from 8.4 at step 50 to 4.4 at step 650 and 3.6 at step 1800. After step 600 the model overfits the roughly 120 training rounds: val intent, win, survive and grid losses rise while move and look still improve. Early stopping ended the run at step 1800. The exported checkpoint is step 600.

Held-out metrics (`evaluate.py`). Baselines are fitted on the same 6 train matches. Intent probabilities are calibrated (class weighting undone).

| Head | Metric | Smoke model, test | Baseline, test | Smoke model, val |
|---|---|---|---|---|
| movement | top-1 | 0.641 | repeat current 0.541; prior 0.279 | 0.629 |
| movement | top-3 | 0.886 | transition table 0.746; prior 0.379 | 0.883 |
| movement | NLL | 1.149 | transition 1.769; prior 3.124 | 1.192 |
| look | top-1 (11.25-deg bin) | 0.453 | keep current yaw 0.585 | 0.449 |
| look | within 1 bin | 0.770 | keep current yaw 0.799 | 0.765 |
| look | NLL | 1.721 | transition 1.677; prior 3.419 | 1.733 |
| intent | accuracy | 0.793 | majority (hold) 0.658 | 0.782 |
| intent | macro-F1 | 0.595 | majority 0.113 | 0.581 |
| intent | NLL | 0.597 | prior 1.039 | 0.618 |
| survive 5 s | AUC / Brier | 0.852 / 0.0502 | 0.5 / 0.0604 (base rate) | 0.845 / 0.0484 |
| win | AUC / Brier | 0.728 / 0.2625 | 0.5 / 0.2500 (base rate) | 0.711 / 0.2772 |
| enemy grid | NLL (nats, 1024 cells) | 4.760 | position prior 5.624; uniform 6.931 | 4.652 |

Per-intent F1 (test): hold 0.87, peek 0.27, push 0.23, fall_back 0.27, rotate 0.78, plant 0.93, defuse 0.83.

**Reading.**

- The smoke model clearly beats the trivial baselines on movement (top-1 0.64 vs 0.54 for "repeat current movement"; NLL 1.15 vs 1.77), intent (macro-F1 0.60 vs 0.11), survival (AUC 0.85) and the enemy grid (4.76 vs 5.62 nats).
- It does **not** beat "keep the current yaw" on look (top-1 0.45 vs 0.58; NLL 1.72 vs 1.68).
- The win head ranks rounds (AUC 0.73) but is overconfident (Brier 0.263 vs 0.250 for a constant). That is expected after about 120 training rounds.
- These are smoke numbers, not the model's capability.

**Scenario probe: "10 HP in a corner".** The player stands at the A-site Goose corner and the bomb is planted at A. Two enemies were heard 2 s ago around the corner on A ramp (about 330 u away), and one teammate is alive at CT spawn or long. Each row changes one thing (`python -m cs2bot.brain.evaluate --probes-only`). Smoke model (v2 features):

| side | HP | bomb | enemy info | mates | hold | peek | push | fall_back | rotate | plant | defuse | survive 5 s | win |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| CT | 10 | planted, 20 s left | heard 2 s ago | 1 | 0.11 | 0.88 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.12 | 0.74 |
| CT | 50 | planted, 20 s left | heard 2 s ago | 1 | 0.11 | 0.88 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.13 | 0.82 |
| CT | 100 | planted, 20 s left | heard 2 s ago | 1 | 0.11 | 0.88 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.14 | 0.89 |
| CT | 10 | planted, 35 s left | heard 2 s ago | 1 | 0.14 | 0.85 | 0.00 | 0.01 | 0.00 | 0.00 | 0.00 | 0.16 | 0.28 |
| CT | 10 | planted, 10 s left | heard 2 s ago | 1 | 0.10 | 0.88 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.10 | 0.92 |
| CT | 10 | planted, 4 s left | heard 2 s ago | 1 | 0.10 | 0.88 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.10 | 0.94 |
| CT | 10 | not planted | heard 2 s ago | 1 | 0.23 | 0.76 | 0.00 | 0.01 | 0.00 | 0.00 | 0.00 | 0.29 | 0.50 |
| CT | 10 | planted, 20 s left | seen 0 s ago | 1 | 0.95 | 0.00 | 0.02 | 0.01 | 0.00 | 0.00 | 0.00 | 0.16 | 0.89 |
| CT | 10 | planted, 20 s left | none | 1 | 0.96 | 0.02 | 0.00 | 0.00 | 0.02 | 0.00 | 0.00 | 0.95 | 0.32 |
| CT | 10 | planted, 20 s left | heard 2 s ago | 0 | 0.11 | 0.88 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.07 | 0.12 |
| T | 10 | planted, 20 s left | heard 2 s ago | 1 | 0.10 | 0.89 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.15 | 0.99 |
| T | 50 | planted, 20 s left | heard 2 s ago | 1 | 0.10 | 0.89 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.16 | 0.99 |
| T | 100 | planted, 20 s left | heard 2 s ago | 1 | 0.11 | 0.89 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.19 | 1.00 |
| T | 10 | planted, 35 s left | heard 2 s ago | 1 | 0.14 | 0.85 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.18 | 0.82 |
| T | 10 | planted, 10 s left | heard 2 s ago | 1 | 0.09 | 0.90 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.13 | 1.00 |
| T | 10 | planted, 4 s left | heard 2 s ago | 1 | 0.09 | 0.90 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.12 | 1.00 |
| T | 10 | not planted | heard 2 s ago | 1 | 0.14 | 0.84 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.23 | 0.93 |
| T | 10 | planted, 20 s left | seen 0 s ago | 1 | 0.97 | 0.00 | 0.02 | 0.01 | 0.00 | 0.00 | 0.00 | 0.20 | 0.98 |
| T | 10 | planted, 20 s left | none | 1 | 0.59 | 0.40 | 0.01 | 0.00 | 0.00 | 0.00 | 0.00 | 0.57 | 0.98 |
| T | 10 | planted, 20 s left | heard 2 s ago | 0 | 0.09 | 0.90 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.08 | 0.49 |

The probe machinery works; the smoke model's answers are not meaningful:

- HP barely moves the intent distribution (it moves the win estimate).
- Heard enemies around the corner mostly give "peek", and a visible enemy gives "hold".
- The win head is not consistent: a T with the bomb planted gets 0.98-1.00 almost everywhere, a lone CT 0.12 and the same CT with a teammate 0.74.
- For the measured choice of exactly these situations, the rule brain uses the small decision model of docs/SIM.md ("Rule brain: measured decisions"), which sees the combinations and is fitted on all 30 train matches.

Re-run the probes after the full training.


## JS API for the simulator

```js
import { loadBrain, shotSound } from './brain/index.js';
import { loadLOS } from './los.js';

const brain = await loadBrain('data/brain/model.json');      // check brain.smoke: true = smoke-test model
const los = await loadLOS('assets/de_dust2/geometry.bin');
// at round start (t = 0 at freeze end), one memory per team:
const memory = { T: brain.newTeamMemory('T'), CT: brain.newTeamMemory('CT') };

// every simulation tick:
const seenPairs = brain.computeSeenPairs(world, los, activeSmokes);   // [{x,y,z}] smoke centres
const sounds = brain.footstepSounds(world);                           // running, grounded players
for (const p of playersWhoFiredThisTick) if (brain.isShotWeapon(p.weapon_id)) sounds.push(shotSound(p));
memory.T.update(world, seenPairs, sounds);
memory.CT.update(world, seenPairs, sounds);

// every 8th tick (8 Hz at 64 ticks/s), per team:
const out = brain.decide(world, memory.T);                    // or { sample: true, rng } to sample the picks
for (const [pid, d] of Object.entries(out.players)) {
  d.intent            // { hold, peek, push, fall_back, rotate, plant, defuse } probabilities
  d.intent_pick       // argmax (or a sample)
  d.move              // { dir_deg (world yaw, null = stop), speed (nominal u/s), mode, cls, probs: Float32Array(49) }
  d.look_yaw          // degrees, chosen 11.25-deg bin centre; d.look_probs: Float32Array(32)
  d.survive           // P(alive in 5 s)
}
out.team.win_prob; out.team.enemy_belief;   // Float32Array(64*64), heatmap grid of CONTRACTS, sums to 1
```

The `world` fields are listed in docs/CONTRACTS.md (Brain).

Notes for the simulator:

- `world.t` is round time since freeze end. `flash` is remaining blind seconds.
- `bomb.state` is one of `none, carried, dropped, planted, defused, exploded`, and `planted_t` is the round time of the plant.
- Pass all ten players. Dead players stay in the list with `alive: false`.
- The brain reads only the deciding team's players and its memory.
- Movement classes are absolute directions, so the body has to steer along the nav mesh towards `dir_deg` and handle walls itself.
- "Pick, don't average": take `move.cls` from `decide()` (argmax, or `{ sample: true }`), then commit to it in the body until something meaningful changes.

**Performance (Node 22, this machine).**

- Steady state: `decide()` 11.4 ms per call (model forward 11.4 ms, features 0.03 ms); `computeSeenPairs` 0.22 ms per tick; `memory.update` for both teams 0.014 ms.
- Two teams at 8 Hz use about 18% of one core. If the frame budget is tight, run the brain in a Web Worker or stagger the two teams' decisions over different ticks.
- Loading `model.json` (5.4 MB) and decoding the weights takes about 20-30 ms.

## Parity and tests

- `node tests/brain_parity.mjs`. The fixture `tests/fixtures/brain_parity.json` (about 1.9 MB) is made by `python -m cs2bot.brain.fixtures` from val match 2762714ec0 and must be regenerated after every export (it stores the model's sha256). It checks:
  - all 33 JS constants are equal to the Python ones;
  - features of 50 recorded decisions (stratified: planted bomb, enemies seen, own players dead, enemies heard): max difference 5e-8 (tolerance 1e-5);
  - the model forward on those decisions: max logit difference about 8e-6 (tolerance 1e-4);
  - a 128-step TeamMemory replay for both teams: 32 snapshots identical, footsteps identical;
  - 315 seen() cases (125 visible, 120 not, 40 blocked only by a smoke, and 30 visible pairs repeated with the observer at 75% / 25% of a 4 s flash and 90% of a 1.1 s one: 30 blind): 315 / 315 equal to Python with awpy; the blind rule's constants are equal too.
- `node tests/brain_api.mjs`: the per-tick loop above on a recorded world, with timings.
- Browser check (manual, not a committed test): the same modules were loaded in headless Chrome from a static server. They gave the same features (max difference 5e-8), the same logits (8e-6) and 228/228 seen() answers.
- `python -m pytest tests/test_brain.py` (25 tests):
  - frustum angles, smoke geometry, seen rules (and the blind observer), footstep rule, memory rules (radii, suppressed shots, precedence, dead, spawn prior);
  - label encoding and bins, labels on a real round;
  - vectorised vs sequential memory and seen();
  - feature sizes, values and "team knowledge only";
  - dataset features equal to the world features;
  - model shapes and masking, intent calibration, grid target and AUC, export round trip.

## Train it on your machine

The full run is meant for the owner's machine: **AMD Ryzen 7 7800X3D (8 cores, 16 threads), 32 GB RAM, AMD Radeon RX 9070 XT (16 GB)**. Nothing in this repository has been run on that machine or on any GPU, so every time below that is marked *estimate* is an extrapolation from the rates measured on this project's 4-CPU machine (no GPU), not a measurement.

### What changed for the full run

The shipped `model.json` is the smoke model: features `brain-features-v2` with knowledge version 1 (trained before the blind rule). The full run must use the current versions, which every step below checks by itself:

| What | Version the full run uses | Where it is checked |
|---|---|---|
| Brain features | `brain-features-v2` (`constants.FEATURE_VERSION`): own token 59 features (with `near_enemy_hp`; the nearest enemy comes from the player's own view), enemy token 31 (with the known HP from the called damage), global token 21 | `dataset.py` rebuilds a manifest of another version; `samples.load` refuses it; `export.py` writes it into `model.json` |
| Knowledge model | `KNOWLEDGE_VERSION = 2` (`constants.py`): two-layer team memory (own perception at once, teammates' calls after the measured 0.8125 s, damage dealt known to the shooter at once and to the team after the delay) **and the blind rule** (a flash-blinded observer sees nobody, section "Knowledge model") | as above, plus the knowledge cache (`kcache.py` `VERSION` 3) and the decision samples (`decisions build`), which rebuild when it changes |
| Data | `rounddata` reads `player_hurt` (opposite-team health damage, capped at the victim's HP) | the feature version |
| Labels, model, losses | unchanged since the smoke run | |

Since the smoke model was trained, only the knowledge rule changed (version 1 to 2): about 8.9% of the seen pairs (those of blinded observers) are gone from the training inputs, which matches what the simulator feeds the brain. No command option is needed for any of this.

### The GPU: PyTorch with ROCm

- **Linux (recommended).** PyTorch's ROCm builds present an AMD GPU through the `torch.cuda` API: `torch.cuda.is_available()` is true, the device is `cuda` and `torch.version.hip` is set. `train.py --device auto` (the default) therefore picks the RX 9070 XT as `cuda`, with no code change. AMP runs on it: `amp_dtype: "auto"` picks bf16 when the device's compute capability is 8 or more, and under ROCm the capability is the GPU's gfx architecture (gfx1201 for the RX 9070 XT, so bf16). The first `event: data` line of `log.jsonl` (and `summary.json`, and `model.json` `training`) records `device_name` and `backend` (`rocm <HIP version>` or `cuda <version>`), so you can see which one trained the model. If the loss turns NaN with bf16, set `"amp_dtype": "fp16"` (GradScaler) or `"amp": false` in a copy of the config.
- Install a ROCm release whose compatibility list includes the RX 9070 XT (gfx1201), then the PyTorch ROCm wheel that the selector on pytorch.org gives for that release (Linux, Pip, ROCm). Install torch **before** `requirements.txt`: it lists `torch` without a version, so pip keeps the ROCm build that is already installed.
- **Windows.** PyTorch's ROCm wheels are built for Linux. Use WSL2 if AMD's ROCm-on-WSL compatibility list includes the RX 9070 XT (the steps are then the Linux ones), or a native Linux install. Otherwise use the CPU path: the CPU build of torch (`pip install torch --index-url https://download.pytorch.org/whl/cpu`) and `--device cpu --threads 8`; the 7800X3D runs the full training in an estimated 1.5-2 h. (`mps` is the Apple GPU path and does not apply.)

```bash
# once: environment (Linux / WSL2). <rocm-index> = the ROCm wheel index pytorch.org gives for your ROCm release,
# of the form https://download.pytorch.org/whl/rocmX.Y; on the CPU path use https://download.pytorch.org/whl/cpu
python3 -m venv .venv && . .venv/bin/activate
pip install torch --index-url <rocm-index>
pip install -r requirements-dev.txt
python -c "import torch; print(torch.__version__, torch.version.hip, torch.cuda.is_available(), torch.cuda.is_available() and torch.cuda.get_device_name(0))"
#   expected on the GPU path: a +rocm version, a HIP version, True, the RX 9070 XT's name
export CS2BOT_DATA=~/cs2-data                    # default root of data outside git (cs2bot/paths.py)
python -m cs2bot.data.download                   # the 40 annotated matches at the pinned commit, about 1.5 GB (docs/DATA.md)
AWPY_DATA_DIR=$CS2BOT_DATA/awpy-data awpy get 2000951   # awpy map data for line of sight (docs/SETUP.md)
```

### The full run, in order

Everything runs from the repository root in the venv. Outputs outside git go to `$CS2BOT_DATA/processed/brain` (`$CS2_BRAIN_DIR`) and `$CS2BOT_DATA/processed/decisions` (`$CS2_DECISIONS_DIR`).

```bash
R=$CS2BOT_DATA/processed/brain/runs/full
# 1. features of the 40 annotated matches (train 30 / val 5 / test 5), knowledge version 2
python -m cs2bot.brain.dataset --threads 8
# 2. train (auto device: the RX 9070 XT under ROCm, else CPU; AMP on the GPU). CPU path: add --device cpu --threads 8
python -m cs2bot.brain.train --config cs2bot/brain/configs/full.json
# 3. held-out metrics, baselines and the scenario probes
python -m cs2bot.brain.evaluate --ckpt $R/checkpoint_best.pt --split val  --out $R/eval_val.json
python -m cs2bot.brain.evaluate --ckpt $R/checkpoint_best.pt --split test --out $R/eval_test.json
# 4. export into the web app ("smoke": false, both versions written in), then the parity fixture and the JS checks
python -m cs2bot.brain.export --ckpt $R/checkpoint_best.pt --eval $R/eval_val.json $R/eval_test.json
python -m cs2bot.brain.fixtures && node tests/brain_parity.mjs && node tests/brain_api.mjs
# 5. the learned brain's intent head against the measured decision model, on the same held-out decisions
python -m cs2bot.brain.decisions build --jobs 4
python -m cs2bot.brain.decisions brainprobs --tag full
CS2_DECISIONS_RUN=run_all python -m cs2bot.brain.decisions train --pop all --epochs 10 --threads 8 --baseline web/data/brain/decisions.json
# 6. the simulator runs that use the learned brain, then the scorecard
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT learned --out web/data/sim/sim_learned.json
node tools/simulate.mjs --scenario full_round_rifles --rounds 4 --seed 1 --brainT learned --brainCT rules --out web/data/sim/sim_learnedT_vs_rulesCT.json
node tools/scorecard.mjs
```

| Step | Produces | Time on the 7800X3D / RX 9070 XT | Measured on the project machine (4 CPUs, no GPU) |
|---|---|---|---|
| 1. `dataset` | `features/<match>.npz` (one per match) and `manifest.json` (`feature_version`, `knowledge_version`): about 1.08 M samples (train 862,896 / val 114,992 / test 106,042), 2.0 GB | estimate 4-6 min (`--threads 8` awpy line-of-sight threads; one match at a time) | 8.5 min with 2 threads on the shared machine; 3.7 s per match on average, peak 1.1 GB RAM |
| 2. `train` | `runs/full/`: `checkpoint_best.pt` (lowest val loss), `checkpoint_last.pt` (4 MB each, no optimizer state), `log.jsonl`, `summary.json`, `config.json`, `norm.npz` | GPU: estimate 5-20 s per epoch of 815 steps of batch 1024 (a 1 M-parameter model: Python and host-to-device copies dominate), so 40 epochs well under 30 min. CPU, `--threads 8`: estimate 2-3 min per epoch, 1.5-2 h for 40 epochs. Early stopping (10 evaluations of 1,000 steps without improvement) can end either earlier | CPU, 4 threads: 382 ms per batch of 1024, about 5.2 min per epoch, about 3.5 h for 40 epochs (extrapolated from the measured rate); the GPU, AMP and ROCm paths have never been run |
| 3. `evaluate` | `eval_val.json`, `eval_test.json`: every head against the baselines of section "Smoke run", plus the probes (also printed as a table) | estimate a few minutes per split (CPU, 2 threads fixed in `evaluate.py`) | under a minute per split of 2 matches (smoke run) |
| 4. `export`, `fixtures`, parity | `web/data/brain/model.json` (`"smoke": false`, about 5.4 MB), `tests/fixtures/brain_parity.json` (stores the model's sha256) | under a minute | `fixtures` 32 s; the two node checks a few seconds |
| 5. decisions | `decisions/ds/` (decision samples rebuilt with knowledge version 2), `decisions/brain_probs/full/`, `decisions/run_all/results.json`: `eval.val` / `eval.test` with `brain_full` (the learned brain on the decisions in contact, with its coverage), `mlp` (the decision MLP refitted on the same samples) and `former_shipped` (the committed `decisions.json`) | estimate 10-15 min in all | build 6 min (2 jobs), brainprobs 3 min, train 4 min |
| 6. learned runs, scorecard | `web/data/sim/sim_learned.json`, `sim_learnedT_vs_rulesCT.json` (4 rounds each), `web/data/sim/scorecard.json`, `docs/SCORECARD.md` | estimate 1-2 min | 95 s and 55 s; the scorecard a few seconds |

Memory: about 1.6 GB of training arrays plus 0.2 GB of validation, about 4 GB peak while loading (estimate), so 32 GB is ample; the model and a batch of 1024 need well under 1 GB of the GPU's 16 GB.

**What to commit afterwards** (one branch and pull request, CLAUDE.md):

- `web/data/brain/model.json` and `tests/fixtures/brain_parity.json` together (the fixture stores the model's hash; `node tests/brain_parity.mjs` fails on a mismatch).
- The learned runs and the scorecard of step 6: `web/data/sim/sim_learned.json`, `web/data/sim/sim_learnedT_vs_rulesCT.json`, `web/data/sim/scorecard.json`, `docs/SCORECARD.md`. Four rounds are only a pipeline check; for a result, run more rounds (`--rounds 100`; estimate 15-40 min per run on the 7800X3D, the learned brain costs about 11-21 ms per team decision here).
- This document: the metrics table and the per-intent F1 of section "Smoke run" from `eval_test.json` / `eval_val.json`, the probes from the same files (re-run them: the smoke answers are not meaningful), and the comparison of step 5 (`results.json` `eval`: `brain_full` against `mlp` and `former_shipped`; log loss, accuracy, macro-F1) in section "Scenario probe" or a new "Full run" section.
- The texts that still call the learned brain a smoke test: `web/js/sandbox.js` (`SMOKE_NOTE`, `BRAIN_LABEL`, the "smoke test" badge), `web/js/pvb.js` (`BRAINS`), `tools/scorecard.mjs` (the "Learned runs (smoke model)" heading; the scorecard tab's banner already follows the run's `smoke_model`), and the tests that expect the smoke flag or its badge: `tests/sim_browser.mjs` (`res.smoke === true`), `tests/sandbox_smoke.mjs` (the smoke-test warning) and `tests/scorecard_smoke.mjs` (the smoke-model banner). Change them in the same pull request and run every test (docs/SETUP.md).
- `web/data/brain/decisions.json` does **not** change in steps 1-6: step 5 refits the decision MLP only in `$CS2_DECISIONS_DIR`, for the comparison. Shipping a decision model trained on knowledge version 2 (docs/SIM.md "Known gaps") is a separate step: the decision commands at the top of docs/SIM.md (from `decisions build` to `decisions export`), `python -m cs2bot.brain.decide_fixtures && node tests/decide_parity.mjs`, and then every simulator output (the regeneration block at the top of docs/SIM.md, docs/RESULTS.md), since the rule brain reads `decisions.json`.

**Extra matches (opt-in).** `python -m cs2bot.brain.dataset --include-extra` also builds the 200 extra matches (split `extra`; they have no visibility annotations, which the brain does not need). To train on them, add `"train_splits": ["train", "extra"]` to a copy of the config. They are about 5x the annotated data: about 4.8 M samples, about 9 GB on disk, about 15-20 min to build here (estimate), and about 8 GB of arrays in RAM (the loader keeps everything in memory), which fits in 32 GB; on 16 GB cap `"max_train_samples"` (for example 3000000; the cap is applied per match while loading). One extra match was built as a check (001cd2419a: 13,004 samples in 2.1 s); none has been used for training.


## Files

| Path | What |
|---|---|
| `cs2bot/brain/constants.py` | every constant (knowledge, labels, features) |
| `cs2bot/brain/rounddata.py` | dense per-round arrays, smokes, shots, bomb timeline, flash remaining |
| `cs2bot/brain/knowledge.py` | seen(), sounds, TeamMemory, vectorised round knowledge and memory |
| `cs2bot/brain/validate_seen.py` | seen() vs visibility.parquet |
| `cs2bot/brain/labels.py`, `viz.py` | labels; intent example sheet |
| `cs2bot/brain/features.py`, `dataset.py`, `samples.py` | features; sample builder; loading / batching |
| `cs2bot/brain/model.py`, `train.py`, `evaluate.py`, `export.py`, `fixtures.py` | model; training; metrics and probes; model.json; parity fixture |
| `cs2bot/brain/configs/{smoke,full}.json` | run configs |
| `web/js/brain/{index,model,knowledge,features}.js` | browser runtime |
| `web/data/brain/model.json` | exported **smoke** model |
| `tests/test_brain.py`, `tests/brain_parity.mjs`, `tests/brain_api.mjs`, `tests/fixtures/brain_parity.json` | tests |

## Limitations

- **The shipped model is a smoke test.** Its outputs are weak, and the scenario probes show it.
- The smoke run is not bit-reproducible: with `max_minutes`, the cosine schedule follows wall-clock time. The 20,000-sample val subset used for its early stopping was also drawn before `samples.load` switched to per-match subsampling. Re-running the commands gives a comparable smoke model, not an identical file.
- The look head did not beat "keep the current yaw" in the smoke run. If it still fails after full training, predict the yaw change relative to the current view instead of the absolute bin (the decode would add the current yaw).
- Heard sounds reveal exact positions. Real hearing is directional and fuzzy.
- Footsteps from jumps and landings, grenade sounds, bomb plant and defuse sounds, and reload sounds are not modelled.
- seen() misses about 10% of the dataset's visible pairs, mostly partly exposed bodies, because it uses centre-line body points.
- The CT side is assumed to know the bomb site and position once the bomb is planted.
- There is no `save` / `hide` intent yet. Late-round saves currently fall under `fall_back`, `rotate` or `hold`.
- Push and fall back use straight-line distance, not path distance, so moving around a corner towards an enemy can count as moving away.
- Win labels are per round. With few training rounds the win head memorises outcomes (val win loss rises in the smoke run). A full run with all 30 train matches, dropout and early stopping is needed to judge it.
- The extras (200 matches, about 5 M samples, about 9 GB of features) do not fit in 16 GB RAM with the in-memory loader. Use `max_train_samples` or a bigger machine; a memory-mapped loader is future work.
