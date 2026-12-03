# Design

The goal is a bot that plays CS2 like a professional: realistic decisions, realistic movement and aim. It is learned from pro match data.
Scope for now: one map (**de_dust2**) in a top-down simulator. Integration with the real game comes later.

## Principles

- **Measure the mechanism, not the outcome.** Bots go through what a real player goes through: what they can perceive and when, how long they take to react, how fast they turn and move, and where their shots actually go. The parameters of that mechanism are measured from pro data, and outcomes emerge from perception, timing and geometry.
  - A flash that pops 0.2 s after it comes into view gets no reaction. A flash a player watches in the air for a second does.
  - Do not use hand-set or tabulated outcome probabilities such as "chance to look away from a flash" or "chance to hit at this distance".
  - Randomness is allowed only where it is genuinely unmeasurable per event. A reaction-delay distribution is an example. Even then it must be a distribution fitted to data, not a guess.
- **Everything is measured.** This covers perception, reactions, aim, movement and peeks, callouts and shared team knowledge, decisions, utility, and economy (buys, saves, drops). Game rules come from the game files.
  - Where a player makes a choice (what to buy, whether to push), the bot samples from what pros chose in the same full situation. The model is fitted to the data and looks at everything the player knows together: own HP, teammates, what the team has seen and called, numbers, time, bomb and money.
- **Only what the player could know.** No information reaches a bot or a training example that the player could not have had at that moment.
- **Every number has a source.** Use game files, measured pro data, or a proxy that is listed as a proxy in the docs.

## Overview

| Part | Role |
|---|---|
| **Data** | Pro CS2 rounds as 64-tick state, actions and events: "what each player knew, and what they did next". |
| **Brain** | A learned model. It reads the situation and outputs an intent, where to move and where to look, plus its own predictions (where enemies probably are, chance to survive, chance to win the round). |
| **Body** | Controllers for movement, aim, shooting and peeking. Their timings and habits are measured from pros. |
| **World** | A top-down Dust2 simulator with real geometry, line of sight, smokes, sound, combat and bomb rules. |
| **Viewer** | A browser page with dots on the radar, view cones, the brain's "thoughts", ghost replays of real pro rounds, and a scenario editor. |
| **Scorecard** | Compares bot behaviour with pro behaviour using the same analysis code. |

## Data

- Source: the Hugging Face dataset `ArnieRamesh/CounterStrike-Dataset` (CC BY-NC 4.0). It has per-match Parquet files with 64 Hz states and actions, events, and camera-view visibility for professional CS2 matches on Dust2. Raw pro demos (`.dem`) could be parsed with demoparser2 or awpy into the same shape later; no part of the pipeline does this yet.
- **What each player knew.** Every training example contains only information the player could have had:
  - enemies in their field of view and line of sight, not blocked by smoke;
  - teammates' vision and hearing, after the measured callout delay (pros call everything out, about 0.8 s later; docs/BRAIN.md "TeamMemory");
  - sounds (footsteps when running, gunshots);
  - last-known enemy positions.
- **Labels.**
  - Intents come from rules applied to what happened next: hold, peek, push, fall back, rotate, plant, defuse.
  - Movement comes from the next positions.
  - Look direction comes from future view angles.
  - Outcomes are survival over the next seconds and the round win.

## Brain

- A small transformer that runs on a CPU. It takes one token per player, a memory token per enemy and one global token.
- Inputs:
  - own state: HP, armor, weapon, position, velocity, view;
  - teammates;
  - the team's knowledge of enemies;
  - round time, bomb state, players alive.
- Outputs, at about 8 Hz:
  - an intent distribution;
  - movement as one of 16 directions × run/walk/crouch, or stop;
  - look direction;
  - survival chance per player.
- Team outputs: round-win chance and a heatmap of where enemies probably are, trained against true enemy positions.
- **Pick, don't average:** the bot samples one option instead of averaging them, and commits to it until something meaningful changes.
- **Where it stands:** the transformer above is built and trained only as a smoke test (docs/BRAIN.md); the full training run is for a machine with a GPU. The simulator's default brain is the "Pro-stats rule brain" (docs/SIM.md): plan layers copied from pro rounds and a small model of what pros chose in the same situation, all measured.

## Body

- **Movement** follows the nav mesh and uses the game's acceleration and friction. How pros drive that physics (walk or run, the hold shuffle, ducking, stops before shooting, corners, peeks) is measured from their 64 Hz inputs.
- **Aim:** a crosshair controller measured from the pros' view angles: an onset delay, a flick with measured endpoints, corrections, tracking noise and recoil compensation; the crosshair is kept on likely angles when no enemy is in sight.
- **Shooting:** the trigger is pulled by the measured hazard of the crosshair error, kept down bullet by bullet and released as pros do; every bullet is traced from the crosshair with CS2 spread and recoil against player hitboxes and the map. There is no hit-chance table.

## World

- 3D positions, drawn top-down.
- Walkable space comes from the CS2 nav mesh.
- Line of sight comes from the CS2 collision mesh via a BVH raycaster in the browser.
- Smokes are 144-unit spheres.
- Footsteps and gunshots have hearing ranges.
- Bomb plant and defuse use real timings.
- Weapon and movement constants come from the game's own files (`weapons.vdata`, convars).

## Measuring realism

- Distribution matches between bot and pros on:
  - position heatmaps;
  - time to reach map areas;
  - fight distances;
  - reaction times;
  - tap/burst/spray ratios;
  - intent frequencies;
  - round outcomes.
- Held-out prediction accuracy of the brain.
- Scenario tests, for example "10 HP in a corner".
- Blind "pro or bot?" tests in the viewer.

## Later

- Reinforcement learning with a penalty for drifting away from pro-like play.
- More maps (geometry features instead of map-specific position codes).
- Integration with the real game.
