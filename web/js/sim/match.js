// A full MR12 match round after round with the CS2 economy (docs/SIM.md "Economy"): buy phase -> one round in the
// existing World -> rewards -> next round; side swap after 12 rounds; MR3 overtimes at 12-12. Pure ES module, no DOM,
// deterministic per seed (Node 22 and browsers).
//
//   const sim = await createSim({ ... });
//   const match = new Match(sim, { seed: 1 });
//   match.playRound()                    // headless: buy, play to the end, pay; returns the round record
//   match.play()                         // until a team wins (first to 13; overtimes first to 4 of 6)
//   // step-wise (the Sandbox): match.prepareRound(); match.loadRound(); ...sim.step()...; match.finishRound()
//
// Teams 'A' (pids 0-4) and 'B' (pids 5-9); A starts as T. Money, kept weapons and loss-bonus levels are per team;
// every rule is in economy.js with its convar.

import { makeEconomy, RULES } from './economy.js';
import { makeRng } from './rng.js';

const TEAMS = ['A', 'B'];
const other = (t) => (t === 'A' ? 'B' : 'A');
const otherSide = (s) => (s === 'T' ? 'CT' : 'T');

// round n (0-based): is it the first round of a half, and which half
export function halfOf(n) {
  if (n < 12) return { half: 1, ot: 0, start: n === 0, label: 'First half' };
  if (n < 24) return { half: 2, ot: 0, start: n === 12, label: 'Second half' };
  const k = Math.floor((n - 24) / 6), j = (n - 24) % 6;
  return { half: j < 3 ? 1 : 2, ot: k + 1, start: j === 0 || j === 3, label: `Overtime ${k + 1}, ${j < 3 ? 'first' : 'second'} half` };
}

// the teams' save decisions of the round (retake.json, rulebrain.js): CT save after the plant, T save before it
function teamSaves(w) {
  const out = [];
  for (const b of w.brainList) {
    if (b.kind !== 'rules' || !b.plan) continue;
    const P = b.plan;
    if (P.kind === 'CT' && P.retake && P.retake.save) out.push({ team: 'CT', p: P.retake.pSave != null ? Math.round(P.retake.pSave * 1000) / 1000 : null, planted: true });
    if (P.kind === 'T' && P.save) out.push({ team: 'T', p: P.pSave != null ? Math.round(P.pSave * 1000) / 1000 : null, planted: false });
  }
  return out;
}

export class Match {
  constructor(sim, opts = {}) {
    this.sim = sim;
    this.ctx = sim.ctx;
    this.E = this.ctx.econ || (this.ctx.econ = makeEconomy(this.ctx));
    this.opts = opts;
    this.maxOvertimes = opts.maxOvertimes ?? 8;
    this.reset(opts.seed ?? 1);
  }

  reset(seed) {
    this.seed = seed;
    const rng = makeRng(seed).fork('match');
    const E = this.E;
    this.teams = {};
    this.players = new Map();
    for (const t of TEAMS) {
      const pids = t === 'A' ? [0, 1, 2, 3, 4] : [5, 6, 7, 8, 9];
      // the AWPer (the player who buys the AWP most often in a half, economy.json baskets): one per team
      const awper = pids[rng.int(5)];
      this.teams[t] = { id: t, name: `Team ${t}`, pids, score: 0, loss: E.newLoss(), last: null, awper, brain: (this.opts.brains && this.opts.brains[t]) || 'rules' };
      pids.forEach((pid, i) => this.players.set(pid, { pid, team: t, name: `${t}${i + 1}`, money: RULES.startMoney, inv: null, awper: pid === awper }));
    }
    this.side = { A: 'T', B: 'CT' };
    this.n = 0;
    this.history = [];
    this.over = false;
    this.winner = null;
    this.current = null;
    this._resetHalf(RULES.startMoney);
    return this;
  }

  teamOfSide(side) { return this.side.A === side ? 'A' : 'B'; }
  score() { return { A: this.teams.A.score, B: this.teams.B.score }; }

  _resetHalf(money) {
    for (const p of this.players.values()) { p.money = money; p.inv = this.E.defaultInv(this.side[p.team]); }
    for (const t of TEAMS) { this.teams[t].loss = this.E.newLoss(); this.teams[t].last = null; }
  }

