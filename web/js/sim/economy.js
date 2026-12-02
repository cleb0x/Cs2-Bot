// CS2 economy (docs/SIM.md "Economy"): the money rules from the game files, the measured pro buy, drop and save
// choices of web/data/stats/economy.json, ground weapons and pickups. Pure ES module, no DOM, deterministic.
//
//   const E = makeEconomy(ctx)                       // ctx.weapons (weapons.json), ctx.economy (economy.json)
//   E.newLoss()                                       // loss-bonus state of a team at a half start
//   E.buyPhase({ side, players, n, pub, rng })        // team class, drops and each player's buy (see match.js)
//   E.rewards({ ... })                                // money after a round, per player with its breakdown
//   attachRoundEconomy(world, ctx, info)              // in-round: measured save decisions + ground weapons / pickups
//
// Every rule cites its convar (gamemode_competitive.cfg / convars.txt of GameTracking-CS2) or the measurement that
// checked it (economy.json `rules`). Every choice (class, buy, drop, save) is drawn from a distribution fitted to
// what pros chose in the same situation; nothing here is a hand-set weight or threshold.

import { makeRng } from './rng.js';
import { DEPLOY_S } from './world.js';

export const RULES = {
  startMoney: 800,                 // mp_startmoney
  maxMoney: 16000,                 // mp_maxmoney (no balance above it in the data)
  otStartMoney: 12500,             // measured: every overtime half starts with 12500 (40 of 40 players); convars.txt
                                   // default mp_overtime_startmoney 10000 is overridden by the tournament config
  maxRounds: 24,                   // mp_maxrounds: MR12, first to 13 (mp_match_can_clinch 1)
  otMaxRounds: 6,                  // mp_overtime_maxrounds: MR3, first to 4 in an overtime
  win: { ct_killed: 3250, t_killed: 3250, time_ran_out: 3250, bomb_exploded: 3500, bomb_defused: 3500 },
  // cash_team_elimination_bomb_map 3250, cash_team_win_by_time_running_out_bomb 3250,
  // cash_team_terrorist_win_bomb 3500, cash_team_win_by_defusing_bomb 3500 (competitive cfg; default 3250)
  lossBase: 1400,                  // cash_team_loser_bonus
  lossStep: 500,                   // cash_team_loser_bonus_consecutive_rounds
  lossMax: 4,                      // mp_consecutive_loss_max
  plantedButDefused: 600,          // cash_team_planted_bomb_but_defused (every T after a defuse)
  plant: 300, defuse: 300,         // cash_player_bomb_planted, cash_player_bomb_defused
  teamKill: -300,                  // cash_player_killed_teammate
  ctPerDeadT: 50,                  // cash_team_per_dead_enemy: measured for CTs only (+50 per dead T, wins and losses)
  nadeLimits: { total: 4, flash: 2, smoke: 1, he: 1, molotov: 1, decoy: 1 },   // ammo_grenade_limit_total 4, _flashbang 2
  defaultPistol: { T: 4, CT: 61 },  // mp_t_default_secondary glock; CT hkp2000 or the USP-S loadout item (pros: USP-S)
  dropGun: 'best',                 // mp_death_drop_gun 1
};

export const CLASSES = ['pistol', 'eco', 'force', 'full'];
const PRIMARY = new Set(['rifle', 'smg', 'sniper', 'shotgun', 'mg']);
const NADE_KINDS = ['smoke', 'flash', 'he', 'molotov', 'decoy'];
const NADE_ID = { T: { smoke: 45, flash: 43, he: 44, molotov: 46, decoy: 47 }, CT: { smoke: 45, flash: 43, he: 44, molotov: 48, decoy: 47 } };
// pickup opportunity: entering this 2-D radius (|dz| < PICKUP_DZ) of a gun on the ground, checked at 8 Hz. The radius is a
// proxy (no game-file value; dropped guns fly ~95 u from where the player died in the pro data), the same one the pro
// pickup measurement uses (economy.json pickups.radius_u, cs2bot/stats/econ_pickups.py), so the measured P(pickup) holds.
export const PICKUP_RADIUS = 128, PICKUP_DZ = 64;

