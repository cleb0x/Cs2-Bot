// Plan-aware decisions: the targets of docs/SIM.md "Rule brain: measured decisions" (plan inputs, gate, commitment)
// against the pros, brain-agnostic so that `--root` can run another checkout (the 'before' code).
//   node tools/plan_decisions_check.mjs --rounds 150 --seed 1 [--scenario full_round_rifles] [--root <checkout>]
//        [--out check.json] [--summary-out runner.json] [--decisions other_decisions.json] [--quiet]
// Per round (seed + i, as tools/simulate.mjs):
//   - the runner summary of the same rounds (tools/simulate.mjs --no-labels format, with the labelled intents);
//   - T plan: the team's release (tplan.js P.commitAt) and first entry onto the target site (build_tplans commit), the
//     entry delay after the release and after the planned entry (P.arrive at the release), releases without an entry;
//   - CT rotations: starts (ctplan.js stats.rotations) and their end with the ctplans.json event definition (reached
//     the target site, path distance < r_at, within win_s; died on the way; neither);
//   - the plan phase of every living player at 4 Hz (T: default / left / entered / planted / save; CT: rotating /
//     not / planted), whether he is in contact by the FORMER hand-set gate (decide.js features with the former
//     thresholds, so 'before' and 'after' are compared on one definition, the pro samples' `contact` flag), his
//     picked intent and decision mode, and his labelled intent (pro label rules, recorder.js labelIntents, 4 Hz);
//   - round-end reasons, plants, deaths before / after the plant per side, trades within 5 s, kills per round;
//   - the rule brain's own cost (ms per tick of RuleBrain.tick);
//   - with the CT plan layer's ctmetrics.js: rotations by the pros' event definition (also in the runner summary).
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const root = resolve(arg('root', here));
const rounds = +arg('rounds', 50), seed0 = +arg('seed', 1), scenario = arg('scenario', 'full_round_rifles');
const out = arg('out', null), summaryOut = arg('summary-out', null), quiet = argv.includes('--quiet');
const imp = (p) => import(pathToFileURL(resolve(root, p)).href);
const { createSim, makeFileFetch } = await imp('web/js/sim/index.js');
const REC = await imp('web/js/sim/recorder.js');
let MOV = null; try { MOV = await imp('web/js/sim/movestats.js'); } catch { MOV = null; }
// the CT plan layer's metrics recorder (ctplans.json definitions: rotations as pros' events), as tools/simulate.mjs
let CTM = null; try { CTM = await imp('web/js/sim/ctmetrics.js'); } catch { CTM = null; }
// the contact definition of the comparison and the label rules come from THIS checkout (one definition for both runs)
const DEC = await import(pathToFileURL(resolve(here, 'web/js/sim/decide.js')).href);
const { labelIntents } = await import(pathToFileURL(resolve(here, 'web/js/sim/recorder.js')).href);
const { onSite } = await import(pathToFileURL(resolve(here, 'web/js/sim/tplan.js')).href);
const FORMER_GATE = { age_s: 4.0, dist: 1600.0, hurt_s: 2.0, mate_death_s: 2.5, mate_death_dist: 1000.0 };

// --decisions file.json runs another export of the decision model (e.g. a gate variant)
const decisionsFile = arg('decisions', null);
const decisions = decisionsFile ? JSON.parse(await fs.readFile(resolve(decisionsFile), 'utf8')) : undefined;
const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)), decisions });
try { sim.ctx.behaviour = sim.ctx.behaviour || JSON.parse(await fs.readFile(resolve(root, 'web/data/stats/behaviour.json'), 'utf8')); } catch { /* optional */ }
await sim.setBrain('T', 'rules'); await sim.setBrain('CT', 'rules');
const mine = JSON.parse(await fs.readFile(resolve(here, 'web/data/brain/decisions.json'), 'utf8'));
const weapons = JSON.parse(await fs.readFile(resolve(here, 'web/assets/weapons.json'), 'utf8'));
const G = DEC.makeDecider({ ...mine, contact: FORMER_GATE }, { weapons });
const ctDoc = JSON.parse(await fs.readFile(resolve(here, 'web/data/stats/ctplans.json'), 'utf8'));
const ROT = ctDoc.rotation.definition;
const fields = sim.ctx.ctplans && sim.ctx.ctplans.fields;
if (!fields) throw new Error('plan_decisions_check: the checkout has no CT plan layer (ctx.ctplans.fields)');
const agg = new REC.Aggregator(sim.ctx);
const moveRecs = [], ctRecs = [], ctThrows = [];
const INT = DEC.INTENTS;

