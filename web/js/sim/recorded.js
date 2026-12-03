// Pros vs bots: one side of a round follows a real pro recording, the other side is played by bots
// (docs/PROS_VS_BOTS.md). Pure ES module, no DOM; browser and Node 22.
//
//   const rec = prepareRecording(replayJson, { extras })        // replay format v1 (+ optional pvb extras)
//   const pvb = new PvbRound(sim, rec, { botSide: 'CT', start: 20, brain: 'rules', seed: 1 })
//   await pvb.init()                                            // replays both sides up to `start`, then hands one side to bots
//   pvb.step(n); pvb.run({ until });  pvb.state(); pvb.result()
//
// Recorded side: positions, view, weapon, duck / walk / scope flags interpolated from the 16 Hz recording to the 64 Hz tick;
// hp / armor are start values (only the sim's damage changes them). Their grenades are thrown as real sim grenades at the
// recorded detonation points and times (released at the recorded throw). Their shots go through the simulator's
// ballistics (ballistics.js traceShot) as the ballistics replay of docs/SIM.md replays recorded pro shots: the recorded
// view at the fire tick, the weapon state rebuilt from the shooter's shot history, CS spread, the hitboxes of the
// lag-compensated players and the map (recordedShot below). They cannot react to the bots: the recording is fixed.
// Before `start` both sides follow the recording (hp, deaths and the bomb from the recording, no damage), so smokes,
// fires, the bomb and what each team knows (seen / heard, docs/BRAIN.md) at the hand-over are those of the real round.
// Drop-out: a pro whose recording ends while he is alive in the sim (in reality he was killed, or the round ended) leaves
// play (alive = false, `dropped`, a `dropout` event, no kill). Round end: CS rules with the bots needing to beat every pro
// themselves; if no pro is left in play and one dropped out, the round ends undecided (`dropout`, winner null).

import { Body } from './body.js';
import { makeRng } from './rng.js';
import { shotSound, isShotWeapon } from '../brain/knowledge.js';
import { NADE_ID } from './grenades.js';
import { parseUtility } from './world.js';
import { CT_ZONES } from './rulebrain.js';
import { traceShot, GunState, weaponMode, eyeHeight, HEAD_Z, CHEST_Z, CROUCH_DROP } from './ballistics.js';

export const PVB_STARTS = ['start', 't20', 't45', 'plant'];
export const START_LABEL = { start: 'round start', t20: '+20 s', t45: '+45 s', plant: '2 s after the plant' };
const NADE_WEAPONS = { smoke: [45], flash: [43], he: [44], molotov: [46, 48] };
// fallback release -> detonation times when no throw (weapon_fire of the grenade) is found: measured medians of
// weapon_fire -> detonation (train, 6 matches: flash / HE 1.72 s, molotov 1.81 s, smoke 3.06 s)
const FLIGHT_FALLBACK = { flash: 1.72, he: 1.72, molotov: 1.81, smoke: 3.06 };
const DEFAULT_KIT = {   // full_round_rifles scenario (used only when a recording has no inventory)
  T: { primary: 7, secondary: 4, knife: 59, utility: { smoke: 1, flash: 2, molotov: 1 } },
  CT: { primary: 16, secondary: 61, knife: 42, utility: { smoke: 1, flash: 1, molotov: 1, he: 1 } },
};
const EYE = 64, EYE_DUCK = 46;   // eye heights of the sim world (world.eye): grenade release points

const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ------------------------------------------------------------------ recordings
// doc: replay format v1. opts.extras: the entry of data/pvb/extras.json for this round (shipped replays), adding the
// exact fire angles and shooter state, kits and round_end_f. opts.duration: live round duration (index.json) if round_end_f is missing.
export function prepareRecording(doc, opts = {}) {
  const hz = doc.hz || 16;
  const ex = opts.extras || null;
  const raw = doc.events.slice();
  // attach the extras' fire angles in file order (extras are aligned with the fire events as exported)
  if (ex && ex.fire) {
    let k = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i].type !== 'fire') continue;
      const x = ex.fire[k++];
      if (x && raw[i].yaw == null) {
        raw[i] = { ...raw[i], yaw: x[0], pitch: x[1], spd: x[2], duck: x[3], sc: x[4], air: x[5] };
        if (x.length >= 9) Object.assign(raw[i], { dyaw: x[6], dpitch: x[7], walk: x[8] });
      }
    }
  }
  const events = raw.map((e) => ({ ...e, t: e.f / hz })).sort((a, b) => a.t - b.t);
  const tracks = new Map();
  for (const tr of doc.tracks) tracks.set(tr.pid, { ...tr, kit: tr.kit || (ex && ex.kits && ex.kits[String(tr.pid)]) || null });
  const n = doc.n;
  const endF = doc.round_end_f ?? (ex ? ex.round_end_f : null) ?? (opts.duration != null ? opts.duration * hz : Math.max(0, n - 1 - 3 * hz));
  const plantF = doc.plant_f !== undefined ? doc.plant_f : ex && ex.plant_f !== undefined ? ex.plant_f : null;
  const firstPlant = events.find((e) => e.type === 'plant');
  const rec = {
    id: doc.id || opts.id || `${doc.match_id}_r${String(doc.round_idx).padStart(2, '0')}`,
    match_id: doc.match_id, round_idx: doc.round_idx, start_tick: doc.start_tick ?? null, hz, n, places: doc.places || [], winner: doc.winner, reason: doc.reason,
    tracks, events, roundEndT: endF / hz,
    plantT: plantF != null ? plantF / hz : firstPlant ? firstPlant.t : null,
    deathT: new Map(), recEnd: new Map(), firesBy: new Map(), nades: [], bombEvents: [],
  };
  // deaths: the first kill event of a player, else the first frame he is not alive any more
  for (const [pid, tr] of tracks) {
    const k = events.find((e) => e.type === 'kill' && e.pid === pid);
    let t = k ? k.t : Infinity;
    if (!k) for (let i = 1; i < tr.flags.length; i++) if (!(tr.flags[i] & 1) && (tr.flags[i - 1] & 1)) { t = i / hz; break; }
    if (!(tr.flags[0] & 1) && !k) t = 0;
    rec.deathT.set(pid, t);
    rec.recEnd.set(pid, Math.min(t, rec.roundEndT));
    rec.firesBy.set(pid, events.filter((e) => e.type === 'fire' && e.pid === pid && e.t <= rec.roundEndT + 1e-6));
  }
  // grenades: detonation point / time and the throw (the thrower's weapon_fire of that grenade before the detonation)
  for (const e of events) {
    if (!['smoke', 'flash', 'he', 'molotov'].includes(e.type) || e.pid == null || e.x == null || e.t > rec.roundEndT + 1e-6) continue;
    const ids = NADE_WEAPONS[e.type];
    const fires = rec.firesBy.get(e.pid) || [];
    let rel = null;
    for (const f of fires) if (ids.includes(f.weapon) && f.t <= e.t + 1e-6 && f.t >= e.t - 8) rel = f;
    const weapon = rel ? rel.weapon : ids[0];
    rec.nades.push({ kind: e.type, pid: e.pid, x: e.x, y: e.y, z: e.z, tDet: e.t, tRel: rel ? rel.t : Math.max(0, e.t - FLIGHT_FALLBACK[e.type]), weapon, found: !!rel });
  }
  rec.nades.sort((a, b) => a.tRel - b.tRel);
  // bomb: pickups, voluntary drops, plants (with the plant start 3.125 s before), defuses (start from the kit)
  for (const e of events) {
    if (e.t > rec.roundEndT + 1e-6) continue;
    if (['bomb_pickup', 'bomb_drop', 'plant', 'defuse'].includes(e.type)) rec.bombEvents.push(e);
  }
  return rec;
}

