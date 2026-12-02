// Export simulated rounds in REPLAY FORMAT v1 (docs/CONTRACTS.md) for the "Pro or bot?" blind test.
//   node tools/export_sim_replays.mjs [--n 24] [--seed 1001] [--max-mb 7.8] [--out web/data/sim_replays]
//   node tools/export_sim_replays.mjs --scenario full_round_rifles ...     (old mode: rounds of one scenario)
// Default: rounds sampled from simulated full matches with the economy (js/sim/match.js), so the bot clips have the pistol,
// eco, force and full-buy rounds of a real match. Clip i plays match seed + i up to round n_i and records that round; the
// round numbers n_i are the pro clips' round numbers (web/data/replays/index.json round_idx) in a seeded order, so both
// sources have the same mix of round numbers and therefore, in expectation, of buy types.
// Matches the pro files in web/data/replays: 16 Hz, same track fields, flags bitmask, weapon ids, place names, event vocabulary and
// event fields, a 3 s tail after the round end, randomised pids (pro pids are not grouped by team), no names. Rounds are written
// until --n rounds or the size budget is reached.
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSim, makeFileFetch } from '../web/js/sim/index.js';
import { Match } from '../web/js/sim/match.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const N = +arg('n', 24), SEED0 = +arg('seed', 1001), scenario = arg('scenario', null);
const MAXB = +arg('max-mb', 7.8) * 1e6, outDir = resolve(root, arg('out', 'web/data/sim_replays'));
const HZ = 16, TAIL_S = 3;
const rd = async (p) => JSON.parse(await fs.readFile(resolve(root, p), 'utf8'));

// Pro vocabulary, read from the pro files so that format artifacts cannot give the source away.
const proIndex = await rd('web/data/replays/index.json');
const EVENT_FIELDS = {}; const PRO_PLACES = new Set(); const KNIFE = { T: [], CT: [] };
for (const m of proIndex) {
  const r = await rd('web/data/replays/' + m.file);
  r.places.forEach((p) => PRO_PLACES.add(p));
  for (const e of r.events) { const s = (EVENT_FIELDS[e.type] ||= new Set()); Object.keys(e).forEach((k) => s.add(k)); }
  for (const t of r.tracks) { const w = t.weapon[0]; if (w === 42 || w === 59 || w >= 500) KNIFE[t.team].push(w); }
}
const weapons = await rd('web/assets/weapons.json');

