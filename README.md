# cs2bot

cs2bot is a bot that plays Counter-Strike 2 the way professional players do, on one map, de_dust2. It is built from 40 annotated pro matches: every part of a bot (what it sees, how fast it reacts, how it aims, moves, decides and buys) is a mechanism whose numbers were measured on those matches wherever the data allow (the rules that are still hand-set are listed, see below). The bots play in a top-down Dust2 simulator that runs in a web browser and in Node. A static web demo shows real pro rounds, the bots playing, and how close the bots are to the pros.

The full story, with all results, the open gaps and the history of the build, is in [docs/REPORT.md](docs/REPORT.md).

## Try it

- **Demo:** <https://claude.ai/artifact/RRpXAntJeFFvbtyKnF2JKU>. It is a private claude.ai page; you can share it from claude.ai.
- **On your own machine:** the site is a folder of static files with its data committed, so it needs no build and no data download. From the repository root:

  ```bash
  python3 -m http.server -d web 8000   # then open http://localhost:8000
  ```

  This is the command of [docs/SETUP.md](docs/SETUP.md), which also covers the Python and Node set-up for everything else.

## What the site shows

| Tab | What it shows |
|---|---|
| **Replay** | 24 real pro rounds from the held-out matches, as dots on the radar, with view cones, kill feed and sight lines ([docs/VIEWER.md](docs/VIEWER.md)). |
| **Heatmaps** | Where pros stand, die and kill, by side and round phase, measured on the 40 matches ([docs/STATS.md](docs/STATS.md)). |
| **Sandbox** | The simulator. Pick one of 6 scenarios and a seed, watch the bots play, click a bot to read its "thoughts" (intent probabilities, what it knows about each enemy, its team's plan), move the HP or clock slider to ask it a what-if, or edit the set-up. **Full match (economy)**, at the end of the scenario list, plays a whole MR12 match with the CS2 money rules and shows each team's buy and each player's money ([docs/SANDBOX.md](docs/SANDBOX.md)). |
| **Scorecard** | Every measured bot number next to the pro number with the same definition, marked close, off or far ([docs/SCORECARD.md](docs/SCORECARD.md)). |
| **Pro or bot?** | A blind test: a 25-40 s clip plays, you guess whether pros or bots are playing, then the tab tells you. 32 clips, 16 of each ([docs/SCORECARD.md](docs/SCORECARD.md#pro-or-bot-blind-test)). |
| **Pros vs bots** | Bots take over one side of a real pro round and play against the recording of the other side. Each bot is shown next to the "ghost" of the real player it replaced ([docs/PROS_VS_BOTS.md](docs/PROS_VS_BOTS.md)). |

![A simulated round between two bot teams at four moments](docs/img/sim_round.png)

*A simulated round (seed 26) at 12, 35, 58.6 and 80.9 s. The Ts copy a pro round that took A by Long; the CTs copy a pro CT set-up. Lines are each player's last 12 s, labels are the current intents. Details in [docs/SIM.md](docs/SIM.md).*

![The Sandbox: a T flash in flight, with the thrower's thoughts](docs/img/sandbox_grenade.png)

*Sandbox: a T flash in flight from Top of Mid toward Middle (seed 4, 14.0 s). The panel on the right shows the selected bot's intent probabilities, what he knows about each enemy and his team's plan, a copied pro round.*

![The Sandbox in Full match mode: the buy phase of round 3](docs/img/sandbox_match.png)

*Full match mode: each team's buy class and every player's money before and after the buy.*

![Pros vs bots: bots as CT in a real pro round](docs/img/pvb_tab.png)

*Pros vs bots: the bots (blue, with a white diamond) play CT in a real pro round. The faint dashed rings are the real CTs they replaced; the panel lists each bot's distance to his real player.*

## How the bots work

The project follows one rule from the owner:

> "skip the most probability tables that isnt needed and can be done with mesure ments instead of probability"

So a bot never looks up a chance such as "probability to hit at this distance" or "probability to look away from a flash". It goes through what a real player goes through, each step's numbers are measured on the pro matches, and the outcome follows. Most fits use the 30 training matches and are checked on the 10 held-out matches.

- **Perception:** a 106° field of view, line of sight through the real map geometry, smokes block sight, footsteps and shots are heard within fixed ranges, and a fully flashed player sees nobody. [More](docs/SIM.md#perception-and-knowledge-no-wallhack)
- **Team knowledge, no wallhack:** a bot knows what he sees or hears at once, and what a teammate saw 0.8125 s later, the callout delay measured on pros. A test checks that no bot ever reads an enemy his team does not know about. [More](docs/SIM.md#callouts-cs2botstatsbuild_commspy--webdatastatscommsjson)
- **Grenade reactions:** a bot turns away from a flash only if he saw it coming or was told, after a measured reaction delay, and only if the flash would blind him longer than he tolerates. [More](docs/SIM.md#grenade-reactions-grenadesjs-perception-bodyjs-reaction)
- **Aim:** the crosshair moves the way pros move theirs: a delay, a fast flick that lands near the target, corrections, small tracking errors and a pull-down against the recoil, all measured from pro view angles at 64 Hz. [More](docs/SIM.md#aim-aimjs-the-crosshair-mechanism-measured-from-pro-view-angles)
- **Shooting:** the trigger is pulled when the crosshair is close enough, at the rate pros pull it at that error; every bullet is traced with CS2 spread and recoil against 19 hitbox capsules and the map. There is no hit-chance table. [More](docs/SIM.md#ballistics-ballisticsjs)
- **Movement:** the game's own acceleration and friction, driven the way pros drive them: when they walk or run, the small steps at a hold, ducking, stopping to shoot, corners and peeks. [More](docs/SIM.md#movement-how-pros-drive-the-physics-gaitjs-movementjson)
- **T plans:** each round the Ts copy a whole pro T round (routes, holds, who plants where) from a library of 464 training rounds, re-timed by a measured hazard. [More](docs/SIM.md#t-plans-copied-from-pro-rounds-tplanjs-tplansjson)
- **CT plans:** the CTs copy a pro CT set-up and leave their spots or rotate with measured hazards. [More](docs/SIM.md#ct-plan-layer-and-throw-choices-measured-ctplanjs-throwsjs-ctplansjson)
- **Decisions in a fight:** hold, peek, push, fall back or rotate is drawn from a small model fitted to what pros chose in the same situation, given what the player knows. [More](docs/SIM.md#pro-stats-rule-brain-rulebrainjs)
- **After the plant:** post-plant positions, the retake and the defuse start are copied from pros or follow measured hazards; saves are measured team decisions. [More](docs/SIM.md#post-plant-retake-and-defuse-measured-postplantjs-postplantjson)
- **Economy:** the money rules come from the game files; buys, drops and pickups are drawn from models fitted to pros. [More](docs/SIM.md#economy-economyjs-matchjs-webdatastatseconomyjson)

Some rules are still hand-set. Each one is listed, with the measurement that would replace it, in [docs/SIM.md, "What is still hand-set"](docs/SIM.md#what-is-still-hand-set).

There are two brains. The default, the **Pro-stats rule brain**, is the one described above. The **learned brain** (a transformer trained to imitate pros) is built and tested, but the model in the repository is only a smoke test: 6.5 minutes of CPU training on 6 matches. The full training is for the owner's PC (below).

## How close to pros

From [docs/RESULTS.md](docs/RESULTS.md): 300 simulated rounds of 5 v 5 with rifles, against the 364 pro rounds in which both teams had a full buy, and 40 simulated full matches against all 803 pro rounds. Shots per kill and time to kill exist for the pros only over all 803 rounds, so those two rows compare with that group. A share over 300 rounds has a standard error of about 2.9 points.

| Measure | Bots | Pros |
|---|---|---|
| T side wins the round | 57.7% | 50.8% |
| Rounds with a bomb plant | 47.7% | 56.6% |
| Rounds that end on time | 12.0% | 5.5% |
| Kills per round | 6.77 | 6.69 |
| Reaction time, median | 312 ms | 297 ms |
| Shots per kill | 16.5 | 16.7 |
| Rifle shots that hit a visible enemy within 10° of the crosshair | 25.2% | 41.2% |
| Rifle kills that are headshots | 42.5% | 54.9% |
| Time to kill, median | 0.44 s | 0.20 s |
| CT deaths traded within 5 s | 9.7% | 19.8% |
| Full matches: pistol rounds won by the T side | 57.5% | 47.9% |

The scorecard of the 300 rounds puts 46 of 119 independent measures close to the pros, 51 off and 22 far. In plain words: the bots stand where pros stand, react about as fast and need as many shots per kill, but the Ts win too many fights before the plant, the bots plant less and run out of time more often, they hit a visible enemy far less often (the pros' rate counts the M4A1-S and USP-S hits since a data fix; before it they were misses and the gap looked small), score fewer headshots and kill more slowly, CT deaths are traded half as often, and they throw fewer grenades. [docs/REPORT.md](docs/REPORT.md#3-results) explains each.

## Train the full learned brain

The repository ships a smoke-test model. The full training is meant for the owner's PC (AMD Ryzen 7 7800X3D, 32 GB RAM, Radeon RX 9070 XT). [docs/BRAIN.md, "Train it on your machine"](docs/BRAIN.md#train-it-on-your-machine) gives the ROCm set-up for the AMD GPU (Linux or WSL2), the CPU fallback, the six steps in order, the expected times and what to commit afterwards. The times are estimates, because nothing has been run on that machine or on any GPU yet: well under 30 minutes for 40 epochs on the GPU, 1.5-2 hours on the CPU.

## Repository layout

| Path | What is in it |
|---|---|
| `cs2bot/data/` | Download of the pro data at a pinned revision, loaders, replay exports |
| `cs2bot/assets/` | The Dust2 map pack, weapon and game constants from Valve's files |
| `cs2bot/stats/` | The pro measurements; each builder writes one file of `web/data/stats/` |
| `cs2bot/brain/` | Knowledge model, labels, features, the learned brain, the decision model |
| `web/` | The static site: `index.html`, the tabs in `web/js/`, the simulator core in `web/js/sim/`, the brain runtime in `web/js/brain/`, map and weapon assets in `web/assets/`, committed data in `web/data/` |
| `tools/` | Headless runners (`simulate.mjs`, `simulate_match.mjs`, `pros_vs_bots.mjs`), `scorecard.mjs`, exporters and figure scripts |
| `tests/` | Python (`pytest`) and Node tests |
| `docs/` | [DESIGN](docs/DESIGN.md), [REPORT](docs/REPORT.md), [RESULTS](docs/RESULTS.md), [SIM](docs/SIM.md), [BRAIN](docs/BRAIN.md), [STATS](docs/STATS.md), [DATA](docs/DATA.md), [ASSETS](docs/ASSETS.md), [CONTRACTS](docs/CONTRACTS.md), [SETUP](docs/SETUP.md), [SANDBOX](docs/SANDBOX.md), [VIEWER](docs/VIEWER.md), [SCORECARD](docs/SCORECARD.md), [PROS_VS_BOTS](docs/PROS_VS_BOTS.md), [FEASIBILITY](docs/FEASIBILITY.md) |
| `CLAUDE.md` | The project rules for anyone, person or AI agent, who works in the repository |

## Tests

Set up Python 3.13 in a venv, Node 22 and, for the browser tests, Playwright with Chromium, as in [docs/SETUP.md](docs/SETUP.md). Then, from the repository root:

```bash
python -m pytest tests/ -q                          # 88 tests, under a minute with the data (the data tests skip without it)
export NODE_PATH=$(npm root -g)                     # global Playwright, for the five browser tests
for t in tests/*.mjs; do echo "== $t"; node "$t" || break; done   # every node test, about 7 min on a 4-CPU machine
```

One file runs alone with `node tests/<name>.mjs`. `los_parity` needs the line-of-sight cases of the data set-up in docs/SETUP.md (without them it fails, which stops the loop). The browser tests time their frames on the wall clock, so they can fail on a busy machine.

## Data and licence

- **Pro data:** [CounterStrike-Dataset](https://huggingface.co/datasets/ArnieRamesh/CounterStrike-Dataset) by Anirudhh Ramesh, licensed CC BY-NC 4.0: attribution, non-commercial use only. Everything derived from it carries the same terms: the replays, the statistics, the blind-test clips, the simulator results (they contain pro reference numbers) and the trained brain weights. Only the 40 annotated matches are used unless you ask for the extra ones.
- **Map data:** radar image, nav mesh and collision mesh from [awpy](https://github.com/pnxenopoulos/awpy), map data release 2000951.
- **Game data:** weapon and game constants extracted from Valve's game files as published by [SteamDatabase/GameTracking-CS2](https://github.com/SteamDatabase/GameTracking-CS2). Counter-Strike 2, Dust2 and their assets are the property of Valve Corporation. This project is unofficial and not affiliated with or endorsed by Valve.
- **The code** has no licence yet. The owner has not chosen one, so by default all rights are reserved; choosing one is the owner's decision.

The details, including what to keep when you publish `web/` on its own, are in [NOTICE](NOTICE).
