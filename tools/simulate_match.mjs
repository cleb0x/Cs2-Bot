// Full simulated matches with the economy (docs/SIM.md "Economy") -> web/data/sim/sim_match.json.
//   node tools/simulate_match.mjs --matches 40 --seed 1 --workers 2 --out web/data/sim/sim_match.json [--quiet]
// Match i uses seed + i (deterministic). The output is a runner summary (kind cs2bot-sim-summary, the same fields as
// tools/simulate.mjs) of every round of the matches (pistol, eco, force and full buys), compared with the pro reference
// group 'all' (every valid round of the 40 pro matches), plus an `economy` block (buy class mix by round and side, win rate by buy matchup, money, kill awards,
// pistol conversion, saves, drops, pickups, rounds per match, side win rates per half) and the pro numbers with the same
// definitions in `reference.economy` (economy.json reference, all rounds of the 40 matches).
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createSim, makeFileFetch } from '../web/js/sim/index.js';
import { Match } from '../web/js/sim/match.js';
import { attachRecorder, Aggregator, proReference } from '../web/js/sim/recorder.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// the same context as tools/simulate.mjs: measured movement / view / grenade-reaction parameters (behaviour.json)
async function makeSim() {
  const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
  if (!sim.ctx.behaviour) { try { sim.ctx.behaviour = JSON.parse(await fs.readFile(resolve(root, 'web/data/stats/behaviour.json'), 'utf8')); } catch { sim.ctx.behaviour = null; } }
  return sim;
}

async function playMatches(seeds, onMatch) {
  const sim = await makeSim();
  for (const seed of seeds) {
    const m = new Match(sim, { seed });
    const recs = [];
    const t0 = performance.now();
    let ticks = 0;
    while (!m.over) {
      let rec = null;
      // every round is recorded: the match summary is compared with every pro round (reference group 'all')
      const r = m.playRound({ onWorld: (w) => { rec = attachRecorder(w, { labels: false }); } });
      ticks += sim.world.tick;
      if (rec) recs.push(rec.finish());
    }
    await onMatch({ seed, summary: m.summary(), history: m.history, recs, ms: performance.now() - t0, ticks });
  }
}

if (!isMainThread) {
  await playMatches(workerData.seeds, async (res) => parentPort.postMessage(res));
  process.exit(0);
}

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const flag = (k) => argv.includes('--' + k);
const N = +arg('matches', 10), SEED0 = +arg('seed', 1), WORKERS = Math.max(1, +arg('workers', 1));
const out = arg('out', null), quiet = flag('quiet');
const seeds = Array.from({ length: N }, (_, i) => SEED0 + i);
const results = [];
const wall0 = performance.now();
const log = (r) => { if (!quiet) console.log(`match seed ${r.seed}: ${r.summary.winner ?? 'draw'} ${r.summary.score.A}-${r.summary.score.B}, ${r.summary.rounds} rounds, ${(r.ms / 1000).toFixed(1)} s`); };
if (WORKERS === 1) await playMatches(seeds, async (r) => { results.push(r); log(r); });
else {
  const parts = Array.from({ length: WORKERS }, (_, k) => seeds.filter((_, i) => i % WORKERS === k)).filter((p) => p.length);
  await Promise.all(parts.map((p) => new Promise((ok, fail) => {
    const wk = new Worker(fileURLToPath(import.meta.url), { workerData: { seeds: p } });
    wk.on('message', (r) => { results.push(r); log(r); });
    wk.on('error', fail);
    wk.on('exit', (c) => (c === 0 ? ok() : fail(new Error('worker exit ' + c))));
  })));
}
results.sort((a, b) => a.seed - b.seed);
const wall = (performance.now() - wall0) / 1000;

// ------------------------------------------------------------------ economy summary (same definitions as build_economy.py)
const sim = await makeSim();
const econ = sim.ctx.economy;
const Q = (a, nd = 0) => {
  const s = a.filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!s.length) return null;
  const q = (p) => { const i = (s.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return s[lo] + (s[hi] - s[lo]) * (i - lo); };
  const r = (v) => Math.round(v * 10 ** nd) / 10 ** nd;
  return { p10: r(q(0.1)), p25: r(q(0.25)), p50: r(q(0.5)), p75: r(q(0.75)), p90: r(q(0.9)) };
};
const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
const BUCKETS = [['pistol', (n) => n === 0 || n === 12], ['second', (n) => n === 1 || n === 13], ['third', (n) => n === 2 || n === 14],
  ['later', (n) => (n >= 3 && n <= 11) || (n >= 15 && n <= 23)], ['overtime', (n) => n >= 24]];
