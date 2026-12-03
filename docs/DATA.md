# Dust2 data pipeline

Source: Hugging Face dataset `ArnieRamesh/CounterStrike-Dataset` (not gated, **CC BY-NC 4.0**, so non-commercial use only; keep attribution). Only per-match Parquet files are used; no video, shards, poses, cameras, masks or depth.

Code: `cs2bot/data/{download,load,export_replays,sanity}.py`, tests in `tests/test_data.py`.

```
export CS2BOT_DATA=~/cs2-data     # root for everything outside git (default if unset); see cs2bot/paths.py
python -m cs2bot.data.download --extra 200      # ~7.15 GB; skips files that already exist (not re-validated)
mkdir -p "$CS2BOT_DATA/processed"
python -m cs2bot.data.sanity > "$CS2BOT_DATA/processed/sanity.json"    # all checks below (~12 min)
python -m cs2bot.data.export_replays                                       # web/data/replays (11.5 MB)
python -m pytest tests/test_data.py
```

## Pinned revision

Every number in `docs/` was measured on dataset commit `4a431fb0123d1c8deb11059cca56d5cdc326232f` of `ArnieRamesh/CounterStrike-Dataset` (`cs2bot.data.download.REVISION`). `download` fetches both files and the `labels/` listing at that commit and writes it to `$CS2_HF_DIR/REVISION`; `--revision` overrides it. `tests/test_data.py::test_dataset_revision_matches_pin` compares the commit recorded by `huggingface_hub` for each downloaded file with the pin, so data from a changed upstream fails the test instead of silently shifting the numbers. The 200 extras are the first 200 ids at that commit.

## What was downloaded (`$CS2BOT_DATA/hf`)

| Part | Files | Bytes |
|---|---|---|
| 1k Dust2: `labels/map=de_dust2/match=<id>/states.parquet` | 40 | 930,754,938 |
| 1k Dust2: `actions.parquet` | 40 | 173,613,077 |
| 1k Dust2: `events.parquet` | 40 | 5,268,576 |
| 1k Dust2: `annotations/map=de_dust2/match=<id>/visibility.parquet` | 40 | 361,289,800 |
| extra Dust2 (first 200 non-1k ids): states | 200 | 4,774,460,250 |
| extra: actions | 200 | 880,870,316 |
| extra: events | 200 | 26,164,118 |
| `metadata/{matches,rounds,clips}.parquet`, `releases/1k/{matches,train,val,test}.parquet` | 7 | 795,031 |
| **Total on disk** | 767 (768 with `extra_matches.json`; `.cache/` not counted) | **7,153,314,780 (7.15 GB)** (includes `.cache/` metadata and `extra_matches.json`) |

1k core (40 matches) = 1.471 GB; extras (200 matches, no visibility) = 5.68 GB. The extra ids are the first 200 by sorted match id among `labels/map=de_dust2/` ids not in any release manifest; the list is saved in `$CS2BOT_DATA/hf/extra_matches.json`. The extras are part of the unfinished 10k release, have no official split or clip metadata and may change; they get split `extra`.

### Splits (1k release, Dust2)
| split | matches | rounds (present in states) | rows (tick x player) | ticks |
|---|---|---|---|---|
| train | 30 | 627 | 48,998,949 | 4,876,274 |
| val | 5 | 90 | 6,638,420 | 663,842 |
| test | 5 | 87 | 6,097,145 | 599,637 |
| extra | 200 | 4,005 | 324,756,786 | 32,291,741 |

(`list_matches().n_rounds` / `metadata/matches.parquet` `num_rounds` count 632 train rounds, because they count every `round_end` event, including 5 spurious winner-less ones (quirk 4) and rounds that have no states (quirk 3). The states contain 627 / 90 / 87 / 4005 rounds, and each of them has exactly one valid `round_end`.)

