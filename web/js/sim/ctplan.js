// The CT plan layer measured from pro rounds (docs/SIM.md "CT plan layer (measured)"). Parameters: web/data/stats/
// ctplans.json (cs2bot/stats/build_ctplans.py; fitted on the 30 train matches, checked on val / test).
//
// - Set-up: each round the CT team copies one pro CT round of the library of its buy class (the empirical distribution
//   of pro set-ups and their planned utility, conditioned on what the CTs know of their own buy): every bot takes one pro CT's stations (held areas, with his view) from the round start until that
//   pro's first own contact (plus the station he went to after it), his first rotation, the plant or his death.
//   An AWPer copies the pro AWPer when the round has one; the rest are assigned at random (spawns are random in CS2).
// - Leaving a station: the measured hazard per 0.25 s (station place, time held, round time, own sighting / damage,
//   located enemies near, enemy grenades near, teammates killed near). His own first contact closes the copied track
//   as it closed the pro's: at most one more station after it.
// - Rotation: per CT holding an area before the plant (his copied station or where he chose to hold), the measured hazard of starting toward the farther site from what
//   he has been told (enemies located per side and age, teammates killed, enemy grenades perceived, the bomb carrier
//   seen, alive counts, teammates at each site, time, his path distances). Destination: a pro rotation destination.
// - After the plant: staging and save spots copy the pro whose position at the plant was nearest (nearest-neighbour
//   copy of a pro); Ts leaving the blast copy the nearest pro escape.
// - Display: round-win logistic (alive cells, HP, clocks, kits) and the 5 s death hazard (survive).
//
// Knowledge: only the team's memory (the player's view when knowledge.js has one), the scoreboard, own players,
// enemies currently seen (bomb carrier) and the grenades the team perceived. Pure module, deterministic (brain RNG).

import { teamClass } from './throws.js';

const STEP_S = 0.25;            // the hazards are per 0.25 s (4 Hz samples)
const AT_STATION = 150;         // the movement.json hold radius: a player within this of his station holds it
const VIA_R = 150;              // a point of the copied pro's path counts as passed within the hold radius
const HOLD_S = 2;               // holding an area: his positions of the last 2 s within AT_STATION of where he is (the
                                // past half of the pros' +-2 s hold flag, build_ctplans.py hold_local; the future half is unknown online)

// holding an area now: positions (flat t, x, y triples) cover the last HOLD_S and all lie within AT_STATION of him
function holdingHere(H, t, p) {
  if (!H.length || H[0] > t - HOLD_S + 1e-6) return false;
  for (let i = 0; i < H.length; i += 3) if (Math.hypot(H[i + 1] - p.x, H[i + 2] - p.y) >= AT_STATION) return false;
  return true;
}

// ------------------------------------------------------------------ model (once per context)
export function makeCtPlans(doc, nav) {
  if (!doc || !doc.setups) return null;
  // the Ts' kit estimate in winProb is the measured share of CTs with a kit at the plant (build_ctplans.py); no default
  if (typeof (doc.display && doc.display.win && doc.display.win.kit_share_at_plant) !== 'number') throw new Error('sim: ctplans.json display.win.kit_share_at_plant is missing');
  const fields = { A: distField(nav, doc.sites.A), B: distField(nav, doc.sites.B) };
  const leavePlace = new Map(doc.leave.places.map((p, i) => [p, i]));
  const lib = doc.setups.library;
  return {
    doc, fields, leavePlace, lib,
    rotW: doc.rotation.weights, leaveW: doc.leave.weights,
    winW: doc.display.win.weights, survW: doc.display.survive.weights,
    nearU: 2000, rAt: doc.rotation.definition.r_at,
  };
}

