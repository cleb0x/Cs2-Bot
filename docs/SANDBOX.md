# Sandbox

The Sandbox tab (`web/js/sandbox.js`, `web/js/sandbox/`) runs the simulator of `docs/SIM.md` in the browser: pick a scenario, watch the bots play it, click a bot to see what it thinks, edit the setup, and ask the bot what it would do. Open `web/` (`python3 -m http.server -d web 8000`) and choose **Sandbox** (or `#sandbox`).

![A mid-round fight with sight lines and the thoughts panel](img/sandbox_round.png)

![A T flash in flight from TopofMid toward Middle (full_round_rifles, seed 4, 14.0 s; the thrower P3 selected, the view zoomed on the arc): the dashed arc it has flown and the flash, 0.98 s before it pops](img/sandbox_grenade.png)

## Running
- **Scenario** picker (from `data/scenarios/index.json`, description underneath), **Seed**, **Random** seed, **Reset** (restart, R). Same scenario + same seed = same round.
- Play/pause (Space; a focused checkbox or button keeps Space for itself, a held Space toggles once, typing in the seed field never toggles), **Step tick** (1/64 s, `.`), **Step decision** (to the next 8 Hz brain decision, `N`), speed 0.25x-8x (arrow keys). The sim runs in fixed 64 Hz ticks scaled by speed. With the learned brain a tick can cost 12 ms, so the effective speed is capped per frame (the label "effective 6.2x (CPU cap)" appears); no frame blocks the UI more than about 50 ms (test on an idle machine: max frame 7 ms rules, 47 ms learned).
- One animation loop runs only while the tab is shown: switching to another tab stops it (and pauses), coming back starts one again.
- Grenades in flight (flash, HE, molotov) are drawn on their arcs: a dot filled by kind (flash white, HE red, molotov orange) with a ring in the thrower's team colour and the arc flown so far dashed (`sim.state().projectiles`, from the simulator's ballistic flight, docs/SIM.md "Grenades"). Smokes have no flight in the simulator and appear when they pop.
- The HUD shows the alive counts, the round clock and the C4 timer / plant / defuse progress. At the end a banner shows winner and reason with **Replay round** (same seed) and **Next round (new seed)**.
- **Brains** per team: *Pro-stats rules* (default) or *Learned model (smoke test)*. The smoke model is untrained: its bots walk real corridors but rarely execute, and the real model will be dropped in (`web/data/brain/model.json`) after training. Switching mid-round swaps that team's brain live. The warning badge shows next to the selector and in the thoughts panel.

## Full match (economy)
Pick **Full match (economy)** at the end of the scenario list. The Sandbox then plays a whole MR12 match between rule brains with the CS2 economy of `docs/SIM.md` "Economy" (`web/js/sim/match.js`): first to 13, sides swap after 12 rounds, MR3 overtimes at 12-12 with $12,500. The **Seed** picks the match (each round has its own seed inside it), so the same seed replays the same match.

![Full match: buy phase](img/sandbox_match.png)

- **Scoreboard**: team names with their current side, the score, the round and the half ("Round 14 · Second half", "Overtime 1, first half").
- **Buy phase** (before and during the round): each team's class (pistol round, eco, force / half buy, full buy, from the equipment value at freeze end against the pro borders), its equipment value, the buy decision with the measured model's probabilities ("eco 4% · force 9% · full 87%"), the drops, and what the loss bonus would pay. Per player: money at the start of the buy and at freeze end, what he bought, and drops given or received; the AWPer is marked.
- **Round money** (after the round): the winner and reason in the banner with the new score, and each player's breakdown: money at freeze end + team award (win reward by reason or loss bonus) + kill awards + bomb plant / defuse + the CT bonus per dead T = money for the next round, and whether he survived and keeps his gear. The two buttons switch between the buy phase and the round money.
- Run / pause / speed / step work as for a scenario. **Next round** (the banner button) plays the next round; **Next round automatically** goes on by itself 2.5 s after each round end. At the end of the match the button starts the next seed's match. **Reset** restarts the match.
- Clicking a bot shows his thoughts as usual; *Ask the bot* and the editor work on single scenarios only (pick a scenario to edit it).

![Full match on a phone](img/sandbox_match_mobile.png)

## Thoughts (click a bot)
![The 10 HP question](img/sandbox_ten_hp.png)

