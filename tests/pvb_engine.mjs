// Pros vs bots engine tests (node): the recorded side follows the recording, recorded grenades and shots resolve by the
// sim's rules, the drop-out rule, the hand-over, determinism and no wallhack for the bots.
//   Run: node tests/pvb_engine.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch } from '../web/js/sim/index.js';
import { prepareRecording, PvbRound, sampleTrack, windowStarts } from '../web/js/sim/recorded.js';
import { makeShotModel, hitboxes, rayCapsule } from '../web/js/sim/shotmodel.js';
import { recordingFrames, labelAt } from '../web/js/sim/pvbmetrics.js';
import { makeRng } from '../web/js/sim/rng.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = await loadContext({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
const smJson = JSON.parse(await fs.readFile(path.join(root, 'web/data/pvb/shot_model.json'), 'utf8'));
const sm = makeShotModel(ctx.weapons, smJson);
const extras = JSON.parse(await fs.readFile(path.join(root, 'web/data/pvb/extras.json'), 'utf8')).rounds;
const index = JSON.parse(await fs.readFile(path.join(root, 'web/data/replays/index.json'), 'utf8'));
const shipped = async (id) => {
  const e = index.find((x) => x.id === id);
  return prepareRecording(JSON.parse(await fs.readFile(path.join(root, 'web/data/replays', e.file), 'utf8')), { extras: extras[id], duration: e.duration, id });
};
let nTests = 0, nFail = 0;
const test = async (name, fn) => {
  nTests++;
  const t0 = performance.now();
  try { await fn(); console.log(`ok   ${name} (${(performance.now() - t0).toFixed(0)} ms)`); }
  catch (e) { nFail++; console.log(`FAIL ${name}\n     ${e.stack.split('\n').slice(0, 5).join('\n     ')}`); }
};

// A synthetic replay (format v1): players [{ pid, team, at: (t) => [x, y, z, yaw, pitch], hp, armor, weapon, flags, die }].
function makeDoc(players, events, seconds) {
  const hz = 16, n = Math.round(seconds * hz) + 1;
  const tracks = players.map((p) => {
    const tr = { pid: p.pid, team: p.team, x: [], y: [], z: [], yaw: [], pitch: [], hp: [], armor: [], weapon: [], place: [], flags: [] };
    for (let i = 0; i < n; i++) {
      const t = i / hz, [x, y, z, yaw, pitch] = p.at(t);
      const alive = p.die == null || t < p.die;
      tr.x.push(x); tr.y.push(y); tr.z.push(z); tr.yaw.push(yaw); tr.pitch.push(pitch);
      tr.hp.push(alive ? p.hp ?? 100 : 0); tr.armor.push(p.armor ?? 100); tr.weapon.push(p.weapon ?? 7); tr.place.push(0);
      tr.flags.push((alive ? 1 : 0) | (p.flags ?? 0));
    }
    tr.kit = [[0, 1, [p.weapon ?? 7, p.team === 'T' ? 4 : 61, p.team === 'T' ? 59 : 42]]];
    return tr;
  });
  return { version: 1, map: 'de_dust2', match_id: 'synthetic', round_idx: 0, hz, start_tick: 0, n, winner: 'T', reason: 'ct_killed',
    places: [''], tracks, events, round_end_f: (n - 1) - 0.5, plant_f: null };
}
const still = (x, y, z, yaw, pitch = 0) => () => [x, y, z, yaw, pitch];
const LONG_T = [1290, 1233, 2], LONG_CT = [1290, 2007, 3];
const run = async (rec, o) => { const sim = await createSim({ ctx }); const pvb = new PvbRound(sim, rec, { shotModel: sm, seed: 1, ...o }); await pvb.init(); return { sim, pvb, w: pvb.world }; };

