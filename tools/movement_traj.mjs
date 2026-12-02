// Bot trajectories for the movement figure (docs/img/sim_movement.png): the first 40 s of N rounds at 16 Hz.
//   node tools/movement_traj.mjs --out traj_after.json [--rounds 20] [--seed 300] [--no-gait]
// Rows: [round, pid, team (0 T, 1 CT), t, x, y, walk, duck, speed]. --no-gait runs the bodies without the measured
// gait (the code before it, see tools/simulate.mjs).
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSim, makeFileFetch } from '../web/js/sim/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const n = +arg('rounds', 20), seed0 = +arg('seed', 300);
const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
if (argv.includes('--no-gait')) sim.ctx.gait = null;
const rows = [];
for (let i = 0; i < n; i++) {
  await sim.loadScenarioByName('full_round_rifles', { seed: seed0 + i });
  const w = sim.world;
  while (w.t < 40 && sim.step(4)) {
    for (const p of w.players) if (p.alive) rows.push([i, p.pid, p.team === 'T' ? 0 : 1, Math.round(w.t * 100) / 100, Math.round(p.x), Math.round(p.y), p.walking ? 1 : 0, p.ducking ? 1 : 0, Math.round(Math.hypot(p.vx, p.vy))]);
  }
}
await fs.writeFile(arg('out', 'traj.json'), JSON.stringify(rows));
console.log(`${rows.length} rows -> ${arg('out', 'traj.json')}`);
