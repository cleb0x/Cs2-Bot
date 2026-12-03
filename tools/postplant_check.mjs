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
//   the outcomes of the planted rounds with a CT alive next to the pros' reweighted to the bots' alive counts at the plant;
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

const PPM = await import(pathToFileURL(resolve(here, 'web/js/sim/ppmetrics.js')).href);
let CTM = null;
try { CTM = summaryOut ? await import(pathToFileURL(resolve(root, 'web/js/sim/ctmetrics.js')).href) : null; } catch { CTM = null; }
const ctRecs = [], ctThrows = [];
// the commit (tplans.json definition): the first T on a site (nav place BombsiteX inside the map.json outline)
function polyContains(poly, x, y) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const onSite = (w, p) => {
  const pl = w.nav.areas[p.ai] ? w.nav.areas[p.ai].place : '';
  for (const s of ['A', 'B']) if (pl === 'Bombsite' + s && polyContains(w.ctx.map.bombsites[s].poly, p.x, p.y)) return s;
  return null;
};
const res = [];
for (let i = 0; i < rounds; i++) {
  await sim.loadScenarioByName(scenario, { seed: seed0 + i });
  const w = sim.world;
  const rec = REC ? REC.attachRecorder(w, { labels: false }) : null;
  const mrec = MOV ? MOV.attachMoveRecorder(w, sim.ctx.movement) : null;
  const pp = PPM.attachPostplantMetrics(w);   // the same definitions as the pro measurement (ppmetrics.js)
  const crec = CTM ? CTM.attachCtMetrics(w) : null;
  let commit = null;
  while (!w.over && w.t < 200) {
    sim.step(1);
    if (commit || w.tick % 4 || w.bomb.state === 'planted') continue;
    for (const p of w.players) if (p.team === 'T' && p.alive) { const s = onSite(w, p); if (s) { commit = { site: s, t: w.t - (w.t0 || 0) }; break; } }
  }
  if (crec) {
    ctRecs.push(crec.finish());
    const th = {};
    for (const b of w.brainList) if (b.util && b.util.stats) th[b.team] = b.util.stats.reactive_def;
    ctThrows.push(th);
  }
  if (rec) agg.add(rec.finish());
  if (mrec) moveRecs.push(mrec.finish());
  const r = pp.finish();
  // the CT brain's retake state (post-plant layer diagnostics; absent in a 'before' checkout)
  const CB = (w.brainList || []).find((b) => b.team === 'CT');
  const RT = CB && CB.plan && CB.plan.retake;
  r.diag = RT ? { save: !!RT.save, p_save: RT.pSave != null ? Math.round(RT.pSave * 1000) / 1000 : null, going: RT.going ? RT.going.size : null,
    approach: CB.pp ? CB.pp.stats.approach.length : null } : null;
  r.seed = seed0 + i; r.winner = w.winner; r.commit = commit;
  res.push(r);
  if (!argv.includes('--quiet')) console.log(`round ${i + 1}/${rounds} seed ${seed0 + i}: ${w.winner} ${w.reason} plant ${r.plant ? r.plant.t.toFixed(1) : '-'} start ${r.start != null ? r.start.toFixed(1) : r.start} defuse ${r.att.map((a) => a.kind).join(',')}`);
}

const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const P = res.filter((r) => r.plant);
const withCT = P.filter((r) => r.plant.CT > 0);
const summary = {
  kind: 'cs2bot-postplant-check', root, scenario, seed: seed0, rounds,
  reasons: Object.fromEntries([...new Set(res.map((r) => r.reason))].map((k) => [k, r3(res.filter((r) => r.reason === k).length / res.length)])),
  plant_rate: r3(P.length / res.length), plant_t: PPM.quants(P.map((r) => r.plant.t)),
  ...PPM.postplantSummary(res),
  commit_share: r3(res.filter((r) => r.commit).length / res.length),
  team_save_share: (() => { const d = withCT.filter((r) => r.diag); return d.length ? r3(d.filter((r) => r.diag.save).length / d.length) : null; })(),
  reweighted: pro.full_buy.by_alive ? PPM.reweightedComparison(res, pro.full_buy.by_alive) : null,
  rounds_list: res.map((r) => ({ seed: r.seed, winner: r.winner, reason: r.reason, plant: r.plant, start: r.start, diag: r.diag, post: r.post, commit: r.commit,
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
if (summary.reweighted) {
  const RW = summary.reweighted;
  console.log(`planted rounds with a CT alive (${RW.rounds}), bots / pros reweighted to the bots' alive counts at the plant:`);
  console.log('  ' + Object.keys(RW.bots).map((k) => `${k} ${RW.bots[k]} / ${RW.pro_reweighted[k]}`).join('   '));
}
if (out) { await fs.writeFile(resolve(out), JSON.stringify(summary)); console.log(`wrote ${out}`); }
if (agg) {
  const S = agg.summary({ created: new Date().toISOString().slice(0, 10), scenario, brains: { T: 'rules', CT: 'rules' }, seed: seed0, smoke_model: null, perf: null });
  S.reference = REC.proReference(sim.ctx.combat, sim.ctx.proRef, sim.scenario.reference || 'all', sim.ctx.utility, sim.ctx.behaviour, sim.ctx.aim);
  if (moveRecs.length) { S.movement = MOV.movementSummary(moveRecs, sim.ctx.nav); S.reference.movement = MOV.movementReference(sim.ctx.movement); }
  if (ctRecs.length) S.ct_plans = CTM.ctPlanSummary(ctRecs, ctThrows);
  S.postplant = PPM.postplantSummary(res);
  await fs.writeFile(resolve(summaryOut), JSON.stringify(S));
  console.log(`wrote ${summaryOut}`);
}
