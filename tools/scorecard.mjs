// Scorecard: "does the bot play like pros?" (docs/DESIGN.md, "Measuring realism").
//   node tools/scorecard.mjs
// Reads web/data/sim/sim_*.json (every summary carries a 'reference' block of pro numbers) plus web/data/stats/{heatmaps,combat}.json
// and writes web/data/sim/scorecard.json and docs/SCORECARD.md. Deterministic: the same inputs give the same files.
// Rows whose bot or pro value is missing are skipped, so older and newer summary schemas both work.
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// no options: --help prints the usage instead of rewriting the outputs; anything else is refused
{
  const a = process.argv.slice(2);
  const usage = 'usage: node tools/scorecard.mjs\n  reads web/data/sim/sim_*.json, web/data/stats/{heatmaps,combat,comms}.json, web/data/sim_replays/index.json and\n' +
    '  web/data/replays/index.json; writes web/data/sim/scorecard.json and docs/SCORECARD.md (deterministic, no options)';
  if (a.includes('--help') || a.includes('-h')) { console.log(usage); process.exit(0); }
  if (a.length) { console.error(`scorecard: unknown argument(s) ${a.join(' ')}\n${usage}`); process.exit(2); }
}
const readJSON = async (p) => JSON.parse(await fs.readFile(resolve(root, p), 'utf8'));
let COMMS = null;   // [team-decisions] web/data/stats/comms.json (pro trades), read in main
const tryJSON = async (p) => { try { return await readJSON(p); } catch { return null; } };

// ---------------------------------------------------------------- thresholds
// [close, off]: diff <= close -> 'close'; diff <= off -> 'off'; else 'far'. Pearson r is the other way round (higher is better).
export const THRESHOLDS = {
  pts: { close: 5, off: 12, unit: 'percentage points', what: 'shares: |bot - pro| in points' },
  rel: { close: 0.15, off: 0.35, unit: 'relative error', what: 'scalars and quantile sets: |bot - pro| / pro (quantile sets: median over matched p10..p90)' },
  tv: { close: 0.10, off: 0.25, unit: 'total variation', what: 'distributions and histograms: 0.5 * sum |p_bot - p_pro| over the bins' },
  pearson: { close: 0.80, off: 0.60, unit: 'Pearson r', what: 'heatmaps: r over the 64 x 64 cells (higher is better)' },
  count: { close: 2, off: 10, unit: 'per 100 rounds', what: 'counts that should be zero for pros: episodes per 100 rounds' },
};
const status = (measure, d) => {
  const t = THRESHOLDS[measure];
  if (measure === 'pearson') return d >= t.close ? 'close' : d >= t.off ? 'off' : 'far';
  return d <= t.close ? 'close' : d <= t.off ? 'off' : 'far';
};
const severity = (measure, d) => (measure === 'pearson' ? (1 - d) / (1 - THRESHOLDS.pearson.off) : d / THRESHOLDS[measure].off);

// ---------------------------------------------------------------- calibration checks (QA STATS-4)
// Rows whose bot value is drawn from (or set to) the very pro distribution the row compares with. They check that the
// mechanism reproduces its input, which is worth knowing, but they are not independent evidence of realism, so the
// headline counts and the biggest-gap list leave them out. Each entry: row name pattern, the rows in words, what the simulator draws.
// (Re-checked on main 92b8981: the reaction times, rifle hit probabilities, counter-strafe share and trigger pulls of the
// QA list are no longer inputs since the aim and trigger passes; they emerge from measured mechanisms. Since the aim
// accuracy pass the simulator reads no combat.json reaction quantile: a pre-aimed enemy is noticed at the trigger's
// measured readiness time and the shot comes from the trigger hazard, both from aim.json.)
export const CALIBRATED = [
  [/^(Plant time \(s\)|Plants after 90 s)$/, 'Plant time, plants after 90 s', 'T plans copy the commit and plant times of pro rounds (tplans.json library, tplan.js), re-timed by the measured commit hazard'],
  [/^(T|CT): (share of rounds reaching each callout|median first-arrival time \(s\))$/, 'T and CT: share of rounds reaching each callout, median first-arrival time', 'the T bots follow the routes of a pro round with his times (tplans.json library, tplan.js) and the CTs take the stations of a pro CT round (ctplans.json set-ups, ctplan.js), so the places reached and their times are those of the copied pro rounds unless a fight or a hazard changes them'],
  [/^(T|CT) positions, 0-20 s$/, 'T and CT positions, 0-20 s', 'before the first contact (pro first kill p50 25 s in full-buy rounds) the positions are the copied pro routes and stations (tplan.js, ctplan.js)'],
  [/^(T|CT) (smokes|flashes|HE grenades|molotovs \/ incendiaries) per round$/, 'T and CT smokes, flashes, HE grenades and molotovs per round', 'every lineup is drawn with its share of pro rounds of the same buy class, CT throws copied from a pro round (utility.json lineups, ctplans.json; utility.js, throws.js)'],
  [/^Stops out of a fight with a counter-strafe$/, 'Stops out of a fight with a counter-strafe', 'each stop draws the counter-strafe with the measured near / far share (movement.json stops.fit; gait.js)'],
  [/^Holding an area: (still \/ walk \/ run \/ crouch|still stretch \(s\)|ducked share)$/, 'Holding an area: still / walk / run / crouch, still stretch, ducked share', 'key presses, gaps, directions and the duck rate are drawn from the measured hold shuffle (movement.json hold.fit; gait.js)'],
  [/^(Displacement 3 s after a kill \(u\)|Moved > 150 u within 3 s of a kill)$/, 'Displacement 3 s after a kill; moved > 150 u within 3 s of a kill', 'the move after a kill is drawn from the measured post-kill knots (movement.json post_kill.3s.fit; gait.js afterKill)'],
  [/^Corner clearance \(u\)$/, 'Corner clearance', 'the clearance of each corner is drawn from the measured corner quantiles (movement.json path.corners; gait.js shapePath)'],
  [/^Flash: (angle between the view and the pop after the turn \(deg\)|turn back after the pop \(s\))$/, 'Flash: angle between the view and the pop after the turn; turn back after the pop', 'the turn amount and the turn back are drawn from the measured knots (behaviour.json flash; body.js)'],
  [/^Aim height at the first shot, standing target \(u\)$/, 'Aim height at the first shot, standing target', 'the bots aim at the measured median aim point (aim.json aim_point; body.js aimPointOn)'],
  [/^Team equipment value, (eco|force|full) rounds \(\$\)$/, 'Team equipment value (eco, force and full rounds)', 'the buys are kernel-weighted pro baskets (economy.json baskets; economy.js)'],
];
const calibratedBy = (name) => { const c = CALIBRATED.find(([re]) => re.test(name)); return c ? c[2] : null; };

// ---------------------------------------------------------------- helpers
const QS = ['p10', 'p25', 'p50', 'p75', 'p90'];
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const get = (o, path) => path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
const round = (v, d = 4) => (isNum(v) ? Math.round(v * 10 ** d) / 10 ** d : v);
const median = (a) => { const s = a.slice().sort((x, y) => x - y); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
const pickQ = (o) => (o && QS.every((k) => isNum(o[k])) ? Object.fromEntries(QS.map((k) => [k, round(o[k], 3)])) : null);

class Rows {
  // pg: the pro reference group of the rows being added (set per block from the summary's reference.groups_used)
  constructor() { this.list = []; this.pg = null; }
  add(r) {
    const cal = calibratedBy(r.name);
    this.list.push({ ...r, pro_group: r.pro_group ?? this.pg, ...(cal ? { calibrated: cal } : {}) });
  }
  // share: proportion in [0,1]; diff in points
  share(group, name, bot, pro, note, extra = {}) {
    if (!isNum(bot) || !isNum(pro)) return;
    const diff = Math.abs(bot - pro) * 100;
    this.add({ group, name, kind: 'share', bot: round(bot), pro: round(pro), diff: round(diff, 2), measure: 'pts', status: status('pts', diff), sev: round(severity('pts', diff), 2), note, ...extra });
  }
  value(group, name, bot, pro, note, unit, extra = {}) {
    if (!isNum(bot) || !isNum(pro) || pro === 0) return;
    const diff = Math.abs(bot - pro) / Math.abs(pro);
    this.add({ group, name, kind: 'value', unit, bot: round(bot, 3), pro: round(pro, 3), diff: round(diff, 3), measure: 'rel', status: status('rel', diff), sev: round(severity('rel', diff), 2), note, ...extra });
  }
  quantiles(group, name, bot, pro, note, unit, extra = {}) {
    bot = pickQ(bot); pro = pickQ(pro); if (!bot || !pro) return;
    const diff = median(QS.filter((k) => pro[k] > 0).map((k) => Math.abs(bot[k] - pro[k]) / pro[k]));
    this.add({ group, name, kind: 'quantiles', unit, bot, pro, diff: round(diff, 3), measure: 'rel', status: status('rel', diff), sev: round(severity('rel', diff), 2), note, ...extra });
  }
  // vector over labels. measure 'tv': both are distributions (normalised first); 'pts': independent shares; 'rel': positive values.
  vector(group, name, labels, bot, pro, measure, note, unit, extra = {}) {
    const idx = labels.map((_, i) => i).filter((i) => isNum(bot[i]) && isNum(pro[i]));
    if (!idx.length) return;
    const L = idx.map((i) => labels[i]), b = idx.map((i) => bot[i]), p = idx.map((i) => pro[i]);
    let diff, worst;
    if (measure === 'tv') {
      const sb = b.reduce((a, v) => a + v, 0) || 1, sp = p.reduce((a, v) => a + v, 0) || 1;
      diff = 0.5 * b.reduce((a, v, i) => a + Math.abs(v / sb - p[i] / sp), 0);
      worst = L.map((l, i) => [l, b[i] / sb - p[i] / sp]);
    } else if (measure === 'pts') {
      diff = (b.reduce((a, v, i) => a + Math.abs(v - p[i]), 0) / b.length) * 100;
      worst = L.map((l, i) => [l, (b[i] - p[i]) * 100]);
    } else {
      const ok = p.map((v, i) => i).filter((i) => p[i] > 0);
      if (!ok.length) return;
      diff = ok.reduce((a, i) => a + Math.abs(b[i] - p[i]) / p[i], 0) / ok.length;
      worst = ok.map((i) => [L[i], b[i] - p[i]]);
    }
    worst.sort((x, y) => Math.abs(y[1]) - Math.abs(x[1]));
    const fmtW = ([l, d]) => `${l} ${d >= 0 ? '+' : '-'}${measure === 'tv' ? (Math.abs(d) * 100).toFixed(1) + ' pts' : measure === 'pts' ? Math.abs(d).toFixed(1) + ' pts' : Math.abs(d).toFixed(1) + (unit ? ' ' + unit : '')}`;
    const full = (note ? note + '. ' : '') + 'Largest gaps: ' + worst.slice(0, 3).map(fmtW).join(', ');
    const nb = measure === 'tv' ? (() => { const sb = b.reduce((a, v) => a + v, 0) || 1; return b.map((v) => v / sb); })() : b;
    const np = measure === 'tv' ? (() => { const sp = p.reduce((a, v) => a + v, 0) || 1; return p.map((v) => v / sp); })() : p;
    this.add({ group, name, kind: 'vector', unit, labels: L, bot: nb.map((v) => round(v, 3)), pro: np.map((v) => round(v, 3)), diff: round(diff, 3), measure, status: status(measure, diff), sev: round(severity(measure, diff), 2), note: full, ...extra });
  }
}

function histIntersection(a, b) {
  const sa = a.reduce((s, v) => s + v, 0) || 1, sb = b.reduce((s, v) => s + v, 0) || 1;
  let s = 0; for (let i = 0; i < a.length; i++) s += Math.min(a[i] / sa, b[i] / sb);
  return s;
}
function pearson(a, b) {
  const n = a.length; let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n;
  let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; sab += x * y; saa += x * x; sbb += y * y; }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}

