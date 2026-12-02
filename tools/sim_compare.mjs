// Compare runner summaries (tools/simulate.mjs output) on the realism targets of docs/SIM.md "Results".
//   node tools/sim_compare.mjs web/data/sim/sim_rules.json [other.json ...] [--json]
// Prints, per file: outcomes, deaths per round, CT reach of Long doors / Catwalk / mid, reaction, already-aimed
// share, rifle pulls, labelled intents, utility counts (if recorded) and the Pearson correlation of every simulated
// heatmap with the pro map of the same key in web/data/stats/heatmaps.json.
import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const asJson = process.argv.includes('--json');
const pro = JSON.parse(fs.readFileSync(resolve(root, 'web/data/stats/heatmaps.json'), 'utf8'));
const proMaps = Object.fromEntries(pro.maps.map((m) => [m.key, m.values]));

export function pearson(a, b) {
  const n = a.length;
  let sa = 0, sb = 0;
  for (let i = 0; i < n; i++) { sa += a[i]; sb += b[i]; }
  const ma = sa / n, mb = sb / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
  return num / Math.sqrt(da * db || 1);
}

export function metrics(s) {
  const o = s.outcomes, ct = (s.times && s.times.CT) || {};
  const reach = (pl) => (ct[pl] ? ct[pl].reach_share : 0);
  const corr = {};
  for (const m of s.heatmaps.maps) if (proMaps[m.key]) corr[m.key] = Math.round(pearson(m.values, proMaps[m.key]) * 1000) / 1000;
  const r = s.burst && s.burst.rifle ? s.burst.rifle.overall : null;
  return {
    rounds: s.rounds, t_win: o.t_win, plant_rate: o.plant_rate, reasons: o.reasons, site_A: o.site_split.A,
    plant_t_p50: o.plant_t.p50, duration_mean: o.duration.mean,
    deaths: s.deaths_per_round, kills_per_round: o.kills_per_round,
    ct_reach: { LongDoors: reach('LongDoors'), Catwalk: reach('Catwalk'), Middle: reach('Middle'), TopofMid: reach('TopofMid'), OutsideLong: reach('OutsideLong') },
    ct_time_p50: { LongDoors: ct.LongDoors ? ct.LongDoors.p50 : null, Catwalk: ct.Catwalk ? ct.Catwalk.p50 : null },
    reaction_p50: s.reaction_ms.p50, reaction: [s.reaction_ms.p10, s.reaction_ms.p25, s.reaction_ms.p50, s.reaction_ms.p75, s.reaction_ms.p90],
    aimed: s.time_to_aim_ms.share_already_aimed_at_appearance, tta_p50: s.time_to_aim_ms.quantiles_when_not_already_aimed.p50,
    rifle_pulls: r ? { tap: r.tap, burst: r.burst, spray: r.spray, mean: r.mean_shots_per_run } : null,
    rifle_pulls_by_bin: s.burst && s.burst.rifle ? { tap: s.burst.rifle.tap, burst: s.burst.rifle.burst, spray: s.burst.rifle.spray } : null,
    intents: s.intents.labelled, utility: s.utility || null, corr,
    ms_per_tick: s.perf ? s.perf.ms_per_tick : null,
  };
}

if (files.length) {
  const all = {};
  for (const f of files) all[f] = metrics(JSON.parse(fs.readFileSync(resolve(f), 'utf8')));
  if (asJson) console.log(JSON.stringify(all, null, 1));
  else {
    for (const [f, m] of Object.entries(all)) {
      console.log(`== ${f} (${m.rounds} rounds, ${m.ms_per_tick} ms/tick)`);
      console.log(`T win ${m.t_win}  plant ${m.plant_rate}  A ${m.site_A}  plant t p50 ${m.plant_t_p50}  dur ${m.duration_mean}  kills ${m.kills_per_round}`);
      console.log(`reasons ${JSON.stringify(m.reasons)}`);
      console.log(`deaths pre T ${m.deaths.pre_plant.T} CT ${m.deaths.pre_plant.CT}  post T ${m.deaths.post_plant.T} CT ${m.deaths.post_plant.CT}`);
      console.log(`CT reach ${JSON.stringify(m.ct_reach)}  p50 ${JSON.stringify(m.ct_time_p50)}`);
      console.log(`reaction ${m.reaction.join(' / ')}  aimed ${m.aimed}  tta p50 ${m.tta_p50}`);
      console.log(`rifle pulls ${JSON.stringify(m.rifle_pulls)}  by bin ${JSON.stringify(m.rifle_pulls_by_bin)}`);
      console.log(`intents ${JSON.stringify(m.intents)}`);
      if (m.utility) console.log(`utility ${JSON.stringify(m.utility)}`);
      console.log(`corr ${JSON.stringify(m.corr)}`);
    }
  }
}
