// Figure of the key Pros vs bots numbers (docs/PROS_VS_BOTS.md) from web/data/pvb/summary.json -> docs/img/pvb_compare.png.
//   NODE_PATH=/opt/node22/lib/node_modules node tools/pvb_figure.mjs [--in web/data/pvb/summary.json] [--out docs/img/pvb_compare.png]
// Left: distance from each bot to the real player it replaced at the hand-over and +2 / +5 / +10 / +15 s (median), for
// round-start windows and mid-round take-overs, for the rule-brain bots and the three baselines. Right: shares per
// bot-window, with the real players where the measure has a real counterpart. Palette: validated categorical slots 1-4
// (dataviz skill, dark mode, checked against the figure surface).
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/node22/lib/node_modules/playwright')); }
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const IN = path.resolve(root, opt('in', 'web/data/pvb/summary.json'));
const OUT = path.resolve(root, opt('out', 'docs/img/pvb_compare.png'));
const S = JSON.parse(await fs.readFile(IN, 'utf8'));
const W = S.main.windows;

const SERIES = [
  { key: 'rules', label: 'Bots (rule brain)', color: '#338ced' },
  { key: 'still', label: 'Stand still', color: '#e76624' },
  { key: 'other_pro', label: 'Another pro, same moment', color: '#00a888' },
  { key: 'nearest_pro', label: 'Nearest-spot pro', color: '#d28e05' },
];
const H = [0, 2, 5, 10, 15];
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const agg = (key, part) => (W[key] ? (part === 'all' ? W[key].all : W[key].by_start[part]) : null);

// ---------------------------------------------------------------- left: distance over time (one panel per start group)
function distanceChart(x0, y0, w, h, part, title, ymax) {
  const pad = { l: 58, r: 178, t: 26, b: 34 };
  const iw = w - pad.l - pad.r, ih = h - pad.t - pad.b;
  const X = (t) => x0 + pad.l + (t / 15) * iw, Y = (v) => y0 + pad.t + ih - (v / ymax) * ih;
  const n = agg('rules', part);
  let g = `<text x="${x0}" y="${y0 + 12}" class="ph">${esc(title)}</text><text x="${x0 + w - pad.r}" y="${y0 + 12}" class="sub" text-anchor="end">${n ? n.windows : 0} windows, ${n ? n.bot_windows : 0} bots</text>`;
  for (let v = 0; v <= ymax; v += 500) {
    g += `<line x1="${X(0)}" x2="${X(15)}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${X(0) - 8}" y="${Y(v) + 4}" class="tick" text-anchor="end">${v}</text>`;
  }
  for (const t of H) g += `<text x="${X(t)}" y="${Y(0) + 18}" class="tick" text-anchor="middle">${t === 0 ? 'hand-over' : '+' + t + ' s'}</text>`;
  g += `<text x="${x0 + 12}" y="${Y(ymax / 2)}" class="axis" transform="rotate(-90 ${x0 + 12} ${Y(ymax / 2)})" text-anchor="middle">median distance (u)</text>`;
  const ends = [];
  for (const s of SERIES) {
    const m = agg(s.key, part);
    if (!m) continue;
    const pts = H.map((t) => [t, m.dist_to_real[t]]).filter(([, d]) => d && d.p50 != null);
    if (!pts.length) continue;
    g += `<polyline points="${pts.map(([t, d]) => `${X(t)},${Y(d.p50)}`).join(' ')}" fill="none" stroke="${s.color}" stroke-width="2.5" stroke-linejoin="round"/>`;
    for (const [t, d] of pts) g += `<circle cx="${X(t)}" cy="${Y(d.p50)}" r="4.5" fill="${s.color}" stroke="#151a23" stroke-width="2"/>`;
    const [tl, dl] = pts[pts.length - 1];
    ends.push({ y: Y(dl.p50), x: X(tl), s, v: dl.p50, n: dl.n });
  }
  ends.sort((a, b) => a.y - b.y);
  for (const e of ends) e.ly = e.y;
  for (let i = 1; i < ends.length; i++) if (ends[i].ly - ends[i - 1].ly < 30) ends[i].ly = ends[i - 1].ly + 30;
  const over = ends.length ? ends[ends.length - 1].ly - (Y(0) - 8) : 0;
  if (over > 0) for (const e of ends) e.ly -= over;
  for (const e of ends) {
    g += `<text x="${e.x + 12}" y="${e.ly - 1}" class="lab">${esc(e.s.label)}</text><text x="${e.x + 12}" y="${e.ly + 13}" class="sub">${Math.round(e.v)} u at +15 s (n ${e.n})</text>`;
  }
  return g;
}

