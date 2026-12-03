// Pros vs bots: put the bots in for one side of real pro rounds and compare with the real players they replace
// (docs/PROS_VS_BOTS.md). Writes web/data/pvb/summary.json.
//
//   node tools/pros_vs_bots.mjs                     # all val+test rounds ($CS2_PROCESSED/pvb, cs2bot/paths.py) + the 24 shipped
//   node tools/pros_vs_bots.mjs --rounds 8          # quick: first 8 rounds of each set
//   options: --data <dir> --workers 4 --modes rules,still --out web/data/pvb/summary.json --no-shipped --seed 1
//
// Per round and side: situation windows (round start, +20 s, +45 s, 2 s after the plant; until the first kill involving
// the bot side or 30 s / 15 s) with the bots (rule brain), a 'stand still' baseline and two real-pro baselines (analytic,
// from recordings only): 'another pro' (the same side's real players of one random round of another match, from the same
// moment, paired by nearest start position) and 'nearest-spot pro' (for each real player, the same-side real player of
// any round of another match who stood nearest to him at the same moment). Then the full round from the start with the
// drop-out rule. Also the shot-model validation: every real gun shot traced against the real opponents.

import fs from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const flag = (k) => args.includes('--' + k);
// default: $CS2_PROCESSED/pvb ($CS2BOT_DATA/processed, ~/cs2-data/processed; cs2bot/paths.py)
const DATA = opt('data', path.join(process.env.CS2_PROCESSED || path.join(process.env.CS2BOT_DATA || path.join(os.homedir(), 'cs2-data'), 'processed'), 'pvb'));
const OUT = path.resolve(root, opt('out', 'web/data/pvb/summary.json'));
const WORKERS = +opt('workers', Math.min(4, os.cpus().length));
const MODES = opt('modes', 'rules,still').split(',');
const NROUNDS = +opt('rounds', 0);
const SEED = +opt('seed', 1);

