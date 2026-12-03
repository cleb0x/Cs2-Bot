// Pros vs bots: put the bots in for one side of real pro rounds and compare with the real players they replace
// (docs/PROS_VS_BOTS.md). Writes web/data/pvb/summary.json.
//
//   node tools/pros_vs_bots.mjs                     # all val+test rounds ($CS2_PROCESSED/pvb, cs2bot/paths.py) + the 24 shipped
//   node tools/pros_vs_bots.mjs --rounds 8          # quick: first 8 rounds of each set
//   options: --data <dir> --workers 2 --modes rules,still --out web/data/pvb/summary.json --no-shipped --seed 1
//            --shots <aim_v3 shots.json> (per-shot check against the ballistics replay; default $CS2_PROCESSED/stats/aim_v3)
//            --shots-only (only the recorded-shot validation, val+test, about 1 min; for checks, no summary file layout)
//            --cache <dir> --budget <s>: keep each round's results in <dir>/<set>/<round id>.json, skip rounds already
//            there and start no new round after <s> seconds; run the same command again until it writes the summary
//            (each run stays short on a shared machine). Clear <dir> after any code or data change.
//
// Per round and side: situation windows (round start, +20 s, +45 s, 2 s after the plant; until the first kill involving
// the bot side or 30 s / 15 s) with the bots (rule brain), a 'stand still' baseline and two real-pro baselines (analytic,
// from recordings only): 'another pro' (the same side's real players of one random round of another match, from the same
// moment, paired by nearest start position) and 'nearest-spot pro' (for each real player, the same-side real player of
// any round of another match who stood nearest to him at the same moment). Then the full round from the start with the
// drop-out rule. Also the validation of the recorded shots: every real gun shot of the val+test rounds goes through the
// recorded-shot path of the Pros vs bots rounds (recorded.js recordedShot, ballistics.js) against the real players, and
// the result is compared with the real hurts and, shot by shot, with the ballistics replay of the same shots (aim.json
// method, tools/aim_ballistics.mjs) computed from the 64 Hz shot records of $CS2_PROCESSED/stats/aim_v3/shots.json.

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
const PROCESSED = process.env.CS2_PROCESSED || path.join(process.env.CS2BOT_DATA || path.join(os.homedir(), 'cs2-data'), 'processed');
const DATA = opt('data', path.join(PROCESSED, 'pvb'));
const SHOTS = opt('shots', path.join(PROCESSED, 'stats', 'aim_v3', 'shots.json'));
const SHOT_DRAWS = 16;          // Monte Carlo draws per real shot in the validation (the replay of aim.json uses 48)
const OUT = path.resolve(root, opt('out', 'web/data/pvb/summary.json'));
const WORKERS = +opt('workers', Math.min(2, os.cpus().length));
const MODES = opt('modes', 'rules,still').split(',');
const NROUNDS = +opt('rounds', 0);
const SEED = +opt('seed', 1);
const CACHE = opt('cache', null) ? path.resolve(opt('cache')) : null;
const BUDGET_S = +opt('budget', 0);

