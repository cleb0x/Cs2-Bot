// Simulator public API (docs/SIM.md "API"). Pure ES module: no DOM; runs in browsers and Node 22.
//
//   import { createSim } from './sim/index.js';
//   const sim = await createSim({ base: '' });                    // browser (paths relative to web/)
//   const sim = await createSim({ base: '/abs/web/', fetch: fileFetch });   // Node: inject a fetch over fs
//   sim.loadScenario(json, { seed: 1 })        // or: await sim.loadScenarioByName('full_round_rifles')
//   await sim.setBrain('T', 'learned')         // 'rules' (default) | 'learned' (loads data/brain/model.json once)
//   sim.step(n)                                // n ticks of 1/64 s; returns false once the round is over
//   sim.run({ until: 'end' | seconds })        // headless: run to the end (or for `until` seconds)
//   sim.advance(dtSeconds, { budgetMs })       // real-time driving for a UI (wall-clock budget per call)
//   sim.state({ belief: true })                // renderer-ready state + debug ("thoughts")
//   sim.on('event', cb)                        // world events in the replay vocabulary (+ round_end)
//   sim.summary()                              // { winner, reason, duration, plant_site, kills, ... }

import { loadLOS } from '../los.js';
import { NavMesh } from './nav.js';
import { makeMovement } from './movement.js';
import { makeCombat } from './combat.js';
import { buildSpots } from './spots.js';
import { World, DT, TICK_HZ } from './world.js';
import { Body, makeHumanModel } from './body.js';
import { makeAimModel } from './aim.js';
import { RuleBrain } from './rulebrain.js';
import { LearnedBrain } from './learnedbrain.js';
import { makeDuel, arrivalSampler } from './tactics.js';
import { makeBelief } from './belief.js';
import { K as KNOWLEDGE } from '../brain/knowledge.js';
import { attachRoundEconomy } from './economy.js';   // [economy hook]
import { makeGait } from './gait.js';
import { makeCtPlans } from './ctplan.js';   // [ct-plans]
import { prepareTPlans } from './tplan.js';   // [t-plans]
import { makePostplant } from './postplant.js';   // [postplant]

export { DT, TICK_HZ };
export const BRAINS = ['rules', 'learned'];

const FILES = {
  map: 'assets/de_dust2/map.json', nav: 'assets/de_dust2/nav.json', geometry: 'assets/de_dust2/geometry.bin',
  weapons: 'assets/weapons.json', constants: 'assets/constants.json',
  combat: 'data/stats/combat.json', heatmaps: 'data/stats/heatmaps.json',
  model: 'data/brain/model.json', scenarios: 'data/scenarios/', proRef: 'data/sim/pro_reference.json',
  utility: 'data/stats/utility.json', aim: 'data/stats/aim.json',
  economy: 'data/stats/economy.json',   // [economy hook]
  decisions: 'data/brain/decisions.json', retake: 'data/stats/retake.json',
  movement: 'data/stats/movement.json',
  ctplans: 'data/stats/ctplans.json',   // [ct-plans]
  tplans: 'data/stats/tplans.json',   // [t-plans]
  postplant: 'data/stats/postplant.json',   // [postplant]
};

// Build a fetch-like function from an injected file reader (Node): readFile(path) -> Promise<Buffer|Uint8Array>.
export function makeFileFetch(readFile) {
  return async (url) => {
    try {
      const buf = await readFile(url);
      const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      return {
        ok: true, status: 200,
        json: async () => JSON.parse(new TextDecoder().decode(u8)),
        text: async () => new TextDecoder().decode(u8),
        arrayBuffer: async () => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength),
      };
    } catch (e) { return { ok: false, status: 404, json: async () => { throw e; }, arrayBuffer: async () => { throw e; } }; }
  };
}