const res = [];
const samples = [];          // [phase, contact, mode, pick, label] per 4 Hz player sample (labels joined below)
let brainMs = 0, ticks = 0;
const wall0 = performance.now();
for (let i = 0; i < rounds; i++) {
  await sim.loadScenarioByName(scenario, { seed: seed0 + i });
  const w = sim.world;
  const rec = REC.attachRecorder(w, { labels: true });
  const mrec = MOV ? MOV.attachMoveRecorder(w, sim.ctx.movement) : null;
  const crec = CTM ? CTM.attachCtMetrics(w) : null;
  const recent = new DEC.RecentEvents(w, G.M.recent);
  const team = new Map(w.players.map((p) => [p.pid, p.team]));
  const kills = [];
  const off = sim.on('event', (ev) => { if (ev.type === 'kill') kills.push({ t: ev.t, victim: ev.pid, attacker: ev.attacker }); });
  const bT = w.brainList.find((b) => b.team === 'T'), bC = w.brainList.find((b) => b.team === 'CT');
  // time the rule brains
  for (const b of [bT, bC]) {
    if (!b || b._timed) continue;
    const f = b.tick.bind(b);
    b.tick = (...a) => { const t0 = performance.now(); const r = f(...a); brainMs += performance.now() - t0; return r; };
    b._timed = true;
  }
  const rot = [];            // { pid, site, t, end, how }
  let rotSeen = 0, release = null, arriveAtRelease = null, entry = null, plantT = null;
  // build_tplans.commit_of / tools/tplans_check.mjs: the first T on each site (16 Hz, before the plant), the last T death
  const siteEntry = { A: null, B: null };
  let lastTDeath = null;
  const tDead = new Set();
  const S = new Map();       // `${pid}:${tick}` -> sample index
  while (!w.over && w.t < 200) {
    sim.step(1); ticks++;
    const P = bT && bT.plan;
    if (P && P.commitAt != null && release == null) { release = P.commitAt; arriveAtRelease = P.arrive; }
    if (P && P.entered != null && entry == null) entry = { t: P.entered, site: P.site };
    if (w.bomb.state === 'planted' && plantT == null) plantT = w.bomb.planted_t ?? w.t;
    if (w.tick % 4 === 0) {
      for (const p of w.players) {
        if (p.team !== 'T') continue;
        if (!p.alive) { if (!tDead.has(p.pid)) { tDead.add(p.pid); lastTDeath = w.t; } continue; }
        if (plantT != null) continue;
        const s = onSite(w, p);
        if (s && siteEntry[s] == null) siteEntry[s] = w.t;
      }
    }
    const RS = bC && bC.ct && bC.ct.stats ? bC.ct.stats.rotations : [];
    for (; rotSeen < RS.length; rotSeen++) rot.push({ pid: RS[rotSeen].pid, site: RS[rotSeen].site, t: RS[rotSeen].t, end: null, how: null });
    for (const r of rot) {
      if (r.how) continue;
      const p = w.byPid.get(r.pid);
      if (!p.alive) { r.how = 'died'; r.end = w.t; continue; }
      if (fields[r.site][p.ai] < ROT.r_at) { r.how = 'reached'; r.end = w.t; continue; }
      if (w.t - r.t > ROT.win_s || plantT != null) { r.how = 'timeout'; r.end = w.t; }
    }
    if (w.tick % 16) continue;
    for (const p of w.players) {
      if (!p.alive) continue;
      const b = p.team === 'T' ? bT : bC;
      const m = b && b.minds ? b.minds.get(p.pid) : null;
      let phase;
      if (w.bomb.state === 'planted') phase = 'planted';
      else if (p.team === 'T') phase = !P ? 'none' : P.save ? 'save' : P.commitAt == null ? 'default' : P.entered == null ? 'left' : 'entered';
      else phase = rot.some((r) => r.pid === p.pid && !r.how) ? 'rotating' : 'setup';
      const f = G.features(w, w.memory[p.team], p.team, p, recent.of(p, p.team, w));
      S.set(`${p.pid}:${w.tick}`, samples.length);
      samples.push([p.team, phase, f.contact ? 1 : 0, m ? m.mode || 'legacy' : null, m ? m.intent : null, null,
        p.team === 'T' && P && P.site ? (onSite(w, p) === P.site ? 1 : 0) : 0, p.pid, w.tick, i]);
    }
  }
  // labels at 4 Hz (every 2nd 8 Hz frame) joined to the samples
  const lab = [];
  // frames are 8 Hz from tick 8; from the first frame on a 4 Hz sample tick (tick % 16 = 0) every 2nd one is labelled
  const f0 = rec.rec.frames.findIndex((f) => Math.round((f.t - w.t0) * 64) % 16 === 0);
  labelIntents(rec.rec.frames.slice(Math.max(0, f0)), w.events, { every: 2, out: lab });
  for (const L of lab) {
    const tick = Math.round((L.t - w.t0) * 64);
    const k = S.get(`${L.pid}:${tick}`);
    if (k != null) samples[k][5] = L.label;
  }
  agg.add(rec.finish());
  if (mrec) moveRecs.push(mrec.finish());
  let ctEv = null;
  if (crec) {
    ctEv = crec.finish();
    ctRecs.push(ctEv);
    const th = {};
    for (const b of w.brainList) if (b.util && b.util.stats) th[b.team] = b.util.stats.reactive_def;
    ctThrows.push(th);
  }
  off();
  let traded = { T: [0, 0], CT: [0, 0] }, before = { T: 0, CT: 0 }, after = { T: 0, CT: 0 };
  for (const k of kills) {
    const vt = team.get(k.victim);
    if (!vt) continue;
    if (plantT != null && k.t >= plantT) after[vt]++; else before[vt]++;
    traded[vt][0]++;
    if (k.attacker == null || team.get(k.attacker) === vt) continue;
    if (kills.find((q) => q.victim === k.attacker && q.t > k.t && q.t - k.t <= 5 && q.attacker != null && team.get(q.attacker) === vt)) traded[vt][1]++;
  }
  // the commit as build_tplans measures it: the entry onto the plant site, else the first entry; censored at the last T
  // death when every T died, else at the round end
  const first = ['A', 'B'].filter((k) => siteEntry[k] != null).sort((a, b) => siteEntry[a] - siteEntry[b])[0] || null;
  const pSite = plantT != null ? w.bomb.site : null;
  const commit = pSite ? (siteEntry[pSite] != null ? { site: pSite, t: siteEntry[pSite] } : null) : first ? { site: first, t: siteEntry[first] } : null;
  const allTDead = w.players.filter((p) => p.team === 'T').every((p) => !p.alive);
  const censor = allTDead && lastTDeath != null ? Math.min(w.t, lastTDeath) : w.t;
  res.push({ seed: seed0 + i, winner: w.winner, reason: w.reason, release, arrive: arriveAtRelease, entry, commit, censor, plant_t: plantT != null ? plantT - w.t0 : null,
    plant_site: w.bomb.state === 'planted' || plantT != null ? w.bomb.site : null, kills: kills.length, before, after, traded,
    rotations: rot.map((r) => ({ t: Math.round(r.t * 100) / 100, site: r.site, how: r.how || 'open', dur: r.end != null ? Math.round((r.end - r.t) * 100) / 100 : null })),
    rotation_events: ctEv ? ctEv.rotations.length : null });
  if (!quiet) console.log(`round ${i + 1}/${rounds} seed ${seed0 + i}: ${w.winner} ${w.reason} release ${release != null ? release.toFixed(1) : '-'} entry ${entry ? entry.t.toFixed(1) : '-'} plant ${plantT != null ? (plantT - w.t0).toFixed(1) : '-'} rotations ${rot.length} (${rot.filter((r) => r.how === 'reached').length} reached)`);
}

