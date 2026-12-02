// Brain browser/Node API (docs/BRAIN.md, docs/CONTRACTS.md "Brain").
//
//   import { loadBrain } from './brain/index.js'
//   const brain = await loadBrain('data/brain/model.json')        // Node: loadBrain(null, { json })
//   const memory = brain.newTeamMemory('T')
//   memory.update(world, seenPairs, sounds)                       // every tick
//   const out = brain.decide(world, memory)                       // ~8 times per second
//   out.players[pid] = { intent: { hold: p, ... }, intent_pick, move: { dir_deg, speed, mode, cls, probs },
//                        look_yaw, look_probs, survive }
//   out.team = { win_prob, enemy_belief: Float32Array(64*64), enemy_belief_coarse: Float32Array(32*32) }
//
// Helpers for the simulator (same rules the model was trained with):
//   brain.computeSeenPairs(world, los, smokes), brain.footstepSounds(world), shotSound(player)

import { TeamMemory, computeSeenPairs, footstepSounds, shotSound, seen, isShotWeapon, K } from './knowledge.js';
import { computeFeatures, FC, F_OWN, F_EN, F_G } from './features.js';
import { BrainModel, softmax } from './model.js';

export { TeamMemory, computeSeenPairs, footstepSounds, shotSound, seen, computeFeatures, K, FC };

export async function loadBrain(url, opts = {}) {
  let doc = opts.json;
  if (!doc) {
    const f = opts.fetch || globalThis.fetch;
    const r = await f(url);
    if (!r.ok) throw new Error(`brain: cannot load ${url}: ${r.status}`);
    doc = await r.json();
  }
  return new Brain(doc);
}

function pickIndex(p, sample, rng) {
  if (!sample) {
    let b = 0;
    for (let i = 1; i < p.length; i++) if (p[i] > p[b]) b = i;
    return b;
  }
  let u = rng(), acc = 0;
  for (let i = 0; i < p.length; i++) { acc += p[i]; if (u < acc) return i; }
  return p.length - 1;
}

const wrapDeg = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

export class Brain {
  constructor(doc) {
    if (doc.feature_version !== FC.feature_version) {
      throw new Error(`brain: model feature_version ${doc.feature_version} != ${FC.feature_version}`);
    }
    const c = doc.config;
    if (c.f_own !== F_OWN || c.f_en !== F_EN || c.f_g !== F_G) throw new Error('brain: feature sizes do not match features.js');
    this.doc = doc;
    this.smoke = !!doc.smoke;
    this.config = c;
    this.vocab = doc.vocab;
    this.intents = doc.vocab.intents;
    this.weapons = doc.weapons;
    this.bounds = doc.constants.bounds;
    this.gridN = doc.constants.grid_n;
    this.gridOutN = doc.constants.grid_out_n;
    this.speedFrac = doc.constants.move_speed_frac;
    this.model = new BrainModel(doc);
  }

  newTeamMemory(side) { return new TeamMemory(side); }

  computeSeenPairs(world, los, smokes) { return computeSeenPairs(world, los, smokes); }

  footstepSounds(world) { return footstepSounds(world, this.weapons); }

  isShotWeapon(weaponId) { return isShotWeapon(weaponId, this.weapons); }

  features(world, memory, side) {
    const snap = typeof memory.snapshot === 'function' ? memory.snapshot() : memory;
    return computeFeatures(world, snap, side || snap.side, this.weapons, this.bounds);
  }

  // Raw logits for a feature set (used by the parity test).
  forward(feats) { return this.model.forward(feats); }

  // opts.sample: draw move / look / intent picks from the distributions (default: argmax);
  // opts.rng: () => [0, 1) (default Math.random); opts.raw: also return logits and features.
  decide(world, memory, opts = {}) {
    const snap = typeof memory.snapshot === 'function' ? memory.snapshot() : memory;
    const side = snap.side;
    const feats = computeFeatures(world, snap, side, this.weapons, this.bounds);
    const raw = this.model.forward(feats);
    const rng = opts.rng || Math.random;
    const sample = !!opts.sample;
    const byPid = new Map(world.players.map((p) => [p.pid, p]));
    const players = {};
    const nDir = this.doc.constants.n_move_dirs, nModes = this.vocab.move_modes.length, stop = this.doc.constants.n_move - 1;
    for (let s = 0; s < feats.ownPids.length; s++) {
      if (!feats.ownAlive[s]) continue;
      const pid = feats.ownPids[s];
      const pi = softmax(raw.intent[s]);
      const pm = softmax(raw.move[s]);
      const pl = softmax(raw.look[s]);
      const intent = {};
      this.intents.forEach((k, i) => { intent[k] = pi[i]; });
      const cls = pickIndex(pm, sample, rng);
      const lk = pickIndex(pl, sample, rng);
      let move;
      if (cls === stop) move = { dir_deg: null, speed: 0, mode: 'stop', cls };
      else {
        const mode = this.vocab.move_modes[cls % nModes];
        const w = this.weapons[String(byPid.get(pid).weapon_id)];
        const vmax = w ? w.max_speed : 250;
        move = { dir_deg: wrapDeg(Math.floor(cls / nModes) * 360 / nDir), speed: vmax * this.speedFrac[mode], mode, cls };
      }
      move.probs = Float32Array.from(pm);
      players[pid] = {
        intent, intent_pick: this.intents[pickIndex(pi, sample, rng)], move,
        look_yaw: wrapDeg(lk * this.vocab.look_bin_deg), look_probs: Float32Array.from(pl),
        survive: 1 / (1 + Math.exp(-raw.survive[s])),
      };
    }
    // enemy belief: softmax over the 32x32 grid, upsampled (nearest, mass-preserving) to 64x64
    const pg = softmax(raw.grid);
    const n = this.gridN, N = this.gridOutN, f = N / n;
    const coarse = Float32Array.from(pg);
    const fine = new Float32Array(N * N);
    for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
      fine[i * N + j] = pg[Math.floor(i / f) * n + Math.floor(j / f)] / (f * f);
    }
    const out = {
      side, t: world.t, smoke: this.smoke, players,
      team: { win_prob: 1 / (1 + Math.exp(-raw.win)), enemy_belief: fine, enemy_belief_coarse: coarse },
    };
    if (opts.raw) { out.raw = raw; out.features = feats; }
    return out;
  }
}