function mulberry(a) { return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const KEEP = new Set(Object.keys(EVENT_FIELDS));
const r1 = (v) => Math.round(v * 10) / 10;
const ri = (v) => Math.round(v);
const yawI = (v) => { let y = ri(v) % 360; if (y > 180) y -= 360; if (y <= -180) y += 360; return y; };

const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
if (!sim.ctx.behaviour) { try { sim.ctx.behaviour = JSON.parse(await fs.readFile(resolve(root, 'web/data/stats/behaviour.json'), 'utf8')); } catch { sim.ctx.behaviour = null; } }
await sim.setBrain('T', 'rules'); await sim.setBrain('CT', 'rules');
await fs.mkdir(outDir, { recursive: true });
for (const f of await fs.readdir(outDir)) if (f.endsWith('.json')) await fs.unlink(resolve(outDir, f));
let evs = [];
sim.on('event', (e) => evs.push(e));
// the pro round numbers in a seeded order (match mode)
const proRounds = proIndex.map((m) => m.round_idx);
{ const r = mulberry(SEED0 * 31 + 7); for (let k = proRounds.length - 1; k > 0; k--) { const j = Math.floor(r() * (k + 1)); [proRounds[k], proRounds[j]] = [proRounds[j], proRounds[k]]; } }

const index = []; let total = 0;
for (let i = 0; i < N; i++) {
  const seed = SEED0 + i, rng = mulberry(seed * 7919);
  let info = null;
  if (scenario) await sim.loadScenarioByName(scenario, { seed });
  else {
    // play match `seed` up to the target round (a match may end earlier: then its last round), then load that round
    let m = new Match(sim, { seed });
    let target = proRounds[i % proRounds.length];
    while (!m.over && m.n < target) m.playRound();
    if (m.over) {                                    // the match ended before that round: take its last round
      target = m.history.length - 1;
      m = new Match(sim, { seed });
      while (m.n < target) m.playRound();
    }
    const cur = m.prepareRound();
    m.loadRound();
    info = { match_seed: seed, n: cur.n, buy: { [cur.sides.A]: cur.buy.A.cls_value, [cur.sides.B]: cur.buy.B.cls_value }, score: cur.score_before };
  }
  evs = [];
  const w = sim.world;
  // pid permutation (pro pids are arbitrary, teams interleaved)
  const pids = w.players.map((p) => p.pid), perm = pids.slice();
  for (let k = perm.length - 1; k > 0; k--) { const j = Math.floor(rng() * (k + 1)); [perm[k], perm[j]] = [perm[j], perm[k]]; }
  const newPid = new Map(pids.map((p, k) => [p, perm[k]]));
  const knife = new Map(w.players.map((p) => { const L = KNIFE[p.team]; return [p.pid, L[Math.floor(rng() * L.length)]]; }));
  const placeIdx = new Map([['', 0]]); const places = [''];
  const tr = new Map(w.players.map((p) => [p.pid, { pid: newPid.get(p.pid), team: p.team, x: [], y: [], z: [], yaw: [], pitch: [], hp: [], armor: [], weapon: [], place: [], flags: [] }]));
  const frame = () => {
    for (const p of sim.state({ paths: false }).players) {
      const t = tr.get(p.pid), alive = !!(p.flags & 1);
      let pl = PRO_PLACES.has(p.place) ? p.place : '';
      if (!placeIdx.has(pl)) { placeIdx.set(pl, places.length); places.push(pl); }
      t.x.push(ri(p.x)); t.y.push(ri(p.y)); t.z.push(ri(p.z)); t.yaw.push(yawI(p.yaw)); t.pitch.push(ri(p.pitch));
      t.hp.push(alive ? Math.max(1, ri(p.hp)) : 0); t.armor.push(alive ? ri(p.armor) : 0);
      const wid = alive ? (p.weapon_id === 59 || p.weapon_id === 42 ? knife.get(p.pid) : p.weapon_id) : 0;
      t.weapon.push(wid); t.place.push(placeIdx.get(pl)); t.flags.push(p.flags);
    }
  };
  frame();
  let guard = 0;
  while (!w.over && guard++ < 100000) { sim.step(4); frame(); }
  const endF = (w.endT ?? w.t) * HZ;
  for (let k = 0; k < TAIL_S * HZ; k++) frame();   // players freeze after the end; the pro tail is 3 s too
  const events = [];
  for (const e of evs) {
    if (e.type === 'round_end' || !KEEP.has(e.type)) continue;
    const o = { f: r1(e.f), type: e.type };
    const isBomb = e.type === 'hurt' && e.attacker == null;
    if (e.type === 'kill' && e.attacker == null) continue;       // pro files have no bomb kill events
    const allowed = EVENT_FIELDS[e.type] || new Set();
    for (const k of ['pid', 'attacker', 'weapon', 'hs', 'dmg', 'site', 'x', 'y', 'z']) {
      if (!allowed.has(k) || e[k] == null) continue;
      if (isBomb && k === 'weapon') continue;
      o[k] = k === 'pid' || k === 'attacker' ? newPid.get(e[k]) : (['x', 'y', 'z'].includes(k) ? ri(e[k]) : e[k]);
    }
    events.push(o);
  }
  const planter = events.find((e) => e.type === 'plant');
  for (const e of events) if (e.type === 'explode' && e.pid == null && planter) e.pid = planter.pid;   // pro explode events carry the planter
  events.sort((a, b) => a.f - b.f);
  const n = tr.values().next().value.x.length;
  const hash = createHash('sha1').update('cs2bot-sim-' + seed + (info ? '-match' : '')).digest('hex').slice(0, 10);
  const rep = { version: 1, map: 'de_dust2', match_id: hash, round_idx: info ? info.n : i, hz: HZ, start_tick: 20000 + Math.floor(rng() * 180000), n,
    winner: w.winner, reason: w.reason, places,
    tracks: [...tr.values()].sort((a, b) => a.pid - b.pid), events };
  const s = JSON.stringify(rep);
  if (total + s.length > MAXB) { console.log(`size budget reached after ${index.length} rounds`); break; }
  total += s.length;
  const id = `${hash}_r${String(i).padStart(2, '0')}`;
  await fs.writeFile(resolve(outDir, id + '.json'), s);
  const entry = { id, match_id: hash, round_idx: info ? info.n : i, winner: w.winner, reason: w.reason, duration: r1(endF / HZ), file: id + '.json', split: 'sim', seed };
  if (info) Object.assign(entry, { source: 'match', match_round: info.n + 1, buy: info.buy, score: info.score });
  else entry.source = 'scenario:' + scenario;
  index.push(entry);
  console.log(`${id} seed ${seed}${info ? ` round ${info.n + 1} (T ${info.buy.T}, CT ${info.buy.CT})` : ''}: ${w.winner} ${w.reason} ${(endF / HZ).toFixed(1)} s, ${(s.length / 1e3).toFixed(0)} kB`);
}
await fs.writeFile(resolve(outDir, 'index.json'), JSON.stringify(index));
console.log(`wrote ${index.length} rounds, ${(total / 1e6).toFixed(2)} MB to ${outDir}`);