- train: 0312516b8d 21e79c0028 226d3b421f 22cf775ba9 273d7f8c27 2b2b1b87de 424714002a 478453ecdd 489d6bb36c 550503b676 58a6280183 6465e7dedf 6aed3f0c2a 6e05dd75e3 72afb1032f 7d1b9933c5 7def932888 8264eac3e1 89fcaa5b86 8e1b94a77d 97c7693669 b3355e2464 b46f6729c1 b622e9b30d be9377ab56 c17c046172 c493d9afef c4a435b52b cbfbbc5c94 da2c329484
- val: 2762714ec0 41bcd2c602 807c9389f4 907c3cd539 d6fcc4d61b
- test: 16d22dd71d 42c82cacb8 b2303576eb c5cf66818e e528b9254a

## Schemas (dtypes as read by polars)

`states.parquet` (one row per tick x player; 34 columns): `tick:Int64, player_id:UInt16, round_idx:Int32, pitch:Float32, yaw:Float32, pos_x:Float32, pos_y:Float32, pos_z:Float32, last_place_name:String, vel_x:Float32, vel_y:Float32, vel_z:Float32, grounded:Boolean, duck_amount:Float32, active_weapon_id:UInt16, inventory_ids:List(UInt16), is_scoped:Boolean, zoom_level:UInt8, is_reloading:Boolean, ammo_clip:UInt16, ammo_reserve:UInt16, player_alive:Boolean, health:UInt16, armor_value:UInt16, has_helmet:Boolean, has_defuser:Boolean, has_bomb:Boolean, balance:UInt32, flash_duration:Float32, took_fire_damage:Boolean, team_num:UInt8 (2=T,3=CT), t_score:UInt16, ct_score:UInt16, kills:UInt16`

`actions.parquet` (same keys and same row order; 18 columns): `tick, player_id, round_idx` (as above), `delta_pitch:Float32, delta_yaw:Float32, forward, back, left, right, jump, duck, walk, fire, rightclick, reload, inspect, use: Boolean, weapon_select:UInt16` (0 = no switch). The (tick, player_id, round_idx) keys are identical to states in all 240 matches.

`events.parquet` (33 columns): `tick:Int64, round_idx:Int32, event:String, player_id:UInt16 (victim / actor), attacker_id:UInt16, assister_id:UInt16, weapon_id:UInt16, headshot, attacker_in_air, player_in_air, noscope, through_smoke, attacker_blind: Boolean, penetrated:Int32, dmg_health:Int32, dmg_armor:Int32, hitgroup:String, player_x/y/z:Float32, attacker_x/y/z:Float32, event_x/y/z:Float32 (grenade/inferno/smoke location), distance_units:Float64, entity_id:Int32, site:String ('BombsiteA'/'BombsiteB'), has_defuser:Boolean, blind_duration:Float32, winner:String ('T'/'CT', round_end only), reason:String (round_end only)`.
Event types (26). In all 40 annotated matches: weapon_fire, player_hurt, player_death, flashbang_detonate, hegrenade_detonate, smokegrenade_detonate, smokegrenade_expired, inferno_startburn, inferno_expire, bomb_pickup, bomb_dropped, bomb_planted, round_start, round_freeze_end, round_end, round_officially_ended. Partly logged (matches of 40, events): bomb_exploded 39 (137), grenade_thrown 34 (13,055), bomb_defused 32 (98), player_disconnect 32 (139), decoy_started 21 (41), decoy_detonate 21 (39), cs_win_panel_match 20 (20), **bomb_beginplant 6 (82), player_blind 6 (2,275), bomb_begindefuse 5 (26)** (quirk 10). No footstep/sound events. (An earlier version listed 21 types and missed the partly logged ones; that is how the player_blind coverage went unnoticed.) Event `weapon_id` uses the same id space as `active_weapon_id` (e.g. 7 AK-47, 60 M4A1-S, 9 AWP, 4 Glock, 515/507 knives).

`visibility.parquet` (1k only; 32 Hz, tick stride 2): `match_id:String, round_idx:Int32, pov_idx:Int16, frame_idx:Int64, tick:Int64, camera_known:Boolean, players: List(Struct{player_id:Int16, relation:String, bbox:Array(Int32,4) (1280x720 px), line_of_sight, smoke_possible, visible: Boolean})`. Only living players inside the POV's camera view are listed.

