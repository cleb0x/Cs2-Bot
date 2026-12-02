export const meta = {
  name: 'cs2bot-merge-wave2',
  description: 'Review, verify, then merge sim/movement, sim/team-decisions, sim/economy in order (each its own PR), measuring the combined bot after every merge',
  phases: [
    { title: 'Review', detail: 'two independent lenses per branch (correctness/invariants, measurement rule/claims)' },
    { title: 'Verify', detail: 'one skeptic per branch tries to refute every finding' },
    { title: 'Merge', detail: 'opus, sequential: merge main, fix confirmed findings, reconcile, test, measure combined, regenerate, PR' },
  ],
}

const SP = '/tmp/claude-0/-home-user/8ad92c52-0ef9-5075-938a-10d9ebfe7ec4/scratchpad'
const TASKS = '/tmp/claude-0/-home-user/8ad92c52-0ef9-5075-938a-10d9ebfe7ec4/tasks'
const BRANCHES = [
  { key: 'movement', branch: 'sim/movement', wt: '/home/user/wt/movement',
    report: `${TASKS}/wco5vund9.output (JSON; the builder's report is at .result.movement)`,
    title: 'Movement as a measured mechanism: how pros drive the physics (walk/run, hold shuffle, ducking, stops, corners, peeks, post-kill moves)',
    focus: 'web/js/sim/gait.js, movestats.js, the hooks in body.js / rulebrain.js / index.js / nav-related code, cs2bot/stats/build_movement.py, movement.json, tools/movement_*.mjs, tests/sim_movement.mjs, docs/SIM.md Movement section' },
  { key: 'decisions', branch: 'sim/team-decisions', wt: '/home/user/wt/decisions',
    report: `${TASKS}/wco5vund9.output (JSON; the builder's report is at .result.decisions)`,
    title: 'Team decisions and callouts measured: per-player knowledge with a measured callout delay, intent choice fitted to pros, measured saves and retakes',
    focus: 'web/js/sim/decide.js, web/js/brain/knowledge.js + cs2bot/brain/knowledge.py (parity), cs2bot/brain/decisions.py, cs2bot/stats/build_comms.py, build_retake.py, decisions.json, comms.json, retake.json, the rulebrain.js hook, recorded.js change, tests/decide_parity.mjs, tests/test_decisions.py, docs/SIM.md + docs/BRAIN.md sections' },
  { key: 'economy', branch: 'sim/economy', wt: '/home/user/wt/economy',
    report: `${TASKS}/wdbc3wy56.output (JSON; the builder's report is at .result)`,
    title: 'Economy and full matches: CS2 money rules from the game files, measured buys, drops, saves and pickups, Sandbox match mode',
    focus: 'web/js/sim/economy.js, match.js, the hooks in world.js / index.js / rulebrain.js, web/js/sandbox/match.js + sandbox.js, cs2bot/stats/build_economy.py, econ_extract.py, econ_pickups.py, economy.json, tools/simulate_match.mjs, tools/export_sim_replays.mjs, tools/sim_pro_reference.py, tests/sim_economy.mjs, docs/SIM.md Economy section, SANDBOX.md, CONTRACTS.md' },
]

const FINDINGS = {
  type: 'object',
  properties: {
    findings: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string' },
      severity: { type: 'string', enum: ['bug', 'rule', 'claim', 'nit'] },
      file: { type: 'string' }, line: { type: 'integer' },
      title: { type: 'string' }, detail: { type: 'string' }, evidence: { type: 'string' }, suggested_fix: { type: 'string' },
    }, required: ['id', 'severity', 'file', 'title', 'detail', 'evidence', 'suggested_fix'] } },
    notes: { type: 'string' },
  },
  required: ['findings', 'notes'],
}
const VERDICTS = {
  type: 'object',
  properties: {
    verdicts: { type: 'array', items: { type: 'object', properties: {
      id: { type: 'string' }, verdict: { type: 'string', enum: ['confirmed', 'refuted', 'uncertain'] },
      severity: { type: 'string', enum: ['bug', 'rule', 'claim', 'nit'] },
      file: { type: 'string' }, title: { type: 'string' }, reasoning: { type: 'string' }, fix: { type: 'string' },
    }, required: ['id', 'verdict', 'severity', 'file', 'title', 'reasoning', 'fix'] } },
  },
  required: ['verdicts'],
}
const MERGED = {
  type: 'object',
  properties: {
    branch: { type: 'string' }, merged: { type: 'boolean' }, pr_number: { type: 'integer' }, merge_commit: { type: 'string' },
    summary: { type: 'string' },
    findings_handled: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, action: { type: 'string' } }, required: ['id', 'action'] } },
    reconciliation: { type: 'string' },
    combined: { type: 'array', items: { type: 'object', properties: { metric: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' }, pro: { type: 'string' } }, required: ['metric', 'before', 'after', 'pro'] } },
    tests: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, result: { type: 'string' } }, required: ['name', 'result'] } },
    regenerated: { type: 'array', items: { type: 'string' } },
    images_checked: { type: 'array', items: { type: 'string' } },
    left_for_integration: { type: 'array', items: { type: 'string' } },
  },
  required: ['branch', 'merged', 'summary', 'findings_handled', 'reconciliation', 'combined', 'tests', 'regenerated', 'images_checked', 'left_for_integration'],
}