// ------------------------------------------------------------------ worker
async function worker() {
  const { loadContext, createSim, makeFileFetch } = await import('../web/js/sim/index.js');
  const { prepareRecording, PvbRound, windowStarts, startTime, sampleTrack } = await import('../web/js/sim/recorded.js');
  const { makeShotModel } = await import('../web/js/sim/shotmodel.js');
  const { recordingFrames, windowMetrics, otherProMetrics, roundMetrics } = await import('../web/js/sim/pvbmetrics.js');
  const { makeRng } = await import('../web/js/sim/rng.js');
  const job = JSON.parse(await fs.readFile(process.env.PVB_JOB_FILE, 'utf8'));
  const fetchFs = makeFileFetch((p) => fs.readFile(p));
  const ctx = await loadContext({ base: root + '/web/', fetch: fetchFs });
  const sm = makeShotModel(ctx.weapons, JSON.parse(await fs.readFile(path.join(root, 'web/data/pvb/shot_model.json'), 'utf8')));
  const extras = job.shipped ? JSON.parse(await fs.readFile(path.join(root, 'web/data/pvb/extras.json'), 'utf8')).rounds : null;
  const sim = await createSim({ ctx });
  const cache = new Map();
  const load = async (e) => {
    if (cache.has(e.id)) return cache.get(e.id);
    const doc = JSON.parse(await fs.readFile(path.join(job.dir, e.file), 'utf8'));
    const rec = prepareRecording(doc, { extras: extras ? extras[e.id] : null, duration: e.duration, id: e.id });
    const v = { rec, rf: recordingFrames(rec, ctx.los) };
    if (cache.size > 24) cache.delete(cache.keys().next().value);
    cache.set(e.id, v);
    return v;
  };
  const byId = new Map(job.all.map((o) => [o.id, o]));
  const hash = (s) => { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return h; };
  const out = { windows: [], rounds: [], shots: {}, flash: {}, timing: { ms: 0, windows: 0, rounds: 0 } };
  const t00 = Date.now();
  for (const e of job.entries) {
    const { rec, rf } = await load(e);
    validateShots(rec, sm, ctx, out.shots, makeRng(hash(e.id) ^ job.seed), sampleTrack);
    await validateFlashes(rec, sim, sm, PvbRound, out.flash);
    for (const side of ['T', 'CT']) {
      // the other round for the 'random other pro' baseline: a different round of the set, seeded
      const rng = makeRng(hash(e.id + side) ^ job.seed);
      const others = job.all.filter((o) => o.id !== e.id && o.match_id !== e.match_id);
      const oe = others[rng.int(others.length)];
      const oth = await load(oe);
      for (const st of windowStarts(rec)) {
        const seed = (hash(`${e.id}:${side}:${st.key}`) ^ job.seed) >>> 0;
        // both sides need someone alive at the start
        const aliveAt = (team) => [...rec.tracks].some(([pid, tr]) => tr.team === team && rec.deathT.get(pid) > st.t + 1e-6);
        if (!aliveAt('T') || !aliveAt('CT')) continue;
        let rulesEnd = null;
        for (const mode of job.modes) {
          const t0 = Date.now();
          const pvb = new PvbRound(sim, rec, { botSide: side, start: st.t, brain: mode, seed, shotModel: sm });
          pvb.horizon = st.horizon; pvb.startKey = st.key;
          await pvb.init();
          const tH = Math.min(st.t + st.horizon, rec.roundEndT);
          const w = pvb.world;
          const isFirstKill = (ev) => ev.type === 'kill' && !ev.rec && (w.byPid.get(ev.pid).team === side || (ev.attacker != null && w.byPid.get(ev.attacker).team === side));
          let killed = false;
          const off = sim.on('event', (ev) => { if (isFirstKill(ev)) killed = true; });
          while (!w.over && !killed && w.t < tH - 1e-9) sim.step(1);
          off();
          const tEnd = w.t;
          if (mode === 'rules') rulesEnd = tEnd;
          const m = windowMetrics({ rec, rf, pvb, tEnd });
          m.id = e.id; m.mode = mode; m.ended = killed ? 'kill' : w.over ? 'round_end:' + w.reason : 'horizon';
          m.dropouts = pvb.dropouts.length;
          out.windows.push(m);
          out.timing.windows++; out.timing.ms += Date.now() - t0;
          // the round-start window continues as the full round (same run, drop-out rule)
          if (st.key === 'start') {
            const t1 = Date.now();
            pvb.run({ until: 'end', maxSeconds: 250 });
            const r = roundMetrics({ rec, pvb });
            r.mode = mode;
            r.real_alive_at_end = [...rec.tracks].filter(([pid, tr]) => tr.team === side && rec.deathT.get(pid) > rec.roundEndT).length;
            out.rounds.push(r);
            out.timing.rounds++; out.timing.ms += Date.now() - t1;
          }
        }
        // baseline: another round's real players of the same side, from the same moment
        const t0o = startTime(oth.rec, st.key);
        if (t0o != null && t0o < oth.rec.roundEndT - 1) {
          const tEnd = Math.min(rulesEnd ?? st.t + st.horizon, st.t + Math.min(st.horizon, oth.rec.roundEndT - t0o));
          const m = otherProMetrics({ rec, rf, other: oth.rec, orf: oth.rf, t0: st.t, t0o, tEnd, side });
          if (m) { Object.assign(m, { id: e.id, other_id: oe.id, mode: 'other_pro', side, start: st.key, t0: st.t, tEnd, dur: tEnd - st.t }); out.windows.push(m); }
        }
        // baseline: for each real player, the nearest same-side real player at the same moment in a round of another match
        const near = (job.near[e.id] || {})[st.key] || [];
        const groups = new Map();
        for (const [pid, oid, opid] of near) {
          if (rec.tracks.get(pid).team !== side) continue;
          if (!groups.has(oid)) groups.set(oid, []);
          groups.get(oid).push([pid, opid]);
        }
        const nb = [];
        let nEnd = st.t;
        for (const [oid, pairs] of groups) {
          const oo = await load(byId.get(oid));
          const t0n = startTime(oo.rec, st.key);
          if (t0n == null) continue;
          const tEnd = Math.min(rulesEnd ?? st.t + st.horizon, st.t + Math.min(st.horizon, oo.rec.roundEndT - t0n));
          const m = otherProMetrics({ rec, rf, other: oo.rec, orf: oo.rf, t0: st.t, t0o: t0n, tEnd, side, pairs });
          if (m) { for (const b of m.bots) b.other_id = oid; nb.push(...m.bots); nEnd = Math.max(nEnd, tEnd); }
        }
        if (nb.length) out.windows.push({ id: e.id, mode: 'nearest_pro', side, start: st.key, t0: st.t, tEnd: nEnd, dur: nEnd - st.t, bots: nb });
      }
    }
    process.stderr.write(`[w${job.wi}] ${e.id} done (${((Date.now() - t00) / 1000).toFixed(0)} s)\n`);
  }
  out.timing.wall_s = (Date.now() - t00) / 1000;
  await fs.writeFile(job.outFile, JSON.stringify(out));
}

