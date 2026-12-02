# Paused 2026-12-02 15:35 UTC: how to resume

Main is at 1723130 (PR #21 movement merged). Open branches, all pushed to origin:

| Branch | State | Next step |
|---|---|---|
| sim/team-decisions | Merge in progress: main merged, 5 review fixes committed; it was measuring the shipped vs all-inputs decision model (300 rounds each) on the merged code; last commit is a WIP checkpoint (SIM.md edit) | Re-run merge-one.js with args_decisions.json (CONT: skip done fixes), then PR + lead merges |
| sim/economy | Built, reviewed (verdicts.json .economy), not merged | merge-one.js key=economy after decisions; unify the two save models |
| sim/aim-trigger | Built (has main 1723130), reviewed (verdicts_aim.json) | merge-one.js key=aim after economy |
| sim/t-plans | Wave 3 builder: tplans.json measured, tplan.js in progress (WIP checkpoint) | Relaunch plan-layer.js T half with a continuation note |
| sim/ct-plans | Wave 3 builder: ctplans.json measured, sim code + figure in progress (WIP checkpoint) | Relaunch plan-layer.js CT half with a continuation note |

Then: review + merge t-plans and ct-plans; integration pass (qa_deferred.json; combat.json drops killing shots like the old aim cache; pvb shotmodel -> ballistics.traceShot; stats rebuild; stills; pvb summary; PROS_VS_BOTS tables); README + REPORT PRs; republish the demo artifact.

Subagents cannot merge PRs (permission system); they push and open PRs, the lead merges (pr.sh or gh api PUT .../merge).
Builder reports: wco5vund9.output (movement, decisions), wdbc3wy56.output (economy), wa9n6l8sg.output (aim).
