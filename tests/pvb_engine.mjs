// Pros vs bots engine tests (node): the recorded side follows the recording, recorded grenades and shots resolve by the
// sim's rules, the drop-out rule, the hand-over, determinism and no wallhack for the bots.
//   Run: node tests/pvb_engine.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createSim, loadContext, makeFileFetch } from '../web/js/sim/index.js';
import { prepareRecording, PvbRound, sampleTrack, windowStarts, replaySettings, shotHistory, gunAt, fireInputs, recordedShot, coneTarget } from '../web/js/sim/recorded.js';
import * as BL from '../web/js/sim/ballistics.js';
import { recordingFrames, labelAt } from '../web/js/sim/pvbmetrics.js';
import { makeRng } from '../web/js/sim/rng.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ctx = await loadContext({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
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
const run = async (rec, o) => { const sim = await createSim({ ctx }); const pvb = new PvbRound(sim, rec, { seed: 1, ...o }); await pvb.init(); return { sim, pvb, w: pvb.world }; };

// ------------------------------------------------------------------ the recorded side follows the recording
await test('recorded side: every living pro is exactly at his recorded pose on every tick; before the hand-over both sides are, with recorded hp and deaths', async () => {
  const rec = await shipped('16d22dd71d_r02');
  let checks = 0, maxErr = 0, hpChecks = 0;
  for (const [side, start] of [['CT', 0], ['T', 45]]) {
    const sim = await createSim({ ctx });
    const pvb = new PvbRound(sim, rec, { botSide: side, start, brain: 'rules', seed: 2 });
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
  const pvb = new PvbRound(sim, rec, { botSide: 'CT', start: 60, brain: 'still', seed: 1 });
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
await test('recorded shots: ballistics.js trace from the recorded view against the hitboxes: head / chest hits do the CS damage, a shot 10 deg off and a shot into a wall miss', async () => {
  const eye = LONG_T[2] + BL.eyeHeight(0);
  const tgt = (dz) => { const d = Math.hypot(LONG_CT[0] - LONG_T[0], LONG_CT[1] - LONG_T[1]); return -Math.atan2(LONG_CT[2] + dz - eye, d) * 180 / Math.PI; };
  const yaw0 = Math.atan2(LONG_CT[1] - LONG_T[1], LONG_CT[0] - LONG_T[0]) * 180 / Math.PI;
  // the mechanism without the replay's fitted noise (sub-tick moment and target noise; tested below)
  const exact = { subtick: false, sigma: 0, sigmaPos: 0, lagTicks: 4 };
  const shoot = async (yawOff, pitch, weapon = 9, opts = {}) => {
    const doc = makeDoc([
      { pid: 0, team: 'T', at: still(...(opts.from || LONG_T), yaw0 + yawOff, pitch), weapon, flags: weapon === 9 ? 4 : 0 },
      { pid: 5, team: 'CT', at: still(...LONG_CT, 90), armor: 100 },     // facing away: the bot cannot shoot first
    ], [{ f: 2, type: 'fire', pid: 0, weapon, x: (opts.from || LONG_T)[0], y: (opts.from || LONG_T)[1], z: (opts.from || LONG_T)[2], yaw: yaw0 + yawOff, pitch, spd: 0, duck: 0, sc: weapon === 9 ? 1 : 0, air: 0, dyaw: 0, dpitch: 0, walk: 0 }], 4);
    const rec = prepareRecording(doc);
    const { w, pvb } = await run(rec, { botSide: 'CT', start: 0, brain: 'still', replay: opts.replay || exact, seed: opts.seed || 1 });
    const hurts = [];
    w.on((e) => { if (e.type === 'hurt' && e.attacker === 0) hurts.push(e); });
    pvb.run({ until: 0.5 });
    return { hurts, w, shots: pvb.shots };
  };
  // scoped AWP at the centre of the head capsule (ballistics.js head_0, 66 above the feet; inaccuracy 0.002 rad: 1.5 u at 775 u)
  const zBot = ctx.nav.nearest(...LONG_CT, 300).z;
  const head = await shoot(0, tgt(BL.HEAD_Z + zBot - LONG_CT[2]));
  assert.equal(head.hurts.length, 1, 'head shot hits');
  assert.equal(head.hurts[0].hitgroup, 'head');
  assert.equal(head.hurts[0].dmg, 100, 'an AWP head shot kills');
  assert.ok(head.w.events.some((e) => e.type === 'kill' && e.pid === 5 && e.attacker === 0));
  assert.equal(head.w.reason, 'ct_killed', 'the pros win when the bots are all dead');
  // upper chest with a Desert Eagle (standing inaccuracy 0.0042 rad + spread: about 4 u at 775 u; spine_3 / spine_2
  // cover 40-63 u above the feet): the CS armor formula
  const chest = await shoot(0, tgt(52 + zBot - LONG_CT[2]), 1);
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
  // with the replay's fitted settings (aim.json): the same AWP head shot, 12 seeds, hits sometimes (0.3 deg and 4 u Gaussian at the
  // target: about 43% hit something at 775 u)
  const settings = replaySettings(ctx.aim);
  let n = 0, hits = 0;
  for (let k = 0; k < 12; k++) { const r = await shoot(0, tgt(BL.HEAD_Z + zBot - LONG_CT[2]), 9, { replay: settings, seed: k + 1 }); n++; if (r.hurts.length) hits++; }
  assert.ok(settings.lagTicks === 4 && settings.subtick && settings.sigmaPos > 0, JSON.stringify(settings));
  assert.ok(hits > 0 && hits < n, `${hits} of ${n}`);
  console.log(`     AWP head: ${head.hurts[0].dmg} HP (kill); Deagle chest at ${dist.toFixed(0)} u: ${chest.hurts[0].dmg} HP = formula; 10 deg off and through the wall: 0 hits; with the replay settings ${hits} / ${n} hit`);
});

await test('recorded shots = the ballistics replay: weapon state from the shot history, and the replay\'s example pro shots hit at the replay\'s rate', async () => {
  const W = ctx.weapons;
  // shot history: consecutive shots of the same weapon within 2 s, newest first; a grenade throw does not break it
  const f = (t, weapon) => ({ f: t * 16, t, weapon });
  const fires = [f(0.0, 7), f(1.0, 7), f(1.1, 43), f(1.2, 7), f(1.3, 7), f(4.0, 7)];
  assert.deepEqual(shotHistory(fires, 4, W), [6, 19, 83]);
  assert.deepEqual(shotHistory(fires, 5, W), []);
  // the weapon state: the AK's second shot of a spray carries the fire penalty and an upward aim punch
  const ak = W['7'];
  const g1 = gunAt(ak, 7, 0, false, []), g2 = gunAt(ak, 7, 0, false, [7]), g8 = gunAt(ak, 7, 0, false, [7, 14, 21, 28, 35, 42, 49]);
  assert.ok(g2.penalty(ak, 7, 0, false) > g1.penalty(ak, 7, 0, false));
  assert.equal(g1.bulletPunch().pitch, 0);
  assert.ok(g8.bulletPunch().pitch < g2.bulletPunch().pitch && g8.bulletPunch().pitch < -1, `AK bullet 8 punch ${g8.bulletPunch().pitch.toFixed(2)} deg`);
  // fireInputs: eye at the feet + eyeHeight(duck), the export's 64 Hz fields
  const s = fireInputs({ weapon: 7, x: 0, y: 0, z: 10, yaw: 30, pitch: 2, dyaw: 1, dpitch: -0.5, spd: 120, duck: 1, sc: 0, air: 0, walk: 1 }, W, [7]);
  assert.equal(s.eye.z, 10 + BL.EYE_DUCK);
  assert.ok(s.ducking && s.motion.walking && s.motion.grounded && s.motion.speed === 120 && s.dyaw === 1);
  // the wrapper adds nothing to traceShot: without the replay noise it draws the same bullets from the same stream
  const ex = ctx.aim.ballistics.examples;
  const isEnemy = (q) => !!q && !q.mate;
  const inputs = (e) => {
    const w = W[String(e.weapon)], ducking = e.duck > 0.5, mode = BL.weaponMode(w, e.weapon, e.scoped);
    return { weapon: w, weaponId: e.weapon, mode, ducking, eye: e.eye, yaw: e.yaw, pitch: e.pitch, dyaw: 0, dpitch: 0,
      motion: { speed: e.speed, walking: e.walk, grounded: e.grounded, ducking, scoped: e.scoped }, gun: gunAt(w, e.weapon, mode, ducking, e.hist) };
  };
  let same = 0;
  for (const e of ex) {
    const si = inputs(e), players = e.players.map((q) => ({ ...q, alive: true }));
    const r1 = makeRng(11), r2 = makeRng(11);
    for (let i = 0; i < 32; i++) {
      const a = recordedShot(si, { players, isEnemy, rng: r1, settings: { subtick: false, sigma: 0, sigmaPos: 0 }, shooter: -1, los: ctx.los });
      const b = BL.traceShot({ ctx }, { origin: e.eye, yaw: e.yaw, pitch: e.pitch, weaponId: e.weapon, weapon: si.weapon, motion: si.motion, gun: si.gun, rng: r2, shooter: -1, players, los: ctx.los });
      const bh = b && isEnemy(players.find((q) => q.pid === b.pid)) ? b : null;
      assert.equal(a.hits.length ? `${a.hits[0].pid}:${a.hits[0].hitgroup}` : '-', bh ? `${bh.pid}:${bh.hitgroup}` : '-');
      same++;
    }
  }
  // with the fitted settings, the example pro shots of aim.json (tools/aim_ballistics.mjs; players already moved back by
  // the lag) against the replay's own P(hit). The examples carry no view of the tick before (no sub-tick moment) and
  // were picked for a confident replay estimate of 48 draws (biased up), so only the mean is compared.
  const settings = replaySettings(ctx.aim);
  const rng = makeRng(7);
  let sumP = 0, sumR = 0;
  const lines = [];
  for (const e of ex) {
    const si = inputs(e), players = e.players.map((q) => ({ ...q, alive: true }));
    assert.ok(coneTarget(e.eye, e.yaw, e.pitch, players, isEnemy), 'an enemy within 10 deg');
    let hits = 0;
    const N = 400;
    for (let i = 0; i < N; i++) if (recordedShot(si, { players, isEnemy, rng, settings, shooter: -1, los: ctx.los, coneDist: e.dist }).hits.length) hits++;
    sumP += hits / N; sumR += e.pred_p;
    lines.push(`${(hits / N).toFixed(2)}/${e.pred_p.toFixed(2)}`);
  }
  console.log(`     ${same} draws identical to traceShot; example shots P(hit) recorded shot / replay: ${lines.join(', ')}; mean ${(sumP / ex.length).toFixed(3)} / ${(sumR / ex.length).toFixed(3)}`);
  assert.ok(Math.abs(sumP - sumR) / ex.length < 0.1);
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