// Shot-model validation: every real gun shot of the round traced against the real opponents (lag-compensated poses at
// 16 Hz), compared with the real bullet hurts at that tick.
function validateShots(rec, sm, ctx, acc, rng, sampleTrack) {
  const W = ctx.weapons;
  const hurts = new Map();
  for (const ev of rec.events) if (ev.type === 'hurt' && ev.attacker != null && ev.weapon && sm.isGun(ev.weapon)) {
    const k = Math.round(ev.f * 4) + ':' + ev.attacker;
    if (!hurts.has(k)) hurts.set(k, ev);
  }
  for (const [pid, fires] of rec.firesBy) {
    const team = rec.tracks.get(pid).team;
    const tr = sm.tracker();
    for (const f of fires) {
      if (!sm.isGun(f.weapon) || f.yaw == null) continue;
      const cat = W[String(f.weapon)].category;
      const duck = (f.duck || 0) >= 0.5;
      const ts = tr.shot(f.t, f.weapon, { duck, scoped: !!f.sc });
      if (f.t > rec.roundEndT) continue;
      const tl = f.t - sm.lagTicks / 64;
      const targets = [];
      for (const [q, qt] of rec.tracks) {
        if (qt.team === team || rec.deathT.get(q) < f.t - 1e-6) continue;
        const s = sampleTrack(qt, Math.max(0, tl), rec.hz);
        targets.push({ pid: q, x: s.x, y: s.y, z: s.z, yaw: s.yaw, ducking: !!(s.flags & 8) });
      }
      const r = sm.resolve({ ox: f.x, oy: f.y, oz: f.z + 64 - 18 * (f.duck || 0), yaw: f.yaw, pitch: f.pitch, weaponId: f.weapon, k: ts.k,
        penalty: ts.penalty, speed: f.spd, duck, scoped: !!f.sc, air: !!f.air, rng, targets, los: ctx.los });
      const real = hurts.get(Math.round(f.f * 4) + ':' + pid);
      const a = acc[cat] || (acc[cat] = { shots: 0, real_hits: 0, sim_hits: 0, both: 0, same_victim: 0, real_head: 0, sim_head: 0 });
      a.shots++;
      if (real) { a.real_hits++; if (real.hg === 'head') a.real_head++; if (real.hg) a.real_hg = (a.real_hg || 0) + 1; }
      if (r.hit) { a.sim_hits++; if (r.hit.hitgroup === 'head') a.sim_head++; }
      if (real && r.hit) { a.both++; if (r.hit.pid === real.pid) a.same_victim++; }
    }
  }
}

