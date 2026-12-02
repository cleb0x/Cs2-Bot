// 'Pro-stats brain': the default rule brain (docs/SIM.md "Rule brain").
//
// Strategic layer (per team): T picks a plan (site A/B with routes along typical place sequences, timing from
// the measured first-arrival times) and executes it; CT takes setups sampled from the CT hold heatmap and
// rotates on information; after the plant Ts take post-plant spots and CTs retake as a group (or save).
// Reactive layer (per player, 8 Hz, staggered by pid): heuristic scores for the seven intents of the learned
// brain's vocabulary, softmax -> intent_probs, a committed pick, and a body command (move target, mode, look).
// Knowledge: only this team's memory (seen / heard / last known), the scoreboard, the team's own players and
// the bomb as the team can know it. Never the true enemy positions.

import { makeDuel, findPeekSpot, findCoverSpot, likelyAngle, appearancePoint, sigmoid, logit } from './tactics.js';
import { R2D, wrap180 } from './geom.js';
import { quantileFn } from './rng.js';
import { UtilityPlanner } from './utility.js';

export const INTENTS = ['hold', 'peek', 'push', 'fall_back', 'rotate', 'plant', 'defuse'];

// Routes as place sequences (nav.json places). 'hold' stops are held until their release time.
export const T_ROUTES = {
  long: { site: 'A', stops: [['OutsideLong'], ['LongDoors', 'hold'], ['LongA', 'hold'], ['BombsiteA', 'site']] },
  short: { site: 'A', stops: [['TopofMid', 'hold'], ['Middle', 'hold'], ['Catwalk', 'hold'], ['ShortStairs'], ['BombsiteA', 'site']] },
  lower_a: { site: 'A', stops: [['OutsideTunnel'], ['TunnelStairs'], ['LowerTunnel', 'hold'], ['Middle'], ['Catwalk', 'hold'], ['ShortStairs'], ['BombsiteA', 'site']] },
  b_tunnels: { site: 'B', stops: [['OutsideTunnel'], ['UpperTunnel', 'hold'], ['BombsiteB', 'site']] },
  lower_b: { site: 'B', stops: [['OutsideTunnel'], ['TunnelStairs'], ['LowerTunnel', 'hold'], ['UpperTunnel'], ['BombsiteB', 'site']] },
  mid_doors_b: { site: 'B', stops: [['TopofMid', 'hold'], ['Middle', 'hold'], ['MidDoors'], ['BDoors'], ['BombsiteB', 'site']] },
  lurk_long: { site: null, lurk: true, stops: [['OutsideLong'], ['LongDoors', 'hold']] },
  lurk_b: { site: null, lurk: true, stops: [['OutsideTunnel'], ['UpperTunnel', 'hold']] },
  lurk_lower: { site: null, lurk: true, stops: [['OutsideTunnel'], ['TunnelStairs'], ['LowerTunnel', 'hold']] },
};
// Plans: 50% A / 50% B. B executes through the tunnels fail more often, so this gives about the measured plant
// split (A 58% / B 42% of plants, heatmaps plant_A / plant_B; tuned with tools/simulate.mjs). The execute time is drawn
// from the measured plant times (data/sim/pro_reference.json, full-buy rounds; else combat.json first arrivals).
export const T_PLANS = [
  { name: 'A split (long + short)', site: 'A', w: 0.26, roles: ['long', 'short', 'long', 'lower_a', 'lurk_b'] },
  { name: 'A long take', site: 'A', w: 0.17, roles: ['long', 'long', 'long', 'short', 'lurk_lower'] },
  { name: 'A short', site: 'A', w: 0.07, roles: ['short', 'short', 'long', 'lower_a', 'lurk_b'] },
  { name: 'B tunnels', site: 'B', w: 0.24, roles: ['b_tunnels', 'b_tunnels', 'lower_b', 'b_tunnels', 'lurk_long'] },
  { name: 'B mid split', site: 'B', w: 0.17, roles: ['b_tunnels', 'mid_doors_b', 'lower_b', 'mid_doors_b', 'lurk_long'] },
  { name: 'B rush', site: 'B', w: 0.09, rush: true, roles: ['b_tunnels', 'b_tunnels', 'b_tunnels', 'lower_b', 'lurk_long'] },
];
export const CT_ZONES = {
  A_long: ['LongA', 'ARamp', 'Pit', 'Side', 'LongDoors'],
  A_site: ['BombsiteA', 'ExtendedA', 'ShortStairs', 'Catwalk', 'UnderA'],
  Mid: ['MidDoors', 'Middle', 'CTSpawn'],
  B: ['BombsiteB', 'BDoors', 'Hole'],
};
export const CT_SETUPS = [
  { w: 0.55, zones: ['A_long', 'B', 'A_site', 'Mid', 'B'] },
  { w: 0.15, zones: ['A_long', 'B', 'A_site', 'Mid', 'Mid'] },
  { w: 0.15, zones: ['A_long', 'B', 'A_long', 'Mid', 'B'] },
  { w: 0.15, zones: ['A_long', 'B', 'A_site', 'A_site', 'B'] },
];
const ZONE_SITE = { A_long: 'A', A_site: 'A', Mid: null, B: 'B' };
// CT info plays: a forward spot taken early and held a few seconds, then back to the setup spot. Per zone, the
// options are tried in order with these chances (calibrated toward the measured CT reach shares of LongDoors,
// Catwalk and Middle, combat.json times.CT; docs/SIM.md).
export const CT_INFO = { A_long: [['LongDoors', 0.45]], Mid: [['Middle', 0.3], ['Catwalk', 0.35]], A_site: [['Catwalk', 0.3]], B: [['UpperTunnel', 0.2]] };
// places from which a site is being hit (CT rotation trigger)
export const SITE_APPROACH = {
  A: ['LongA', 'ARamp', 'Pit', 'Side', 'ShortStairs', 'Catwalk', 'ExtendedA', 'BombsiteA', 'UnderA'],
  B: ['UpperTunnel', 'BombsiteB', 'BDoors', 'Hole', 'TunnelStairs'],
};

const SPEED = 225;           // planning speed (u/s) for travel-time estimates
const PLAN_BONUS = 3.0;      // score of the plan's intent (other intents start at 0)
const NADE_INFO = 0.6;
// trades: a teammate killed within r u in the last s seconds, killer known -> peek bonus
const TRADE = { r: 1000, s: 2.5, peek: 2.2 };
const CT_REGROUP = true;
// site entrances (centres of the nav portals between the places): B tunnel exit, short (catwalk -> stairs), long doors
export const CT_CHOKE = { B: [-1984, 1814, 30], A_site: [245, 1416, 3], A_long: [1266, 957, 3] };
const CT_CROSS = true;
const ROT_ALL = 3.5;             // rotation score of a confirmed hit: every CT but one anchor of the other site rotates       // rotation score per enemy grenade the team perceived on a site's approach (last 5 s)
const PEEK_INFO = 2.0;       // peek score for checking a recent (1-6 s), close (< 1200 u) enemy position
const EXPOSURE_K = 1.5;      // T default hold spots: weight exp(-1.5 x exposure to strong CT holds)
const DECIDE_EVERY = 8;      // ticks (8 Hz)

export class RuleBrain {
  constructor(world, team, opts = {}) {
    this.w = world; this.team = team; this.kind = 'rules';
    this.rng = world.rng[team].fork('rules');
    this.duel = world.ctx.duel;
    this.arrival = world.ctx.arrival;
    this.S = world.ctx.spots;
    this.minds = new Map();
    this.sampleIntent = opts.sample !== false;
    this.plan = null;
    this.lastThreatEval = -1e9;
    this.teamKills = [];      // recent deaths of own players { t, x, y, killer }
    this.angleSpots = this._angleSpots();
    // after the plant: where the other side is during post-plant (measured positions, post-plant phase)
    const postKey = team === 'T' ? 'CT_pos_post' : 'T_pos_post';
    this.angleSpotsPost = this.S.spotsOf(postKey).filter((s) => s.w >= 0.1).sort((a, b) => b.w - a.w).slice(0, 200);
    this.pids = [];
    this.util = new UtilityPlanner(this);
  }

  // pids this brain controls (set by index.js; a scenario can mix brains per player)
  control(pids) { this.pids = pids.slice().sort((a, b) => a - b); }

  _angleSpots() {
    // crosshair placement candidates, strongest first: for T where CTs hold (CT hold heatmap), for CT where
    // Ts are while the round is still open (T positions 20-75 s)
    if (this.team === 'T') return this.S.spotsOf('CT_hold_pre').filter((s) => s.w >= 0.08).sort((a, b) => b.w - a.w).slice(0, 160);
    const m = new Map();
    for (const key of ['T_pos_20_45', 'T_pos_45_75']) for (const s of this.S.spotsOf(key)) { const o = m.get(s.cell); if (!o || o.w < s.w) m.set(s.cell, s); }
    return [...m.values()].filter((s) => s.w >= 0.1).sort((a, b) => b.w - a.w).slice(0, 220);
  }

  mind(pid) {
    let m = this.minds.get(pid);
    if (!m) {
      m = { pid, intent: 'hold', probs: null, scores: null, since: -1, commitUntil: -1, dirty: true, nSeen: 0,
        route: null, stop: 0, setup: null, angle: null, lastAngleT: -9, peekN: 0, cover: null, trade: null };
      this.minds.set(pid, m);
    }
    return m;
  }

