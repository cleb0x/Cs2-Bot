// Render still images of a simulated round on the radar (docs/img/sim_*.png).
//   NODE_PATH=/opt/node22/lib/node_modules node tools/sim_stills.mjs --scenario full_round_rifles --seed 3 \
//       --times 12,40,70 --out docs/img/sim_round.png [--trail 14] [--brainT rules --brainCT rules] [--auto]
//       [--belief CT] (enemy-belief heatmap of that team) [--thoughts 5] (intent probabilities of pid 5)
//       [--zoom x,y,zoom] [--title text]
//       [--dump snaps.json] (simulate only: write the panels as JSON, e.g. from another checkout of the code)
//       [--panels a.json,b.json --labels "before|after"] (draw panels dumped earlier side by side, one label each; "," or "|")
// Labels show the intent; a player turned away from a flash (body.avoidFlash) is marked '(flash)' and grenades in
// flight are drawn as white dots with their arc so far.
// The round is simulated in Node (web/js/sim); each panel is drawn by web/js/render.js in headless Chromium
// (served from web/ with python3 -m http.server). Panels show: players with view cones and HP rings, trails of
// the last --trail seconds, the planned paths, kills so far (x), smokes, the bomb, intent labels.
// --auto picks the panel times from the round: first kill, plant (or mid-round), last event.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import fs from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSim, makeFileFetch } from '../web/js/sim/index.js';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node22/lib/node_modules/playwright')); }

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, arr) => (v.startsWith('--') ? [...a, [v.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]] : a), []));
const scenario = args.scenario || 'full_round_rifles';
const seed = +(args.seed || 1);
const trailS = +(args.trail || 14);
const out = resolve(root, args.out || `docs/img/sim_${scenario}.png`);
const title = args.title || null;

