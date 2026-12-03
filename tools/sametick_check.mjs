// Same-tick shots: who shoots first when shots of both sides fall in one 64 Hz tick (docs/SIM.md "Pass history": the correctness pass, PR #29).
//   node tools/sametick_check.mjs --rounds 300 --seed 1 [--scenario full_round_rifles] [--root <checkout>]
// Runs rule-brain rounds (round i uses seed + i, as tools/simulate.mjs) and counts, per tick:
//   - mutual exchanges: two enemies whose bodies both decided to fire at each other on that tick, and which of them
//     killed the other on it (one-sided by the killer's side, both, neither);
//   - dropped shots: players killed on a tick on which their body had decided to fire, who did not fire (an enemy shot
//     earlier in the same tick), by the victim's side;
//   - with the sub-tick order (world.js: the tick's shots resolved by their moment `s`): the moments by side and, on the
//     ticks with shots of both sides, the side of the first shot. Code without it (`--root` of an older checkout)
//     resolves the shots in pid order and reports no moments.
// Brain-agnostic and draws no random numbers, so `--root` can point at the 'before' code.
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
if (argv.includes('--help')) { console.log('usage: node tools/sametick_check.mjs --rounds 300 --seed 1 [--scenario full_round_rifles] [--root <checkout>]'); process.exit(0); }
const root = resolve(arg('root', here));
const rounds = +arg('rounds', 50), seed0 = +arg('seed', 1), scenario = arg('scenario', 'full_round_rifles');
const { createSim, makeFileFetch } = await import(pathToFileURL(resolve(root, 'web/js/sim/index.js')).href);
const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
await sim.setBrain('T', 'rules'); await sim.setBrain('CT', 'rules');

const ex = { exchanges: 0, T_killed_CT: 0, CT_killed_T: 0, both_died: 0, neither: 0 };
const dropped = { T: 0, CT: 0 };
const moments = { T: { shots: 0, sum: 0, first: 0 }, CT: { shots: 0, sum: 0, first: 0 } };
let mixedTicks = 0, subtick = false;
const wins = { T: 0, CT: 0 };
for (let i = 0; i < rounds; i++) {
  await sim.loadScenarioByName(scenario, { seed: seed0 + i });
  const w = sim.world;
  const kills = [];
  w.on((e) => { if (e.type === 'kill') kills.push(e); });
  // the sub-tick moments: World._act returns the player's shot of the tick ({ p, s }) when the shots are ordered
  let tickShots = [], shotTick = -1;
  const flush = () => {
    if (tickShots.length > 1 && new Set(tickShots.map((x) => x.p.team)).size === 2) {
      mixedTicks++; moments[tickShots.reduce((a, b) => (b.s < a.s ? b : a)).p.team].first++;
    }
    tickShots = [];
  };
  const act = w._act.bind(w);
  w._act = (p) => {
    if (w.tick !== shotTick) { flush(); shotTick = w.tick; }
    const sh = act(p);
    if (sh && sh.s != null) { subtick = true; const m = moments[p.team]; m.shots++; m.sum += sh.s; tickShots.push(sh); }
    return sh;
  };
  let alive = new Set(w.players.filter((p) => p.alive).map((p) => p.pid));
  w.hooks.push((wd) => {
    const now = kills.filter((e) => e.tick === wd.tick);
    const fireAt = new Map();
    for (const pid of alive) { const b = wd.bodies.get(pid); if (b && b.out && b.out.fire != null && b.out.fire >= 0) fireAt.set(pid, b.out.fire); }
    for (const [a, t] of fireAt) {
      if (fireAt.get(t) !== a || a > t) continue;                 // mutual, each pair once
      const pa = wd.byPid.get(a), pb = wd.byPid.get(t);
      if (pa.team === pb.team) continue;
      const [tp, cp] = pa.team === 'T' ? [pa, pb] : [pb, pa];
      ex.exchanges++;
      const tk = now.some((e) => e.attacker === tp.pid && e.pid === cp.pid), ck = now.some((e) => e.attacker === cp.pid && e.pid === tp.pid);
      if (tk && ck) ex.both_died++; else if (tk) ex.T_killed_CT++; else if (ck) ex.CT_killed_T++; else ex.neither++;
    }
    for (const e of now) {
      const v = wd.byPid.get(e.pid);
      if (e.attacker != null && fireAt.has(e.pid) && !v.firing) dropped[v.team]++;
    }
    alive = new Set(wd.players.filter((p) => p.alive).map((p) => p.pid));
  });
  sim.run(); flush();
  wins[w.winner]++;
}
const one = ex.T_killed_CT + ex.CT_killed_T;
const out = {
  root, scenario, rounds, seed: seed0, round_wins: wins, mutual: { ...ex, T_share_of_one_sided: one ? +(ex.T_killed_CT / one).toFixed(3) : null },
  killed_with_a_decided_shot_unfired: dropped,
  subtick: subtick ? {
    mean_moment: { T: +(moments.T.sum / moments.T.shots).toFixed(3), CT: +(moments.CT.sum / moments.CT.shots).toFixed(3) },
    shots: { T: moments.T.shots, CT: moments.CT.shots }, ticks_with_both_sides: mixedTicks,
    first_shot_side: { T: moments.T.first, CT: moments.CT.first },
  } : null,
};
console.log(JSON.stringify(out));
