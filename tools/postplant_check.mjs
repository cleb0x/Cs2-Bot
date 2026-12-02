// Post-plant, retake and defuse targets of the simulator against the pros (docs/SIM.md "Post-plant, retake and defuse").
//   node tools/postplant_check.mjs --rounds 150 --seed 1 [--scenario full_round_rifles] [--root <checkout>] [--out file.json]
//        [--summary-out runner.json]   (also the runner summary of tools/simulate.mjs --no-labels for the same rounds)
// Runs rounds with the rule brains and measures, with the definitions of cs2bot/stats/build_postplant.py (brain-agnostic,
// so `--root` can point at another checkout for a 'before' run):
//   the retake start: the first CT within 600 u (2-D) of the bomb after the plant (rounds with a CT alive at the plant:
//     already within 600 u at the plant / never / later, and the seconds after the plant);
//   defuse attempts: a CT starts defusing (completed, a tap = released within 1 s while alive and the bomb still planted,
//     or interrupted), the time left at the start of the completed ones;
//   deaths after the plant and alive at the plant per planted round; the Ts' distance to the bomb at the explosion;
//   grenades detonating after the plant per planted round by the thrower's side and kind;
// and prints them next to the pro numbers of web/data/stats/postplant.json (full-buy planted rounds, all 40 matches).
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const root = resolve(arg('root', here));
const rounds = +arg('rounds', 50), seed0 = +arg('seed', 1), scenario = arg('scenario', 'full_round_rifles');
const out = arg('out', null), summaryOut = arg('summary-out', null);
const { createSim, makeFileFetch } = await import(pathToFileURL(resolve(root, 'web/js/sim/index.js')).href);
const REC = summaryOut ? await import(pathToFileURL(resolve(root, 'web/js/sim/recorder.js')).href) : null;
const MOV = summaryOut ? await import(pathToFileURL(resolve(root, 'web/js/sim/movestats.js')).href) : null;
const pro = JSON.parse(await fs.readFile(resolve(here, 'web/data/stats/postplant.json'), 'utf8')).pro;

const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
try { sim.ctx.behaviour = JSON.parse(await fs.readFile(resolve(root, 'web/data/stats/behaviour.json'), 'utf8')); } catch { sim.ctx.behaviour = null; }
await sim.setBrain('T', 'rules'); await sim.setBrain('CT', 'rules');
const agg = REC ? new REC.Aggregator(sim.ctx) : null;
const moveRecs = [];
const AT_BOMB = 600, TAP_S = 1.0;

