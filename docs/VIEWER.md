# Web viewer

Static app in `web/` (vanilla ES modules, no build step, no dependencies).

```
python3 -m http.server -d web 8000     # then open http://localhost:8000
```
Browser tests (`tests/viewer_smoke.mjs` and the other smoke tests) need Node 22 and Playwright, see `SETUP.md`.
It also works when `web/` is published as-is (all URLs are relative).

Tabs (`web/index.html`): **Replay** (pro rounds from `data/replays/`), **Heatmaps** (`data/stats/heatmaps.json`, empty state when missing),
**Sandbox** (the simulator, `js/sandbox.js`, see `SANDBOX.md`), **Scorecard** (bot against pro numbers, `js/scorecard.js`, see `SCORECARD.md`) and
**Pro or bot?** (blind test, `js/blindtest.js`, data in `data/blindtest/`). A footer line credits the data sources (see `NOTICE`).

![replay](img/viewer_replay.png)
![sight lines](img/viewer_sightlines.png)
![mobile](img/viewer_mobile.png)

## Replay features
Round picker, play/pause, speed 0.25x-8x, scrubber with kill/plant/defuse markers (click to jump), kill feed
(weapon display name, headshot icon), per-team player cards (HP, armor, weapon, C4), click a player (map or card) for details
(place callout, speed, position, yaw/pitch, decoded flags), Follow mode, 16 Hz frames interpolated (yaw wraps at 360).
Smokes last until `smoke_end` or 18 s, molotovs until `molotov_end` or 7 s. Grenades in flight (flash, HE, molotov) are reconstructed from their detonation events (`web/js/nadearcs.js`, also used by the Pro or bot? tab for both sources): the simulator's ballistic arc from the thrower's eye at the release to the detonation point, the release being the detonation minus the measured flight time (flash 1.61 s, HE 1.62 s, molotov min(2, 0.7 + d / 1050) s; `utility.json` `flight_s`); the replay format has no release event, and bounces are not reconstructed. Wheel/pinch zoom, drag pan, double-click zoom.

**Sight lines** (toggle): loads `web/js/los.js` lazily (`loadLOS('assets/de_dust2/geometry.bin')`) and draws a green line between a T and a CT
when both are inside each other's 106 degree FOV, `visible()` is true between eye points (z+64), and no active smoke lies within 144 u of the
segment (2D distance). At most 25 pair checks per update, throttled to ~16/s.

## Keyboard
Space play/pause (restarts the round when it has ended; a focused checkbox, button or link keeps Space for itself); Left/Right +-5 s (Shift: 1 s); Up/Down speed; `,` `.` one frame; `S` sight lines; `0`-`9` select player; Esc deselect.

## Renderer API (`web/js/render.js`) for the simulator
```js
import { createMapView, TEAM_COLORS, COLORMAPS, colormapRGB, decodeFlags } from './render.js';
const view = createMapView(canvas, mapMeta, radarImage, { onClick(player, sx, sy){}, onHover(player, sx, sy){} });
view.draw(state, opts);
```
Canvas must be sized by CSS; the view tracks size and devicePixelRatio itself (ResizeObserver). Call `view.resize()` after showing a hidden canvas.

`state` (all optional):
```
players:  [{ pid, team:'T'|'CT', x, y, z, yaw, hp, armor, alive, weapon:'ak47' (short label), flags (bitmask, 16=bomb, 64=flashed), label:'P3', highlight }]
smokes:   [{ x, y, z, r=144, t_left }]      molotovs: [{ x, y, r=120 }]      flashes: [{ x, y, t_left, dur, r }]
projectiles: [{ kind:'flash'|'he'|'molotov', team, x, y, z, t_left, arc:[[x,y]..] }]   // grenades in flight: dot by kind, ring in team colour, dashed arc flown so far
bomb:     { x, y, state: 'planted'|'dropped'|'defused'|'exploded'|'carried' }
events:   [{ kind:'kill', ax, ay, vx, vy, age, ttl, team, hs } | { kind:'shot', x, y, yaw, len, age, ttl, team } | { kind:'burst', x, y, r, age, ttl }]   // age/ttl in seconds, fade by age/ttl
overlays: { heatmap:{ values, nx, ny, cell_px, alpha, colormap:'inferno'|'viridis', normalize },
            paths:[{ pts:[[x,y]..], team|color, width, dash, alpha }], cones:true, labels:true, losLines:[[[x,y],[x,y], color?]..] }
```
`opts`: `{ labels, dim (radar darkening, default .28), showWeapons, time (ms, for animations) }`.
Methods: `worldToPx/pxToWorld` (radar pixels), `worldToScreen/screenToWorld` (CSS px in canvas), `playerAt(sx, sy)`, `zoomAt(sx, sy, factor)`, `panBy(dx, dy)`,
`centerOn(x, y, zoom)`, `reset()`, `redraw()`, `resize()`, `zoom`, `cam`. Yaw: canvas angle = -yaw. Cone: 106 degrees, 350 u.
The shared assets are available as `window.cs2App = { map, radar, weapons, registerTab(name, {onShow, onHide}) }` and a `cs2:ready` window event.

## Tests
`NODE_PATH=/opt/node22/lib/node_modules node tests/viewer_smoke.mjs [--synth] [--shots docs/img]`
Serves `web/` on a free port; fails on console/page errors, blank canvases, stuck timeline, phone overflow. `--synth` temporarily writes a synthetic
heatmap file (removed afterwards); `--shots` writes the screenshots above. Requires replays in `web/data/replays/`.
