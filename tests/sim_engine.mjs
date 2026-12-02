// Simulator engine tests (node): physics, nav containment, LOS, damage, bomb timers, determinism,
// no-wallhack, scenarios, performance.   Run: node tests/sim_engine.mjs [--quick]
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch, validateScenario } from '../web/js/sim/index.js';
import { makeMovement } from '../web/js/sim/movement.js';
import { makeRng } from '../web/js/sim/rng.js';
import { World, DT, parseUtility } from '../web/js/sim/world.js';
import { Body } from '../web/js/sim/body.js';
import { Grenades, fireNoticed, heSplit, fireDamageOver } from '../web/js/sim/grenades.js';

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
  // hit chance: table value for a first shot, aim error falloff, spray normalisation keeps the table mean
  const base = ctx.combat.hit_prob.rifle.standing[1];
  const h1 = cb.hitChance({ cat: 'rifle', moving: false, dist: 700, aimErrDeg: 0, shotIndex: 1 });
  assert.ok(h1 >= base && h1 < base * 1.3, `first-shot ${h1} vs table ${base}`);
  assert.ok(cb.hitChance({ cat: 'rifle', moving: false, dist: 700, aimErrDeg: 12 }) === 0);
  assert.ok(cb.hitChance({ cat: 'rifle', moving: true, dist: 700 }) < h1);
  // null bins fall back to the nearest non-null bin (SMG 2000-3000 u is null)
  assert.ok(cb.tableValue('smg', false, 2500) === ctx.combat.hit_prob.smg.standing[3]);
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

// ------------------------------------------------------------------ determinism
await test('determinism: same seed -> identical round; other seed -> different round', async () => {
  const run = async (seed) => {
    const sim = await createSim({ ctx });
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    sim.run();
    const w = sim.world;
    return JSON.stringify({ ev: w.events, p: w.players.map((p) => [p.x, p.y, p.hp, p.yaw]) });
  };
  const a = await run(7), b = await run(7), c = await run(8);
  assert.equal(a, b);
  assert.notEqual(a, c);
  // the compared rounds include every grenade type
  const types = new Set(JSON.parse(a).ev.map((e) => e.type));
  for (const k of ['smoke', 'flash', 'he', 'molotov', 'molotov_end']) assert.ok(types.has(k), `determinism round without ${k}`);
});

// ------------------------------------------------------------------ no wallhack
// (1) a body only ever targets / shoots an enemy it sees right now; (2) during every rule-brain decision, the
// kinematics (x, y, z, velocity, yaw, hp, weapon) of an enemy are read only while that enemy is seen by the team.
await test('no wallhack: targets and fire only at seen enemies; the rule brain reads enemies only through memory', async () => {
  const SENSITIVE = new Set(['x', 'y', 'z', 'vx', 'vy', 'vz', 'yaw', 'pitch', 'hp', 'armor', 'weapon_id', 'ai', 'has_bomb', 'has_defuser']);
  let checks = 0, reads = 0, fireLearn = 0, nadeHeard = 0, fireReads = 0;
  const violations = [];
  for (const seed of quick ? [1, 2] : [1, 2, 3, 4, 5, 6]) {
    const sim = await createSim({ ctx });
    sim.loadScenario(await scenario('full_round_rifles'), { seed });
    const w = sim.world;
    // grenades: brains and bodies reach fires only through knownFires(team), never the world's lists of fires or of
    // grenades in flight; a team learns of a fire only by throwing it, hearing it, seeing it or burning in it; the
    // perceived detonations (heardNades) follow the hearing / sight rule
    const G = w.nades;
    let inBrain = false, inKnown = 0;
    for (const key of ['fires', 'pending']) {
      let arr = G[key];
      Object.defineProperty(G, key, { get() { if (inBrain && !inKnown) violations.push(`seed ${seed} t ${w.t.toFixed(2)}: a brain read nades.${key}`); return arr; }, set(v) { arr = v; } });
    }
    const known = G.knownFires.bind(G);
    G.knownFires = (team) => { inKnown++; try { const r = known(team); fireReads += r.length; return r; } finally { inKnown--; } };
    const learn = G._learn.bind(G);
    G._learn = (f, team) => {
      if (!f.known[team]) {
        fireLearn++;
        inKnown++;
        const ok = team === f.team || w.players.some((p) => p.alive && p.team === team && (fireNoticed(w, p, f, G.R) || G.inFire(f, p.x, p.y, p.z)));
        inKnown--;
        if (!ok) violations.push(`seed ${seed} t ${w.t.toFixed(2)}: team ${team} learned of fire ${f.id} without perceiving it`);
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
      nadeHeard++;
      if (rec.known[other] !== expect) violations.push(`seed ${seed}: ${kind} perception of team ${other} is ${rec.known[other]}, expected ${expect}`);
    };
    for (const b of w.brainList) {
      const orig = b.tick.bind(b);
      b.tick = (wd, team) => {
        const mem = wd.memory[b.team];
        const realPlayers = wd.players, realById = wd.byPid;
        const wrap = (p) => (p.team === b.team ? p : new Proxy(p, { get(o, k) {
          if (SENSITIVE.has(k)) {
            reads++;
            const e = mem.enemies.get(o.pid);
            if (!e || !e.seen_by.length) violations.push(`seed ${seed} t ${wd.t.toFixed(2)}: ${b.team} brain read ${String(k)} of unseen enemy ${o.pid}`);
          }
          return o[k];
        } }));
        const proxied = realPlayers.map(wrap);
        wd.players = proxied; wd.byPid = new Map(proxied.map((p) => [p.pid, p]));
        inBrain = true;
        try { orig(wd, team); } finally { wd.players = realPlayers; wd.byPid = realById; inBrain = false; }
      };
    }
    w.hooks.push((wd) => {
      for (const p of wd.players) {
        if (!p.alive) continue;
        const body = wd.bodies.get(p.pid);
        if (body.target != null) {
          checks++;
          if (!wd.playerSees(p.pid, body.target)) violations.push(`seed ${seed} t ${wd.t.toFixed(2)}: ${p.pid} targets unseen ${body.target}`);
          const e = wd.memory[p.team].view(p.pid).get(body.target);     // his own knowledge (direct + calls)
          if (!e || e.source === 'none') violations.push(`seed ${seed}: target ${body.target} unknown to the player`);
        }
      }
    });
    w.hooks.push(Object.assign(() => {}, { onShot: (wd, s) => { if (s.target != null && !wd.playerSees(s.shooter, s.target)) violations.push(`seed ${seed}: shot at unseen ${s.target}`); } }));
    sim.run();
  }
  console.log(`     ${checks} target checks, ${reads} enemy-state reads by the rule brain (all while seen); ${fireLearn} fire discoveries, ${nadeHeard} perceived detonations, ${fireReads} known-fire reads (all legitimate)`);
  assert.ok(checks > 1000 && reads > 0 && fireLearn > 0 && nadeHeard > 0);
  assert.deepEqual(violations.slice(0, 5), []);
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