// ---------------------------------------------------------------- one run
function buildRun(file, S, proHeat, combat) {
  const R = S.reference || {};
  const rows = new Rows();
  const rounds = S.rounds || (S.rounds_list ? S.rounds_list.length : null);
  const O = S.outcomes || {}, RO = R.outcomes || {};
  // the pro group each block was taken from (recorder.js proReference groups_used); older summaries: the run's group
  // for outcomes and utility, all rounds for everything else
  const GU = R.groups_used || { outcomes: R.group, deaths_per_round: R.group, utility: R.utility ? R.utility.group : null };
  const pg = (k) => GU[k] ?? 'all';
  // combat.json blocks of the run's group (newer combat.json has `groups`)
  const CG = R.group && R.group !== 'all' && combat.groups && combat.groups[R.group] ? combat.groups[R.group] : combat;

  // outcomes
  const G = 'Outcomes';
  rows.pg = pg('outcomes');
  rows.share(G, 'T win rate', O.t_win, RO.t_win, 'share of rounds won by T');
  for (const [k, label] of [['ct_killed', 'CT wiped out (ct_killed, T win)'], ['t_killed', 'T wiped out (t_killed, CT win)'], ['bomb_exploded', 'Bomb exploded'], ['bomb_defused', 'Bomb defused'], ['time_ran_out', 'Time ran out']]) {
    rows.share(G, 'Round end: ' + label, get(O, 'reasons.' + k) ?? 0, get(RO, 'reasons.' + k), 'share of rounds');
  }
  rows.share(G, 'Plant rate', O.plant_rate, RO.plant_rate, 'rounds with a plant');
  rows.share(G, 'Site A share of plants', get(O, 'site_split.A'), get(RO, 'site_split.A'), 'B share is the complement');
  rows.quantiles(G, 'Round duration (s)', O.duration, RO.duration, 'live time, freeze end to round end', 's');
  rows.quantiles(G, 'Plant time (s)', O.plant_t, RO.plant_t, 'rounds with a plant', 's');
  // the tail the quantile median can hide (QA STATS-2): share of plants after 90 s of live time
  const pl90 = (S.rounds_list || []).filter((r) => r.plant_t != null);
  if (pl90.length >= 10) rows.share(G, 'Plants after 90 s', pl90.filter((r) => r.plant_t > 90).length / pl90.length, RO.plant_after_90s, `share of the rounds with a plant (bot n ${pl90.length})`, { n: pl90.length });
  rows.pg = pg('deaths_per_round');
  const D = S.deaths_per_round || {}, RD = R.deaths_per_round || {};
  for (const ph of ['pre_plant', 'post_plant']) for (const tm of ['T', 'CT']) {
    rows.value(G, `Deaths per round, ${tm}, ${ph === 'pre_plant' ? 'before' : 'after'} plant`, get(D, `${ph}.${tm}`), get(RD, `${ph}.${tm}`), 'players of that side killed', 'deaths');
  }
  rows.value(G, 'Kills per round', O.kills_per_round, RD.total, 'deaths from freeze end to the round end (both sides; the C4 blast after the end is counted below)', 'kills');
  const C4 = S.c4_deaths_per_round, RC4 = R.c4_deaths_per_round;
  if (C4 && RC4 && rounds) for (const tm of ['T', 'CT']) {
    const per100 = Math.abs((C4[tm] - RC4[tm]) * 100);
    rows.add({ group: G, name: `${tm} deaths by the C4 blast per 100 rounds`, kind: 'value', unit: 'per 100 rounds', bot: round(C4[tm] * 100, 2), pro: round(RC4[tm] * 100, 2),
      diff: round(per100, 2), measure: 'count', status: status('count', per100), sev: round(severity('count', per100), 2),
      note: 'players killed by the explosion (after the round end); pro: deaths without an attacker within 2 s after bomb_exploded' });
  }

  // first arrival
  rows.pg = pg('combat');
  const T0 = S.times || {}, RT = R.times || {};
  for (const side of ['T', 'CT']) {
    const bt = T0[side] || {}, pt = RT[side] || {};
    const places = Object.keys(pt).filter((p) => (pt[p].reach_share ?? 0) >= 0.05 || (bt[p] && bt[p].reach_share >= 0.05)).sort((a, b) => (pt[b].reach_share ?? 0) - (pt[a].reach_share ?? 0));
    rows.vector('First arrival', `${side}: share of rounds reaching each callout`, places, places.map((p) => (bt[p] ? bt[p].reach_share : 0)), places.map((p) => pt[p].reach_share), 'pts',
      'first player of the side inside the callout', null, { side });
    const pl2 = places.filter((p) => bt[p] && bt[p].n_rounds >= 5 && pt[p] && pt[p].n_rounds >= 20);
    rows.vector('First arrival', `${side}: median first-arrival time (s)`, pl2, pl2.map((p) => bt[p].p50), pl2.map((p) => pt[p].p50), 'rel',
      'callouts with at least 5 bot and 20 pro rounds', 's', { side });
  }

  // positions: heatmaps (the full-buy maps of heatmaps.json `groups` for a full-buy run)
  const heat = [];
  const hg = R.group && R.group !== 'all' && proHeat.groups && proHeat.groups[R.group] ? R.group : 'all';
  const proMaps = new Map((proHeat.maps || []).map((m) => [m.key, m]));
  if (hg !== 'all') for (const m of proHeat.groups[hg].maps) proMaps.set(m.key, m);
  for (const m of (S.heatmaps && S.heatmaps.maps) || []) {
    const pm = proMaps.get(m.key);
    if (!pm || !m.values || m.values.length !== pm.values.length) continue;
    const r = pearson(m.values, pm.values), hi = histIntersection(m.values, pm.values);
    const side = m.key.split('_')[0], what = m.key.slice(side.length + 1);
    const WIN = { '0_20': '0-20 s', '20_45': '20-45 s', '45_75': '45-75 s', '75_plus': 'after 75 s', post: 'after the plant' };
    const nm = what.startsWith('pos_') ? `${side} positions, ${WIN[what.slice(4)] || what.slice(4)}` : `${side} ${what.replace(/_/g, ' ')}`;
    const row = { group: ['Positions', 'Deaths', 'Kills'].includes(m.group) || /^(deaths|kills)$/.test(what) ? 'Positions' : (m.group || 'Positions'), name: nm, kind: 'heatmap', key: m.key, measure: 'pearson',
      diff: round(r, 3), pearson: round(r, 3), intersection: round(hi, 3), n_bot: m.n ?? null, n_pro: pm.n ?? null,
      status: status('pearson', r), sev: round(severity('pearson', r), 2), note: `histogram intersection ${hi.toFixed(2)}`, pro_group: hg };
    heat.push(row); rows.add(row);
  }

  // engagement distance
  const cb = R.burst_rifle || get(CG, 'burst.rifle'), sb = get(S, 'burst.rifle');
  if (cb && sb && cb.n && sb.n) {
    const bins = (sb.bins || cb.bins), lab = bins.slice(0, -1).map((b, i) => `${b}-${bins[i + 1]}`);
    rows.vector('Engagement', 'Rifle trigger pulls by distance (units)', lab, sb.n, cb.n, 'tv', 'first shot with a target, share per bin', null);
  }
  const ek = get(S, 'engagement_dist.kills');
  if (ek) rows.add({ group: 'Engagement', name: 'Kill distance (bot only, no pro counterpart)', kind: 'info', bot: round(ek.p50, 0), pro: null, note: `bot median kill distance ${ek.p50} units, p90 ${ek.p90}`, status: 'n/a' });

  // reaction and aim
  rows.quantiles('Reaction and aim', 'Reaction time (ms), all appearances', S.reaction_ms, R.reaction_ms, 'appearance to first shot within 1.5 s, pre-fires excluded', 'ms');
  rows.quantiles('Reaction and aim', 'Reaction time (ms), already aimed', get(S, 'reaction_ms.given_aimed'), R.reaction_given_aimed, 'enemy appeared inside the crosshair', 'ms');
  rows.quantiles('Reaction and aim', 'Reaction time (ms), flick needed', get(S, 'reaction_ms.given_flick'), R.reaction_given_flick, 'enemy appeared away from the crosshair', 'ms');
  rows.share('Reaction and aim', 'Already aimed at appearance', get(S, 'time_to_aim_ms.share_already_aimed_at_appearance'), R.share_already_aimed, 'yaw error < 5 degrees when the enemy appears');
  rows.quantiles('Reaction and aim', 'Time to aim (ms), when not already aimed', get(S, 'time_to_aim_ms.quantiles_when_not_already_aimed'), R.time_to_aim_ms, 'first tick with yaw error < 5 degrees', 'ms');
  rows.share('Reaction and aim', 'Fired within 1.5 s of appearing', get(S, 'reaction_ms.share_fired_within_1_5s_given_not_prefired'), R.share_fired_within_1_5s, 'pre-fires excluded');

  // shooting
  const hb = get(S, 'hit_prob.rifle'), hr = R.hit_prob_rifle || get(CG, 'hit_prob.rifle');
  if (hb && hr) {
    const lab = (hr.bins || hb.bins).slice(0, -1).map((b, i) => `${b}-${(hr.bins || hb.bins)[i + 1]}`);
    for (const mot of ['standing', 'moving']) rows.vector('Shooting', `Rifle hit probability by distance, ${mot}`, lab, hb[mot] || [], hr[mot] || [], 'pts', 'share of shots that hit, bins with < 20 samples are null and skipped', null);
    rows.share('Shooting', 'Rifle hit probability overall', hb.overall, hr.overall, 'all shots, mix of distances and motion differs');
  }
  for (const cat of Object.keys(R.hs_rate || {})) {
    const b = get(S, `hs_rate.${cat}`);
    if (b && isNum(b.rate) && b.kills >= 10) rows.share('Shooting', `Headshot rate, ${cat}`, b.rate, R.hs_rate[cat], `headshot kills / kills (${b.kills} bot kills)`, { n: b.kills });
  }
  const bo = get(S, 'burst.rifle.overall'), ro = R.burst_rifle_overall;
  if (bo && ro) {
    rows.vector('Shooting', 'Rifle trigger pull type (tap / burst / spray)', ['tap', 'burst', 'spray'], [bo.tap, bo.burst, bo.spray], [ro.tap, ro.burst, ro.spray], 'tv', 'share of pulls', null);
    rows.value('Shooting', 'Shots per rifle pull', bo.mean_shots_per_run, ro.mean_shots_per_run, 'mean over pulls', 'shots');
  }
  rows.share('Shooting', 'Counter-strafe share (all weapons)', get(S, 'counter_strafe.share_under_34pct_max_speed'), R.counter_strafe, 'shots fired at < 34% of max speed');
  rows.share('Shooting', 'Counter-strafe share (rifle)', get(S, 'counter_strafe.by_category.rifle.share_under_34pct_max_speed'), get(R, 'counter_strafe_by_category.rifle'), 'shots fired at < 34% of max speed');
  const dm = get(S, 'duels.by_motion.me_still__opp_moving'), rm = get(R, 'duels_by_motion.me_still__opp_moving');
  if (dm && rm) rows.share('Shooting', 'Duel win, I stand and the enemy moves', dm.p_win, rm.p_win, `first damage followed by a kill within 4 s (bot n ${dm.n}, pro n ${rm.n})`, { n: dm.n });

  // aim mechanism (aim.json definitions; the pro side is every appearance of the 40 matches, all rounds)
  rows.pg = pg('aim');
  const A = S.aim, RA = R.aim;
  if (A && RA) {
    const GA = 'Aim';
    rows.quantiles(GA, 'Crosshair error to the head at the first shot (deg)', A.head_error_deg_first_shot, RA.head_error_deg_first_shot, 'first shot at an enemy after his appearance', 'deg');
    rows.quantiles(GA, 'Crosshair error at the first shot, already aimed (deg)', A.head_error_deg_first_shot_given_aimed, RA.head_error_deg_first_shot_given_aimed, 'enemy appeared inside the crosshair (< 5 deg)', 'deg');
    rows.quantiles(GA, 'Crosshair error at the first shot, after a flick (deg)', A.head_error_deg_first_shot_given_flick, RA.head_error_deg_first_shot_given_flick, 'enemy appeared away from the crosshair', 'deg');
    rows.quantiles(GA, 'Crosshair error at later shots (deg)', A.head_error_deg_later_shots, RA.head_error_deg_later_shots, 'shots 2+ of the engagement; includes the pull-down against the recoil', 'deg');
    rows.quantiles(GA, 'Aim height at the first shot, standing target (u)', A.aim_height_first_shot_standing_target, RA.aim_height_first_shot_standing_target, 'crosshair height above the feet, crosshair horizontally on the body; head centre at 66', 'u');
    const bd = A.head_error_deg_first_shot_by_distance || [], pd = RA.head_error_deg_first_shot_by_distance || [];
    const lab = pd.map((r) => `${r.lo}-${r.hi}`);
    const bAt = (r) => bd.find((x) => x.lo === r.lo && x.hi === r.hi);
    rows.vector(GA, 'Crosshair error at the first shot by distance, p50 (deg)', lab, pd.map((r) => { const x = bAt(r); return x && x.n >= 20 ? x.p50 : null; }), pd.map((r) => r.p50), 'rel', 'bins with at least 20 bot first shots', 'deg');
    rows.vector(GA, 'First-shot hit rate by distance', lab, pd.map((r) => { const x = bAt(r); return x && x.n >= 20 ? x.hit_rate : null; }), pd.map((r) => r.hit_rate), 'pts', 'share of first shots that hurt the enemy', null);
    const bs = A.rifle_hit_rate_by_shot_index || [], ps = RA.rifle_hit_rate_by_shot_index || [];
    rows.vector(GA, 'Rifle hit rate by shot index in the pull', ps.map((r) => r.shots), ps.map((r) => { const x = bs.find((z) => z.shots === r.shots); return x && x.n >= 20 ? x.hit_rate : null; }), ps.map((r) => r.hit_rate), 'pts',
      'target within 10 deg of the crosshair, visible (pro: combat.json hit_prob_by_bullet, the annotated-visible enemy alive on the tick before the shot)', null);
    rows.quantiles(GA, 'Time to kill (s)', A.ttk_s, RA.ttk_s, 'first shot of the engagement to the kill, within 1.5 s of the appearance', 's');
    if (RA.shots_per_kill) rows.value(GA, 'Shots per kill', S.shots_per_kill, RA.shots_per_kill.all, 'gun shots / kills; pro: all rounds of the 40 matches (eco rounds included)', 'shots');
  }
  const hh = get(S, 'aim.hurt_hitgroups.rifle'), rh = get(R, 'hurt_head_share.rifle');
  if (hh && isNum(rh)) rows.share('Aim', 'Head share of rifle bullet hits', hh.head ?? 0, rh, `hitgroup of player_hurt by rifles (bot n ${hh.n})`, { n: hh.n, pro_group: pg('combat') });

  // intents (the label frequencies of docs/BRAIN.md: all rounds)
  rows.pg = pg('intents_labelled');
  const il = get(S, 'intents.labelled'), id = get(S, 'intents.declared'), ip = R.intents_labelled;
  if (ip) {
    const keys = Object.keys(ip);
    if (il && Object.keys(il).length) rows.vector('Intent mix', 'Intent mix, labelled (like for like)', keys, keys.map((k) => il[k] ?? 0), keys.map((k) => ip[k]), 'tv', 'pro label rules of docs/BRAIN.md applied to bot trajectories at 2 Hz', null);
    if (id && Object.keys(id).length) rows.vector('Intent mix', 'Intent mix, declared by the brain', keys, keys.map((k) => id[k] ?? 0), keys.map((k) => ip[k]), 'tv', 'the brain\'s own picks at 8 Hz against pro labels; not like for like, shown for reference', null);
  }

  // [team-decisions] trades (pro: the reference group's rounds, pro_reference.json 'trades'; older summaries: every round of
  // the 40 annotated matches, web/data/stats/comms.json 'trades')
  const trP = R.trades ? { group: R.trades } : COMMS && COMMS.trades;
  rows.pg = R.trades ? pg('trades') : 'all';
  if (S.trades && trP) {
    for (const side of ['T', 'CT']) {
      const g = Object.values(trP).map((q) => q[side]).filter(Boolean);
      const d = g.reduce((a, q) => a + q.deaths, 0), t = g.reduce((a, q) => a + q.traded, 0);
      if (d && S.trades[side] && isNum(S.trades[side].rate)) {
        rows.share('Team play', `Deaths traded within 5 s, ${side}`, S.trades[side].rate, t / d,
          `the killer is killed by a teammate of the victim within 5 s (bot n ${S.trades[side].deaths} deaths; pro n ${d})`, { n: S.trades[side].deaths });
      }
    }
  }

  // stuck
  rows.pg = null;
  if (S.stuck && isNum(S.stuck.episodes) && rounds) {
    const per100 = (S.stuck.episodes / rounds) * 100;
    rows.add({ group: 'Stability', name: 'Stuck episodes per 100 rounds', kind: 'value', unit: 'episodes', bot: round(per100, 2), pro: 0, diff: round(per100, 2), measure: 'count',
      status: status('count', per100), sev: round(severity('count', per100), 2), note: S.stuck.note || 'alive, direction pressed, < 20 u/s for > 3 s; pros are assumed to have none' });
  }

  // utility (grenades): explicit rows with the right type and unit (docs/SIM.md, "Runner output", utility block)
  const U = S.utility, RU = R.utility;
  rows.pg = pg('utility');
  if (U && RU) {
    const GN = { smoke: 'smokes', flash: 'flashes', he: 'HE grenades', molotov: 'molotovs / incendiaries' };
    for (const side of ['T', 'CT']) {
      for (const g of Object.keys(GN)) rows.value('Utility', `${side} ${GN[g]} per round`, get(U, `per_round.${side}.${g}`), get(RU, `per_round.${side}.${g}`), 'grenades detonated per round', 'per round');
    }
    for (const side of ['T', 'CT']) {
      rows.value('Utility', `${side} flash: enemies blinded per flash`, get(U, `enemies_blinded_per_flash.${side}`), get(RU, `enemies_blinded_per_flash.${side}`), 'players of the other team blinded, per flash', 'players');
      rows.value('Utility', `${side} flash: teammates blinded per flash`, get(U, `teammates_blinded_per_flash.${side}`), get(RU, `teammates_blinded_per_flash.${side}`), 'own players blinded, per flash', 'players');
    }
    const ebp = get(U, 'enemy_blind_s.p50'), rbp = get(RU, 'enemy_blind_s.p50');
    if (isNum(ebp) && rbp && isNum(rbp.T) && isNum(rbp.CT)) rows.value('Utility', 'Enemy blind duration p50', ebp, (rbp.T + rbp.CT) / 2, 'bot: both sides pooled; pro: mean of the T and CT medians', 's');
    rows.quantiles('Utility', 'Teammate blind duration', U.team_blind_s, RU.team_blind_s, `seconds per teammate blinded (bot n ${get(U, 'team_blind_s.n') ?? '-'}, pro n ${get(RU, 'team_blind_s.n') ?? '-'})`, 's');
    for (const side of ['T', 'CT']) {
      rows.value('Utility', `${side} HE damage to enemies per round`, get(U, `he_enemy_damage_per_round.${side}`), get(RU, `he_enemy_damage_per_round.${side}`), 'health damage', 'HP');
      rows.value('Utility', `${side} fire damage to enemies per round`, get(U, `fire_enemy_damage_per_round.${side}`), get(RU, `fire_enemy_damage_per_round.${side}`), 'health damage', 'HP');
    }
  }
  // CT plan layer (docs/SIM.md "CT plan layer and throw choices, measured"; pro: data/stats/ctplans.json, same definitions)
  const CP = S.ct_plans, RCP = R.ct_plans;
  rows.pg = pg('ct_plans');
  if (CP && RCP) {
    const GC = 'Team play';
    rows.value(GC, 'CT rotations per round', CP.rotations_per_round, RCP.rotations_per_round, 'a CT leaves a held area before the plant and reaches the other site within 25 s (or dies on the way)', 'per round');
    rows.share(GC, 'Rounds with a CT rotation', CP.rounds_with_rotation, RCP.rounds_with_rotation, 'same definition');
    rows.quantiles(GC, 'CT rotation start (s into the round)', CP.rotation_start_s, RCP.rotation_start_s, 'live time of the rotation start', 's');
    rows.quantiles(GC, 'CT rotation start after the first information on that side', CP.rotation_after_first_info_s, RCP.rotation_after_first_info_s, 'from the rotator\'s first information (own or called) about a T on the target side', 's');
    for (const side of ['T', 'CT']) {
      for (const g of ['flash', 'he', 'molotov']) rows.value(GC, `${side} reactive ${g === 'he' ? 'HE grenades' : g === 'flash' ? 'flashes' : 'molotovs / incendiaries'} per round`, get(CP, `reactive_throws_per_round.${side}.${g}`), get(RCP, `reactive_throws_per_round.${side}.${g}`), 'landing within the kind\'s reactive radius of an enemy the thrower located (<= 5 s)', 'per round');
    }
  }
  // [postplant] after the plant (docs/SIM.md "Post-plant, retake and defuse"; pro: data/stats/postplant.json, same definitions)
  const PP = S.postplant, RPP = R.postplant;
  rows.pg = pg('postplant');
  if (PP && RPP && PP.planted_rounds) {
    const GP = 'After the plant';
    const n = `per planted round (bot n ${PP.planted_rounds}, pro n ${RPP.rounds})`;
    rows.share(GP, 'Planted rounds defused', PP.defused_share, RPP.defused_share, n);
    rows.value(GP, 'Defuse attempts per planted round', PP.attempts_per_round, RPP.attempts_per_round, 'a CT starts defusing (completed, a tap or interrupted)', 'per round');
    rows.quantiles(GP, 'Time left at the start of a completed defuse', PP.left_at_defuse_start ? Object.fromEntries(QS.map((k, i) => [k, PP.left_at_defuse_start[i]])) : null,
      RPP.left_at_defuse_start ? Object.fromEntries(QS.map((k, i) => [k, RPP.left_at_defuse_start[i]])) : null, 'seconds to the explosion', 's');
    rows.share(GP, 'Retake: no CT ever within 600 u of the bomb', get(PP, 'retake_start.never'), get(RPP, 'retake_start.never'), 'planted rounds with a CT alive at the plant');
    rows.quantiles(GP, 'Retake start (first CT within 600 u) after the plant', PP.retake_start && PP.retake_start.s_after_plant ? Object.fromEntries(QS.map((k, i) => [k, PP.retake_start.s_after_plant[i]])) : null,
      RPP.retake_start && RPP.retake_start.s_after_plant ? Object.fromEntries(QS.map((k, i) => [k, RPP.retake_start.s_after_plant[i]])) : null, 'rounds where it starts after the plant', 's');
    rows.quantiles(GP, 'T distance to the bomb at the explosion', PP.t_dist_at_explosion ? Object.fromEntries(QS.map((k, i) => [k, PP.t_dist_at_explosion[i]])) : null,
      RPP.t_dist_at_explosion ? Object.fromEntries(QS.map((k, i) => [k, RPP.t_dist_at_explosion[i]])) : null, 'Ts alive at the explosion', 'u');
    for (const side of ['T', 'CT']) {
      rows.value(GP, `${side} alive at the plant`, get(PP, `alive_at_plant.${side}`), get(RPP, `alive_at_plant.${side}`), n, 'players');
      rows.value(GP, `${side} deaths after the plant`, get(PP, `deaths_after_plant.${side}`), get(RPP, `deaths_after_plant.${side}`), n, 'per planted round');
    }
  }
  // movement, view and grenade reactions at 64 Hz (docs/SIM.md "Movement and view"; pro: data/stats/behaviour.json)
  const B = S.behaviour, RB = R.behaviour;
  rows.pg = pg('behaviour');
  if (B && RB && B.motion && RB.motion) {
    const MV = 'Movement and view', m = B.motion, rm = RB.motion;
    rows.share(MV, 'Standing still (speed < 10 u/s)', m.still_share, rm.still_share, 'share of alive time');
    rows.share(MV, 'View still on calm ticks', m.view_still_share_calm, rm.view_still_share_calm, 'calm = no enemy seen or own shot within 1 s, not hurt or blind; |yaw speed| < 1 deg/s');
    rows.value(MV, 'Yaw speed p90 on calm ticks', get(m, 'yaw_speed_calm_dps.p90'), get(rm, 'yaw_speed_calm_dps.p90'), '64 Hz', 'deg/s');
    rows.value(MV, 'Yaw reversals per calm second', m.yaw_reversals_per_s_calm, rm.yaw_reversals_per_s_calm, 'sign changes of yaw speed >= 20 deg/s within 0.25 s (view jitter)', 'per s');
    rows.value(MV, 'Yaw reversals per engaged second', m.yaw_reversals_per_s_engaged, rm.yaw_reversals_per_s_engaged, 'same, while not calm (fights, peeks)', 'per s');
    rows.share(MV, 'Slow 1 s windows with path > 2 x net displacement', get(m, 'slow_path_over_net.share_over_2'), get(rm, 'slow_path_over_net.share_over_2'), 'calm windows with 32-130 u walked (position dithering)');
    rows.value(MV, 'Velocity reversals per calm moving second', m.move_reversals_per_moving_s, rm.move_reversals_per_moving_s, '> 135 deg within 0.25 s at >= 40 u/s (back-and-forth steps)', 'per s');
    rows.value(MV, 'Velocity reversals per engaged moving second', m.move_reversals_per_moving_s_engaged, rm.move_reversals_per_moving_s_engaged, 'same, while not calm (ADAD, jiggle peeks)', 'per s');
    rows.value(MV, 'Big turns per minute', m.big_turns_per_min, rm.big_turns_per_min, 'yaw change > 60 deg within 0.5 s', 'per min');
    rows.value(MV, 'Unexplained big turns per minute', m.unexplained_big_turns_per_min, rm.unexplained_big_turns_per_min, 'no enemy seen / heard, hurt, grenade, teammate death, own action, path corner or round start around it', 'per min');
    const ck = Object.keys(rm.big_turn_causes || {});
    if (ck.length && m.big_turn_causes) rows.vector(MV, 'Big-turn causes', ck, ck.map((k) => m.big_turn_causes[k] ?? 0), ck.map((k) => rm.big_turn_causes[k]), 'tv', 'first cause found from 2 s before to 0.25 s after the turn', null);
    rows.share(MV, 'Facing a wall within 150 u', m.wall_150_share, rm.wall_150_share, 'horizontal view ray from the eye hits geometry within 150 u (alive, not blind, 8 Hz)');
    rows.share(MV, 'Facing a wall within 150 u while standing still', m.wall_150_share_still, rm.wall_150_share_still, 'same, speed < 10 u/s');
    const f = B.flash || {}, rf = RB.flash || {};
    for (const rel of ['team', 'enemy']) {
      rows.share(MV, `Flash: ${rel === 'team' ? "thrower's teammates" : 'enemies'} with LOS to the pop who turned away`, get(f, `turned_away_share.${rel}.share`), get(rf, `turned_away_share.${rel}.share`),
        `turned >= 60 deg away in the last 1 s before the pop, within 2000 u (bot n ${get(f, `turned_away_share.${rel}.n`) ?? '-'}, pro n ${get(rf, `turned_away_share.${rel}.n`) ?? '-'})`, { n: get(f, `turned_away_share.${rel}.n`) });
    }
    const cb = get(f, 'turn_curve.all'), cp = get(rf, 'turn_curve.all');
    if (cb && cp) rows.vector(MV, 'Flash: turned away by visible time before the pop (s)', cp.map((q) => q.bin), cp.map((q) => (cb.find((z) => z.bin === q.bin) || {}).turned ?? null), cp.map((q) => q.turned), 'pts',
      `pop point in LOS and in view when perceived; 'never' = projectile never in view (bot n ${cb.map((q) => q.n).join('/')})`, null);
    rows.quantiles(MV, 'Flash: angle between the view and the pop after the turn (deg)', f.theta_after_turn_deg, rf.theta_after_turn_deg, 'players who turned away', 'deg');
    rows.quantiles(MV, 'Flash: turn back after the pop (s)', f.turn_back_after_pop_s, rf.turn_back_after_pop_s, 'first step back toward the pop point', 's');
    rows.share(MV, 'Flash: throwers with LOS to their own pop who turned away', get(f, 'thrower.turned_share'), get(rf, 'thrower.turned_share'),
      `no perception delay, measured thrower lead and tolerance (bot n ${get(f, 'thrower.n') ?? '-'}, pro n ${get(rf, 'thrower.n') ?? '-'})`, { n: get(f, 'thrower.n') });
    for (const side of ['T', 'CT']) rows.value(MV, `${side} flash: the thrower blinded per flash`, get(S, `utility.self_blinded_per_flash.${side}`), get(rf, `blinded_per_flash.self.${side}`), 'blind >= 0.1 s; pro from flash_duration in the states (all rounds)', 'per flash');
    rows.quantiles(MV, 'Flash: blind time of players who did not turn away (s)', get(f, 'blind_s.not_turned'), get(rf, 'blind_s.not_turned'), 'pop point in LOS and in view when perceived', 's');
    for (const k of ['molotov', 'he']) {
      const ob = get(B, `dodge.${k}.out_share_by_vis`), op = get(RB, `dodge.${k}.out_share_by_vis`);
      rows.share(MV, `${k === 'he' ? 'HE' : 'Molotov'}: players in reach moving (>= 100 u/s) at the release`, get(B, `dodge.${k}.moving_share`), get(RB, `dodge.${k}.moving_share`),
        `out of reach at the landing: moving ${get(B, `dodge.${k}.out_share_moving`) ?? '-'} / still ${get(B, `dodge.${k}.out_share_still`) ?? '-'} (pro ${get(RB, `dodge.${k}.out_share_moving`) ?? '-'} / ${get(RB, `dodge.${k}.out_share_still`) ?? '-'})`, { n: get(B, `dodge.${k}.n`) });
      if (ob && op) rows.vector(MV, `${k === 'he' ? 'HE' : 'Molotov'}: out of reach at the landing by visible time (s)`, op.map((q) => q.bin), op.map((q) => (ob.find((z) => z.bin === q.bin) || {}).turned ?? null), op.map((q) => q.turned), 'pts',
        `players within reach at the release (bot n ${ob.map((q) => q.n).join('/')})`, null);
      }
    }
  // movement (docs/SIM.md "Movement"): the runner's movement block (web/js/sim/movestats.js) against the pro block of
  // web/data/stats/movement.json, computed with the same definitions
  const MO = S.movement, RM = R.movement;
  rows.pg = pg('movement');
  if (MO && RM) {
    const G = 'Movement';
    const mk = ['still', 'walk', 'run', 'crouch'];
    if (MO.modes && RM.modes) rows.vector(G, 'Time share still / walk / run / crouch', mk, mk.map((k) => MO.modes.all[k]), mk.map((k) => RM.modes.all[k]), 'pts', 'alive time at 16 Hz: still < 10 u/s, moving > 30 u/s by crouch / walk key / run', null);
    const sb = get(MO, 'speed_hist.bins'), sa = get(RM, 'speed_hist.all');
    if (sb && sa) rows.vector(G, 'Speed distribution (fraction of max speed)', sb.map((b, i) => `${b}-${sb[i + 1] ?? '+'}`), MO.speed_hist.all, sa, 'tv', 'alive time at 16 Hz, horizontal speed / active weapon max speed', null);
    rows.share(G, 'Walk share of moving time', MO.walk_share_moving, RM.walk_share_moving, 'walk key while moving > 30 u/s (not crouched)');
    const wb = get(MO, 'walk_share_by_d_eff.bins');
    if (wb && RM.walk_share_by_d_eff) rows.vector(G, 'Walk share by audible-threat distance d_eff (u)', wb.map((b, i) => `${b}-${wb[i + 1] ?? '+'}`), MO.walk_share_by_d_eff.all, RM.walk_share_by_d_eff.all, 'pts', 'moving, no own contact; d_eff from the team memory (gait.js)', null);
    rows.quantiles(G, 'Walk episode (s)', get(MO, 'episodes.walk_s'), get(RM, 'episodes.walk_s'), 'stretches of walking >= 0.25 s', 's');
    rows.quantiles(G, 'Run episode (s)', get(MO, 'episodes.run_s'), get(RM, 'episodes.run_s'), 'stretches of running >= 0.25 s', 's');
    rows.quantiles(G, 'Hold episode, speed < 20 u/s (s)', get(MO, 'episodes.hold_s'), get(RM, 'episodes.hold_s'), 'stretches >= 0.25 s', 's');
    rows.quantiles(G, 'Path length / nav shortest path', get(MO, 'path.ratio'), get(RM, 'path.ratio'), '3 s moving windows, same nav code (movestats.js windowGeometry)', 'ratio');
    rows.quantiles(G, 'Corner clearance (u)', get(MO, 'path.corners.all'), get(RM, 'path.corners.all'), 'closest approach to the funnel corners of the shortest path', 'u');
    rows.share(G, 'Crouched share of calm still time', get(MO, 'crouch_hold.share_calm_still'), get(RM, 'crouch_hold.share_calm_still'), 'still, no enemy seen, not hurt in 3 s, not firing');
    rows.share(G, 'Holding an area: share of alive time', get(MO, 'hold.share_of_alive_time'), get(RM, 'hold.share_of_alive_time'), 'positions within 150 u over +-2 s, calm (the time composition comes from the brain)');
    if (get(MO, 'hold.modes') && get(RM, 'hold.modes')) rows.vector(G, 'Holding an area: still / walk / run / crouch', mk, mk.map((k) => MO.hold.modes[k]), mk.map((k) => RM.hold.modes[k]), 'pts', 'key taps while holding (gait.js shuffle)', null);
    rows.share(G, 'Holding an area: ducked share', get(MO, 'hold.duck_share'), get(RM, 'hold.duck_share'), 'ducking while holding an area (gait.js duck at a hold; Known gaps: about half the pros\' share)');
    rows.quantiles(G, 'Holding an area: still stretch (s)', get(MO, 'hold.still_s'), get(RM, 'hold.still_s'), 'speed < 10 u/s while holding', 's');
    rows.share(G, 'Stops out of a fight with a counter-strafe', get(MO, 'stops.counter_strafe_share'), get(RM, 'stops.counter_strafe_share'),
      `from >= 0.6 x max speed to still, no shot within 0.5 s; enemy could be near / not: bot ${get(MO, 'stops.counter_strafe_share_near') ?? '-'} / ${get(MO, 'stops.counter_strafe_share_far') ?? '-'}, pro ${get(RM, 'stops.counter_strafe_share_near') ?? '-'} / ${get(RM, 'stops.counter_strafe_share_far') ?? '-'} (bot n ${get(MO, 'stops.n') ?? '-'})`);
    rows.quantiles(G, 'Stop duration, >= 0.6 x max to still (s)', get(MO, 'stops.duration_s'), get(RM, 'stops.duration_s'), 'same stops', 's');
    const pt = ['jump', 'crouch', 'jiggle', 'wide', 'slow', 'stop'];
    if (get(MO, 'peeks.type_mix') && get(RM, 'peeks.type_mix')) rows.vector(G, 'Peek type mix (exposures)', pt, pt.map((k) => MO.peeks.type_mix[k]), pt.map((k) => RM.peeks.type_mix[k]), 'tv', `line of sight gained while moving (bot n ${get(MO, 'peeks.n')}, pro n ${get(RM, 'peeks.n')})`, null);
    rows.quantiles(G, 'Peek speed (fraction of max speed at exposure)', get(MO, 'peeks.speed_frac'), get(RM, 'peeks.speed_frac'), 'speed when the line of sight opens', 'ratio');
    rows.quantiles(G, 'Displacement 3 s after a kill (u)', get(MO, 'post_kill.disp_3s'), get(RM, 'post_kill.disp_3s'), `killer moving < 60 u/s at the kill, enemies left (bot n ${get(MO, 'post_kill.n')})`, 'u');
    rows.share(G, 'Moved > 150 u within 3 s of a kill', get(MO, 'post_kill.share_over_150'), get(RM, 'post_kill.share_over_150'), 'same population');
    rows.quantiles(G, 'Time of the first contact (s)', get(MO, 'first_contact.all'), get(RM, 'first_contact.all'), 'first damage between the sides', 's');
    for (const side of ['T', 'CT']) {
      const bp = get(MO, `first_contact.${side}`) || {}, pp = get(RM, `first_contact.${side}`) || {};
      const places = Object.keys(pp).filter((k) => pp[k].n_rounds >= 20).sort((a, b) => pp[b].share - pp[a].share);
      rows.vector(G, `${side}: callout of the first contact (share of rounds)`, places, places.map((k) => (bp[k] ? bp[k].share : 0)), places.map((k) => pp[k].share), 'pts', 'place of that side\'s player in the first damage', null, { side });
    }
  }
  // economy (full matches, tools/simulate_match.mjs; pro: economy reference over all rounds of the 40 matches)
  const EC = S.economy, RE = R.economy;
  rows.pg = 'all';   // the economy reference is every round of the 40 matches
  if (EC && RE) {
    const EG = 'Economy', CL = ['eco', 'force', 'full'];
    const BK = { second: 'round 2 of a half', third: 'round 3 of a half', later: 'rounds 4-12 of a half' };
    for (const side of ['T', 'CT']) for (const b of Object.keys(BK)) {
      const sb = get(EC, `class_mix.${side}.${b}`), pb = get(RE, `class_mix.${side}.${b}`);
      if (sb && pb && sb.n) rows.vector(EG, `${side} buy class mix, ${BK[b]} (eco / force / full)`, CL, CL.map((c) => sb[c]), CL.map((c) => pb[c]), 'tv',
        `team equipment value at freeze end against the pro class borders (bot n ${sb.n}, pro n ${pb.n})`, null, { side, n: sb.n });
    }
    for (const [k, label] of [['eco_vs_full', 'Eco against a full buy: win rate'], ['force_vs_full', 'Force buy against a full buy: win rate'], ['full_vs_full', 'Full buy against a full buy: win rate']]) {
      const b = get(EC, `matchup.${k}`), p = get(RE, `matchup.${k}`);
      if (b && p && b.n >= 5) rows.share(EG, label, b.win, p.win, `team-rounds of that matchup, both sides pooled (bot n ${b.n}, pro n ${p.n})`, { n: b.n });
    }
    rows.share(EG, 'Pistol round: T win', get(EC, 'pistol_t_win.share'), get(RE, 'pistol_t_win.share'), `first round of each half (bot n ${get(EC, 'pistol_t_win.n')}, pro n ${get(RE, 'pistol_t_win.n')})`);
    rows.share(EG, 'Pistol conversion: the pistol winner wins round 2', get(EC, 'pistol_conversion.share'), get(RE, 'pistol_conversion.share'), `(bot n ${get(EC, 'pistol_conversion.n')}, pro n ${get(RE, 'pistol_conversion.n')})`);
    rows.quantiles(EG, 'Money at the buy start ($)', EC.money_start, RE.money_start, 'per player, rounds 2-12 of a half and overtime', '$');
    rows.quantiles(EG, 'Money left at freeze end ($)', EC.money_freeze_end, RE.money_freeze_end, 'per player, after buys and drops', '$');
    for (const c of CL) rows.quantiles(EG, `Team equipment value, ${c} rounds ($)`, get(EC, `equipment_value.${c}`), get(RE, `equipment_value.${c}`), 'sum over the five players at freeze end', '$');
    for (const side of ['T', 'CT']) rows.value(EG, `${side} survivors per lost round (saves)`, get(EC, `save.by_side.${side}`), get(RE, `save.by_side.${side}`), 'players of the losing team alive at the round end', 'players');
    rows.value(EG, 'Drops per force / full team-round', EC.drops_per_team_round, RE.drops_per_team_round, 'primaries a player got from a teammate in the buy phase', 'drops');
    rows.value(EG, 'Weapon pickups per round', EC.pickups_per_round, RE.pickups_per_round, 'primaries picked up from the ground during the round (both teams)', 'pickups');
    rows.value(EG, 'Kill awards per team-round ($)', get(EC, 'kill_awards_per_team_round.mean'), get(RE, 'kill_awards_per_team_round.mean'), 'weapons.json kill_award of every kill', '$');
    rows.value(EG, 'Rounds per match', get(EC, 'rounds_per_match.mean'), get(RE, 'rounds_per_match.mean'), `mean (bot n ${get(EC, 'rounds_per_match.n')} matches, pro n ${get(RE, 'rounds_per_match.n')}); bots play bots of equal strength`, 'rounds');
    for (const [h, label] of [['first', 'first half'], ['second', 'second half']]) rows.share(EG, `T win rate, ${label}`, get(EC, `t_win_by_half.${h}.t_win`), get(RE, `t_win_by_half.${h}.t_win`), 'all buy classes');
  }
  // other optional blocks a newer simulator may add: compared leaf by leaf when both sides have them
  for (const k of ['grenades', 'util']) {
    if (S[k] && R[k]) walk('Other', k, S[k], R[k], rows);
  }

  const metrics = rows.list;
  // evidence: 'calibrated' (the bot draws the compared quantity from that pro number), 'other_group' (no pro reference
  // of the run's group exists, so the row compares with another group of pro rounds), else 'independent'. The headline
  // counts are the independent rows; the other two are counted apart (QA STATS-3 / STATS-4).
  for (const m of metrics) {
    m.evidence = m.calibrated ? 'calibrated' : (R.group && m.pro_group && m.pro_group !== R.group ? 'other_group' : 'independent');
  }
  const tally = (ev) => {
    const c = { close: 0, off: 0, far: 0, total: 0 };
    for (const m of metrics) if (m.evidence === ev && c[m.status] !== undefined) { c[m.status]++; c.total++; }
    return c;
  };
  const counts = tally('independent'), counts_calibrated = tally('calibrated'), counts_other_group = tally('other_group');
  const counts_all = { close: 0, off: 0, far: 0, total: 0 };
  for (const m of metrics) if (counts_all[m.status] !== undefined) { counts_all[m.status]++; counts_all.total++; }
  const groups = [...new Set(metrics.map((m) => m.group))];
  const b = S.brains || {};
  const label = S.match ? 'Rule brains, full matches with the economy' : b.T === 'rules' && b.CT === 'rules' ? 'Rule brains (T and CT)' : b.T === 'learned' && b.CT === 'learned' ? 'Learned brains (T and CT)' :
    b.T === 'learned' ? 'Learned T vs rule CT' : `${b.T} T vs ${b.CT} CT`;
  return { id: file.replace(/^sim_/, '').replace(/\.json$/, ''), file: 'data/sim/' + file, label, scenario: S.scenario, brains: b, rounds, seed: S.seed ?? null, created: S.created ?? null,
    smoke_model: S.smoke_model ?? null, reference_group: R.group ?? null,
    match: S.match ? { matches: S.match.matches, rounds: S.match.rounds, recorded_rounds: S.match.recorded_rounds ?? S.match.full_buy_rounds, full_buy_rounds: S.match.full_buy_rounds } : null,
    counts, counts_calibrated, counts_other_group, counts_all, groups, metrics };
}