const sigmoid = (x) => 1 / (1 + Math.exp(-x));

export function makeEconomy(ctx) {
  const W = ctx.weapons;
  const model = ctx.economy || null;
  const wpn = (id) => W[String(id)] || null;
  const cat = (id) => { const w = wpn(id); return w ? w.category : null; };
  const price = (id) => { const w = wpn(id); return !w || w.category === 'knife' || w.category === 'c4' ? 0 : (w.price || 0); };
  const killAward = (id) => { const w = wpn(id); return w && w.kill_award != null ? w.kill_award : 300; };
  const isPrimary = (id) => !!id && PRIMARY.has(cat(id));
  const KEVLAR = price(50) || 650, VESTHELM = price(51) || 1000, KIT = price(55) || 400;
  const HELMET = VESTHELM - KEVLAR;   // 350 for the helmet alone on full armor (measured: those buys leave no residual)
  const heldCat = (id) => {
    if (!id || !isPrimary(id)) return 0;
    const c = cat(id);
    if (c === 'rifle') return 2;
    if (c === 'sniper') return id === 40 ? 1 : 3;
    return 1;
  };
  const nadePrice = (side, k) => price(NADE_ID[side][k]);
  // the buy menu of each side: used_by_classes in items_game.txt (economy.json rules.buy_sides)
  const sides = model && model.rules && model.rules.buy_sides;
  const canBuy = (side, id) => !id || !sides || !sides[String(id)] || sides[String(id)].includes(side);

  // ------------------------------------------------------------ inventories
  const defaultInv = (side) => ({ primary: 0, secondary: RULES.defaultPistol[side], armor: 0, helmet: false, kit: false,
    nades: { smoke: 0, flash: 0, he: 0, molotov: 0, decoy: 0 } });
  function equipValue(inv, side) {
    let v = price(inv.primary) + price(inv.secondary) + (inv.armor > 0 ? (inv.helmet ? VESTHELM : KEVLAR) : 0) + (inv.kit ? KIT : 0);
    for (const k of NADE_KINDS) v += (inv.nades[k] || 0) * nadePrice(side, k);
    return v;
  }
  const classOf = (value) => {
    const b = model ? model.classes.borders : [7250, 14450];
    return value < b[0] ? 'eco' : value < b[1] ? 'force' : 'full';
  };
  function armorCost(target, armor, helmet) {
    if (target === 1) return armor < 100 ? KEVLAR : 0;
    if (target === 2) { if (armor >= 100) return helmet ? 0 : HELMET; return helmet ? KEVLAR : VESTHELM; }
    return 0;
  }

  // ------------------------------------------------------------ loss bonus (verified on every pro round, economy.json rules)
  // level 0-4 pays 1400 + 500 x level; a loss after a loss raises the level (max mp_consecutive_loss_max), a loss after a
  // win pays the current level, each win lowers it by one (mp_consecutive_loss_aversion 1), and each half starts as
  // after one loss (mp_starting_losses 1), so the pistol-round loser gets 1900.
  const newLoss = () => ({ level: 0, lastLoss: true });
  const nextLossLevel = (st) => (st.lastLoss ? Math.min(st.level + 1, RULES.lossMax) : st.level);
  const lossPay = (level) => RULES.lossBase + RULES.lossStep * level;
  function applyResult(st, won) {
    if (won) return { level: Math.max(0, st.level - 1), lastLoss: false };
    return { level: nextLossLevel(st), lastLoss: true };
  }

  // ------------------------------------------------------------ round rewards
  // events: the world's event log; players: [{ pid, side, alive }]; money: { pid: money before }; loss: { T, CT } states
  function rewards({ winner, reason, events, players, money, loss }) {
    const side = new Map(players.map((p) => [p.pid, p.side]));
    const out = {};
    const add = (pid, k, v) => {
      const o = out[pid];
      const before = o.money;
      o.money = Math.max(0, Math.min(RULES.maxMoney, o.money + v));
      o[k] += o.money - before;
    };
    for (const p of players) out[p.pid] = { money: money[p.pid] ?? 0, before: money[p.pid] ?? 0, kills: 0, bomb: 0, team: 0, ct_bonus: 0, kill_list: [] };
    // kill awards (weapons.json kill_award = weapons.vdata m_nKillAward), at the time of the kill
    for (const e of events) {
      if (e.type === 'kill' && e.attacker != null && e.attacker !== e.pid && out[e.attacker]) {
        const tk = side.get(e.attacker) === side.get(e.pid);
        const v = tk ? RULES.teamKill : killAward(e.weapon);
        add(e.attacker, 'kills', v);
        out[e.attacker].kill_list.push({ victim: e.pid, weapon: e.weapon, award: v });
      } else if (e.type === 'plant' && out[e.pid]) add(e.pid, 'bomb', RULES.plant);
      else if (e.type === 'defuse' && out[e.pid]) add(e.pid, 'bomb', RULES.defuse);
    }
    const newLossStates = {};
    const deadT = players.filter((p) => p.side === 'T' && !p.alive).length;
    for (const s of ['T', 'CT']) {
      const won = winner === s;
      const lvl = won ? null : nextLossLevel(loss[s]);
      newLossStates[s] = applyResult(loss[s], won);
      for (const p of players) {
        if (p.side !== s) continue;
        let team;
        if (won) team = RULES.win[reason] ?? 3250;
        else {
          team = lossPay(lvl) + (s === 'T' && reason === 'bomb_defused' ? RULES.plantedButDefused : 0);
          if (s === 'T' && reason === 'time_ran_out' && p.alive) team = 0;   // measured: 27 of 28 rounds (economy.json rules.round_end_money.loss_time_ran_out_alive_T)
        }
        add(p.pid, 'team', team);
        if (s === 'CT') add(p.pid, 'ct_bonus', RULES.ctPerDeadT * deadT);
        out[p.pid].loss_level = lvl;
      }
    }
    return { players: out, loss: newLossStates };
  }

  // ------------------------------------------------------------ public facts about a team's last round (scoreboard + kill feed)
  function publicIncome({ side, won, reason, events, players, lossLevelPaid }) {
    const ps = players.filter((p) => p.side === side);
    let award = 0;
    const deadT = players.filter((p) => p.side === 'T' && !p.alive).length;
    for (const p of ps) {
      if (won) award += RULES.win[reason] ?? 3250;
      else if (!(side === 'T' && reason === 'time_ran_out' && p.alive)) award += lossPay(lossLevelPaid) + (side === 'T' && reason === 'bomb_defused' ? RULES.plantedButDefused : 0);
      if (side === 'CT') award += RULES.ctPerDeadT * deadT;
    }
    const mine = new Set(ps.map((p) => p.pid));
    for (const e of events) {
      if (e.type === 'kill' && e.attacker != null && mine.has(e.attacker) && e.attacker !== e.pid) award += mine.has(e.pid) ? RULES.teamKill : killAward(e.weapon);
      if ((e.type === 'plant' || e.type === 'defuse') && mine.has(e.pid)) award += e.type === 'plant' ? RULES.plant : RULES.defuse;
    }
    return { won, survivors: ps.filter((p) => p.alive).length, income: award / Math.max(1, ps.length) };
  }

  // ------------------------------------------------------------ team buy class (multinomial logistic regression, economy.json team_buy)
  function teamFeatures({ side, players, n, own, enemy }) {
    const ms = players.map((p) => p.money).sort((a, b) => b - a);
    while (ms.length < 5) ms.push(0);
    const kept = players.reduce((s, p) => s + price(p.inv.primary), 0);
    const rifles = players.filter((p) => heldCat(p.inv.primary) >= 2).length;
    const le = enemy.last || {}, lo = own.last || {};
    return {
      side_T: side === 'T' ? 1 : 0, money_1: ms[0] / 1000, money_2: ms[1] / 1000, money_3: ms[2] / 1000, money_4: ms[3] / 1000, money_5: ms[4] / 1000,
      kept_value: kept / 1000, kept_rifles: rifles, own_level: own.loss.level, own_won_last: lo.won ? 1 : 0,
      enemy_level: enemy.loss.level, enemy_won_last: le.won ? 1 : 0, enemy_survivors_last: le.survivors || 0,
      enemy_income_last: (le.income || 0) / 1000, post_pistol: n === 1 || n === 13 ? 1 : 0, last_of_half: n === 11 || n === 23 ? 1 : 0,
      own_score: own.score, enemy_score: enemy.score, overtime: n >= 24 ? 1 : 0,
    };
  }
  function classProbs(f) {
    const m = model.team_buy;
    const z = m.features.map((k, i) => ((f[k] ?? 0) - m.mean[i]) / (m.std[i] || 1));
    const s = m.weights.map((w) => w.slice(0, -1).reduce((a, wi, i) => a + wi * z[i], 0) + w[w.length - 1]);
    const mx = Math.max(...s);
    const e = s.map((v) => Math.exp(v - mx));
    const t = e.reduce((a, b) => a + b, 0);
    return Object.fromEntries(m.classes.map((c, i) => [c, e[i] / t]));
  }

  // ------------------------------------------------------------ player buys (kernel-weighted pro baskets, economy.json baskets)
  const B = model ? model.baskets : null;
  const COL = B ? Object.fromEntries(B.columns.map((c, i) => [c, i])) : {};
  // a row's grenades, armor and kit are a loadout (what the pro held at freeze end): the player buys what he lacks of it.
  // Armor: what the pro bought, else the armor he held if the player has none, or the helmet he held (build_economy armor_goal).
  const FE = B && COL.smoke_fe != null;
  const nadeGoal = (r, k) => (FE ? r[COL[k + '_fe']] : r[COL[k]]);
  function armorGoal(r, inv) {
    if (r[COL.armor] || !FE) return r[COL.armor];
    const held = r[COL.armor_fe];
    if (held && inv.armor <= 0) return held;
    if (held === 2 && !inv.helmet) return 2;
    return 0;
  }
  function basketCost(r, side, inv) {
    let c = 0;
    if (r[COL.prim] && r[COL.prim] !== inv.primary) c += price(r[COL.prim]);
    if (r[COL.sec] && r[COL.sec] !== inv.secondary) c += price(r[COL.sec]);
    c += armorCost(armorGoal(r, inv), inv.armor, inv.helmet);
    if (side === 'CT' && (r[COL.kit] || (FE && r[COL.kit_fe])) && !inv.kit) c += KIT;
    let total = NADE_KINDS.reduce((s, k) => s + (inv.nades[k] || 0), 0);
    for (const k of NADE_KINDS) {
      const have = inv.nades[k] || 0;
      const add = Math.max(0, Math.min(FE ? nadeGoal(r, k) - have : r[COL[k]], RULES.nadeLimits[k] - have, RULES.nadeLimits.total - total));
      total += add;
      c += add * nadePrice(side, k);
    }
    return c;
  }
  // money: what he can spend now; kmoney: his money at the buy start (a drop giver's pro row also counts the drop he paid)
  function candidates(side, cls, held, awper, money, inv, kmoney = money) {
    const rows = B.rows[side];
    const ci = CLASSES.indexOf(cls);
    const tries = [(r) => r[0] === ci && r[2] === held && r[3] === awper, (r) => r[0] === ci && r[2] === held, (r) => r[0] === ci, () => true];
    let cand = rows;
    for (const t of tries) { cand = rows.filter(t); if (cand.length >= B.min_n) break; }
    const h = B.bandwidth;
    const out = [];
    for (const r of cand) {
      if ((r[COL.prim] !== inv.primary && !canBuy(side, r[COL.prim])) || (r[COL.sec] !== inv.secondary && !canBuy(side, r[COL.sec]))) continue;
      const cost = basketCost(r, side, inv);
      if (cost > money) continue;
      out.push({ r, cost, w: Math.exp(-0.5 * ((r[1] - kmoney) / h) ** 2) });
    }
    // a money level far from every pro row of the situation: fall back to the nearest affordable rows
    if (out.length && out.every((o) => o.w < 1e-12)) for (const o of out) o.w = Math.exp(-Math.abs(o.r[1] - kmoney) / h);
    return out;
  }
  function applyBasket(r, side, inv) {
    const bought = [];
    const o = { ...inv, nades: { ...inv.nades } };
    if (r[COL.prim] && r[COL.prim] !== o.primary) { o.primary = r[COL.prim]; bought.push(r[COL.prim]); }
    if (r[COL.sec] && r[COL.sec] !== o.secondary) { o.secondary = r[COL.sec]; bought.push(r[COL.sec]); }
    const ag = armorGoal(r, o);
    const ac = armorCost(ag, o.armor, o.helmet);
    if (ac > 0) { bought.push(ag === 2 ? (o.armor >= 100 ? 'helmet' : (o.helmet ? 'kevlar' : 'vesthelm')) : 'kevlar'); o.armor = 100; if (ag === 2) o.helmet = true; }
    if (side === 'CT' && (r[COL.kit] || (FE && r[COL.kit_fe])) && !o.kit) { o.kit = true; bought.push('kit'); }
    let total = NADE_KINDS.reduce((s, k) => s + (o.nades[k] || 0), 0);
    for (const k of NADE_KINDS) {
      const have = o.nades[k] || 0;
      const add = Math.max(0, Math.min(FE ? nadeGoal(r, k) - have : r[COL[k]], RULES.nadeLimits[k] - have, RULES.nadeLimits.total - total));
      for (let i = 0; i < add; i++) bought.push(NADE_ID[side][k]);
      o.nades[k] = (o.nades[k] || 0) + add; total += add;
    }
    return { inv: o, bought };
  }

  // ------------------------------------------------------------ drops (economy.json drops)
  const D = model ? model.drops : null;
  const MAIN_RIFLE = { T: 7, CT: 60 };
  function dropProb(f) {
    const z = D.features.map((k, i) => ((f[k] ?? 0) - D.mean[i]) / (D.std[i] || 1));
    return sigmoid(D.logit_weights.reduce((a, w, i) => a + w * z[i], 0) + D.logit_bias);
  }

  // ------------------------------------------------------------ the buy phase of one team
  // players: [{ pid, money, inv, awper }] (inv = what he kept), n: round number (0-based), own/enemy: { loss, last, score }
  function buyPhase({ side, players, n, own, enemy, rng, halfStart }) {
    const res = { side, n, cls: null, probs: null, features: null, drops: [], players: {} };
    for (const p of players) res.players[p.pid] = { money_before: p.money, kept: { ...p.inv, nades: { ...p.inv.nades } }, bought: [], spent: 0, dropped_to: null, received_from: null, received: 0 };
    if (!model) {
      res.cls = halfStart && n < 24 ? 'pistol' : 'full';
      for (const p of players) res.players[p.pid].inv = p.inv;
      return res;
    }
    if (halfStart && n < 24) res.cls = 'pistol';
    else {
      res.features = teamFeatures({ side, players, n, own, enemy });
      res.probs = classProbs(res.features);
      const cs = model.team_buy.classes;
      res.cls = cs[rng.weighted(cs.map((c) => res.probs[c]))];
    }
    const money = new Map(players.map((p) => [p.pid, p.money]));
    const inv = new Map(players.map((p) => [p.pid, { ...p.inv, nades: { ...p.inv.nades } }]));
    // drops first: every player without a kept primary may get one from a teammate with the measured P(receive | his money,
    // the richest teammate's money, side, class, AWPer); then the weapon, and the giver by the measured donor money rank
    if (res.cls === 'force' || res.cls === 'full') {
      const need = price(MAIN_RIFLE[side]) + VESTHELM;
      const cands = players.filter((p) => !isPrimary(inv.get(p.pid).primary)).sort((a, b) => money.get(a.pid) - money.get(b.pid) || a.pid - b.pid);
      for (const p of cands) {
        const others = players.filter((q) => q.pid !== p.pid);
        const richest = Math.max(...others.map((q) => money.get(q.pid)));
        const m = money.get(p.pid) / 1000;
        const pr = dropProb({ side_T: side === 'T' ? 1 : 0, full: res.cls === 'full' ? 1 : 0, money: m, money_vs_rifle_sq: (m - need / 1000) ** 2,
          richest_teammate_money: richest / 1000, awper: p.awper ? 1 : 0 });
        if (!(rng() < pr)) continue;
        // weapon: the measured mix of dropped primaries for this side and receiver role
        const wk = `${side}_${p.awper ? 'awper' : 'other'}`;
        const wmix = Object.entries(D.weapons[wk] || D.weapons[`${side}_other`] || {}).filter(([id]) => canBuy(side, +id));
        if (!wmix.length) continue;
        const gid = +wmix[rng.weighted(wmix.map(([, c]) => c))][0];
        // giver: by the measured money rank of givers among the teammates who can pay for it
        const ranked = others.slice().sort((a, b) => money.get(b.pid) - money.get(a.pid) || a.pid - b.pid);
        const rw = ranked.map((_, i) => (D.donor[`rank_${i + 1}`] || { share: 0 }).share);
        // a giver keeps a primary for himself: he kept one, or can still buy the side's rifle (450 of 463 pro givers hold a
        // primary at freeze end, 408 of them a kept one)
        const canGive = (q) => money.get(q.pid) >= price(gid) && (isPrimary(inv.get(q.pid).primary) || money.get(q.pid) - price(gid) >= price(MAIN_RIFLE[side]));
        const ok = ranked.map((q, i) => (canGive(q) ? rw[i] : 0));
        if (!ok.some((x) => x > 0)) continue;
        const g = ranked[rng.weighted(ok)];
        money.set(g.pid, money.get(g.pid) - price(gid));
        const pi = inv.get(p.pid);
        pi.primary = gid;
        res.players[g.pid].spent += price(gid);
        res.players[g.pid].dropped_to = p.pid;
        res.players[g.pid].bought.push(gid);
        res.players[p.pid].received_from = g.pid;
        res.players[p.pid].received = gid;
        res.drops.push({ from: g.pid, to: p.pid, weapon: gid, p: Math.round(pr * 1000) / 1000 });
      }
    }
    // each player's own buy, in pid order
    for (const p of players) {
      const m = money.get(p.pid);
      const pi = inv.get(p.pid);
      const held = heldCat(pi.primary);
      const cand = candidates(side, res.cls, held, p.awper ? 1 : 0, m, pi, p.money);
      const rec = res.players[p.pid];
      if (cand.length) {
        const pick = cand[rng.weighted(cand.map((c) => c.w))];
        const { inv: ni, bought } = applyBasket(pick.r, side, pi);
        // a new primary replaces the kept one (it is left in the spawn)
        inv.set(p.pid, ni);
        money.set(p.pid, m - pick.cost);
        rec.spent += pick.cost;
        rec.bought.push(...bought);
        rec.basket_money = pick.r[1];
      }
      rec.inv = inv.get(p.pid);
      rec.money_after = money.get(p.pid);
    }
    for (const p of players) res.players[p.pid].money_after = money.get(p.pid);
    res.value = players.reduce((s, p) => s + equipValue(res.players[p.pid].inv, side), 0);
    res.cls_value = res.cls === 'pistol' ? 'pistol' : classOf(res.value);
    return res;
  }

  // ------------------------------------------------------------ save hazard (economy.json saves)
  const S = model ? model.saves : null;
  function saveProb(f) {
    const z = S.features.map((k, i) => ((f[k] ?? 0) - S.mean[i]) / (S.std[i] || 1));
    return sigmoid(S.logit_weights.reduce((a, w, i) => a + w * z[i], 0) + S.logit_bias);
  }

  return {
    model, RULES, price, cat, killAward, isPrimary, heldCat, equipValue, classOf, armorCost, defaultInv,
    newLoss, nextLossLevel, lossPay, applyResult, canBuy, rewards, publicIncome, teamFeatures, classProbs, buyPhase, saveProb,
    prices: { KEVLAR, VESTHELM, KIT, HELMET },
  };
}