// path distance over the nav area graph (2-D centre to centre, both directions), the same field as the measurement
export function distField(nav, c) {
  const n = nav.n;
  const dist = new Float64Array(n).fill(Infinity);
  let s = nav.findArea(c[0], c[1], c[2]);
  if (s < 0) { const q = nav.nearest(c[0], c[1], c[2], 400); s = q ? q.ai : 0; }
  const A = nav.areas;
  if (!nav._undirected) {
    nav._undirected = A.map(() => []);
    for (const a of A) for (const b of a.conn) {
      const d = Math.hypot(a.cx - A[b].cx, a.cy - A[b].cy);
      nav._undirected[a.i].push([b, d]); nav._undirected[b].push([a.i, d]);
    }
  }
  const adj = nav._undirected;
  dist[s] = Math.hypot(A[s].cx - c[0], A[s].cy - c[1]);
  // binary heap of [d, i]
  const h = [[dist[s], s]];
  const push = (e) => { h.push(e); let i = h.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (h[p][0] <= h[i][0]) break; [h[p], h[i]] = [h[i], h[p]]; i = p; } };
  const pop = () => {
    const top = h[0], last = h.pop();
    if (h.length) {
      h[0] = last; let i = 0;
      for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < h.length && h[l][0] < h[m][0]) m = l; if (r < h.length && h[r][0] < h[m][0]) m = r; if (m === i) break; [h[m], h[i]] = [h[i], h[m]]; i = m; }
    }
    return top;
  };
  while (h.length) {
    const [d, u] = pop();
    if (d > dist[u]) continue;
    for (const [v, wgt] of adj[u]) { const nd = d + wgt; if (nd < dist[v]) { dist[v] = nd; push([nd, v]); } }
  }
  return dist;
}

const sig = (x) => 1 / (1 + Math.exp(-x));
const dot = (w, x) => { let s = 0; for (let i = 0; i < w.length; i++) s += w[i] * x[i]; return s; };
// a hazard per STEP_S applied over dt seconds
const stepP = (h, dt) => 1 - Math.pow(1 - h, dt / STEP_S);

// distance of a point to a site (path field of the area under it). The area is looked up at the exact point every time
// (uniform-grid lookup, else the nearest area within 300 u), as in the measurement (ctplans_extract.py): no cache, so
// the features of a round never depend on the rounds played before it in the same context
export function siteDist(M, nav, site, x, y, z, ai = null) {
  let a = ai;
  if (a == null || a < 0) {
    a = nav.findArea(x, y, z);
    if (a < 0) { const q = nav.nearest(x, y, z, 300); a = q ? q.ai : -1; }
  }
  return a >= 0 ? M.fields[site][a] : Infinity;
}

// what player `pid` knows about each enemy: knowledge.js view(pid) when it exists, else the team memory
export function viewOf(mem, pid) { return typeof mem.view === 'function' ? mem.view(pid) : mem.enemies; }

// ------------------------------------------------------------------ per team (CT rule brain)
export class CTPlan {
  constructor(brain) {
    this.b = brain; this.w = brain.w;
    this.M = brain.w.ctx.ctplans;
    this.rng = brain.rng.fork('ctplan');
    this.bombSeen = null;      // { t, x, y, z }: the bomb carrier seen by the team (the C4 is visible on his back)
    this.stats = { rotations: [], leaves: 0, library: null };
  }