function walk(group, path, bot, pro, rows) {
  for (const k of Object.keys(pro)) {
    const p = pro[k], b = bot[k];
    if (['n', 'group', 'note', 'source'].includes(k)) continue; // sample sizes and labels are not metrics
    if (isNum(p) && isNum(b)) {
      // only fields named as shares are compared in points; everything else by relative error
      if (/share|rate|frac/.test(k) && p >= 0 && p <= 1 && b >= 0 && b <= 1) rows.share(group, `${path}.${k}`, b, p, 'auto-compared field');
      else rows.value(group, `${path}.${k}`, b, p, 'auto-compared field', null);
    } else if (p && b && typeof p === 'object' && typeof b === 'object' && !Array.isArray(p)) walk(group, `${path}.${k}`, b, p, rows);
  }
}

// ---------------------------------------------------------------- markdown
const f2 = (v, d = 2) => (isNum(v) ? (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(d)) : '-');
function cell(m, which) {
  const v = m[which];
  if (v == null) return '-';
  if (m.kind === 'share') return (v * 100).toFixed(1) + '%';
  if (m.kind === 'value') return f2(v);
  if (m.kind === 'quantiles') { const d = m.unit === 's' ? 2 : m.unit === 'deg' ? 1 : m.unit === 'ratio' ? 3 : 0; return `${f2(v.p10, d)} / ${f2(v.p50, d)} / ${f2(v.p90, d)}`; }
  if (m.kind === 'vector') return m.labels.length <= 7 ? v.map((x) => (m.measure === 'pts' || m.measure === 'tv' ? (x * 100).toFixed(0) + '%' : f2(x, 1))).join(' / ') : `${m.labels.length} bins`;
  return '-';
}
function diffText(m) {
  if (m.kind === 'heatmap') return `r ${m.pearson.toFixed(2)}`;
  if (m.measure === 'pts') return m.diff.toFixed(1) + ' pts';
  if (m.measure === 'tv') return 'TV ' + m.diff.toFixed(2);
  if (m.measure === 'rel') return (m.diff * 100).toFixed(0) + '%';
  if (m.measure === 'count') return m.diff.toFixed(1);
  return '-';
}
const esc = (s) => String(s ?? '').replace(/\|/g, '\\|');
const BADGE = { close: 'close', off: '**off**', far: '**FAR**', 'n/a': 'n/a' };
const GROUP_TEXT = { all: 'all rounds', full_buy: 'full-buy rounds', other: 'non-full-buy rounds' };
// the status cell: calibration rows and rows against another pro group carry a marker (not in the headline counts)
const badge = (m) => BADGE[m.status] + (m.evidence === 'calibrated' ? ' (calibration)' : m.evidence === 'other_group' ? ` (pro: ${GROUP_TEXT[m.pro_group] || m.pro_group})` : '');