// ------------------------------------------------------------------ the recorded side follows the recording
await test('recorded side: every living pro is exactly at his recorded pose on every tick; before the hand-over both sides are, with recorded hp and deaths', async () => {
  const rec = await shipped('16d22dd71d_r02');
  let checks = 0, maxErr = 0, hpChecks = 0;
  for (const [side, start] of [['CT', 0], ['T', 45]]) {
    const sim = await createSim({ ctx });
    const pvb = new PvbRound(sim, rec, { botSide: side, start, brain: 'rules', seed: 2, shotModel: sm });
    await pvb.init();
    const w = pvb.world;
    // after the hand-over: the pros follow the recording; the bots are sim players
    w.hooks.push((wd) => {
      for (const p of wd.players) {
        if (p.team === side || !p.alive) continue;
        const s = sampleTrack(rec.tracks.get(p.pid), wd.t, rec.hz);
        maxErr = Math.max(maxErr, Math.hypot(p.x - s.x, p.y - s.y, p.z - s.z), Math.abs(((p.yaw - s.yaw + 540) % 360) - 180), Math.abs(p.pitch - s.pitch));
        checks++;
      }
    });
    pvb.run({ until: 'end' });
    // a pro who is not alive at the end was killed in the sim (kill event) or dropped out at the end of his recording
    for (const p of w.players) {
      if (p.team === side || p.alive) continue;
      const k = w.events.find((e) => e.type === 'kill' && e.pid === p.pid);
      if (p.dropped) {
        const d = w.events.find((e) => e.type === 'dropout' && e.pid === p.pid);
        assert.ok(d && Math.abs(d.t - rec.recEnd.get(p.pid)) < 1 / 64 + 1e-6, `P${p.pid} dropped at ${d && d.t} vs recording end ${rec.recEnd.get(p.pid)}`);
        assert.ok(!k || k.rec, 'a dropped pro has no sim kill');
      } else assert.ok(k, `P${p.pid} dead without a kill`);
    }
  }
  // replay phase: both sides recorded, hp and deaths from the recording
  const sim = await createSim({ ctx });
  const pvb = new PvbRound(sim, rec, { botSide: 'CT', start: 60, brain: 'still', seed: 1, shotModel: sm });
  const origAttach = pvb._attach.bind(pvb);
  pvb._attach = (w) => {
    origAttach(w);
    w.hooks.push((wd) => {
      if (pvb.handedOver) return;
      for (const p of wd.players) {
        const dead = wd.t >= rec.deathT.get(p.pid) - 1e-9;
        assert.equal(p.alive, !dead, `P${p.pid} alive ${p.alive} at ${wd.t} (recorded death ${rec.deathT.get(p.pid)})`);
        if (!p.alive) continue;
        const s = sampleTrack(rec.tracks.get(p.pid), wd.t, rec.hz);
        maxErr = Math.max(maxErr, Math.hypot(p.x - s.x, p.y - s.y, p.z - s.z));
        assert.equal(p.hp, Math.max(1, s.hp)); hpChecks++;
      }
    });
  };
  await pvb.init();
  console.log(`     ${checks} pro poses after the hand-over and ${hpChecks} replay-phase poses / hp checked, max error ${maxErr.toExponential(1)} (u or deg)`);
  assert.ok(checks > 1000 && hpChecks > 1000);
  assert.ok(maxErr < 1e-6);
});

await test('hand-over: the bots start from the real players\' state (position, hp, kit) and their team knows what the real team knew', async () => {
  const rec = await shipped('16d22dd71d_r02');
  const { w, pvb } = await run(rec, { botSide: 'T', start: 45, brain: 'rules' });
  let n = 0;
  for (const p of w.players.filter((q) => q.team === 'T')) {
    const s = sampleTrack(rec.tracks.get(p.pid), pvb.t0, rec.hz);
    assert.equal(p.alive, rec.deathT.get(p.pid) > pvb.t0);
    if (!p.alive) continue;
    n++;
    assert.ok(Math.hypot(p.x - s.x, p.y - s.y) < 40, `P${p.pid} starts ${Math.hypot(p.x - s.x, p.y - s.y).toFixed(1)} u from the real player`);
    assert.equal(p.hp, Math.max(1, s.hp));
    assert.ok(w.bodies.get(p.pid), 'bot has a body');
    assert.ok(['rifle', 'smg', 'sniper', 'pistol', 'shotgun', 'mg'].includes(ctx.cb.category(p.weapon_id)));
  }
  const mem = w.memory.T.snapshot();
  const known = mem.enemies.filter((e) => e.source !== 'none').length;
  console.log(`     ${n} T bots at +45 s; the T memory holds ${known} of 5 CTs with information from the replayed 45 s`);
  assert.ok(n > 0 && known > 0);
  assert.ok(w.brainList.some((b) => b.team === 'T' && b.kind === 'rules') && w.brainList.some((b) => b.team === 'CT' && b.kind === 'recorded'));
});

