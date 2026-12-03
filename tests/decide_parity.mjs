// Python <-> JS parity of the measured decisions (cs2bot/brain/decisions.py <-> web/js/sim/decide.js):
// features from the same world + memory snapshot + recent events (tolerance 1e-5) and the model's probabilities
// (tolerance 1e-5), on real decisions of val match 2762714ec0 (with the plan facts of the player's team); plus the
// knowledge view of the snapshot.
// Fixture: python -m cs2bot.brain.decide_fixtures   (regenerate after every export of web/data/brain/decisions.json)
// Run:     node tests/decide_parity.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { makeDecider, rawFromSnapshot, featuresFromRaw, INTENTS, retakeSaveProb, tSaveProb } from '../web/js/sim/decide.js';
import { TeamMemory, snapshotView } from '../web/js/brain/knowledge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const fx = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'decide_parity.json'), 'utf8'));
const txt = fs.readFileSync(path.join(root, 'web', 'data', 'brain', 'decisions.json'), 'utf8');
assert.equal(crypto.createHash('sha256').update(txt).digest('hex'), fx.model_sha256, 'fixture was made for another decisions.json (python -m cs2bot.brain.decide_fixtures)');
const weapons = JSON.parse(fs.readFileSync(path.join(root, 'web', 'assets', 'weapons.json'), 'utf8'));
const doc = JSON.parse(txt);
const D = makeDecider(doc, { weapons });
assert.deepEqual(D.M.names, fx.names, 'feature names');
const TOL = 1e-5;
let maxF = 0, maxP = 0, nContact = 0, nView = 0, nPlan = 0;
for (const [i, c] of fx.cases.entries()) {
  const raw = rawFromSnapshot(c.world, c.memory, c.side, c.pid, c.recent, c.plan || null);
  const f = featuresFromRaw(raw, D.M);
  assert.equal(f.x.length, c.features.length);
  for (let k = 0; k < f.x.length; k++) {
    const d = Math.abs(f.x[k] - c.features[k]);
    maxF = Math.max(maxF, d);
    assert.ok(d <= TOL, `case ${i} (${c.side} pid ${c.pid} tick ${c.tick}) feature ${fx.names[k]}: JS ${f.x[k]} Python ${c.features[k]}`);
  }
  assert.equal(f.contact, c.contact, `case ${i}: contact`);
  if (f.contact) nContact++;
  if (c.plan && (c.plan.T_left || c.plan.T_entered || c.plan.CT_rot)) nPlan++;
  const p = D.probs(f.x);
  for (let k = 0; k < INTENTS.length; k++) { const d = Math.abs(p[k] - c.probs[k]); maxP = Math.max(maxP, d); assert.ok(d <= TOL, `case ${i} prob ${INTENTS[k]}: ${p[k]} vs ${c.probs[k]}`); }
  // the memory rebuilt from the snapshot gives the same view as the snapshot itself
  const m = TeamMemory.fromSnapshot(c.memory);
  const v1 = m.view(c.pid), v2 = snapshotView(c.memory, c.pid);
  for (const [k, a] of v2) {
    const b = v1.get(k);
    for (const key of ['x', 'y', 'z', 't', 'source', 'dead', 'seen_now', 'via', 'hp']) assert.equal(b[key], a[key], `case ${i} view ${k}.${key}`);
    nView++;
  }
}
// the measured save-or-retake choice (data/stats/retake.json): JS equals the Python worked examples
const retake = JSON.parse(fs.readFileSync(path.join(root, 'web', 'data', 'stats', 'retake.json'), 'utf8'));
let maxR = 0;
for (const e of retake.examples) {
  const p = retakeSaveProb(retake, e.n_ct, e.n_t, e.slack, e.hp_mean);
  maxR = Math.max(maxR, Math.abs(p - e.p_save));
  assert.ok(Math.abs(p - e.p_save) < 1e-5, `retake ${JSON.stringify(e)}: JS ${p}`);
}
for (const e of retake.t_model.examples) {
  const p = tSaveProb(retake.t_model, e.n_t, e.n_ct, e.left, e.site_dist, e.bomb, e.hp_mean);
  maxR = Math.max(maxR, Math.abs(p - e.p_save));
  assert.ok(Math.abs(p - e.p_save) < 1e-5, `T save ${JSON.stringify(e)}: JS ${p}`);
}
console.log(`save parity: ${retake.examples.length} CT + ${retake.t_model.examples.length} T examples, max |diff| ${maxR.toExponential(2)}`);
console.log(`decide parity: ${fx.cases.length} decisions (${nContact} in contact, ${nPlan} executing / on the site / rotating), ${fx.names.length} features, max |diff| features ${maxF.toExponential(2)}, probabilities ${maxP.toExponential(2)}; ${nView} view entries equal`);
console.log('decide parity OK');