// Load every shared asset once. Returns the context shared by all worlds of a Sim.
export async function loadContext(opts = {}) {
  const base = opts.base ?? '';
  // wrap the global fetch: calling it as a method of another object throws 'Illegal invocation' in browsers
  const f = opts.fetch || ((...a) => globalThis.fetch(...a));
  const getJSON = async (k) => {
    if (opts[k]) return opts[k];
    const r = await f(base + FILES[k]);
    if (!r.ok) throw new Error(`sim: cannot load ${base + FILES[k]} (${r.status})`);
    return r.json();
  };
  const [map, navJson, weapons, constants, combat, heatmaps, aim, ctplans] = await Promise.all(
    ['map', 'nav', 'weapons', 'constants', 'combat', 'heatmaps', 'aim', 'ctplans'].map(getJSON));
  // optional: pro round outcomes (tools/sim_pro_reference.py); the T plan times its execute with the plant times
  let proRef = opts.proRef ?? null;
  if (!proRef) { try { const r = await f(base + FILES.proRef); if (r.ok) proRef = await r.json(); } catch { proRef = null; } }
  // optional: measured pro grenade usage and rules (cs2bot/stats/build_utility.py); without it the grenade rules
  // fall back to the same numbers and the rule brain throws no flashes, HE or molotovs
  let utility = opts.utility ?? null;
  if (!utility) { try { const r = await f(base + FILES.utility); if (r.ok) utility = await r.json(); } catch { utility = null; } }
  // [economy hook] optional: measured pro buys, drops and pickups (cs2bot/stats/build_economy.py); without it a match
  // buys nothing beyond the kept weapons and nobody picks up a gun
  let economy = opts.economy ?? null;
  if (!economy) { try { const r = await f(base + FILES.economy); if (r.ok) economy = await r.json(); } catch { economy = null; } }
  // [team-decisions] optional: the measured intent model (cs2bot/brain/decisions.py); without it the rule brain
  // follows its plan's intents only
  let decisions = opts.decisions ?? null;
  if (!decisions) { try { const r = await f(base + FILES.decisions); if (r.ok) decisions = await r.json(); } catch { decisions = null; } }
  // [team-decisions] optional: the measured CT save-or-retake choice (cs2bot/stats/build_retake.py)
  let retake = opts.retake ?? null;
  if (!retake) { try { const r = await f(base + FILES.retake); if (r.ok) retake = await r.json(); } catch { retake = null; } }
  // optional: measured pro movement (cs2bot/stats/build_movement.py); without it the bodies keep the brain's modes
  let movement = opts.movement ?? null;
  if (!movement && opts.movement !== false) { try { const r = await f(base + FILES.movement); if (r.ok) movement = await r.json(); } catch { movement = null; } }
  let los = opts.los;
  if (!los) {
    const r = await f(base + FILES.geometry);
    if (!r.ok) throw new Error(`sim: cannot load ${base + FILES.geometry}`);
    los = await loadLOS(null, { buffer: await r.arrayBuffer() });
  }
  const nav = new NavMesh(navJson);
  nav.computeReach([...map.spawns.T, ...map.spawns.CT]);
  const ctx = {
    base, fetch: f, map, nav, los, weapons, constants, combat, heatmaps,
    cb: makeCombat(weapons, combat), mv: makeMovement(constants, combat),
    duel: makeDuel(combat), arrival: arrivalSampler(combat.times), human: makeHumanModel(combat),
    aim, aimModel: makeAimModel(aim),
    knowledge: KNOWLEDGE, brainModel: opts.brainModel || null, proRef, utility, decisions, retake, economy,
    movement: movement || null, gait: makeGait(movement),
  };
  ctx.spots = buildSpots({ nav, map, heatmaps });
  // [ct-plans] the CT plan layer and the throw choices measured from pro rounds (cs2bot/stats/build_ctplans.py)
  ctx.ctplans = makeCtPlans(ctplans, nav);
  ctx.belief = makeBelief(ctx.spots, nav);
  // [t-plans] the T plan library copied from pro rounds (cs2bot/stats/build_tplans.py); the rule brain's T side needs it
  ctx.tplans = prepareTPlans(await getJSON('tplans'), ctx);
  // [postplant] the post-plant, retake and defuse layer measured from pro rounds (cs2bot/stats/build_postplant.py); the
  // rule brain needs it after the plant
  ctx.postplant = makePostplant(await getJSON('postplant'));
  return ctx;
}

export async function createSim(opts = {}) {
  const ctx = opts.ctx || await loadContext(opts);
  return new Sim(ctx, opts);
}

export class Sim {
  constructor(ctx, opts = {}) {
    this.ctx = ctx;
    this.opts = opts;
    this.teamBrain = { T: null, CT: null };      // explicit setBrain() choice (overrides the scenario)
    this.listeners = { event: [], tick: [], round_end: [] };
    this.world = null;
    this.scenario = null;
    this.seed = opts.seed ?? 1;
    this._acc = 0;
    this.onBuild = opts.onBuild || null;           // hook: onBuild(world, sim) after every round build (recorded.js)
  }

  // ---------------------------------------------------------------- scenarios
  async listScenarios() {
    const r = await this.ctx.fetch(this.ctx.base + FILES.scenarios + 'index.json');
    if (!r.ok) throw new Error('sim: no scenario index');
    return r.json();
  }