// Flash-rule validation: the whole real round replayed with both sides recorded (real positions and real views, so the
// players' real turning away is in it), the recorded flashes popping at their real points and times; the simulator's
// flash rule (grenades.js, fit of utility.json flash.fit) decides who is blinded and for how long. Compared with the
// measured pro rates (utility.json flash.per_flash.all, the 6 matches that log player_blind).
async function validateFlashes(rec, sim, sm, PvbRound, acc) {
  const pvb = new PvbRound(sim, rec, { botSide: 'CT', start: rec.roundEndT, brain: 'still', seed: 1, shotModel: sm });
  await pvb.init();
  for (const ev of pvb.world.events) {
    if (ev.type !== 'flash' || ev.pid == null || ev.t > rec.roundEndT + 1e-6) continue;
    const tr = rec.tracks.get(ev.pid);
    if (!tr) continue;
    const a = acc[tr.team] || (acc[tr.team] = { flashes: 0, enemies: 0, teammates: 0, enemy_over_1s: 0, enemy_dur: [], team_dur: [] });
    a.flashes++;
    for (const b of ev.blinded || []) {
      if (b.pid === ev.pid) continue;
      const vt = rec.tracks.get(b.pid) ? rec.tracks.get(b.pid).team : null;
      if (vt === tr.team) { a.teammates++; a.team_dur.push(b.dur); } else { a.enemies++; a.enemy_dur.push(b.dur); if (b.dur > 1) a.enemy_over_1s++; }
    }
  }
}

// ------------------------------------------------------------------ aggregation
const q = (arr, p) => { if (!arr.length) return null; const s = arr.slice().sort((a, b) => a - b); const x = (s.length - 1) * p, i = Math.floor(x); return s[i] + (s[Math.min(s.length - 1, i + 1)] - s[i]) * (x - i); };
const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const INT = ['hold', 'peek', 'push', 'fall_back', 'rotate', 'plant', 'defuse'];