  // the round's set-up: one pro round of the library of the CTs' buy class (pistol / eco / force / full: the copied round
  // is a set-up and a utility plan; the class predicts both better on val / test, ctplans.json setups.check_val_test),
  // one pro CT per bot. A scenario that fixes the CT zones (plan.CT.zones) copies, per bot, a pro CT of any library round
  // of the class whose station at the scenario time is in that zone; a scenario starting mid-round starts each copy at
  // the station the pro held at that time.
  init(mine, fixedZones = null) {
    const w = this.w, M = this.M, rng = this.rng;
    const cls = teamClass({ classes: M.doc.classes }, w, 'CT');
    const own = M.lib.filter((R) => R.cls === cls);
    const lib = own.length ? own : M.lib;
    const E = lib[Math.floor(rng() * lib.length)];
    this.stats.cls = cls;
    this.stats.library = E.m + ':' + E.r;
    const pros = E.p.map((q, i) => ({ q, i }));
    const order = [];
    const left = pros.slice();
    const isAwp = (p) => w.cb.category(p.primary_id) === 'sniper';
    const from = (q) => { const k = q.st.findIndex((s) => s[6] > w.t); return k < 0 ? q.st.length - 1 : k; };
    mine.forEach((p, i) => {
      const z = fixedZones && fixedZones[i];
      if (!z) return;
      const cand = [];
      for (const R of lib) for (const q of R.p) { const k = from(q); if (zoneOf(M, q.st[k][4]) === z) cand.push({ q }); }
      if (cand.length) order.push([p, cand[Math.floor(rng() * cand.length)]]);
    });
    // the AWPer copies the pro AWPer of the round when there is one; the others at random
    for (const p of mine.filter(isAwp)) {
      if (order.some(([q]) => q === p)) continue;
      const k = left.findIndex((o) => o.q.awp);
      if (k >= 0) order.push([p, left.splice(k, 1)[0]]);
    }
    for (const p of mine) {
      if (order.some(([q]) => q === p)) continue;
      if (!left.length) left.push(...pros);       // more bots than pro CTs (scenarios): reuse
      order.push([p, left.splice(Math.floor(rng() * left.length), 1)[0]]);
    }
    // who copies which pro of the sampled round (his planned throws go with him, utility.js initRound)
    this.copy = { round: E, byPro: new Map(order.filter(([, pro]) => pro.i != null && E.p[pro.i] === pro.q).map(([p, pro]) => [pro.i, p.pid])) };
    for (const [p, pro] of order) {
      const m = this.b.mind(p.pid);
      const k0 = from(pro.q);
      const st = [];
      pro.q.st.slice(k0).forEach((s, i) => {
        const q = this._snap(s);
        if (!q) return;
        // the pro's path to this station (ctplans.json setups.library v): the bot walks the same way
        const v = (pro.q.v && pro.q.v[k0 + i]) || [];
        q.via = [];
        for (let k = 0; k + 2 < v.length; k += 3) { const a = this._snap([v[k], v[k + 1], v[k + 2], null, null]); if (a) q.via.push(a); }
        st.push(q);
      });
      if (!st.length) st.push({ x: p.x, y: p.y, z: p.z, ai: p.ai, yaw: null, place: w.nav.areas[p.ai].place, via: [] });
      m.ct = { st, k: 0, arrived: null, next: st.length > 1 ? 1 : null, contact: false, lastSight: -1e9, lastHurt: -1e9, prevK: null, vi: null };
      m.role = zoneOf(M, st[st.length - 1].place) + ' (' + st[st.length - 1].place + ')';
      m.setup = { zone: zoneOf(M, st[0].place), spot: st[0] };
    }
  }

  _snap(s) {
    const w = this.w;
    const q = w.nav.nearest(s[0], s[1], s[2], 300, { twoWay: true });
    if (!q) return null;
    return { x: q.x, y: q.y, z: q.z, ai: q.ai, yaw: s[3], place: s[4] || w.nav.areas[q.ai].place };
  }

  // per player, from the brain's decision: arrival at the current station, and on the way to it the next point of the
  // copied pro's path (the go / hold itself is rulebrain.js)
  plan(p, m) {
    const C = m.ct;
    if (!C || m.rotate) return;
    const st = C.st[C.k];
    if (!C.arrived && Math.hypot(p.x - st.x, p.y - st.y) < AT_STATION) C.arrived = this.w.t;
    const V = st.via;
    if (!V || !V.length || !m.setup) return;
    if (C.arrived) {
      // at the station (also when the path passed near it before its last point): hold the station itself
      if (V.includes(m.setup.spot)) { m.setup = { zone: m.setup.zone, spot: st }; m.dirty = true; }
      return;
    }
    const d = (q) => Math.hypot(p.x - q.x, p.y - q.y);
    // join the path at its point nearest to him (spawns differ from the pro's), then follow it in order
    if (C.vi == null) { let b = 0; for (let i = 1; i < V.length; i++) if (d(V[i]) < d(V[b])) b = i; C.vi = b; }
    while (C.vi < V.length && d(V[C.vi]) < VIA_R) C.vi++;
    const goal = C.vi < V.length ? V[C.vi] : st;
    if (m.setup.spot !== goal) { m.setup = { zone: m.setup.zone, spot: goal }; m.dirty = true; }
  }

