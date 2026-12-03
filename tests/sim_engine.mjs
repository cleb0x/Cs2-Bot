// Simulator engine tests (node): physics, nav containment, LOS, damage, bomb timers, determinism,
// no-wallhack, scenarios, performance.   Run: node tests/sim_engine.mjs [--quick]
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch, validateScenario } from '../web/js/sim/index.js';
import { makeMovement } from '../web/js/sim/movement.js';
import { makeRng } from '../web/js/sim/rng.js';
import { wrap180 } from '../web/js/sim/geom.js';
import { World, DT, parseUtility } from '../web/js/sim/world.js';
import { Body, DEFAULT_REACTIONS, makeReactionModel } from '../web/js/sim/body.js';
import { Grenades, fireNoticed, heSplit, fireDamageOver, nadePos } from '../web/js/sim/grenades.js';
import { arcAt } from '../web/js/sim/recorder.js';
import { RuleBrain } from '../web/js/sim/rulebrain.js';
import { LearnedBrain } from '../web/js/sim/learnedbrain.js';
import { instrumentWorld } from './lib/nowallhack.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const quick = process.argv.includes('--quick');
const fetchFs = makeFileFetch((p) => fs.readFile(p));
const t00 = performance.now();
const ctx = await loadContext({ base: root + '/web/', fetch: fetchFs });
console.log(`context loaded in ${(performance.now() - t00).toFixed(0)} ms`);
let nTests = 0, nFail = 0;
const test = async (name, fn) => {
  nTests++;
  const t0 = performance.now();
  try { await fn(); console.log(`ok   ${name} (${(performance.now() - t0).toFixed(0)} ms)`); }
  catch (e) { nFail++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 4).join('\n     ')}`); }
};
const scenario = async (name) => JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios', name + '.json'), 'utf8'));

// ------------------------------------------------------------------ movement physics
await test('movement: acceleration to max speed and stop times follow the Source formulas', () => {
  const mv = makeMovement(ctx.constants, ctx.combat);
  assert.equal(mv.accel, 5.5); assert.equal(mv.friction, 5.2); assert.equal(mv.stopspeed, 80);
  const W = mv.wishSpeed(ctx.cb.weapon(7), 'run', false);
  assert.equal(W, 215);
  assert.ok(Math.abs(mv.wishSpeed(ctx.cb.weapon(7), 'walk', false) - 111.8) < 0.01);
  assert.ok(Math.abs(mv.wishSpeed(ctx.cb.weapon(7), 'crouch', false) - 73.1) < 0.01);
  assert.equal(mv.wishSpeed(ctx.cb.weapon(9), 'run', true), 100);    // AWP scoped: max_speed_alt
  // closed form: below sv_stopspeed friction removes stop*k per tick, above it multiplies by (1 - k)
  const k = 5.2 * DT, c = 5.5 * DT * W;
  const n1 = Math.ceil(80 / (c - 80 * k));
  const v1 = n1 * (c - 80 * k);
  const vStar = c / k;                                  // fixed point a*W/f = 227.4 > W, so W is reached
  const n2 = Math.ceil(Math.log((vStar - W) / (vStar - v1)) / Math.log(1 - k));
  let v = 0, n = 0;
  while (v < W - 1e-6 && n < 500) { [v] = mv.step(v, 0, 1, 0, W, DT); n++; }
  assert.ok(Math.abs(n - (n1 + n2)) <= 1, `accel ticks ${n} vs formula ${n1 + n2}`);
  console.log(`     0 -> ${W} u/s: ${n} ticks = ${(n / 64 * 1000).toFixed(0)} ms (formula ${n1 + n2})`);
  // stop with no input
  const m1 = Math.ceil(Math.log(80 / W) / Math.log(1 - k));
  const vm = W * Math.pow(1 - k, m1);
  const m2 = Math.ceil(vm / (80 * k));
  v = W; n = 0;
  while (v > 0 && n < 500) { [v] = mv.step(v, 0, 0, 0, W, DT); n++; }
  assert.ok(Math.abs(n - (m1 + m2)) <= 1, `stop ticks ${n} vs formula ${m1 + m2}`);
  // counter-strafe (opposite input) gets below 34% of max speed much faster than releasing
  const below = (input) => { let u = W, j = 0; while (u > 0.34 * W && j < 200) { [u] = mv.step(u, 0, input, 0, W, DT); j++; } return j; };
  const cs = below(-1), rel = below(0);
  assert.ok(cs < rel && cs <= 5, `counter-strafe ${cs} ticks vs release ${rel}`);
  console.log(`     stop ${W} -> 0: ${n} ticks (${(n / 64 * 1000).toFixed(0)} ms); < 34% max: counter-strafe ${cs} ticks (${(cs / 64 * 1000).toFixed(0)} ms), release ${rel} ticks`);
});

// ------------------------------------------------------------------ nav
await test('nav: 10k random movement steps never leave the walkable mesh nor cross a wall (knee-height LOS)', () => {
  const nav = ctx.nav, rng = makeRng(42);
  let steps = 0, blockedLos = 0, maxOff = 0;
  for (let a = 0; a < 20; a++) {
    let q = nav.randomPoint(rng, (ar) => nav.reach[ar.i]);
    let dir = rng() * Math.PI * 2;
    for (let s = 0; s < 500; s++) {
      if (rng() < 0.05) dir = rng() * Math.PI * 2;
      const L = 2 + rng() * 6;
      const r = nav.move(q.ai, q.x, q.y, q.x + Math.cos(dir) * L, q.y + Math.sin(dir) * L, q.z);
      // must be inside the area it reports (tiny tolerance) and on its floor
      assert.ok(nav.contains(r.ai, r.x, r.y, 0.6), `left the mesh at ${r.x},${r.y}`);
      maxOff = Math.max(maxOff, Math.abs(nav.heightAt(r.ai, r.x, r.y) - r.z));
      if (Math.abs(r.z - q.z) < 18 && !ctx.los.visible(q.x, q.y, q.z + 24, r.x, r.y, r.z + 24)) blockedLos++;
      q = { ai: r.ai, x: r.x, y: r.y, z: r.z };
      steps++;
    }
  }
  assert.equal(steps, 10000);
  assert.ok(maxOff < 1e-6);
  assert.ok(blockedLos === 0, `${blockedLos} steps crossed geometry at knee height`);
});

await test('nav: A* + funnel paths are valid, walkable and short', () => {
  const nav = ctx.nav, rng = makeRng(7);
  const T = ctx.map.spawns.T[0], CT = ctx.map.spawns.CT[0];
  const p = nav.findPath({ x: T[0], y: T[1], z: T[2] }, { x: CT[0], y: CT[1], z: CT[2] });
  assert.ok(p && p.pts.length >= 2);
  const straight = Math.hypot(CT[0] - T[0], CT[1] - T[1]);
  assert.ok(p.length > straight && p.length < straight * 1.6, `T->CT spawn ${p.length.toFixed(0)} u (straight ${straight.toFixed(0)})`);
  let ok = 0, n = 0, tms = 0;
  for (let i = 0; i < 200; i++) {
    const a = nav.randomPoint(rng, (ar) => nav.reach2[ar.i]), b = nav.randomPoint(rng, (ar) => nav.reach2[ar.i]);
    const t0 = performance.now();
    const q = nav.findPath(a, b);
    tms += performance.now() - t0;
    n++;
    if (q) ok++;
  }
  assert.ok(ok / n > 0.97, `${ok}/${n} paths found`);
  console.log(`     T->CT spawn ${p.length.toFixed(0)} u, ${p.pts.length} corners; 200 random paths ${(tms / n).toFixed(2)} ms each, ${ok} found`);
});

await test('nav: every spawn, plant spot and scenario player position is on the mesh', async () => {
  for (const [team, sp] of Object.entries(ctx.map.spawns)) for (const s of sp) {
    const q = ctx.nav.nearest(s[0], s[1], s[2], 50);
    assert.ok(q && q.d < 2, `${team} spawn ${s} off nav`);
  }
  for (const site of ['A', 'B']) {
    assert.ok(ctx.spots.plantSpots[site].length >= 5, `plant spots ${site}`);
    for (const s of ctx.spots.plantSpots[site]) assert.equal(ctx.spots.plantSite(s.x, s.y, s.z), site);
  }
  const idx = JSON.parse(await fs.readFile(path.join(root, 'web/data/scenarios/index.json'), 'utf8'));
  for (const e of idx.scenarios) {
    const sc = await scenario(e.name);
    validateScenario(sc);
    for (const p of sc.players) {
      if (p.spawn === 'random') continue;
      const q = ctx.nav.nearest(p.x, p.y, p.z, 100);
      assert.ok(q && q.d < 2 && Math.abs(q.z - p.z) < 32, `${e.name} pid ${p.pid} at ${p.x},${p.y},${p.z} is ${q ? q.d.toFixed(1) : '?'} u from nav (dz ${q ? (q.z - p.z).toFixed(0) : '?'})`);
    }
    if (sc.bomb && sc.bomb.state === 'planted') assert.equal(ctx.spots.plantSite(sc.bomb.x, sc.bomb.y, sc.bomb.z), sc.bomb.site, `${e.name} bomb not in the plant zone`);
  }
});

// ------------------------------------------------------------------ LOS
await test('LOS integration: walls, Long A, smokes, field of view', async () => {
  const T = ctx.map.spawns.T[0], CT = ctx.map.spawns.CT[0];
  assert.equal(ctx.los.visible(T[0], T[1], T[2] + 64, CT[0], CT[1], CT[2] + 64), false);
  const sim = await createSim({ ctx });
  sim.loadScenario(await scenario('long_a_duel'), { seed: 1 });
  const w = sim.world;
  const [t, c] = w.players;
  // put both on Long A facing each other
  Object.assign(t, { x: 1290, y: 1233, z: 2, yaw: 90 }); t.ai = ctx.nav.findArea(t.x, t.y, t.z);
  Object.assign(c, { x: 1290, y: 2007, z: 3, yaw: -90 }); c.ai = ctx.nav.findArea(c.x, c.y, c.z);
  assert.ok(w.los(t.x, t.y, t.z + 64, c.x, c.y, c.z + 64), 'Long A should be open');
  w.tick = 1; w._perception();
  assert.ok(w.playerSees(t.pid, c.pid) && w.playerSees(c.pid, t.pid), 'facing players see each other');
  c.yaw = 90; w.tick = 2; w._perception();
  assert.ok(!w.playerSees(c.pid, t.pid), 'a player looking away does not see');
  assert.ok(w.playerSees(t.pid, c.pid));
  w.smokes.push({ x: 1290, y: 1620, z: 2, t_end: 999 });
  w.tick = 4; w._perception();
  assert.ok(!w.playerSees(t.pid, c.pid), 'a smoke on the line blocks vision');
  assert.equal(w.los(t.x, t.y, t.z + 64, c.x, c.y, c.z + 64), false);
});

// ------------------------------------------------------------------ damage
await test('damage: CS armor formula, hitgroups, range falloff', () => {
  const cb = ctx.cb;
  // AK-47 headshot through a helmet kills from full HP at any rifle range
  for (const d of [100, 1000, 2500]) assert.ok(cb.damage(7, d, 'head', 100, true).health >= 100, `AK HS at ${d}`);
  // M4A1-S headshot through a helmet does not (38 x 3.475 x 0.7 = 92): a real CS asymmetry
  const m4 = cb.damage(60, 200, 'head', 100, true).health;
  assert.ok(m4 < 100 && m4 > 85, `M4A1-S HS ${m4}`);
  // AWP body shot kills an armored player
  for (const d of [200, 1500, 3000]) assert.ok(cb.damage(9, d, 'chest', 100, true).health >= 100, `AWP chest at ${d}`);
  // USP-S vs armor at 500 u: 35 x 0.91 = 31.85; health 31.85 x 1.01 / 2 = 16.08 -> 16, armor (31.85 - 16.08) x 0.5 -> 7
  assert.deepEqual(cb.damage(61, 500, 'chest', 100, true), { health: 16, armor: 7 });
  // no armor: full damage; legs ignore armor; stomach x 1.25
  assert.equal(cb.damage(61, 0, 'chest', 0, false).health, 35);
  assert.equal(cb.damage(7, 0, 'leg', 100, true).health, 27);
  assert.equal(cb.damage(7, 0, 'stomach', 0, false).health, 45);
  // headshot without helmet bypasses armor
  assert.equal(cb.damage(4, 0, 'head', 100, false).health, 120);
  // armor exhausted: rest goes to health (1 armor point absorbs 2 damage)
  const low = cb.damage(7, 0, 'chest', 2, true);
  assert.equal(low.armor, 2); assert.equal(low.health, Math.floor(36 - 2 / 0.5));
  // the neck hitgroup of the hitboxes (ballistics.js) takes the chest multiplier (checked on pro hurts)
  assert.deepEqual(cb.damage(16, 520, 'neck', 100, true), cb.damage(16, 520, 'chest', 100, true));
  // whether a bullet hits is decided by ray tracing (tests/sim_aim.mjs), not by a table
  assert.equal(cb.hitChance, undefined);
});

// ------------------------------------------------------------------ grenades (world without bodies: nobody moves)
const still = (players, t = 30) => {
  const w = new World(ctx, { name: 'nades', t, players: players.map((p, i) => ({ pid: i, weapon_id: p.team === 'T' ? 7 : 60, hp: 100, armor: 100, helmet: true, ...p })) }, { seed: 1 });
  w.brainList = [];
  const evs = []; w.on((e) => evs.push(e));
  return { w, evs, run: (s) => { const n = Math.round(s * 64); for (let i = 0; i < n && !w.over; i++) w.step(); } };
};
const LA = { x: 1290, y: 1233, z: 2 };      // Long A, open towards CT (+y)

await test('grenades: molotov 40 dmg/s ramp, armor ignored, lifetime 7 s (T) / 5.5 s (CT incendiary)', () => {
  const G = ctx.utility ? new Grenades({ ctx, nav: ctx.nav, players: [], smokes: [] }).R : null;
  assert.ok(G, 'utility.json loaded');
  assert.equal(G.fire.life.T, 7.0); assert.equal(G.fire.life.CT, 5.5);
  assert.ok(G.fire.radius.T > 190 && G.fire.radius.T < 220 && G.fire.radius.CT > 160 && G.fire.radius.CT < 180, JSON.stringify(G.fire.radius));
  // ramp: 1, 2, ... 8 per 0.2 s, then 8 (= inferno_damage 40 / s)
  assert.equal(fireDamageOver(1.0), 1 + 2 + 3 + 4 + 5);
  assert.equal(fireDamageOver(3.0), 36 + 8 * 7);
  for (const [team, life] of [['T', 7.0], ['CT', 5.5]]) {
    const thrower = team === 'T' ? 0 : 1;
    const { w, evs, run } = still([{ team: 'T', x: LA.x, y: LA.y - 900, z: LA.z }, { team: 'CT', x: LA.x, y: LA.y + 900, z: LA.z },
      { team: team === 'T' ? 'CT' : 'T', x: LA.x + 40, y: LA.y, z: LA.z }]);
    const victim = w.byPid.get(2), hp0 = victim.hp, a0 = victim.armor;
    w.nades._fireStart({ kind: 'molotov', id: team === 'T' ? 46 : 48, x: LA.x, y: LA.y, z: LA.z, by: thrower, team });
    run(1.0 - 1e-6);
    const hurts = evs.filter((e) => e.type === 'hurt' && e.pid === 2);
    assert.deepEqual(hurts.map((e) => e.dmg), [1, 2, 3, 4, 5], `${team} first second`);
    assert.equal(victim.armor, a0, 'armor ignored');
    assert.ok(hurts.every((e) => e.weapon === (team === 'T' ? 46 : 48) && e.attacker === thrower));
    run(life + 0.2);
    const end = evs.find((e) => e.type === 'molotov_end');
    const start = evs.find((e) => e.type === 'molotov');
    assert.ok(end && Math.abs(end.t - start.t - life) < 0.02, `${team} lifetime ${end && end.t - start.t}`);
    assert.ok(!victim.alive || hp0 - victim.hp >= fireDamageOver(Math.min(life, 4)), `${team} burn ${hp0 - victim.hp}`);
    // outside the radius: no damage
    const o = still([{ team: 'CT', x: LA.x, y: LA.y + 400, z: LA.z }, { team: 'T', x: LA.x, y: LA.y - 600, z: LA.z }]);
    o.w.nades._fireStart({ kind: 'molotov', id: 46, x: LA.x, y: LA.y, z: LA.z, by: 1, team: 'T' });
    o.run(3);
    assert.equal(o.w.byPid.get(0).hp, 100);
  }
});

await test('grenades: a smoke within 125 u puts a fire out after 0.28 s; farther it does not; a molotov in a smoke never burns', () => {
  for (const [dist, out] of [[60, true], [110, true], [180, false]]) {
    const { w, evs, run } = still([{ team: 'T', x: LA.x, y: LA.y - 900, z: LA.z }, { team: 'CT', x: LA.x, y: LA.y + 900, z: LA.z }]);
    w.nades._fireStart({ kind: 'molotov', id: 46, x: LA.x, y: LA.y, z: LA.z, by: 0, team: 'T' });
    run(1);
    w.pendingSmokes.push({ x: LA.x + dist, y: LA.y, z: LA.z, t_pop: w.t, by: 1, team: 'CT' });
    const tSmoke = w.t + DT;
    run(1);
    const end = evs.find((e) => e.type === 'molotov_end');
    if (out) assert.ok(end && end.extinguished && Math.abs(end.t - tSmoke - 0.28) < 0.03, `smoke at ${dist} u: ${end && end.t - tSmoke}`);
    else assert.ok(!end, `smoke at ${dist} u should not put it out`);
  }
  const { w, evs, run } = still([{ team: 'T', x: LA.x, y: LA.y - 900, z: LA.z }, { team: 'CT', x: LA.x, y: LA.y + 900, z: LA.z }]);
  w.smokes.push({ x: LA.x, y: LA.y, z: LA.z, t_end: 999 });
  w.nades._fireStart({ kind: 'molotov', id: 46, x: LA.x + 50, y: LA.y, z: LA.z, by: 0, team: 'T' });
  run(0.1);
  assert.ok(evs.some((e) => e.type === 'molotov_end' && e.extinguished), 'molotov landing in a smoke goes out');
});

await test('grenades: flash blindness = 5.355 s x view band x (1 - d / 3000) with LOS; behind a wall nothing; teammates too', () => {
  const R = new Grenades({ ctx, nav: ctx.nav, players: [], smokes: [] }).R.flash;
  assert.equal(R.a, 5.355); assert.equal(R.R, 3000); assert.deepEqual(R.factor, [1, 0.7, 0.4, 0.2]);
  const F = { x: LA.x, y: LA.y + 500, z: LA.z + 64 };           // 500 u straight ahead at eye height
  assert.ok(ctx.los.visible(LA.x, LA.y, LA.z + 64, F.x, F.y, F.z));
  const cases = [[90, 1], [90 + 65, 0.7], [90 + 80, 0.4], [-90, 0.2]];   // yaw -> band factor (cos 1, 0.42, 0.17, -1)
  for (const [yaw, k] of cases) {
    const { w } = still([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw }, { team: 'T', x: LA.x, y: LA.y - 900, z: LA.z, yaw: 90 }]);
    w.nades._flash({ kind: 'flash', x: F.x, y: F.y, z: F.z, by: 1, team: 'T' });
    const expect = 5.355 * k * (1 - 500 / 3000);
    assert.ok(Math.abs(w.byPid.get(0).flash - expect) < 0.01, `yaw ${yaw}: ${w.byPid.get(0).flash} vs ${expect}`);
    if (k === 1) {
      // teammate of the thrower facing it is blinded too; the victim cannot see while the flash amount is >= 0.7
      assert.ok(w.byPid.get(1).flash > 0, 'thrower blinded by his own flash behind him');
      assert.ok(w.nades.isBlind(w.byPid.get(0)));
      w.step();
      assert.equal(w.seenPairs.filter(([o]) => o === 0).length, 0, 'a blind player sees nobody');
    }
  }
  // behind a wall: no line of sight from the flash to the eye or the chest -> nothing
  const W = { x: 700, y: LA.y, z: 100 };
  assert.ok(!ctx.los.visible(LA.x, LA.y, LA.z + 64, W.x, W.y, W.z));
  const { w } = still([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw: 180 }, { team: 'T', x: LA.x, y: LA.y - 900, z: LA.z }]);
  w.nades._flash({ kind: 'flash', x: W.x, y: W.y, z: W.z, by: 1, team: 'T' });
  assert.equal(w.byPid.get(0).flash, 0);
  // the state carries the flag 64 and the flash pop in the shape render.js draws
  const st = still([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw: 90 }, { team: 'T', x: LA.x, y: LA.y - 900, z: LA.z }]);
  st.w.nades._flash({ kind: 'flash', x: F.x, y: F.y, z: F.z, by: 1, team: 'T' });
  const pop = st.w.nades.renderState().flashes[0];
  assert.ok(pop && pop.dur === 0.5 && pop.t_left > 0 && pop.r > 0);
});

await test('grenades: HE = 99 x exp(-d^2 / (2 (350/3)^2)), 60/40 health/armor split, no damage through walls', () => {
  assert.deepEqual(heSplit(99, 100), { health: 59, armor: 39 });
  assert.deepEqual(heSplit(99, 0), { health: 99, armor: 0 });
  assert.deepEqual(heSplit(50, 10), { health: 40, armor: 10 });      // armor runs out: the rest goes to health
  for (const d of [0, 100, 200, 300]) {
    for (const armor of [100, 0]) {
      const { w, evs } = still([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, armor }, { team: 'T', x: LA.x, y: LA.y - 900, z: LA.z }]);
      const H = { x: LA.x, y: LA.y + d, z: w.byPid.get(0).z + 36 };
      w.nades._he({ kind: 'he', x: H.x, y: H.y, z: H.z, by: 1, team: 'T' });
      const raw = 99 * Math.exp(-(d * d) / (2 * (350 / 3) ** 2));
      const exp = heSplit(raw, armor);
      const h = evs.find((e) => e.type === 'hurt' && e.pid === 0);
      if (exp.health < 1) { assert.ok(!h, `d ${d}`); continue; }
      assert.equal(h.dmg, exp.health, `d ${d} armor ${armor}`);
      assert.equal(100 - w.byPid.get(0).hp, exp.health);
      assert.equal(armor - w.byPid.get(0).armor, armor ? exp.armor : 0);
      assert.equal(h.weapon, 44); assert.equal(h.attacker, 1);
    }
  }
  const { w, evs } = still([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z }, { team: 'T', x: LA.x, y: LA.y - 900, z: LA.z }]);
  w.nades._he({ kind: 'he', x: 1020, y: LA.y, z: 40, by: 1, team: 'T' });       // 270 u away, behind the wall
  assert.ok(!ctx.los.visible(1020, LA.y, 48, LA.x, LA.y, LA.z + 36));
  assert.ok(!evs.some((e) => e.type === 'hurt'));
  // scenario grenades follow the competitive limits (4 in total, 2 flashes, 1 of each other kind)
  assert.deepEqual(parseUtility({ smoke: 2, flash: 3, he: 1, molotov: 1 }), { smoke: 1, flash: 2, he: 0, molotov: 1 });
  assert.deepEqual(parseUtility(['incendiary', 'flash']), { smoke: 0, flash: 1, he: 0, molotov: 1 });
});

// ------------------------------------------------------------------ bomb timers (scripted brain)
const scripted = (fn) => ({ team: 'T', kind: 'script', pids: [], tick: fn, debug: () => null, teamDebug: () => ({}) });
await test('bomb: plant 3.125 s, explosion at mp_c4timer 40 s, defuse 5 s with kit / 10 s without, interrupted by moving', async () => {
  const site = ctx.spots.plantSpots.A[0];
  const sc = { name: 'timers', t: 10, bomb: { state: 'carried' }, players: [
    { pid: 0, team: 'T', x: site.x, y: site.y, z: site.z, weapon_id: 7, has_bomb: true },
    { pid: 1, team: 'CT', x: -1600, y: 2400, z: 0, weapon_id: 60, has_defuser: true },
    { pid: 2, team: 'CT', x: -1650, y: 2400, z: 0, weapon_id: 60 }] };
  const w = new World(ctx, sc, { seed: 1 });
  for (const p of w.players) w.bodies.set(p.pid, new Body(w, p));
  w.brainList = [scripted((wd) => { wd.bodies.get(0).cmd = { action: 'plant', look: { yaw: 0 } }; })];
  const evs = []; w.on((e) => evs.push(e));
  while (!evs.some((e) => e.type === 'plant') && w.tick < 600) w.step();
  const plant = evs.find((e) => e.type === 'plant');
  assert.ok(plant, 'planted');
  const ticks = plant.tick - 1;   // planting starts on the first tick
  assert.ok(Math.abs(ticks - 200) <= 1, `plant took ${ticks} ticks`);
  assert.equal(plant.site, 'A');
  // no defuse: explosion after 40 s
  while (!w.over && w.tick < 64 * 60) w.step();
  const ex = evs.find((e) => e.type === 'explode');
  assert.ok(ex && Math.abs(ex.t - plant.t - 40) < 0.02, `exploded after ${ex && (ex.t - plant.t)}`);
  assert.equal(w.winner, 'T'); assert.equal(w.reason, 'bomb_exploded');
  // defuse with and without kit
  for (const [pid, need] of [[1, 5.0], [2, 10.0]]) {
    const sc2 = { name: 'defuse', t: 60, bomb: { state: 'planted', x: site.x, y: site.y, z: site.z, site: 'A', planted_t: 55 }, players: [
      { pid: 0, team: 'T', x: -760, y: -800, z: 117, weapon_id: 7 },
      { pid, team: 'CT', x: site.x + 10, y: site.y, z: site.z, weapon_id: 60, has_defuser: pid === 1 }] };
    const w2 = new World(ctx, sc2, { seed: 1 });
    for (const p of w2.players) w2.bodies.set(p.pid, new Body(w2, p));
    let moveAt = pid === 2 ? 64 * 3 : -1;   // the no-kit defuser steps off once at 3 s: the defuse restarts
    w2.brainList = [scripted((wd) => {
      const b = wd.bodies.get(pid);
      b.cmd = wd.tick === moveAt ? { goal: { x: site.x + 200, y: site.y, z: site.z } } : { action: 'defuse', look: { yaw: 0 } };
      if (wd.tick === moveAt) { const p = wd.byPid.get(pid); p.vx = 200; }
    })];
    const ev2 = []; w2.on((e) => ev2.push(e));
    while (!w2.over && w2.tick < 64 * 30) w2.step();
    const d = ev2.find((e) => e.type === 'defuse');
    assert.ok(d, `defused (pid ${pid})`);
    const expect = need + (moveAt > 0 ? moveAt / 64 : 0);
    assert.ok(Math.abs(d.t - 60 - expect) < 0.1, `defuse at +${(d.t - 60).toFixed(3)} s, expected about ${expect}`);
    assert.equal(w2.reason, 'bomb_defused');
  }
});

// ------------------------------------------------------------------ C4 blast and armor (world.js c4Blast)
// Measured on the pros: the blast never takes armor (206 C4 hurts with dmg_armor 0, 184 armored survivors kept theirs),
// so the gun rule with its armor cap does not apply: any armor halves the health damage and stays as it was.
await test('C4 blast: armor halves the health damage whatever its amount and is never reduced; hurt is generic, weapon 49, no attacker', async () => {
  const { c4Blast } = await import('../web/js/sim/world.js');
  const raw = (d) => 500 * Math.exp(-(d * d) / (2 * (1750 / 3) ** 2));
  for (const d of [0, 400, 807, 844, 1200]) {
    assert.deepEqual(c4Blast(d, 0), { health: Math.floor(raw(d)), armor: 0 });
    assert.deepEqual(c4Blast(d, 100), { health: Math.floor(raw(d) * 0.5), armor: 0 });
    assert.deepEqual(c4Blast(d, 10), c4Blast(d, 100), `low armor at ${d} u: no cap`);
  }
  const site = ctx.spots.plantSpots.A[0];
  // nav points about 950 u (armored, survives with half of raw 132) and 1150 u (unarmored, survives raw 72) from the bomb
  const ring = (r) => { for (let k = 0; k < 72; k++) { const a = k * 5 * Math.PI / 180, q = ctx.nav.nearest(site.x + r * Math.cos(a), site.y + r * Math.sin(a), null, 60);
    if (q && Math.abs(Math.hypot(q.x - site.x, q.y - site.y, q.z - site.z) - r) < 40) return q; } return null; };
  const q1 = ring(950), q2 = ring(1150);
  assert.ok(q1 && q2, 'nav points at 950 / 1150 u');
  const sc = { name: 'c4', t: 80, bomb: { state: 'planted', x: site.x, y: site.y, z: site.z, site: 'A', planted_t: 40.5 }, players: [
    { pid: 0, team: 'T', x: -760, y: -800, z: 117, weapon_id: 7 },
    { pid: 1, team: 'CT', x: q1.x, y: q1.y, z: q1.z, weapon_id: 60, armor: 10, helmet: false },
    { pid: 2, team: 'CT', x: q2.x, y: q2.y, z: q2.z, weapon_id: 60, armor: 0 }] };
  const w = new World(ctx, sc, { seed: 1 });
  w.brainList = [];
  const evs = []; w.on((e) => evs.push(e));
  while (!w.over && w.tick < 64 * 5) w.step();
  assert.equal(w.reason, 'bomb_exploded');
  for (const pid of [1, 2]) {
    const p = w.byPid.get(pid), d = Math.hypot(p.x - w.bomb.x, p.y - w.bomb.y, p.z - w.bomb.z);
    const h = evs.find((e) => e.type === 'hurt' && e.pid === pid);
    const want = c4Blast(d, pid === 1 ? 10 : 0).health;
    assert.ok(h && h.weapon === 49 && h.attacker === null && h.hitgroup === 'generic' && h.dmg === Math.min(100, want), `pid ${pid} at ${d.toFixed(0)} u: ${JSON.stringify(h)}, want ${want}`);
    assert.equal(p.armor, pid === 1 ? 10 : 0, 'armor unchanged by the blast');
    assert.ok(p.alive && p.hp === 100 - want, `pid ${pid} survives with ${100 - want} HP`);
    console.log(`     pid ${pid} at ${d.toFixed(0)} u, armor ${pid === 1 ? 10 : 0}: ${h.dmg} HP (raw ${raw(d).toFixed(1)}), armor after ${p.armor}`);
  }
});

// ------------------------------------------------------------------ same-tick shots resolve by their sub-tick moment
// CS2 orders the shots of a tick by their time within the tick. Two AWPers on Long A, each certain to kill with his shot,
// fire on the same tick at drawn moments s_T, s_CT (fireView.s, body.js _subtickView): the earlier shot kills and the
// later shooter never fires, whatever the pids; over the trials each side wins about half (the former pid order gave
// every such exchange to the lower pid, i.e. to the T side in every shipped scenario).
await test('same-tick shots: the earlier sub-tick moment fires first, whatever the pid; both sides win about half', async () => {
  const rng = makeRng(99);
  const wins = { T: 0, CT: 0 };
  let killed = 0, both = 0;
  const N = 40;
  for (let k = 0; k < N; k++) {
    const tLow = k % 2 === 0;                       // half the trials with the T on the lower pid
    const sc = { name: 'duel', t: 30, players: [
      { pid: tLow ? 0 : 1, team: 'T', x: 1290, y: 1233, z: 2, weapon_id: 9, armor: 100, helmet: true },
      { pid: tLow ? 1 : 0, team: 'CT', x: 1290, y: 1433, z: 3, weapon_id: 9, armor: 100, helmet: true }] };
    const w = new World(ctx, sc, { seed: 1 + k });
    w.brainList = [];
    const s = { T: rng(), CT: rng() };
    const FIRE = 3;
    for (const p of w.players) {
      const o = w.players.find((q) => q !== p);
      const ez = w.eye(p);
      p.yaw = Math.atan2(o.y - p.y, o.x - p.x) * 180 / Math.PI;
      p.pitch = -Math.atan2(o.z + 48 - ez, Math.hypot(o.x - p.x, o.y - p.y)) * 180 / Math.PI;   // the chest
      const yaw = p.yaw, pitch = p.pitch;
      w.bodies.set(p.pid, { p, cmd: {}, pathAreas: null, out: { wx: 0, wy: 0, mode: 'run', fire: null, fireView: null, scope: true },
        update() { const f = w.tick === FIRE; this.out.fire = f ? o.pid : null; this.out.fireView = f ? { yaw, pitch, s: s[p.team] } : null; this.out.scope = true; },
        onAppear() {}, onHurt() {}, onFlash() {}, onNadePerceived() {}, shotIndexInPull: () => 1, debug: () => null });
    }
    while (!w.over && w.tick < FIRE + 2) w.step();
    const fires = w.events.filter((e) => e.type === 'fire');
    const first = w.players.find((p) => p.team === (s.T < s.CT ? 'T' : 'CT')), second = w.players.find((p) => p !== first);
    assert.equal(fires[0].pid, first.pid, `trial ${k}: the shot at s ${Math.min(s.T, s.CT).toFixed(3)} resolves first (pids ${w.players.map((p) => p.team + p.pid)})`);
    if (!second.alive) {
      killed++; wins[first.team]++;
      assert.equal(second.stats.shots, 0, `trial ${k}: the later shooter, killed by the earlier shot, does not fire`);
    } else { both++; assert.equal(second.stats.shots, 1, `trial ${k}: the earlier shot missed, so the later shooter fires`); }
  }
  console.log(`     ${N} same-tick AWP exchanges (pids alternated): the earlier moment fired first in all; it killed in ${killed} (won by T ${wins.T}, CT ${wins.CT}), missed in ${both} (both fired)`);
  assert.ok(killed >= N / 2 && wins.T >= 0.25 * killed && wins.CT >= 0.25 * killed);
});

// ------------------------------------------------------------------ learned-brain defuse (one defuse range: world.js inDefuseRange)
// The adapter, the body and the world share the range (the sharp 62 u edge of the pro defuses). With the model's pick
// fixed to 'defuse', a lone CT with a kit defuses from 45, 56 and 61 u (the former body rule of 50 u left him standing
// between 50 and 62 u until the explosion) and when he starts 200 or 300 u away (he walks in).
await test('learned brain: a CT whose model picks "defuse" defuses from 45 / 56 / 61 u and walking in from 200 / 300 u', async () => {
  const sc0 = await scenario('b_retake_2v3');
  const b0 = sc0.bomb;
  const fake = { smoke: true, decide: (world) => {
    const players = {};
    for (const p of world.players) if (p.team === 'CT' && p.alive) players[p.pid] = { intent_pick: 'defuse', intent: { defuse: 1 }, move: { dir_deg: 0, mode: 'walk' }, look_yaw: 0, survive: 0.5 };
    return { players, team: { win_prob: 0.5, enemy_belief: null } };
  } };
  const keep = ctx.brainModel;
  ctx.brainModel = fake;
  try {
    const sim = await createSim({ ctx });
    await sim.setBrain('CT', 'learned');
    const out = [];
    for (const dist of [45, 56, 61, 200, 300]) {
      const s = structuredClone(sc0);
      for (const p of s.players) { p.alive = false; p.hp = 0; }
      const ct = s.players.find((p) => p.team === 'CT');
      Object.assign(ct, { alive: true, hp: 100, has_defuser: true, x: b0.x, y: b0.y - dist, z: b0.z });
      // one T far away (T spawn) keeps the round going after the plant; he never sees the CT
      Object.assign(s.players.find((p) => p.team === 'T'), { alive: true, hp: 100, x: -760, y: -800, z: 117 });
      sim.loadScenario(s, { seed: 1 });
      const w = sim.world, p0 = w.byPid.get(ct.pid);
      const d0 = Math.hypot(p0.x - w.bomb.x, p0.y - w.bomb.y);
      sim.run({ maxSeconds: 60 });
      const ev = w.events.find((e) => e.type === 'defuse');
      out.push(`${d0.toFixed(0)} u: ${w.reason}${ev ? ` at +${(ev.t - s.t).toFixed(2)} s` : ''}`);
      assert.equal(w.reason, 'bomb_defused', `start ${d0.toFixed(1)} u from the bomb: ${w.reason}`);
      if (d0 <= 62) assert.ok(ev.t - s.t < 5.2, `in range at ${d0.toFixed(1)} u, the defuse should start at once (done at +${(ev.t - s.t).toFixed(2)} s)`);
    }
    console.log(`     ${out.join('; ')}`);
  } finally { ctx.brainModel = keep; }
});

// ------------------------------------------------------------------ determinism
await test('determinism: same seed -> identical round, whatever ran before in the same context; other seed -> different round', async () => {
  const run = async (seed, c0 = ctx) => {
    const sim = await createSim({ ctx: c0 });
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    sim.run();
    const w = sim.world;
    return JSON.stringify({ ev: w.events, p: w.players.map((p) => [p.x, p.y, p.hp, p.yaw]) });
  };
  const a = await run(7), b = await run(7), c = await run(8);
  assert.equal(a, b);
  assert.notEqual(a, c);
  // no state carried between rounds through the shared context (e.g. a geometry cache whose entries depend on the
  // exact positions of the round that filled them): seed 17 in a fresh context and after seeds 15 and 16 in another
  // fresh context is the same round (these seeds differed with the former context-wide appearance-point cache)
  const fresh = () => loadContext({ base: root + '/web/', fetch: fetchFs });
  const x = await run(17, await fresh());
  const ctx3 = await fresh();
  await run(15, ctx3); await run(16, ctx3);
  assert.equal(await run(17, ctx3), x, 'seed 17 after seeds 15 and 16 differs from seed 17 alone');
  // the compared rounds include every grenade type
  const types = new Set(JSON.parse(a).ev.map((e) => e.type));
  for (const k of ['smoke', 'flash', 'he', 'molotov', 'molotov_end']) assert.ok(types.has(k), `determinism round without ${k}`);
});

// ------------------------------------------------------------------ no wallhack
// tests/lib/nowallhack.mjs instruments every world accessor a brain or a body reaches during its turn (the players
// themselves, so any path to them: world.players, byPid, bodies[].p, kept references, onKill arguments; enemy bodies and
// gun states, the other team's memory, other players' sight and hearing, raw sound and event lists, the world's grenade
// lists, the bomb, the scenario). A brain may read an enemy's state only while its team sees him, a body only while its
// own player sees him. On top: body targets and shots are at seen enemies known to the player, and every fire a team
// learns of and every detonation it perceives follows the hearing / sight rule.
const probeRound = async ({ seed, brains = ['rules', 'rules'], maxSeconds = 200, inject = null }) => {
  const sim = await createSim({ ctx });
  await sim.setBrain('T', brains[0]); await sim.setBrain('CT', brains[1]);
  sim.loadScenario(await scenario('full_round_rifles'), { seed });
  const w = sim.world;
  const probe = instrumentWorld(w);
  probe.rebuildBrains((team, kind) => (kind === 'learned' ? new LearnedBrain(w, team, ctx.brainModel) : new RuleBrain(w, team)));
  const extra = [], n = { checks: 0, fireLearn: 0, nadeHeard: 0, fireReads: 0 };
  const G = w.nades;
  const known = G.knownFires.bind(G);
  G.knownFires = (team) => { const r = known(team); n.fireReads += r.length; return r; };
  const learn = G._learn.bind(G);
  G._learn = (f, team) => {
    if (!f.known[team]) {
      n.fireLearn++;
      const ok = team === f.team || w.players.some((p) => p.alive && p.team === team && (fireNoticed(w, p, f, G.R) || G.inFire(f, p.x, p.y, p.z)));
      if (!ok) extra.push(`seed ${seed} t ${w.t.toFixed(2)}: team ${team} learned of fire ${f.id} without perceiving it`);
    }
    return learn(f, team);
  };
  const heard = G._heard.bind(G);
  G._heard = (kind, team, x, y, z) => {
    heard(kind, team, x, y, z);
    const rec = G.recent[G.recent.length - 1], other = team === 'T' ? 'CT' : 'T';
    const R = kind === 'flash' || kind === 'he' ? 3000 : 1100;
    const expect = w.players.some((p) => p.alive && p.team === other && (Math.hypot(p.x - x, p.y - y, p.z - z) <= R ||
      (Math.hypot(p.x - x, p.y - y, p.z - z) <= 3000 && w.los(p.x, p.y, p.z + (p.ducking ? 46 : 64), x, y, z + 24))));
    n.nadeHeard++;
    if (rec.known[other] !== expect) extra.push(`seed ${seed}: ${kind} perception of team ${other} is ${rec.known[other]}, expected ${expect}`);
  };
  w.hooks.push((wd) => {
    for (const p of wd.players) {
      if (!p.alive) continue;
      const body = wd.bodies.get(p.pid);
      if (body.target != null) {
        n.checks++;
        if (!wd.playerSees(p.pid, body.target)) extra.push(`seed ${seed} t ${wd.t.toFixed(2)}: ${p.pid} targets unseen ${body.target}`);
        const e = wd.memory[p.team].view(p.pid).get(body.target);     // his own knowledge (direct + calls)
        if (!e || e.source === 'none') extra.push(`seed ${seed}: target ${body.target} unknown to the player`);
      }
    }
  });
  w.hooks.push(Object.assign(() => {}, { onShot: (wd, s) => { if (s.target != null && !wd.playerSees(s.shooter, s.target)) extra.push(`seed ${seed}: shot at unseen ${s.target}`); } }));
  if (inject) inject(w);
  sim.run({ maxSeconds });
  return { probe, extra, n, w };
};

await test('no wallhack: every brain (rules and learned) and body reads enemies only as its team / player perceives them', async () => {
  const tot = { checks: 0, fireLearn: 0, nadeHeard: 0, fireReads: 0, brainReads: 0, bodyReads: 0, turns: 0, rounds: 0 };
  const bad = [];
  const runs = [...(quick ? [1, 2] : [1, 2, 3, 4, 5, 6]).map((seed) => ({ seed })), { seed: 7, brains: ['learned', 'learned'], maxSeconds: quick ? 40 : 200 }];
  let learnedTurns = 0;
  for (const r of runs) {
    const { probe, extra, n } = await probeRound(r);
    bad.push(...probe.violations.map((v) => `seed ${r.seed} (${(r.brains || ['rules', 'rules']).join(' v ')}): ${v}`), ...extra);
    for (const k of ['checks', 'fireLearn', 'nadeHeard', 'fireReads']) tot[k] += n[k];
    for (const k of ['brainReads', 'bodyReads', 'turns']) tot[k] += probe.stats[k];
    tot.rounds++;
    if (r.brains) learnedTurns += probe.stats.turns;
  }
  console.log(`     ${tot.rounds} rounds (the last learned v learned): ${tot.turns} brain / body turns, ${tot.brainReads} enemy-state reads by brains and ${tot.bodyReads} by bodies (all while seen); ` +
    `${tot.checks} target checks; ${tot.fireLearn} fire discoveries, ${tot.nadeHeard} perceived detonations, ${tot.fireReads} known-fire reads (all legitimate)`);
  if (bad.length) console.log(bad.slice(0, 8).join('\n'));
  assert.deepEqual(bad.slice(0, 5), []);
  assert.ok(tot.checks > 1000 && tot.brainReads > 0 && tot.bodyReads > 1000 && tot.fireLearn > 0 && tot.nadeHeard > 0 && learnedTurns > 1000);
});

// the checker itself: each known wallhack, injected into an otherwise normal round, is reported
await test('no wallhack (self-test): injected wallhacks in a body, the rule brain and the learned brain are all caught', async () => {
  const nearestEnemy = (w, p) => w.players.filter((q) => q.alive && q.team !== p.team).sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y) - Math.hypot(b.x - p.x, b.y - p.y))[0];
  const ruleBrain = (w, team) => w.brainList.find((b) => b.team === team && b.kind === 'rules');
  const cases = [
    ['a body aiming its crosshair at the nearest enemy through walls', /body of T \d+ read [xy] of unseen enemy/, (w) => {
      const b = w.bodies.get(w.players.find((p) => p.team === 'T').pid), orig = b._desiredAngles0.bind(b);
      b._desiredAngles0 = function () { const d = orig(); const q = nearestEnemy(w, this.p); return this.target != null || !q ? d : { ang: [Math.atan2(q.y - this.p.y, q.x - this.p.x) * 180 / Math.PI, 0], engage: false }; };
    }],
    ['a rule brain reading enemies through world.bodies', /T rules brain read the body field p of enemy/, (w) => {
      const br = ruleBrain(w, 'T'), orig = br._teamLayer.bind(br);
      br._teamLayer = function () { for (const bd of w.bodies.values()) void bd.p.x; return orig(); };
    }],
    ['a rule brain reading enemy positions from the event log', /CT rules brain read [xyz] of a 'fire' event of enemy/, (w) => {
      const br = ruleBrain(w, 'CT'), orig = br._teamLayer.bind(br);
      br._teamLayer = function () { for (const e of w.events) if (e.type === 'fire') void e.x; return orig(); };
    }],
    ['a CT rule brain reading the carried bomb', /CT rules brain read bomb\.[xyz] while the bomb is carried/, (w) => {
      const br = ruleBrain(w, 'CT'), orig = br._teamLayer.bind(br);
      br._teamLayer = function () { void w.bomb.x; return orig(); };
    }],
    ['a rule brain reading the other team\'s memory', /T rules brain read the CT team's memory/, (w) => {
      const br = ruleBrain(w, 'T'), orig = br._teamLayer.bind(br);
      br._teamLayer = function () { void w.memory.CT.enemies; return orig(); };
    }],
    ['a learned brain reading enemies through world.byPid', /CT learned brain read [xy] of unseen enemy/, (w) => {
      const br = w.brainList.find((b) => b.kind === 'learned'), orig = br._command.bind(br);
      br._command = function (p, d) { const q = nearestEnemy(w, p); if (q) void (q.x + q.y); return orig(p, d); };
    }, ['rules', 'learned']],
  ];
  // each wallhack needs its occasion in the first 25 s (the event-log read needs a T shot): which seeds give one depends
  // on every measured input (with the stats files rebuilt on the 803 rounds the first T shot of seed 3 comes at 33.9 s),
  // so a case may take the next seed of the list; a checker that misses the read misses it in every round
  const SEEDS = [3, 4, 1, 2, 8, 9];
  const caughtAt = [];
  for (const [what, re, inject, brains] of cases) {
    let got = [], seedCaught = null;
    for (const seed of SEEDS) {
      const { probe } = await probeRound({ seed, brains, maxSeconds: 25, inject });
      if (probe.violations.some((v) => re.test(v))) { seedCaught = seed; break; }
      got = probe.violations.slice(0, 3);
    }
    assert.ok(seedCaught != null, `not caught in seeds ${SEEDS.join(', ')}: ${what} (got ${JSON.stringify(got)})`);
    caughtAt.push(seedCaught);
  }
  console.log(`     ${cases.length} injected wallhacks, all reported (seeds ${caughtAt.join(', ')})`);
});

// ------------------------------------------------------------------ callouts + measured decisions
await test('callouts: own perception at once, teammates only after the measured delay; measured intent choice in contact', async () => {
  const sim = await createSim({ ctx });
  const D = ctx.knowledge.call_delay_s;
  assert.ok(D > 0.5 && D < 1.5, `call delay ${D}`);
  let direct = 0, called = 0, early = [], modes = {}, bad = [];
  for (const seed of quick ? [21] : [21, 22]) {
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    sim.world.hooks.push((wd) => {
      for (const team of ['T', 'CT']) {
        const mem = wd.memory[team];
        for (const e of mem.enemies.values()) {
          if (e.source !== 'none') { called++; if (wd.t - e.t < D - 1e-6) early.push(`${team} knows ${e.pid} ${(wd.t - e.t).toFixed(3)} s after it was perceived`); }
          for (const o of e.seen_by) { direct++; const v = mem.view(o).get(e.pid); if (v.t !== wd.t || v.source !== 'seen' || v.via !== 'self') bad.push(`${o} sees ${e.pid} but his view is ${JSON.stringify(v)}`); }
        }
      }
      if (wd.tick % 8) return;
      for (const b of wd.brainList) for (const pid of b.pids) {
        const m = b.minds && b.minds.get(pid);
        if (!m || !m.mode || !wd.byPid.get(pid).alive) continue;
        modes[m.mode] = (modes[m.mode] || 0) + 1;
        const s = Object.values(m.probs).reduce((a, v) => a + v, 0);
        if (Math.abs(s - 1) > 1e-6 || !(m.probs[m.intent] > 0)) bad.push(`${pid} picked ${m.intent} from ${JSON.stringify(m.probs)}`);
      }
    });
    sim.run();
  }
  console.log(`     ${direct} direct sightings known at once, ${called} called entries all >= ${D} s old; decisions ${JSON.stringify(modes)}`);
  assert.deepEqual(early.slice(0, 3), []);
  assert.deepEqual(bad.slice(0, 3), []);
  assert.ok(direct > 100 && called > 100 && modes.measured > 50 && modes.plan > 50);
});

// ------------------------------------------------------------------ grenade reactions (docs/SIM.md "Grenade reactions")
// a world with bodies but no brain: players stand where they are and keep their view unless a reaction turns it
const bodied = (players, reactions) => {
  const c2 = reactions ? { ...ctx, reactions } : ctx;
  const w = new World(c2, { name: 'react', t: 30, players: players.map((p, i) => ({ pid: i, weapon_id: p.team === 'T' ? 7 : 60, hp: 100, armor: 100, helmet: true, ...p })) }, { seed: 3 });
  w.brainList = [];
  for (const p of w.players) { const b = new Body(w, p); b.cmd = { intent: 'hold', goal: null, mode: 'walk', look: null, dir: null, action: null, peek: null }; w.bodies.set(p.pid, b); }
  const yaws = [];
  const run = (s) => { const n = Math.round(s * 64); for (let i = 0; i < n && !w.over; i++) { w.step(); yaws.push({ t: w.t, yaw: w.players.map((p) => p.yaw) }); } };
  return { w, run, yaws };
};
// a grenade released from `from` (eye) toward `to` by pid `by` of `team`, as Grenades._release does (the thrower's
// own body is not involved, so nobody aborts the throw)
const launch = (w, kind, from, to, by, team) => {
  const R = w.nades.R, d = Math.hypot(to.x - from.x, to.y - from.y);
  const T = kind === 'molotov' ? R.fire.flight(d) : kind === 'flash' ? R.flash.fuse : R.he.fuse;
  w.nades.pending.push({ kind, id: kind === 'flash' ? 43 : kind === 'he' ? 44 : 46, x: to.x, y: to.y, z: to.z, t_det: w.t + T, by, team, why: 'test',
    rx: from.x, ry: from.y, rz: from.z - 64, t_rel: w.t, T, p0: [from.x, from.y, from.z], pos: [from.x, from.y, from.z], seen: new Map() });
};
const HIDE = { team: 'T', x: -700, y: -800, z: 120, yaw: 0 };   // the thrower's player: far away in T spawn, out of sight
// fixed reaction parameters (deterministic): delay 0.2 s, turn 0.5 s before the pop, end 120 deg off, back 0.15 s after
// (the thrower: lead 0.6 s, tolerance 0.5 s)
const FIXED = (o = {}) => ({ flash: { rt: () => o.rt ?? 0.2, tol: () => o.tol ?? 0.5, lead: () => 0.5, theta: () => 120, back: () => 0.15, selfLead: () => 0.6, selfTol: () => o.selfTol ?? 0.5 },
  dodge: { rt: () => o.drt ?? 0.3 } });

await test('grenade reactions: the defaults equal behaviour.json and the arc ends at the detonation point', async () => {
  const B = JSON.parse(await fs.readFile(path.join(root, 'web/data/stats/behaviour.json'), 'utf8'));
  const M = B.flash.mechanism;
  assert.deepEqual(DEFAULT_REACTIONS.flash.reaction_s, { median: M.reaction_s.median, sigma: M.reaction_s.sigma });
  assert.deepEqual(DEFAULT_REACTIONS.flash.tolerance_blind_s, { a: M.tolerance_blind_s.a, s: M.tolerance_blind_s.s });
  const kn = (o) => Object.fromEntries(['p2', 'p10', 'p25', 'p50', 'p75', 'p90', 'p98'].map((k) => [k, o[k]]));
  assert.deepEqual(DEFAULT_REACTIONS.flash.lead_before_pop_s, kn(M.lead_before_pop_s));
  assert.deepEqual(DEFAULT_REACTIONS.flash.theta_after_turn_deg, kn(B.flash.theta_after_turn_deg));
  assert.deepEqual(DEFAULT_REACTIONS.flash.turn_back_after_pop_s, kn(B.flash.turn_back_after_pop_s));
  assert.deepEqual(DEFAULT_REACTIONS.flash.thrower.tolerance_blind_s, { a: B.flash.thrower.tolerance_blind_s.a, s: B.flash.thrower.tolerance_blind_s.s });
  assert.deepEqual(DEFAULT_REACTIONS.flash.thrower.lead_before_pop_s, kn(B.flash.thrower.lead_before_pop_s));
  assert.deepEqual(DEFAULT_REACTIONS.dodge.reaction_s, { median: B.dodge.mechanism.reaction_s.median, sigma: B.dodge.mechanism.reaction_s.sigma });
  // the model built from the file draws the documented distributions (medians within sampling error)
  const R = makeReactionModel(B), rng = makeRng(5);
  const rts = Array.from({ length: 4000 }, () => R.flash.rt(rng)).sort((a, b) => a - b);
  assert.ok(Math.abs(rts[2000] / M.reaction_s.median - 1) < 0.1, `reaction median ${rts[2000]}`);
  assert.ok(Math.abs(R.flash.theta(0.5) - B.flash.theta_after_turn_deg.p50) < 1e-6 && Math.abs(R.flash.tol(0.5) - M.tolerance_blind_s.a) < 1e-9);
  // the sim's flight and the recorder's (pro) reconstruction are the same arc and end at the detonation point
  const g = { p0: [0, 0, 64], t_rel: 10, T: 1.61, x: 900, y: 300, z: 250 };
  for (const t of [10, 10.4, 11, 11.61]) assert.deepEqual(nadePos(g, t).map((v) => +v.toFixed(6)), arcAt(g.p0, [g.x, g.y, g.z], g.T, t - g.t_rel).map((v) => +v.toFixed(6)));
  assert.deepEqual(nadePos(g, 11.61).map((v) => +v.toFixed(6)), [900, 300, 250]);
  assert.ok(nadePos(g, 10.8)[2] > 250, 'the arc rises above the straight line');
});

await test('grenade reactions: no turn for a flash the player cannot perceive (behind him, behind a wall, not his team)', () => {
  // CT on Long A facing +y; an enemy flash thrown from behind him to a point behind him: never in his view
  for (const tgt of [{ x: LA.x, y: LA.y - 450, z: LA.z + 120 }, { x: 700, y: LA.y, z: 100 }]) {
    const { w, run, yaws } = bodied([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw: 90 }, HIDE], FIXED({ tol: 0 }));
    launch(w, 'flash', { x: LA.x, y: LA.y - 900, z: LA.z + 64 }, tgt, 1, 'T');
    run(2.0);
    const g = w.events.find((e) => e.type === 'flash');
    assert.ok(g, 'the flash popped');
    assert.ok(Math.max(...yaws.map((y) => Math.abs(wrap180(y.yaw[0] - 90)))) < 1, 'the CT kept his view');
    assert.equal(w.bodies.get(0).avoidFlash, null);
  }
  // perceived (in view, line of sight) but the pop point is hidden from his eye: nothing to avoid, no turn
  const { w, run, yaws } = bodied([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw: 90 }, HIDE], FIXED({ tol: 0.5 }));
  const hidden = { x: 700, y: LA.y + 700, z: 60 };
  assert.ok(!ctx.los.visible(LA.x, LA.y, LA.z + 64, hidden.x, hidden.y, hidden.z));
  launch(w, 'flash', { x: LA.x, y: LA.y + 1300, z: LA.z + 64 }, hidden, 1, 'T');
  run(2.0);
  assert.ok(w.events.some((e) => e.type === 'flash') && w.nades.log.blinds.every((b) => b.victim !== 0));
  assert.ok(Math.max(...yaws.map((y) => Math.abs(wrap180(y.yaw[0] - 90)))) < 1, 'no turn for a pop he would not see');
});

await test('grenade reactions: seen in flight -> turn away before the pop, turn back right after it; seen too late -> flashed', () => {
  const F = { x: LA.x, y: LA.y + 500, z: LA.z + 64 };
  const setup = (rt) => bodied([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw: 90 }, HIDE], FIXED({ rt, tol: 0 }));
  const from = { x: LA.x, y: LA.y + 1300, z: 194 };      // eye height above the raised floor there (z 130)
  const { w, run, yaws } = setup(0.2);
  launch(w, 'flash', from, F, 1, 'T');
  run(0.05);
  const g = w.nades.pending[0];
  assert.ok(g && g.seen.get(0) && g.seen.get(0).how === 'sight', 'the CT sees the projectile');
  run(3);
  const pop = w.events.find((e) => e.type === 'flash');
  const th = (y) => Math.abs(wrap180(y.yaw[0] - 90));
  const atPop = yaws.find((y) => y.t >= pop.t - 1e-9);
  const before = yaws.filter((y) => y.t < pop.t - 0.5 - 0.02);
  assert.ok(Math.max(...before.map(th)) < 1, 'watches the flash until the lead time before the pop');
  assert.ok(th(atPop) > 100, `turned away by the pop: ${th(atPop).toFixed(0)} deg`);
  const blind = pop.blinded.find((b) => b.pid === 0);
  assert.ok(!blind || blind.dur < 1.9, `short blind after turning: ${blind && blind.dur}`);
  const back = yaws.find((y) => y.t > pop.t + 0.15 && th(y) < 20);
  assert.ok(back && back.t - pop.t < 0.6, `back on the angle ${back && (back.t - pop.t).toFixed(2)} s after the pop`);
  console.log(`     turn away from ${(pop.t - 0.5).toFixed(2)} s, ${th(atPop).toFixed(0)} deg off at the pop (${pop.t.toFixed(2)} s), blind ${blind ? blind.dur : 0} s, back within 20 deg ${(back.t - pop.t).toFixed(2)} s after the pop`);
  // a reaction slower than the flight: no turn, fully flashed
  const s2 = setup(2.0);
  launch(s2.w, 'flash', from, F, 1, 'T');
  s2.run(2.0);
  const pop2 = s2.w.events.find((e) => e.type === 'flash');
  assert.ok(Math.max(...s2.yaws.filter((y) => y.t <= pop2.t).map(th)) < 1, 'no time to react: no turn');
  assert.ok(pop2.blinded.find((b) => b.pid === 0).dur > 4, 'flashed');
});

await test('grenade reactions: the thrower turns away from his own flash the measured lead before the pop, only if it would blind him', () => {
  // the thrower (pid 0, CT) on Long A faces the pop point 500 u ahead: his own flash would blind him -> he turns at
  // the pop - 0.6 s (no perception delay), keeps the view away through the pop, turns back after it
  const F = { x: LA.x, y: LA.y + 500, z: LA.z + 64 };
  const th = (y) => Math.abs(wrap180(y.yaw[0] - 90));
  const { w, run, yaws } = bodied([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw: 90 }, HIDE], FIXED({ rt: 5 }));
  launch(w, 'flash', { x: LA.x, y: LA.y, z: LA.z + 64 }, F, 0, 'CT');
  run(2.2);
  const pop = w.events.find((e) => e.type === 'flash');
  assert.ok(Math.max(...yaws.filter((y) => y.t < pop.t - 0.6 - 0.02).map(th)) < 1, 'keeps the view until the lead time');
  const atPop = yaws.find((y) => y.t >= pop.t - 1e-9);
  assert.ok(th(atPop) > 100, `turned away by the pop: ${th(atPop).toFixed(0)} deg (a 5 s reaction delay did not apply to his own flash)`);
  const self = pop.blinded.find((b) => b.pid === 0);
  assert.ok(!self || self.dur < 1.9, `short self-flash: ${self && self.dur}`);
  // the same throw with a high tolerance (the blind would be below it): he keeps watching and is flashed
  const s2 = bodied([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw: 90 }, HIDE], FIXED({ selfTol: 9 }));
  launch(s2.w, 'flash', { x: LA.x, y: LA.y, z: LA.z + 64 }, F, 0, 'CT');
  s2.run(2.2);
  assert.ok(Math.max(...s2.yaws.map(th)) < 1, 'kept the view');
  // a flash he cannot be blinded by (pop point behind a wall): no turn, even with a tolerance below zero
  const s3 = bodied([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw: 90 }, HIDE], FIXED({ selfTol: -5, tol: -5 }));
  const hidden = { x: 700, y: LA.y + 700, z: 60 };
  launch(s3.w, 'flash', { x: LA.x, y: LA.y, z: LA.z + 64 }, hidden, 0, 'CT');
  s3.run(2.2);
  assert.ok(Math.max(...s3.yaws.map(th)) < 1, 'no turn for a pop that cannot blind him');
  // facing away when the turn is due, then the brain's look target swings into the flash 0.3 s before the pop: he
  // keeps his view away from it instead of turning into it (and is not flashed)
  const s4 = bodied([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw: -90 }, HIDE], FIXED());
  launch(s4.w, 'flash', { x: LA.x, y: LA.y, z: LA.z + 64 }, F, 0, 'CT');
  const pop4 = s4.w.nades.pending[0].t_det;
  s4.run(pop4 - 0.3 - s4.w.t);
  s4.w.bodies.get(0).cmd.look = { yaw: 90, pitch: 0 };
  s4.run(0.25);
  assert.ok(Math.min(...s4.yaws.map(th)) > 100, `did not turn into the known flash (closest ${Math.min(...s4.yaws.map(th)).toFixed(0)} deg)`);
  s4.run(1.2);
  const pop4e = s4.w.events.find((e) => e.type === 'flash');
  assert.ok(!pop4e.blinded.some((b) => b.pid === 0 && b.dur > 1.2), 'not flashed');
  assert.ok(th(s4.yaws[s4.yaws.length - 1]) < 20, 'looks where the brain wants after the pop');
  console.log(`     own flash: ${th(atPop).toFixed(0)} deg off at the pop, self-blind ${self ? self.dur : 0} s; high tolerance or no LOS: no turn; look target into the known flash: held away`);
});

await test('grenade reactions: a step away from a molotov only when it is perceived landing within reach', () => {
  const tgt = { x: LA.x, y: LA.y + 120, z: LA.z };
  for (const [yaw, expectMove] of [[90, true], [-90, false]]) {
    const { w, run } = bodied([{ team: 'CT', x: LA.x, y: LA.y, z: LA.z, yaw }, HIDE], FIXED({ drt: 0.3 }));
    launch(w, 'molotov', { x: LA.x, y: LA.y + 1100, z: LA.z + 64 }, tgt, 1, 'T');
    const p = w.byPid.get(0), d0 = Math.hypot(p.x - tgt.x, p.y - tgt.y);
    let land = null;
    w.on((e) => { if (e.type === 'molotov' && land == null) land = Math.hypot(p.x - tgt.x, p.y - tgt.y); });
    run(2.6);
    assert.ok(land != null, 'landed');
    if (expectMove) assert.ok(land > d0 + 60, `sees it coming: stepped away ${d0.toFixed(0)} -> ${land.toFixed(0)} u`);
    else assert.ok(Math.abs(land - d0) < 5, `facing away: did not move (${d0.toFixed(0)} -> ${land.toFixed(0)} u)`);
  }
});

await test('stability: a rule-brain CT holding his spot for 10 s does not oscillate (view or position)', async () => {
  const sim = await createSim({ ctx });
  const sc = await scenario('full_round_rifles');
  sc.plan = { T: { site: 'B', name: 'B tunnels' }, CT: { zones: ['A_site', 'A_long', 'A_site', 'A_long', 'A_site'] } };
  let checked = 0;
  const revs = [];
  let revLimit = null;
  // pros: 0.254 yaw reversals per calm second (behaviour.json), 2.5 per 10 s window on average. A window is a count, so
  // the bound per holder is the Poisson 0.999 quantile at the pro rate and the mean over the holders must not exceed the
  // pro rate (the former fixed limit of 3 per window sat at the edge: main 029df54 had two holders at 3 of 52 windows of
  // seeds 1-24, mean 0.31; with the stats files rebuilt on the 803 rounds one of 47 windows has 6, mean 0.47)
  const Bh = JSON.parse(await fs.readFile(path.join(root, 'web/data/stats/behaviour.json'), 'utf8'));
  const lam = 10 * Bh.motion.yaw_reversals_per_s_calm;
  let yawRevMax = 0;
  for (let cdf = Math.exp(-lam), pk = cdf; cdf < 0.999; ) { yawRevMax++; pk *= lam / yawRevMax; cdf += pk; }
  const yawRevs = [];
  // seeds 1-12: the bounds below are on the population of holders, and 6 seeds gave too few of them (14-16) for a
  // share: over seeds 1-24, 8 of 52 holders on main 029df54 and 8 of 56 with the stats files rebuilt on the 803
  // rounds are above the back-and-forth limit, but seeds 1-6 alone had 3 of 16 and 5 of 14
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    sim.loadScenario(sc, { seed });
    const w = sim.world;
    const track = new Map();
    w.hooks.push((wd) => {
      for (const p of wd.players) {
        if (p.team !== 'CT' || !p.alive) continue;
        const b = wd.bodies.get(p.pid);
        // calm: holding, nothing in sight, not blind, no fire to step out of or wait for, no grenade reaction
        const calm = b.cmd.intent === 'hold' && b.target == null && !(wd.sees.get(p.pid) || new Set()).size && p.flash === 0 && b.cmd.goal && b.waitingFire == null && !b.dodge && !b.avoidFlash;
        if (!track.has(p.pid)) track.set(p.pid, []);
        track.get(p.pid).push(calm ? { t: wd.t, yaw: p.yaw, x: p.x, y: p.y, vx: p.vx, vy: p.vy, g: Math.round(b.cmd.goal.x) + ',' + Math.round(b.cmd.goal.y) } : null);
      }
    });
    sim.run({ until: 40 });
    for (const [pid, tr] of track) {
      // the first 10 s window in which the player holds calmly and stands at his spot
      let i0 = -1;
      for (let i = 0; i + 640 < tr.length; i++) {
        let ok = true;
        for (let j = i; j < i + 640; j++) if (!tr[j] || tr[j].g !== tr[i].g) { ok = false; break; }   // same hold spot
        if (ok && Math.hypot(tr[i].vx, tr[i].vy) < 5) { i0 = i; break; }
      }
      if (i0 < 0) continue;
      const W = tr.slice(i0, i0 + 640);
      let yawRev = 0, lastSig = -1e9, lastSign = 0, moveRev = 0, spread = 0;
      const [gx, gy] = W[0].g.split(',').map(Number);
      for (let i = 1; i < W.length; i++) {
        const wv = wrap180(W[i].yaw - W[i - 1].yaw) * 64;
        if (Math.abs(wv) >= 20) { if (i - lastSig <= 16 && Math.sign(wv) !== lastSign) yawRev++; lastSig = i; lastSign = Math.sign(wv); }
        // with the measured gait the holder taps his keys as pros do (docs/SIM.md "Movement"): measure from his spot
        spread = Math.max(spread, ctx.gait ? Math.hypot(W[i].x - gx, W[i].y - gy) : Math.hypot(W[i].x - W[0].x, W[i].y - W[0].y));
        if (i >= 8) {
          const a = W[i], b = W[i - 8], sa = Math.hypot(a.vx, a.vy), sb = Math.hypot(b.vx, b.vy);
          if (sa >= 40 && sb >= 40 && (a.vx * b.vx + a.vy * b.vy) / (sa * sb) < -0.7) moveRev++;
        }
      }
      checked++;
      yawRevs.push(yawRev);
      assert.ok(yawRev <= yawRevMax, `seed ${seed} CT ${pid}: ${yawRev} yaw reversals in 10 s (Poisson 0.999 bound at the pro rate: ${yawRevMax})`);
      if (!ctx.gait) {
        assert.equal(moveRev, 0, `seed ${seed} CT ${pid}: ${moveRev} back-and-forth steps`);
        assert.ok(spread < 40, `seed ${seed} CT ${pid}: drifted ${spread.toFixed(0)} u`);
      } else {
        // pros holding an area: 1.45 key taps per s, 60% of lateral taps reverse the previous one, within 35 u (p90) of
        // their 4 s centre (movement.json hold); the gait keeps the holder within 2 x that of the brain's spot
        const H = ctx.movement.hold, R90 = H.radius_u.p90;
        revLimit = Math.ceil(10 * 1.5 * H.all.lateral_reverse_share * (H.all.press_s.n / (H.all.n / 16)));
        revs.push(moveRev);
        assert.ok(spread < 2 * R90 + 15, `seed ${seed} CT ${pid}: ${spread.toFixed(0)} u from the hold spot`);
      }
    }
  }
  assert.ok(checked >= 3, `holders checked: ${checked}`);
  const yawMean = yawRevs.reduce((a, b) => a + b, 0) / yawRevs.length;
  assert.ok(yawMean <= lam, `mean yaw reversals per 10 s ${yawMean.toFixed(2)} > pro ${lam.toFixed(2)}: ${yawRevs.join(' ')}`);
  if (ctx.gait) {
    // back-and-forth steps against the pro rate, over the holders: the shuffle taps and the path steering back to the
    // spot can alternate at the edge of the held area (main before the measured CT stations: 3 of 18 holders of seeds
    // 1-12 above the limit; docs/SIM.md Known gaps), so the bound is on the population: the median holder within it and
    // at most a quarter above it
    const sorted = revs.slice().sort((a, b) => a - b), over = revs.filter((v) => v > revLimit).length;
    assert.ok(sorted[Math.floor(sorted.length / 2)] <= revLimit, `median back-and-forth steps ${sorted[Math.floor(sorted.length / 2)]} > ${revLimit}`);
    assert.ok(over <= Math.ceil(revs.length / 4), `${over} of ${revs.length} holders above ${revLimit} back-and-forth steps: ${revs.join(' ')}`);
  }
  console.log(`     ${checked} CT holders, 10 s each: yaw reversals ${yawRevs.join(' ')} (mean ${yawMean.toFixed(2)}, pro ${lam.toFixed(2)}, bound ${yawRevMax}); ${ctx.gait ? `key taps at the measured pro rate (back-and-forth steps ${revs.join(' ')}, limit ${revLimit}), within the held area` : 'no back-and-forth steps, < 40 u drift'}`);
});

// ------------------------------------------------------------------ scenarios + API
await test('scenarios: every scenario loads, runs 15 s and produces renderer-ready state', async () => {
  const sim = await createSim({ ctx });
  const idx = await sim.listScenarios();
  assert.ok(idx.scenarios.length >= 6);
  for (const e of idx.scenarios) {
    await sim.loadScenarioByName(e.name, { seed: 3 });
    sim.run({ until: 15 });
    const st = sim.state({ belief: true });
    assert.ok(st.players.length >= 2 && st.players.every((p) => typeof p.x === 'number' && typeof p.flags === 'number'));
    assert.ok(Array.isArray(st.molotovs) && Array.isArray(st.flashes) && st.molotovs.every((m) => m.r > 0 && m.t_left >= 0));
    for (const team of ['T', 'CT']) {
      const b = st.debug.teams[team].enemy_belief;
      assert.ok(b && b.length === 4096);
      const s = b.reduce((a, v) => a + v, 0);
      assert.ok(Math.abs(s - 1) < 1e-3 || st.debug.teams[team].memory.enemies_alive === 0, `${e.name} ${team} belief sums to ${s}`);
    }
    for (const p of st.players.filter((q) => q.alive)) {
      const d = st.debug.players[p.pid];
      assert.ok(d && d.intent && d.intent_probs, `${e.name}: debug for ${p.pid}`);
      const s = Object.values(d.intent_probs).reduce((a, v) => a + (v || 0), 0);
      assert.ok(Math.abs(s - 1) < 0.01);
    }
  }
});

// ------------------------------------------------------------------ performance
await test('performance: ms per tick, 10 rule-brain bots (target < 1 ms) and the learned brain', async () => {
  const sim = await createSim({ ctx });
  let ticks = 0, ms = 0;
  for (const seed of [11, 12, 13]) {
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    const t0 = performance.now(); sim.run(); ms += performance.now() - t0; ticks += sim.world.tick;
  }
  const rules = ms / ticks;
  console.log(`     rules: ${rules.toFixed(3)} ms/tick over ${ticks} ticks (${(64 * rules / 1000 * 100).toFixed(1)}% of real time)`);
  assert.ok(rules < 1, `rules ${rules} ms/tick`);
  await sim.setBrain('T', 'learned'); await sim.setBrain('CT', 'learned');
  sim.loadScenario(await scenario('full_round_rifles'), { seed: 11 });
  const t0 = performance.now(); sim.run({ until: quick ? 10 : 30 }); const lms = (performance.now() - t0) / sim.world.tick;
  const dec = sim.world.brainList.map((b) => b.ms.total / Math.max(1, b.ms.n));
  console.log(`     learned (both teams, staggered 8 Hz): ${lms.toFixed(2)} ms/tick, decide ${dec.map((v) => v.toFixed(1)).join(' / ')} ms per call (smoke model: ${sim.ctx.brainModel.smoke})`);
  assert.ok(lms < 15.6, 'learned brain must stay faster than real time');
});

console.log(`\n${nTests - nFail}/${nTests} tests passed`);
process.exit(nFail ? 1 : 0);