function gapText(m) {
  if (m.kind === 'heatmap') return `${m.name} (${m.key}): r ${m.pearson.toFixed(2)}, intersection ${m.intersection.toFixed(2)}`;
  return `${m.name}: bot ${cell(m, 'bot')} vs pro ${cell(m, 'pro')} (${diffText(m)})`;
}

const countText = (c) => `${c.close} close, ${c.off} off, ${c.far} far of ${c.total}`;
function runMarkdown(run, detail) {
  const out = [];
  const c = run.counts, cc = run.counts_calibrated, co = run.counts_other_group;
  out.push(`**Independent rows: ${countText(c)}.** Calibration checks (not counted above): ${countText(cc)}.${co.total ? ` Rows against another pro group (no pro reference of this group exists): ${countText(co)}.` : ''} ${run.rounds} rounds of \`${run.scenario}\`, seed ${run.seed}, pro reference group \`${run.reference_group}\`.`);
  if (run.smoke_model) out.push('', '> Smoke-test model: the learned brain was trained for a few steps only to prove the pipeline. These numbers say nothing about a real training run, and with this few rounds they are noisy.');
  out.push('');
  if (!detail) return out;
  for (const g of run.groups) {
    const ms = run.metrics.filter((m) => m.group === g);
    out.push(`### ${g}`, '');
    if (ms.every((m) => m.kind === 'heatmap')) {
      out.push('| Map | Pearson r | Intersection | Status |', '|---|---|---|---|');
      for (const m of ms) out.push(`| ${esc(m.name)} (\`${m.key}\`) | ${m.pearson.toFixed(2)} | ${m.intersection.toFixed(2)} | ${badge(m)} |`);
    } else {
      out.push('| Metric | Bot | Pro | Diff | Status | Note |', '|---|---|---|---|---|---|');
      for (const m of ms) {
        if (m.kind === 'heatmap') out.push(`| ${esc(m.name)} | r ${m.pearson.toFixed(2)} | | | ${badge(m)} | ${esc(m.note)} |`);
        else out.push(`| ${esc(m.name)} | ${cell(m, 'bot')} | ${cell(m, 'pro')} | ${m.status === 'n/a' ? '-' : diffText(m)} | ${badge(m)} | ${esc(m.note)} |`);
      }
    }
    out.push('');
  }
  return out;
}