const res = [];
for (let i = 0; i < rounds; i++) {
  await sim.loadScenarioByName(scenario, { seed: seed0 + i });
  const w = sim.world;
  const rec = REC ? REC.attachRecorder(w, { labels: false }) : null;
  const mrec = MOV ? MOV.attachMoveRecorder(w, sim.ctx.movement) : null;
  let plant = null, start = undefined;
  const att = [], open = new Map(), throws = [];
  while (!w.over && w.t < 200) {
    sim.step(1);
    if (!plant && w.bomb.state === 'planted') {
      plant = { t: w.bomb.planted_t ?? w.t, x: w.bomb.x, y: w.bomb.y, z: w.bomb.z, site: w.bomb.site,
        T: w.alive('T').length, CT: w.alive('CT').length };
      if (!plant.CT) start = null;
    }
    if (!plant) continue;
    if (start === undefined && w.alive('CT').some((p) => Math.hypot(p.x - plant.x, p.y - plant.y) < AT_BOMB)) start = w.t - plant.t;
    for (const p of w.players) {
      if (p.team !== 'CT') continue;
      const o = open.get(p.pid);
      if (p.defusing && !o) open.set(p.pid, { t0: w.t, left: plant.t + w.rules.c4Timer - w.t, kit: !!p.has_defuser });
      else if (!p.defusing && o) {
        open.delete(p.pid);
        const kind = w.bomb.state === 'defused' ? 'done' : !p.alive ? 'died' : w.bomb.state !== 'planted' || w.over ? 'end' : w.t - o.t0 < TAP_S ? 'tap' : 'released';
        att.push({ ...o, kind, dur: w.t - o.t0 });
      }
    }
  }
  for (const [pid, o] of open) att.push({ ...o, kind: w.bomb.state === 'defused' ? 'done' : 'end', dur: w.t - o.t0 });
  if (rec) agg.add(rec.finish());
  if (mrec) moveRecs.push(mrec.finish());
  // deaths after the plant, grenade detonations after the plant (by the thrower's side) and the Ts at the explosion
  const ev = w.events || [];
  let tdist = [];
  if (w.bomb.state === 'exploded' && plant) tdist = w.players.filter((p) => p.team === 'T' && p.alive).map((p) => Math.hypot(p.x - plant.x, p.y - plant.y));
  const postDeaths = { T: 0, CT: 0 };
  for (const e of ev) {
    if (e.type === 'kill' && plant && e.t >= plant.t) { const v = w.byPid.get(e.pid); if (v) postDeaths[v.team]++; }
    if (['smoke', 'flash', 'he', 'molotov'].includes(e.type) && plant && e.t >= plant.t) throws.push({ side: w.byPid.get(e.pid)?.team, kind: e.type });
  }
  // the CT brain's retake state (post-plant layer diagnostics; absent in a 'before' checkout)
  const CB = (w.brainList || []).find((b) => b.team === 'CT');
  const RT = CB && CB.plan && CB.plan.retake;
  const diag = RT ? { save: !!RT.save, p_save: RT.pSave != null ? Math.round(RT.pSave * 1000) / 1000 : null, going: RT.going ? RT.going.size : null,
    approach: CB.pp ? CB.pp.stats.approach.length : null } : null;
  res.push({ seed: seed0 + i, winner: w.winner, reason: w.reason, plant: plant ? { t: plant.t - w.t0, site: plant.site, T: plant.T, CT: plant.CT } : null,
    start, att, tdist, postDeaths, throws, diag });
  if (!argv.includes('--quiet')) console.log(`round ${i + 1}/${rounds} seed ${seed0 + i}: ${w.winner} ${w.reason} plant ${plant ? (plant.t - w.t0).toFixed(1) : '-'} start ${start != null ? start.toFixed(1) : start} defuse ${att.map((a) => a.kind).join(',')}`);
}

