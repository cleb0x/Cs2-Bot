export const meta = {
  name: 'cs2bot-plan-layer',
  description: 'Wave 3: the T plan layer and the CT plan layer + utility throws as measured mechanisms (opus x2, parallel)',
  phases: [{ title: 'Build', detail: 'opus: sim/t-plans; opus: sim/ct-plans' }],
}

const SP = '/tmp/claude-0/-home-user/8ad92c52-0ef9-5075-938a-10d9ebfe7ec4/scratchpad'

const COMMON = `You are an engineer on "cs2bot": a bot that plays Counter-Strike 2 like professional players, learned from pro match data. Scope: one map (de_dust2), a top-down browser simulator. The owner wants it "as good and as realistic as possible" and is reachable only through the final result: do not ask anything; decide and document.

THE OWNER'S STANDING RULE (verbatim): "skip the most probability tables that isnt needed and can be done with mesure ments instead of probability" and "do everything that way". CLAUDE.md (in your context) spells it out: model the mechanism, measure its parameters from pro data, let outcomes emerge; a choice may be a distribution only if it is fitted to what pros chose in the same situation (a measured conditional distribution of real choices, sampled and committed); no hand-set weights, thresholds or outcome probabilities.

ALREADY MEASURED: on main: perception, flash reactions, grenade flight (behaviour); aim and ballistics; movement gait, path shaping, peeks copied from a pro peek library, hold shuffle, stops, post-kill moves (web/js/sim/gait.js, web/data/stats/movement.json; PR #21). BEING MERGED BY THE LEAD WHILE YOU WORK (finished branches; read their code read-only in their worktrees so you build on them instead of duplicating them): sim/team-decisions in /home/user/wt/decisions (per-player knowledge with a measured callout delay in web/js/brain/knowledge.js, the in-contact intent choice fitted to pros in web/js/sim/decide.js + web/data/brain/decisions.json via a hook in rulebrain.js, measured CT save/retake and T save choices in web/data/stats/retake.json), then sim/economy in /home/user/wt/economy (economy.js, match.js, measured buys/drops/pickups/save hazard, full matches). Use their mechanisms (do not re-fit the intent choice or the save/retake choice). An aim follow-up (sim/aim-trigger: aim.js, ballistics.js, the engagement path of body.js, combat.js) is being built in parallel; stay out of those files.

WHAT IS STILL HAND-SET is the PLAN LAYER of web/js/sim/rulebrain.js (and utility.js), listed by the earlier engineers in docs/SIM.md (hand-set lists, Known gaps). Your branch replaces your half of it with measured mechanisms.

DATA: pro data via cs2bot.data.load (64 Hz Parquet states/actions/events; paths from cs2bot/paths.py, CS2BOT_DATA; never hard-code /home/user paths in repo code); ONLY the 40 annotated matches from cs2bot.data.load.list_matches(); fit on the 30 train matches, report on val/test. venv /home/user/cs2-venv; AWPY_DATA_DIR=/home/user/cs2-data/awpy-data. Reuse the existing measurement code (cs2bot/stats/*, cs2bot/brain/labels + knowledge, the place/callout map in web/data and cs2bot) rather than re-deriving definitions; reuse caches under /home/user/cs2-data/processed where they exist.

BRANCHING: your worktree is created from main as it is now (movement merged). The lead merges team-decisions, then economy, then the aim follow-up into main while you work; expect conflicts in rulebrain.js with team-decisions (its intent hook and save/retake plan facts) and economy (save hazard hook): keep both sides' intent. BEFORE YOUR FINAL MEASUREMENTS AND REGENERATION: if main has advanced (git log --oneline HEAD..main), merge main into your branch, resolve conflicts keeping both sides' intent, run all tests, and take your final 'after' numbers on the merged code with 'before' = main at that point. Merge again if main advances while you finish. The other plan-layer engineer edits other blocks of rulebrain.js in parallel: keep your rulebrain.js edits to the blocks named below, move your logic into NEW files, and keep hook points small.

VALIDATE (300 rounds, tools/simulate.mjs as in docs/SIM.md, before/after, several seeds; plus the full-match run if economy is on main): your mechanism's own targets against held-out pros, and round-level outcomes (T win, plant rate and site split, round-end reasons, time-outs, first-contact times and places, kills per round, deaths before/after the plant, trades), the scorecard, heatmaps (position heatmaps by phase compared with pros: docs/STATS.md heatmaps), and determinism / no-wallhack / all tests (node tests/*.mjs incl. Playwright ones with NODE_PATH=/opt/node22/lib/node_modules, pytest tests/). Rule-brain cost < ~0.5 ms/tick.

DELIVER: new measurement script(s) under cs2bot/stats/ with new JSON under web/data/stats/ (do not change existing stats outputs except to add fields), sim code, tests, docs/SIM.md sections (every parameter with its script, fit quality on val/test, validation table, proxies, gaps; update the hand-set list: remove what you replaced, keep what remains with a sketch), CONTRACTS if formats change, regenerated outputs (web/data/sim/*.json via the docs/SIM.md commands, node tools/scorecard.mjs, node tools/export_sim_replays.mjs, /home/user/cs2-venv/bin/python tools/export_blindtest.py), one figure docs/img/<yours>.png that you LOOK at (Read the PNG). Sandbox thoughts panel must keep working.

MACHINE: 4 CPUs, no GPU, shared with two other engineers: prefix heavy commands with nice, use at most 2 workers, keep single commands under ~10 min. Git: commit in YOUR worktree in small logical commits; do NOT push or open PRs; never touch other worktrees or /home/user/cs2-bot. Every commit message ends with exactly:
Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01QEYZWSRaQXFSaUxzBLV3kt
Do not edit README.md or .gitignore. Only claim what you verified with numbers. Scratch files under ${SP}/<your branch name>/. Final answer = structured data for the lead; in open_issues list every hand-set number you saw that is still there, with a sketch of the measured replacement.`