function blindTestSection(simIdx, proIdx) {
  const nSim = simIdx ? simIdx.length : 0, nPro = proIdx ? proIdx.length : 0;
  const fromMatch = nSim && simIdx.every((m) => m.source === 'match');
  const rnd = (idx) => (idx || []).map((m) => m.round_idx);
  const pistolShare = (a) => (a.length ? Math.round((100 * a.filter((n) => n === 0 || n === 12).length) / a.length) : 0);
  const buyCount = {};
  if (fromMatch) for (const m of simIdx) for (const side of ['T', 'CT']) { const k = `${side} ${m.buy[side]}`; buyCount[k] = (buyCount[k] || 0) + 1; }
  const buyText = Object.entries(buyCount).sort().map(([k, v]) => `${k} ${v}`).join(', ');
  const source = fromMatch
    ? `made by \`tools/export_sim_replays.mjs\` from simulated full matches with the economy (rule brains; clip i is a round of match seed 1001 + i, at the round number of a pro clip, so the round numbers of both sources are the same set: pistol rounds ${pistolShare(rnd(simIdx))}% of bot clips and ${pistolShare(rnd(proIdx))}% of pro clips; team buys in the bot clips: ${buyText}). The export stops at a 7.8 MB budget.`
    : 'made by `tools/export_sim_replays.mjs` (rule brains, one scenario; the export stops at a 7.8 MB budget).';
  return `## "Pro or bot?" blind test

The **Pro or bot?** tab plays a ${'25-40'} s clip, drawn with the same \`render.js\` view and the same overlays for both sources (dots, view cones, tracers, smokes, kill feed with weapons only; no weapon or hp labels, no round info), and asks the viewer to guess. After the guess it reveals the source (pro match id and round, or simulator seed) and keeps a running score.

- Pro clips: ${nPro} rounds in \`web/data/replays/\`. Bot clips: ${nSim} rounds in \`web/data/sim_replays/\`, ${source}
- The tab reads neither folder: \`tools/export_blindtest.py\` copies both sets into \`web/data/blindtest/\` under opaque ids (\`cNNNN.json\`, shuffled \`index.json\` with no source, the same key order and number format, sizes padded to the same buckets, equal numbers of clips from each source) and writes the answers to \`answers.json\`, which the tab fetches only after a guess. Rerun it after \`tools/export_sim_replays.mjs\`.
- Grenades in flight are drawn the same way for both sources: the tab reconstructs each flash, HE and molotov on its arc from the detonation event, the thrower's track and the measured flight time (\`web/js/nadearcs.js\`), since the replay format has no release event.
- Both sources are in replay format v1 and were checked against each other in \`tests/scorecard_smoke.mjs\`: 16 Hz, same track and event fields, flag bits, weapon ids in \`weapons.json\`, place names from the pro vocabulary, events limited to the pro vocabulary and pro field sets, 3 s tail after the round end, pids shuffled (pro pids are not grouped by team), random knife skins drawn from the pro knife distribution, dead players with hp 0 / armor 0 / weapon 0, yaw in [-180, 180].
- Clip windows: length 25-40 s (same rule for both), start drawn uniformly from the round without the first 5 s, at least 6 fire/hurt/kill events inside, and the window never leaves the live part of the round.

### Tells that remain (do not read the blind-test score as a realism score without them)

${fromMatch
    ? '- **Economy.** The bot rounds now have the round types of a real match: pistol rounds, ecos, force buys and full buys with the measured pro buys (pistols, SMGs, AWPs, unarmored players), drops, saves and pickups (docs/SIM.md "Economy"). What remains: the two bot teams are equally strong, so lopsided pro matches have no counterpart; bots in a pistol round win as T far more often than pros (see the Economy rows), so pistol-round bot clips show more T executes and plants.'
    : '- **No economy.** The simulator rounds are all full buys: rifles, armor and helmets for everyone. Pro rounds include pistols, SMGs, AWPs and unarmored players (the pro replay set was not filtered).'}
- **Grenades.** Both sides throw smokes, flashes, HE and molotovs from measured pro lineups on ballistic arcs, but bot flashes reach fewer players than pro flashes (see the Utility rows), and bots throw fewer flashes and smokes in eco and force rounds than in full buys only because they buy fewer.
- **Round outcomes.** Bot rounds end on time far more often than pro rounds and plant a little less (see the scorecard, Outcomes, and the match run), so long rounds without a plant, with Ts hiding until the clock runs out, are over-represented in bot clips.
- **Movement.** Bots follow nav-mesh paths with the measured corner line, walk / run, key taps and ducking at holds (see the Movement rows), but hold an area for more of the round than pros, never jump and rarely jiggle-peek; dead players keep an exactly constant yaw (pro corpses jitter slightly; invisible in the renderer).
- **Weapons.** Bots switch only to the knife at spawn, grenades to throw and the pistol when the primary is empty; pros switch more. Picked-up weapons follow the measured pickup choice, but a dropped gun lies exactly where its owner died (pro guns fly about 95 u).
`;
}

