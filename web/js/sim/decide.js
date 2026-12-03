// Measured intent choice for the rule brain (docs/SIM.md "Rule brain: measured decisions").
//
// What pros CHOSE in the same combination of circumstances: a small MLP fitted on the train split of the pro data
// (cs2bot/brain/decisions.py, exported to data/brain/decisions.json) maps everything one player knows at a decision
// (own state, every teammate, his view of the enemies = his own perception + his team's calls after the measured
// callout delay, the scoreboard, the clock and the bomb as his side knows it, recent events, utility he can see)
// to the distribution of the pro's next-2-s intent. The rule brain uses it in CONTACT (the player has a reason to
// react); otherwise the team plan's intent (measured timings) stands. The bot samples from the distribution over
// the intents that are possible right now (the plan supplies goals) and commits: pick, don't average.
//
//   const D = makeDecider(ctx.decisions, ctx)          // null when the model file is missing
//   D.features(world, memory, team, player, recent, plan)   // { x: Float32Array(NF), contact }; plan = the raw plan
//                                                      // facts of his own team (PLAN_FIELDS: tplan.js planFacts,
//                                                      // ctplan.js rotationFacts; null = no plan)
//   D.probs(x)                                         // Float64Array(7) in INTENTS order
//   const R = new RecentEvents(world)                  // kills, hurts and deaths a player saw (world events)
//   R.of(player, team, world)                          // { md_age, md_dist, kill_age, hurt_age, hurt_dmg3, smokes_near, fires_near, nades_near }
//   rawFromSnapshot(...) / featuresFromRaw(...)        // the same features from JSON inputs (parity test)
//
// Mirrors cs2bot/brain/decisions.py build() exactly (tests/decide_parity.mjs, tests/fixtures/decide_parity.json).

import { snapshotView } from '../brain/knowledge.js';

export const INTENTS = ['hold', 'peek', 'push', 'fall_back', 'rotate', 'plant', 'defuse'];
const WGROUPS = ['pistol', 'smg', 'rifle', 'sniper', 'other'];
const BOMB_STATES = ['none', 'carried', 'dropped', 'planted', 'defused', 'exploded'];
const SOURCES = ['none', 'seen', 'heard'];
const ROUND_S = 115, C4_S = 40;
// raw plan facts of the player's own team (cs2bot/brain/planfacts.py FIELDS, decisions.py PLAN_FIELDS); missing = default
export const PLAN_FIELDS = ['T_known', 'T_left', 'T_entered', 'T_to_entry', 'T_since_entry', 'T_dist', 'T_on_target',
  'CT_rot', 'CT_rot_since', 'CT_rot_dist'];
export function planDefaults() { const o = {}; for (const k of PLAN_FIELDS) o[k] = k === 'T_to_entry' ? Infinity : 0; return o; }