await test('hand-over: the new brain\'s recent events (decide.js RecentEvents) hold the kills and hits of the replayed part', async () => {
  const rec = await shipped('16d22dd71d_r00');
  const t45 = windowStarts(rec).find((x) => x.key === 't45');
  for (const side of ['T', 'CT']) {
    const { w, pvb } = await run(rec, { botSide: side, start: t45.t, brain: 'rules' });
    const br = w.brainList.find((b) => b.team === side && b.kind === 'rules');
    assert.ok(br && br.recent, 'the rule brain has its recent events');
    const kills = w.events.filter((e) => e.type === 'kill');
    const last10 = kills.filter((e) => e.t >= w.t - 10);
    const deaths = [...br.recent.deaths.T, ...br.recent.deaths.CT];
    assert.ok(last10.length > 0, 'the window has kills in its last 10 s');
    assert.equal(deaths.length, kills.length);
    for (const k of kills) assert.ok(deaths.some((d) => d.pid === k.pid && Math.abs(d.t - k.t) < 1e-9), `death of P${k.pid} at ${k.t}`);
    const team = new Map(w.players.map((p) => [p.pid, p.team]));
    const hits = rec.events.filter((e) => e.type === 'hurt' && e.t <= pvb.t0 && e.attacker != null && e.dmg > 0 && team.get(e.attacker) && team.get(e.attacker) !== team.get(e.pid));
    const got = [...br.recent.hurts.values()].reduce((s, a) => s + a.length, 0);
    assert.ok(hits.length > 0);
    assert.equal(got, hits.length, 'every recorded hit before the hand-over, both sides');
    // a victim's hurt_age is measured from the recorded time of his last hit
    const v = hits[hits.length - 1];
    const pv = w.byPid.get(v.pid);
    const lastT = Math.max(...hits.filter((h) => h.pid === v.pid).map((h) => h.t));
    assert.ok(Math.abs(br.recent.of(pv, pv.team, w).hurt_age - (w.t - lastT)) < 1e-9);
    console.log(`     ${side} bots at ${pvb.t0.toFixed(1)} s: ${deaths.length} deaths (${last10.length} in the last 10 s), ${got} recorded hits replayed`);
  }
});

// ------------------------------------------------------------------ recorded grenades
await test('recorded grenades: every grenade of a living thrower detonates in the sim at the recorded time and point, with the sim\'s effects', async () => {
  const rec = await shipped('16d22dd71d_r02');
  const { w, pvb } = await run(rec, { botSide: 'CT', start: 0, brain: 'rules' });
  const thrown = [];
  const alive0 = new Map();
  w.hooks.push((wd) => { for (const g of rec.nades) if (Math.abs(g.tRel - wd.t) < 0.5 / 64 && !alive0.has(g)) alive0.set(g, wd.byPid.get(g.pid).alive); });
  pvb.run({ until: 'end' });
  let matched = 0, effects = 0;
  for (const g of rec.nades) {
    if (g.tDet > w.t || g.tRel > w.t) continue;
    const thrower = w.byPid.get(g.pid);
    const aliveAtRelease = alive0.has(g) ? alive0.get(g) : thrower.alive;
    const ev = w.events.find((e) => e.type === g.kind && e.pid === g.pid && Math.abs(e.t - g.tDet) <= 1.5 / 64);
    if (!aliveAtRelease) { assert.ok(!ev || ev.rec, `grenade of a dead thrower P${g.pid} detonated`); continue; }
    assert.ok(ev, `${g.kind} of P${g.pid} at ${g.tDet.toFixed(2)} s missing`);
    const tol = g.kind === 'molotov' ? 250 : 1;      // a fire starts on the nav mesh under the landing point
    assert.ok(Math.hypot(ev.x - g.x, ev.y - g.y) <= tol, `${g.kind} lands ${Math.hypot(ev.x - g.x, ev.y - g.y).toFixed(0)} u off`);
    matched++;
    thrown.push(g.kind);
    if (g.kind === 'flash' && Array.isArray(ev.blinded)) effects++;
    if (g.kind === 'molotov' && w.events.some((e) => e.type === 'molotov_end' && e.pid === g.pid && e.t > ev.t)) effects++;
  }
  console.log(`     ${matched} recorded grenades detonated on time and on the point (${[...new Set(thrown)].join(', ')}); ${effects} with sim effects checked`);
  assert.ok(matched >= 5 && effects >= 2 && new Set(thrown).size >= 3);
});