const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const q = (a, qs = [10, 25, 50, 75, 90]) => {
  const v = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  return qs.map((k) => { const pos = (v.length - 1) * k / 100, lo = Math.floor(pos), hi = Math.ceil(pos); return Math.round((v[lo] + (v[hi] - v[lo]) * (pos - lo)) * 10) / 10; });
};
const P = res.filter((r) => r.plant);
const nP = Math.max(1, P.length);
const withCT = P.filter((r) => r.plant.CT > 0);
const att = P.flatMap((r) => r.att);
const th = {};
for (const r of P) for (const t of r.throws) { const k = `${t.side} ${t.kind}`; th[k] = (th[k] || 0) + 1; }
const summary = {
  kind: 'cs2bot-postplant-check', root, scenario, seed: seed0, rounds,
  reasons: Object.fromEntries([...new Set(res.map((r) => r.reason))].map((k) => [k, r3(res.filter((r) => r.reason === k).length / res.length)])),
  plant_rate: r3(P.length / res.length), plant_t: q(P.map((r) => r.plant.t)),
  alive_at_plant: { T: r3(P.reduce((s, r) => s + r.plant.T, 0) / nP), CT: r3(P.reduce((s, r) => s + r.plant.CT, 0) / nP) },
  deaths_after_plant: { T: r3(P.reduce((s, r) => s + r.postDeaths.T, 0) / nP), CT: r3(P.reduce((s, r) => s + r.postDeaths.CT, 0) / nP) },
  retake_start: { ct_in_at_plant: r3(withCT.filter((r) => r.start != null && r.start <= 0.25).length / Math.max(1, withCT.length)),
    never: r3(withCT.filter((r) => r.start == null).length / Math.max(1, withCT.length)),
    started_later: r3(withCT.filter((r) => r.start != null && r.start > 0.25).length / Math.max(1, withCT.length)),
    s_after_plant: q(withCT.filter((r) => r.start != null && r.start > 0.25).map((r) => r.start)) },
  defused_share: r3(P.filter((r) => r.reason === 'bomb_defused').length / nP),
  attempts_per_round: r3(att.length / nP), taps_per_round: r3(att.filter((a) => a.kind === 'tap').length / nP),
  attempt_kinds: Object.fromEntries([...new Set(att.map((a) => a.kind))].map((k) => [k, att.filter((a) => a.kind === k).length])),
  left_at_defuse_start: q(att.filter((a) => a.kind === 'done').map((a) => a.left)),
  t_dist_at_explosion: q(P.flatMap((r) => r.tdist)),
  throws_per_planted_round: Object.fromEntries(Object.entries(th).sort().map(([k, v]) => [k, r3(v / nP)])),
  team_save_share: (() => { const d = withCT.filter((r) => r.diag); return d.length ? r3(d.filter((r) => r.diag.save).length / d.length) : null; })(),
  rounds_list: res.map((r) => ({ seed: r.seed, winner: r.winner, reason: r.reason, plant: r.plant, start: r.start, diag: r.diag,
    att: r.att.map((a) => ({ kind: a.kind, left: r3(a.left), kit: a.kit, dur: r3(a.dur) })) })),
};
const F = pro.full_buy;
const f = (a) => (a ? a.join(' / ') : '-');
console.log(`\n${scenario}: ${rounds} rounds (seeds ${seed0}-${seed0 + rounds - 1}), root ${root}; pro = full-buy planted rounds`);
console.log(`reasons ${JSON.stringify(summary.reasons)}  plant rate ${summary.plant_rate}  plant t ${f(summary.plant_t)}`);
console.log(`alive at the plant T / CT       ${summary.alive_at_plant.T} / ${summary.alive_at_plant.CT}   pro ${F.alive_at_plant.T} / ${F.alive_at_plant.CT}`);
console.log(`deaths after the plant T / CT   ${summary.deaths_after_plant.T} / ${summary.deaths_after_plant.CT} per planted round   pro ${F.deaths_after_plant.T} / ${F.deaths_after_plant.CT}`);
console.log(`retake start: in at plant ${summary.retake_start.ct_in_at_plant}, never ${summary.retake_start.never}, later ${summary.retake_start.started_later} (${f(summary.retake_start.s_after_plant)} s)   pro ${F.retake_start.ct_in_at_plant}, ${F.retake_start.never}, ${F.retake_start.started_later} (${f(F.retake_start.s_after_plant)} s)`);
console.log(`CT team saves (retake.json) in ${summary.team_save_share} of the planted rounds with a CT alive`);
console.log(`defused / planted ${summary.defused_share}  attempts ${summary.attempts_per_round}  taps ${summary.taps_per_round} per planted round   pro ${F.defused_share}, ${F.attempts_per_round}, ${F.taps_per_round}`);
console.log(`left at the defuse start ${f(summary.left_at_defuse_start)}   pro ${f(F.left_at_defuse_start)}`);
console.log(`T distance at the explosion ${f(summary.t_dist_at_explosion)}   pro ${f(F.t_dist_at_explosion)}`);
console.log(`throws per planted round ${JSON.stringify(summary.throws_per_planted_round)}`);
if (out) { await fs.writeFile(resolve(out), JSON.stringify(summary)); console.log(`wrote ${out}`); }
if (agg) {
  const S = agg.summary({ created: new Date().toISOString().slice(0, 10), scenario, brains: { T: 'rules', CT: 'rules' }, seed: seed0, smoke_model: null, perf: null });
  S.reference = REC.proReference(sim.ctx.combat, sim.ctx.proRef, sim.scenario.reference || 'all', sim.ctx.utility, sim.ctx.behaviour, sim.ctx.aim);
  if (moveRecs.length) { S.movement = MOV.movementSummary(moveRecs, sim.ctx.nav); S.reference.movement = MOV.movementReference(sim.ctx.movement); }
  await fs.writeFile(resolve(summaryOut), JSON.stringify(S));
  console.log(`wrote ${summaryOut}`);
}