function aggWindows(ws) {
  const bots = ws.flatMap((w) => w.bots);
  const dist = {};
  for (const h of [0, 2, 5, 10, 15]) {
    const v = bots.map((b) => b.dist[h]).filter((x) => x != null);
    dist[h] = { p25: r3(q(v, 0.25)), p50: r3(q(v, 0.5)), p75: r3(q(v, 0.75)), mean: r3(v.reduce((s, x) => s + x, 0) / (v.length || 1)), n: v.length,
      under_300: r3(v.filter((x) => x < 300).length / (v.length || 1)) };
  }
  const ps = bots.reduce((s, b) => s + b.place_same, 0), pn = bots.reduce((s, b) => s + b.place_n, 0);
  const yd = bots.flatMap((b) => b.yaw_diff);
  const labels = bots.flatMap((b) => b.labels);
  const distr = (k) => { const c = Object.fromEntries(INT.map((x) => [x, 0])); for (const l of labels) c[l[k]]++; const n = labels.length || 1; return Object.fromEntries(INT.map((x) => [x, r3(c[x] / n)])); };
  const confusion = Object.fromEntries(INT.map((g) => [g, Object.fromEntries(INT.map((b) => [b, 0]))]));
  for (const [b, g] of labels) confusion[g][b]++;
  const fk = ws.filter((w) => w.first_kill);
  const simK = fk.filter((w) => w.first_kill.sim), realK = fk.filter((w) => w.first_kill.real), both = fk.filter((w) => w.first_kill.sim && w.first_kill.real);
  const ab = bots.filter((b) => b.alive_end != null);
  const withDmg = bots.filter((b) => b.dmg);
  return {
    windows: ws.length, bot_windows: bots.length, mean_duration_s: r3(ws.reduce((s, w) => s + (w.dur || 0), 0) / (ws.length || 1)),
    dist_to_real: dist,
    same_callout: r3(ps / (pn || 1)), same_callout_n: pn,
    view_diff_deg: { p25: r3(q(yd, 0.25)), p50: r3(q(yd, 0.5)), p75: r3(q(yd, 0.75)), within_30: r3(yd.filter((x) => x <= 30).length / (yd.length || 1)), n: yd.length },
    intent: { agreement: r3(labels.filter(([b, g]) => b === g).length / (labels.length || 1)), n: labels.length, bot: distr(0), real: distr(1), confusion_real_by_bot: confusion },
    first_kill: fk.length ? {
      windows_with_sim_kill: r3(simK.length / fk.length), windows_with_real_kill: r3(realK.length / fk.length),
      same_pair_given_both: r3(both.filter((w) => w.first_kill.same_pair).length / (both.length || 1)),
      same_players_given_both: r3(both.filter((w) => w.first_kill.same_players).length / (both.length || 1)), n_both: both.length,
      bot_side_won_sim: r3(simK.filter((w) => w.first_kill.sim.side_won === 'bot_side').length / (simK.length || 1)),
      replaced_side_won_real: r3(realK.filter((w) => w.first_kill.real.side_won === 'bot_side').length / (realK.length || 1)),
      same_winner_given_both: r3(both.filter((w) => w.first_kill.sim.side_won === w.first_kill.real.side_won).length / (both.length || 1)),
      sim_first_kill_t_p50: r3(q(simK.map((w) => w.first_kill.sim.t), 0.5)), real_first_kill_t_p50: r3(q(realK.map((w) => w.first_kill.real.t), 0.5)),
    } : null,
    survival: { bot: r3(ab.filter((b) => b.alive_end).length / (ab.length || 1)), real: r3(ab.filter((b) => b.ghost_alive_end).length / (ab.length || 1)), n: ab.length },
    damage_per_player: withDmg.length ? {
      bot_dealt: r3(withDmg.reduce((s, b) => s + b.dmg.dealt, 0) / withDmg.length), bot_taken: r3(withDmg.reduce((s, b) => s + b.dmg.taken, 0) / withDmg.length),
      real_dealt: r3(withDmg.reduce((s, b) => s + b.ghost_dmg.dealt, 0) / withDmg.length), real_taken: r3(withDmg.reduce((s, b) => s + b.ghost_dmg.taken, 0) / withDmg.length),
    } : null,
    ended: ws.reduce((c, w) => { if (w.ended) c[w.ended] = (c[w.ended] || 0) + 1; return c; }, {}),
  };
}

function aggRounds(rs) {
  const out = { rounds: rs.length, outcome: {}, by_reason: {}, kills: { bots: 0, pros: 0, other: 0 }, dropouts_per_round: 0 };
  for (const r of rs) {
    out.outcome[r.outcome] = (out.outcome[r.outcome] || 0) + 1;
    const k = `${r.outcome}:${r.reason}`; out.by_reason[k] = (out.by_reason[k] || 0) + 1;
    for (const x of ['bots', 'pros', 'other']) out.kills[x] += r.kills[x];
    out.dropouts_per_round += r.dropouts.length / rs.length;
  }
  out.kd_bots_vs_pros = r3(out.kills.bots / Math.max(1, out.kills.pros));
  out.dropouts_per_round = r3(out.dropouts_per_round);
  const decided = rs.filter((r) => r.outcome !== 'undecided');
  out.decided = decided.length;
  out.bot_win_share_of_decided = r3(decided.filter((r) => r.outcome === 'bots').length / (decided.length || 1));
  out.real_side_win_share = r3(rs.filter((r) => r.real_side_won).length / (rs.length || 1));
  out.bot_dmg_per_round = r3(rs.reduce((s, r) => s + r.bot_dmg, 0) / (rs.length || 1));
  out.pro_dmg_per_round = r3(rs.reduce((s, r) => s + r.pro_dmg, 0) / (rs.length || 1));
  // where they die: callouts of bot deaths (sim) vs deaths of the real players they replaced
  const hist = (arr) => { const c = {}; for (const d of arr) c[d.place || '?'] = (c[d.place || '?'] || 0) + 1; return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 10); };
  out.death_places = { bots: hist(rs.flatMap((r) => r.bot_deaths)), real: hist(rs.flatMap((r) => r.real_deaths)) };
  out.deaths_per_round = { bots: r3(rs.reduce((s, r) => s + r.bot_deaths.length, 0) / (rs.length || 1)), real: r3(rs.reduce((s, r) => s + r.real_deaths.length, 0) / (rs.length || 1)) };
  out.death_t_p50 = { bots: r3(q(rs.flatMap((r) => r.bot_deaths.map((d) => d.t)), 0.5)), real: r3(q(rs.flatMap((r) => r.real_deaths.map((d) => d.t)), 0.5)) };
  out.alive_at_end = { bots: r3(rs.reduce((s, r) => s + r.alive.bots, 0) / (rs.length || 1)), real_at_real_end: r3(rs.reduce((s, r) => s + r.real_alive_at_end, 0) / (rs.length || 1)) };
  return out;
}