  async loadScenarioByName(name, o = {}) {
    const idx = await this.listScenarios();
    const e = (idx.scenarios || idx).find((s) => s.name === name);
    if (!e) throw new Error(`sim: unknown scenario ${name}`);
    const r = await this.ctx.fetch(this.ctx.base + FILES.scenarios + e.file);
    return this.loadScenario(await r.json(), o);
  }

  loadScenario(json, o = {}) {
    validateScenario(json);
    this.scenario = json;
    if (o.seed != null) this.seed = o.seed;
    const needLearned = this._brainKinds(json).has('learned');
    if (needLearned && !this.ctx.brainModel) throw new Error("sim: the scenario uses the learned brain; call `await sim.setBrain(team, 'learned')` (or sim.loadModel()) first");
    this._build();
    return this;
  }

  reset(seed) { if (seed != null) this.seed = seed; if (this.scenario) this._build(); return this; }

  _brainKinds(sc) {
    const kinds = new Set();
    for (const p of sc.players) kinds.add(this._brainFor(sc, p));
    return kinds;
  }

  _brainFor(sc, p) {
    if (this.teamBrain[p.team]) return this.teamBrain[p.team];
    if (p.brain) return p.brain;
    if (sc.brains && sc.brains[p.team]) return sc.brains[p.team];
    return 'rules';
  }

  _build() {
    const sc = this.scenario;
    const w = new World(this.ctx, sc, { seed: this.seed, perceptionEvery: this.opts.perceptionEvery });
    this.world = w;
    for (const p of w.players) w.bodies.set(p.pid, new Body(w, p));
    // brains: one instance per (team, kind); players are assigned by their resolved brain
    const groups = new Map();
    for (const p of w.players) {
      const spec = sc.players.find((q) => q.pid === p.pid);
      const kind = this._brainFor(sc, spec);
      p.brain = kind;
      const key = p.team + ':' + kind;
      if (!groups.has(key)) groups.set(key, { team: p.team, kind, pids: [] });
      groups.get(key).pids.push(p.pid);
    }
    w.brainList = [];
    for (const g of groups.values()) {
      const b = g.kind === 'learned'
        ? new LearnedBrain(w, g.team, this.ctx.brainModel, this.opts.learned || {})
        : new RuleBrain(w, g.team, this.opts.rules || {});
      b.control(g.pids);
      w.brainList.push(b);
    }
    w.brainList.sort((a, b) => (a.team === b.team ? 0 : a.team === 'T' ? -1 : 1) || (a.kind < b.kind ? -1 : 1));
    // [economy hook] ground weapons and measured pickups (economy.js); saves are the brain's team decisions (retake.json)
    if (this.ctx.economy && this.opts.economy !== false) attachRoundEconomy(w, this.ctx);
    w.on((ev) => {
      for (const f of this.listeners.event) f(ev);
      if (ev.type === 'round_end') for (const f of this.listeners.round_end) f(ev);
    });
    if (this.onBuild) this.onBuild(w, this);
  }

  async loadModel() {
    if (this.ctx.brainModel) return this.ctx.brainModel;
    const { loadBrain } = await import('../brain/index.js');
    this.ctx.brainModel = await loadBrain(this.ctx.base + FILES.model, { fetch: this.ctx.fetch });
    return this.ctx.brainModel;
  }

  // Choose the brain of a team ('rules' | 'learned'). Rebuilds the current round from the scenario
  // (same seed) unless opts.keepRound is set, in which case only that team's brain is replaced mid-round.
  async setBrain(team, kind, opts = {}) {
    if (!BRAINS.includes(kind)) throw new Error(`sim: unknown brain ${kind}`);
    if (team !== 'T' && team !== 'CT') throw new Error(`sim: unknown team ${team}`);
    if (kind === 'learned') await this.loadModel();
    this.teamBrain[team] = kind;
    if (!this.world) return this;
    if (opts.keepRound) {
      const w = this.world;
      w.brainList = w.brainList.filter((b) => b.team !== team);
      const pids = w.players.filter((p) => p.team === team).map((p) => p.pid);
      const b = kind === 'learned' ? new LearnedBrain(w, team, this.ctx.brainModel, this.opts.learned || {}) : new RuleBrain(w, team, this.opts.rules || {});
      b.control(pids);
      for (const pid of pids) w.byPid.get(pid).brain = kind;
      w.brainList.push(b);
    } else this._build();
    return this;
  }