  // ------------------------------------------------------------------ main entry (every tick)
  tick(world, team) {
    const w = this.w;
    if (!this.plan) this._initPlan();
    if (w.tick - this.lastThreatEval >= DECIDE_EVERY) { this.lastThreatEval = w.tick; this._teamLayer(); }
    for (const pid of this.pids) {
      const p = w.byPid.get(pid);
      if (!p || !p.alive) continue;
      const m = this.mind(pid);
      const vis = w.sees.get(pid);
      const n = vis ? vis.size : 0;
      if (n > m.nSeen) m.dirty = true;
      m.nSeen = n;
      const body = w.bodies.get(pid);
      if (body && body.hurtBy && body.hurtBy.t === w.t) m.dirty = true;
      if (body && body.cmd.peek && body.cmd.peek.done) m.dirty = true;
      if (m.dirty || (w.tick + pid) % DECIDE_EVERY === 0) { m.dirty = false; this._decide(p, m); }
    }
  }

  onKill(world, victim, attacker) {
    const w = this.w;
    if (attacker && attacker.team === this.team && victim.team !== this.team && w.ctx.gait && this.pids.includes(attacker.pid)) this._afterKill(attacker, victim);
    if (victim.team === this.team) {
      this.teamKills.push({ t: w.t, x: victim.x, y: victim.y, z: victim.z, killer: attacker ? attacker.pid : null });
      for (const pid of this.pids) {
        const q = w.byPid.get(pid);
        if (!q || !q.alive) continue;
        const d = Math.hypot(q.x - victim.x, q.y - victim.y);
        if (d < TRADE.r) { const m = this.mind(pid); m.trade = { until: w.t + TRADE.s, killer: attacker ? attacker.pid : null, x: victim.x, y: victim.y, z: victim.z }; m.dirty = true; }
      }
    }
  }

  // after a kill while holding, the hold spot moves to a new angle at the measured post-kill displacement (gait.js)
  _afterKill(p, victim) {
    const w = this.w, m = this.mind(p.pid);
    const spot = w.ctx.gait.afterKill(w, p, victim, this.rng);
    if (!spot) return;
    const keep = (old) => ({ ...spot, yaw: old ? old.yaw : null, place: w.nav.areas[spot.ai].place });
    const st = m.route && m.route.stops[m.stop];
    if (this.team === 'CT' && m.setup && m.setup.spot && !this.plan.retake && !m.rotate) m.setup.spot = keep(m.setup.spot);
    else if (this.team === 'T' && this.plan.phase === 'planted' && m.post) m.post = keep(m.post);
    else if (this.team === 'T' && st && st.hold && this._reached(p, st)) st.spot = keep(st.spot);
    else { const body = w.bodies.get(p.pid); if (body) w.ctx.gait.anchor(body, spot); return; }
    m.holdAim = null; m.dirty = true;
  }

  // ------------------------------------------------------------------ strategic layer
  _initPlan() {
    const w = this.w, rng = this.rng;
    const mine = this.pids.map((pid) => w.byPid.get(pid)).filter((p) => p && p.alive);
    if (this.team === 'T') {
      const fixed = w.scenario.plan && w.scenario.plan.T;
      let plan = null;
      if (fixed && fixed.site) plan = T_PLANS.find((q) => q.site === fixed.site && (!fixed.name || q.name === fixed.name));
      if (!plan) plan = T_PLANS[rng.weighted(T_PLANS.map((q) => q.w))];
      const site = plan.site;
      const u = rng();
      // execute: plant time drawn from the measured pro plant times (full-buy or other rounds, by loadout);
      // the team arrives on the site ~5 s before (take the site, then 3.1 s plant). A rush goes at 22-38 s.
      const ref = w.ctx.proRef && w.ctx.proRef.groups;
      const rifles = mine.filter((p) => ['rifle', 'sniper'].includes(w.cb.category(p.primary_id))).length;
      const grp = ref && (rifles >= Math.ceil(mine.length * 0.6) ? ref.full_buy : ref.other);
      let arrive;
      if (plan.rush) arrive = 22 + rng() * 16;
      else if (grp && grp.plant_t) {
        const q = grp.plant_t;
        arrive = quantileFn([[0, q.p10 - (q.p25 - q.p10)], [0.1, q.p10], [0.25, q.p25], [0.5, q.p50], [0.75, q.p75], [0.9, q.p90], [1, q.p90 + 6]])(u) - 5;
      } else arrive = this.arrival('T', 'Bombsite' + site, u) ?? 60;
      // the measured plant times include tactical pauses (live time); keep >= 35 s for the execute
      arrive = Math.max(arrive, w.t + 18);
      arrive = Math.min(arrive, w.rules.roundTime - 35);
      this.plan = { kind: 'T', name: plan.name, site, arrive, u, smokes: 0, phase: 'default' };
      // roles: the bomb carrier gets the first (main) role
      const order = mine.slice().sort((a, b) => (b.has_bomb - a.has_bomb) || (a.pid - b.pid));
      order.forEach((p, i) => {
        const role = plan.roles[i % plan.roles.length];
        const m = this.mind(p.pid);
        m.role = role;
        m.route = this._buildRoute(p, role, site);
        m.stop = 0;
      });
      if (w.bomb.state === 'planted') this.plan.phase = 'planted';
      this.util.initRound();
    } else {
      const fixed = w.scenario.plan && w.scenario.plan.CT;
      const setup = CT_SETUPS[rng.weighted(CT_SETUPS.map((q) => q.w))];
      this.plan = { kind: 'CT', setup, rotated: { A: false, B: false }, retake: null, phase: 'setup' };
      const taken = [];
      const zoneMain = new Map();
      mine.forEach((p, i) => {
        const m = this.mind(p.pid);
        const zone = (fixed && fixed.zones && fixed.zones[i]) || setup.zones[i % setup.zones.length];
        m.role = zone;
        // two-phase setup: an early spot weighted by where CTs are at 0-20 s (aggressive info positions), then
        // the main spot weighted by the 20-45 s positions, moved to at 12-30 s (pros give up early aggression)
        const early = this._ctSpot(zone, taken, 'CT_pos_0_20');
        let main = this._ctSpot(zone, taken, 'CT_pos_20_45');
        // crossfire: the main spots of a zone cover its entrance (nav portal between the places, CT_CHOKE) with line
        // of sight, a second CT of the zone from an angle at least 35 deg away from the first
        if (CT_CROSS && CT_CHOKE[zone]) {
          const ch = CT_CHOKE[zone], first = zoneMain.get(zone);
          const sees = (s) => w.los(s.x, s.y, s.z + 64, ch[0], ch[1], ch[2] + 40, false);
          const ang = (s) => Math.atan2(ch[1] - s.y, ch[0] - s.x) * R2D;
          const ok = (s) => s && sees(s) && (!first || (Math.abs(wrap180(ang(s) - ang(first))) >= 35 && Math.hypot(s.x - first.x, s.y - first.y) >= 300));
          for (let k = 0; k < 12 && !ok(main); k++) main = this._ctSpot(zone, taken, 'CT_pos_20_45') || main;
          if (ok(main) && !first) zoneMain.set(zone, main);
        }
        m.setup = { zone, spot: early || main };
        m.mainSpot = main; m.switchAt = w.t + 12 + rng() * 18;
        if (early) taken.push(early);
        m.reposition = w.t + 35 + rng() * 25;
        // info play: forward spot (CT hold spots of that place, weighted by the 0-20 s CT positions)
        for (const [place, pr] of CT_INFO[zone] || []) {
          if (rng() >= pr) continue;
          const spot = this.S.sample(rng, 'CT_hold_pre', (s) => s.place === place, { sharpen: 1.2, weight: (s) => this.S.value('CT_pos_0_20', s.x, s.y) + 0.02 }) ||
            this.S.sample(rng, 'CT_pos_0_20', (s) => s.place === place, { sharpen: 1.2 });
          if (spot) { m.info = { place, spot, goAt: w.t + 3 + rng() * 9, hold: 3 + rng() * 7, state: 'pending' }; break; }
        }
      });
      this.util.initRound();
    }
  }

  // CT hold spot in a zone: measured hold heatmap x (optionally) the CT position heatmap of a phase
  _ctSpot(zone, taken, phaseKey = null) {
    const places = CT_ZONES[zone];
    const S = this.S;
    return S.sample(this.rng, 'CT_hold_pre', (s) => places.includes(s.place),
      { sharpen: 1.6, avoid: taken, minDist: 300, weight: phaseKey ? (s) => Math.pow(S.value(phaseKey, s.x, s.y) + 0.02, 1.5) : null });
  }

  _buildRoute(p, role, site) {
    const R = T_ROUTES[role];
    const stops = [];
    const taken = [];
    for (const [place, flag] of R.stops) {
      let spot = null;
      if (flag === 'site') {
        const c = this.S.siteCenter[site];
        spot = this.S.sample(this.rng, 'T_hold_post', (s) => s.place === place && c && Math.hypot(s.x - c.x, s.y - c.y) < 900, { sharpen: 1.3 }) ||
          (c ? { ...c, place } : null);
      } else if (flag === 'hold') {
        // pros hold the default out of sight of the CT positions: weight by exp(-exposure) to strong CT holds
        const ex = this.S.exposure('T_hold_pre', 'CT_hold_pre', this.w.ctx.los);
        spot = this.S.sample(this.rng, 'T_hold_pre', (s) => s.place === place,
          { sharpen: 1.6, avoid: taken, minDist: 120, weight: (s) => Math.exp(-EXPOSURE_K * (ex.get(s.cell) || 0)) });
      } else {
        spot = this.S.sample(this.rng, 'T_pos_0_20', (s) => s.place === place, { sharpen: 2 }) ||
          this.S.sample(this.rng, 'T_pos_20_45', (s) => s.place === place, { sharpen: 2 });
      }
      if (!spot) {
        const areas = this.w.nav.areasOfPlace(place);
        if (!areas.length) continue;
        const a = this.w.nav.areas[areas[Math.floor(this.rng() * areas.length)]];
        spot = { x: a.cx, y: a.cy, z: a.cz, ai: a.i, place, yaw: null };
      }
      taken.push(spot);
      stops.push({ place, hold: flag === 'hold', site: flag === 'site', spot, release: null });
    }
    return { role, lurk: !!R.lurk, site: R.site || site, stops };
  }