const MACHINE = `The machine has 4 CPUs shared with another engineer (the aim follow-up on /home/user/wt/aim-trigger, which is running simulations): prefix heavy commands with nice, use at most 2 workers, keep single commands under ~10 min. Never touch /home/user/wt/aim-trigger.`

const LENSES = {
  correctness: `LENS: CORRECTNESS AND INVARIANTS. Look for real defects in the code this branch adds or changes: logic errors, wrong units (game units u, seconds vs ticks at 64 Hz, degrees vs radians), off-by-one and boundary errors, state that leaks between rounds/worlds/matches, NaN/undefined paths, data-dependent crashes; determinism (the sim core in web/js/sim/ must use only the seeded RNG: no Math.random, Date.now, performance.now driving behaviour, no iteration order that depends on object insertion of non-deterministic keys); NO WALLHACK (every bot decision input must come from the knowledge model / team memory / the player's own perception, never true enemy state: check every new read of world players/positions/hp/money in the new modules, including economy inputs such as the enemy money estimate, and decision features); Python/JS parity where both exist; train/val/test hygiene (fit on the 30 train matches only, report on val/test); the sim core must not use DOM or Node-only APIs; performance hot spots in per-tick code.`,
  rules: `LENS: THE MEASUREMENT RULE AND CLAIMS. (a) Find hand-set outcome probabilities, weights, thresholds or magic numbers that THIS BRANCH ADDS (not pre-existing ones; compare with main) and that have no documented source (game files, a measured value with its script, or a proxy listed in docs/SIM.md). (b) Check that claims in the branch's docs and in the builder's report match the code and the committed data: pick at least 8 concrete numbers from the docs (parameters, validation table cells) and confirm them in the committed JSON (web/data/stats/*.json, web/data/sim/*.json) or code; flag mismatches. (c) LOOK at the branch's figures (docs/img/*.png it adds or changes; use the Read tool on the PNG) and check they show what the docs say, are legible, and have no broken axes or empty panels. (d) Check docs follow the project's style: measured numbers and honest gaps, nothing overclaimed.`,
}

function reviewPrompt(b, lensKey) {
  return `You review one branch of "cs2bot" (a CS2 pro-like bot on de_dust2 with a top-down browser simulator, learned from pro match data) before it is merged. Project rules: CLAUDE.md (already in your context) and docs/DESIGN.md Principles.

BRANCH: ${b.branch}, worktree ${b.wt}. It already contains main; its own work is \`git -C ${b.wt} diff main...${b.branch}\` (use --stat first, then read files). The builder's report: ${b.report}. Main focus files: ${b.focus}.

${LENSES[lensKey]}

READ-ONLY: do not edit, commit, or create files in any worktree (scratch files only under ${SP}/review/). Small checks are fine (node one-liners, python on the committed JSON, a test file run); no long simulations. ${MACHINE}

Report only real, specific findings with file and line and concrete evidence (a code excerpt, a computed number, a failing input). Severity: bug (wrong behaviour), rule (breaks a project rule: wallhack, determinism, unsourced hand-set probability added by this branch), claim (docs/report say something the code/data do not support), nit (minor). Do not report pre-existing issues on main unless the branch makes them worse. An empty list is a fine answer if the branch is clean. Prefix ids with '${b.key}-${lensKey}-'.`
}

function verifyPrompt(b, findings) {
  return `You are the skeptic for findings about branch ${b.branch} of "cs2bot" (worktree ${b.wt}; its own work is \`git -C ${b.wt} diff main...${b.branch}\`). Two reviewers produced the findings below. For EACH finding, try hard to REFUTE it: read the actual code and data, reproduce with a small check where possible (node one-liner or python on committed JSON). Verdict: confirmed (you reproduced or verified it), refuted (it is wrong, already handled, pre-existing on main and not made worse, or not actually a problem), uncertain (cannot decide; say what would decide it). Merge duplicates (keep one id, mention the other). If uncertain, lean to refuted for 'nit'/'claim' and to uncertain for 'bug'/'rule'. For each confirmed one give the precise fix. READ-ONLY: do not edit anything in any worktree. ${MACHINE}

FINDINGS:
${JSON.stringify(findings, null, 1)}`
}