await test('recorded HE: a bot next to the recorded detonation takes the sim HE damage (99 x Gaussian falloff, armor split)', async () => {
  // a T pro throws an HE (fire event with weapon 44, detonation 1.72 s later) next to a still CT bot on Long A
  const he = { x: LONG_CT[0] + 60, y: LONG_CT[1], z: LONG_CT[2] + 30 };
  const doc = makeDoc([
    { pid: 0, team: 'T', at: still(...LONG_T, 90), weapon: 44 },
    { pid: 5, team: 'CT', at: still(...LONG_CT, 90), armor: 0 },   // facing away
  ], [{ f: 8, type: 'fire', pid: 0, weapon: 44, x: LONG_T[0], y: LONG_T[1], z: LONG_T[2] }, { f: 8 + 1.72 * 16, type: 'he', pid: 0, ...he }], 6);
  const rec = prepareRecording(doc);
  const { w, pvb } = await run(rec, { botSide: 'CT', start: 0, brain: 'still' });
  const bot = w.byPid.get(5);
  let hurt = null;
  w.on((e) => { if (e.type === 'hurt' && e.pid === 5 && e.weapon === 44) hurt = { ...e, bx: bot.x, by: bot.y, bz: bot.z }; });
  pvb.run({ until: 3 });
  assert.ok(hurt, 'the bot took HE damage');
  const d = Math.hypot(hurt.bx - he.x, hurt.by - he.y, hurt.bz + 36 - he.z);
  const raw = 99 * Math.exp(-(d * d) / (2 * (350 / 3) ** 2));
  assert.equal(hurt.dmg, Math.floor(raw));
  assert.equal(hurt.attacker, 0);
  console.log(`     HE ${d.toFixed(0)} u from the bot's centre: ${hurt.dmg} HP (formula ${raw.toFixed(1)})`);
});

