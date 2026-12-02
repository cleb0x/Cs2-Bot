// Synthetic-geometry unit tests for los.js (no assets needed). Run: node tests/los_basic.mjs
import assert from 'node:assert/strict';
import { loadLOS } from '../web/js/los.js';

function meshBuffer(verts, tris) {
  const b = new ArrayBuffer(16 + verts.length * 4 + tris.length * 4);
  const dv = new DataView(b);
  'AWMH'.split('').forEach((c, i) => dv.setUint8(i, c.charCodeAt(0)));
  dv.setUint32(4, 1, true); dv.setUint32(8, verts.length / 3, true); dv.setUint32(12, tris.length / 3, true);
  new Float32Array(b, 16, verts.length).set(verts);
  new Uint32Array(b, 16 + verts.length * 4, tris.length).set(tris);
  return b;
}
// a wall: square in the plane x = 100, y,z in [-50, 50]
const wall = meshBuffer([100, -50, -50, 100, 50, -50, 100, 50, 50, 100, -50, 50], [0, 1, 2, 0, 2, 3]);
const los = await loadLOS(null, { buffer: wall });
assert.equal(los.visible(0, 0, 0, 200, 0, 0), false);
assert.equal(los.visible(0, 0, 0, 90, 0, 0), true);       // stops before the wall
assert.equal(los.visible(0, 0, 0, 200, 160, 0), true);    // passes beside it (y=80 at the wall)
assert.equal(los.visible(200, 0, 0, 0, 0, 0), false);     // symmetric (no backface culling)
assert.equal(los.visible(0, 0, 60, 200, 0, 60), true);    // over the top
assert.ok(Math.abs(los.intersect(0, 0, 0, 200, 0, 0) - 100) < 1e-6);
assert.equal(los.intersect(0, 0, 0, 90, 0, 0), -1);
assert.equal(los.visible(0, 5, 5, 200, 5, 5), false);     // axis-aligned ray (zero dy, dz)
// loader errors
await assert.rejects(() => loadLOS(null, { buffer: new ArrayBuffer(32) }), /bad magic/);
console.log('los_basic OK');