## Loader API (`cs2bot.data.load`)

- `list_matches(split=None)` -> DataFrame(match_id, split, n_rounds, has_visibility). Reads only events (0.7 s for 240 matches). `n_rounds` = number of `round_end` events.
- `load_ticks(match_id, columns=None, pandas=False, drop_missing=False)` -> polars DataFrame, states left-joined with actions on (tick, player_id, round_idx), sorted by round_idx, tick, player_id. 0.2-0.3 s and ~100-155 MB RAM for one match (0.9-1.4 M rows x 49 columns, all columns). Pass `columns` to project at read time (needed for the extras, which can reach 1.5 M rows). Whole-dataset (240 matches, 381 M rows) will not fit in RAM at full width: iterate per match.
- `load_events(match_id)`, `load_visibility(match_id)` (None if absent).
- `rounds(match_id)` -> DataFrame, one row per round present in states: `round_idx, first_tick, start_tick, end_tick, last_tick, n_ticks, winner ('T'/'CT'; None only if a round has no valid round_end, which does not occur), reason, plant_site ('A'/'B'/None), plant_tick, bomb_end ('defused'/'exploded'/None), bomb_end_tick, t_score, ct_score, n_missing_rows, n_missing_live, teams` where `teams` is a dict player_id -> 'T'/'CT' for that round.

### Round timing (important)
States for round_idx > 0 start at `round_start`, **not** at freeze end, so they include the freeze time (1280 ticks = 20 s in 3,588 of ~4,900 rounds; other values 1696 (timeouts/extended), 3200, 1152). Only the match's first round starts 1 tick before `round_freeze_end`. So `start_tick` here = tick of the `round_freeze_end` event (the live start the contract means) and `first_tick` = first row in states. States continue past `end_tick` (round_end) until just before `round_officially_ended` (median 447 ticks = 7 s). Round time `t` = (tick - start_tick)/64.

### Team mapping
`player_id` is 0-9, anonymous and fixed within a match. `team_num` is constant within a round per player but players swap sides at halftime: in 39 of 40 core matches there is exactly one full swap (all ten players change side) at round_idx 12 (38 matches; 11 in two matches where an earlier round is missing), and overtime swaps at round_idx 27 and 33 in one match. Never a partial swap. `rounds().teams` uses the most frequent valid `team_num` (2/3) per (round, player) because `team_num` is sometimes null or 0 for a few ticks (see below). It always has 10 entries with a 5/5 split in all 240 matches.

## Sanity results (all 240 matches, `cs2bot/data/sanity.py`)

| Check | Result |
|---|---|
| states vs actions keys identical | 240/240 matches |
| ticks contiguous within every round | yes, 0 rounds with gaps |
| positions inside radar bounds (x -2476..2030, y -1267..3239) | 0 out-of-bounds rows; z in -183.6..267.6 |
| health 0..100, armor 0..100 | yes (min 0, max 100 / 100); 0 alive rows with health 0 |
| 10 rows per tick | **not always**: 13/200 extra, 1/5 test, 2/30 train matches have ticks with an extra phantom player row (see quirk 1); val: all ok |
| team sizes 5/5 per tick | true for every tick except ticks where a player row is missing (team_num null/0): train 463 ticks (2 matches), val 3,264 (1), extra 132,661 (91 matches), test 0. After excluding ticks with null player rows there are 0 violations. |
| `rounds().teams` 5/5 | all rounds in all matches |

### Round winners and reasons (from `round_end`)
| split | T wins | CT wins | no valid round_end | reasons |
|---|---|---|---|---|
| train (627) | 322 | 305 | 0 | t_killed 207, ct_killed 210, bomb_exploded 112, bomb_defused 79, time_ran_out 19 |
| val (90) | 42 | 48 | 0 | t_killed 36, ct_killed 34, bomb_defused 8, bomb_exploded 8, time_ran_out 4 |
| test (87) | 40 | 47 | 0 | t_killed 34, ct_killed 29, bomb_defused 11, bomb_exploded 11, time_ran_out 2 |
| extra (4005) | 1992 | 2013 | 0 | t_killed 1389, ct_killed 1277, bomb_exploded 715, bomb_defused 460, time_ran_out 164 |

