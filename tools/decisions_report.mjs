// Before/after report for the rule brain's decisions (docs/SIM.md "Rule brain: measured decisions").
//   node tools/decisions_report.mjs --rounds 100 --seed 1 [--scenario full_round_rifles] [--out file.json] [--root dir]
// Runs the scenario with the rule brain on both sides (round i uses seed + i, as tools/simulate.mjs) and reports:
// outcomes and round-end reasons, deaths before / after the plant, trades (a death whose killer is killed by a
// teammate of the victim within 5 s), the intent mix (declared at 8 Hz and labelled with the pro label rules) and,
// when the brain exposes them, how decisions were taken (measured model in contact / plan intent otherwise).
// Also asks the ten_hp_corner CT (P5) what it would do (one tick, as the Sandbox's Ask-the-bot sliders do).
// --root runs another checkout (for a 'before' baseline); the tool only uses the public sim API.
// --decisions file.json runs another export of the decision model (e.g. the all-inputs model:
//   CS2_DECISIONS_RUN=run_allinputs python -m cs2bot.brain.decisions export --out file.json);
// --summary file.json also writes the runner summary of the same rounds (the format of tools/simulate.mjs);
// --no-probe skips the ten_hp_corner probe.
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const root = resolve(arg('root', here));
const rounds = +arg('rounds', 20), seed0 = +arg('seed', 1), scenario = arg('scenario', 'full_round_rifles');
const out = arg('out', null), summaryOut = arg('summary', null), decisionsFile = arg('decisions', null);
const probe = !argv.includes('--no-probe');
const { createSim, makeFileFetch } = await import(resolve(root, 'web/js/sim/index.js'));
const { attachRecorder, Aggregator } = await import(resolve(root, 'web/js/sim/recorder.js'));
// movement statistics of the same rounds (still / walk / run shares...), when the checkout has the movement recorder
let MS = null;
try { MS = await import(resolve(root, 'web/js/sim/movestats.js')); } catch { MS = null; }
const moveRecs = [];

const decisions = decisionsFile ? JSON.parse(await fs.readFile(resolve(decisionsFile), 'utf8')) : undefined;
const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)), decisions });
const agg = new Aggregator(sim.ctx);
const TRADE_S = 5;
const res = { rounds, seed: seed0, scenario, deaths: 0, traded: 0, kills: 0, by_side: { T: { deaths: 0, traded: 0 }, CT: { deaths: 0, traded: 0 } },
  decision_modes: {}, contact_picks: {} };
