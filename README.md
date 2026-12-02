# CS2 Bot

A bot that plays Counter-Strike 2 the way professional players do, learned from real pro match data.

We start with one map (**de_dust2**) and a top-down browser simulator. Game integration comes later.

## How it is built

| Part | What it is |
|---|---|
| **Data** | Pro CS2 demos, turned into "what each player knew, and what they did next" (64-tick state, actions, events, line of sight). |
| **Brain** | A small learned model. It reads the situation (HP, position, teammates, likely enemy positions, time, bomb) and picks an intent, where to move and where to look. |
| **Body** | Controllers for movement, aim, shooting and peeking, with timings and habits measured from pros. |
| **World** | A top-down Dust2 simulator with real geometry, sightlines and combat. |
| **Viewer** | A browser page that shows players as dots on the radar, with the bot's "thoughts" overlaid. |

## Repository layout

| Path | Contents |
|---|---|
| `docs/DESIGN.md` | The full design. |
| `docs/CONTRACTS.md` | File formats shared between the parts. |
| `cs2bot/` | Python: data download and processing (`data`), map assets (`assets`), pro statistics (`stats`), the brain model (`brain`). |
| `web/` | The browser app: replay viewer and simulator. It's a static site with no build step. |
| `tests/` | Tests. |

## Setup

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install torch --index-url https://download.pytorch.org/whl/cpu
pip install -r requirements.txt
python3 -m http.server -d web 8000   # then open http://localhost:8000
```

## Data and licenses

- Pro match data: [CounterStrike dataset](https://huggingface.co/datasets/ArnieRamesh/CounterStrike-Dataset) by Anirudhh Ramesh, CC BY-NC 4.0 (non-commercial). Anything derived from it in this repo carries the same terms.
- Map data (radar, nav mesh, collision mesh): [awpy-data](https://github.com/pnxenopoulos/awpy-data). Counter-Strike 2 and its assets are the property of Valve.
- Game constants: [SteamDatabase/GameTracking-CS2](https://github.com/SteamDatabase/GameTracking-CS2).

## History

Each piece lands as its own pull request; see the closed PRs for the build history.