const REPORT = {
  type: 'object',
  properties: {
    branch: { type: 'string' }, summary: { type: 'string' },
    files: { type: 'array', items: { type: 'string' } },
    replaced: { type: 'array', items: { type: 'object', properties: { was: { type: 'string' }, now: { type: 'string' }, source: { type: 'string' } }, required: ['was', 'now', 'source'] } },
    measured: { type: 'array', items: { type: 'object', properties: { quantity: { type: 'string' }, value: { type: 'string' }, source: { type: 'string' } }, required: ['quantity', 'value', 'source'] } },
    before_after: { type: 'array', items: { type: 'object', properties: { metric: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' }, pro: { type: 'string' } }, required: ['metric', 'before', 'after', 'pro'] } },
    tests: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, result: { type: 'string' } }, required: ['name', 'result'] } },
    commands_to_regenerate: { type: 'array', items: { type: 'string' } },
    screenshots: { type: 'array', items: { type: 'string' } },
    open_issues: { type: 'array', items: { type: 'string' } },
  },
  required: ['branch', 'summary', 'files', 'replaced', 'measured', 'before_after', 'tests', 'commands_to_regenerate', 'screenshots', 'open_issues'],
}

const T_PLANS = `${COMMON}

YOUR WORKTREE: create it: git -C /home/user/cs2-bot worktree add -b sim/t-plans /home/user/wt/t-plans main . YOUR BLOCKS: the T side of the plan layer in rulebrain.js (T_PLANS and roles, plan choice, the default/hold spots with EXPOSURE_K, hold-stop release, lurk, rush, execute timing, the 80 s execute cap and the forced execute in the last 28 s, the peek KIND rule and the peek hold U(0.8, 1.6) s and post-peek dwell 0.8 + rng() * 0.8), new web/js/sim/tplan.js (or similar).

REPLACE WITH MEASURED MECHANISMS:
1. T ROUND PLANS FROM PRO ROUNDS: describe each pro T round (full-buy and others separately) by its sequence of places per player (the callout map) and timings: default spread, where each player goes and waits, when the team commits to a site, which site, splits (several approaches), fakes, rushes, lurks. Cluster or otherwise group the rounds into plans with their measured frequencies conditioned on what Ts know at round start (economy class, score, side of the half if relevant), and per player role-like trajectories (who goes where, how long he waits at each place: dwell-time distributions, conditioned on what he knows, e.g. contact). The bot samples a real plan structure and per-player place sequences with measured timings, and commits; mid-round it re-plans with the measured hazard of switching (e.g. pros' rate of changing target site after contact on the first site, by time left and numbers). Replace the hand-set plan weights, roles, timers and caps. Watch the measured STATS-2 note: pro rounds without a plant do not exceed 115 s live time; there are no tactical pauses in live time.
2. EXECUTE TIMING: when Ts commit (time of first entry onto the site, plant time distribution by plan type) measured, and the late-round behaviour (the forced execute) from the pros' plant-time and contact distributions rather than a cap.
3. HOLD SPOTS: where Ts hold while defaulting, from pro positions per phase (the heatmaps), replacing EXPOSURE_K.
4. PEEK KIND AND DWELL: the rule brain's peek intent picks a library peek (gait.js does that); remove the hand-set kind rule (jiggle at HP <= 40 / against AWP, wide when trading or HP > 60) and the U(0.8,1.6) / 0.8 + rng()*0.8 holds: use the measured time from a pro's exposure to his next move or loss of sight per peek type (add it to the movement peek library if needed).
TARGETS: T heatmaps by phase vs pro, site split (A/B), plant time distribution, first-contact times and places, T win and plant rate, time-outs (pro 5.5%).`