// State of a recorded player at round time t (16 Hz, linear interpolation; yaw wraps; discrete fields from the frame).
export function sampleTrack(tr, t, hz = 16) {
  const n = tr.x.length, f = t * hz;
  const i = clamp(Math.floor(f), 0, n - 1), j = Math.min(n - 1, i + 1), a = clamp(f - i, 0, 1);
  const L = (arr) => arr[i] + (arr[j] - arr[i]) * a;
  const dyaw = wrap180(tr.yaw[j] - tr.yaw[i]);
  return {
    x: L(tr.x), y: L(tr.y), z: L(tr.z), yaw: wrap180(tr.yaw[i] + dyaw * a), pitch: L(tr.pitch),
    vx: (tr.x[j] - tr.x[i]) * hz, vy: (tr.y[j] - tr.y[i]) * hz, vz: (tr.z[j] - tr.z[i]) * hz,
    hp: tr.hp[i], armor: tr.armor[i], weapon: tr.weapon[i], flags: tr.flags[i], place: tr.place ? tr.place[i] : 0, frame: i,
  };
}

// Inventory at round time t: { helmet, ids } (null without kit data).
export function kitAt(tr, t, hz = 16) {
  if (!tr.kit || !tr.kit.length) return null;
  const f = t * hz;
  let cur = tr.kit[0];
  for (const k of tr.kit) { if (k[0] <= f + 1e-6) cur = k; else break; }
  return { helmet: !!cur[1], ids: cur[2] };
}

// The situation windows of a recording (docs/PROS_VS_BOTS.md): round start, +20 s, +45 s, 2 s after the plant,
// each only if the round is still running 1 s later. Horizon: 30 s from round start, 15 s otherwise.
export function windowStarts(rec) {
  const out = [];
  const add = (key, t) => { if (t != null && t < rec.roundEndT - 1) out.push({ key, t, horizon: key === 'start' ? 30 : 15 }); };
  add('start', 0); add('t20', 20); add('t45', 45);
  if (rec.plantT != null) add('plant', startTime(rec, 'plant'));
  return out;
}

// Start time of a window key; 2 s after the plant is rounded up to the 8 Hz frame grid of the metrics.
export function startTime(rec, key) {
  if (key === 'start') return 0;
  if (key === 't20') return 20;
  if (key === 't45') return 45;
  if (key === 'plant') return rec.plantT != null ? Math.ceil((rec.plantT + 2) * 8) / 8 : null;
  return null;
}

// ------------------------------------------------------------------ recorded shots (ballistics.js)
// A recorded gun shot is replayed exactly as the ballistics replay of docs/SIM.md "Ballistics validation"
// (tools/aim_ballistics.mjs) replays the pros' shots, so the recorded pros hit at the rate that replay predicts:
// - eye: the recorded feet at the fire tick + eyeHeight(duck_amount); view: the exact 64 Hz yaw / pitch of the fire tick;
// - weapon state (accuracy penalty, recoil index, aim punch): a rested GunState stepped tick by tick through the
//   shooter's previous shots of the same weapon within 2 s (gunAt), with the shot's mode and stance;
// - CS spread (inaccuracy from stance, speed, air and the fire penalty; weapons.vdata values), one trace per pellet;
// - the replay settings fitted on the train matches (aim.json `ballistics.replay`): the shot leaves at a uniform
//   sub-tick moment between the previous tick's view and this tick's view, with a Gaussian noise of `sigma` degrees and
//   `sigmaPos` units at the cone target's distance (what the 64 Hz record cannot show), and every other player is where he was `shift` s
//   (4 ticks) earlier (lag compensation);
// - the hitboxes of every living player but the shooter, and the map: a bullet stops at the first player or wall; a
//   pellet that meets a teammate is stopped by him and does no damage.
const GUN_CATS = new Set(['pistol', 'smg', 'rifle', 'sniper', 'shotgun', 'mg']);
export const HIST_TICKS = 128;          // shot history of the weapon state (cs2bot/stats/build_aim.py HIST_TICKS, 2 s)
const CONE_DEG = 10;                    // cone target: nearest enemy within 10 deg of the view (tools/aim_ballistics.mjs)
const D2R = Math.PI / 180, R2D = 180 / Math.PI, TICK = 1 / 64;
export const isGun = (weapons, id) => { const w = weapons[String(id)]; return !!w && GUN_CATS.has(w.category); };

// The replay settings (aim.json `ballistics.replay`, chosen by log-likelihood on the train matches by
// tools/aim_ballistics.mjs --fit); the defaults are those fitted values.
export function replaySettings(aim) {
  const r = (aim && aim.ballistics && aim.ballistics.replay) || {};
  return { subtick: r.subtick ?? true, sigma: r.sigma ?? 0.3, sigmaPos: r.sigmaPos ?? 4, lagTicks: Math.round((r.shift ?? 4 / 64) * 64) };
}

// 64 Hz tick of a recorded event (frames at `hz` since the round start).
export const fireTick = (e, hz = 16) => Math.round(e.f * 64 / hz);