const CLS = ['pistol', 'eco', 'force', 'full'];
const teamRounds = [];
const players = [];
for (const R of results) {
  for (const h of R.history) {
    for (const t of ['A', 'B']) {
      const T = h.teams[t], E2 = h.teams[t === 'A' ? 'B' : 'A'];
      teamRounds.push({ seed: R.seed, n: h.n, side: T.side, cls: T.cls_value, intent: T.cls, ecls: E2.cls_value, won: h.winner_team === t, value: T.value,
        survivors: T.survivors, drops: T.drops.length, players: T.players, reason: h.reason });
      for (const p of T.players) players.push({ n: h.n, side: T.side, ...p });
    }
  }
}
const mix = {};
for (const side of ['T', 'CT']) {
  mix[side] = {};
  for (const [b, f] of BUCKETS) {
    const ts = teamRounds.filter((t) => t.side === side && f(t.n));
    const c = Object.fromEntries(CLS.map((k) => [k, ts.filter((t) => t.cls === k).length]));
    mix[side][b] = { n: ts.length, ...Object.fromEntries(CLS.map((k) => [k, ts.length ? r3(c[k] / ts.length) : null])) };
  }
}
const byRound = {};
for (const side of ['T', 'CT']) {
  byRound[side] = [];
  for (let k = 0; k < 12; k++) {
    const ts = teamRounds.filter((t) => t.side === side && t.n < 24 && t.n % 12 === k);
    byRound[side].push({ round: k + 1, n: ts.length, ...Object.fromEntries(CLS.map((c) => [c, ts.length ? r3(ts.filter((t) => t.cls === c).length / ts.length) : null])) });
  }
}
const mu = {};
for (const t of teamRounds) {
  if (t.cls === 'pistol' || !t.ecls) continue;
  const k = `${t.cls}_vs_${t.ecls}`;
  (mu[k] ||= [0, 0]); mu[k][0] += t.won; mu[k][1]++;
}
const matchup = Object.fromEntries(Object.entries(mu).sort().map(([k, v]) => [k, { win: r3(v[0] / v[1]), n: v[1] }]));
const byKey = new Map(teamRounds.map((t) => [`${t.seed}:${t.n}:${t.side}`, t]));
let conv = [0, 0], pistT = [0, 0];
for (const t of teamRounds) {
  if ((t.n === 0 || t.n === 12) && t.won) {
    // the same team plays the next round on the same side
    const nx = byKey.get(`${t.seed}:${t.n + 1}:${t.side}`);
    if (nx) { conv[0] += nx.won; conv[1]++; }
  }
  if ((t.n === 0 || t.n === 12) && t.side === 'T') { pistT[0] += t.won; pistT[1]++; }
}
const lost = teamRounds.filter((t) => !t.won);
const fr = teamRounds.filter((t) => t.cls === 'force' || t.cls === 'full');
const rpm = results.map((r) => r.summary.rounds);
const halves = {};
for (const [name, f] of [['first', (n) => n < 12], ['second', (n) => n >= 12 && n < 24], ['overtime', (n) => n >= 24]]) {
  const ts = teamRounds.filter((t) => t.side === 'T' && f(t.n));
  halves[name] = { t_win: ts.length ? r3(mean(ts.map((t) => +t.won))) : null, n: ts.length };
}
const ka = teamRounds.map((t) => t.players.reduce((s, p) => s + p.reward.kills, 0));
const value = Object.fromEntries(CLS.map((c) => [c, Q(teamRounds.filter((t) => t.cls === c).map((t) => t.value))]));
const nonPistol = players.filter((p) => p.n !== 0 && p.n !== 12);
const allRounds = results.reduce((s, r) => s + r.history.length, 0);
const saves = results.reduce((s, r) => s + r.history.reduce((a, h) => a + h.saves.length, 0), 0);
const savesBy = (side) => results.reduce((s, r) => s + r.history.reduce((a, h) => a + h.saves.filter((q) => q.team === side).length, 0), 0);
// survivors of the losing team by how the round ended (T: time ran out / defused; CT: exploded)
const survBy = {};
for (const t of lost) {
  const k = `${t.side}_${t.reason}`;
  (survBy[k] ||= { rounds: 0, survivors: 0 }); survBy[k].rounds++; survBy[k].survivors += t.survivors;
}
const pickups = results.reduce((s, r) => s + r.history.reduce((a, h) => a + h.pickups.length, 0), 0);
const intentAgree = teamRounds.filter((t) => t.cls !== 'pistol');
const economy = {
  rounds: allRounds, team_rounds: teamRounds.length, class_mix: mix, class_mix_by_round_of_half: byRound, matchup,
  pistol_conversion: { share: r3(conv[0] / Math.max(1, conv[1])), n: conv[1] }, pistol_t_win: { share: r3(pistT[0] / Math.max(1, pistT[1])), n: pistT[1] },
  eco_vs_full_win: matchup.eco_vs_full ? matchup.eco_vs_full.win : null, force_vs_full_win: matchup.force_vs_full ? matchup.force_vs_full.win : null,
  money_start: Q(nonPistol.map((p) => p.money_start)), money_freeze_end: Q(nonPistol.map((p) => p.money_freeze_end)),
  save: { survivors_per_lost_round: r3(mean(lost.map((t) => t.survivors))), share_of_players: r3(mean(lost.map((t) => t.survivors)) / 5),
    by_side: { T: r3(mean(lost.filter((t) => t.side === 'T').map((t) => t.survivors))), CT: r3(mean(lost.filter((t) => t.side === 'CT').map((t) => t.survivors))) },
    n: lost.length, team_saves_per_round: r3(saves / allRounds),
    team_saves_per_round_by_side: { T: r3(savesBy('T') / allRounds), CT: r3(savesBy('CT') / allRounds) },
    survivors_by_side_and_reason: Object.fromEntries(Object.entries(survBy).sort().map(([k, v]) => [k, { rounds: v.rounds, survivors_per_lost_round: r3(v.survivors / v.rounds) }])) },
  drops_per_team_round: r3(mean(fr.map((t) => t.drops))), pickups_per_round: r3(pickups / allRounds),
  rounds_per_match: { ...Q(rpm, 1), mean: r3(mean(rpm)), n: rpm.length, overtime_share: r3(mean(rpm.map((n) => +(n > 24)))) },
  t_win_by_half: halves, kill_awards_per_team_round: { ...Q(ka), mean: r3(mean(ka)) }, equipment_value: value,
  intent_vs_value: { agree: r3(mean(intentAgree.map((t) => +(t.intent === t.cls)))), n: intentAgree.length },
  match_winners: { A: results.filter((r) => r.summary.winner === 'A').length, B: results.filter((r) => r.summary.winner === 'B').length, draw: results.filter((r) => !r.summary.winner).length },
};