const CT_PLANS = `${COMMON}

YOUR WORKTREE: create it: git -C /home/user/cs2-bot worktree add -b sim/ct-plans /home/user/wt/ct-plans main . YOUR BLOCKS: the CT side of the plan layer in rulebrain.js (CT_SETUPS and their weights, info plays and their per-zone chances, go/hold timers, the 35% reposition at 35-60 s, main spot after 12-30 s, CT rotations: the rotation score table seen 1 / heard 0.7 / teammate killed 0.8 / grenade 0.6, the 1.6 / 2.6 / ROT_ALL 3.5 thresholds, 1-2 rotators, the 0.5-2.5 s delays; the save destinations and the CT regroup rule; the display heuristics win_prob and survive), utility.js reactive throws (REACT_P 0.08, REACT_SCALE, the 4 s team cooldown) and lineup throw probabilities (min(0.95, rate x early share) per lineup), and any grenades.js proxies that are really choices. New files web/js/sim/ctplan.js, web/js/sim/throws.js (or similar). Do not change the measured CT save/retake choice (retake.json, from sim/team-decisions) or the economy's save hazard (sim/economy); use them once merged.

REPLACE WITH MEASURED MECHANISMS:
1. CT SETUPS from pro rounds: the per-round assignment of the five CTs to positions (places/zones at e.g. 15-20 s), as measured set-ups with frequencies conditioned on what CTs know (economy class, AWP present, score, previous round's outcome if measurable), and each player's early movement (info plays: going forward to Long Doors, Middle, Catwalk, Upper Tunnels, with measured first-reach times, dwell times and the hazard of falling back, conditioned on contact/utility seen). Replace CT_SETUPS weights, info-play chances and timers, the 35% reposition and the main-spot timer with these measured distributions and hazards.
2. ROTATIONS: from pro CT positions, label 'starts moving toward the other site' and fit a rotation hazard per CT on what the team has been TOLD (the callout layer: enemies seen/heard per approach with ages, teammate deaths and where, enemy utility perceived per site, bomb seen/planted, numbers, time, his distance to each site and his role/position); fit on train, evaluate on val/test (log-loss vs the current score rule and a constant prior). The bot rotates when the hazard fires; who rotates emerges from each CT's own hazard. Replace the score table, thresholds, rotator counts and delays.
3. POST-PLANT/RETAKE POSITIONING and the regroup rule: where CTs gather before a retake and where savers go (the save destinations), from pro positions after plants and after alive-count changes, replacing the hand-set destinations and the '>= 2 more CTs, <= 3 Ts' regroup rule.
4. UTILITY THROW CHOICES: the reactive throw (molotov/HE/flash at a located enemy) as a measured hazard as a function of what the thrower knows (time since the enemy was located and by whom, distance, the grenade he holds, side, numbers, round phase), fitted on train and checked on val/test; lineup (pre-planned) throws as measured per-round/per-phase rates conditioned on side, economy and plan, sampled once per round with their measured timing. Replace REACT_P, REACT_SCALE, the 4 s cooldown and the min(0.95, ...) lineup draw. Validate grenades per round by kind and side, timing, enemies hit per HE/molotov, flash blinds per flash (utility.json targets) - the known regression CT HE damage 39.1 vs pro 21.6 should move toward pro.
5. DISPLAY: replace win_prob (sigmoid(0.85 dAlive + dHP/250 +- 0.9)) with a logistic on pro round outcomes (alive counts, HP, bomb state, time, kits) fitted on train, and survive with the measured death hazard or a measured duel model; these are shown in the Sandbox thoughts panel.
TARGETS: CT heatmaps by phase vs pro, info-play reach rates and times, rotation timing after first contact, retake/regroup positions, grenade counts/timing/effect, round outcomes.`

phase('Build')
const [t, ct] = await parallel([
  () => agent(T_PLANS, { label: 'build:t-plans', phase: 'Build', model: 'opus', schema: REPORT }),
  () => agent(CT_PLANS, { label: 'build:ct-plans', phase: 'Build', model: 'opus', schema: REPORT }),
])
return { t, ct }
