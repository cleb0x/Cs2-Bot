// Headless simulator runner: many rounds of a scenario -> a compact summary for the scorecard (docs/SIM.md).
//   node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --brainT rules --brainCT rules --seed 1 \
//        --out web/data/sim/sim_rules.json [--no-labels] [--quiet]
// Round i uses seed + i. Prints outcome stats next to the pro reference numbers.
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSim, makeFileFetch } from '../web/js/sim/index.js';
import { attachRecorder, Aggregator, proReference } from '../web/js/sim/recorder.js';
import { attachMoveRecorder, movementSummary, movementReference } from '../web/js/sim/movestats.js';
import { attachCtMetrics, ctPlanSummary } from '../web/js/sim/ctmetrics.js';
import { attachPostplantMetrics, postplantSummary } from '../web/js/sim/ppmetrics.js';   // [postplant]

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const flag = (k) => argv.includes('--' + k);
const scenario = arg('scenario', 'full_round_rifles');
const rounds = +arg('rounds', 10);
const seed0 = +arg('seed', 1);
const brainT = arg('brainT', 'rules'), brainCT = arg('brainCT', 'rules');
const out = arg('out', null);
const quiet = flag('quiet');

const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
// measured movement / view / grenade-reaction parameters (cs2bot/stats/build_behaviour.py): the bodies read their
// grenade reactions from it (body.js falls back to the same numbers) and the summary's reference block shows it
if (!sim.ctx.behaviour) { try { sim.ctx.behaviour = JSON.parse(await fs.readFile(resolve(root, 'web/data/stats/behaviour.json'), 'utf8')); } catch { sim.ctx.behaviour = null; } }
// ablation of the measured gait: --gait-off walk,crouch,corners,peek,afterKill; --no-gait runs the bodies as without
// movement.json (the code before the gait), still recorded with the movement statistics (docs/SIM.md "Movement")
for (const k of (arg('gait-off', '') || '').split(',').filter(Boolean)) if (sim.ctx.gait) sim.ctx.gait.on[k] = false;
if (flag('no-gait')) sim.ctx.gait = null;
await sim.setBrain('T', brainT);
await sim.setBrain('CT', brainCT);
const agg = new Aggregator(sim.ctx);
let ticks = 0, simMs = 0;
const wall0 = performance.now();
let decideMs = 0, decideN = 0;
const moveRecs = [];
const ctRecs = [], ctThrows = [];
const ppRecs = [];   // [postplant]
for (let i = 0; i < rounds; i++) {
  await sim.loadScenarioByName(scenario, { seed: seed0 + i });
  const rec = attachRecorder(sim.world, { labels: !flag('no-labels') });
  const mrec = flag('no-movement') ? null : attachMoveRecorder(sim.world, sim.ctx.movement);
  const crec = attachCtMetrics(sim.world);
  const prec = attachPostplantMetrics(sim.world);   // [postplant]
  const t0 = performance.now();
  sim.run();
  simMs += performance.now() - t0;
  ticks += sim.world.tick;
  for (const b of sim.world.brainList) if (b.ms) { decideMs += b.ms.total; decideN += b.ms.n; }
  const r = rec.finish();
  agg.add(r);
  if (mrec) moveRecs.push(mrec.finish());
  ppRecs.push(prec.finish());   // [postplant]
  if (crec) {
    ctRecs.push(crec.finish());
    const th = {};
    for (const b of sim.world.brainList) if (b.util && b.util.stats) th[b.team] = b.util.stats.reactive_def;
    ctThrows.push(th);
  }
  if (!quiet) console.log(`round ${i + 1}/${rounds} seed ${seed0 + i}: ${r.winner} ${r.reason} ${r.duration.toFixed(1)} s` + (r.plant_site ? ` plant ${r.plant_site} @ ${r.plant_t.toFixed(1)}` : '') + `, ${r.kills.length} kills`);
}
const wall = (performance.now() - wall0) / 1000;
const summary = agg.summary({
  created: new Date().toISOString().slice(0, 10), scenario, brains: { T: brainT, CT: brainCT }, seed: seed0,
  smoke_model: brainT === 'learned' || brainCT === 'learned' ? !!(sim.ctx.brainModel && sim.ctx.brainModel.smoke) : null,
  perf: { ticks, ms_per_tick: Math.round(simMs / ticks * 1000) / 1000, wall_s: Math.round(wall * 10) / 10,
    decide_ms: decideN ? Math.round(decideMs / decideN * 100) / 100 : null, note: 'ms_per_tick includes the recorder (LOS for intent labels at 8 Hz)' },
});
summary.reference = proReference(sim.ctx.combat, sim.ctx.proRef, sim.scenario.reference || 'all', sim.ctx.utility, sim.ctx.behaviour, sim.ctx.aim);
if (moveRecs.length) {
  summary.movement = movementSummary(moveRecs, sim.ctx.nav);
  // the validation targets of the scenario's reference group (movement.json groups; the fits stay those of all rounds)
  const MV = sim.ctx.movement, grp = summary.reference.group, mg = grp && grp !== 'all' && MV && MV.groups && MV.groups[grp];
  summary.reference.movement = movementReference(mg ? { ...MV, ...mg } : MV);
  if (summary.reference.movement) summary.reference.movement.group = mg ? grp : 'all';
  summary.reference.groups_used.movement = mg ? grp : 'all';
}
if (ctRecs.length) {
  summary.ct_plans = ctPlanSummary(ctRecs, ctThrows);
  const V = sim.ctx.ctplans.doc;
  const full = (summary.reference.group === 'full_buy' && V.validation.full_buy);
  summary.reference.ct_plans = { ...(full ? V.validation.full_buy : V.validation.all), reactive_throws_per_round: full ? V.throws.per_round_full_buy : V.throws.per_round,
    source: `web/data/stats/ctplans.json (40 matches, ${full ? 'rounds where both teams bought fully' : 'all rounds'})` };
  summary.reference.groups_used.ct_plans = full ? 'full_buy' : 'all';
}
// [postplant] post-plant targets (docs/SIM.md "Post-plant, retake and defuse"; pro: postplant.json, same definitions)
if (ppRecs.length && sim.ctx.postplant) {
  summary.postplant = postplantSummary(ppRecs);
  const full = summary.reference.group === 'full_buy';
  const { samples, ...pro } = sim.ctx.postplant.doc.pro[full ? 'full_buy' : 'all'];
  summary.reference.postplant = { ...pro, source: `web/data/stats/postplant.json (40 matches, planted rounds${full ? ' where both teams bought fully' : ''})` };
  summary.reference.groups_used.postplant = full ? 'full_buy' : 'all';
}
if (out) {
  const p = resolve(root, out);
  await fs.mkdir(dirname(p), { recursive: true });
  const s = JSON.stringify(summary);
  await fs.writeFile(p, s);
  console.log(`wrote ${out} (${(s.length / 1e6).toFixed(2)} MB)`);
}
const o = summary.outcomes, ref = summary.reference.outcomes;
const pct = (v) => (v == null ? '  -  ' : (v * 100).toFixed(1).padStart(5) + '%');
console.log(`\n${scenario}: ${rounds} rounds, T=${brainT} CT=${brainCT}, ${summary.perf.ms_per_tick} ms/tick, wall ${summary.perf.wall_s} s`);
console.log(`                 sim      pro (${summary.reference.group})`);
console.log(`T win          ${pct(o.t_win)}   ${pct(ref.t_win)}`);
console.log(`plant rate     ${pct(o.plant_rate)}   ${pct(ref.plant_rate)}`);
console.log(`site A share   ${pct(o.site_split.A)}   ${pct(ref.site_split.A)}`);
console.log(`duration mean  ${String(o.duration.mean).padStart(6)}   ${ref.duration.mean}   (p50 ${o.duration.p50} vs ${ref.duration.p50})`);
console.log(`plant t p50    ${String(o.plant_t.p50).padStart(6)}   ${ref.plant_t.p50}`);
for (const k of ['ct_killed', 't_killed', 'bomb_exploded', 'bomb_defused', 'time_ran_out']) console.log(`${k.padEnd(14)} ${pct(o.reasons[k] || 0)}   ${pct(ref.reasons[k])}`);
const dr = summary.deaths_per_round, rd = summary.reference.deaths_per_round;
console.log(`deaths/round pre-plant T ${dr.pre_plant.T} CT ${dr.pre_plant.CT}, post T ${dr.post_plant.T} CT ${dr.post_plant.CT}` + (rd ? ` (pro pre T ${rd.pre_plant.T} CT ${rd.pre_plant.CT}, post T ${rd.post_plant.T} CT ${rd.post_plant.CT})` : ''));
console.log(`kills/round ${o.kills_per_round}; reaction p50 ${summary.reaction_ms.p50} ms (pro ${summary.reference.reaction_ms.p50}); already aimed ${pct(summary.time_to_aim_ms.share_already_aimed_at_appearance)} (pro ${pct(summary.reference.share_already_aimed)})`);
console.log(`time to aim p50 ${summary.time_to_aim_ms.quantiles_when_not_already_aimed.p50} ms (pro ${summary.reference.time_to_aim_ms.p50}); counter-strafe ${pct(summary.counter_strafe.share_under_34pct_max_speed)} (pro ${pct(summary.reference.counter_strafe)})`);
console.log(`shots/kill ${summary.shots_per_kill}; hs rifle ${summary.hs_rate.rifle ? pct(summary.hs_rate.rifle.rate) : '-'} (pro ${pct(summary.reference.hs_rate.rifle)}); kill dist p50 ${summary.engagement_dist.kills.p50}`);
if (summary.burst.rifle) console.log(`rifle pulls tap/burst/spray ${pct(summary.burst.rifle.overall.tap)} ${pct(summary.burst.rifle.overall.burst)} ${pct(summary.burst.rifle.overall.spray)} (pro ${pct(summary.reference.burst_rifle_overall.tap)} ${pct(summary.reference.burst_rifle_overall.burst)} ${pct(summary.reference.burst_rifle_overall.spray)})`);
console.log(`duels still vs moving ${summary.duels.by_motion.me_still__opp_moving.p_win} (pro ${summary.reference.duels_by_motion.me_still__opp_moving.p_win}), n ${summary.duels.n_engagements}`);
console.log(`stuck episodes ${summary.stuck.episodes} (${summary.stuck.seconds} s) ${JSON.stringify(summary.stuck.where.slice(0, 8))}`);
console.log('intents labelled', JSON.stringify(summary.intents.labelled));
console.log('intents declared', JSON.stringify(summary.intents.declared));
console.log('pro labelled    ', JSON.stringify(summary.reference.intents_labelled));
if (summary.utility) {
  const u = summary.utility, ru = summary.reference.utility;
  for (const s of ['T', 'CT']) console.log(`grenades/round ${s.padEnd(2)} ${JSON.stringify(u.per_round[s])}` + (ru ? ` (pro ${JSON.stringify(ru.per_round[s])})` : ''));
  console.log(`enemies blinded/flash ${JSON.stringify(u.enemies_blinded_per_flash)} team ${JSON.stringify(u.teammates_blinded_per_flash)}; enemy blind p50 ${u.enemy_blind_s.p50} s` + (ru ? ` (pro ${JSON.stringify(ru.enemies_blinded_per_flash)} team ${JSON.stringify(ru.teammates_blinded_per_flash)}, p50 ${JSON.stringify(ru.enemy_blind_s.p50)})` : ''));
  console.log(`HE dmg/round ${JSON.stringify(u.he_enemy_damage_per_round)}, fire dmg/round ${JSON.stringify(u.fire_enemy_damage_per_round)}` + (ru ? ` (pro ${JSON.stringify(ru.he_enemy_damage_per_round)}, ${JSON.stringify(ru.fire_enemy_damage_per_round)})` : ''));
}
if (summary.ct_plans) {
  const c = summary.ct_plans, rc = summary.reference.ct_plans;
  const q = (x) => (x ? `${x.p25}/${x.p50}/${x.p75}` : '-');
  console.log(`CT rotations/round ${c.rotations_per_round} (pro ${rc.rotations_per_round}), rounds with one ${c.rounds_with_rotation} (pro ${rc.rounds_with_rotation}); start p25/50/75 ${q(c.rotation_start_s)} (pro ${q(rc.rotation_start_s)}) s; after first info ${q(c.rotation_after_first_info_s)} (pro ${q(rc.rotation_after_first_info_s)}) s`);
  for (const s of ['T', 'CT']) console.log(`reactive throws/round ${s.padEnd(2)} ${JSON.stringify(c.reactive_throws_per_round[s])} (pro ${JSON.stringify(rc.reactive_throws_per_round[s])})`);
}
if (summary.behaviour) {
  const b = summary.behaviour, rb = summary.reference.behaviour || {};
  const m = b.motion, rm = rb.motion || {};
  const v = (x, y, d = 3) => `${x == null ? '-' : +x.toFixed(d)} (pro ${y == null ? '-' : +y.toFixed(d)})`;
  console.log(`still ${v(m.still_share, rm.still_share)}; calm view still ${v(m.view_still_share_calm, rm.view_still_share_calm)}; yaw p90 ${v(m.yaw_speed_calm_dps.p90, rm.yaw_speed_calm_dps?.p90, 1)} deg/s; yaw reversals/s ${v(m.yaw_reversals_per_s_calm, rm.yaw_reversals_per_s_calm)}`);
  console.log(`slow path/net p90 ${v(m.slow_path_over_net.p90, rm.slow_path_over_net?.p90, 2)}, share > 2 ${v(m.slow_path_over_net.share_over_2, rm.slow_path_over_net?.share_over_2)}; move reversals/moving s ${v(m.move_reversals_per_moving_s, rm.move_reversals_per_moving_s)}`);
  console.log(`big turns/min ${v(m.big_turns_per_min, rm.big_turns_per_min, 2)}, unexplained ${v(m.unexplained_big_turns_per_min, rm.unexplained_big_turns_per_min, 2)}; wall < 150 u ${v(m.wall_150_share, rm.wall_150_share)}, still ${v(m.wall_150_share_still, rm.wall_150_share_still)}`);
  console.log('big-turn causes', JSON.stringify(m.big_turn_causes), '\n  pro          ', JSON.stringify(rm.big_turn_causes || null));
  const f = b.flash, rf = rb.flash || {};
  console.log(`flash turned away (LOS to the pop): team ${v(f.turned_away_share.team.share, rf.turned_away_share?.team?.share)} n ${f.turned_away_share.team.n}, enemy ${v(f.turned_away_share.enemy.share, rf.turned_away_share?.enemy?.share)} n ${f.turned_away_share.enemy.n}`);
  const cv = (c) => c.map((q) => `${q.bin}: ${q.turned == null ? '-' : q.turned.toFixed(2)} (${q.n})`).join(', ');
  console.log(`turned away by visible time: ${cv(f.turn_curve.all)}\n  pro                         ${rf.turn_curve ? cv(rf.turn_curve.all) : '-'}`);
  const th = f.thrower || {}, rth = rf.thrower || {};
  console.log(`thrower turned away from his own flash (LOS) ${v(th.turned_share, rth.turned_share)} n ${th.n}; thrower blinded per flash ${JSON.stringify(summary.utility?.self_blinded_per_flash ?? null)} (pro ${JSON.stringify(rf.blinded_per_flash?.self ?? null)})`);
  console.log(`turn ends ${v(f.theta_after_turn_deg.p50, rf.theta_after_turn_deg?.p50, 0)} deg off the pop, turn back after pop p50 ${v(f.turn_back_after_pop_s.p50, rf.turn_back_after_pop_s?.p50)} s, blind p50 not turned ${v(f.blind_s.not_turned.p50, rf.blind_s?.not_turned?.p50, 2)} turned ${v(f.blind_s.turned.p50, rf.blind_s?.turned?.p50, 2)}`);
  for (const k of ['molotov', 'he']) {
    const d = b.dodge[k], rd = (rb.dodge || {})[k] || {};
    console.log(`${k} out of reach by visible time: ${cv(d.out_share_by_vis)}\n  pro ${rb.dodge ? cv(rd.out_share_by_vis) : '-'}`);
    console.log(`  in reach at the release: moving ${v(d.moving_share, rd.moving_share)}; out of reach if moving ${v(d.out_share_moving, rd.out_share_moving)}, if still ${v(d.out_share_still, rd.out_share_still)}`);
  }
}