const sim = await createSim({ base: root + '/web/', fetch: makeFileFetch((p) => fs.readFile(p)) });
if (!sim.ctx.behaviour) { try { sim.ctx.behaviour = JSON.parse(await fs.readFile(resolve(root, 'web/data/stats/behaviour.json'), 'utf8')); } catch { sim.ctx.behaviour = null; } }
if (args.brainT) await sim.setBrain('T', args.brainT);
if (args.brainCT) await sim.setBrain('CT', args.brainCT);
await sim.loadScenarioByName(scenario, { seed });
const w = sim.world;
const arcs = new Map();   // grenade in flight -> its positions so far
const trails = new Map();
const kills = [];
sim.on('event', (e) => { if (e.type === 'kill') kills.push({ ...e }); });
let times = args.times && args.times !== true ? String(args.times).split(',').map(Number) : null;
const snaps = [];
const record = () => {
  for (const g of (w.nades && w.nades.pending) || []) {
    if (!g.pos) continue;
    if (!arcs.has(g)) arcs.set(g, []);
    arcs.get(g).push([Math.round(g.pos[0]), Math.round(g.pos[1])]);
  }
  for (const g of [...arcs.keys()]) if (!w.nades.pending.includes(g)) arcs.delete(g);
  for (const p of w.players) {
    if (!p.alive) continue;
    if (!trails.has(p.pid)) trails.set(p.pid, []);
    trails.get(p.pid).push([w.t, Math.round(p.x), Math.round(p.y)]);
  }
};
const snapshot = () => {
  const st = sim.state({ paths: true });
  const tr = [];
  for (const [pid, pts] of trails) {
    const p = w.byPid.get(pid);
    const seg = pts.filter((q) => q[0] >= w.t - trailS).map((q) => [q[1], q[2]]);
    if (seg.length > 1) tr.push({ pts: seg, team: p.team, width: 2.2, alpha: p.alive ? 0.9 : 0.35 });
  }
  st.overlays.paths = [...tr, ...st.overlays.paths.map((q) => ({ ...q, alpha: 0.45, width: 1.2 }))];
  st.kills = kills.filter((k) => k.t <= w.t).map((k) => ({ x: k.x, y: k.y, team: w.byPid.get(k.pid).team, age: w.t - k.t }));
  st.labels = w.players.filter((p) => p.alive).map((p) => {
    const b = w.bodies.get(p.pid);
    const away = b && b.avoidFlash && w.t < b.avoidFlash.until;
    return { x: p.x, y: p.y, team: p.team, txt: `${st.debug.players[p.pid].intent || ''}${away ? ' (flash)' : ''}`, away: !!away };
  });
  st.nades = [...arcs.entries()].map(([g, pts]) => ({ pts, kind: g.kind }));
  st.header = `t = ${w.t.toFixed(1)} s   T ${w.alive('T').length} v ${w.alive('CT').length} CT   bomb ${w.bomb.state}${w.bomb.site ? ' ' + w.bomb.site : ''}` +
    (w.bomb.state === 'planted' ? ` (${w.timeLeft().toFixed(1)} s left)` : '');
  if (args.belief && args.belief !== true) {
    const b = sim.state({ belief: true }).debug.teams[args.belief].enemy_belief;
    st.overlays.heatmap = { values: Array.from(b), nx: 64, ny: 64, cell_px: 16, alpha: 0.6, colormap: 'inferno', normalize: true };
  }
  if (args.thoughts && args.thoughts !== true) {
    const d = st.debug.players[+args.thoughts];
    if (d && d.intent_probs) {
      const top = Object.entries(d.intent_probs).filter(([, v]) => v != null).sort((a, b) => b[1] - a[1]).slice(0, 4);
      st.header2 = `P${args.thoughts} (${w.byPid.get(+args.thoughts).hp} HP) ${top.map(([k, v]) => `${k} ${v.toFixed(2)}`).join('  ')}  | picked ${d.intent_pick}, survive ${d.survive != null ? d.survive.toFixed(2) : '-'}`;
    } else st.header2 = `P${args.thoughts} dead`;
  }
  delete st.debug;
  return st;
};
if (args.auto) {
  // dry run with the same seed to pick interesting times
  const probe = await createSim({ ctx: sim.ctx });
  if (args.brainT) await probe.setBrain('T', args.brainT);
  if (args.brainCT) await probe.setBrain('CT', args.brainCT);
  await probe.loadScenarioByName(scenario, { seed });
  probe.run();
  const ev = probe.events();
  const k = ev.filter((e) => e.type === 'kill');
  const plant = ev.find((e) => e.type === 'plant');
  const end = ev.find((e) => e.type === 'round_end');
  times = [k.length ? Math.min(k[0].t + 0.6, end.t) : 15, plant ? plant.t + 2 : (k[Math.floor(k.length / 2)]?.t ?? 40) + 0.6, end.t - 0.05];
  times = [...new Set(times.map((x) => Math.round(x * 10) / 10))].sort((a, b) => a - b);
}
times = times || [15, 40, 70];
let summary = null;
if (args.panels) {
  // panels simulated earlier (--dump), possibly by another version of the code
  const labels = args.labels && args.labels !== true ? String(args.labels).split(String(args.labels).includes('|') ? '|' : ',') : [];
  for (const [i, f] of String(args.panels).split(',').entries()) {
    const d = JSON.parse(await fs.readFile(resolve(root, f), 'utf8'));
    for (const st of d.snaps) { if (labels[i]) st.header2 = labels[i]; snaps.push(st); }
    summary = summary || d.summary;
  }
} else {
  let ti = 0;
  record();
  while (ti < times.length) {
    if (w.over || w.t >= times[ti] - 1e-9) { snaps.push(snapshot()); ti++; continue; }
    sim.step(1);
    if (w.tick % 2 === 0) record();
  }
  summary = sim.run();
  console.log(JSON.stringify(summary));
  if (args.dump) {
    if (args.zoom) { const z = String(args.zoom).split(',').map(Number); for (const st of snaps) st.zoom = z; }
    await fs.writeFile(resolve(process.cwd(), args.dump), JSON.stringify({ scenario, seed, summary, snaps }));
    console.log('wrote', args.dump);
    process.exit(0);
  }
}