  // ---------------------------------------------------------------- running
  step(n = 1) {
    const w = this.world;
    if (!w) throw new Error('sim: no scenario loaded');
    let k = 0;
    for (; k < n && !w.over; k++) {
      w.step();
      for (const f of this.listeners.tick) f(w);
    }
    return !w.over;
  }

  run({ until = 'end', maxSeconds = 200 } = {}) {
    const w = this.world;
    const tEnd = until === 'end' ? w.t0 + maxSeconds : w.t + until;
    while (!w.over && w.t < tEnd - 1e-9) this.step(1);
    return this.summary();
  }

  // Advance by dtSeconds of game time (x speed handled by the caller), but stop when `budgetMs` of wall clock
  // is used (the learned brain costs ~12-17 ms per decision). Returns the number of ticks done.
  advance(dtSeconds, { budgetMs = 12, now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) } = {}) {
    const w = this.world;
    if (!w || w.over) return 0;
    this._acc += dtSeconds * TICK_HZ;
    const t0 = now();
    let done = 0;
    while (this._acc >= 1 && !w.over) {
      this.step(1); this._acc -= 1; done++;
      if (now() - t0 > budgetMs) { this._acc = Math.min(this._acc, 2); break; }
    }
    return done;
  }

  on(type, cb) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(cb);
    return () => { this.listeners[type] = this.listeners[type].filter((f) => f !== cb); };
  }

  // ---------------------------------------------------------------- outputs
  summary() {
    const w = this.world;
    const plant = w.events.find((e) => e.type === 'plant');
    const kills = w.events.filter((e) => e.type === 'kill');
    return {
      scenario: this.scenario.name, seed: this.seed, over: w.over, winner: w.winner, reason: w.reason,
      duration: Math.round(((w.endT ?? w.t) - w.t0) * 1000) / 1000, t_end: Math.round((w.endT ?? w.t) * 1000) / 1000,
      plant_site: plant ? plant.site : null, plant_t: plant ? plant.t : null,
      kills: kills.length, alive: { T: w.alive('T').length, CT: w.alive('CT').length },
      brains: Object.fromEntries(['T', 'CT'].map((t) => [t, [...new Set(w.players.filter((p) => p.team === t).map((p) => p.brain))].join('+')])),
    };
  }

  state(opts = {}) {
    const w = this.world;
    if (!w) return null;
    const ctx = this.ctx;
    const players = w.players.map((p) => {
      const wpn = ctx.cb.weapon(p.weapon_id);
      const a = p.ammo[p.weapon_id] || { clip: 0, reserve: 0 };
      const flags = (p.alive ? 1 : 0) | (p.firing ? 2 : 0) | (p.scoped ? 4 : 0) | (p.ducking ? 8 : 0) | (p.has_bomb ? 16 : 0) |
        (p.has_defuser ? 32 : 0) | (p.flash > 0 ? 64 : 0) | (p.walking ? 128 : 0) | (p.reloading ? 256 : 0);
      return {
        pid: p.pid, team: p.team, name: p.name, label: 'P' + p.pid, x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch,
        vx: p.vx, vy: p.vy, hp: p.hp, armor: p.armor, helmet: p.helmet, alive: p.alive,
        weapon: wpn ? wpn.name : '', weapon_id: p.weapon_id, flags, has_bomb: p.has_bomb, has_defuser: p.has_defuser,
        clip: a.clip, reserve: a.reserve, reloading: p.reloading, planting: !!p.planting, defusing: !!p.defusing,
        flash: Math.round(p.flash * 100) / 100, utility: { ...p.utility }, throwing: p.throwing ? p.throwing.kind : null,
        brain: p.brain, place: ctx.nav.areas[p.ai] ? ctx.nav.areas[p.ai].place : '', stats: { ...p.stats },
      };
    });
    const smokes = w.smokes.map((s) => ({ x: s.x, y: s.y, z: s.z, r: 144, t_left: Math.max(0, s.t_end - w.t) }));
    const { molotovs, flashes, projectiles } = w.nades.renderState();
    const b = w.bomb;
    const def = b.defuser != null ? w.byPid.get(b.defuser) : null;
    const carrier = w.players.find((p) => p.planting);
    const bomb = {
      state: b.state, x: b.x, y: b.y, z: b.z, site: b.site, planted_t: b.planted_t, carrier: b.carrier,
      time_left: b.state === 'planted' ? Math.max(0, b.planted_t + w.rules.c4Timer - w.t) : null,
      defuser: b.defuser, defuse_progress: def && def.defusing ? Math.min(1, (w.t - def.defuse_start) / def.defuse_needed) : null,
      plant_progress: carrier ? Math.min(1, (w.t - carrier.plant_start) / w.rules.plantTime) : null,
    };
    const events = w.fx.filter((e) => w.t - e.t < e.ttl).map((e) => ({ ...e, age: w.t - e.t }));
    const paths = [];
    const dbgPlayers = {};
    for (const p of w.players) {
      if (!p.alive) continue;
      const body = w.bodies.get(p.pid);
      const brain = w.brainList.find((q) => q.pids.includes(p.pid));
      const bd = brain ? brain.debug(p.pid) : null;
      const bdy = body ? body.debug() : null;
      if (bdy && bdy.path && bdy.path.length > 1 && opts.paths !== false) {
        paths.push({ pts: [[Math.round(p.x), Math.round(p.y)], ...bdy.path.slice(1)], team: p.team, width: 1.5, alpha: 0.55, dash: [5, 4], pid: p.pid });
      }
      const heard = w.heard.get(p.pid);
      dbgPlayers[p.pid] = {
        ...(bd || {}), path: bdy ? bdy.path : null, body: bdy,
        sees: [...(w.sees.get(p.pid) || [])].sort((a, c) => a - c),
        heard: heard ? [...heard.entries()].filter(([, t]) => w.t - t < 1).map(([pid]) => pid).sort((a, c) => a - c) : [],
        brain: p.brain,
      };
    }
    const teams = {};
    for (const team of ['T', 'CT']) {
      const brains = w.brainList.filter((q) => q.team === team);
      const main = brains[0];
      const td = main ? main.teamDebug() : {};
      let belief = td.enemy_belief || null;
      if (opts.belief && !belief) belief = ctx.belief(w, team);
      if (!opts.belief) belief = null;
      const mem = w.memory[team].snapshot();
      teams[team] = { ...td, enemy_belief: belief, memory: mem, brains: brains.map((q) => q.kind), alive: w.alive(team).length };
    }
    const losLines = opts.sightLines ? w.seenPairs.map(([o, e]) => {
      const a = w.byPid.get(o), c = w.byPid.get(e);
      return [[a.x, a.y], [c.x, c.y], a.team === 'T' ? '#e8a33d' : '#5aa0e6'];
    }) : undefined;
    return {
      t: w.t, tick: w.tick, time_left: w.timeLeft(), round_time: w.rules.roundTime, over: w.over, winner: w.winner, reason: w.reason,
      players, smokes, molotovs, flashes, projectiles, bomb, events,
      overlays: { paths, ...(losLines ? { losLines } : {}) },
      debug: { players: dbgPlayers, teams },
    };
  }

  // full event log (replay vocabulary + round_end)
  events() { return this.world ? this.world.events.slice() : []; }
}

