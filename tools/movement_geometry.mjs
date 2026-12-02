// Path geometry of pro movement windows with the simulator's own nav mesh code (docs/SIM.md "Movement").
//   node tools/movement_geometry.mjs <windows.f32> <out.json>
// Input: Float32 little-endian [W, 25, 4] = x, y, z, d_eff of the 25 points (8 Hz) of each 3 s window
// (written by cs2bot/stats/build_movement.py). Output: { ratio: [W], walked: [W], shortest: [W],
// corners: [[window, clearance, turn_deg, point_index], ...] } with windowGeometry() of web/js/sim/movestats.js,
// the function the bot recorder uses too. Windows without a path have ratio null.
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NavMesh } from '../web/js/sim/nav.js';
import { windowGeometry } from '../web/js/sim/movestats.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [inp, outp] = process.argv.slice(2);
const map = JSON.parse(await fs.readFile(resolve(root, 'web/assets/de_dust2/map.json'), 'utf8'));
const nav = new NavMesh(JSON.parse(await fs.readFile(resolve(root, 'web/assets/de_dust2/nav.json'), 'utf8')));
nav.computeReach([...map.spawns.T, ...map.spawns.CT]);
const buf = await fs.readFile(inp);
const f = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
const NP = 25, W = f.length / (NP * 4);
const out = { ratio: [], walked: [], shortest: [], corners: [] };
for (let w = 0; w < W; w++) {
  const pts = [];
  for (let i = 0; i < NP; i++) { const o = (w * NP + i) * 4; pts.push([f[o], f[o + 1], f[o + 2], f[o + 3]]); }
  const g = windowGeometry(nav, pts);
  out.ratio.push(g ? g.ratio : null); out.walked.push(g ? g.walked : null); out.shortest.push(g ? g.shortest : null);
  if (g) for (const c of g.corners) out.corners.push([w, ...c]);
}
await fs.writeFile(outp, JSON.stringify(out));
console.log(`movement_geometry: ${W} windows, ${out.corners.length} corners -> ${outp}`);
