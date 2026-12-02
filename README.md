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

## History

Each piece lands as its own pull request; see the closed PRs for the build history.
