// Figure of the key Pros vs bots numbers (docs/PROS_VS_BOTS.md) from web/data/pvb/summary.json -> docs/img/pvb_compare.png.
//   NODE_PATH=/opt/node22/lib/node_modules node tools/pvb_figure.mjs [--in web/data/pvb/summary.json] [--out docs/img/pvb_compare.png]
// Left: distance from each bot to the real player it replaced at +2 / +5 / +10 / +15 s (median line, interquartile band)
// for the rule-brain bots and the two baselines. Right: shares per bot-window for the same three, with the real players
// where the measure has a real counterpart. Palette: validated categorical slots 1-3 (dataviz skill, dark mode).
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
  { key: 'still', label: 'Stand still (baseline)', color: '#e76624' },
  { key: 'other_pro', label: 'Another real pro (baseline)', color: '#00a888' },
];
const H = [2, 5, 10, 15];
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// ---------------------------------------------------------------- left: distance over time
function distanceChart(x0, y0, w, h) {
  const pad = { l: 58, r: 150, t: 16, b: 40 };
  const iw = w - pad.l - pad.r, ih = h - pad.t - pad.b;
  let ymax = 0;
  for (const s of SERIES) for (const t of H) { const d = W[s.key] && W[s.key].all.dist_to_real[t]; if (d && d.p75 != null) ymax = Math.max(ymax, d.p75); }
  ymax = Math.ceil(ymax / 500) * 500 || 2000;
  const X = (t) => x0 + pad.l + (t / 15) * iw, Y = (v) => y0 + pad.t + ih - (v / ymax) * ih;
  let g = '';
  for (let v = 0; v <= ymax; v += 500) {
    g += `<line x1="${X(0)}" x2="${X(15)}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${X(0) - 8}" y="${Y(v) + 4}" class="tick" text-anchor="end">${v}</text>`;
  }
  for (const t of [0, ...H]) g += `<text x="${X(t)}" y="${Y(0) + 20}" class="tick" text-anchor="middle">${t === 0 ? 'hand-over' : '+' + t + ' s'}</text>`;
  g += `<text x="${x0 + 14}" y="${Y(ymax / 2)}" class="axis" transform="rotate(-90 ${x0 + 14} ${Y(ymax / 2)})" text-anchor="middle">distance to the real player (units)</text>`;
  const ends = [];
  for (const s of SERIES) {
    const m = W[s.key];
    if (!m) continue;
    const pts = H.map((t) => [t, m.all.dist_to_real[t]]).filter(([, d]) => d && d.p50 != null);
    const band = [...pts.map(([t, d]) => `${X(t)},${Y(d.p75)}`), ...pts.slice().reverse().map(([t, d]) => `${X(t)},${Y(d.p25)}`)].join(' ');
    g += `<polygon points="${band}" fill="${s.color}" opacity="0.09"/>`;
    g += `<polyline points="${pts.map(([t, d]) => `${X(t)},${Y(d.p75)}`).join(' ')}" fill="none" stroke="${s.color}" stroke-width="1" stroke-dasharray="3 4" opacity="0.7"/>`;
    g += `<polyline points="${pts.map(([t, d]) => `${X(t)},${Y(d.p25)}`).join(' ')}" fill="none" stroke="${s.color}" stroke-width="1" stroke-dasharray="3 4" opacity="0.7"/>`;
    g += `<polyline points="${pts.map(([t, d]) => `${X(t)},${Y(d.p50)}`).join(' ')}" fill="none" stroke="${s.color}" stroke-width="2.5" stroke-linejoin="round"/>`;
    for (const [t, d] of pts) g += `<circle cx="${X(t)}" cy="${Y(d.p50)}" r="4.5" fill="${s.color}" stroke="#151a23" stroke-width="2"/>`;
    const [tl, dl] = pts[pts.length - 1];
    ends.push({ y: Y(dl.p50), x: X(tl), s, v: dl.p50, n: dl.n });
  }
  ends.sort((a, b) => a.y - b.y);
  for (const e of ends) e.ly = e.y;
  for (let i = 1; i < ends.length; i++) if (ends[i].ly - ends[i - 1].ly < 34) ends[i].ly = ends[i - 1].ly + 34;
  for (const e of ends) {
    const ly = e.ly;
    g += `<text x="${e.x + 12}" y="${ly - 2}" class="lab">${esc(e.s.label)}</text><text x="${e.x + 12}" y="${ly + 13}" class="sub">${Math.round(e.v)} u at +15 s (n ${e.n})</text>`;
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
    { name: 'First kill won by the bots’ side', get: (m) => (m.first_kill ? m.first_kill.bot_side_won_sim : null), real: (m) => (m.first_kill ? m.first_kill.replaced_side_won_real : null) },
  ];
  const pad = { l: 236, r: 50, t: 8, b: 30 };
  const iw = w - pad.l - pad.r;
  const groupH = (h - pad.t - pad.b) / rows.length, barH = 10, gap = 3;
  const X = (v) => x0 + pad.l + v * iw;
  let g = '';
  for (const v of [0, 0.25, 0.5, 0.75, 1]) g += `<line x1="${X(v)}" x2="${X(v)}" y1="${y0 + pad.t}" y2="${y0 + h - pad.b}" class="grid"/><text x="${X(v)}" y="${y0 + h - pad.b + 18}" class="tick" text-anchor="middle">${Math.round(v * 100)}%</text>`;
  rows.forEach((r, i) => {
    const gy = y0 + pad.t + i * groupH + (groupH - (SERIES.length * (barH + gap) + 16)) / 2;
    g += `<text x="${x0}" y="${gy + 8}" class="lab">${esc(r.name)}</text>`;
    SERIES.forEach((s, k) => {
      const m = W[s.key];
      const v = m ? r.get(m.all) : null;
      const y = gy + 16 + k * (barH + gap);
      if (v == null || s.key === 'other_pro' && i === 4) { g += `<text x="${X(0) + 4}" y="${y + barH - 1}" class="sub">n/a</text>`; return; }
      const x1 = X(0), x2 = Math.max(X(0) + 2, X(v));
      g += `<path d="M${x1},${y} H${x2 - 3} Q${x2},${y} ${x2},${y + 3} V${y + barH - 3} Q${x2},${y + barH} ${x2 - 3},${y + barH} H${x1} Z" fill="${s.color}"/>`;
      g += `<text x="${x2 + 6}" y="${y + barH - 1}" class="val">${Math.round(v * 100)}%</text>`;
    });
    if (r.real) {
      const m = W.rules;
      const v = m ? r.real(m.all) : null;
      if (v != null) {
        const y1 = gy + 12, y2 = gy + 16 + SERIES.length * (barH + gap);
        g += `<line x1="${X(v)}" x2="${X(v)}" y1="${y1}" y2="${y2}" stroke="#e6ebf3" stroke-width="2.5"/><text x="${X(v)}" y="${y1 - 3}" class="sub" text-anchor="middle">real ${Math.round(v * 100)}%</text>`;
      }
    }
  });
  return g;
}

