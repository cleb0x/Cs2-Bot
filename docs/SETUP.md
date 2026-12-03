# Setup and prerequisites

## What you need

| Tool | For | Notes |
|---|---|---|
| Python 3.13 | `cs2bot/`, `pytest` | A venv. `pip install -r requirements-dev.txt` (adds `pytest` to `requirements.txt`). Install torch first (`requirements.txt` lists it without a version, so pip keeps the build already installed): CPU build `pip install torch --index-url https://download.pytorch.org/whl/cpu`, or a CUDA or ROCm (AMD) build for training (docs/BRAIN.md, "Train it on your machine"). |
| Node 22 | `tests/*.mjs`, `tools/*.mjs`, the simulator in Node | No npm packages are needed for the core and the non-browser tests. |
| Playwright + Chromium | `viewer_smoke`, `sandbox_smoke`, `scorecard_smoke`, `pvb_smoke`, `sim_browser`, `tools/sim_stills.mjs` | `npm i -g playwright && npx playwright install chromium`, then run those tests with `NODE_PATH=$(npm root -g)`. |
| Dataset and awpy-data | pipeline, data tests, parity tests | Optional for the web app (its data is committed). |

Everything outside git lives under one root, `CS2BOT_DATA` (default `~/cs2-data`). `cs2bot/paths.py` is the only place that
resolves it; single parts can be moved with `CS2_HF_DIR` (raw dataset), `CS2_PROCESSED`, `CS2_BRAIN_DIR` and `AWPY_DATA_DIR`
(awpy map data, release 2000951).

## From a fresh clone

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install -r requirements-dev.txt
export CS2BOT_DATA=~/cs2-data                       # optional, this is the default
python -m pytest tests/                             # data-dependent tests skip when the data is missing
python3 -m http.server -d web 8000                  # the web app; open http://localhost:8000

# data pipeline (optional, about 1.5 GB for the 40 annotated matches; --extra 200 adds 5.7 GB of unannotated ones)
python -m cs2bot.data.download                      # pinned dataset commit, see docs/DATA.md
AWPY_DATA_DIR=$CS2BOT_DATA/awpy-data awpy get 2000951   # awpy-data release 2000951 (default AWPY_DATA_DIR is $CS2BOT_DATA/awpy-data)
python -m cs2bot.assets.make_los_cases              # LOS parity cases, needed for tests/los_parity.mjs
```

`pytest tests/` skips the dataset tests when `$CS2_HF_DIR/labels` is missing, and `tests/test_assets_pack.py::test_los_node_tests`
generates the LOS parity cases itself (a few seconds) when `los_cases.json` is missing; if awpy-data is not available it reports a skip with the reason.
`node tests/los_parity.mjs` fails (exit 2) without the cases file unless `LOS_SKIP_OK=1`.

## Running the tests

```bash
python -m pytest tests/ -q                          # 88 tests, under a minute with the data and warm caches (the data tests skip without it)
export NODE_PATH=$(npm root -g)                     # global Playwright, for the six browser tests
for t in tests/*.mjs; do echo "== $t"; node "$t" || break; done   # every node test, about 7 min on a 4-CPU machine
```

The node tests, one file each (`node tests/<name>.mjs`): the unit and engine tests `los_basic`, `los_parity` (needs the LOS
cases, see above), `brain_parity`, `brain_api`, `decide_parity`, `sim_engine` (`--quick` halves it), `sim_aim`,
`sim_movement`, `sim_tplans`, `sim_ctplans`, `sim_postplant`, `sim_economy`, `sim_plan_decisions`, `pvb_engine`; the
browser tests (Playwright) `sim_browser`, `viewer_smoke`, `sandbox_smoke`, `scorecard_smoke`, `pvb_smoke`. The browser
tests' frame-time checks are wall-clock checks and can fail on a loaded machine (docs/SANDBOX.md, "Tests").

## Licences

Pro data is CC BY-NC 4.0 (non-commercial) and everything derived from it carries the same terms. See `NOTICE`.
