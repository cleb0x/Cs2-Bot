// Economy and match tests (node): money rules from the game files, the measured buy model's money and slot rules,
// match flow (halftime, overtime), determinism, a whole match's run time, and that purchases and saves use no hidden
// enemy information.   Run: node tests/sim_economy.mjs [--quick]
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSim, makeFileFetch } from '../web/js/sim/index.js';
import { makeEconomy, RULES } from '../web/js/sim/economy.js';
import { Match, halfOf } from '../web/js/sim/match.js';
import { makeRng } from '../web/js/sim/rng.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const quick = process.argv.includes('--quick');
const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
const ctx = sim.ctx;
assert.ok(ctx.economy, 'web/data/stats/economy.json must exist (python -m cs2bot.stats.build_economy)');
const E = makeEconomy(ctx);
let nTests = 0, nFail = 0;
const test = async (name, fn) => {
  nTests++;
  const t0 = performance.now();
  try { await fn(); console.log(`ok   ${name} (${(performance.now() - t0).toFixed(0)} ms)`); }
  catch (e) { nFail++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 5).join('\n     ')}`); }
};
const P5 = (side, base) => [0, 1, 2, 3, 4].map((i) => ({ pid: base + i, side, alive: true }));
const pay = ({ winner, reason, events = [], alive = {}, loss, money = 0 }) => {
  const players = [...P5('T', 0), ...P5('CT', 5)].map((p) => ({ ...p, alive: alive[p.pid] ?? p.alive }));
  const m = Object.fromEntries(players.map((p) => [p.pid, money]));
  return E.rewards({ winner, reason, events, players, money: m, loss: loss || { T: E.newLoss(), CT: E.newLoss() } });
};

await test('rules: round win rewards by reason (cash_team_* convars)', () => {
  for (const [reason, winner, v] of [['ct_killed', 'T', 3250], ['t_killed', 'CT', 3250], ['bomb_exploded', 'T', 3500], ['bomb_defused', 'CT', 3500], ['time_ran_out', 'CT', 3250]]) {
    const r = pay({ winner, reason, alive: { 0: false, 1: false, 2: false, 3: false, 4: false, 5: false, 6: false, 7: false, 8: false, 9: false } });
    const w = winner === 'T' ? 0 : 5;
    assert.equal(r.players[w].team, v, `${reason}`);
  }
  // CTs get +50 per dead T (cash_team_per_dead_enemy, measured CT-only), on a win and on a loss
  const r = pay({ winner: 'T', reason: 'bomb_exploded', alive: { 0: false, 1: false } });
  assert.equal(r.players[5].ct_bonus, 100);
  assert.equal(r.players[0].ct_bonus, 0);
  // Ts lose after a defuse: loss bonus + 600 (cash_team_planted_bomb_but_defused); Ts alive when time runs out: 0
  const d = pay({ winner: 'CT', reason: 'bomb_defused' });
  assert.equal(d.players[0].team, 1900 + 600);
  const t = pay({ winner: 'CT', reason: 'time_ran_out', alive: { 0: false } });
  assert.equal(t.players[0].team, 1900);
  assert.equal(t.players[1].team, 0);
});

await test('rules: loss bonus ladder, its step down after a win, and the half start (measured on every pro round)', () => {
  // first half: the pistol loser gets 1900 (mp_starting_losses 1); then 2400, 2900, 3400, 3400 (mp_consecutive_loss_max 4)
  let st = E.newLoss();
  const seq = (results) => results.map((won) => { const lvl = won ? null : E.nextLossLevel(st); st = E.applyResult(st, won); return lvl == null ? 'W' : E.lossPay(lvl); });
  assert.deepEqual(seq([false, false, false, false, false]), [1900, 2400, 2900, 3400, 3400]);
  // a win steps the level down by one (mp_consecutive_loss_aversion 1): the next loss pays 2900, then 3400 again
  assert.deepEqual(seq([true, false, false]), ['W', 2900, 3400]);
  // two wins: two steps (pro case 21e79c0028: 3400, W, W -> 2400)
  assert.deepEqual(seq([true, true, false]), ['W', 'W', 2400]);
  st = E.newLoss();
  assert.deepEqual(seq([true, false, false, true, true, true, false]), ['W', 1400, 1900, 'W', 'W', 'W', 1400]);
  // the same through rewards(): the losing CTs after a won pistol round get 1400
  const r = pay({ winner: 'T', reason: 'ct_killed', loss: { T: E.newLoss(), CT: E.applyResult(E.newLoss(), true) } });
  assert.equal(r.players[5].team, 1400);
  assert.equal(r.players[5].loss_level, 0);
});

await test('rules: kill awards per weapon (weapons.vdata m_nKillAward), team kills, plant / defuse, max money', () => {
  const kills = [[7, 300], [9, 100], [34, 600], [35, 900], [27, 900], [42, 1500], [44, 300], [4, 300], [19, 300]];
  for (const [wid, v] of kills) {
    const r = pay({ winner: 'T', reason: 'ct_killed', events: [{ type: 'kill', pid: 5, attacker: 0, weapon: wid }] });
    assert.equal(r.players[0].kills, v, `weapon ${wid}`);
  }
  const tk = pay({ winner: 'T', reason: 'ct_killed', money: 1000, events: [{ type: 'kill', pid: 1, attacker: 0, weapon: 7 }] });
  assert.equal(tk.players[0].kills, -300);
  const b = pay({ winner: 'CT', reason: 'bomb_defused', events: [{ type: 'plant', pid: 2 }, { type: 'defuse', pid: 7 }] });
  assert.equal(b.players[2].bomb, 300); assert.equal(b.players[7].bomb, 300);
  const cap = pay({ winner: 'T', reason: 'bomb_exploded', money: 15000, events: [{ type: 'kill', pid: 5, attacker: 0, weapon: 34 }] });
  assert.equal(cap.players[0].money, RULES.maxMoney);
  assert.ok(Object.values(cap.players).every((p) => p.money <= 16000));
});

await test('match: halftime reset and side swap, overtime money (12500) and sides, match end rules', () => {
  const m = new Match(sim, { seed: 5 });
  assert.deepEqual(m.side, { A: 'T', B: 'CT' });
  assert.ok([...m.players.values()].every((p) => p.money === 800));
  // pretend 12 rounds were played with money and rifles kept
  for (const p of m.players.values()) { p.money = 9000; p.inv = { ...p.inv, primary: 7, armor: 100, helmet: true }; }
  m.n = 12; m.teams.A.score = 7; m.teams.B.score = 5;
  const c = m.prepareRound();
  assert.deepEqual(c.sides, { A: 'CT', B: 'T' });
  for (const pid of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) assert.equal(c.buy[pid < 5 ? 'A' : 'B'].players[pid].money_before, 800);
  assert.equal(c.buy.A.cls, 'pistol');
  assert.ok([...m.players.values()].every((p) => p.inv.primary === 0 && p.inv.armor === 0));
  // overtime: 12-12 after 24 rounds -> MR3 with 12500, no swap at its start, swap in its middle
  const o = new Match(sim, { seed: 6 });
  o.n = 24; o.teams.A.score = 12; o.teams.B.score = 12; o.side = { A: 'CT', B: 'T' };
  const oc = o.prepareRound();
  assert.deepEqual(oc.sides, { A: 'CT', B: 'T' });
  assert.ok(Object.values(oc.buy.A.players).every((p) => p.money_before === RULES.otStartMoney));
  assert.notEqual(oc.buy.A.cls, 'pistol');
  o.current = null; o.n = 27;
  assert.deepEqual(o.prepareRound().sides, { A: 'T', B: 'CT' });
  assert.equal(halfOf(27).label, 'Overtime 1, second half');
  // end rules: 13 wins regulation; overtime first to 16 (12 + 4); 15-15 continues
  const e = new Match(sim, { seed: 7 });
  e.n = 22; e.teams.A.score = 13; e.teams.B.score = 10; e._advance(); assert.ok(e.over); assert.equal(e.winner, 'A');
  const f = new Match(sim, { seed: 7 });
  f.n = 23; f.teams.A.score = 12; f.teams.B.score = 12; f._advance(); assert.ok(!f.over);
  f.n = 29; f.teams.A.score = 15; f.teams.B.score = 15; f._advance(); assert.ok(!f.over, 'a 3-3 overtime goes on');
  f.n = 33; f.teams.A.score = 18; f.teams.B.score = 16; f._advance(); assert.ok(!f.over, 'second overtime: first to 19');
  f.n = 34; f.teams.A.score = 19; f.teams.B.score = 16; f._advance(); assert.ok(f.over); assert.equal(f.winner, 'A');
  const g = new Match(sim, { seed: 7 });
  g.n = 27; g.teams.A.score = 13; g.teams.B.score = 16; g._advance(); assert.ok(g.over); assert.equal(g.winner, 'B');
});

await test('buy model: never spends money a player does not have; slot, grenade and side rules', () => {
  const rng = makeRng(42);
  let n = 0, drops = 0, awps = 0;
  const CT_ONLY = new Set([60, 16, 10, 8, 34, 48]), T_ONLY = new Set([7, 13, 39, 17, 46]);
  for (let k = 0; k < 400; k++) {
    const side = rng() < 0.5 ? 'T' : 'CT';
    const n0 = Math.floor(rng() * 24);
    const pistol = n0 === 0 || n0 === 12;
    const players = [0, 1, 2, 3, 4].map((i) => {
      const inv = E.defaultInv(side);
      if (pistol) return { pid: i, money: 800, inv, awper: i === 2 };
      if (rng() < 0.3) { inv.primary = side === 'T' ? 7 : 60; inv.armor = Math.floor(rng() * 100); inv.helmet = rng() < 0.5; inv.nades.flash = Math.floor(rng() * 3); }
      return { pid: i, money: Math.floor(rng() * 160) * 100, inv, awper: i === 2 };
    });
    const r = E.buyPhase({ side, players, n: n0, halfStart: n0 === 0 || n0 === 12, rng: rng.fork('b' + k),
      own: { loss: { level: Math.floor(rng() * 5), lastLoss: rng() < 0.5 }, last: { won: rng() < 0.5, survivors: 1, income: 2000 }, score: 3 },
      enemy: { loss: { level: 1, lastLoss: true }, last: { won: true, survivors: 2, income: 3500 }, score: 4 } });
    assert.ok(['pistol', 'eco', 'force', 'full'].includes(r.cls));
    drops += r.drops.length;
    for (const p of players) {
      const b = r.players[p.pid];
      n++;
      assert.ok(b.money_after >= 0, `negative money ${b.money_after}`);
      assert.equal(b.money_before - b.spent, b.money_after);
      const nd = b.inv.nades;
      assert.ok(nd.smoke + nd.flash + nd.he + nd.molotov + nd.decoy <= 4 && nd.flash <= 2 && nd.smoke <= 1 && nd.he <= 1 && nd.molotov <= 1, JSON.stringify(nd));
      assert.ok(b.inv.armor <= 100 && b.inv.armor >= 0);
      if (side === 'T') assert.ok(!b.inv.kit, 'T with a kit');
      if (b.inv.primary) assert.ok(!(side === 'T' ? CT_ONLY : T_ONLY).has(b.inv.primary), `${side} bought ${b.inv.primary}`);
      if (b.inv.primary === 9) awps++;
      if (r.cls === 'pistol') assert.ok(b.spent <= 800 && !E.isPrimary(b.inv.primary));
    }
  }
  console.log(`     ${n} player buys, ${drops} drops, ${awps} AWPs`);
  assert.ok(drops > 0 && awps > 0);
});

await test('no wallhack in the buy: the team buy uses only own money and public facts (enemy money and weapons are hidden)', () => {
  const mk = () => { const m = new Match(sim, { seed: 11 }); m.n = 5; for (const p of m.players.values()) p.money = 4000 + p.pid * 100; return m; };
  const a = mk(), b = mk();
  // the enemy (team B) has a very different bank and hidden weapons in b: team A's buy must not change
  for (const pid of [5, 6, 7, 8, 9]) { const p = b.players.get(pid); p.money = 16000; p.inv = { ...p.inv, primary: 9, armor: 100, helmet: true }; }
  const ca = a.prepareRound(), cb = b.prepareRound();
  assert.deepEqual(ca.buy.A.features, cb.buy.A.features);
  assert.deepEqual(ca.buy.A.probs, cb.buy.A.probs);
  assert.deepEqual(Object.values(ca.buy.A.players).map((p) => p.bought), Object.values(cb.buy.A.players).map((p) => p.bought));
  // ...while public facts (the enemy's loss streak) do change it
  const c = mk(); c.teams.B.loss = { level: 4, lastLoss: true }; c.teams.B.last = { won: false, survivors: 0, income: 3400 };
  assert.notDeepEqual(c.prepareRound().buy.A.features, ca.buy.A.features);
});

await test('in-round saves read only own team, scoreboard, the bomb as the team sees it and the clock', async () => {
  // the CTs' save features must not change when the Ts' hidden state (positions, HP, weapons) changes
  const sc = JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios/b_retake_2v3.json'), 'utf8'));
  const econ = ctx.econ || makeEconomy(ctx);
  ctx.econ = econ;
  const orig = econ.saveProb;
  const capture = (mutate) => {
    const feats = [];
    econ.saveProb = (f) => { feats.push(f); return orig(f); };
    sim.loadScenario(JSON.parse(JSON.stringify(sc)), { seed: 3 });
    const w = sim.world;
    assert.ok(w.econ, 'economy controller attached');
    mutate(w);
    w.econ.pending = true;            // a decision point (as after a kill)
    sim.step(1);
    econ.saveProb = orig;
    return { ct: feats.filter((f) => f.T_pre === 0 && f.T_post === 0), all: feats };
  };
  const a = capture(() => {});
  const b = capture((w) => { for (const p of w.players) if (p.team === 'T') { p.x += 300; p.hp = 7; p.primary_id = 9; p.weapon_id = 9; } });
  assert.ok(a.ct.length >= 2, 'CT decisions');
  assert.deepEqual(a.ct, b.ct);
  const keys = Object.keys(a.all[0]).sort();
  assert.deepEqual(keys, [...ctx.economy.saves.features].sort());
  // a mid-round scenario draws once at its start (right after its last kill or plant), then only at kills and the plant
  sim.loadScenario(JSON.parse(JSON.stringify(sc)), { seed: 3 });
  const alive0 = sim.world.players.filter((p) => p.alive && p.brain === 'rules').length;
  sim.step(2);
  if (!sim.world.events.some((e) => e.type === 'kill' || e.type === 'plant')) assert.equal(sim.world.econ.decisions, alive0);
  sim.step(60);
  const d1 = sim.world.econ.decisions;
  if (!sim.world.events.some((e) => e.type === 'kill' || e.type === 'plant')) assert.equal(d1, alive0);
  // a round from t = 0: no draw before the first kill
  const full = JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios/full_round_rifles.json'), 'utf8'));
  sim.loadScenario(full, { seed: 3 });
  sim.step(64 * 5);
  if (!sim.world.events.some((e) => e.type === 'kill' || e.type === 'plant')) assert.equal(sim.world.econ.decisions, 0);
});

await test('pickups: measured choice on entering the reach of a gun on the ground; recorded pros never pick up', async () => {
  const sc = JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios/full_round_rifles.json'), 'utf8'));
  const PK = ctx.economy.pickups;
  assert.ok(PK && PK.radius_u === 128 && PK.sample_hz === 8, 'economy.json pickups block');
  // the fitted model: a player without a primary takes a rifle far more often than a rifler takes another rifle
  const run = (mutate, seed, steps = 16) => {
    sim.loadScenario(JSON.parse(JSON.stringify(sc)), { seed });
    const w = sim.world;
    mutate(w);
    sim.step(steps);
    return w;
  };
  const p0 = (w) => w.players.find((p) => p.team === 'T');
  let taken = 0, takenRifler = 0, n = 40;
  for (let k = 0; k < n; k++) {
    const w1 = run((w) => { const p = p0(w); p.primary_id = 4; p.weapon_id = 4; w.econ.ground.push({ id: 60, x: p.x + 40, y: p.y, z: p.z, clip: 20, reserve: 80, t: -1, from: 99 }); }, 100 + k);
    taken += w1.econ.pickups.some((q) => q.pid === p0(w1).pid);
    const w2 = run((w) => { const p = p0(w); w.econ.ground.push({ id: 60, x: p.x + 40, y: p.y, z: p.z, clip: 20, reserve: 80, t: -1, from: 99 }); }, 100 + k);
    takenRifler += w2.econ.pickups.filter((q) => q.pid === p0(w2).pid).length > 0;
  }
  console.log(`     pistol-only T took the M4A1-S ${taken}/${n}, an AK T ${takenRifler}/${n}`);
  assert.ok(taken > takenRifler, 'no primary -> picks up more often');
  // a picked-up gun becomes the primary with its own ammo, the pistol stays
  let checked = false;
  for (let k = 0; k < 30 && !checked; k++) {
    const w = run((w) => { const p = p0(w); p.primary_id = 4; p.weapon_id = 4; p.secondary_id = null; w.econ.ground.push({ id: 9, x: p.x + 30, y: p.y, z: p.z, clip: 3, reserve: 20, t: -1, from: 99 }); }, 200 + k);
    const p = p0(w);
    if (w.econ.pickups.some((q) => q.pid === p.pid)) {
      assert.equal(p.primary_id, 9); assert.deepEqual(p.ammo[9], { clip: 3, reserve: 20 }); assert.equal(p.secondary_id, 4);
      checked = true;
    }
  }
  assert.ok(checked, 'a pistol-only player picked up the AWP in one of 30 rounds');
  // a driven player (Pros vs bots recording) is skipped
  for (let k = 0; k < 10; k++) {
    const w3 = run((w) => { const p = p0(w); p.driver = { move() {}, act() {} }; p.primary_id = 4; w.econ.ground.push({ id: 60, x: p.x + 20, y: p.y, z: p.z, clip: 20, reserve: 80, t: -1, from: 99 }); }, 300 + k);
    assert.ok(!w3.econ.pickups.some((q) => q.pid === p0(w3).pid));
  }
});

await test('match: same seed -> same rounds, money and buys; another seed differs', () => {
  const rounds = quick ? 2 : 3;
  const play = (seed) => { const m = new Match(sim, { seed }); const out = []; for (let i = 0; i < rounds; i++) out.push(m.playRound()); return out; };
  const a = play(21), b = play(21), c = play(22);
  const key = (h) => JSON.stringify(h.map((r) => [r.winner_team, r.reason, r.duration, r.teams.A.players.map((p) => [p.money_start, p.bought, p.money_end]), r.teams.B.players.map((p) => [p.money_start, p.bought, p.money_end])]));
  assert.equal(key(a), key(b));
  assert.notEqual(key(a), key(c));
  // money flow: money_end = money at freeze end + rewards (capped), never above 16000
  for (const r of a) for (const t of ['A', 'B']) for (const p of r.teams[t].players) {
    const sum = p.money_freeze_end + p.reward.team + p.reward.kills + p.reward.bomb + p.reward.ct_bonus;
    assert.equal(p.money_end, Math.min(16000, sum));
  }
});

if (!quick) {
  await test('match: a whole match finishes (first to 13 / overtime) in reasonable time', () => {
    const t0 = performance.now();
    const m = new Match(sim, { seed: 31 });
    const s = m.play();
    const sec = (performance.now() - t0) / 1000;
    console.log(`     seed 31: ${s.winner} ${s.score.A}-${s.score.B}, ${s.rounds} rounds in ${sec.toFixed(1)} s`);
    assert.ok(s.over && (s.score.A >= 13 || s.score.B >= 13));
    assert.ok(s.rounds >= 13 && s.rounds <= 24 + 6 * m.maxOvertimes);
    assert.ok(sec < 300, `match took ${sec.toFixed(0)} s`);
    for (const r of m.history) for (const t of ['A', 'B']) for (const p of r.teams[t].players) assert.ok(p.money_start >= 0 && p.money_start <= 16000 && p.money_end <= 16000);
    // pistol rounds at 0 and 12, sides swapped at 12
    assert.equal(m.history[0].teams.A.cls, 'pistol');
    if (m.history.length > 12) { assert.equal(m.history[12].teams.A.cls, 'pistol'); assert.equal(m.history[12].sides.A, 'CT'); }
  });
}

console.log(`\n${nTests - nFail}/${nTests} economy tests passed`);
process.exit(nFail ? 1 : 0);