// ------------------------------------------------------------------ the standard summary of every round
const agg = new Aggregator(sim.ctx);
for (const r of results) for (const rec of r.recs) agg.add(rec);
const ticks = results.reduce((s, r) => s + r.ticks, 0), ms = results.reduce((s, r) => s + r.ms, 0);
const summary = agg.rounds.length ? agg.summary({
  created: new Date().toISOString().slice(0, 10), scenario: 'match (all rounds)', brains: { T: 'rules', CT: 'rules' }, seed: SEED0, smoke_model: null,
  perf: { ticks, ms_per_tick: Math.round(ms / ticks * 1000) / 1000, wall_s: Math.round(wall * 10) / 10, workers: WORKERS, note: 'whole matches; ms_per_tick includes the economy and the recorder of every round' },
}) : { kind: 'cs2bot-sim-summary', version: 1, rounds: 0 };
summary.match = { matches: results.length, seed: SEED0, rounds: allRounds, recorded_rounds: agg.rounds.length,
  full_buy_rounds: results.reduce((s, r) => s + r.history.filter((h) => h.teams.A.cls_value === 'full' && h.teams.B.cls_value === 'full').length, 0),
  list: results.map((r) => ({ seed: r.seed, winner: r.summary.winner, score: r.summary.score, rounds: r.summary.rounds })) };
