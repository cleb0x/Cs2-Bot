// T plan targets of the simulator against the pros (docs/SIM.md "T plans: copied from pro rounds").
//   node tools/tplans_check.mjs --rounds 300 --seed 1 [--scenario full_round_rifles] [--root <checkout>] [--out file.json]
//        [--summary-out runner.json]   (also the runner summary of tools/simulate.mjs --no-labels for the same rounds)
// Runs rounds with the rule brains and measures, with the definitions of cs2bot/stats/build_tplans.py (brain-agnostic,
// so `--root` can point at another checkout for a 'before' run):
//   commit: the first T on a site (nav place BombsiteX inside the map.json outline), its time (observed and Kaplan-Meier
//           with the rounds without one censored when the last T died or the round ended) and site, the site of the plant;
//   holds:  the Ts' 16 Hz positions before the plant: the share of time holding an area (movestats holdLocal), holds
//           (>= 1 s, merged within 150 u) per player before the commit and their durations with / without contact
//           (a T saw an enemy, or the player was hurt in the last 3 s);
// and prints them next to the pro numbers of web/data/stats/tplans.json (train; val + test).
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
const { holdLocal } = await import(pathToFileURL(resolve(here, 'web/js/sim/movestats.js')).href);
const pro = JSON.parse(await fs.readFile(resolve(here, 'web/data/stats/tplans.json'), 'utf8'));

const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
try { sim.ctx.behaviour = JSON.parse(await fs.readFile(resolve(root, 'web/data/stats/behaviour.json'), 'utf8')); } catch { sim.ctx.behaviour = null; }
await sim.setBrain('T', 'rules'); await sim.setBrain('CT', 'rules');
const agg = REC ? new REC.Aggregator(sim.ctx) : null;
const moveRecs = [];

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
const HOLD_MIN = 16, HOLD_R = 150;      // >= 1 s at 16 Hz; holds within 150 u merged (build_tplans.hold_runs)
function holdRuns(S) {
  const loc = holdLocal(S), runs = [];
  let a = -1;
  for (let i = 0; i <= S.length; i++) {
    if (i < S.length && loc[i]) { if (a < 0) a = i; continue; }
    if (a >= 0 && i - a >= HOLD_MIN) runs.push([a, i]);
    a = -1;
  }
  const med = (r, k) => { const v = S.slice(r[0], r[1]).map((q) => q[k]).sort((x, y) => x - y); return v[v.length >> 1]; };
  const outR = [];
  for (const r of runs) {
    const last = outR[outR.length - 1];
    if (last && Math.hypot(med(r, 'x') - med(last, 'x'), med(r, 'y') - med(last, 'y')) < HOLD_R) last[1] = r[1];
    else outR.push(r.slice());
  }
  return { loc, runs: outR };
}