  // team-level updates at 8 Hz: phase changes, rotations, retake grouping
  _teamLayer() {
    const w = this.w;
    const bomb = w.bombView(this.team);
    if (this.team === 'T') {
      const P = this.plan;
      if (bomb.state === 'planted' && P.phase !== 'planted') {
        P.phase = 'planted'; P.site = bomb.site;
        this._assignPostPlant(bomb);
      } else if (P.phase === 'default' && w.t >= P.arrive - 8) P.phase = 'execute';
      // forced execute when the clock runs out: every hold is released
      if (P.phase !== 'planted' && w.timeLeft() < 28) { P.phase = 'execute'; P.forced = true; }
      // execute smokes: one or two smokes on the measured T smoke spots around the target site
      if (P.phase === 'execute' && P.smokes < 2 && w.t >= P.arrive - 6) this._execSmoke();
      if (P.phase === 'execute' && !P.forced) this.util.planExecute(P.site, P.arrive);
    } else {
      const P = this.plan;
      if (bomb.state === 'planted' && !P.retake) this._startRetake(bomb);
      if (!P.retake) { this._rotations(); this._regroup(); }
      else this._retakeGroup();
    }
    this.util.tick();
  }

  // own players blinded by a flash decide again at once
  onFlash(world, g, blinded) {
    for (const b of blinded) if (this.pids.includes(b.pid) && b.dur > 0.6) this.mind(b.pid).dirty = true;
  }

  _execSmoke() {
    const w = this.w, P = this.plan;
    const c = this.S.siteCenter[P.site];
    if (!c) { P.smokes = 2; return; }
    // measured T smoke spots within 1000 u of the site (A: cross / under A, B: B doors, window)
    const spots = this.S.spotsOf('T_util_smoke').filter((s) => Math.hypot(s.x - c.x, s.y - c.y) < 1000 && s.w > 0.15)
      .sort((a, b) => b.w - a.w);
    const used = P.smokeSpots || (P.smokeSpots = []);
    for (const pid of this.pids) {
      if (P.smokes >= 2) break;
      const p = w.byPid.get(pid);
      if (!p || !p.alive || !(p.utility.smoke > 0)) continue;
      const target = spots.find((s) => !used.some((u) => Math.hypot(u.x - s.x, u.y - s.y) < 300) && Math.hypot(s.x - p.x, s.y - p.y) < 1800);
      if (!target) continue;
      if (w.throwSmoke(p, target.x, target.y, target.z)) { used.push(target); P.smokes++; }
    }
    if (w.t > P.arrive + 5) P.smokes = 2;
  }

  _assignPostPlant(bomb) {
    const w = this.w;
    const taken = [];
    for (const pid of this.pids) {
      const p = w.byPid.get(pid);
      if (!p || !p.alive) continue;
      const m = this.mind(pid);
      // far from the bomb (> 1600 u): stay and cut the rotations first, then come back so as to arrive ~12 s
      // before the explosion (a defuse with kit takes 5 s)
      const dB = Math.hypot(p.x - bomb.x, p.y - bomb.y);
      if (dB > 1600) {
        m.lurkPost = { x: p.x, y: p.y, z: p.z, ai: p.ai, yaw: Math.atan2(bomb.y - p.y, bomb.x - p.x) * R2D, lurk: true };
        m.postDepart = w.t + Math.max(0, w.rules.c4Timer - 12 - dB * 1.3 / SPEED);
      }
      const spot = this.S.sample(this.rng, 'T_hold_post', (s) => Math.hypot(s.x - bomb.x, s.y - bomb.y) < 1300,
        { sharpen: 1.4, avoid: taken, minDist: 220, weight: (s) => 1 / (1 + Math.hypot(s.x - p.x, s.y - p.y) / 400) });
      m.post = spot; if (spot) taken.push(spot);
      m.dirty = true;
    }
  }

  _rotations() {
    const w = this.w, P = this.plan, mem = w.memory[this.team];
    const level = P.rotLevel || (P.rotLevel = { A: 0, B: 0 });
    for (const site of ['A', 'B']) {
      if (level[site] >= 2) continue;
      let score = 0;
      for (const e of mem.enemies.values()) {
        if (e.dead || e.source === 'none' || w.t - e.t > 4) continue;
        const place = w.nav.placeAt(e.x, e.y, e.z);
        if (SITE_APPROACH[site].includes(place)) score += e.source === 'seen' ? 1 : 0.7;
      }
      // a teammate killed at the site is information too
      for (const k of this.teamKills) if (w.t - k.t < 4 && SITE_APPROACH[site].includes(w.nav.placeAt(k.x, k.y, k.z))) score += 0.8;
      // so is enemy utility landing on the site or its approaches (heard or seen detonations, last 5 s)
      const sc = this.S.siteCenter[site];
      for (const g of w.nades.heardNades(this.team, w.t - 5)) {
        if (g.team === this.team || !sc) continue;
        if (Math.hypot(g.x - sc.x, g.y - sc.y) < 1300 || SITE_APPROACH[site].includes(w.nav.placeAt(g.x, g.y, g.kind === 'flash' ? g.z - 150 : g.z))) score += NADE_INFO;
      }
      // first call (>= 1.6): the mid player and/or the closest (2 if >= 2.6); a confirmed hit (>= ROT_ALL) later
      // pulls every other CT except one anchor of the other site
      let n = 0;
      if (level[site] === 0 && score >= 1.6) { n = score >= 2.6 ? 2 : 1; level[site] = 1; P.rotated[site] = true; this._delaySmoke(site); }
      if (score >= ROT_ALL) { n = 4; level[site] = 2; }
      if (!n) continue;
      const other = site === 'A' ? 'B' : 'A';
      let cands = this.pids.map((pid) => w.byPid.get(pid)).filter((p) => p && p.alive && ZONE_SITE[this.mind(p.pid).setup?.zone] !== site &&
        !(this.mind(p.pid).rotate && this.mind(p.pid).rotate.site === site));
      // mid player first, then the closest
      const c = this.S.siteCenter[site];
      cands.sort((a, b) => ((this.mind(a.pid).setup?.zone === 'Mid' ? 0 : 1) - (this.mind(b.pid).setup?.zone === 'Mid' ? 0 : 1)) ||
        (Math.hypot(a.x - c.x, a.y - c.y) - Math.hypot(b.x - c.x, b.y - c.y)));
      if (level[site] === 2) {
        // keep one anchor on the other site (the one closest to it)
        const anchors = cands.filter((p) => ZONE_SITE[this.mind(p.pid).setup?.zone] === other);
        if (anchors.length) {
          const oc = this.S.siteCenter[other];
          anchors.sort((a, b) => Math.hypot(a.x - oc.x, a.y - oc.y) - Math.hypot(b.x - oc.x, b.y - oc.y));
          cands = cands.filter((p) => p !== anchors[0]);
        }
      }
      const taken = [];
      for (const p of cands.slice(0, n)) {
        const m = this.mind(p.pid);
        const zone = site === 'A' ? 'A_site' : 'B';
        const spot = this._ctSpot(zone, taken);
        if (!spot) continue;
        taken.push(spot);
        m.rotate = { site, at: w.t + 0.5 + this.rng() * 2, spot };
        m.dirty = true;
      }
    }
  }

  // Man advantage (scoreboard: at least 2 more CTs than Ts, at most 3 Ts left): the CTs regroup so that each site
  // is held by at least two, the extra player going to the site closer to where the Ts were last known; re-evaluated
  // whenever the alive counts change.
  _regroup() {
    const w = this.w, P = this.plan, mem = w.memory[this.team];
    if (!CT_REGROUP) return;
    const mine = this.pids.map((pid) => w.byPid.get(pid)).filter((p) => p && p.alive);
    const nE = mem.enemiesAlive;
    const sig = mine.length + ':' + nE;
    if (P.regroupSig === sig || !(mine.length >= nE + 2 && nE <= 3 && nE > 0)) return;
    P.regroupSig = sig;
    const siteOf = (p) => { const m = this.mind(p.pid); const z = m.rotate ? (m.rotate.site === 'A' ? 'A_site' : 'B') : m.setup?.zone; return ZONE_SITE[z] ?? null; };
    // where the Ts are believed to be: the latest known positions
    let sx = 0, sy = 0, sn = 0;
    for (const e of mem.enemies.values()) if (!e.dead && e.source !== 'none' && w.t - e.t < 20) { sx += e.x; sy += e.y; sn++; }
    const cA = this.S.siteCenter.A, cB = this.S.siteCenter.B;
    const lean = sn ? (Math.hypot(sx / sn - cA.x, sy / sn - cA.y) < Math.hypot(sx / sn - cB.x, sy / sn - cB.y) ? 'A' : 'B') : null;
    const want = { A: Math.floor(mine.length / 2), B: Math.floor(mine.length / 2) };
    if (mine.length % 2) want[lean || 'A']++;
    const count = { A: 0, B: 0 };
    for (const p of mine) { const s = siteOf(p); if (s) count[s]++; }
    for (const site of ['A', 'B']) {
      const other = site === 'A' ? 'B' : 'A';
      while (count[site] < want[site]) {
        // the closest player who is not needed elsewhere (mid first, then from the site with more than it needs)
        const c = this.S.siteCenter[site];
        const pool = mine.filter((p) => siteOf(p) == null || (siteOf(p) === other && count[other] > want[other]));
        if (!pool.length) break;
        pool.sort((a, b) => Math.hypot(a.x - c.x, a.y - c.y) - Math.hypot(b.x - c.x, b.y - c.y));
        const p = pool[0], m = this.mind(p.pid);
        const from = siteOf(p);
        const spot = this._ctSpot(site === 'A' ? 'A_site' : 'B', []);
        if (!spot) break;
        m.rotate = { site, at: w.t + 0.3 + this.rng() * 1.5, spot };
        if (m.info) m.info.state = 'done';
        m.dirty = true;
        count[site]++; if (from) count[from]--;
      }
    }
  }