// ---------------------------------------------------------------- summary
const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const q = (a, qs = [10, 25, 50, 75, 90]) => {
  const v = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return { n: 0 };
  const o = {};
  for (const k of qs) { const pos = (v.length - 1) * k / 100, lo = Math.floor(pos), hi = Math.ceil(pos); o['p' + k] = Math.round((v[lo] + (v[hi] - v[lo]) * (pos - lo)) * 10) / 10; }
  o.n = v.length;
  return o;
};
const share = (arr, f) => r3(arr.filter(f).length / Math.max(1, arr.length));
const mix = (rows, col) => { const c = Object.fromEntries(INT.map((k) => [k, 0])); let n = 0; for (const r of rows) if (r[col]) { c[r[col]]++; n++; } return { n, ...Object.fromEntries(INT.map((k) => [k, r3(c[k] / Math.max(1, n))])) }; };
const byPhase = {};
for (const [side, phases] of [['T', ['default', 'left', 'entered', 'save']], ['CT', ['rotating', 'setup']]]) {
  for (const ph of phases) {
    const rows = samples.filter((s) => s[0] === side && s[1] === ph);
    const c = rows.filter((s) => s[2]);
    byPhase[`${side}_${ph}`] = { n: rows.length, contact_share: share(rows, (s) => s[2]), labelled_contact: mix(c, 5), labelled_no_contact: mix(rows.filter((s) => !s[2]), 5),
      picks_contact: mix(c.filter((s) => s[3] === 'measured'), 4), measured_share_contact: share(c, (s) => s[3] === 'measured'), measured_share_all: share(rows, (s) => s[3] === 'measured') };
  }
}
// label persistence in contact (0.25 s apart, both samples in contact by the former gate): the pros' 0.910 (val)
const rot = res.flatMap((r) => r.rotations);
const rel = res.filter((r) => r.release != null);
// Kaplan-Meier of the commit time (tools/tplans_check.mjs km: the pros' P(commit) 0.92 is this estimate)
function km(times, events) {
  const idx = times.map((t, i) => i).sort((a, b) => times[a] - times[b]);
  let S = 1; const kt = [], ks = [];
  for (let k = 0; k < idx.length;) {
    let j = k, d = 0;
    while (j < idx.length && times[idx[j]] === times[idx[k]]) { d += events[idx[j]] ? 1 : 0; j++; }
    if (d) { S *= 1 - d / (idx.length - k); kt.push(times[idx[k]]); ks.push(S); }
    k = j;
  }
  if (!kt.length) return { km: null, p_commit: 0 };
  const F = ks.map((x) => 1 - x), Fe = F[F.length - 1];
  const o = {};
  for (const qq of [10, 25, 50, 75, 90]) { const k = F.findIndex((f) => f / Fe >= qq / 100); o['p' + qq] = Math.round(kt[k] * 10) / 10; }
  return { km: o, p_commit: Math.round(Fe * 1000) / 1000 };
}
const KM = km(res.map((r) => (r.commit ? r.commit.t : r.censor)), res.map((r) => !!r.commit));
const reasons = {};
for (const r of res) reasons[r.reason] = (reasons[r.reason] || 0) + 1;
const sum = (f) => res.reduce((a, r) => a + f(r), 0);
const summary = {
  kind: 'cs2bot-plan-decisions-check', root, scenario, seed: seed0, rounds, wall_s: Math.round((performance.now() - wall0) / 100) / 10,
  rule_brain_ms_per_tick: r3(brainMs / Math.max(1, ticks)),
  outcomes: { t_win: share(res, (r) => r.winner === 'T'), plant_rate: share(res, (r) => r.plant_t != null), plant_t: q(res.map((r) => r.plant_t)),
    reasons: Object.fromEntries(Object.entries(reasons).map(([k, v]) => [k, r3(v / res.length)])), kills_per_round: r3(sum((r) => r.kills) / res.length),
    deaths_before_plant: { T: r3(sum((r) => r.before.T) / res.length), CT: r3(sum((r) => r.before.CT) / res.length) },
    deaths_after_plant: { T: r3(sum((r) => r.after.T) / res.length), CT: r3(sum((r) => r.after.CT) / res.length) },
    traded: { T: r3(sum((r) => r.traded.T[1]) / Math.max(1, sum((r) => r.traded.T[0]))), CT: r3(sum((r) => r.traded.CT[1]) / Math.max(1, sum((r) => r.traded.CT[0]))) } },
  t_plan: { released: share(res, (r) => r.release != null), entered: share(res, (r) => r.entry != null), commit_share: share(res, (r) => r.entry != null),
    commit_observed: share(res, (r) => !!r.commit), commit_km: KM.km, commit_km_p: KM.p_commit,
    released_no_entry: rel.filter((r) => r.entry == null).length,
    entry_after_release: q(rel.filter((r) => r.entry).map((r) => r.entry.t - r.release)),
    entry_after_planned: q(rel.filter((r) => r.entry).map((r) => r.entry.t - r.arrive)),
    entry_t: q(res.filter((r) => r.entry).map((r) => r.entry.t)), release_t: q(rel.map((r) => r.release)),
    timeouts_after_release_no_entry: res.filter((r) => r.reason === 'time_ran_out' && r.release != null && r.entry == null).length,
    timeouts_after_entry_no_plant: res.filter((r) => r.reason === 'time_ran_out' && r.entry != null && r.plant_t == null).length,
    timeouts_no_release: res.filter((r) => r.reason === 'time_ran_out' && r.release == null).length },
  ct_rotations: { started_per_round: r3(rot.length / res.length), reached_per_round: r3(rot.filter((r) => r.how === 'reached').length / res.length),
    reached_share: share(rot, (r) => r.how === 'reached'), died_share: share(rot, (r) => r.how === 'died'), rounds_with_reached: share(res, (r) => r.rotations.some((x) => x.how === 'reached')),
    reach_time: q(rot.filter((r) => r.how === 'reached').map((r) => r.dur)),
    // rotations by the pros' event definition (ctmetrics.js: left a station, reached the site or died on the way)
    events_per_round: ctRecs.length ? r3(sum((r) => r.rotation_events || 0) / res.length) : null },
  by_phase: byPhase,
  rounds_list: res,
};
// label persistence: the same player's labels 0.25 s apart, both samples in contact (former gate): pros 0.910 (val)
{
  const key = new Map(samples.map((s, k) => [`${s[9]}:${s[7]}:${s[8]}`, k]));
  let same = 0, n = 0;
  for (const s of samples) {
    if (!s[2] || !s[5]) continue;
    const k = key.get(`${s[9]}:${s[7]}:${s[8] - 16}`);
    if (k == null || !samples[k][2] || !samples[k][5]) continue;
    n++; if (samples[k][5] === s[5]) same++;
  }
  summary.label_same_next_contact = { n, share: r3(same / Math.max(1, n)) };
}
if (out) { await fs.mkdir(dirname(resolve(out)), { recursive: true }); await fs.writeFile(resolve(out), JSON.stringify(summary)); }
const S2 = agg.summary({ created: new Date().toISOString().slice(0, 10), scenario, brains: { T: 'rules', CT: 'rules' }, seed: seed0, smoke_model: null, perf: null });
S2.reference = REC.proReference(sim.ctx.combat, sim.ctx.proRef, sim.scenario.reference || 'all', sim.ctx.utility, sim.ctx.behaviour, sim.ctx.aim);
if (moveRecs.length) { S2.movement = MOV.movementSummary(moveRecs, sim.ctx.nav); S2.reference.movement = MOV.movementReference(sim.ctx.movement); }
if (ctRecs.length) {
  S2.ct_plans = CTM.ctPlanSummary(ctRecs, ctThrows);
  const V = sim.ctx.ctplans.doc;
  const full = S2.reference.group === 'full_buy' && V.validation.full_buy;
  S2.reference.ct_plans = { ...(full ? V.validation.full_buy : V.validation.all), reactive_throws_per_round: full ? V.throws.per_round_full_buy : V.throws.per_round,
    source: `web/data/stats/ctplans.json (40 matches, ${full ? 'rounds where both teams bought fully' : 'all rounds'})` };
}
if (summaryOut) { await fs.mkdir(dirname(resolve(summaryOut)), { recursive: true }); await fs.writeFile(resolve(summaryOut), JSON.stringify(S2)); }
const { rounds_list, ...brief } = summary;
console.log(JSON.stringify(brief, null, 1));