// ---------------------------------------------------------------- right: shares
function sharesChart(x0, y0, w, h) {
  const rows = [
    { name: 'Same callout as the real player', get: (m) => m.same_callout },
    { name: 'Same intent label (2 s windows)', get: (m) => m.intent.agreement },
    { name: 'View within 30° of the real player', get: (m) => m.view_diff_deg.within_30 },
    { name: 'Survived the window', get: (m) => m.survival.bot, real: (m) => m.survival.real },
    { name: 'First kill won by the bots’ side', fight: true, get: (m) => (m.first_kill ? m.first_kill.bot_side_won_sim : null), real: (m) => (m.first_kill ? m.first_kill.replaced_side_won_real : null) },
  ];
  const pad = { l: 0, r: 46, t: 26, b: 30 };
  const iw = w - pad.l - pad.r;
  const groupH = (h - pad.t - pad.b) / rows.length, barH = 10, gap = 3;
  const X = (v) => x0 + pad.l + v * iw;
  let g = `<text x="${x0}" y="${y0 + 12}" class="ph">Shares per bot and window (all starts)</text>`;
  for (const v of [0, 0.25, 0.5, 0.75, 1]) g += `<line x1="${X(v)}" x2="${X(v)}" y1="${y0 + pad.t}" y2="${y0 + h - pad.b}" class="grid"/><text x="${X(v)}" y="${y0 + h - pad.b + 18}" class="tick" text-anchor="middle">${Math.round(v * 100)}%</text>`;
  rows.forEach((r, i) => {
    const gy = y0 + pad.t + i * groupH + (groupH - (SERIES.length * (barH + gap) + 18)) / 2;
    const realV = r.real && W.rules ? r.real(W.rules.all) : null;
    g += `<text x="${x0}" y="${gy + 8}" class="lab">${esc(r.name)}${realV != null ? `<tspan class="sub" dx="10">real players ${Math.round(realV * 100)}% (white line)</tspan>` : ''}</text>`;
    SERIES.forEach((s, k) => {
      const m = W[s.key];
      const v = m && !(r.fight && s.key.endsWith('_pro')) ? r.get(m.all) : null;
      const y = gy + 18 + k * (barH + gap);
      if (v == null) { g += `<text x="${X(0) + 4}" y="${y + barH - 1}" class="sub">n/a (no simulated fight)</text>`; return; }
      const x1 = X(0), x2 = Math.max(X(0) + 2, X(v));
      g += `<path d="M${x1},${y} H${x2 - 3} Q${x2},${y} ${x2},${y + 3} V${y + barH - 3} Q${x2},${y + barH} ${x2 - 3},${y + barH} H${x1} Z" fill="${s.color}"/>`;
      g += `<text x="${x2 + 6}" y="${y + barH - 1}" class="val">${Math.round(v * 100)}%</text>`;
    });
    if (r.real) {
      const m = W.rules;
      const v = m ? r.real(m.all) : null;
      if (v != null) {
        const y1 = gy + 14, y2 = gy + 18 + SERIES.length * (barH + gap);
        g += `<line x1="${X(v)}" x2="${X(v)}" y1="${y1}" y2="${y2}" stroke="#e6ebf3" stroke-width="2.5"/>`;
      }
    }
  });
  return g;
}