  // CT delay smoke on the approach the Ts are using (measured CT smoke spots, e.g. B upper tunnel, long doors)
  _delaySmoke(site) {
    const w = this.w, mem = w.memory[this.team];
    const known = [...mem.enemies.values()].filter((e) => !e.dead && e.source !== 'none' && w.t - e.t < 4 &&
      SITE_APPROACH[site].includes(w.nav.placeAt(e.x, e.y, e.z)));
    if (!known.length) return;
    const mx = known.reduce((s, e) => s + e.x, 0) / known.length, my = known.reduce((s, e) => s + e.y, 0) / known.length;
    const spots = this.S.spotsOf('CT_util_smoke').filter((s) => s.w >= 0.3 && Math.hypot(s.x - mx, s.y - my) < 900)
      .sort((a, b) => b.w - a.w);
    if (!spots.length) return;
    const target = spots[0];
    const throwers = this.pids.map((pid) => w.byPid.get(pid))
      .filter((p) => p && p.alive && p.utility.smoke > 0 && Math.hypot(p.x - target.x, p.y - target.y) < 1600)
      .sort((a, b) => Math.hypot(a.x - target.x, a.y - target.y) - Math.hypot(b.x - target.x, b.y - target.y));
    if (throwers.length) w.throwSmoke(throwers[0], target.x, target.y, target.z);
  }

  _startRetake(bomb) {
    const w = this.w;
    const R = { site: bomb.site, x: bomb.x, y: bomb.y, z: bomb.z, go: false, defuser: null, staging: new Map() };
    this.plan.retake = R; this.plan.phase = 'retake';
    for (const pid of this.pids) {
      const p = w.byPid.get(pid);
      if (!p || !p.alive) continue;
      const path = w.nav.findPath({ x: p.x, y: p.y, z: p.z, ai: p.ai }, { x: bomb.x, y: bomb.y, z: bomb.z });
      let st = { x: p.x, y: p.y, z: p.z };
      if (path && path.length > 900) {
        // staging point 850 u before the bomb along the path
        let left = path.length - 850, prev = path.pts[0];
        for (let i = 1; i < path.pts.length; i++) {
          const q = path.pts[i], L = Math.hypot(q[0] - prev[0], q[1] - prev[1]);
          if (L >= left) { const f = left / L; st = { x: prev[0] + (q[0] - prev[0]) * f, y: prev[1] + (q[1] - prev[1]) * f, z: q[2] }; break; }
          left -= L; prev = q;
        }
      }
      R.staging.set(pid, { ...st, pathLen: path ? path.length : 0 });
      this.mind(pid).dirty = true;
    }
  }

  _retakeGroup() {
    const w = this.w, R = this.plan.retake;
    const alive = this.pids.map((pid) => w.byPid.get(pid)).filter((p) => p && p.alive);
    if (!alive.length) return;
    const need = this._defuseNeed(alive);
    const left = w.timeLeft();
    // save or retake: decided once per change of the alive counts, P(save) = sigmoid(25 x (0.2 - odds))
    const sig = alive.length + ':' + w.memory[this.team].enemiesAlive;
    if (!R.save && R.sig !== sig) {
      R.sig = sig;
      const odds = this._retakeWinP({ mates: alive, nEnemies: w.memory[this.team].enemiesAlive });
      R.odds = odds;
      if (this.rng() < sigmoid(25 * (0.2 - odds))) R.save = true;
    }
    if (!R.go) {
      const ready = alive.every((p) => {
        const s = R.staging.get(p.pid);
        return !s || Math.hypot(p.x - s.x, p.y - s.y) < 160 || Math.hypot(p.x - R.x, p.y - R.y) < 900;
      });
      if (ready || left < need.time + 7) R.go = true;
    }
    // defuser: kit holder first, then the closest
    alive.sort((a, b) => (b.has_defuser - a.has_defuser) || (Math.hypot(a.x - R.x, a.y - R.y) - Math.hypot(b.x - R.x, b.y - R.y)));
    R.defuser = alive[0].pid;
    R.needTime = need.time;
  }

  // the fastest possible defuse for the team: travel + defuse time of the best candidate
  _defuseNeed(alive) {
    const w = this.w, R = this.plan.retake;
    let best = { time: Infinity, pid: null };
    for (const p of alive) {
      const travel = Math.hypot(p.x - R.x, p.y - R.y) * 1.25 / SPEED;
      const t = travel + (p.has_defuser ? w.rules.defuseKit : w.rules.defuseNoKit);
      if (t < best.time) best = { time: t, pid: p.pid };
    }
    return best;
  }

  // ------------------------------------------------------------------ situation (knowledge-limited)
  _situation(p) {
    const w = this.w, mem = w.memory[this.team];
    const enemyTeam = w.enemyTeam(this.team);
    const vis = w.sees.get(p.pid) || new Set();
    const mates = w.alive(this.team);
    const nEnemies = mem.enemiesAlive;
    let threat = null, td = Infinity;
    const fresh = [];
    for (const e of mem.enemies.values()) {
      if (e.dead || e.source === 'none') continue;
      const age = w.t - e.t;
      if (age > 8) continue;
      const d = Math.hypot(e.x - p.x, e.y - p.y);
      fresh.push({ ...e, age, d });
      const score = d + age * 250 - (vis.has(e.pid) ? 1000 : 0);
      if (score < td) { td = score; threat = { ...e, age, d, visible: vis.has(e.pid) }; }
    }
    let enCat = 'rifle', enHp = 100;
    if (threat) {
      const wid = w.enemyWeapon[this.team].get(threat.pid);
      if (wid != null) enCat = w.cb.category(wid);
      enHp = w.knownEnemyHp(this.team, threat.pid);
      const tp = w.byPid.get(threat.pid);
      threat.moving = threat.visible && tp ? Math.hypot(tp.vx, tp.vy) > 0.34 * 225 : null;   // observable only when seen
    }
    const myCat = w.cb.category(p.weapon_id);
    const contact = vis.size > 0;
    return { vis, contact, mates, nMates: mates.length, nEnemies, threat, fresh, enCat, enHp, myCat, bomb: w.bombView(this.team), left: w.timeLeft() };
  }