function aggShots(acc) {
  const out = {};
  for (const [c, a] of Object.entries(acc)) {
    if (a.shots < 20) continue;
    out[c] = { shots: a.shots, real_hits_per_shot: r3(a.real_hits / a.shots), sim_hits_per_shot: r3(a.sim_hits / a.shots),
      sim_hit_given_real_hit: r3(a.both / (a.real_hits || 1)), real_hit_given_sim_hit: r3(a.both / (a.sim_hits || 1)),
      same_victim_given_both: r3(a.same_victim / (a.both || 1)),
      head_share_real: a.real_hg ? r3(a.real_head / a.real_hg) : null, head_share_sim: r3(a.sim_head / (a.sim_hits || 1)) };
  }
  return out;
}

function aggFlashes(parts, U) {
  const out = { method: 'real rounds replayed with both sides recorded; sim flash rule on real poses and views', sides: {} };
  for (const s of ['T', 'CT']) {
    const a = { flashes: 0, enemies: 0, teammates: 0, enemy_over_1s: 0, enemy_dur: [], team_dur: [] };
    for (const p of parts) { const x = p.flash[s]; if (!x) continue; for (const k of Object.keys(a)) a[k] = Array.isArray(a[k]) ? a[k].concat(x[k]) : a[k] + x[k]; }
    out.sides[s] = { flashes: a.flashes, enemies_blinded_per_flash: r3(a.enemies / (a.flashes || 1)), teammates_blinded_per_flash: r3(a.teammates / (a.flashes || 1)),
      enemy_blind_over_1s_per_flash: r3(a.enemy_over_1s / (a.flashes || 1)), enemy_blind_s_p50: r3(q(a.enemy_dur, 0.5)), team_blind_s_p50: r3(q(a.team_dur, 0.5)) };
  }
  const pf = U && U.flash && U.flash.per_flash ? U.flash.per_flash.all : null;
  out.pro_reference = pf ? { source: 'web/data/stats/utility.json flash.per_flash.all (matches: flash.blind_matches)', ...pf,
    enemy_blind_s_p50: { T: U.flash.enemy_blind_s.T.p50, CT: U.flash.enemy_blind_s.CT.p50 }, team_blind_s_p50: U.flash.team_blind_s.p50 } : null;
  return out;
}