const Wd = 1280, Hd = 640;
const n = W.rules ? W.rules.all : null;
const fr = S.main.full_rounds && S.main.full_rounds.rules ? S.main.full_rounds.rules.all : null;
const frS = S.main.full_rounds && S.main.full_rounds.still ? S.main.full_rounds.still.all : null;
const legend = SERIES.map((s) => `<span class="lg"><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('') + '<span class="lg"><i class="real"></i>real players (where the measure has one)</span>';
const html = `<!doctype html><html><head><meta charset="utf-8"><style>
body { margin: 0; background: #0d1016; font: 14px/1.4 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color: #e6ebf3; }
.fig { width: ${Wd}px; height: ${Hd}px; box-sizing: border-box; padding: 18px 22px; background: #151a23; }
h1 { margin: 0; font-size: 19px; } .subt { color: #8b97a9; font-size: 13px; margin: 3px 0 8px; }
.legend { display: flex; gap: 18px; font-size: 13px; color: #c9d2df; margin: 0 0 4px; } .lg { display: inline-flex; align-items: center; gap: 7px; }
.lg i { width: 14px; height: 10px; border-radius: 2px; display: inline-block; } .lg i.real { width: 3px; height: 14px; background: #e6ebf3; }
svg text { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
.grid { stroke: #262e3b; stroke-width: 1; } .tick { fill: #8b97a9; font-size: 12px; } .axis { fill: #8b97a9; font-size: 12.5px; }
.lab { fill: #e6ebf3; font-size: 13px; font-weight: 600; } .sub { fill: #8b97a9; font-size: 11.5px; } .val { fill: #e6ebf3; font-size: 11.5px; font-variant-numeric: tabular-nums; }
.ph { fill: #c9d2df; font-size: 13.5px; font-weight: 700; } .foot { color: #8b97a9; font-size: 12px; margin-top: 2px; }
</style></head><body><div class="fig">
<h1>Pros vs bots: bots compared with the real players they replaced</h1>
<div class="subt">${S.main.rounds} real pro rounds (val+test), both sides, situation windows from round start, +20 s, +45 s and 2 s after the plant until the first kill involving the bots (or 30 / 15 s); ${n ? n.bot_windows : 0} bot-windows</div>
<div class="legend">${legend}</div>
<svg width="${Wd - 44}" height="${Hd - 128}" viewBox="0 0 ${Wd - 44} ${Hd - 128}">
<text x="0" y="14" class="ph">Distance to the real player's position (median; dashed = 25th and 75th percentiles)</text>
${distanceChart(0, 22, 640, Hd - 158)}
<text x="680" y="14" class="ph">Shares (per bot and window)</text>
${sharesChart(680, 22, Wd - 44 - 680, Hd - 158)}
</svg>
<div class="foot">Full rounds from the start (drop-out rule): bots killed ${fr ? fr.kills.bots : '-'} pros, pros killed ${fr ? fr.kills.pros : '-'} bots${frS ? `; standing-still bots killed ${frS.kills.bots}, pros killed ${frS.kills.pros}` : ''}. The pros replay a fixed recording and cannot react to the bots.</div>
</div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: Wd, height: Hd }, deviceScaleFactor: 2 });
await page.setContent(html);
await page.screenshot({ path: OUT, clip: { x: 0, y: 0, width: Wd, height: Hd } });
await browser.close();
console.log(`wrote ${path.relative(root, OUT)}`);