  // ------------------------------------------------------------------ the decision
  _decide(p, m) {
    const w = this.w;
    const info = this._situation(p);
    let plan = this._planIntent(p, m, info);
    const S = {};
    for (const k of INTENTS) S[k] = 0;
    const th0 = info.threat;
    const tradeT = m.trade && w.t < m.trade.until && m.trade.killer != null ? w.memory[this.team].enemies.get(m.trade.killer) : null;
    const hasThreat = !!(th0 && (th0.visible || (th0.age < 6 && th0.d < 1600)));
    const saveCond = this.team === 'CT' && info.bomb.state === 'planted';
    // T in the default (before the execute) spotted at long range: take cover instead of a 50/50 rifle duel
    const defaultLong = this.team === 'T' && this.plan.phase === 'default' && !!(th0 && th0.visible && th0.d > 900);
    // 1) the plan's intent is the default (+PLAN_BONUS); intents that make no sense here are masked out
    S[plan.intent] += PLAN_BONUS;
    const blind = w.nades.isBlind(p);
    const avail = {
      hold: true,
      peek: !!((hasThreat && !th0.visible) || (tradeT && !tradeT.dead)),
      push: hasThreat || plan.intent === 'push',
      // in an open duel a player commits (moving shooters miss); falling back mid-fight only when it is lost:
      // very low HP against a healthy enemy, or outnumbered in sight
      fall_back: blind || (hasThreat && !(th0 && th0.visible)) || saveCond || plan.intent === 'fall_back' ||
        (!!(th0 && th0.visible) && ((p.hp <= 25 && info.enHp > 50) || (info.vis.size >= 2 && info.nMates < info.nEnemies) || defaultLong)),
      rotate: plan.intent === 'rotate',
      plant: plan.intent === 'plant',
      defuse: plan.intent === 'defuse',
    };
    for (const k of INTENTS) if (!avail[k]) S[k] = -Infinity;
    const th = info.threat;
    const hp = p.hp;
    const adv = info.nMates - info.nEnemies;                  // + = we have more players
    const low = hp <= 30 ? 1 : 0;
    const myAwp = info.myCat === 'sniper';
    // 2) contact / fresh threat: duel odds from the measured tables (combat.json duels)
    if (th && (th.visible || (th.age < 4 && th.d < 1600))) {
      const enMoving = th.moving ?? true;                         // unseen enemies are assumed to be moving (peeking)
      const pHold = this.duel(hp, info.enHp, info.myCat, info.enCat, false, enMoving);
      const pPeek = this.duel(hp, info.enHp, info.myCat, info.enCat, true, false);
      const defending = (this.team === 'CT' && info.bomb.state !== 'planted') || (this.team === 'T' && info.bomb.state === 'planted');
      if (th.visible) {
        S.peek = -Infinity;                                         // already in sight: fight from here
        S.hold += 1.2 + 1.5 * logit(pHold);
        S.push += 0.4 * adv + (info.enHp < 50 ? 0.8 : 0) - (defending ? 0.8 : 0) + 1.5 * logit(pPeek);
        S.fall_back += 1.5 * logit(1 - pHold) + 1.2 * low - 0.3 * adv;
        S.rotate -= 2.5;
      } else {
        S.hold += (defending ? 1.2 : 0.4) + 1.2 * logit(pHold) + (myAwp ? 0.8 : 0);
        S.peek += 0.3 + 1.5 * logit(pPeek) - (info.enCat === 'sniper' ? 0.8 : 0) - (myAwp ? 0.6 : 0) + (th.age < 1.5 ? 0.4 : 0);
        // information value: an enemy known close by (< 1200 u) whose position is 1-6 s old is worth checking;
        // Ts fighting for map control in the default value it more. Cooldown of 4 s after a peek.
        if (th.age >= 1 && th.age < 6 && th.d < 1200) S.peek += PEEK_INFO + (this.team === 'T' && this.plan.phase === 'default' ? 0.8 : 0);
        if (m.lastPeek != null && w.t - m.lastPeek < 4) S.peek -= 2.5;
        S.push += 0.4 * adv + (info.enHp < 50 ? 1.0 : 0) - (defending ? 1.0 : 0) - 1.5 * low + 0.8 * logit(pPeek);
        S.fall_back += 1.2 * low + Math.max(0, -adv) * 0.4 - 0.5;
        S.rotate -= th.d < 900 ? 1.5 : 0.3;
      }
    }
    if (defaultLong && S.fall_back !== -Infinity) { S.fall_back += 2.0; S.hold -= 0.5; }
    // blinded by a flash: back off into cover, do not swing
    if (blind) { S.fall_back += 2.5; S.push -= 2; if (S.peek !== -Infinity) S.peek -= 3; }
    // 3) trade: a teammate died close by within 2.5 s -> swing on the killer
    if (tradeT && !tradeT.dead && w.t - tradeT.t < TRADE.s && hp >= 35) {
      if (S.peek !== -Infinity) S.peek += TRADE.peek;
      if (S.push !== -Infinity) S.push += 1.0;
      S.hold -= 0.5;
    }
    // 4) clock pressure: CT must retake/defuse, T must reach the site
    if (this.team === 'CT' && info.bomb.state === 'planted' && this.plan.retake) {
      const R = this.plan.retake;
      const myNeed = Math.hypot(p.x - R.x, p.y - R.y) * 1.25 / SPEED + (p.has_defuser ? w.rules.defuseKit : w.rules.defuseNoKit);
      if (info.left < R.needTime + 0.5) {
        // impossible for the whole team: save the weapon
        S.fall_back += 4; S.push -= 2; S.peek -= 2; S.defuse = -Infinity;
      } else if (info.left < myNeed + 4) { S.push += 1.5; S.hold -= 1.0; S.fall_back -= 1.0; }
      // team decided to save (see _retakeGroup): everyone falls back
      if (this.plan.retake.save) { S.fall_back += 4; S.push -= 2; S.peek -= 2; }
    }
    if (this.team === 'T' && info.bomb.state !== 'planted' && info.left < 20) { S.push += 1.0; S.hold -= 0.5; }
    // 5) post-plant T: a defuse is heard / seen -> go stop it
    if (this.team === 'T' && info.bomb.state === 'planted') {
      const b = info.bomb;
      const onBomb = info.fresh.some((e) => e.age < 1.5 && Math.hypot(e.x - b.x, e.y - b.y) < 140);
      if (onBomb) { S.push += 2.0; if (S.peek !== -Infinity) S.peek += 2.5; S.hold -= 1.5; m.stopDefuse = true; } else m.stopDefuse = false;
    }
    // softmax (temperature 1) -> intent_probs
    const probs = softmax(S);
    // 'pick, don't average': sample, then commit; a changed situation (dirty) or low probability re-picks
    let pick = m.intent;
    const fresh = w.t >= m.commitUntil || !(probs[pick] > 0.2) || plan.force;
    if (fresh) {
      pick = plan.force ? plan.intent : this.sampleIntent ? sampleKey(probs, this.rng) : argmaxKey(probs);
      if (pick !== m.intent) { m.since = w.t; m.cover = null; }
      m.commitUntil = w.t + (pick === 'hold' ? 0.8 : pick === 'peek' ? 1.2 : 1.0) + this.rng() * 0.6;
    }
    m.intent = pick; m.probs = probs; m.scores = S;
    // a CT who picks fall_back while the retake is lost (impossible in time, or the team chose to save) saves for the
    // rest of the round: run to a spot >= 1800 u from the bomb (C4 blast) away from the known Ts
    if (this.team === 'CT' && pick === 'fall_back' && !m.save && this.plan.retake && info.nEnemies > 0 &&
        (info.left < this.plan.retake.needTime + 0.5 || this.plan.retake.save)) {
      m.save = this._saveSpot(p, info);
      if (m.save) plan = { intent: 'fall_back', goal: m.save, mode: 'run', save: true };
    }
    m.survive = this._survive(p, info);
    this._command(p, m, pick, plan, info);
  }

  _saveSpot(p, info) {
    const w = this.w, b = w.bomb;
    const anchors = this.team === 'CT'
      ? [[-473, 2061], [-1131, 2291], [258, 2408], [786, 2238], [-354, 1330], [1365, 1545]]
      : [[-760, -806], [-1609, 388], [327, 42], [-382, 321], [-1720, 1141], [719, 807], [-764, 1403], [1365, 1545]];
    let best = null, bs = -Infinity;
    for (const [x, y] of anchors) {
      const q = w.nav.nearest(x, y, null, 300, { twoWay: true });
      if (!q) continue;
      const dB = Math.hypot(q.x - b.x, q.y - b.y);
      let s = Math.min(dB, 2600) - Math.hypot(q.x - p.x, q.y - p.y) * 0.4;
      for (const e of info.fresh) s -= 1200 / (1 + Math.hypot(e.x - q.x, e.y - q.y) / 300);
      if (dB < 1800) s -= 2000;
      if (s > bs) { bs = s; best = q; }
    }
    return best;
  }

  // Heuristic retake odds from 'effective players' (0.25 + 0.75 x HP/100 each; enemy HP = 100 minus the damage
  // the team dealt): logit = 1.2 x (eff_us - eff_them) - 0.5. 3v3 -> 0.38, 2v3 -> 0.15, 1v2 -> 0.15, 1v3 -> 0.05.
  _retakeWinP(info) {
    const w = this.w, mem = w.memory[this.team];
    if (info.nEnemies === 0) return 0.95;
    let us = 0; for (const q of info.mates) us += 0.25 + 0.75 * Math.min(1, q.hp / 100);
    let them = 0; for (const e of mem.enemies.values()) if (!e.dead) them += 0.25 + 0.75 * Math.min(1, w.knownEnemyHp(this.team, e.pid) / 100);
    return sigmoid(1.2 * (us - them) - 0.5);
  }

  _survive(p, info) {
    const th = info.threat;
    if (!th) return 0.97;
    const pd = this.duel(p.hp, info.enHp, info.myCat, info.enCat, false, true);
    const exposure = th.visible ? 0.7 : th.age < 3 && th.d < 1200 ? 0.3 : 0.08;
    return Math.max(0.02, Math.min(0.99, 1 - exposure * (1 - pd)));
  }

  // The plan's intent for this player: { intent, goal, look, mode, action, force }
  _planIntent(p, m, info) {
    const w = this.w;
    if (this.team === 'T') return this._planT(p, m, info);
    return this._planCT(p, m, info);
  }