// ---- draw in the browser
const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const port = await freePort();
const srv = spawn('python3', ['-m', 'http.server', String(port), '-d', resolve(root, 'web'), '--bind', '127.0.0.1'], { stdio: 'ignore' });
const base = `http://127.0.0.1:${port}/`;
const browser = await chromium.launch();
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base)).ok) break; } catch { /* retry */ } await new Promise((r) => setTimeout(r, 100)); }
  const page = await (await browser.newContext({ viewport: { width: 560 * snaps.length, height: 640 }, deviceScaleFactor: 2 })).newPage();
  page.on('pageerror', (e) => { console.error('page error', e); process.exitCode = 1; });
  page.on('console', (m) => { if (m.type() === 'error') { console.error('console', m.text()); process.exitCode = 1; } });
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#0b0e13;font:600 13px system-ui,sans-serif;color:#e8ecf4}
    #row{display:flex;gap:6px;padding:6px} .panel{width:550px} .hdr{height:22px;padding:2px 4px;white-space:nowrap}
    .hdr2{height:18px;padding:0 4px;white-space:nowrap;color:#f0c040;font-weight:600;font-size:12px}
    canvas{width:550px;height:550px;display:block;border-radius:6px} .ttl{padding:2px 6px 0;color:#9aa6b8;font-weight:500}
  </style></head><body><div class="ttl" id="ttl"></div><div id="row"></div>
  <script type="module">
    import { createMapView, TEAM_COLORS } from './js/render.js';
    const map = await (await fetch('assets/de_dust2/map.json')).json();
    const img = new Image(); img.src = 'assets/de_dust2/' + map.radar; await img.decode();
    window.drawAll = (snaps, title) => {
      document.getElementById('ttl').textContent = title || '';
      for (const st of snaps) {
        const d = document.createElement('div'); d.className = 'panel';
        d.innerHTML = '<div class="hdr"></div>' + (st.header2 ? '<div class="hdr2"></div>' : '') + '<canvas></canvas>';
        document.getElementById('row').appendChild(d);
        d.querySelector('.hdr').textContent = st.header;
        if (st.header2) d.querySelector('.hdr2').textContent = st.header2;
        const cv = d.querySelector('canvas');
        const view = createMapView(cv, map, img, {});
        if (st.zoom) view.centerOn(st.zoom[0], st.zoom[1], st.zoom[2]);
        view.draw(st, { labels: true, dim: 0.3, time: 0 });
        const ctx = cv.getContext('2d');
        ctx.save(); ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
        for (const k of st.kills) {
          const [sx, sy] = view.worldToScreen(k.x, k.y);
          ctx.strokeStyle = TEAM_COLORS[k.team]; ctx.lineWidth = 2.5; ctx.beginPath();
          ctx.moveTo(sx - 5, sy - 5); ctx.lineTo(sx + 5, sy + 5); ctx.moveTo(sx + 5, sy - 5); ctx.lineTo(sx - 5, sy + 5); ctx.stroke();
        }
        for (const g of st.nades || []) {
          ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.lineWidth = 1.5; ctx.setLineDash([3, 3]); ctx.beginPath();
          g.pts.forEach(([x, y], i) => { const [sx, sy] = view.worldToScreen(x, y); if (i) ctx.lineTo(sx, sy); else ctx.moveTo(sx, sy); });
          ctx.stroke(); ctx.setLineDash([]);
          const [ex, ey] = view.worldToScreen(...g.pts[g.pts.length - 1]);
          ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(ex, ey, 3.5, 0, 7); ctx.fill();
        }
        ctx.font = '600 10px system-ui'; ctx.textAlign = 'left';
        for (const l of st.labels) {
          const [sx, sy] = view.worldToScreen(l.x, l.y);
          ctx.fillStyle = l.away ? 'rgba(255,255,255,.92)' : 'rgba(10,12,16,.75)'; const w = ctx.measureText(l.txt).width + 6; ctx.fillRect(sx + 10, sy - 18, w, 13);
          ctx.fillStyle = l.away ? '#000' : TEAM_COLORS[l.team]; ctx.fillText(l.txt, sx + 13, sy - 8);
        }
        ctx.restore();
      }
      return true;
    };
    window.ready = true;
  </script></body></html>`;
  await page.route('**/__sim_stills.html', (r) => r.fulfill({ body: html, contentType: 'text/html' }));
  await page.goto(base + '__sim_stills.html');
  await page.waitForFunction(() => window.ready === true, null, { timeout: 15000 });
  if (args.zoom) { const z = String(args.zoom).split(',').map(Number); for (const s of snaps) s.zoom = z; }
  await page.evaluate(([s, t]) => window.drawAll(s, t), [snaps, title || `${scenario}, seed ${seed}: ${summary.winner} wins (${summary.reason}) at ${summary.t_end.toFixed(1)} s`]);
  await page.waitForTimeout(200);
  await fs.mkdir(dirname(out), { recursive: true });
  await page.screenshot({ path: out, fullPage: true });
  console.log('wrote', out);
} finally {
  await browser.close();
  srv.kill();
}
