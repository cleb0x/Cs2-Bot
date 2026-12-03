// Python <-> JS parity for the brain: constants, knowledge (seen, footsteps, TeamMemory), features
// (tolerance 1e-5) and the model forward pass (tolerance 1e-4) on recorded decisions from real data.
// Fixture: python -m cs2bot.brain.fixtures   (regenerate after every export of web/data/brain/model.json)
// Run:     node tests/brain_parity.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { loadLOS } from '../web/js/los.js';
import { loadBrain, TeamMemory, footstepSounds, seen, K, FC, computeFeatures } from '../web/js/brain/index.js';
import { BLIND } from '../web/js/brain/knowledge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const fixturePath = process.env.BRAIN_FIXTURE || path.join(here, 'fixtures', 'brain_parity.json');
const modelPath = process.env.BRAIN_MODEL || path.join(root, 'web', 'data', 'brain', 'model.json');
const FEAT_TOL = 1e-5, OUT_TOL = 1e-4;

const fx = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
const modelTxt = fs.readFileSync(modelPath, 'utf8');
const sha = crypto.createHash('sha256').update(modelTxt).digest('hex');
assert.equal(sha, fx.model_sha256, `fixture was made for another model.json (regenerate: python -m cs2bot.brain.fixtures)`);
const t0 = performance.now();
const brain = await loadBrain(null, { json: JSON.parse(modelTxt) });
console.log(`model: ${brain.config.n_params} params, smoke=${brain.smoke}, load ${(performance.now() - t0).toFixed(0)} ms`);