  // buy phase of round n: returns the round's scenario and the buy records (does not touch the sim)
  prepareRound() {
    if (this.over) return null;
    if (this.current && this.current.n === this.n) return this.current;
    const E = this.E, n = this.n, h = halfOf(n);
    if (h.start && n > 0) {
      // side swap after the first half and at the middle of every overtime (none at the start of an overtime)
      if (n === 12 || (n >= 24 && (n - 24) % 6 === 3)) this.side = { A: this.side.B, B: this.side.A };
      this._resetHalf(n >= 24 ? RULES.otStartMoney : RULES.startMoney);
    }
    const seed = this.seed * 1000 + n + 1;
    const buy = {};
    for (const t of TEAMS) {
      const side = this.side[t];
      const team = this.teams[t], en = this.teams[other(t)];
      const players = team.pids.map((pid) => { const p = this.players.get(pid); return { pid, money: p.money, inv: p.inv, awper: p.awper }; });
      buy[t] = E.buyPhase({
        side, players, n, halfStart: h.start, rng: makeRng(seed).fork('buy' + t),
        own: { loss: team.loss, last: team.last, score: team.score }, enemy: { loss: en.loss, last: en.last, score: en.score },
      });
    }
    const scPlayers = [];
    const money = {};
    for (const t of TEAMS) {
      const side = this.side[t];
      for (const pid of this.teams[t].pids) {
        const r = buy[t].players[pid];
        const inv = r.inv;
        const prim = E.isPrimary(inv.primary) ? inv.primary : null;
        money[pid] = r.money_after;
        scPlayers.push({
          pid, team: side, name: this.players.get(pid).name, spawn: 'random', hp: 100, armor: inv.armor, helmet: inv.helmet,
          weapon_id: prim || inv.secondary || RULES.defaultPistol[side], secondary_id: prim ? (inv.secondary || null) : null,
          has_defuser: side === 'CT' && inv.kit, utility: { smoke: inv.nades.smoke, flash: inv.nades.flash, he: inv.nades.he, molotov: inv.nades.molotov },
          brain: this.teams[t].brain, role: this.players.get(pid).awper ? 'awp' : undefined,
        });
      }
    }
    const clsBySide = { [this.side.A]: buy.A.cls_value, [this.side.B]: buy.B.cls_value };
    const scenario = {
      version: 1, name: `match_r${n + 1}`, description: `Match seed ${this.seed}, round ${n + 1}`,
      reference: clsBySide.T === 'full' && clsBySide.CT === 'full' ? 'full_buy' : 'other',
      t: 0, round_time: 115, bomb: { state: 'carried' }, players: scPlayers,
      economy: { money, cls: clsBySide, level_next: { [this.side.A]: E.nextLossLevel(this.teams.A.loss), [this.side.B]: E.nextLossLevel(this.teams.B.loss) } },
    };
    this.current = { n, half: h, seed, sides: { ...this.side }, buy, scenario, score_before: this.score() };
    return this.current;
  }

  loadRound() {
    if (!this.current) this.prepareRound();
    this.sim.loadScenario(this.current.scenario, { seed: this.current.seed });
    return this.sim.world;
  }