  // team layer, 8 Hz before the plant: contact, leaving stations, rotations
  tick(dt) {
    const w = this.w, b = this.b, mem = w.memory[b.team];
    // the bomb carrier seen by a CT now (his C4 is visible): remembered with the time
    for (const pid of b.pids) {
      const me = w.byPid.get(pid), s = w.sees.get(pid);
      if (!s || !me || !me.alive) continue;
      for (const e of s) {
        const k = mem.enemies.get(e);
        if (!k || !k.seen_by.includes(pid)) continue;          // seen by him now (team memory)
        const q = w.byPid.get(e);
        if (q && q.has_bomb) this.bombSeen = { t: w.t, x: k.x, y: k.y, z: k.z };
      }
    }
    const mates = b.pids.map((pid) => w.byPid.get(pid)).filter((p) => p && p.alive);
    for (const p of mates) {
      const m = b.mind(p.pid), C = m.ct;
      if (!C) continue;
      const vis = w.sees.get(p.pid);
      if (vis && vis.size) C.lastSight = w.t;
      const body = w.bodies.get(p.pid);
      if (body && body.hurtBy) C.lastHurt = Math.max(C.lastHurt, body.hurtBy.t);
      // his own first contact closes the copied track as it closed the pro's: the station after the one he holds
      // (contact while holding) or the one he is going to (contact on the way) is the last
      if (!C.contact && (C.lastSight === w.t || w.t - C.lastHurt < 0.2)) {
        C.contact = true;
        C.next = C.arrived && C.k + 1 < C.st.length ? C.k + 1 : null;
      }
      // where he was over the last HOLD_S (team layer, 8 Hz)
      const H = m.ctHold || (m.ctHold = []);
      H.push(w.t, p.x, p.y);
      while (H.length > 3 && H[0] < w.t - HOLD_S - 1e-6) H.splice(0, 3);
      if (m.rotate) continue;
      const st = C.st[C.k];
      const atStation = C.arrived != null && Math.hypot(p.x - st.x, p.y - st.y) < AT_STATION;
      // the rotation hazard's population is the pros': a CT holding an area before the plant (any held area of his
      // round, build_ctplans.py rotation_block), not only his copied station; in fights the measured decisions move
      // him off it and he holds where he chose to
      if (!atStation && !holdingHere(H, w.t, p)) continue;
      // rotation toward the farther site
      const view = viewOf(mem, p.pid);
      const dA = this.M.fields.A[p.ai], dB = this.M.fields.B[p.ai];
      const tgt = dA > dB ? 'A' : 'B';
      const xr = this.rotFeatures(p, tgt, view, mates);
      const hr = sig(dot(this.M.rotW, xr));
      if (this.rng() < stepP(hr, dt)) { this._rotate(p, m, tgt, xr, hr); continue; }
      // leaving the station
      if (C.next != null && atStation) {
        const xl = this.leaveFeatures(p, m, st, view);
        const hl = sig(dot(this.M.leaveW, xl));
        if (this.rng() < stepP(hl, dt)) {
          const k = C.next;
          C.prevK = C.k; C.k = k; C.arrived = null; C.vi = null;
          C.next = C.contact ? null : (k + 1 < C.st.length ? k + 1 : null);
          m.setup = { zone: zoneOf(this.M, C.st[k].place), spot: C.st[k] };
          m.holdAim = null; m.dirty = true;
          this.stats.leaves++;
        }
      }
    }
  }

  _rotate(p, m, site, x, h) {
    const w = this.w, D = this.M.doc.rotation.destinations[site];
    let spot = null;
    for (let k = 0; k < 4 && !spot && D && D.length; k++) spot = this._snap(D[Math.floor(this.rng() * D.length)]);
    if (!spot) return;
    m.rotate = { site, at: w.t, spot };
    m.rot = { site, at: w.t };   // [plan-decisions] the rotation event the decision model reads (rotationFacts)
    m.ct = { st: [spot], k: 0, arrived: null, next: null, contact: m.ct.contact, lastSight: m.ct.lastSight, lastHurt: m.ct.lastHurt, prevK: null };
    m.dirty = true;
    this.stats.rotations.push({ t: Math.round(w.t * 100) / 100, pid: p.pid, site, h: Math.round(h * 1e4) / 1e4 });
    const P = this.b.plan;
    if (P && P.rotated && !P.rotated[site]) { P.rotated[site] = true; this.b._delaySmoke(site); }
  }

  // [plan-decisions] the rotation facts of player p that the measured decision model reads (cs2bot/brain/planfacts.py:
  // the ctplans.json rotation event): from the start of his rotation until he reaches the target site (path distance
  // < r_at) or win_s have passed, before the plant; the seconds since the start and his path distance to the site.
  // Only his own plan and position. null = not rotating
  rotationFacts(p, m) {
    const R = m && m.rot, w = this.w;
    if (!R || !p.alive || w.bombView(this.b.team).state === 'planted') return null;
    const D = this.M.doc.rotation.definition;
    const d = this.M.fields[R.site][p.ai];
    if (w.t - R.at > D.win_s || !(d >= D.r_at)) { m.rot = null; return null; }
    return { CT_rot: 1, CT_rot_since: w.t - R.at, CT_rot_dist: d };
  }