const Wd = 1280, Hd = 760;
const n = W.rules ? W.rules.all : null;
const fr = S.main.full_rounds && S.main.full_rounds.rules ? S.main.full_rounds.rules.all : null;
const frS = S.main.full_rounds && S.main.full_rounds.still ? S.main.full_rounds.still.all : null;
let ymax = 0;
for (const s of SERIES) for (const part of ['start', 'mid']) for (const t of H) { const d = agg(s.key, part) && agg(s.key, part).dist_to_real[t]; if (d && d.p50 != null) ymax = Math.max(ymax, d.p50); }
ymax = Math.ceil(ymax / 500) * 500 || 2000;
const legend = SERIES.map((s) => `<span class="lg"><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('') + '<span class="lg"><i class="real"></i>the real players (where the measure has one)</span>';
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body { margin: 0; background: #0d1016; font: 14px/1.4 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color: #e6ebf3; }
.fig { width: ${Wd}px; height: ${Hd}px; box-sizing: border-box; padding: 18px 22px; background: #151a23; }
h1 { margin: 0; font-size: 19px; } .subt { color: #8b97a9; font-size: 13px; margin: 3px 0 8px; }
.legend { display: flex; flex-wrap: wrap; gap: 6px 18px; font-size: 13px; color: #c9d2df; margin: 0 0 4px; } .lg { display: inline-flex; align-items: center; gap: 7px; }
.lg i { width: 14px; height: 10px; border-radius: 2px; display: inline-block; } .lg i.real { width: 3px; height: 14px; background: #e6ebf3; }
svg text { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
.grid { stroke: #262e3b; stroke-width: 1; } .tick { fill: #8b97a9; font-size: 12px; } .axis { fill: #8b97a9; font-size: 12.5px; }
.lab { fill: #e6ebf3; font-size: 13px; font-weight: 600; } .sub { fill: #8b97a9; font-size: 11.5px; } .val { fill: #e6ebf3; font-size: 11.5px; font-variant-numeric: tabular-nums; }
.ph { fill: #c9d2df; font-size: 13.5px; font-weight: 700; } .foot { color: #8b97a9; font-size: 12px; margin-top: 2px; }
</style></head><body><div class="fig">
<h1>Pros vs bots: where the bots go compared with the real players they replaced</h1>
<div class="subt">${S.main.rounds} real pro rounds (val+test), both sides; windows from the hand-over until the first kill involving the bots, or 30 s (round start) / 15 s; ${n ? n.bot_windows : 0} bot-windows</div>
<div class="legend">${legend}</div>
<svg width="${Wd - 44}" height="${Hd - 140}" viewBox="0 0 ${Wd - 44} ${Hd - 140}">
${distanceChart(0, 0, 700, (Hd - 150) / 2, 'start', 'Round start: distance to the real player', ymax)}
${distanceChart(0, (Hd - 150) / 2 + 10, 700, (Hd - 150) / 2, 'mid', 'Mid-round take-over (+20 s, +45 s, 2 s after the plant)', ymax)}
${sharesChart(740, 0, Wd - 44 - 740, Hd - 150)}
</svg>
<div class="foot">Full rounds from the start (drop-out rule): bots killed ${fr ? fr.kills.bots : '-'} pros, pros killed ${fr ? fr.kills.pros : '-'} bots${frS ? `; standing-still bots killed ${frS.kills.bots}, pros killed ${frS.kills.pros}` : ''}. The pros replay a fixed recording and cannot react to the bots, so the fight shares are not a fair duel.</div>
</div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: Wd, height: Hd }, deviceScaleFactor: 2 });
await page.setContent(html);
await page.screenshot({ path: OUT, clip: { x: 0, y: 0, width: Wd, height: Hd } });
await browser.close();
console.log(`wrote ${path.relative(root, OUT)}`);