  // after the round is over in the sim: rewards, kept weapons, loss levels, score, side swap / overtime / match end
  finishRound() {
    const w = this.sim.world, cur = this.current, E = this.E;
    if (!w || !w.over || !cur) throw new Error('match: finishRound() before the round is over');
    const winSide = w.winner, reason = w.reason;
    const winTeam = this.teamOfSide(winSide);
    const events = w.events;
    const players = w.players.map((p) => ({ pid: p.pid, side: p.team, alive: p.alive }));
    const money = Object.fromEntries(w.players.map((p) => [p.pid, cur.scenario.economy.money[p.pid]]));
    const loss = { [this.side.A]: this.teams.A.loss, [this.side.B]: this.teams.B.loss };
    const lvlPaid = { T: E.nextLossLevel(loss.T), CT: E.nextLossLevel(loss.CT) };
    const rw = E.rewards({ winner: winSide, reason, events, players, money, loss });
    for (const t of TEAMS) {
      const side = this.side[t];
      this.teams[t].last = E.publicIncome({ side, won: side === winSide, reason, events, players, lossLevelPaid: lvlPaid[side] });
      this.teams[t].loss = rw.loss[side];
    }
    // survivors keep what they hold; the dead lose everything (they respawn with the default pistol)
    for (const p of w.players) {
      const mp = this.players.get(p.pid);
      mp.money = rw.players[p.pid].money;
      const side = p.team;
      if (!p.alive) { mp.inv = E.defaultInv(side); continue; }
      const prim = E.isPrimary(p.primary_id) ? p.primary_id : 0;
      const pistol = E.cat(p.secondary_id) === 'pistol' ? p.secondary_id : E.cat(p.primary_id) === 'pistol' ? p.primary_id : RULES.defaultPistol[side];
      const before = cur.buy[mp.team].players[p.pid].inv;
      mp.inv = { primary: prim, secondary: pistol, armor: p.armor, helmet: p.helmet && p.armor > 0, kit: !!p.has_defuser,
        nades: { smoke: p.utility.smoke || 0, flash: p.utility.flash || 0, he: p.utility.he || 0, molotov: p.utility.molotov || 0, decoy: before.nades.decoy || 0 } };
    }
    this.teams[winTeam].score++;
    const rec = {
      n: cur.n, round: cur.n + 1, half: cur.half, seed: cur.seed, sides: cur.sides, winner_side: winSide, winner_team: winTeam, reason,
      duration: Math.round((w.endT - w.t0) * 100) / 100, plant: (events.find((e) => e.type === 'plant') || {}).site || null,
      score_before: cur.score_before, score_after: this.score(),
      teams: Object.fromEntries(TEAMS.map((t) => {
        const b = cur.buy[t];
        return [t, {
          side: cur.sides[t], cls: b.cls, cls_value: b.cls_value, value: b.value, probs: b.probs, drops: b.drops,
          loss_level_paid: cur.sides[t] === winSide ? null : lvlPaid[cur.sides[t]],
          survivors: w.players.filter((p) => p.team === cur.sides[t] && p.alive).length,
          players: this.teams[t].pids.map((pid) => {
            const bp = b.players[pid], r = rw.players[pid];
            return { pid, name: this.players.get(pid).name, awper: this.players.get(pid).awper, money_start: bp.money_before, spent: bp.spent,
              bought: bp.bought, received_from: bp.received_from, dropped_to: bp.dropped_to, money_freeze_end: bp.money_after,
              value: E.equipValue(bp.inv, cur.sides[t]), primary: bp.inv.primary, armor: bp.inv.armor, helmet: bp.inv.helmet, kit: bp.inv.kit,
              alive: w.byPid.get(pid).alive, reward: { team: r.team, kills: r.kills, bomb: r.bomb, ct_bonus: r.ct_bonus }, money_end: r.money,
              kill_list: r.kill_list };
          }),
        }];
      })),
      saves: teamSaves(w), pickups: w.econ ? w.econ.pickups.slice() : [],
      kills: events.filter((e) => e.type === 'kill').map((e) => ({ t: e.t, pid: e.pid, attacker: e.attacker, weapon: e.weapon })),
    };
    this.history.push(rec);
    this._advance();
    this.current = null;
    return rec;
  }

  _advance() {
    const a = this.teams.A.score, b = this.teams.B.score;
    const n = this.n + 1;      // rounds played
    if (n <= 24) {
      if (a >= 13 || b >= 13) { this.over = true; this.winner = a > b ? 'A' : 'B'; }
    } else {
      const k = Math.floor((n - 25) / 6);          // overtime index of the round just played
      const need = 12 + 3 * k + 4;
      if (a >= need || b >= need) { this.over = true; this.winner = a > b ? 'A' : 'B'; }
      else if ((n - 24) % 6 === 0 && k + 1 >= this.maxOvertimes) { this.over = true; this.winner = null; }
    }
    this.n = n;
  }

  playRound(opts = {}) {
    this.prepareRound();
    this.loadRound();
    if (opts.onWorld) opts.onWorld(this.sim.world, this.current);
    this.sim.run({ until: 'end' });
    return this.finishRound();
  }

  play(opts = {}) {
    while (!this.over) this.playRound(opts);
    return this.summary();
  }

  summary() {
    return { seed: this.seed, over: this.over, winner: this.winner, score: this.score(), rounds: this.history.length,
      awpers: { A: this.teams.A.awper, B: this.teams.B.awper } };
  }

  // scoreboard for a UI
  scoreboard() {
    const h = halfOf(this.n);
    return {
      round: this.n + 1, half: h.label, score: this.score(), sides: { ...this.side }, over: this.over, winner: this.winner,
      teams: Object.fromEntries(TEAMS.map((t) => [t, { name: this.teams[t].name, side: this.side[t], score: this.teams[t].score,
        loss_level: this.teams[t].loss.level, next_loss_bonus: this.E.lossPay(this.E.nextLossLevel(this.teams[t].loss)),
        players: this.teams[t].pids.map((pid) => { const p = this.players.get(pid); return { pid, name: p.name, money: p.money, awper: p.awper, inv: p.inv }; }) }])),
    };
  }
}

export { otherSide };
