// Grenade-throw choices measured from pro rounds (docs/SIM.md "Grenade throws (measured)"; web/data/stats/ctplans.json
// `throws`, cs2bot/stats/build_ctplans.py; fitted on the 30 train matches, checked on val / test).
//
// - Reactive throws (flash, HE, molotov at a located enemy): a hazard per 0.25 s of each player who holds the grenade,
//   on what he knows about the enemy he would throw at (the freshest located enemy 200-2500 u away, information
//   <= 5 s old): distance, age, seen or heard, enemies near him, own sighting now, side, bomb planted, round time,
//   alive counts, the team's grenades near him in the last 10 s, own throw in the last 3 s. It replaces the
//   calibrated chance per check (0.08 x per-side factors) and the team / enemy / lineup cooldowns.
// - Planned lineup throws: each utility.json lineup is drawn once per round with the share of pro rounds of the same
//   side buy class (T: and the plan's site) in which it was thrown not reactively; its release time from the pro
//   release times (T execute lineups: relative to the team's arrival on the site when that timing is tighter).

import { quantileFn } from './rng.js';

const STEP_S = 0.25;
export const REACT_KINDS = ['flash', 'he', 'molotov'];
const NADE_ID = { T: { flash: 43, he: 44, smoke: 45, molotov: 46 }, CT: { flash: 43, he: 44, smoke: 45, molotov: 48 } };

export function makeThrowModel(doc) {
  if (!doc || !doc.throws) return null;
  const T = doc.throws;
  const lineups = new Map(T.lineups.lineups.map((e) => [e.id, e]));
  return { doc: T, lineups, classes: doc.classes, w: Object.fromEntries(REACT_KINDS.map((k) => [k, T.kinds[k].weights])) };
}

const sig = (x) => 1 / (1 + Math.exp(-x));

// the located enemy a player would throw at, and the hazard features (ctplans.json throws.features)
export function reactiveTarget(TM, w, team, p, view, lastThrowT, teamNades) {
  const t = w.t, T = TM.doc;
  let best = null;
  const loc = [];
  for (const e of view.values()) {
    if (e.dead || e.source === 'none' || t - e.t > T.info_age_s) continue;
    const d = Math.hypot(e.x - p.x, e.y - p.y);
    loc.push(e);
    if (d < T.throw_dist[0] || d > T.throw_dist[1]) continue;
    const age = t - e.t;
    if (!best || age < best.age - 1e-9 || (Math.abs(age - best.age) <= 1e-9 && d < best.d)) best = { e, age, d };
  }
  if (!best) return null;
  const tx = best.e.x, ty = best.e.y;
  let near = -1;
  for (const e of loc) if (Math.hypot(e.x - tx, e.y - ty) < 500) near++;
  const sees = (w.sees.get(p.pid) || new Set()).size > 0 ? 1 : 0;
  let tn = 0;
  for (const g of teamNades) if (Math.hypot(g.x - tx, g.y - ty) < 600) tn++;
  const planted = w.bombView(team).state === 'planted' ? 1 : 0;
  const x = [1, best.d / 1000, (best.d / 1000) ** 2, Math.log1p(best.age), best.e.source === 'seen' ? 1 : 0, Math.max(0, near),
    sees, team === 'T' ? 1 : 0, planted, t / 30, w.alive(team).length, w.memory[team].enemiesAlive, Math.min(3, tn),
    t - lastThrowT <= 3 ? 1 : 0];
  return { target: best.e, x };
}

// probability of a reactive throw of `kind` within dt seconds
export function reactiveP(TM, kind, x, dt) {
  const W = TM.w[kind];
  let s = 0;
  for (let i = 0; i < W.length; i++) s += W[i] * x[i];
  const h = sig(s);
  return 1 - Math.pow(1 - h, dt / STEP_S);
}

// buy class of a team from its equipment (economy.json rule: weapons.json prices of what is held, armor 650 / 1000,
// kit 400; borders from ctplans.json classes). 'pistol' is the first round of a half, by the round index as in the
// measurement (build_ctplans.py): in a match (match.js) the round's scenario carries it (economy.cls 'pistol' = the
// first round of a regulation half); a scenario may give its round index (round 0 / 12). A single scenario without a
// round index is classed by its equipment (the pistol-round scenario then copies eco rounds).
export function teamClass(TM, w, team) {
  const sc = w.scenario || {};
  if (sc.economy && sc.economy.cls && sc.economy.cls[team] === 'pistol') return 'pistol';
  if (sc.round != null && (sc.round === 0 || sc.round === 12)) return 'pistol';
  const price = (id) => { const q = id != null ? w.cb.weapon(id) : null; return !q || q.category === 'knife' || q.category === 'c4' ? 0 : (q.price || 0); };
  let v = 0;
  for (const p of w.players) {
    if (p.team !== team) continue;
    v += price(p.primary_id) + (p.secondary_id !== p.primary_id ? price(p.secondary_id) : 0);
    v += p.armor > 0 ? (p.helmet ? 1000 : 650) : 0;
    v += p.has_defuser ? 400 : 0;
    for (const k in p.utility || {}) v += (p.utility[k] || 0) * price(NADE_ID[team][k]);
  }
  const b = TM.classes.borders;
  return v < b[0] ? 'eco' : v < b[1] ? 'force' : 'full';
}

// the lineups planned for this round: [{ L, t, until, rel }]; rel = seconds after the team's arrival on the site
export function drawLineups(TM, lineups, team, cls, site, rng, now) {
  const out = [];
  for (const L of lineups) {
    const e = TM.lineups.get(L.id);
    if (!e || !e.t) continue;
    let p = team === 'CT' ? e.p[cls] : (e.p[cls] || {})[site || 'none'];
    if (p == null) continue;
    if (rng() >= p) continue;
    const u = rng();
    if (team === 'T' && e.t_arrive && site && e.t_arrive[site]) {
      out.push({ L, rel: knots(e.t_arrive[site])(u) });
      continue;
    }
    const t = knots(e.t)(u);
    if (t < now) continue;
    out.push({ L, t });
  }
  return out;
}

function knots(q) {
  return quantileFn([[0, q.p0], [0.1, q.p10], [0.25, q.p25], [0.5, q.p50], [0.75, q.p75], [0.9, q.p90], [1, q.p100]]);
}