// ------------------------------------------------------------------ recorded shots
await test('recorded shots: traced from the recorded view against hitboxes: head / chest hits do the CS damage, a shot 10 deg off and a shot into a wall miss', async () => {
  const eye = LONG_T[2] + 64;
  const tgt = (dz) => { const d = Math.hypot(LONG_CT[0] - LONG_T[0], LONG_CT[1] - LONG_T[1]); return -Math.atan2(LONG_CT[2] + dz - eye, d) * 180 / Math.PI; };
  const yaw0 = Math.atan2(LONG_CT[1] - LONG_T[1], LONG_CT[0] - LONG_T[0]) * 180 / Math.PI;
  const shoot = async (yawOff, pitch, weapon = 9, opts = {}) => {
    const doc = makeDoc([
      { pid: 0, team: 'T', at: still(...(opts.from || LONG_T), yaw0 + yawOff, pitch), weapon, flags: weapon === 9 ? 4 : 0 },
      { pid: 5, team: 'CT', at: still(...LONG_CT, 90), armor: 100 },     // facing away: the bot cannot shoot first
    ], [{ f: 2, type: 'fire', pid: 0, weapon, x: (opts.from || LONG_T)[0], y: (opts.from || LONG_T)[1], z: (opts.from || LONG_T)[2], yaw: yaw0 + yawOff, pitch, spd: 0, duck: 0, sc: weapon === 9 ? 1 : 0, air: 0 }], 4);
    const rec = prepareRecording(doc);
    const { w, pvb } = await run(rec, { botSide: 'CT', start: 0, brain: 'still' });
    const hurts = [];
    w.on((e) => { if (e.type === 'hurt' && e.attacker === 0) hurts.push(e); });
    pvb.run({ until: 0.5 });
    return { hurts, w, shots: pvb.shots };
  };
  // scoped AWP at the centre of the (measured) head capsule (inaccuracy 0.002 rad: 1.5 u at 775 u)
  const zOf = (g) => sm.layout.stand.find((c) => c[0] === g)[1][2];
  const zBot = ctx.nav.nearest(...LONG_CT, 300).z;
  const head = await shoot(0, tgt(zOf('head') + zBot - LONG_CT[2]));
  assert.equal(head.hurts.length, 1, 'head shot hits');
  assert.equal(head.hurts[0].hitgroup, 'head');
  assert.equal(head.hurts[0].dmg, 100, 'an AWP head shot kills');
  assert.ok(head.w.events.some((e) => e.type === 'kill' && e.pid === 5 && e.attacker === 0));
  assert.equal(head.w.reason, 'ct_killed', 'the pros win when the bots are all dead');
  // chest with a Desert Eagle (inaccuracy 0.0042 rad standing: 3.3 u at 775 u, inside the 7.5 u chest capsule): CS armor formula
  const chest = await shoot(0, tgt(zOf('chest') + zBot - LONG_CT[2]), 1);
  assert.equal(chest.hurts.length, 1);
  assert.equal(chest.hurts[0].hitgroup, 'chest');
  const dist = chest.shots[0].hits[0].dist;
  assert.equal(chest.hurts[0].dmg, ctx.cb.damage(1, dist, 'chest', 100, true).health);
  assert.ok(chest.hurts[0].dmg < 100 && chest.w.byPid.get(5).armor < 100);
  // 10 deg off: miss
  const off = await shoot(10, tgt(49));
  assert.equal(off.hurts.length, 0, 'a shot 10 deg off misses');
  // through a wall (T spawn -> CT spawn): miss
  const T = ctx.map.spawns.T[0];
  const wall = await (async () => {
    const yawW = Math.atan2(LONG_CT[1] - T[1], LONG_CT[0] - T[0]) * 180 / Math.PI;
    return shoot(yawW - yaw0, -Math.atan2(LONG_CT[2] + 49 - (T[2] + 64), Math.hypot(LONG_CT[0] - T[0], LONG_CT[1] - T[1])) * 180 / Math.PI, 9, { from: T });
  })();
  assert.equal(wall.hurts.length, 0, 'walls stop bullets');
  console.log(`     AWP head: ${head.hurts[0].dmg} HP (kill); Deagle chest at ${dist.toFixed(0)} u: ${chest.hurts[0].dmg} HP = formula; 10 deg off and through the wall: 0 hits`);
});

await test('shot model: recoil offsets, CS inaccuracy rule, capsule ray test, lag compensation from the data', async () => {
  // measured recoil: the AK bullet climbs above the recorded view during a spray (pitch < 0 = up)
  const r1 = sm.recoil(7, 1), r8 = sm.recoil(7, 8);
  assert.deepEqual(r1, [0, 0]);
  assert.ok(r8[0] < -3, `AK shot 8 offset ${r8[0]}`);
  // inaccuracy: standing still = stand value; running adds the move value; AWP scoped vs unscoped
  const a = sm.accuracy(7);
  assert.equal(sm.inaccuracy(7, { speed: 0 }), a.stand[0]);
  assert.ok(Math.abs(sm.inaccuracy(7, { speed: 215 }) - (a.stand[0] + a.move[0])) < 1e-9);
  assert.ok(sm.inaccuracy(9, { scoped: true }) < sm.inaccuracy(9, { scoped: false }) / 10);
  // fire penalty: a second AK shot 0.1 s after the first carries the decayed penalty
  const tr = sm.tracker();
  const s1 = tr.shot(1.0, 7), s2 = tr.shot(1.1, 7), s3 = tr.shot(2.0, 7);
  assert.equal(s1.k, 1); assert.equal(s2.k, 2); assert.equal(s3.k, 1);
  assert.ok(Math.abs(s2.penalty - a.fire[0] * Math.pow(0.1, 0.1 / a.rec_stand)) < 1e-9);
  // capsule ray test
  assert.ok(Math.abs(rayCapsule([0, 0, 0], [1, 0, 0], [10, 0, -5], [10, 0, 5], 2) - 8) < 1e-9);
  assert.equal(rayCapsule([0, 0, 0], [1, 0, 0], [10, 5, -5], [10, 5, 5], 2), -1);
  const hb = hitboxes({ x: 0, y: 0, z: 0, yaw: 0, ducking: false });
  const hbs = sm.hitboxes({ x: 0, y: 0, z: 0, yaw: 0, ducking: false }), hbc = sm.hitboxes({ x: 0, y: 0, z: 0, yaw: 0, ducking: true });
  const top = (set, g) => Math.max(...set.filter((c) => c.g === g).map((c) => Math.max(c.a[2], c.b[2]) + c.r));
  assert.ok(hb.length === hbs.length && top(hbs, 'head') > 62 && top(hbs, 'head') < 72 && top(hbc, 'head') < 56, `head top ${top(hbs, 'head')} / ${top(hbc, 'head')}`);
  assert.ok(top(hbs, 'chest') > top(hbs, 'stomach') && top(hbs, 'stomach') > top(hbs, 'leg') - 1);
  assert.ok(Number.isInteger(smJson.lag_ticks) && smJson.lag_ticks >= 0 && smJson.lag_ticks <= 12);
  console.log(`     AK spray offset at shot 8: ${r8.map((v) => v.toFixed(2)).join(', ')} deg; lag compensation ${smJson.lag_ticks} ticks`);
});