// ------------------------------------------------------------------ worker
async function worker() {
  const { loadContext, createSim, makeFileFetch } = await import('../web/js/sim/index.js');
  const RS = await import('../web/js/sim/recorded.js');
  const { prepareRecording, PvbRound, windowStarts, startTime } = RS;
  const { recordingFrames, windowMetrics, otherProMetrics, roundMetrics } = await import('../web/js/sim/pvbmetrics.js');
  const { makeRng } = await import('../web/js/sim/rng.js');
  const job = JSON.parse(await fs.readFile(process.env.PVB_JOB_FILE, 'utf8'));
  const fetchFs = makeFileFetch((p) => fs.readFile(p));
  const ctx = await loadContext({ base: root + '/web/', fetch: fetchFs });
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
  const results = [];
  const t00 = Date.now();
  for (const e of job.entries) {
    if (job.deadline && Date.now() > job.deadline) break;
    const out = { id: e.id, windows: [], rounds: [], shots: [], flash: {}, timing: { ms: 0, windows: 0, rounds: 0 } };
    const { rec, rf } = await load(e);
    validateShots(rec, ctx, out.shots, makeRng(hash(e.id) ^ job.seed), RS);
    if (!job.shotsOnly) await validateFlashes(rec, sim, PvbRound, out.flash);
    for (const side of job.shotsOnly ? [] : ['T', 'CT']) {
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
          const pvb = new PvbRound(sim, rec, { botSide: side, start: st.t, brain: mode, seed });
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
    if (job.cacheDir) await fs.writeFile(path.join(job.cacheDir, e.id + '.json'), JSON.stringify(out));
    else results.push(out);
    process.stderr.write(`[w${job.wi}] ${e.id} done (${((Date.now() - t00) / 1000).toFixed(0)} s)\n`);
  }
  await fs.writeFile(job.outFile, JSON.stringify(results));
}

// Recorded-shot validation: every real gun shot of the round through the recorded-shot path of the Pros vs bots rounds
// (recordedShot: the export's 64 Hz fire fields, the weapon state from the shot history, the other players at their
// 16 Hz poses interpolated to the lag-compensated moment), SHOT_DRAWS Monte Carlo draws each, against the real players.
// One row per shot: [key, category, real enemy hit 0/1, real hitgroup, real victim, P(trace hit), P(head | trace),
// P(same victim | trace), in the replay population 0/1, the real hurt carries another weapon id than the shot 0/1].
// A real hit is a gun hurt of an enemy by the shooter at the shot's tick (every gun hurt of the export is at the tick of
// one of its attacker's shots). The weapon id is not compared: the M4A1-S, USP-S, MP5-SD and R8 hurts carry the id
// of the M4A4, P2000, MP7 and Deagle in the data. Population (tools/aim_ballistics.mjs): an enemy within 10 deg of
// the view at the shot (head or chest reference point) and no wallbang hurt by the shot.
function validateShots(rec, ctx, rows, rng, RS) {
  const W = ctx.weapons, hz = rec.hz;
  const settings = RS.replaySettings(ctx.aim);
  const hurts = new Map();
  for (const ev of rec.events) if (ev.type === 'hurt' && ev.attacker != null && ev.weapon && RS.isGun(W, ev.weapon)) {
    const k = RS.fireTick(ev, hz) + ':' + ev.attacker;
    if (!hurts.has(k)) hurts.set(k, []);
    hurts.get(k).push(ev);
  }
  const teamOf = (pid) => (rec.tracks.get(pid) ? rec.tracks.get(pid).team : null);
  for (const [pid, fires] of rec.firesBy) {
    const team = teamOf(pid);
    for (let i = 0; i < fires.length; i++) {
      const f = fires[i];
      if (!RS.isGun(W, f.weapon) || f.yaw == null || f.t > rec.roundEndT) continue;
      const isEnemy = (q) => !!q && q.team !== team;
      const pose = (t) => {
        const out = [];
        for (const [q, qt] of rec.tracks) {
          if (q === pid || rec.deathT.get(q) < f.t - 1e-6) continue;
          const st = RS.sampleTrack(qt, Math.max(0, t), hz);
          out.push({ pid: q, team: qt.team, x: st.x, y: st.y, z: st.z, yaw: st.yaw, ducking: !!(st.flags & 8), alive: true });
        }
        return out;
      };
      const players = pose(f.t - settings.lagTicks / 64), now = pose(f.t);
      const s = RS.fireInputs(f, W, RS.shotHistory(fires, i, W, hz));
      const hs = (hurts.get(RS.fireTick(f, hz) + ':' + pid) || []).filter((h) => teamOf(h.pid) && teamOf(h.pid) !== team);
      const real = hs[0] || null;
      const pen = hs.some((h) => h.pen > 0);
      let pHit = 0, pHead = 0, pSame = 0;
      for (let d = 0; d < SHOT_DRAWS; d++) {
        const r = RS.recordedShot(s, { players, isEnemy, rng, settings, shooter: pid, los: ctx.los });
        if (!r.hits.length) continue;
        pHit++;
        if (r.hits[0].hitgroup === 'head') pHead++;
        if (real && r.hits.some((h) => h.pid === real.pid)) pSame++;
      }
      const pop = !pen && !!RS.coneTarget(s.eye, s.yaw, s.pitch, now, isEnemy);
      const key = `${rec.match_id}:${rec.start_tick != null ? rec.start_tick + RS.fireTick(f, hz) : 'r' + rec.round_idx + 't' + RS.fireTick(f, hz)}:${pid}`;
      rows.push([key, W[String(f.weapon)].category, real ? 1 : 0, real ? real.hg || null : null, real ? real.pid : null,
        pHit / SHOT_DRAWS, pHead / SHOT_DRAWS, pSame / SHOT_DRAWS, pop ? 1 : 0, real && real.weapon !== f.weapon ? 1 : 0]);
    }
  }
}

// Flash-rule validation: the whole real round replayed with both sides recorded (real positions and real views, so the
// players' real turning away is in it), the recorded flashes popping at their real points and times; the simulator's
// flash rule (grenades.js, fit of utility.json flash.fit) decides who is blinded and for how long. Compared with the
// measured pro rates (utility.json flash.per_flash.all, the 6 matches that log player_blind).
async function validateFlashes(rec, sim, PvbRound, acc) {
  const pvb = new PvbRound(sim, rec, { botSide: 'CT', start: rec.roundEndT, brain: 'still', seed: 1 });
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

// rows of validateShots -> per category: real and traced hits per shot (traced = the expected value over the draws),
// agreement shot by shot, head shares; `population` = the shots of the ballistics replay's population
function aggShots(rows) {
  const agg = (z) => {
    const n = z.length, sum = (f) => z.reduce((a, r) => a + f(r), 0);
    const real = sum((r) => r[2]), sim = sum((r) => r[5]), both = sum((r) => r[2] * r[5]);
    const hg = z.filter((r) => r[2] && r[3]);
    const pop = z.filter((r) => r[8]);
    return { shots: n, real_hits_per_shot: r3(real / n), sim_hits_per_shot: r3(sim / n),
      sim_hit_given_real_hit: r3(both / (real || 1)), real_hit_given_sim_hit: r3(both / (sim || 1)),
      same_victim_given_both: r3(sum((r) => r[2] * r[7]) / (both || 1)),
      head_share_real: hg.length ? r3(hg.filter((r) => r[3] === 'head').length / hg.length) : null, head_share_sim: r3(sum((r) => r[6]) / (sim || 1)),
      population: { shots: pop.length, real_hits_per_shot: r3(pop.reduce((a, r) => a + r[2], 0) / (pop.length || 1)), sim_hits_per_shot: r3(pop.reduce((a, r) => a + r[5], 0) / (pop.length || 1)) } };
  };
  const out = { draws_per_shot: SHOT_DRAWS, all: agg(rows) };
  for (const c of [...new Set(rows.map((r) => r[1]))].sort()) { const z = rows.filter((r) => r[1] === c); if (z.length >= 20) out[c] = agg(z); }
  return out;
}

// The same real shots through the ballistics replay (tools/aim_ballistics.mjs `replay`, the method of aim.json
// `ballistics`): the 64 Hz shot records of build_aim.py (exact eye, the view of the tick before for the sub-tick moment,
// victims at 64 Hz moved back 4 ticks along their velocity, teammates included, the annotated cone distance), the
// replay population (an enemy within 10 deg of the view, no wallbang hurt), 48 draws per shot, the replay's seeds; and
// shot by shot against the Pros vs bots path (validateShots rows, joined by match, tick and shooter).
// E|X / n - Y / m| for X ~ Bin(n, p), Y ~ Bin(m, p): the per-shot difference of two Monte Carlo estimates of the same p
const binom = (n, p) => { const out = new Array(n + 1).fill(0); out[0] = 1; for (let i = 0; i < n; i++) for (let k = i + 1; k >= 0; k--) out[k] = out[k] * (1 - p) + (k ? out[k - 1] * p : 0); return out; };
function mcAbsDiff(p, n, m) {
  if (p <= 0 || p >= 1) return 0;
  const a = binom(n, p), b = binom(m, p);
  let e = 0;
  for (let i = 0; i <= n; i++) for (let j = 0; j <= m; j++) e += a[i] * b[j] * Math.abs(i / n - j / m);
  return e;
}

async function replayCheck(rows, splits) {
  let doc;
  try { doc = JSON.parse(await fs.readFile(SHOTS, 'utf8')); } catch { console.log(`replay check skipped: no ${SHOTS}`); return null; }
  const RS = await import('../web/js/sim/recorded.js');
  const { weaponMode, eyeHeight } = await import('../web/js/sim/ballistics.js');
  const { makeRng } = await import('../web/js/sim/rng.js');
  const { loadLOS } = await import('../web/js/los.js');
  const W = JSON.parse(await fs.readFile(path.join(root, 'web/assets/weapons.json'), 'utf8'));
  const aim = JSON.parse(await fs.readFile(path.join(root, 'web/data/stats/aim.json'), 'utf8'));
  const los = await loadLOS(null, { buffer: await fs.readFile(path.join(root, 'web/assets/de_dust2/geometry.bin')) });
  const settings = RS.replaySettings(aim);
  const col = Object.fromEntries(doc.columns.map((c, i) => [c.split('[')[0], i]));
  const G = doc.geometry;
  if (Math.abs(G.eye_stand - eyeHeight(0)) > 1e-6 || Math.abs(G.eye_duck - eyeHeight(1)) > 1e-6) throw new Error('shots.json geometry differs from ballistics.js');
  const byKey = new Map(rows.map((r) => [r[0], r]));
  const N = 48, shift = settings.lagTicks / 64;
  const res = [];
  for (const r of doc.shots) {
    const split = doc.splits[r[col.match]];
    if (!splits.includes(split)) continue;
    const wid = r[col.weapon];
    if (!RS.isGun(W, wid)) continue;
    const hits = r[col.hits];
    const players = r[col.players].map((q) => ({ pid: q[0], mate: !!q[1], x: q[2], y: q[3], z: q[4], duck: q[5], yaw: q[6], vx: q[7], vy: q[8], alive: true }));
    const enemy = (q) => !!q && !q.mate;
    const enemyHits = hits.filter((h) => !players.find((q) => q.pid === h[0] && q.mate));
    const pen = hits.some((h) => h[3] > 0);
    const yawA = r[col.yaw_tm2_tp1], pitchA = r[col.pitch_tm2_tp1];
    const eye = { x: r[col.eye][0], y: r[col.eye][1], z: r[col.eye][2] };
    // population: the annotated-visible cone target, else an enemy within 10 deg of the view
    const cone = r[col.cone_target] >= 0 ? { dist: r[col.cone_dist] } : RS.coneTarget(eye, yawA[2], pitchA[2], players, enemy);
    if (!cone || pen) continue;
    const sc = r[col.scoped_tm1_t];
    const scoped = Array.isArray(sc) ? !!(sc[0] || sc[1]) : !!sc;
    const w = W[String(wid)], duck = r[col.duck], ducking = duck > 0.5, mode = weaponMode(w, wid, scoped), vel = r[col.vel];
    const s = { weapon: w, weaponId: wid, mode, ducking, eye, yaw: yawA[2], pitch: pitchA[2],
      dyaw: ((yawA[2] - yawA[1] + 540) % 360) - 180, dpitch: pitchA[2] - pitchA[1],
      motion: { speed: Math.hypot(vel[0], vel[1]), walking: !!r[col.walk], grounded: !!r[col.grounded], ducking, scoped },
      gun: RS.gunAt(w, wid, mode, ducking, r[col.hist_ticks]) };
    const lagged = players.map((q) => ({ ...q, x: q.x - q.vx * shift, y: q.y - q.vy * shift }));
    const rng = makeRng(r[col.tick] * 31 + r[col.pid]);
    let p = 0;
    for (let d = 0; d < N; d++) if (RS.recordedShot(s, { players: lagged, isEnemy: enemy, rng, settings, shooter: r[col.pid], los, coneDist: cone.dist }).hits.length) p++;
    const key = `${doc.matches[r[col.match]]}:${r[col.tick]}:${r[col.pid]}`;
    res.push({ key, cat: w.category, wid, hit: enemyHits.length > 0 ? 1 : 0, p: p / N, pvb: byKey.get(key) || null });
  }
  const agg = (z) => {
    const n = z.length, m = (f) => r3(z.reduce((a, x) => a + f(x), 0) / (n || 1));
    const j = z.filter((x) => x.pvb);
    const mj = (f) => r3(j.reduce((a, x) => a + f(x), 0) / (j.length || 1));
    return { shots: n, actual: m((x) => x.hit), replay: m((x) => x.p),
      // actual: the hits of shots.json (build_aim.py: a hurt carrying the weapon id of the shot's hurts, measure.HURT_WEAPON_ID);
      // actual_pvb: the real hits of the Pros vs bots validation (any gun hurt by the shooter at the shot's tick)
      joined: { shots: j.length, actual: mj((x) => x.hit), actual_pvb: mj((x) => x.pvb[2]), replay: mj((x) => x.p), pvb: mj((x) => x.pvb[5]),
        mean_abs_diff: mj((x) => Math.abs(x.p - x.pvb[5])), mean_abs_diff_mc_only: mj((x) => mcAbsDiff(x.p, SHOT_DRAWS, N)),
        hits_only_in_pvb: j.filter((x) => x.pvb[2] && !x.hit).length, of_them_other_weapon_id: j.filter((x) => x.pvb[2] && !x.hit && x.pvb[9]).length,
        hits_only_in_shots_json: j.filter((x) => !x.pvb[2] && x.hit).length } };
  };
  const out = { source: path.basename(path.dirname(SHOTS)) + '/' + path.basename(SHOTS), splits, draws_per_shot: N, settings, all: agg(res) };
  for (const c of ['pistol', 'smg', 'rifle', 'sniper']) out[c] = agg(res.filter((x) => x.cat === c));
  out.by_weapon = {};
  for (const wid of [...new Set(res.map((x) => x.wid))].sort((a, b) => a - b)) {
    const z = res.filter((x) => x.wid === wid);
    if (z.length >= 300) out.by_weapon[W[String(wid)].name] = agg(z);
  }
  const c = aim.ballistics && aim.ballistics.calibration ? aim.ballistics.calibration.val_test : null;
  out.aim_json_val_test = c ? { shots: c.n, actual: c.actual, replay: c.pred } : null;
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
  const shots = parts.flatMap((p) => p.shots);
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

async function runSet(name, dir, entries, all, shipped, deadline) {
  const cacheDir = CACHE ? path.join(CACHE, name) : null;
  if (cacheDir) await fs.mkdir(cacheDir, { recursive: true });
  const cached = async (e) => { try { await fs.access(path.join(cacheDir, e.id + '.json')); return true; } catch { return false; } };
  const todo = [];
  for (const e of entries) if (!cacheDir || !(await cached(e))) todo.push(e);
  if (cacheDir) console.log(`${name}: ${entries.length - todo.length} of ${entries.length} rounds cached in ${cacheDir}`);
  const near = todo.length ? await nearestPros(dir, todo, all, shipped) : {};
  const chunks = Array.from({ length: WORKERS }, () => []);
  // balance by duration (longest first, round-robin by load)
  const load = new Array(WORKERS).fill(0);
  for (const e of todo.slice().sort((a, b) => (b.duration || 0) - (a.duration || 0))) { const i = load.indexOf(Math.min(...load)); chunks[i].push(e); load[i] += (e.duration || 90) + 40; }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pvb-'));
  const files = [];
  await Promise.all(chunks.map((ch, wi) => new Promise((res, rej) => {
    if (!ch.length) return res();
    const outFile = path.join(tmp, `part${wi}.json`);
    files.push(outFile);
    const job = { wi, dir, entries: ch, all, shipped, modes: MODES, seed: SEED, outFile, cacheDir, deadline, shotsOnly: flag('shots-only'), near: Object.fromEntries(ch.map((e) => [e.id, near[e.id] || {}])) };
    const jobFile = path.join(tmp, `job${wi}.json`);
    writeFileSync(jobFile, JSON.stringify(job));
    const cp = fork(fileURLToPath(import.meta.url), ['--worker'], { env: { ...process.env, PVB_JOB_FILE: jobFile }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    cp.on('exit', (code) => (code === 0 ? res() : rej(new Error(`worker ${wi} exited with ${code}`))));
  })));
  let parts = [];
  for (const f of files) parts.push(...JSON.parse(await fs.readFile(f, 'utf8')));
  await fs.rm(tmp, { recursive: true, force: true });
  if (cacheDir) {
    let missing = 0;
    for (const e of entries) if (!(await cached(e))) missing++;
    if (missing) return { incomplete: missing };
    parts = [];
    for (const e of entries) parts.push(JSON.parse(await fs.readFile(path.join(cacheDir, e.id + '.json'), 'utf8')));
  }
  // per-round results in the order of the index (the aggregation does not depend on the worker split)
  const order = new Map(entries.map((e, i) => [e.id, i]));
  parts.sort((a, b) => order.get(a.id) - order.get(b.id));
  const U = JSON.parse(await fs.readFile(path.join(root, 'web/data/stats/utility.json'), 'utf8'));
  const s = summarize(parts, U);
  s.set = name; s.rounds = entries.length;
  s.splits = [...new Set(entries.map((e) => e.split))].sort();
  if (name === 'val+test') s.shot_validation.replay_check = await replayCheck(parts.flatMap((p) => p.shots), s.splits);
  return { summary: s, parts };
}

// the command line without the cache options (the cache only splits the run into several invocations)
function commandArgs() {
  const out = [];
  for (let i = 0; i < args.length; i++) { if (args[i] === '--cache' || args[i] === '--budget') { i++; continue; } out.push(args[i]); }
  return out.length ? ' ' + out.join(' ') : '';
}

async function main() {
  const t0 = Date.now();
  const idx = JSON.parse(await fs.readFile(path.join(DATA, 'index.json'), 'utf8'));
  const main = NROUNDS ? idx.slice(0, NROUNDS) : idx;
  console.log(`pros vs bots: ${main.length} val+test rounds from ${DATA}, modes ${MODES.join(', ')}, ${WORKERS} workers`);
  const deadline = BUDGET_S ? t0 + BUDGET_S * 1000 : 0;
  if (flag('shots-only')) {
    const A = await runSet('val+test', DATA, main, idx, false, 0);
    await fs.writeFile(OUT, JSON.stringify({ kind: 'cs2bot-pvb-shot-check', command: 'node tools/pros_vs_bots.mjs' + commandArgs(), shot_validation: A.summary.shot_validation }, null, 1));
    console.log(JSON.stringify(A.summary.shot_validation, null, 1));
    return;
  }
  const A = await runSet('val+test', DATA, main, idx, false, deadline);
  let B = null;
  if (!flag('no-shipped')) {
    const sidx = JSON.parse(await fs.readFile(path.join(root, 'web/data/replays/index.json'), 'utf8'));
    const ship = NROUNDS ? sidx.slice(0, NROUNDS) : sidx;
    console.log(`shipped replays: ${ship.length} rounds`);
    B = await runSet('shipped', path.join(root, 'web/data/replays'), ship, sidx, true, deadline);
  }
  if (A.incomplete || (B && B.incomplete)) {
    console.log(`incomplete after ${Math.round((Date.now() - t0) / 1000)} s: ${(A.incomplete || 0) + ((B && B.incomplete) || 0)} rounds left; run the same command again`);
    return;
  }
  const aimJson = JSON.parse(await fs.readFile(path.join(root, 'web/data/stats/aim.json'), 'utf8'));
  const { replaySettings } = await import('../web/js/sim/recorded.js');
  const out = {
    version: 1, kind: 'cs2bot-pvb-summary', created: new Date().toISOString().slice(0, 10),
    command: 'node tools/pros_vs_bots.mjs' + commandArgs(),
    method: 'docs/PROS_VS_BOTS.md', modes: MODES, seed: SEED, recorded_shots: { model: 'ballistics.js traceShot (recorded.js recordedShot)', replay: replaySettings(aimJson), source: 'web/data/stats/aim.json ballistics.replay' },
    horizons_s: [2, 5, 10, 15], window_horizon_s: { start: 30, other: 15 },
    main: A.summary, shipped: B ? B.summary : null,
    wall_s: Math.round((Date.now() - t0) / 1000),
    compute_s: Math.round((A.summary.timing.worker_ms + (B ? B.summary.timing.worker_ms : 0)) / 1000),
    cached_runs: !!CACHE,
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