// ---------------------------------------------------------------- main
const simDir = resolve(root, 'web/data/sim');
const files = (await fs.readdir(simDir)).filter((f) => /^sim_.*\.json$/.test(f)).sort();
const proHeat = await readJSON('web/data/stats/heatmaps.json');
COMMS = await readJSON('web/data/stats/comms.json').catch(() => null);   // [team-decisions] pro trades
const combat = await readJSON('web/data/stats/combat.json');
const order = (r) => (r.match ? 0.5 : r.brains.T === 'rules' && r.brains.CT === 'rules' ? 0 : r.brains.T === 'learned' && r.brains.CT === 'learned' ? 1 : 2);
const runs = [];
for (const f of files) {
  const S = await readJSON('web/data/sim/' + f);
  if (S.kind !== 'cs2bot-sim-summary') continue;
  runs.push(buildRun(f, S, proHeat, combat));
}
runs.sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id));
const created = runs.map((r) => r.created).filter(Boolean).sort().pop() || null;
const card = { version: 1, kind: 'cs2bot-scorecard', created, thresholds: THRESHOLDS, runs };
await fs.writeFile(resolve(root, 'web/data/sim/scorecard.json'), JSON.stringify(card));

const md = [];
md.push('# Scorecard: does the bot play like pros?', '',
  'Generated by `node tools/scorecard.mjs` from `web/data/sim/sim_*.json` (bot) and the pro numbers in each summary\'s `reference` block, `web/data/stats/heatmaps.json` and `combat.json`. Do not edit by hand. The numbers are shown in the **Scorecard** tab; the machine-readable form is `web/data/sim/scorecard.json` (docs/CONTRACTS.md, "Scorecard").', '');