// Ticks back to the shooter's previous shots of the same weapon (consecutive gun shots within HIST_TICKS, newest first;
// cs2bot/stats/build_aim.py `hist`). fires: his fire events in time order; i: the index of this shot.
export function shotHistory(fires, i, weapons, hz = 16) {
  const e = fires[i], tk = fireTick(e, hz), out = [];
  for (let j = i - 1; j >= 0; j--) {
    const f = fires[j];
    if (!isGun(weapons, f.weapon)) continue;          // grenade throws and knife swings are not gun shots
    if (f.weapon !== e.weapon || tk - fireTick(f, hz) > HIST_TICKS) break;
    out.push(tk - fireTick(f, hz));
  }
  return out;
}

// The weapon state of a shooter at a shot (tools/aim_ballistics.mjs gunAt): a rested GunState stepped through the
// history (ticks before this shot), firing at each earlier shot.
export function gunAt(w, wid, mode, ducking, hist) {
  const g = new GunState();
  let H = 0;
  for (const k of hist) if (k > H) H = k;
  const at = new Set(hist);
  for (let k = H; k >= 0; k--) {
    g.step(TICK, w, wid, mode, ducking);
    if (k > 0 && at.has(k)) g.fire(w, wid, mode, ducking);
  }
  return g;
}

// The cone target of a shot: the nearest enemy (head or chest reference point) within 10 deg of the view, and his
// distance from the eye (to the feet + 64), or null.
export function coneTarget(eye, yaw, pitch, players, isEnemy) {
  const y = yaw * D2R, p = pitch * D2R;
  const fx = Math.cos(p) * Math.cos(y), fy = Math.cos(p) * Math.sin(y), fz = -Math.sin(p);
  let best = null, ba = CONE_DEG;
  for (const q of players) {
    if (!q || q.alive === false || !isEnemy(q)) continue;
    const duck = q.duck != null ? q.duck : q.ducking ? 1 : 0;
    for (const hz of [HEAD_Z - CROUCH_DROP * duck, CHEST_Z - CROUCH_DROP * duck]) {
      const dx = q.x - eye.x, dy = q.y - eye.y, dz = q.z + hz - eye.z;
      const L = Math.hypot(dx, dy, dz) || 1;
      const a = Math.acos(clamp((fx * dx + fy * dy + fz * dz) / L, -1, 1)) * R2D;
      if (a <= ba) { ba = a; best = q; }
    }
  }
  return best ? { pid: best.pid, angle: ba, dist: Math.hypot(best.x - eye.x, best.y - eye.y, best.z + 64 - eye.z) } : null;
}

// The shot inputs of a recorded fire event: eye, view and its change over the tick, motion, weapon mode and state.
// e: the fire event (the exact 64 Hz fields yaw, pitch, dyaw, dpitch, spd, duck, sc, air, walk of the export; missing
// fields come from `pose`, the shooter's 16 Hz state); hist: shotHistory of the event.
export function fireInputs(e, weapons, hist, pose = null) {
  const w = weapons[String(e.weapon)];
  const duck = e.duck != null ? e.duck : pose && pose.ducking ? 1 : 0;
  const ducking = duck > 0.5;
  const scoped = e.sc != null ? !!e.sc : !!(pose && pose.scoped);
  const mode = weaponMode(w, e.weapon, scoped);
  const x = e.x ?? pose.x, y = e.y ?? pose.y, z = e.z ?? pose.z;
  return {
    weapon: w, weaponId: e.weapon, mode, ducking, exact: e.yaw != null,
    eye: { x, y, z: z + eyeHeight(duck) },
    yaw: e.yaw ?? pose.yaw, pitch: e.pitch ?? pose.pitch, dyaw: e.dyaw || 0, dpitch: e.dpitch || 0,
    motion: { speed: e.spd ?? (pose ? Math.hypot(pose.vx || 0, pose.vy || 0) : 0), walking: e.walk != null ? !!e.walk : !!(pose && pose.walking),
      grounded: e.air != null ? !e.air : !(pose && pose.grounded === false), ducking, scoped },
    gun: gunAt(w, e.weapon, mode, ducking, hist),
  };
}

// One recorded shot (all pellets) through ballistics.traceShot. s: fireInputs(...); players: every player who can stop
// the bullet, at his lag-compensated pose ({ pid, x, y, z, yaw, ducking | duck, alive }); isEnemy(player); rng: seeded;
// coneDist: the cone target's distance when the caller knows it (else the cone target among `players`). Returns { hits: [{ pid, hitgroup, dist, pellet }] (pellets that hit an enemy), blocked (pellets stopped by a
// teammate), end (distance at which the first pellet stopped), cone (the cone target or null), yaw, pitch (the view the
// shot left with, before the spread) }.
export function recordedShot(s, { players, isEnemy, rng, settings, shooter, los, coneDist }) {
  const cone = coneTarget(s.eye, s.yaw, s.pitch, players, isEnemy);
  const dRef = coneDist !== undefined ? coneDist : cone ? cone.dist : null;
  let yaw = s.yaw, pitch = s.pitch;
  if (settings.subtick) { const u = rng(); yaw -= s.dyaw * u; pitch -= s.dpitch * u; }
  const sig = Math.hypot(settings.sigma || 0, (settings.sigmaPos || 0) / Math.max(50, dRef || 1000) * R2D);
  if (sig > 0) { const cp = Math.max(0.2, Math.cos(s.pitch * D2R)); yaw += rng.normal(0, sig) / cp; pitch += rng.normal(0, sig); }
  const nb = Math.max(1, (s.weapon && s.weapon.num_bullets) || 1);
  const out = { hits: [], blocked: 0, end: null, cone, yaw, pitch };
  const byPid = new Map(players.map((q) => [q.pid, q]));
  for (let b = 0; b < nb; b++) {
    const o = { origin: s.eye, yaw, pitch, weaponId: s.weaponId, weapon: s.weapon, motion: s.motion, gun: s.gun, rng, shooter, players, los, wantWall: b === 0 };
    const r = traceShot(null, o);
    if (b === 0) out.end = o.result ? o.result.dist : null;
    if (!r) continue;
    if (isEnemy(byPid.get(r.pid))) out.hits.push({ pid: r.pid, hitgroup: r.hitgroup, dist: r.dist, pellet: b });
    else out.blocked++;
  }
  return out;
}

// ------------------------------------------------------------------ brain-like objects in world.brainList
class RecordedTeam {
  constructor(pvb, team) { this.pvb = pvb; this.team = team; this.kind = 'recorded'; this.pids = []; }
  control(pids) { this.pids = pids.slice().sort((a, b) => a - b); }
  tick() {}
  debug(pid) { return { intent: null, intent_pick: null, intent_probs: null, brain: 'recorded', recorded: true, rec_end: this.pvb.rec.recEnd.get(pid) }; }
  teamDebug() { return { brain: 'recorded', plan: null, win_prob: null }; }
}