function summarize(parts, U) {
  const windows = parts.flatMap((p) => p.windows), rounds = parts.flatMap((p) => p.rounds);
  const shots = {};
  for (const p of parts) for (const [c, a] of Object.entries(p.shots)) { const s = shots[c] || (shots[c] = {}); for (const [k, v] of Object.entries(a)) s[k] = (s[k] || 0) + v; }
  const modes = [...new Set(windows.map((w) => w.mode))];
  const win = {};
  for (const m of modes) {
    const ws = windows.filter((w) => w.mode === m);
    win[m] = { all: aggWindows(ws), by_side: {}, by_start: {} };
    for (const s of ['T', 'CT']) win[m].by_side[s] = aggWindows(ws.filter((w) => w.side === s));
    for (const k of ['start', 't20', 't45', 'plant']) win[m].by_start[k] = aggWindows(ws.filter((w) => w.start === k));
    win[m].by_start.mid = aggWindows(ws.filter((w) => w.start !== 'start'));   // the mid-round take-overs together
  }
  const rnd = {};
  for (const m of [...new Set(rounds.map((r) => r.mode))]) {
    const rs = rounds.filter((r) => r.mode === m);
    rnd[m] = { all: aggRounds(rs), by_side: { T: aggRounds(rs.filter((r) => r.botSide === 'T')), CT: aggRounds(rs.filter((r) => r.botSide === 'CT')) } };
  }
  return { windows: win, full_rounds: rnd, shot_validation: aggShots(shots), flash_validation: aggFlashes(parts, U),
    timing: { worker_ms: parts.reduce((s, p) => s + p.timing.ms, 0), window_runs: parts.reduce((s, p) => s + p.timing.windows, 0), round_runs: parts.reduce((s, p) => s + p.timing.rounds, 0) } };
}

// For every round, start moment and real player alive then: the same-side real player of a round of another match who
// stood nearest (3-D) at the same moment ('nearest-spot pro' baseline). { <round id>: { <start key>: [[pid, other round id,
// other pid, distance]] } }
async function nearestPros(dir, entries, pool, shipped) {
  const { prepareRecording, windowStarts, sampleTrack } = await import('../web/js/sim/recorded.js');
  const extras = shipped ? JSON.parse(await fs.readFile(path.join(root, 'web/data/pvb/extras.json'), 'utf8')).rounds : null;
  const rows = [];
  for (const e of pool) {
    const doc = JSON.parse(await fs.readFile(path.join(dir, e.file), 'utf8'));
    const rec = prepareRecording(doc, { extras: extras ? extras[e.id] : null, duration: e.duration, id: e.id });
    for (const st of windowStarts(rec)) for (const [pid, tr] of rec.tracks) {
      if (!(rec.deathT.get(pid) > st.t + 1e-6)) continue;
      const s = sampleTrack(tr, st.t, rec.hz);
      rows.push({ id: e.id, match_id: e.match_id, key: st.key, team: tr.team, pid, x: s.x, y: s.y, z: s.z });
    }
  }
  const ids = new Set(entries.map((e) => e.id));
  const out = {};
  for (const a of rows) {
    if (!ids.has(a.id)) continue;
    let best = null, bd = Infinity;
    for (const b of rows) {
      if (b.key !== a.key || b.team !== a.team || b.match_id === a.match_id) continue;
      const d = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
      if (d < bd) { bd = d; best = b; }
    }
    if (!best) continue;
    ((out[a.id] ||= {})[a.key] ||= []).push([a.pid, best.id, best.pid, Math.round(bd)]);
  }
  return out;
}

