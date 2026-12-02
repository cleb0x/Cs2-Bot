// Brain API walk-through, the way the simulator calls it every tick (also a timing benchmark).
// Uses a recorded world from the parity fixture, then simulates 2 s of ticks with small moves.
// Run: node tests/brain_api.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadLOS } from '../web/js/los.js';
import { loadBrain, shotSound } from '../web/js/brain/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const brain = await loadBrain(null, { json: JSON.parse(fs.readFileSync(path.join(root, 'web/data/brain/model.json'), 'utf8')) });
const los = await loadLOS(null, { buffer: fs.readFileSync(path.join(root, 'web/assets/de_dust2/geometry.bin')).buffer });
const fx = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/brain_parity.json'), 'utf8'));
console.log(`brain: smoke=${brain.smoke}, ${brain.config.n_params} params, intents ${brain.intents.join(',')}`);

// one memory per team, created at round start
const world = structuredClone(fx.memory_replay.steps[0].world);
const memory = { T: brain.newTeamMemory('T'), CT: brain.newTeamMemory('CT') };
const smokes = [];
let tSeen = 0, tUpd = 0, tDec = 0, nDec = 0;
const TICK = 1 / 64;
let out = null;
for (let tick = 0; tick < 128; tick++) {
  // ... the simulator moves players here; we just drift everyone a little
  world.t += TICK;
  for (const p of world.players) if (p.alive) { p.x += p.vx * TICK; p.y += p.vy * TICK; }
  let t0 = performance.now();
  const seenPairs = brain.computeSeenPairs(world, los, smokes);
  tSeen += performance.now() - t0;
  const sounds = brain.footstepSounds(world);
  const shooter = world.players.find((p) => p.alive && brain.isShotWeapon(p.weapon_id));
  if (tick === 10 && shooter) sounds.push(shotSound(shooter));
  t0 = performance.now();
  memory.T.update(world, seenPairs, sounds);
  memory.CT.update(world, seenPairs, sounds);
  tUpd += performance.now() - t0;
  if (tick % 8 === 0) {               // 8 decisions per second per team
    for (const side of ['T', 'CT']) {
      t0 = performance.now();
      out = brain.decide(world, memory[side]);
      tDec += performance.now() - t0; nDec++;
      for (const p of world.players.filter((q) => q.team === side && q.alive)) assert.ok(out.players[p.pid], `decision for ${p.pid}`);
    }
  }
}
const [pid, d] = Object.entries(out.players)[0];
console.log(`example (${out.side}, pid ${pid}): intent ${JSON.stringify(Object.fromEntries(Object.entries(d.intent).map(([k, v]) => [k, +v.toFixed(3)])))}`);
console.log(`  move ${JSON.stringify({ ...d.move, probs: `[${d.move.probs.length}]` })} look_yaw ${d.look_yaw} survive ${d.survive.toFixed(3)} win ${out.team.win_prob.toFixed(3)}`);
assert.equal(out.team.enemy_belief.length, 4096);
const sampled = brain.decide(world, memory.T, { sample: true, rng: () => 0.5 });
assert.ok(Object.keys(sampled.players).length > 0);
console.log(`timing per call: computeSeenPairs ${(tSeen / 128).toFixed(2)} ms, 2x memory.update ${(tUpd / 128).toFixed(3)} ms, decide ${(tDec / nDec).toFixed(2)} ms (${nDec} calls)`);
console.log('brain API OK');