// ------------------------------------------------------------------ drop-out and round end
await test('drop-out: a pro whose recording ends alive leaves play (no kill, no credit), and the round ends undecided when no pro is left', async () => {
  const doc = makeDoc([
    { pid: 0, team: 'T', at: still(...LONG_T, 90), die: 2.0 },             // killed in reality at 2.0 s (by the real CT)
    { pid: 5, team: 'CT', at: still(...ctx.map.spawns.CT[0], 0) },         // the bot, far away, no line of sight
  ], [{ f: 32, type: 'kill', pid: 0, attacker: 5, weapon: 16, x: LONG_T[0], y: LONG_T[1], z: LONG_T[2] }], 6);
  const rec = prepareRecording(doc);
  assert.equal(rec.recEnd.get(0), 2.0);
  const { w, pvb } = await run(rec, { botSide: 'CT', start: 0, brain: 'still' });
  pvb.run({ until: 'end' });
  const d = w.events.find((e) => e.type === 'dropout');
  assert.ok(d && d.pid === 0 && Math.abs(d.t - 2.0) < 1e-6);
  assert.equal(w.events.filter((e) => e.type === 'kill').length, 0, 'no kill event for a drop-out');
  assert.equal(w.byPid.get(0).dropped, true);
  assert.equal(w.winner, null); assert.equal(w.reason, 'dropout');
  const r = pvb.result();
  assert.equal(r.outcome, 'undecided');
  assert.deepEqual(r.kills, { bots: 0, pros: 0, other: 0 });
  assert.equal(w.byPid.get(5).stats.kills, 0);
  // with a second pro still in play the round goes on after the first drop-out
  const doc2 = makeDoc([
    { pid: 0, team: 'T', at: still(...LONG_T, 90), die: 2.0 },
    { pid: 1, team: 'T', at: still(...ctx.map.spawns.T[0], 90) },
    { pid: 5, team: 'CT', at: still(...ctx.map.spawns.CT[0], 0) },
  ], [{ f: 32, type: 'kill', pid: 0, attacker: 5, weapon: 16 }], 6);
  const r2 = await run(prepareRecording(doc2), { botSide: 'CT', start: 0, brain: 'still' });
  r2.pvb.run({ until: 4 });
  assert.equal(r2.w.over, false, 'one pro still in play');
  r2.pvb.run({ until: 'end' });
  assert.equal(r2.w.reason, 'dropout');
  assert.ok(Math.abs(r2.w.endT - rec.roundEndT) < 0.1, 'the last pro drops out at the real round end');
  console.log(`     dropout at ${d.t} s, round ${w.reason} (winner ${w.winner}); with two pros the round ended at the real round end ${r2.w.endT.toFixed(2)} s`);
});

// ------------------------------------------------------------------ determinism
await test('determinism: same seed -> identical round; another seed differs', async () => {
  const rec = await shipped('b2303576eb_r02');
  const once = async (seed) => {
    const { sim, pvb } = await run(rec, { botSide: 'T', start: 20, brain: 'rules', seed });
    pvb.run({ until: 'end' });
    return JSON.stringify(sim.events().map((e) => [e.type, e.tick, e.pid, e.attacker, e.dmg, e.x, e.y]));
  };
  const a = await once(5), b = await once(5), c = await once(6);
  assert.equal(a, b);
  assert.notEqual(a, c);
  console.log(`     ${JSON.parse(a).length} events identical for seed 5; seed 6 differs`);
});