async function runSet(name, dir, entries, all, shipped) {
  const near = await nearestPros(dir, entries, all, shipped);
  const chunks = Array.from({ length: WORKERS }, () => []);
  // balance by duration (longest first, round-robin by load)
  const load = new Array(WORKERS).fill(0);
  for (const e of entries.slice().sort((a, b) => (b.duration || 0) - (a.duration || 0))) { const i = load.indexOf(Math.min(...load)); chunks[i].push(e); load[i] += (e.duration || 90) + 40; }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pvb-'));
  const files = [];
  await Promise.all(chunks.map((ch, wi) => new Promise((res, rej) => {
    if (!ch.length) return res();
    const outFile = path.join(tmp, `part${wi}.json`);
    files.push(outFile);
    const job = { wi, dir, entries: ch, all, shipped, modes: MODES, seed: SEED, outFile, near: Object.fromEntries(ch.map((e) => [e.id, near[e.id] || {}])) };
    const jobFile = path.join(tmp, `job${wi}.json`);
    writeFileSync(jobFile, JSON.stringify(job));
    const cp = fork(fileURLToPath(import.meta.url), ['--worker'], { env: { ...process.env, PVB_JOB_FILE: jobFile }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    cp.on('exit', (code) => (code === 0 ? res() : rej(new Error(`worker ${wi} exited with ${code}`))));
  })));
  const parts = [];
  for (const f of files) parts.push(JSON.parse(await fs.readFile(f, 'utf8')));
  await fs.rm(tmp, { recursive: true, force: true });
  const U = JSON.parse(await fs.readFile(path.join(root, 'web/data/stats/utility.json'), 'utf8'));
  const s = summarize(parts, U);
  s.set = name; s.rounds = entries.length;
  s.splits = [...new Set(entries.map((e) => e.split))].sort();
  return { summary: s, parts };
}

async function main() {
  const t0 = Date.now();
  const idx = JSON.parse(await fs.readFile(path.join(DATA, 'index.json'), 'utf8'));
  const main = NROUNDS ? idx.slice(0, NROUNDS) : idx;
  console.log(`pros vs bots: ${main.length} val+test rounds from ${DATA}, modes ${MODES.join(', ')}, ${WORKERS} workers`);
  const A = await runSet('val+test', DATA, main, idx, false);
  let B = null;
  if (!flag('no-shipped')) {
    const sidx = JSON.parse(await fs.readFile(path.join(root, 'web/data/replays/index.json'), 'utf8'));
    const ship = NROUNDS ? sidx.slice(0, NROUNDS) : sidx;
    console.log(`shipped replays: ${ship.length} rounds`);
    B = await runSet('shipped', path.join(root, 'web/data/replays'), ship, sidx, true);
  }
  const sm = JSON.parse(await fs.readFile(path.join(root, 'web/data/pvb/shot_model.json'), 'utf8'));
  const out = {
    version: 1, kind: 'cs2bot-pvb-summary', created: new Date().toISOString().slice(0, 10),
    command: 'node tools/pros_vs_bots.mjs' + (args.length ? ' ' + args.join(' ') : ''),
    method: 'docs/PROS_VS_BOTS.md', modes: MODES, seed: SEED, shot_model: { lag_ticks: sm.lag_ticks, source: sm.source },
    horizons_s: [2, 5, 10, 15], window_horizon_s: { start: 30, other: 15 },
    main: A.summary, shipped: B ? B.summary : null,
    wall_s: Math.round((Date.now() - t0) / 1000),
  };
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, JSON.stringify(out, null, 1));
  console.log(`wrote ${path.relative(root, OUT)} (${((await fs.stat(OUT)).size / 1024).toFixed(0)} kB) in ${out.wall_s} s`);
  const m = A.summary.windows;
  for (const k of Object.keys(m)) console.log(k.padEnd(10), 'dist p50 +2/+5/+10/+15:', [2, 5, 10, 15].map((h) => m[k].all.dist_to_real[h].p50).join(' / '),
    '| callout', m[k].all.same_callout, '| intent agree', m[k].all.intent.agreement, '| survival', JSON.stringify(m[k].all.survival));
  console.log('shots', JSON.stringify(A.summary.shot_validation));
  console.log('flashes', JSON.stringify(A.summary.flash_validation.sides), 'pro', JSON.stringify(A.summary.flash_validation.pro_reference));
  for (const [k, v] of Object.entries(A.summary.full_rounds)) console.log('full', k, JSON.stringify(v.all.outcome), 'K/D', v.all.kd_bots_vs_pros, JSON.stringify(v.all.kills));
}

if (args.includes('--worker')) await worker();
else await main();