// 'Stand still' baseline: the body holds the hand-over spot and view (it still reacts, aims and shoots at seen enemies).
class StillBrain {
  constructor(w, team, pids) {
    this.w = w; this.team = team; this.kind = 'still'; this.pids = pids.slice().sort((a, b) => a - b);
    this.spot = new Map();
    for (const pid of this.pids) { const p = w.byPid.get(pid); this.spot.set(pid, { x: p.x, y: p.y, z: p.z, yaw: p.yaw }); }
  }
  control(pids) { this.pids = pids.slice().sort((a, b) => a - b); }
  tick() {
    for (const pid of this.pids) {
      const b = this.w.bodies.get(pid), s = this.spot.get(pid);
      if (!b || !s) continue;
      b.cmd = { intent: 'hold', goal: { x: s.x, y: s.y, z: s.z }, mode: 'walk', look: { yaw: s.yaw, pitch: 0 }, dir: null, action: null, peek: null };
    }
  }
  debug() { return { intent: 'hold', intent_pick: 'hold', intent_probs: { hold: 1, peek: 0, push: 0, fall_back: 0, rotate: 0, plant: 0, defuse: 0 } }; }
  teamDebug() { return { brain: 'still', plan: null, win_prob: null }; }
}

// ------------------------------------------------------------------ the round
export class PvbRound {
  // opts: botSide 'T' | 'CT'; start (round time, s); brain 'rules' | 'learned' | 'still'; seed; replay (settings of the
  // recorded shots, default replaySettings(sim.ctx.aim))
  constructor(sim, rec, opts = {}) {
    this.sim = sim; this.rec = rec;
    this.botSide = opts.botSide || 'CT';
    this.proSide = this.botSide === 'T' ? 'CT' : 'T';
    this.start = opts.start ?? 0;
    this.brain = opts.brain || 'rules';
    this.seed = opts.seed ?? 1;
    this.replay = opts.replay || replaySettings(sim.ctx && sim.ctx.aim);
    this.frameEvery = opts.frameEvery ?? 8;          // 8 Hz frames for the metrics (positions, places, LOS for labels)
    this.yieldMs = opts.yieldMs ?? 0;                 // UI: yield to the event loop during the replay phase every yieldMs
    this.stale = opts.stale || null;                  // UI: () => true aborts init() (a newer run was started)
    this.rng = makeRng((this.seed * 2654435761) >>> 0).fork('pvb-shots');
    this.handedOver = false;
    this.frames = [];
    this.shots = [];             // resolved recorded shots after the hand-over
    this.dropouts = [];
    this.t0 = null;
  }

  // Build the round at t = 0 with both sides recorded, replay to `start`, hand one side to the bots.
  async init() {
    const sim = this.sim, rec = this.rec;
    if (this.brain === 'learned') await sim.loadModel();
    const sc = this._scenario();
    sim.teamBrain = { T: null, CT: null };
    sim.onBuild = (w) => this._attach(w);
    sim.loadScenario(sc, { seed: this.seed });
    sim.onBuild = null;
    const w = this.w;
    // replay phase: perception at 16 Hz (the rate of the brain's knowledge dataset, docs/BRAIN.md) instead of 32 Hz
    const pe = w.perceptionEvery;
    w.perceptionEvery = Math.max(pe, 4);
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let t0 = now();
    while (w.t < this.start - 1e-9 && !w.over) {
      sim.step(1);
      if (this.yieldMs && now() - t0 > this.yieldMs) {
        await new Promise((r) => setTimeout(r, 0));
        if (this.stale && this.stale()) return this;
        t0 = now();
      }
    }
    w.perceptionEvery = pe;
    await this._handOver();
    return this;
  }

  get world() { return this.w; }

  _scenario() {
    const rec = this.rec, sc = { version: 1, name: 'pvb_' + rec.id, t: 0, players: [] };
    // the sim's round clock must not cut the recording short: it runs at least to 0.5 s after the real round end. Live
    // time has no tactical pauses (pro rounds without a plant end by 115.0 s; longer rounds had a plant), so this only
    // matters for a round that ended just at the clock
    sc.round_time = rec.reason === 'time_ran_out' ? Math.max(1, rec.roundEndT) : Math.max(115, rec.roundEndT + 0.5);
    let carrier = null;
    for (const [pid, tr] of [...rec.tracks].sort((a, b) => a[0] - b[0])) {
      const s = sampleTrack(tr, 0, rec.hz);
      const kit = kitAt(tr, 0, rec.hz);
      if (s.flags & 16) carrier = pid;
      const wid = s.weapon && this.sim.ctx.weapons[String(s.weapon)] ? s.weapon : (tr.team === 'T' ? 59 : 42);
      sc.players.push({ pid, team: tr.team, name: `P${pid}`, x: s.x, y: s.y, z: s.z, yaw: s.yaw, hp: s.hp || 100, armor: s.armor,
        helmet: kit ? kit.helmet : s.armor > 0, weapon_id: wid, has_bomb: !!(s.flags & 16), has_defuser: !!(s.flags & 32),
        alive: !!(s.flags & 1) });
    }
    sc.bomb = carrier != null ? { state: 'carried', carrier } : { state: 'none' };
    return sc;
  }

  // called by Sim._build (index.js onBuild hook): every player is recorded until the hand-over
  _attach(w) {
    this.w = w;
    this.driver = { move: (p) => this._move(p), act: (p) => this._act(p) };
    for (const p of w.players) {
      p.driver = this.driver; p.recorded = true; p.brain = 'recorded';
      p.rec = { tr: this.rec.tracks.get(p.pid), fireIdx: 0 };
      w.bodies.delete(p.pid);
    }
    const T = new RecordedTeam(this, 'T'), CT = new RecordedTeam(this, 'CT');
    T.control(w.players.filter((p) => p.team === 'T').map((p) => p.pid));
    CT.control(w.players.filter((p) => p.team === 'CT').map((p) => p.pid));
    w.brainList = [T, CT];
    this.nadeIdx = 0; this.bombIdx = 0; this.pendingBomb = [];
    this.hist = new Array(32).fill(null);     // per-tick player poses for the lag-compensated recorded shots (32 ticks)
    // bomb events in the order they act: a plant starts plantTime before its event, a defuse its defuse time before
    this.bombQ = this.rec.bombEvents.map((e) => ({ e,
      tAt: e.type === 'plant' ? e.t - w.rules.plantTime : e.type === 'defuse' ? e.t - this._defuseTime(e, w) : e.t }))
      .sort((a, b) => a.tAt - b.tAt);
    w.damageFilter = () => this.handedOver;                // before the hand-over hp follows the recording
    w.endRule = (wd) => this._endRule(wd);
    w.hooks.push((wd) => this._hook(wd));
  }