md.push('## Method', '',
  'Every metric of a simulator summary is paired with the pro value measured with the same definition (docs/SIM.md, "Runner output") on the pro rounds of the scenario\'s reference group: `full_round_rifles` (every player with a rifle and armor) against the **full-buy** pro rounds (both teams have at least 4 players with armor and a rifle or sniper 1 s after freeze end: 364 of the 803 valid rounds; `cs2bot/stats/common.py` `full_buy_flags`, the one definition of every stats builder), the full matches against **all** 803 pro rounds. Each row stores the group its pro value comes from (`pro_group` in `scorecard.json`). A metric is skipped when either side is missing, so the scorecard follows the summary schema as it grows. Each row has a difference measure that fits its type and a status:', '',
  '| Type | Difference | close | off | far |', '|---|---|---|---|---|');
for (const k of ['pts', 'rel', 'tv', 'count']) md.push(`| ${esc(THRESHOLDS[k].what)} | ${THRESHOLDS[k].unit} | <= ${THRESHOLDS[k].close} | <= ${THRESHOLDS[k].off} | above |`);
md.push(`| ${esc(THRESHOLDS.pearson.what)} | Pearson r | >= ${THRESHOLDS.pearson.close} | >= ${THRESHOLDS.pearson.off} | below |`);
md.push('', 'Details:', '',
  '- **Shares** (win rate, reasons, plant rate, already-aimed, headshot rate, counter-strafe, duel win): absolute difference in points.',
  '- **Quantile sets** (duration, plant time, reaction, time to aim): median over p10, p25, p50, p75, p90 of the relative error.',
  '- **Scalars** (deaths and kills per round, shots per pull): relative error.',
  '- **Vectors** over labels: total variation for distributions that sum to 1 (intent mix, pull types, trigger pulls by distance); mean absolute difference in points for independent shares (hit probability by distance bin, reach share by callout); mean relative error for positive values (first-arrival seconds by callout). Bins where either side is null or too small are dropped.',
  '- **Heatmaps:** Pearson r and histogram intersection (sum of the minimum of the two maps after each is normalised to sum 1) against the pro map with the same key (`{T,CT}_pos_{0_20,20_45,45_75,75_plus,post}`, deaths, kills). The status uses r.',
  '- **Stuck episodes:** pros are assumed to have none (the definition is a bot-side pathing failure), so the bot value is the difference.',
  '- The thresholds are judgement calls, chosen so that two halves of the pro data would be "close" for most metrics; they are not statistical tests. Small runs (the learned ones have a few rounds) are far too noisy for the status to mean much.',
  '',
  '**Which rows count.** The headline counts and the biggest-gap list use only the *independent* rows. Two kinds of rows are shown but counted apart:',
  '',
  '- **Calibration checks** (marked "(calibration)"): the simulator draws the compared quantity from that pro number, so agreement is expected by construction and the row only checks that the mechanism reproduces its input (QA STATS-4). The list (`CALIBRATED` in `tools/scorecard.mjs`):',
  ...CALIBRATED.map(([, rowsText, why]) => `  - ${rowsText}: ${why}.`),
  '- **Rows against another pro group** (marked "(pro: all rounds)"): no pro reference of the run\'s group exists yet: the crosshair numbers of `aim.json` (built by `cs2bot/stats/build_aim.py` over all rounds) and the intent label frequencies of docs/BRAIN.md. A full-buy run compared with all pro rounds (pistol and eco rounds included) is not like for like (QA STATS-3).',
  '');