Intent bars (hold, peek, push, fall back, rotate, plant, defuse) with the picked intent, survive probability, team win estimate, goal, look yaw, aim target, who it sees and hears, the team plan (for T: the copied pro round, the phase and the predicted entry onto the site, or "no entry predicted" when the plan's commit clock finds none within the round) and a list of what the team knows about each enemy. Map overlays (checkboxes under the map):

| Overlay | Meaning |
|---|---|
| Sight lines | Green line between every pair of players that see each other now (engine perception) |
| Cones, Labels | 106 degree field of view; place names |
| All paths | Dashed planned nav path of every bot |
| Path + target | Selected bot: dashed path in team colour, diamond "goal", red crosshair on its aim target |
| Look | White dotted arrow: where the brain wants the crosshair |
| Sees | Green line and ring to every enemy the bot sees now |
| Hears | Pulsing rings on enemies it heard in the last second |
| Last known | Ghost markers "?" with "P7 3.2s" (age, "heard") where the bot's team last saw or heard each enemy; a faint line to where he really is shows the belief error |
| Enemy belief | Heatmap of where the team believes the enemies are (both brains; rule brain's map is display only) |

Players are drawn from the true state (god view); only the bot's decisions use team knowledge.

## Ask the bot
Select a bot and move **HP** or **Bomb timer left** (**Round time left** when no bomb is planted). The round is rebuilt from the scenario start with those values, one tick is stepped, and the intent bars update at once, paused. In `ten_hp_corner` select the 10 HP CT (P5): with 15 s left on the bomb the rules brain's measured model gives hold 19% and fall back 7% (the rest peek, push and rotate); at 100 HP hold 16%, fall back 7% (pros' hold and fall back differ by only 2-3 points between HP ≤ 20 and > 70 in the same situations, docs/SIM.md); with 35 s left hold 26%; with little time left the team's measured save probability rises (team plan). The learned brain answers the same sliders (weakly). These are the numbers of `tests/sandbox_smoke.mjs` on the final code. Overrides are never saved; **Clear** removes them.

## Editor (Edit button or E)
Paused; every change restarts the round from this setup and the thoughts refresh live. Random spawns are fixed to positions once you edit.
- Drag a dot to move it (snapped to the nav mesh; off-map drops are refused and the player stays on the last valid spot). Click empty map to add a player (choose T / CT / nothing in the editor; max 5 per team). Right-click or Delete removes.
- Inspector: team, alive, HP, armor + helmet, weapon (rifles, snipers, SMGs, pistols from `weapons.json`), secondary, bomb carrier, defuse kit, yaw (number or drag the white handle on the map).
- Bomb: carried / planted / dropped / none; *planted* needs a click inside an A or B plant zone and a "planted N s ago" input. Round clock (seconds elapsed) and round length.

## Making and sharing scenarios
**Export JSON** downloads `cs2bot_scenario_<name>.json` (schema in `docs/SIM.md`, brains included). **Import JSON** loads such a file (errors are shown, nothing breaks). To ship one with the site, drop the file in `web/data/scenarios/` and add it to `index.json`. The current custom scenario is autosaved in `localStorage` (key `cs2bot.sandbox.custom.v1`) and offered as "Custom scenario (autosaved)"; without storage everything still works and the UI says "not saved".

## Tests
`NODE_PATH=/opt/node22/lib/node_modules node tests/sandbox_smoke.mjs [--shots docs/img]` (about a minute; it prints the number of checks it ran): full round at 8x, ten_hp sliders with both brains, editor drag/add/remove/bomb/export/import, learned brain, phone overflow, no storage, the Full match mode (scoreboard, pistol round buys, the money breakdown after a round, Next round by click and automatically, no editor during a match, back to a scenario, 390 px without horizontal overflow), a grenade in flight in the state and on the map at desktop and phone width, Space on a focused checkbox / held / in the seed field, and the loop stopping when the tab is hidden and restarting once when shown. `--shots` writes the seven images (deviceScaleFactor 2); the grenade figures select the thrower, zoom the map onto the arc flown so far, show the round's seed in the seed field, and capture the whole page (desktop) or the map column (phone). The frame-time checks (50 ms) fail on a loaded machine (load average 6-11 on 4 CPUs during this pass: rules 94-267 ms, learned 62-465 ms, also on main before the pass: 39 / 307 ms; at the final check, load average 5-6: max frame 27-147 ms and learned 61-85 ms in five runs on this branch, 25-54 ms and 40-91 ms in three runs on main `92b8981`); they are wall-clock checks. It also checks the Thoughts card's team plan text without a browser (an entry predicted beyond the round's end reads "no entry predicted").

![The same flash in flight on a phone (390 px; seed 4, 14.0 s, the view zoomed on the arc)](img/sandbox_grenade_mobile.png)

![Phone width](img/sandbox_mobile.png)