  // ctplans.json rotation.features
  rotFeatures(p, tgt, view, mates) {
    const w = this.w, M = this.M, nav = w.nav, oth = tgt === 'A' ? 'B' : 'A';
    const near = M.nearU;
    const onSide = (dS, dO) => dS < dO && dS < near;
    let s03 = 0, s310 = 0, o03 = 0, o310 = 0, mid = 0;
    for (const e of view.values()) {
      if (e.dead || e.source === 'none') continue;
      const age = w.t - e.t;
      if (age > 10) continue;
      const dS = siteDist(M, nav, tgt, e.x, e.y, e.z), dO = siteDist(M, nav, oth, e.x, e.y, e.z);
      if (onSide(dS, dO)) { if (age <= 3) s03++; else s310++; } else if (onSide(dO, dS)) { if (age <= 3) o03++; else o310++; } else if (age <= 3) mid++;
    }
    let kS = 0, kO = 0;
    for (const k of this.b.teamKills) {
      if (w.t - k.t > 5) continue;
      const dS = siteDist(M, nav, tgt, k.x, k.y, k.z), dO = siteDist(M, nav, oth, k.x, k.y, k.z);
      if (onSide(dS, dO)) kS++; else if (onSide(dO, dS)) kO++;
    }
    let gS = 0, gO = 0;
    if (w.nades) for (const g of w.nades.heardNades(this.b.team, w.t - 5)) {
      if (g.team === this.b.team) continue;
      const z = g.kind === 'flash' ? g.z - 150 : g.z;
      const dS = siteDist(M, nav, tgt, g.x, g.y, z), dO = siteDist(M, nav, oth, g.x, g.y, z);
      if (onSide(dS, dO)) gS++; else if (onSide(dO, dS)) gO++;
    }
    const B = this.bombSeen;
    const bombS = B && w.t - B.t <= 10 && onSide(siteDist(M, nav, tgt, B.x, B.y, B.z), siteDist(M, nav, oth, B.x, B.y, B.z)) ? 1 : 0;
    let atS = 0, atO = 0;
    for (const q of mates) {
      if (q === p) continue;
      if (M.fields[tgt][q.ai] < M.rAt) atS++;
      if (M.fields[oth][q.ai] < M.rAt) atO++;
    }
    const t = w.t;
    return [1, s03, s310, o03, o310, mid, kS, kO, Math.min(3, gS), Math.min(3, gO), bombS,
      mates.length, w.memory[this.b.team].enemiesAlive, atS, atO, t / 30, Math.max(0, t - 30) / 30,
      M.fields[tgt][p.ai] / 1000, M.fields[oth][p.ai] / 1000];
  }

  // ctplans.json leave.features (+ the station's place)
  leaveFeatures(p, m, st, view) {
    const w = this.w, C = m.ct, t = w.t;
    let near = 0;
    for (const e of view.values()) {
      if (e.dead || e.source === 'none' || t - e.t > 3) continue;
      if (Math.hypot(e.x - p.x, e.y - p.y) < 1500) near++;
    }
    let g = 0;
    if (w.nades) for (const q of w.nades.heardNades(this.b.team, t - 3)) if (q.team !== this.b.team && Math.hypot(q.x - p.x, q.y - p.y) < 1000) g++;
    let dead = 0;
    for (const k of this.b.teamKills) if (t - k.t <= 5 && Math.hypot(k.x - p.x, k.y - p.y) < 2000) dead++;
    const x = [1, Math.log1p(t - C.arrived), t / 30, Math.max(0, t - 30) / 30, t - C.lastSight <= 2 ? 1 : 0, t - C.lastHurt <= 3 ? 1 : 0,
      near, Math.min(3, g), dead];
    const oh = new Array(this.M.leavePlace.size).fill(0);
    const pi = this.M.leavePlace.get(st.place);
    if (pi != null) oh[pi] = 1;
    return x.concat(oh);
  }

  // ------------------------------------------------------------------ after the plant
  // staging: copy the pro (same site) whose position at the plant was nearest; null = he went straight in
  staging(p, site) {
    const L = this.M.doc.postplant.staging[site] || [];
    let best = null, bd = Infinity;
    for (const r of L) { const d = Math.hypot(r[0] - p.x, r[1] - p.y) + Math.abs(r[2] - p.z) * 2; if (d < bd) { bd = d; best = r; } }
    if (!best || best.length < 7) return null;
    return this._snap([best[3], best[4], best[5], best[6], null]);
  }

}