function mergePrompt(b, verdicts, prevMerged) {
  const confirmed = verdicts.filter(v => v.verdict !== 'refuted')
  const recon = {
    movement: `RECONCILE: nothing extra beyond the checks below.`,
    decisions: `RECONCILE (measured, documented): the builder shipped the decision model WITHOUT the player's own motion inputs (speed, velocity toward the enemy, ducking, walking), because with them the bots' then too-calm movement fed back into the choice (87% hold, 24.7% time-outs); the all-inputs model fits held-out pros better (test log-loss 0.671 vs 0.769). Movement is now merged: the bots' movement follows measured pro gait. Re-evaluate both models ON THE MERGED CODE (300 rounds each, same seeds) and ship the one whose emergent outcomes and in-contact intent mix are closer to pros (state the comparison table in docs/SIM.md and the PR); if the all-inputs model wins, ship it (its run dir is documented in the builder's report: CS2_DECISIONS_RUN=run_allinputs, then export) and keep parity tests passing. Also check that the gait reads intents correctly after decide.js commits an intent (peeks from the library, hold shuffle while holding).`,
    economy: `RECONCILE (measured, documented): BOTH sim/team-decisions (merged before you, now in main) and this branch replaced the hand-set save rules: team-decisions added measured plan-layer saves (cs2bot/stats/build_retake.py -> web/data/stats/retake.json: CT save-or-retake sampled at the plant, on alive-count changes and when time drops below the defuse need; T save before the plant), this branch added a measured in-round save hazard and pickups in economy.json, with the old hand-set rules kept as a fallback. After merging main there must be ONE coherent save mechanism per decision, not two stacked models deciding the same thing: work out where each applies (team-level retake/save choice vs individual saving behaviour and weapon keeping), remove double-counting, pick by held-out log-loss on the same decision points where they overlap, delete the hand-set fallback if economy.json always ships, and document it in docs/SIM.md. Also: the match mode must run with the merged decision model and gait (whole match test time, determinism); the blind test clips are sampled from simulated matches; regenerate web/data/sim/sim_match.json (40 matches, 2 workers) and docs/img/sim_economy.png (look at it).`,
  }[b.key]
  return `You are the merge engineer for one branch of "cs2bot" (a CS2 pro-like bot on de_dust2, top-down browser simulator, learned from pro match data). The lead delegated this merge to you, including opening and merging the pull request. Project rules: CLAUDE.md (in your context; note the measurement rule, the 40 annotated matches, determinism, no wallhack, regenerate generated files after a sim change, one PR per piece of work) and docs/DESIGN.md.

BRANCH: ${b.branch}, worktree ${b.wt} (all builder work committed). Builder's report: ${b.report} (read summary, before_after, tests, commands_to_regenerate, open_issues). ${prevMerged ? `Merged into main just before you (by the previous merge engineer): ${prevMerged}.` : 'You are the first of three merges (movement, then team-decisions, then economy).'}

STEPS:
1. In ${b.wt}: if main has commits your branch lacks (git log --oneline HEAD..main), run git merge main. Resolve conflicts keeping BOTH sides' intent (read both sides; for generated files under web/data/sim, web/data/sim_replays, web/data/blindtest take either side and regenerate in step 6). Commit the merge.
2. Fix the review findings below that were confirmed or are uncertain-but-real after your own check (bugs and rule breaks first). For a confirmed finding that needs substantial new measurement work (> ~30 min), do not hack it: add it to the hand-set / known-gaps list in docs/SIM.md with a sketch of the measured replacement, and say so in the PR. Small logical commits.
3. ${recon}
4. Run ALL tests and make them pass: node tests/sim_engine.mjs, sim_aim.mjs, pvb_engine.mjs, brain_api.mjs, brain_parity.mjs, los_basic.mjs, plus the branch's own (sim_movement.mjs / decide_parity.mjs / sim_economy.mjs, whichever exist after the merge); Playwright ones with NODE_PATH=/opt/node22/lib/node_modules: sim_browser.mjs, sandbox_smoke.mjs, viewer_smoke.mjs, scorecard_smoke.mjs, pvb_smoke.mjs; and /home/user/cs2-venv/bin/python -m pytest tests/ -q. Timing-threshold tests can flake under load: re-run once; do not loosen thresholds unless you show load caused it.
5. MEASURE THE COMBINED BOT honestly: 300 rounds (node tools/simulate.mjs --rounds 300 --seed 1 --no-labels ... as in docs/SIM.md) on 'before' = main as it is now (export it with git -C /home/user/cs2-bot worktree add --detach ${SP}/merge_before_${b.key} main, run there, then git worktree remove it) vs 'after' = your merged branch: T win, plant rate, round-end reasons, kills per round, deaths before/after plant, trades, time-outs, reaction p50, shots per kill, still/walk/run shares, plus this branch's headline metrics. Note any big regression and its cause; fix only with measured mechanisms (no new hand-set numbers).
6. REGENERATE on the merged code (CLAUDE.md + docs/SIM.md commands): web/data/sim/sim_rules.json (100 rounds), sim_learned.json and sim_learnedT_vs_rulesCT.json (4 rounds each), node tools/scorecard.mjs, node tools/export_sim_replays.mjs, /home/user/cs2-venv/bin/python tools/export_blindtest.py (economy branch: its documented seed), plus branch-specific outputs that depend on the merged sim${b.key === 'economy' ? ' (sim_match.json, sim_economy.png, sandbox match screenshots)' : ''}. Do NOT rebuild the heavy pro-data measurements unless a fix requires it. Stills docs/img/sim_round*.png and web/data/pvb/summary.json are left to the integration pass (list them).
7. Docs: update numbers in this branch's docs sections that changed after the merge (a short 'after merging with ...' paragraph is fine), keep honest gaps. LOOK at every image this branch adds (Read the PNG).
8. Commit (every commit message ends with exactly the two lines:
Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01QEYZWSRaQXFSaUxzBLV3kt
). Do not edit README.md or .gitignore. Make sure git status is clean.
9. Write the PR description to ${SP}/prs/${b.key}.md in the style of ${SP}/prs/20.md (sections: '## What this changes' with the owner's ask and rule, subsections per mechanism with what is measured and from which script; a validation table bot vs pro, before vs after on the MERGED code; review findings fixed; tests; honest gaps and the remaining hand-set numbers; an image link like ![x](docs/img/....png)). Do not include the footer lines (the script adds them). Then open and merge the PR: bash ${SP}/tools/pr.sh ${b.branch} "${b.title}" ${SP}/prs/${b.key}.md . It pushes the branch, opens the PR against main, merges it and fast-forwards /home/user/cs2-bot main. Confirm it printed 'true' and a merge message, and report the PR number and merge commit. If tests cannot be made to pass, do NOT open the PR: return merged=false with the blocker.

${MACHINE}

REVIEW FINDINGS (after an adversarial verify; refuted ones removed):
${JSON.stringify(confirmed, null, 1)}

Final answer = structured data for the lead.`
}

