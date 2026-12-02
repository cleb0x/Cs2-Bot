// The simulator core in a real browser (headless Chromium): load assets over HTTP, run a rule-brain round,
// switch a team to the learned brain, draw the state with render.js. Fails on any console or page error.
//   NODE_PATH=/opt/node22/lib/node_modules node tests/sim_browser.mjs
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node22/lib/node_modules/playwright')); }
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise((res) => { const s = createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => res(p)); }); });
const port = await freePort();
const srv = spawn('python3', ['-m', 'http.server', String(port), '-d', resolve(root, 'web'), '--bind', '127.0.0.1'], { stdio: 'ignore' });
const base = `http://127.0.0.1:${port}/`;
const browser = await chromium.launch();
const errors = [];
let ok = false;
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(base)).ok) break; } catch { /* retry */ } await new Promise((r) => setTimeout(r, 100)); }
  const page = await (await browser.newContext({ viewport: { width: 700, height: 700 } })).newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  const html = `<!doctype html><meta charset="utf-8"><canvas id="c" style="width:600px;height:600px"></canvas>
  <script type="module">
    import { createSim } from './js/sim/index.js';
    import { createMapView } from './js/render.js';
    window.result = (async () => {
      const t0 = performance.now();
      const sim = await createSim({ base: '' });
      const tLoad = performance.now() - t0;
      await sim.loadScenarioByName('full_round_rifles', { seed: 4 });
      const t1 = performance.now(); sim.run({ until: 40 }); const msRules = (performance.now() - t1) / sim.world.tick;
      const st = sim.state({ belief: true });
      const map = await (await fetch('assets/de_dust2/map.json')).json();
      const img = new Image(); img.src = 'assets/de_dust2/radar.png'; await img.decode();
      const view = createMapView(document.getElementById('c'), map, img, {});
      view.draw(st, { time: 0 });
      await sim.setBrain('T', 'learned', { keepRound: true });
      const t2 = performance.now(); const k0 = sim.world.tick; sim.step(128); const msLearned = (performance.now() - t2) / (sim.world.tick - k0);
      const st2 = sim.state();
      return { tLoad, msRules, msLearned, t: st2.t, alive: st2.players.filter((p) => p.alive).length,
        intents: Object.values(st2.debug.players).map((d) => d.intent), smoke: st2.debug.teams.T.smoke,
        belief: st.debug.teams.CT.enemy_belief.reduce((a, v) => a + v, 0), events: sim.events().length };
    })();
  </script>`;
  await page.route('**/__sim_browser.html', (r) => r.fulfill({ body: html, contentType: 'text/html' }));
  await page.goto(base + '__sim_browser.html');
  const res = await page.evaluate(() => window.result);
  console.log(JSON.stringify(res));
  ok = res.t > 40 && res.alive > 0 && res.intents.every(Boolean) && res.smoke === true && Math.abs(res.belief - 1) < 1e-3 && res.msRules < 1;
} catch (e) { errors.push(String(e)); }
finally { await browser.close(); srv.kill(); }
if (errors.length) console.error('errors:', errors);
console.log(ok && !errors.length ? 'sim in browser OK' : 'sim in browser FAILED');
process.exit(ok && !errors.length ? 0 : 1);
