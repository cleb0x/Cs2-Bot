// Parity test: web/js/los.js vs awpy VisibilityChecker on $CS2BOT_DATA/los_cases.json (default ~/cs2-data/los_cases.json, or LOS_CASES=<file>)
// Generate cases first: python -m cs2bot.assets.make_los_cases
// Run: node tests/los_parity.mjs
// A missing cases file FAILS (exit 2) unless LOS_SKIP_OK=1, so the parity check cannot pass vacuously.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { loadLOS } from '../web/js/los.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const asset = (p) => path.join(here, '..', 'web', 'assets', 'de_dust2', p);
const casesPath = process.env.LOS_CASES || path.join(process.env.CS2BOT_DATA || path.join(os.homedir(), 'cs2-data'), 'los_cases.json');
const MIN_AGREE = 0.995;

const t0 = performance.now();
const los = await loadLOS(null, { buffer: fs.readFileSync(asset('geometry.bin')) });
const loadMs = performance.now() - t0;
console.log(`geometry: ${los.triCount} tris, ${los.nodeCount} BVH nodes, build ${los.buildMs.toFixed(0)} ms (load+build ${loadMs.toFixed(0)} ms)`);
assert.ok(los.buildMs < 1500, 'BVH build must take < 1.5 s');

// ---- known cases
const map = JSON.parse(fs.readFileSync(asset('map.json'), 'utf8'));
const nav = JSON.parse(fs.readFileSync(asset('nav.json'), 'utf8'));
const t = map.spawns.T[0], ct = map.spawns.CT[0];
assert.equal(los.visible(t[0], t[1], t[2] + 64, ct[0], ct[1], ct[2] + 64), false, 'T spawn -> CT spawn must be blocked');
const d = los.intersect(t[0], t[1], t[2] + 64, ct[0], ct[1], ct[2] + 64);
assert.ok(d > 0 && d < Math.hypot(ct[0] - t[0], ct[1] - t[1], ct[2] - t[2]), 'intersect returns a hit distance inside the segment');
// Long A: two LongA nav areas far apart along y and almost aligned in x -> open
const longA = nav.areas.filter((a) => a.place === 'LongA' && !a.inferred);
let best = null;
for (const a of longA) for (const b of longA) {
  if (Math.abs(a.c[0] - b.c[0]) < 120 && b.c[1] - a.c[1] > 900 && Math.abs(a.c[2] - b.c[2]) < 40) {
    if (!best || b.c[1] - a.c[1] > best[1].c[1] - best[0].c[1]) best = [a, b];
  }
}
assert.ok(best, 'found a Long A pair');
const [la, lb] = best;
const longOpen = los.visible(la.c[0], la.c[1], la.c[2] + 64, lb.c[0], lb.c[1], lb.c[2] + 64);
console.log(`known: T->CT spawn blocked OK; Long A (${la.c.map(Math.round)} -> ${lb.c.map(Math.round)}, ${Math.round(lb.c[1] - la.c[1])} u) visible=${longOpen}`);
assert.equal(longOpen, true, 'along Long A must be open');
// degenerate: zero-length segment is visible
assert.equal(los.visible(0, 0, 0, 0, 0, 0), true);

// ---- parity
if (!fs.existsSync(casesPath)) {
  const msg = `${casesPath} missing (run python -m cs2bot.assets.make_los_cases)`;
  if (process.env.LOS_SKIP_OK === '1') { console.log(`SKIP parity (LOS_SKIP_OK=1): ${msg}`); process.exit(0); }
  console.error(`FAIL parity not run: ${msg}`);
  process.exit(2);
}
const cases = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
const n = cases.n;
const mine = new Uint8Array(n);
const t1 = performance.now();
for (let i = 0; i < n; i++) {
  const a = cases.a[i], b = cases.b[i];
  mine[i] = los.visible(a[0], a[1], a[2], b[0], b[1], b[2]) ? 1 : 0;
}
const secs = (performance.now() - t1) / 1000;
const rate = n / secs;
let agree = 0, fp = 0, fn = 0, nearBad = 0, farBad = 0, nearN = 0, farN = 0;
const bad = [];
for (let i = 0; i < n; i++) {
  const a = cases.a[i], b = cases.b[i];
  const dist = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const isNear = dist < 800;
  isNear ? nearN++ : farN++;
  const want = cases.visible[i] ? 1 : 0;
  if (mine[i] === want) agree++;
  else {
    if (mine[i]) fp++; else fn++; // fp: we say visible, awpy says blocked
    isNear ? nearBad++ : farBad++;
    if (bad.length < 10) bad.push({ i, dist: Math.round(dist), mine: mine[i], awpy: want, a, b });
  }
}
const frac = agree / n;
console.log(`parity: ${agree}/${n} = ${(frac * 100).toFixed(3)}%  (we visible/awpy blocked: ${fp}; we blocked/awpy visible: ${fn})`);
console.log(`  near<800u: ${nearN - nearBad}/${nearN} agree; far: ${farN - farBad}/${farN} agree`);
console.log(`  speed: ${secs.toFixed(3)} s for ${n} segments = ${Math.round(rate)} rays/s`);
if (bad.length) console.log('  sample disagreements:', JSON.stringify(bad.slice(0, 5)));
assert.ok(frac >= MIN_AGREE, `agreement ${frac} < ${MIN_AGREE}`);
// Throughput is machine dependent (about 270k rays/s unloaded): only a gross regression fails.
assert.ok(rate > 50000, `rays/s ${rate} < 50k`);
console.log('los_parity OK');