  _planT(p, m, info) {
    const w = this.w, P = this.plan, b = info.bomb;
    // bomb on the ground: the closest T fetches it
    if (b.state === 'dropped') {
      const ts = info.mates.slice().sort((a, c) => Math.hypot(a.x - b.x, a.y - b.y) - Math.hypot(c.x - b.x, c.y - b.y));
      if (ts[0] && ts[0].pid === p.pid) { m.detour = true; return { intent: 'rotate', goal: { x: b.x, y: b.y, z: b.z }, mode: 'run' }; }
    }
    // save: not planted, late, and clearly outnumbered (<= 2 Ts against >= 2 more CTs): keep the rifles
    if (P.phase !== 'planted' && !P.save && info.left < 30 && info.nMates <= 2 && info.nEnemies >= info.nMates + 2) P.save = true;
    if (P.save && P.phase !== 'planted') {
      if (!m.saveSpot) m.saveSpot = w.nav.nearest(-760 + (this.rng() - 0.5) * 600, -700 + (this.rng() - 0.5) * 200, null, 300);
      return { intent: 'fall_back', goal: m.saveSpot, mode: 'run', save: true };
    }
    if (P.phase === 'planted') {
      // last seconds and nobody on the bomb: get out of the blast (C4 kills within ~1,700 u at 100 HP + armor)
      if (info.left < 7 && !m.stopDefuse && Math.hypot(p.x - b.x, p.y - b.y) < 1900) {
        if (!m.escape) m.escape = this._saveSpot(p, info);
        if (m.escape) return { intent: 'fall_back', goal: m.escape, mode: 'run', save: true };
      }
      const spot = m.lurkPost && w.t < m.postDepart ? m.lurkPost : (m.post || { x: b.x, y: b.y, z: b.z });
      const d = Math.hypot(p.x - spot.x, p.y - spot.y);
      if (m.stopDefuse) return { intent: 'push', goal: { x: b.x, y: b.y, z: b.z }, mode: 'run' };
      if (d > 80) return { intent: 'rotate', goal: spot, mode: d > 700 ? 'run' : 'walk' };
      return { intent: 'hold', goal: spot, holdYaw: spot.yaw, mode: 'walk' };
    }
    const R = m.route;
    if (!R) return { intent: 'hold', goal: null };
    if (m.detour && b.state !== 'dropped') { m.detour = false; this._resync(p, m); }
    // carrier at (or close to) the target site during the execute, or inside any plant zone late: plant
    if (p.has_bomb && b.state === 'carried') {
      const c = this.S.siteCenter[P.site];
      const onSiteStop = R.stops[m.stop] && R.stops[m.stop].site && this._reached(p, R.stops[m.stop]);
      const near = (c && Math.hypot(p.x - c.x, p.y - c.y) < 750) || onSiteStop || w.nav.areas[p.ai].place === 'Bombsite' + P.site;
      const inZone = w.ctx.spots.plantSite(p.x, p.y, p.z);
      if ((near && (P.phase === 'execute' || P.forced)) || (inZone && (P.forced || (inZone === P.site && w.t > P.arrive - 10)))) {
        const site = inZone && !near ? inZone : P.site;
        if (!m.plantSpot || m.plantSite !== site) {
          m.plantSite = site;
          m.plantSpot = this.S.sample(this.rng, 'plant_' + site, (s) => w.ctx.spots.plantSite(s.x, s.y, s.z) === site, { sharpen: 1.2, jitter: false });
        }
        if (m.plantSpot) return { intent: 'plant', goal: m.plantSpot, action: 'plant', mode: 'run' };
      }
    }
    // advance along the route
    let st = R.stops[m.stop];
    while (st && this._reached(p, st)) {
      if (st.hold || st.site) {
        if (st.release == null) st.release = this._releaseTime(p, m, m.stop);
        if (st.site) break;
        if (w.t < st.release && !P.forced) break;
      }
      if (m.stop >= R.stops.length - 1) break;
      m.stop++; st = R.stops[m.stop];
    }
    if (!st) return { intent: 'hold', goal: null };
    // lurkers rotate to the plan site some seconds after the execute (sticky once started)
    if (R.lurk && m.stop === R.stops.length - 1 && !m.lurkGo && (P.forced || (P.phase === 'execute' && w.t > (m.lurkAt ?? (m.lurkAt = P.arrive + 4 + this.rng() * 8))))) m.lurkGo = true;
    if (m.lurkGo) {
      const c = this.S.siteCenter[P.site];
      return { intent: 'rotate', goal: c, mode: 'run' };
    }
    const here = this._reached(p, st);
    if (here && (st.hold || st.site)) return { intent: 'hold', goal: st.spot, holdYaw: st.spot.yaw, mode: 'walk' };
    const d = Math.hypot(p.x - st.spot.x, p.y - st.spot.y);
    const nearEnemy = info.fresh.some((e) => e.d < 1000);
    const mode = P.phase === 'execute' || !nearEnemy ? 'run' : 'walk';
    return { intent: P.phase === 'execute' && st.site ? 'push' : 'rotate', goal: st.spot, mode, dist: d };
  }

  // after a detour: continue from the closest remaining stop (never walk back to earlier ones)
  _resync(p, m) {
    const R = m.route;
    let bi = m.stop, bd = Infinity;
    for (let k = m.stop; k < R.stops.length; k++) {
      const s = R.stops[k].spot, d = Math.hypot(p.x - s.x, p.y - s.y);
      if (d < bd) { bd = d; bi = k; }
    }
    m.stop = bi;
    if (this.plan.phase === 'execute' && !R.lurk) m.stop = R.stops.length - 1;
  }

  _reached(p, st) { return Math.hypot(p.x - st.spot.x, p.y - st.spot.y) < 90 && Math.abs(p.z - (st.spot.z ?? p.z)) < 70; }

  // When to leave a hold stop: the next place's measured first-arrival time (team-correlated draw) minus the
  // travel time, never later than the execute requires; at least 2 s of holding.
  _releaseTime(p, m, idx) {
    const w = this.w, P = this.plan, R = m.route;
    const next = R.stops[idx + 1];
    if (!next) return Infinity;
    const travelNext = Math.hypot(next.spot.x - p.x, next.spot.y - p.y) * 1.3 / SPEED;
    let remain = 0, prev = R.stops[idx].spot;
    for (let k = idx + 1; k < R.stops.length; k++) { const s = R.stops[k].spot; remain += Math.hypot(s.x - prev.x, s.y - prev.y) * 1.3 / SPEED; prev = s; }
    const execLeave = P.arrive - remain + (this.rng() - 0.5) * 3;
    const u = Math.min(0.98, Math.max(0.02, P.u + (this.rng() - 0.5) * 0.3));
    const tNext = next.site ? null : this.arrival('T', next.place, u);   // the step onto the site is the execute
    let rel = tNext != null ? Math.min(tNext - travelNext, execLeave) : execLeave;
    if (R.lurk) return Math.max(rel, P.arrive + 4 + this.rng() * 8);
    // hold at least 2-5 s, unless the execute needs us earlier
    return Math.max(rel, Math.min(w.t + 2 + this.rng() * 3, execLeave), w.t);
  }

  _planCT(p, m, info) {
    const w = this.w, P = this.plan, b = info.bomb;
    if (P.retake) {
      const R = P.retake;
      const dB = Math.hypot(p.x - R.x, p.y - R.y);
      if (m.save) return { intent: 'fall_back', goal: m.save, mode: 'run', save: true };
      if (R.defuser === p.pid && R.go) {
        const left = info.left;
        const need = p.has_defuser ? w.rules.defuseKit : w.rules.defuseNoKit;
        const threatNear = info.fresh.some((e) => e.age < 1.2 && Math.hypot(e.x - R.x, e.y - R.y) < 1100);
        // clear before defusing: every living T accounted for (info < 5 s and > 1500 u from the bomb), or the
        // clock forces it (left < defuse time + 4 s); a T seen near the bomb in the last 1.2 s always stops it
        const mem = w.memory[this.team];
        const unknown = [...mem.enemies.values()].filter((e) => !e.dead && (e.source === 'none' || w.t - e.t > 5 || Math.hypot(e.x - R.x, e.y - R.y) < 1500)).length;
        const safe = !threatNear && (unknown === 0 || info.nEnemies === 0);
        const forced = left < need + 4;
        if (dB < 400 && (safe || forced)) return { intent: 'defuse', goal: { x: R.x, y: R.y, z: R.z }, action: 'defuse', mode: 'run', force: left < need + 1.5 };
        return { intent: 'push', goal: { x: R.x, y: R.y, z: R.z }, mode: dB < 700 ? 'walk' : 'run' };
      }
      if (R.save && !(R.defuser === p.pid && dB < 120)) {
        if (!m.save) m.save = this._saveSpot(p, info);
        if (m.save) return { intent: 'fall_back', goal: m.save, mode: 'run', save: true };
      }
      if (R.go) return { intent: 'push', goal: { x: R.x, y: R.y, z: R.z }, mode: dB < 700 ? 'walk' : 'run', stopDist: 220 };
      const s = R.staging.get(p.pid) || { x: p.x, y: p.y, z: p.z };
      if (Math.hypot(p.x - s.x, p.y - s.y) > 120) return { intent: 'rotate', goal: s, mode: 'run' };
      return { intent: 'hold', goal: s, look: { x: R.x, y: R.y, z: R.z }, mode: 'walk' };
    }
    // info play: go forward, hold a few seconds, come back (aborted on a rotation, on damage, or when two or
    // more Ts are known close to the spot)
    if (m.info && m.info.state !== 'done') {
      const I = m.info;
      const near = (q, r) => info.fresh.filter((e) => e.age < 4 && Math.hypot(e.x - q.x, e.y - q.y) < r).length;
      const body = w.bodies.get(p.pid);
      if (I.state === 'pending' && w.t >= I.goAt) {
        I.state = near(I.spot, 900) <= 1 ? 'go' : 'done';
        // flash for the peek first (a measured CT flash lineup from here, or a pop flash past the spot)
        if (I.state === 'go' && p.utility.flash > 0) {
          const pop = this.util.infoFlash(p, I.spot);
          if (pop != null) { I.state = 'flash'; I.goAt = pop - 0.25; }
        }
      }
      if (I.state === 'flash' && w.t >= I.goAt) I.state = 'go';
      // waiting for his own flash to pop: look toward the spot he is about to take (the spot's measured yaw is for the
      // spot itself; from here it can face a wall). The flash reaction (body.js) turns him away if it would blind him.
      if (I.state === 'flash') return { intent: 'hold', goal: { x: p.x, y: p.y, z: p.z }, look: { x: I.spot.x, y: I.spot.y, z: I.spot.z }, mode: 'walk' };
      if (I.state !== 'pending' && (m.rotate || near(p, 700) >= 2 || (body && body.hurtBy && w.t - body.hurtBy.t < 2))) I.state = 'done';
      const d = Math.hypot(p.x - I.spot.x, p.y - I.spot.y);
      if (I.state === 'go' && d < 70) { I.state = 'hold'; I.until = w.t + I.hold; }
      if (I.state === 'hold' && w.t > I.until) I.state = 'done';
      if (I.state === 'go') return { intent: 'rotate', goal: I.spot, mode: d > 450 ? 'run' : 'walk' };
      if (I.state === 'hold') return { intent: 'hold', goal: I.spot, holdYaw: I.spot.yaw, mode: 'walk' };
    }
    // rotation on information
    if (m.rotate && w.t >= m.rotate.at) {
      m.setup = { zone: m.rotate.site === 'A' ? 'A_site' : 'B', spot: m.rotate.spot };
      m.rotate = null;
    }
    // early aggressive spot -> main spot (unless in a fight)
    if (m.mainSpot && w.t > m.switchAt && !info.contact) { m.setup.spot = m.mainSpot; m.mainSpot = null; }
    // mid-round reposition inside the zone (pros move after giving info)
    if (m.setup && m.reposition && w.t > m.reposition && !info.contact && !(info.threat && info.threat.age < 3)) {
      m.reposition = null;
      if (this.rng() < 0.35) {
        const spot = this._ctSpot(m.setup.zone, [m.setup.spot].filter(Boolean));
        if (spot) m.setup.spot = spot;
      }
    }
    const spot = m.setup && m.setup.spot;
    if (!spot) return { intent: 'hold', goal: null };
    const d = Math.hypot(p.x - spot.x, p.y - spot.y);
    if (d > 70) return { intent: 'rotate', goal: spot, mode: d > 500 || w.t < 20 ? 'run' : 'walk' };
    return { intent: 'hold', goal: spot, holdYaw: spot.yaw, mode: 'walk' };
  }

