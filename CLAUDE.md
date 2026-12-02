# cs2bot: rules for anyone working in this repo

Read `docs/DESIGN.md` first. The file formats shared between parts are in `docs/CONTRACTS.md`.

## How bots are modelled

The owner's rule: "skip the most probability tables that isnt needed and can be done with mesure ments instead of probability", and "do everything that way."

The rule applies to every part of the bot, not only flashes and aim: perception, reactions, aim, movement, peeks, callouts and team knowledge, decisions, utility, economy and buys, and saves.

- Model the mechanism a real player goes through: perception (field of view, line of sight, smoke, hearing), reaction delay, turn and move speed, aim and spread against hitboxes.
- Measure its parameters from the pro data, and let outcomes emerge.
- Do not add hand-set or tabulated outcome probabilities ("P(look away | flash)", "P(hit | distance)", "dodge chance 0.75").
- If randomness is unavoidable, it must be a distribution fitted to data, with its source documented.
- When you find an existing outcome table, list it with a sketch of the measured mechanism that would replace it.

## Data

- Use only the 40 annotated release matches returned by `cs2bot.data.load.list_matches()`. The "extra" matches are opt-in only (`--extra` / `--include-extra`), because they have no visibility annotations or splits.
- Splits are by match: train 30, val 5, test 5. Evaluate learned models on val/test only.
- Pro data is CC BY-NC 4.0 (non-commercial), and so is anything derived from it.

## Code

- `web/` is a static site: vanilla ES modules, no build step, no dependencies or CDNs, relative URLs only.
- The simulation core (`web/js/sim/`) runs in both Node 22 and the browser. Keep the DOM out of it, and keep it deterministic: use the seeded RNG, never `Math.random` or `Date.now`.
- Every bot input goes through the knowledge model (team memory), never true enemy state. `tests/sim_engine.mjs` checks this.
- Every number in the simulator has a source: game files, measured pro data, or a proxy listed in `docs/SIM.md`.

## Workflow

- Setup, prerequisites (Python venv, Node 22, Playwright) and where data lives: `docs/SETUP.md`. Local data paths come from `cs2bot/paths.py` (`CS2BOT_DATA`), never hard-coded.
- Each piece of work lands as its own branch and pull request.
- Run the relevant tests before opening one:
  - Python: `pytest tests/`
  - Node: `node tests/<name>.mjs`; Playwright tests need `NODE_PATH` pointing at a global Playwright install.
- After a simulator change, regenerate the generated files:
  - `tools/simulate.mjs`, with the commands in `docs/SIM.md`;
  - `tools/scorecard.mjs`;
  - `tools/export_sim_replays.mjs`.
- Docs state measured numbers and honest gaps. Look at every screenshot you produce.