  async _handOver() {
    const w = this.w, sim = this.sim;
    this.handedOver = true;
    this.t0 = w.t;
    const bots = w.players.filter((p) => p.team === this.botSide);
    for (const p of bots) {
      delete p.driver; p.recorded = false;
      if (!p.alive) continue;
      const q = w.nav.nearest(p.x, p.y, p.z, 300);
      if (q) { p.x = q.x; p.y = q.y; p.z = q.z; p.ai = q.ai; }
      p.vz = 0; p.grounded = true; p.planting = 0; p.defusing = 0;
      this._loadout(p);
      w.bodies.set(p.pid, new Body(w, p));
    }
    // the real round's hits before the hand-over (recorded hp is not simulated, so no hurt was emitted):
    //  - hit feedback of the real team: the damage it dealt to each enemy, in its team memory (known enemy HP)
    //  - every hit between the sides, for the events a new brain replays (decide.js RecentEvents: hurt_age and
    //    hurt_dmg3 describe the victim, so both sides); kept apart from world.events (not in the event log or exports)
    w.recHurts = [];
    for (const e of this.rec.events) {
      if (e.t > this.t0 || e.type !== 'hurt' || e.attacker == null || !(e.dmg > 0)) continue;
      const a = w.byPid.get(e.attacker), v = w.byPid.get(e.pid);
      if (!a || !v || v.team === a.team) continue;
      w.recHurts.push({ type: 'hurt', t: e.t, pid: v.pid, attacker: a.pid, dmg: e.dmg, rec: true });
      if (a.team !== this.botSide) continue;
      // [team-decisions] known enemy HP is read from the team memory (damage called before the hand-over)
      const me = w.memory[this.botSide].enemies.get(v.pid);
      if (me) me.dmg += e.dmg;
    }
    // mid-round take-over: the CT rule brain's zones follow where each CT stands (its role in the real round)
    if (this.botSide === 'CT' && this.start > 0) {
      const zones = bots.filter((p) => p.alive).sort((a, b) => a.pid - b.pid).map((p) => zoneOf(w, p));
      w.scenario.plan = { ...(w.scenario.plan || {}), CT: { zones } };
    }
    w.brainList = w.brainList.filter((b) => b.team !== this.botSide);
    if (this.brain === 'still') {
      const b = new StillBrain(w, this.botSide, bots.map((p) => p.pid));
      w.brainList.push(b);
      for (const p of bots) p.brain = 'still';
    } else {
      await sim.setBrain(this.botSide, this.brain, { keepRound: true });
    }
    this._frame();
  }

  _loadout(p) {
    const w = this.w, W = w.ctx.weapons, rec = this.rec;
    const tr = rec.tracks.get(p.pid);
    const kit = kitAt(tr, this.t0, rec.hz);
    const cat = (id) => (W[String(id)] ? W[String(id)].category : null);
    const held = sampleTrack(tr, this.t0, rec.hz).weapon;
    let primary = null, secondary = null, knife = null, util = null, helmet = p.armor > 0;
    if (kit) {
      const ids = kit.ids;
      const guns = ids.filter((id) => ['rifle', 'sniper', 'smg', 'shotgun', 'mg'].includes(cat(id)));
      primary = guns.includes(held) ? held : guns[0] ?? null;
      secondary = ids.find((id) => cat(id) === 'pistol') ?? null;
      knife = ids.find((id) => cat(id) === 'knife') ?? null;
      util = { smoke: 0, flash: 0, he: 0, molotov: 0 };
      for (const id of ids) {
        if (id === NADE_ID.smoke) util.smoke++; else if (id === NADE_ID.flash) util.flash++;
        else if (id === NADE_ID.he) util.he++; else if (id === NADE_ID.molotov || id === NADE_ID.incendiary) util.molotov++;
      }
      helmet = kit.helmet;
    } else {
      const d = DEFAULT_KIT[p.team];
      // most recent gun the real player held up to the hand-over, else the scenario default kit
      for (let f = Math.min(tr.weapon.length - 1, Math.floor(this.t0 * rec.hz)); f >= 0; f--) {
        const c = cat(tr.weapon[f]);
        if (c && c !== 'pistol' && ['rifle', 'sniper', 'smg', 'shotgun', 'mg'].includes(c)) { primary = tr.weapon[f]; break; }
      }
      if (!primary) primary = d.primary;
      secondary = d.secondary; knife = d.knife; util = d.utility;
    }
    if (primary == null && secondary == null) secondary = p.team === 'T' ? 4 : 61;
    const ammo = {};
    for (const id of [primary, secondary]) { const ww = W[String(id)]; if (id != null && ww) ammo[id] = { clip: ww.clip, reserve: ww.reserve }; }
    p.primary_id = primary ?? secondary;
    p.secondary_id = primary != null ? secondary : null;
    p.knife_id = knife ?? p.knife_id;
    p.weapon_id = p.primary_id;
    p.ammo = ammo;
    p.utility = parseUtility(util);
    p.helmet = !!helmet;
    p.scoped = false; p.reloading = false; p.throwing = null; p.next_fire = w.t;
  }

  // ---------------------------------------------------------------- recorded players (world.js driver hooks)
  _move(p) {
    const w = this.w, rec = this.rec, tr = p.rec.tr;
    if (this.handedOver && w.t >= rec.recEnd.get(p.pid) - 1e-9) { this._dropout(p); return; }
    if (!this.handedOver && w.t >= rec.deathT.get(p.pid) - 1e-9) { this._recordedDeath(p); return; }
    const s = sampleTrack(tr, w.t, rec.hz);
    if (!this.handedOver) { p.hp = Math.max(1, s.hp); p.armor = s.armor; }
    p.x = s.x; p.y = s.y; p.z = s.z; p.vx = s.vx; p.vy = s.vy; p.vz = s.vz;
    p.yaw = s.yaw; p.pitch = s.pitch;
    p.ducking = !!(s.flags & 8); p.walking = !!(s.flags & 128); p.scoped = !!(s.flags & 4);
    if (p.team === 'CT') p.has_defuser = !!(s.flags & 32);
    if (s.weapon && w.ctx.weapons[String(s.weapon)]) p.weapon_id = s.weapon;
    p.grounded = Math.abs(s.vz) < 60;
    if ((w.tick & 7) === 0 || p.ai == null) {    // nav area (place names), 8 Hz: the containing area, else the nearest
      const ai = w.nav.findArea(p.x, p.y, p.z, 64);
      if (ai >= 0) p.ai = ai; else { const q = w.nav.nearest(p.x, p.y, p.z, 250); if (q) p.ai = q.ai; }
    }
  }