  // ------------------------------------------------------------------ intent -> body command
  _command(p, m, intent, plan, info) {
    const w = this.w;
    const body = w.bodies.get(p.pid);
    if (!body) return;
    const th = info.threat;
    const cmd = { intent, goal: null, mode: plan.mode || 'run', look: null, dir: null, action: null, peek: null,
      scope: info.myCat === 'sniper', stopDist: plan.stopDist, urgent: this._urgent(p, plan, info) };
    const keepPeek = body.cmd.peek && !body.cmd.peek.done && intent === 'peek' && body.cmd.intent === 'peek';
    switch (intent) {
      case 'plant':
      case 'defuse':
        cmd.goal = plan.goal; cmd.action = plan.action || intent; cmd.mode = 'run';
        cmd.look = this._look(p, m, info, plan);
        break;
      case 'hold': {
        cmd.goal = th && th.visible ? null : plan.intent === 'hold' ? plan.goal : null;
        cmd.mode = 'walk';
        cmd.look = this._look(p, m, info, plan);
        break;
      }
      case 'peek': {
        if (keepPeek) { cmd.peek = body.cmd.peek; cmd.look = body.cmd.look; break; }
        const tgt = (m.trade && w.t < m.trade.until && m.trade.killer != null && w.memory[this.team].enemies.get(m.trade.killer)) || th;
        if (tgt) {
          // peek execution copied from a pro peek in a similar situation (gait.js peekPlan); without movement.json
          // the old hand-set choice (wide when healthy or trading, jiggle at low HP or against an AWP)
          const pp = w.ctx.gait ? w.ctx.gait.peekPlan(w, p, tgt, this.rng) : null;
          const wide = !!(m.trade && w.t < m.trade.until) || p.hp > 60;
          const kind = pp ? (pp.back ? 'jiggle' : 'wide') : p.hp <= 40 || info.enCat === 'sniper' ? 'jiggle' : wide ? 'wide' : 'jiggle';
          const pk = findPeekSpot(w, p, tgt, { wide: kind === 'wide' && (!pp || pp.over > 4), wideExtra: pp ? pp.over : 60, maxDist: 260 });
          if (pk) {
            cmd.peek = { spot: pk.spot, cover: kind === 'wide' ? null : pk.cover, kind, threat: { x: tgt.x, y: tgt.y, z: tgt.z }, hold: 0.8 + this.rng() * 0.8,
              mode: pp ? pp.mode : 'run', dwell: pp && pp.back ? pp.dwell : undefined, profile: pp ? pp.kind : null };
            cmd.look = { at: { x: tgt.x, y: tgt.y, z: tgt.z } };
            m.peekN++; m.lastPeek = w.t;
            break;
          }
          // no peek spot within reach: walk toward the threat instead
          cmd.goal = { x: tgt.x, y: tgt.y, z: tgt.z }; cmd.mode = 'walk'; cmd.look = { at: { x: tgt.x, y: tgt.y, z: tgt.z } };
        }
        break;
      }
      case 'push': {
        let goal = plan.intent === 'push' || plan.intent === 'rotate' ? plan.goal : null;
        if (th && (th.visible || th.age < 4) && !(this.team === 'CT' && this.plan.retake) && !(this.team === 'T' && plan.intent === 'push')) goal = { x: th.x, y: th.y, z: th.z };
        if (!goal && th) goal = { x: th.x, y: th.y, z: th.z };
        cmd.goal = goal;
        cmd.mode = th && !th.visible && th.d < 900 && th.age < 6 && !(this.team === 'CT' && this.plan.retake && info.left < 12) ? 'walk' : (plan.mode || 'run');
        cmd.look = this._look(p, m, info, plan);
        break;
      }
      case 'fall_back': {
        if (plan.save) { cmd.goal = plan.goal; cmd.mode = 'run'; cmd.look = th ? { at: { x: th.x, y: th.y, z: th.z } } : null; break; }
        const threats = info.fresh.filter((e) => e.age < 6 && e.d < 2000);
        if (!m.cover || w.t - m.cover.t > 4) {
          const home = this.team === 'T' ? { x: -700, y: -500 } : { x: 260, y: 2400 };
          const spot = threats.length ? findCoverSpot(w, p, threats, home, this.rng) : null;
          m.cover = { t: w.t, spot: spot || (this.team === 'CT' ? w.nav.nearest(260, 2400, -120, 300) : w.nav.nearest(-700, -500, null, 300)) };
        }
        cmd.goal = m.cover.spot; cmd.mode = 'run';
        cmd.look = th ? { at: { x: th.x, y: th.y, z: th.z } } : null;
        break;
      }
      case 'rotate':
      default:
        cmd.goal = plan.goal; cmd.mode = plan.mode || 'run';
        cmd.look = this._look(p, m, info, plan);
        break;
    }
    // saving players do not give away their position: no shots unless they are being shot at
    if (intent === 'fall_back' && plan.save) {
      const body0 = w.bodies.get(p.pid);
      cmd.holdFire = !(body0 && body0.hurtBy && w.t - body0.hurtBy.t < 1.5);
    }
    if (cmd.goal && !cmd.goal.z && cmd.goal.z !== 0) cmd.goal.z = p.z;
    body.cmd = cmd;
    m.goal = cmd.goal; m.look = cmd.look;
  }

  // urgent moves walk through known fires: the clock forces the defuse / the plant, or the retake is late
  _urgent(p, plan, info) {
    if (plan.force) return true;
    const w = this.w;
    if (this.team === 'T') return info.bomb.state !== 'planted' && info.left < 12;
    const R = this.plan.retake;
    if (!R || info.bomb.state !== 'planted') return false;
    const need = Math.hypot(p.x - R.x, p.y - R.y) * 1.25 / SPEED + (p.has_defuser ? w.rules.defuseKit : w.rules.defuseNoKit);
    return info.left < need + 2;
  }

  // where an enemy at `src` coming toward p would first become visible (nav path, static LOS; tactics.js)
  _appear(p, src, grid = 32) {
    const w = this.w;
    const cache = w.ctx.appearCache || (w.ctx.appearCache = new Map());
    return appearancePoint(w, { x: src.x, y: src.y, z: src.z }, { x: p.x, y: p.y, z: p.z, ai: p.ai }, { x: p.x, y: p.y, z: p.z + (p.ducking ? 46 : 64) }, { cache, grid });
  }

  // holding: the appearance points of the enemies the team remembers (< 8 s) and of the top measured enemy spots
  // around, inside +-60 deg of the measured hold yaw; returns them merged per corner (6 deg) and sorted by likelihood
  // (the caller keeps its current point unless a new one is 1.5x as likely)
  _holdAngle(p, yaw, cone = 60, nTop = 6, grid = 32) {
    const w = this.w;
    const ex = p.x, ey = p.y;
    const spots = w.bomb.state === 'planted' ? this.angleSpotsPost : this.angleSpots;
    const cand = [];
    for (const e of w.memory[this.team].enemies.values()) {
      if (e.dead || e.source === 'none' || w.t - e.t > 8) continue;
      cand.push({ x: e.x, y: e.y, z: e.z, w: 3 * Math.exp(-(w.t - e.t) / 6) });
    }
    const top = [];
    for (const s of spots) {
      const d = Math.hypot(s.x - ex, s.y - ey);
      if (d < 200 || d > 2500) continue;
      top.push({ x: s.x, y: s.y, z: s.z, w: s.w * (1.2 - d / 2600) });
    }
    top.sort((a, b) => b.w - a.w);
    cand.push(...top.slice(0, nTop));
    const out = [];
    for (const c of cand) {
      if (yaw != null && Math.abs(wrap180(Math.atan2(c.y - ey, c.x - ex) * R2D - yaw)) > cone + 60) continue;
      const a = this._appear(p, c, grid);
      if (!a) continue;
      const ay = Math.atan2(a.y - ey, a.x - ex) * R2D;
      if (yaw != null && Math.abs(wrap180(ay - yaw)) > cone) continue;
      out.push({ ...a, w: c.w });
    }
    if (!out.length) return null;
    // merge points within 6 deg (the same corner)
    out.sort((a, b) => b.w - a.w);
    const merged = [];
    for (const o of out) {
      const ay = Math.atan2(o.y - ey, o.x - ex) * R2D;
      const m = merged.find((q) => Math.abs(wrap180(q.yaw - ay)) < 6);
      if (m) m.w += o.w; else merged.push({ ...o, yaw: ay });
    }
    merged.sort((a, b) => b.w - a.w);
    return merged;
  }