// where a saver goes: CT - the end spot of the pro saver whose position at the plant was nearest; T leaving the blast -
// the pro escape whose position 7 s before the explosion was nearest (nearest-neighbour copy of a pro). `p` is the
// position the copy is keyed on: for a CT his position when the bomb was planted (rulebrain.js records it at the plant),
// for a T where he stands when he leaves (the last 7 s). site = the bomb's site when the team knows it (else both sites)
export function saveSpot(M, w, team, p, site) {
  const pp = M.doc.postplant;
  const src = team === 'CT' ? pp.saves : pp.escapes;
  const L = site && src[site] ? src[site] : [...(src.A || []), ...(src.B || [])];
  let best = null, bd = Infinity;
  for (const r of L) { const d = Math.hypot(r[0] - p.x, r[1] - p.y) + Math.abs(r[2] - p.z) * 2; if (d < bd) { bd = d; best = r; } }
  if (!best) return null;
  const q = w.nav.nearest(best[3], best[4], best[5], 300, { twoWay: true });
  return q ? { x: q.x, y: q.y, z: q.z, ai: q.ai } : null;
}

function zoneOf(M, place) {
  const Z = M.doc.setups.zones;
  for (const z in Z) if (Z[z].includes(place)) return z;
  return 'other';
}

// ------------------------------------------------------------------ display (both teams)
// P(the team wins the round) from what it knows: ctplans.json display.win (CT perspective; T = 1 - P)
export function winProb(M, w, team) {
  const mem = w.memory[team];
  const mine = w.alive(team);
  const nE = mem.enemiesAlive;
  if (!mine.length) return 0;
  const b = w.bombView(team);
  const planted = b.state === 'planted' ? 1 : 0;
  if (nE === 0 && !planted) return 1;
  let hpUs = 0; for (const q of mine) hpUs += q.hp;
  let hpThem = 0; for (const e of mem.enemies.values()) if (!e.dead) hpThem += w.knownEnemyHp(team, e.pid);
  const W = M.doc.display.win;
  const nct = team === 'CT' ? mine.length : nE, nt = team === 'CT' ? nE : mine.length;
  const hct = team === 'CT' ? hpUs : hpThem, ht = team === 'CT' ? hpThem : hpUs;
  // kits: the CTs know their own; the Ts do not see them (the measured share of CTs with a kit at the plant)
  const kits = team === 'CT' ? mine.filter((q) => q.has_defuser).length : nct * W.kit_share_at_plant;
  const c4left = planted ? Math.max(0, b.planted_t + W.c4_s - w.t) : 0;
  const rleft = Math.max(0, W.round_s - w.t);
  const p = sig(dot(W.weights, winX(Math.min(5, nct), Math.min(5, nt), hct, ht, planted, c4left, rleft, kits, W)));
  const v = team === 'CT' ? p : 1 - p;
  return Math.round(v * 1000) / 1000;
}

export function winX(nct, nt, hct, ht, planted, c4left, rleft, kits, W) {
  const x = new Array(72).fill(0);
  x[nct * 6 + nt + (planted ? 36 : 0)] = 1;
  return x.concat([hct / 100 - nct, ht / 100 - nt, planted * c4left / W.c4_s, (1 - planted) * rleft / W.round_s, planted * kits,
    (1 - planted) * rleft / W.round_s * (nct - nt)]);
}

// P(alive in 5 s) of player p from what he knows: ctplans.json display.survive
export function survive(M, w, p, team, view) {
  const t = w.t;
  let near = 0, dn = Infinity, an = 10;
  for (const e of view.values()) {
    if (e.dead || e.source === 'none' || t - e.t > 5) continue;
    const d = Math.hypot(e.x - p.x, e.y - p.y);
    if (t - e.t <= 3 && d < 1500) near++;
    if (d < dn) { dn = d; an = t - e.t; }
  }
  const sees = (w.sees.get(p.pid) || new Set()).size > 0 ? 1 : 0;
  const x = [1, sees, near, Math.min(dn / 1000, 3), Math.log1p(Math.min(an, 10)), p.hp / 100, p.armor > 0 ? 1 : 0,
    w.alive(team).length, w.memory[team].enemiesAlive, team === 'T' ? 1 : 0, w.bombView(team).state === 'planted' ? 1 : 0];
  return Math.round((1 - sig(dot(M.survW, x))) * 1000) / 1000;
}