// ------------------------------------------------------------------ in-round economy: saves and ground weapons
// info (optional, from a match): { money: { pid: money at freeze end }, level_next: { T, CT }, cls: { T, CT } }.
// Without it (single-round scenarios) the money features take the pro medians of full-buy rounds (economy.json
// saves.defaults). Reads only what the player's team knows: own players, the scoreboard (enemies alive), the bomb as
// the team sees it (world.bombView) and the clock.
export function attachRoundEconomy(w, ctx, info = null) {
  const E = ctx.econ || (ctx.econ = makeEconomy(ctx));
  const S = E.model && E.model.saves;
  const rng = makeRng((w.seed >>> 0) ^ 0x2f6b1d3).fork('econ');
  const defaults = (S && S.defaults) || { money: 1200, team_money: 6000, own_level: 1 };
  const money = new Map();
  for (const p of w.players) money.set(p.pid, info && info.money && info.money[p.pid] != null ? info.money[p.pid] : defaults.money);
  const ctl = {
    // a scenario that starts mid-round (t > 0) starts right after its last kill or plant: one decision point at once
    saves: [], pickups: [], ground: [], decisions: 0, pick_decisions: 0, pending: w.t > 0,
    saving: (pid) => !!(w.byPid.get(pid) || {}).econSave,
    money: (pid) => money.get(pid),
  };
  w.econ = ctl;
  w.on((ev) => {
    if (ev.type === 'kill') {
      const a = ev.attacker != null ? w.byPid.get(ev.attacker) : null;
      const v = w.byPid.get(ev.pid);
      if (a && a !== v) money.set(a.pid, Math.min(E.RULES.maxMoney, Math.max(0, money.get(a.pid) + (a.team === v.team ? E.RULES.teamKill : E.killAward(ev.weapon)))));
      if (v) dropOnDeath(v);
      ctl.pending = true;
    } else if (ev.type === 'plant') {
      if (w.byPid.get(ev.pid)) money.set(ev.pid, Math.min(E.RULES.maxMoney, money.get(ev.pid) + E.RULES.plant));
      ctl.pending = true;
    }
  });
  // mp_death_drop_gun 1: the best gun falls where the player died (with the ammo left in it)
  function dropOnDeath(v) {
    const ids = [v.primary_id, v.secondary_id].filter((id) => id && (E.isPrimary(id) || E.cat(id) === 'pistol'));
    if (!ids.length) return;
    const best = ids.sort((a, b) => (E.isPrimary(b) - E.isPrimary(a)) || (E.price(b) - E.price(a)))[0];
    const a = v.ammo[best] || {};
    ctl.ground.push({ id: best, x: v.x, y: v.y, z: v.z, clip: a.clip ?? 0, reserve: a.reserve ?? 0, t: w.t, from: v.pid });
  }
  function decideSaves() {
    if (!S) return;
    for (const team of ['T', 'CT']) {
      const mates = w.players.filter((p) => p.team === team && p.alive);
      if (!mates.length) continue;
      // the scoreboard, live: the kill event fires before the team memory's next update (knowledge.js counts the same)
      const enemies = w.players.filter((q) => q.team !== team && q.alive).length;
      if (!enemies) continue;
      const bomb = w.bombView(team);
      const planted = bomb.state === 'planted';
      const left = Math.max(0, planted ? bomb.planted_t + w.rules.c4Timer - w.t : w.rules.roundTime - w.t);
      const teamMoney = mates.reduce((s, p) => s + money.get(p.pid), 0) + w.players.filter((p) => p.team === team && !p.alive).reduce((s, p) => s + money.get(p.pid), 0);
      const cls = info && info.cls ? info.cls[team] : 'full';
      const level = info && info.level_next ? info.level_next[team] : defaults.own_level;
      for (const p of mates) {
        if (p.econSave || p.brain !== 'rules') continue;
        const prim = E.isPrimary(p.primary_id) ? E.price(p.primary_id) : 0;
        const f = {
          T_pre: team === 'T' && !planted ? 1 : 0, T_post: team === 'T' && planted ? 1 : 0, CT_post: team === 'CT' && planted ? 1 : 0,
          left: left / 40, own_alive: mates.length, enemy_alive: enemies, hp: p.hp / 100, prim_value: prim / 1000,
          money: money.get(p.pid) / 1000, team_money: (info && info.money ? teamMoney : defaults.team_money) / 5000, own_level: level,
          eco: cls === 'eco' ? 1 : 0, force: cls === 'force' ? 1 : 0,
        };
        const pr = E.saveProb(f);
        ctl.decisions++;
        if (rng() < pr) { p.econSave = true; ctl.saves.push({ pid: p.pid, team, t: Math.round(w.t * 100) / 100, p: Math.round(pr * 1000) / 1000, planted }); }
      }
    }
  }
  // pickups (economy.json pickups): a living player who enters the reach of a primary on the ground picks it up with the
  // measured P(pickup | what he holds, the gun, side, players alive, round time, bomb as his team knows it); one draw per
  // entry, at 8 Hz like the measurement. A swap leaves his own primary where he stands.
  const PK = E.model && E.model.pickups;
  const R2 = ((PK && PK.radius_u) || PICKUP_RADIUS) ** 2, DZ = (PK && PK.dz_u) || PICKUP_DZ;
  const inside = new Set();
  let gseq = 0;
  for (const g of ctl.ground) g.k = gseq++;
  const pickProb = (p, g) => {
    const team = p.team, own = E.isPrimary(p.primary_id) ? p.primary_id : 0;
    const oc = E.heldCat(own), gc = E.heldCat(g.id);
    const f = { own_1: +(oc === 1), own_2: +(oc === 2), own_3: +(oc === 3), ground_2: +(gc === 2), ground_3: +(gc === 3),
      dprice: (E.price(g.id) - E.price(own)) / 1000, side_T: team === 'T' ? 1 : 0, own_side_gun: E.canBuy(team, g.id) ? 1 : 0,
      own_alive: w.players.filter((q) => q.team === team && q.alive).length,
      enemy_alive: w.players.filter((q) => q.team !== team && q.alive).length,   // the scoreboard, live (knowledge.js counts the same)
      t: w.t / 115, planted: w.bombView(team).state === 'planted' ? 1 : 0 };
    const z = PK.features.map((k, i) => ((f[k] ?? 0) - PK.mean[i]) / (PK.std[i] || 1));
    return sigmoid(PK.logit_weights.reduce((a, wi, i) => a + wi * z[i], 0) + PK.logit_bias);
  };
  function pickups() {
    const now = new Set();
    for (const p of w.players) {
      if (!p.alive || p.driver) continue;          // a recorded pro (Pros vs bots) keeps his recorded weapon
      for (let i = 0; i < ctl.ground.length; i++) {
        const g = ctl.ground[i];
        if (g.k == null) g.k = gseq++;
        if (!E.isPrimary(g.id) || g.t >= w.t) continue;
        if ((g.x - p.x) ** 2 + (g.y - p.y) ** 2 > R2 || Math.abs(g.z - p.z) >= DZ) continue;
        const key = p.pid * 1e6 + g.k;
        now.add(key);
        if (inside.has(key) || !PK) continue;
        const pr = pickProb(p, g);
        ctl.pick_decisions++;
        if (!(rng() < pr)) continue;
        ctl.ground.splice(i, 1);
        const old = E.isPrimary(p.primary_id) ? p.primary_id : null;
        if (old) {
          const a = p.ammo[old] || {};
          ctl.ground.push({ id: old, x: p.x, y: p.y, z: p.z, clip: a.clip ?? 0, reserve: a.reserve ?? 0, t: w.t, from: p.pid, k: gseq++ });
          delete p.ammo[old];
        } else if (p.secondary_id == null && E.cat(p.primary_id) === 'pistol') p.secondary_id = p.primary_id;
        const holding = p.weapon_id === old || (!old && p.weapon_id === p.primary_id);
        p.primary_id = g.id;
        p.ammo[g.id] = { clip: g.clip, reserve: g.reserve };
        if (holding) { p.weapon_id = g.id; p.reloading = false; p.next_fire = Math.max(p.next_fire, w.t + DEPLOY_S); p.scoped = false; }
        ctl.pickups.push({ pid: p.pid, id: g.id, from: g.from, own: old, t: Math.round(w.t * 100) / 100, p: Math.round(pr * 1000) / 1000 });
        break;
      }
    }
    inside.clear();
    for (const k of now) inside.add(k);
  }
  w.hooks.push(() => {
    if (w.over) return;
    if (ctl.pending) { ctl.pending = false; decideSaves(); }
    if ((w.tick & 7) === 0) pickups();     // 8 Hz, as measured
  });
  return ctl;
}
