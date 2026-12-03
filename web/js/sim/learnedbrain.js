// Adapter around the learned brain (web/js/brain, docs/BRAIN.md): brain.decide() every 8 ticks (8 Hz) per team,
// staggered (T on ticks = 0 mod 8, CT on ticks = 4 mod 8) so that at most one ~12-17 ms forward runs per tick.
// Mapping to the body: move { dir_deg, mode } -> direct wish direction (the nav mesh slides it along walls),
// look_yaw -> crosshair placement, intent_pick 'plant' -> the plant when in a plant zone, 'defuse' -> walk to the planted
// bomb and defuse within the world's defuse range.
// Shooting is the body's engagement layer (same as for the rule brain). The shipped model.json is a
// SMOKE-TEST model (brain.smoke === true): weak decisions are expected until the real training run.

import { R2D } from './geom.js';
import { inDefuseRange } from './world.js';

export class LearnedBrain {
  constructor(world, team, model, opts = {}) {
    this.w = world; this.team = team; this.kind = 'learned';
    this.model = model;
    this.smoke = !!model.smoke;
    this.rng = world.rng[team].fork('learned');
    this.every = opts.every ?? 8;
    this.offset = opts.offset ?? (team === 'T' ? 0 : Math.floor(this.every / 2));
    this.sample = opts.sample !== false;
    this.last = null;
    this.pids = [];
    this.ms = { n: 0, total: 0, max: 0 };
    this.lastByPid = new Map();
  }

  control(pids) { this.pids = pids.slice().sort((a, b) => a - b); }

  tick(world, team) {
    const w = this.w;
    if (this.last && (w.tick - this.offset) % this.every !== 0) return;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // the model reads the world through the team's view of it: the bomb as the team can know it (world.bombView; the
    // features mask the rest anyway), its own players and its memory (docs/BRAIN.md features)
    if (!this.view || this.view.__w !== w) this.view = Object.create(w, { __w: { value: w } });
    this.view.bomb = w.bombView(this.team);
    const out = this.model.decide(this.view, w.memory[this.team], { sample: this.sample, rng: this.rng });
    const dt = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    this.ms.n++; this.ms.total += dt; this.ms.max = Math.max(this.ms.max, dt);
    this.last = out;
    for (const pid of this.pids) {
      const p = w.byPid.get(pid);
      const d = out.players[pid];
      const body = w.bodies.get(pid);
      if (!p || !p.alive || !d || !body) continue;
      this.lastByPid.set(pid, d);
      body.cmd = this._command(p, d);
    }
  }

  _command(p, d) {
    const w = this.w;
    const cat = w.cb.category(p.weapon_id);
    const cmd = { intent: d.intent_pick, goal: null, mode: 'run', look: { yaw: d.look_yaw, pitch: 0 }, dir: null, action: null, peek: null, scope: cat === 'sniper' };
    if (d.move && d.move.dir_deg != null) cmd.dir = { deg: d.move.dir_deg, mode: d.move.mode };
    else cmd.dir = null;
    if (d.move) cmd.mode = d.move.mode === 'stop' ? 'run' : d.move.mode;
    if (d.intent_pick === 'plant' && p.has_bomb && w.ctx.spots.plantSite(p.x, p.y, p.z)) { cmd.action = 'plant'; cmd.dir = null; }
    // 'defuse' (the label: a CT within 120 u of the planted bomb holding use, docs/BRAIN.md): walk to the bomb and hold use
    // once the body is within the world's defuse range (world.js inDefuseRange, shared by the world and the body; the
    // former 62 u check here against the body's 50 u left the CT standing between the two)
    const bomb = w.bombView(this.team);
    if (d.intent_pick === 'defuse' && p.team === 'CT' && bomb.state === 'planted') {
      cmd.action = 'defuse'; cmd.dir = null;
      if (!inDefuseRange(p, bomb)) cmd.goal = { x: bomb.x, y: bomb.y, z: bomb.z };
    }
    return cmd;
  }

  debug(pid) {
    const d = this.lastByPid.get(pid);
    if (!d) return null;
    const intent = {};
    for (const k in d.intent) intent[k] = Math.round(d.intent[k] * 1000) / 1000;
    return {
      intent: d.intent_pick, intent_pick: d.intent_pick, intent_probs: intent,
      move: { dir_deg: d.move.dir_deg, mode: d.move.mode }, look_yaw: d.look_yaw,
      survive: Math.round(d.survive * 1000) / 1000, move_target: null,
    };
  }

  teamDebug() {
    const o = this.last;
    return {
      brain: 'learned', smoke: this.smoke,
      win_prob: o ? Math.round(o.team.win_prob * 1000) / 1000 : null,
      enemy_belief: o ? o.team.enemy_belief : null,
      decide_ms: this.ms.n ? Math.round(this.ms.total / this.ms.n * 100) / 100 : null,
    };
  }

  winProb() { return this.last ? this.last.team.win_prob : null; }
}

export { R2D };