`ct_killed` = the T side won by eliminating CTs; `t_killed` = CT win by elimination. Plant sites (first plant per round, train/val/test): A 257, B 179. Bomb outcomes: exploded 137, defused 98.

## Quirks and data issues
1. **Phantom/missing player rows.** Some players have rows with all fields null (pos, health, team_num ...) and `player_alive=False`: a real player's entity missing for part of or a whole round, or a phantom `player_id` 10 (test match 42c82cacb8: id 10 in every tick, so 11 rows/tick). Phantom ids are not team players: `rounds().n_missing_rows` counts null rows of the 10 players in `rounds().teams` only, and `n_missing_live` counts the same from `start_tick` (freeze end) on. Rounds with `n_missing_rows > 0`: train 2, val 1, test 0, extra 428; with `n_missing_live > 0` (a real player is missing while the round is live): train 1 (226d3b421f round 19), val 0, test 0, extra 19. Test match 42c82cacb8 and train 8264eac3e1 have a null-row phantom id 10 in every tick; in train 0312516b8d a phantom id 10 appears from round 3 on with non-null zero fields (team_num 0, position (0,0), never alive), so it is not even null. Neither affects the 10 real players. `load_ticks(drop_missing=True)` removes null rows but not that non-null phantom, so the brain loader (`rounddata.load_match`) selects the rows of the `teams` players explicitly. Freeze-time-only nulls of a real player (97c7693669 round 15, val d6fcc4d61b round 11) do not matter for live data. The replay export skips rounds with `n_missing_rows > 0`.
2. `team_num` is null (e.g. a single tick where all ten are null, 121 ticks in train match 226d3b421f) or 0 (extras, 22,147 ticks) for some ticks. Do not trust the first row of a round for the mapping; use `rounds().teams`.
3. `round_idx` is not always 0-based or contiguous: 43 of 240 matches start at 1 (or 2/3/6), 65 matches have gaps. `round_idx` equals t_score+ct_score at round start for all but 1 train and 2 extra matches. `round_end` event count differs from rounds present in states in 43 matches (train 632 vs 627 rounds).
4. **Spurious winner-less `round_end`.** In 48 rounds (train 5: 226d3b421f r22, 58a6280183 r18, 6e05dd75e3 r0, b3355e2464 r12, da2c329484 r0; extra 43) the first `round_end` event has winner and reason null and a tick at or before `round_start`; the real one follows later (e.g. 226d3b421f r22: spurious at 187387, freeze end 193480, real `round_end` at 200932, T, ct_killed). Every round has exactly one valid `round_end`. `rounds()` takes the first `round_end` with tick > `start_tick` and a winner, so `end_tick > start_tick` and winner/reason are always set.
5. `dead_with_hp_gt0`: dead players still reporting health > 0 for some ticks (train: 118,501 rows in 2 matches, one with 30 rows; extra: 1.15 M rows in 9 matches). Use `player_alive`.
6. `round_end` reason can disagree with the bomb: a T win by `ct_killed` can occur after the bomb exploded (val 2762714ec0 round 2: bomb_end exploded, reason ct_killed).
7. Live time (round_freeze_end to round_end) has no tactical pauses: over the 803 valid rounds of the 40 annotated matches no round without a plant lasts longer than 115.0 s (the round clock), and the 113 rounds longer than that all had a plant (40 s bomb timer; the bomb explodes 41.0 s after `bomb_planted`). Percentiles 0/5/50/95/100 = 12.7 / 34.7 / 85.2 / 131.3 / 153.8 s (`web/data/sim/pro_reference.json` `max_duration_without_plant`). (An earlier version of this note said long rounds came from pauses; they come from late plants.)
8. Places (`last_place_name`) are the in-game callouts, 24 non-empty names on Dust2 (TSpawn, CTSpawn, BombsiteA/B, LongA, LongDoors, UpperTunnel, LowerTunnel, MidDoors, Middle, TopofMid, ExtendedA, UnderA, ARamp, Catwalk, ShortStairs, Pit, Hole, BDoors, OutsideLong, OutsideTunnel, TunnelStairs, Side, TRamp) plus empty string.
9. Coordinates are CS2 world units; ids in `weapon_id`/`active_weapon_id` are CS2 item-definition indices (0 appears when no weapon is held, e.g. dead).
10. **Partly logged events.** `player_blind` and `bomb_beginplant` exist in only 6 of the 40 release matches (`bomb_begindefuse` in 5 of them) (0312516b8d, 21e79c0028, 41bcd2c602, 6e05dd75e3, 7def932888, 8e1b94a77d; 994 of 5,326 flashes). Any rate built on them must use those matches for both numerator and denominator (`build_utility.py` does; see `utility.json` `flash.blind_matches`). `build_combat.py` times the plant and the defuse by begin -> completion where these matches log the begin events and by the button hold elsewhere (`combat.json` `bomb`).
11. **The hurts of the silenced and variant guns carry their base gun's id.** `weapon_fire` and `player_death` carry the gun's own id, as `active_weapon_id` does, but `player_hurt` does not for four guns. Over the 40 annotated matches, the hurts by a player with that gun in hand (`active_weapon_id` on the hurt tick): M4A1-S (60) 3,152 hurts with the M4A4's id 16, none with 60; USP-S (61) 914 with the P2000's 32, none with 61; MP5-SD (23) 19 with the MP7's 33; R8 (64) 3 with the Deagle's 1. No hurt carries 60, 61, 23 or 64, while their fire events do (17,660 / 4,415 / 51 / 17 with the gun in hand) and so do their kills (867 / 280 / 5 / 0). The other guns' hurts carry their own id (M4A4 1,362, P2000 31, MP7 76, Deagle 306 with the gun in hand). A hurt is joined to a shot on `measure.hurt_weapon_id(shot weapon) == hurt weapon` (`measure.HURT_WEAPON_ID`, used by `build_aim.py` and `build_combat.py`); until the aim cache v3 and the combat cache v5 they required equal ids and counted every hit of these guns as a miss (docs/SIM.md "Pass history"). The replay exports keep the hurt's id as the data give it (only its category is read, which is the same).