// ---------------------------------------------------------------- scenario schema (docs/SIM.md)
export function validateScenario(sc) {
  const err = (m) => { throw new Error('scenario: ' + m); };
  if (!sc || typeof sc !== 'object') err('not an object');
  if (!Array.isArray(sc.players) || !sc.players.length) err('players[] required');
  const pids = new Set();
  for (const p of sc.players) {
    if (!Number.isInteger(p.pid) || p.pid < 0 || p.pid > 63) err(`bad pid ${p.pid}`);
    if (pids.has(p.pid)) err(`duplicate pid ${p.pid}`);
    pids.add(p.pid);
    if (p.team !== 'T' && p.team !== 'CT') err(`player ${p.pid}: team must be T or CT`);
    if (p.spawn !== 'random' && (typeof p.x !== 'number' || typeof p.y !== 'number')) err(`player ${p.pid}: x, y required (or spawn: "random")`);
    if (p.weapon_id == null) err(`player ${p.pid}: weapon_id required`);
    if (p.brain && !BRAINS.includes(p.brain)) err(`player ${p.pid}: brain must be one of ${BRAINS}`);
  }
  if (!sc.players.some((p) => p.team === 'T') || !sc.players.some((p) => p.team === 'CT')) err('both teams need at least one player');
  const b = sc.bomb;
  if (b && !['none', 'carried', 'dropped', 'planted'].includes(b.state)) err(`bomb.state ${b.state}`);
  if (b && (b.state === 'planted' || b.state === 'dropped') && (typeof b.x !== 'number' || typeof b.y !== 'number')) err('bomb x, y required');
  return true;
}
