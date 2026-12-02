// Round flow of a runner summary (tools/simulate.mjs output): deaths per round by phase before the plant, first-kill
// time and alive counts at the plant, the same definitions as the pro numbers printed by --pro (full-buy rounds,
// measured once from the 40 annotated matches; docs/SIM.md "Results").
//   node tools/sim_timeline.mjs web/data/sim/sim_rules.json [more.json ...]
import fs from 'node:fs';
const PRO = { deaths: { T: [0.49, 0.648, 0.948, 0.934], CT: [0.364, 0.619, 0.713, 0.736] }, post: { T: 0.536, CT: 0.705 },
  first_kill_p50: 25.2, alive_at_plant: { T: 3.13, CT: 2.26 } };
const bins = [0, 20, 45, 75, 1e9];
export function timeline(s) {
  const n = s.rounds;
  const plantT = s.rounds_list.map((r) => r.plant_t);
  const dead = { T: [0, 0, 0, 0], CT: [0, 0, 0, 0] }, post = { T: 0, CT: 0 };
  const first = new Map();
  const alive = s.rounds_list.map(() => ({ T: 5, CT: 5 }));
  for (const [ri, t, vteam] of s.kills) {
    if (!first.has(ri) || first.get(ri) > t) first.set(ri, t);
    const pt = plantT[ri];
    if (pt != null && t >= pt) { post[vteam]++; continue; }
    let b = 0; while (b < 3 && t >= bins[b + 1]) b++;
    dead[vteam][b]++;
    alive[ri][vteam]--;
  }
  const f = [...first.values()].sort((a, b) => a - b);
  const planted = s.rounds_list.map((r, i) => (r.plant_t != null ? alive[i] : null)).filter(Boolean);
  const r3 = (v) => Math.round(v * 1000) / 1000;
  return {
    deaths_by_phase: { T: dead.T.map((v) => r3(v / n)), CT: dead.CT.map((v) => r3(v / n)) }, post: { T: r3(post.T / n), CT: r3(post.CT / n) },
    first_kill_p50: f.length ? r3(f[Math.floor(f.length / 2)]) : null,
    alive_at_plant: planted.length ? { T: r3(planted.reduce((a, q) => a + q.T, 0) / planted.length), CT: r3(planted.reduce((a, q) => a + q.CT, 0) / planted.length) } : null,
  };
}
for (const f of process.argv.slice(2)) {
  const t = timeline(JSON.parse(fs.readFileSync(f, 'utf8')));
  console.log(f);
  console.log(`  pre-plant deaths/round by phase 0-20/20-45/45-75/75+  T ${t.deaths_by_phase.T.join(' / ')}  CT ${t.deaths_by_phase.CT.join(' / ')}  (pro T ${PRO.deaths.T.join(' / ')}  CT ${PRO.deaths.CT.join(' / ')})`);
  console.log(`  post-plant T ${t.post.T} CT ${t.post.CT} (pro ${PRO.post.T} / ${PRO.post.CT}); first kill p50 ${t.first_kill_p50} s (pro ${PRO.first_kill_p50}); alive at plant T ${t.alive_at_plant?.T} CT ${t.alive_at_plant?.CT} (pro ${PRO.alive_at_plant.T} / ${PRO.alive_at_plant.CT})`);
}