// ---- 1. constants
const close = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 1e-12 : false);
function deepEq(a, b) {
  if (close(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEq(v, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
    return deepEq(ka, kb) && ka.every((k) => deepEq(a[k], b[k]));
  }
  return a === b;
}
let nConst = 0;
for (const [k, v] of [...Object.entries(K), ...Object.entries(FC)]) {
  assert.ok(k in fx.constants, `JS constant ${k} missing in Python constants`);
  assert.ok(deepEq(v, fx.constants[k]), `constant ${k}: JS ${JSON.stringify(v)} != Python ${JSON.stringify(fx.constants[k])}`);
  nConst++;
}
assert.ok(deepEq(brain.doc.constants, fx.constants), 'model.json constants differ from the fixture constants');
// the blind rule of the knowledge model (not in model.json: the shipped model predates it)
assert.ok(fx.blind && deepEq({ ...BLIND }, fx.blind), `blind rule: JS ${JSON.stringify(BLIND)} != Python ${JSON.stringify(fx.blind)}`);
console.log(`constants: ${nConst} JS constants equal to Python`);

// ---- 2/3. features and model outputs
let maxF = 0, maxO = 0, nF = 0;
const maxDiff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
const flat = (x) => (Array.isArray(x) ? x.flat(Infinity) : [x]);
let tDecide = 0;
for (const [n, d] of fx.decisions.entries()) {
  const f = computeFeatures(d.world, d.memory, d.side, brain.weapons, brain.bounds);
  for (const k of ['own', 'enemy', 'glob']) {
    const ref = flat(d.features[k]);
    assert.equal(f[k].length, ref.length, `${k} length`);
    const m = maxDiff(f[k], ref);
    maxF = Math.max(maxF, m);
    assert.ok(m <= FEAT_TOL, `decision ${n} (${d.side} ${d.tags}) ${k}: max diff ${m}`);
    nF += ref.length;
  }
  assert.deepEqual(Array.from(f.ownMask), d.features.own_mask);
  assert.deepEqual(Array.from(f.enemyMask), d.features.enemy_mask);
  assert.deepEqual(f.ownPids, d.features.own_pids);
  assert.deepEqual(f.enemyPids, d.features.enemy_pids);
  const o = brain.forward(f);
  for (const k of ['intent', 'move', 'look', 'survive', 'win', 'grid']) {
    const a = flat(Array.isArray(o[k]) ? o[k] : (typeof o[k] === 'number' ? o[k] : Array.from(o[k])));
    const ref = flat(d.outputs[k]);
    assert.equal(a.length, ref.length, `${k} length`);
    const m = maxDiff(a, ref);
    maxO = Math.max(maxO, m);
    assert.ok(m <= OUT_TOL, `decision ${n} ${k}: max diff ${m}`);
  }
  const ts = performance.now();
  const out = brain.decide(d.world, d.memory);
  tDecide += performance.now() - ts;
  assert.equal(out.team.enemy_belief.length, 64 * 64);
  const s = out.team.enemy_belief.reduce((x, y) => x + y, 0);
  assert.ok(Math.abs(s - 1) < 1e-3, `enemy_belief sums to ${s}`);
  for (const [pid, p] of Object.entries(out.players)) {
    const si = Object.values(p.intent).reduce((x, y) => x + y, 0);
    assert.ok(Math.abs(si - 1) < 1e-6 && p.move.probs.length === 49 && p.survive >= 0 && p.survive <= 1, `player ${pid} output`);
    assert.ok(p.look_yaw >= -180 && p.look_yaw < 180);
  }
}
console.log(`features: ${fx.decisions.length} decisions, ${nF} values, max |diff| ${maxF.toExponential(2)} (tol ${FEAT_TOL})`);
console.log(`outputs: max |logit diff| ${maxO.toExponential(2)} (tol ${OUT_TOL}); decide() ${(tDecide / fx.decisions.length).toFixed(2)} ms per call`);

// ---- 4. knowledge: footsteps + TeamMemory replay
const mem = { T: new TeamMemory('T'), CT: new TeamMemory('CT') };
let nSnap = 0;
for (const [i, st] of fx.memory_replay.steps.entries()) {
  const steps = footstepSounds(st.world, brain.weapons).map((s) => s.pid);
  assert.deepEqual(steps, st.footsteps, `replay step ${i}: footsteps`);
  for (const s of ['T', 'CT']) mem[s].update(st.world, st.seen_pairs, st.sounds, st.hurts || []);
  if (st.snapshots) {
    for (const s of ['T', 'CT']) {
      const js = mem[s].snapshot();
      const py = st.snapshots[s];
      const rd = (v) => (typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v);
      const rdo = (e) => Object.fromEntries(Object.entries(e).map(([k, v]) => [k, rd(v)]));
      const norm = (m) => ({ ...m, t: rd(m.t), enemies: m.enemies.map(rdo), direct: (m.direct || []).map(rdo), dmg_pending: (m.dmg_pending || []).map(rdo) });
      assert.ok(deepEq(norm(js), norm(py)), `replay step ${i} ${s}: memory\nJS ${JSON.stringify(js)}\nPY ${JSON.stringify(py)}`);
      nSnap++;
    }
  }
}
const srcCount = {};
for (const s of ['T', 'CT']) for (const e of mem[s].snapshot().enemies) srcCount[e.source] = (srcCount[e.source] || 0) + 1;
const nDirect = mem.T.snapshot().direct.length + mem.CT.snapshot().direct.length;
const nHurt = fx.memory_replay.steps.reduce((a, st) => a + (st.hurts || []).length, 0);
console.log(`memory: ${fx.memory_replay.steps.length} steps replayed (${nHurt} hurts, call delay ${K.call_delay_s} s), ${nSnap} snapshots equal (both knowledge layers); final sources ${JSON.stringify(srcCount)}, ${nDirect} direct entries`);

// ---- 5. seen() with los.js vs Python seen() with awpy
const los = await loadLOS(null, { buffer: fs.readFileSync(path.join(root, 'web', 'assets', 'de_dust2', 'geometry.bin')).buffer });
let agree = 0;
const bad = [];
for (const c of fx.seen_cases) {
  const v = seen(c.obs, c.tgt, los, c.smokes);
  if (v === c.expected) agree++; else bad.push(c.kind);
}
console.log(`seen(): ${agree}/${fx.seen_cases.length} agree with Python/awpy (positives ${fx.seen_cases.filter((c) => c.expected).length}, flash-blinded observers ${fx.seen_cases.filter((c) => c.kind === 'blind').length})`);
assert.ok(fx.seen_cases.some((c) => c.kind === 'blind') && fx.seen_cases.some((c) => c.kind === 'flashed_sees'), 'the fixture has blinded and flashed-but-seeing observers');
assert.equal(bad.length, 0, `seen() disagreements: ${bad}`);
console.log('brain parity OK');
