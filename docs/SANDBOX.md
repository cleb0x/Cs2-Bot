# Sandbox

The Sandbox tab (`web/js/sandbox.js`, `web/js/sandbox/`) runs the simulator of `docs/SIM.md` in the browser: pick a scenario, watch the bots play it, click a bot to see what it thinks, edit the setup, and ask the bot what it would do. Open `web/` (`python3 -m http.server -d web 8000`) and choose **Sandbox** (or `#sandbox`).

![A mid-round fight with sight lines and the thoughts panel](img/sandbox_round.png)

## Running
- **Scenario** picker (from `data/scenarios/index.json`, description underneath), **Seed**, **Random** seed, **Reset** (restart, R). Same scenario + same seed = same round.
- Play/pause (space), **Step tick** (1/64 s, `.`), **Step decision** (to the next 8 Hz brain decision, `N`), speed 0.25x-8x (arrow keys). The sim runs in fixed 64 Hz ticks scaled by speed. With the learned brain a tick can cost 12 ms, so the effective speed is capped per frame (the label "effective 6.2x (CPU cap)" appears); no frame blocks the UI more than about 50 ms (test: max frame 7 ms rules, 47 ms learned).
- The HUD shows the alive counts, the round clock and the C4 timer / plant / defuse progress. At the end a banner shows winner and reason with **Replay round** (same seed) and **Next round (new seed)**.
- **Brains** per team: *Pro-stats rules* (default) or *Learned model (smoke test)*. The smoke model is untrained: its bots walk real corridors but rarely execute, and the real model will be dropped in (`web/data/brain/model.json`) after training. Switching mid-round swaps that team's brain live. The warning badge shows next to the selector and in the thoughts panel.

## Thoughts (click a bot)
![The 10 HP question](img/sandbox_ten_hp.png)

Intent bars (hold, peek, push, fall back, rotate, plant, defuse) with the picked intent, survive probability, team win estimate, goal, look yaw, aim target, who it sees and hears, the team plan and a list of what the team knows about each enemy. Map overlays (checkboxes under the map):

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
Select a bot and move **HP** or **Bomb timer left** (**Round time left** when no bomb is planted). The round is rebuilt from the scenario start with those values, one tick is stepped, and the intent bars update at once, paused. In `ten_hp_corner` select the 10 HP CT (P5): rules brain at 15 s says hold 88% / fall back 10% / peek 1%; at 100 HP hold 97%; with 5 s left fall back 99%. The learned brain answers the same sliders (weakly). Overrides are never saved; **Clear** removes them.

## Editor (Edit button or E)
Paused; every change restarts the round from this setup and the thoughts refresh live. Random spawns are fixed to positions once you edit.
- Drag a dot to move it (snapped to the nav mesh; off-map drops are refused and the player stays on the last valid spot). Click empty map to add a player (choose T / CT / nothing in the editor; max 5 per team). Right-click or Delete removes.
- Inspector: team, alive, HP, armor + helmet, weapon (rifles, snipers, SMGs, pistols from `weapons.json`), secondary, bomb carrier, defuse kit, yaw (number or drag the white handle on the map).
- Bomb: carried / planted / dropped / none; *planted* needs a click inside an A or B plant zone and a "planted N s ago" input. Round clock (seconds elapsed) and round length.

## Making and sharing scenarios
**Export JSON** downloads `cs2bot_scenario_<name>.json` (schema in `docs/SIM.md`, brains included). **Import JSON** loads such a file (errors are shown, nothing breaks). To ship one with the site, drop the file in `web/data/scenarios/` and add it to `index.json`. The current custom scenario is autosaved in `localStorage` (key `cs2bot.sandbox.custom.v1`) and offered as "Custom scenario (autosaved)"; without storage everything still works and the UI says "not saved".

## Tests
`NODE_PATH=/opt/node22/lib/node_modules node tests/sandbox_smoke.mjs [--shots docs/img]` (about 40 s; it prints the number of checks it ran): full round at 8x, ten_hp sliders with both brains, editor drag/add/remove/bomb/export/import, learned brain, phone overflow, no storage. `--shots` writes the three images (deviceScaleFactor 2).

![Phone width](img/sandbox_mobile.png)