  // a signature of what the team knows about the enemies (latest information time, known deaths): crosshair
  // placement is re-evaluated when it changes (a reason to look elsewhere), not on a timer
  _memSig() {
    const w = this.w;
    if (this._sigT === w.tick) return this._sig;
    let s = 0;
    for (const e of w.memory[this.team].enemies.values()) s += e.dead ? 1e6 : e.source === 'none' ? 0 : e.t;
    this._sigT = w.tick; this._sig = s;
    return s;
  }

  // Crosshair placement: threat (team memory) > hold yaw (measured) > likely angle (measured enemy holds) > path
  _look(p, m, info, plan) {
    const w = this.w, th = info.threat;
    if (th && !th.visible && th.age < 3 && th.d < 1800) {
      // pre-aim the corner he would come around (his appearance point on the way to me), else his position;
      // recomputed when he moved > 100 u or after 0.5 s
      const A = m.thAim;
      if (!A || A.pid !== th.pid || w.t - A.t > 0.5 || Math.hypot(A.x - th.x, A.y - th.y) > 100) {
        const a = this._appear(p, th);
        m.thAim = { pid: th.pid, x: th.x, y: th.y, t: w.t, at: a ? { x: a.x, y: a.y, z: a.z } : { x: th.x, y: th.y, z: th.z }, sig: this._memSig() };
      }
      m.thAim.sig = this._memSig();
      return { at: m.thAim.at };
    }
    if (plan.look) return { at: plan.look };
    // the threat's information is no longer fresh (> 3 s): keep watching his corner while the team learns nothing new
    // (up to 8 s, as the memory weight of the hold candidates) instead of turning back on a timer
    const T0 = m.thAim;
    if (T0 && T0.at && w.t - T0.t < 8 && T0.sig === this._memSig() && !(th && th.visible)) return { at: T0.at };
    // Commit to one appearance point until there is a reason to change (docs/SIM.md "Crosshair placement"): the team
    // learned something new about the enemies (re-evaluated at most every 0.5 s), the point is no longer valid from
    // here (out of the hold cone / behind the walk direction / too close), or 3 s passed while moving (own position).
    // A new point replaces the current one only if it is clearly more likely (x 1.5, hysteresis).
    const sig = this._memSig();
    if (plan.intent === 'hold' && plan.holdYaw != null && Math.hypot(p.x - plan.goal.x, p.y - plan.goal.y) < 120) {
      // holding: pre-aim where an enemy would first appear (appearance points of remembered enemies and of the
      // measured enemy spots, within 60 deg of the measured hold yaw); else the most likely visible spot, else the yaw
      const H = m.holdAim;
      const due = !H || H.yaw0 !== plan.holdYaw || (H.sig !== sig && w.t - H.t >= 0.5);
      if (due) {
        const list = this._holdAngle(p, plan.holdYaw) || [];
        let pick = list[0] || null;
        if (H && H.at && list.length) {
          const ay = Math.atan2(H.at.y - p.y, H.at.x - p.x) * R2D;
          const cur = list.find((q) => Math.abs(wrap180(q.yaw - ay)) < 6);
          if (cur && !(list[0].w > 1.5 * cur.w)) pick = cur;
        }
        if (!pick && H && H.at && H.yaw0 === plan.holdYaw) pick = H.at;
        if (!pick) {
          const spots = w.bomb.state === 'planted' ? this.angleSpotsPost : this.angleSpots;
          pick = likelyAngle(w, p, plan.holdYaw, w.memory[this.team], spots, { cone: 55, maxLos: 10 });
        }
        m.holdAim = { at: pick ? { x: pick.x, y: pick.y, z: pick.z } : null, yaw0: plan.holdYaw, sig, t: w.t };
      }
      if (m.holdAim.at) return { at: m.holdAim.at };
      return { yaw: plan.holdYaw, pitch: 0 };
    }
    // moving or holding without a measured yaw: the most likely enemy point in front (path direction)
    const body = w.bodies.get(p.pid);
    let facing = p.yaw;
    if (body && body.path && body.pathIdx < body.path.length) {
      const q = body.path[Math.min(body.path.length - 1, body.pathIdx)];
      facing = Math.atan2(q[1] - p.y, q[0] - p.x) * R2D;
    } else if (plan.holdYaw != null) facing = plan.holdYaw;
    const cone = plan.intent === 'hold' ? 120 : 110;
    const A = m.angle;
    const valid = A && Math.hypot(A.x - p.x, A.y - p.y) > 250 && Math.abs(wrap180(Math.atan2(A.y - p.y, A.x - p.x) * R2D - facing)) < cone;
    const due = !valid || (m.angleSig !== sig && w.t - m.lastAngleT >= 0.5) || w.t - m.lastAngleT >= 3;
    if (due && w.t - m.lastAngleT >= 0.25) {
      const spots = w.bomb.state === 'planted' ? this.angleSpotsPost : this.angleSpots;
      const a = likelyAngle(w, p, facing, w.memory[this.team], spots, { cone, maxLos: 12 });
      m.lastAngleT = w.t; m.angleSig = sig;
      if (!valid || (a && (!m.angleS || a.s > 1.5 * m.angleS))) { m.angle = a ? { x: a.x, y: a.y, z: a.z } : null; m.angleS = a ? a.s : 0; }
    }
    if (m.angle) return { at: m.angle };
    if (plan.holdYaw != null) return { yaw: plan.holdYaw, pitch: 0 };
    return null;
  }

  // ------------------------------------------------------------------ debug / thoughts
  debug(pid) {
    const m = this.minds.get(pid);
    if (!m) return null;
    const lookYaw = m.look && m.look.yaw != null ? m.look.yaw : m.look && m.look.at ? (() => { const p = this.w.byPid.get(pid); return Math.round(Math.atan2(m.look.at.y - p.y, m.look.at.x - p.x) * R2D); })() : null;
    return {
      intent: m.intent, intent_pick: m.intent, intent_probs: m.probs ? roundObj(m.probs) : null,
      scores: m.scores ? roundObj(m.scores) : null, role: m.role || null,
      move_target: m.goal ? { x: Math.round(m.goal.x), y: Math.round(m.goal.y), z: Math.round(m.goal.z ?? 0) } : null,
      look_yaw: lookYaw, survive: m.survive ?? null, nade: m.lastNade || null,
      stop: m.route ? { i: m.stop, place: m.route.stops[m.stop]?.place, release: m.route.stops[m.stop]?.release ?? null } : null,
    };
  }

  teamDebug() {
    const w = this.w, P = this.plan || {};
    return {
      brain: 'rules', plan: P.kind === 'T' ? { name: P.name, site: P.site, arrive: Math.round(P.arrive * 10) / 10, phase: P.phase }
        : P.kind === 'CT' ? { phase: P.phase, rotated: P.rotated, retake: P.retake ? { site: P.retake.site, go: P.retake.go, defuser: P.retake.defuser, save: !!P.retake.save, odds: P.retake.odds != null ? Math.round(P.retake.odds * 1000) / 1000 : null } : null } : null,
      win_prob: this.winProb(),
    };
  }

  // Heuristic round-win estimate from what the team knows: alive counts (scoreboard), own HP, known enemy
  // damage, bomb state and clock. Not learned; documented in docs/SIM.md.
  winProb() {
    const w = this.w, mem = w.memory[this.team];
    const mine = w.alive(this.team);
    const nE = mem.enemiesAlive;
    if (!mine.length) return 0;
    if (nE === 0 && w.bomb.state !== 'planted') return 1;
    let hpUs = 0; for (const q of mine) hpUs += q.hp;
    let hpThem = 0; for (const e of mem.enemies.values()) if (!e.dead) hpThem += w.knownEnemyHp(this.team, e.pid);
    let x = 0.85 * (mine.length - nE) + (hpUs - hpThem) / 250;
    const b = w.bombView(this.team);
    const sideT = this.team === 'T';
    if (b.state === 'planted') x += sideT ? 0.9 : -0.9;
    else if (w.timeLeft() < 25) x += sideT ? -0.8 : 0.8;
    return Math.round(sigmoid(x) * 1000) / 1000;
  }
}

function softmax(S) {
  let mx = -Infinity;
  for (const k in S) if (S[k] > mx) mx = S[k];
  const out = {}; let s = 0;
  for (const k in S) { const v = S[k] === -Infinity ? 0 : Math.exp(S[k] - mx); out[k] = v; s += v; }
  for (const k in out) out[k] /= s;
  return out;
}
function sampleKey(P, rng) {
  let u = rng(), last = null;
  for (const k in P) { last = k; if (u < P[k]) return k; u -= P[k]; }
  return last;
}
function argmaxKey(P) { let b = null; for (const k in P) if (b === null || P[k] > P[b]) b = k; return b; }
function roundObj(o) { const r = {}; for (const k in o) r[k] = o[k] === -Infinity ? null : Math.round(o[k] * 1000) / 1000; return r; }