function reviewAndVerify(b) {
  return parallel(['correctness', 'rules'].map(lens => () =>
    agent(reviewPrompt(b, lens), { label: `review:${b.key}:${lens}`, phase: 'Review', model: 'sonnet', schema: FINDINGS })))
    .then(rs => {
      const all = rs.filter(Boolean).flatMap(r => r.findings)
      log(`${b.key}: ${all.length} findings from review`)
      if (!all.length) return []
      return agent(verifyPrompt(b, all), { label: `verify:${b.key}`, phase: 'Verify', model: 'opus', effort: 'high', schema: VERDICTS })
        .then(v => (v ? v.verdicts : all.map(f => ({ id: f.id, verdict: 'uncertain', severity: f.severity, file: f.file, title: f.title, reasoning: 'verifier failed; check yourself: ' + f.detail, fix: f.suggested_fix }))))
    })
}

const reviews = Object.fromEntries(BRANCHES.map(b => [b.key, reviewAndVerify(b)]))

const results = {}
let prev = null
for (const b of BRANCHES) {
  const verdicts = await reviews[b.key]
  const kept = verdicts.filter(v => v.verdict !== 'refuted')
  log(`${b.key}: ${kept.length} of ${verdicts.length} findings kept after verify; merging`)
  const r = await agent(mergePrompt(b, verdicts, prev), { label: `merge:${b.key}`, phase: 'Merge', model: 'opus', schema: MERGED })
  results[b.key] = { verdicts, merge: r }
  if (!r || !r.merged) { log(`${b.key}: NOT merged; stopping the chain`); break }
  prev = `${b.branch} as PR #${r.pr_number} (${r.merge_commit}): ${r.summary.slice(0, 600)}`
}
return results