const rules = runs.find((r) => order(r) === 0) || runs.find((r) => !r.match) || runs[0];
if (rules) {
  md.push(`## ${rules.label}: \`${rules.id}\``, '', ...runMarkdown(rules, true));
  const gaps = rules.metrics.filter((m) => m.evidence === 'independent' && (m.status === 'off' || m.status === 'far')).sort((a, b) => b.sev - a.sev);
  md.push('## Biggest gaps (rule brains, by severity)', '', 'Independent rows only. Severity is the difference divided by the "off" threshold of its type (heatmaps: (1 - r) / 0.4), so 1.0 is the border between off and far.', '',
    '| # | Severity | Status | Gap |', '|---|---|---|---|');
  gaps.slice(0, 15).forEach((m, i) => md.push(`| ${i + 1} | ${m.sev.toFixed(1)} | ${BADGE[m.status]} | ${esc(m.group)}: ${esc(gapText(m))} |`));
  md.push('');
}
const matchRun = runs.find((r) => r.match);
if (matchRun) {
  const mm = matchRun.match;
  md.push(`## ${matchRun.label}: \`${matchRun.id}\``, '',
    mm.recorded_rounds === mm.rounds
      ? `${mm.matches} simulated MR12 matches (${mm.rounds} rounds, ${mm.full_buy_rounds} of them full buys on both sides) between rule brains with the economy of docs/SIM.md "Economy" (\`tools/simulate_match.mjs\`). Every row compares all rounds of the simulated matches (pistol, eco, force and full buys) with all rounds of the 40 pro matches: the **Economy** rows with the pro economy reference, the other groups with the pro reference group \`all\`.`
      : `${mm.matches} simulated MR12 matches (${mm.rounds} rounds) between rule brains with the economy of docs/SIM.md "Economy" (\`tools/simulate_match.mjs\`). The **Economy** rows compare the whole matches with the pro economy reference over all rounds of the 40 matches; the other groups use only the ${mm.recorded_rounds} rounds in which both teams bought full, against the pro reference group \`${matchRun.reference_group}\`.`, '');
  md.push(...runMarkdown(matchRun, false));
  const ems = matchRun.metrics.filter((m) => m.group === 'Economy');
  md.push('### Economy', '', '| Metric | Bot | Pro | Diff | Status | Note |', '|---|---|---|---|---|---|');
  for (const m of ems) md.push(`| ${esc(m.name)} | ${cell(m, 'bot')} | ${cell(m, 'pro')} | ${diffText(m)} | ${badge(m)} | ${esc(m.note)} |`);
  md.push('', `### ${mm.recorded_rounds === mm.rounds ? 'All rounds of the matches' : 'Full-buy rounds inside matches'}: independent rows that are not close`, '');
  const bad = matchRun.metrics.filter((m) => m.group !== 'Economy' && m.evidence === 'independent' && (m.status === 'off' || m.status === 'far')).sort((a, b) => b.sev - a.sev);
  for (const m of bad.slice(0, 12)) md.push(`- ${BADGE[m.status]}: ${m.group}: ${gapText(m)}`);
  md.push('');
}
const others = runs.filter((r) => r !== rules && r !== matchRun);
if (others.length) {
  md.push('## Learned runs (smoke model)', '', 'The learned brain in `web/data/brain/model.json` is a smoke-test model, so these runs only show that the learned path runs end to end. Summary of the rows that are not "close":', '');
  for (const r of others) {
    md.push(`### ${r.label}: \`${r.id}\``, '', ...runMarkdown(r, false));
    const bad = r.metrics.filter((m) => m.status === 'off' || m.status === 'far').sort((a, b) => b.sev - a.sev).slice(0, 8);
    for (const m of bad) md.push(`- ${BADGE[m.status]}: ${m.group}: ${gapText(m)}`);
    md.push('');
  }
}
md.push('![scorecard](img/scorecard_desktop.png)', '![scorecard on a phone](img/scorecard_mobile.png)', '![blind test](img/blindtest.png)', '');
md.push(blindTestSection(await tryJSON('web/data/sim_replays/index.json'), await tryJSON('web/data/replays/index.json')));
md.push('## Regenerate', '', '```',
  'node tools/simulate.mjs --scenario full_round_rifles --rounds 100 --seed 1 --out web/data/sim/sim_rules.json --quiet   # and the learned and match runs: docs/SIM.md, docs/RESULTS.md',
  'node tools/scorecard.mjs',
  'node tools/export_sim_replays.mjs',
  'python tools/export_blindtest.py --seed 20261202     # web/data/blindtest/ (the clips the tab plays; the committed seed)',
  'NODE_PATH=/opt/node22/lib/node_modules node tests/scorecard_smoke.mjs [--shots docs/img]', '```', '');
await fs.writeFile(resolve(root, 'docs/SCORECARD.md'), md.join('\n'));
for (const r of runs) console.log(`${r.id}: ${r.counts.close} close, ${r.counts.off} off, ${r.counts.far} far (${r.counts.total})`);
console.log('wrote web/data/sim/scorecard.json, docs/SCORECARD.md');