  _act(p) {
    const w = this.w, list = this.rec.firesBy.get(p.pid) || [];
    const st = p.rec;
    while (st.fireIdx < list.length && list[st.fireIdx].t <= w.t + 1e-9) {
      const e = list[st.fireIdx++];
      if (e.t < w.t - 0.5) continue;     // events before the scenario start (never: the round is built at t = 0)
      this._fire(p, e, st.fireIdx - 1, list);
    }
    if (p.has_bomb) { w.bomb.x = p.x; w.bomb.y = p.y; w.bomb.z = p.z; }
  }

  _fire(p, e, i, list) {
    const w = this.w, W = w.ctx.weapons[String(e.weapon)];
    if (!W) return;
    if (W.category === 'grenade') { w.pendingSounds.push({ pid: p.pid, x: p.x, y: p.y, z: p.z, kind: 'throw' }); return; }
    if (!isGun(w.ctx.weapons, e.weapon)) return;        // knife swings are not modelled
    p.firing = true; p.stats.shots++;
    if (isShotWeapon(e.weapon, w.ctx.weapons)) w.pendingSounds.push(shotSound(p));
    w.emit({ type: 'fire', pid: p.pid, weapon: e.weapon, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) });
    let len = 1500, yaw = e.yaw ?? p.yaw;
    if (this.handedOver) {
      const s = fireInputs(e, w.ctx.weapons, shotHistory(list, i, w.ctx.weapons, this.rec.hz), p);
      // lag compensation: every other living player where he was `lagTicks` ticks ago (the pose stored at the end of
      // that tick by _hook)
      const lag = this.replay.lagTicks;
      const past = lag > 0 ? this.hist[(w.tick - lag) & 31] : null;
      const ok = past && past.tick === w.tick - lag;
      const players = [];
      for (const q of w.players) {
        if (!q.alive || q.pid === p.pid) continue;
        const h = ok ? past.pl.get(q.pid) : null;
        players.push(h && h.alive ? { pid: q.pid, team: q.team, x: h.x, y: h.y, z: h.z, yaw: h.yaw, ducking: h.ducking, alive: true }
          : { pid: q.pid, team: q.team, x: q.x, y: q.y, z: q.z, yaw: q.yaw, ducking: q.ducking, alive: true });
      }
      const r = recordedShot(s, { players, isEnemy: (q) => !!q && q.team !== p.team, rng: this.rng, settings: this.replay, shooter: p.pid, los: w.ctx.los });
      if (r.end != null) len = r.end;
      yaw = r.yaw;
      const shot = { t: w.t, shooter: p.pid, weapon: e.weapon, hits: [], blocked: r.blocked, exact: s.exact, cone: r.cone ? r.cone.pid : null };
      for (const h of r.hits) {
        const v = w.byPid.get(h.pid);
        if (!v || !v.alive) continue;
        shot.hits.push({ pid: h.pid, hitgroup: h.hitgroup, dist: Math.round(h.dist) });
        w.applyDamage(v, p, e.weapon, h.dist, h.hitgroup);
      }
      this.shots.push(shot);
      for (const hk of w.hooks) if (hk.onShot) hk.onShot(w, { shooter: p.pid, target: shot.hits.length ? shot.hits[0].pid : null, hit: shot.hits.length > 0, t: w.t, recorded: true });
    }
    w.fx.push({ kind: 'shot', x: p.x, y: p.y, yaw, len: Math.min(len, 2500), t: w.t, ttl: 0.12, team: p.team });
  }

  _recordedDeath(p) {
    const w = this.w;
    const k = this.rec.events.find((e) => e.type === 'kill' && e.pid === p.pid);
    p.alive = false; p.hp = 0; p.vx = 0; p.vy = 0; p.planting = 0; p.defusing = 0;
    w.emit({ type: 'kill', pid: p.pid, attacker: k ? k.attacker ?? null : null, weapon: k ? k.weapon ?? null : null, hs: !!(k && k.hs),
      x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z), rec: true });
    if (p.has_bomb) {   // the carrier died in the real round: the bomb drops where he died
      p.has_bomb = false;
      Object.assign(w.bomb, { state: 'dropped', x: p.x, y: p.y, z: p.z, carrier: null });
      w.emit({ type: 'bomb_drop', pid: p.pid, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z), rec: true });
    }
  }

  _dropout(p) {
    const w = this.w, rec = this.rec;
    const died = rec.deathT.get(p.pid) <= rec.roundEndT;
    p.alive = false; p.dropped = true; p.vx = 0; p.vy = 0; p.planting = 0; p.defusing = 0; p.flash = 0;
    if (w.bomb.defuser === p.pid) w.bomb.defuser = null;
    const ev = { type: 'dropout', pid: p.pid, team: p.team, hp: p.hp, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z),
      why: died ? 'killed_in_reality' : 'round_over' };
    this.dropouts.push({ ...ev, t: w.t });
    w.emit(ev);
    if (p.has_bomb) {
      p.has_bomb = false;
      Object.assign(w.bomb, { state: 'dropped', x: p.x, y: p.y, z: p.z, carrier: null });
      w.emit({ type: 'bomb_drop', pid: p.pid, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) });
    }
  }

  // ---------------------------------------------------------------- per tick: grenades, bomb, frames
  _hook(w) {
    const rec = this.rec;
    const pl = new Map();
    for (const p of w.players) pl.set(p.pid, { x: p.x, y: p.y, z: p.z, yaw: p.yaw, ducking: !!p.ducking, alive: p.alive });
    this.hist[w.tick & 31] = { tick: w.tick, pl };
    while (this.nadeIdx < rec.nades.length && rec.nades[this.nadeIdx].tRel <= w.t + 1e-9) this._throw(rec.nades[this.nadeIdx++]);
    while (this.bombIdx < this.bombQ.length && this.bombQ[this.bombIdx].tAt <= w.t + 1e-9) {
      const e = this.bombQ[this.bombIdx++].e;
      if (e.type === 'plant' || e.type === 'defuse') this.pendingBomb.push({ e, phase: 'start' });
      else this._bombEvent(e);
    }
    for (let i = 0; i < this.pendingBomb.length; i++) {
      const pb = this.pendingBomb[i];
      if (pb.phase === 'start') { this._bombStart(pb); pb.phase = 'run'; }
      if (pb.e.t <= w.t + 1e-9) { this._bombFinish(pb); this.pendingBomb.splice(i--, 1); }
      else if (pb.e.type === 'defuse' && pb.ok) this._defuseSound(pb);
    }
    if (this.handedOver && (w.tick % this.frameEvery) === 0) this._frame();
  }

  _throw(g) {
    const w = this.w, p = w.byPid.get(g.pid);
    if (!p || !p.alive || p.team == null) return;           // killed (or out of play) before the release
    if (!g.found) w.pendingSounds.push({ pid: p.pid, x: p.x, y: p.y, z: p.z, kind: 'throw' });
    if (g.kind === 'smoke') { w.pendingSmokes.push({ x: g.x, y: g.y, z: g.z, t_pop: g.tDet, by: p.pid, team: p.team }); return; }
    const id = g.kind === 'molotov' ? (p.team === 'CT' ? NADE_ID.incendiary : NADE_ID.molotov) : NADE_ID[g.kind];
    if (!w.nades || !Array.isArray(w.nades.pending)) return;
    // same flight fields as a bot throw (grenades.js _release): a ballistic arc from the pro's eye at the recorded
    // release to the recorded detonation point, so players can perceive it in the air like any other grenade
    const tDet = Math.max(g.tDet, w.t), ez = p.z + (p.ducking ? EYE_DUCK : EYE);
    w.nades.pending.push({ kind: g.kind, id, x: g.x, y: g.y, z: g.z, t_det: tDet, by: p.pid, team: p.team, why: 'recorded',
      rx: p.x, ry: p.y, rz: p.z, t_rel: w.t, T: Math.max(1 / 64, tDet - w.t), p0: [p.x, p.y, ez], pos: [p.x, p.y, ez], seen: new Map() });
    if (w.nades.log) w.nades.log.thrown.push({ kind: g.kind, team: p.team, t: w.t, by: p.pid, why: 'recorded' });
  }

  _defuseTime(e, w = this.w) {
    const tr = this.rec.tracks.get(e.pid);
    const f = tr ? Math.min(tr.flags.length - 1, Math.max(0, Math.floor(e.t * this.rec.hz) - 1)) : 0;
    const kit = tr ? !!(tr.flags[f] & 32) : false;
    return kit ? w.rules.defuseKit : w.rules.defuseNoKit;
  }

  // the recorded side acts on the bomb only when the sim state allows it (alive, has the bomb, near the bomb)
  _recordedActor(e) {
    const p = this.w.byPid.get(e.pid);
    if (!p || !p.alive || !p.recorded) return null;
    return p;
  }

  _bombEvent(e) {
    const w = this.w, b = w.bomb, p = this._recordedActor(e);
    if (!p) return;
    const tag = this.handedOver ? {} : { rec: true };
    if (e.type === 'bomb_pickup' && p.team === 'T') {
      if (b.state === 'carried' && b.carrier === p.pid) return;
      const near = b.state === 'dropped' && Math.hypot(b.x - p.x, b.y - p.y) < 150;
      if (!this.handedOver || near) {
        for (const q of w.players) q.has_bomb = q === p;
        Object.assign(b, { state: 'carried', carrier: p.pid, x: p.x, y: p.y, z: p.z });
        w.emit({ type: 'bomb_pickup', pid: p.pid, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z), ...tag });
      }
    } else if (e.type === 'bomb_drop' && p.has_bomb) {
      p.has_bomb = false;
      const x = this.handedOver ? p.x : e.x ?? p.x, y = this.handedOver ? p.y : e.y ?? p.y, z = this.handedOver ? p.z : e.z ?? p.z;
      Object.assign(b, { state: 'dropped', x, y, z, carrier: null });
      w.emit({ type: 'bomb_drop', pid: p.pid, x: Math.round(x), y: Math.round(y), z: Math.round(z), ...tag });
    }
  }

  _bombStart(pb) {
    const w = this.w, e = pb.e, b = w.bomb, p = this._recordedActor(e);
    pb.ok = false;
    if (!p) return;
    if (e.type === 'plant') {
      if (!p.has_bomb && this.handedOver) return;
      pb.ok = true; pb.p = p;
      p.planting = 1; p.plant_start = w.t;
      w.pendingSounds.push({ pid: p.pid, x: p.x, y: p.y, z: p.z, kind: 'plant' });
    } else if (e.type === 'defuse') {
      if (b.state !== 'planted' || (b.defuser != null && b.defuser !== p.pid)) return;
      if (Math.hypot(b.x - p.x, b.y - p.y) > 120 || Math.abs(b.z - p.z) > 80) return;
      pb.ok = true; pb.p = p; pb.lastSound = -1;
      p.defusing = 1; p.defuse_start = w.t; p.defuse_needed = e.t - w.t; b.defuser = p.pid;
    }
  }

  _defuseSound(pb) {
    const w = this.w, p = pb.p;
    if (!p.alive || !p.defusing) return;
    const s = Math.floor(w.t - p.defuse_start);
    if (s !== pb.lastSound) { pb.lastSound = s; w.pendingSounds.push({ pid: p.pid, x: p.x, y: p.y, z: p.z, kind: 'defuse' }); }
  }

  _bombFinish(pb) {
    const w = this.w, e = pb.e, b = w.bomb, p = pb.p;
    if (!pb.ok || !p || !p.alive) return;
    const tag = this.handedOver ? {} : { rec: true };
    if (e.type === 'plant') {
      p.planting = 0;
      if (!p.has_bomb && this.handedOver) return;
      p.has_bomb = false;
      const site = e.site || w.ctx.spots.plantSite(p.x, p.y, p.z) || 'A';
      const x = this.handedOver ? p.x : e.x ?? p.x, y = this.handedOver ? p.y : e.y ?? p.y, z = this.handedOver ? p.z : e.z ?? p.z;
      Object.assign(b, { state: 'planted', x, y, z, site, planted_t: w.t, carrier: null, defuser: null });
      for (const q of w.players) q.has_bomb = false;
      w.emit({ type: 'plant', pid: p.pid, x: Math.round(x), y: Math.round(y), z: Math.round(z), site, ...tag });
    } else if (e.type === 'defuse') {
      p.defusing = 0;
      if (b.state !== 'planted' || b.defuser !== p.pid) return;
      b.state = 'defused'; b.defuser = null;
      w.emit({ type: 'defuse', pid: p.pid, x: Math.round(b.x), y: Math.round(b.y), z: Math.round(b.z), site: b.site, ...tag });
      w._end('CT', 'bomb_defused');
    }
  }

  // ---------------------------------------------------------------- round end (world.js endRule hook)
  _endRule(w) {
    if (w.over || !this.handedOver) return;
    const planted = w.bomb.state === 'planted';
    const bots = w.players.filter((p) => p.team === this.botSide), pros = w.players.filter((p) => p.team === this.proSide);
    if (!planted && w.t >= w.rules.roundTime - 1e-9) return w._end('CT', 'time_ran_out');
    if (!bots.some((p) => p.alive)) {
      if (this.botSide === 'CT') return w._end('T', 'ct_killed');
      if (!planted) return w._end('CT', 't_killed');
    }
    if (!pros.some((p) => p.alive)) {
      if (pros.some((p) => p.dropped)) return w._end(null, 'dropout');
      if (this.proSide === 'CT') return w._end('T', 'ct_killed');
      if (!planted) return w._end('CT', 't_killed');
    }
  }

  // ---------------------------------------------------------------- 8 Hz frames (positions, places, LOS for the labels)
  _frame() {
    const w = this.w;
    const fr = { t: w.t, bomb: w.bomb.state === 'planted' ? [w.bomb.x, w.bomb.y] : null, pl: [] };
    const T = w.players.filter((p) => p.alive && p.team === 'T'), C = w.players.filter((p) => p.alive && p.team === 'CT');
    const los = new Set();
    for (const a of T) for (const c of C) {
      if (los.has(a.pid) && los.has(c.pid)) continue;
      if (w.los(a.x, a.y, a.z + 64, c.x, c.y, c.z + 64, true)) { los.add(a.pid); los.add(c.pid); }
    }
    for (const p of w.players) {
      fr.pl.push({ pid: p.pid, team: p.team, alive: p.alive, x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z), yaw: Math.round(p.yaw),
        los: los.has(p.pid), planting: !!p.planting, defusing: !!p.defusing,
        place: w.ctx.nav.areas[p.ai] ? w.ctx.nav.areas[p.ai].place : '' });
    }
    this.frames.push(fr);
  }

  // ---------------------------------------------------------------- running
  step(n = 1) { return this.sim.step(n); }
  run({ until = 'end', maxSeconds = 200, stop = null } = {}) {
    const w = this.w;
    const tEnd = until === 'end' ? w.t + maxSeconds : until;
    while (!w.over && w.t < tEnd - 1e-9) {
      this.sim.step(1);
      if (stop && stop(w)) break;
    }
    return this.result();
  }

  // Ghost of a replaced pro at round time t (where the real player was).
  ghost(pid, t = this.w.t) {
    const tr = this.rec.tracks.get(pid);
    if (!tr) return null;
    const dead = t >= this.rec.deathT.get(pid);
    const s = sampleTrack(tr, Math.min(t, dead ? this.rec.deathT.get(pid) : t), this.rec.hz);
    return { pid, team: tr.team, x: s.x, y: s.y, z: s.z, yaw: s.yaw, alive: !dead, hp: s.hp, place: this.rec.places[s.place] || '' };
  }

  // Outcome with the drop-out rule: bot / pro kills (sim kills between the sides after the hand-over), drop-outs.
  result() {
    const w = this.w;
    const kills = w.events.filter((e) => e.type === 'kill' && !e.rec && e.t >= this.t0 - 1e-9);
    const side = (pid) => (pid == null ? null : w.byPid.get(pid).team);
    const k = { bots: 0, pros: 0, other: 0 };
    for (const e of kills) {
      const a = side(e.attacker), v = side(e.pid);
      if (a === this.botSide && v === this.proSide) k.bots++;
      else if (a === this.proSide && v === this.botSide) k.pros++;
      else k.other++;
    }
    let outcome = null;
    if (w.over) outcome = w.winner == null ? 'undecided' : w.winner === this.botSide ? 'bots' : 'pros';
    return {
      id: this.rec.id, botSide: this.botSide, start: this.start, t0: this.t0, brain: this.brain, seed: this.seed,
      over: w.over, winner: w.winner, reason: w.reason, outcome, t_end: w.t,
      kills: k, dropouts: this.dropouts.map((d) => ({ pid: d.pid, t: Math.round(d.t * 100) / 100, why: d.why, hp: d.hp })),
      alive: { bots: w.players.filter((p) => p.team === this.botSide && p.alive).length, pros: w.players.filter((p) => p.team === this.proSide && p.alive).length },
      real: { winner: this.rec.winner, reason: this.rec.reason, end: this.rec.roundEndT },
    };
  }

  // sim.state() plus the pros-vs-bots layer: ghosts (with trails), drop-outs, bots
  state(opts = {}) {
    const st = this.sim.state(opts);
    const w = this.w, t = w.t;
    const trail = opts.trail ?? 6;
    const ghosts = [];
    for (const p of w.players) {
      if (p.team !== this.botSide) continue;
      const g = this.ghost(p.pid, t);
      if (!g) continue;
      const pts = [];
      const tEnd = Math.min(t, this.rec.deathT.get(p.pid));
      for (let s = Math.max(this.t0 ?? 0, tEnd - trail); s <= tEnd + 1e-9; s += 0.25) { const q = sampleTrack(this.rec.tracks.get(p.pid), s, this.rec.hz); pts.push([Math.round(q.x), Math.round(q.y)]); }
      ghosts.push({ ...g, trail: pts });
    }
    for (const sp of st.players) {
      const p = w.byPid.get(sp.pid);
      sp.dropped = !!p.dropped; sp.bot = p.team === this.botSide; sp.recorded = !!p.recorded;
    }
    st.pvb = { botSide: this.botSide, proSide: this.proSide, start: this.start, t0: this.t0, brain: this.brain, ghosts,
      dropouts: this.dropouts.slice(), result: w.over ? this.result() : null };
    return st;
  }
}

// CT zone (rulebrain CT_ZONES) of a player from his current place; places outside every zone take the zone of the nearest
// place anchor in it.
function zoneOf(w, p) {
  const place = w.ctx.nav.areas[p.ai] ? w.ctx.nav.areas[p.ai].place : '';
  const zones = CT_ZONES || {};
  for (const [z, places] of Object.entries(zones)) if (places.includes(place)) return z;
  const anchors = w.ctx.map.places || {};
  let best = 'Mid', bd = Infinity;
  for (const [z, places] of Object.entries(zones)) {
    for (const pl of places) {
      const a = anchors[pl];
      if (!a) continue;
      const d = Math.hypot(a[0] - p.x, a[1] - p.y);
      if (d < bd) { bd = d; best = z; }
    }
  }
  return best;
}