## Replay export (`web/data/replays/`)
`python -m cs2bot.data.export_replays` writes `index.json` and 24 round files exactly as in docs/CONTRACTS.md (no contract change), 11,484,641 bytes in total, minified JSON. 16 Hz: frame i = source tick `start_tick + 4*i` (start_tick = `round_freeze_end` tick); the replay runs from freeze end to `round_end + 3 s`. `flags.firing` is OR-ed over the 4 source ticks of a frame and `walking` likewise; the other fields are sampled at the first tick. All numbers are integers; all 24 files were re-loaded and every track has length `n`. `fire` events were kept (3,746; they would be dropped automatically if the total exceeded 15 MB). Event counts: fire 3746, hurt 646, kill 173, flash 130, smoke 114, smoke_end 107, molotov 74, molotov_end 73, bomb_pickup 27, he 53, bomb_drop 26, plant 15, explode 5, defuse 5. Event positions: kill/hurt use the victim position, fire/plant/defuse/bomb_* use the actor position, grenade events use the grenade location (`event_x/y/z`).

Selection (seeded, from val+test only, rounds without missing rows): longest and shortest round, T wins by explosion on A and on B, CT wins by defuse on A and on B, elimination wins for both sides with and without a plant, one `time_ran_out`, eco (both sides <40% with armor at round start) and full-buy rounds; at most 4 rounds per match. Coverage (24 rounds: 14 val, 10 test): T wins 14 / CT wins 10; reasons ct_killed 10, bomb_defused 5, t_killed 4, bomb_exploded 4, time_ran_out 1; plant sites A and B; shortest 15.3 s, longest 153.8 s (live time). `eco` and `full` buy rounds are identified from armor at round start; the index does not record it (contract has no field).