const res = [];
for (let i = 0; i < rounds; i++) {
  await sim.loadScenarioByName(scenario, { seed: seed0 + i });
  const w = sim.world;
  const rec = REC ? REC.attachRecorder(w, { labels: false }) : null;
  const mrec = MOV ? MOV.attachMoveRecorder(w, sim.ctx.movement) : null;
  const S = new Map();               // pid -> 16 Hz samples before the plant
  const entry = { A: null, B: null };
  let plantT = null, plantSite = null, lastDeath = 0;
  const alive = [];                  // [T alive, CT alive] at every second of round time (scoreboard numbers)
  while (!w.over && w.t < 200) {
    sim.step(1);
    if (w.tick % 64 === 0) alive.push([w.alive('T').length, w.alive('CT').length]);
    if (w.tick % 4) continue;
    if (w.bomb.state === 'planted') { if (plantT == null) { plantT = w.bomb.planted_t ?? w.t; plantSite = w.bomb.site; } continue; }
    let teamSees = false;
    for (const p of w.players) if (p.team === 'T' && p.alive && (w.sees.get(p.pid) || new Set()).size) teamSees = true;
    for (const p of w.players) {
      if (p.team !== 'T' || !p.alive) continue;
      const body = w.bodies.get(p.pid);
      const hurt = !!(body && body.hurtBy && w.t - body.hurtBy.t < 3);
      if (!S.has(p.pid)) S.set(p.pid, []);
      S.get(p.pid).push({ t: w.t, x: p.x, y: p.y, c: teamSees || hurt });
      const s = onSite(w, p);
      if (s && entry[s] == null) entry[s] = w.t;
    }
    for (const p of w.players) if (p.team === 'T' && !p.alive && S.has(p.pid) && !S.get(p.pid).dead) { S.get(p.pid).dead = true; lastDeath = w.t; }
  }
  if (w.bomb.state === 'planted' && plantT == null) { plantT = w.bomb.planted_t; plantSite = w.bomb.site; }
  if (rec) agg.add(rec.finish());
  if (mrec) moveRecs.push(mrec.finish());
  // build_tplans.commit_of: the target site = the plant site (first entry onto it), else the first entry; censored
  // when the last T died, else at the round end
  const first = ['A', 'B'].filter((k) => entry[k] != null).sort((a, b) => entry[a] - entry[b])[0] || null;
  const commit = first ? { site: first, t: entry[first] } : null;
  const target = plantSite ? (entry[plantSite] != null ? { site: plantSite, t: entry[plantSite] } : null) : commit;
  const allDead = w.players.filter((p) => p.team === 'T').every((p) => !p.alive);
  const end = w.t;
  const censor = allDead ? Math.min(end, lastDeath || end) : end;
  let holdN = 0, holdT = 0;
  const durC = [], durN = [], nHolds = [];
  for (const [pid, s] of S) {
    if (s.length < 2) continue;
    const { loc, runs } = holdRuns(s);
    holdN += loc.filter(Boolean).length; holdT += loc.length;
    const tc = target ? target.t : Infinity;
    let n = 0;
    for (const [a, b] of runs) {
      if (s[a].t >= tc) continue;
      n++;
      const d = (b - a) / 16;
      (s.slice(a, b).some((q) => q.c) ? durC : durN).push(d);
    }
    nHolds.push(n);
  }
  const carrier = w.players.find((p) => p.team === 'T' && p.alive && p.has_bomb);
  const TP = w.brainList.find((b) => b.team === 'T')?.plan;   // the rule brain's plan (tplan.js: commitAt = the commit clock)
  const endState = { T: w.players.filter((p) => p.team === 'T' && p.alive).length, CT: w.players.filter((p) => p.team === 'CT' && p.alive).length,
    bomb: w.bomb.state, carrier_place: carrier ? w.nav.areas[carrier.ai]?.place ?? '' : null,
    on_site: w.players.filter((p) => p.team === 'T' && p.alive && onSite(w, p)).length };
  res.push({ seed: seed0 + i, winner: w.winner, reason: w.reason, commit: target, first_entry: commit, censor, end: endState, plant_t: plantT != null ? plantT - w.t0 : null,
    plant_site: plantSite, holdN, holdT, durC, durN, nHolds, alive: alive.map(([a, b]) => `${a}${b}`).join(''), plan: TP?.name ?? null,
    clock: TP && TP.commitAt != null ? Math.round(TP.commitAt * 100) / 100 : null, lead: TP && TP.lead != null ? Math.round(TP.lead * 100) / 100 : null,
    pro_commit: TP?.tc ?? null });
  if (!argv.includes('--quiet')) console.log(`round ${i + 1}/${rounds} seed ${seed0 + i}: ${w.winner} ${w.reason} commit ${target ? target.site + ' ' + target.t.toFixed(1) : '-'} plant ${plantT != null ? (plantT - w.t0).toFixed(1) : '-'}`);
}