// ------------------------------------------------------------------ no wallhack for the bots
await test('no wallhack: bots target and shoot only pros they see; the rule brain reads pros only while seen', async () => {
  const SENSITIVE = new Set(['x', 'y', 'z', 'vx', 'vy', 'vz', 'yaw', 'pitch', 'hp', 'armor', 'weapon_id', 'ai', 'has_bomb', 'has_defuser']);
  const violations = [];
  let checks = 0, reads = 0;
  for (const [id, side, start] of [['16d22dd71d_r02', 'CT', 0], ['16d22dd71d_r02', 'T', 20], ['b2303576eb_r02', 'CT', 45]]) {
    const rec = await shipped(id);
    const { w, pvb } = await run(rec, { botSide: side, start, brain: 'rules', seed: 3 });
    for (const b of w.brainList) {
      if (b.team !== side) continue;
      const orig = b.tick.bind(b);
      b.tick = (wd, team) => {
        const mem = wd.memory[b.team];
        const realPlayers = wd.players, realById = wd.byPid;
        const wrap = (p) => (p.team === b.team ? p : new Proxy(p, { get(o, k) {
          if (SENSITIVE.has(k)) {
            reads++;
            const e = mem.enemies.get(o.pid);
            if (!e || !e.seen_by.length) violations.push(`${id} t ${wd.t.toFixed(2)}: ${b.team} brain read ${String(k)} of unseen pro ${o.pid}`);
          }
          return o[k];
        } }));
        const proxied = realPlayers.map(wrap);
        wd.players = proxied; wd.byPid = new Map(proxied.map((p) => [p.pid, p]));
        try { orig(wd, team); } finally { wd.players = realPlayers; wd.byPid = realById; }
      };
    }
    w.hooks.push((wd) => {
      for (const p of wd.players) {
        if (!p.alive || p.team !== side) continue;
        const body = wd.bodies.get(p.pid);
        if (body && body.target != null) { checks++; if (!wd.playerSees(p.pid, body.target)) violations.push(`${id}: bot ${p.pid} targets unseen ${body.target}`); }
      }
    });
    w.hooks.push(Object.assign(() => {}, { onShot: (wd, s) => { if (!s.recorded && s.target != null && !wd.playerSees(s.shooter, s.target)) violations.push(`${id}: shot at unseen ${s.target}`); } }));
    pvb.run({ until: 'end' });
  }
  console.log(`     ${checks} bot target checks, ${reads} pro-state reads by the rule brain (all while seen)`);
  assert.ok(checks > 50 && reads > 0);
  assert.deepEqual(violations.slice(0, 5), []);
});

// ------------------------------------------------------------------ labels and windows
await test('metrics: label rules on the recording, situation windows', async () => {
  const rec = await shipped('16d22dd71d_r02');
  const rf = recordingFrames(rec, ctx.los);
  const counts = {};
  const plants = rec.events.filter((e) => e.type === 'plant'), defuses = rec.events.filter((e) => e.type === 'defuse');
  for (let i = 0; i < rf.length; i += 4) for (const p of rf[i].pl) { const l = labelAt(rf, i, p.pid, plants, defuses); if (l) counts[l] = (counts[l] || 0) + 1; }
  const n = Object.values(counts).reduce((s, x) => s + x, 0);
  assert.ok(counts.hold / n > 0.3 && counts.rotate > 0 && counts.plant > 0, JSON.stringify(counts));
  const ws = windowStarts(rec);
  assert.deepEqual(ws.map((x) => x.key), ['start', 't20', 't45', 'plant']);
  assert.equal(ws[0].horizon, 30); assert.equal(ws[3].horizon, 15);
  console.log(`     labels on the real round: ${JSON.stringify(counts)}; windows ${ws.map((x) => `${x.key}@${x.t.toFixed(1)}`).join(', ')}`);
});

console.log(`\n${nTests - nFail}/${nTests} tests passed`);
if (nFail) process.exit(1);