summary.economy = economy;
summary.rounds_list_match = results.flatMap((r) => r.history.map((h) => [r.seed, h.n, h.teams.A.side, h.teams.A.cls_value, h.teams.B.cls_value, h.teams.A.value, h.teams.B.value, h.winner_team, h.reason, h.duration]));
summary.rounds_list_match_columns = ['seed', 'n', 'A_side', 'A_class', 'B_class', 'A_value', 'B_value', 'winner_team', 'reason', 'duration'];
summary.reference = proReference(sim.ctx.combat, sim.ctx.proRef, 'all', sim.ctx.utility, sim.ctx.behaviour, sim.ctx.aim);
summary.reference.economy = (sim.ctx.proRef && sim.ctx.proRef.economy) || (econ ? econ.reference : null);   // tools/sim_pro_reference.py
if (out) {
  const p = resolve(root, out);
  await fs.mkdir(dirname(p), { recursive: true });
  const s = JSON.stringify(summary);
  await fs.writeFile(p, s);
  console.log(`wrote ${out} (${(s.length / 1e6).toFixed(2)} MB)`);
}
const R = summary.reference.economy || {};
const pct = (v) => (v == null ? '  -  ' : (v * 100).toFixed(1).padStart(5) + '%');
console.log(`\n${results.length} matches, ${allRounds} rounds (${agg.rounds.length} recorded, ${summary.match.full_buy_rounds} full vs full), wall ${wall.toFixed(0)} s, ${summary.perf ? summary.perf.ms_per_tick : '-'} ms/tick`);
console.log('                         sim      pro');
for (const side of ['T', 'CT']) for (const [b] of BUCKETS.slice(1, 4)) {
  const s = mix[side][b], p = R.class_mix ? R.class_mix[side][b] : {};
  console.log(`${side.padEnd(2)} ${b.padEnd(7)} eco/force/full ${pct(s.eco)} ${pct(s.force)} ${pct(s.full)}   ${pct(p.eco)} ${pct(p.force)} ${pct(p.full)}`);
}
for (const k of ['eco_vs_full', 'force_vs_full', 'full_vs_full']) console.log(`${k.padEnd(14)} win ${pct(matchup[k] && matchup[k].win)} (n ${matchup[k] ? matchup[k].n : 0})   ${pct(R.matchup && R.matchup[k] && R.matchup[k].win)}`);
console.log(`pistol conversion ${pct(economy.pistol_conversion.share)}   ${pct(R.pistol_conversion && R.pistol_conversion.share)}; pistol T win ${pct(economy.pistol_t_win.share)}   ${pct(R.pistol_t_win && R.pistol_t_win.share)}`);
console.log(`money at buy start p50 ${economy.money_start && economy.money_start.p50} (pro ${R.money_start && R.money_start.p50}); left at freeze end p50 ${economy.money_freeze_end && economy.money_freeze_end.p50} (pro ${R.money_freeze_end && R.money_freeze_end.p50})`);
console.log(`survivors per lost round T ${economy.save.by_side.T} CT ${economy.save.by_side.CT} (pro ${R.save && R.save.by_side.T} / ${R.save && R.save.by_side.CT}); drops per force/full team-round ${economy.drops_per_team_round} (pro ${R.drops_per_team_round})`);
console.log(`rounds per match mean ${economy.rounds_per_match.mean} (pro ${R.rounds_per_match && R.rounds_per_match.mean}); T win 1st half ${pct(halves.first.t_win)} 2nd ${pct(halves.second.t_win)} (pro ${pct(R.t_win_by_half && R.t_win_by_half.first.t_win)} ${pct(R.t_win_by_half && R.t_win_by_half.second.t_win)})`);
console.log(`kill awards per team-round mean ${economy.kill_awards_per_team_round.mean} (pro ${R.kill_awards_per_team_round && R.kill_awards_per_team_round.mean}); pickups/round ${economy.pickups_per_round}; team saves/round ${economy.save.team_saves_per_round} (T ${economy.save.team_saves_per_round_by_side.T}, CT ${economy.save.team_saves_per_round_by_side.CT})`);
if (summary.outcomes) console.log(`all rounds: T win ${pct(summary.outcomes.t_win)} plant ${pct(summary.outcomes.plant_rate)} (pro ${pct(summary.reference.outcomes.t_win)} ${pct(summary.reference.outcomes.plant_rate)})`);