function decodeB64(s) {
  if (typeof atob === 'function') {
    const bin = atob(s);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }
  return new Uint8Array(Buffer.from(s, 'base64'));
}
function f32(w) {
  const u = decodeB64(w.data);
  const dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
  const out = new Float32Array(u.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

// ------------------------------------------------------------------ raw inputs
// From the simulator: world (own players only + the player's utility), the team memory (his view), recent events.
export function rawFromWorld(w, mem, team, p, recent, plan = null) {
  const mates = w.players.filter((q) => q.team === team && q.pid !== p.pid).sort((a, b) => a.pid - b.pid).slice(0, 4);
  const view = mem.view(p.pid);
  const ens = [...view.keys()].sort((a, b) => a - b).slice(0, 5).map((k) => view.get(k));
  return makeRaw(w.t, team, p, p.utility || {}, mates, ens, mem.enemiesAlive, w.bombView(team), recent, plan);
}

// From JSON (a CONTRACTS world + a TeamMemory snapshot), as cs2bot.brain.decisions.arrays_from_world does.
export function rawFromSnapshot(world, snap, side, pid, recent, plan = null) {
  const me = world.players.find((q) => q.pid === pid);
  const mates = world.players.filter((q) => q.team === side && q.pid !== pid).sort((a, b) => a.pid - b.pid).slice(0, 4);
  const view = snapshotView(snap, pid);
  const ens = [...view.keys()].sort((a, b) => a - b).slice(0, 5).map((k) => view.get(k));
  return makeRaw(world.t, side, me, me.utility || {}, mates, ens, snap.enemies_alive, world.bomb || {}, recent, plan);
}

function makeRaw(t, side, me, util, mates, ens, enemiesAlive, bomb, recent, plan) {
  const num = (v) => (v == null ? 0 : Number(v));
  const r = {
    t: Number(t), side_T: side === 'T' ? 1 : 0, wid: num(me.weapon_id),
    hp: num(me.hp), armor: num(me.armor), helmet: me.helmet ? 1 : 0, has_bomb: me.has_bomb ? 1 : 0, has_defuser: me.has_defuser ? 1 : 0,
    vx: num(me.vx), vy: num(me.vy), ducking: me.ducking ? 1 : 0, walking: me.walking ? 1 : 0, scoped: me.scoped ? 1 : 0,
    flash: num(me.flash), x: num(me.x), y: num(me.y), z: num(me.z), yaw: num(me.yaw),
    n_flash: num(util.flash), n_smoke: num(util.smoke), n_he: num(util.he), n_molotov: num(util.molotov),
    mates: mates.map((q) => ({ alive: !!q.alive, x: q.x, y: q.y, hp: num(q.hp) })),
    ens: ens.map((e) => ({ dead: !!e.dead, src: SOURCES.indexOf(e.source), age: Number(t) - e.t, x: e.x, y: e.y,
      seen_now: !!e.seen_now, hp: e.hp, via_team: e.via === 'team' })),
    enemies_alive: num(enemiesAlive),
    b_state: Math.max(0, BOMB_STATES.indexOf(bomb.state || 'none')), b_x: num(bomb.x), b_y: num(bomb.y),
    site: bomb.site === 'A' ? 1 : bomb.site === 'B' ? 2 : 0, planted_t: bomb.planted_t != null ? Number(bomb.planted_t) : 0,
  };
  for (const k of ['md_age', 'md_dist', 'kill_age', 'hurt_age']) r[k] = recent && recent[k] != null ? Number(recent[k]) : Infinity;
  for (const k of ['hurt_dmg3', 'smokes_near', 'fires_near', 'nades_near']) r[k] = recent && recent[k] != null ? Number(recent[k]) : 0;
  const pd = planDefaults();
  for (const k of PLAN_FIELDS) { const v = plan ? plan[k] : undefined; r[k] = v === undefined ? pd[k] : v === null ? Infinity : Number(v); }
  return r;
}

// ------------------------------------------------------------------ features (decisions.py build)
export function featuresFromRaw(r, M) {
  const { names, bounds: b, fourier, wgroup, sites, contact: CG, recent: RC, planCaps: PC } = M;
  const x = new Float32Array(names.length);
  let i = 0;
  const put = (v) => { x[i++] = v; };
  const clip = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const yaw = r.yaw * Math.PI / 180, px = r.x, py = r.y;
  // enemies (his view)
  const E = r.ens.map((e, j) => {
    const pres = !e.dead, known = pres && e.src > 0, age = Math.max(e.age, 0);
    const d = Math.hypot(e.x - px, e.y - py);
    return { j, e, pres, known, age, d, cand: known && age <= RC.e1_max_age_s };
  });
  const cands = E.filter((q) => q.cand).sort((a, b2) => a.d - b2.d || a.j - b2.j);
  const e1 = cands[0] || null, e2 = cands[1] || null;
  const d1 = e1 ? e1.d : 0;
  const ux = e1 ? (e1.e.x - px) / Math.max(d1, 1e-6) : 0, uy = e1 ? (e1.e.y - py) / Math.max(d1, 1e-6) : 0;
  const brg = e1 ? Math.atan2(e1.e.y - py, e1.e.x - px) - yaw : 0;
  let nearHp = Infinity, seenN = 0, k1000 = 0, k2000 = 0, hpSum = 0;
  for (const q of E) {
    const recent = q.known && q.age < RC.info_recent_s;
    if (recent && q.d < RC.near_hp_dist && q.e.hp < nearHp) nearHp = q.e.hp;
    if (recent && q.d < 1000) k1000++;
    if (recent && q.d < 2000) k2000++;
    if (q.pres && q.e.seen_now) seenN++;
    if (q.pres) hpSum += q.e.hp;
  }
  // mates
  let nm = 0, mbest = null, mbd = Infinity, m500 = 0, m1000 = 0, mhp = 0;
  for (const q of r.mates) {
    if (!q.alive) continue;
    nm++; mhp += q.hp;
    const d = Math.hypot(q.x - px, q.y - py);
    if (d < mbd) { mbd = d; mbest = q; }
    if (d <= 500) m500++;
    if (d <= 1000) m1000++;
  }
  // bomb as the side knows it
  const st = r.b_state;
  const knownAll = st === 3 || st === 4 || st === 5, tOnly = st === 1 || st === 2;
  const bknown = knownAll || (tOnly && r.side_T > 0.5);
  const bvis = bknown ? st : 0;
  const planted = bvis === 3, plantedLike = bvis === 3 || bvis === 4 || bvis === 5;
  const ptime = plantedLike ? r.planted_t : 0;
  const t = r.t;
  const cap10 = (v) => (Number.isFinite(v) ? Math.min(v, RC.window_s) / RC.window_s : 1);
  const xn = 2 * (px - b.xmin) / (b.xmax - b.xmin) - 1, yn = 2 * (py - b.ymin) / (b.ymax - b.ymin) - 1, zn = 2 * (r.z - b.zmin) / (b.zmax - b.zmin) - 1;
  const cat = wgroup[String(r.wid)] ?? WGROUPS.indexOf('other');
  put(r.side_T); put(r.hp / 100); put(r.armor / 100); put(r.helmet);
  for (let k = 0; k < WGROUPS.length; k++) put(cat === k ? 1 : 0);
  put(r.has_bomb); put(r.has_defuser); put(Math.min(r.n_flash, 2) / 2); put(Math.min(r.n_smoke, 1)); put(Math.min(r.n_he, 1)); put(Math.min(r.n_molotov, 1));
  put(Math.min(Math.hypot(r.vx, r.vy), 500) / 250);
  put(clip((r.vx * ux + r.vy * uy) / 250, -2, 2));
  put(r.ducking); put(r.walking); put(r.scoped); put(clip(r.flash, 0, 5) / 5); put(xn); put(yn); put(zn);
  for (const fr of fourier) { put(Math.sin(Math.PI * fr * xn)); put(Math.cos(Math.PI * fr * xn)); put(Math.sin(Math.PI * fr * yn)); put(Math.cos(Math.PI * fr * yn)); }
  put(nm / 4); put(mbest ? Math.min(mbd, 3000) / 3000 : 1); put(mbest ? mbest.hp / 100 : 0); put(m500 / 4); put(m1000 / 4); put(nm > 0 ? mhp / Math.max(nm, 1) / 100 : 0);
  put(r.enemies_alive / 5); put((1 + nm - r.enemies_alive) / 5);
  put(e1 ? Math.min(d1, 3000) / 3000 : 1);
  put(e1 ? Math.log1p(Math.min(e1.age, 60)) / Math.log1p(60) : 1);
  put(e1 && e1.e.src === 1 ? 1 : 0); put(e1 && e1.e.src === 2 ? 1 : 0); put(e1 && e1.e.seen_now ? 1 : 0);
  put(e1 ? e1.e.hp / 100 : 1); put(e1 ? Math.sin(brg) : 0); put(e1 ? Math.cos(brg) : 0); put(e1 && e1.e.via_team ? 1 : 0);
  put(e2 ? Math.min(e2.d, 3000) / 3000 : 1); put(e2 ? Math.log1p(Math.min(e2.age, 60)) / Math.log1p(60) : 1);
  put(k1000 / 5); put(k2000 / 5); put(seenN / 5); put(hpSum / 500); put(Number.isFinite(nearHp) ? nearHp / 100 : 1);
  put(clip(t / ROUND_S, 0, 2));
  put(planted ? clip((C4_S - (t - ptime)) / C4_S, 0, 1) : clip((ROUND_S - t) / ROUND_S, 0, 1));
  put(planted ? 1 : 0); put(bvis === 1 || bvis === 2 ? 1 : 0); put(plantedLike && r.site === 1 ? 1 : 0); put(plantedLike && r.site === 2 ? 1 : 0);
  put(plantedLike ? clip((t - ptime) / C4_S, 0, 1.5) : 0);
  put(bknown ? Math.min(Math.hypot(r.b_x - px, r.b_y - py), 3000) / 3000 : 1); put(bknown ? 1 : 0);
  put((r.side_T < 0.5 && !plantedLike) || (r.side_T > 0.5 && plantedLike) ? 1 : 0);
  let nb = 0;
  if (bknown) for (const q of E) if (q.known && q.age < RC.bomb_near_age_s && Math.hypot(q.e.x - r.b_x, q.e.y - r.b_y) <= RC.bomb_near_dist) nb++;
  put(nb / 5);
  put(Math.min(Math.hypot(px - sites.A[0], py - sites.A[1]), 3000) / 3000); put(Math.min(Math.hypot(px - sites.B[0], py - sites.B[1]), 3000) / 3000);
  put(cap10(r.md_age)); put(Number.isFinite(r.md_dist) ? Math.min(r.md_dist, 1000) / 1000 : 1);
  put(cap10(r.kill_age)); put(cap10(r.hurt_age)); put(Math.min(r.hurt_dmg3, 100) / 100);
  put(Math.min(r.smokes_near, 3) / 3); put(Math.min(r.fires_near, 2) / 2); put(Math.min(r.nades_near, 3) / 3);
  if (PC) {
    // the plan facts of his own team (decisions.py build: raw seconds / units, capped and scaled)
    put(r.T_known); put(r.T_left); put(r.T_entered);
    put(Number.isFinite(r.T_to_entry) ? Math.min(Math.max(r.T_to_entry, 0), PC.to_entry_s) / PC.to_entry_s : 1);
    put(clip(r.T_since_entry, 0, PC.since_entry_s) / PC.since_entry_s); put(clip(r.T_dist, 0, PC.dist_u) / PC.dist_u);
    put(r.T_on_target); put(r.CT_rot); put(clip(r.CT_rot_since, 0, PC.rot_s) / PC.rot_s); put(clip(r.CT_rot_dist, 0, PC.dist_u) / PC.dist_u);
  }
  if (i !== names.length) throw new Error(`decide: built ${i} features, model expects ${names.length}`);
  // the gate (decisions.json `contact`, chosen by decisions_study.gate_study; null = no gate: the model decides always)
  const contact = !CG ? true : (CG.seen !== false && seenN > 0) || (!!e1 && e1.age <= CG.age_s && d1 <= CG.dist) ||
    (CG.hurt_s > 0 && r.hurt_age <= CG.hurt_s) || (CG.mate_death_s > 0 && r.md_age <= CG.mate_death_s && r.md_dist <= CG.mate_death_dist);
  return { x, contact, e1: e1 ? e1.e : null };
}

// ------------------------------------------------------------------ the model
export function makeDecider(doc, ctx = {}) {
  if (!doc) return null;
  if (doc.format !== 'cs2bot-decisions') throw new Error('decide: not a decisions model');
  const wgroup = {};
  for (const [id, w] of Object.entries(ctx.weapons || doc.weapons || {})) wgroup[id] = WGROUPS.includes(w.category) ? WGROUPS.indexOf(w.category) : WGROUPS.indexOf('other');
  const M = { names: doc.feature_names, bounds: doc.bounds, fourier: doc.fourier_freqs, wgroup, sites: doc.sites, contact: doc.contact, recent: doc.recent,
    planCaps: doc.plan_caps || null, commit: doc.commit || null };
  const mean = Float64Array.from(doc.norm.mean), std = Float64Array.from(doc.norm.std);
  const layers = doc.layers.map((L) => ({ W: f32(L.W), b: f32(L.b), nin: L.shape[1], nout: L.shape[0], act: L.act }));
  const nOut = layers[layers.length - 1].nout;
  const inputs = Array.isArray(doc.inputs) ? Int32Array.from(doc.inputs) : null;   // the feature indices the model reads
  function probs(x) {
    let h = new Float64Array(inputs ? inputs.length : x.length);
    if (inputs) for (let k = 0; k < inputs.length; k++) { const j = inputs[k]; h[k] = (x[j] - mean[j]) / std[j]; }
    else for (let k = 0; k < x.length; k++) h[k] = (x[k] - mean[k]) / std[k];
    for (const L of layers) {
      const o = new Float64Array(L.nout);
      for (let r = 0; r < L.nout; r++) {
        let s = L.b[r];
        const off = r * L.nin;
        for (let c = 0; c < L.nin; c++) s += L.W[off + c] * h[c];
        o[r] = L.act === 'relu' ? (s > 0 ? s : 0) : s;
      }
      h = o;
    }
    let mx = -Infinity;
    for (let k = 0; k < nOut; k++) if (h[k] > mx) mx = h[k];
    let z = 0;
    const p = new Float64Array(nOut);
    for (let k = 0; k < nOut; k++) { p[k] = Math.exp(h[k] - mx); z += p[k]; }
    for (let k = 0; k < nOut; k++) p[k] /= z;
    return p;
  }
  return {
    doc, M, intents: doc.intents, probs, logits: null,
    features: (w, mem, team, p, recent, plan = null) => featuresFromRaw(rawFromWorld(w, mem, team, p, recent, plan), M),
  };
}

// ------------------------------------------------------------------ recent events a player saw
// Teammates' deaths (kill feed + radar: where and when), his own kills, the damage he took (opposite team), the
// smokes near him, the fires his team knows (grenades.js knownFires) and enemy flash / HE detonations his team
// perceived (grenades.js heardNades), with the radii of cs2bot/brain/decisions.py RECENT.
// A brain built mid-round (Pros vs bots hand-over, the Sandbox's brain switch) first replays what happened before it:
// the world's event log (kills, and hurts once damage is simulated) and the recorded hurts of the real round before a
// hand-over (world.recHurts, recorded.js _handOver), each at its own time.
export class RecentEvents {
  constructor(world, RC) {
    this.RC = RC;
    // { t, pid, ev }: the death's place is read from its kill event only for a teammate's death (of() below); an
    // enemy's death place is not known to the team unless one of its players saw it (tests/lib/nowallhack.mjs)
    this.deaths = { T: [], CT: [] };
    this.kills = new Map();             // attacker pid -> [t]
    this.hurts = new Map();             // victim pid -> [{ t, dmg }]
    const team = new Map(world.players.map((p) => [p.pid, p.team]));
    const handle = (ev, t) => {
      if (ev.type === 'kill') {
        const vt = team.get(ev.pid);
        if (vt) this.deaths[vt].push({ t, pid: ev.pid, ev });
        if (ev.attacker != null && team.get(ev.attacker) && team.get(ev.attacker) !== vt) {
          if (!this.kills.has(ev.attacker)) this.kills.set(ev.attacker, []);
          this.kills.get(ev.attacker).push(t);
        }
      } else if (ev.type === 'hurt' && ev.attacker != null && team.get(ev.attacker) && team.get(ev.attacker) !== team.get(ev.pid) && ev.dmg > 0) {
        if (!this.hurts.has(ev.pid)) this.hurts.set(ev.pid, []);
        this.hurts.get(ev.pid).push({ t, dmg: ev.dmg });
      }
    };
    for (const ev of world.recHurts || []) handle(ev, ev.t);
    for (const ev of world.events) handle(ev, ev.t);
    world.on((ev) => handle(ev, world.t));
  }

  of(p, team, w) {
    const RC = this.RC, t = w.t;
    let md_age = null, md_dist = null;
    for (const d of this.deaths[team]) {
      if (d.pid === p.pid) continue;
      const age = t - d.t, dd = Math.hypot(p.x - d.ev.x, p.y - d.ev.y);
      if (age >= 0 && age <= RC.window_s && dd <= RC.mate_death_dist && (md_age == null || age < md_age)) { md_age = age; md_dist = dd; }
    }
    let kill_age = null;
    for (const kt of this.kills.get(p.pid) || []) { const a = t - kt; if (a >= 0 && (kill_age == null || a < kill_age)) kill_age = a; }
    let hurt_age = null, hurt_dmg3 = 0;
    for (const h of this.hurts.get(p.pid) || []) {
      const a = t - h.t;
      if (a >= 0 && (hurt_age == null || a < hurt_age)) hurt_age = a;
      if (a >= 0 && a <= RC.hurt_sum_s) hurt_dmg3 += h.dmg;
    }
    let smokes_near = 0;
    for (const s of w.smokes) if (Math.hypot(p.x - s.x, p.y - s.y) <= RC.smoke_dist) smokes_near++;
    let fires_near = 0;
    for (const f of w.nades.knownFires(team)) if (Math.hypot(p.x - f.x, p.y - f.y) <= RC.fire_dist) fires_near++;
    let nades_near = 0;
    for (const r of w.nades.heardNades(team, t - RC.nade_s)) {
      if ((r.kind === 'flash' || r.kind === 'he') && r.team !== team && Math.hypot(p.x - r.x, p.y - r.y) <= RC.nade_dist) nades_near++;
    }
    return { md_age, md_dist, kill_age, hurt_age, hurt_dmg3, smokes_near, fires_near, nades_near };
  }
}

// The killer of a teammate who just died near this player, if this player knows where he is (his own perception, e.g.
// the shot he heard, or the call): the target of a trade.
export function tradeTarget(w, m, view) {
  if (!m.trade || !(w.t < m.trade.until) || m.trade.killer == null || !view) return null;
  const e = view.get(m.trade.killer);
  return e && !e.dead && e.source !== 'none' ? e : null;
}

// ------------------------------------------------------------------ the CT team's retake or save
// What pro CT teams chose after the plant in the same situation (cs2bot/stats/build_retake.py ->
// data/stats/retake.json): P(save) from a logistic fit on the train split of [1, CTs alive, Ts alive, slack / 10,
// min(slack, 0) / 10, CTs' mean HP / 100], slack = bomb time left - the team's defuse need (rulebrain _defuseNeed).
// null when the file is missing (the rule brain then always retakes).
export function retakeSaveProb(doc, nCt, nT, slack, hpMean) {
  if (!doc || !doc.model || !Array.isArray(doc.model.coef)) return null;
  const s = Math.max(-20, Math.min(40, slack));
  const x = [1, nCt, nT, s / 10, Math.min(s, 0) / 10, hpMean / 100];
  let z = 0;
  for (let i = 0; i < x.length; i++) z += doc.model.coef[i] * x[i];
  return 1 / (1 + Math.exp(-z));
}

// The T team before the plant (retake.json t_model): P(save) from a logistic fit on the train split of [1, Ts alive,
// CTs alive, time left / 10 (<= window), the closest T's distance to a bombsite centre / 1000 (<= 4000 u), bomb carried,
// the Ts' mean HP / 100], at the pro decision points (from window_s left on, every change of the alive counts).
export function tSaveProb(doc, nT, nCt, left, siteDist, bomb, hpMean) {
  if (!doc || !Array.isArray(doc.coef)) return null;
  const x = [1, nT, nCt, Math.max(0, Math.min(doc.window_s, left)) / 10, Math.min(siteDist, 4000) / 1000, bomb, hpMean / 100];
  let z = 0;
  for (let i = 0; i < x.length; i++) z += doc.coef[i] * x[i];
  return 1 / (1 + Math.exp(-z));
}

// [plan-decisions] The measured commitment (decisions.json `commit`, cs2bot/brain/decisions.py `commit`): pros keep
// their in-contact intent from one 0.25 s step to the next with rho = sigmoid(w . [1, a new enemy in his sight, hit,
// a teammate died near him, log(1 + tau), min(tau, 4)]), tau = s since his intent last changed, else they choose
// afresh from the model (P(y_k | y_k-1) = rho 1[same] + (1 - rho) P(y_k | x_k), maximum likelihood on train). Over a
// decision step of dt s: the no-event part scales with dt, the events of this step act once. Returns P(keep).
export function keepProb(C, dt, tau, ev) {
  const W = C.w, t = Number.isFinite(tau) ? Math.max(0, tau) : 60;
  const z0 = W[0] + W[4] * Math.log1p(t) + W[5] * Math.min(t, 4);
  const zE = z0 + (ev && ev.seen ? W[1] : 0) + (ev && ev.hurt ? W[2] : 0) + (ev && ev.md ? W[3] : 0);
  const logSig = (z) => (z >= 0 ? -Math.log1p(Math.exp(-z)) : z - Math.log1p(Math.exp(z)));
  return Math.exp(logSig(z0) * dt / C.step_s + (logSig(zE) - logSig(z0)));
}

// Sample one key of a probability object with the brain's seeded RNG.
export function sampleIntent(probs, rng) {
  let u = rng(), last = null;
  for (const k of INTENTS) { if (!(probs[k] > 0)) continue; last = k; if (u < probs[k]) return k; u -= probs[k]; }
  return last;
}

// ------------------------------------------------------------------ the rule brain's hook
// Intent probabilities for one decision of the rule brain (rulebrain._decide). What is POSSIBLE comes from the
// situation and the plan (peek needs an angle to peek, rotate / plant / defuse need the plan's goal, a defuse must
// fit in the time left); what is CHOSEN among the possible intents comes from the measured model in contact, else
// the plan's intent stands (the strategic layer's measured timings). Returns
// { probs, model, mode: 'measured' | 'plan', contact, event } where model = the unmasked model distribution.
export function intentProbs(brain, p, m, plan, info) {
  const w = brain.w, D = brain.decider;
  const th = info.threat;
  const view = info.view;
  const tradeT = tradeTarget(w, m, view);
  const hasThreat = !!(th && (th.visible || (th.age < 6 && th.d < 1600)));
  const saveCond = brain.team === 'CT' && info.bomb.state === 'planted';
  const need = p.has_defuser ? w.rules.defuseKit : w.rules.defuseNoKit;
  const avail = {
    hold: true,
    peek: !!((hasThreat && !th.visible) || (tradeT && !tradeT.dead)),
    push: hasThreat || plan.intent === 'push',
    fall_back: w.nades.isBlind(p) || hasThreat || saveCond || plan.intent === 'fall_back',
    rotate: plan.intent === 'rotate' || (plan.intent === 'push' && !!plan.goal),
    plant: plan.intent === 'plant',
    defuse: plan.intent === 'defuse' && (!!plan.force || info.left >= need),
  };
  const onehot = (k) => Object.fromEntries(INTENTS.map((q) => [q, q === k ? 1 : 0]));
  if (!D) return { probs: onehot(plan.intent), model: null, mode: 'plan', contact: false, event: false };
  const recent = brain.recent.of(p, brain.team, w);
  // [plan-decisions] the plan facts of his own team (tplan.js facts / ctplan.js rotationFacts): the model knows whether
  // his team is executing (left for the site, on it) or he is rotating, as pros know their plan
  const facts = typeof brain.planFacts === 'function' ? brain.planFacts(p, m) : null;
  const f = D.features(w, w.memory[brain.team], brain.team, p, recent, facts);
  const raw = D.probs(f.x);
  const model = Object.fromEntries(INTENTS.map((k, i) => [k, raw[i]]));
  // a meaningful change re-opens the choice at once: a new enemy in sight, a hit, a finished peek, a teammate's death
  const body = w.bodies.get(p.pid);
  const nSeen = info.vis.size, hurtT = body && body.hurtBy ? body.hurtBy.t : null;
  const mdT = recent.md_age != null ? Math.round((w.t - recent.md_age) * 64) : null;
  const ev = { seen: nSeen > (m.dNSeen ?? 0), hurt: hurtT != null && hurtT !== m.dHurt, peek: !!(body && body.cmd.peek && body.cmd.peek.done),
    md: mdT != null && mdT !== m.dMd };
  const event = ev.seen || ev.hurt || ev.peek || ev.md;
  m.dNSeen = nSeen; m.dHurt = hurtT; m.dMd = mdT;
  if (!f.contact) return { probs: onehot(plan.intent), model, mode: 'plan', contact: false, event, ev, facts };
  const probs = {};
  let s = 0;
  for (const k of INTENTS) { probs[k] = avail[k] ? model[k] : 0; s += probs[k]; }
  if (!(s > 0)) return { probs: onehot(plan.intent), model, mode: 'plan', contact: true, event, ev, facts };
  for (const k of INTENTS) probs[k] /= s;
  return { probs, model, mode: 'measured', contact: true, event, ev, facts };
}