const wall0 = performance.now();
for (let i = 0; i < rounds; i++) {
  await sim.loadScenarioByName(scenario, { seed: seed0 + i });
  const rec = attachRecorder(sim.world, { labels: true });
  const mrec = MS ? MS.attachMoveRecorder(sim.world, sim.ctx.movement) : null;
  const kills = [];
  const off = sim.on('event', (ev) => { if (ev.type === 'kill') kills.push({ t: ev.t, victim: ev.pid, attacker: ev.attacker }); });
  const w = sim.world;
  const team = new Map(w.players.map((p) => [p.pid, p.team]));
  // decision bookkeeping exposed by the measured rule brain (absent in older checkouts)
  w.hooks.push((wd) => {
    if (wd.tick % 8) return;
    for (const b of wd.brainList) {
      if (!b.minds) continue;
      for (const pid of b.pids) {
        const m = b.minds.get(pid), p = wd.byPid.get(pid);
        if (!m || !p || !p.alive) continue;
        const mode = m.mode || 'legacy';
        res.decision_modes[mode] = (res.decision_modes[mode] || 0) + 1;
        if (mode === 'measured' || (mode === 'legacy' && m.contact)) res.contact_picks[m.intent] = (res.contact_picks[m.intent] || 0) + 1;
      }
    }
  });
  sim.run();
  agg.add(rec.finish());
  if (mrec) moveRecs.push(mrec.finish());
  off();
  for (const k of kills) {
    const vt = team.get(k.victim);
    res.deaths++; res.by_side[vt].deaths++;
    if (k.attacker == null || team.get(k.attacker) === vt) continue;
    const tr = kills.find((q) => q.victim === k.attacker && q.t > k.t && q.t - k.t <= TRADE_S && q.attacker != null && team.get(q.attacker) === vt);
    if (tr) { res.traded++; res.by_side[vt].traded++; }
  }
  res.kills += kills.length;
}
const s = agg.summary({ scenario, brains: { T: 'rules', CT: 'rules' }, seed: seed0 });
if (moveRecs.length) s.movement = MS.movementSummary(moveRecs, sim.ctx.nav);
if (summaryOut) { await fs.mkdir(dirname(resolve(summaryOut)), { recursive: true }); await fs.writeFile(resolve(summaryOut), JSON.stringify(s)); }
res.decisions_model = decisionsFile ? { file: decisionsFile, dropped_inputs: decisions.dropped_inputs ?? null } : 'default';
const o = s.outcomes;
res.wall_s = Math.round((performance.now() - wall0) / 100) / 10;
res.outcomes = { t_win: o.t_win, plant_rate: o.plant_rate, site_A: o.site_split.A, reasons: o.reasons, duration_mean: o.duration.mean, kills_per_round: o.kills_per_round };
res.deaths_per_round = s.deaths_per_round;
res.trade_rate = Math.round(res.traded / Math.max(1, res.deaths) * 1000) / 1000;
for (const t of ['T', 'CT']) res.by_side[t].trade_rate = Math.round(res.by_side[t].traded / Math.max(1, res.by_side[t].deaths) * 1000) / 1000;
res.intents = s.intents;
const norm = (o2) => { const n = Object.values(o2).reduce((a, b) => a + b, 0) || 1; return Object.fromEntries(Object.entries(o2).map(([k, v]) => [k, Math.round(v / n * 1000) / 1000])); };
res.decision_modes = norm(res.decision_modes);
res.contact_picks_n = Object.values(res.contact_picks).reduce((a, b) => a + b, 0);
res.contact_picks = norm(res.contact_picks);

// ten_hp_corner: the 10 HP CT's intent probabilities after one tick, for a few slider settings
async function ask(hp, left) {
  const idx = await sim.listScenarios();
  const e = (idx.scenarios || idx).find((q) => q.name === 'ten_hp_corner');
  const sc = JSON.parse(await fs.readFile(resolve(root, 'web/data/scenarios', e.file), 'utf8'));
  const p5 = sc.players.find((p) => p.pid === 5);
  if (hp != null) p5.hp = hp;
  if (left != null) sc.bomb.planted_t = sc.t - (40 - left);
  sim.loadScenario(sc, { seed: 2 });
  sim.step(1);
  const d = sim.state().debug.players[5];
  return { hp: p5.hp, left: Math.round((sc.bomb.planted_t + 40 - sc.t) * 10) / 10, intent: d.intent, probs: d.intent_probs };
}
if (probe) {
res.ten_hp = [];
for (const [hp, left] of [[10, 15], [100, 15], [10, 5], [10, 35], [50, 15]]) res.ten_hp.push(await ask(hp, left));
// what the 10 HP CT actually does over 30 rounds (seed 1..30): picks in the first 3 s and the outcome
const picks = {}; const ends = {};
for (let i = 0; i < 30; i++) {
  await sim.loadScenarioByName('ten_hp_corner', { seed: 1 + i });
  const w = sim.world;
  let n = 0;
  while (!w.over && w.t < w.t0 + 3) { sim.step(1); if (w.tick % 8 === 0 && w.byPid.get(5).alive) { const d = sim.state().debug.players[5]; if (d) { picks[d.intent] = (picks[d.intent] || 0) + 1; n++; } } }
  sim.run();
  const p5 = w.byPid.get(5);
  const k = `${w.winner}:${w.reason}:${p5.alive ? 'alive' : 'dead'}`;
  ends[k] = (ends[k] || 0) + 1;
}
res.ten_hp_run = { first_3s_picks: norm(picks), endings: ends };
}

console.log(JSON.stringify(res, null, 1));
if (out) { await fs.mkdir(dirname(resolve(out)), { recursive: true }); await fs.writeFile(resolve(out), JSON.stringify(res, null, 1)); }