const q = (a, qs = [10, 25, 50, 75, 90]) => {
  const v = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  const o = {};
  for (const k of qs) { const pos = (v.length - 1) * k / 100, lo = Math.floor(pos), hi = Math.ceil(pos); o['p' + k] = Math.round((v[lo] + (v[hi] - v[lo]) * (pos - lo)) * 10) / 10; }
  o.n = v.length;
  return o;
};
function km(times, events) {
  const idx = times.map((t, i) => i).sort((a, b) => times[a] - times[b]);
  let S = 1, n = times.length; const kt = [], ks = [];
  for (let k = 0; k < idx.length;) {
    let j = k, d = 0;
    while (j < idx.length && times[idx[j]] === times[idx[k]]) { d += events[idx[j]] ? 1 : 0; j++; }
    if (d) { S *= 1 - d / (n - k); kt.push(times[idx[k]]); ks.push(S); }
    k = j;
  }
  if (!kt.length) return { km: null, p_commit: 0 };
  const F = ks.map((s) => 1 - s), Fe = F[F.length - 1];
  const o = {};
  for (const qq of [10, 25, 50, 75, 90]) { const k = F.findIndex((f) => f / Fe >= qq / 100); o['p' + qq] = Math.round(kt[k] * 10) / 10; }
  return { km: o, p_commit: Math.round(Fe * 1000) / 1000 };
}
const committed = res.filter((r) => r.commit);
const K = km(res.map((r) => (r.commit ? r.commit.t : r.censor)), res.map((r) => !!r.commit));
const all = (k) => res.flatMap((r) => r[k]);
const summary = {
  kind: 'cs2bot-tplans-check', root, scenario, seed: seed0, rounds,
  commit: { observed: q(committed.map((r) => r.commit.t)), km: K.km, km_p_commit: K.p_commit, site_A: committed.length ? Math.round(committed.filter((r) => r.commit.site === 'A').length / committed.length * 1000) / 1000 : null,
    first_entry_site_A: (() => { const f = res.filter((r) => r.first_entry); return f.length ? Math.round(f.filter((r) => r.first_entry.site === 'A').length / f.length * 1000) / 1000 : null; })() },
  plant: { rate: Math.round(res.filter((r) => r.plant_t != null).length / res.length * 1000) / 1000, t: q(res.map((r) => r.plant_t)),
    site_A: (() => { const p = res.filter((r) => r.plant_site); return p.length ? Math.round(p.filter((r) => r.plant_site === 'A').length / p.length * 1000) / 1000 : null; })() },
  holding_share_pre_plant: Math.round(res.reduce((s, r) => s + r.holdN, 0) / Math.max(1, res.reduce((s, r) => s + r.holdT, 0)) * 1000) / 1000,
  holds_per_player_before_commit: { ...q(all('nHolds')), mean: Math.round(all('nHolds').reduce((a, b) => a + b, 0) / Math.max(1, all('nHolds').length) * 1000) / 1000 },
  hold_s: { contact: q(all('durC')), no_contact: q(all('durN')) },
  reasons: Object.fromEntries([...new Set(res.map((r) => r.reason))].map((k) => [k, Math.round(res.filter((r) => r.reason === k).length / res.length * 1000) / 1000])),
  rounds_list: res.map((r) => ({ seed: r.seed, winner: r.winner, reason: r.reason, commit: r.commit, censor: r.censor, end: r.end, plant_t: r.plant_t, plant_site: r.plant_site, plan: r.plan, alive: r.alive, clock: r.clock, lead: r.lead, pro_commit: r.pro_commit })),
};
const P = pro.commit.full, D = pro.dwell;
const f = (o) => (o ? `${o.p10} / ${o.p25} / ${o.p50} / ${o.p75} / ${o.p90}` : '-');
console.log(`\n${scenario}: ${rounds} rounds (seeds ${seed0}-${seed0 + rounds - 1}), root ${root}`);
console.log(`commit time KM p10-p90     ${f(summary.commit.km)}  (P commit ${summary.commit.km_p_commit})   pro full train ${f(P.train.km)} (${P.train.km_p_commit}), val+test ${f(P.val_test.km)} (${P.val_test.km_p_commit})`);
console.log(`commit time observed       ${f(summary.commit.observed)}   pro train ${f(P.train.observed)}, val+test ${f(P.val_test.observed)}`);
console.log(`commit site A              ${summary.commit.site_A}   pro train ${P.train.site_A}, val+test ${P.val_test.site_A}`);
console.log(`plant rate / site A        ${summary.plant.rate} / ${summary.plant.site_A}   pro train ${P.train.plant_rate}, val+test ${P.val_test.plant_rate}`);
console.log(`plant time                 ${f(summary.plant.t)}   pro train ${f(pro.plant_t.train.all)}, val+test ${f(pro.plant_t.val_test.all)}`);
console.log(`holding share pre-plant    ${summary.holding_share_pre_plant}   pro ${JSON.stringify(pro.holding_share_pre_plant)}`);
console.log(`holds per player pre-commit mean ${summary.holds_per_player_before_commit.mean}   pro train ${D.train.holds_per_player.mean}, val ${D.val.holds_per_player.mean}, test ${D.test.holds_per_player.mean}`);
console.log(`hold s, contact            ${f(summary.hold_s.contact)}   pro train ${f(D.train.contact)}, test ${f(D.test.contact)}`);
console.log(`hold s, no contact         ${f(summary.hold_s.no_contact)}   pro train ${f(D.train.no_contact)}, test ${f(D.test.no_contact)}`);
console.log(`reasons ${JSON.stringify(summary.reasons)}`);
if (out) { await fs.writeFile(resolve(out), JSON.stringify(summary)); console.log(`wrote ${out}`); }
if (agg) {
  const S = agg.summary({ created: new Date().toISOString().slice(0, 10), scenario, brains: { T: 'rules', CT: 'rules' }, seed: seed0, smoke_model: null, perf: null });
  S.reference = REC.proReference(sim.ctx.combat, sim.ctx.proRef, sim.scenario.reference || 'all', sim.ctx.utility, sim.ctx.behaviour, sim.ctx.aim);
  if (moveRecs.length) { S.movement = MOV.movementSummary(moveRecs, sim.ctx.nav); S.reference.movement = MOV.movementReference(sim.ctx.movement); }
  await fs.writeFile(resolve(summaryOut), JSON.stringify(S));
  console.log(`wrote ${summaryOut}`);
}
